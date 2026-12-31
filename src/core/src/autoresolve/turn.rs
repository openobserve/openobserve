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

//! An AutoResolve run's agent turns: planning, executing, the one retry of a check, and settling
//! the run when a turn ends without moving it on.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, LazyLock},
    time::Duration,
};

use config::{
    meta::autoresolve::{
        RunState, StepState, TriggerKind, capitalized, named_mcps, redact_secrets, result_text,
    },
    utils::redact::redact_internal_details,
};
use infra::table::{
    autoresolve_corrections,
    autoresolve_runs::{self as runs_table, RunPatch},
    autoresolve_steps,
    entity::{
        autoresolve_corrections::Model as CorrectionRow, autoresolve_runs::Model as RunRow,
        autoresolve_steps::Model as StepRow,
    },
    org_ai_toolsets::{self, OrgToolset, ToolsetHealth},
};
use o2_enterprise::enterprise::{
    ai::{
        chat::{
            OnCommit, PersistSettings, TurnCaps, TurnEnd, TurnIdentity, TurnResult, TurnSpec,
            batcher::DurableEvent, spawn_headless_turn,
        },
        client::{
            AUTORESOLVE_AGENT_TYPE, AiCaller, QueryRequest, SESSION_ID_HEADER, get_agent_client,
        },
        toolsets::{
            McpEntry,
            push::{autoresolve_entries, load_agent_names, normalize_tool_name},
        },
    },
    autoresolve::token::mint,
    common::config::get_config as get_o2_config,
};
use regex::Regex;
use sea_orm::{ConnectionTrait, DatabaseConnection, TransactionTrait};
use serde_json::{Value, json};
use tokio::{sync::mpsc, time::Instant};

use super::{
    AutoResolveError, after_transition, approve, chosen_steps, json_or_text,
    live::MCP_KIND,
    mark_not_run, run_connection_ids,
    standing::{self, LiveStanding, PlanTarget},
    token_ttl_secs, transition_with, trigger_label, turn_deadline_us,
};
use crate::ai_chat::{
    StreamChatStore,
    admission::{self, AdmitError, AdmittedTurn},
    cancel::cancel_chat_turn,
    toolset_calls::is_call_failed,
};

/// How often a running turn re-reads its run to notice that the run ended under it.
const CHECK_INTERVAL: Duration = Duration::from_secs(5);
const CANCEL_TOKEN_TTL_SECS: i64 = 60;
/// Longest part of the turn's own error a failure sentence quotes.
const MAX_TURN_ERROR_CHARS: usize = 160;
/// Nobody can retry a triggered run from Slack, so its refusal names what does start one.
const TRIGGERED_RETRY: &str = "It runs again the next time its trigger fires, or use Run now.";
/// The cancelled turn holds the run's session through its cancel grace and final flush; the
/// check retry waits that long and this much more.
const CHECK_ADMIT_MARGIN: Duration = Duration::from_secs(5);
const CHECK_ADMIT_PAUSE: Duration = Duration::from_secs(1);
/// Why a check ended unfinished, when its turn gave no error of its own.
const CHECK_NO_REPORT: &str = "the AI model ended the check without reporting an outcome";
pub(super) const CHECK_TIMED_OUT: &str = "the AI model did not answer in time";
/// A turn past its deadline, whether the sweep or the turn's own timeout ended it.
pub(super) const TURN_TIMED_OUT: &str = "The AI model did not answer in time.";
/// Our own and o2-ai's failure sentences open with it, so they need no lead-in.
const MODEL_SUBJECT: &str = "The AI model";
/// The end of [unreachable_note]'s sentence, which [is_unreachable_note] reads back.
const UNREACHABLE_TAIL: &str = "did not answer when the investigation started.";
/// [unreachable_note]'s sentence for turned-off MCPs ends with it and "it." or "them.".
const TURNED_OFF_TAIL: &str = "turned off, so the investigation went without";
/// The start of [investigation_timed_out]'s sentence, which [is_investigation_timeout] reads back.
const INVESTIGATION_TIMED_OUT_HEAD: &str = "The investigation took longer than";
const CHECK_NOT_STARTED: &str = "the AI service could not start the check";
/// How many earlier corrections a planning turn reads.
const CONTEXT_CORRECTIONS: usize = 5;
/// How far back a run on no alert looks from its start.
const RUN_LOOK_BACK_MINUTES: i64 = 30;
/// An alert run looks back twice the alert's period, within these bounds.
const ALERT_LOOK_BACK_MINUTES: (i64, i64) = (15, 120);
/// A redacted path or endpoint, with the word that leads into it; its placeholder reads like an
/// unfilled template.
static REDACTED_FRAGMENT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:\s+(?:at|via|from|to|in|on))?\s*\[internal (?:path|endpoint)\]")
        .expect("valid pattern")
});

/// Which turn of a run: the one that plans, the one that runs the approved steps, or the one
/// retry of a check that did not finish.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    Plan,
    Execute,
    Check,
}

impl Phase {
    fn as_str(self) -> &'static str {
        match self {
            Self::Plan => "plan",
            Self::Execute => "execute",
            Self::Check => "check",
        }
    }
}

/// The run as its turn launched. Every launch sets a fresh `turn_deadline_us`, so any change
/// means a later turn, a hold or a replan owns the run now.
#[derive(Debug, Clone, PartialEq, Eq)]
struct TurnClaim {
    revision: i32,
    plan_fingerprint: Option<String>,
    turn_deadline_us: Option<i64>,
}

impl TurnClaim {
    fn of(run: &RunRow) -> Self {
        Self {
            revision: run.revision,
            plan_fingerprint: run.plan_fingerprint.clone(),
            turn_deadline_us: run.turn_deadline_us,
        }
    }

    fn still_owns(&self, run: &RunRow) -> bool {
        *self == Self::of(run)
    }
}

/// An org toolset as listed: id, name and description.
pub(super) type Listed = (String, String, Option<String>);

/// What a turn's context carries beyond the run row: the org's connections the run lacks, by
/// key and description, and the corrections it should heed.
#[derive(Debug, Default)]
struct TurnExtras {
    not_connected: Vec<(String, Option<String>)>,
    corrections: Vec<CorrectionRow>,
    /// After approval: other runs' changes to the run's MCPs since its plan.
    changed: Vec<StepRow>,
    /// Planning: the case's entities the run was not given, and how each stands.
    left_alone: Vec<PlanTarget>,
}

/// Launches and cancels a run's turns; tests pass a recording fake.
#[async_trait::async_trait]
pub(crate) trait TurnLauncher: Send + Sync {
    async fn planning(&self, run: &RunRow, note: Option<&str>) -> Result<(), AutoResolveError>;
    /// The run's first planning turn; a failure to start it says the trigger tries again.
    async fn first_planning(&self, run: &RunRow) -> Result<(), AutoResolveError> {
        self.planning(run, None).await
    }
    async fn execute(&self, run: &RunRow, steps: &[StepRow]) -> Result<(), AutoResolveError>;
    async fn check(&self, run: &RunRow, steps: &[StepRow]) -> Result<(), AutoResolveError>;
    async fn cancel(&self, run: &RunRow);
}

/// The production [TurnLauncher]: real agent turns.
pub(crate) struct LiveTurns;

#[async_trait::async_trait]
impl TurnLauncher for LiveTurns {
    async fn planning(&self, run: &RunRow, note: Option<&str>) -> Result<(), AutoResolveError> {
        spawn_planning_turn(run, note, false, None).await
    }

    async fn first_planning(&self, run: &RunRow) -> Result<(), AutoResolveError> {
        spawn_planning_turn(run, None, true, None).await
    }

    async fn execute(&self, run: &RunRow, steps: &[StepRow]) -> Result<(), AutoResolveError> {
        spawn_execute_turn(run, steps).await
    }

    async fn check(&self, run: &RunRow, steps: &[StepRow]) -> Result<(), AutoResolveError> {
        spawn_check_turn(run, steps).await
    }

    async fn cancel(&self, run: &RunRow) {
        cancel_turn(run).await;
    }
}

/// The turn that proposes a plan; `note` is the person's replan request, and `first_start`
/// is true only for the run's first turn, which a person can still retry. `loaded` are the
/// run's tools when the caller already read them, so their secrets are not fetched again.
pub(crate) async fn spawn_planning_turn(
    run: &RunRow,
    note: Option<&str>,
    first_start: bool,
    loaded: Option<Vec<McpEntry>>,
) -> Result<(), AutoResolveError> {
    spawn_turn(run, Phase::Plan, note, &[], first_start, loaded).await
}

/// The turn that makes the approved calls, in order, through the consume check.
pub(crate) async fn spawn_execute_turn(
    run: &RunRow,
    steps: &[StepRow],
) -> Result<(), AutoResolveError> {
    spawn_turn(run, Phase::Execute, None, steps, false, None).await
}

/// The retried check: it reads what the approved steps did and reports the outcome.
pub(crate) async fn spawn_check_turn(
    run: &RunRow,
    steps: &[StepRow],
) -> Result<(), AutoResolveError> {
    spawn_turn(run, Phase::Check, None, steps, false, None).await
}

/// The MCP tools of the run's chosen connections that still exist;
/// [AutoResolveError::NoConnections] when none does. Only the chosen ones are read and decrypted.
pub(crate) async fn load_tools(
    org: &str,
    ids: &[String],
) -> Result<Vec<McpEntry>, AutoResolveError> {
    let listed = org_ai_toolsets::list_described(org, MCP_KIND).await?;
    let keys = connection_keys(org, listed.iter().map(|(id, ..)| id)).await?;
    load_listed(org, &listed, &keys, ids, None).await
}

/// The agent names of the org's toolsets among `ids`, by id: the keys plans and steps use.
pub(super) async fn connection_keys<'a>(
    org: &str,
    ids: impl IntoIterator<Item = &'a String>,
) -> Result<HashMap<String, String>, AutoResolveError> {
    let ids: HashSet<&String> = ids.into_iter().collect();
    let mut keys = load_agent_names(org).await?;
    keys.retain(|id, _| ids.contains(id));
    Ok(keys)
}

/// The org's MCP connections the run does not have, each with its key from `keys`, sorted by key,
/// at most `cap`; a key that several toolsets share is left out, as no run could load it.
pub(super) fn not_connected<'a>(
    listed: &'a [Listed],
    keys: &HashMap<String, String>,
    run_ids: &[String],
    cap: usize,
) -> Vec<(String, &'a Listed)> {
    let mut per_key: HashMap<&str, usize> = HashMap::new();
    for key in listed.iter().filter_map(|(id, ..)| keys.get(id)) {
        *per_key.entry(key).or_default() += 1;
    }
    let mut out: Vec<(String, &Listed)> = listed
        .iter()
        .filter(|(id, ..)| !run_ids.contains(id))
        .filter_map(|entry| Some((keys.get(&entry.0)?.clone(), entry)))
        .filter(|(key, _)| per_key.get(key.as_str()) == Some(&1))
        .collect();
    out.sort_by(|a, b| a.0.cmp(&b.0));
    out.truncate(cap);
    out
}

/// Asks the AI service to stop the run's turn; a failure leaves the turn to its deadline.
pub(crate) async fn cancel_turn(run: &RunRow) {
    let auth = match mint(&run.turn_identity, &run.org, &run.id, CANCEL_TOKEN_TTL_SECS) {
        Ok(token) => token.authorization(),
        Err(e) => {
            // o2-ai still accepts the internal secret the client attaches.
            log::warn!("[autoresolve] no run token to cancel run {}: {e}", run.id);
            String::new()
        }
    };
    let caller = AiCaller::system(&run.org, &run.turn_identity, auth);
    match cancel_chat_turn(&run.org, &run.session_id, &caller).await {
        Ok(outcome) => log::info!(
            "[autoresolve] cancel of run {}: cancelled={}, active={}",
            run.id,
            outcome.cancelled,
            outcome.active
        ),
        Err(e) => log::warn!(
            "[autoresolve] could not cancel the turn of run {}: {e:?}",
            run.id
        ),
    }
}

/// The failure text a person reads: a refusal the AI service could not relay wins over the
/// turn's own error, which wins over the generic text; the step the run stopped at is named.
pub(super) fn end_message(
    state: RunState,
    text: &str,
    refusal: Option<&str>,
    turn_error: Option<&str>,
    running: Option<i32>,
    first_unrun: Option<i32>,
) -> String {
    let timed_out = turn_error == Some(TURN_TIMED_OUT);
    match (state, refusal, running, first_unrun) {
        (RunState::Proceeding, _, Some(seq), _) => unknown_result(seq),
        (RunState::Proceeding, _, None, Some(seq)) => {
            format!("The run ended before step {seq} ran")
        }
        (RunState::Checking, ..) => check_unfinished(&check_reason(text, refusal, turn_error)),
        // The turn limit ended it: an earlier refusal the agent went on past is not why.
        (RunState::Investigating, ..) if timed_out => {
            investigation_timed_out(get_o2_config().autoresolve.turn_timeout_secs)
        }
        // Investigating takes plans and outcomes alike, so the prefix names neither.
        (RunState::Investigating, Some(refusal), ..) => {
            format!("The run's report was refused: {refusal}")
        }
        _ => turn_error
            .and_then(turn_failure)
            .unwrap_or_else(|| text.to_string()),
    }
}

/// Why an investigation ended at the turn limit, with the limit in words.
fn investigation_timed_out(limit_secs: u64) -> String {
    let limit = match limit_secs {
        s if s % 60 == 0 && s >= 120 => format!("{} minutes", s / 60),
        60 => "1 minute".to_string(),
        s => format!("{s} seconds"),
    };
    format!("{INVESTIGATION_TIMED_OUT_HEAD} {limit} and was stopped.")
}

/// Whether a run's error opens with [investigation_timed_out]'s sentence.
pub(crate) fn is_investigation_timeout(error: &str) -> bool {
    error.starts_with(INVESTIGATION_TIMED_OUT_HEAD)
}

/// Why a run ended `outcome_unknown`, wherever that is decided.
pub(super) fn unknown_result(seq: i32) -> String {
    format!("Step {seq} may have run; its result is unknown.")
}

/// Why a run whose approved steps all ran ended without a verdict, wherever that is decided.
pub(super) fn check_unfinished(reason: &str) -> String {
    let stop = if reason.ends_with('…') { "" } else { "." };
    format!("The steps ran. The check could not finish: {reason}{stop}")
}

/// The run's turned-off MCPs and those that failed to connect since its turn launched, a sentence
/// each; `None` for none. o2-ai reports the latter and the chat turn stores it as health.
pub(super) async fn unreachable_note<C: ConnectionTrait>(conn: &C, run: &RunRow) -> Option<String> {
    let since = run.turn_started_at_us?;
    let ids = run_connection_ids(run).ok()?;
    let mut rows = match org_ai_toolsets::health_with(conn, &run.org, &ids).await {
        Ok(rows) => rows,
        Err(e) => {
            log::warn!("[autoresolve] run {}: health of its toolsets: {e}", run.id);
            return None;
        }
    };
    rows.sort_by_key(|r| ids.iter().position(|id| *id == r.id));
    left_out_text(&rows, since)
}

/// [unreachable_note] of the run's toolset rows: turned-off MCPs first, as a turn never gets them.
fn left_out_text(rows: &[ToolsetHealth], since_us: i64) -> Option<String> {
    let off: Vec<String> = rows
        .iter()
        .filter(|r| !r.enabled)
        .map(|r| r.name.clone())
        .collect();
    let off = (!off.is_empty()).then(|| {
        let (verb, them) = if off.len() == 1 {
            ("is", "it")
        } else {
            ("are", "them")
        };
        let named = capitalized(&named_mcps(&off));
        format!("{named} {verb} {TURNED_OFF_TAIL} {them}.")
    });
    let unreachable = unreachable_text(&unreachable_names(rows, since_us));
    match (off, unreachable) {
        (Some(off), Some(unreachable)) => Some(format!("{off} {unreachable}")),
        (off, unreachable) => off.or(unreachable),
    }
}

/// "The k8s MCP did not answer when the investigation started."; `None` for no names.
pub(super) fn unreachable_text(names: &[String]) -> Option<String> {
    (!names.is_empty()).then(|| format!("{} {UNREACHABLE_TAIL}", capitalized(&named_mcps(names))))
}

/// An investigation's end text with the note of the MCPs that did not answer; `generic` is the
/// text it would carry with no reason of its own. Settlement and the deadline sweep share it.
pub(super) async fn with_unreachable_note<C: ConnectionTrait>(
    conn: &C,
    run: &RunRow,
    message: String,
    generic: &str,
) -> String {
    with_unreachable(message, generic, unreachable_note(conn, run).await)
}

/// Whether a run's error ends with [unreachable_note]'s sentences.
pub(crate) fn is_unreachable_note(error: &str) -> bool {
    let turned_off = [" it.", " them."].iter().any(|end| {
        error
            .strip_suffix(end)
            .is_some_and(|e| e.ends_with(TURNED_OFF_TAIL))
    });
    error.ends_with(UNREACHABLE_TAIL) || turned_off
}

/// The state a run moves to when a turn of `phase` ended in `state`, with the failure text;
/// `Checking` retries the check. `None` when the turn moved the run on or another turn owns it.
pub(super) fn settle_on_end(
    state: RunState,
    phase: Phase,
    has_running_step: bool,
    has_unrun_steps: bool,
    has_outcome: bool,
    check_retried: bool,
) -> Option<(RunState, &'static str)> {
    match (phase, state) {
        (Phase::Plan, RunState::Investigating) => {
            Some((RunState::Failed, "The run ended without a plan"))
        }
        // A consumed call may have reached the connection, so its effect is unknown, not failed.
        (Phase::Execute, RunState::Proceeding) if has_running_step => Some((
            RunState::OutcomeUnknown,
            "A step may have run; its result is unknown.",
        )),
        (Phase::Execute, RunState::Proceeding) if has_unrun_steps => Some((
            RunState::StepFailed,
            "The run ended before every approved step ran",
        )),
        // The approved steps ran, so a check that cannot finish leaves the outcome unknown.
        (Phase::Execute | Phase::Check, RunState::Checking) if !has_outcome && !check_retried => {
            Some((RunState::Checking, ""))
        }
        (Phase::Execute | Phase::Check, RunState::Checking) if !has_outcome => {
            Some((RunState::OutcomeUnknown, CHECK_NO_REPORT))
        }
        _ => None,
    }
}

/// The check retry's write: a fresh deadline, so the earlier turn's claim and its late end lapse.
pub(super) fn check_retry_patch(now_us: i64) -> RunPatch {
    RunPatch {
        turn_deadline_us: Some(Some(turn_deadline_us(now_us))),
        turn_started_at_us: Some(Some(now_us)),
        check_retried_at_us: Some(Some(now_us)),
        error: Some(None),
        updated_at_us: now_us,
        ..Default::default()
    }
}

/// Launches the retried check after its write committed, on the node whose write won; a launch
/// that fails ends the run `outcome_unknown`.
pub(super) async fn launch_check(
    db: &DatabaseConnection,
    turns: &dyn TurnLauncher,
    org: &str,
    run_id: &str,
) {
    let run = match runs_table::get_with(db, org, run_id).await {
        Ok(Some(run)) if run.state == RunState::Checking.as_str() => run,
        Ok(_) => return,
        Err(e) => {
            log::error!(
                "[autoresolve] run {run_id} check retry not read: {e}; the sweeper ends it"
            );
            return;
        }
    };
    // A stalled or timed-out turn may still run in the AI service and hold the session.
    turns.cancel(&run).await;
    let launched = match autoresolve_steps::list_for_run_with(db, org, run_id).await {
        Ok(steps) => {
            let chosen: Vec<StepRow> = chosen_steps(&run, &steps).into_iter().cloned().collect();
            turns.check(&run, &chosen).await
        }
        Err(e) => Err(e.into()),
    };
    if let Err(e) = launched {
        log::error!("[autoresolve] run {run_id} check turn could not start: {e}");
        end_unlaunched_check(db, &run).await;
    }
}

/// This run's corrections and its saved AutoResolve's active ones, newest first, at most
/// [CONTEXT_CORRECTIONS].
fn newest_corrections(
    this_run: Vec<CorrectionRow>,
    active: Vec<CorrectionRow>,
) -> Vec<CorrectionRow> {
    let mut all = this_run;
    for row in active {
        if !all.iter().any(|a| a.id == row.id) {
            all.push(row);
        }
    }
    all.sort_by(|a, b| {
        b.created_at_us
            .cmp(&a.created_at_us)
            .then_with(|| b.id.cmp(&a.id))
    });
    all.truncate(CONTEXT_CORRECTIONS);
    all
}

/// [not_connected] as the turn reads it: by key, with a description only when there is one.
fn not_connected_context(
    org: &str,
    listed: &[Listed],
    keys: &HashMap<String, String>,
    permitted: Option<&[String]>,
    run_ids: &[String],
    cap: usize,
) -> Vec<(String, Option<String>)> {
    not_connected(listed, keys, run_ids, usize::MAX)
        .into_iter()
        .filter(|(_, (id, ..))| crate::ai_chat::grants::is_toolset_permitted(org, id, permitted))
        .take(cap)
        .map(|(key, (_, _, description))| {
            (key, description.clone().filter(|d| !d.trim().is_empty()))
        })
        .collect()
}

async fn load_listed(
    org: &str,
    listed: &[Listed],
    keys: &HashMap<String, String>,
    ids: &[String],
    permitted: Option<&[String]>,
) -> Result<Vec<McpEntry>, AutoResolveError> {
    let mut chosen = Vec::with_capacity(ids.len());
    for id in ids
        .iter()
        .filter(|id| listed.iter().any(|(listed, ..)| listed == *id))
    {
        if let Some(toolset) = org_ai_toolsets::get(org, id).await? {
            chosen.push(toolset);
        }
    }
    tools_of(org, keys, chosen, permitted).await
}

/// The start's tools whose toolset the turn's grants still permit, so a restricted identity's
/// first turn needs no second fetch; `keys` maps toolset id to the entry's name.
fn permitted_loaded(
    org: &str,
    keys: &HashMap<String, String>,
    loaded: Vec<McpEntry>,
    permitted: &[String],
) -> Result<Vec<McpEntry>, AutoResolveError> {
    let mcps: Vec<McpEntry> = loaded
        .into_iter()
        .filter(|entry| {
            keys.iter().any(|(id, key)| {
                *key == entry.name
                    && crate::ai_chat::grants::is_toolset_permitted(org, id, Some(permitted))
            })
        })
        .collect();
    if mcps.is_empty() {
        return Err(AutoResolveError::NoConnections);
    }
    Ok(mcps)
}

/// The run's tools and the context extras, read once per turn; a planning turn also records
/// which corrections it read, for the run page.
async fn turn_inputs(
    run: &RunRow,
    phase: Phase,
    loaded: Option<Vec<McpEntry>>,
) -> Result<(Vec<McpEntry>, TurnExtras), AutoResolveError> {
    let run_ids = run_connection_ids(run)?;
    let listed = org_ai_toolsets::list_described(&run.org, MCP_KIND).await?;
    let keys = connection_keys(&run.org, listed.iter().map(|(id, ..)| id)).await?;
    // Each turn rechecks the run identity's GET, so a revoked grant drops its connection.
    let grants = crate::ai_chat::grants::turn_grants(&run.org, &run.turn_identity).await;
    let mcps = match (loaded, grants.toolsets.as_deref()) {
        (Some(mcps), None) => mcps,
        (Some(mcps), Some(permitted)) => permitted_loaded(&run.org, &keys, mcps, permitted)?,
        (None, permitted) => load_listed(&run.org, &listed, &keys, &run_ids, permitted).await?,
    };
    let permitted = planner_listable(run).await;
    let this_run = autoresolve_corrections::for_run(&run.org, &run.id).await?;
    let active = match &run.autoresolve_id {
        Some(flow) => {
            let limit = CONTEXT_CORRECTIONS as u64;
            let alert = run.alert_id.as_deref();
            autoresolve_corrections::active_for_alert(&run.org, flow, alert, limit).await?
        }
        None => Vec::new(),
    };
    let extras = TurnExtras {
        not_connected: not_connected_context(
            &run.org,
            &listed,
            &keys,
            permitted.as_deref(),
            &run_ids,
            get_o2_config().autoresolve.max_connections,
        ),
        corrections: newest_corrections(this_run, active),
        changed: Vec::new(),
        left_alone: match phase {
            Phase::Plan => planning_left_alone(run).await,
            _ => Vec::new(),
        },
    };
    if phase == Phase::Plan {
        let ids: Vec<&str> = extras.corrections.iter().map(|c| c.id.as_str()).collect();
        let ids = serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_string());
        if let Err(e) = runs_table::set_plan_corrections(&run.org, &run.id, &ids).await {
            log::warn!(
                "[autoresolve] run {} plan corrections not recorded: {e}",
                run.id
            );
        }
    }
    Ok((mcps, extras))
}

/// The case entities a planning turn is told to leave alone; on a read error it is told none, as
/// the planning commit still checks what the plan acts on.
async fn planning_left_alone(run: &RunRow) -> Vec<PlanTarget> {
    let db = infra::db::get_orm_client_ro().await;
    standing::left_alone(db, &LiveStanding, run)
        .await
        .unwrap_or_else(|e| {
            log::warn!(
                "[autoresolve] run {}: entities to leave alone not read: {e}",
                run.id
            );
            Vec::new()
        })
}

/// A person's own run names to its planner only the MCPs that person may list; a saved or
/// triggered run names every one.
async fn planner_listable(run: &RunRow) -> Option<Vec<String>> {
    if run.trigger_kind != TriggerKind::Person.as_str() || run.autoresolve_id.is_some() {
        return None;
    }
    crate::ai_chat::grants::permitted_toolsets(&run.org, &run.requester, "LIST")
        .await
        .unwrap_or_else(|e| {
            log::error!(
                "[autoresolve] run {} names no other MCP to its planner: {e}",
                run.id
            );
            Some(Vec::new())
        })
}

async fn spawn_turn(
    run: &RunRow,
    phase: Phase,
    note: Option<&str>,
    steps: &[StepRow],
    first_start: bool,
    loaded: Option<Vec<McpEntry>>,
) -> Result<(), AutoResolveError> {
    let (mcps, mut extras) = turn_inputs(run, phase, loaded).await?;
    if let Some(since) = steps.iter().map(|s| s.created_at_us).min() {
        extras.changed = super::changed_since(run, since).await.unwrap_or_else(|e| {
            log::warn!(
                "[autoresolve] run {} other runs' changes unread: {e}",
                run.id
            );
            Vec::new()
        });
    }
    let context = turn_context(run, phase, note, &mcps, steps, &extras);
    let (failure, retry) = start_failure(first_start);
    let token = mint(&run.turn_identity, &run.org, &run.id, token_ttl_secs()).map_err(|e| {
        log::error!("[autoresolve] no run token for run {}: {e:#}", run.id);
        AutoResolveError::Turn(failure.to_string())
    })?;
    let client = get_agent_client()
        .ok_or_else(|| AutoResolveError::Turn("The AI service is not configured.".to_string()))?;
    let trace_id = config::ider::generate_trace_id();
    let admitted = admit(run, phase, &trace_id)
        .await
        .map_err(|e| admission_error(run, e, failure, retry))?;

    let mut request = QueryRequest::new(run.goal.clone(), context);
    request.mcps = Some(mcps);
    admission::apply_admission(&mut request, &admitted);
    let AdmittedTurn {
        row,
        owner,
        turn_id,
        lease,
        registration,
    } = admitted;
    let settings = PersistSettings::for_autoresolve();
    let store = Arc::new(StreamChatStore::new(settings.retention_days));
    // o2-ai binds one opencode session to the run and HA routes to its replica.
    let forward_headers = HashMap::from([(SESSION_ID_HEADER.to_string(), row.session_id.clone())]);
    let identity = TurnIdentity {
        org_id: run.org.clone(),
        session_id: row.session_id.clone(),
        user_id: owner,
        agent_type: AUTORESOLVE_AGENT_TYPE,
        turn_id,
        trace_id,
        epoch: row.session_epoch,
        last_committed_seq: row.last_committed_seq,
        opencode_session_id: row.opencode_session_id,
    };
    let (org, run_id, claim) = (run.org.clone(), run.id.clone(), TurnClaim::of(run));
    let spec = TurnSpec {
        identity,
        request,
        caller: AiCaller::system(&run.org, &run.turn_identity, token.authorization()),
        forward_headers: Some(forward_headers),
        client,
        store,
        lease,
        registration,
        on_end: Some(Box::new(move |end: TurnEnd| {
            spawn_on_end(
                org,
                run_id,
                phase,
                claim,
                end_error(end.result, end.error_message),
            )
        })),
        on_commit: Some(observer(run.clone())),
    };
    // No reader; the turn forwards no frames and goes on to its end.
    spawn_headless_turn(spec, settings);
    Ok(())
}

async fn admit(run: &RunRow, phase: Phase, trace_id: &str) -> Result<AdmittedTurn, AdmitError> {
    let patience = match phase {
        Phase::Check => {
            let settings = PersistSettings::for_autoresolve();
            // The old turn's end can wait out the final flush three times before it lets go.
            settings.cancel_grace + settings.final_timeout * 3 + CHECK_ADMIT_MARGIN
        }
        _ => Duration::ZERO,
    };
    let give_up = Instant::now() + patience;
    loop {
        let admitted = admission::admit_turn(
            &run.org,
            Some(&run.session_id),
            None,
            &run.turn_identity,
            AUTORESOLVE_AGENT_TYPE,
            &run.goal,
            trace_id,
            TurnCaps::for_autoresolve(),
        )
        .await;
        match admitted {
            Err(AdmitError::Busy) if Instant::now() < give_up => {
                tokio::time::sleep(CHECK_ADMIT_PAUSE).await;
            }
            admitted => return admitted,
        }
    }
}

async fn tools_of(
    org: &str,
    mcp_keys: &HashMap<String, String>,
    chosen: Vec<OrgToolset>,
    permitted: Option<&[String]>,
) -> Result<Vec<McpEntry>, AutoResolveError> {
    let (mcps, refused) = autoresolve_entries(org, mcp_keys, chosen, |id| {
        crate::ai_chat::grants::is_toolset_permitted(org, id, permitted)
    })
    .await;
    if mcps.is_empty() {
        return Err(refused.map_or(AutoResolveError::NoConnections, |e| {
            AutoResolveError::SecretRefused(e.as_str())
        }));
    }
    Ok(mcps)
}

fn turn_context(
    run: &RunRow,
    phase: Phase,
    note: Option<&str>,
    mcps: &[McpEntry],
    steps: &[StepRow],
    extras: &TurnExtras,
) -> Value {
    // o2-ai checks the run token and posts back in this org; without it, it uses "default".
    json!({
        "org_id": run.org,
        "autoresolve": autoresolve_context(run, phase, note, mcps, steps, extras),
    })
}

/// `context.autoresolve`: connections and steps name a connection by its normalised key, the name
/// o2-ai and the model see.
fn autoresolve_context(
    run: &RunRow,
    phase: Phase,
    note: Option<&str>,
    mcps: &[McpEntry],
    steps: &[StepRow],
    extras: &TurnExtras,
) -> Value {
    let connections: Vec<Value> = mcps
        .iter()
        .map(|m| json!({ "name": m.name, "description": m.description }))
        .collect();
    let not_connected: Vec<Value> = extras
        .not_connected
        .iter()
        .map(|(name, description)| json!({ "name": name, "description": description }))
        .collect();
    let corrections: Vec<Value> = extras
        .corrections
        .iter()
        .map(|c| {
            json!({
                "kind": c.kind,
                "note": c.note,
                "option_title": c.option_title,
                "this_run": c.run_id == run.id,
                "created_at_us": c.created_at_us,
            })
        })
        .collect();
    let mut trigger_context = run.trigger_context.as_deref().map(json_or_text);
    if let Some(fields) = trigger_context.as_mut().and_then(Value::as_object_mut)
        && !extras.left_alone.is_empty()
    {
        // o2-ai shows the model the trigger context, so the scope rides in it.
        fields.insert(
            "plan_only_for".into(),
            standing::candidate_values(run).into(),
        );
        fields.insert(
            "leave_alone".into(),
            leave_alone_context(&extras.left_alone),
        );
    }
    let mut context = json!({
        "run_id": run.id,
        "phase": phase.as_str(),
        "trigger": {
            "kind": run.trigger_kind,
            "label": trigger_label(run),
            "context": trigger_context,
        },
        "note": note,
        "connections": connections,
        "not_connected": not_connected,
        "corrections": corrections,
        "window": turn_window(run),
    });
    match phase {
        Phase::Plan => {}
        Phase::Execute => context["steps"] = steps.iter().map(step_context).collect(),
        Phase::Check => {
            context["steps"] = steps.iter().map(ran_step_context).collect();
            context["check_retry"] = true.into();
        }
    }
    if phase != Phase::Plan {
        context["changed_since_plan"] = extras.changed.iter().map(changed_context).collect();
    }
    context
}

/// Where the turn looks for evidence: back from the alert's fire time or, on a person's run on a
/// case, its newest firing, else from the run's start; a run on an alert looks back by its period.
fn turn_window(run: &RunRow) -> Value {
    let context = run.trigger_context.as_deref().map(json_or_text);
    let alert = context.as_ref().filter(|c| c["subject_type"] == "alert");
    let person = run.trigger_kind == TriggerKind::Person.as_str();
    let look_back = match alert {
        Some(c) => {
            let period = c["condition"]["period_minutes"].as_i64().unwrap_or(0);
            let (min, max) = ALERT_LOOK_BACK_MINUTES;
            period.saturating_mul(2).clamp(min, max)
        }
        None => RUN_LOOK_BACK_MINUTES,
    };
    let fired = context
        .as_ref()
        .filter(|_| alert.is_some() || person)
        .and_then(|c| c["fired_at_us"].as_i64())
        .filter(|at| *at > 0);
    let (anchor, anchor_us) = match fired {
        Some(at) => ("alert_fired", at),
        None => ("run_started", run.created_at_us),
    };
    json!({ "anchor": anchor, "anchor_us": anchor_us, "look_back_minutes": look_back })
}

/// Each entity the plan must not act on, with why in the words a standing approval refuses with.
fn leave_alone_context(targets: &[PlanTarget]) -> Value {
    let shown = targets.iter().map(|t| {
        json!({
            "kind": t.kind,
            "value": t.value,
            "why": standing::why_not_own(t),
        })
    });
    Value::Array(shown.collect())
}

fn step_context(step: &StepRow) -> Value {
    json!({
        "seq": step.seq,
        "kind": step.kind,
        "connection": normalize_tool_name(&step.connection_name),
        "tool": step.tool,
        "arguments": json_or_text(&step.arguments),
        "refs": json_or_text(&step.refs),
    })
}

fn changed_context(step: &StepRow) -> Value {
    json!({
        "connection": normalize_tool_name(&step.connection_name),
        "tool": step.tool,
        "run_id": step.run_id,
        "at_us": step.consumed_at_us,
    })
}

/// A step the check reads: what it was asked to do, and how it ended in OpenObserve's words.
fn ran_step_context(step: &StepRow) -> Value {
    let mut context = step_context(step);
    context["state"] = step.state.clone().into();
    context["result"] = step.result.as_deref().map(result_text).into();
    context["error"] = step.error.clone().into();
    context
}

/// The failure text, and whether a person can still retry: every later turn fails on a run
/// whose decision is already committed, and the run fails with it.
fn start_failure(first_start: bool) -> (&'static str, bool) {
    if first_start {
        ("The run could not start.", true)
    } else {
        ("The AI turn could not start.", false)
    }
}

fn admission_error(run: &RunRow, e: AdmitError, failure: &str, retry: bool) -> AutoResolveError {
    let run_id = &run.id;
    let triggered = run.trigger_kind != TriggerKind::Person.as_str();
    let later = |cause: &str, hint: &str| match triggered {
        true => format!("{cause}. {TRIGGERED_RETRY}"),
        false => format!("{cause}; {hint}."),
    };
    let message = match e {
        AdmitError::TurnLimit(_) => later(
            "Too many AI turns are running",
            "try again in a few minutes",
        ),
        AdmitError::Busy if retry => later(
            "The run's previous turn is still finishing",
            "try again shortly",
        ),
        AdmitError::NotRegistered => "The run's identity has no user record.".to_string(),
        AdmitError::AlreadySubmitted => "This turn already ran.".to_string(),
        // Only a person's turn is refused on a run's session; the run's own never is.
        AdmitError::RunSession => failure.to_string(),
        AdmitError::Busy => failure.to_string(),
        AdmitError::Unavailable(detail) => {
            log::error!("[autoresolve] turn of run {run_id} not admitted: {detail}");
            if retry {
                later(
                    failure.strip_suffix('.').unwrap_or(failure),
                    "try again shortly",
                )
            } else {
                failure.to_string()
            }
        }
        AdmitError::InvalidSession(detail) | AdmitError::NotFound(detail) => {
            log::error!("[autoresolve] turn of run {run_id} not admitted: {detail}");
            failure.to_string()
        }
    };
    AutoResolveError::Admission(message)
}

fn observer(run: RunRow) -> OnCommit {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(watch_run(run, rx));
    Arc::new(move |events: &[DurableEvent]| {
        if !events.is_empty() {
            // A closed watcher stopped on purpose.
            let _ = tx.send(());
        }
    })
}

/// Stops the turn of a run that ended under it, such as one the sweeper failed. The cancel
/// reaches the session's current turn, so a run another turn owns is left alone.
async fn watch_run(run: RunRow, mut rx: mpsc::UnboundedReceiver<()>) {
    let claim = TurnClaim::of(&run);
    let mut checked: Option<Instant> = None;
    while rx.recv().await.is_some() {
        if checked.is_some_and(|at| at.elapsed() < CHECK_INTERVAL) {
            continue;
        }
        checked = Some(Instant::now());
        let stop = match runs_table::get(&run.org, &run.id).await {
            Ok(Some(fresh)) if !claim.still_owns(&fresh) => return,
            Ok(fresh) => fresh.as_ref().is_none_or(ended_under_turn),
            Err(e) => {
                log::warn!(
                    "[autoresolve] cannot read run {} under its turn: {e}",
                    run.id
                );
                false
            }
        };
        if stop {
            cancel_turn(&run).await;
            return;
        }
    }
}

/// Only the turn's own outcome reaches these states, so its closing text is not cut off;
/// `outcome_verdict` survives a replan and cannot tell.
fn ended_under_turn(run: &RunRow) -> bool {
    RunState::parse(&run.state).is_none_or(|s| {
        s.is_terminal() && !matches!(s, RunState::Worked | RunState::NoChange | RunState::Worse)
    })
}

fn spawn_on_end(
    org: String,
    run_id: String,
    phase: Phase,
    claim: TurnClaim,
    turn_error: Option<String>,
) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        log::error!("[autoresolve] no runtime to settle run {run_id} on; the sweeper ends it");
        return;
    };
    runtime.spawn(on_end(org, run_id, phase, claim, turn_error));
}

/// Settles the run; a run another turn owns now is that turn's to settle.
async fn on_end(
    org: String,
    run_id: String,
    phase: Phase,
    claim: TurnClaim,
    turn_error: Option<String>,
) {
    match settle(&org, &run_id, phase, &claim, turn_error.as_deref()).await {
        Ok(Some(RunState::Checking)) => {
            let db = infra::db::get_orm_client_rw().await;
            launch_check(db, &LiveTurns, &org, &run_id).await;
        }
        Ok(Some(to)) => after_transition(&org, &run_id, to).await,
        Ok(None) if phase == Phase::Plan => {
            approve::start_standing(&org, &run_id, claim.turn_deadline_us).await;
        }
        Ok(None) => {}
        Err(e) => {
            log::error!("[autoresolve] could not settle run {run_id}: {e}; the sweeper ends it")
        }
    }
}

/// [settle_with] on the primary.
async fn settle(
    org: &str,
    run_id: &str,
    phase: Phase,
    claim: &TurnClaim,
    turn_error: Option<&str>,
) -> Result<Option<RunState>, AutoResolveError> {
    let db = infra::db::get_orm_client_rw().await;
    settle_with(db, org, run_id, phase, claim, turn_error).await
}

/// Checks the claim and moves the run under its row lock, so a hold, approval or replan
/// cannot land between the check and the move. Returns the state it moved to.
async fn settle_with(
    db: &DatabaseConnection,
    org: &str,
    run_id: &str,
    phase: Phase,
    claim: &TurnClaim,
    turn_error: Option<&str>,
) -> Result<Option<RunState>, AutoResolveError> {
    let txn = db.begin().await?;
    let Some(run) = runs_table::locked(&txn, org, run_id).await? else {
        return Ok(None);
    };
    let Some(state) = RunState::parse(&run.state).filter(|_| claim.still_owns(&run)) else {
        return Ok(None);
    };
    let steps = autoresolve_steps::list_for_run_with(&txn, org, run_id).await?;
    let chosen = chosen_steps(&run, &steps);
    let in_state = |state: StepState| -> Vec<&StepRow> {
        let rows = chosen.iter().filter(|s| s.state == state.as_str());
        rows.copied().collect()
    };
    let (running, unrun) = (in_state(StepState::Running), in_state(StepState::Approved));
    let first = |rows: &[&StepRow]| rows.iter().map(|s| s.seq).min();
    let ids: Vec<String> = running.iter().map(|s| s.id.clone()).collect();
    let has_outcome = run.outcome_verdict.is_some();
    let Some((to, text)) = settle_on_end(
        state,
        phase,
        !running.is_empty(),
        !unrun.is_empty(),
        has_outcome,
        run.check_retried_at_us.is_some(),
    ) else {
        return Ok(None);
    };
    if to == RunState::Checking {
        let patch = check_retry_patch(config::utils::time::now_micros());
        let moved = runs_table::set_state_with(&txn, org, run_id, &[state], to, patch).await?;
        txn.commit().await?;
        return Ok(moved.then_some(to));
    }
    let message = end_message(
        state,
        text,
        run.error.as_deref(),
        turn_error,
        first(&running),
        first(&unrun),
    );
    // A plan turn that could not reach its MCPs says so rather than "ended without a plan".
    let message = match (phase, state) {
        (Phase::Plan, RunState::Investigating) => {
            with_unreachable_note(&txn, &run, message, text).await
        }
        _ => message,
    };
    let patch = RunPatch {
        error: Some(Some(message)),
        ..Default::default()
    };
    let moved = transition_with(&txn, org, run_id, &[state], to, patch).await?;
    if moved {
        let (from, to) = ([StepState::Running], StepState::OutcomeUnknown);
        autoresolve_steps::set_many(&txn, org, &ids, &from, to).await?;
        mark_not_run(&txn, org, &chosen).await?;
    }
    txn.commit().await?;
    Ok(moved.then_some(to))
}

/// Ends a run whose check retry could not launch, unless something else moved it first.
async fn end_unlaunched_check(db: &DatabaseConnection, run: &RunRow) {
    let ended = async {
        let txn = db.begin().await?;
        let fresh = runs_table::locked(&txn, &run.org, &run.id).await?;
        if !fresh.is_some_and(|f| TurnClaim::of(run).still_owns(&f)) {
            return Ok(false);
        }
        let patch = RunPatch {
            error: Some(Some(check_unfinished(CHECK_NOT_STARTED))),
            ..Default::default()
        };
        let (from, to) = ([RunState::Checking], RunState::OutcomeUnknown);
        let moved = transition_with(&txn, &run.org, &run.id, &from, to, patch).await?;
        txn.commit().await?;
        Ok::<bool, AutoResolveError>(moved)
    };
    match ended.await {
        Ok(true) => after_transition(&run.org, &run.id, RunState::OutcomeUnknown).await,
        Ok(false) => {}
        Err(e) => log::error!("[autoresolve] run {} could not be ended: {e}", run.id),
    }
}

/// The reason clause of [check_unfinished]: a refusal, else the turn's own failure with a
/// provider's words kept as written, else `fallback`.
fn check_reason(fallback: &str, refusal: Option<&str>, turn_error: Option<&str>) -> String {
    if let Some(refusal) = refusal {
        return format!("its report was refused ({})", clause(refusal));
    }
    match turn_error.and_then(turn_failure_detail) {
        Some(own) if own.starts_with(MODEL_SUBJECT) => clause(&own),
        Some(said) => format!("the AI model did not answer ({})", unpunctuated(&said)),
        None => fallback.to_string(),
    }
}

/// One of our own sentences as a clause after a colon, lower-cased unless it opens with an
/// acronym.
fn clause(sentence: &str) -> String {
    let text = unpunctuated(sentence);
    let mut chars = text.chars();
    match (chars.next(), chars.next()) {
        (Some(first), second) if !second.is_some_and(char::is_uppercase) => first
            .to_lowercase()
            .chain(text[first.len_utf8()..].chars())
            .collect(),
        _ => text,
    }
}

/// A sentence without a closing period or a colon of its own.
fn unpunctuated(sentence: &str) -> String {
    sentence.trim().trim_end_matches('.').replace(": ", ", ")
}

/// What a turn's end says went wrong; a timeout reads like the sweep's deadline, not like the
/// chat layer's own timeout text.
fn end_error(result: TurnResult, message: Option<String>) -> Option<String> {
    match result {
        TurnResult::Timeout => Some(TURN_TIMED_OUT.to_string()),
        _ => message,
    }
}

/// The turn's own error as one sentence a person reads: its first sentence without URLs, internal
/// names, a request id or secrets; `None` for a JSON payload or when nothing is left.
fn turn_failure(error: &str) -> Option<String> {
    let sentence = turn_failure_detail(error)?;
    if sentence.starts_with(MODEL_SUBJECT) {
        return Some(sentence);
    }
    Some(format!("{MODEL_SUBJECT} did not answer: {sentence}"))
}

/// [turn_failure]'s sentence without its lead-in.
fn turn_failure_detail(error: &str) -> Option<String> {
    let line = error.lines().map(str::trim).find(|l| !l.is_empty())?;
    if line.starts_with('{') || line.starts_with('[') {
        return None;
    }
    let line = line.split(". ").next().unwrap_or(line);
    let line = line.split("(request_id").next().unwrap_or(line);
    let line = redact_internal_details(line);
    let line = REDACTED_FRAGMENT.replace_all(&line, "");
    let mut words = Vec::new();
    let mut hide_next = false;
    for word in line.split_whitespace().filter(|w| !w.contains("://")) {
        let scheme = word.eq_ignore_ascii_case("bearer") || word.eq_ignore_ascii_case("basic");
        if hide_next && !scheme {
            words.push("***".to_string());
            hide_next = false;
            continue;
        }
        let (shown, value_follows) = redact_word(word);
        hide_next = value_follows || scheme;
        words.push(shown);
    }
    let detail = words.join(" ");
    let detail = detail.trim_end_matches(['.', ' ']);
    if detail.is_empty() {
        return None;
    }
    Some(match detail.char_indices().nth(MAX_TURN_ERROR_CHARS) {
        Some((cut, _)) => format!("{}…", detail[..cut].trim_end()),
        None => format!("{detail}."),
    })
}

/// A `name=value` or `name:value` word whose name holds a secret keeps only its name; `true`
/// when the value is the next word (`token: abc`).
fn redact_word(word: &str) -> (String, bool) {
    let Some(at) = word.find(['=', ':']) else {
        return (word.to_string(), false);
    };
    let mut probe = json!({ &word[..at]: "x" });
    redact_secrets(&mut probe);
    if probe[&word[..at]] == "x" {
        return (word.to_string(), false);
    }
    if word[at + 1..].is_empty() {
        (word.to_string(), true)
    } else {
        (format!("{}***", &word[..=at]), false)
    }
}

/// Toolsets whose last use since `since_us` failed to connect; a failed call is not that.
fn unreachable_names(rows: &[ToolsetHealth], since_us: i64) -> Vec<String> {
    rows.iter()
        .filter(|r| r.enabled)
        .filter(|r| r.status_state.as_deref() == Some(org_ai_toolsets::STATE_FAILING))
        .filter(|r| !r.last_error.as_deref().is_some_and(is_call_failed))
        .filter(|r| r.last_used_at.is_some_and(|at| at >= since_us))
        .map(|r| r.name.clone())
        .collect()
}

/// `note` stands in for the generic `text` and follows any other reason as the last sentence,
/// where [is_unreachable_note] reads it back.
fn with_unreachable(message: String, text: &str, note: Option<String>) -> String {
    let Some(note) = note else {
        return message;
    };
    if message == text {
        return note;
    }
    let stop = if message.ends_with(['.', '!', '?', '…']) {
        ""
    } else {
        "."
    };
    format!("{message}{stop} {note}")
}

#[cfg(test)]
mod tests {
    use config::meta::autoresolve::RunState::*;
    use infra::table::autoresolve_runs::NewRun;

    use super::*;
    use crate::{
        ai_chat::toolset_calls::CALL_FAILED,
        autoresolve::test_support::{ORG, memory_db, new_run},
    };

    #[test]
    fn the_turn_limit_reads_in_minutes() {
        assert!(investigation_timed_out(900).contains("15 minutes"));
        assert!(investigation_timed_out(60).contains("1 minute "));
        assert!(investigation_timed_out(90).contains("90 seconds"));
    }

    #[test]
    fn turn_end_settles_the_run() {
        let (plan, exec, check) = (Phase::Plan, Phase::Execute, Phase::Check);
        let provider = Some("Insufficient Balance (request_id: [redacted])");
        let leaky = Some(
            "upstream http://10.0.0.5:8080/v1 refused token=abc123. Retry later\n  at agent.py:12",
        );
        let internal = Some("the opencode server at /home/appuser/ws failed");
        let backstop = Some("Turn exceeded 930s and was abandoned");
        let stalled = Some("The AI model stopped responding and did not recover on a retry");
        let (ended, timed_out) = (TurnResult::Error, TurnResult::Timeout);
        let long = "word ".repeat(80);
        #[rustfmt::skip]
        let cases = [
            ("no_plan", Investigating, plan, None, None, false, false, None, None, Some(Failed), "without a plan", ended),
            ("plan_refused", Investigating, plan, None, None, false, false, Some("bad"), None, Some(Failed), "report was refused: bad", ended),
            ("provider_failed", Investigating, plan, None, None, false, false, None, provider, Some(Failed), "The AI model did not answer: Insufficient Balance.", ended),
            ("secrets_hidden", Investigating, plan, None, None, false, false, None, leaky, Some(Failed), "The AI model did not answer: upstream refused token=***.", ended),
            ("internal_hidden", Investigating, plan, None, None, false, false, None, internal, Some(Failed), "did not answer: the agent runtime failed.", ended),
            ("long_capped", Investigating, plan, None, None, false, false, None, Some(long.as_str()), Some(Failed), "word word…", ended),
            ("json_not_echoed", Investigating, plan, None, None, false, false, None, Some("{\"error\":\"x\"}"), Some(Failed), "without a plan", ended),
            ("refusal_wins", Investigating, plan, None, None, false, false, Some("bad"), provider, Some(Failed), "report was refused: bad", ended),
            ("plan_submitted", WaitingApproval, plan, None, None, false, false, None, provider, None, "", ended),
            ("unrun", Proceeding, exec, None, Some(2), false, false, None, None, Some(StepFailed), "step 2", ended),
            ("running_step", Proceeding, exec, Some(1), None, false, false, None, provider, Some(OutcomeUnknown), "Step 1 may have run", ended),
            ("running_then_unrun", Proceeding, exec, Some(1), Some(2), false, false, None, None, Some(OutcomeUnknown), "Step 1 may have run", ended),
            ("no_outcome_retried", Checking, exec, None, None, false, false, None, None, Some(Checking), "", ended),
            ("check_failed_retried", Checking, exec, None, None, false, false, None, provider, Some(Checking), "", ended),
            ("outcome_refused_retried", Checking, exec, None, None, false, false, Some("odd"), None, Some(Checking), "", ended),
            ("retry_no_outcome", Checking, check, None, None, false, true, None, None, Some(OutcomeUnknown), "The steps ran. The check could not finish: the AI model ended the check without reporting an outcome.", ended),
            ("retry_failed", Checking, check, None, None, false, true, None, provider, Some(OutcomeUnknown), "The steps ran. The check could not finish: the AI model did not answer (Insufficient Balance).", ended),
            ("retry_provider_words_kept", Checking, check, None, None, false, true, None, Some("TLS handshake failed: peer closed"), Some(OutcomeUnknown), "could not finish: the AI model did not answer (TLS handshake failed, peer closed).", ended),
            ("retry_refused", Checking, check, None, None, false, true, Some("This run is not waiting for an outcome."), None, Some(OutcomeUnknown), "could not finish: its report was refused (this run is not waiting for an outcome).", ended),
            ("plan_timed_out", Investigating, plan, None, None, false, false, None, backstop, Some(Failed), "The investigation took longer than 15 minutes and was stopped.", timed_out),
            // B3: a plan refused early, then the agent read on until the turn limit.
            ("refused_then_timed_out", Investigating, plan, None, None, false, false, Some("A plan needs at least one option or a missing capability."), backstop, Some(Failed), "The investigation took longer than 15 minutes", timed_out),
            ("plan_stalled", Investigating, plan, None, None, false, false, None, stalled, Some(Failed), "The AI model stopped responding and did not recover on a retry.", ended),
            ("retry_timed_out", Checking, check, None, None, false, true, None, backstop, Some(OutcomeUnknown), "The steps ran. The check could not finish: the AI model did not answer in time.", timed_out),
            ("retry_stalled", Checking, check, None, None, false, true, None, stalled, Some(OutcomeUnknown), "could not finish: the AI model stopped responding and did not recover on a retry.", ended),
            ("outcome_reported", Checking, exec, None, None, true, false, None, None, None, "", ended),
            ("replan_owns", Investigating, exec, None, None, false, false, None, None, None, "", ended),
        ];
        for (
            name,
            state,
            phase,
            running,
            first_unrun,
            outcome,
            retried,
            refusal,
            turn_error,
            want,
            shows,
            ended_as,
        ) in cases
        {
            let turn_error = end_error(ended_as, turn_error.map(str::to_string));
            let got = settle_on_end(
                state,
                phase,
                running.is_some(),
                first_unrun.is_some(),
                outcome,
                retried,
            )
            .map(|(to, text)| {
                let error = turn_error.as_deref();
                let message = end_message(state, text, refusal, error, running, first_unrun);
                (to, message)
            });
            assert_eq!(got.as_ref().map(|(to, _)| *to), want, "{name}");
            let message = got.map(|(_, message)| message).unwrap_or_default();
            assert!(message.contains(shows), "{name}: {message}");
            assert!(!message.contains("…."), "{name}: {message}");
            assert!(!message.contains("[internal"), "{name}: {message}");
            assert!(message.matches("AI model").count() < 2, "{name}: {message}");
        }
    }

    #[test]
    fn an_mcp_that_is_turned_off_or_failed_to_connect_since_the_turn_launched_is_named() {
        let since = 1_000;
        let mcp =
            |name: &str, state: Option<&str>, error: Option<&str>, at: Option<i64>| ToolsetHealth {
                id: format!("id-{name}"),
                name: name.into(),
                enabled: true,
                status_state: state.map(str::to_string),
                last_error: error.map(str::to_string),
                last_used_at: at,
            };
        let off = |name: &str, state: Option<&str>| ToolsetHealth {
            enabled: false,
            ..mcp(name, state, Some("could not be connected"), Some(since + 1))
        };
        let failing = Some(org_ai_toolsets::STATE_FAILING);
        let ok = Some(org_ai_toolsets::STATE_OK);
        let refused = Some("could not be connected");
        #[rustfmt::skip]
        let cases: [(&str, Vec<ToolsetHealth>, Option<&str>); 11] = [
            ("one_failed", vec![mcp("hang", failing, refused, Some(since))], Some("The hang MCP did not answer when the investigation started.")),
            ("two_failed", vec![mcp("a", failing, refused, Some(since + 1)), mcp("b", failing, refused, Some(since + 2))], Some("The a and b MCPs did not answer")),
            ("healthy", vec![mcp("k8s", ok, None, Some(since + 1))], None),
            ("never_used", vec![mcp("k8s", None, None, None)], None),
            ("failed_before_the_turn", vec![mcp("old", failing, refused, Some(since - 1))], None),
            ("a_call_failed_not_the_connection", vec![mcp("k8s", failing, Some(CALL_FAILED), Some(since + 1))], None),
            ("a_call_failed_in_an_older_version", vec![mcp("k8s", failing, Some("The last call through this toolset failed"), Some(since + 1))], None),
            ("only_the_failed_one", vec![mcp("k8s", ok, None, Some(since + 1)), mcp("hang", failing, refused, Some(since + 1))], Some("The hang MCP did not answer")),
            ("turned_off", vec![mcp("k8s", ok, None, Some(since + 1)), off("pager", ok)], Some("The pager MCP is turned off, so the investigation went without it.")),
            ("two_turned_off", vec![off("a", None), off("b", failing)], Some("The a and b MCPs are turned off, so the investigation went without them.")),
            ("turned_off_then_failed", vec![off("pager", failing), mcp("hang", failing, refused, Some(since))], Some("The pager MCP is turned off, so the investigation went without it. The hang MCP did not answer when the investigation started.")),
        ];
        for (case, rows, want) in cases {
            let got = left_out_text(&rows, since);
            match want {
                Some(want) => {
                    let got = got.unwrap_or_default();
                    assert!(got.starts_with(want), "{case}: {got}");
                    assert!(is_unreachable_note(&got), "{case}: {got}");
                }
                None => assert_eq!(got, None, "{case}"),
            }
        }
        assert!(!is_unreachable_note(TURN_TIMED_OUT));
        assert!(!is_unreachable_note(
            "The AI model did not answer: Insufficient Balance."
        ));
    }

    #[test]
    fn a_plan_turn_that_ends_keeps_its_reason_and_names_the_mcp_that_did_not_answer() {
        let note = unreachable_text(&["hang".to_string()]).unwrap();
        let limit = "The investigation took longer than 15 minutes and was stopped.";
        let failed = "The AI model did not answer: Insufficient Balance.";
        let provider = Some("Insufficient Balance (request_id: [redacted])");
        let backstop = Some("Turn exceeded 930s and was abandoned");
        let (ended, timed_out) = (TurnResult::Error, TurnResult::Timeout);
        // (case, refusal, the turn's error, how the turn ended, an MCP did not answer, the text)
        #[rustfmt::skip]
        let cases = [
            ("no_reason", None, None, ended, true, note.clone()),
            ("json_error_is_no_reason", None, Some("{\"error\":\"x\"}"), ended, true, note.clone()),
            ("timed_out", None, backstop, timed_out, true, format!("{limit} {note}")),
            ("refused", Some("bad"), None, ended, true, format!("The run's report was refused: bad. {note}")),
            ("refused_with_a_stop", Some("A plan needs an option."), None, ended, true, format!("The run's report was refused: A plan needs an option. {note}")),
            ("provider_failed", None, provider, ended, true, format!("{failed} {note}")),
            ("no_reason_each_answered", None, None, ended, false, "The run ended without a plan".to_string()),
            ("timed_out_each_answered", None, backstop, timed_out, false, limit.to_string()),
            ("refused_each_answered", Some("bad"), None, ended, false, "The run's report was refused: bad".to_string()),
            ("provider_failed_each_answered", None, provider, ended, false, failed.to_string()),
        ];
        for (case, refusal, turn_error, ended_as, unreachable, want) in cases {
            let turn_error = end_error(ended_as, turn_error.map(str::to_string));
            let (to, text) =
                settle_on_end(Investigating, Phase::Plan, false, false, false, false).unwrap();
            let error = turn_error.as_deref();
            let message = end_message(Investigating, text, refusal, error, None, None);
            let got = with_unreachable(message, text, unreachable.then(|| note.clone()));
            assert_eq!(to, Failed, "{case}");
            assert_eq!(got, want, "{case}");
            assert_eq!(is_unreachable_note(&got), unreachable, "{case}: {got}");
        }
    }

    #[tokio::test]
    async fn a_plan_turn_that_ends_names_the_mcp_without_waiting_for_a_second_connection() {
        let db = memory_db().await;
        org_ai_toolsets::create_table_for_tests(&db).await.unwrap();
        let toolset = |id: &str, name: &str| OrgToolset {
            id: id.into(),
            org: ORG.into(),
            name: name.into(),
            kind: "mcp".into(),
            description: None,
            data: None,
            created_by: "rita@example.com".into(),
            created_at: 0,
            updated_at: 0,
            enabled: true,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
            region_only: false,
            origin_region: None,
        };
        for (id, name) in [("c1", "hang"), ("c2", "k8s")] {
            org_ai_toolsets::add_for_tests(&db, toolset(id, name))
                .await
                .unwrap();
        }
        let down = org_ai_toolsets::HealthOutcome::Failing("could not be connected");
        org_ai_toolsets::record_health_with(&db, ORG, "c1", down, 5)
            .await
            .unwrap();
        let started = NewRun {
            turn_deadline_us: Some(100),
            ..new_run("r1")
        };
        runs_table::insert_with(&db, started).await.unwrap();
        let run = runs_table::get_with(&db, ORG, "r1").await.unwrap().unwrap();
        assert_eq!(run.turn_started_at_us, Some(1));

        let claim = TurnClaim::of(&run);
        let settled = settle_with(&db, ORG, "r1", Phase::Plan, &claim, None);
        let moved = tokio::time::timeout(std::time::Duration::from_secs(10), settled)
            .await
            .expect("settlement waited on a connection it already holds")
            .unwrap();

        assert_eq!(moved, Some(Failed));
        let run = runs_table::get_with(&db, ORG, "r1").await.unwrap().unwrap();
        let note = "The hang MCP did not answer when the investigation started.";
        assert_eq!(run.error.as_deref(), Some(note));
    }

    fn normalized_keys(listed: &[Listed]) -> HashMap<String, String> {
        listed
            .iter()
            .map(|(id, name, _)| (id.clone(), normalize_tool_name(name)))
            .collect()
    }

    #[tokio::test]
    async fn a_numbered_connection_is_offered_and_loaded_by_its_numbered_key() {
        use o2_enterprise::enterprise::ai::toolsets::push::agent_names;
        let mcp = |id: &str, name: &str| OrgToolset {
            id: id.into(),
            org: ORG.into(),
            name: name.into(),
            kind: "mcp".into(),
            description: None,
            data: Some(json!({"url": "https://pg.example"}).to_string()),
            created_by: "rita@example.com".into(),
            created_at: 0,
            updated_at: 0,
            enabled: true,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
            region_only: false,
            origin_region: None,
        };
        let org = [
            mcp("c1", "code-host"),
            mcp("o1", "Postgres"),
            mcp("o2", "postgres"),
        ];
        let keys = agent_names(&org);
        let listed: Vec<Listed> = org
            .iter()
            .map(|t| (t.id.clone(), t.name.clone(), None))
            .collect();
        let offered: Vec<String> = not_connected(&listed, &keys, &["c1".to_string()], 10)
            .into_iter()
            .map(|(key, _)| key)
            .collect();
        assert_eq!(offered, ["postgres", "postgres-type-1"]);
        let loaded = tools_of(ORG, &keys, vec![org[2].clone()], None)
            .await
            .unwrap();
        assert_eq!(loaded[0].name, "postgres-type-1");
    }

    #[tokio::test]
    async fn a_turn_loads_only_the_run_connections_that_still_exist() {
        let mcp = |id: &str, name: &str| OrgToolset {
            id: id.into(),
            org: ORG.into(),
            name: name.into(),
            kind: "mcp".into(),
            description: None,
            data: Some(json!({"url": format!("https://{name}.example")}).to_string()),
            created_by: "rita@example.com".into(),
            created_at: 0,
            updated_at: 0,
            enabled: true,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
            region_only: false,
            origin_region: None,
        };
        let org = [mcp("c1", "code-host"), mcp("c2", "k8s")];
        let keys: HashMap<String, String> =
            org.iter().map(|t| (t.id.clone(), t.name.clone())).collect();
        type Case = (
            &'static str,
            &'static [&'static str],
            Option<&'static [&'static str]>,
        );
        let cases: [Case; 2] = [
            ("one of two", &["c1"], Some(&["code-host"])),
            ("all removed", &["gone"], None),
        ];
        for (case, ids, want) in cases {
            let ids: Vec<String> = ids.iter().map(|id| id.to_string()).collect();
            let chosen = org
                .iter()
                .filter(|t| ids.contains(&t.id))
                .cloned()
                .collect();
            let got = tools_of(ORG, &keys, chosen, None).await;
            let names = got
                .as_ref()
                .ok()
                .map(|m| m.iter().map(|m| m.name.as_str()).collect::<Vec<_>>());
            assert_eq!(names, want.map(<[&str]>::to_vec), "{case}");
            if want.is_none() {
                assert!(
                    matches!(got, Err(AutoResolveError::NoConnections)),
                    "{case}"
                );
            }
        }
    }

    fn mcp_row(org: &str, id: &str, name: &str, data: Value) -> OrgToolset {
        OrgToolset {
            id: id.into(),
            org: org.into(),
            name: name.into(),
            kind: "mcp".into(),
            description: None,
            data: Some(data.to_string()),
            created_by: "rita@example.com".into(),
            created_at: 0,
            updated_at: 0,
            enabled: true,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
            region_only: false,
            origin_region: None,
        }
    }

    #[tokio::test]
    async fn a_turn_whose_every_mcp_fails_its_secret_names_the_store_code() {
        use o2_enterprise::enterprise::secret_store::test_utils;
        if !test_utils::meta_store().await {
            return;
        }
        let org = format!("ar_{}", config::ider::ksuid().to_lowercase());
        test_utils::local_secret(&org, "K", "key-1234").await;
        let data = json!({"url": "https://code.example/mcp", "headers": {"K": "{{secrets.K}}"}});
        // Recorded as an admin's save would; unrecorded ref text goes out literally.
        let text = data.to_string();
        let saved = o2_enterprise::enterprise::ai::toolsets::secrets::validate_saved(
            infra::db::get_orm_client_rw().await,
            &org,
            "owner@example.com",
            "c1",
            "mcp",
            Some(&text),
        );
        test_utils::licensed(test_utils::as_admin(saved))
            .await
            .unwrap();
        let row = mcp_row(&org, "c1", "code-host", data);
        let keys = HashMap::from([("c1".to_string(), "code-host".to_string())]);
        let got = tools_of(&org, &keys, vec![row], None).await;
        // The store is off in tests.
        assert!(matches!(
            &got,
            Err(AutoResolveError::SecretRefused("store_disabled"))
        ));
        assert_eq!(
            got.unwrap_err().to_string(),
            "A secret the run's MCPs name could not be used (store_disabled)."
        );
    }

    #[tokio::test]
    async fn the_first_planning_turn_reuses_the_tools_the_start_resolved() {
        use o2_enterprise::enterprise::secret_store::test_utils;
        if !test_utils::meta_store().await {
            return;
        }
        let org = format!("ar_{}", config::ider::ksuid().to_lowercase());
        test_utils::local_secret(&org, "READ_KEY", "read-1234").await;
        let id = config::ider::ksuid();
        let data = json!({"url": "https://code.example/mcp", "headers": {"X-Key": "{{secrets.READ_KEY}}"}});
        // Recorded as an admin's save would; unrecorded ref text goes out literally.
        let text = data.to_string();
        let saved = o2_enterprise::enterprise::ai::toolsets::secrets::validate_saved(
            infra::db::get_orm_client_rw().await,
            &org,
            "owner@example.com",
            &id,
            "mcp",
            Some(&text),
        );
        test_utils::licensed(test_utils::as_admin(saved))
            .await
            .unwrap();
        org_ai_toolsets::add(mcp_row(&org, &id, "code-host", data))
            .await
            .unwrap();

        let ids = vec![id.clone()];
        let load = test_utils::fetch_audits(load_tools(&org, &ids));
        let (loaded, audits) = test_utils::licensed(load).await;
        let loaded = loaded.unwrap();
        assert_eq!(loaded[0].headers["X-Key"], "read-1234");
        assert_eq!(audits.len(), 1, "the start reads each ref once");

        let db = memory_db().await;
        let new = NewRun {
            org: org.clone(),
            connection_ids: serde_json::to_string(&ids).unwrap(),
            trigger_kind: TriggerKind::Alert,
            ..new_run("r-reuse")
        };
        runs_table::insert_with(&db, new).await.unwrap();
        let run = runs_table::get_with(&db, &org, "r-reuse")
            .await
            .unwrap()
            .unwrap();
        let inputs = test_utils::fetch_audits(turn_inputs(&run, Phase::Plan, Some(loaded)));
        let (inputs, audits) = test_utils::licensed(inputs).await;
        assert_eq!(inputs.unwrap().0[0].headers["X-Key"], "read-1234");
        assert!(audits.is_empty(), "the planning turn fetches nothing again");
    }

    #[test]
    fn a_restricted_first_turn_keeps_only_the_permitted_loaded_tools() {
        use crate::ai_chat::grants::TOOLSET_OBJECT_TYPE;
        let keys = HashMap::from([
            ("t-read".to_string(), "code-host".to_string()),
            ("t-other".to_string(), "tickets".to_string()),
        ]);
        let entry = |name: &str| McpEntry {
            name: name.to_string(),
            ..Default::default()
        };
        let loaded = || vec![entry("code-host"), entry("tickets")];

        let permitted = vec![format!("{TOOLSET_OBJECT_TYPE}:t-read")];
        let kept = permitted_loaded(ORG, &keys, loaded(), &permitted).unwrap();
        let names: Vec<&str> = kept.iter().map(|e| e.name.as_str()).collect();
        assert_eq!(names, ["code-host"]);

        let all = vec![format!("{TOOLSET_OBJECT_TYPE}:_all_{ORG}")];
        assert_eq!(
            permitted_loaded(ORG, &keys, loaded(), &all).unwrap().len(),
            2
        );

        let none = vec![format!("{TOOLSET_OBJECT_TYPE}:t-gone")];
        let got = permitted_loaded(ORG, &keys, loaded(), &none);
        assert!(matches!(got, Err(AutoResolveError::NoConnections)));
    }

    #[tokio::test]
    async fn a_turn_looks_back_from_the_alert_fire_or_the_run_start() {
        use TriggerKind::{Alert as A, Incident, Person};
        let alert = |period: i64, fired: Option<i64>| {
            let mut c = json!({"subject_type": "alert", "condition": {"period_minutes": period}});
            if let Some(at) = fired {
                c["fired_at_us"] = at.into();
            }
            Some(c)
        };
        let (started, fired) = (9_000_000, Some(7_000));
        type Case = (&'static str, TriggerKind, Option<Value>, Option<i64>, i64);
        #[rustfmt::skip]
        let cases: [Case; 8] = [
            ("short period", A, alert(5, fired), fired, 15),
            ("twice the period", A, alert(30, fired), fired, 60),
            ("long period", A, alert(90, fired), fired, 120),
            ("missing fired_at", A, alert(10, None), None, 20),
            ("person run", Person, None, None, 30),
            ("person run on an alert", Person, alert(30, None), None, 60),
            ("person run on a case", Person, Some(json!({"fired_at_us": 7_000})), fired, 30),
            ("incident run", Incident, Some(json!({"subject_type": "incident"})), None, 30),
        ];
        let db = memory_db().await;
        for (name, kind, trigger, fired_at, look_back) in cases {
            let new = NewRun {
                trigger_kind: kind,
                trigger_context: trigger.map(|c| c.to_string()),
                now_us: started,
                ..new_run(name)
            };
            let run = runs_table::insert_with(&db, new).await.unwrap();
            let af = autoresolve_context(&run, Phase::Plan, None, &[], &[], &TurnExtras::default());
            let (anchor, anchor_us) =
                fired_at.map_or(("run_started", started), |at| ("alert_fired", at));
            let window =
                json!({"anchor": anchor, "anchor_us": anchor_us, "look_back_minutes": look_back});
            assert_eq!(af["window"], window, "{name}");
        }
    }

    #[tokio::test]
    async fn turn_context_lists_what_the_run_lacks_and_the_corrections() {
        let db = memory_db().await;
        let run = runs_table::insert_with(&db, new_run("r1")).await.unwrap();
        let cap = get_o2_config().autoresolve.max_connections;
        let listed = |names: &[String]| -> Vec<Listed> {
            let mut out = vec![("c1".to_string(), "code-host".to_string(), None)];
            out.extend(
                names
                    .iter()
                    .enumerate()
                    .map(|(i, n)| (format!("o{i}"), n.clone(), Some(format!("about {n}")))),
            );
            out
        };
        let correction = |i: i64, run_id: &str| CorrectionRow {
            id: format!("k{i}"),
            org: ORG.into(),
            autoresolve_id: Some("f1".into()),
            run_id: run_id.into(),
            revision: 1,
            kind: "wrong_fix".into(),
            note: format!("n{i}"),
            option_title: None,
            created_by: "rita@example.com".into(),
            created_at_us: i,
            active: true,
            alert_id: None,
        };
        let many: Vec<String> = (0..cap + 5).map(|i| format!("pg{i:02}")).rev().collect();
        let mut sorted = many.clone();
        sorted.sort();
        sorted.truncate(cap);
        let shared = [
            "Postgres".to_string(),
            "postgres".to_string(),
            "slack".to_string(),
        ];
        let this_run = (1..=3).map(|i| correction(i * 2, "r1")).collect::<Vec<_>>();
        let earlier = (0..4)
            .map(|i| correction(i * 2 + 1, "r0"))
            .collect::<Vec<_>>();
        type Case = (
            &'static str,
            Vec<Listed>,
            Vec<CorrectionRow>,
            Vec<CorrectionRow>,
            Option<Vec<String>>,
            Vec<String>,
            Vec<(&'static str, bool)>,
        );
        let cases: [Case; 5] = [
            (
                "nothing else",
                listed(&[]),
                vec![],
                vec![],
                None,
                vec![],
                vec![],
            ),
            (
                "more than the cap",
                listed(&many),
                vec![],
                vec![],
                None,
                sorted,
                vec![],
            ),
            (
                "shared key dropped",
                listed(&shared),
                vec![],
                vec![],
                None,
                vec!["slack".into()],
                vec![],
            ),
            (
                "only what the requester may list",
                listed(&["postgres".to_string(), "slack".to_string()]),
                vec![],
                vec![],
                Some(vec!["ai_toolsets:o1".to_string()]),
                vec!["slack".into()],
                vec![],
            ),
            (
                "seven corrections",
                listed(&[]),
                this_run.clone(),
                earlier
                    .into_iter()
                    .chain(this_run.into_iter().take(1))
                    .collect(),
                None,
                vec![],
                vec![
                    ("n7", false),
                    ("n6", true),
                    ("n5", false),
                    ("n4", true),
                    ("n3", false),
                ],
            ),
        ];
        for (name, listed, this_run, active, permitted, want_names, want_notes) in cases {
            let run_ids = ["c1".to_string()];
            let extras = TurnExtras {
                not_connected: not_connected_context(
                    ORG,
                    &listed,
                    &normalized_keys(&listed),
                    permitted.as_deref(),
                    &run_ids,
                    cap,
                ),
                corrections: newest_corrections(this_run, active),
                changed: Vec::new(),
                left_alone: Vec::new(),
            };
            let context = turn_context(&run, Phase::Plan, None, &[], &[], &extras);
            assert_eq!(context["org_id"], ORG, "{name}");
            let af = &context["autoresolve"];
            let names: Vec<&str> = af["not_connected"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| c["name"].as_str().unwrap())
                .collect();
            assert_eq!(names, want_names, "{name}");
            if let Some(first) = af["not_connected"].get(0) {
                assert!(
                    first["description"].as_str().unwrap().starts_with("about"),
                    "{name}"
                );
            }
            let notes: Vec<(&str, bool)> = af["corrections"]
                .as_array()
                .unwrap()
                .iter()
                .map(|c| {
                    (
                        c["note"].as_str().unwrap(),
                        c["this_run"].as_bool().unwrap(),
                    )
                })
                .collect();
            assert_eq!(notes, want_notes, "{name}");
        }
    }
}
