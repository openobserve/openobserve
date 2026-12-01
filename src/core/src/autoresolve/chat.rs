// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

#![cfg(feature = "enterprise")]

use anyhow::Context;
use common::meta::incidents_v2::incidents_v2_enabled;
use config::{
    meta::{
        alerts::{
            incident_chat::{ChatProvider, ChatRoomState},
            incidents::{ActivityKind, ActorKind, IncidentEvent, IncidentEventType},
        },
        autoresolve::{ApprovedVia, RunState},
        system_settings::keys,
    },
    utils::time::now_micros,
};
use infra::table::{
    alert_incidents, autoresolve_runs,
    entity::{
        alert_incidents::Model as Incident, autoresolve_runs::Model as Run,
        incident_chat_rooms::Model as Room,
    },
    incident_activity, incident_chat_rooms, incident_events, system_settings,
};
use o2_enterprise::enterprise::slack::{
    self as ent_slack,
    autoresolve::{self as card, IncidentAutoResolveCard, IncidentCardOption, SlackRef},
    insights::feed::settings::{self, LiveKv},
    links::LinkEnv,
    repo::{LiveRepo, SlackRepo},
};
use sea_orm::{DatabaseConnection, DatabaseTransaction};

use super::{distinct_ids, live::CardView, plan::approved_via, slack};
use crate::alerts::incidents::mitigations;

pub(crate) const REFRESH_PREFIX: &str = "autoresolve-card:";

struct LiveSlack;

#[async_trait::async_trait]
trait SlackCards: Sync {
    async fn post(&self, card: &IncidentAutoResolveCard, room: &Room) -> anyhow::Result<SlackRef>;
    async fn edit(&self, card: &IncidentAutoResolveCard, at: &SlackRef) -> anyhow::Result<()>;
    async fn redact_approvals(&self, org: &str, at: &SlackRef) -> anyhow::Result<()>;
    async fn retract(&self, org: &str, at: &SlackRef);
}

#[async_trait::async_trait]
impl SlackCards for LiveSlack {
    async fn post(&self, card: &IncidentAutoResolveCard, room: &Room) -> anyhow::Result<SlackRef> {
        card::post_incident_card(card, &room.channel_id, &room.facts_message_id).await
    }

    async fn edit(&self, card: &IncidentAutoResolveCard, at: &SlackRef) -> anyhow::Result<()> {
        card::on_incident_run_changed(card, at).await
    }

    async fn redact_approvals(&self, org: &str, at: &SlackRef) -> anyhow::Result<()> {
        card::redact_approvals_card(org, at).await
    }

    async fn retract(&self, org: &str, at: &SlackRef) {
        card::retract(org, at).await;
    }
}

pub(crate) async fn queue_refresh(txn: &DatabaseTransaction, run: &Run) -> anyhow::Result<()> {
    let Some(incident) = run.incident_id.as_deref().filter(|_| enabled(&run.org)) else {
        return Ok(());
    };
    if run.incident_slack_ref.is_none() && !has_approval_plan(run) {
        return Ok(());
    }
    // RecoveryChanged stays internal to fanout, including when only the card changed.
    incident_activity::record_in(
        txn,
        &run.org,
        incident,
        ActivityKind::RecoveryChanged,
        (ActorKind::System, None),
        Some(format!("{REFRESH_PREFIX}{}", run.id)),
        now_micros(),
    )
    .await?;
    Ok(())
}

pub(super) async fn nudge_refresh(org: &str, run_id: &str) {
    if enabled(org) {
        match autoresolve_runs::get(org, run_id).await {
            Ok(Some(run)) => {
                if let Some(id) = &run.incident_id {
                    incident_activity::nudge_if_recorded(org, id, true);
                }
            }
            Ok(None) => {}
            Err(error) => log::warn!("[autoresolve] Slack refresh for run {run_id}: {error}"),
        }
    }
}

pub(crate) async fn approver_name(org: &str, email: &str) -> String {
    if let Some(user) = crate::users::get_user(Some(org), email).await {
        let name = format!("{} {}", user.first_name.trim(), user.last_name.trim());
        if !name.trim().is_empty() {
            return name.trim().to_owned();
        }
    }
    email.to_owned()
}

pub(crate) async fn sync(
    db: &DatabaseConnection,
    org: &str,
    incident_id: &str,
    run_id: &str,
) -> anyhow::Result<()> {
    if !enabled(org) {
        return Ok(());
    }
    let lock = card::lock_run(run_id)
        .await
        .context("locking AutoResolve Slack cards")?;
    let result = sync_locked(db, org, incident_id, run_id).await;
    lock.release().await;
    result
}

pub(crate) async fn redact(db: &DatabaseConnection, run: &Run) -> anyhow::Result<()> {
    if !enabled(&run.org) {
        return Ok(());
    }
    let lock = card::lock_run(&run.id)
        .await
        .context("locking AutoResolve Slack cards")?;
    let result = async {
        if let Some(current) = autoresolve_runs::get_with(db, &run.org, &run.id).await?
            && current.incident_id == run.incident_id
        {
            redact_cards(db, &current, &LiveSlack).await?;
        }
        Ok(())
    }
    .await;
    lock.release().await;
    result
}

fn enabled(org: &str) -> bool {
    incidents_v2_enabled() && ent_slack::enabled_for(org)
}

async fn sync_locked(
    db: &DatabaseConnection,
    org: &str,
    incident_id: &str,
    run_id: &str,
) -> anyhow::Result<()> {
    let Some(run) = autoresolve_runs::get_with(db, org, run_id)
        .await?
        .filter(|run| run.incident_id.as_deref() == Some(incident_id))
    else {
        return Ok(());
    };
    let room =
        incident_chat_rooms::get_by_incident(db, org, incident_id, ChatProvider::Slack).await?;
    if run.incident_slack_ref.is_none()
        && (!can_post(&run, room.as_ref())
            || !system_settings::org_bool_with(
                db,
                org,
                keys::AUTORESOLVE_APPROVE_IN_INCIDENT_CHANNEL,
                true,
            )
            .await?)
    {
        return Ok(());
    }
    let Some(incident) = alert_incidents::get_with(db, org, incident_id)
        .await?
        .filter(|row| !row.security_case)
    else {
        return Ok(());
    };
    let Some(view) = super::live::card_view(org, run_id)
        .await?
        .filter(|view| view.run.incident_id.as_deref() == Some(incident_id))
    else {
        return Ok(());
    };
    let built = build(db, &view, &incident).await?;
    deliver_card(db, &view.run, &built, room.as_ref(), &LiveSlack).await
}

fn can_post(run: &Run, room: Option<&Room>) -> bool {
    has_approval_plan(run)
        && room.is_some_and(|room| {
            room.state == ChatRoomState::Active.as_str()
                && !room.channel_id.is_empty()
                && !room.facts_message_id.is_empty()
        })
}

fn has_approval_plan(run: &Run) -> bool {
    run.state == RunState::WaitingApproval.as_str()
        || (run.state != RunState::Investigating.as_str() && run.plan_fingerprint.is_some())
}

async fn deliver_card(
    db: &DatabaseConnection,
    run: &Run,
    built: &IncidentAutoResolveCard,
    room: Option<&Room>,
    slack: &impl SlackCards,
) -> anyhow::Result<()> {
    let Some(room) = room else {
        return Ok(());
    };
    if let Some(stored) = &run.incident_slack_ref {
        let at: SlackRef = serde_json::from_str(stored)?;
        if at.channel == room.channel_id
            && at.installation_id == room.installation_id
            && can_send(db, built).await?
        {
            edit_card(db, built, stored, at, slack).await?;
        }
    } else if can_post(run, Some(room))
        && (run.state == RunState::WaitingApproval.as_str() || !built.options.is_empty())
        && can_send(db, built).await?
    {
        let posted = slack.post(built, room).await?;
        let stored = serde_json::to_string(&posted)?;
        let saved = autoresolve_runs::set_incident_slack_ref_with(
            db,
            &run.org,
            &run.id,
            &stored,
            run.revision,
        )
        .await;
        if !matches!(saved, Ok(true)) {
            slack.retract(&run.org, &posted).await;
            anyhow::ensure!(
                saved?,
                "AutoResolve run changed before its Slack post was saved"
            );
        }
    }
    Ok(())
}

async fn can_send(db: &DatabaseConnection, card: &IncidentAutoResolveCard) -> anyhow::Result<bool> {
    Ok(alert_incidents::get_with(db, &card.org, &card.incident_id)
        .await?
        .is_some_and(|incident| !incident.security_case))
}

async fn edit_card(
    db: &DatabaseConnection,
    built: &IncidentAutoResolveCard,
    stored: &str,
    mut at: SlackRef,
    slack: &impl SlackCards,
) -> anyhow::Result<()> {
    slack.edit(built, &at).await?;
    at.record_incident_edit(built);
    let next = serde_json::to_string(&at)?;
    if next != stored {
        anyhow::ensure!(
            autoresolve_runs::update_incident_slack_ref_with(
                db,
                &built.org,
                &built.run_id,
                stored,
                &next
            )
            .await?,
            "AutoResolve Slack edit watermark changed"
        );
    }
    Ok(())
}

async fn redact_cards(
    db: &DatabaseConnection,
    run: &Run,
    slack: &impl SlackCards,
) -> anyhow::Result<()> {
    if let Some(stored) = &run.incident_slack_ref {
        let built = IncidentAutoResolveCard {
            org: run.org.clone(),
            run_id: run.id.clone(),
            incident_id: run.incident_id.clone().unwrap_or_default(),
            revision: i64::from(run.revision),
            verdict_n: run.platform_verdict_n,
            restricted: true,
            ..Default::default()
        };
        edit_card(db, &built, stored, serde_json::from_str(stored)?, slack).await?;
    }
    if let Some(stored) = &run.slack_ref {
        slack
            .redact_approvals(&run.org, &serde_json::from_str(stored)?)
            .await?;
    }
    Ok(())
}

async fn build(
    db: &DatabaseConnection,
    view: &CardView,
    incident: &Incident,
) -> anyhow::Result<IncidentAutoResolveCard> {
    let run = &view.run;
    let mut built = base_card(run, &incident.id);
    built.restricted = incident.security_case;
    if let Some(plan) = &view.plan {
        let approver = run.approved_by.as_deref().unwrap_or(&run.turn_identity);
        let recovery = mitigations::run_recovery_alert_names(db, incident, approver).await?;
        built.options = plan
            .options
            .iter()
            .map(|option| IncidentCardOption {
                option_id: option.id.clone(),
                title: option.title.clone(),
                connection_names: distinct_ids(
                    option
                        .steps
                        .iter()
                        .map(|step| step.connection.name.as_str()),
                ),
                recovery_condition: recovery.clone(),
            })
            .collect();
        built.approvers = slack::card_approvers(&run.org, plan).await;
    }
    if let Some(email) = &run.approved_by {
        built.approved_by = Some(approver_name(&run.org, email).await);
        built.approved_in = Some(match approved_via(run) {
            ApprovedVia::Web => "the run page".into(),
            ApprovedVia::SlackIncident => "this channel".into(),
            ApprovedVia::SlackApprovals => approvals_channel(run).await?,
        });
    }
    let events = incident_events::get_with(db, &run.org, &incident.id).await?;
    built.ended = ended_text(run, &events);
    Ok(built)
}

fn base_card(run: &Run, incident_id: &str) -> IncidentAutoResolveCard {
    IncidentAutoResolveCard {
        org: run.org.clone(),
        run_id: run.id.clone(),
        incident_id: incident_id.to_owned(),
        revision: i64::from(run.revision),
        verdict_n: run.platform_verdict_n,
        state: run.state.clone(),
        run_url: card::run_url(&LinkEnv::live(), &run.org, &run.id),
        chosen_option_id: run.chosen_option_id.clone(),
        decided_at_us: run.approved_at_us.or(run.ended_at_us),
        platform_verdict: run.platform_verdict.clone(),
        agent_verdict: run.outcome_verdict.clone(),
        ..Default::default()
    }
}

fn ended_text(run: &Run, events: &[IncidentEvent]) -> Option<String> {
    events
        .iter()
        .rev()
        .find_map(|event| match &event.event_type {
            IncidentEventType::AutoResolveLateResult {
                run_id, outcome, ..
            } if run_id == &run.id => Some(format!(
                "AutoResolve change finished after Resolve: {}",
                outcome.as_str()
            )),
            _ => None,
        })
        .or_else(|| {
            run.error.clone().filter(|error| {
                error.starts_with("Incident resolved at ")
                    || error.starts_with("Incident merged into ")
                    || error == "Moved to a restricted case"
                    || error == super::approve::INCIDENT_MOVED
            })
        })
}

async fn approvals_channel(run: &Run) -> anyhow::Result<String> {
    let at: Option<SlackRef> = run
        .slack_ref
        .as_deref()
        .map(serde_json::from_str)
        .transpose()?;
    let target = match at {
        Some(at) => Some((at.installation_id, at.channel)),
        None => settings::load(&LiveKv, &run.org)
            .await?
            .0
            .channel
            .map(|target| (target.installation_id, target.channel_id)),
    };
    if let Some((installation, channel)) = target
        && let Some(inst) = LiveRepo
            .installation(&installation)
            .await
            .map_err(|err| anyhow::anyhow!(err.message))?
        && let Ok(api) = ent_slack::client::live()
    {
        let name = ent_slack::settings::channel_name(
            &LiveRepo,
            api.as_ref(),
            &inst,
            Some(&channel),
            now_micros(),
        )
        .await;
        if !name.is_empty() {
            return Ok(format!("#{name}"));
        }
    }
    Ok("the approvals channel".into())
}

#[cfg(test)]
pub(super) mod tests {
    use std::sync::Mutex;

    use config::meta::autoresolve::{ApprovalChannel, TriggerKind};
    use infra::table::{autoresolve_runs::RunPatch, entity::alert_incidents};
    use sea_orm::{ActiveModelTrait, Set};

    use super::*;
    use crate::autoresolve::{
        slack::{ApprovalCards, ApprovalDelivery},
        test_support::{ORG, incident, memory_db, new_run},
    };

    const INCIDENT: &str = "incident";
    const RUN: &str = "run";

    #[derive(Debug, PartialEq, Eq)]
    enum Call {
        IncidentPost(String),
        IncidentEdit(i64, i64),
        IncidentRedaction,
        ApprovalsPost,
        ApprovalsEdit(String),
        ApprovalsRedaction,
    }

    #[derive(Default)]
    struct FakeSlack(Mutex<Vec<Call>>);

    #[async_trait::async_trait]
    impl SlackCards for FakeSlack {
        async fn post(
            &self,
            built: &IncidentAutoResolveCard,
            room: &Room,
        ) -> anyhow::Result<SlackRef> {
            self.0
                .lock()
                .unwrap()
                .push(Call::IncidentPost(room.facts_message_id.clone()));
            let mut at = SlackRef {
                installation_id: room.installation_id.clone(),
                channel: room.channel_id.clone(),
                ts: "50.00".into(),
                ..Default::default()
            };
            at.record_incident_edit(built);
            Ok(at)
        }

        async fn edit(&self, built: &IncidentAutoResolveCard, at: &SlackRef) -> anyhow::Result<()> {
            let mut next = at.clone();
            next.record_incident_edit(built);
            if &next != at {
                self.0.lock().unwrap().push(if built.restricted {
                    assert!(built.options.is_empty());
                    Call::IncidentRedaction
                } else {
                    Call::IncidentEdit(built.revision, built.verdict_n)
                });
            }
            Ok(())
        }

        async fn redact_approvals(&self, _org: &str, at: &SlackRef) -> anyhow::Result<()> {
            assert_eq!(at.channel, "approvals-channel");
            self.0.lock().unwrap().push(Call::ApprovalsRedaction);
            Ok(())
        }

        async fn retract(&self, _org: &str, _at: &SlackRef) {
            panic!("unexpected incident card retraction");
        }
    }

    #[async_trait::async_trait]
    impl ApprovalCards for FakeSlack {
        async fn send(
            &self,
            built: &card::AutoResolveCard,
            delivery: ApprovalDelivery,
        ) -> anyhow::Result<Option<SlackRef>> {
            match delivery {
                ApprovalDelivery::Request => {
                    self.0.lock().unwrap().push(Call::ApprovalsPost);
                    Ok(Some(SlackRef {
                        installation_id: "installation".into(),
                        channel: "approvals-channel".into(),
                        ts: "12.00".into(),
                        ..Default::default()
                    }))
                }
                ApprovalDelivery::Edit(_) => {
                    self.0
                        .lock()
                        .unwrap()
                        .push(Call::ApprovalsEdit(built.approved_by.clone().unwrap()));
                    Ok(None)
                }
                ApprovalDelivery::Notice => panic!("unexpected approvals notice"),
            }
        }

        async fn retract(&self, _org: &str, _at: &SlackRef) {
            panic!("unexpected approvals card retraction");
        }
    }

    #[tokio::test]
    async fn screen_and_alert_runs_store_only_their_routed_cards() {
        for channel in [ApprovalChannel::Screen, ApprovalChannel::Slack] {
            let (db, _, room) = waiting(channel).await;
            let fake = FakeSlack::default();
            post_cards(&db, &room, &fake).await;
            let run = run(&db).await;
            let at: SlackRef =
                serde_json::from_str(run.incident_slack_ref.as_deref().unwrap()).unwrap();
            assert_eq!(at.channel, room.channel_id);
            assert_eq!(at.ts, "50.00");
            let mut expected = vec![Call::IncidentPost(room.facts_message_id.clone())];
            if channel == ApprovalChannel::Slack {
                expected.push(Call::ApprovalsPost);
                let at: SlackRef = serde_json::from_str(run.slack_ref.as_deref().unwrap()).unwrap();
                assert_eq!(at.channel, "approvals-channel");
                assert_eq!(at.ts, "12.00");
            } else {
                assert!(run.slack_ref.is_none());
            }
            assert_eq!(*fake.0.lock().unwrap(), expected);
        }
    }

    #[tokio::test]
    async fn older_edits_preserve_the_persisted_incident_watermark() {
        let (db, _, room) = waiting(ApprovalChannel::Screen).await;
        let fake = FakeSlack::default();
        post_cards(&db, &room, &fake).await;
        let new = IncidentAutoResolveCard {
            revision: 3,
            verdict_n: 9,
            ..base_card(&run(&db).await, INCIDENT)
        };
        deliver_card(&db, &run(&db).await, &new, Some(&room), &fake)
            .await
            .unwrap();
        let current = run(&db).await;
        for (revision, verdict_n) in [(2, 10), (3, 8)] {
            let older = IncidentAutoResolveCard {
                revision,
                verdict_n,
                ..new.clone()
            };
            deliver_card(&db, &current, &older, Some(&room), &fake)
                .await
                .unwrap();
        }
        assert_eq!(
            run(&db).await.incident_slack_ref,
            current.incident_slack_ref
        );
        assert_eq!(
            *fake.0.lock().unwrap(),
            [
                Call::IncidentPost(room.facts_message_id),
                Call::IncidentEdit(3, 9)
            ]
        );
    }

    #[tokio::test]
    async fn delayed_first_post_can_show_an_already_approved_plan() {
        let (db, _, room) = waiting(ApprovalChannel::Screen).await;
        let patch = RunPatch {
            plan_fingerprint: Some("fp".into()),
            approved_by: Some(Some("rita@example.com".into())),
            ..Default::default()
        };
        assert!(
            autoresolve_runs::set_state_with(
                &db,
                ORG,
                RUN,
                &[RunState::WaitingApproval],
                RunState::Proceeding,
                patch,
            )
            .await
            .unwrap()
        );
        let run = run(&db).await;
        let built = IncidentAutoResolveCard {
            options: vec![IncidentCardOption {
                option_id: "A".into(),
                title: "Roll back the deploy".into(),
                connection_names: vec![],
                recovery_condition: vec![],
            }],
            ..base_card(&run, INCIDENT)
        };
        let fake = FakeSlack::default();
        deliver_card(&db, &run, &built, Some(&room), &fake)
            .await
            .unwrap();
        assert_eq!(
            *fake.0.lock().unwrap(),
            [Call::IncidentPost(room.facts_message_id)]
        );
    }

    #[tokio::test]
    async fn redaction_keeps_both_refs_and_replaces_both_cards() {
        let (db, _, room) = waiting(ApprovalChannel::Slack).await;
        let fake = FakeSlack::default();
        post_cards(&db, &room, &fake).await;
        let before = run(&db).await;
        fake.0.lock().unwrap().clear();
        redact_cards(&db, &before, &fake).await.unwrap();
        let after = run(&db).await;
        assert_eq!(
            *fake.0.lock().unwrap(),
            [Call::IncidentRedaction, Call::ApprovalsRedaction]
        );
        assert_eq!(after.slack_ref, before.slack_ref);
        let before: SlackRef =
            serde_json::from_str(before.incident_slack_ref.as_deref().unwrap()).unwrap();
        let after: SlackRef =
            serde_json::from_str(after.incident_slack_ref.as_deref().unwrap()).unwrap();
        assert_eq!(after.ts, before.ts);
        assert_ne!(after.incident_version, before.incident_version);
    }

    #[tokio::test]
    async fn queued_post_drops_after_case_reclassification() {
        let (db, row, room) = waiting(ApprovalChannel::Screen).await;
        let before = run(&db).await;
        let built = base_card(&before, INCIDENT);
        let mut case: alert_incidents::ActiveModel = row.into();
        case.security_case = Set(true);
        case.update(&db).await.unwrap();
        let fake = FakeSlack::default();
        deliver_card(&db, &before, &built, Some(&room), &fake)
            .await
            .unwrap();
        assert!(fake.0.lock().unwrap().is_empty());
        assert!(run(&db).await.incident_slack_ref.is_none());
    }

    #[tokio::test]
    async fn incident_delivery_returns_before_reading_cards_with_v2_off() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        with_incidents_v2(false, async {
            sync(&DatabaseConnection::Disconnected, ORG, INCIDENT, RUN)
                .await
                .unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn late_result_replaces_the_lifecycle_message_for_its_run() {
        use config::meta::autoresolve::StepState;

        let (db, ..) = waiting(ApprovalChannel::Screen).await;
        let mut run = run(&db).await;
        run.error = Some("Incident resolved at 14:07; nothing changed".into());
        let event = |id: &str| IncidentEvent {
            timestamp: 1,
            seq: 1,
            event_type: IncidentEventType::AutoResolveLateResult {
                run_id: id.into(),
                step_id: "step1".into(),
                outcome: StepState::Done,
            },
        };
        assert_eq!(ended_text(&run, &[event("other")]), run.error);
        assert_eq!(
            ended_text(&run, &[event(RUN)]).as_deref(),
            Some("AutoResolve change finished after Resolve: done")
        );
    }

    pub(in crate::autoresolve) async fn assert_approvals_redraw(
        db: &DatabaseConnection,
        run: Run,
        approver: &str,
    ) {
        let delivery = slack::approvals_delivery(&run, true).unwrap();
        assert!(matches!(&delivery, ApprovalDelivery::Edit(_)));
        let built = slack::build(
            &CardView {
                run,
                plan: None,
                outcome: None,
            },
            RunState::Proceeding,
        )
        .await
        .unwrap();
        let fake = FakeSlack::default();
        slack::send_approvals(db, &built, delivery, &fake)
            .await
            .unwrap();
        assert_eq!(
            *fake.0.lock().unwrap(),
            [Call::ApprovalsEdit(approver.into())]
        );
    }

    async fn waiting(channel: ApprovalChannel) -> (DatabaseConnection, Incident, Room) {
        let db = memory_db().await;
        let row = incident(&db, INCIDENT, false).await;
        let mut new = new_run(RUN);
        new.incident_id = Some(INCIDENT.into());
        new.approval_channel = channel.as_str().to_owned();
        if channel == ApprovalChannel::Slack {
            new.trigger_kind = TriggerKind::Alert;
        }
        autoresolve_runs::insert_with(&db, new).await.unwrap();
        assert!(
            autoresolve_runs::set_state_with(
                &db,
                ORG,
                RUN,
                &[RunState::Investigating],
                RunState::WaitingApproval,
                RunPatch::default(),
            )
            .await
            .unwrap()
        );
        let room = Room {
            id: "room".into(),
            org_id: ORG.into(),
            incident_id: INCIDENT.into(),
            provider: ChatProvider::Slack.as_str().into(),
            installation_id: "installation".into(),
            channel_id: "incident-channel".into(),
            channel_name: "inc-1".into(),
            facts_message_id: "10.50".into(),
            state: ChatRoomState::Active.as_str().into(),
            last_rendered_n: 1,
            failure: None,
            created_at: 1,
            archived_at: None,
        };
        (db, row, room)
    }

    async fn run(db: &DatabaseConnection) -> Run {
        autoresolve_runs::get_with(db, ORG, RUN)
            .await
            .unwrap()
            .unwrap()
    }

    async fn post_cards(db: &DatabaseConnection, room: &Room, fake: &FakeSlack) {
        let run = run(db).await;
        deliver_card(db, &run, &base_card(&run, INCIDENT), Some(room), fake)
            .await
            .unwrap();
        if let Some(delivery) = slack::approvals_delivery(&run, true) {
            let built = slack::build(
                &CardView {
                    run,
                    plan: None,
                    outcome: None,
                },
                RunState::WaitingApproval,
            )
            .await
            .unwrap();
            slack::send_approvals(db, &built, delivery, fake)
                .await
                .unwrap();
        }
    }
}
