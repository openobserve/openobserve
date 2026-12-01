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

use config::{
    meta::{
        alerts::{
            incidents::{ActivityKind, IncidentEvent, IncidentEventType, RecoveryRelapsePhase},
            recovery::transitions::CheckState,
        },
        autoresolve::{EffectOutcome, PlanRevision, PlatformVerdict, RunState, replan_effect_key},
        system_settings::keys::AUTORESOLVE_REPLAN_ON_RELAPSE,
    },
    utils::time::now_micros,
};
use infra::table::{
    autoresolve_incident_effects as effects,
    autoresolve_runs::{self, RunPatch},
    entity::{incident_activity::Model as Activity, incident_recovery_checks::Model as Check},
    incident_events, incident_recovery_checks, system_settings,
};
use sea_orm::{DatabaseTransaction, TransactionTrait};

use super::{
    ApproveError, IncidentRow, Replan, RunRow, Seams, history_keeping_attempt,
    relaunch_planning_with, replan_patch,
};
use crate::alerts::incidents::housekeeping::queue_transition_in;

const REPLAN_LIMIT: u64 = 3;
const DAY_US: i64 = 24 * 60 * 60 * 1_000_000;
const SYSTEM_ACTOR: &str = "system:relapse";
const WORSE_NOTE: &str = "Metrics are worse than before the change; propose an undo";

pub(super) struct ReplanTrigger<'a> {
    activity: &'a Activity,
    event: &'a IncidentEvent,
    attempt_id: &'a str,
    check_id: &'a str,
    generation: i64,
    revision: i32,
    kind: TriggerKind<'a>,
}

#[derive(Clone, Copy)]
enum TriggerKind<'a> {
    Relapse {
        transition_id: &'a str,
        phase: RecoveryRelapsePhase,
    },
    Worse {
        transition_id: &'a str,
    },
}

pub(crate) async fn replan_from_activity(
    seams: &Seams<'_>,
    activity: &Activity,
) -> Result<(), ApproveError> {
    if !seams.facts.incident_fence_enabled() {
        return Ok(());
    }
    let events =
        incident_events::get_with(seams.db, &activity.org_id, &activity.incident_id).await?;
    for event in &events {
        let Some((trigger, run_id)) = replan_trigger(activity, event, &events) else {
            continue;
        };
        let txn = seams.db.begin().await?;
        autoresolve_runs::lock_incident_run_slot(&txn, &activity.org_id, &activity.incident_id)
            .await?;
        let Some(run) = autoresolve_runs::locked(&txn, &activity.org_id, run_id).await? else {
            continue;
        };
        let Some(state) = RunState::parse(&run.state) else {
            continue;
        };
        if run.incident_id.as_deref() == Some(activity.incident_id.as_str()) {
            relaunch_planning_with(seams, txn, &run, state, Replan::Recovery(trigger)).await?;
        }
    }
    Ok(())
}

pub(super) async fn claim_replan_in(
    txn: &DatabaseTransaction,
    run: &RunRow,
    state: RunState,
    row: &IncidentRow,
    trigger: ReplanTrigger<'_>,
) -> Result<Option<(RunPatch, String)>, ApproveError> {
    if row.archived_at.is_some()
        || row.merged_into_id.is_some()
        || row.status == "resolved"
        || !system_settings::org_bool_with(txn, &run.org, AUTORESOLVE_REPLAN_ON_RELAPSE, true)
            .await?
    {
        return Ok(None);
    }
    let events = incident_events::get_with(txn, &run.org, &row.id).await?;
    let checks = incident_recovery_checks::list(txn, &run.org, &row.id).await?;
    let note = current_note(run, row, &trigger, &events, &checks);
    let now = now_micros();
    let outcome = match note.as_ref() {
        Some(_) => replan_outcome(txn, run, state, row, &trigger, now).await?,
        None => EffectOutcome::SkippedTerminal,
    };
    let key = replan_effect_key(trigger.attempt_id, trigger.generation);
    if !effects::claim_in(txn, &run.org, &row.id, &key, &run.id, outcome, now).await?
        || outcome != EffectOutcome::Started
    {
        return Ok(None);
    }
    let note = note.ok_or(ApproveError::NotWaiting)?;
    let mut patch = replan_patch(state, now);
    patch.plan_history = Some(history_after_recovery(run, &note)?);
    if let TriggerKind::Worse { transition_id } = trigger.kind {
        queue_transition_in(txn, &run.org, &row.id, transition_id, now).await?;
    }
    Ok(Some((patch, note)))
}

fn replan_trigger<'a>(
    activity: &'a Activity,
    event: &'a IncidentEvent,
    events: &'a [IncidentEvent],
) -> Option<(ReplanTrigger<'a>, &'a str)> {
    let (attempt_id, check_id, generation, kind) = match &event.event_type {
        IncidentEventType::RecoveryRelapsed {
            transition_id,
            check_id,
            attempt_id: Some(attempt_id),
            generation: Some(generation),
            phase,
        } if activity.kind == ActivityKind::RecoveryRelapsed.as_str()
            && activity.detail.as_deref() == Some(transition_id.as_str()) =>
        {
            (
                attempt_id,
                check_id,
                *generation,
                TriggerKind::Relapse {
                    transition_id,
                    phase: *phase,
                },
            )
        }
        IncidentEventType::RecoveryWorse {
            transition_id,
            check_id,
            attempt_id,
            generation,
        } if activity.kind == ActivityKind::RecoveryWorse.as_str()
            && activity.occurred_at == event.timestamp =>
        {
            (
                attempt_id,
                check_id,
                *generation,
                TriggerKind::Worse { transition_id },
            )
        }
        _ => return None,
    };
    let applied = crate::alerts::incidents::mitigations::applied(events, attempt_id)?;
    let IncidentEventType::FixApplied {
        provenance: Some(provenance),
        ..
    } = &applied.event_type
    else {
        return None;
    };
    if provenance.source != "autoresolve"
        || (matches!(kind, TriggerKind::Worse { .. })
            && activity.detail.as_deref() != Some(provenance.run_id.as_str()))
    {
        return None;
    }
    Some((
        ReplanTrigger {
            activity,
            event,
            attempt_id,
            check_id,
            generation,
            revision: provenance.revision,
            kind,
        },
        provenance.run_id.as_str(),
    ))
}

fn current_note(
    run: &RunRow,
    row: &IncidentRow,
    trigger: &ReplanTrigger<'_>,
    events: &[IncidentEvent],
    checks: &[Check],
) -> Option<String> {
    if run.attempt_id.as_deref() != Some(trigger.attempt_id)
        || matches!(
            run.platform_verdict
                .as_deref()
                .and_then(|value| value.parse().ok()),
            Some(PlatformVerdict::Superseded | PlatformVerdict::Retracted)
        )
        || events
            .iter()
            .any(|event| supersedes(event, trigger.attempt_id))
    {
        return None;
    }
    let check = checks.iter().find(|check| {
        check.id == trigger.check_id
            && check.attempt_id == trigger.attempt_id
            && check.generation == trigger.generation
    })?;
    match trigger.kind {
        TriggerKind::Worse { .. }
            if row.fix_attempt_id.as_deref() == Some(trigger.attempt_id)
                && check.worse_at == Some(trigger.event.timestamp)
                && !matches!(
                    CheckState::parse(&check.state),
                    Some(CheckState::Cancelled | CheckState::Superseded)
                ) =>
        {
            Some(WORSE_NOTE.to_owned())
        }
        TriggerKind::Relapse {
            transition_id,
            phase,
        } if current_relapse(row, trigger, events, transition_id, phase) => {
            let verified_at = events
                .iter()
                .rev()
                .find_map(|event| {
                    matches!(&event.event_type,
                    IncidentEventType::RecoveryVerified { attempt_id: Some(id), .. }
                    if id == trigger.attempt_id && event.seq < trigger.event.seq)
                    .then_some(event.timestamp)
                })
                .or(check.verified_at)?;
            Some(format!(
                "Errors returned at {} after recovery was verified at {}",
                clock_time(trigger.activity.occurred_at)?,
                clock_time(verified_at)?,
            ))
        }
        _ => None,
    }
}

fn current_relapse(
    row: &IncidentRow,
    trigger: &ReplanTrigger<'_>,
    events: &[IncidentEvent],
    transition: &str,
    phase: RecoveryRelapsePhase,
) -> bool {
    if phase == RecoveryRelapsePhase::AfterResolve {
        return row.fix_attempt_id.is_none()
            && events
                .iter()
                .rev()
                .find(|event| matches!(event.event_type, IncidentEventType::Reopened { .. }))
                .is_some_and(|event| {
                    matches!(&event.event_type,
                IncidentEventType::Reopened { transition_id: Some(id), .. }
                if id == transition && event.seq > trigger.event.seq)
                });
    }
    row.fix_attempt_id.as_deref() == Some(trigger.attempt_id)
}

fn supersedes(event: &IncidentEvent, attempt: &str) -> bool {
    match &event.event_type {
        IncidentEventType::FixSuperseded {
            superseded_attempt_id,
            ..
        } => superseded_attempt_id == attempt,
        IncidentEventType::FixRetracted { attempt_id, .. } => attempt_id == attempt,
        _ => false,
    }
}

async fn replan_outcome(
    txn: &DatabaseTransaction,
    run: &RunRow,
    state: RunState,
    row: &IncidentRow,
    trigger: &ReplanTrigger<'_>,
    now: i64,
) -> Result<EffectOutcome, ApproveError> {
    use EffectOutcome::{SkippedBusy, SkippedCap, SkippedTerminal, Started};

    if state.is_live() || state == RunState::WaitingApproval {
        return Ok(SkippedBusy);
    }
    if run.revision != trigger.revision
        || !matches!(
            state,
            RunState::Worked | RunState::NoChange | RunState::Worse | RunState::OutcomeUnknown
        )
    {
        return Ok(SkippedTerminal);
    }
    if autoresolve_runs::live_for_incident_with(txn, &run.org, &row.id)
        .await?
        .is_some()
    {
        return Ok(SkippedBusy);
    }
    if let Some(id) = &run.autoresolve_id
        && autoresolve_runs::live_for_autoresolve_with(txn, &run.org, id)
            .await?
            .is_some()
    {
        return Ok(SkippedBusy);
    }
    let count = effects::count_since(txn, &run.org, &row.id, Started, now - DAY_US).await?;
    Ok(if count >= REPLAN_LIMIT {
        SkippedCap
    } else {
        Started
    })
}

fn history_after_recovery(run: &RunRow, note: &str) -> anyhow::Result<String> {
    let history = history_keeping_attempt(run)
        .ok_or_else(|| anyhow::anyhow!("Missing plan history for run {}", run.id))?;
    let mut history: Vec<PlanRevision> = serde_json::from_str(&history)?;
    let attempt = history
        .iter_mut()
        .find(|plan| plan.revision == run.revision)
        .and_then(|plan| plan.attempt.as_mut())
        .ok_or_else(|| anyhow::anyhow!("Missing plan attempt for run {}", run.id))?;
    attempt.replan_note = Some(note.to_owned());
    attempt.replanned_by = Some(SYSTEM_ACTOR.to_owned());
    Ok(serde_json::to_string(&history)?)
}

fn clock_time(us: i64) -> Option<String> {
    chrono::DateTime::from_timestamp_micros(us).map(|time| time.format("%H:%M").to_string())
}
