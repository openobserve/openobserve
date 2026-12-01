// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use config::{
    ider,
    meta::alerts::{
        incident_custom_fields::FieldValueInput,
        incident_workflows::{Action, ActionOutcome, ActionState},
        incidents::{
            ActivityKind, ActivityOrigin, ActivitySnapshot, IncidentEvent, IncidentEventType,
        },
    },
};
use infra::{
    db::{clock_micros, get_orm_client_rw},
    table::{
        alert_incidents,
        entity::{
            alert_incidents::Model as Incident,
            incident_activity::{Entity as ActivityEntity, Model as Activity},
            incident_workflow_actions::Model as Step,
            incident_workflow_runs::Model as Run,
        },
        incident_activity, incident_events,
        incident_workflow_runs::{self as store, ActionResult},
    },
};
use sea_orm::{DatabaseConnection, EntityTrait, TransactionTrait};
use tokio::time::{Duration, Instant, MissedTickBehavior, interval_at};

use super::super::{custom_fields, status_page};
use crate::alerts::notifications::notify::{self, NotifyError};

#[cfg(feature = "enterprise")]
const RECLAIM_LIMIT: u64 = 25;
const RENEW_AFTER: Duration = Duration::from_secs(30);
const UNCONFIRMED_NOTIFICATION: &str = "Notification delivery could not be confirmed";

struct Execution<'a> {
    db: &'a DatabaseConnection,
    run: &'a Run,
    activity: Activity,
    snapshot: ActivitySnapshot,
    origin: ActivityOrigin,
}

impl Execution<'_> {
    async fn apply(&self, step: &Step) -> anyhow::Result<bool> {
        if step.dispatching {
            return self
                .record(
                    step,
                    ActionResult::AmbiguousFailure(UNCONFIRMED_NOTIFICATION),
                )
                .await;
        }
        let action = match serde_json::from_str::<Action>(&step.params) {
            Ok(action) => action,
            Err(error) => return self.fail(step, error).await,
        };
        let Some(incident) = self.writable_incident().await? else {
            return self.record(step, ActionResult::Skipped).await;
        };
        match action {
            Action::SetField { .. } | Action::SetType { .. } => self.edit(step, action).await,
            Action::Notify {
                destination,
                template,
            } => self.notify(step, &incident, &destination, &template).await,
            action => {
                let owner = self
                    .run
                    .lease_owner
                    .as_deref()
                    .ok_or_else(|| anyhow::anyhow!("Unclaimed workflow run"))?;
                if !store::renew(self.db, &self.run.id, owner, clock_micros(self.db).await?).await?
                {
                    return Ok(false);
                }
                infra::race_point!("incident_workflows.before_external_case_recheck");
                if ActivityKind::is_autoresolve(&self.activity.kind)
                    && self.writable_incident().await?.is_none()
                {
                    return self.record(step, ActionResult::Skipped).await;
                }
                match self.external(step, action).await {
                    Ok(outcome) => self.record(step, outcome.as_result()).await,
                    Err(error) => self.fail(step, error).await,
                }
            }
        }
    }

    async fn writable_incident(&self) -> anyhow::Result<Option<Incident>> {
        Ok(
            alert_incidents::get_with(self.db, &self.run.org_id, &self.run.incident_id)
                .await?
                .filter(writable),
        )
    }

    async fn edit(&self, step: &Step, action: Action) -> anyhow::Result<bool> {
        let txn = self.db.begin().await?;
        let org = &self.run.org_id;
        let id = &self.run.incident_id;
        let Some(row) = alert_incidents::get_locked(&txn, org, id)
            .await?
            .filter(writable)
        else {
            txn.rollback().await?;
            return self.record(step, ActionResult::Skipped).await;
        };
        let now = clock_micros(&txn).await?;
        let result = match action {
            Action::SetField { key, value } => {
                let field = FieldValueInput {
                    field_key: key,
                    value,
                };
                custom_fields::set_workflow_field_in(&txn, &row, field, &self.origin, now).await
            }
            Action::SetType { type_id } => {
                custom_fields::set_workflow_type_in(&txn, &row, &type_id, &self.origin, now).await
            }
            _ => unreachable!("only field and type actions edit an incident"),
        };
        if let Err(error) = result {
            txn.rollback().await?;
            return self.fail(step, error).await;
        }
        let now = clock_micros(&txn).await?;
        if !store::mark_action(&txn, self.run, step, ActionResult::Done(Some(id)), now).await? {
            txn.rollback().await?;
            return Ok(false);
        }
        txn.commit().await?;
        incident_activity::nudge_if_recorded(org, id, true);
        Ok(true)
    }

    async fn external(&self, step: &Step, action: Action) -> anyhow::Result<Effect> {
        let key = &step.idempotency_key;
        match action {
            Action::PageTeam { team_id } => self.page(&team_id, key).await,
            Action::PublishStatusPage => {
                let notice = status_page::publish_for_workflow(
                    &self.activity,
                    &self.snapshot,
                    key,
                    &self.origin,
                )
                .await?;
                Ok(Effect::from_optional_ref(notice))
            }
            Action::CreateChatChannel => self.chat(None, key).await,
            Action::AddResponder { user_email } => self.chat(Some(&user_email), key).await,
            _ => unreachable!("only external actions use this path"),
        }
    }

    #[cfg(feature = "enterprise")]
    async fn page(&self, team: &str, key: &str) -> anyhow::Result<Effect> {
        use super::super::page_team::{self, WorkflowPageOutcome};

        match page_team::page_for_workflow(
            &self.run.org_id,
            &self.run.incident_id,
            team,
            key,
            &self.origin,
        )
        .await?
        {
            WorkflowPageOutcome::Applied(response) => Ok(Effect::Done(response)),
            WorkflowPageOutcome::Pending => anyhow::bail!("Paging is pending delivery"),
        }
    }

    #[cfg(not(feature = "enterprise"))]
    async fn page(&self, _team: &str, _key: &str) -> anyhow::Result<Effect> {
        Ok(Effect::Skipped)
    }

    #[cfg(feature = "enterprise")]
    async fn chat(&self, user: Option<&str>, key: &str) -> anyhow::Result<Effect> {
        use o2_enterprise::enterprise::slack::incidents;

        let org = &self.run.org_id;
        let id = &self.run.incident_id;
        let channel = match user {
            Some(email) => {
                incidents::invite_workflow_responder(org, id, email, key, &self.origin).await?
            }
            None => incidents::ensure_workflow_room(org, id, key, &self.origin).await?,
        };
        Ok(Effect::from_optional_ref(channel))
    }

    #[cfg(not(feature = "enterprise"))]
    async fn chat(&self, _user: Option<&str>, _key: &str) -> anyhow::Result<Effect> {
        Ok(Effect::Skipped)
    }

    async fn notify(
        &self,
        step: &Step,
        incident: &Incident,
        destination: &str,
        template: &str,
    ) -> anyhow::Result<bool> {
        let key = &step.idempotency_key;
        let (resolved, mut ctx) = match super::notify::prepare(
            incident,
            &self.snapshot,
            destination,
            template,
            key,
        )
        .await
        {
            Ok(prepared) => prepared,
            Err(error) => return self.fail(step, error).await,
        };
        let now = clock_micros(self.db).await?;
        if !store::begin_notification(self.db, self.run, step, now).await? {
            return Ok(false);
        }
        if self.writable_incident().await?.is_none() {
            return self.record(step, ActionResult::Skipped).await;
        }
        let result = notify::send(&self.run.org_id, &resolved, None, &mut ctx).await;
        match result {
            Ok(_) => self.record(step, ActionResult::Done(Some(key))).await,
            Err(NotifyError::Skipped(_)) => self.record(step, ActionResult::Skipped).await,
            Err(
                NotifyError::Transport(_)
                | NotifyError::Rejected {
                    status: 408 | 500..=599,
                    ..
                },
            ) => {
                self.record(
                    step,
                    ActionResult::AmbiguousFailure(UNCONFIRMED_NOTIFICATION),
                )
                .await
            }
            Err(NotifyError::Rejected { status, .. }) => {
                self.fail(
                    step,
                    format!("Notification destination returned HTTP {status}"),
                )
                .await
            }
            Err(error) => self.fail(step, error).await,
        }
    }

    async fn fail(&self, step: &Step, error: impl std::fmt::Display) -> anyhow::Result<bool> {
        let message: String = error.to_string().chars().take(1000).collect();
        self.record(step, ActionResult::Failure(&message)).await
    }

    async fn record(&self, step: &Step, result: ActionResult<'_>) -> anyhow::Result<bool> {
        Ok(store::mark_action(
            self.db,
            self.run,
            step,
            result,
            clock_micros(self.db).await?,
        )
        .await?)
    }
}

enum Effect {
    Done(Option<String>),
    Skipped,
}

impl Effect {
    fn from_optional_ref(effect: Option<String>) -> Self {
        match effect {
            Some(id) => Self::Done(Some(id)),
            None => Self::Skipped,
        }
    }

    fn as_result(&self) -> ActionResult<'_> {
        match self {
            Self::Done(effect) => ActionResult::Done(effect.as_deref()),
            Self::Skipped => ActionResult::Skipped,
        }
    }
}

pub(in crate::alerts::incidents) fn nudge(run_ids: Vec<String>) {
    if !run_ids.is_empty() {
        tokio::spawn(async move {
            let db = get_orm_client_rw().await;
            for id in run_ids {
                drive_and_log(db, &id).await;
            }
        });
    }
}

#[cfg(feature = "enterprise")]
pub(in crate::alerts::incidents) async fn reclaim(org: &str) -> anyhow::Result<()> {
    if common::meta::incidents_v2::incidents_v2_enabled() {
        let db = get_orm_client_rw().await;
        for run in store::due(db, org, clock_micros(db).await?, RECLAIM_LIMIT).await? {
            drive_and_log(db, &run.id).await;
        }
    }
    Ok(())
}

async fn drive_and_log(db: &DatabaseConnection, id: &str) {
    if let Err(error) = drive(db, id).await {
        log::warn!("[INCIDENT WORKFLOWS] Run {id}: {error:#}");
    }
}

async fn drive(db: &DatabaseConnection, id: &str) -> anyhow::Result<()> {
    if !common::meta::incidents_v2::incidents_v2_enabled() {
        return Ok(());
    }
    let owner = ider::uuid();
    let Some(run) = store::claim_run(db, id, &owner, clock_micros(db).await?).await? else {
        return Ok(());
    };
    tokio::select! {
        biased;
        renewal = renew(db, id, &owner) => renewal,
        result = run_actions(db, &run) => {
            store::release(db, id, &owner).await?;
            result
        }
    }
}

async fn renew(db: &DatabaseConnection, id: &str, owner: &str) -> anyhow::Result<()> {
    let mut heartbeat = interval_at(Instant::now() + RENEW_AFTER, RENEW_AFTER);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
    loop {
        heartbeat.tick().await;
        if !store::renew(db, id, owner, clock_micros(db).await?).await? {
            return Ok(());
        }
    }
}

async fn run_actions(db: &DatabaseConnection, run: &Run) -> anyhow::Result<()> {
    let activity = ActivityEntity::find_by_id(run.activity_id.as_str())
        .one(db)
        .await?;
    let Some(activity) =
        activity.filter(|row| row.org_id == run.org_id && row.incident_id == run.incident_id)
    else {
        return skip_missing_trigger(db, run).await;
    };
    let snapshot: ActivitySnapshot = serde_json::from_str(&activity.snapshot)?;
    let execution = Execution {
        db,
        run,
        activity,
        snapshot,
        origin: ActivityOrigin::workflow(&run.workflow_id, &run.root_id, run.depth),
    };
    while let Some(step) = store::next_pending(db, &run.id).await? {
        if !execution.apply(&step).await? {
            return Ok(());
        }
    }
    finish(db, run, &execution.origin).await
}

async fn skip_missing_trigger(db: &DatabaseConnection, run: &Run) -> anyhow::Result<()> {
    while let Some(step) = store::next_pending(db, &run.id).await? {
        let outcome = if step.dispatching {
            ActionResult::AmbiguousFailure(UNCONFIRMED_NOTIFICATION)
        } else {
            ActionResult::Skipped
        };
        if !store::mark_action(db, run, &step, outcome, clock_micros(db).await?).await? {
            return Ok(());
        }
    }
    finish(
        db,
        run,
        &ActivityOrigin::workflow(&run.workflow_id, &run.root_id, run.depth),
    )
    .await
}

async fn finish(db: &DatabaseConnection, run: &Run, origin: &ActivityOrigin) -> anyhow::Result<()> {
    let results = outcomes(db, run).await?;
    let state = if results
        .iter()
        .any(|result| result.state == ActionState::Failed)
    {
        "partial"
    } else if results
        .iter()
        .any(|result| result.state == ActionState::Done)
    {
        "done"
    } else {
        "skipped"
    };
    let org = &run.org_id;
    let id = &run.incident_id;
    let txn = db.begin().await?;
    let incident = alert_incidents::get_locked(&txn, org, id).await?;
    let now = clock_micros(&txn).await?;
    if !store::finish(&txn, run, state, now).await? {
        txn.rollback().await?;
        return Ok(());
    }
    let record = incident.is_some_and(|row| !row.security_case);
    if record {
        let event = IncidentEvent {
            timestamp: now,
            seq: 0,
            event_type: IncidentEventType::WorkflowRan {
                workflow_id: run.workflow_id.clone(),
                name: run.name.clone(),
                results,
            },
        };
        incident_events::append_with_origin_in(&txn, org, id, event, origin).await?;
    }
    txn.commit().await?;
    incident_activity::nudge_if_recorded(org, id, record);
    Ok(())
}

async fn outcomes(db: &DatabaseConnection, run: &Run) -> anyhow::Result<Vec<ActionOutcome>> {
    store::actions(db, &run.id)
        .await?
        .into_iter()
        .map(|step| {
            let state = match (step.skipped, step.state.as_str()) {
                (true, _) => ActionState::Skipped,
                (false, "done") => ActionState::Done,
                (false, "failed") => ActionState::Failed,
                _ => anyhow::bail!("Workflow action {} is still pending", step.position),
            };
            Ok(ActionOutcome {
                action: step.action,
                state,
            })
        })
        .collect()
}

fn writable(incident: &Incident) -> bool {
    !incident.security_case && incident.archived_at.is_none() && incident.merged_into_id.is_none()
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use config::meta::alerts::incidents::KeyType;
    use infra::{
        race::Barriers,
        table::{
            entity::{
                alert_incidents::ActiveModel as IncidentActive,
                incident_activity::ActiveModel as ActivityActive,
                incident_workflow_runs::Entity as RunEntity, incident_workflows::Model as Workflow,
            },
            incident_workflows,
        },
    };
    use sea_orm::{ActiveModelTrait, ConnectionTrait, DatabaseBackend, Set};
    use serde_json::json;

    use super::{
        super::tests::{activity, snapshot},
        *,
    };
    use crate::alerts::incidents::declare::tests::initialize_meta_store;

    const BEFORE_DISPATCH: &str = "incident_workflows.before_external_case_recheck";

    #[tokio::test]
    async fn skips_a_verdict_workflow_page_when_the_incident_becomes_a_case_before_dispatch() {
        if !initialize_meta_store().await {
            return;
        }
        let db = get_orm_client_rw().await;
        if db.get_database_backend() != DatabaseBackend::Postgres {
            return;
        }
        let org = ider::generate();
        let now = clock_micros(db).await.unwrap();
        let incident = alert_incidents::create(
            &org,
            "P1",
            json!({}),
            &KeyType::AlertId.to_string(),
            now,
            None,
        )
        .await
        .unwrap();
        let run = claim_verdict_workflow(db, &incident, now).await;

        let race = Barriers::new();
        race.arm(BEFORE_DISPATCH, 2);
        let reclassify = async {
            tokio::time::timeout(Duration::from_secs(10), async {
                while race.arrived(BEFORE_DISPATCH) == 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            alert_incidents::mark_security_case_with(db, &org, &incident.id)
                .await
                .unwrap();
            race.wait(BEFORE_DISPATCH).await;
        };
        let (result, ()) = tokio::join!(race.run(run_actions(db, &run)), reclassify);
        result.unwrap();
        race.assert_all_met();

        let actions = store::actions(db, &run.id).await.unwrap();
        assert_eq!(actions.len(), 1);
        assert!(actions[0].skipped);
        assert_eq!(actions[0].attempts, 0);
        let completed = RunEntity::find_by_id(run.id)
            .one(db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(completed.state, "skipped");
    }

    async fn claim_verdict_workflow(db: &DatabaseConnection, incident: &Incident, now: i64) -> Run {
        let activity_id = ider::uuid();
        let trigger = ActivityKind::AutoResolveVerdict.as_str();
        let activity = Activity {
            id: activity_id.clone(),
            root_id: activity_id,
            org_id: incident.org_id.clone(),
            incident_id: incident.id.clone(),
            kind: trigger.into(),
            snapshot: serde_json::to_string(&snapshot()).unwrap(),
            occurred_at: now,
            created_at: now,
            ..activity()
        };
        let txn = db.begin().await.unwrap();
        let mut incident_row = IncidentActive::from(incident.clone());
        incident_row.activity_n = Set(activity.n);
        incident_row.update(&txn).await.unwrap();
        ActivityActive::from(activity.clone())
            .insert(&txn)
            .await
            .unwrap();
        txn.commit().await.unwrap();
        let workflow = Workflow {
            id: ider::uuid(),
            org_id: incident.org_id.clone(),
            name: "Page on verdict".into(),
            enabled: true,
            trigger: trigger.into(),
            trigger_field_key: None,
            conditions: "[]".into(),
            // A missing team would record a failure if the executor reached the page path.
            actions: json!([{"kind": "page_team", "team_id": "missing-team"}]).to_string(),
            created_by: "admin".into(),
            updated_by: "admin".into(),
            created_at: now,
            updated_at: now,
        };
        let workflow = incident_workflows::create(db, workflow).await.unwrap();
        let queued = store::insert_run_once(db, &workflow, &activity, now)
            .await
            .unwrap()
            .unwrap();
        store::claim_run(db, &queued.id, "worker", now)
            .await
            .unwrap()
            .unwrap()
    }
}
