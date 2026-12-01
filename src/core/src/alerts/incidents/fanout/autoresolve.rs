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

#[cfg(feature = "enterprise")]
use std::collections::BTreeSet;

#[cfg(feature = "enterprise")]
use config::meta::{alerts::incidents::ActivitySnapshot, autoresolve::RunState};
use config::meta::{
    alerts::{
        incidents::{ActivityKind, IncidentEvent, IncidentEventType, RecoveryRelapsePhase},
        recovery::transitions::CheckState,
    },
    autoresolve::PlatformVerdict,
};
#[cfg(feature = "enterprise")]
use infra::table::autoresolve_runs::LifecycleStop;
use infra::table::{
    alert_incidents, autoresolve_runs,
    entity::{
        autoresolve_runs::Model as Run, incident_activity::Model as Activity,
        incident_recovery_checks::Model as Check,
    },
    incident_activity, incident_events, incident_recovery_checks,
};
use sea_orm::{DatabaseConnection, DatabaseTransaction, TransactionTrait};

#[cfg(feature = "enterprise")]
use crate::autoresolve::{
    LiveTurns, TurnLauncher, after_transition,
    approve::{Seams, replan_from_activity},
    chat,
};

pub(super) async fn send(
    db: &DatabaseConnection,
    org: &str,
    activities: &[Activity],
) -> anyhow::Result<()> {
    let Some(first) = activities.first() else {
        return Ok(());
    };
    let ids = if activities.iter().any(affects_verdict_for_activity) {
        autoresolve_runs::verdict_run_ids(db, org, &first.incident_id).await?
    } else {
        Vec::new()
    };
    #[cfg(feature = "enterprise")]
    let seams = Seams::with_db(db);
    #[cfg(feature = "enterprise")]
    let mut mirrors = BTreeSet::new();
    for activity in activities {
        if affects_verdict_for_activity(activity) {
            for id in &ids {
                let txn = db.begin().await?;
                apply(&txn, id, activity).await?;
                txn.commit().await?;
            }
        }
        #[cfg(feature = "enterprise")]
        match activity.kind.as_str() {
            kind if kind == ActivityKind::Resolved.as_str()
                || kind == ActivityKind::ReclassifiedCase.as_str() =>
            {
                if let Some((run, to)) = stop_run(db, activity).await? {
                    cancel_if_same_turn(db, &run).await?;
                    if kind == ActivityKind::Resolved.as_str()
                        && let Some(to) = to
                    {
                        after_transition(&run.org, &run.id, to).await;
                    }
                }
                if kind == ActivityKind::ReclassifiedCase.as_str() {
                    redact_case(db, activity).await?;
                } else if let Some(run_id) = current_run_id(db, activity).await? {
                    mirrors.insert(run_id);
                }
            }
            kind if kind == ActivityKind::RecoveryRelapsed.as_str()
                || kind == ActivityKind::RecoveryWorse.as_str() =>
            {
                replan_from_activity(&seams, activity).await?;
            }
            kind if kind == ActivityKind::RecoveryChanged.as_str()
                && activity.detail.as_deref() == Some(activity.incident_id.as_str()) =>
            {
                cancel_merged_turn(db, activity).await?;
                if let Some(run_id) = current_run_id(db, activity).await? {
                    mirrors.insert(run_id);
                }
            }
            _ => {}
        }
        #[cfg(feature = "enterprise")]
        if let Some(run_id) = card_refresh_run(activity) {
            mirrors.insert(run_id.to_owned());
        }
    }
    #[cfg(feature = "enterprise")]
    for run_id in mirrors {
        chat::sync(db, org, &first.incident_id, &run_id).await?;
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn redact_case(db: &DatabaseConnection, activity: &Activity) -> anyhow::Result<()> {
    if !alert_incidents::get_with(db, &activity.org_id, &activity.incident_id)
        .await?
        .is_some_and(|row| row.security_case)
    {
        return Ok(());
    }
    let runs =
        autoresolve_runs::list_for_incident(db, &activity.org_id, &activity.incident_id).await?;
    for run in runs {
        chat::redact(db, &run).await?;
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn current_run_id(
    db: &DatabaseConnection,
    activity: &Activity,
) -> anyhow::Result<Option<String>> {
    Ok(
        autoresolve_runs::current_for_incident_with(db, &activity.org_id, &activity.incident_id)
            .await?
            .map(|run| run.id),
    )
}

#[cfg(feature = "enterprise")]
fn card_refresh_run(activity: &Activity) -> Option<&str> {
    let detail = activity.detail.as_deref()?;
    if ActivityKind::is_autoresolve(&activity.kind) {
        return Some(detail);
    }
    if activity.kind == ActivityKind::RecoveryChanged.as_str() {
        return detail.strip_prefix(chat::REFRESH_PREFIX);
    }
    None
}

fn affects_verdict_for_activity(activity: &Activity) -> bool {
    #[cfg(feature = "enterprise")]
    if activity.kind == ActivityKind::RecoveryChanged.as_str()
        && card_refresh_run(activity).is_some()
    {
        return false;
    }
    affects_verdict(&activity.kind)
}

#[cfg(feature = "enterprise")]
async fn stop_run(
    db: &DatabaseConnection,
    activity: &Activity,
) -> anyhow::Result<Option<(Run, Option<RunState>)>> {
    let org = &activity.org_id;
    let id = &activity.incident_id;
    let Some(seen) = autoresolve_runs::live_for_incident_with(db, org, id).await? else {
        return Ok(None);
    };
    let txn = db.begin().await?;
    let Some(run) = autoresolve_runs::locked(&txn, org, &seen.id)
        .await?
        .filter(|run| run.incident_id.as_deref() == Some(id.as_str()))
    else {
        return Ok(None);
    };
    let Some(row) = alert_incidents::get_locked(&txn, org, id).await? else {
        return Ok(None);
    };
    let case = activity.kind == ActivityKind::ReclassifiedCase.as_str();
    let resolved_at = row
        .resolved_at
        .filter(|at| *at <= activity.occurred_at)
        .unwrap_or(activity.occurred_at);
    let stop = if case && row.security_case {
        LifecycleStop::RestrictedCase
    } else if !case
        && !row.security_case
        && row.merged_into_id.is_none()
        && !serde_json::from_str::<ActivitySnapshot>(&activity.snapshot)
            .is_ok_and(|snapshot| snapshot.phase != "resolved")
        && run.created_at_us <= resolved_at
        && run.turn_started_at_us.is_none_or(|at| at <= resolved_at)
        && run.approved_at_us.is_none_or(|at| at <= resolved_at)
    {
        LifecycleStop::Resolved(resolved_at)
    } else {
        return Ok(None);
    };
    if RunState::parse(&run.state).is_none_or(|state| state.is_terminal()) {
        return Ok(None);
    }
    let to = autoresolve_runs::stop_for_lifecycle_in(
        &txn,
        &run,
        stop,
        config::utils::time::now_micros(),
    )
    .await?;
    txn.commit().await?;
    Ok(Some((run, to)))
}

#[cfg(feature = "enterprise")]
async fn cancel_merged_turn(db: &DatabaseConnection, activity: &Activity) -> anyhow::Result<()> {
    if let Some(run) =
        autoresolve_runs::current_for_incident_with(db, &activity.org_id, &activity.incident_id)
            .await?
        && run.updated_at_us == activity.occurred_at
        && run
            .error
            .as_deref()
            .is_some_and(|error| error.starts_with("Incident merged into "))
    {
        cancel_if_same_turn(db, &run).await?;
        if let Some(state) = RunState::parse(&run.state).filter(RunState::is_terminal) {
            after_transition(&run.org, &run.id, state).await;
        }
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn cancel_if_same_turn(db: &DatabaseConnection, run: &Run) -> anyhow::Result<()> {
    if autoresolve_runs::get_with(db, &run.org, &run.id)
        .await?
        .is_some_and(|current| {
            current.revision == run.revision && current.turn_started_at_us == run.turn_started_at_us
        })
    {
        LiveTurns.cancel(run).await;
    }
    Ok(())
}

fn affects_verdict(kind: &str) -> bool {
    [
        ActivityKind::FixApplied,
        ActivityKind::RecoveryVerified,
        ActivityKind::RecoveryHeld,
        ActivityKind::RecoveryRelapsed,
        ActivityKind::RecoveryFailed,
        ActivityKind::RecoveryWorse,
        ActivityKind::RecoveryChanged,
        ActivityKind::Resolved,
        ActivityKind::Reopened,
    ]
    .iter()
    .any(|value| value.as_str() == kind)
}

async fn apply(txn: &DatabaseTransaction, id: &str, activity: &Activity) -> anyhow::Result<()> {
    let org = &activity.org_id;
    let incident = &activity.incident_id;
    let Some(run) = autoresolve_runs::locked(txn, org, id).await? else {
        return Ok(());
    };
    let Some(attempt_id) = run
        .attempt_id
        .as_deref()
        .filter(|_| belongs_to(&run, activity))
    else {
        return Ok(());
    };
    let Some(row) = alert_incidents::get_locked(txn, org, incident).await? else {
        return Ok(());
    };
    if row.security_case {
        return Ok(());
    }
    let events = incident_events::get_with(txn, org, incident).await?;
    let sticky = sticky_relapse(txn, &run, activity, attempt_id, &events).await?;
    let terminal = terminal_event(attempt_id, &events);
    if let Some(target) = &row.merged_into_id
        && terminal.is_none()
        && attempt_moved(txn, org, target, attempt_id).await?
    {
        return Ok(());
    }

    let checks: Vec<_> = incident_recovery_checks::list(txn, org, incident)
        .await?
        .into_iter()
        .filter(|check| check.attempt_id == attempt_id)
        .collect();
    let relapsed = current_relapse(activity, &checks, &events);
    let not_recovering =
        row.fix_attempt_id.as_deref() == Some(attempt_id) && row.not_recovering_at.is_some();
    let verdict = reduce(&checks, terminal, relapsed, not_recovering);
    if autoresolve_runs::set_platform_verdict_in(txn, &run, activity, verdict, sticky).await?
        && run.platform_verdict.as_deref() != Some(verdict.as_str())
    {
        incident_events::append_in(
            txn,
            org,
            incident,
            IncidentEvent {
                timestamp: activity.occurred_at,
                seq: 0,
                event_type: IncidentEventType::AutoResolveVerdict {
                    run_id: run.id.clone(),
                    attempt_id: attempt_id.to_owned(),
                    verdict,
                },
            },
        )
        .await?;
    }
    Ok(())
}

fn belongs_to(run: &Run, activity: &Activity) -> bool {
    let incident = Some(activity.incident_id.as_str());
    run.verdict_incident_id
        .as_deref()
        .or(run.incident_id.as_deref())
        == incident
        && run.platform_verdict_n < activity.n
        && !matches!(
            run.platform_verdict.as_deref(),
            Some("superseded" | "retracted")
        )
}

async fn attempt_moved(
    txn: &DatabaseTransaction,
    org: &str,
    target: &str,
    attempt: &str,
) -> anyhow::Result<bool> {
    let events = incident_events::get_with(txn, org, target).await?;
    Ok(events.iter().any(|event| matches!(
        &event.event_type, IncidentEventType::FixApplied { attempt_id, .. } if attempt_id == attempt
    )))
}

fn terminal_event(attempt: &str, events: &[IncidentEvent]) -> Option<PlatformVerdict> {
    events.iter().find_map(|event| match &event.event_type {
        IncidentEventType::FixRetracted { attempt_id, .. } if attempt_id == attempt => {
            Some(PlatformVerdict::Retracted)
        }
        IncidentEventType::FixSuperseded {
            superseded_attempt_id,
            transition_id,
            ..
        } if superseded_attempt_id == attempt => {
            let merge = transition_id.as_ref().is_some_and(|id| events.iter().any(|event| {
                matches!(&event.event_type, IncidentEventType::Merged { transition_id, .. } if transition_id == id)
            }));
            Some(if merge { PlatformVerdict::Cancelled } else { PlatformVerdict::Superseded })
        }
        _ => None,
    })
}

async fn sticky_relapse(
    txn: &DatabaseTransaction,
    run: &Run,
    current: &Activity,
    attempt: &str,
    events: &[IncidentEvent],
) -> anyhow::Result<bool> {
    if run.platform_verdict.as_deref() != Some(PlatformVerdict::Relapsed.as_str()) {
        return Ok(false);
    }
    let previous = incident_activity::at(
        txn,
        &current.org_id,
        &current.incident_id,
        run.platform_verdict_n,
    )
    .await?;
    let Some(previous) = previous.filter(|row| row.kind == ActivityKind::RecoveryRelapsed.as_str())
    else {
        return Ok(false);
    };
    Ok(events.iter().any(|event| {
        matches!(
            &event.event_type,
            IncidentEventType::RecoveryRelapsed {
                transition_id, attempt_id: Some(id), phase: RecoveryRelapsePhase::AfterResolve, ..
            } if id == attempt && previous.detail.as_deref() == Some(transition_id.as_str())
        )
    }))
}

fn current_relapse(activity: &Activity, checks: &[Check], events: &[IncidentEvent]) -> bool {
    if activity.kind != ActivityKind::RecoveryRelapsed.as_str() {
        return false;
    }
    events.iter().any(|event| {
        let IncidentEventType::RecoveryRelapsed {
            check_id,
            transition_id,
            attempt_id: Some(attempt_id),
            generation: Some(generation),
            ..
        } = &event.event_type
        else {
            return false;
        };
        activity.detail.as_deref() == Some(transition_id.as_str())
            && checks.iter().any(|check| {
                &check.id == check_id
                    && &check.attempt_id == attempt_id
                    && check.generation == *generation
            })
    })
}

fn reduce(
    checks: &[Check],
    terminal: Option<PlatformVerdict>,
    relapsed: bool,
    not_recovering: bool,
) -> PlatformVerdict {
    use PlatformVerdict as V;

    if let Some(terminal) = terminal {
        return terminal;
    }
    if checks.is_empty() {
        return V::NoSignal;
    }
    if checks
        .iter()
        .all(|check| check.state == CheckState::Superseded.as_str())
    {
        return V::Superseded;
    }
    if relapsed {
        return V::Relapsed;
    }
    let mut candidates = Vec::new();
    for check in checks {
        let verdict = match CheckState::parse(&check.state) {
            Some(CheckState::Cancelled | CheckState::Superseded) => continue,
            Some(_) if check.worse_at.is_some() => V::Worse,
            Some(CheckState::Expired) => V::Expired,
            Some(CheckState::Checking) => V::Checking,
            Some(CheckState::Soaking) => V::Verified,
            Some(CheckState::Held) => V::Held,
            Some(CheckState::Denied | CheckState::Unverified) | None => V::Unverified,
        };
        candidates.push(verdict);
    }
    if candidates.is_empty() {
        return V::Cancelled;
    }
    if not_recovering {
        candidates.push(V::NotRecovering);
    }
    V::REDUCTION_ORDER
        .iter()
        .copied()
        .find(|value| candidates.contains(value))
        .unwrap_or(V::Unverified)
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "enterprise")]
    mod store {
        use infra::table::entity::{
            alert_incidents as incidents, incident_activity as activities,
            incident_events as events, incident_recovery_checks as checks,
        };
        use sea_orm::{ActiveModelTrait, ConnectionTrait, Schema, Set};

        use super::*;
        use crate::autoresolve::test_support::{ORG, incident, memory_db, new_run};

        struct Fixture {
            db: DatabaseConnection,
            incident: incidents::Model,
        }

        impl Fixture {
            async fn new() -> Self {
                let db = memory_db().await;
                let backend = db.get_database_backend();
                let schema = Schema::new(backend);
                for ddl in [
                    schema.create_table_from_entity(events::Entity),
                    schema.create_table_from_entity(checks::Entity),
                    schema.create_table_from_entity(activities::Entity),
                ] {
                    db.execute(backend.build(&ddl)).await.unwrap();
                }
                let incident = incident(&db, "incident", false).await;
                let mut new = new_run("run");
                new.incident_id = Some(incident.id.clone());
                let run = autoresolve_runs::insert_with(&db, new).await.unwrap();
                let txn = db.begin().await.unwrap();
                assert!(
                    autoresolve_runs::set_attempt_in(&txn, &run, "attempt", 1, 0)
                        .await
                        .unwrap()
                );
                txn.commit().await.unwrap();
                Self { db, incident }
            }

            fn activity(&self, n: i64, kind: ActivityKind) -> Activity {
                Activity {
                    id: format!("activity-{n}"),
                    org_id: ORG.into(),
                    incident_id: self.incident.id.clone(),
                    n,
                    kind: kind.as_str().into(),
                    occurred_at: n * 10,
                    actor_kind: "system".into(),
                    actor_id: None,
                    snapshot: "{}".into(),
                    detail: None,
                    root_id: format!("activity-{n}"),
                    depth: 0,
                    created_at: n,
                }
            }

            async fn event(&self, activity: &Activity, event_type: IncidentEventType) {
                activities::ActiveModel::from(activity.clone())
                    .insert(&self.db)
                    .await
                    .unwrap();
                incident_events::append_with(
                    &self.db,
                    ORG,
                    &activity.incident_id,
                    IncidentEvent {
                        event_type,
                        timestamp: activity.occurred_at,
                        seq: 0,
                    },
                )
                .await
                .unwrap();
            }

            async fn apply(&self, activity: &Activity) {
                send(&self.db, ORG, std::slice::from_ref(activity))
                    .await
                    .unwrap();
            }

            async fn run(&self) -> Run {
                autoresolve_runs::get_with(&self.db, ORG, "run")
                    .await
                    .unwrap()
                    .unwrap()
            }

            async fn assert_verdict(&self, expected: PlatformVerdict, n: i64) {
                let run = self.run().await;
                assert_eq!(run.platform_verdict.as_deref(), Some(expected.as_str()));
                assert_eq!(run.platform_verdict_at_us, Some(n * 10));
                assert_eq!(run.platform_verdict_n, n);
            }

            async fn set_check(&self, mut row: Check) {
                row.org_id = ORG.into();
                row.incident_id = self.incident.id.clone();
                let txn = self.db.begin().await.unwrap();
                incident_recovery_checks::insert_in(&txn, row, 1)
                    .await
                    .unwrap();
                txn.commit().await.unwrap();
            }
        }

        #[tokio::test]
        async fn resolve_declines_planning_and_waiting_runs_once() {
            for from in [RunState::Investigating, RunState::WaitingApproval] {
                let fixture = Fixture::new().await;
                if from == RunState::WaitingApproval {
                    assert!(
                        autoresolve_runs::set_state_with(
                            &fixture.db,
                            ORG,
                            "run",
                            &[RunState::Investigating],
                            from,
                            Default::default(),
                        )
                        .await
                        .unwrap()
                    );
                }
                let mut row: incidents::ActiveModel = fixture.incident.clone().into();
                let mut activity = fixture.activity(1, ActivityKind::Resolved);
                activity.occurred_at = (14 * 60 + 36) * 60 * 1_000_000;
                row.status = Set("resolved".into());
                row.resolved_at = Set(Some(activity.occurred_at));
                row.lifecycle_epoch = Set(1);
                row.update(&fixture.db).await.unwrap();

                let (_, state) = stop_run(&fixture.db, &activity).await.unwrap().unwrap();
                assert_eq!(state, Some(RunState::Declined));
                assert!(stop_run(&fixture.db, &activity).await.unwrap().is_none());
                let run = fixture.run().await;
                assert_eq!(run.state, "declined");
                assert_eq!(
                    run.error.as_deref(),
                    Some("Incident resolved at 14:36; nothing changed")
                );
                let events = incident_events::get_with(&fixture.db, ORG, &fixture.incident.id)
                    .await
                    .unwrap();
                assert_eq!(events.iter().filter(|event| matches!(
                    &event.event_type,
                    IncidentEventType::AutoResolveEnded { run_id, state: RunState::Declined, .. } if run_id == "run"
                )).count(), 1);
            }
        }

        #[tokio::test]
        async fn case_reclassification_declines_the_run_without_publishing_its_id() {
            use infra::table::entity::rca_runs;
            let fixture = Fixture::new().await;
            let backend = fixture.db.get_database_backend();
            let schema = Schema::new(backend);
            fixture
                .db
                .execute(backend.build(&schema.create_table_from_entity(rca_runs::Entity)))
                .await
                .unwrap();
            alert_incidents::mark_security_case_with(&fixture.db, ORG, &fixture.incident.id)
                .await
                .unwrap();
            let activity = fixture.activity(1, ActivityKind::ReclassifiedCase);
            stop_run(&fixture.db, &activity).await.unwrap().unwrap();
            let run = fixture.run().await;
            assert_eq!(run.state, "declined");
            assert_eq!(run.error.as_deref(), Some("Moved to a restricted case"));
            let row = alert_incidents::get_with(&fixture.db, ORG, &fixture.incident.id)
                .await
                .unwrap()
                .unwrap();
            assert!(row.security_case);
            assert_eq!(row.lifecycle_epoch, fixture.incident.lifecycle_epoch + 1);
            assert!(
                incident_events::get_with(&fixture.db, ORG, &row.id)
                    .await
                    .unwrap()
                    .is_empty()
            );
        }

        #[tokio::test]
        async fn replay_and_reverse_delivery_use_current_rows_and_preserve_agent_verdict() {
            use infra::table::entity::autoresolve_runs::ActiveModel as ActiveRun;

            let fixture = Fixture::new().await;
            fixture.set_check(check("checking")).await;
            let first = fixture.activity(1, ActivityKind::FixApplied);
            fixture.apply(&first).await;
            fixture.assert_verdict(PlatformVerdict::Checking, 1).await;
            let mut run: ActiveRun = fixture.run().await.into();
            run.outcome_verdict = Set(Some("worked".into()));
            run.update(&fixture.db).await.unwrap();
            let mut incident: incidents::ActiveModel = fixture.incident.clone().into();
            incident.fix_attempt_id = Set(Some("attempt".into()));
            incident.not_recovering_at = Set(Some(20));
            incident.update(&fixture.db).await.unwrap();

            let latest = fixture.activity(3, ActivityKind::RecoveryFailed);
            fixture.apply(&latest).await;
            fixture.apply(&latest).await;
            fixture
                .apply(&fixture.activity(2, ActivityKind::RecoveryVerified))
                .await;
            fixture.apply(&first).await;
            fixture
                .assert_verdict(PlatformVerdict::NotRecovering, 3)
                .await;
            let events = incident_events::get_with(&fixture.db, ORG, &fixture.incident.id)
                .await
                .unwrap();
            assert_eq!(events.len(), 2);
            assert!(matches!(
                events[1].event_type,
                IncidentEventType::AutoResolveVerdict {
                    verdict: PlatformVerdict::NotRecovering,
                    ..
                }
            ));
            assert_eq!(
                fixture.run().await.outcome_verdict.as_deref(),
                Some("worked")
            );
        }

        #[tokio::test]
        async fn t10_only_applies_to_the_current_generation_and_allows_later_reduction() {
            let fixture = Fixture::new().await;
            fixture.set_check(check("checking")).await;
            for (n, generation, expected) in [
                (1, 1, PlatformVerdict::Checking),
                (2, 2, PlatformVerdict::Relapsed),
            ] {
                let mut activity = fixture.activity(n, ActivityKind::RecoveryRelapsed);
                let transition_id = format!("relapse-{n}");
                activity.detail = Some(transition_id.clone());
                fixture
                    .event(
                        &activity,
                        IncidentEventType::RecoveryRelapsed {
                            transition_id,
                            check_id: "check".into(),
                            phase: RecoveryRelapsePhase::Soak,
                            attempt_id: Some("attempt".into()),
                            generation: Some(generation),
                        },
                    )
                    .await;
                fixture.apply(&activity).await;
                fixture.assert_verdict(expected, n).await;
            }
            let updated = fixture.activity(3, ActivityKind::RecoveryChanged);
            fixture.apply(&updated).await;
            fixture.assert_verdict(PlatformVerdict::Checking, 3).await;
        }

        #[tokio::test]
        async fn t11_remains_relapsed_when_reopened_and_replayed() {
            let fixture = Fixture::new().await;
            fixture.set_check(check("cancelled")).await;
            let mut relapse = fixture.activity(1, ActivityKind::RecoveryRelapsed);
            relapse.detail = Some("relapse".into());
            fixture
                .event(
                    &relapse,
                    IncidentEventType::RecoveryRelapsed {
                        transition_id: "relapse".into(),
                        check_id: "check".into(),
                        phase: RecoveryRelapsePhase::AfterResolve,
                        attempt_id: Some("attempt".into()),
                        generation: Some(2),
                    },
                )
                .await;
            fixture.apply(&relapse).await;
            fixture
                .apply(&fixture.activity(2, ActivityKind::Reopened))
                .await;
            fixture.apply(&relapse).await;
            fixture.assert_verdict(PlatformVerdict::Relapsed, 1).await;
        }

        #[tokio::test]
        async fn t17_moved_attempt_keeps_its_verdict_until_the_run_is_rebound() {
            let fixture = Fixture::new().await;
            let recorded = fixture.activity(1, ActivityKind::FixApplied);
            fixture.apply(&recorded).await;
            fixture.assert_verdict(PlatformVerdict::NoSignal, 1).await;

            let target = incident(&fixture.db, "target", false).await;
            let mut source: incidents::ActiveModel = fixture.incident.clone().into();
            source.merged_into_id = Set(Some(target.id.clone()));
            source.update(&fixture.db).await.unwrap();

            let mut copied = fixture.activity(2, ActivityKind::FixApplied);
            copied.incident_id = target.id;
            fixture
                .event(
                    &copied,
                    IncidentEventType::FixApplied {
                        transition_id: None,
                        attempt_id: "attempt".into(),
                        summary: "Fix".into(),
                        kind: "change".into(),
                        option_key: None,
                        command: None,
                        source_ref: None,
                        observed_ref: None,
                        watch_refused: None,
                        provenance: None,
                        omitted_signals: Vec::new(),
                        actor: "person".into(),
                    },
                )
                .await;
            fixture
                .apply(&fixture.activity(3, ActivityKind::RecoveryChanged))
                .await;
            fixture.assert_verdict(PlatformVerdict::NoSignal, 1).await;
        }
    }

    use super::*;

    fn check(state: &str) -> Check {
        Check {
            id: "check".into(),
            attempt_id: "attempt".into(),
            state: state.into(),
            generation: 2,
            ..Default::default()
        }
    }

    #[test]
    fn current_checks_reduce_each_scope_and_transition() {
        use PlatformVerdict as V;

        let cases: &[(&str, &[&str], V)] = &[
            ("T1", &["checking"], V::Checking),
            (
                "T1 all superseded",
                &["superseded", "superseded"],
                V::Superseded,
            ),
            ("T1 no signal", &[], V::NoSignal),
            ("T2 edited", &["checking", "cancelled"], V::Checking),
            ("T3 verified", &["soaking", "held"], V::Verified),
            (
                "T5 expired",
                &["checking", "unverified", "expired"],
                V::Expired,
            ),
            ("T6 denied", &["denied", "checking"], V::Unverified),
            ("T7 silence", &["unverified", "soaking"], V::Unverified),
            ("T8 held", &["held", "held"], V::Held),
            ("T8 watch cap", &["unverified", "held"], V::Unverified),
            ("T9 lost scope", &["unverified", "held"], V::Unverified),
            ("T12 close checking", &["cancelled"], V::Cancelled),
            (
                "T12 soaking continues",
                &["cancelled", "soaking"],
                V::Verified,
            ),
            ("T12 held watch ends", &["held"], V::Held),
            ("T13 reopened", &["cancelled", "superseded"], V::Cancelled),
            (
                "T16a removed from checking",
                &["cancelled", "checking"],
                V::Checking,
            ),
            ("T16b removed from watch", &["cancelled", "held"], V::Held),
            ("T16c last watch removed", &["unverified"], V::Unverified),
        ];
        for &(transition, states, expected) in cases {
            let checks: Vec<_> = states.iter().map(|state| check(state)).collect();
            assert_eq!(
                reduce(&checks, None, false, false),
                expected,
                "{transition}"
            );
        }

        let mut current = check("checking");
        assert_eq!(
            reduce(std::slice::from_ref(&current), None, false, true),
            V::NotRecovering,
            "T4"
        );
        current.worse_at = Some(10);
        assert_eq!(reduce(&[current], None, false, true), V::Worse);
    }

    #[test]
    fn empty_and_partially_terminal_attempts_use_timeline_terminal_events() {
        use IncidentEventType as E;
        use PlatformVerdict as V;

        let superseded = |transition_id| E::FixSuperseded {
            attempt_id: "replacement".into(),
            superseded_attempt_id: "attempt".into(),
            transition_id,
        };
        let at = |event_type| IncidentEvent {
            timestamp: 1,
            seq: 1,
            event_type,
        };
        let replaced = [at(superseded(None))];
        assert_eq!(
            reduce(&[], terminal_event("attempt", &replaced), false, false),
            V::Superseded
        );
        let retracted = [at(E::FixRetracted {
            attempt_id: "attempt".into(),
            transition_id: None,
            revived_attempt_id: None,
        })];
        assert_eq!(
            reduce(
                &[check("cancelled")],
                terminal_event("attempt", &retracted),
                false,
                false
            ),
            V::Retracted,
        );
        let merge = [
            at(superseded(Some("merge".into()))),
            at(E::Merged {
                source: "source".into(),
                target: "target".into(),
                actor: "person".into(),
                transition_id: "merge".into(),
            }),
        ];
        assert_eq!(
            reduce(
                &[check("cancelled"), check("expired")],
                terminal_event("attempt", &merge),
                false,
                false
            ),
            V::Cancelled,
        );
    }

    #[test]
    fn t18_rollback_has_no_verdict_delivery() {
        assert!(!affects_verdict("rollback_observed"));
        assert!(!affects_verdict(ActivityKind::AutoResolveVerdict.as_str()));
    }
}
