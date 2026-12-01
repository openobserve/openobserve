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

//! Running an approved plan: each call is consumed once as the next approved step or held for a
//! new approval, and each step's result is recorded.

use std::collections::{BTreeMap, HashMap};

use config::{
    meta::{
        alerts::incidents::{FixProvenance, IncidentEvent, IncidentEventType},
        autoresolve::{
            ConsumeRequest, ConsumeResponse, IncidentBinding, OptionInput, PlanInput,
            RESULT_CAP_BYTES, RefError, RunState, StepInput, StepKind, StepRef, StepResultInput,
            StepState, args_hash, capitalized, named_mcp, plan_fingerprint, redacted_text,
            resolve_refs, shown_result,
        },
    },
    utils::{delegation::RunTurn, time::now_micros},
};
use infra::table::{
    alert_incidents,
    autoresolve_runs::{self, LifecycleStop, RunPatch},
    autoresolve_steps::{self, ConsumePins, NewStep},
    entity::{
        alert_incidents::Model as IncidentRow, autoresolve_runs::Model as RunRow,
        autoresolve_steps::Model as StepRow,
    },
    incident_events, incident_recovery_checks,
};
use o2_enterprise::enterprise::ai::toolsets::{AutoResolveConnection, push::normalize_tool_name};
use sea_orm::{DatabaseConnection, DatabaseTransaction, TransactionTrait};
use serde_json::Value;

use super::{
    AutoResolveError, after_transition, approval_deadline_us,
    approve::{INCIDENT_MOVED, Seams, current_attempt, incident_moved, option_title},
    chosen_steps, evidence, mark_not_run,
    plan::{OPTION_IDS, history_attempt, history_keeping_attempt},
    run_connection_ids, transition_with,
    turn::{ensure_run_turn, ensure_turn_incident, unknown_result},
};
use crate::alerts::incidents::{
    housekeeping::queue_transition_in,
    mitigations::{self, MitigationError, Prepared, RecordRequest},
    recovery,
};

/// `result_raw` only fills later steps' references; a larger result is not kept for them.
const MAX_RAW_BYTES: usize = 1_048_576;
const MAX_ERROR_CHARS: usize = 2000;
const HELD_REASON: &str = "Not in the approved plan";
const HELD_TRADEOFFS: &str = "A call outside the approved plan was added as the last step.";
const NOT_PROCEEDING: &str = "This run is not running approved steps.";
const STILL_RUNNING: &str = "The previous step is still running.";
const ALREADY_RAN: &str = "This step already ran.";
const PIN_MOVED: &str = "The MCP or tool changed since approval.";
const NOT_AVAILABLE: &str = "That MCP is not available to this run.";
const HELD: &str = "Not run: this call was not approved. The run is waiting for a new approval.";
const LOST_WRITE: &str = "The approver no longer has incident write access; approve again";
const APPROVAL_REQUIRED: &str =
    "This change needs approval for the current incident; approve again";

/// What a consume decided under the run's lock; its side effects follow the commit.
enum Decision {
    Answer(ConsumeResponse),
    Failed { step_id: String, message: String },
    Held { step_id: String },
    IncidentRefusal { state: RunState, message: String },
}

enum ResultFollowup {
    None,
    #[cfg(feature = "enterprise")]
    RefreshCard,
    Transition(RunState),
    RecordAttempt,
}

struct PendingAttempt<'a> {
    step: &'a StepRow,
    binding: IncidentBinding,
    trigger_at: i64,
}

struct ApprovalWrite {
    incident_id: String,
    approver: String,
    allowed: bool,
}

/// The connections a consume may need, read before the run is locked because the live source
/// reads the meta store through the global client.
struct Lookups {
    caller: Option<AutoResolveConnection>,
    caller_allowed: bool,
    by_id: HashMap<String, Option<AutoResolveConnection>>,
    incident_write: Option<ApprovalWrite>,
}

impl Lookups {
    async fn fetch(
        seams: &Seams<'_>,
        run: &RunRow,
        steps: &[StepRow],
        key: &str,
    ) -> Result<Self, AutoResolveError> {
        let source = seams.connections;
        let mut by_id = HashMap::new();
        for step in chosen_steps(run, steps) {
            if !by_id.contains_key(&step.connection_id) {
                let conn = source
                    .get(&run.org, &step.connection_id)
                    .await?
                    .filter(|c| c.id == step.connection_id);
                by_id.insert(step.connection_id.clone(), conn);
            }
        }
        // A key several connections share cannot name the caller; the call is refused, not a 500.
        let caller = source
            .get(&run.org, key)
            .await
            .unwrap_or_else(|e| {
                log::warn!(
                    "[autoresolve] run {} called an unresolvable connection: {e}",
                    run.id
                );
                None
            })
            .filter(|c| normalize_tool_name(&c.name) == key);
        let caller_allowed = match &caller {
            Some(c) => run_connection_ids(run)?.contains(&c.id),
            None => false,
        };
        let incident_write = approval_write(seams, run, steps).await;
        Ok(Self {
            caller,
            caller_allowed,
            by_id,
            incident_write,
        })
    }

    fn caller_id(&self) -> Option<&str> {
        self.caller.as_ref().map(|c| c.id.as_str())
    }
}

/// Decides one call of the execute turn: run the next approved step, refuse, or hold the call and
/// ask for a new approval.
pub async fn consume(
    org: &str,
    run_id: &str,
    req: ConsumeRequest,
    turn: RunTurn,
) -> Result<ConsumeResponse, AutoResolveError> {
    consume_with(&Seams::live().await, org, run_id, req, turn).await
}

/// Ends a consumed step with what its call returned, and moves the run on.
pub async fn record_result(
    org: &str,
    run_id: &str,
    step_id: &str,
    input: StepResultInput,
    turn: RunTurn,
) -> Result<(), AutoResolveError> {
    record_result_with(&Seams::live().await, org, run_id, step_id, input, turn).await
}

pub(crate) async fn consume_with(
    seams: &Seams<'_>,
    org: &str,
    run_id: &str,
    req: ConsumeRequest,
    turn: RunTurn,
) -> Result<ConsumeResponse, AutoResolveError> {
    let seen = autoresolve_runs::get_with(seams.db, org, run_id)
        .await?
        .ok_or(AutoResolveError::StaleTurn)?;
    ensure_run_turn(turn, &seen)?;
    let lookups = if is_proceeding(&seen) {
        let steps = autoresolve_steps::list_for_run_with(seams.db, org, run_id).await?;
        Some(Lookups::fetch(seams, &seen, &steps, &req.connection).await?)
    } else {
        None
    };

    let txn = seams.db.begin().await?;
    let run = autoresolve_runs::locked(&txn, org, run_id)
        .await?
        .ok_or(AutoResolveError::StaleTurn)?;
    infra::race_point!("handout.after_run_lock");
    ensure_run_turn(turn, &run)?;
    let Some(lookups) = lookups.filter(|_| {
        is_proceeding(&run)
            && run.revision == seen.revision
            && run.chosen_option_id == seen.chosen_option_id
    }) else {
        ensure_turn_incident(&txn, &run).await?;
        return Ok(refuse(NOT_PROCEEDING));
    };
    let steps = autoresolve_steps::list_for_run_with(&txn, org, run_id).await?;
    let incident = match &run.incident_id {
        Some(id) => alert_incidents::get_locked(&txn, org, id).await?,
        None => None,
    };
    let fenced = seams.facts.incident_fence_enabled();
    let decision = decide(
        &txn,
        &run,
        &steps,
        &lookups,
        &req,
        incident.as_ref(),
        fenced,
    )
    .await?;
    if fenced
        && let Decision::Failed { step_id, .. } = &decision
        && let Some(step) = steps.iter().find(|step| &step.id == step_id)
    {
        append_later_step_failed(&txn, &run, step, now_micros()).await?;
    }
    txn.commit().await?;

    match decision {
        Decision::Answer(answer) => Ok(answer),
        Decision::Failed { step_id, message } => {
            after_transition(org, run_id, RunState::StepFailed).await;
            seams.turns.cancel(&run).await;
            write_evidence(seams, org, run_id, &step_id).await;
            Ok(refuse(&message))
        }
        Decision::Held { step_id } => {
            after_transition(org, run_id, RunState::WaitingApproval).await;
            seams.turns.cancel(&run).await;
            write_evidence(seams, org, run_id, &step_id).await;
            Ok(ConsumeResponse::Hold {
                message: HELD.to_string(),
            })
        }
        Decision::IncidentRefusal { state, message } => {
            after_transition(org, run_id, state).await;
            if state == RunState::WaitingApproval {
                return Ok(ConsumeResponse::Hold { message });
            }
            Ok(refuse(&message))
        }
    }
}

pub(crate) async fn record_result_with(
    seams: &Seams<'_>,
    org: &str,
    run_id: &str,
    step_id: &str,
    input: StepResultInput,
    turn: RunTurn,
) -> Result<(), AutoResolveError> {
    let (run, followup) = finish_step_result(seams, org, run_id, step_id, input, turn).await?;
    match followup {
        ResultFollowup::RecordAttempt => {
            if let Err(error) = retry_recording(seams.db, &run).await {
                log::error!("[autoresolve] run {run_id} attempt record will be retried: {error}");
            }
        }
        ResultFollowup::Transition(to) => {
            after_transition(org, run_id, to).await;
            if to != RunState::Checking {
                seams.turns.cancel(&run).await;
            }
        }
        #[cfg(feature = "enterprise")]
        ResultFollowup::RefreshCard => super::chat::nudge_refresh(org, run_id).await,
        ResultFollowup::None => {}
    }
    write_evidence(seams, org, run_id, step_id).await;
    Ok(())
}

pub(super) async fn retry_recording(
    db: &DatabaseConnection,
    run: &RunRow,
) -> Result<(), AutoResolveError> {
    if run.attempt_id.is_some() || run.incident_id.is_none() || approval_binding(run).is_none() {
        return Ok(());
    }
    let steps = autoresolve_steps::list_for_run_with(db, &run.org, &run.id).await?;
    let chosen = chosen_steps(run, &steps);
    let Some(pending) = pending_attempt(run, &chosen) else {
        return Ok(());
    };
    let Some((request, prepared)) = prepare_for_run(db, run, &pending).await? else {
        return Ok(());
    };
    infra::race_point!("autoresolve.before_attempt_lock");
    let Some((incident_id, checking)) =
        record_attempt_in_run(db, run, &pending, request, prepared).await?
    else {
        return Ok(());
    };
    recovery::sync_best_effort(&run.org, &incident_id).await;
    if checking {
        after_transition(&run.org, &run.id, RunState::Checking).await;
    }
    Ok(())
}

pub(super) fn change_option(run: &RunRow) -> Option<(String, String)> {
    let option_id = run.chosen_option_id.clone()?;
    let summary = option_title(run, &option_id)?;
    Some((option_id, summary))
}

async fn finish_step_result(
    seams: &Seams<'_>,
    org: &str,
    run_id: &str,
    step_id: &str,
    input: StepResultInput,
    turn: RunTurn,
) -> Result<(RunRow, ResultFollowup), AutoResolveError> {
    let now = now_micros();
    let txn = seams.db.begin().await?;
    let run = autoresolve_runs::locked(&txn, org, run_id)
        .await?
        .ok_or(AutoResolveError::StaleTurn)?;
    ensure_run_turn(turn, &run)?;
    let incident = match &run.incident_id {
        Some(id) => Some(
            alert_incidents::get_locked(&txn, org, id)
                .await?
                .filter(|row| !row.security_case)
                .ok_or(AutoResolveError::StaleTurn)?,
        ),
        None => None,
    };
    if !is_proceeding(&run) {
        return Err(AutoResolveError::StepNotRunning);
    }
    let steps = autoresolve_steps::list_for_run_with(&txn, org, run_id).await?;
    let chosen = chosen_steps(&run, &steps);
    let Some(step) = chosen
        .iter()
        .find(|s| s.id == step_id && s.state == StepState::Running.as_str())
    else {
        return Err(AutoResolveError::StepNotRunning);
    };
    let last = !chosen
        .iter()
        .any(|s| s.state == StepState::Approved.as_str());
    let (step_to, run_to) = step_outcome(&input, last);
    let run_error = (step_to == StepState::OutcomeUnknown).then(|| unknown_result(step.seq));
    let (result, result_raw) = stored_result(step_id, input.result.as_ref());
    let error = input
        .error
        .map(|e| redacted_text(&e).chars().take(MAX_ERROR_CHARS).collect());
    let finished =
        autoresolve_steps::finish(&txn, org, step_id, step_to, result, result_raw, error, now)
            .await?;
    if !finished {
        return Err(AutoResolveError::StepNotRunning);
    }
    let fenced = seams.facts.incident_fence_enabled();
    let followup =
        if fenced && let Some(row) = incident.as_ref().filter(|row| execution_fenced(&run, row)) {
            finish_late_result(&txn, &run, row, step, step_to, now).await?
        } else if fenced
            && step_to == StepState::Done
            && (pending_attempt(&run, &chosen).is_some()
                || (run.attempt_id.is_none()
                    && change_handed_out(step)
                    && approval_binding(&run).is_some()))
        {
            ResultFollowup::RecordAttempt
        } else if let Some(to) = run_to {
            let patch = RunPatch {
                error: run_error.map(Some),
                updated_at_us: now,
                ..Default::default()
            };
            if !transition_with(&txn, org, run_id, &[RunState::Proceeding], to, patch).await? {
                return Err(AutoResolveError::StepNotRunning);
            }
            mark_not_run(&txn, org, &chosen).await?;
            if fenced && step_to == StepState::Failed {
                append_later_step_failed(&txn, &run, step, now).await?;
            }
            ResultFollowup::Transition(to)
        } else {
            ResultFollowup::None
        };
    txn.commit().await?;
    Ok((run, followup))
}

pub(super) fn execution_fenced(run: &RunRow, row: &IncidentRow) -> bool {
    incident_moved(row)
        || approval_binding(run)
            .is_some_and(|binding| binding.lifecycle_epoch != row.lifecycle_epoch)
}

async fn finish_late_result(
    txn: &DatabaseTransaction,
    run: &RunRow,
    incident: &IncidentRow,
    step: &StepRow,
    outcome: StepState,
    now: i64,
) -> Result<ResultFollowup, AutoResolveError> {
    let change_ran = change_handed_out(step);
    incident_events::append_in(
        txn,
        &run.org,
        &incident.id,
        IncidentEvent {
            timestamp: now,
            seq: 0,
            event_type: IncidentEventType::AutoResolveLateResult {
                run_id: run.id.clone(),
                step_id: step.id.clone(),
                outcome,
            },
        },
    )
    .await?;
    queue_transition_in(
        txn,
        &run.org,
        &incident.id,
        &format!("late-result-{}", step.id),
        now,
    )
    .await?;
    let to = autoresolve_runs::stop_for_lifecycle_in(
        txn,
        run,
        LifecycleStop::LateResult { change_ran },
        now,
    )
    .await?;
    #[cfg(feature = "enterprise")]
    if to.is_none() {
        super::chat::queue_refresh(txn, run).await?;
        return Ok(ResultFollowup::RefreshCard);
    }
    Ok(to.map_or(ResultFollowup::None, ResultFollowup::Transition))
}

fn approval_binding(run: &RunRow) -> Option<IncidentBinding> {
    let attempt = history_attempt(run)?;
    if attempt.option_id != run.chosen_option_id {
        return None;
    }
    attempt.incident_binding
}

fn pending_attempt<'a>(run: &RunRow, chosen: &[&'a StepRow]) -> Option<PendingAttempt<'a>> {
    if run.attempt_id.is_some()
        || run.incident_id.is_none()
        || !RunState::parse(&run.state)
            .is_some_and(|state| autoresolve_runs::RECORDABLE_STATES.contains(&state))
    {
        return None;
    }
    let step = chosen
        .iter()
        .copied()
        .find(|step| step.state == StepState::Done.as_str() && change_handed_out(step))?;
    Some(PendingAttempt {
        step,
        binding: approval_binding(run)?,
        trigger_at: step.consumed_at_us?,
    })
}

async fn prepare_for_run(
    db: &DatabaseConnection,
    run: &RunRow,
    pending: &PendingAttempt<'_>,
) -> Result<Option<(RecordRequest, Prepared)>, AutoResolveError> {
    let Some(incident_id) = &run.incident_id else {
        return Ok(None);
    };
    let Some(row) = alert_incidents::get_with(db, &run.org, incident_id).await? else {
        return Ok(None);
    };
    if !recording_is_current(&row, &pending.binding) {
        return Ok(None);
    }
    let (option_id, summary) = change_option(run)
        .ok_or_else(|| anyhow::anyhow!("Approved option missing for run {}", run.id))?;
    let source_ref = format!("autoresolve:{}:{}:{option_id}", run.id, run.revision);
    let request = RecordRequest {
        summary,
        kind: StepKind::Change.as_str().to_owned(),
        option_key: Some(option_id),
        command: None,
        source_ref: Some(source_ref),
        observed_ref: None,
        expected_attempt_id: pending.binding.seen_attempt_id.clone(),
        supersede_attempt_id: pending.binding.seen_attempt_id.clone(),
        expect_effect_secs: None,
        watch: None,
    };
    let actor = &pending.binding.approved_by;
    let prepared = mitigations::prepare_record(db, &row, actor, &request, async |row| {
        mitigations::prepare_run_watch(db, row, actor, pending.trigger_at).await
    })
    .await;
    match prepared {
        Ok(mut prepared) => match &mut prepared {
            Prepared::Watch { trigger_at, .. } => {
                *trigger_at = Some(pending.trigger_at);
                Ok(Some((request, prepared)))
            }
            Prepared::Replay(_) => Ok(None),
        },
        Err(MitigationError::Current(_)) => Ok(None),
        Err(error) => Err(anyhow::Error::from(error).into()),
    }
}

async fn record_attempt_in_run(
    db: &DatabaseConnection,
    seen: &RunRow,
    pending: &PendingAttempt<'_>,
    request: RecordRequest,
    prepared: Prepared,
) -> Result<Option<(String, bool)>, AutoResolveError> {
    let txn = db.begin().await?;
    let Some(run) = autoresolve_runs::locked(&txn, &seen.org, &seen.id).await? else {
        return Ok(None);
    };
    if run.attempt_id.is_some()
        || run.revision != seen.revision
        || run.chosen_option_id != seen.chosen_option_id
        || run.incident_id != seen.incident_id
    {
        return Ok(None);
    }
    let steps = autoresolve_steps::list_for_run_with(&txn, &run.org, &run.id).await?;
    let chosen = chosen_steps(&run, &steps);
    let Some(fresh) = pending_attempt(&run, &chosen).filter(|fresh| {
        fresh.step.id == pending.step.id
            && fresh.trigger_at == pending.trigger_at
            && fresh.binding == pending.binding
    }) else {
        return Ok(None);
    };
    let (Some(incident_id), Some(option_id)) = (&run.incident_id, &run.chosen_option_id) else {
        return Ok(None);
    };
    incident_recovery_checks::lock_budget(&txn, &run.org).await?;
    let Some(row) = alert_incidents::get_locked(&txn, &run.org, incident_id).await? else {
        return Ok(None);
    };
    if !recording_is_current(&row, &fresh.binding) {
        return Ok(None);
    }
    let provenance = FixProvenance {
        source: "autoresolve".to_owned(),
        run_id: run.id.clone(),
        revision: run.revision,
        option_id: option_id.clone(),
        executor: "system:autoresolve".to_owned(),
    };
    let recorded = mitigations::record_in(
        &txn,
        prepared,
        row,
        &fresh.binding.approved_by,
        request,
        Some(provenance),
        common::meta::incidents_v2::recovery_max_checks_per_org(),
    )
    .await
    .map_err(anyhow::Error::from)?;
    let incident = alert_incidents::get_with(&txn, &run.org, incident_id)
        .await?
        .ok_or(AutoResolveError::IncidentNotFound)?;
    // Earlier activities may replay after a new attempt is linked.
    let activity_floor = incident.activity_n.saturating_sub(1).max(0);
    anyhow::ensure!(
        autoresolve_runs::set_attempt_in(
            &txn,
            &run,
            &recorded.attempt_id,
            now_micros(),
            activity_floor
        )
        .await?,
        "Run {} lost its attempt write",
        run.id,
    );
    let checking = move_to_checking(&txn, &run, &chosen).await?;
    txn.commit().await?;
    Ok(Some((incident_id.clone(), checking)))
}

fn recording_is_current(row: &IncidentRow, binding: &IncidentBinding) -> bool {
    !row.security_case
        && row.archived_at.is_none()
        && !incident_moved(row)
        && row.lifecycle_epoch == binding.lifecycle_epoch
        && row.fix_attempt_id == binding.seen_attempt_id
}

async fn move_to_checking(
    txn: &DatabaseTransaction,
    run: &RunRow,
    chosen: &[&StepRow],
) -> Result<bool, AutoResolveError> {
    if !is_proceeding(run)
        || chosen
            .iter()
            .any(|step| step.state != StepState::Done.as_str())
    {
        return Ok(false);
    }
    transition_with(
        txn,
        &run.org,
        &run.id,
        &[RunState::Proceeding],
        RunState::Checking,
        RunPatch::default(),
    )
    .await
}

async fn append_later_step_failed(
    txn: &DatabaseTransaction,
    run: &RunRow,
    step: &StepRow,
    now: i64,
) -> Result<(), AutoResolveError> {
    let (Some(incident_id), Some(attempt_id)) = (&run.incident_id, &run.attempt_id) else {
        return Ok(());
    };
    if step.kind == StepKind::Change.as_str() {
        incident_events::append_in(
            txn,
            &run.org,
            incident_id,
            IncidentEvent {
                timestamp: now,
                seq: 0,
                event_type: IncidentEventType::AutoResolveLaterStepFailed {
                    attempt_id: attempt_id.clone(),
                    step_id: step.id.clone(),
                    message: "a later step failed".to_owned(),
                },
            },
        )
        .await?;
    }
    Ok(())
}

async fn decide(
    txn: &DatabaseTransaction,
    run: &RunRow,
    steps: &[StepRow],
    lookups: &Lookups,
    req: &ConsumeRequest,
    incident: Option<&IncidentRow>,
    fenced: bool,
) -> Result<Decision, AutoResolveError> {
    let chosen = chosen_steps(run, steps);
    let change_started = chosen.iter().any(|step| change_handed_out(step));
    if fenced && incident.is_some_and(|row| row.security_case && execution_fenced(run, row)) {
        return Err(AutoResolveError::StaleTurn);
    }
    if incident.is_some_and(|row| row.security_case) {
        return if change_started
            || chosen
                .iter()
                .any(|s| s.state == StepState::Running.as_str())
        {
            Err(AutoResolveError::StaleTurn)
        } else {
            stop_handout(
                txn,
                run,
                &chosen,
                RunState::NoChange,
                INCIDENT_MOVED.to_owned(),
            )
            .await
        };
    }
    let caller_id = lookups.caller_id();
    let in_state = |s: &StepRow, state: StepState| s.state == state.as_str();
    if let Some(running) = chosen.iter().find(|s| in_state(s, StepState::Running)) {
        let replay = same_call(running, caller_id, req);
        return Ok(answer(if replay { ALREADY_RAN } else { STILL_RUNNING }));
    }
    if fenced && pending_attempt(run, &chosen).is_some() {
        return Ok(answer(STILL_RUNNING));
    }
    if fenced && change_started && incident.is_some_and(|row| execution_fenced(run, row)) {
        return Ok(answer(INCIDENT_MOVED));
    }
    let Some(next) = chosen.iter().find(|s| in_state(s, StepState::Approved)) else {
        return Ok(answer(NOT_PROCEEDING));
    };
    if fenced
        && next.kind == StepKind::DryRun.as_str()
        && incident.is_some_and(|row| execution_fenced(run, row))
    {
        return Ok(answer(INCIDENT_MOVED));
    }
    let first_incident_change = fenced
        && !change_started
        && next.kind == StepKind::Change.as_str()
        && run.incident_id.is_some();
    if first_incident_change
        && let Some(refusal) = fence_handout(txn, run, &chosen, incident, lookups).await?
    {
        return Ok(refusal);
    }
    let Some(conn) = lookups.by_id.get(&next.connection_id).cloned().flatten() else {
        let removed = format!(
            "{} was removed after approval.",
            capitalized(&named_mcp(&next.connection_name))
        );
        return fail_step(txn, run, &chosen, next, removed).await;
    };
    // The model still calls the key it was given, which a rename moved off the approved connection.
    if req.connection == next.connection_name
        && normalize_tool_name(&conn.name) != next.connection_name
    {
        return fail_step(txn, run, &chosen, next, PIN_MOVED.to_string()).await;
    }
    if same_call(next, caller_id, req) {
        let decision = run_next(txn, run, &chosen, next, &conn, req).await?;
        if first_incident_change
            && matches!(decision, Decision::Answer(ConsumeResponse::Run { .. }))
            && let Some(id) = &run.incident_id
        {
            append_applying(txn, run, next, id).await?;
        }
        return Ok(decision);
    }
    // Steps that differ only at reference paths share a hash, so a replay is matched after next.
    let replay = chosen.iter().any(|s| {
        s.consumed_at_us.is_some() && in_state(s, StepState::Done) && same_call(s, caller_id, req)
    });
    if replay {
        return Ok(answer(ALREADY_RAN));
    }
    let later = chosen.iter().any(|s| {
        s.seq > next.seq && in_state(s, StepState::Approved) && same_call(s, caller_id, req)
    });
    if later {
        return Ok(answer(&format!("Run step {} first.", next.seq)));
    }
    match lookups.caller.as_ref().filter(|_| lookups.caller_allowed) {
        Some(caller) => hold(txn, run, &chosen, caller, req).await,
        None => Ok(answer(NOT_AVAILABLE)),
    }
}

async fn approval_write(
    seams: &Seams<'_>,
    run: &RunRow,
    steps: &[StepRow],
) -> Option<ApprovalWrite> {
    if !seams.facts.incident_fence_enabled() {
        return None;
    }
    let incident_id = run.incident_id.as_ref()?;
    let chosen = chosen_steps(run, steps);
    if !chosen
        .iter()
        .any(|s| s.kind == StepKind::Change.as_str() && s.state == StepState::Approved.as_str())
        || chosen.iter().any(|step| change_handed_out(step))
    {
        return None;
    }
    let approver = history_attempt(run)?.incident_binding?.approved_by;
    let allowed = seams
        .facts
        .incident_write(&run.org, incident_id, &approver)
        .await;
    Some(ApprovalWrite {
        incident_id: incident_id.clone(),
        approver,
        allowed,
    })
}

fn change_handed_out(step: &StepRow) -> bool {
    // A completed step copied from an earlier revision keeps its original consumption time.
    step.kind == StepKind::Change.as_str()
        && step
            .consumed_at_us
            .is_some_and(|at| at >= step.created_at_us)
}

async fn fence_handout(
    txn: &DatabaseTransaction,
    run: &RunRow,
    chosen: &[&StepRow],
    incident: Option<&IncidentRow>,
    lookups: &Lookups,
) -> Result<Option<Decision>, AutoResolveError> {
    let binding = history_attempt(run).and_then(|attempt| attempt.incident_binding);
    let refusal = match incident {
        None => (RunState::NoChange, INCIDENT_MOVED.to_owned()),
        Some(row)
            if incident_moved(row)
                || binding
                    .as_ref()
                    .is_some_and(|b| b.lifecycle_epoch != row.lifecycle_epoch) =>
        {
            (RunState::NoChange, INCIDENT_MOVED.to_owned())
        }
        Some(row) => {
            let message = match binding {
                None => APPROVAL_REQUIRED.to_owned(),
                Some(binding)
                    if !lookups.incident_write.as_ref().is_some_and(|write| {
                        write.allowed
                            && write.incident_id == row.id
                            && write.approver == binding.approved_by
                    }) =>
                {
                    LOST_WRITE.to_owned()
                }
                Some(binding) if binding.seen_attempt_id != row.fix_attempt_id => {
                    supersede_message(txn, row).await?
                }
                Some(_) => return Ok(None),
            };
            (RunState::WaitingApproval, message)
        }
    };
    stop_handout(txn, run, chosen, refusal.0, refusal.1)
        .await
        .map(Some)
}

async fn append_applying(
    txn: &DatabaseTransaction,
    run: &RunRow,
    step: &StepRow,
    incident_id: &str,
) -> Result<(), AutoResolveError> {
    let title = step
        .option_id
        .as_deref()
        .and_then(|id| option_title(run, id))
        .unwrap_or_else(|| step.tool.clone());
    incident_events::append_in(
        txn,
        &run.org,
        incident_id,
        IncidentEvent {
            timestamp: now_micros().max(step.created_at_us),
            seq: 0,
            event_type: IncidentEventType::AutoResolveApplying {
                run_id: run.id.clone(),
                revision: run.revision,
                step_id: step.id.clone(),
                title,
            },
        },
    )
    .await?;
    Ok(())
}

async fn supersede_message(
    txn: &DatabaseTransaction,
    row: &IncidentRow,
) -> Result<String, AutoResolveError> {
    let Some(attempt) = current_attempt(txn, row).await? else {
        return Ok("The current attempt changed after you approved; approve again".to_owned());
    };
    let who = attempt.recorded_by.as_deref().unwrap_or("Someone");
    let kind = attempt.kind.as_deref().unwrap_or("mitigation");
    let time = attempt
        .recorded_at_us
        .and_then(chrono::DateTime::from_timestamp_micros)
        .map(|time| format!(" at {}", time.format("%H:%M")))
        .unwrap_or_default();
    Ok(format!(
        "{who} recorded a {kind}{time} after you approved; approve again"
    ))
}

async fn stop_handout(
    txn: &DatabaseTransaction,
    run: &RunRow,
    chosen: &[&StepRow],
    to: RunState,
    message: String,
) -> Result<Decision, AutoResolveError> {
    let now = now_micros();
    let mut patch = RunPatch {
        error: Some(Some(message.clone())),
        turn_deadline_us: Some(None),
        updated_at_us: now,
        ..Default::default()
    };
    if to == RunState::WaitingApproval {
        patch.chosen_option_id = Some(None);
        patch.approved_by = Some(None);
        patch.approved_at_us = Some(None);
        patch.approval_deadline_us = Some(Some(approval_deadline_us(now)));
    }
    if !transition_with(txn, &run.org, &run.id, &[RunState::Proceeding], to, patch).await? {
        return Ok(answer(NOT_PROCEEDING));
    }
    if to == RunState::WaitingApproval {
        let ids = chosen
            .iter()
            .filter(|step| {
                step.state == StepState::Approved.as_str()
                    || (step.state == StepState::Done.as_str()
                        && step.kind != StepKind::Change.as_str())
            })
            .map(|step| step.id.clone())
            .collect::<Vec<_>>();
        autoresolve_steps::reset_for_approval(txn, &run.org, &ids).await?;
    } else {
        mark_not_run(txn, &run.org, chosen).await?;
    }
    Ok(Decision::IncidentRefusal { state: to, message })
}

/// Consumes `next` when the call still goes to the connection and tool definition it was
/// approved for, with its references filled from the recorded results.
async fn run_next(
    txn: &DatabaseTransaction,
    run: &RunRow,
    chosen: &[&StepRow],
    next: &StepRow,
    conn: &AutoResolveConnection,
    req: &ConsumeRequest,
) -> Result<Decision, AutoResolveError> {
    let pinned = req.upstream_url == conn.url
        && next.connection_fingerprint.as_deref() == Some(conn.fingerprint.as_str());
    // The AI service sends no definition hash when it could not list the MCP's tools.
    if pinned && req.tool_def_hash.is_empty() {
        let unreachable = format!(
            "{} could not be reached.",
            capitalized(&named_mcp(&next.connection_name))
        );
        return fail_step(txn, run, chosen, next, unreachable).await;
    }
    if !pinned || req.tool_def_hash != next.tool_def_hash {
        return fail_step(txn, run, chosen, next, PIN_MOVED.to_string()).await;
    }
    let arguments: Value = serde_json::from_str(&next.arguments).map_err(anyhow::Error::from)?;
    let resolved = match resolve_refs(&arguments, &refs_of(next), &recorded_results(chosen)) {
        Ok(resolved) => resolved,
        Err(e) => {
            let step = match e {
                RefError::MissingStep(step) | RefError::MissingPath { step, .. } => step,
            };
            let message = format!("A value from step {step} was not found.");
            return fail_step(txn, run, chosen, next, message).await;
        }
    };
    let pins = ConsumePins {
        args_hash: next.args_hash.clone(),
        tool: next.tool.clone(),
        connection_id: next.connection_id.clone(),
        tool_def_hash: next.tool_def_hash.clone(),
        connection_fingerprint: conn.fingerprint.clone(),
    };
    let consumed_at = now_micros().max(next.created_at_us);
    if !autoresolve_steps::consume_with(txn, &run.org, &next.id, &pins, consumed_at).await? {
        return Ok(answer(ALREADY_RAN));
    }
    Ok(Decision::Answer(ConsumeResponse::Run {
        step_id: next.id.clone(),
        arguments: resolved,
        headers: conn.write_headers.clone(),
    }))
}

/// Fails `step` before it is sent, and the run with it; the steps after it never run.
async fn fail_step(
    txn: &DatabaseTransaction,
    run: &RunRow,
    chosen: &[&StepRow],
    step: &StepRow,
    message: String,
) -> Result<Decision, AutoResolveError> {
    let now = now_micros();
    let patch = RunPatch {
        error: Some(Some(message.clone())),
        updated_at_us: now,
        ..Default::default()
    };
    let (from, to) = ([RunState::Proceeding], RunState::StepFailed);
    if !transition_with(txn, &run.org, &run.id, &from, to, patch).await? {
        return Ok(answer(NOT_PROCEEDING));
    }
    autoresolve_steps::fail_unsent(txn, &run.org, &step.id, &message, now).await?;
    // `step` is no longer approved in the store, so only the steps after it move.
    mark_not_run(txn, &run.org, chosen).await?;
    Ok(Decision::Failed {
        step_id: step.id.clone(),
        message,
    })
}

/// Records the call as held and asks again for revision n+1: the done steps as they ran, the
/// remaining steps proposed again without their pins, and the held call last.
async fn hold(
    txn: &DatabaseTransaction,
    run: &RunRow,
    chosen: &[&StepRow],
    caller: &AutoResolveConnection,
    req: &ConsumeRequest,
) -> Result<Decision, AutoResolveError> {
    let now = now_micros();
    let revision = run.revision + 1;
    let seq = chosen.iter().map(|s| s.seq).max().unwrap_or(0) + 1;
    let held = held_step(run, caller, req, seq, now);
    let mut next_rows: Vec<NewStep> = chosen
        .iter()
        .filter(|s| s.state == StepState::Done.as_str() || s.state == StepState::Approved.as_str())
        .map(|s| copy_step(s, revision, now))
        .collect();
    next_rows.push(NewStep {
        id: autoresolve_runs::new_run_id(),
        revision,
        option_id: Some(OPTION_IDS[0].to_string()),
        state: StepState::Proposed,
        ..held.clone()
    });
    let plan = revised_plan(run, &next_rows)?;
    let fingerprint = plan_fingerprint(&plan, u32::try_from(revision).unwrap_or_default());
    let patch = RunPatch {
        revision: Some(revision),
        plan: Some(serde_json::to_string(&plan).map_err(anyhow::Error::from)?),
        plan_fingerprint: Some(fingerprint),
        chosen_option_id: Some(None),
        approved_by: Some(None),
        approved_at_us: Some(None),
        approval_deadline_us: Some(Some(approval_deadline_us(now))),
        plan_history: history_attempt(run)
            .and_then(|attempt| attempt.incident_binding)
            .and_then(|_| history_keeping_attempt(run)),
        updated_at_us: now,
        ..Default::default()
    };
    let (from, to) = ([RunState::Proceeding], RunState::WaitingApproval);
    if !transition_with(txn, &run.org, &run.id, &from, to, patch).await? {
        return Ok(answer(NOT_PROCEEDING));
    }
    let remaining: Vec<String> = chosen
        .iter()
        .filter(|s| s.state == StepState::Approved.as_str())
        .map(|s| s.id.clone())
        .collect();
    autoresolve_steps::set_many(
        txn,
        &run.org,
        &remaining,
        &[StepState::Approved],
        StepState::Superseded,
    )
    .await?;
    let step_id = held.id.clone();
    let mut rows = vec![held];
    rows.extend(next_rows);
    autoresolve_steps::insert_many(txn, rows).await?;
    Ok(Decision::Held { step_id })
}

fn held_step(
    run: &RunRow,
    caller: &AutoResolveConnection,
    req: &ConsumeRequest,
    seq: i32,
    now: i64,
) -> NewStep {
    NewStep {
        id: autoresolve_runs::new_run_id(),
        org: run.org.clone(),
        run_id: run.id.clone(),
        revision: run.revision,
        option_id: None,
        seq,
        kind: StepKind::Change.as_str().to_string(),
        connection_id: caller.id.clone(),
        connection_name: normalize_tool_name(&caller.name),
        tool: req.tool.clone(),
        arguments: req.arguments.to_string(),
        refs: "[]".to_string(),
        args_hash: args_hash(&req.arguments, &[]),
        reason: HELD_REASON.to_string(),
        preview: None,
        tool_def_hash: req.tool_def_hash.clone(),
        connection_fingerprint: None,
        state: StepState::Held,
        result: None,
        result_raw: None,
        consumed_at_us: None,
        finished_at_us: None,
        created_at_us: now,
    }
}

/// A done step keeps its pin and result so the summary and later references still find it; an
/// unrun step waits for a new approval to be pinned again.
fn copy_step(step: &StepRow, revision: i32, now: i64) -> NewStep {
    let done = step.state == StepState::Done.as_str();
    let kept = |v: &Option<String>| if done { v.clone() } else { None };
    NewStep {
        id: autoresolve_runs::new_run_id(),
        org: step.org.clone(),
        run_id: step.run_id.clone(),
        revision,
        option_id: Some(OPTION_IDS[0].to_string()),
        seq: step.seq,
        kind: step.kind.clone(),
        connection_id: step.connection_id.clone(),
        connection_name: step.connection_name.clone(),
        tool: step.tool.clone(),
        arguments: step.arguments.clone(),
        refs: step.refs.clone(),
        args_hash: step.args_hash.clone(),
        reason: step.reason.clone(),
        preview: step.preview.clone(),
        tool_def_hash: step.tool_def_hash.clone(),
        connection_fingerprint: kept(&step.connection_fingerprint),
        state: if done {
            StepState::Done
        } else {
            StepState::Proposed
        },
        result: kept(&step.result),
        result_raw: kept(&step.result_raw),
        consumed_at_us: step.consumed_at_us.filter(|_| done),
        finished_at_us: step.finished_at_us.filter(|_| done),
        created_at_us: now.max(step.consumed_at_us.map_or(now, |at| at.saturating_add(1))),
    }
}

fn revised_plan(run: &RunRow, rows: &[NewStep]) -> Result<PlanInput, AutoResolveError> {
    let PlanInput {
        options,
        cause,
        cause_class,
        evidence,
        ..
    } = serde_json::from_str(run.plan.as_deref().unwrap_or_default())
        .map_err(anyhow::Error::from)?;
    let chosen = OPTION_IDS
        .iter()
        .position(|id| Some(*id) == run.chosen_option_id.as_deref())
        .and_then(|i| options.into_iter().nth(i))
        .ok_or_else(|| anyhow::anyhow!("run {} has no chosen option in its plan", run.id))?;
    let steps = rows
        .iter()
        .map(step_input)
        .collect::<Result<Vec<_>, serde_json::Error>>()
        .map_err(anyhow::Error::from)?;
    Ok(PlanInput {
        // The held call was never classified, so the option is shown as changing production.
        options: vec![OptionInput {
            recommended: true,
            changes_production_directly: true,
            tradeoffs: HELD_TRADEOFFS.to_string(),
            steps,
            ..chosen
        }],
        omitted_count: 0,
        omitted_reason: None,
        missing_capability: None,
        cause,
        cause_class,
        evidence,
    })
}

fn step_input(row: &NewStep) -> Result<StepInput, serde_json::Error> {
    Ok(StepInput {
        connection: row.connection_name.clone(),
        tool: row.tool.clone(),
        kind: serde_json::from_value::<StepKind>(Value::String(row.kind.clone()))?,
        arguments: serde_json::from_str(&row.arguments)?,
        refs: serde_json::from_str(&row.refs)?,
        reason: row.reason.clone(),
        tool_def_hash: row.tool_def_hash.clone(),
        preview: row
            .preview
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?,
    })
}

/// The call is this step: same connection and tool, and the same arguments outside the paths
/// the system fills.
fn same_call(step: &StepRow, caller_id: Option<&str>, req: &ConsumeRequest) -> bool {
    caller_id == Some(step.connection_id.as_str())
        && step.tool == req.tool
        && args_hash(&req.arguments, &refs_of(step)) == step.args_hash
}

fn refs_of(step: &StepRow) -> Vec<StepRef> {
    serde_json::from_str(&step.refs).unwrap_or_else(|e| {
        log::error!("[autoresolve] step {} has unreadable refs: {e}", step.id);
        Vec::new()
    })
}

/// The unredacted results of the done steps, by seq.
fn recorded_results(chosen: &[&StepRow]) -> BTreeMap<u32, Value> {
    chosen
        .iter()
        .filter(|s| s.state == StepState::Done.as_str())
        .filter_map(|s| {
            let seq = u32::try_from(s.seq).ok()?;
            let raw = serde_json::from_str(s.result_raw.as_deref()?).ok()?;
            Some((seq, raw))
        })
        .collect()
}

fn step_outcome(input: &StepResultInput, last: bool) -> (StepState, Option<RunState>) {
    if input.unknown {
        (StepState::OutcomeUnknown, Some(RunState::OutcomeUnknown))
    } else if !input.ok {
        (StepState::Failed, Some(RunState::StepFailed))
    } else if last {
        (StepState::Done, Some(RunState::Checking))
    } else {
        (StepState::Done, None)
    }
}

/// The result as shown (its text items, else the JSON; redacted, then capped) and as later
/// references read it (exact, or nothing when too large).
fn stored_result(step_id: &str, result: Option<&Value>) -> (Option<String>, Option<String>) {
    let Some(result) = result else {
        return (None, None);
    };
    let raw = result.to_string();
    let raw = if raw.len() <= MAX_RAW_BYTES {
        Some(raw)
    } else {
        log::warn!(
            "[autoresolve] step {step_id} returned {} bytes; later steps cannot use its values",
            raw.len()
        );
        None
    };
    (Some(capped(shown_result(result))), raw)
}

fn capped(text: String) -> String {
    if text.len() <= RESULT_CAP_BYTES {
        return text;
    }
    let note = format!("\n… Truncated: the full result is {} bytes.", text.len());
    let mut cut = RESULT_CAP_BYTES.saturating_sub(note.len());
    while !text.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}{note}", &text[..cut])
}

async fn write_evidence(seams: &Seams<'_>, org: &str, run_id: &str, step_id: &str) {
    let run = autoresolve_runs::get_with(seams.db, org, run_id).await;
    let steps = autoresolve_steps::list_for_run_with(seams.db, org, run_id).await;
    let (run, steps) = match (run, steps) {
        (Ok(Some(run)), Ok(steps)) => (run, steps),
        (Ok(None), _) => {
            log::warn!("[autoresolve] run {run_id} is gone; no step evidence");
            return;
        }
        (Err(e), _) | (_, Err(e)) => {
            log::error!("[autoresolve] step evidence for run {run_id}: {e}");
            return;
        }
    };
    match steps.iter().find(|s| s.id == step_id) {
        Some(step) => evidence::write_step(org, &run, step).await,
        None => log::warn!("[autoresolve] step {step_id} of run {run_id} is gone; no evidence"),
    }
}

fn is_proceeding(run: &RunRow) -> bool {
    run.state == RunState::Proceeding.as_str()
}

fn answer(message: &str) -> Decision {
    Decision::Answer(refuse(message))
}

fn refuse(message: &str) -> ConsumeResponse {
    ConsumeResponse::Refuse {
        message: message.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicBool, Ordering};

    use config::meta::{
        alerts::{
            housekeeping::HousekeepingKind,
            incidents::{ActivityKind, Consumer, RecoveryRelapsePhase},
        },
        autoresolve::{EffectOutcome, replan_effect_key},
        system_settings::keys::AUTORESOLVE_REPLAN_ON_RELAPSE,
        triggers::TriggerModule,
    };
    use infra::{
        race::{Barriers, Order, in_both_orders},
        scheduler,
        table::{
            autoresolve_incident_effects as effects,
            entity::{
                alert_incident_alerts as members, alert_incidents as incidents,
                autoresolve_incident_effects, autoresolve_steps::Entity as Steps,
                incident_activity as activities, incident_activity_cursors as cursors,
                incident_contexts, incident_events as events,
                incident_recovery_checks as recovery_checks, system_settings,
            },
            incident_activity::{self, Lease},
        },
    };
    use sea_orm::{
        ActiveModelTrait, ConnectionTrait, DatabaseConnection, EntityTrait, Schema, Set,
    };
    use serde_json::json;

    use super::*;
    use crate::autoresolve::{
        ConnectionSource,
        approve::{
            ApproveError, ApproveInput, ApproverFacts, DecisionSource, Holders, ReplanInput,
            approve_with, replan_from_activity, replan_with,
        },
        test_support::{ORG, RecordingTurns, incident, memory_db, new_run},
    };

    const RUN: &str = "run1";
    const URL: &str = "https://github.example/mcp";
    const FP: &str = "conn-fp-c1";
    const DEF: &str = "d1";
    const INCIDENT: &str = "incident1";
    const APPROVER: &str = "ada@example.com";
    const ATTEMPT: &str = "attempt";
    const GENERATION: i64 = 2;

    /// The registered connection `github` (id c1) as it is now; `None` once deleted.
    struct FixtureConnection(Option<AutoResolveConnection>);

    #[async_trait::async_trait]
    impl ConnectionSource for FixtureConnection {
        async fn get(
            &self,
            _org: &str,
            key: &str,
        ) -> anyhow::Result<Option<AutoResolveConnection>> {
            Ok(self.0.clone().filter(|c| c.id == key || c.name == key))
        }
    }

    /// Everyone is an org admin.
    struct Admins {
        fenced: bool,
        is_admin: bool,
        can_write: AtomicBool,
        unreadable: Option<&'static str>,
        db: DatabaseConnection,
    }

    #[async_trait::async_trait]
    impl ApproverFacts for Admins {
        async fn is_root(&self, _email: &str) -> bool {
            false
        }

        async fn is_org_admin(&self, _org: &str, _email: &str) -> bool {
            self.is_admin
        }

        fn openfga_on(&self) -> bool {
            true
        }

        fn checks_bypassed(&self) -> bool {
            false
        }

        async fn holds(&self, _org: &str, _email: &str, _conn: &str) -> anyhow::Result<bool> {
            Ok(false)
        }

        async fn has_module_access(&self, _org: &str, _email: &str) -> anyhow::Result<bool> {
            Ok(true)
        }

        async fn may_edit_module(&self, _org: &str, _email: &str) -> anyhow::Result<bool> {
            Ok(true)
        }

        async fn holders(&self, _org: &str, _ids: &[String]) -> anyhow::Result<Holders> {
            Ok(Holders::default())
        }

        fn incident_fence_enabled(&self) -> bool {
            self.fenced
        }

        async fn incident_write(&self, _org: &str, _id: &str, _email: &str) -> bool {
            self.can_write.load(Ordering::Relaxed)
        }

        async fn unreadable_recovery_source(
            &self,
            _row: &IncidentRow,
            _email: &str,
        ) -> Result<Option<String>, crate::alerts::incidents::mitigations::MitigationError>
        {
            Ok(self.unreadable.map(str::to_owned))
        }

        async fn acknowledge(&self, row: &IncidentRow, email: &str) -> Result<(), ApproveError> {
            let request = alert_incidents::OwnershipRequest {
                caller: email,
                take_over_of: None,
                assign_self: true,
                ops_only: true,
                expected_holder: row.acknowledged_by.as_deref(),
                expected_lead: None,
            };
            alert_incidents::take_ownership_with(&self.db, &row.org_id, &row.id, &request).await?;
            Ok(())
        }
    }

    struct Harness {
        db: DatabaseConnection,
        turns: RecordingTurns,
        connections: FixtureConnection,
        facts: Admins,
    }

    impl Harness {
        /// A run proceeding on revision 1, option A, every step approved on `github`.
        async fn new(steps: Vec<StepInput>, connections: FixtureConnection) -> Self {
            Self::build(steps, connections, false).await
        }

        async fn linked() -> Self {
            Self::build(
                vec![step("restart", json!({}), vec![])],
                test_connection(FP),
                true,
            )
            .await
        }

        async fn build(
            steps: Vec<StepInput>,
            connections: FixtureConnection,
            linked: bool,
        ) -> Self {
            let db = memory_db().await;
            let mut new = new_run(RUN);
            if linked {
                incident(&db, INCIDENT, false).await;
                new.incident_id = Some(INCIDENT.into());
                let backend = db.get_database_backend();
                let schema = Schema::new(backend);
                for table in [
                    schema.create_table_from_entity(members::Entity),
                    schema.create_table_from_entity(incident_contexts::Entity),
                    schema.create_table_from_entity(events::Entity),
                    schema.create_table_from_entity(recovery_checks::Entity),
                ] {
                    db.execute(backend.build(&table)).await.unwrap();
                }
            }
            autoresolve_runs::insert_with(&db, new).await.unwrap();
            let rows: Vec<NewStep> = (1..)
                .zip(&steps)
                .map(|(seq, s)| {
                    let mut step = row(seq, s);
                    if linked {
                        step.state = StepState::Proposed;
                        step.connection_fingerprint = None;
                    }
                    step
                })
                .collect();
            let plan = PlanInput {
                options: vec![OptionInput {
                    title: "Tag the fix".into(),
                    recommended: true,
                    changes_production_directly: false,
                    tradeoffs: String::new(),
                    reason: "asked".into(),
                    steps,
                    partial_fix: None,
                    confidence: None,
                }],
                omitted_count: 0,
                omitted_reason: None,
                missing_capability: None,
                cause: None,
                cause_class: None,
                evidence: Vec::new(),
            };
            let patch = RunPatch {
                plan: Some(serde_json::to_string(&plan).unwrap()),
                plan_fingerprint: Some(plan_fingerprint(&plan, 1)),
                chosen_option_id: (!linked).then(|| Some("A".into())),
                approved_by: (!linked).then(|| Some(APPROVER.into())),
                approved_at_us: (!linked).then_some(Some(2)),
                updated_at_us: 2,
                ..Default::default()
            };
            let from = [RunState::Investigating];
            let to = if linked {
                RunState::WaitingApproval
            } else {
                RunState::Proceeding
            };
            assert!(
                autoresolve_runs::set_state_with(&db, ORG, RUN, &from, to, patch)
                    .await
                    .unwrap()
            );
            autoresolve_steps::insert_many(&db, rows).await.unwrap();
            Self {
                facts: Admins {
                    fenced: linked,
                    is_admin: true,
                    can_write: AtomicBool::new(true),
                    unreadable: None,
                    db: db.clone(),
                },
                db,
                turns: RecordingTurns::default(),
                connections,
            }
        }

        fn seams(&self) -> Seams<'_> {
            Seams {
                db: &self.db,
                turns: &self.turns,
                connections: &self.connections,
                facts: &self.facts,
            }
        }

        async fn consume(&self, req: ConsumeRequest) -> ConsumeResponse {
            consume_with(&self.seams(), ORG, RUN, req, self.turn().await)
                .await
                .unwrap()
        }

        async fn record_ok(&self, step_id: &str, result: Value) {
            let input = StepResultInput {
                ok: true,
                unknown: false,
                result: Some(result),
                error: None,
            };
            record_result_with(&self.seams(), ORG, RUN, step_id, input, self.turn().await)
                .await
                .unwrap();
        }

        async fn run(&self) -> RunRow {
            autoresolve_runs::get_with(&self.db, ORG, RUN)
                .await
                .unwrap()
                .unwrap()
        }

        async fn turn(&self) -> RunTurn {
            let run = self.run().await;
            RunTurn {
                rev: Some(run.revision),
                tst: run.turn_started_at_us,
            }
        }

        async fn approve(
            &self,
            confirm: Option<&str>,
            take_ownership: bool,
        ) -> Result<(), ApproveError> {
            let run = self.run().await;
            approve_with(
                &self.seams(),
                ORG,
                RUN,
                APPROVER,
                ApproveInput {
                    option_id: "A",
                    decision: DecisionSource::Web(run.plan_fingerprint.as_deref()),
                    confirm_supersede_attempt_id: confirm,
                    take_ownership,
                },
            )
            .await
        }

        async fn incident(&self) -> IncidentRow {
            alert_incidents::get_with(&self.db, ORG, INCIDENT)
                .await
                .unwrap()
                .unwrap()
        }

        async fn incident_events(&self) -> Vec<IncidentEvent> {
            incident_events::get_with(&self.db, ORG, INCIDENT)
                .await
                .unwrap()
        }

        async fn resolve(&self) -> IncidentRow {
            alert_incidents::update_status_by_with(
                &self.db,
                ORG,
                INCIDENT,
                "resolved",
                Some(APPROVER),
            )
            .await
            .unwrap()
        }

        async fn record_failover(&self) {
            use config::meta::alerts::incidents::{IncidentEvent, IncidentEventType};

            let txn = self.db.begin().await.unwrap();
            let row = alert_incidents::get_locked(&txn, ORG, INCIDENT)
                .await
                .unwrap()
                .unwrap();
            let at = (14 * 60 + 21) * 60 * 1_000_000i64;
            let mut active: incidents::ActiveModel = row.into();
            active.fix_attempt_id = Set(Some("failover".into()));
            active.fix_applied_by = Set(Some("Priya".into()));
            active.fix_applied_at = Set(Some(at));
            active.update(&txn).await.unwrap();
            infra::table::incident_events::append_in(
                &txn,
                ORG,
                INCIDENT,
                IncidentEvent {
                    timestamp: at,
                    seq: 0,
                    event_type: IncidentEventType::FixApplied {
                        transition_id: None,
                        attempt_id: "failover".into(),
                        summary: "Traffic moved to the standby".into(),
                        kind: "failover".into(),
                        option_key: None,
                        command: None,
                        source_ref: None,
                        observed_ref: None,
                        watch_refused: None,
                        provenance: None,
                        omitted_signals: Vec::new(),
                        actor: "Priya".into(),
                    },
                },
            )
            .await
            .unwrap();
            txn.commit().await.unwrap();
        }

        async fn steps(&self) -> Vec<StepRow> {
            Steps::find().all(&self.db).await.unwrap()
        }

        /// (state, error) of each step of `revision`, by seq, leaving out held rows.
        async fn states(&self, revision: i32) -> Vec<(String, Option<String>)> {
            let mut rows: Vec<StepRow> = self
                .steps()
                .await
                .into_iter()
                .filter(|s| s.revision == revision && s.option_id.is_some())
                .collect();
            rows.sort_by_key(|s| s.seq);
            rows.into_iter().map(|s| (s.state, s.error)).collect()
        }

        fn cancels(&self) -> usize {
            self.turns.cancelled.lock().unwrap().len()
        }
    }

    fn test_connection(fingerprint: &str) -> FixtureConnection {
        FixtureConnection(Some(AutoResolveConnection {
            id: "c1".into(),
            name: "github".into(),
            url: URL.into(),
            read_headers: HashMap::from([("Authorization".into(), "R".into())]),
            write_headers: HashMap::from([("Authorization".into(), "W".into())]),
            fingerprint: fingerprint.into(),
        }))
    }

    fn step(tool: &str, arguments: Value, refs: Vec<StepRef>) -> StepInput {
        StepInput {
            connection: "github".into(),
            tool: tool.into(),
            kind: StepKind::Change,
            arguments,
            refs,
            reason: "needed".into(),
            tool_def_hash: DEF.into(),
            preview: None,
        }
    }

    /// Step 1 reads the head commit; step 2 tags the sha step 1 returned.
    fn head_then_tag() -> Vec<StepInput> {
        let sha = StepRef {
            arg_path: "/sha".into(),
            from_step: 1,
            result_path: "/head/sha".into(),
        };
        vec![
            step("get_head", json!({"repo": "x"}), vec![]),
            step("create_tag", json!({"sha": null}), vec![sha]),
        ]
    }

    fn row(seq: i32, s: &StepInput) -> NewStep {
        NewStep {
            id: format!("s{seq}"),
            org: ORG.into(),
            run_id: RUN.into(),
            revision: 1,
            option_id: Some("A".into()),
            seq,
            kind: s.kind.as_str().into(),
            connection_id: "c1".into(),
            connection_name: s.connection.clone(),
            tool: s.tool.clone(),
            arguments: s.arguments.to_string(),
            refs: serde_json::to_string(&s.refs).unwrap(),
            args_hash: args_hash(&s.arguments, &s.refs),
            reason: s.reason.clone(),
            preview: None,
            tool_def_hash: s.tool_def_hash.clone(),
            connection_fingerprint: Some(FP.into()),
            state: StepState::Approved,
            result: None,
            result_raw: None,
            consumed_at_us: None,
            finished_at_us: None,
            created_at_us: 1,
        }
    }

    fn call(tool: &str, arguments: Value) -> ConsumeRequest {
        ConsumeRequest {
            connection: "github".into(),
            tool: tool.into(),
            arguments,
            upstream_url: URL.into(),
            tool_def_hash: DEF.into(),
        }
    }

    fn run_with(step_id: &str, arguments: Value) -> ConsumeResponse {
        ConsumeResponse::Run {
            step_id: step_id.into(),
            arguments,
            headers: HashMap::from([("Authorization".into(), "W".into())]),
        }
    }

    fn state(name: &str, error: Option<&str>) -> (String, Option<String>) {
        (name.to_string(), error.map(str::to_string))
    }

    #[tokio::test]
    async fn repeated_approval_takes_ownership_and_launches_once() {
        let h = Harness::linked().await;
        assert!(matches!(
            h.approve(None, false).await,
            Err(ApproveError::NeedsOwnership)
        ));
        let (first, second) = tokio::join!(h.approve(None, true), h.approve(None, true));
        assert!(first.is_ok() && second.is_ok(), "{first:?}, {second:?}");
        let row = h.incident().await;
        assert_eq!(row.assigned_to.as_deref(), Some(APPROVER));
        let attempt = history_attempt(&h.run().await).unwrap();
        assert_eq!(attempt.option_id.as_deref(), Some("A"));
        let binding = attempt.incident_binding.unwrap();
        assert_eq!(binding.lifecycle_epoch, row.lifecycle_epoch);
        assert_eq!(binding.seen_attempt_id, None);
        assert_eq!(binding.approved_by, APPROVER);
        assert_eq!(h.turns.executed.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn incident_approval_reports_missing_rights() {
        let mut h = Harness::linked().await;
        h.facts.is_admin = false;
        assert!(matches!(
            h.approve(None, true).await,
            Err(ApproveError::MissingRight { right, .. }) if right == "connection:c1"
        ));
        h.facts.is_admin = true;
        h.facts.can_write.store(false, Ordering::Relaxed);
        assert!(matches!(
            h.approve(None, true).await,
            Err(ApproveError::MissingRight { right, .. }) if right == "incident_write"
        ));
        h.facts.can_write.store(true, Ordering::Relaxed);
        h.facts.unreadable = Some("recovery");
        assert!(matches!(
            h.approve(None, true).await,
            Err(ApproveError::MissingRight { right, .. }) if right == "source:recovery"
        ));
        assert!(h.incident().await.assigned_to.is_none());
        assert_eq!(h.run().await.state, "waiting_approval");
    }

    #[tokio::test]
    async fn lifecycle_changes_refuse_the_first_change() {
        for action in ["resolve", "reopen", "merge", "case"] {
            let h = Harness::linked().await;
            h.approve(None, true).await.unwrap();
            if matches!(action, "resolve" | "reopen") {
                h.resolve().await;
            }
            if action == "reopen" {
                alert_incidents::update_status_by_with(&h.db, ORG, INCIDENT, "open", None)
                    .await
                    .unwrap();
            }
            if matches!(action, "merge" | "case") {
                let row = h.incident().await;
                let mut active: incidents::ActiveModel = row.into();
                if action == "merge" {
                    active.merged_into_id = Set(Some("survivor".into()));
                } else {
                    active.security_case = Set(true);
                }
                active.update(&h.db).await.unwrap();
            }
            assert_eq!(
                h.consume(call("restart", json!({}))).await,
                refuse(INCIDENT_MOVED),
                "{action}"
            );
            let run = h.run().await;
            assert_eq!(run.state, "no_change", "{action}");
            assert_eq!(run.error.as_deref(), Some(INCIDENT_MOVED), "{action}");
            assert_eq!(h.states(1).await, [state("not_run", None)], "{action}");
        }
    }

    #[tokio::test]
    async fn a_case_cannot_be_approved() {
        let h = Harness::linked().await;
        let mut active: incidents::ActiveModel = h.incident().await.into();
        active.security_case = Set(true);
        active.update(&h.db).await.unwrap();
        assert!(matches!(
            h.approve(None, true).await,
            Err(ApproveError::SecurityCase)
        ));
        assert!(h.incident().await.assigned_to.is_none());
        assert_eq!(h.states(1).await, [state("proposed", None)]);
    }

    #[tokio::test]
    async fn a_failover_after_approval_needs_a_new_confirmation() {
        let h = Harness::linked().await;
        h.approve(None, true).await.unwrap();
        let fingerprint = h.run().await.plan_fingerprint;
        h.record_failover().await;
        let message = "Priya recorded a failover at 14:21 after you approved; approve again";
        assert_eq!(
            h.consume(call("restart", json!({}))).await,
            ConsumeResponse::Hold {
                message: message.into(),
            }
        );
        let run = h.run().await;
        assert_eq!(run.state, "waiting_approval");
        assert_eq!(run.error.as_deref(), Some(message));
        assert_eq!(run.plan_fingerprint, fingerprint);
        assert_eq!(h.states(1).await, [state("proposed", None)]);
        let Err(ApproveError::Supersede {
            current_attempt: Some(attempt),
        }) = h.approve(None, false).await
        else {
            panic!("confirmation must name the current attempt");
        };
        assert_eq!(attempt.attempt_id, "failover");
        assert_eq!(attempt.kind.as_deref(), Some("failover"));
        assert_eq!(
            attempt.summary.as_deref(),
            Some("Traffic moved to the standby")
        );
        h.approve(Some("failover"), false).await.unwrap();
        let binding = history_attempt(&h.run().await)
            .unwrap()
            .incident_binding
            .unwrap();
        assert_eq!(binding.seen_attempt_id.as_deref(), Some("failover"));
        assert_eq!(
            binding.confirm_supersede_attempt_id,
            binding.seen_attempt_id
        );
        assert_eq!(
            h.consume(call("restart", json!({}))).await,
            run_with("s1", json!({}))
        );
    }

    #[tokio::test]
    async fn a_revoked_incident_write_grant_reopens_approval() {
        let mut dry_run = step("preview_restart", json!({}), vec![]);
        dry_run.kind = StepKind::DryRun;
        let h = Harness::build(
            vec![dry_run, step("restart", json!({}), vec![])],
            test_connection(FP),
            true,
        )
        .await;
        h.approve(None, true).await.unwrap();
        h.consume(call("preview_restart", json!({}))).await;
        h.record_ok("s1", json!({"ok": true})).await;
        let fingerprint = h.run().await.plan_fingerprint;
        h.facts.can_write.store(false, Ordering::Relaxed);
        assert_eq!(
            h.consume(call("restart", json!({}))).await,
            ConsumeResponse::Hold {
                message: LOST_WRITE.into(),
            }
        );
        let run = h.run().await;
        assert_eq!(run.state, "waiting_approval");
        assert_eq!(run.plan_fingerprint, fingerprint);
        assert_eq!(
            h.states(1).await,
            [state("proposed", None), state("proposed", None)]
        );
        assert!(
            h.steps()
                .await
                .iter()
                .all(|step| step.consumed_at_us.is_none()
                    && step.result.is_none()
                    && step.result_raw.is_none())
        );
    }

    #[tokio::test]
    async fn a_carried_change_does_not_bypass_a_later_approval_fence() {
        let h = Harness::build(
            vec![
                step("restart", json!({}), vec![]),
                step("verify", json!({}), vec![]),
            ],
            test_connection(FP),
            true,
        )
        .await;
        h.approve(None, true).await.unwrap();
        h.consume(call("restart", json!({}))).await;
        h.record_ok("s1", json!({"ok": true})).await;
        assert!(matches!(
            h.consume(call("refresh", json!({}))).await,
            ConsumeResponse::Hold { .. }
        ));
        let attempt = h.incident().await.fix_attempt_id.unwrap();
        h.approve(Some(&attempt), false).await.unwrap();
        h.resolve().await;
        assert_eq!(
            h.consume(call("verify", json!({}))).await,
            refuse(INCIDENT_MOVED)
        );
        assert_eq!(
            h.states(2).await,
            [
                state("done", None),
                state("not_run", None),
                state("not_run", None)
            ]
        );
    }

    #[tokio::test]
    async fn a_replaced_turn_cannot_consume_or_report_a_step() {
        let h = Harness::linked().await;
        h.approve(None, true).await.unwrap();
        let current = h.turn().await;
        let stale = RunTurn {
            tst: current.tst.map(|time| time - 1),
            ..current
        };
        assert!(matches!(
            consume_with(&h.seams(), ORG, RUN, call("restart", json!({})), stale).await,
            Err(AutoResolveError::StaleTurn)
        ));
        h.consume(call("restart", json!({}))).await;
        let input = StepResultInput {
            ok: true,
            unknown: false,
            result: None,
            error: None,
        };
        assert!(matches!(
            record_result_with(&h.seams(), ORG, RUN, "s1", input, stale).await,
            Err(AutoResolveError::StaleTurn)
        ));
        assert_eq!(h.states(1).await, [state("running", None)]);
    }

    #[tokio::test]
    async fn handout_uses_the_live_path_with_incidents_v2_off() {
        let mut h = Harness::linked().await;
        h.facts.fenced = false;
        h.facts.can_write.store(false, Ordering::Relaxed);
        h.approve(None, false).await.unwrap();
        assert!(history_attempt(&h.run().await).is_none());
        h.resolve().await;
        assert_eq!(
            h.consume(call("restart", json!({}))).await,
            run_with("s1", json!({}))
        );
        h.record_ok("s1", json!({"ok": true})).await;
        assert_eq!(h.run().await.state, RunState::Checking.as_str());
        assert!(h.run().await.attempt_id.is_none());
        assert!(h.incident().await.fix_attempt_id.is_none());
        assert!(h.incident_events().await.iter().all(|event| !matches!(
            event.event_type,
            IncidentEventType::AutoResolveStarted { .. }
                | IncidentEventType::AutoResolveApproved { .. }
                | IncidentEventType::AutoResolveApplying { .. }
                | IncidentEventType::AutoResolveEnded { .. }
        )));
    }

    #[tokio::test]
    async fn first_incident_change_appends_applying_once() {
        let h = Harness::linked().await;
        h.approve(None, true).await.unwrap();
        assert_eq!(
            h.consume(call("restart", json!({}))).await,
            run_with("s1", json!({}))
        );
        assert_eq!(
            h.consume(call("restart", json!({}))).await,
            refuse(ALREADY_RAN)
        );
        let events = h.incident_events().await;
        let applying: Vec<_> = events
            .iter()
            .filter(|event| {
                matches!(
                    &event.event_type,
                    IncidentEventType::AutoResolveApplying { run_id, revision: 1, step_id, .. }
                        if run_id == RUN && step_id == "s1"
                )
            })
            .collect();
        assert_eq!(applying.len(), 1);
        assert!(h.incident().await.fix_attempt_id.is_none());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn incident_slack_approval_wins_over_page_and_redraws_the_approvals_card() {
        use config::meta::autoresolve::ApprovedVia;
        use o2_enterprise::enterprise::slack::autoresolve::SlackRef;

        let h = Harness::linked().await;
        h.facts
            .acknowledge(&h.incident().await, APPROVER)
            .await
            .unwrap();
        let pending = h.run().await;
        let mut active: infra::table::entity::autoresolve_runs::ActiveModel =
            pending.clone().into();
        active.approval_channel = Set("slack".into());
        active.slack_ref = Set(Some(
            serde_json::to_string(&SlackRef {
                installation_id: "installation".into(),
                channel: "approvals-channel".into(),
                ts: "12.00".into(),
                ..Default::default()
            })
            .unwrap(),
        ));
        active.update(&h.db).await.unwrap();
        let input = |revision| ApproveInput {
            option_id: "A",
            decision: DecisionSource::SlackIncident(revision),
            confirm_supersede_attempt_id: None,
            take_ownership: false,
        };
        let rev = i64::from(pending.revision);
        assert!(matches!(
            approve_with(&h.seams(), ORG, RUN, APPROVER, input(rev - 1)).await,
            Err(ApproveError::PlanChanged)
        ));
        approve_with(&h.seams(), ORG, RUN, APPROVER, input(rev))
            .await
            .unwrap();
        assert!(matches!(
            h.approve(None, false).await,
            Err(ApproveError::NotWaiting)
        ));
        assert_eq!(h.turns.executed.lock().unwrap().len(), 1);
        let run = h.run().await;
        assert_eq!(run.approved_by.as_deref(), Some(APPROVER));
        assert_eq!(
            history_attempt(&run).unwrap().approved_via,
            ApprovedVia::SlackIncident
        );
        crate::autoresolve::chat::tests::assert_approvals_redraw(&h.db, run, APPROVER).await;
    }

    #[tokio::test]
    async fn resolve_preserves_the_in_flight_step_and_records_its_late_result_once() {
        let h = Harness::build(
            vec![
                step("restart", json!({}), vec![]),
                step("verify", json!({}), vec![]),
            ],
            test_connection(FP),
            true,
        )
        .await;
        scheduler::create_scheduled_jobs_for_test(&h.db)
            .await
            .unwrap();
        h.approve(None, true).await.unwrap();
        h.consume(call("restart", json!({}))).await;
        let before = h.resolve().await;
        let txn = h.db.begin().await.unwrap();
        let run = autoresolve_runs::locked(&txn, ORG, RUN)
            .await
            .unwrap()
            .unwrap();
        alert_incidents::get_locked(&txn, ORG, INCIDENT)
            .await
            .unwrap()
            .unwrap();
        let stopped = autoresolve_runs::stop_for_lifecycle_in(
            &txn,
            &run,
            LifecycleStop::Resolved(before.resolved_at.unwrap()),
            now_micros(),
        )
        .await
        .unwrap();
        assert!(stopped.is_none());
        txn.commit().await.unwrap();
        assert_eq!(h.run().await.state, "proceeding");
        assert_eq!(
            h.states(1).await,
            [state("running", None), state("not_run", None)]
        );
        assert_eq!(
            autoresolve_steps::count_running_with(&h.db, ORG, RUN)
                .await
                .unwrap(),
            1
        );

        let old_turn = h.turn().await;
        h.record_ok("s1", json!({"ok": true})).await;
        let input = StepResultInput {
            ok: true,
            unknown: false,
            result: None,
            error: None,
        };
        assert!(matches!(
            finish_step_result(&h.seams(), ORG, RUN, "s1", input, old_turn).await,
            Err(AutoResolveError::StaleTurn)
        ));
        let run = h.run().await;
        assert_eq!(run.state, "outcome_unknown");
        assert!(run.attempt_id.is_none());
        assert!(h.incident().await.fix_attempt_id.is_none());
        let events = h.incident_events().await;
        assert_eq!(
            events
                .iter()
                .filter(|event| matches!(&event.event_type,
            IncidentEventType::AutoResolveLateResult { run_id, step_id, outcome: StepState::Done }
                if run_id == RUN && step_id == "s1"))
                .count(),
            1
        );
        assert!(
            !events
                .iter()
                .any(|event| matches!(event.event_type, IncidentEventType::FixApplied { .. }))
        );
        assert!(
            scheduler::is_pending_with(
                &h.db,
                ORG,
                TriggerModule::IncidentHousekeeping,
                &HousekeepingKind::Notify(INCIDENT.into(), "late-result-s1".into()).key(),
            )
            .await
            .unwrap()
        );
    }

    #[tokio::test]
    async fn case_flip_fences_a_running_steps_result_before_the_consumer() {
        use infra::table::entity::rca_runs;
        let h = Harness::linked().await;
        let backend = h.db.get_database_backend();
        let schema = Schema::new(backend);
        h.db.execute(backend.build(&schema.create_table_from_entity(rca_runs::Entity)))
            .await
            .unwrap();
        h.approve(None, true).await.unwrap();
        assert_eq!(
            h.consume(call("restart", json!({}))).await,
            run_with("s1", json!({}))
        );
        let turn = h.turn().await;
        alert_incidents::mark_security_case_with(&h.db, ORG, INCIDENT)
            .await
            .unwrap();
        let input = StepResultInput {
            ok: true,
            unknown: false,
            result: None,
            error: None,
        };
        assert!(matches!(
            finish_step_result(&h.seams(), ORG, RUN, "s1", input, turn).await,
            Err(AutoResolveError::StaleTurn)
        ));
        assert!(h.incident().await.fix_attempt_id.is_none());
        assert_eq!(h.states(1).await, [state("running", None)]);
    }

    #[tokio::test]
    async fn reopen_starts_no_turn_and_a_person_can_replan_the_declined_run() {
        let h = Harness::linked().await;
        let row = h.resolve().await;
        let txn = h.db.begin().await.unwrap();
        let run = autoresolve_runs::locked(&txn, ORG, RUN)
            .await
            .unwrap()
            .unwrap();
        let locked = alert_incidents::get_locked(&txn, ORG, INCIDENT)
            .await
            .unwrap()
            .unwrap();
        let closed = autoresolve_runs::stop_for_lifecycle_in(
            &txn,
            &run,
            LifecycleStop::Resolved(row.resolved_at.unwrap()),
            now_micros(),
        )
        .await
        .unwrap();
        assert_eq!(closed, Some(RunState::Declined));
        let at = now_micros();
        let event = IncidentEvent {
            timestamp: at,
            seq: 0,
            event_type: IncidentEventType::Reopened {
                transition_id: Some("manual-reopen".into()),
                user_id: APPROVER.into(),
                reason: config::meta::alerts::incidents::MANUAL_REOPEN_REASON.into(),
            },
        };
        alert_incidents::reopen_in(&txn, locked, Some(event), at)
            .await
            .unwrap();
        txn.commit().await.unwrap();
        assert_eq!(h.run().await.state, "declined");
        assert_eq!(*h.turns.planned.lock().unwrap(), 0);
        replan_with(&h.seams(), ORG, RUN, APPROVER, ReplanInput::default())
            .await
            .unwrap();
        assert_eq!(h.run().await.state, "investigating");
        assert_eq!(*h.turns.planned.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn relapse_from_two_scheduler_claims_starts_one_replan_after_lease_expiry() {
        let (h, activity) =
            recovery_replan_fixture(RunState::Worked, ActivityKind::RecoveryRelapsed).await;
        cursors::ActiveModel {
            org_id: Set(ORG.into()),
            incident_id: Set(INCIDENT.into()),
            consumer: Set(Consumer::AutoResolve.as_str().into()),
            n: Set(0),
            attempts: Set(0),
            next_at: Set(0),
            updated_at: Set(0),
            ..Default::default()
        }
        .insert(&h.db)
        .await
        .unwrap();
        let first = Lease {
            org: ORG,
            incident: INCIDENT,
            consumer: Consumer::AutoResolve,
            owner: "node-a",
        };
        let second = Lease {
            owner: "node-b",
            ..first
        };
        let expiry = 61 * 1_000_000;
        assert_eq!(
            incident_activity::claim(&h.db, &first, 1).await.unwrap(),
            Some(0)
        );
        assert_eq!(
            incident_activity::claim(&h.db, &second, 2).await.unwrap(),
            None
        );
        assert_eq!(
            incident_activity::claim(&h.db, &second, expiry)
                .await
                .unwrap(),
            Some(0)
        );
        let seams = h.seams();
        let (previous, replay) = tokio::join!(
            replan_from_activity(&seams, &activity),
            replan_from_activity(&seams, &activity),
        );
        previous.unwrap();
        replay.unwrap();
        assert!(
            !incident_activity::advance(&h.db, &first, activity.n, expiry)
                .await
                .unwrap()
        );
        assert!(
            incident_activity::advance(&h.db, &second, activity.n, expiry)
                .await
                .unwrap()
        );
        assert_eq!(*h.turns.planned.lock().unwrap(), 1);
        assert_eq!(recovery_effect(&h).await.as_deref(), Some("started"));
        let run = h.run().await;
        assert_eq!(run.state, "investigating");
        let attempt = history_attempt(&run).unwrap();
        assert_eq!(attempt.replanned_by.as_deref(), Some("system:relapse"));
        assert_eq!(
            attempt.replan_note.as_deref(),
            Some("Errors returned at 14:54 after recovery was verified at 14:24")
        );
    }

    #[tokio::test]
    async fn fourth_replan_in_a_day_is_capped() {
        let (h, activity) =
            recovery_replan_fixture(RunState::Worked, ActivityKind::RecoveryRelapsed).await;
        for id in ["earlier-a", "earlier-b", "earlier-c"] {
            assert!(
                effects::claim_in(
                    &h.db,
                    ORG,
                    INCIDENT,
                    id,
                    RUN,
                    EffectOutcome::Started,
                    now_micros()
                )
                .await
                .unwrap()
            );
        }
        replan_from_activity(&h.seams(), &activity).await.unwrap();
        assert_eq!(recovery_effect(&h).await.as_deref(), Some("skipped_cap"));
        assert_eq!(h.run().await.state, "worked");
        assert_eq!(*h.turns.planned.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn busy_run_consumes_the_relapse_without_starting_a_plan() {
        let (h, activity) =
            recovery_replan_fixture(RunState::Proceeding, ActivityKind::RecoveryRelapsed).await;
        replan_from_activity(&h.seams(), &activity).await.unwrap();
        assert_eq!(recovery_effect(&h).await.as_deref(), Some("skipped_busy"));
        assert_eq!(h.run().await.state, "proceeding");
        assert_eq!(*h.turns.planned.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn disabled_setting_and_disabled_v2_start_nothing() {
        let (mut h, activity) =
            recovery_replan_fixture(RunState::Worked, ActivityKind::RecoveryRelapsed).await;
        h.facts.fenced = false;
        replan_from_activity(&h.seams(), &activity).await.unwrap();
        assert!(recovery_effect(&h).await.is_none());
        h.facts.fenced = true;
        system_settings::ActiveModel {
            scope: Set("org".into()),
            org_id: Set(Some(ORG.into())),
            setting_key: Set(AUTORESOLVE_REPLAN_ON_RELAPSE.into()),
            setting_value: Set(json!(false)),
            created_at: Set(1),
            updated_at: Set(1),
            ..Default::default()
        }
        .insert(&h.db)
        .await
        .unwrap();
        replan_from_activity(&h.seams(), &activity).await.unwrap();
        assert!(recovery_effect(&h).await.is_none());
        assert_eq!(h.run().await.state, "worked");
        assert_eq!(*h.turns.planned.lock().unwrap(), 0);
    }

    #[tokio::test]
    async fn worse_replans_and_queues_the_lead_notice_with_the_claim() {
        let (h, activity) =
            recovery_replan_fixture(RunState::Worked, ActivityKind::RecoveryWorse).await;
        replan_from_activity(&h.seams(), &activity).await.unwrap();
        replan_from_activity(&h.seams(), &activity).await.unwrap();
        assert_eq!(recovery_effect(&h).await.as_deref(), Some("started"));
        assert_eq!(*h.turns.planned.lock().unwrap(), 1);
        assert_eq!(
            history_attempt(&h.run().await)
                .unwrap()
                .replan_note
                .as_deref(),
            Some("Metrics are worse than before the change; propose an undo")
        );
        assert!(
            scheduler::is_pending_with(
                &h.db,
                ORG,
                TriggerModule::IncidentHousekeeping,
                &HousekeepingKind::Notify(INCIDENT.into(), "recovery-transition".into()).key(),
            )
            .await
            .unwrap()
        );
    }

    #[tokio::test]
    async fn resolve_at_held_ends_automatic_replanning_for_that_watch() {
        let (h, activity) =
            recovery_replan_fixture(RunState::Worked, ActivityKind::RecoveryRelapsed).await;
        let check = incident_recovery_checks::list(&h.db, ORG, INCIDENT)
            .await
            .unwrap()
            .remove(0);
        let mut check: recovery_checks::ActiveModel = check.into();
        check.state = Set("held".into());
        check.update(&h.db).await.unwrap();
        h.resolve().await;
        replan_from_activity(&h.seams(), &activity).await.unwrap();
        assert!(recovery_effect(&h).await.is_none());
        assert_eq!(*h.turns.planned.lock().unwrap(), 0);
    }

    async fn recovery_effect(h: &Harness) -> Option<String> {
        effects::get_by_key(&h.db, ORG, &replan_effect_key(ATTEMPT, GENERATION))
            .await
            .unwrap()
            .map(|effect| effect.outcome)
    }

    async fn recovery_replan_fixture(
        state: RunState,
        kind: ActivityKind,
    ) -> (Harness, activities::Model) {
        let h = Harness::linked().await;
        h.approve(None, true).await.unwrap();
        let backend = h.db.get_database_backend();
        let schema = Schema::new(backend);
        for table in [
            schema.create_table_from_entity(autoresolve_incident_effects::Entity),
            schema.create_table_from_entity(system_settings::Entity),
            schema.create_table_from_entity(cursors::Entity),
        ] {
            h.db.execute(backend.build(&table)).await.unwrap();
        }
        h.db.execute_unprepared(
            "CREATE UNIQUE INDEX effects_key ON autoresolve_incident_effects (org, effect_key)",
        )
        .await
        .unwrap();
        scheduler::create_scheduled_jobs_for_test(&h.db)
            .await
            .unwrap();
        let verified_at = (14 * 60 + 24) * 60 * 1_000_000;
        let occurred_at = verified_at + 30 * 60 * 1_000_000;
        let worse = kind == ActivityKind::RecoveryWorse;
        let mut row: incidents::ActiveModel = h.incident().await.into();
        row.fix_attempt_id = Set(Some(ATTEMPT.into()));
        row.update(&h.db).await.unwrap();
        let run = h.run().await;
        let txn = h.db.begin().await.unwrap();
        assert!(
            autoresolve_runs::set_attempt_in(&txn, &run, ATTEMPT, occurred_at, 0)
                .await
                .unwrap()
        );
        if state != RunState::Proceeding {
            assert!(
                autoresolve_runs::set_state_with(
                    &txn,
                    ORG,
                    RUN,
                    &[RunState::Proceeding],
                    state,
                    RunPatch {
                        updated_at_us: occurred_at,
                        ..Default::default()
                    },
                )
                .await
                .unwrap()
            );
        }
        incident_recovery_checks::insert_in(
            &txn,
            recovery_checks::Model {
                id: "check".into(),
                org_id: ORG.into(),
                incident_id: INCIDENT.into(),
                attempt_id: ATTEMPT.into(),
                generation: GENERATION,
                state: "checking".into(),
                verified_at: Some(verified_at),
                worse_at: worse.then_some(occurred_at),
                ..Default::default()
            },
            occurred_at,
        )
        .await
        .unwrap();
        append_recovery_fixture_events(&txn, verified_at, occurred_at, worse).await;
        txn.commit().await.unwrap();
        (
            h,
            activities::Model {
                id: "activity".into(),
                org_id: ORG.into(),
                incident_id: INCIDENT.into(),
                n: 1,
                kind: kind.as_str().into(),
                occurred_at,
                actor_kind: "system".into(),
                actor_id: None,
                snapshot: "{}".into(),
                detail: Some(if worse { RUN } else { "recovery-transition" }.into()),
                root_id: "activity".into(),
                depth: 0,
                created_at: occurred_at,
            },
        )
    }

    async fn append_recovery_fixture_events(
        txn: &DatabaseTransaction,
        verified_at: i64,
        occurred_at: i64,
        worse: bool,
    ) {
        let event = if worse {
            IncidentEventType::RecoveryWorse {
                transition_id: "recovery-transition".into(),
                check_id: "check".into(),
                attempt_id: ATTEMPT.into(),
                generation: GENERATION,
            }
        } else {
            IncidentEventType::RecoveryRelapsed {
                transition_id: "recovery-transition".into(),
                check_id: "check".into(),
                phase: RecoveryRelapsePhase::HeldWatch,
                attempt_id: Some(ATTEMPT.into()),
                generation: Some(GENERATION),
            }
        };
        for (timestamp, event_type) in [
            (
                verified_at - 1,
                IncidentEventType::FixApplied {
                    transition_id: None,
                    attempt_id: ATTEMPT.into(),
                    summary: "Fix".into(),
                    kind: "change".into(),
                    option_key: Some("A".into()),
                    command: None,
                    source_ref: None,
                    observed_ref: None,
                    watch_refused: None,
                    provenance: Some(FixProvenance {
                        source: "autoresolve".into(),
                        run_id: RUN.into(),
                        revision: 1,
                        option_id: "A".into(),
                        executor: "system:autoresolve".into(),
                    }),
                    omitted_signals: Vec::new(),
                    actor: APPROVER.into(),
                },
            ),
            (
                verified_at,
                IncidentEventType::RecoveryVerified {
                    transition_id: "verified".into(),
                    attempt_id: Some(ATTEMPT.into()),
                    generation: Some(GENERATION - 1),
                },
            ),
            (occurred_at, event),
        ] {
            incident_events::append_in(
                txn,
                ORG,
                INCIDENT,
                IncidentEvent {
                    timestamp,
                    seq: 0,
                    event_type,
                },
            )
            .await
            .unwrap();
        }
    }

    #[tokio::test]
    async fn confirmed_change_supersedes_the_approved_attempt_only_after_done() {
        let h = Harness::linked().await;
        h.record_failover().await;
        h.approve(Some("failover"), true).await.unwrap();
        assert!(h.run().await.attempt_id.is_none());
        assert_eq!(
            h.consume(call("restart", json!({}))).await,
            run_with("s1", json!({}))
        );
        assert!(h.run().await.attempt_id.is_none());
        assert_eq!(
            h.incident().await.fix_attempt_id.as_deref(),
            Some("failover")
        );

        h.record_ok("s1", json!({"ok": true})).await;
        let run = h.run().await;
        let attempt = run.attempt_id.as_deref().unwrap();
        let incident = h.incident().await;
        assert_eq!(run.state, RunState::Checking.as_str());
        assert_eq!(incident.fix_attempt_id.as_deref(), Some(attempt));
        assert_eq!(incident.fix_applied_by.as_deref(), Some(APPROVER));
        assert!(
            incident_recovery_checks::list(&h.db, ORG, INCIDENT)
                .await
                .unwrap()
                .is_empty()
        );

        retry_recording(&h.db, &run).await.unwrap();
        let events = h.incident_events().await;
        let superseded: Vec<_> = events
            .iter()
            .filter_map(|event| match &event.event_type {
                IncidentEventType::FixSuperseded {
                    superseded_attempt_id,
                    ..
                } => Some(superseded_attempt_id.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(superseded, ["failover"]);
        let applied: Vec<_> = events
            .iter()
            .filter_map(|event| match &event.event_type {
                IncidentEventType::FixApplied {
                    provenance: Some(provenance),
                    source_ref,
                    actor,
                    watch_refused,
                    attempt_id,
                    ..
                } => Some((provenance, source_ref, actor, watch_refused, attempt_id)),
                _ => None,
            })
            .collect();
        let [(provenance, source_ref, actor, watch_refused, attempt_id)] = applied.as_slice()
        else {
            panic!("{applied:?}");
        };
        assert_eq!(attempt_id.as_str(), attempt);
        assert_eq!(actor.as_str(), APPROVER);
        assert_eq!(source_ref.as_deref(), Some("autoresolve:run1:1:A"));
        assert_eq!(watch_refused.as_deref(), Some("no_signal"));
        assert_eq!(provenance.run_id, RUN);
        assert_eq!(provenance.revision, 1);
        assert_eq!(provenance.option_id, "A");
        assert_eq!(provenance.source, "autoresolve");
        assert_eq!(provenance.executor, "system:autoresolve");
    }

    #[tokio::test]
    async fn concurrent_replays_record_a_committed_change_once() {
        let h = Harness::linked().await;
        h.approve(None, true).await.unwrap();
        h.consume(call("restart", json!({}))).await;
        assert!(h.incident().await.fix_attempt_id.is_none());
        let result = StepResultInput {
            ok: true,
            unknown: false,
            error: None,
            result: None,
        };
        let (_, followup) = finish_step_result(&h.seams(), ORG, RUN, "s1", result, h.turn().await)
            .await
            .unwrap();
        assert!(matches!(followup, ResultFollowup::RecordAttempt));
        let before = h.run().await;
        assert_eq!(before.state, RunState::Proceeding.as_str());
        assert_eq!(h.states(1).await, [state("done", None)]);
        assert!(before.attempt_id.is_none());
        assert!(h.incident().await.fix_attempt_id.is_none());

        let candidates = autoresolve_runs::recordable_runs(&h.db, &before.region, None, 10)
            .await
            .unwrap();
        let [candidate] = candidates.as_slice() else {
            panic!("{candidates:?}");
        };
        let barriers = Barriers::new();
        barriers.arm("autoresolve.before_attempt_lock", 2);
        let (first, second) = tokio::join!(
            barriers.run(retry_recording(&h.db, candidate)),
            barriers.run(retry_recording(&h.db, candidate)),
        );
        first.unwrap();
        second.unwrap();
        barriers.assert_all_met();
        let after = h.run().await;
        assert_eq!(after.state, RunState::Checking.as_str());
        assert!(after.attempt_id.is_some());
        assert_eq!(after.attempt_id, h.incident().await.fix_attempt_id);
        assert_eq!(
            h.incident_events()
                .await
                .iter()
                .filter(|event| {
                    matches!(event.event_type, IncidentEventType::FixApplied { .. })
                })
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn replay_records_a_confirmed_change_after_the_turn_ends() {
        let h = Harness::linked().await;
        h.approve(None, true).await.unwrap();
        h.consume(call("restart", json!({}))).await;
        let result = StepResultInput {
            ok: true,
            unknown: false,
            error: None,
            result: None,
        };
        finish_step_result(&h.seams(), ORG, RUN, "s1", result, h.turn().await)
            .await
            .unwrap();
        let txn = h.db.begin().await.unwrap();
        assert!(
            transition_with(
                &txn,
                ORG,
                RUN,
                &[RunState::Proceeding],
                RunState::Failed,
                RunPatch::default(),
            )
            .await
            .unwrap()
        );
        txn.commit().await.unwrap();
        let before = h.run().await;
        let candidates = autoresolve_runs::recordable_runs(&h.db, &before.region, None, 10)
            .await
            .unwrap();
        let [candidate] = candidates.as_slice() else {
            panic!("{candidates:?}");
        };
        retry_recording(&h.db, candidate).await.unwrap();

        let after = h.run().await;
        assert_eq!(after.state, RunState::Failed.as_str());
        assert!(after.attempt_id.is_some());
        assert_eq!(after.attempt_id, h.incident().await.fix_attempt_id);
    }

    #[tokio::test]
    async fn failed_and_unknown_first_changes_record_no_attempt() {
        for (unknown, expected) in [
            (false, RunState::StepFailed),
            (true, RunState::OutcomeUnknown),
        ] {
            let h = Harness::linked().await;
            h.approve(None, true).await.unwrap();
            h.consume(call("restart", json!({}))).await;
            let result = StepResultInput {
                ok: false,
                unknown,
                error: Some("connection lost".to_owned()),
                result: None,
            };
            record_result_with(&h.seams(), ORG, RUN, "s1", result, h.turn().await)
                .await
                .unwrap();
            let run = h.run().await;
            assert_eq!(run.state, expected.as_str());
            assert!(run.attempt_id.is_none());
            assert!(h.incident().await.fix_attempt_id.is_none());
            assert!(h.incident_events().await.iter().all(|event| !matches!(
                event.event_type,
                IncidentEventType::FixApplied { .. }
                    | IncidentEventType::AutoResolveLaterStepFailed { .. }
            )));
            if unknown {
                assert_eq!(run.error.as_deref(), Some(unknown_result(1).as_str()));
            }
        }
    }

    #[tokio::test]
    async fn a_later_change_failure_keeps_the_recorded_attempt_and_appends_an_event() {
        let h = Harness::build(
            vec![
                step("restart", json!({}), vec![]),
                step("refresh", json!({}), vec![]),
                step("reload", json!({}), vec![]),
            ],
            test_connection(FP),
            true,
        )
        .await;
        h.approve(None, true).await.unwrap();
        h.consume(call("restart", json!({}))).await;
        h.record_ok("s1", json!({"ok": true})).await;
        let attempt = h.run().await.attempt_id.unwrap();
        assert_eq!(
            h.consume(call("refresh", json!({}))).await,
            run_with("s2", json!({}))
        );
        h.record_ok("s2", json!({"ok": true})).await;
        assert_eq!(h.run().await.attempt_id.as_deref(), Some(attempt.as_str()));
        assert_eq!(
            h.consume(call("reload", json!({}))).await,
            run_with("s3", json!({}))
        );
        let result = StepResultInput {
            ok: false,
            unknown: false,
            error: Some("reload refused".to_owned()),
            result: None,
        };
        record_result_with(&h.seams(), ORG, RUN, "s3", result, h.turn().await)
            .await
            .unwrap();

        assert_eq!(h.run().await.state, RunState::StepFailed.as_str());
        assert_eq!(h.run().await.attempt_id.as_deref(), Some(attempt.as_str()));
        assert_eq!(
            h.incident().await.fix_attempt_id.as_deref(),
            Some(attempt.as_str())
        );
        assert!(h.incident_events().await.iter().any(|event| matches!(
            &event.event_type, IncidentEventType::AutoResolveLaterStepFailed { attempt_id, step_id, message }
                if attempt_id == &attempt && step_id == "s3" && message == "a later step failed"
        )));
    }

    #[tokio::test]
    async fn confirmed_result_after_the_incident_epoch_moves_records_no_attempt() {
        let h = Harness::linked().await;
        h.approve(None, true).await.unwrap();
        h.consume(call("restart", json!({}))).await;
        let result = StepResultInput {
            ok: true,
            unknown: false,
            error: None,
            result: None,
        };
        finish_step_result(&h.seams(), ORG, RUN, "s1", result, h.turn().await)
            .await
            .unwrap();
        let mut moved: incidents::ActiveModel = h.incident().await.into();
        moved.lifecycle_epoch = Set(1);
        moved.update(&h.db).await.unwrap();
        retry_recording(&h.db, &h.run().await).await.unwrap();

        assert!(h.run().await.attempt_id.is_none());
        assert!(h.incident().await.fix_attempt_id.is_none());
    }

    #[tokio::test]
    async fn approve_vs_resolve() {
        let orders = in_both_orders(|_| async {
            let h = std::sync::Arc::new(Harness::linked().await);
            h.approve(None, true).await.unwrap();
            let resolve = h.clone();
            let handout_barrier = Barriers::new();
            let resolve_barrier = Barriers::new();
            let handout_point = "handout.after_run_lock";
            let resolve_point = "alert_incidents.after_resolve_lock";
            handout_barrier.arm(handout_point, 2);
            resolve_barrier.arm(resolve_point, 2);
            (
                async move {
                    let (response, ()) = tokio::join!(
                        handout_barrier.run(h.consume(call("restart", json!({})))),
                        handout_barrier.wait(handout_point),
                    );
                    handout_barrier.assert_all_met();
                    (response, h.states(1).await, h.run().await.state)
                },
                async move {
                    let (row, ()) = tokio::join!(
                        resolve_barrier.run(resolve.resolve()),
                        resolve_barrier.wait(resolve_point),
                    );
                    resolve_barrier.assert_all_met();
                    row.status
                },
            )
        })
        .await;
        for result in orders {
            let (response, states, run_state) = result.a;
            assert_eq!(result.b, "resolved");
            match result.order {
                Order::AThenB => {
                    assert!(matches!(response, ConsumeResponse::Run { .. }));
                    assert_eq!(states, [state("running", None)]);
                    assert_eq!(run_state, "proceeding");
                }
                Order::BThenA => {
                    assert_eq!(response, refuse(INCIDENT_MOVED));
                    assert_eq!(states, [state("not_run", None)]);
                    assert_eq!(run_state, "no_change");
                }
            }
        }
    }

    #[tokio::test]
    async fn consume_runs_steps_in_order_once() {
        enum Act {
            Call(ConsumeRequest, ConsumeResponse),
            Record(&'static str, StepResultInput),
        }
        use Act::{Call, Record};
        let ended = |ok: bool, unknown: bool, error: Option<&str>| StepResultInput {
            ok,
            unknown,
            result: Some(
                json!({"structuredContent": {"head": {"sha": "abc"}, "base": {"sha": "def"}}}),
            ),
            error: error.map(str::to_string),
        };
        let branch = || call("create_branch", json!({"name": "fix"}));
        let pr = || call("open_pr", json!({"title": "Fix"}));
        let head = || call("get_head", json!({"repo": "x"}));
        let tag = || call("create_tag", json!({"sha": "zzz"}));
        let tag_from = |path: &str| {
            let sha = StepRef {
                arg_path: "/sha".into(),
                from_step: 1,
                result_path: path.into(),
            };
            step("create_tag", json!({"sha": null}), vec![sha])
        };
        let branch_then_pr = vec![
            step("create_branch", json!({"name": "fix"}), vec![]),
            step("open_pr", json!({"title": "Fix"}), vec![]),
        ];
        let two_tags = vec![
            step("get_head", json!({"repo": "x"}), vec![]),
            tag_from("/head/sha"),
            tag_from("/base/sha"),
        ];
        let leak = "https://bot:secret@github.example/x.git";
        let done = || state("done", None);
        let cases = [
            (
                "in_order",
                branch_then_pr,
                vec![
                    Call(pr(), refuse("Run step 1 first.")),
                    Call(branch(), run_with("s1", json!({"name": "fix"}))),
                    Call(branch(), refuse(ALREADY_RAN)),
                    Call(pr(), refuse(STILL_RUNNING)),
                    Record("s1", ended(true, false, None)),
                    Call(pr(), run_with("s2", json!({"title": "Fix"}))),
                    Record("s2", ended(true, false, None)),
                ],
                vec![done(), done()],
                "checking",
                0,
                None,
            ),
            (
                "same_hash",
                two_tags,
                vec![
                    Call(head(), run_with("s1", json!({"repo": "x"}))),
                    Record("s1", ended(true, false, None)),
                    Call(tag(), run_with("s2", json!({"sha": "abc"}))),
                    Call(tag(), refuse(ALREADY_RAN)),
                    Record("s2", ended(true, false, None)),
                    Call(tag(), run_with("s3", json!({"sha": "def"}))),
                    Record("s3", ended(true, false, None)),
                ],
                vec![done(), done(), done()],
                "checking",
                0,
                None,
            ),
            (
                "outcome_unknown",
                head_then_tag(),
                vec![
                    Call(head(), run_with("s1", json!({"repo": "x"}))),
                    Record("s1", ended(false, true, None)),
                ],
                vec![state("outcome_unknown", None), state("not_run", None)],
                "outcome_unknown",
                1,
                Some("Step 1 may have run; its result is unknown."),
            ),
            (
                "failed",
                head_then_tag(),
                vec![
                    Call(head(), run_with("s1", json!({"repo": "x"}))),
                    Record("s1", ended(false, false, Some(leak))),
                ],
                vec![state("failed", Some("***")), state("not_run", None)],
                "step_failed",
                1,
                None,
            ),
        ];
        for (case, steps, acts, states, run_state, cancels, run_error) in cases {
            let h = Harness::new(steps, test_connection(FP)).await;
            for (i, act) in acts.into_iter().enumerate() {
                match act {
                    Call(req, expected) => assert_eq!(h.consume(req).await, expected, "{case} {i}"),
                    Record(step_id, input) => {
                        record_result_with(&h.seams(), ORG, RUN, step_id, input, h.turn().await)
                            .await
                            .unwrap()
                    }
                }
            }
            assert_eq!(h.states(1).await, states, "{case}");
            let run = h.run().await;
            assert_eq!(run.state, run_state, "{case}");
            assert_eq!(run.error.as_deref(), run_error, "{case}");
            assert_eq!((run.revision, run.turn_deadline_us), (1, None), "{case}");
            assert_eq!(h.cancels(), cancels, "{case}");
        }
    }

    #[tokio::test]
    async fn consume_refuses_when_a_pin_moved() {
        let moved = "The MCP or tool changed since approval.";
        let removed = "The github MCP was removed after approval.";
        let unreachable = "The github MCP could not be reached.";
        let get_head = || call("get_head", json!({"repo": "x"}));
        let renamed = FixtureConnection(test_connection(FP).0.map(|c| AutoResolveConnection {
            name: "github-prod".into(),
            ..c
        }));
        let cases = [
            (
                "connection_edited",
                test_connection("conn-fp-c1-edited"),
                get_head(),
                moved,
            ),
            (
                "connection_deleted",
                FixtureConnection(None),
                get_head(),
                removed,
            ),
            ("connection_renamed", renamed, get_head(), moved),
            (
                "url_differs",
                test_connection(FP),
                ConsumeRequest {
                    upstream_url: "https://elsewhere.example/mcp".into(),
                    ..get_head()
                },
                moved,
            ),
            (
                "tool_def_hash_differs",
                test_connection(FP),
                ConsumeRequest {
                    tool_def_hash: "d2".into(),
                    ..get_head()
                },
                moved,
            ),
            (
                "mcp_unreachable",
                test_connection(FP),
                ConsumeRequest {
                    tool_def_hash: String::new(),
                    ..get_head()
                },
                unreachable,
            ),
        ];
        for (case, connections, req, message) in cases {
            let h = Harness::new(head_then_tag(), connections).await;
            let refused = h.consume(req).await;
            assert_eq!(
                serde_json::to_value(&refused).unwrap(),
                json!({"decision": "refuse", "message": message}),
                "{case}"
            );
            assert_eq!(
                h.states(1).await,
                vec![state("failed", Some(message)), state("not_run", None)],
                "{case}"
            );
            let run = h.run().await;
            assert_eq!(run.state, "step_failed", "{case}");
            assert!(run.ended_at_us.is_some(), "{case}");
            assert_eq!(h.cancels(), 1, "{case}");
        }
    }

    #[tokio::test]
    async fn unapproved_call_holds_and_asks_again() {
        let unapproved = ConsumeRequest {
            tool_def_hash: "d9".into(),
            ..call("delete_repo", json!({"repo": "x"}))
        };
        let elsewhere = ConsumeRequest {
            connection: "jira".into(),
            ..unapproved.clone()
        };
        let not_available = refuse("That MCP is not available to this run.");
        let cases = [
            ("unapproved_tool", unapproved, None),
            ("unregistered_connection", elsewhere, Some(not_available)),
        ];
        for (case, req, refused) in cases {
            let h = Harness::new(head_then_tag(), test_connection(FP)).await;
            let answer = h.consume(req).await;
            if let Some(refused) = refused {
                assert_eq!(answer, refused, "{case}");
                let approved = vec![state("approved", None), state("approved", None)];
                assert_eq!(h.states(1).await, approved, "{case}");
                assert_eq!(h.steps().await.len(), 2, "{case}");
                assert_eq!(h.run().await.state, "proceeding", "{case}");
                assert_eq!(h.cancels(), 0, "{case}");
                continue;
            }
            let message =
                "Not run: this call was not approved. The run is waiting for a new approval.";
            assert_eq!(
                serde_json::to_value(&answer).unwrap(),
                json!({"decision": "hold", "message": message}),
                "{case}"
            );
            let steps = h.steps().await;
            let held: Vec<&StepRow> = steps.iter().filter(|s| s.option_id.is_none()).collect();
            assert_eq!(held.len(), 1, "{case}");
            assert_eq!(
                (
                    held[0].state.as_str(),
                    held[0].revision,
                    held[0].tool.as_str()
                ),
                ("held", 1, "delete_repo"),
                "{case}"
            );
            let originals = vec![state("superseded", None), state("superseded", None)];
            assert_eq!(h.states(1).await, originals, "{case}");
            assert!(
                steps
                    .iter()
                    .filter(|s| s.revision == 1 && s.option_id.is_some())
                    .all(|s| s.connection_fingerprint.as_deref() == Some(FP)),
                "{case}: superseded rows keep their pin"
            );
            let mut next: Vec<&StepRow> = steps.iter().filter(|s| s.revision == 2).collect();
            next.sort_by_key(|s| s.seq);
            let shape: Vec<(i32, &str, &str, &str, bool)> = next
                .iter()
                .map(|s| {
                    let opt = s.option_id.as_deref().unwrap_or_default();
                    (
                        s.seq,
                        s.tool.as_str(),
                        s.state.as_str(),
                        opt,
                        s.connection_fingerprint.is_some(),
                    )
                })
                .collect();
            assert_eq!(
                shape,
                vec![
                    (1, "get_head", "proposed", "A", false),
                    (2, "create_tag", "proposed", "A", false),
                    (3, "delete_repo", "proposed", "A", false),
                ],
                "{case}"
            );
            assert_eq!(
                (next[2].reason.as_str(), next[2].tool_def_hash.as_str()),
                ("Not in the approved plan", "d9"),
                "{case}"
            );
            let run = h.run().await;
            assert_eq!(run.state, "waiting_approval", "{case}");
            assert_eq!(
                (run.revision, run.chosen_option_id.as_deref()),
                (2, None),
                "{case}"
            );
            assert_eq!(
                (run.approved_by.as_deref(), run.approved_at_us),
                (None, None),
                "{case}"
            );
            assert!(
                run.approval_deadline_us.is_some_and(|d| d > now_micros()),
                "{case}"
            );
            let plan: PlanInput = serde_json::from_str(run.plan.as_deref().unwrap()).unwrap();
            let tools: Vec<&str> = plan
                .options
                .iter()
                .flat_map(|o| &o.steps)
                .map(|s| s.tool.as_str())
                .collect();
            assert_eq!(tools, ["get_head", "create_tag", "delete_repo"], "{case}");
            assert!(plan.options[0].changes_production_directly, "{case}");
            assert_eq!(
                run.plan_fingerprint,
                Some(plan_fingerprint(&plan, 2)),
                "{case}"
            );
            assert_eq!(h.cancels(), 1, "{case}");
        }
    }

    #[tokio::test]
    async fn consume_fills_references_from_step_one() {
        let missing = "A value from step 1 was not found.";
        let big = "x".repeat(RESULT_CAP_BYTES);
        let log = format!("pod log\n{big}");
        let inner = json!({"api_token": "inn3rs3cret", "log": big}).to_string();
        let cases = [
            (
                "found",
                json!({"sha": "abc"}),
                log.as_str(),
                "pod log",
                run_with("s2", json!({"sha": "abc"})),
                state("running", None),
                "proceeding",
            ),
            (
                "missing",
                json!({}),
                log.as_str(),
                "pod log",
                refuse(missing),
                state("failed", Some(missing)),
                "step_failed",
            ),
            (
                "secret inside a JSON text item",
                json!({"sha": "abc"}),
                inner.as_str(),
                r#"{"api_token":"***""#,
                run_with("s2", json!({"sha": "abc"})),
                state("running", None),
                "proceeding",
            ),
        ];
        for (case, head, text, starts, expected, step_two, run_state) in cases {
            let h = Harness::new(head_then_tag(), test_connection(FP)).await;
            h.consume(call("get_head", json!({"repo": "x"}))).await;
            let result = json!({
                "content": [{"type": "text", "text": text}],
                "structuredContent": {"head": head, "api_token": "t0ps3cret", "log": big},
            });
            h.record_ok("s1", result).await;

            let tag = h.consume(call("create_tag", json!({"sha": "zzz"}))).await;
            assert_eq!(tag, expected, "{case}");
            assert_eq!(
                h.states(1).await,
                vec![state("done", None), step_two],
                "{case}"
            );
            assert_eq!(h.run().await.state, run_state, "{case}");
            let steps = h.steps().await;
            let s1 = steps.iter().find(|s| s.id == "s1").unwrap();
            let shown = s1.result.as_deref().unwrap();
            assert!(shown.len() <= RESULT_CAP_BYTES, "{case} {}", shown.len());
            assert!(shown.contains("Truncated"), "{case}");
            assert!(!shown.contains("s3cret"), "{case}: {}", &shown[..80]);
            assert!(shown.starts_with(starts), "{case}: the text, not the JSON");
            assert!(s1.result_raw.as_deref().unwrap().contains("t0ps3cret"));
        }
    }

    #[tokio::test]
    async fn a_hold_keeps_references_to_finished_steps() {
        let h = Harness::new(head_then_tag(), test_connection(FP)).await;
        h.consume(call("get_head", json!({"repo": "x"}))).await;
        h.record_ok("s1", json!({"structuredContent": {"head": {"sha": "abc"}}}))
            .await;
        let held = h.consume(call("delete_repo", json!({"repo": "x"}))).await;
        assert!(matches!(held, ConsumeResponse::Hold { .. }), "{held:?}");

        let done: Vec<(String, Option<String>)> = h.states(2).await;
        assert_eq!(done[0], state("done", None));
        let fingerprint = h.run().await.plan_fingerprint.unwrap();
        approve_with(
            &h.seams(),
            ORG,
            RUN,
            APPROVER,
            ApproveInput {
                option_id: "A",
                decision: DecisionSource::Web(Some(&fingerprint)),
                confirm_supersede_attempt_id: None,
                take_ownership: false,
            },
        )
        .await
        .unwrap();
        let steps = h.steps().await;
        let id_of = |seq: i32| {
            let s = steps
                .iter()
                .find(|s| s.revision == 2 && s.seq == seq)
                .unwrap();
            s.id.clone()
        };
        let executed = h.turns.executed.lock().unwrap().clone();
        assert_eq!(
            executed,
            vec![vec![id_of(2), id_of(3)]],
            "step 1 is not run again"
        );

        let again = h.consume(call("get_head", json!({"repo": "x"}))).await;
        assert_eq!(again, refuse("This step already ran."));
        let tag = h.consume(call("create_tag", json!({"sha": "zzz"}))).await;
        assert_eq!(tag, run_with(&id_of(2), json!({"sha": "abc"})));
    }
}
