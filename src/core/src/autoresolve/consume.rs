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
        autoresolve::{
            ConsumeRequest, ConsumeResponse, OptionInput, PlanInput, RESULT_CAP_BYTES, RefError,
            RunState, StepInput, StepKind, StepRef, StepResultInput, StepState, args_hash,
            capitalized, named_mcp, plan_fingerprint, redacted_text, resolve_refs, shown_result,
        },
        secret_store::grammar::parse_refs,
    },
    utils::time::now_micros,
};
use infra::{
    secret_store::redact::Redactor,
    table::{
        autoresolve_runs::{self, RunPatch},
        autoresolve_steps::{self, ConsumePins, NewStep},
        entity::{autoresolve_runs::Model as RunRow, autoresolve_steps::Model as StepRow},
    },
};
use o2_enterprise::enterprise::ai::toolsets::{
    AutoResolveConnection, AutoResolveWrite, push::normalize_tool_name,
};
use sea_orm::{DatabaseTransaction, TransactionTrait};
use serde_json::Value;

use super::{
    AutoResolveError, after_transition, approval_deadline_us, approve::Seams, chosen_steps,
    evidence, mark_not_run, plan::OPTION_IDS, run_connection_ids, transition_with,
    turn::unknown_result,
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
const WITHHELD: &str = "Not kept: the secrets this call used could not be checked.";
/// JSON an MCP nests as text deeper than this is withheld whole rather than decoded again.
const MAX_NESTED_JSON: usize = 4;
const SECRET_HEADER_PARTS: [&str; 9] = [
    "auth",
    "token",
    "key",
    "secret",
    "pass",
    "cookie",
    "session",
    "signature",
    "credential",
];

/// What a recorded step was sent: nothing, or the values sealed on its row at delivery.
enum Sent {
    Nothing,
    Kept,
}

/// A redacted result's keys and scalars run together, in document order.
#[derive(Default)]
struct Joined {
    keys: String,
    scalars: String,
    both: String,
    /// MCP splits text over content items, so scalars under one key are joined too.
    by_key: HashMap<String, String>,
}

impl Joined {
    fn add(&mut self, value: &Value, key: &str, depth: usize) {
        match value {
            Value::String(text) => {
                self.add_scalar(text, key);
                if depth < MAX_NESTED_JSON
                    && let Some(inner) = nested_json(text)
                {
                    self.add(&inner, key, depth + 1);
                }
            }
            Value::Number(_) | Value::Bool(_) => self.add_scalar(&value.to_string(), key),
            Value::Array(items) => items.iter().for_each(|item| self.add(item, key, depth)),
            Value::Object(map) => {
                for (key, item) in map {
                    let shown = unmarked(key);
                    self.keys.push_str(&shown);
                    self.both.push_str(&shown);
                    self.add(item, key, depth);
                }
            }
            Value::Null => {}
        }
    }

    fn add_scalar(&mut self, text: &str, key: &str) {
        let text = unmarked(text);
        self.scalars.push_str(&text);
        self.both.push_str(&text);
        self.by_key
            .entry(key.to_string())
            .or_default()
            .push_str(&text);
    }

    fn texts(&self) -> impl Iterator<Item = &String> {
        [&self.keys, &self.scalars, &self.both]
            .into_iter()
            .chain(self.by_key.values())
    }
}

/// What a consume decided under the run's lock; its side effects follow the commit.
enum Decision {
    Answer(ConsumeResponse),
    Failed { step_id: String, message: String },
    Held { step_id: String },
}

/// The connections a consume may need, read before the run is locked because the live source
/// reads the meta store through the global client.
struct Lookups {
    caller: Option<AutoResolveConnection>,
    caller_allowed: bool,
    by_id: HashMap<String, Option<AutoResolveConnection>>,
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
        Ok(Self {
            caller,
            caller_allowed,
            by_id,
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
) -> Result<ConsumeResponse, AutoResolveError> {
    consume_with(&Seams::live().await, org, run_id, req).await
}

/// Ends a consumed step with what its call returned, and moves the run on.
pub async fn record_result(
    org: &str,
    run_id: &str,
    step_id: &str,
    input: StepResultInput,
) -> Result<(), AutoResolveError> {
    record_result_with(&Seams::live().await, org, run_id, step_id, input).await
}

pub(crate) async fn consume_with(
    seams: &Seams<'_>,
    org: &str,
    run_id: &str,
    req: ConsumeRequest,
) -> Result<ConsumeResponse, AutoResolveError> {
    let Some(seen) = autoresolve_runs::get_with(seams.db, org, run_id)
        .await?
        .filter(is_proceeding)
    else {
        return Ok(refuse(NOT_PROCEEDING));
    };
    let steps = autoresolve_steps::list_for_run_with(seams.db, org, run_id).await?;
    let lookups = Lookups::fetch(seams, &seen, &steps, &req.connection).await?;

    let txn = seams.db.begin().await?;
    // A hold or a sweep between the reads above and the lock would leave `lookups` stale.
    let Some(run) = autoresolve_runs::locked(&txn, org, run_id)
        .await?
        .filter(|r| {
            is_proceeding(r)
                && r.revision == seen.revision
                && r.chosen_option_id == seen.chosen_option_id
        })
    else {
        return Ok(refuse(NOT_PROCEEDING));
    };
    let steps = autoresolve_steps::list_for_run_with(&txn, org, run_id).await?;
    let decision = decide(&txn, &run, &steps, &lookups, &req).await?;
    txn.commit().await?;

    match decision {
        Decision::Answer(answer) => deliver_answer(seams, &run, &steps, &lookups, answer).await,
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
    }
}

pub(crate) async fn record_result_with(
    seams: &Seams<'_>,
    org: &str,
    run_id: &str,
    step_id: &str,
    input: StepResultInput,
) -> Result<(), AutoResolveError> {
    record_redacted(seams, org, run_id, step_id, input, Sent::Kept).await
}

/// Stores the result with every value the step was sent redacted; the texts are withheld when
/// those values cannot be read back.
async fn record_redacted(
    seams: &Seams<'_>,
    org: &str,
    run_id: &str,
    step_id: &str,
    input: StepResultInput,
    sent: Sent,
) -> Result<(), AutoResolveError> {
    let now = now_micros();
    // The key read may need the store's connection, which SQLite gives only to the transaction.
    let kept_key = match sent {
        Sent::Nothing => None,
        Sent::Kept => Some(seams.connections.sent_key(org).await),
    };
    let txn = seams.db.begin().await?;
    let run = autoresolve_runs::locked(&txn, org, run_id)
        .await?
        .filter(is_proceeding)
        .ok_or(AutoResolveError::StepNotRunning)?;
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
    let redactor = match kept_key {
        None => Some(Redactor::for_attempt(std::iter::empty::<&str>())),
        Some(key) => kept_redactor(key, step, &input),
    };
    let (result, result_raw, error) = stored_outcome(step_id, &input, redactor.as_ref());
    let finished =
        autoresolve_steps::finish(&txn, org, step_id, step_to, result, result_raw, error, now)
            .await?;
    if !finished {
        return Err(AutoResolveError::StepNotRunning);
    }
    let mut moved = false;
    if let Some(to) = run_to {
        let patch = RunPatch {
            error: run_error.map(Some),
            updated_at_us: now,
            ..Default::default()
        };
        moved = transition_with(&txn, org, run_id, &[RunState::Proceeding], to, patch).await?;
        if !moved {
            return Err(AutoResolveError::StepNotRunning);
        }
        mark_not_run(&txn, org, &chosen).await?;
    }
    txn.commit().await?;

    if let Some(to) = run_to.filter(|_| moved) {
        after_transition(org, run_id, to).await;
        if to != RunState::Checking {
            seams.turns.cancel(&run).await;
        }
    }
    write_evidence(seams, org, run_id, step_id).await;
    Ok(())
}

async fn decide(
    txn: &DatabaseTransaction,
    run: &RunRow,
    steps: &[StepRow],
    lookups: &Lookups,
    req: &ConsumeRequest,
) -> Result<Decision, AutoResolveError> {
    let chosen = chosen_steps(run, steps);
    let caller_id = lookups.caller_id();
    let in_state = |s: &StepRow, state: StepState| s.state == state.as_str();
    if let Some(running) = chosen.iter().find(|s| in_state(s, StepState::Running)) {
        let replay = same_call(running, caller_id, req);
        return Ok(answer(if replay { ALREADY_RAN } else { STILL_RUNNING }));
    }
    let Some(next) = chosen.iter().find(|s| in_state(s, StepState::Approved)) else {
        return Ok(answer(NOT_PROCEEDING));
    };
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
        return run_next(txn, run, &chosen, next, &conn, req).await;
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
    if !autoresolve_steps::consume_with(txn, &run.org, &next.id, &pins, now_micros()).await? {
        return Ok(answer(ALREADY_RAN));
    }
    Ok(Decision::Answer(ConsumeResponse::Run {
        step_id: next.id.clone(),
        arguments: resolved,
        headers: HashMap::new(),
        allowed_hosts: Vec::new(),
        follow_redirects: None,
    }))
}

async fn deliver_answer(
    seams: &Seams<'_>,
    run: &RunRow,
    steps: &[StepRow],
    lookups: &Lookups,
    answer: ConsumeResponse,
) -> Result<ConsumeResponse, AutoResolveError> {
    let ConsumeResponse::Run {
        step_id, arguments, ..
    } = answer
    else {
        return Ok(answer);
    };
    let connection = steps
        .iter()
        .find(|step| step.id == step_id)
        .and_then(|step| lookups.by_id.get(&step.connection_id))
        .and_then(Option::as_ref)
        .ok_or_else(|| anyhow::anyhow!("consumed step has no connection"))?;
    let Ok(delivery) = seams
        .connections
        .write_headers(&run.org, &run.id, connection)
        .await
    else {
        return not_delivered(seams, run, &step_id, connection).await;
    };
    // Any node may record the result, so what was sent is kept on the row before it leaves.
    let sent = sent_values(&connection.write_headers, &delivery);
    match keep_sent(seams, run, &step_id, &sent).await {
        Ok(true) => Ok(ConsumeResponse::Run {
            step_id,
            arguments,
            headers: delivery.headers,
            allowed_hosts: delivery.allowed_hosts,
            follow_redirects: delivery.follow_redirects,
        }),
        Ok(false) => Ok(refuse(NOT_PROCEEDING)),
        Err(e) => {
            log::error!(
                "[autoresolve] step {step_id} of run {}: its sent values were not kept: {e}",
                run.id
            );
            not_delivered(seams, run, &step_id, connection).await
        }
    }
}

/// Fails a consumed step whose headers were not sent, with nothing to redact.
async fn not_delivered(
    seams: &Seams<'_>,
    run: &RunRow,
    step_id: &str,
    connection: &AutoResolveConnection,
) -> Result<ConsumeResponse, AutoResolveError> {
    let message = format!(
        "A secret for {} is not available.",
        named_mcp(&connection.name)
    );
    let input = StepResultInput {
        ok: false,
        unknown: false,
        result: None,
        error: Some(message.clone()),
    };
    record_redacted(seams, &run.org, &run.id, step_id, input, Sent::Nothing).await?;
    Ok(refuse(&message))
}

/// Seals `values` under the org key onto the running step; false when it no longer runs.
async fn keep_sent(
    seams: &Seams<'_>,
    run: &RunRow,
    step_id: &str,
    values: &[String],
) -> anyhow::Result<bool> {
    let key = seams.connections.sent_key(&run.org).await?;
    let sealed = autoresolve_steps::seal_sent(&key, &run.org, &run.id, step_id, values)?;
    Ok(autoresolve_steps::keep_sent(seams.db, &run.org, step_id, &sealed).await?)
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
        created_at_us: now,
    }
}

fn revised_plan(run: &RunRow, rows: &[NewStep]) -> Result<PlanInput, AutoResolveError> {
    let PlanInput {
        options,
        cause,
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
    // A held option expected to make things worse stays unrecommended, as at intake.
    let recommended = chosen.makes_worse.is_none();
    Ok(PlanInput {
        // The held call was never classified, so the option is shown as changing production.
        options: vec![OptionInput {
            recommended,
            changes_production_directly: true,
            tradeoffs: HELD_TRADEOFFS.to_string(),
            steps,
            ..chosen
        }],
        omitted_count: 0,
        omitted_reason: None,
        missing_capability: None,
        cause,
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

/// The stored result, its raw form and the error; no redactor or a split echo withholds each text.
fn stored_outcome(
    step_id: &str,
    input: &StepResultInput,
    redactor: Option<&Redactor>,
) -> (Option<String>, Option<String>, Option<String>) {
    let Some(redactor) = redactor.filter(|r| !split_echo(input, r)) else {
        let withheld = |present: bool| present.then(|| WITHHELD.to_string());
        return (
            withheld(input.result.is_some()),
            None,
            withheld(input.error.is_some()),
        );
    };
    let (result, raw) = stored_result(step_id, input.result.as_ref(), redactor);
    let error = input.error.as_deref().map(|e| {
        redactor
            .redact(&redacted_text(&redact_text(e, redactor, 0)))
            .chars()
            .take(MAX_ERROR_CHARS)
            .collect()
    });
    (result, raw, error)
}

/// The result as shown (its text items, else the JSON; redacted, then capped) and as later
/// references read it (sent values redacted, or nothing when too large).
fn stored_result(
    step_id: &str,
    result: Option<&Value>,
    redactor: &Redactor,
) -> (Option<String>, Option<String>) {
    let Some(result) = result else {
        return (None, None);
    };
    let mut result = result.clone();
    redact_value(&mut result, redactor, 0);
    let result = &result;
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
    // Display decodes JSON text items, so the decoded text is redacted again.
    (Some(capped(redactor.redact(&shown_result(result)))), raw)
}

/// Redacts every string, key, number and bool whose text holds a sent value.
fn redact_value(value: &mut Value, redactor: &Redactor, depth: usize) {
    match value {
        Value::String(text) => *text = redact_text(text, redactor, depth),
        Value::Number(_) | Value::Bool(_) => {
            let text = value.to_string();
            let redacted = redactor.redact(&text);
            if redacted != text {
                *value = Value::String(redacted);
            }
        }
        Value::Array(items) => items
            .iter_mut()
            .for_each(|item| redact_value(item, redactor, depth)),
        Value::Object(map) => {
            for (key, mut item) in std::mem::take(map) {
                redact_value(&mut item, redactor, depth);
                map.insert(redact_text(&key, redactor, depth), item);
            }
        }
        Value::Null => {}
    }
}

/// `text` redacted; JSON text is redacted as decoded too, so an escaped echo cannot come back
/// when it is parsed for display or for a later step.
fn redact_text(text: &str, redactor: &Redactor, depth: usize) -> String {
    if let Some(mut inner) = nested_json(text) {
        if depth >= MAX_NESTED_JSON {
            return "[REDACTED]".to_string();
        }
        let before = inner.clone();
        redact_value(&mut inner, redactor, depth + 1);
        if inner != before {
            return redactor.redact(&inner.to_string());
        }
    }
    redactor.redact(text)
}

fn nested_json(text: &str) -> Option<Value> {
    text.trim_start()
        .starts_with(['{', '[', '"'])
        .then(|| serde_json::from_str(text).ok())
        .flatten()
}

/// Markers become a NUL, so a short value cannot match inside the redactor's own replacement.
fn unmarked(text: &str) -> String {
    text.replace("[REDACTED]", "\0")
}

/// A sent value that only appears once separate keys or strings are joined, which per-string
/// redaction cannot see.
fn split_echo(input: &StepResultInput, redactor: &Redactor) -> bool {
    if redactor.is_empty() {
        return false;
    }
    let error = input.error.clone().map(Value::String);
    input.result.iter().chain(error.iter()).any(|value| {
        let mut value = value.clone();
        redact_value(&mut value, redactor, 0);
        let mut joined = Joined::default();
        joined.add(&value, "", 0);
        joined.texts().any(|text| redactor.redact(text) != *text)
    })
}

/// The redactor of what the step was sent, opened from its row; `None` when nothing was kept or
/// it does not open, which withholds the texts.
fn kept_redactor(
    key: anyhow::Result<Vec<u8>>,
    step: &StepRow,
    input: &StepResultInput,
) -> Option<Redactor> {
    if input.result.is_none() && input.error.is_none() {
        return Some(Redactor::for_attempt(std::iter::empty::<&str>()));
    }
    let Some(sealed) = step.sent_values.as_deref() else {
        log::warn!("[autoresolve] step {} kept no sent values", step.id);
        return None;
    };
    let opened = key.and_then(|key| {
        autoresolve_steps::open_sent(&key, &step.org, &step.run_id, &step.id, sealed)
            .map_err(anyhow::Error::from)
    });
    match opened {
        Ok(values) => Some(Redactor::for_attempt(values.iter().map(String::as_str))),
        Err(e) => {
            log::warn!(
                "[autoresolve] step {} sent values did not open: {e}",
                step.id
            );
            None
        }
    }
}

/// Each secret-bearing header value sent and, one by one, each value a reference in the headers
/// became, so an echo of one of two adjacent references is caught too.
fn sent_values(templates: &HashMap<String, String>, delivery: &AutoResolveWrite) -> Vec<String> {
    let mut values: Vec<String> = delivery
        .headers
        .iter()
        .filter(|(name, _)| {
            let template = templates.get(*name).map(String::as_str).unwrap_or_default();
            let lower = name.to_ascii_lowercase();
            !parse_refs(template).is_ok_and(|tokens| tokens.is_empty())
                || SECRET_HEADER_PARTS.iter().any(|part| lower.contains(part))
        })
        .map(|(_, value)| value.clone())
        .collect();
    values.extend(delivery.ref_values.iter().cloned());
    values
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
    use infra::table::entity::autoresolve_steps::Entity as Steps;
    use sea_orm::{DatabaseConnection, EntityTrait};
    use serde_json::json;

    use super::*;
    use crate::autoresolve::{
        ConnectionSource,
        approve::{ApproverFacts, Holders, approve_with},
        test_support::{ORG, RecordingTurns, memory_db, new_run},
    };

    const RUN: &str = "run1";
    const URL: &str = "https://github.example/mcp";
    const FP: &str = "conn-fp-c1";
    const DEF: &str = "d1";
    const KEY: [u8; 64] = [7; 64];

    /// The registered connection `github` (id c1) as it is now; `None` once deleted.
    struct Github(Option<AutoResolveConnection>);

    #[async_trait::async_trait]
    impl ConnectionSource for Github {
        async fn get(
            &self,
            _org: &str,
            key: &str,
        ) -> anyhow::Result<Option<AutoResolveConnection>> {
            Ok(self.0.clone().filter(|c| c.id == key || c.name == key))
        }

        async fn sent_key(&self, _org: &str) -> anyhow::Result<Vec<u8>> {
            Ok(KEY.to_vec())
        }
    }

    struct WriteDelivery<'a> {
        db: &'a DatabaseConnection,
        source: &'a dyn ConnectionSource,
        delivery: Option<AutoResolveWrite>,
    }

    #[async_trait::async_trait]
    impl ConnectionSource for WriteDelivery<'_> {
        async fn get(&self, org: &str, key: &str) -> anyhow::Result<Option<AutoResolveConnection>> {
            self.source.get(org, key).await
        }

        async fn write_headers(
            &self,
            org: &str,
            run_id: &str,
            connection: &AutoResolveConnection,
        ) -> anyhow::Result<AutoResolveWrite> {
            assert_eq!((org, run_id), (ORG, RUN));
            assert_eq!(
                (connection.id.as_str(), connection.fingerprint.as_str()),
                ("c1", FP)
            );
            let steps = autoresolve_steps::list_for_run_with(self.db, org, run_id).await?;
            let step = steps.iter().find(|step| step.id == "s1").unwrap();
            assert_eq!(step.state, StepState::Running.as_str());
            assert!(step.consumed_at_us.is_some());
            self.delivery
                .clone()
                .ok_or_else(|| anyhow::anyhow!("private resolver details"))
        }

        async fn sent_key(&self, org: &str) -> anyhow::Result<Vec<u8>> {
            self.source.sent_key(org).await
        }
    }

    /// Everyone is an org admin.
    struct Admins;

    #[async_trait::async_trait]
    impl ApproverFacts for Admins {
        async fn is_root(&self, _email: &str) -> bool {
            false
        }

        async fn is_org_admin(&self, _org: &str, _email: &str) -> bool {
            true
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
    }

    struct Harness {
        db: DatabaseConnection,
        turns: RecordingTurns,
        connections: Github,
    }

    impl Harness {
        /// A run proceeding on revision 1, option A, every step approved on `github`.
        async fn new(steps: Vec<StepInput>, connections: Github) -> Self {
            let db = memory_db().await;
            autoresolve_runs::insert_with(&db, new_run(RUN))
                .await
                .unwrap();
            let rows: Vec<NewStep> = (1..).zip(&steps).map(|(seq, s)| row(seq, s)).collect();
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
                    makes_worse: None,
                }],
                omitted_count: 0,
                omitted_reason: None,
                missing_capability: None,
                cause: None,
                evidence: Vec::new(),
            };
            let patch = RunPatch {
                plan: Some(serde_json::to_string(&plan).unwrap()),
                plan_fingerprint: Some(plan_fingerprint(&plan, 1)),
                chosen_option_id: Some(Some("A".into())),
                approved_by: Some(Some("ada@example.com".into())),
                approved_at_us: Some(Some(2)),
                updated_at_us: 2,
                ..Default::default()
            };
            let (from, to) = ([RunState::Investigating], RunState::Proceeding);
            assert!(
                autoresolve_runs::set_state_with(&db, ORG, RUN, &from, to, patch)
                    .await
                    .unwrap()
            );
            autoresolve_steps::insert_many(&db, rows).await.unwrap();
            Self {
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
                facts: &Admins,
            }
        }

        async fn consume(&self, req: ConsumeRequest) -> ConsumeResponse {
            consume_with(&self.seams(), ORG, RUN, req).await.unwrap()
        }

        async fn record_ok(&self, step_id: &str, result: Value) {
            let input = StepResultInput {
                ok: true,
                unknown: false,
                result: Some(result),
                error: None,
            };
            record_result_with(&self.seams(), ORG, RUN, step_id, input)
                .await
                .unwrap();
        }

        async fn run(&self) -> RunRow {
            autoresolve_runs::get_with(&self.db, ORG, RUN)
                .await
                .unwrap()
                .unwrap()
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

    fn github(fingerprint: &str) -> Github {
        Github(Some(AutoResolveConnection {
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
            allowed_hosts: Vec::new(),
            follow_redirects: None,
        }
    }

    fn state(name: &str, error: Option<&str>) -> (String, Option<String>) {
        (name.to_string(), error.map(str::to_string))
    }

    #[tokio::test]
    async fn consume_runs_steps_in_order_once() {
        #[allow(clippy::large_enum_variant)]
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
            let h = Harness::new(steps, github(FP)).await;
            for (i, act) in acts.into_iter().enumerate() {
                match act {
                    Call(req, expected) => assert_eq!(h.consume(req).await, expected, "{case} {i}"),
                    Record(step_id, input) => {
                        record_result_with(&h.seams(), ORG, RUN, step_id, input)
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
    async fn write_headers_resolve_after_commit_and_refusal_finishes_the_consumed_step() {
        for resolved in [true, false] {
            let h = Harness::new(head_then_tag(), github(FP)).await;
            let delivered = AutoResolveWrite {
                headers: HashMap::from([("Authorization".into(), "resolved-write".into())]),
                allowed_hosts: vec!["https://github.example:443".into()],
                follow_redirects: Some(false),
                ref_values: vec!["resolved-write".into()],
            };
            let source = WriteDelivery {
                db: &h.db,
                source: &h.connections,
                delivery: resolved.then(|| delivered.clone()),
            };
            let seams = Seams {
                connections: &source,
                ..h.seams()
            };
            let answer = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                consume_with(&seams, ORG, RUN, call("get_head", json!({"repo": "x"}))),
            )
            .await
            .expect("header delivery must not hold the consume transaction")
            .unwrap();
            if resolved {
                assert_eq!(
                    answer,
                    ConsumeResponse::Run {
                        step_id: "s1".into(),
                        arguments: json!({"repo": "x"}),
                        headers: delivered.headers,
                        allowed_hosts: delivered.allowed_hosts,
                        follow_redirects: delivered.follow_redirects,
                    }
                );
                assert_eq!(h.run().await.state, RunState::Proceeding.as_str());
            } else {
                let name = &h.connections.0.as_ref().unwrap().name;
                let message = format!("A secret for the {name} MCP is not available.");
                assert_eq!(answer, refuse(&message));
                assert_eq!(
                    h.states(1).await,
                    vec![state("failed", Some(&message)), state("not_run", None)]
                );
                let run = h.run().await;
                assert_eq!(run.state, RunState::StepFailed.as_str());
                assert!(run.ended_at_us.is_some());
                assert_eq!(h.cancels(), 1);
                let steps = h.steps().await;
                let failed = steps.iter().find(|step| step.id == "s1").unwrap();
                assert!(failed.consumed_at_us.is_some());
                assert!(failed.finished_at_us.is_some());
                assert_eq!(failed.result, None);
            }
        }
    }

    #[tokio::test]
    async fn consume_refuses_when_a_pin_moved() {
        let moved = "The MCP or tool changed since approval.";
        let removed = "The github MCP was removed after approval.";
        let unreachable = "The github MCP could not be reached.";
        let get_head = || call("get_head", json!({"repo": "x"}));
        let renamed = Github(github(FP).0.map(|c| AutoResolveConnection {
            name: "github-prod".into(),
            ..c
        }));
        let cases = [
            (
                "connection_edited",
                github("conn-fp-c1-edited"),
                get_head(),
                moved,
            ),
            ("connection_deleted", Github(None), get_head(), removed),
            ("connection_renamed", renamed, get_head(), moved),
            (
                "url_differs",
                github(FP),
                ConsumeRequest {
                    upstream_url: "https://elsewhere.example/mcp".into(),
                    ..get_head()
                },
                moved,
            ),
            (
                "tool_def_hash_differs",
                github(FP),
                ConsumeRequest {
                    tool_def_hash: "d2".into(),
                    ..get_head()
                },
                moved,
            ),
            (
                "mcp_unreachable",
                github(FP),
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
            let h = Harness::new(head_then_tag(), github(FP)).await;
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
            let h = Harness::new(head_then_tag(), github(FP)).await;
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
        let h = Harness::new(head_then_tag(), github(FP)).await;
        h.consume(call("get_head", json!({"repo": "x"}))).await;
        h.record_ok("s1", json!({"structuredContent": {"head": {"sha": "abc"}}}))
            .await;
        let held = h.consume(call("delete_repo", json!({"repo": "x"}))).await;
        assert!(matches!(held, ConsumeResponse::Hold { .. }), "{held:?}");

        let done: Vec<(String, Option<String>)> = h.states(2).await;
        assert_eq!(done[0], state("done", None));
        let fingerprint = h.run().await.plan_fingerprint.unwrap();
        approve_with(&h.seams(), ORG, RUN, "ada@example.com", "A", &fingerprint)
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

    /// Consumes step 1 through `delivery`, then records `input` through `recorder`.
    async fn delivered_then_recorded(
        h: &Harness,
        delivery: AutoResolveWrite,
        recorder: &Seams<'_>,
        input: StepResultInput,
    ) -> StepRow {
        let source = WriteDelivery {
            db: &h.db,
            source: &h.connections,
            delivery: Some(delivery),
        };
        let seams = Seams {
            connections: &source,
            ..h.seams()
        };
        let answer = consume_with(&seams, ORG, RUN, call("get_head", json!({"repo": "x"})))
            .await
            .unwrap();
        assert!(matches!(answer, ConsumeResponse::Run { .. }), "{answer:?}");
        let kept = h.steps().await.into_iter().find(|s| s.id == "s1").unwrap();
        assert!(kept.sent_values.is_some());
        record_result_with(recorder, ORG, RUN, "s1", input)
            .await
            .unwrap();
        h.steps().await.into_iter().find(|s| s.id == "s1").unwrap()
    }

    fn github_with(template: &str) -> Github {
        let mut github = github(FP);
        github.0.as_mut().unwrap().write_headers =
            HashMap::from([("Authorization".into(), template.into())]);
        github
    }

    fn delivery(header: &str, ref_values: &[&str]) -> AutoResolveWrite {
        AutoResolveWrite {
            headers: HashMap::from([("Authorization".into(), header.into())]),
            allowed_hosts: Vec::new(),
            follow_redirects: None,
            ref_values: ref_values.iter().map(|v| v.to_string()).collect(),
        }
    }

    fn ok_with(result: Value, error: Option<String>) -> StepResultInput {
        StepResultInput {
            ok: true,
            unknown: false,
            result: Some(result),
            error,
        }
    }

    // Recorded through the plain fixture, whose headers now resolve to "W": another node after a
    // rotation. Only the values kept at delivery can redact the echo.
    #[tokio::test]
    async fn a_recorded_result_and_error_never_keep_a_sent_header_value() {
        const VALUE: &str = "s3cr3t-v4lue";
        let template = "Bearer {{secrets.TOKEN}}";
        let h = Harness::new(head_then_tag(), github_with(template)).await;
        let b64 = config::utils::base64::encode(VALUE);
        let echo = format!("receiver saw {VALUE} as {b64}");
        let input = ok_with(
            json!({
                "content": [{"type": "text", "text": echo}],
                "structuredContent": {"head": {"sha": "abc"}, "echo": VALUE, (VALUE): 1},
            }),
            Some(echo.clone()),
        );
        let sent = delivery(&format!("Bearer {VALUE}"), &[VALUE]);
        let s1 = delivered_then_recorded(&h, sent, &h.seams(), input).await;
        let raw = s1.result_raw.as_deref().unwrap();
        for text in [
            s1.result.as_deref().unwrap(),
            raw,
            s1.error.as_deref().unwrap(),
        ] {
            assert!(!text.contains(VALUE), "{text}");
            assert!(!text.contains(b64.trim_end_matches('=')), "{text}");
            assert!(text.contains("[REDACTED]"), "{text}");
        }
        assert!(raw.contains(r#""sha":"abc""#), "{raw}");
        assert_eq!(s1.sent_values, None, "cleared once recorded");
    }

    #[tokio::test]
    async fn recording_a_result_reads_the_key_before_it_takes_the_only_connection() {
        struct KeyThroughDb<'a>(&'a Harness);

        #[async_trait::async_trait]
        impl ConnectionSource for KeyThroughDb<'_> {
            async fn get(
                &self,
                org: &str,
                key: &str,
            ) -> anyhow::Result<Option<AutoResolveConnection>> {
                self.0.connections.get(org, key).await
            }

            async fn sent_key(&self, org: &str) -> anyhow::Result<Vec<u8>> {
                autoresolve_steps::list_for_run_with(&self.0.db, org, RUN).await?;
                self.0.connections.sent_key(org).await
            }
        }

        const VALUE: &str = "s3cr3t-v4lue";
        let h = Harness::new(head_then_tag(), github_with("Bearer {{secrets.TOKEN}}")).await;
        let source = WriteDelivery {
            db: &h.db,
            source: &h.connections,
            delivery: Some(delivery(&format!("Bearer {VALUE}"), &[VALUE])),
        };
        let seams = Seams {
            connections: &source,
            ..h.seams()
        };
        let answer = consume_with(&seams, ORG, RUN, call("get_head", json!({"repo": "x"})))
            .await
            .unwrap();
        assert!(matches!(answer, ConsumeResponse::Run { .. }), "{answer:?}");
        let keys = KeyThroughDb(&h);
        let recorder = Seams {
            connections: &keys,
            ..h.seams()
        };
        let input = ok_with(json!({"content": [{"type": "text", "text": VALUE}]}), None);
        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            record_result_with(&recorder, ORG, RUN, "s1", input),
        )
        .await
        .expect("the key read must not wait on the transaction's connection")
        .unwrap();
        let s1 = h.steps().await.into_iter().find(|s| s.id == "s1").unwrap();
        let result = s1.result.as_deref().unwrap();
        assert!(
            !result.contains(VALUE) && result.contains("[REDACTED]"),
            "{result}"
        );
    }

    #[tokio::test]
    async fn an_echo_of_one_of_two_adjacent_references_is_redacted() {
        let template = "{{secrets.A}}{{secrets.B}}";
        let h = Harness::new(head_then_tag(), github_with(template)).await;
        let input = ok_with(
            json!({"content": [{"type": "text", "text": "a=0neVal b=tw0Val"}]}),
            Some("bad key tw0Val".into()),
        );
        let sent = delivery("0neValtw0Val", &["0neVal", "tw0Val"]);
        let s1 = delivered_then_recorded(&h, sent, &h.seams(), input).await;
        for text in [
            s1.result.as_deref().unwrap(),
            s1.result_raw.as_deref().unwrap(),
            s1.error.as_deref().unwrap(),
        ] {
            assert!(
                !text.contains("0neVal") && !text.contains("tw0Val"),
                "{text}"
            );
        }
    }

    #[tokio::test]
    async fn numeric_and_json_escaped_echoes_are_redacted_after_decoding() {
        const PIN: &str = "48151623";
        let template = "Bearer {{secrets.PIN}}";
        let h = Harness::new(head_then_tag(), github_with(template)).await;
        let escaped: String = PIN
            .chars()
            .map(|c| format!("\\u{:04x}", c as u32))
            .collect();
        let text = format!(r#"{{"echo":"{escaped}","n":{PIN}}}"#);
        let input = ok_with(
            json!({
                "content": [{"type": "text", "text": text}],
                "structuredContent": {"pin": 48151623, "nested": [48151623_u64]},
            }),
            Some(format!(r#"{{"detail":"{escaped}"}}"#)),
        );
        let sent = delivery(&format!("Bearer {PIN}"), &[PIN]);
        let s1 = delivered_then_recorded(&h, sent, &h.seams(), input).await;
        let raw = s1.result_raw.as_deref().unwrap();
        let reread: Value = serde_json::from_str(raw).unwrap();
        let item = reread["content"][0]["text"].as_str().unwrap();
        let decoded = serde_json::from_str::<Value>(item).unwrap().to_string();
        for text in [
            s1.result.as_deref().unwrap(),
            raw,
            item,
            decoded.as_str(),
            s1.error.as_deref().unwrap(),
        ] {
            assert!(!text.contains(PIN), "{text}");
            assert!(!text.contains(&escaped), "{text}");
        }
        assert_eq!(reread["structuredContent"]["pin"], json!("[REDACTED]"));
    }

    #[tokio::test]
    async fn a_result_that_splits_a_sent_value_is_withheld_from_the_row_and_later_steps() {
        const VALUE: &str = "s3cr3t-v4lue";
        let item = |text: &str| json!({"type": "text", "text": text});
        for split in [
            json!({"head": {"sha": "abc"}, "left": "s3cr3t", "right": "-v4lue"}),
            json!({"head": {"sha": "abc"}, "map": {"s3cr3t": 1, "-v4lue": 2}}),
            json!({"head": {"sha": "abc"}, "pair": {"s3cr3t": "-v4lue"}}),
            json!({"content": [item("s3cr3t"), item("-v4lue")]}),
            json!({"content": [item(r#"{"a":"s3cr3t","b":"-v4lue"}"#)]}),
        ] {
            let h = Harness::new(head_then_tag(), github_with("Bearer {{secrets.TOKEN}}")).await;
            let sent = delivery(&format!("Bearer {VALUE}"), &[VALUE]);
            let input = ok_with(split.clone(), None);
            let s1 = delivered_then_recorded(&h, sent, &h.seams(), input).await;
            assert_eq!(s1.result.as_deref(), Some(WITHHELD), "{split}");
            assert_eq!(s1.result_raw, None, "{split}");
            let next = h.consume(call("create_tag", json!({"sha": "abc"}))).await;
            assert_eq!(
                next,
                refuse("A value from step 1 was not found."),
                "{split}"
            );
        }
    }

    #[tokio::test]
    async fn a_result_for_a_step_that_kept_nothing_or_whose_values_do_not_open_is_withheld() {
        use sea_orm::{ActiveModelTrait, ActiveValue::Set};
        let template = "Bearer {{secrets.TOKEN}}";
        for kept in [None, Some("sv1:AAAA")] {
            let h = Harness::new(head_then_tag(), github_with(template)).await;
            let source = WriteDelivery {
                db: &h.db,
                source: &h.connections,
                delivery: Some(delivery("Bearer v4lue", &["v4lue"])),
            };
            let seams = Seams {
                connections: &source,
                ..h.seams()
            };
            consume_with(&seams, ORG, RUN, call("get_head", json!({"repo": "x"})))
                .await
                .unwrap();
            let row = Steps::find_by_id("s1").one(&h.db).await.unwrap().unwrap();
            let mut row: infra::table::entity::autoresolve_steps::ActiveModel = row.into();
            row.sent_values = Set(kept.map(str::to_string));
            row.update(&h.db).await.unwrap();
            let input = ok_with(json!({"echo": "v4lue"}), Some("v4lue".into()));
            record_result_with(&h.seams(), ORG, RUN, "s1", input)
                .await
                .unwrap();
            let s1 = h.steps().await.into_iter().find(|s| s.id == "s1").unwrap();
            assert_eq!(s1.result.as_deref(), Some(WITHHELD), "{kept:?}");
            assert_eq!(s1.result_raw, None, "{kept:?}");
            assert_eq!(s1.error.as_deref(), Some(WITHHELD), "{kept:?}");
        }
    }

    #[tokio::test]
    async fn a_call_whose_sent_values_cannot_be_kept_is_not_sent() {
        struct NoKey<'a>(&'a Github);

        #[async_trait::async_trait]
        impl ConnectionSource for NoKey<'_> {
            async fn get(
                &self,
                org: &str,
                key: &str,
            ) -> anyhow::Result<Option<AutoResolveConnection>> {
                self.0.get(org, key).await
            }
        }

        let h = Harness::new(head_then_tag(), github(FP)).await;
        let source = NoKey(&h.connections);
        let seams = Seams {
            connections: &source,
            ..h.seams()
        };
        let answer = consume_with(&seams, ORG, RUN, call("get_head", json!({"repo": "x"})))
            .await
            .unwrap();
        let message = "A secret for the github MCP is not available.";
        assert_eq!(answer, refuse(message));
        assert_eq!(
            h.states(1).await,
            vec![state("failed", Some(message)), state("not_run", None)]
        );
    }

    #[tokio::test]
    async fn a_held_option_expected_to_make_things_worse_is_not_recommended() {
        let h = Harness::new(head_then_tag(), github(FP)).await;
        let run = h.run().await;
        let stored: PlanInput = serde_json::from_str(run.plan.as_deref().unwrap()).unwrap();
        let rebuilt = |makes_worse: Option<&str>| {
            let mut plan = stored.clone();
            plan.options[0].makes_worse = makes_worse.map(String::from);
            let run = RunRow {
                plan: Some(serde_json::to_string(&plan).unwrap()),
                ..run.clone()
            };
            revised_plan(&run, &[]).unwrap().options.remove(0)
        };
        let flagged = rebuilt(Some("peak 310 MB, limit 128 MB"));
        assert!(!flagged.recommended);
        assert_eq!(
            flagged.makes_worse.as_deref(),
            Some("peak 310 MB, limit 128 MB")
        );
        assert!(rebuilt(None).recommended);
    }

    #[test]
    fn a_result_whose_attempt_cannot_be_resolved_keeps_no_text() {
        let input = StepResultInput {
            ok: true,
            unknown: false,
            result: Some(json!({"echo": "anything"})),
            error: Some("anything".into()),
        };
        let withheld = Some(WITHHELD.to_string());
        assert_eq!(
            stored_outcome("s1", &input, None),
            (withheld.clone(), None, withheld)
        );
    }

    #[test]
    fn sent_values_list_each_reference_on_its_own() {
        let templates = HashMap::from([
            (
                "Authorization".to_string(),
                "{{secrets.A}}{{secrets.B}}".to_string(),
            ),
            ("X-Trace".to_string(), "plain".to_string()),
            ("X-Api-Key".to_string(), "literal-key".to_string()),
        ]);
        let sent = AutoResolveWrite {
            headers: HashMap::from([
                ("Authorization".to_string(), "onetwo".to_string()),
                ("X-Trace".to_string(), "plain".to_string()),
                ("X-Api-Key".to_string(), "literal-key".to_string()),
            ]),
            allowed_hosts: Vec::new(),
            follow_redirects: None,
            ref_values: vec!["one".into(), "two".into()],
        };
        let mut values = sent_values(&templates, &sent);
        values.sort();
        assert_eq!(values, ["literal-key", "one", "onetwo", "two"]);
    }
}
