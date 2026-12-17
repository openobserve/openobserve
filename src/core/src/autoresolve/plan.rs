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

//! Plan and outcome intake: the model's `submit_plan` and `report_outcome`, checked and stored.

use std::collections::HashMap;

use config::{
    meta::autoresolve::{
        MAX_OPTIONS, OptionInput, OutcomeInput, PlanAttempt, PlanInput, PlanReplan, PlanRevision,
        RunState, StepKind, StepState, Verdict, args_hash, capitalized, named_mcp,
        plan_fingerprint, plans_refused_text, without_call_refs,
    },
    utils::time::now_micros,
};
use infra::table::{
    ai_grants, alert_incidents,
    autoresolve_runs::{self, RunPatch},
    autoresolve_steps::{self, NewStep},
    entity::autoresolve_runs::Model as RunRow,
};
use o2_enterprise::enterprise::ai::toolsets::push::normalize_tool_name;
use sea_orm::{DatabaseConnection, TransactionTrait};

use super::{
    AutoResolveError, ConnectionSource, after_transition, approval_deadline_us,
    approve::{self, Seams},
    chosen_steps, json_or_text, mark_not_run, run_connection_ids,
    standing::{self, Decision, LiveStanding, PlanTarget, PlannedChange, StandingFacts},
    transition, transition_with,
    turn::unreachable_note,
};

/// The id of the option at each position of a normalised plan; a recommended one is `A`.
pub(crate) const OPTION_IDS: [&str; MAX_OPTIONS] = ["A", "B", "C", "D"];
const MAX_TITLE_CHARS: usize = 60;
const MAX_PARTIAL_FIX_CHARS: usize = 120;
const MAX_MAKES_WORSE_CHARS: usize = 200;
const MAX_CAUSE_CHARS: usize = 400;
const MAX_OBSERVATION_CHARS: usize = 300;
const MAX_PLAN_EVIDENCE: usize = 12;

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, utoipa::ToSchema)]
pub struct PlanAccepted {
    pub fingerprint: String,
    pub option_ids: Vec<String>,
}

/// Why a plan or outcome was refused; every message but `Db` is one sentence the model can act on.
#[derive(Debug, thiserror::Error)]
pub enum PlanError {
    #[error("This run is not waiting for a plan.")]
    NotInvestigating,
    #[error("A newer plan replaced this one; do not submit it again.")]
    PlanChanged,
    #[error("This run is not waiting for an outcome.")]
    NotWaitingForOutcome,
    #[error("Before any step ran, the only outcome you can report is no_change.")]
    VerdictBeforeSteps,
    #[error("A plan needs at least one option or a missing capability.")]
    NoOptions,
    #[error("Option \"{option}\" has no steps; give it at least one step or leave it out.")]
    EmptyOption { option: String },
    #[error(
        "The plan uses {}, which this AutoResolve doesn't have. If the fix needs it, describe it in missing_capability instead of an option.",
        named_mcp(.0)
    )]
    UnknownConnection(String),
    #[error("{} has no tool named \"{tool}\".", capitalized(&named_mcp(connection)))]
    UnknownTool { connection: String, tool: String },
    #[error(
        "Step {seq} of option \"{option}\" refers to step {from_step}, but a step can only use the results of steps before it."
    )]
    BadRef {
        option: String,
        seq: u32,
        from_step: u32,
    },
    #[error(
        "In option \"{option}\", the dry run of \"{tool}\" on {} must come before its change step.",
        named_mcp(connection)
    )]
    BadOrder {
        option: String,
        connection: String,
        tool: String,
    },
    #[error(transparent)]
    Db(#[from] anyhow::Error),
}

impl PlanError {
    /// The HTTP status the internal route answers with.
    pub fn status(&self) -> u16 {
        match self {
            Self::NotInvestigating | Self::PlanChanged | Self::NotWaitingForOutcome => 409,
            Self::Db(_) => 500,
            _ => 422,
        }
    }
}

impl From<AutoResolveError> for PlanError {
    fn from(e: AutoResolveError) -> Self {
        match e {
            AutoResolveError::Db(e) => Self::Db(e),
            e => Self::Db(anyhow::anyhow!(e.to_string())),
        }
    }
}

impl From<infra::errors::Error> for PlanError {
    fn from(e: infra::errors::Error) -> Self {
        Self::Db(e.into())
    }
}

impl From<sea_orm::DbErr> for PlanError {
    fn from(e: sea_orm::DbErr) -> Self {
        Self::Db(e.into())
    }
}

/// A standing approval the planning commit applies to the recommended option.
struct Granted {
    grant_id: String,
    approver: String,
    /// `None` when a connection of the option is gone or renamed.
    pins: Option<HashMap<String, String>>,
    revision: i32,
    /// The run's trigger context as the planning commit writes it.
    context: Option<serde_json::Value>,
}

/// Stores the plan as revision steps and asks for approval, or ends the run `no_change` when no
/// registered tool can do the job. A refusal is kept on the run for its turn's end message.
pub async fn accept_plan(
    org: &str,
    run_id: &str,
    plan: PlanInput,
) -> Result<PlanAccepted, PlanError> {
    let seams = Seams::live().await;
    let (accepted, to) = accept_plan_with(&seams, &LiveStanding, org, run_id, plan).await?;
    after_transition(org, run_id, to).await;
    Ok(accepted)
}

/// [accept_plan]'s commit. A plan a standing approval approved starts when the planning turn
/// ends ([approve::start_standing]), never inside this request, which that turn is waiting on.
pub(crate) async fn accept_plan_with(
    seams: &Seams<'_>,
    facts: &dyn StandingFacts,
    org: &str,
    run_id: &str,
    plan: PlanInput,
) -> Result<(PlanAccepted, RunState), PlanError> {
    let db = seams.db;
    let accepted = intake_plan(db, seams.connections, facts, org, run_id, plan).await;
    if let Err(e) = &accepted {
        remember_refusal(db, org, run_id, &[RunState::Investigating], e).await;
    }
    accepted
}

/// Ends the run with the model's verdict: before any step ran (`investigating`, or `proceeding`
/// with nothing sent) only `no_change`, from `checking` any verdict.
pub async fn accept_outcome(
    org: &str,
    run_id: &str,
    outcome: OutcomeInput,
) -> Result<(), PlanError> {
    let db = infra::db::get_orm_client_rw().await;
    let result = record_outcome(org, run_id, outcome).await;
    if let Err(e) = &result {
        let states = [RunState::Investigating, RunState::Checking];
        remember_refusal(db, org, run_id, &states, e).await;
    }
    result
}

/// The connection and action of a `missing_capability` written as `needs <name>: <action>`,
/// with the name normalised; `None` for any other text.
pub(crate) fn parse_missing_connection(text: &str) -> Option<(String, String)> {
    let text = text.trim();
    let head = text.get(..6)?;
    if !head.eq_ignore_ascii_case("needs ") {
        return None;
    }
    let (name, action) = text[6..].split_once(':')?;
    let (name, action) = (name.trim(), action.trim());
    if name.is_empty() || action.is_empty() {
        return None;
    }
    Some((normalize_tool_name(name), action.to_string()))
}

async fn intake_plan(
    db: &DatabaseConnection,
    source: &dyn ConnectionSource,
    facts: &dyn StandingFacts,
    org: &str,
    run_id: &str,
    plan: PlanInput,
) -> Result<(PlanAccepted, RunState), PlanError> {
    let run = autoresolve_runs::get_with(db, org, run_id)
        .await?
        .filter(|r| r.state == RunState::Investigating.as_str())
        .ok_or(PlanError::NotInvestigating)?;
    let (plan, ai_recommended) = normalise(plan)?;
    let allowed = run_connection_ids(&run)?;
    let connection_ids = resolve_connections(source, org, &plan, &allowed).await?;
    let revision = next_revision(&run);
    let fingerprint = plan_fingerprint(&plan, u32::try_from(revision).unwrap_or_default());
    let now = now_micros();
    let steps = new_steps(&run, revision, &plan, &connection_ids, now)?;
    let option_ids = option_ids(&plan);
    let targets = plan_targets(db, facts, &run, &steps).await;
    let decision = match plan.options.is_empty() {
        true => Decision::Ask(None),
        false => {
            let changes = first_changes(&steps);
            let first = targets.as_deref().map(|t| first_targets(t, &changes));
            let planned = (changes.as_slice(), first.as_deref());
            standing::decide(db, facts, &run, (&plan, ai_recommended), planned).await
        }
    };
    let (to, mut patch) = plan_patch(
        plan,
        revision,
        &fingerprint,
        now,
        run.plan_history.as_deref(),
    )?;
    // A plan with no option, made without an MCP that did not answer, names that MCP.
    if to == RunState::NoChange && patch.error == Some(None) {
        patch.error = Some(unreachable_note(db, &run).await);
    }
    let reason = match &decision {
        Decision::Ask(reason) => reason.as_deref(),
        Decision::Approve { .. } => None,
    };
    let pins = match &decision {
        Decision::Approve { .. } => approved_pins(source, org, &steps).await,
        _ => None,
    };

    let txn = db.begin().await?;
    // A plan accepted between the read above and here would make `revision` stale.
    let locked = autoresolve_runs::locked(&txn, org, run_id).await?;
    let still_same = locked.as_ref().is_some_and(|r| {
        r.state == run.state
            && r.revision == run.revision
            && r.plan_fingerprint == run.plan_fingerprint
    });
    if !still_same {
        let investigating = locked.is_some_and(|r| r.state == run.state);
        return Err(if investigating {
            PlanError::PlanChanged
        } else {
            PlanError::NotInvestigating
        });
    }
    let current = locked.as_ref().unwrap_or(&run);
    // Built from the locked row, so entities queued or a close marked while it planned are kept.
    let context = planned_context(current, targets.as_deref(), reason);
    patch.trigger_context = context.as_ref().map(serde_json::Value::to_string);
    if !transition_with(&txn, org, run_id, &[RunState::Investigating], to, patch).await? {
        return Err(PlanError::NotInvestigating);
    }
    let step_ids: Vec<String> = steps.iter().map(|s| s.id.clone()).collect();
    autoresolve_steps::insert_many(&txn, steps).await?;
    // The case row lock orders this commit with the case's close, so a close either comes
    // first and declines here or comes after and declines the waiting run itself.
    let case = match &run.incident_id {
        Some(id) if to == RunState::WaitingApproval => {
            alert_incidents::locked(&txn, org, id).await?
        }
        _ => None,
    };
    let closed = case
        .as_ref()
        .is_some_and(|c| standing::closed_on(c, current));
    let to = match (to, decision) {
        (RunState::WaitingApproval, _) if closed => {
            decline_closed(&txn, org, run_id, &step_ids).await?
        }
        (RunState::WaitingApproval, Decision::Approve { grant_id, approver }) => {
            let granted = Granted {
                grant_id,
                approver,
                pins,
                revision,
                context,
            };
            let open = case.is_some_and(|c| c.status != "resolved");
            approve_standing(&txn, &run, granted, open, now).await?
        }
        (to, _) => to,
    };
    txn.commit().await?;
    let accepted = PlanAccepted {
        fingerprint,
        option_ids,
    };
    Ok((accepted, to))
}

/// Declines the plan of a run whose case closed while it planned, in the planning commit.
async fn decline_closed(
    txn: &sea_orm::DatabaseTransaction,
    org: &str,
    run_id: &str,
    step_ids: &[String],
) -> Result<RunState, PlanError> {
    let (from, to) = (RunState::WaitingApproval, RunState::Declined);
    let patch = approve::case_closed_patch();
    if !transition_with(txn, org, run_id, &[from], to, patch).await? {
        return Ok(from);
    }
    let proposed = [StepState::Proposed];
    autoresolve_steps::set_many(txn, org, step_ids, &proposed, StepState::NotRun).await?;
    Ok(to)
}

/// Approves the recommended option under a standing approval that still exists, while the case
/// is still open; anything else leaves the plan waiting. The grant row lock orders it with Stop.
async fn approve_standing(
    txn: &sea_orm::DatabaseTransaction,
    run: &RunRow,
    granted: Granted,
    open: bool,
    now: i64,
) -> Result<RunState, PlanError> {
    let (org, from) = (run.org.as_str(), RunState::WaitingApproval);
    let Some(pins) = granted.pins else {
        return Ok(from);
    };
    let held = ai_grants::locked(txn, org, &granted.grant_id).await?;
    if held.is_none() || !open {
        return Ok(from);
    }
    let mut context = granted
        .context
        .filter(serde_json::Value::is_object)
        .unwrap_or_else(|| serde_json::json!({}));
    context["standing_grant_id"] = granted.grant_id.into();
    let option = OPTION_IDS[0];
    // The planning turn's deadline stays until its end launches the steps and claims the run.
    let patch = RunPatch {
        chosen_option_id: Some(Some(option.to_string())),
        approved_by: Some(Some(granted.approver)),
        approved_at_us: Some(Some(now)),
        approval_deadline_us: Some(None),
        trigger_context: Some(context.to_string()),
        updated_at_us: now,
        ..Default::default()
    };
    let to = RunState::Proceeding;
    if !transition_with(txn, org, &run.id, &[from], to, patch).await? {
        return Ok(from);
    }
    autoresolve_steps::approve_with(txn, org, &run.id, granted.revision, option, &pins).await?;
    Ok(to)
}

/// The recommended option's change steps, as a standing approval compares them.
fn first_changes(steps: &[NewStep]) -> Vec<PlannedChange<'_>> {
    steps
        .iter()
        .filter(|s| s.option_id.as_deref() == Some(OPTION_IDS[0]))
        .filter(|s| s.kind == StepKind::Change.as_str())
        .map(|s| PlannedChange {
            connection_id: &s.connection_id,
            connection_name: &s.connection_name,
            tool: &s.tool,
            arguments: json_or_text(&s.arguments),
        })
        .collect()
}

/// The recommended option's connections pinned as an approval pins them; `None` leaves the
/// plan waiting, as a removed or renamed connection would refuse a person's approval.
async fn approved_pins(
    source: &dyn ConnectionSource,
    org: &str,
    steps: &[NewStep],
) -> Option<HashMap<String, String>> {
    let used: Vec<(&str, &str)> = steps
        .iter()
        .filter(|s| s.option_id.as_deref() == Some(OPTION_IDS[0]))
        .map(|s| (s.connection_id.as_str(), s.connection_name.as_str()))
        .collect();
    approve::pins_for(source, org, &used)
        .await
        .inspect_err(|e| log::warn!("[autoresolve] standing approval not applied: {e}"))
        .ok()
}

/// The run's context with what its new plan acts on and why it waits despite a standing approval;
/// `None` leaves a context that is not an object as is.
fn planned_context(
    run: &RunRow,
    targets: Option<&[PlanTarget]>,
    reason: Option<&str>,
) -> Option<serde_json::Value> {
    let mut context = run
        .trigger_context
        .as_deref()
        .map(json_or_text)
        .filter(serde_json::Value::is_object)?;
    let fields = context.as_object_mut()?;
    match targets {
        Some(targets) if !targets.is_empty() => {
            let targets = serde_json::to_value(targets).ok()?;
            fields.insert(standing::PLAN_TARGETS.into(), targets);
            fields.remove(standing::TARGETS_UNCHECKED);
        }
        Some(_) => {
            fields.remove(standing::PLAN_TARGETS);
            fields.remove(standing::TARGETS_UNCHECKED);
        }
        None => {
            fields.remove(standing::PLAN_TARGETS);
            fields.insert(standing::TARGETS_UNCHECKED.into(), true.into());
        }
    }
    match reason {
        Some(reason) => fields.insert("standing_reason".into(), reason.into()),
        None => fields.remove("standing_reason"),
    };
    Some(context)
}

/// What every option's change steps act on; `None` when that could not be read, so no standing
/// approval applies.
async fn plan_targets(
    db: &DatabaseConnection,
    facts: &dyn StandingFacts,
    run: &RunRow,
    steps: &[NewStep],
) -> Option<Vec<PlanTarget>> {
    let changes: Vec<serde_json::Value> = steps
        .iter()
        .filter(|s| standing::is_change(&s.kind))
        .map(|s| json_or_text(&s.arguments))
        .collect();
    standing::plan_targets(db, facts, run, &changes)
        .await
        .inspect_err(|e| log::warn!("[autoresolve] run {}: plan targets not read: {e}", run.id))
        .ok()
}

/// The targets the recommended option's changes name.
fn first_targets(targets: &[PlanTarget], changes: &[PlannedChange<'_>]) -> Vec<PlanTarget> {
    let arguments: Vec<serde_json::Value> = changes.iter().map(|c| c.arguments.clone()).collect();
    targets
        .iter()
        .filter(|t| standing::names(&arguments, &t.value))
        .cloned()
        .collect()
}

async fn record_outcome(org: &str, run_id: &str, outcome: OutcomeInput) -> Result<(), PlanError> {
    let run = autoresolve_runs::get(org, run_id)
        .await?
        .ok_or(PlanError::NotWaitingForOutcome)?;
    let state = RunState::parse(&run.state).ok_or(PlanError::NotWaitingForOutcome)?;
    let to = outcome_target(state, outcome.verdict)?;
    // An investigation that could not reach an MCP ends saying so, beside the agent's words.
    // The primary, so a health write that just committed is not missed on a lagging replica.
    let error = match state {
        RunState::Investigating => {
            unreachable_note(infra::db::get_orm_client_rw().await, &run).await
        }
        _ => None,
    };
    let patch = RunPatch {
        outcome_verdict: Some(Some(outcome.verdict.as_str().to_string())),
        outcome_explanation: Some(Some(without_call_refs(&outcome.explanation))),
        error: Some(error),
        ..Default::default()
    };
    if state == RunState::Proceeding {
        let db = infra::db::get_orm_client_rw().await;
        end_before_steps_with(db, org, run_id, patch).await?;
        after_transition(org, run_id, to).await;
        return Ok(());
    }
    if !transition(org, run_id, &[state], to, patch).await? {
        return Err(PlanError::NotWaitingForOutcome);
    }
    Ok(())
}

/// Ends a run whose execute turn found the change no longer needed: `no_change`, its approved
/// steps not run, and only while none of them was sent.
async fn end_before_steps_with(
    db: &DatabaseConnection,
    org: &str,
    run_id: &str,
    patch: RunPatch,
) -> Result<(), PlanError> {
    let txn = db.begin().await?;
    let run = autoresolve_runs::locked(&txn, org, run_id)
        .await?
        .filter(|r| r.state == RunState::Proceeding.as_str())
        .ok_or(PlanError::NotWaitingForOutcome)?;
    let steps = autoresolve_steps::list_for_run_with(&txn, org, run_id).await?;
    let chosen = chosen_steps(&run, &steps);
    if chosen.iter().any(|s| s.consumed_at_us.is_some()) {
        return Err(PlanError::NotWaitingForOutcome);
    }
    let approved = chosen
        .iter()
        .filter(|s| s.state == StepState::Approved.as_str())
        .count();
    // A step sent after the read above would not move; the rollback keeps its run proceeding.
    if mark_not_run(&txn, org, &chosen).await? != approved as u64 {
        return Err(PlanError::NotWaitingForOutcome);
    }
    let (from, to) = ([RunState::Proceeding], RunState::NoChange);
    if !transition_with(&txn, org, run_id, &from, to, patch).await? {
        return Err(PlanError::NotWaitingForOutcome);
    }
    txn.commit().await?;
    Ok(())
}

/// Keeps the refusal on the run for its turn's end message, only in states whose end reads it.
async fn remember_refusal(
    db: &DatabaseConnection,
    org: &str,
    run_id: &str,
    states: &[RunState],
    e: &PlanError,
) {
    if matches!(e, PlanError::Db(_)) {
        log::error!("[autoresolve] run {run_id} intake failed: {e}");
        return;
    }
    // A newer plan owns the run, so this refusal must not become its failure text.
    if matches!(e, PlanError::PlanChanged) {
        return;
    }
    log::warn!("[autoresolve] run {run_id} of org {org}: refused: {e}");
    let stored =
        autoresolve_runs::set_error_if_state_with(db, org, run_id, states, Some(e.to_string()))
            .await;
    if let Err(err) = stored {
        log::error!("[autoresolve] run {run_id} could not keep its refusal: {err}");
    }
}

/// Maps every connection key the plan names to its id, refusing one outside the run's set.
async fn resolve_connections(
    source: &dyn ConnectionSource,
    org: &str,
    plan: &PlanInput,
    allowed: &[String],
) -> Result<HashMap<String, String>, PlanError> {
    let mut ids = HashMap::new();
    for key in plan
        .options
        .iter()
        .flat_map(|o| &o.steps)
        .map(|s| &s.connection)
    {
        if ids.contains_key(key) {
            continue;
        }
        let id = source
            .get(org, key)
            .await?
            .filter(|c| c.key == *key)
            .filter(|c| allowed.contains(&c.id))
            .map(|c| c.id)
            .ok_or_else(|| PlanError::UnknownConnection(short(key)))?;
        ids.insert(key.clone(), id);
    }
    Ok(ids)
}

/// The first plan keeps the run's starting revision; a replan takes the next one.
fn next_revision(run: &RunRow) -> i32 {
    if run.plan.is_some() {
        run.revision + 1
    } else {
        run.revision
    }
}

fn new_steps(
    run: &RunRow,
    revision: i32,
    plan: &PlanInput,
    connection_ids: &HashMap<String, String>,
    now: i64,
) -> Result<Vec<NewStep>, PlanError> {
    let mut steps = Vec::new();
    for (option, option_id) in plan.options.iter().zip(OPTION_IDS) {
        for (seq, step) in (1..).zip(&option.steps) {
            steps.push(NewStep {
                id: autoresolve_runs::new_run_id(),
                org: run.org.clone(),
                run_id: run.id.clone(),
                revision,
                option_id: Some(option_id.to_string()),
                seq,
                kind: step.kind.as_str().to_string(),
                connection_id: connection_ids
                    .get(&step.connection)
                    .cloned()
                    .unwrap_or_default(),
                connection_name: step.connection.clone(),
                tool: step.tool.clone(),
                arguments: step.arguments.to_string(),
                refs: serde_json::to_string(&step.refs).map_err(anyhow::Error::from)?,
                args_hash: args_hash(&step.arguments, &step.refs),
                reason: step.reason.clone(),
                preview: step.preview.as_ref().map(|p| p.to_string()),
                tool_def_hash: step.tool_def_hash.clone(),
                connection_fingerprint: None,
                state: StepState::Proposed,
                result: None,
                result_raw: None,
                consumed_at_us: None,
                finished_at_us: None,
                created_at_us: now,
            });
        }
    }
    Ok(steps)
}

/// History with the attempt and `replan` on the revision being replaced, adding its entry from the
/// stored plan when a hold or an older run never wrote one; `None` when nothing is recorded.
pub(crate) fn history_keeping_attempt(
    run: &RunRow,
    replan: Option<PlanReplan>,
    planned_at_us: i64,
) -> Option<String> {
    let keeps_attempt = run.approved_at_us.is_some() || run.outcome_verdict.is_some();
    if !keeps_attempt && replan.is_none() {
        return None;
    }
    let mut revisions: Vec<PlanRevision> = run
        .plan_history
        .as_deref()
        .and_then(|h| serde_json::from_str(h).ok())
        .unwrap_or_default();
    if !revisions.iter().any(|r| r.revision == run.revision) {
        let plan: PlanInput = serde_json::from_str(run.plan.as_deref()?).ok()?;
        revisions.push(PlanRevision::of(&plan, run.revision, planned_at_us));
    }
    let entry = revisions.iter_mut().find(|r| r.revision == run.revision)?;
    if keeps_attempt {
        entry.attempt = Some(PlanAttempt {
            option_id: run.chosen_option_id.clone(),
            approved_by: run.approved_by.clone(),
            approved_at_us: run.approved_at_us,
            state: run.state.clone(),
            verdict: run.outcome_verdict.clone(),
            explanation: run.outcome_explanation.clone(),
            ended_at_us: run.ended_at_us,
        });
    }
    if replan.is_some() {
        entry.replan = replan;
    }
    serde_json::to_string(&revisions).ok()
}

/// What the run becomes: `no_change` with the missing capability as its explanation when the
/// plan has no option, else `waiting_approval` until the approval deadline. The plan joins the
/// run's history either way.
fn plan_patch(
    plan: PlanInput,
    revision: i32,
    fingerprint: &str,
    now: i64,
    history: Option<&str>,
) -> Result<(RunState, RunPatch), PlanError> {
    let missing = plan
        .options
        .is_empty()
        .then(|| plan.missing_capability.clone())
        .flatten();
    // A run that gave up after its plans were refused keeps the last refusal as its reason.
    let refused = missing.as_deref().is_some_and(plans_refused_text);
    // An unreadable history restarts rather than refusing the plan.
    let mut revisions: Vec<PlanRevision> = history
        .and_then(|h| serde_json::from_str(h).ok())
        .unwrap_or_default();
    revisions.push(PlanRevision::of(&plan, revision, now));
    let mut patch = RunPatch {
        revision: Some(revision),
        plan: Some(serde_json::to_string(&plan).map_err(anyhow::Error::from)?),
        plan_fingerprint: Some(fingerprint.to_string()),
        plan_history: Some(serde_json::to_string(&revisions).map_err(anyhow::Error::from)?),
        error: (!refused).then_some(None),
        updated_at_us: now,
        ..Default::default()
    };
    let Some(missing) = missing else {
        patch.approval_deadline_us = Some(Some(approval_deadline_us(now)));
        return Ok((RunState::WaitingApproval, patch));
    };
    patch.outcome_verdict = Some(Some(Verdict::NoChange.as_str().to_string()));
    patch.outcome_explanation = Some(Some(missing));
    Ok((RunState::NoChange, patch))
}

/// Clamps to [MAX_OPTIONS] options with the recommended one first, keys every step by its
/// connection key, and refuses a plan whose steps cannot run as written. The flag says whether
/// the AI itself recommended the option put first.
fn normalise(mut plan: PlanInput) -> Result<(PlanInput, bool), PlanError> {
    plan.missing_capability = plan.missing_capability.filter(|c| !c.trim().is_empty());
    plan.cause = plan
        .cause
        .as_deref()
        .map(|c| cut(&without_call_refs(c), MAX_CAUSE_CHARS))
        .filter(|c| !c.is_empty());
    plan.evidence.truncate(MAX_PLAN_EVIDENCE);
    for item in &mut plan.evidence {
        item.observation = cut(&without_call_refs(&item.observation), MAX_OBSERVATION_CHARS);
        item.alternative = item
            .alternative
            .as_deref()
            .map(|a| cut(a, MAX_PARTIAL_FIX_CHARS))
            .filter(|a| !a.is_empty());
    }
    if plan.options.is_empty() {
        return match plan.missing_capability {
            Some(_) => Ok((plan, false)),
            None => Err(PlanError::NoOptions),
        };
    }
    for option in &mut plan.options {
        option.reason = without_call_refs(&option.reason);
        option.tradeoffs = without_call_refs(&option.tradeoffs);
        for step in &mut option.steps {
            step.reason = without_call_refs(&step.reason);
        }
        option.partial_fix = option
            .partial_fix
            .as_deref()
            .map(|p| cut(p, MAX_PARTIAL_FIX_CHARS))
            .filter(|p| !p.is_empty());
        option.makes_worse = option
            .makes_worse
            .as_deref()
            .map(|m| cut(&without_call_refs(m), MAX_MAKES_WORSE_CHARS))
            .filter(|m| !m.is_empty());
    }
    // Moved first before clamping, so the model's pick is never the one left out; a partial
    // fix or an option expected to make things worse is never the pick while a plain one exists.
    let full = |o: &OptionInput| o.partial_fix.is_none() && o.makes_worse.is_none();
    let pick = plan
        .options
        .iter()
        .position(|o| o.recommended && full(o))
        .or_else(|| plan.options.iter().position(full))
        .or_else(|| plan.options.iter().position(|o| o.recommended))
        .unwrap_or(0);
    let recommended = plan.options.remove(pick);
    let ai_recommended = recommended.recommended;
    plan.options.insert(0, recommended);
    let recommend_first = plan.missing_capability.is_none() && full(&plan.options[0]);
    for (i, option) in plan.options.iter_mut().enumerate() {
        option.recommended = i == 0 && recommend_first;
    }
    let dropped = plan.options.len().saturating_sub(MAX_OPTIONS);
    plan.options.truncate(MAX_OPTIONS);
    plan.omitted_count = plan
        .omitted_count
        .saturating_add(u32::try_from(dropped).unwrap_or(u32::MAX));
    for option in &mut plan.options {
        for step in &mut option.steps {
            step.connection = normalize_tool_name(&step.connection);
        }
        check_option(option)?;
    }
    Ok((plan, ai_recommended))
}

fn check_option(option: &OptionInput) -> Result<(), PlanError> {
    let title = short(&option.title);
    if option.steps.is_empty() {
        return Err(PlanError::EmptyOption { option: title });
    }
    for (i, step) in option.steps.iter().enumerate() {
        let seq = u32::try_from(i + 1).unwrap_or(u32::MAX);
        if step.tool_def_hash.is_empty() {
            return Err(PlanError::UnknownTool {
                connection: short(&step.connection),
                tool: short(&step.tool),
            });
        }
        if let Some(r) = step
            .refs
            .iter()
            .find(|r| r.from_step == 0 || r.from_step >= seq)
        {
            return Err(PlanError::BadRef {
                option: title,
                seq,
                from_step: r.from_step,
            });
        }
        let changed_before = option.steps[..i].iter().any(|s| {
            s.kind == StepKind::Change && s.connection == step.connection && s.tool == step.tool
        });
        if step.kind == StepKind::DryRun && changed_before {
            return Err(PlanError::BadOrder {
                option: title,
                connection: short(&step.connection),
                tool: short(&step.tool),
            });
        }
    }
    Ok(())
}

fn option_ids(plan: &PlanInput) -> Vec<String> {
    OPTION_IDS
        .iter()
        .take(plan.options.len())
        .map(|id| id.to_string())
        .collect()
}

/// The state an outcome ends the run in, or why it is refused in `state`.
fn outcome_target(state: RunState, verdict: Verdict) -> Result<RunState, PlanError> {
    match (state, verdict) {
        (RunState::Investigating | RunState::Proceeding, Verdict::NoChange) => {
            Ok(RunState::NoChange)
        }
        (RunState::Investigating | RunState::Proceeding, _) => Err(PlanError::VerdictBeforeSteps),
        (RunState::Checking, Verdict::Worked) => Ok(RunState::Worked),
        (RunState::Checking, Verdict::NoChange) => Ok(RunState::NoChange),
        (RunState::Checking, Verdict::Worse) => Ok(RunState::Worse),
        _ => Err(PlanError::NotWaitingForOutcome),
    }
}

fn short(text: &str) -> String {
    cut(text, MAX_TITLE_CHARS)
}

/// At most `max_chars` characters, the ellipsis that marks a cut included.
fn cut(text: &str, max_chars: usize) -> String {
    let text = text.trim();
    if text.chars().nth(max_chars).is_none() {
        return text.to_string();
    }
    let at = text
        .char_indices()
        .nth(max_chars.saturating_sub(1))
        .map_or(0, |(at, _)| at);
    format!("{}…", &text[..at])
}

#[cfg(test)]
mod tests {
    use config::meta::autoresolve::{OptionInput, StepInput, StepRef};
    use o2_enterprise::enterprise::ai::toolsets::AutoResolveConnection;
    use serde_json::json;

    use super::*;

    /// Titles in order, omitted count, and whether the first option is recommended.
    type Expect = Result<(&'static [&'static str], u32, bool), fn(&PlanError) -> bool>;

    fn step(connection: &str, tool: &str, kind: StepKind, from: &[u32]) -> StepInput {
        StepInput {
            connection: connection.into(),
            tool: tool.into(),
            kind,
            arguments: json!({}),
            refs: from
                .iter()
                .map(|&from_step| StepRef {
                    arg_path: "/sha".into(),
                    from_step,
                    result_path: "/sha".into(),
                })
                .collect(),
            reason: String::new(),
            tool_def_hash: "h".into(),
            preview: None,
        }
    }

    fn option(title: &str, recommended: bool, steps: Vec<StepInput>) -> OptionInput {
        OptionInput {
            title: title.into(),
            recommended,
            changes_production_directly: false,
            tradeoffs: String::new(),
            reason: String::new(),
            steps,
            partial_fix: None,
            confidence: None,
            makes_worse: None,
        }
    }

    fn plain(title: &str, recommended: bool) -> OptionInput {
        option(
            title,
            recommended,
            vec![step("gh", "merge", StepKind::Change, &[])],
        )
    }

    fn partial(title: &str, recommended: bool, fix: &str) -> OptionInput {
        OptionInput {
            partial_fix: Some(fix.into()),
            ..plain(title, recommended)
        }
    }

    fn worse(title: &str, recommended: bool, why: &str) -> OptionInput {
        OptionInput {
            makes_worse: Some(why.into()),
            ..plain(title, recommended)
        }
    }

    fn plan(options: Vec<OptionInput>, missing: Option<&str>) -> PlanInput {
        PlanInput {
            options,
            omitted_count: 1,
            omitted_reason: None,
            missing_capability: missing.map(String::from),
            cause: None,
            evidence: Vec::new(),
        }
    }

    #[test]
    fn normalise_plan_clamps_orders_and_assigns_ids() {
        use StepKind::{Change, DryRun};
        let six: Vec<_> = (1..=6).map(|i| plain(&format!("o{i}"), i == 5)).collect();
        let unhashed = |tool: &str| {
            let mut s = step("gh", tool, Change, &[]);
            s.tool_def_hash.clear();
            s
        };
        let no_hash = unhashed("restart");
        let dry_after_change = vec![
            step("GitHub", "deploy", Change, &[]),
            step("github", "deploy", DryRun, &[]),
        ];
        let dry_first = vec![
            step("gh", "deploy", DryRun, &[]),
            step("gh", "deploy", Change, &[1]),
        ];
        let dry_other_tool = vec![
            step("gh", "deploy", Change, &[]),
            step("gh", "rollback", DryRun, &[]),
        ];
        let long_no_hash = unhashed(&"t".repeat(500));
        #[rustfmt::skip]
        let cases: [(&str, PlanInput, Expect); 21] = [
            ("six_options", plan(six, None), Ok((&["o5", "o1", "o2", "o3"], 3, true))),
            ("none_recommended", plan(vec![plain("o1", false), plain("o2", false)], None), Ok((&["o1", "o2"], 1, true))),
            ("two_recommended", plan(vec![plain("o1", false), plain("o2", true), plain("o3", true)], None), Ok((&["o2", "o1", "o3"], 1, true))),
            ("dry_run_first", plan(vec![option("o1", true, dry_first)], None), Ok((&["o1"], 1, true))),
            ("dry_run_of_other_tool_after_change", plan(vec![option("o1", true, dry_other_tool)], None), Ok((&["o1"], 1, true))),
            ("only_missing_capability", plan(vec![], Some("restart pods")), Ok((&[], 1, true))),
            ("no_options", plan(vec![], Some(" ")), Err(|e| matches!(e, PlanError::NoOptions))),
            ("empty_option", plan(vec![plain("o1", true), option("o2", false, vec![])], None),
                Err(|e| matches!(e, PlanError::EmptyOption { .. }) && e.to_string().contains("o2"))),
            ("ref_to_later_step", plan(vec![option("o1", true, vec![step("gh", "a", Change, &[2]), step("gh", "b", Change, &[])])], None),
                Err(|e| matches!(e, PlanError::BadRef { seq: 1, from_step: 2, .. }))),
            ("ref_to_itself", plan(vec![option("o1", true, vec![step("gh", "a", Change, &[]), step("gh", "b", Change, &[2])])], None),
                Err(|e| matches!(e, PlanError::BadRef { seq: 2, from_step: 2, .. }))),
            ("ref_to_step_zero", plan(vec![option("o1", true, vec![step("gh", "a", Change, &[]), step("gh", "b", Change, &[0])])], None),
                Err(|e| matches!(e, PlanError::BadRef { seq: 2, from_step: 0, .. }))),
            ("dry_run_after_change", plan(vec![option("o1", true, dry_after_change)], None),
                Err(|e| matches!(e, PlanError::BadOrder { .. }) && e.to_string().contains("deploy"))),
            ("empty_tool_def_hash", plan(vec![option("o1", true, vec![no_hash])], None),
                Err(|e| matches!(e, PlanError::UnknownTool { .. }) && e.to_string().contains("restart"))),
            ("long_tool_name_is_cut", plan(vec![option("o1", true, vec![long_no_hash])], None),
                Err(|e| matches!(e, PlanError::UnknownTool { .. }) && e.to_string().len() < 200)),
            ("missing_with_partial_options", plan(vec![partial("o1", true, "restarts the database"), partial("o2", false, "slow")], Some("needs postgres: end session 4211")),
                Ok((&["o1", "o2"], 1, false))),
            ("partial_not_recommended", plan(vec![plain("o1", false), partial("o2", true, "restarts the database")], None), Ok((&["o1", "o2"], 1, true))),
            ("blank_partial_fix", plan(vec![plain("o1", false), partial("o2", true, "  ")], None), Ok((&["o2", "o1"], 1, true))),
            ("long_partial_fix_is_cut", plan(vec![plain("o1", false), partial("o2", true, &"é".repeat(200))], None), Ok((&["o1", "o2"], 1, true))),
            ("sole_makes_worse_is_kept_not_recommended", plan(vec![worse("o1", true, "peak 310 MB, limit 128 MB")], None), Ok((&["o1"], 1, false))),
            ("makes_worse_never_leads_a_plain_option", plan(vec![worse("o1", true, "peak 310 MB, limit 128 MB"), plain("o2", false)], None), Ok((&["o2", "o1"], 1, true))),
            ("blank_makes_worse", plan(vec![plain("o1", false), worse("o2", true, "  ")], None), Ok((&["o2", "o1"], 1, true))),
        ];
        for (name, input, expect) in cases {
            match (normalise(input), expect) {
                (Ok((got, _)), Ok((titles, omitted, recommend_first))) => {
                    let got_titles: Vec<&str> =
                        got.options.iter().map(|o| o.title.as_str()).collect();
                    assert_eq!(got_titles, titles, "{name}");
                    assert_eq!(got.omitted_count, omitted, "{name}");
                    let partial_len =
                        |o: &OptionInput| o.partial_fix.as_ref().map(|p| p.chars().count());
                    assert!(
                        got.options
                            .iter()
                            .filter_map(partial_len)
                            .all(|n| n <= MAX_PARTIAL_FIX_CHARS),
                        "{name}: a partial fix is stored within its limit"
                    );
                    let flags: Vec<bool> = got.options.iter().map(|o| o.recommended).collect();
                    let first_only: Vec<bool> = (0..titles.len())
                        .map(|i| i == 0 && recommend_first)
                        .collect();
                    assert_eq!(flags, first_only, "{name}");
                    assert_eq!(
                        option_ids(&got),
                        ["A", "B", "C", "D"][..titles.len()],
                        "{name}"
                    );
                }
                (Err(e), Err(is_expected)) => assert!(is_expected(&e), "{name}: {e:?}"),
                (got, _) => panic!("{name}: unexpected {got:?}"),
            }
        }
        // Put first and marked recommended either way; only the AI's own pick counts as its own.
        for (ai_pick, want) in [(false, false), (true, true)] {
            let (_, own) = normalise(plan(vec![plain("o1", ai_pick)], None)).unwrap();
            assert_eq!(own, want, "AI recommended: {ai_pick}");
        }
        let flagged = |why: &str| {
            let options = vec![plain("o1", false), worse("o2", false, why)];
            normalise(plan(options, None)).unwrap().0.options.remove(1)
        };
        let long = flagged(&"é".repeat(300)).makes_worse.unwrap();
        assert_eq!(long.chars().count(), MAX_MAKES_WORSE_CHARS);
        assert!(long.ends_with('…'));
        assert_eq!(
            flagged("peak 310 MB, limit 128 MB [ref l6txzf]").makes_worse,
            Some("peak 310 MB, limit 128 MB".to_string())
        );
        assert_eq!(flagged(" ").makes_worse, None);
    }

    #[test]
    fn outcome_from_investigating_is_only_no_change() {
        use RunState::*;
        #[rustfmt::skip]
        let cases = [
            (Investigating, Verdict::NoChange, Ok(NoChange)),
            (Investigating, Verdict::Worked, Err(422)),
            (Investigating, Verdict::Worse, Err(422)),
            (Checking, Verdict::Worked, Ok(Worked)),
            (Checking, Verdict::NoChange, Ok(NoChange)),
            (Checking, Verdict::Worse, Ok(Worse)),
            (WaitingApproval, Verdict::NoChange, Err(409)),
            // The execute turn's re-read found the change no longer needed.
            (Proceeding, Verdict::NoChange, Ok(NoChange)),
            (Proceeding, Verdict::Worked, Err(422)),
            (Worked, Verdict::Worked, Err(409)),
        ];
        for (state, verdict, expect) in cases {
            let got = outcome_target(state, verdict).map_err(|e| e.status());
            assert_eq!(got, expect, "{state:?} {verdict:?}");
        }
    }

    #[tokio::test]
    async fn an_outcome_before_any_step_was_sent_ends_the_run_with_its_steps_not_run() {
        use crate::autoresolve::test_support::{ORG, memory_db, new_run, new_step};
        for (case, sent, want) in [
            ("none sent", false, Ok("not_run")),
            ("one sent", true, Err(409)),
        ] {
            let db = memory_db().await;
            autoresolve_runs::insert_with(&db, new_run("r1"))
                .await
                .unwrap();
            let approved = |id: &str, seq: i32| NewStep {
                state: StepState::Approved,
                ..new_step("r1", id, "A", seq, "c1", "code-host")
            };
            let mut first = approved("s1", 1);
            if sent {
                (first.state, first.consumed_at_us) = (StepState::Running, Some(3));
            }
            autoresolve_steps::insert_many(&db, vec![first, approved("s2", 2)])
                .await
                .unwrap();
            let approval = RunPatch {
                chosen_option_id: Some(Some("A".into())),
                updated_at_us: 2,
                ..Default::default()
            };
            let from = [RunState::Investigating];
            autoresolve_runs::set_state_with(&db, ORG, "r1", &from, RunState::Proceeding, approval)
                .await
                .unwrap();

            let got = end_before_steps_with(&db, ORG, "r1", RunPatch::default()).await;

            let run = autoresolve_runs::get_with(&db, ORG, "r1")
                .await
                .unwrap()
                .unwrap();
            let steps = autoresolve_steps::list_for_run_with(&db, ORG, "r1")
                .await
                .unwrap();
            let second = steps.iter().find(|s| s.id == "s2").unwrap();
            match want {
                Ok(step_state) => {
                    assert!(got.is_ok(), "{case}: {got:?}");
                    assert_eq!(
                        (run.state.as_str(), second.state.as_str()),
                        ("no_change", step_state)
                    );
                }
                Err(status) => {
                    assert_eq!(got.map_err(|e| e.status()), Err(status), "{case}");
                    assert_eq!(
                        (run.state.as_str(), second.state.as_str()),
                        ("proceeding", "approved")
                    );
                }
            }
        }
    }

    #[test]
    fn missing_connection_parses_needs_name_action() {
        let some = |name: &str, action: &str| Some((name.to_string(), action.to_string()));
        let cases = [
            (
                "needs postgres: end session 4211 (pg_terminate_backend)",
                some("postgres", "end session 4211 (pg_terminate_backend)"),
            ),
            (
                "  Needs   Postgres :  end session 4211 ",
                some("postgres", "end session 4211"),
            ),
            ("needs postgres end session 4211", None),
            ("needs : end session", None),
            ("no connected tool can end a database session", None),
        ];
        for (text, want) in cases {
            assert_eq!(parse_missing_connection(text), want, "{text}");
        }
    }

    #[test]
    fn each_accepted_plan_joins_the_history_and_a_bad_history_restarts() {
        let history = |patch: &RunPatch| -> Vec<(i32, i64, Option<String>, Vec<String>)> {
            let stored: Vec<PlanRevision> =
                serde_json::from_str(patch.plan_history.as_deref().unwrap()).unwrap();
            stored
                .into_iter()
                .map(|r| {
                    let titles = r.options.into_iter().map(|o| o.title).collect();
                    (r.revision, r.planned_at_us, r.cause, titles)
                })
                .collect()
        };
        let first = PlanInput {
            cause: Some("search is throttled".into()),
            ..plan(vec![plain("Scale search", true)], None)
        };
        let (_, patch) = plan_patch(first, 1, "f1", 10, None).unwrap();
        let after_first = patch.plan_history.clone();
        let cause = |c: &str| Some(c.to_string());
        let scale = vec!["Scale search".to_string()];
        assert_eq!(
            history(&patch),
            [(1, 10, cause("search is throttled"), scale.clone())]
        );

        let second = PlanInput {
            cause: Some("checkout v42 crashes".into()),
            ..plan(vec![plain("Roll back checkout", true)], None)
        };
        let (_, patch) = plan_patch(second.clone(), 2, "f2", 20, after_first.as_deref()).unwrap();
        assert_eq!(
            history(&patch),
            [
                (1, 10, cause("search is throttled"), scale),
                (
                    2,
                    20,
                    cause("checkout v42 crashes"),
                    vec!["Roll back checkout".to_string()]
                ),
            ]
        );

        let (_, patch) = plan_patch(second, 3, "f3", 30, Some("not json")).unwrap();
        assert_eq!(history(&patch).len(), 1);
    }

    #[test]
    fn a_plan_given_up_after_refusals_keeps_the_last_refusal() {
        let refused = "The agent could not make a plan this AutoResolve can carry out. Its plans \
                       did not pass OpenObserve's checks.";
        let cases = [
            ("given up", plan(vec![], Some(refused)), None),
            (
                "no MCP can",
                plan(vec![], Some("needs k8s: restart")),
                Some(None),
            ),
            (
                "a plan",
                plan(vec![plain("Scale search", true)], None),
                Some(None),
            ),
        ];
        for (case, input, error) in cases {
            let (_, patch) = plan_patch(input, 1, "f1", 10, None).unwrap();
            assert_eq!(patch.error, error, "{case}");
        }
    }

    #[tokio::test]
    async fn a_replan_keeps_the_approval_and_check_of_the_plan_it_leaves() {
        use crate::autoresolve::test_support::{ORG, memory_db, new_run};
        let db = memory_db().await;
        autoresolve_runs::insert_with(&db, new_run("r1"))
            .await
            .unwrap();
        let first = plan(vec![plain("Scale search", true)], None);
        let (_, planned) = plan_patch(first, 1, "f1", 10, None).unwrap();
        let worked = RunPatch {
            plan_history: planned.plan_history,
            chosen_option_id: Some(Some("A".into())),
            approved_by: Some(Some("dana@acme.com".into())),
            approved_at_us: Some(Some(20)),
            outcome_verdict: Some(Some("worked".into())),
            outcome_explanation: Some(Some("lag back to normal".into())),
            ended_at_us: Some(Some(30)),
            updated_at_us: 30,
            ..Default::default()
        };
        let from = [RunState::Investigating];
        autoresolve_runs::set_state_with(&db, ORG, "r1", &from, RunState::Worked, worked)
            .await
            .unwrap();
        let run = autoresolve_runs::get_with(&db, ORG, "r1")
            .await
            .unwrap()
            .unwrap();

        let kept: Vec<PlanRevision> =
            serde_json::from_str(&history_keeping_attempt(&run, None, 0).unwrap()).unwrap();
        let attempt = kept[0].attempt.clone().unwrap();
        assert_eq!(
            (
                attempt.option_id.as_deref(),
                attempt.approved_by.as_deref(),
                attempt.approved_at_us,
                attempt.state.as_str(),
                attempt.verdict.as_deref(),
                attempt.ended_at_us,
            ),
            (
                Some("A"),
                Some("dana@acme.com"),
                Some(20),
                "worked",
                Some("worked"),
                Some(30)
            )
        );

        let replan = || PlanReplan {
            by: "ada@example.com".into(),
            at_us: 40,
        };
        let revision_of = |run: &RunRow, replan| -> PlanRevision {
            let history = history_keeping_attempt(run, replan, 0).unwrap();
            let mut revisions: Vec<PlanRevision> = serde_json::from_str(&history).unwrap();
            revisions.remove(0)
        };
        let ended = revision_of(&run, Some(replan()));
        assert_eq!(ended.attempt, kept[0].attempt);
        assert_eq!(ended.replan, Some(replan()));

        // A plan corrected while it still waits has no approval or check to keep.
        let waiting = RunRow {
            approved_at_us: None,
            outcome_verdict: None,
            ..run
        };
        assert_eq!(history_keeping_attempt(&waiting, None, 0), None);
        let asked = revision_of(&waiting, Some(replan()));
        assert_eq!((asked.attempt, asked.replan), (None, Some(replan())));
    }

    struct OrgConnections;

    #[async_trait::async_trait]
    impl ConnectionSource for OrgConnections {
        async fn get(
            &self,
            _org: &str,
            key: &str,
        ) -> anyhow::Result<Option<AutoResolveConnection>> {
            let (id, name) = match key {
                "github" | "c1" => ("c1", "github"),
                "postgres" | "c9" => ("c9", "postgres"),
                _ => return Ok(None),
            };
            Ok(Some(AutoResolveConnection {
                id: id.into(),
                name: name.into(),
                key: name.into(),
                url: format!("https://{name}.example"),
                read_headers: HashMap::new(),
                write_headers: HashMap::new(),
                fingerprint: format!("fp-{id}"),
            }))
        }
    }

    /// What lands between the planning commit's checks and its transaction.
    #[derive(Clone, Copy, PartialEq)]
    enum Race {
        None,
        Stop,
        Close,
        CloseAndReopen,
    }

    /// What the org's allowlists say during a plan check.
    #[derive(Clone, Copy, PartialEq)]
    enum Lists {
        Clear,
        Partner,
        Unreadable,
    }

    /// [Facts] that let a Stop or a case close land after the override checks read.
    struct Racing<'a> {
        db: &'a DatabaseConnection,
        facts: crate::autoresolve::test_support::Facts,
        race: Race,
    }

    #[async_trait::async_trait]
    impl StandingFacts for Racing<'_> {
        async fn may_approve(&self, org: &str, email: &str, conn: &str) -> anyhow::Result<bool> {
            match self.race {
                Race::Stop => {
                    let scope = ai_grants::SCOPE_AUTORESOLVE;
                    ai_grants::stop_scoped_with(self.db, org, scope, "f1:", email, 1).await?;
                }
                Race::Close => {
                    crate::autoresolve::test_support::close_case(self.db, "case1", 20).await;
                }
                Race::CloseAndReopen => {
                    approve::close_case_with(self.db, org, "case1", 20).await?;
                    alert_incidents::update_status_with(self.db, org, "case1", "open").await?;
                }
                Race::None => {}
            }
            self.facts.may_approve(org, email, conn).await
        }

        async fn allowlisted(&self, org: &str, value: &str) -> anyhow::Result<Option<String>> {
            self.facts.allowlisted(org, value).await
        }
    }

    #[tokio::test]
    async fn a_system_runs_plan_is_decided_by_its_standing_approval_in_the_planning_commit() {
        use infra::table::{ai_grants::NewGrant, autoresolve_runs::NewRun};

        use crate::autoresolve::{
            test_support::{
                Admins, Facts, ORG, RecordingTurns, add_case_tables, close_case, memory_db,
                new_run, new_step, open_case,
            },
            triggers::SYSTEM_REQUESTER,
        };
        let blocked = |ip: &str| json!({"repo": "acme/fw", "path": "deny.txt", "content": ip});
        // (name, started by, allowlists, closed first, race, state, approver, why it waits, a
        // value a person declined in another case that the plan adds)
        #[rustfmt::skip]
        let cases = [
            ("approved", SYSTEM_REQUESTER, Lists::Clear, false, Race::None, RunState::Proceeding, Some("dana@acme.com"), None, None),
            ("allowlisted waits", SYSTEM_REQUESTER, Lists::Partner, false, Race::None, RunState::WaitingApproval, None, Some("10.0.0.2 is on the allowlist Partner egress"), None),
            ("a declined value waits", SYSTEM_REQUESTER, Lists::Clear, false, Race::None, RunState::WaitingApproval, None, Some("this plan also acts on 10.0.0.9, which a person declined"), Some("10.0.0.9")),
            ("unread targets wait", SYSTEM_REQUESTER, Lists::Unreadable, false, Race::None, RunState::WaitingApproval, None, Some("what this plan acts on could not be checked"), None),
            ("closed case declines", SYSTEM_REQUESTER, Lists::Clear, true, Race::None, RunState::Declined, None, None, None),
            ("closed case declines a person's run", "ada@acme.com", Lists::Clear, true, Race::None, RunState::Declined, None, None, None),
            ("a Stop after the checks wins", SYSTEM_REQUESTER, Lists::Clear, false, Race::Stop, RunState::WaitingApproval, None, None, None),
            ("a close after the checks declines", SYSTEM_REQUESTER, Lists::Clear, false, Race::Close, RunState::Declined, None, None, None),
            ("a close and reopen while it planned declines", SYSTEM_REQUESTER, Lists::Clear, false, Race::CloseAndReopen, RunState::Declined, None, None, None),
        ];
        for (name, requester, listed, closed, race, want, approver, reason, added) in cases {
            let db = memory_db().await;
            add_case_tables(&db).await;
            open_case(&db, "case1", 5, "10.0.0.1").await;
            let approving = NewRun {
                trigger_context: Some(
                    json!({"candidate_entities": [{"kind": "ip", "value": "10.0.0.1"}]})
                        .to_string(),
                ),
                ..new_run("r0")
            };
            autoresolve_runs::insert_with(&db, approving).await.unwrap();
            let approved = NewStep {
                tool: "edit_file".into(),
                arguments: blocked("10.0.0.1").to_string(),
                ..new_step("r0", "s0", "A", 1, "c1", "github")
            };
            autoresolve_steps::insert_many(&db, vec![approved])
                .await
                .unwrap();
            let grant = NewGrant {
                org_id: ORG,
                user_email: "dana@acme.com",
                tool: "c1:edit_file",
                operation: "f1:s0",
                scope: ai_grants::SCOPE_AUTORESOLVE,
                chat_id: None,
                granted_by: "dana@acme.com",
            };
            ai_grants::insert_with(&db, &grant, 1).await.unwrap();
            let context = json!({"candidate_entities": [{"kind": "ip", "value": "10.0.0.2"}]});
            let run = NewRun {
                autoresolve_id: Some("f1".into()),
                incident_id: Some("case1".into()),
                requester: requester.into(),
                trigger_context: Some(context.to_string()),
                connection_ids: r#"["c1"]"#.into(),
                connection_names: r#"{"c1":"github"}"#.into(),
                now_us: 10,
                ..new_run("r1")
            };
            autoresolve_runs::insert_with(&db, run).await.unwrap();
            let declined = NewRun {
                incident_id: Some("case9".into()),
                requester: SYSTEM_REQUESTER.into(),
                trigger_context: Some(
                    json!({"candidate_entities": [{"kind": "ip", "value": "10.0.0.9"}]})
                        .to_string(),
                ),
                ..new_run("r9")
            };
            autoresolve_runs::insert_with(&db, declined).await.unwrap();
            let by_person = RunPatch {
                declined_by: Some("ada@acme.com".into()),
                ..Default::default()
            };
            let (from, to) = ([RunState::Investigating], RunState::Declined);
            autoresolve_runs::set_state_with(&db, ORG, "r9", &from, to, by_person)
                .await
                .unwrap();
            if closed {
                close_case(&db, "case1", 20).await;
            }
            let facts = Racing {
                db: &db,
                facts: Facts {
                    listed: match listed {
                        Lists::Partner => vec![("10.0.0.2", "Partner egress")],
                        _ => vec![],
                    },
                    broken: listed == Lists::Unreadable,
                    ..Default::default()
                },
                race,
            };
            let mut deny = step("github", "edit_file", StepKind::Change, &[]);
            let content = ["10.0.0.1", "10.0.0.2"].into_iter().chain(added);
            deny.arguments = blocked(&content.collect::<Vec<_>>().join("\n"));
            let input = plan(vec![option("Deny 10.0.0.2", true, vec![deny])], None);
            let turns = RecordingTurns::default();
            let seams = Seams {
                db: &db,
                turns: &turns,
                connections: &OrgConnections,
                facts: &Admins,
            };
            let (_, to) = accept_plan_with(&seams, &facts, ORG, "r1", input)
                .await
                .unwrap();
            let row = autoresolve_runs::get_with(&db, ORG, "r1")
                .await
                .unwrap()
                .unwrap();
            // The planning request starts nothing: o2-ai stops the planning turn for a new one.
            assert!(turns.executed.lock().unwrap().is_empty(), "{name}");
            // That turn's end starts an approved plan, once.
            let planned = row.turn_deadline_us;
            for _ in 0..2 {
                approve::start_standing_with(&seams, ORG, "r1", planned)
                    .await
                    .unwrap();
            }
            let started = turns.executed.lock().unwrap().len();
            assert_eq!(started, usize::from(approver.is_some()), "{name}");
            let context = json_or_text(row.trigger_context.as_deref().unwrap());
            assert_eq!(
                (
                    to,
                    row.state.as_str(),
                    row.approved_by.as_deref(),
                    context["standing_reason"].as_str()
                ),
                (want, want.as_str(), approver, reason),
                "{name}"
            );
            let declined = (row.declined_by.as_deref(), row.error.as_deref());
            let closed_by_system = (Some(SYSTEM_REQUESTER), Some(approve::CASE_CLOSED));
            assert_eq!(
                declined == closed_by_system,
                want == RunState::Declined,
                "{name}"
            );
            let declined = standing::stored_targets(&row)
                .into_iter()
                .filter(|t| t.state == "declined")
                .map(|t| t.value);
            assert_eq!(
                declined.collect::<Vec<_>>(),
                Vec::from_iter(added),
                "{name}"
            );
            assert_eq!(
                context["standing_grant_id"].is_string(),
                approver.is_some(),
                "{name}"
            );
            let unchecked = standing::targets_unchecked(&row);
            assert_eq!(unchecked, listed == Lists::Unreadable, "{name}");
            let grants = standing::list_with(&db, ORG, "f1").await.unwrap();
            let kinds: Vec<Option<String>> = grants.into_iter().map(|g| g.entity_kind).collect();
            let held = match race {
                Race::Stop => vec![],
                _ => vec![Some("ip".to_string())],
            };
            assert_eq!(kinds, held, "{name}");
        }
    }

    #[tokio::test]
    async fn resolve_connections_refuses_off_run_connections() {
        let cases = [
            ("on the run", "github", None),
            (
                "in the org, not on the run",
                "postgres",
                Some("The plan uses the postgres MCP, which this AutoResolve doesn't have."),
            ),
            (
                "not in the org",
                "nope",
                Some("The plan uses the nope MCP, which this AutoResolve doesn't have."),
            ),
        ];
        for (name, key, refused) in cases {
            let input = plan(
                vec![option(
                    "o1",
                    true,
                    vec![step(key, "restart", StepKind::Change, &[])],
                )],
                None,
            );
            let got =
                resolve_connections(&OrgConnections, "acme", &input, &["c1".to_string()]).await;
            match (got, refused) {
                (Ok(ids), None) => {
                    assert_eq!(ids.get(key).map(String::as_str), Some("c1"), "{name}")
                }
                (Err(e), Some(text)) => {
                    let e = e.to_string();
                    assert!(
                        e.starts_with(text) && e.contains("missing_capability"),
                        "{name}: {e}"
                    );
                }
                (got, _) => panic!("{name}: unexpected {got:?}"),
            }
        }
    }
}
