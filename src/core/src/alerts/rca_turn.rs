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

//! The investigation turns of an RCA run.

use std::{
    collections::{BTreeMap, HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::Arc,
    time::Duration,
};

use common::meta::organization::{AiDataSharingLevel, OrgAiSettings};
use config::{
    meta::{
        alerts::{
            incidents::IncidentEvent,
            rca_runs::{
                RcaRunItem, RunMode, RunState, RunStats, RunSubjectType, RunTrigger,
                STALE_GRACE_SECS, is_stale, stale_threshold_us,
            },
        },
        oncall::{
            SubjectRef,
            agent::{Confidence, PageAction, PageRecommendation},
            confidence::{GradeTrust, min_band},
            rca_run::{
                BlindSpot, CUT_DEFECT, CauseEligibility, CheckContext, DisproofNote, EndedBy,
                EvidenceLedger, Hypothesis, HypothesisStatus, LedgerTool, MAX_CAUSE_CHARS,
                RcaOutcome, RcaRunRecord, RcaSubmit, RunEndInput, RunEndOptions, RunEndResult,
                SavedBy, SubmittedVerdict, UNKNOWN_CAUSE, VerdictSource, build_ledger,
                eligibility::{self, check_label},
                protocol_stage, record_run_end, record_run_end_checked, stage_index,
            },
        },
        stream::StreamType,
    },
    metrics::{
        RCA_ANSWER_WAIT_SECONDS, RCA_CONFIDENCE_GRADE_TOTAL, RCA_FIRST_HYPOTHESIS_SECONDS,
        RCA_HYPOTHESIS_LEFT_TESTING_TOTAL, RCA_LEDGER_INVALID_CALL_TOTAL,
        RCA_LEDGER_TRUNCATED_TOTAL, RCA_OUTCOME_CLAIM_TOTAL, RCA_OUTCOME_TOTAL,
        RCA_QUESTIONS_TOTAL, RCA_RUN_CONTINUATIONS_TOTAL, RCA_RUN_DURATION_SECONDS, RCA_RUN_STEPS,
        RCA_RUN_TOOL_CALLS, RCA_RUNS_SAVED_TOTAL, RCA_RUNS_WITHOUT_REPORT_TOTAL,
        RCA_TIMELINE_UNVERIFIED_TOTAL, RCA_UNVERIFIED_CITATIONS_TOTAL, RCA_VERDICT_REVISED_TOTAL,
    },
    utils::time::now_micros,
};
use futures::StreamExt;
use infra::table::{
    ai_chat_sessions, ai_chat_turns,
    rca_runs::{self as runs_table, Model as RunRow, RunSummaryPatch, RunUpdate},
};
use o2_enterprise::enterprise::{
    ai::{
        chat::{
            CHAT_DELETED, OnCommit, PersistSettings, STREAM_INTERRUPTED, TurnCaps, TurnEnd,
            TurnIdentity, TurnResult, TurnSpec,
            batcher::DurableEvent,
            lease::{self, LeaseError, TurnLease},
            spawn_headless_turn,
        },
        client::{
            AiCaller, HealthResponse, POLICY_CONTEXT_KEY, QueryRequest, RCA_AGENT_TYPE,
            SESSION_ID_HEADER, get_agent_client,
        },
        toolsets::{
            McpEntry, SkillEntry,
            push::{AgentTools, TurnMemory, load_agent_tools, load_turn_memory},
        },
    },
    alerts::rca_service,
    common::config::get_config as get_o2_config,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::{sync::mpsc, time::Instant};

use super::{
    rca_runs::{
        self, AGENT_ERROR_REASON, ERROR_AGENT_ERROR, ERROR_AGENT_UNAVAILABLE, ERROR_CREDENTIALS,
        ERROR_INTERRUPTED, ERROR_NO_REPORT, ERROR_PERSISTENCE_FAILED, ERROR_SAVE_FAILED,
        ERROR_TIMEOUT, ERROR_TRANSCRIPT_DELETED, INTERRUPTED_REASON, NO_REPORT_REASON,
        PERSISTENCE_FAILED_REASON, RunSubject, SAVE_FAILED_REASON, TIMEOUT_REASON,
        TRANSCRIPT_DELETED_REASON, count_run_end,
    },
    rca_steering::reconcile_steering,
};
use crate::ai_chat::{
    StreamChatStore,
    admission::{self, AdmitError, AdmittedTurn},
    cancel::cancel_chat_turn,
    fork,
    grants::turn_grants,
    projection::Folded,
    rca_ledger::{RunTranscript, TranscriptQuestion, decode_run_with, run_tool_classes},
    rca_thread::{SUBMIT_REPORT, ThreadPart, ThreadStats, ToolPart, project_rca_thread},
    read_committed_events,
    record_v2::{event_parts, record_message},
};

/// The user text of the one continuation turn.
const CONTINUE_PROMPT: &str = "The previous turn stopped. Continue from the last finished step. \
                               Do not repeat finished steps. Call submit_report when the \
                               investigation is complete.";
/// `error.code` of a run whose session already had a turn running.
const ERROR_BUSY: &str = "busy";
/// The turn record's error code of a turn that reached its deadline.
const TURN_TIMEOUT_CODE: &str = "turn_timeout";
/// The request-context field that tells o2-ai how long this turn may run, in seconds.
const TURN_SECONDS_FIELD: &str = "turn_seconds";
/// Progress writes without a stage change are at least this far apart.
const PROGRESS_INTERVAL: Duration = Duration::from_secs(5);
/// The agent health probe's own deadline; the shared client's read timeout is minutes.
const HEALTH_CHECK_TIMEOUT: Duration = Duration::from_secs(5);
/// Bounded continuation retries tolerate a restarting agent replica.
const CONTINUATION_RETRY_BACKOFF: [Duration; 4] = [
    Duration::from_secs(5),
    Duration::from_secs(10),
    Duration::from_secs(15),
    Duration::from_secs(30),
];
/// Running runs one sweep looks at; the next pass picks up the rest.
const SWEEP_BATCH: u64 = 500;
/// Running runs swept at once; a healthy turn's lease probe waits about a second in a cluster.
const SWEEP_CONCURRENCY: usize = 16;
/// A run pauses for at most this many questions; a third one closes the deadline.
const MAX_QUESTIONS: i32 = 2;
/// `rca_questions_total{result}` of a wait the deadline ended.
const QUESTION_DEADLINE: &str = "deadline";
const FILLED_PAGE_REASON: &str =
    "The report carried no verdict, so the server filled it from the recorded hypotheses.";
/// How long after a turn closed the sweeper keeps trying to fence its session; past it the run
/// ends with no report rather than one a late batch could contradict.
const FENCE_RETRY_US: i64 = 600_000_000;
const UNFENCED_DETAILS: &str = "transcript: a late batch of the turn could not be fenced";
/// `with_report_ref` fills an empty report reference, so its absence is not an invalid call.
const REPORT_REF_FILLED: &str = "verdict.report_ref: missing, used empty";
/// The server's analysis window, kept in `context_used` for the grader.
const WINDOW_KEYS: [&str; 5] = [
    "window_start_us",
    "window_end_us",
    "first_alert_at_us",
    "impact_start_at",
    "fired_at_us",
];

/// The user text of an RCA turn.
#[derive(Debug, Clone, PartialEq)]
pub enum RcaPrompt {
    Initial {
        trigger: RunTrigger,
        subject: RcaPromptSubject,
        /// The rendered guidance message of a re-analysis, after a blank line.
        guidance: Option<String>,
    },
    /// The one continuation after an interrupted turn.
    Continue,
    /// Steering messages joined by a blank line.
    Steer { messages: Vec<String> },
    /// The finalize turn after the answer deadline.
    Deadline {
        question_id: String,
        /// µs; shown as `HH:MM UTC`.
        deadline_us: i64,
    },
}

/// What the first turn of a run names.
#[derive(Debug, Clone, PartialEq)]
pub enum RcaPromptSubject {
    Incident {
        id: String,
        title: String,
        alerts: u32,
        severity: String,
    },
    Alert {
        name: String,
        stream: String,
    },
}

impl RcaPrompt {
    /// The turn's user text and the session title; never blank.
    pub fn render(&self) -> String {
        match self {
            Self::Continue => CONTINUE_PROMPT.to_string(),
            Self::Steer { messages } => messages.join("\n\n"),
            Self::Deadline {
                question_id,
                deadline_us,
            } => {
                let at = chrono::DateTime::<chrono::Utc>::from_timestamp_micros(*deadline_us)
                    .unwrap_or_default()
                    .format("%H:%M");
                // The id comes from the agent's tool call; it stays inside the header.
                let question_id = one_line(question_id);
                format!(
                    "[o2-run event=answer_deadline question={question_id}]\n\
                     No responder answered by {at} UTC. Do not wait. Record the open \
                     hypothesis as blocked with record_hypothesis.\n\
                     Record what you could not check with record_blind_spot. Then call \
                     submit_report."
                )
            }
            Self::Initial {
                trigger,
                subject,
                guidance,
            } => {
                let text = subject_prompt(trigger_label(*trigger), subject);
                match guidance.as_deref().filter(|g| !g.trim().is_empty()) {
                    Some(guidance) => format!("{text}\n\n{guidance}"),
                    None => text,
                }
            }
        }
    }
}

/// Collapse subject fields to one line so input cannot forge server steering headers.
fn subject_prompt(trigger: &str, subject: &RcaPromptSubject) -> String {
    match subject {
        RcaPromptSubject::Incident {
            id,
            title,
            alerts,
            severity,
        } => {
            let id = one_line(id);
            let title = match one_line(title) {
                title if title.is_empty() => id.clone(),
                title => title,
            };
            let noun = if *alerts == 1 { "alert" } else { "alerts" };
            match one_line(severity).as_str() {
                "" => format!(
                    "Analyze incident {id} \"{title}\" ({alerts} {noun}). Trigger: {trigger}."
                ),
                severity => format!(
                    "Analyze incident {id} \"{title}\" ({alerts} {noun}, {severity}). \
                     Trigger: {trigger}."
                ),
            }
        }
        RcaPromptSubject::Alert { name, stream } => {
            let (name, stream) = (one_line(name), one_line(stream));
            format!("Analyze alert \"{name}\" on stream \"{stream}\". Trigger: {trigger}.")
        }
    }
}

/// Keep free text within its server-written prompt line.
fn one_line(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Normalize the question's need to one "Needs: <x>" list detail.
fn needs_detail(need: &str) -> Option<String> {
    need_text(need).map(|need| format!("Needs: {need}"))
}

fn need_text(need: &str) -> Option<&str> {
    let need = need.trim();
    let rest = match need.get(..5) {
        Some(head) if head.eq_ignore_ascii_case("needs") => {
            let tail = &need[5..];
            if tail.is_empty() || tail.starts_with(|c: char| c == ':' || c.is_whitespace()) {
                tail.trim_start_matches(':').trim()
            } else {
                need
            }
        }
        _ => need,
    };
    (!rest.is_empty()).then_some(rest)
}

/// How the prompt names what started the run.
fn trigger_label(trigger: RunTrigger) -> &'static str {
    match trigger {
        RunTrigger::AutoNewIncident => "new incident",
        RunTrigger::AutoNewAlertType => "new alert type",
        RunTrigger::AutoReopen => "reopen",
        RunTrigger::Manual | RunTrigger::Legacy => "manual",
        RunTrigger::Reanalyze => "re-analyze",
        RunTrigger::OncallPage => "on-call page",
        RunTrigger::Resume => "resume",
        RunTrigger::EvidenceSettled => "settled evidence",
    }
}

/// The run a turn belongs to.
#[derive(Debug, Clone)]
pub struct RcaTurnRun {
    pub org_id: String,
    pub run_id: String,
    pub subject: RunSubject,
    pub trigger: RunTrigger,
    pub mode: RunMode,
    /// The `RcaContext` JSON the agent receives in `QueryRequest.context`.
    pub context: Value,
    /// `None` for a run's first turn: [start_rca_turn] creates the session.
    pub session_id: Option<String>,
    /// An on-call page run's key, kept in `context_used` when the first turn writes it.
    pub reuse_key: Option<String>,
}

/// A spawned turn.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TurnStarted {
    pub session_id: String,
    pub turn_id: String,
}

/// Why a turn did not start; the caller fails the run with [RcaTurnError::error_code].
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RcaTurnError {
    /// The RCA active-turn cap is reached.
    TurnLimit,
    Credentials(String),
    AgentUnavailable(String),
    /// Another turn of the run's session is running.
    Busy,
    Other(String),
}

impl RcaTurnError {
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::TurnLimit => admission::TURN_LIMIT,
            Self::Credentials(_) => ERROR_CREDENTIALS,
            Self::AgentUnavailable(_) => ERROR_AGENT_UNAVAILABLE,
            Self::Busy => ERROR_BUSY,
            Self::Other(_) => ERROR_AGENT_ERROR,
        }
    }

    /// A turn that never started may legitimately have no session row.
    pub fn is_start_code(code: &str) -> bool {
        config::meta::alerts::rca_runs::is_refusal_code(code)
    }
}

impl From<AdmitError> for RcaTurnError {
    fn from(e: AdmitError) -> Self {
        match e {
            AdmitError::TurnLimit(_) => Self::TurnLimit,
            AdmitError::Busy => Self::Busy,
            AdmitError::NotRegistered => {
                Self::Credentials("SysRcaAgent has no user record".to_string())
            }
            other => Self::Other(format!("turn admission failed: {other:?}")),
        }
    }
}

/// A run's first turn on a session forked for it.
#[derive(Debug, Clone)]
pub struct ForkedSession {
    /// The fork, committed and bound to its own opencode session.
    pub session_id: String,
    /// Preserve `context_used.resumed_from` when the first turn writes its context.
    pub resumed_from: Value,
    /// The fork's copied counts are the new run's starting counts.
    pub reused: ThreadStats,
    /// The stage of the last copied step.
    pub stage: Option<String>,
}

/// What the sweeper's probe of a session's fence found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Fence {
    /// The epoch moved: no batch of an ended turn can commit.
    Fenced,
    /// Another node holds the turn lease and works the session, so this one backs off.
    Busy,
    /// Not proven; retried until [FENCE_RETRY_US] passes.
    Failed,
}

/// Persist the session before admission; the detached turn always runs its finalizer.
pub async fn start_rca_turn(
    run: RcaTurnRun,
    prompt: RcaPrompt,
) -> Result<TurnStarted, RcaTurnError> {
    start_turn(run, prompt, None).await
}

/// Start on the persisted fork, preserving lineage and copied progress; `fresh` is the initial
/// prompt of a start that must drop the fork.
pub async fn start_forked_rca_turn(
    run: RcaTurnRun,
    fork: ForkedSession,
    fresh: RcaPrompt,
) -> Result<TurnStarted, RcaTurnError> {
    start_turn(run, fresh, Some(fork)).await
}

/// `prompt` opens a fresh session; a kept fork continues with [RcaPrompt::Continue] instead.
async fn start_turn(
    mut run: RcaTurnRun,
    prompt: RcaPrompt,
    mut fork: Option<ForkedSession>,
) -> Result<TurnStarted, RcaTurnError> {
    let mut capabilities = super::rca_capabilities::rca_capabilities(&run.org_id);
    capabilities.traces = Some(
        !crate::db::schema::list_streams_from_cache(&run.org_id, StreamType::Traces)
            .await
            .is_empty(),
    );
    super::rca_capabilities::enrich_context(&mut run.context, &capabilities);
    let recorded_context = guard_start_history(&mut run, &mut fork).await?;
    let prompt = if fork.is_some() {
        RcaPrompt::Continue.render()
    } else {
        prompt.render()
    };
    // The turn acts as the org's SRE agent, so that account's grants bound what it loads.
    let sre_agent = crate::organization::sre_agent_email(&run.org_id);
    let grants = turn_grants(&run.org_id, &sre_agent).await;
    let AgentTools {
        mut mcps,
        skills,
        unavailable,
    } = load_agent_tools(&run.org_id, |id| grants.may_use(&run.org_id, id)).await;
    let toolsets = mcps.iter().map(|m| m.name.clone()).collect();
    // No person is behind an RCA turn, so it gets no user memory.
    let memory = load_turn_memory(
        &run.org_id,
        None,
        grants.shared_memory,
        false,
        true,
        &mut mcps,
    )
    .await;

    let session_id = match run.session_id.clone() {
        Some(session_id) => {
            record_continuation_memory(&run, recorded_context, &memory, &mcps).await;
            session_id
        }
        None => {
            let mut used = context_used(&run.context, &mcps, &skills, &memory);
            if let Some(key) = run.reuse_key.as_deref() {
                used["reuse_key"] = Value::from(key);
            }
            let mut patch = RunUpdate {
                context_used: Some(used),
                ..Default::default()
            };
            let session_id = match fork {
                Some(ForkedSession {
                    session_id,
                    resumed_from,
                    reused,
                    stage,
                }) => {
                    if let Some(used) = patch.context_used.as_mut() {
                        used["resumed_from"] = resumed_from;
                    }
                    patch.stats = Some(RunStats {
                        steps: Some(reused.steps),
                        tool_calls: Some(reused.tool_calls),
                        tokens: serde_json::to_value(&reused.tokens).ok(),
                        ..Default::default()
                    });
                    patch.summary = Some(RunSummaryPatch {
                        steps: Some(reused.steps),
                        tool_calls: Some(reused.tool_calls),
                        ..Default::default()
                    });
                    patch.stage_index = stage.as_deref().and_then(stage_index);
                    patch.stage = stage;
                    session_id
                }
                None => sea_orm::prelude::Uuid::new_v4().to_string(),
            };
            patch.session_id = Some(session_id.clone());
            match rca_runs::update_run(&run.org_id, &run.run_id, patch).await {
                Ok(true) => session_id,
                Ok(false) => {
                    return Err(RcaTurnError::Other(format!(
                        "run {} is no longer running",
                        run.run_id
                    )));
                }
                Err(e) => return Err(RcaTurnError::Other(format!("{e:#}"))),
            }
        }
    };

    // The run reads as SysRcaAgent; this is `sre_agent_email(org)` and its token.
    let (email, token) = crate::organization::get_sre_agent_credentials(&run.org_id)
        .await
        .map_err(|e| RcaTurnError::Credentials(format!("{e:#}")))?;
    let caller = AiCaller::system(
        &run.org_id,
        &email,
        crate::auth::build_basic_auth_header(&email, &token),
    );
    let client = get_agent_client().ok_or_else(|| {
        RcaTurnError::AgentUnavailable("the agent client is not initialized".to_string())
    })?;
    // A refused or slow health check fails the run `agent_unavailable` before admission.
    probe_health(client.health(&caller)).await?;

    // All RCA turns of an org are SysRcaAgent's, so `per_user` caps the org's runs.
    let caps = TurnCaps {
        per_user: get_o2_config().incidents.rca_max_active_runs,
        ..TurnCaps::from_config()
    };
    let trace_id = config::ider::generate_trace_id();
    let admitted = admission::admit_turn(
        &run.org_id,
        Some(&session_id),
        None,
        &email,
        RCA_AGENT_TYPE,
        &prompt,
        &trace_id,
        caps,
    )
    .await?;

    let settings = crate::ai_chat::org_settings(&run.org_id)
        .await
        .inspect_err(|e| {
            log::warn!(
                "[RCA] org {} assistant settings unreadable: {e}",
                run.org_id
            );
        })
        .ok();
    let mut request = rca_request(prompt, &run.context, settings.as_ref());
    request.org_memory = memory.org;
    request.mcps = (!mcps.is_empty()).then_some(mcps);
    request.unavailable_toolsets = (!unavailable.is_empty()).then_some(unavailable);
    request.skills = (!skills.is_empty()).then_some(skills);
    admission::apply_admission(&mut request, &admitted);
    let AdmittedTurn {
        row,
        owner,
        turn_id,
        lease,
        registration,
    } = admitted;

    let started = TurnStarted {
        session_id: row.session_id.clone(),
        turn_id: turn_id.clone(),
    };
    let settings = PersistSettings::for_rca();
    let store = Arc::new(StreamChatStore::new(settings.retention_days));
    // o2-ai binds one opencode session to the run and HA routes to its replica.
    let forward_headers = HashMap::from([(SESSION_ID_HEADER.to_string(), row.session_id.clone())]);
    let on_commit = observer(
        run.org_id.clone(),
        run.run_id.clone(),
        row.session_id.clone(),
        row.last_committed_seq,
    );
    let identity = TurnIdentity {
        org_id: run.org_id.clone(),
        session_id: row.session_id.clone(),
        user_id: owner,
        agent_type: RCA_AGENT_TYPE,
        turn_id: turn_id.clone(),
        trace_id,
        epoch: row.session_epoch,
        last_committed_seq: row.last_committed_seq,
        opencode_session_id: row.opencode_session_id,
    };
    // The finalizer's continuation reuses the run and its session.
    let resume = RcaTurnRun {
        session_id: Some(row.session_id),
        ..run
    };
    let spec = TurnSpec {
        identity,
        request,
        caller,
        forward_headers: Some(forward_headers),
        client,
        store,
        lease,
        registration,
        on_end: Some(Box::new(move |end: TurnEnd| {
            spawn_finalize(resume, turn_id, end)
        })),
        on_commit: Some(on_commit),
    };
    let spec = TurnSpec {
        on_commit: Some(crate::ai_chat::toolset_calls::with_toolset_calls(
            &spec.identity,
            &email,
            toolsets,
            spec.on_commit,
        )),
        ..spec
    };
    // No reader; the turn forwards no frames and goes on to its end.
    spawn_headless_turn(spec, settings);
    Ok(started)
}

/// Applies the case's history block before the start and returns the run's recorded context; a
/// fork copied from a run that read now-blocked history is dropped.
async fn guard_start_history(
    run: &mut RcaTurnRun,
    fork: &mut Option<ForkedSession>,
) -> Result<Option<Value>, RcaTurnError> {
    if run.session_id.is_none() {
        block_case_history(run).await?;
        if let Some(copied) = fork.as_ref()
            && fork_holds_blocked_history(run, copied).await
        {
            log::warn!(
                "[RCA_TURN] run {} starts on a fresh session: its copied session may hold case \
                 history",
                run.run_id
            );
            *fork = None;
            // The incident launcher skipped this read because it expected to reuse the fork.
            if let RunSubject::Incident(id) = &run.subject
                && let Some(bundle) = crate::autoobserve::next_step::evidence_for_incident(
                    &run.org_id,
                    id,
                    &run.run_id,
                )
                .await
            {
                run.context["evidence"] = serde_json::to_value(bundle)
                    .map_err(|e| RcaTurnError::Other(format!("cannot encode evidence: {e}")))?;
            }
        }
        return Ok(None);
    }
    // A cancel may have ended the run since the decision to continue it.
    let (recorded, stored_session) = match runs_table::get_rw(&run.org_id, &run.run_id).await {
        Ok(Some(row)) if runs_table::to_item(&row).state == RunState::Running => (
            runs_table::decode::<Value>(row.context_used.as_deref()),
            row.session_id,
        ),
        Ok(_) => {
            return Err(RcaTurnError::Other(format!(
                "run {} is no longer running",
                run.run_id
            )));
        }
        Err(e) => return Err(RcaTurnError::Other(format!("{e:#}"))),
    };
    guard_case_history(run, recorded.as_ref(), stored_session).await?;
    Ok(recorded)
}

/// The fork's source run read history that the run's context now blocks; a fork without a
/// source run id is held to the block alone.
async fn fork_holds_blocked_history(run: &RcaTurnRun, fork: &ForkedSession) -> bool {
    if !blocks_history(&run.context) {
        return false;
    }
    match fork.resumed_from.get("run_id").and_then(Value::as_str) {
        Some(source) => history_newly_blocked_since(&run.org_id, source, &run.context).await,
        None => true,
    }
}

/// A continuation on an incident that became a security case gets no history, and a fresh
/// session when the old one may already hold it.
async fn guard_case_history(
    run: &mut RcaTurnRun,
    recorded: Option<&Value>,
    stored_session: Option<String>,
) -> Result<(), RcaTurnError> {
    if !block_case_history(run).await? {
        return Ok(());
    }
    if history_newly_blocked(&run.context, recorded) {
        log::warn!(
            "[RCA_TURN] run {} continues on a fresh session: its session may hold case history",
            run.run_id
        );
    }
    run.session_id = case_session(
        &run.context,
        recorded,
        run.session_id.take(),
        stored_session,
    );
    Ok(())
}

/// Blocks history in the run's context when its incident is a security case now; false when the
/// run has no incident.
async fn block_case_history(run: &mut RcaTurnRun) -> Result<bool, RcaTurnError> {
    let incident_id = match &run.subject {
        RunSubject::Incident(id) => id,
        RunSubject::Alert {
            incident_id: Some(id),
            ..
        } => id,
        RunSubject::Alert { .. } => return Ok(false),
    };
    // The primary: a replica may not show a case marked a moment ago.
    let cases = infra::table::alert_incidents::security_cases_of(
        &run.org_id,
        std::slice::from_ref(incident_id),
    )
    .await
    .map_err(|e| RcaTurnError::Other(format!("cannot read the case marker: {e}")))?;
    if cases.get(incident_id).copied().unwrap_or(false) {
        super::rca_capabilities::block_history(&mut run.context);
    }
    Ok(true)
}

/// Once the record blocks history, only its stored session is clean: a start that failed after
/// saving a fresh session must not send its retry back to the old one.
fn case_session(
    context: &Value,
    recorded: Option<&Value>,
    session: Option<String>,
    stored: Option<String>,
) -> Option<String> {
    if history_newly_blocked(context, recorded) {
        None
    } else if recorded.is_some_and(blocks_history) {
        stored
    } else {
        session
    }
}

fn blocks_history(context: &Value) -> bool {
    context.get("history_reads_allowed") == Some(&Value::Bool(false))
}

/// The continuation count goes from the value this node read, since every scheduler node may
/// sweep the same lost turn.
fn continuation_claim(read: i16, counts: RunUpdate) -> RunUpdate {
    RunUpdate {
        continuations_inc: true,
        expected_continuations: Some(read),
        ..counts
    }
}

/// Bound the agent health probe independently of the streaming timeout.
async fn probe_health<E: std::fmt::Display>(
    probe: impl Future<Output = Result<HealthResponse, E>>,
) -> Result<(), RcaTurnError> {
    match tokio::time::timeout(HEALTH_CHECK_TIMEOUT, probe).await {
        Ok(Ok(health)) if health.is_healthy() => Ok(()),
        Ok(Ok(_)) => Err(RcaTurnError::AgentUnavailable(
            "health check answered but the agent is not healthy".to_string(),
        )),
        Ok(Err(e)) => Err(RcaTurnError::AgentUnavailable(format!("{e:#}"))),
        Err(_) => Err(RcaTurnError::AgentUnavailable(
            "health check timed out".to_string(),
        )),
    }
}

/// The agent request of an RCA turn, bound to the org's data and permission levels.
fn rca_request(prompt: String, context: &Value, settings: Option<&OrgAiSettings>) -> QueryRequest {
    // The turn ends at `rca_timeout_secs`; o2-ai warns the agent before it, so a long
    // investigation submits what it found instead of failing `timeout` with no report.
    let mut context = context.clone();
    if let Some(fields) = context.as_object_mut() {
        fields.insert(
            TURN_SECONDS_FIELD.to_string(),
            serde_json::Value::from(get_o2_config().incidents.rca_timeout_secs),
        );
        fields.insert(POLICY_CONTEXT_KEY.to_string(), rca_policy(settings));
    }
    QueryRequest::new(prompt, context)
}

/// The org's data level only (strictest if unreadable); without a tier o2-ai keeps RCA's signed
/// writes.
fn rca_policy(settings: Option<&OrgAiSettings>) -> Value {
    let level = settings.map_or(AiDataSharingLevel::Schema, |s| s.data_sharing_level);
    json!({ "data_sharing_level": level.as_str() })
}

/// Expose only the context actually provided to this run.
fn context_used(
    context: &Value,
    mcps: &[McpEntry],
    skills: &[SkillEntry],
    memory: &TurnMemory,
) -> Value {
    let past_causes: Vec<Value> = context
        .get("past_causes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter_map(past_cause)
        .collect();
    let skills: Vec<&str> = skills.iter().map(|s| s.name.as_str()).collect();
    let toolsets: Vec<&str> = mcps.iter().map(|m| m.name.as_str()).collect();
    let mut used = json!({
        "past_causes": past_causes,
        "skills": skills,
        "toolsets": toolsets,
        "memory": memory_used(memory, mcps),
    });
    // The grader trusts the capabilities the run was given, not the finalizer's own.
    if let Some(capabilities) = context.get("capabilities") {
        used["capabilities"] = capabilities.clone();
    }
    // A rival is ruled out across the server's window, not the agent's impact window.
    for key in WINDOW_KEYS {
        if let Some(value) = context.get(key) {
            used[key] = value.clone();
        }
    }
    // A later turn resumes this session only while its history stays blocked.
    if context.get("history_reads_allowed") == Some(&Value::Bool(false)) {
        used["history_reads_allowed"] = Value::Bool(false);
    }
    used
}

/// A continuation adds the revisions it delivers to the run's record; a failure only logs.
async fn record_continuation_memory(
    run: &RcaTurnRun,
    recorded: Option<Value>,
    memory: &TurnMemory,
    mcps: &[McpEntry],
) {
    let Some(context_used) = with_memory_used(recorded, memory_used(memory, mcps)) else {
        return;
    };
    let patch = RunUpdate {
        context_used: Some(context_used),
        ..Default::default()
    };
    if let Err(e) = rca_runs::update_run(&run.org_id, &run.run_id, patch).await {
        log::warn!(
            "[RCA_TURN] cannot record the memory run {} read: {e:#}",
            run.run_id
        );
    }
}

/// `recorded` with the delivered entries it lacks appended; `None` when there is nothing new.
fn with_memory_used(recorded: Option<Value>, delivered: Vec<Value>) -> Option<Value> {
    let mut context = recorded.unwrap_or_else(|| json!({}));
    let fields = context.as_object_mut()?;
    let used = fields
        .entry("memory")
        .or_insert_with(|| json!([]))
        .as_array_mut()?;
    let before = used.len();
    for entry in delivered {
        if !used.contains(&entry) {
            used.push(entry);
        }
    }
    (used.len() > before).then_some(context)
}

/// Loaded memory blocks by op id, since two regions can reach the same rev with different text.
fn memory_used(memory: &TurnMemory, mcps: &[McpEntry]) -> Vec<Value> {
    let mut blocks = vec![];
    if let Some(org) = &memory.org {
        blocks.push(("org", "", org));
    }
    for mcp in mcps {
        if let Some(block) = &mcp.memory {
            blocks.push(("toolset", mcp.name.as_str(), block));
        }
    }
    let mut used = vec![];
    for (scope, scope_key, block) in blocks {
        if let (false, Some(op_id)) = (block.not_loaded, &block.op_id) {
            used.push(json!({ "scope": scope, "scope_key": scope_key, "op_id": op_id }));
        }
    }
    used
}

/// One `[past:<cause>] <summary>` context line as `{id: "past:<cause>", summary}`.
fn past_cause(line: &str) -> Option<Value> {
    let (cause, summary) = line.trim_start().strip_prefix("[past:")?.split_once(']')?;
    Some(json!({ "id": format!("past:{cause}"), "summary": summary.trim() }))
}

/// Runs the finalizer of a turn that ended on this node, with the run to continue.
fn spawn_finalize(run: RcaTurnRun, turn_id: String, end: TurnEnd) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        log::error!(
            "[RCA_TURN] no runtime to finalize run {} on; the sweeper ends it",
            run.run_id
        );
        return;
    };
    let run_id = run.run_id.clone();
    runtime.spawn(retry_after_panic(run_id, move || {
        let (org_id, run_id) = (run.org_id.clone(), run.run_id.clone());
        // Boxed: the finalizer may start a turn whose end spawns the finalizer again.
        let task: Pin<Box<dyn Future<Output = bool> + Send>> = Box::pin(finalize(
            org_id,
            run_id,
            turn_id.clone(),
            end.clone(),
            Some(run.clone()),
            Writer::Reported,
            None,
        ));
        task
    }));
}

/// A panicked finalizer runs once more on a fresh task instead of waiting for the sweeper; a
/// retry after a started continuation stops at "followed by another one".
async fn retry_after_panic<F>(run_id: String, attempt: F) -> bool
where
    F: Fn() -> Pin<Box<dyn Future<Output = bool> + Send>>,
{
    for tries in 1..=2 {
        match tokio::spawn(attempt()).await {
            Ok(ended) => return ended,
            Err(e) => log::error!("[RCA_TURN] finalizer of run {run_id} failed (try {tries}): {e}"),
        }
    }
    log::error!("[RCA_TURN] finalizer of run {run_id} gave up; the sweeper ends the run");
    false
}

/// A committed report wins; cancellation permits only stats updates.
pub async fn finalize_rca_run(org_id: String, run_id: String, turn_id: String, end: TurnEnd) {
    finalize(org_id, run_id, turn_id, end, None, Writer::Reported, None).await;
}

/// [finalize_rca_run]; `true` when this call ended the run.
async fn finalize(
    org_id: String,
    run_id: String,
    turn_id: String,
    end: TurnEnd,
    resume: Option<RcaTurnRun>,
    writer: Writer,
    swept_continuations: Option<i16>,
) -> bool {
    let run = match runs_table::get_rw(&org_id, &run_id).await {
        Ok(Some(run)) => run,
        Ok(None) => {
            log::info!("[RCA_TURN] run {run_id} is gone; nothing to finalize");
            return false;
        }
        Err(e) => {
            log::error!("[RCA_TURN] cannot read run {run_id}: {e}; the sweeper retries");
            return false;
        }
    };
    // The claim precedes admission, so the next turn may not yet be visible in the session.
    if swept_continuations.is_some_and(|seen| seen != run.continuations) {
        return false;
    }
    let item = runs_table::to_item(&run);

    let (events, turns) = match read_session(&org_id, run.session_id.as_deref()).await {
        Ok((events, turns)) => (Some(events), turns),
        Err(e) => {
            let timeout = get_o2_config().incidents.rca_timeout_secs;
            if item.state.is_terminal()
                || (writer != Writer::Gone
                    && !is_stale(item.state, run.updated_at, now_micros(), timeout))
            {
                log::warn!(
                    "[RCA_TURN] cannot read the transcript of run {run_id}: {e:#}; the sweeper retries"
                );
                return false;
            }
            log::warn!("[RCA_TURN] ending lost run {run_id} without its transcript: {e:#}");
            (None, Vec::new())
        }
    };
    // A later turn of the session (a continuation) owns the run now.
    if turns.last().is_some_and(|turn| turn.turn_id != turn_id) {
        log::info!("[RCA_TURN] turn {turn_id} of run {run_id} was followed by another one");
        return false;
    }

    // A retried callback can arrive after the claim but before the new turn exists.
    if continuation_pending(&turns, &run) {
        return false;
    }

    let classes = run_tool_classes(&run).await;
    let ending = RunEnd {
        thread: events
            .as_deref()
            .map(|events| project_rca_thread(events, &turns, false, false).stats),
        reusable_steps: events.as_deref().and_then(fork::reusable_steps),
        transcript: events
            .as_deref()
            .map(|events| decode_run_with(events, &classes)),
        turn_error: turns
            .iter()
            .rev()
            .find(|turn| turn.turn_id == turn_id)
            .and_then(|turn| turn.error_code.clone()),
        turn_message: end.error_message,
        settled: end.settled,
        unfenced: writer == Writer::Unfenced,
        usage: events.as_deref().map(RunUsage::of).unwrap_or_default(),
        org_id,
        run,
        item,
    };
    ending.end(end.result, &turn_id, resume).await
}

/// Read on the primary so finalization sees the turn's latest committed events.
async fn read_session(
    org_id: &str,
    session_id: Option<&str>,
) -> anyhow::Result<(Vec<DurableEvent>, Vec<ai_chat_turns::Model>)> {
    let Some(session_id) = session_id else {
        return Ok((Vec::new(), Vec::new()));
    };
    let primary = infra::db::get_orm_client_rw().await;
    let turns = ai_chat_turns::list_for_session_with(primary, org_id, session_id).await?;
    let events = match ai_chat_sessions::get_with(primary, org_id, session_id).await? {
        Some(row) => read_committed_events(&row, -1).await?,
        None => Vec::new(),
    };
    Ok((events, turns))
}

/// The `error.code` of a run whose turns ended without a report; `turn_failed` when the turn
/// recorded an error code.
fn no_report_error(result: TurnResult, turn_failed: bool) -> (&'static str, &'static str) {
    match result {
        // o2-ai reported an error (a provider failure) and then completed: not a model choice.
        TurnResult::Persisted if turn_failed => (ERROR_AGENT_ERROR, AGENT_ERROR_REASON),
        TurnResult::Persisted => (ERROR_NO_REPORT, NO_REPORT_REASON),
        TurnResult::Timeout => (ERROR_TIMEOUT, TIMEOUT_REASON),
        TurnResult::Error => (ERROR_AGENT_ERROR, AGENT_ERROR_REASON),
        // A turn stopped on its node while the run was not cancelled ended early too.
        TurnResult::Interrupted | TurnResult::Cancelled => (ERROR_INTERRUPTED, INTERRUPTED_REASON),
        TurnResult::PersistenceFailed => (ERROR_PERSISTENCE_FAILED, PERSISTENCE_FAILED_REASON),
        TurnResult::Deleted => (ERROR_TRANSCRIPT_DELETED, TRANSCRIPT_DELETED_REASON),
    }
}

/// A turn that cannot start after earlier turns ran: `interrupted`, so Resume can reuse them.
pub(crate) fn continuation_start_failure(
    error: &RcaTurnError,
) -> (&'static str, &'static str, String) {
    let code = error.error_code();
    let details = match super::incidents::rca_turn_failure(error).1 {
        Some(details) => format!("start: {code}: {details}"),
        None => format!("start: {code}"),
    };
    (ERROR_INTERRUPTED, INTERRUPTED_REASON, details)
}

/// What the caller of [finalize] proved about the turn's writer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Writer {
    /// Only what the turn end reports.
    Reported,
    /// The turn's node is gone, so an unreadable transcript ends the run now, not when stale.
    Gone,
    /// The sweeper gave up proving the session fenced; a late batch may still commit.
    Unfenced,
}

/// Transcript and counts are absent when session recovery failed.
struct RunEnd {
    org_id: String,
    run: RunRow,
    item: RcaRunItem,
    thread: Option<ThreadStats>,
    transcript: Option<RunTranscript>,
    /// Finished steps a Resume of this run keeps, read from the same transcript.
    reusable_steps: Option<u32>,
    turn_error: Option<String>,
    /// The message of the turn's last error, when the turn ended on this node.
    turn_message: Option<String>,
    /// No batch of the turn can still commit, so the transcript is final.
    settled: bool,
    /// An unsettled end that will never be proven settled: no report is saved from it.
    unfenced: bool,
    usage: RunUsage,
}

impl RunEnd {
    async fn end(mut self, result: TurnResult, turn_id: &str, resume: Option<RcaTurnRun>) -> bool {
        if self.item.state.is_terminal() {
            // Counts only.
            self.write_final_stats().await;
            self.reconcile(Some(self.item.state)).await;
            return false;
        }
        let ended = self.end_live(result, turn_id, resume).await;
        self.reconcile(ended).await;
        ended.is_some()
    }

    async fn end_live(
        &mut self,
        result: TurnResult,
        turn_id: &str,
        resume: Option<RcaTurnRun>,
    ) -> Option<RunState> {
        let transcript = self.transcript.as_ref();
        let deadline_closed = self.run.deadline_closed_at.is_some();
        // Checked first: a batch still in flight may carry a later report or question.
        if !self.settled && self.unfenced {
            log::warn!(
                "[RCA_TURN] turn {turn_id} of run {} could not be fenced; it ends with no report",
                self.run.run_id
            );
            let (code, reason) = no_report_error(result, self.turn_error.is_some());
            return self
                .fail_without_report(code, reason, Some(UNFENCED_DETAILS.to_string()))
                .await;
        }
        // A late batch may still add the report, so the sweeper ends the run once it is fenced.
        if !self.settled {
            log::warn!(
                "[RCA_TURN] turn {turn_id} of run {} may still commit events; ending it later",
                self.run.run_id
            );
            return None;
        }
        // Only an incident run waits; once its deadline closed it never waits again.
        if self.item.subject_type == RunSubjectType::Incident
            && !deadline_closed
            && let Some(question) = transcript.and_then(|t| t.open_question.as_ref())
        {
            if self.run.questions_asked < MAX_QUESTIONS {
                self.wait_for_answer(question).await;
                return None;
            }
            return self.close_deadline_now(question, resume).await;
        }
        if let Some(transcript) = transcript
            && let Some(submit) = transcript.submit.as_ref()
        {
            return self.complete(transcript, submit).await;
        }
        if deadline_closed {
            return self.complete_at_deadline().await;
        }
        if result == TurnResult::Interrupted
            && self.run.continuations == 0
            && self.thread.is_some()
            && let Some(resume) = resume
            && let Some(ended) = self.resume(resume, turn_id).await
        {
            // A continuation ends the run only by failing it.
            return ended.then_some(RunState::Failed);
        }
        if let Some(saved_by) = saved_by(result, self.turn_error.is_some())
            && let Some(transcript) = self.transcript.as_ref()
            && let Some((ledger, eligibility)) = self.ledger_view(transcript)
        {
            let submit = saved_submit(&self.run.subject_id, saved_by, &ledger, &eligibility);
            let provenance = Provenance {
                saved_by: Some(saved_by),
                verdict_source: Some(VerdictSource::Ledger),
            };
            return self.finish(transcript, &submit, provenance).await;
        }
        let (code, reason) = no_report_error(result, self.turn_error.is_some());
        self.fail_without_report(code, reason, self.turn_details(result))
            .await
    }

    async fn reconcile(&self, terminal: Option<RunState>) {
        reconcile_steering(&self.org_id, &self.run, self.transcript.as_ref(), terminal).await;
    }

    async fn wait_for_answer(&self, question: &TranscriptQuestion) {
        let wait_minutes =
            i64::try_from(get_o2_config().incidents.rca_answer_wait_minutes).unwrap_or(i64::MAX);
        let deadline = now_micros().saturating_add(wait_minutes.saturating_mul(60_000_000));
        let mut patch = self.counts();
        let mut summary = patch.summary.take().unwrap_or_default();
        summary.detail = Some(Some(question.need.clone()));
        summary.deadline_at = Some(Some(deadline));
        let patch = RunUpdate {
            state: Some(RunState::WaitingInput),
            input_deadline_at: Some(Some(deadline)),
            pending_question_id: Some(Some(question.question_id.clone())),
            questions_asked_inc: true,
            summary: Some(summary),
            event: Some(IncidentEvent::ai_analysis_needs_input(
                &self.run.run_id,
                &question.question_id,
                &question.need,
                &question.question,
                deadline,
            )),
            ..patch
        };
        match rca_runs::update_run(&self.org_id, &self.run.run_id, patch).await {
            Ok(true) => log::info!(
                "[RCA_TURN] run {} waits for an answer to question {} until {deadline}",
                self.run.run_id,
                question.question_id
            ),
            // Ended meanwhile (a cancel): it keeps its counts.
            Ok(false) => self.write_final_stats().await,
            // The run stays `running` with its turn ended; the sweeper finalizes it again.
            Err(e) => log::warn!(
                "[RCA_TURN] could not pause run {} on its question: {e}",
                self.run.run_id
            ),
        }
    }

    async fn close_deadline_now(
        &self,
        question: &TranscriptQuestion,
        resume: Option<RcaTurnRun>,
    ) -> Option<RunState> {
        self.close_deadline_now_with(question, resume, start_rca_turn, || {
            get_agent_client().is_some()
        })
        .await
    }

    /// [Self::close_deadline_now] with the turn start and the "an agent client exists" check given.
    async fn close_deadline_now_with<S, F>(
        &self,
        question: &TranscriptQuestion,
        resume: Option<RcaTurnRun>,
        mut start: S,
        can_retry: impl Fn() -> bool,
    ) -> Option<RunState>
    where
        S: FnMut(RcaTurnRun, RcaPrompt) -> F,
        F: Future<Output = Result<TurnStarted, RcaTurnError>>,
    {
        let now = now_micros();
        let patch = RunUpdate {
            deadline_closed_at: Some(now),
            ..self.counts()
        };
        match rca_runs::update_run(&self.org_id, &self.run.run_id, patch).await {
            Ok(true) => {}
            Ok(false) => {
                self.write_final_stats().await;
                return None;
            }
            Err(e) => {
                log::warn!(
                    "[RCA_TURN] could not close the answer deadline of run {}: {e}",
                    self.run.run_id
                );
                return None;
            }
        }
        let run = match resume {
            Some(run) => run,
            None => match turn_run_of(&self.run).await {
                Ok(run) => run,
                Err(e) => {
                    log::error!(
                        "[RCA_TURN] run {} cannot start its finalize turn: {e:#}",
                        self.run.run_id
                    );
                    return self.complete_at_deadline().await;
                }
            },
        };
        let prompt = RcaPrompt::Deadline {
            question_id: question.question_id.clone(),
            deadline_us: now,
        };
        let started = self
            .start_continuation(run, |run| start(run, prompt.clone()), can_retry)
            .await;
        match started {
            Ok(Some(started)) => {
                log::info!(
                    "[RCA_TURN] run {} asked a third question; finalize turn {} started",
                    self.run.run_id,
                    started.turn_id
                );
                None
            }
            Ok(None) => {
                self.write_final_stats().await;
                None
            }
            Err(e) => {
                log::error!(
                    "[RCA_TURN] run {} could not start its finalize turn ({}): {e:?}",
                    self.run.run_id,
                    e.error_code()
                );
                self.complete_at_deadline().await
            }
        }
    }

    fn turn_details(&self, result: TurnResult) -> Option<String> {
        let broke = match result {
            TurnResult::Error
            | TurnResult::Timeout
            | TurnResult::Interrupted
            | TurnResult::PersistenceFailed => true,
            TurnResult::Persisted => self.turn_error.is_some(),
            TurnResult::Cancelled | TurnResult::Deleted => false,
        };
        let code = broke.then_some(self.turn_error.as_deref()).flatten()?;
        Some(match self.turn_message.as_deref() {
            Some(message) => format!("turn: {code}: {message}"),
            None => format!("turn: {code}"),
        })
    }

    /// The final stats and summary counts, written with the run's end.
    fn counts(&self) -> RunUpdate {
        let guarded = RunUpdate {
            expected_continuations: Some(self.run.continuations),
            ..Default::default()
        };
        let Some(thread) = self.thread.as_ref() else {
            return guarded;
        };
        RunUpdate {
            stats: Some(RunStats {
                steps: Some(thread.steps),
                tool_calls: Some(thread.tool_calls),
                tokens: serde_json::to_value(&thread.tokens).ok(),
                credits: self.usage.credits,
                model: self.usage.model.clone(),
                ..Default::default()
            }),
            summary: Some(RunSummaryPatch {
                steps: Some(thread.steps),
                tool_calls: Some(thread.tool_calls),
                reusable_steps: self.reusable_steps,
                ..Default::default()
            }),
            ..guarded
        }
    }

    async fn write_final_stats(&self) {
        let Some(transcript) = self.transcript.as_ref() else {
            return;
        };
        let result = if self.run.result.is_none() {
            let authors = self.steer_authors().await;
            record_json(&self.run.run_id, &partial_end(transcript, &authors).record)
        } else {
            None
        };
        let patch = RunUpdate {
            final_stats_only: true,
            result,
            ..self.counts()
        };
        if let Err(e) = rca_runs::update_run(&self.org_id, &self.run.run_id, patch).await {
            log::warn!(
                "[RCA_TURN] could not write the final stats of run {}: {e}",
                self.run.run_id
            );
        }
    }

    async fn steer_authors(&self) -> BTreeMap<String, String> {
        if self.item.subject_type != RunSubjectType::Incident {
            return BTreeMap::new();
        }
        match infra::table::rca_steering::list_for_run(&self.org_id, &self.run.run_id).await {
            Ok(rows) => rows
                .into_iter()
                .map(|row| (row.steer_id, row.author_email))
                .collect(),
            Err(e) => {
                log::warn!(
                    "[RCA_TURN] cannot read the steering of run {}; its record names no \
                     authors: {e}",
                    self.run.run_id
                );
                BTreeMap::new()
            }
        }
    }

    /// "Needs: <need>" of the run's last question, for a run its answer deadline closed.
    fn deadline_detail(&self) -> Option<String> {
        needs_detail(&self.transcript.as_ref()?.questions.last()?.need)
    }

    /// A markdown-only submit keeps its markdown; the ledger fills its verdict, capped at medium.
    async fn complete(&self, transcript: &RunTranscript, submit: &RcaSubmit) -> Option<RunState> {
        if submit.verdict.is_none()
            && let Some((ledger, eligibility)) = self.ledger_view(transcript)
        {
            let filled = RcaSubmit {
                verdict: Some(ledger_verdict(
                    &self.run.subject_id,
                    &ledger,
                    &eligibility,
                    FILLED_PAGE_REASON,
                )),
                ..submit.clone()
            };
            let provenance = Provenance {
                saved_by: None,
                verdict_source: Some(VerdictSource::Ledger),
            };
            return self.finish(transcript, &filled, provenance).await;
        }
        self.finish(transcript, submit, Provenance::default()).await
    }

    /// The folded ledger with at least one hypothesis, judged as the grader will judge it.
    fn ledger_view(
        &self,
        transcript: &RunTranscript,
    ) -> Option<(EvidenceLedger, CauseEligibility)> {
        let (ledger, ..) = build_ledger(&transcript.calls, Some(now_micros()));
        let ledger = ledger.filter(|l| !l.hypotheses.is_empty())?;
        let context = run_check_context(self.run.context_used.as_deref());
        let trust = run_grade_trust(self.run.context_used.as_deref(), &self.org_id);
        let eligibility = eligibility::evaluate(&ledger, &transcript.tool_log, &context, &trust);
        Some((ledger, eligibility))
    }

    async fn finish(
        &self,
        transcript: &RunTranscript,
        submit: &RcaSubmit,
        provenance: Provenance,
    ) -> Option<RunState> {
        let submit = &self.with_report_ref(submit);
        let ended_by = if self.run.deadline_closed_at.is_some() {
            EndedBy::AnswerDeadline
        } else {
            EndedBy::Agent
        };
        let authors = self.steer_authors().await;
        let trust = run_grade_trust(self.run.context_used.as_deref(), &self.org_id);
        let mut end = record_run_end_checked(
            &RunEndInput {
                submit: Some(submit),
                calls: &transcript.calls,
                tool_log: &transcript.tool_log,
                stages_run: &transcript.stages_run,
                ended_by,
                completed: true,
                steer_authors: &authors,
                ended_at_us: now_micros(),
            },
            &trust,
            &RunEndOptions {
                checks: Some(run_check_context(self.run.context_used.as_deref())),
                max_band: provenance.max_band(),
            },
        );
        end.record.saved_by = provenance.saved_by;
        end.record.verdict_source = provenance.verdict_source;
        if ended_by == EndedBy::AnswerDeadline {
            end.record.answer_deadline_need = transcript
                .questions
                .last()
                .and_then(|q| need_text(&q.need))
                .map(str::to_string);
        }
        let report = match provenance.saved_by {
            Some(saved_by) => saved_report(
                self.item.subject_type,
                &self.run.subject_id,
                saved_by,
                &end.record,
            ),
            None => submit.markdown.clone(),
        };
        let record = &end.record;
        let mut patch = RunUpdate {
            outcome: record.outcome.as_ref().map(|o| o.as_str().to_string()),
            confidence: record.grade.as_ref().map(|g| g.band.as_str().to_string()),
            result: record_json(&self.run.run_id, record),
            ..self.counts()
        };
        let detail = match end.summary_detail.clone() {
            Some(_) if ended_by == EndedBy::AnswerDeadline => {
                self.deadline_detail().or(end.summary_detail.clone())
            }
            detail => detail,
        };
        if detail.is_some() || self.run.questions_asked > 0 {
            let summary = patch.summary.get_or_insert_with(RunSummaryPatch::default);
            summary.detail = Some(detail);
        }
        match rca_runs::complete_run(&self.org_id, &self.run.run_id, &report, patch).await {
            Ok(true) => {
                count_run_end(&self.org_id, self.item.trigger, RunState::Completed, "");
                count_record(&self.org_id, self.item.trigger, &end);
                if let Some(saved_by) = provenance.saved_by {
                    RCA_RUNS_SAVED_TOTAL
                        .with_label_values(&[self.org_id.as_str(), saved_by.as_str()])
                        .inc();
                }
                self.report_defects(submit);
                self.observe(RunState::Completed);
                self.deliver(&report, &end).await;
                Some(RunState::Completed)
            }
            // Ended meanwhile (a cancel wins over a report): it keeps its counts.
            Ok(false) => {
                self.write_final_stats().await;
                None
            }
            Err(e) => {
                log::error!(
                    "[RCA_TURN] could not save the report of run {}: {e:#}",
                    self.run.run_id
                );
                self.fail(
                    ERROR_SAVE_FAILED,
                    SAVE_FAILED_REASON,
                    Some(format!("{e:#}")),
                )
                .await
            }
        }
    }

    /// Without a submitted report, complete blocked from the unanswered question and ledger.
    async fn complete_at_deadline(&self) -> Option<RunState> {
        let empty = RunTranscript::default();
        let transcript = self.transcript.as_ref().unwrap_or(&empty);
        let authors = self.steer_authors().await;
        let mut end = record_run_end(&RunEndInput {
            submit: None,
            calls: &transcript.calls,
            tool_log: &transcript.tool_log,
            stages_run: &transcript.stages_run,
            ended_by: EndedBy::AnswerDeadline,
            completed: true,
            steer_authors: &authors,
            ended_at_us: now_micros(),
        });
        end.record.answer_deadline_need = transcript
            .questions
            .last()
            .and_then(|q| need_text(&q.need))
            .map(str::to_string);
        let report = deadline_report(transcript.questions.last(), &end.record);
        let mut patch = RunUpdate {
            outcome: end.record.outcome.as_ref().map(|o| o.as_str().to_string()),
            result: record_json(&self.run.run_id, &end.record),
            ..self.counts()
        };
        if let Some(detail) = self.deadline_detail().or(end.summary_detail.clone()) {
            let summary = patch.summary.get_or_insert_with(RunSummaryPatch::default);
            summary.detail = Some(Some(detail));
        }
        match rca_runs::complete_run(&self.org_id, &self.run.run_id, &report, patch).await {
            Ok(true) => {
                count_run_end(&self.org_id, self.item.trigger, RunState::Completed, "");
                count_record(&self.org_id, self.item.trigger, &end);
                self.observe(RunState::Completed);
                self.deliver(&report, &end).await;
                Some(RunState::Completed)
            }
            Ok(false) => {
                self.write_final_stats().await;
                None
            }
            Err(e) => {
                log::error!(
                    "[RCA_TURN] could not save the deadline report of run {}: {e:#}",
                    self.run.run_id
                );
                self.fail(
                    ERROR_SAVE_FAILED,
                    SAVE_FAILED_REASON,
                    Some(format!("{e:#}")),
                )
                .await
            }
        }
    }

    /// Hand a completed run's report, verdict and grade to the on-call path.
    async fn deliver(&self, report: &str, end: &RunEndResult) {
        let verdict = end.verdict.as_ref();
        let grade = end.record.grade.as_ref();
        match self.item.subject_type {
            RunSubjectType::Incident => {
                rca_service::deliver_incident_result(
                    &self.org_id,
                    &self.run.subject_id,
                    report,
                    verdict,
                    grade,
                )
                .await;
                crate::autoobserve::next_step::on_run_finished(
                    &self.org_id,
                    &self.run.subject_id,
                    &self.run.run_id,
                    verdict,
                )
                .await;
            }
            RunSubjectType::Alert => {
                rca_service::deliver_alert_result(
                    &self.org_id,
                    &self.subjects(),
                    report,
                    verdict,
                    grade,
                    None,
                )
                .await;
            }
        }
    }

    fn with_report_ref(&self, submit: &RcaSubmit) -> RcaSubmit {
        let mut submit = submit.clone();
        if let Some(verdict) = submit.verdict.as_mut()
            && verdict.report_ref.trim().is_empty()
        {
            verdict.report_ref = format!("{}/rca/{}", self.run.subject_id, self.run.run_id);
        }
        submit
    }

    fn report_defects(&self, submit: &RcaSubmit) {
        let defects: Vec<&str> = submit
            .defects
            .iter()
            .map(String::as_str)
            .filter(|defect| *defect != REPORT_REF_FILLED)
            .collect();
        if defects.is_empty() {
            return;
        }
        log::warn!(
            "[RCA_TURN] org {} run {}: the submitted report needed repair: {}",
            self.org_id,
            self.run.run_id,
            defects.join("; ")
        );
        // Text cut to its limit is kept, so it counts as a truncation, not as an invalid call.
        let (cuts, invalid): (Vec<&str>, Vec<&str>) = defects
            .into_iter()
            .partition(|defect| defect.contains(CUT_DEFECT));
        for cut in cuts {
            RCA_LEDGER_TRUNCATED_TOTAL
                .with_label_values(&[self.org_id.as_str(), cut_field(cut).as_str()])
                .inc();
        }
        if !invalid.is_empty() {
            RCA_LEDGER_INVALID_CALL_TOTAL
                .with_label_values(&[self.org_id.as_str(), SUBMIT_REPORT])
                .inc_by(invalid.len() as u64);
        }
    }

    async fn resume(&mut self, run: RcaTurnRun, turn_id: &str) -> Option<bool> {
        self.resume_with(
            run,
            turn_id,
            |run| start_rca_turn(run, RcaPrompt::Continue),
            || get_agent_client().is_some(),
        )
        .await
    }

    /// [Self::resume] with the turn start and the "an agent client exists" check given.
    async fn resume_with<S, F>(
        &mut self,
        run: RcaTurnRun,
        turn_id: &str,
        start: S,
        can_retry: impl Fn() -> bool,
    ) -> Option<bool>
    where
        S: FnMut(RcaTurnRun) -> F,
        F: Future<Output = Result<TurnStarted, RcaTurnError>>,
    {
        let patch = continuation_claim(self.run.continuations, self.counts());
        match rca_runs::update_run(&self.org_id, &self.run.run_id, patch).await {
            Ok(true) => self.run.continuations += 1,
            Ok(false) if self.claimed_elsewhere().await => {
                log::info!(
                    "[RCA_TURN] run {}: another node continues turn {turn_id}",
                    self.run.run_id
                );
                return Some(false);
            }
            Ok(false) => {
                self.write_final_stats().await;
                return Some(false);
            }
            Err(e) => {
                log::warn!(
                    "[RCA_TURN] could not record the continuation of run {}: {e}",
                    self.run.run_id
                );
                return None;
            }
        }
        RCA_RUN_CONTINUATIONS_TOTAL
            .with_label_values(&[self.org_id.as_str()])
            .inc();
        match self.start_continuation(run, start, can_retry).await {
            Ok(Some(started)) => {
                log::info!(
                    "[RCA_TURN] run {} continues turn {turn_id} with turn {}",
                    self.run.run_id,
                    started.turn_id
                );
                Some(false)
            }
            // Ended meanwhile (a cancel): it keeps its state and counts.
            Ok(None) => {
                self.write_final_stats().await;
                Some(false)
            }
            Err(e) => {
                log::error!(
                    "[RCA_TURN] run {} could not start its continuation of turn {turn_id} \
                     ({}): {e:?}",
                    self.run.run_id,
                    e.error_code()
                );
                // Turns ran, so the run stays resumable; the start code goes to the details.
                let (code, reason, details) = continuation_start_failure(&e);
                Some(
                    self.fail_without_report(code, reason, Some(details))
                        .await
                        .is_some(),
                )
            }
        }
    }

    /// Another node's claim moved `continuations` past the value this ending read; that node's
    /// turn owns the run's counts now.
    async fn claimed_elsewhere(&self) -> bool {
        runs_table::get_rw(&self.org_id, &self.run.run_id)
            .await
            .ok()
            .flatten()
            .is_some_and(|row| row.continuations != self.run.continuations)
    }

    async fn start_continuation<S, F>(
        &self,
        run: RcaTurnRun,
        mut start: S,
        can_retry: impl Fn() -> bool,
    ) -> Result<Option<TurnStarted>, RcaTurnError>
    where
        S: FnMut(RcaTurnRun) -> F,
        F: Future<Output = Result<TurnStarted, RcaTurnError>>,
    {
        let run_id = self.run.run_id.as_str();
        let mut waits = CONTINUATION_RETRY_BACKOFF.iter();
        loop {
            let error = match start(run.clone()).await {
                Ok(started) => return Ok(Some(started)),
                // A node without an agent client never gets one; nothing to wait for.
                Err(e @ RcaTurnError::AgentUnavailable(_)) if can_retry() => e,
                Err(e) => return Err(e),
            };
            let Some(wait) = waits.next() else {
                return Err(error);
            };
            log::warn!(
                "[RCA_TURN] run {run_id}: the agent refused its continuation ({error:?}); \
                 retrying in {}s",
                wait.as_secs()
            );
            tokio::time::sleep(*wait).await;
            match runs_table::get_rw(&self.org_id, run_id).await {
                Ok(Some(row)) if runs_table::to_item(&row).state == RunState::Running => {}
                Ok(_) => {
                    log::info!("[RCA_TURN] run {run_id} ended while its continuation waited");
                    return Ok(None);
                }
                // The next start still checks the run; a cancel stops that turn.
                Err(e) => log::warn!(
                    "[RCA_TURN] cannot re-read run {run_id} before its continuation: {e}"
                ),
            }
        }
    }

    /// A run that ends with no submitted report.
    async fn fail_without_report(
        &self,
        code: &str,
        reason: &str,
        details: Option<String>,
    ) -> Option<RunState> {
        let ended = self.fail(code, reason, details).await;
        if ended.is_some() {
            RCA_RUNS_WITHOUT_REPORT_TOTAL
                .with_label_values(&[self.org_id.as_str()])
                .inc();
        }
        ended
    }

    async fn fail(&self, code: &str, reason: &str, details: Option<String>) -> Option<RunState> {
        let end = match self.transcript.as_ref() {
            Some(transcript) => Some(partial_end(transcript, &self.steer_authors().await)),
            None => None,
        };
        let extra = RunUpdate {
            result: end
                .as_ref()
                .and_then(|end| record_json(&self.run.run_id, &end.record)),
            ..self.counts()
        };
        match rca_runs::fail_run_with(
            &self.org_id,
            &self.run.run_id,
            self.item.trigger,
            code,
            reason,
            details,
            extra,
        )
        .await
        {
            Ok(true) => {
                if let Some(end) = end.as_ref() {
                    count_record(&self.org_id, self.item.trigger, end);
                }
                self.observe(RunState::Failed);
                self.release_without_verdict().await;
                Some(RunState::Failed)
            }
            Ok(false) => {
                self.write_final_stats().await;
                None
            }
            Err(e) => {
                log::error!(
                    "[RCA_TURN] could not end run {} as failed: {e}",
                    self.run.run_id
                );
                None
            }
        }
    }

    /// No verdict is coming, so no triage hold waits out its budget for one.
    async fn release_without_verdict(&self) {
        match self.item.subject_type {
            RunSubjectType::Incident => {
                rca_service::no_verdict_for_incident(&self.org_id, &self.run.subject_id).await
            }
            RunSubjectType::Alert => {
                rca_service::no_verdict_for_subjects(&self.org_id, &self.subjects()).await
            }
        }
    }

    /// The pending on-call records an alert run was started for.
    fn subjects(&self) -> Vec<SubjectRef> {
        let Some(raw) = self.run.oncall_subjects.as_deref() else {
            return Vec::new();
        };
        serde_json::from_str::<Vec<SubjectRef>>(raw).unwrap_or_else(|e| {
            log::warn!(
                "[RCA_TURN] run {} has unreadable on-call subjects: {e}",
                self.run.run_id
            );
            Vec::new()
        })
    }

    /// The end histograms of a run this call ended.
    fn observe(&self, state: RunState) {
        observe_end(
            &self.org_id,
            state,
            self.run.started_at,
            self.thread.as_ref(),
        );
        observe_first_hypothesis(&self.org_id, self.run.started_at, self.transcript.as_ref());
    }
}

/// Where a completed run's report and verdict came from.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Provenance {
    saved_by: Option<SavedBy>,
    verdict_source: Option<VerdictSource>,
}

impl Provenance {
    /// A verdict the server built from the ledger is never above medium.
    fn max_band(&self) -> Option<Confidence> {
        (self.verdict_source == Some(VerdictSource::Ledger)).then_some(Confidence::Medium)
    }
}

pub(crate) fn observe_end(
    org_id: &str,
    state: RunState,
    started_at_us: i64,
    thread: Option<&ThreadStats>,
) {
    let seconds = now_micros().saturating_sub(started_at_us).max(0) as f64 / 1_000_000.0;
    RCA_RUN_DURATION_SECONDS
        .with_label_values(&[org_id, state.as_str()])
        .observe(seconds);
    if let Some(thread) = thread {
        observe_counts(org_id, thread);
    }
}

fn observe_first_hypothesis(org_id: &str, started_at_us: i64, transcript: Option<&RunTranscript>) {
    if let Some(seconds) = transcript.and_then(|t| first_hypothesis_seconds(t, started_at_us)) {
        RCA_FIRST_HYPOTHESIS_SECONDS
            .with_label_values(&[org_id])
            .observe(seconds);
    }
}

/// A resumed run's session holds the source run's calls, which predate this run's start.
fn first_hypothesis_seconds(transcript: &RunTranscript, started_at_us: i64) -> Option<f64> {
    let call = transcript
        .calls
        .iter()
        .find(|call| call.tool == LedgerTool::Hypothesis && call.at_us >= started_at_us)?;
    Some((call.at_us - started_at_us) as f64 / 1_000_000.0)
}

fn observe_counts(org_id: &str, thread: &ThreadStats) {
    RCA_RUN_STEPS
        .with_label_values(&[org_id])
        .observe(f64::from(thread.steps));
    RCA_RUN_TOOL_CALLS
        .with_label_values(&[org_id])
        .observe(f64::from(thread.tool_calls));
}

fn run_grade_trust(context_used: Option<&str>, org_id: &str) -> GradeTrust {
    let current = super::rca_capabilities::rca_capabilities(org_id);
    let context = runs_table::decode::<Value>(context_used);
    let used = context
        .as_ref()
        .and_then(|context| context.get("capabilities"));
    GradeTrust {
        super_cluster: used
            .and_then(|value| value.get("super_cluster"))
            .and_then(Value::as_bool)
            .unwrap_or(current.super_cluster),
        serving_region: used
            .and_then(|value| value.get("serving_region"))
            .and_then(Value::as_str)
            .map(str::to_string),
    }
}

fn run_check_context(context_used: Option<&str>) -> CheckContext {
    CheckContext::from_context_used(runs_table::decode::<Value>(context_used).as_ref())
}

/// A timed-out turn, or one that ended cleanly with no submit, can be saved from its ledger.
fn saved_by(result: TurnResult, turn_failed: bool) -> Option<SavedBy> {
    match result {
        TurnResult::Timeout => Some(SavedBy::TurnTimeout),
        TurnResult::Persisted if !turn_failed => Some(SavedBy::NoSubmit),
        _ => None,
    }
}

fn partial_end(
    transcript: &RunTranscript,
    steer_authors: &BTreeMap<String, String>,
) -> RunEndResult {
    record_run_end(&RunEndInput {
        submit: None,
        calls: &transcript.calls,
        tool_log: &transcript.tool_log,
        stages_run: &transcript.stages_run,
        ended_by: EndedBy::Agent,
        completed: false,
        steer_authors,
        ended_at_us: now_micros(),
    })
}

fn deadline_report(question: Option<&TranscriptQuestion>, record: &RcaRunRecord) -> String {
    let mut report = String::from(
        "## Blocked: no answer by the deadline\n\nThe analysis asked the responders a question \
         and stopped when no answer came in time. It names no cause.\n",
    );
    if let Some(question) = question {
        report.push_str(&format!("\n**Question:** {}\n", question.question));
        if !question.need.is_empty() {
            report.push_str(&format!("\n**Needed:** {}\n", question.need));
        }
    }
    push_hypotheses(&mut report, "Hypotheses", &record.ledger.hypotheses);
    push_blind_spots(&mut report, &record.blind_spots);
    report
}

/// The verdict a ledger supports: only causes that survived their disproof checks are named,
/// and of contributing causes only the earliest, which is the one the grader scores.
fn ledger_verdict(
    report_ref: &str,
    ledger: &EvidenceLedger,
    eligibility: &CauseEligibility,
    page_reason: &str,
) -> SubmittedVerdict {
    let roots = statements(ledger, &eligibility.eligible_roots);
    let contributing = statements(ledger, &eligibility.eligible_contributing);
    let (cause, outcome) = match (roots.len(), contributing.first()) {
        (0, None) => (UNKNOWN_CAUSE.to_string(), RcaOutcome::Inconclusive),
        (0, Some(first)) => (first.to_string(), RcaOutcome::ContributingFactor),
        (1, _) => (roots.join("; "), RcaOutcome::RootCauseIdentified),
        _ => (roots.join("; "), RcaOutcome::MultipleRootCauses),
    };
    SubmittedVerdict {
        probable_cause: cause.chars().take(MAX_CAUSE_CHARS).collect(),
        claimed_confidence: Confidence::Medium,
        claimed_outcome: outcome,
        suspect_change: None,
        impacted_services: Vec::new(),
        impact: None,
        page_recommendation: PageRecommendation {
            action: PageAction::Page,
            severity_suggestion: None,
            reason: page_reason.to_string(),
        },
        proposed_actions: Vec::new(),
        report_ref: report_ref.to_string(),
        next_step: None,
        advice_cause_ids: Vec::new(),
    }
}

fn statements<'a>(ledger: &'a EvidenceLedger, ids: &[String]) -> Vec<&'a str> {
    ids.iter()
        .filter_map(|id| ledger.hypotheses.iter().find(|h| h.id == *id))
        .map(|h| h.statement.as_str())
        .collect()
}

/// The verdict of a run that ended without a submit; its report is written once it is graded.
fn saved_submit(
    subject_id: &str,
    saved_by: SavedBy,
    ledger: &EvidenceLedger,
    eligibility: &CauseEligibility,
) -> RcaSubmit {
    let page_reason = match saved_by {
        SavedBy::TurnTimeout => {
            "The analysis hit its time limit before it submitted a report; a responder should \
             review the saved findings."
        }
        SavedBy::NoSubmit => {
            "The analysis ended without submitting a report; a responder should review the \
             saved findings."
        }
    };
    RcaSubmit {
        markdown: String::new(),
        verdict: Some(ledger_verdict(subject_id, ledger, eligibility, page_reason)),
        timeline: Vec::new(),
        defects: Vec::new(),
    }
}

/// The report of a saved run, from its graded record: each cause with its own band and only
/// its verified citations.
fn saved_report(
    subject_type: RunSubjectType,
    subject_id: &str,
    saved_by: SavedBy,
    record: &RcaRunRecord,
) -> String {
    let (heading, provenance) = match saved_by {
        SavedBy::TurnTimeout => (
            "Saved at the time limit",
            "The analysis hit its time limit before it submitted a report.",
        ),
        SavedBy::NoSubmit => (
            "Saved without a submitted report",
            "The analysis ended without submitting a report.",
        ),
    };
    let subject = match subject_type {
        RunSubjectType::Incident => "incident",
        RunSubjectType::Alert => "alert",
    };
    let mut report = format!(
        "# Analysis of {subject} {subject_id}\n\n## {heading}\n\n{provenance} This report lists \
         the hypotheses it recorded; its confidence is at most medium.\n"
    );
    report.push_str("\n### Supported causes\n\n");
    let graded = graded_causes(record);
    if graded.is_empty() {
        report.push_str("None: the cause is unknown.\n");
    }
    let tentative_run = record.outcome == Some(RcaOutcome::Inconclusive);
    for (h, band) in &graded {
        let grade = if *band == Confidence::Low || tentative_run {
            format!("tentative: {} confidence", band.as_str())
        } else {
            format!("{} confidence", band.as_str())
        };
        report.push_str(&format!(
            "- **{}** ({}, {grade})",
            h.statement,
            status_text(h)
        ));
        let cited = verified_ids(record, &h.id);
        if !cited.is_empty() {
            report.push_str(&format!(" · evidence {}", cited.join(", ")));
        }
        report.push('\n');
    }
    let mut failed: Vec<&DisproofNote> = Vec::new();
    for note in record.grade.iter().flat_map(|g| &g.disproof) {
        if note.fails() && !failed.iter().any(|f| f.hypothesis_id == note.hypothesis_id) {
            failed.push(note);
        }
    }
    if !failed.is_empty() {
        report.push_str("\n### Ruled out by a disproof check\n\n");
        for note in &failed {
            let statement = record
                .ledger
                .hypotheses
                .iter()
                .find(|h| h.id == note.hypothesis_id)
                .map_or(note.statement.as_str(), |h| h.statement.as_str());
            report.push_str(&format!(
                "- **{statement}**: ruled out by the {} check\n",
                check_label(note.check)
            ));
        }
    }
    let unconfirmed: Vec<Hypothesis> = record
        .ledger
        .hypotheses
        .iter()
        .filter(|h| {
            !graded.iter().any(|(g, _)| g.id == h.id)
                && !failed.iter().any(|n| n.hypothesis_id == h.id)
        })
        .cloned()
        .collect();
    push_hypotheses(&mut report, "Not confirmed", &unconfirmed);
    push_blind_spots(&mut report, &record.blind_spots);
    report
}

/// The causes the grade scored, each with its own band; empty when none survived its checks.
fn graded_causes(record: &RcaRunRecord) -> Vec<(&Hypothesis, Confidence)> {
    let Some(grade) = record.grade.as_ref() else {
        return Vec::new();
    };
    let find = |id: &str| record.ledger.hypotheses.iter().find(|h| h.id == id);
    let failed = |id: &str| {
        grade
            .disproof
            .iter()
            .any(|n| n.fails() && n.hypothesis_id == id)
    };
    if !grade.causes.is_empty() {
        return grade
            .causes
            .iter()
            .filter_map(|c| Some((find(&c.hypothesis_id)?, min_band(grade.band, c.graded))))
            .collect();
    }
    grade
        .subject_id
        .as_deref()
        .and_then(find)
        .filter(|h| {
            matches!(
                h.status,
                HypothesisStatus::RootCause | HypothesisStatus::Contributing
            ) && !failed(&h.id)
        })
        .map(|h| vec![(h, grade.band)])
        .unwrap_or_default()
}

/// The hypothesis' evidence ids that verified, in evidence-entry order.
fn verified_ids<'a>(record: &'a RcaRunRecord, hypothesis_id: &str) -> Vec<&'a str> {
    let mut ids: Vec<&str> = Vec::new();
    for c in record
        .evidence
        .iter()
        .flat_map(|e| &e.citations)
        .filter(|c| c.hypothesis_id == hypothesis_id)
    {
        if !ids.contains(&c.evidence_id.as_str()) {
            ids.push(c.evidence_id.as_str());
        }
    }
    ids
}

fn status_text(h: &Hypothesis) -> String {
    h.status.as_str().replace('_', " ")
}

fn push_hypotheses(report: &mut String, heading: &str, hypotheses: &[Hypothesis]) {
    if hypotheses.is_empty() {
        return;
    }
    report.push_str(&format!("\n### {heading}\n\n"));
    for h in hypotheses {
        report.push_str(&format!("- **{}** ({})", h.statement, status_text(h)));
        if !h.reason.is_empty() {
            report.push_str(&format!(": {}", h.reason));
        }
        report.push('\n');
    }
}

fn push_blind_spots(report: &mut String, blind_spots: &[BlindSpot]) {
    if blind_spots.is_empty() {
        return;
    }
    report.push_str("\n### Not checked\n\n");
    for spot in blind_spots {
        report.push_str(&format!("- **{}**: {}\n", spot.title, spot.why));
    }
}

/// `rca_runs.result`; `None` (logged) when the record does not serialize.
fn record_json(run_id: &str, record: &RcaRunRecord) -> Option<Value> {
    match serde_json::to_value(record) {
        Ok(value) => Some(value),
        Err(e) => {
            log::error!("[RCA_TURN] cannot serialize the record of run {run_id}: {e}");
            None
        }
    }
}

/// The truncation label of a report cut defect: its field path without entry indexes.
fn cut_field(defect: &str) -> String {
    let field = defect.split(CUT_DEFECT).next().unwrap_or_default();
    let mut label = String::with_capacity(field.len());
    let mut in_index = false;
    for c in field.chars() {
        match c {
            '[' => in_index = true,
            ']' => in_index = false,
            c if !in_index => label.push(c),
            _ => {}
        }
    }
    label
}

/// The verdict and ledger counts of a run whose end this finalizer wrote, once per run.
fn count_record(org_id: &str, trigger: RunTrigger, end: &RunEndResult) {
    let record = &end.record;
    if let Some(outcome) = record.outcome.as_ref() {
        RCA_OUTCOME_TOTAL
            .with_label_values(&[org_id, outcome.as_str(), trigger.as_str()])
            .inc();
        if let Some(claimed) = record.claimed_outcome.as_ref() {
            RCA_OUTCOME_CLAIM_TOTAL
                .with_label_values(&[org_id, claimed.as_str(), outcome.as_str()])
                .inc();
        }
    }
    if let Some(grade) = record.grade.as_ref() {
        RCA_CONFIDENCE_GRADE_TOTAL
            .with_label_values(&[org_id, grade.claimed.as_str(), grade.graded.as_str()])
            .inc();
    }
    if end.counts.left_testing > 0 {
        RCA_HYPOTHESIS_LEFT_TESTING_TOTAL
            .with_label_values(&[org_id])
            .inc_by(u64::from(end.counts.left_testing));
    }
    for &(field, count) in &end.counts.truncated {
        RCA_LEDGER_TRUNCATED_TOTAL
            .with_label_values(&[org_id, field])
            .inc_by(u64::from(count));
    }
    for (tool, count) in &end.counts.invalid_calls {
        RCA_LEDGER_INVALID_CALL_TOTAL
            .with_label_values(&[org_id, tool.as_str()])
            .inc_by(u64::from(*count));
    }
    if end.timeline_unverified > 0 {
        RCA_TIMELINE_UNVERIFIED_TOTAL
            .with_label_values(&[org_id])
            .inc_by(u64::from(end.timeline_unverified));
    }
    if record.leading_history.len() > 1 {
        RCA_VERDICT_REVISED_TOTAL.with_label_values(&[org_id]).inc();
    }
    for citation in &record.unverified {
        RCA_UNVERIFIED_CITATIONS_TOTAL
            .with_label_values(&[org_id, citation.reason.as_str()])
            .inc();
    }
}

/// Token counts of `step-finish` parts, as `stats.tokens` stores them.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
struct Tokens {
    input: u64,
    output: u64,
    reasoning: u64,
    cache_read: u64,
}

impl Tokens {
    fn of(part: &Map<String, Value>) -> Option<Self> {
        let tokens = part.get("tokens")?;
        let count = |v: Option<&Value>| v.and_then(Value::as_u64).unwrap_or(0);
        Some(Self {
            input: count(tokens.get("input")),
            output: count(tokens.get("output")),
            reasoning: count(tokens.get("reasoning")),
            cache_read: count(tokens.get("cache").and_then(|c| c.get("read"))),
        })
    }

    fn plus(self, other: Self) -> Self {
        Self {
            input: self.input + other.input,
            output: self.output + other.output,
            reasoning: self.reasoning + other.reasoning,
            cache_read: self.cache_read + other.cache_read,
        }
    }
}

/// What a session's model calls cost, as the agent reported them, and the model that made them.
#[derive(Debug, Default, PartialEq)]
struct RunUsage {
    credits: Option<f64>,
    model: Option<String>,
}

impl RunUsage {
    fn of(events: &[DurableEvent]) -> Self {
        // A part is updated many times; its last update holds the step's cost.
        let mut costs: HashMap<String, Option<f64>> = HashMap::new();
        let mut model = None;
        for event in events {
            for part in event_parts(event) {
                if part.get("type").and_then(Value::as_str) == Some("step-finish")
                    && let Some(id) = part.get("id").and_then(Value::as_str)
                {
                    costs.insert(id.to_string(), part.get("cost").and_then(Value::as_f64));
                }
            }
            if event.event_type.starts_with("message.updated") {
                let info = &event.data["info"];
                let text = |k: &str| info[k].as_str().filter(|v| !v.is_empty());
                if text("role") == Some("assistant")
                    && let Some(id) = text("modelID")
                {
                    model = Some(match text("providerID") {
                        Some(provider) => format!("{provider}/{id}"),
                        None => id.to_string(),
                    });
                }
            }
        }
        let priced = !costs.is_empty() && costs.values().all(Option::is_some);
        Self {
            credits: priced.then(|| costs.values().flatten().sum()),
            model,
        }
    }
}

/// What one committed batch adds, keyed by part id: parts are updated many times.
#[derive(Default)]
struct Progress {
    parts: Vec<(String, ThreadPart)>,
    tokens: Vec<(String, Tokens)>,
    /// The message of each part id a 2.x record carries.
    recorded_in: HashMap<String, String>,
}

impl Progress {
    fn of(events: &[DurableEvent]) -> Self {
        let mut progress = Self::default();
        for event in events {
            let message = record_message(event).and_then(|m| m.get("id")?.as_str());
            for part in event_parts(event) {
                progress.add(&part, message);
            }
        }
        progress
    }

    fn add(&mut self, part: &Map<String, Value>, message: Option<&str>) {
        let Some(id) = part.get("id").and_then(Value::as_str) else {
            return;
        };
        if let Some(message) = message {
            self.recorded_in.insert(id.to_string(), message.to_string());
        }
        if part.get("type").and_then(Value::as_str) == Some("step-finish") {
            if let Some(tokens) = Tokens::of(part) {
                self.tokens.push((id.to_string(), tokens));
            }
            return;
        }
        if let Some(call) = ToolPart::of(part) {
            let kind = call.kind();
            if kind != ThreadPart::Hidden {
                self.parts.push((id.to_string(), kind));
            }
        }
    }

    fn is_empty(&self) -> bool {
        self.parts.is_empty() && self.tokens.is_empty()
    }
}

/// The run's counts as its committed events show them, on top of what earlier turns stored.
#[derive(Default)]
struct Tally {
    base_steps: u32,
    base_tool_calls: u32,
    base_tokens: Tokens,
    steps: HashSet<String>,
    latest_step: Option<String>,
    /// Rows came before any step: the implicit "Investigation" step.
    implicit_step: bool,
    tool_calls: HashSet<String>,
    tokens: HashMap<String, Tokens>,
    stage: Option<&'static str>,
    /// Messages committed before the turn: o2-ai re-records a changed one whole, already counted.
    held: HashSet<String>,
}

impl Tally {
    /// A continuation counts on from the stats the run already has.
    fn resumed(run: &RunRow) -> Self {
        let stats: RunStats = runs_table::decode(run.stats.as_deref()).unwrap_or_default();
        Self {
            base_steps: stats.steps.unwrap_or(0),
            base_tool_calls: stats.tool_calls.unwrap_or(0),
            base_tokens: stats
                .tokens
                .as_ref()
                .and_then(|v| Tokens::deserialize(v).ok())
                .unwrap_or_default(),
            stage: run.stage.as_deref().and_then(protocol_stage),
            ..Default::default()
        }
    }

    fn step_count(&self) -> usize {
        self.base_steps as usize + self.steps.len() + usize::from(self.implicit_step)
    }

    /// Adds a batch; returns whether any count changed and whether the stage changed.
    fn apply(&mut self, progress: Progress) -> (bool, bool) {
        let (mut changed, mut stage_changed) = (false, false);
        // A held message's parts are dropped whole; the finalizer's recount restores any it gained.
        let held = |id: &str| {
            progress
                .recorded_in
                .get(id)
                .is_some_and(|message| self.held.contains(message))
        };
        let parts: Vec<_> = progress
            .parts
            .into_iter()
            .filter(|(id, _)| !held(id))
            .collect();
        let tokens: Vec<_> = progress
            .tokens
            .into_iter()
            .filter(|(id, _)| !held(id))
            .collect();
        for (id, kind) in parts {
            match kind {
                ThreadPart::Step(stage) => {
                    let latest = if self.steps.insert(id.clone()) {
                        self.latest_step = Some(id);
                        changed = true;
                        true
                    } else {
                        self.latest_step.as_ref() == Some(&id)
                    };
                    // The stage is the one of the last `record_step`.
                    if latest
                        && let Some(stage) = stage
                        && self.stage != Some(stage)
                    {
                        self.stage = Some(stage);
                        stage_changed = true;
                    }
                }
                // A rejected `record_step` opens no step, even if an earlier update did.
                ThreadPart::FailedStep => {
                    if self.steps.remove(&id) {
                        changed = true;
                        if self.latest_step.as_ref() == Some(&id) {
                            self.latest_step = None;
                        }
                    }
                }
                ThreadPart::Row => {
                    if kind.opens_step(self.step_count()) {
                        self.implicit_step = true;
                        changed = true;
                    }
                    changed |= self.tool_calls.insert(id);
                }
                ThreadPart::Hidden => {}
            }
        }
        for (id, tokens) in tokens {
            changed |= self.tokens.insert(id, tokens) != Some(tokens);
        }
        (changed, stage_changed)
    }

    fn patch(&self) -> RunUpdate {
        let steps = self.step_count() as u32;
        let tool_calls = self.base_tool_calls + self.tool_calls.len() as u32;
        let tokens = self
            .tokens
            .values()
            .fold(self.base_tokens, |sum, t| sum.plus(*t));
        RunUpdate {
            stage: self.stage.map(str::to_string),
            stage_index: self.stage.and_then(stage_index),
            stats: Some(RunStats {
                steps: Some(steps),
                tool_calls: Some(tool_calls),
                tokens: serde_json::to_value(tokens).ok(),
                ..Default::default()
            }),
            summary: Some(RunSummaryPatch {
                steps: Some(steps),
                tool_calls: Some(tool_calls),
                ..Default::default()
            }),
            ..Default::default()
        }
    }
}

pub fn observer(org_id: String, run_id: String, session_id: String, held_seq: i64) -> OnCommit {
    let (tx, rx) = mpsc::unbounded_channel();
    tokio::spawn(watch_progress(org_id, run_id, session_id, held_seq, rx));
    Arc::new(move |events: &[DurableEvent]| {
        let progress = Progress::of(events);
        if !progress.is_empty() {
            // A closed task stopped writing on purpose.
            let _ = tx.send(progress);
        }
    })
}

async fn watch_progress(
    org_id: String,
    run_id: String,
    session_id: String,
    held_seq: i64,
    rx: mpsc::UnboundedReceiver<Progress>,
) {
    let mut tally = match runs_table::get_rw(&org_id, &run_id).await {
        Ok(Some(run)) => Tally::resumed(&run),
        Ok(None) => return,
        Err(e) => {
            log::warn!("[RCA_TURN] cannot read run {run_id} for its progress: {e}");
            Tally::default()
        }
    };
    if held_seq >= 0 {
        match read_session(&org_id, Some(&session_id)).await {
            Ok((events, _)) => tally.held = held_messages(&events, held_seq),
            Err(e) => {
                log::warn!("[RCA_TURN] cannot read session {session_id} of run {run_id}: {e}")
            }
        }
    }
    let refused = write_progress(tally, rx, &run_id, |patch| {
        rca_runs::update_run(&org_id, &run_id, patch)
    })
    .await;
    if refused {
        stop_turn(&org_id, &session_id).await;
    }
}

/// The messages of the events up to `seq`.
fn held_messages(events: &[DurableEvent], seq: i64) -> HashSet<String> {
    let end = events.partition_point(|event| event.seq <= seq);
    Folded::fold(&events[..end]).infos.keys().cloned().collect()
}

/// The loop of [watch_progress]; `write` is the run's progress write.
async fn write_progress<W, F>(
    mut tally: Tally,
    mut rx: mpsc::UnboundedReceiver<Progress>,
    run_id: &str,
    mut write: W,
) -> bool
where
    W: FnMut(RunUpdate) -> F,
    F: Future<Output = anyhow::Result<bool>>,
{
    let mut last_write = Instant::now();
    let mut dirty = false;
    loop {
        let due = last_write + PROGRESS_INTERVAL;
        let stage_changed = tokio::select! {
            progress = rx.recv() => {
                // The turn ended; the finalizer writes the final counts.
                let Some(progress) = progress else { return false };
                let (changed, stage_changed) = tally.apply(progress);
                dirty |= changed || stage_changed;
                stage_changed
            }
            () = tokio::time::sleep_until(due), if dirty => false,
        };
        if !dirty || !(stage_changed || Instant::now() >= due) {
            continue;
        }
        match write(tally.patch()).await {
            Ok(true) => dirty = false,
            Ok(false) => return true,
            // Still dirty: the next write is due one interval later, with or without progress.
            Err(e) => log::warn!("[RCA_TURN] could not write the progress of run {run_id}: {e}"),
        }
        last_write = Instant::now();
    }
}

/// Cancel atomically, then stop the session even if an answer resumed it after the pre-read.
pub async fn cancel_rca_run(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
) -> anyhow::Result<Option<String>> {
    // The primary: a cancel right after a start must see that run.
    let Some(incident) = infra::table::alert_incidents::get_rw(org_id, incident_id).await? else {
        return Ok(None);
    };
    let Some(run_id) = incident.rca_run_id else {
        return Ok(None);
    };
    let Some(run) = runs_table::get_rw(org_id, &run_id).await? else {
        return Ok(None);
    };
    cancel_loaded_run(org_id, incident_id, user_id, run, stop_turn).await
}

async fn cancel_loaded_run<S>(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
    run: RunRow,
    stop: S,
) -> anyhow::Result<Option<String>>
where
    S: AsyncFn(&str, &str),
{
    let run_id = run.run_id.clone();
    let item = runs_table::to_item(&run);
    if !item.state.is_live() {
        return Ok(None);
    }

    let cancel = RunUpdate {
        state: Some(RunState::Cancelled),
        cancelled_by: Some(user_id.to_string()),
        event: Some(IncidentEvent::ai_analysis_cancelled(Some(
            user_id.to_string(),
        ))),
        // A paused run's need and answer deadline no longer apply.
        summary: Some(RunSummaryPatch {
            detail: Some(None),
            deadline_at: Some(None),
            ..Default::default()
        }),
        ..Default::default()
    };
    if !rca_runs::update_run(org_id, &run_id, cancel).await? {
        return Ok(None);
    }
    count_run_end(org_id, item.trigger, RunState::Cancelled, "");
    let progress = runs_table::decode::<RunStats>(run.stats.as_deref()).map(|stats| ThreadStats {
        steps: stats.steps.unwrap_or(0),
        tool_calls: stats.tool_calls.unwrap_or(0),
        ..Default::default()
    });
    observe_end(
        org_id,
        RunState::Cancelled,
        run.started_at,
        progress.as_ref(),
    );

    // An answer may have resumed the session since the pre-read.
    if let Some(session_id) = run.session_id.as_deref() {
        stop(org_id, session_id).await;
    }
    // What the transcript shows read stays read; every other row is not read.
    let transcript = match read_session(org_id, run.session_id.as_deref()).await {
        Ok((events, _)) => Some(decode_run_with(&events, &run_tool_classes(&run).await)),
        Err(e) => {
            log::warn!("[RCA_TURN] cannot read the transcript of cancelled run {run_id}: {e:#}");
            None
        }
    };
    observe_first_hypothesis(org_id, run.started_at, transcript.as_ref());
    reconcile_steering(org_id, &run, transcript.as_ref(), Some(RunState::Cancelled)).await;
    // No verdict is coming, so nothing may go on holding a page for one.
    rca_service::skip_analysis_for_incident(org_id, incident_id).await;
    log::info!("[RCA_TURN] cancelled run {run_id} of incident {incident_id}");
    Ok(Some(run_id))
}

pub async fn turn_run_of(run: &RunRow) -> anyhow::Result<RcaTurnRun> {
    let item = runs_table::to_item(run);
    if item.subject_type != RunSubjectType::Incident {
        anyhow::bail!("run {} is not an incident run", run.run_id);
    }
    let Some(session_id) = run.session_id.clone() else {
        anyhow::bail!("run {} has no session", run.run_id);
    };
    let incident_id = run.subject_id.clone();
    // "Build on previous" extends the newest completed report, as at the start.
    let previous = if item.mode == RunMode::BuildOnPrevious {
        rca_runs::newest_completed_report(&run.org_id, &incident_id)
            .await
            .unwrap_or_else(|e| {
                log::warn!("[RCA_TURN] could not read the previous report of {incident_id}: {e}");
                None
            })
    } else {
        None
    };
    // A later turn's session already holds the bundle its first turn read.
    let context =
        rca_service::build_incident_context(&run.org_id, &incident_id, previous, None).await;
    Ok(RcaTurnRun {
        org_id: run.org_id.clone(),
        run_id: run.run_id.clone(),
        subject: RunSubject::Incident(incident_id),
        trigger: item.trigger,
        mode: item.mode,
        context: rca_service::rca_context_json(&context),
        session_id: Some(session_id),
        reuse_key: None,
    })
}

/// Start the next turn of a paused incident run with `prompt`.
pub(crate) async fn start_resumed_turn(
    run: &RunRow,
    prompt: RcaPrompt,
) -> Result<TurnStarted, RcaTurnError> {
    let turn_run = turn_run_of(run)
        .await
        .map_err(|e| RcaTurnError::Other(format!("{e:#}")))?;
    start_rca_turn(turn_run, prompt).await
}

/// `context` blocks history that the run's recorded first context did not block.
pub(crate) fn history_newly_blocked(context: &Value, recorded: Option<&Value>) -> bool {
    blocks_history(context) && !recorded.is_some_and(blocks_history)
}

/// [history_newly_blocked] against `run_id`'s record; an unreadable record allowed history.
pub(crate) async fn history_newly_blocked_since(
    org_id: &str,
    run_id: &str,
    context: &Value,
) -> bool {
    let recorded = match runs_table::get_rw(org_id, run_id).await {
        Ok(Some(row)) => runs_table::decode::<Value>(row.context_used.as_deref()),
        _ => None,
    };
    history_newly_blocked(context, recorded.as_ref())
}

pub(crate) fn count_question_end(org_id: &str, result: &str, run: &RunRow) {
    RCA_QUESTIONS_TOTAL
        .with_label_values(&[org_id, result])
        .inc();
    let Some(deadline) = run.input_deadline_at else {
        return;
    };
    let wait_us = i64::try_from(get_o2_config().incidents.rca_answer_wait_minutes)
        .unwrap_or(i64::MAX)
        .saturating_mul(60_000_000);
    let waited_us = now_micros().saturating_sub(deadline.saturating_sub(wait_us));
    RCA_ANSWER_WAIT_SECONDS
        .with_label_values(&[org_id])
        .observe(waited_us.max(0) as f64 / 1_000_000.0);
}

/// Ask o2-ai to end the run's turn; a failure only leaves the turn to its deadline.
async fn stop_turn(org_id: &str, session_id: &str) {
    let caller = match crate::organization::get_sre_agent_credentials(org_id).await {
        Ok((email, token)) => {
            let auth = crate::auth::build_basic_auth_header(&email, &token);
            AiCaller::system(org_id, email, auth)
        }
        Err(e) => {
            // o2-ai still accepts the internal secret the client attaches.
            log::warn!(
                "[RCA_TURN] no SysRcaAgent credentials to cancel {org_id}/{session_id}: {e}"
            );
            AiCaller::system(org_id, "", "")
        }
    };
    match cancel_chat_turn(org_id, session_id, &caller).await {
        Ok(outcome) => log::info!(
            "[RCA_TURN] cancel of {org_id}/{session_id}: cancelled={}, active={}",
            outcome.cancelled,
            outcome.active
        ),
        Err(e) => {
            log::warn!("[RCA_TURN] could not cancel the turn of {org_id}/{session_id}: {e:?}")
        }
    }
}

pub async fn sweep_rca_runs() -> anyhow::Result<usize> {
    let timeout = get_o2_config().incidents.rca_timeout_secs;
    let now = now_micros();
    let mut swept_runs = futures::stream::iter(runs_table::list_running(SWEEP_BATCH).await?)
        .map(|run| {
            let run_id = run.run_id.clone();
            async move { (run_id, sweep_run(run, now, timeout).await) }
        })
        .buffer_unordered(SWEEP_CONCURRENCY);
    let mut ended = 0;
    while let Some((run_id, swept)) = swept_runs.next().await {
        match swept {
            Ok(true) => ended += 1,
            Ok(false) => {}
            Err(e) => log::warn!("[RCA_TURN] could not sweep run {run_id}: {e:#}"),
        }
    }
    for run in runs_table::list_waiting_past_deadline(now, SWEEP_BATCH).await? {
        let run_id = run.run_id.clone();
        match close_deadline(run).await {
            Ok(true) => ended += 1,
            Ok(false) => {}
            Err(e) => log::warn!("[RCA_TURN] could not close the deadline of run {run_id}: {e:#}"),
        }
    }
    Ok(ended)
}

async fn close_deadline(run: RunRow) -> anyhow::Result<bool> {
    close_deadline_with(run, |run, prompt| async move {
        start_resumed_turn(&run, prompt).await
    })
    .await
}

/// [close_deadline] with the finalize turn's start given.
async fn close_deadline_with<S, F>(run: RunRow, start: S) -> anyhow::Result<bool>
where
    S: FnOnce(RunRow, RcaPrompt) -> F,
    F: Future<Output = Result<TurnStarted, RcaTurnError>>,
{
    let Some(deadline) = run.input_deadline_at else {
        return Ok(false);
    };
    if !runs_table::close_deadline(&run.org_id, &run.run_id, deadline).await? {
        return Ok(false);
    }
    count_question_end(&run.org_id, QUESTION_DEADLINE, &run);
    let prompt = RcaPrompt::Deadline {
        question_id: run.pending_question_id.clone().unwrap_or_default(),
        deadline_us: deadline,
    };
    let (org_id, run_id) = (run.org_id.clone(), run.run_id.clone());
    let started = start(run, prompt)
        .await
        .map_err(|e| format!("{} ({e:?})", e.error_code()));
    match started {
        Ok(started) => {
            log::info!(
                "[RCA_TURN] run {run_id} passed its answer deadline; finalize turn {} started",
                started.turn_id
            );
            Ok(false)
        }
        Err(e) => {
            log::error!(
                "[RCA_TURN] run {run_id} could not start its finalize turn: {e}; it ends at the \
                 deadline"
            );
            Ok(end_at_deadline(&org_id, &run_id).await)
        }
    }
}

/// A run whose finalize turn never started completes `blocked` from its transcript.
async fn end_at_deadline(org_id: &str, run_id: &str) -> bool {
    let run = match runs_table::get_rw(org_id, run_id).await {
        Ok(Some(run)) => run,
        Ok(None) => return false,
        Err(e) => {
            log::warn!("[RCA_TURN] cannot read run {run_id}: {e}; the sweeper retries");
            return false;
        }
    };
    let item = runs_table::to_item(&run);
    if item.state.is_terminal() {
        return false;
    }
    let (events, turns) = match read_session(org_id, run.session_id.as_deref()).await {
        Ok(read) => read,
        Err(e) => {
            log::warn!(
                "[RCA_TURN] cannot read the transcript of run {run_id}: {e:#}; the sweeper retries"
            );
            return false;
        }
    };
    let ending = RunEnd {
        org_id: org_id.to_string(),
        thread: Some(project_rca_thread(&events, &turns, false, false).stats),
        transcript: Some(decode_run_with(&events, &run_tool_classes(&run).await)),
        reusable_steps: fork::reusable_steps(&events),
        turn_error: None,
        turn_message: None,
        settled: true,
        unfenced: false,
        usage: RunUsage::of(&events),
        run,
        item,
    };
    let ended = ending.complete_at_deadline().await;
    ending.reconcile(ended).await;
    ended.is_some()
}

async fn sweep_run(run: RunRow, now: i64, timeout_secs: u64) -> anyhow::Result<bool> {
    if let Some(session_id) = run.session_id.clone() {
        let turns = ai_chat_turns::list_for_session(&run.org_id, &session_id).await?;
        // Allow the resumed turn its admission grace period before applying lost-turn rules.
        if let Some(turn) = turns.last()
            && !resumed_after(&turns, &run)
        {
            let Some(result) = lost_turn_result(turn, now, timeout_secs) else {
                if turn.status == ai_chat_turns::TURN_RUNNING {
                    return end_orphaned_turn(run, turn, now).await;
                }
                return Ok(false);
            };
            return end_lost_turn(run, &session_id, turn, result, now).await;
        }
    }
    // No turn row: admission never finished, so the stale rule applies.
    let item = runs_table::to_item(&run);
    if !is_stale(item.state, run.updated_at, now, timeout_secs) {
        return Ok(false);
    }
    // The finalize turn of a closed answer deadline never started; the run still ends blocked.
    if run.deadline_closed_at.is_some() {
        return Ok(end_at_deadline(&run.org_id, &run.run_id).await);
    }
    let ending = RunEnd {
        org_id: run.org_id.clone(),
        run,
        item,
        thread: None,
        transcript: None,
        reusable_steps: None,
        turn_error: None,
        turn_message: None,
        settled: true,
        unfenced: false,
        usage: RunUsage::default(),
    };
    if !rca_runs::fail_run_with(
        &ending.org_id,
        &ending.run.run_id,
        ending.item.trigger,
        runs_table::STALE_ERROR_CODE,
        runs_table::STALE_ERROR_REASON,
        None,
        ending.counts(),
    )
    .await?
    {
        return Ok(false);
    }
    ending.observe(RunState::Failed);
    match ending.item.subject_type {
        RunSubjectType::Incident => {
            rca_service::skip_analysis_for_incident(&ending.org_id, &ending.run.subject_id).await;
        }
        RunSubjectType::Alert => ending.release_without_verdict().await,
    }
    ending.reconcile(Some(RunState::Failed)).await;
    Ok(true)
}

/// Ends a turn whose node never finalized it, once no late batch of it can commit.
async fn end_lost_turn(
    run: RunRow,
    session_id: &str,
    turn: &ai_chat_turns::Model,
    result: TurnResult,
    now: i64,
) -> anyhow::Result<bool> {
    if turn.status == ai_chat_turns::TURN_RUNNING
        && !ai_chat_turns::finish(
            &run.org_id,
            session_id,
            &turn.turn_id,
            ai_chat_turns::TURN_INTERRUPTED,
            Some(STREAM_INTERRUPTED),
            None,
            turn.end_seq,
            now,
        )
        .await?
    {
        return Ok(false);
    }
    // A writer past its grace may still be committing; only a moved epoch proves it can't.
    let fence = fence_session(&run.org_id, session_id, now).await;
    if fence == Fence::Busy {
        log::info!(
            "[RCA_TURN] session {session_id} of run {} is held by another node",
            run.run_id
        );
        return Ok(false);
    }
    let settled = fence == Fence::Fenced;
    let closed_at = match turn.status.as_str() {
        ai_chat_turns::TURN_RUNNING => now,
        _ => turn.ended_at.unwrap_or(turn.started_at),
    };
    let unfenced = !settled && now.saturating_sub(closed_at) > FENCE_RETRY_US;
    if !settled && !unfenced {
        log::warn!(
            "[RCA_TURN] cannot fence session {session_id} of run {}; the sweeper retries",
            run.run_id
        );
        return Ok(false);
    }
    // An interrupted turn was closed by an end that meant to continue but deferred unfenced.
    let resume = if turn.status == ai_chat_turns::TURN_INTERRUPTED {
        turn_run_of(&run).await.ok()
    } else {
        None
    };
    let end = TurnEnd {
        result,
        committed_seq: turn.end_seq.unwrap_or(ai_chat_sessions::NO_SEQ),
        error_message: None,
        settled,
    };
    let writer = if unfenced {
        Writer::Unfenced
    } else {
        Writer::Reported
    };
    Ok(finalize(
        run.org_id,
        run.run_id,
        turn.turn_id.clone(),
        end,
        resume,
        writer,
        Some(run.continuations),
    )
    .await)
}

/// A `running` turn whose session lease is free lost its node (a restart or a crash): a live
/// turn holds the lease from admission until its row is closed. It ends interrupted now, and
/// the run continues once as after any interruption.
async fn end_orphaned_turn(
    run: RunRow,
    turn: &ai_chat_turns::Model,
    now: i64,
) -> anyhow::Result<bool> {
    let Some(lease) = free_turn_lease(&run.org_id, &turn.session_id).await else {
        return Ok(false);
    };
    // Under the lease: a turn that ended meanwhile is no longer `running`, and none can start.
    let closed = ai_chat_turns::finish(
        &run.org_id,
        &turn.session_id,
        &turn.turn_id,
        ai_chat_turns::TURN_INTERRUPTED,
        Some(STREAM_INTERRUPTED),
        None,
        turn.end_seq,
        now,
    )
    .await;
    let settled =
        matches!(closed, Ok(true)) && fence_held(&run.org_id, &turn.session_id, now).await;
    // The continuation's admission takes the lease again.
    lease.release().await;
    if !closed? {
        return Ok(false);
    }
    log::warn!(
        "[RCA_TURN] turn {} of run {} lost its node; it ends interrupted",
        turn.turn_id,
        run.run_id
    );
    let resume = match turn_run_of(&run).await {
        Ok(resume) => Some(resume),
        Err(e) => {
            log::info!("[RCA_TURN] run {} cannot continue: {e:#}", run.run_id);
            None
        }
    };
    // Unfenced, the end defers and the lost-turn sweep retries the fence.
    let end = TurnEnd {
        result: TurnResult::Interrupted,
        committed_seq: turn.end_seq.unwrap_or(ai_chat_sessions::NO_SEQ),
        error_message: None,
        settled,
    };
    Ok(finalize(
        run.org_id,
        run.run_id,
        turn.turn_id.clone(),
        end,
        resume,
        Writer::Gone,
        Some(run.continuations),
    )
    .await)
}

/// Moves the session's epoch under its turn lease so no batch of an ended turn can commit.
async fn fence_session(org_id: &str, session_id: &str, now: i64) -> Fence {
    let lease = match lease::acquire(org_id, session_id, 1).await {
        Ok(lease) => lease,
        Err(LeaseError::Busy) => return Fence::Busy,
        Err(e) => {
            log::warn!("[RCA_TURN] cannot probe the turn lease of {org_id}/{session_id}: {e}");
            return Fence::Failed;
        }
    };
    let fenced = fence_held(org_id, session_id, now).await;
    lease.release().await;
    if fenced { Fence::Fenced } else { Fence::Failed }
}

/// The caller holds the turn lease, so no live turn's epoch moves.
async fn fence_held(org_id: &str, session_id: &str, now: i64) -> bool {
    let epoch_of = || async {
        let primary = infra::db::get_orm_client_rw().await;
        ai_chat_sessions::get_with(primary, org_id, session_id)
            .await
            .map(|row| row.map(|row| row.session_epoch))
    };
    let epoch = match epoch_of().await {
        Ok(Some(epoch)) => epoch,
        // No session row, so no watermark a batch could move.
        Ok(None) => return true,
        Err(e) => {
            log::warn!("[RCA_TURN] cannot read the epoch of {org_id}/{session_id}: {e}");
            return false;
        }
    };
    match ai_chat_sessions::bump_epoch(org_id, session_id, epoch, now).await {
        Ok(Some(_)) => true,
        // An inactive chat also refuses the bump; only an epoch that moved fences.
        Ok(None) => match epoch_of().await {
            Ok(Some(now_epoch)) => now_epoch > epoch,
            Ok(None) => true,
            Err(_) => false,
        },
        Err(e) => {
            log::warn!("[RCA_TURN] cannot fence {org_id}/{session_id}: {e}");
            false
        }
    }
}

/// The session's turn lease if no live turn holds it. A dead node's lease is gone at once in
/// local mode (it lived in that process) and within the NATS lock's 10 s expiry in a cluster.
async fn free_turn_lease(org_id: &str, session_id: &str) -> Option<TurnLease> {
    match lease::acquire(org_id, session_id, 1).await {
        Ok(lease) => Some(lease),
        Err(LeaseError::Busy) => None,
        Err(e) => {
            log::warn!("[RCA_TURN] cannot probe the turn lease of {org_id}/{session_id}: {e}");
            None
        }
    }
}

fn continuation_pending(turns: &[ai_chat_turns::Model], run: &RunRow) -> bool {
    let Some(turn) = turns.last() else {
        return false;
    };
    if turn.status != ai_chat_turns::TURN_INTERRUPTED
        || run.continuations <= 0
        || !turn.ended_at.is_some_and(|end| run.updated_at > end)
    {
        return false;
    }
    // Each claim accounts for one interrupted turn; a later interruption already spent it.
    let interrupted = turns
        .iter()
        .filter(|t| t.status == ai_chat_turns::TURN_INTERRUPTED)
        .count();
    interrupted <= usize::try_from(run.continuations).unwrap_or(0)
}

fn resumed_after(turns: &[ai_chat_turns::Model], run: &RunRow) -> bool {
    let Some(turn) = turns.last() else {
        return false;
    };
    if continuation_pending(turns, run) {
        return true;
    }
    let grace_us = i64::try_from(STALE_GRACE_SECS)
        .unwrap_or(i64::MAX)
        .saturating_mul(1_000_000);
    turn.status != ai_chat_turns::TURN_RUNNING
        && run.updated_at
            > turn
                .ended_at
                .unwrap_or(turn.started_at)
                .saturating_add(grace_us)
}

/// How a turn whose node never finalized it ended; `None` while its node may still do so.
fn lost_turn_result(
    turn: &ai_chat_turns::Model,
    now: i64,
    timeout_secs: u64,
) -> Option<TurnResult> {
    if turn.status == ai_chat_turns::TURN_RUNNING {
        return (now.saturating_sub(turn.started_at) > stale_threshold_us(timeout_secs))
            .then_some(TurnResult::Interrupted);
    }
    let grace_us = i64::try_from(STALE_GRACE_SECS)
        .unwrap_or(i64::MAX)
        .saturating_mul(1_000_000);
    if now.saturating_sub(turn.ended_at.unwrap_or(turn.started_at)) <= grace_us {
        return None;
    }
    Some(match (turn.status.as_str(), turn.error_code.as_deref()) {
        (ai_chat_turns::TURN_COMPLETED, _) => TurnResult::Persisted,
        (ai_chat_turns::TURN_CANCELLED, Some(CHAT_DELETED)) => TurnResult::Deleted,
        (ai_chat_turns::TURN_CANCELLED, _) => TurnResult::Cancelled,
        (ai_chat_turns::TURN_INTERRUPTED, _) => TurnResult::Interrupted,
        (_, Some(TURN_TIMEOUT_CODE)) => TurnResult::Timeout,
        _ => TurnResult::Error,
    })
}

#[cfg(test)]
mod tests {
    use config::meta::oncall::{
        AnalysisStatus,
        rca_run::{LedgerCall, TimeWindow},
    };
    use infra::table::entity::ai_chat_turns as turn_rows;
    use parking_lot::Mutex;
    use sea_orm::{ActiveModelTrait, EntityTrait};

    use super::*;

    #[test]
    fn a_continuation_appends_newly_delivered_revisions_and_keeps_the_rest() {
        let org = |op: &str| json!({"scope": "org", "scope_key": "", "op_id": op});
        let recorded =
            json!({"toolsets": ["datadog"], "resumed_from": "s0", "memory": [org("op1")]});
        let merged =
            with_memory_used(Some(recorded.clone()), vec![org("op1"), org("op2")]).unwrap();
        assert_eq!(merged["memory"], json!([org("op1"), org("op2")]));
        assert_eq!(merged["toolsets"], recorded["toolsets"]);
        assert_eq!(merged["resumed_from"], "s0");
        assert!(with_memory_used(Some(recorded), vec![org("op1")]).is_none());
        let fresh = with_memory_used(None, vec![org("op3")]).unwrap();
        assert_eq!(fresh, json!({"memory": [org("op3")]}));
    }

    #[test]
    fn context_used_lists_the_op_ids_of_loaded_memory_only() {
        use config::meta::ai::memory::MemoryBlock;
        let block = |op_id: Option<&str>, not_loaded: bool| MemoryBlock {
            rev: 1,
            op_id: op_id.map(str::to_string),
            not_loaded,
            ..Default::default()
        };
        let mcp = |name: &str, memory: MemoryBlock| McpEntry {
            name: name.to_string(),
            memory: Some(memory),
            ..Default::default()
        };
        let mcps = [
            mcp("loaded", block(Some("op-t1"), false)),
            mcp("skipped", block(Some("op-s1"), true)),
            mcp("never-written", block(None, false)),
        ];
        let memory = TurnMemory {
            org: Some(block(Some("op-o1"), false)),
            user: None,
        };
        let used = context_used(&json!({}), &mcps, &[], &memory);
        assert_eq!(
            used["memory"],
            json!([
                {"scope": "org", "scope_key": "", "op_id": "op-o1"},
                {"scope": "toolset", "scope_key": "loaded", "op_id": "op-t1"},
            ])
        );
        assert_eq!(
            used["toolsets"],
            json!(["loaded", "skipped", "never-written"])
        );
        let none = context_used(&json!({}), &[], &[], &TurnMemory::default());
        assert_eq!(none["memory"], json!([]));
        assert!(none.get("capabilities").is_none());
    }

    #[test]
    fn the_run_grades_against_the_window_it_was_given() {
        let context = json!({"window_start_us": 1_000, "window_end_us": 9_000,
            "first_alert_at_us": 3_000, "impact_start_at": 3_000, "past_causes": []});
        let used = context_used(&context, &[], &[], &TurnMemory::default());
        let checks = run_check_context(Some(&used.to_string()));
        assert_eq!(
            checks.analysis_window,
            Some(TimeWindow {
                start: 1_000,
                end: 9_000
            })
        );
        assert_eq!(checks.rule_out_at(None), Some(3_000));
        assert_eq!(checks.rule_out_at(Some(5_000)), Some(5_000));
        assert_eq!(
            checks.rule_out_at(Some(9_001)),
            Some(3_000),
            "outside the window"
        );
        let legacy = context_used(&json!({}), &[], &[], &TurnMemory::default());
        assert_eq!(
            run_check_context(Some(&legacy.to_string())).rule_out_at(None),
            None
        );
    }

    #[test]
    fn the_run_grades_with_the_capabilities_it_was_given() {
        let capabilities = json!({"super_cluster": false, "serving_region": "east"});
        let used = context_used(
            &json!({"capabilities": capabilities}),
            &[],
            &[],
            &TurnMemory::default(),
        );
        let trust = run_grade_trust(Some(&used.to_string()), "org");
        assert_eq!(trust.serving_region.as_deref(), Some("east"));
        assert!(!trust.super_cluster);
    }

    #[test]
    fn only_a_block_the_first_turn_lacked_is_new() {
        let blocked = json!({"history_reads_allowed": false});
        let recorded = context_used(&blocked, &[], &[], &TurnMemory::default());
        assert_eq!(recorded["history_reads_allowed"], false);
        let allowed = context_used(&json!({}), &[], &[], &TurnMemory::default());
        assert!(allowed.get("history_reads_allowed").is_none());
        assert!(!history_newly_blocked(&blocked, Some(&recorded)));
        assert!(history_newly_blocked(&blocked, Some(&allowed)));
        assert!(history_newly_blocked(&blocked, None));
        assert!(!history_newly_blocked(&json!({}), None));
    }

    /// A continuation after the incident became a case drops history and the old session.
    #[tokio::test]
    async fn a_continuation_on_a_new_case_gets_no_history_and_a_fresh_session() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        infra::table::alert_incidents::mark_security_case(&org, &inc)
            .await
            .unwrap();
        let turn_run = |context: Value| RcaTurnRun {
            org_id: org.clone(),
            run_id: "run".to_string(),
            subject: RunSubject::Incident(inc.clone()),
            trigger: RunTrigger::Manual,
            mode: RunMode::Fresh,
            context,
            session_id: Some("ses-old".to_string()),
            reuse_key: None,
        };
        let mut run = turn_run(json!({"past_causes": ["c"], "previous_analysis": "p"}));
        let first = context_used(&run.context, &[], &[], &TurnMemory::default());
        guard_case_history(&mut run, Some(&first), Some("ses-old".to_string()))
            .await
            .unwrap();
        assert_eq!(run.session_id, None);
        assert_eq!(run.context["history_reads_allowed"], false);
        assert!(run.context.get("past_causes").is_none());
        assert!(run.context.get("previous_analysis").is_none());

        let blocked = json!({"history_reads_allowed": false});
        let first = context_used(&blocked, &[], &[], &TurnMemory::default());
        let mut run = turn_run(blocked);
        guard_case_history(&mut run, Some(&first), Some("ses-old".to_string()))
            .await
            .unwrap();
        assert_eq!(run.session_id.as_deref(), Some("ses-old"));
    }

    /// A first turn built its context a moment before the incident became a case.
    #[tokio::test]
    async fn a_first_turn_on_a_new_case_gets_no_history() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        infra::table::alert_incidents::mark_security_case(&org, &inc)
            .await
            .unwrap();
        let mut run = RcaTurnRun {
            org_id: org.clone(),
            run_id: "run".to_string(),
            subject: RunSubject::Incident(inc.clone()),
            trigger: RunTrigger::Manual,
            mode: RunMode::Fresh,
            context: json!({"past_causes": ["c"], "previous_analysis": "p"}),
            session_id: None,
            reuse_key: None,
        };
        assert!(block_case_history(&mut run).await.unwrap());
        assert_eq!(run.context["history_reads_allowed"], false);
        assert!(run.context.get("past_causes").is_none());
        assert!(run.context.get("previous_analysis").is_none());
    }

    /// A retry after a start saved the block and a fresh session must not go back to the old one.
    #[test]
    fn a_retried_case_continuation_keeps_the_stored_fresh_session() {
        let blocked = json!({"history_reads_allowed": false});
        let saved = context_used(&blocked, &[], &[], &TurnMemory::default());
        let allowed = context_used(&json!({}), &[], &[], &TurnMemory::default());
        let old = || Some("ses-old".to_string());
        let fresh = || Some("ses-new".to_string());
        assert_eq!(case_session(&blocked, Some(&allowed), old(), old()), None);
        assert_eq!(
            case_session(&blocked, Some(&saved), old(), fresh()),
            fresh()
        );
        assert_eq!(case_session(&blocked, Some(&saved), old(), old()), old());
        assert_eq!(
            case_session(&json!({}), Some(&allowed), old(), fresh()),
            old()
        );
    }

    fn panicking_finalizer(
        panics: usize,
        calls: std::sync::Arc<std::sync::atomic::AtomicUsize>,
    ) -> impl Fn() -> Pin<Box<dyn Future<Output = bool> + Send>> {
        move || -> Pin<Box<dyn Future<Output = bool> + Send>> {
            let calls = calls.clone();
            Box::pin(async move {
                let call = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                assert!(call >= panics, "finalizer panic {call}");
                true
            })
        }
    }

    #[tokio::test]
    async fn a_panicked_finalizer_runs_once_more_without_the_sweeper() {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ended = retry_after_panic("run".to_string(), panicking_finalizer(1, calls.clone()));
        assert!(ended.await);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_finalizer_that_panics_twice_is_left_to_the_sweeper() {
        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let ended = retry_after_panic("run".to_string(), panicking_finalizer(5, calls.clone()));
        assert!(!ended.await);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);

        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        assert!(retry_after_panic("run".to_string(), panicking_finalizer(0, calls.clone())).await);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
    use crate::{
        ai_chat::{
            rca_ledger::{
                decode_run,
                tests::{
                    H1, H2, PROMQL, SQL_ERRORS, SQL_FAILED, hypothesis, item, ledger_session,
                    submit, verdict,
                },
            },
            rca_thread::tests::{
                SECOND_REPORT, Session, T, VISIBLE_TOOL_CALLS, hits, rca_session, search_sql,
                without_report,
            },
        },
        alerts::rca_runs::tests::{
            FAIL_THE_WRITE, cancel_write, completes, db, failures, hold_page, hold_status,
            incident_row, new_incident, start, stored, timeline,
        },
    };

    #[test]
    fn an_rca_turn_carries_the_orgs_data_level_and_no_write_tier() {
        let settings = OrgAiSettings {
            permission_tier: common::meta::organization::AiPermissionTier::Propose,
            data_sharing_level: AiDataSharingLevel::Aggregates,
            ..Default::default()
        };
        let request = rca_request("p".into(), &json!({"run_id": "r1"}), Some(&settings));
        // A tier or grants would make o2-ai card RCA's writes on a session nobody watches.
        assert_eq!(
            request.context["policy"],
            json!({"data_sharing_level": "aggregates"})
        );
        assert_eq!(request.context["run_id"], "r1");
        let unread = rca_request("p".into(), &json!({}), None);
        assert_eq!(
            unread.context["policy"],
            json!({"data_sharing_level": "schema"})
        );
    }

    // ---- the prompt ----

    const TRIGGERS: [(RunTrigger, &str); 9] = [
        (RunTrigger::AutoNewIncident, "new incident"),
        (RunTrigger::AutoNewAlertType, "new alert type"),
        (RunTrigger::AutoReopen, "reopen"),
        (RunTrigger::Manual, "manual"),
        (RunTrigger::Reanalyze, "re-analyze"),
        (RunTrigger::OncallPage, "on-call page"),
        (RunTrigger::Resume, "resume"),
        (RunTrigger::Legacy, "manual"),
        (RunTrigger::EvidenceSettled, "settled evidence"),
    ];

    fn incident(id: &str, title: &str, alerts: u32, severity: &str) -> RcaPromptSubject {
        RcaPromptSubject::Incident {
            id: id.to_string(),
            title: title.to_string(),
            alerts,
            severity: severity.to_string(),
        }
    }

    /// The design's samples, word for word.
    #[test]
    fn the_prompt_reads_as_the_design_samples() {
        let render = |trigger, subject| {
            RcaPrompt::Initial {
                trigger,
                subject,
                guidance: None,
            }
            .render()
        };
        assert_eq!(
            render(
                RunTrigger::AutoNewIncident,
                incident("2nV", "checkout-api 5xx", 6, "P2")
            ),
            "Analyze incident 2nV \"checkout-api 5xx\" (6 alerts, P2). Trigger: new incident."
        );
        assert_eq!(
            render(
                RunTrigger::OncallPage,
                RcaPromptSubject::Alert {
                    name: "High 5xx".to_string(),
                    stream: "k8s_logs".to_string(),
                }
            ),
            "Analyze alert \"High 5xx\" on stream \"k8s_logs\". Trigger: on-call page."
        );
        assert_eq!(
            render(RunTrigger::Manual, incident("inc_1", "  ", 1, "")),
            "Analyze incident inc_1 \"inc_1\" (1 alert). Trigger: manual.",
            "a blank title names the id; one alert is singular; no severity is left out"
        );
        assert_eq!(
            RcaPrompt::Continue.render(),
            "The previous turn stopped. Continue from the last finished step. Do not repeat \
             finished steps. Call submit_report when the investigation is complete."
        );
    }

    /// Every trigger and every subject renders a non-blank text naming both.
    #[test]
    fn every_trigger_and_subject_renders_a_prompt() {
        let subjects = [
            incident("inc_1", "checkout errors", 3, "P1"),
            incident("inc_2", "", 0, ""),
            RcaPromptSubject::Alert {
                name: "".to_string(),
                stream: "".to_string(),
            },
            RcaPromptSubject::Alert {
                name: "Disk full".to_string(),
                stream: "node_metrics".to_string(),
            },
        ];
        for (trigger, label) in TRIGGERS {
            for subject in &subjects {
                let text = RcaPrompt::Initial {
                    trigger,
                    subject: subject.clone(),
                    guidance: None,
                }
                .render();
                assert!(!text.trim().is_empty());
                assert!(text.ends_with(&format!("Trigger: {label}.")), "{text}");
                let named = match subject {
                    RcaPromptSubject::Incident { id, .. } => format!("Analyze incident {id} "),
                    RcaPromptSubject::Alert { name, stream } => {
                        format!("Analyze alert \"{name}\" on stream \"{stream}\"")
                    }
                };
                assert!(text.starts_with(&named), "{text}");
            }
        }
    }

    // ---- the finalizer ----

    /// The finalizer's view of the run: its row, the counts of `events` and their decoding.
    async fn ending(org_id: &str, run_id: &str, events: &[DurableEvent]) -> RunEnd {
        let run = runs_table::get_rw(org_id, run_id).await.unwrap().unwrap();
        RunEnd {
            org_id: org_id.to_string(),
            item: runs_table::to_item(&run),
            run,
            thread: Some(project_rca_thread(events, &[], false, false).stats),
            transcript: Some(decode_run(events)),
            reusable_steps: fork::reusable_steps(events),
            turn_error: None,
            turn_message: None,
            settled: true,
            unfenced: false,
            usage: RunUsage::of(events),
        }
    }

    /// [finalize] after its transcript read, with no turn to continue (the sweeper's call).
    async fn end(org_id: &str, run_id: &str, events: &[DurableEvent], result: TurnResult) -> bool {
        ending(org_id, run_id, events)
            .await
            .end(result, "turn-1", None)
            .await
    }

    /// A session whose only report is `markdown`.
    fn one_report(markdown: &str) -> Vec<DurableEvent> {
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        s.tool(
            "msg_a1",
            "prt_t1",
            "o2_SearchSQL",
            "completed",
            search_sql("SELECT 1"),
            hits(1),
            100,
            110,
        );
        s.tool(
            "msg_a1",
            "prt_p1",
            "submit_report",
            "completed",
            json!({"markdown": markdown}),
            json!({}),
            200,
            201,
        );
        s.events
    }

    fn released(status: AnalysisStatus) -> bool {
        !status.may_still_answer()
    }

    fn usage_event(seq: i64, event_type: &str, data: Value) -> DurableEvent {
        DurableEvent {
            id: format!("evt_u{seq}"),
            aggregate_id: "ses_rca".to_string(),
            seq,
            event_type: event_type.to_string(),
            data,
        }
    }

    fn model_event(seq: i64, message_id: &str, provider: &str, model: &str) -> DurableEvent {
        let info = json!({"id": message_id, "role": "assistant", "providerID": provider, "modelID": model});
        usage_event(seq, "message.updated.1", json!({ "info": info }))
    }

    fn step_event(seq: i64, id: &str, cost: Option<f64>) -> DurableEvent {
        let mut part =
            json!({"id": id, "messageID": "msg_a1", "type": "step-finish", "tokens": {"input": 1}});
        if let Some(cost) = cost {
            part["cost"] = json!(cost);
        }
        usage_event(seq, "message.part.updated.1", json!({ "part": part }))
    }

    #[test]
    fn run_usage_sums_priced_steps_and_names_the_last_model() {
        let cases = [
            (
                "every step priced, the last model wins",
                vec![
                    model_event(0, "msg_a1", "bedrock", "small"),
                    step_event(1, "s1", Some(0.25)),
                    model_event(2, "msg_a2", "anthropic", "claude-x"),
                    step_event(3, "s2", Some(0.5)),
                ],
                Some(0.75),
                Some("anthropic/claude-x"),
            ),
            (
                "an unpriced step leaves the cost unknown",
                vec![
                    model_event(0, "msg_a1", "", "claude-x"),
                    step_event(1, "s1", Some(0.25)),
                    step_event(2, "s2", None),
                ],
                None,
                Some("claude-x"),
            ),
            (
                "a step updated twice counts once",
                vec![
                    step_event(0, "s1", Some(0.1)),
                    step_event(1, "s1", Some(0.2)),
                ],
                Some(0.2),
                None,
            ),
            ("no model call", vec![], None, None),
        ];
        for (name, events, credits, model) in cases {
            let usage = RunUsage::of(&events);
            assert_eq!(usage.credits, credits, "{name}");
            assert_eq!(usage.model.as_deref(), model, "{name}");
        }
    }

    #[tokio::test]
    async fn the_last_submitted_report_completes_the_run_once() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let record = hold_page(&org, &inc).await;
        let mut events = rca_session();
        let mut model = model_event(10_000, "msg_a1", "anthropic", "claude-x");
        model.data["info"]["time"] = json!({"created": T + 100});
        events.push(model);

        assert!(end(&org, &run_id, &events, TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.report.as_deref(), Some(SECOND_REPORT));
        let stats = run.stats.clone().unwrap();
        assert_eq!(
            (stats.steps, stats.tool_calls),
            (Some(3), Some(VISIBLE_TOOL_CALLS))
        );
        assert_eq!(
            stats.tokens,
            Some(json!({"input": 3_000, "output": 600, "reasoning": 50, "cache_read": 400}))
        );
        assert_eq!(stats.model.as_deref(), Some("anthropic/claude-x"));
        assert_eq!(stats.credits, None, "the fixture's steps carry no cost");
        assert_eq!(completes(&timeline(&org, &inc).await), 1);
        assert!(
            released(hold_status(&org, &record).await),
            "a report without a verdict is told to the ladder"
        );
        let steps_observed = || {
            RCA_RUN_STEPS
                .with_label_values(&[org.as_str()])
                .get_sample_count()
        };
        assert_eq!(
            steps_observed(),
            1,
            "TH44: the completing finalize observes once"
        );
        let completed_total = || {
            config::metrics::RCA_RUNS_TOTAL
                .with_label_values(&[org.as_str(), "manual", "completed", ""])
                .get()
        };
        assert_eq!(completed_total(), 1);

        for result in [
            TurnResult::Persisted,
            TurnResult::Timeout,
            TurnResult::Error,
        ] {
            assert!(!end(&org, &run_id, &events, result).await);
        }
        assert_eq!(
            steps_observed(),
            1,
            "a second finalize observes nothing more"
        );
        assert_eq!(completed_total(), 1);
        let again = stored(&org, &run_id).await;
        assert_eq!(again.state, RunState::Completed);
        assert_eq!(again.report.as_deref(), Some(SECOND_REPORT));
        assert_eq!(again.ended_at, run.ended_at);
        assert_eq!(completes(&timeline(&org, &inc).await), 1);
        assert!(failures(&timeline(&org, &inc).await).is_empty());
    }

    /// A committed report completes the run whatever ended the turn.
    #[tokio::test]
    async fn a_committed_report_completes_the_run_after_any_turn_end() {
        let _db = db().await;
        for result in [
            TurnResult::Timeout,
            TurnResult::Error,
            TurnResult::Interrupted,
            TurnResult::PersistenceFailed,
        ] {
            let (org, inc) = new_incident(None).await;
            let run_id = start(&org, &inc, RunTrigger::AutoNewIncident).await;
            assert!(
                end(&org, &run_id, &rca_session(), result).await,
                "{result:?}"
            );
            let run = stored(&org, &run_id).await;
            assert_eq!(run.state, RunState::Completed, "{result:?}");
            assert_eq!(run.report.as_deref(), Some(SECOND_REPORT), "{result:?}");
        }
    }

    #[tokio::test]
    async fn no_report_fails_the_run_with_the_turns_code() {
        let _db = db().await;
        for (result, code) in [
            (TurnResult::Persisted, ERROR_NO_REPORT),
            (TurnResult::Timeout, ERROR_TIMEOUT),
            (TurnResult::Error, ERROR_AGENT_ERROR),
            (TurnResult::PersistenceFailed, ERROR_PERSISTENCE_FAILED),
            (TurnResult::Deleted, ERROR_TRANSCRIPT_DELETED),
            (TurnResult::Interrupted, ERROR_INTERRUPTED),
        ] {
            let (org, inc) = new_incident(None).await;
            let run_id = start(&org, &inc, RunTrigger::Manual).await;
            let record = hold_page(&org, &inc).await;

            assert!(
                end(&org, &run_id, &without_report(rca_session()), result).await,
                "{result:?}"
            );

            let run = stored(&org, &run_id).await;
            assert_eq!(run.state, RunState::Failed, "{result:?}");
            assert_eq!(run.error.unwrap().code, code, "{result:?}");
            assert_eq!(run.report, None);
            assert_eq!(
                run.stats.unwrap().tool_calls,
                Some(VISIBLE_TOOL_CALLS),
                "{result:?}"
            );
            let events = timeline(&org, &inc).await;
            assert_eq!(failures(&events).len(), 1, "{result:?}");
            assert_eq!(completes(&events), 0);
            assert!(released(hold_status(&org, &record).await), "{result:?}");
        }
    }

    /// A submit with a blank report is no report.
    #[tokio::test]
    async fn a_blank_submitted_report_is_no_report() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = one_report(" \n\t");
        assert!(decode_run(&events).submit.is_none());

        assert!(end(&org, &run_id, &events, TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, ERROR_NO_REPORT);
        assert_eq!(completes(&timeline(&org, &inc).await), 0);
    }

    /// The org's `rca_run_steps` and `rca_run_tool_calls` sample counts.
    fn samples(org: &str) -> (u64, u64) {
        (
            RCA_RUN_STEPS.with_label_values(&[org]).get_sample_count(),
            RCA_RUN_TOOL_CALLS
                .with_label_values(&[org])
                .get_sample_count(),
        )
    }

    fn ledger_call(seq: i64, tool: LedgerTool, started: i64, after_s: i64) -> LedgerCall {
        LedgerCall {
            seq,
            at_us: started + after_s * 1_000_000,
            tool,
            input: json!({}),
        }
    }

    #[test]
    fn the_first_hypothesis_is_observed_once_as_seconds_after_start() {
        let (org, started) = ("org_first_hypothesis", 1_700_000_000_000_000);
        let transcript = RunTranscript {
            calls: vec![
                ledger_call(1, LedgerTool::BlindSpot, started, 5),
                ledger_call(2, LedgerTool::Hypothesis, started, 42),
                ledger_call(3, LedgerTool::Hypothesis, started, 90),
            ],
            ..Default::default()
        };
        observe_first_hypothesis(org, started, Some(&transcript));
        let first = RCA_FIRST_HYPOTHESIS_SECONDS.with_label_values(&[org]);
        assert_eq!(
            (first.get_sample_count(), first.get_sample_sum()),
            (1, 42.0)
        );
    }

    #[test]
    fn a_run_without_a_hypothesis_observes_no_first_hypothesis() {
        let (org, started) = ("org_no_hypothesis", 1_700_000_000_000_000);
        let blind_spot_only = RunTranscript {
            calls: vec![ledger_call(1, LedgerTool::BlindSpot, started, 5)],
            ..Default::default()
        };
        observe_first_hypothesis(org, started, Some(&blind_spot_only));
        observe_first_hypothesis(org, started, None);
        let first = RCA_FIRST_HYPOTHESIS_SECONDS.with_label_values(&[org]);
        assert_eq!(first.get_sample_count(), 0);
    }

    #[test]
    fn a_resumed_run_skips_the_hypotheses_its_source_run_recorded() {
        let (org, started) = ("org_resumed_hypothesis", 1_700_000_000_000_000);
        let resumed = RunTranscript {
            calls: vec![
                ledger_call(1, LedgerTool::Hypothesis, started, -560),
                ledger_call(2, LedgerTool::Hypothesis, started, 30),
            ],
            ..Default::default()
        };
        observe_first_hypothesis(org, started, Some(&resumed));
        let first = RCA_FIRST_HYPOTHESIS_SECONDS.with_label_values(&[org]);
        assert_eq!(
            (first.get_sample_count(), first.get_sample_sum()),
            (1, 30.0)
        );

        let (org, untimed) = (
            "org_untimed_hypothesis",
            ledger_call(1, LedgerTool::Hypothesis, 0, 0),
        );
        let only_copied = RunTranscript {
            calls: vec![
                ledger_call(1, LedgerTool::Hypothesis, started, -560),
                untimed,
            ],
            ..Default::default()
        };
        observe_first_hypothesis(org, started, Some(&only_copied));
        let first = RCA_FIRST_HYPOTHESIS_SECONDS.with_label_values(&[org]);
        assert_eq!(first.get_sample_count(), 0);
    }

    #[tokio::test]
    async fn a_cancelled_run_gets_only_its_final_counts() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        cancel_write(&org, &run_id).await;
        let record = hold_page(&org, &inc).await;
        let before = timeline(&org, &inc).await.len();

        assert!(!end(&org, &run_id, &rca_session(), TurnResult::Cancelled).await);
        assert_eq!(
            samples(&org),
            (0, 0),
            "the finalizer observes no cancelled run"
        );
        let run = stored(&org, &run_id).await;
        let stats = run.stats.unwrap();
        assert_eq!(
            (stats.steps, stats.tool_calls),
            (Some(3), Some(VISIBLE_TOOL_CALLS))
        );

        assert!(!end(&org, &run_id, &rca_session(), TurnResult::Persisted).await);
        assert_eq!(samples(&org), (0, 0), "nor a second time");

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Cancelled);
        assert_eq!(run.report, None);
        assert_eq!(run.error, None);
        let stats = run.stats.unwrap();
        assert_eq!(
            (stats.steps, stats.tool_calls),
            (Some(3), Some(VISIBLE_TOOL_CALLS))
        );
        assert_eq!(timeline(&org, &inc).await.len(), before);
        assert_eq!(hold_status(&org, &record).await, AnalysisStatus::Pending);
    }

    #[tokio::test]
    async fn a_cancel_observes_the_runs_progress_counts_once() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        // The observer's last progress write. No session: no turn to stop here.
        let progress = RunUpdate {
            stats: Some(RunStats {
                steps: Some(2),
                tool_calls: Some(5),
                ..Default::default()
            }),
            ..Default::default()
        };
        assert!(rca_runs::update_run(&org, &run_id, progress).await.unwrap());
        let cancelled_total = || {
            config::metrics::RCA_RUNS_TOTAL
                .with_label_values(&[org.as_str(), "manual", "cancelled", ""])
                .get()
        };
        assert_eq!(samples(&org), (0, 0));

        assert_eq!(
            cancel_rca_run(&org, &inc, "a.rao@acme.io").await.unwrap(),
            Some(run_id.clone())
        );
        assert_eq!(samples(&org), (1, 1));
        assert_eq!(
            RCA_RUN_STEPS
                .with_label_values(&[org.as_str()])
                .get_sample_sum(),
            2.0
        );
        assert_eq!(
            RCA_RUN_TOOL_CALLS
                .with_label_values(&[org.as_str()])
                .get_sample_sum(),
            5.0
        );
        assert_eq!(cancelled_total(), 1);

        assert_eq!(
            cancel_rca_run(&org, &inc, "a.rao@acme.io").await.unwrap(),
            None
        );
        assert_eq!(samples(&org), (1, 1), "a second cancel observes nothing");
        assert_eq!(cancelled_total(), 1);
        assert_eq!(stored(&org, &run_id).await.state, RunState::Cancelled);
    }

    #[tokio::test]
    async fn cancel_after_an_answer_stops_the_resumed_work() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        with_session(&org, &run_id, "cancel-answer-race").await;
        pause_until(&org, &run_id, now_micros() + 60_000_000).await;
        let seen = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert!(runs_table::resume_waiting(&org, &run_id).await.unwrap());
        let work = tokio::spawn(std::future::pending::<()>());
        let abort = work.abort_handle();
        assert_eq!(
            cancel_loaded_run(&org, &inc, "responder", seen, async |_, _| abort.abort())
                .await
                .unwrap(),
            Some(run_id.clone()),
        );
        assert!(work.await.unwrap_err().is_cancelled());
        assert_eq!(stored(&org, &run_id).await.state, RunState::Cancelled);
    }

    #[tokio::test]
    async fn a_report_whose_write_errors_ends_the_run_save_failed() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let record = hold_page(&org, &inc).await;

        assert!(
            end(
                &org,
                &run_id,
                &one_report(FAIL_THE_WRITE),
                TurnResult::Persisted
            )
            .await
        );

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        let error = run.error.unwrap();
        assert_eq!(error.code, ERROR_SAVE_FAILED);
        assert_eq!(error.reason, SAVE_FAILED_REASON);
        assert_eq!(run.report, None);
        let events = timeline(&org, &inc).await;
        assert_eq!(completes(&events), 0);
        assert_eq!(failures(&events).len(), 1);
        assert!(released(hold_status(&org, &record).await));
    }

    // ---- the run record ----

    const ALL_STAGES: [&str; 7] = [
        "context",
        "topology",
        "changes",
        "traces",
        "log_patterns",
        "metrics",
        "converge",
    ];

    /// [ledger_session] over `stages`, with one report carrying `verdict`.
    fn reported(stages: &[&str], verdict: Value) -> Vec<DurableEvent> {
        let mut s = ledger_session(stages);
        submit(
            &mut s,
            "prt_p1",
            "completed",
            json!({
                "markdown": SECOND_REPORT,
                "verdict": verdict,
                "timeline": [{"at": 1_784_600_004_000_000_i64, "text": "Errors began", "status": "confirmed", "evidence_ids": ["e1"]}],
            }),
            4_000,
        );
        s.events
    }

    /// The pytest o2-ai mock replays this file as one RCA turn (`helpers/o2ai_mock.py`).
    const PYTEST_RCA_EVENTS: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../tests/api-testing/helpers/o2ai_rca_events.json"
    );

    #[test]
    fn the_pytest_o2ai_mock_replays_the_graded_run_fixture() {
        let events: Vec<Value> =
            reported(&ALL_STAGES, verdict(H1, "high", "root_cause_identified"))
                .iter()
                .map(DurableEvent::to_replay_json)
                .collect();
        let want = serde_json::to_string_pretty(&events).unwrap() + "\n";
        if std::env::var_os("UPDATE_FIXTURES").is_some() {
            std::fs::write(PYTEST_RCA_EVENTS, &want).unwrap();
        }
        let have = std::fs::read_to_string(PYTEST_RCA_EVENTS).unwrap_or_default();
        assert!(
            have == want,
            "{PYTEST_RCA_EVENTS} drifted from the ledger fixture; regenerate it with UPDATE_FIXTURES=1"
        );
    }

    /// What the finalizer computes from `events`; `ended_at_us` comes from the stored record.
    fn expected_end(events: &[DurableEvent], completed: bool, ended_at_us: i64) -> RunEndResult {
        let transcript = decode_run(events);
        record_run_end_checked(
            &RunEndInput {
                submit: transcript.submit.as_ref(),
                calls: &transcript.calls,
                tool_log: &transcript.tool_log,
                stages_run: &transcript.stages_run,
                ended_by: EndedBy::Agent,
                completed,
                steer_authors: &BTreeMap::new(),
                ended_at_us,
            },
            &GradeTrust::default(),
            &RunEndOptions {
                checks: Some(CheckContext::default()),
                max_band: None,
            },
        )
    }

    /// A log read of the `app` service the server marked complete over the hour before the
    /// incident.
    const SQL_COMPLETE: &str = "SELECT count(*) FROM app_logs WHERE service_name = 'app'";

    /// The e5 item a silence pass cites: the `app` service's logs were present.
    fn presence_item() -> Value {
        let mut e5 = item("e5", "SearchSQL", SQL_COMPLETE, "supports", "supporting");
        e5["claim_scope"] = json!({"service": "app", "start_us": 1_792_175_400_000_000_i64,
            "end_us": 1_792_179_000_000_000_i64});
        e5
    }

    /// [ledger_session] plus the complete log read a silence check cites (e5).
    fn complete_read_session(stages: &[&str]) -> Session {
        let mut s = ledger_session(stages);
        let mut read = search_sql(SQL_COMPLETE);
        read["request_body"]["query"]["start_time"] = json!(1_792_175_400_000_000_i64);
        read["request_body"]["query"]["end_time"] = json!(1_792_179_000_000_000_i64);
        s.tool(
            "msg_a1",
            "prt_t5",
            "o2_SearchSQL",
            "completed",
            read,
            json!({"output": json!({"hits": [{"n": 1}], "total": 1, "is_partial": false}).to_string()}),
            3_000,
            3_010,
        );
        s
    }

    /// [complete_read_session] whose root cause h1 is re-recorded with every disproof check
    /// passed; its silence check rests on the complete log read (e5).
    fn checked_session(stages: &[&str]) -> Session {
        let mut s = complete_read_session(stages);
        let mut h1 = hypothesis(
            "h1",
            H1,
            "root_cause",
            vec![
                item("e1", "SearchSQL", SQL_ERRORS, "supports", "decisive"),
                item("e2", "PrometheusRangeQuery", PROMQL, "supports", "decisive"),
                item("e4", "SearchSQL", SQL_FAILED, "supports", "supporting"),
                presence_item(),
            ],
        );
        h1["checks"] = json!([
            {"check": "temporal_precedence", "result": "pass", "evidence_ids": ["e1"]},
            {"check": "path", "result": "pass", "evidence_ids": ["e2"]},
            {"check": "amplifier", "result": "pass", "evidence_ids": ["e2"]},
            {"check": "silence", "result": "pass", "evidence_ids": ["e5"]},
        ]);
        record_part(&mut s, "prt_h1c", h1, 3_200);
        s
    }

    fn record_part(s: &mut Session, id: &str, input: Value, at: i64) {
        s.tool(
            "msg_a1",
            id,
            "record_hypothesis",
            "completed",
            input,
            json!({"output": "{}"}),
            at,
            at + 1,
        );
    }

    /// [reported] over [checked_session].
    fn reported_checked(verdict: Value) -> Vec<DurableEvent> {
        let mut s = checked_session(&ALL_STAGES);
        submit(
            &mut s,
            "prt_p1",
            "completed",
            json!({"markdown": SECOND_REPORT, "verdict": verdict,
                "timeline": [{"at": 1, "text": "Errors began", "status": "confirmed", "evidence_ids": ["e1"]}]}),
            4_000,
        );
        s.events
    }

    fn run_end_time(record: &RcaRunRecord) -> i64 {
        record
            .ledger
            .hypotheses
            .iter()
            .flat_map(|h| &h.history)
            .find(|c| c.run_ended)
            .map_or(0, |c| c.at_us)
    }

    fn record_of(run: &config::meta::alerts::rca_runs::RcaRun) -> RcaRunRecord {
        serde_json::from_value(run.result.clone().expect("a stored result")).unwrap()
    }

    /// `rca_summary.detail` of the incident.
    async fn list_detail(org: &str, inc: &str) -> Value {
        let summary = infra::table::rca_runs::decode::<serde_json::Value>(
            incident_row(org, inc).await.rca_summary.as_deref(),
        )
        .unwrap_or_default();
        summary.get("detail").cloned().unwrap_or(Value::Null)
    }

    /// Counters of one org: outcome, claim, grade, failed citations.
    fn record_counts(org: &str) -> (u64, u64, u64, u64) {
        (
            RCA_OUTCOME_TOTAL
                .with_label_values(&[org, "root_cause_identified", "manual"])
                .get(),
            RCA_OUTCOME_CLAIM_TOTAL
                .with_label_values(&[org, "root_cause_identified", "root_cause_identified"])
                .get(),
            RCA_CONFIDENCE_GRADE_TOTAL
                .with_label_values(&[org, "high", "high"])
                .get(),
            RCA_UNVERIFIED_CITATIONS_TOTAL
                .with_label_values(&[org, "failed"])
                .get(),
        )
    }

    #[tokio::test]
    async fn a_completed_run_stores_its_record_outcome_and_band_once() {
        use config::meta::oncall::{
            agent::Confidence,
            confidence::{GradeReason, SignalClass, UnverifiedReason},
            rca_run::{HypothesisStatus, OutcomeReason, RcaOutcome},
        };

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = reported_checked(verdict(H1, "high", "root_cause_identified"));

        assert!(end(&org, &run_id, &events, TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.report.as_deref(), Some(SECOND_REPORT));
        let record = record_of(&run);
        assert_eq!(
            (record.saved_by, record.verdict_source),
            (None, None),
            "a submitted verdict wins over any save"
        );
        assert_eq!(
            record,
            expected_end(&events, true, run_end_time(&record)).record
        );
        assert_eq!(record.schema_version, 1);
        assert_eq!(record.outcome, Some(RcaOutcome::RootCauseIdentified));
        assert_eq!(record.outcome_reason, Some(OutcomeReason::RootCauseGraded));
        let statuses: Vec<(&str, HypothesisStatus)> = record
            .ledger
            .hypotheses
            .iter()
            .map(|h| (h.id.as_str(), h.status))
            .collect();
        assert_eq!(
            statuses,
            [
                ("h1", HypothesisStatus::RootCause),
                ("h2", HypothesisStatus::RuledOut)
            ]
        );
        let grade = record.grade.as_ref().expect("a graded run");
        assert_eq!(
            (grade.claimed, grade.graded, grade.band),
            (Confidence::High, Confidence::High, Confidence::High)
        );
        assert_eq!(
            grade.decisive_classes,
            [SignalClass::Logs, SignalClass::Metrics]
        );
        assert_eq!(grade.ruled_out, [H2]);
        assert!(
            grade
                .reasons
                .contains(&GradeReason::TwoDecisiveClassesAndRuledOut)
        );
        let unverified: Vec<(&str, UnverifiedReason)> = record
            .unverified
            .iter()
            .map(|u| (u.evidence_id.as_str(), u.reason))
            .collect();
        assert_eq!(unverified, [("e4", UnverifiedReason::Failed)]);
        assert_eq!(
            record.verdict.as_ref().map(|v| v.confidence),
            Some(Confidence::High),
            "VE38: the verdict carries the graded band"
        );
        assert!(
            record.blind_spots.iter().all(|b| b.id != "run_end"),
            "VE34: a completed run gets no run_end blind spot"
        );

        // The columns copy the record; the incident mirrors them.
        assert_eq!(run.outcome.as_deref(), Some("root_cause_identified"));
        assert_eq!(run.confidence.as_deref(), Some("high"));
        let incident = incident_row(&org, &inc).await;
        assert_eq!(incident.rca_outcome, run.outcome);
        assert_eq!(incident.rca_confidence, run.confidence);
        assert_eq!(
            list_detail(&org, &inc).await,
            Value::Null,
            "VE44: not blocked"
        );

        assert_eq!(record_counts(&org), (1, 1, 1, 1), "F11: counted once");

        for result in [TurnResult::Persisted, TurnResult::Timeout] {
            assert!(!end(&org, &run_id, &events, result).await);
        }
        let again = stored(&org, &run_id).await;
        assert_eq!(again.result, run.result);
        assert_eq!(
            (again.outcome, again.confidence),
            (run.outcome, run.confidence)
        );
        assert_eq!(
            record_counts(&org),
            (1, 1, 1, 1),
            "F11: a repeat finalize counts nothing"
        );
    }

    #[tokio::test]
    async fn a_blocked_run_writes_what_it_needs_to_the_list_detail() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut s = Session::new();
        s.message("msg_a1", "assistant", json!({"created": T}));
        s.tool(
            "msg_a1",
            "prt_h1",
            "record_hypothesis",
            "completed",
            hypothesis("h1", "The 10:02 deploy broke checkout", "blocked", vec![]),
            json!({"output": "{}"}),
            100,
            101,
        );
        s.tool(
            "msg_a1",
            "prt_l1",
            "record_blind_spot",
            "completed",
            json!({"id": "b1", "axis": "other", "title": "Optional note", "why": "w", "fix": "none"}),
            json!({"output": "{}"}),
            200,
            201,
        );
        s.tool(
            "msg_a1",
            "prt_l2",
            "record_blind_spot",
            "completed",
            json!({"id": "b2", "axis": "change", "title": "Change history", "why": "No deploy tool", "fix": "connect_toolset"}),
            json!({"output": "{}"}),
            300,
            301,
        );
        submit(
            &mut s,
            "prt_p1",
            "completed",
            json!({"markdown": SECOND_REPORT, "verdict": verdict("The 10:02 deploy broke checkout", "medium", "blocked")}),
            400,
        );

        assert!(end(&org, &run_id, &s.events, TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.outcome.as_deref(), Some("blocked"));
        assert_eq!(run.confidence.as_deref(), Some("low"), "VE15");
        let incident = incident_row(&org, &inc).await;
        assert_eq!(incident.rca_outcome.as_deref(), Some("blocked"));
        assert_eq!(incident.rca_confidence.as_deref(), Some("low"));
        assert_eq!(
            list_detail(&org, &inc).await,
            json!("Needs: Change history")
        );
        assert_eq!(
            record_of(&run).outcome_reason,
            Some(config::meta::oncall::rca_run::OutcomeReason::LeadingBlocked)
        );
    }

    #[tokio::test]
    async fn a_cancelled_run_gets_its_partial_record_once_and_no_outcome() {
        use config::meta::oncall::rca_run::BlindSpotFix;

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        cancel_write(&org, &run_id).await;
        let events = ledger_session(&ALL_STAGES[..4]).events;

        assert!(!end(&org, &run_id, &events, TurnResult::Cancelled).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Cancelled);
        assert_eq!(
            (run.outcome.as_deref(), run.confidence.as_deref()),
            (None, None)
        );
        let record = record_of(&run);
        assert_eq!(
            record,
            expected_end(&events, false, run_end_time(&record)).record
        );
        assert_eq!(record.ledger.hypotheses.len(), 2);
        assert_eq!(
            (&record.verdict, &record.grade, &record.outcome),
            (&None, &None, &None)
        );
        let run_end = record
            .blind_spots
            .iter()
            .find(|b| b.id == "run_end")
            .expect("the run_end blind spot");
        assert_eq!(run_end.title, "3 stages did not run");
        assert_eq!(run_end.why, "Log patterns, Metrics, Converge");
        assert_eq!(run_end.fix, BlindSpotFix::ResumeRun);
        assert!(record.blind_spots.iter().any(|b| b.id == "b1"));
        let incident = incident_row(&org, &inc).await;
        assert_eq!(
            (incident.rca_outcome, incident.rca_confidence),
            (None, None)
        );

        // A later finalize with more of the transcript keeps the first record.
        let more = reported(&ALL_STAGES, verdict(H1, "high", "root_cause_identified"));
        assert!(!end(&org, &run_id, &more, TurnResult::Persisted).await);
        let again = stored(&org, &run_id).await;
        assert_eq!(again.result, run.result);
        assert_eq!(again.state, RunState::Cancelled);
        assert_eq!((again.outcome, again.confidence), (None, None));
        assert_eq!(record_counts(&org), (0, 0, 0, 0));
    }

    /// The list's "Cancelled after N checks" reads the count the drawer and Resume use.
    #[tokio::test]
    async fn a_cancelled_run_stores_the_steps_a_resume_keeps_in_the_list_summary() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        cancel_write(&org, &run_id).await;
        let events = crate::ai_chat::fork::tests::three_steps();
        let kept = crate::ai_chat::fork::plan_resume(&events)
            .unwrap()
            .reused_steps;

        assert!(!end(&org, &run_id, &events, TurnResult::Cancelled).await);

        let summary = infra::table::rca_runs::decode::<serde_json::Value>(
            incident_row(&org, &inc).await.rca_summary.as_deref(),
        )
        .unwrap();
        assert_eq!(summary["reusable_steps"], kept);
    }

    #[tokio::test]
    async fn a_failed_run_gets_its_partial_record() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = ledger_session(&ALL_STAGES).events;

        // An agent error is never saved, so the run fails with its ledger as the partial record.
        assert!(end(&org, &run_id, &events, TurnResult::Error).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.as_ref().unwrap().code, ERROR_AGENT_ERROR);
        assert_eq!(
            (run.outcome.as_deref(), run.confidence.as_deref()),
            (None, None)
        );
        let record = record_of(&run);
        assert_eq!(
            record,
            expected_end(&events, false, run_end_time(&record)).record
        );
        assert_eq!(record.ledger.hypotheses.len(), 2);
        assert_eq!(
            (&record.verdict, &record.grade, &record.outcome),
            (&None, &None, &None)
        );
        assert!(record.blind_spots.iter().all(|b| b.id != "run_end"));
        assert_eq!(record_counts(&org), (0, 0, 0, 1));

        assert!(!end(&org, &run_id, &events, TurnResult::Persisted).await);
        assert_eq!(stored(&org, &run_id).await.result, run.result);
        assert_eq!(record_counts(&org), (0, 0, 0, 1), "counted once");
    }

    /// `rca_ledger_invalid_call_total{tool="submit_report"}` of one org.
    fn submit_defects(org: &str) -> u64 {
        RCA_LEDGER_INVALID_CALL_TOTAL
            .with_label_values(&[org, SUBMIT_REPORT])
            .get()
    }

    async fn complete_with(org: &str, run_id: &str, input: Value) -> (String, String) {
        let mut s = ledger_session(&ALL_STAGES);
        submit(&mut s, "prt_p1", "completed", input, 4_000);
        let ending = ending(org, run_id, &s.events).await;
        let transcript = decode_run(&s.events);
        let submitted = ending.with_report_ref(transcript.submit.as_ref().unwrap());
        let delivered = record_run_end_checked(
            &RunEndInput {
                submit: Some(&submitted),
                calls: &transcript.calls,
                tool_log: &transcript.tool_log,
                stages_run: &transcript.stages_run,
                ended_by: EndedBy::Agent,
                completed: true,
                steer_authors: &BTreeMap::new(),
                ended_at_us: now_micros(),
            },
            &GradeTrust::default(),
            &RunEndOptions {
                checks: Some(CheckContext::default()),
                max_band: None,
            },
        )
        .verdict
        .expect("a graded verdict");

        assert!(end(org, run_id, &s.events, TurnResult::Persisted).await);
        let record = record_of(&stored(org, run_id).await);
        assert_eq!(
            record.verdict.as_ref(),
            Some(&delivered),
            "the stored verdict is the delivered one"
        );
        (record.verdict.unwrap().report_ref, delivered.report_ref)
    }

    #[tokio::test]
    async fn a_top_level_report_ref_is_hoisted_and_counted_once() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut v = verdict(H1, "high", "root_cause_identified");
        v.as_object_mut().unwrap().remove("report_ref");
        let input = json!({"markdown": SECOND_REPORT, "verdict": v, "report_ref": "inc_x/rca/top"});
        let parsed = config::meta::oncall::rca_run::parse_submit(&input).unwrap();
        assert_eq!(parsed.defects, ["verdict.report_ref: taken from top level"]);
        assert_eq!(submit_defects(&org), 0);

        let (stored_ref, delivered_ref) = complete_with(&org, &run_id, input.clone()).await;
        assert_eq!(stored_ref, "inc_x/rca/top");
        assert_eq!(delivered_ref, "inc_x/rca/top");
        assert_eq!(submit_defects(&org), 1);

        let mut s = ledger_session(&ALL_STAGES);
        submit(&mut s, "prt_p1", "completed", input, 4_000);
        assert!(!end(&org, &run_id, &s.events, TurnResult::Persisted).await);
        assert_eq!(submit_defects(&org), 1, "a repeat finalize counts nothing");
    }

    #[tokio::test]
    async fn a_missing_report_ref_defaults_to_the_runs_reference() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut v = verdict(H1, "high", "root_cause_identified");
        v.as_object_mut().unwrap().remove("report_ref");

        let (stored_ref, delivered_ref) = complete_with(
            &org,
            &run_id,
            json!({"markdown": SECOND_REPORT, "verdict": v}),
        )
        .await;
        let default_ref = format!("{inc}/rca/{run_id}");
        assert_eq!(stored_ref, default_ref);
        assert_eq!(delivered_ref, default_ref);
        assert_eq!(
            submit_defects(&org),
            0,
            "the server fills report_ref itself"
        );
    }

    #[tokio::test]
    async fn a_missing_report_ref_is_not_counted_but_another_repair_is() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut v = verdict(H1, "high", "root_cause_identified");
        v.as_object_mut().unwrap().remove("report_ref");
        v.as_object_mut().unwrap().remove("claimed_confidence");
        let input = json!({"markdown": SECOND_REPORT, "verdict": v});
        let parsed = config::meta::oncall::rca_run::parse_submit(&input).unwrap();
        assert!(parsed.defects.iter().any(|d| d == REPORT_REF_FILLED));
        assert_eq!(parsed.defects.len(), 2, "{:?}", parsed.defects);

        complete_with(&org, &run_id, input).await;
        assert_eq!(submit_defects(&org), 1, "only the other repair counts");
    }

    #[tokio::test]
    async fn a_cut_impact_summary_counts_as_a_truncation_not_an_invalid_call() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut v = verdict(H1, "high", "root_cause_identified");
        v["impact"] = json!({"summary": "x".repeat(config::meta::oncall::rca_run::MAX_IMPACT_SUMMARY_CHARS + 40)});
        let input = json!({"markdown": SECOND_REPORT, "verdict": v});

        complete_with(&org, &run_id, input).await;
        assert_eq!(submit_defects(&org), 0);
        let truncated = RCA_LEDGER_TRUNCATED_TOTAL
            .with_label_values(&[org.as_str(), "verdict.impact.summary"])
            .get();
        assert_eq!(truncated, 1);
        assert_eq!(
            cut_field("timeline[3].text: cut to 500 characters"),
            "timeline.text"
        );
    }

    // ---- saves from the ledger (R10) and markdown-only submits (R9b) ----

    fn saved_total(org: &str, saved_by: SavedBy) -> u64 {
        RCA_RUNS_SAVED_TOTAL
            .with_label_values(&[org, saved_by.as_str()])
            .get()
    }

    fn without_report_total(org: &str) -> u64 {
        RCA_RUNS_WITHOUT_REPORT_TOTAL
            .with_label_values(&[org])
            .get()
    }

    /// [checked_session] with h1 re-recorded as `status` and the given check results.
    fn session_with_h1(status: &str, results: [&str; 4]) -> Session {
        let mut s = checked_session(&ALL_STAGES);
        let mut h1 = hypothesis(
            "h1",
            H1,
            status,
            vec![
                item("e1", "SearchSQL", SQL_ERRORS, "supports", "decisive"),
                item("e2", "PrometheusRangeQuery", PROMQL, "supports", "decisive"),
                presence_item(),
            ],
        );
        h1["checks"] = ["temporal_precedence", "path", "amplifier", "silence"]
            .iter()
            .zip(results)
            .zip(["e1", "e1", "e1", "e5"])
            .map(|((check, result), id)| {
                json!({"check": check, "result": result, "evidence_ids": [id]})
            })
            .collect();
        record_part(&mut s, "prt_h1d", h1, 3_300);
        s
    }

    /// The verdict and grade `deliver` hands the on-call ladder: a medium verdict that pages.
    fn assert_saved_paging(record: &RcaRunRecord, run: &str) {
        let verdict = record.verdict.as_ref().expect("a delivered verdict");
        assert_eq!(verdict.confidence, Confidence::Medium, "{run}");
        assert_eq!(
            verdict.page_recommendation.action,
            PageAction::Page,
            "{run}"
        );
        let grade = record.grade.as_ref().expect("a delivered grade");
        assert_eq!(grade.band, Confidence::Medium, "{run}");
    }

    #[tokio::test]
    async fn a_timed_out_run_is_saved_from_its_ledger_capped_at_medium() {
        use config::meta::oncall::rca_run::{OutcomeReason, RcaOutcome};

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = checked_session(&ALL_STAGES).events;
        assert!(decode_run(&events).submit.is_none());

        // A batch that may still commit the report defers the save to the sweeper.
        let unsettled = RunEnd {
            settled: false,
            ..ending(&org, &run_id, &events).await
        };
        assert!(!unsettled.end(TurnResult::Timeout, "turn-1", None).await);
        assert_eq!(stored(&org, &run_id).await.state, RunState::Running);
        assert_eq!(saved_total(&org, SavedBy::TurnTimeout), 0);

        assert!(end(&org, &run_id, &events, TurnResult::Timeout).await);
        assert_saved_paging(&record_of(&stored(&org, &run_id).await), "incident");

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        let report = run.report.clone().unwrap();
        assert!(
            report.starts_with(&format!(
                "# Analysis of incident {inc}\n\n## Saved at the time limit\n\nThe analysis hit its time limit"
            )),
            "{report}"
        );
        assert!(report.contains(&format!(
            "### Supported causes\n\n- **{H1}** (root cause, medium confidence) · evidence e1, e2, e5\n"
        )));
        assert!(report.contains(&format!("### Not confirmed\n\n- **{H2}** (ruled out)")));
        assert!(
            report.contains("### Not checked\n\n- **Trace sampling at 1%**: Few traces kept\n")
        );

        let record = record_of(&run);
        assert_eq!(record.saved_by, Some(SavedBy::TurnTimeout));
        assert_eq!(record.verdict_source, Some(VerdictSource::Ledger));
        let grade = record.grade.as_ref().unwrap();
        assert_eq!(
            (grade.graded, grade.band),
            (Confidence::High, Confidence::Medium),
            "graded high, saved at medium"
        );
        assert_eq!(
            (record.outcome, record.outcome_reason),
            (
                Some(RcaOutcome::RootCauseIdentified),
                Some(OutcomeReason::RootCauseGraded)
            ),
            "the outcome is derived from the capped band"
        );
        let verdict = record.verdict.as_ref().unwrap();
        assert_eq!(verdict.probable_cause, H1);
        assert_eq!(verdict.confidence, Confidence::Medium);
        assert_eq!(verdict.page_recommendation.action, PageAction::Page);
        assert!(
            verdict
                .page_recommendation
                .reason
                .starts_with("The analysis hit its time limit")
        );
        assert_eq!(verdict.report_ref, inc);
        assert_eq!(run.confidence.as_deref(), Some("medium"));

        assert_eq!(saved_total(&org, SavedBy::TurnTimeout), 1);
        assert_eq!(saved_total(&org, SavedBy::NoSubmit), 0);
        assert_eq!(without_report_total(&org), 0, "a saved run has a report");
        assert!(!end(&org, &run_id, &events, TurnResult::Timeout).await);
        assert_eq!(
            saved_total(&org, SavedBy::TurnTimeout),
            1,
            "a repeat finalize counts nothing"
        );
    }

    #[tokio::test]
    async fn a_clean_turn_without_a_submit_is_saved_and_says_so() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        assert!(
            end(
                &org,
                &run_id,
                &checked_session(&ALL_STAGES).events,
                TurnResult::Persisted
            )
            .await
        );
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        let report = run.report.clone().unwrap();
        assert!(
            report.contains("## Saved without a submitted report\n\nThe analysis ended without submitting a report."),
            "{report}"
        );
        let record = record_of(&run);
        assert_eq!(record.saved_by, Some(SavedBy::NoSubmit));
        assert!(
            record
                .verdict
                .unwrap()
                .page_recommendation
                .reason
                .starts_with("The analysis ended without submitting")
        );
        assert_eq!(
            (
                saved_total(&org, SavedBy::NoSubmit),
                saved_total(&org, SavedBy::TurnTimeout)
            ),
            (1, 0)
        );
    }

    #[tokio::test]
    async fn a_failed_turn_or_a_ledger_without_hypotheses_still_fails() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = checked_session(&ALL_STAGES).events;
        let mut failed = ending(&org, &run_id, &events).await;
        failed.turn_error = Some("provider_error".to_string());
        assert!(failed.end(TurnResult::Persisted, "turn-1", None).await);
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, ERROR_AGENT_ERROR);
        assert_eq!(without_report_total(&org), 1);

        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        assert!(
            end(
                &org,
                &run_id,
                &without_report(rca_session()),
                TurnResult::Timeout
            )
            .await
        );
        let run = stored(&org, &run_id).await;
        assert_eq!(
            run.error.unwrap().code,
            ERROR_TIMEOUT,
            "no hypothesis, nothing to save"
        );
        assert_eq!(saved_total(&org, SavedBy::TurnTimeout), 0);
    }

    #[tokio::test]
    async fn a_saved_report_names_only_the_causes_that_survived_their_checks() {
        use config::meta::oncall::rca_run::RcaOutcome;

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut s = session_with_h1("root_cause", ["pass", "fail", "pass", "pass"]);
        let mut h3 = hypothesis(
            "h3",
            "The pool size was halved",
            "root_cause",
            vec![item(
                "e5",
                "PrometheusRangeQuery",
                PROMQL,
                "supports",
                "decisive",
            )],
        );
        h3["checks"] = ["temporal_precedence", "path", "amplifier", "silence"]
            .iter()
            .map(|check| json!({"check": check, "result": "pass", "evidence_ids": ["e5"]}))
            .collect();
        record_part(&mut s, "prt_h3", h3, 3_400);

        assert!(end(&org, &run_id, &s.events, TurnResult::Timeout).await);

        let run = stored(&org, &run_id).await;
        let report = run.report.clone().unwrap();
        assert!(report.contains("### Supported causes\n\n- **The pool size was halved** (root cause, medium confidence) · evidence e5\n"), "{report}");
        assert!(report.contains(&format!(
            "### Ruled out by a disproof check\n\n- **{H1}**: ruled out by the path check\n"
        )));
        let record = record_of(&run);
        let verdict = record.verdict.as_ref().unwrap();
        assert_eq!(
            verdict.probable_cause, "The pool size was halved",
            "never the failed root"
        );
        assert_eq!(record.outcome, Some(RcaOutcome::RootCauseIdentified));
        assert_eq!(record.grade.as_ref().unwrap().band, Confidence::Medium);
    }

    #[tokio::test]
    async fn a_saved_report_without_an_eligible_root() {
        use config::meta::oncall::rca_run::{OutcomeReason, RcaOutcome};

        let _db = db().await;
        let cases = [
            (
                "contributing",
                ["pass"; 4],
                H1,
                RcaOutcome::ContributingFactor,
                OutcomeReason::ContributingGraded,
            ),
            (
                "untested",
                ["pass"; 4],
                "cause unknown",
                RcaOutcome::Inconclusive,
                OutcomeReason::NoConfirmedCause,
            ),
            (
                "root_cause",
                ["fail", "pass", "pass", "pass"],
                "cause unknown",
                RcaOutcome::Inconclusive,
                OutcomeReason::NoConfirmedCause,
            ),
        ];
        for (status, results, cause, outcome, reason) in cases {
            let (org, inc) = new_incident(None).await;
            let run_id = start(&org, &inc, RunTrigger::Manual).await;
            let events = session_with_h1(status, results).events;
            assert!(end(&org, &run_id, &events, TurnResult::Timeout).await);
            let run = stored(&org, &run_id).await;
            assert_eq!(run.state, RunState::Completed, "{status}");
            let record = record_of(&run);
            assert_eq!(
                record.verdict.as_ref().unwrap().probable_cause,
                cause,
                "{status}"
            );
            assert_eq!(
                (record.outcome, record.outcome_reason),
                (Some(outcome), Some(reason)),
                "{status}"
            );
            let report = run.report.unwrap();
            if cause == "cause unknown" {
                assert!(
                    report.contains("### Supported causes\n\nNone: the cause is unknown.\n"),
                    "{report}"
                );
            }
        }
    }

    #[tokio::test]
    async fn a_saved_report_names_a_weak_cause_tentative_and_cites_only_verified_evidence() {
        use config::meta::oncall::rca_run::{OutcomeReason, RcaOutcome};

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        // A resend merges by evidence id, so the fixture's decisive h1 record (prt_h1b) would
        // stay cited; it fails here instead, leaving h1 weak.
        let mut s = complete_read_session(&ALL_STAGES);
        for e in s
            .events
            .iter_mut()
            .filter(|e| e.data["part"]["id"] == "prt_h1b")
        {
            e.data["part"]["state"]["status"] = json!("error");
        }
        let mut h1 = hypothesis(
            "h1",
            H1,
            "root_cause",
            vec![
                item("e1", "SearchSQL", SQL_ERRORS, "supports", "supporting"),
                item("e4", "SearchSQL", SQL_FAILED, "supports", "supporting"),
                presence_item(),
            ],
        );
        h1["checks"] = json!([
            {"check": "temporal_precedence", "result": "pass", "evidence_ids": ["e1"]},
            {"check": "path", "result": "pass", "evidence_ids": ["e1"]},
            {"check": "amplifier", "result": "pass", "evidence_ids": ["e1"]},
            {"check": "silence", "result": "pass", "evidence_ids": ["e5"]},
        ]);
        record_part(&mut s, "prt_h1w", h1, 3_300);

        assert!(end(&org, &run_id, &s.events, TurnResult::Timeout).await);

        let run = stored(&org, &run_id).await;
        let record = record_of(&run);
        assert_eq!(
            (record.outcome, record.outcome_reason),
            (
                Some(RcaOutcome::Inconclusive),
                Some(OutcomeReason::CauseBelowMedium)
            )
        );
        let report = run.report.unwrap();
        assert!(
            report.contains(&format!(
                "### Supported causes\n\n- **{H1}** (root cause, tentative: low confidence) · evidence e1, e5\n"
            )),
            "{report}"
        );
        assert!(!report.contains("e4"), "e4 never ran: {report}");
    }

    #[tokio::test]
    async fn a_saved_report_with_contributing_causes_names_the_graded_one() {
        use config::meta::oncall::rca_run::RcaOutcome;

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut s = session_with_h1("contributing", ["pass"; 4]);
        let mut h3 = hypothesis(
            "h3",
            "The pool size was halved",
            "contributing",
            vec![
                item("e1", "SearchSQL", SQL_ERRORS, "supports", "decisive"),
                presence_item(),
            ],
        );
        h3["checks"] = ["temporal_precedence", "path", "amplifier", "silence"]
            .iter()
            .zip(["e1", "e1", "e1", "e5"])
            .map(|(check, id)| json!({"check": check, "result": "pass", "evidence_ids": [id]}))
            .collect();
        record_part(&mut s, "prt_h3", h3, 3_400);

        assert!(end(&org, &run_id, &s.events, TurnResult::Timeout).await);

        let run = stored(&org, &run_id).await;
        let record = record_of(&run);
        assert_eq!(record.outcome, Some(RcaOutcome::ContributingFactor));
        assert_eq!(
            record.grade.as_ref().unwrap().subject_id.as_deref(),
            Some("h1")
        );
        assert_eq!(record.verdict.as_ref().unwrap().probable_cause, H1);
        let report = run.report.unwrap();
        let supported = report
            .split("### Supported causes")
            .nth(1)
            .and_then(|rest| rest.split("\n### ").next())
            .unwrap();
        assert!(supported.contains(H1), "{report}");
        assert!(
            !supported.contains("The pool size was halved"),
            "the grader scored only the earliest: {report}"
        );
        let unconfirmed = report.split("### Not confirmed").nth(1).unwrap();
        assert!(
            unconfirmed.contains("- **The pool size was halved** (contributing)"),
            "{report}"
        );
    }

    #[tokio::test]
    async fn the_delivered_verdict_is_the_graded_cause_and_pages_when_the_named_cause_failed() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut s = session_with_h1("root_cause", ["pass", "fail", "pass", "pass"]);
        let mut h3 = hypothesis(
            "h3",
            "The pool size was halved",
            "root_cause",
            vec![
                item("e1", "SearchSQL", SQL_ERRORS, "supports", "decisive"),
                presence_item(),
            ],
        );
        h3["checks"] = ["temporal_precedence", "path", "amplifier", "silence"]
            .iter()
            .zip(["e1", "e1", "e1", "e5"])
            .map(|(check, id)| json!({"check": check, "result": "pass", "evidence_ids": [id]}))
            .collect();
        record_part(&mut s, "prt_h3", h3, 3_400);
        let mut v = verdict(H1, "high", "root_cause_identified");
        v["page_recommendation"] = json!({"action": "suppress", "reason": "it is the pool"});
        submit(
            &mut s,
            "prt_p1",
            "completed",
            json!({"markdown": SECOND_REPORT, "verdict": v}),
            4_000,
        );

        assert!(end(&org, &run_id, &s.events, TurnResult::Persisted).await);

        let record = record_of(&stored(&org, &run_id).await);
        let delivered = record.verdict.as_ref().unwrap();
        assert_eq!(delivered.probable_cause, "The pool size was halved");
        assert_eq!(delivered.page_recommendation.action, PageAction::Page);
        let agent = record.agent_verdict.as_ref().unwrap();
        assert_eq!(
            (
                agent.probable_cause.as_str(),
                agent.page_recommendation.action
            ),
            (H1, PageAction::Suppress)
        );
    }

    #[tokio::test]
    async fn a_cancel_that_wins_the_race_leaves_no_saved_report() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = checked_session(&ALL_STAGES).events;
        let loaded = ending(&org, &run_id, &events).await;
        cancel_write(&org, &run_id).await;

        assert!(!loaded.end(TurnResult::Timeout, "turn-1", None).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Cancelled);
        assert_eq!(run.report, None);
        assert_eq!(saved_total(&org, SavedBy::TurnTimeout), 0);
        assert_eq!(
            completes(&timeline(&org, &inc).await),
            0,
            "nothing delivered"
        );
    }

    #[tokio::test]
    async fn an_alert_run_is_saved_with_the_capped_band() {
        let _db = db().await;
        let org = format!("rca_{}", runs_table::new_run_id().to_lowercase());
        let subject = SubjectRef::new(config::meta::oncall::SubjectType::Alert, "al_1", 1);
        let rca_runs::StartOutcome::Started { run_id } = rca_runs::start_run(rca_runs::StartRun {
            org_id: org.clone(),
            subject: RunSubject::Alert {
                alert_id: "al_1".to_string(),
                incident_id: None,
            },
            trigger: RunTrigger::OncallPage,
            mode: RunMode::Fresh,
            started_by: "system".to_string(),
            guidance: None,
            skip_cooldown: true,
            oncall_subjects: Some(serde_json::to_value([&subject]).unwrap()),
            context_used: None,
        })
        .await
        .unwrap() else {
            panic!("the alert run did not start");
        };

        assert!(
            end(
                &org,
                &run_id,
                &checked_session(&ALL_STAGES).events,
                TurnResult::Timeout
            )
            .await
        );

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert!(
            run.report
                .as_deref()
                .unwrap()
                .starts_with("# Analysis of alert al_1\n")
        );
        assert_eq!(run.confidence.as_deref(), Some("medium"));
        let record = record_of(&run);
        assert_eq!(record.saved_by, Some(SavedBy::TurnTimeout));
        assert_eq!(record.verdict.as_ref().unwrap().probable_cause, H1);
        assert_eq!(saved_total(&org, SavedBy::TurnTimeout), 1);
        assert_saved_paging(&record, "alert");
    }

    #[tokio::test]
    async fn a_markdown_only_submit_keeps_its_markdown_and_gets_the_ledgers_verdict() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let mut s = checked_session(&ALL_STAGES);
        submit(
            &mut s,
            "prt_p1",
            "completed",
            json!({"markdown": SECOND_REPORT}),
            4_000,
        );

        assert!(end(&org, &run_id, &s.events, TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(
            run.report.as_deref(),
            Some(SECOND_REPORT),
            "the agent's markdown is kept"
        );
        let record = record_of(&run);
        assert_eq!(
            (record.saved_by, record.verdict_source),
            (None, Some(VerdictSource::Ledger))
        );
        let verdict = record.verdict.as_ref().unwrap();
        assert_eq!(verdict.probable_cause, H1);
        assert_eq!(verdict.confidence, Confidence::Medium);
        assert_eq!(verdict.page_recommendation.action, PageAction::Page);
        assert_eq!(record.grade.as_ref().unwrap().graded, Confidence::High);
        assert_eq!(
            record.grade.as_ref().unwrap().band,
            Confidence::Medium,
            "the band delivered to the ladder"
        );
        assert_eq!(
            saved_total(&org, SavedBy::NoSubmit),
            0,
            "a submit is no save"
        );
        assert_eq!(
            submit_defects(&org),
            1,
            "the missing verdict is still a submit defect"
        );
    }

    /// R9b: o2-ai's persisted `submit_report` parts, strict and repaired, read through the
    /// ledger decoder as the finalizer reads them.
    #[test]
    fn persisted_submit_parts_decode_with_their_defects_and_a_safe_page() {
        let parts: Map<String, Value> = serde_json::from_str(include_str!(
            "../../../config/src/meta/oncall/rca_run/testdata/submit_repairs.json"
        ))
        .unwrap();
        let hoisted = "verdict.probable_cause: taken from top level";
        let cases: [(&str, &[&str], Option<&str>); 7] = [
            ("strict_valid", &[], Some("cause unknown")),
            (
                "string_verdict",
                &["verdict: was a JSON string"],
                Some("cause unknown"),
            ),
            (
                "invalid_nested_cause_top_level_fallback",
                &[hoisted],
                Some("The pool ran dry after the deploy."),
            ),
            (
                "whitespace_cause_top_level_fallback",
                &[hoisted],
                Some("The pool ran dry."),
            ),
            (
                "timeline_25_entries",
                &["timeline: 5 entries over 20 dropped"],
                Some("cause unknown"),
            ),
            (
                "missing_claimed_confidence",
                &["verdict.claimed_confidence: missing, used low"],
                Some("cause unknown"),
            ),
            ("markdown_only", &["verdict: missing"], None),
        ];
        assert_eq!(parts.len(), cases.len(), "every persisted part has a case");
        for (name, defects, cause) in cases {
            let mut part = parts[name].clone();
            part["state"]["time"] = json!({"start": T + 4_000, "end": T + 4_001});
            let mut s = ledger_session(&ALL_STAGES);
            s.part("msg_a1", part);
            let submit = decode_run(&s.events)
                .submit
                .unwrap_or_else(|| panic!("{name}: no submit"));
            assert_eq!(submit.defects, defects, "{name}");
            let verdict = submit.verdict.as_ref();
            assert_eq!(verdict.map(|v| v.probable_cause.as_str()), cause, "{name}");
            if let Some(v) = verdict {
                assert_eq!(v.page_recommendation.action, PageAction::Page, "{name}");
            }
            assert!(submit.timeline.len() <= 20, "{name}");
        }
    }

    fn continuation(org_id: &str, run_id: &str, incident_id: &str) -> RcaTurnRun {
        RcaTurnRun {
            org_id: org_id.to_string(),
            run_id: run_id.to_string(),
            subject: RunSubject::Incident(incident_id.to_string()),
            trigger: RunTrigger::Manual,
            mode: RunMode::Fresh,
            context: json!({}),
            session_id: Some("0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b".to_string()),
            reuse_key: None,
        }
    }

    /// The first interruption records one continuation instead of failing the run.
    #[tokio::test]
    async fn a_first_interruption_records_one_continuation() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = without_report(rca_session());
        let ending = ending(&org, &run_id, &events).await;

        tokio::time::timeout(
            Duration::from_secs(60),
            ending.end(
                TurnResult::Interrupted,
                "turn-1",
                Some(continuation(&org, &run_id, &inc)),
            ),
        )
        .await
        .expect("the continuation attempt ends");

        let run = stored(&org, &run_id).await;
        assert_eq!(run.continuations, 1);
        // No agent answers here: the continuation fails `interrupted` and keeps its start code.
        let details = run
            .error
            .and_then(|error| error.details)
            .unwrap_or_default();
        assert!(
            [
                admission::TURN_LIMIT,
                ERROR_CREDENTIALS,
                ERROR_AGENT_UNAVAILABLE,
                ERROR_BUSY,
                ERROR_AGENT_ERROR,
            ]
            .iter()
            .any(|code| details.contains(code)),
            "{details}"
        );
    }

    /// A second interruption fails the run `interrupted` and starts nothing.
    #[tokio::test]
    async fn a_second_interruption_fails_the_run_interrupted() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let counted = RunUpdate {
            continuations_inc: true,
            ..Default::default()
        };
        assert!(rca_runs::update_run(&org, &run_id, counted).await.unwrap());
        let events = without_report(rca_session());

        let ended = ending(&org, &run_id, &events)
            .await
            .end(
                TurnResult::Interrupted,
                "turn-2",
                Some(continuation(&org, &run_id, &inc)),
            )
            .await;

        assert!(ended);
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, ERROR_INTERRUPTED);
        assert_eq!(run.continuations, 1);
    }

    /// The first turn replaces `context_used`; an on-call page run's key must survive it.
    #[tokio::test]
    async fn a_first_turn_keeps_the_reuse_key_beside_its_toolsets() {
        let _db = db().await;
        let org = format!("rca_{}", runs_table::new_run_id().to_lowercase());
        let subject = || RunSubject::Alert {
            alert_id: "al_1".to_string(),
            incident_id: None,
        };
        let rca_runs::StartOutcome::Started { run_id } = rca_runs::start_run(rca_runs::StartRun {
            org_id: org.clone(),
            subject: subject(),
            trigger: RunTrigger::OncallPage,
            mode: RunMode::Fresh,
            started_by: "system".to_string(),
            guidance: None,
            skip_cooldown: true,
            oncall_subjects: None,
            context_used: Some(json!({"reuse_key": "k1"})),
        })
        .await
        .unwrap() else {
            panic!("the alert run did not start");
        };
        let run = RcaTurnRun {
            org_id: org.clone(),
            run_id: run_id.clone(),
            subject: subject(),
            trigger: RunTrigger::OncallPage,
            mode: RunMode::Fresh,
            context: json!({}),
            session_id: None,
            reuse_key: Some("k1".to_string()),
        };
        let prompt = RcaPrompt::Initial {
            trigger: RunTrigger::OncallPage,
            subject: RcaPromptSubject::Alert {
                name: "cpu_high".to_string(),
                stream: "default".to_string(),
            },
            guidance: None,
        };
        // No agent here: the turn stops at its credentials, after its first write.
        let started = tokio::time::timeout(Duration::from_secs(60), start_rca_turn(run, prompt))
            .await
            .expect("the start ends");
        assert!(started.is_err());

        let used = stored(&org, &run_id).await.context_used.unwrap();
        assert_eq!(used["reuse_key"], "k1");
        assert!(used.get("toolsets").is_some(), "{used}");
    }

    #[tokio::test]
    async fn a_resumed_runs_live_counts_go_on_from_the_copied_steps() {
        use crate::ai_chat::fork::tests::{THREE_STEPS_CUT, three_steps};

        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Resume).await;
        let events = three_steps();
        let cut = THREE_STEPS_CUT as usize;
        let copied = project_rca_thread(&events[..=cut], &[], false, false);
        let fork = ForkedSession {
            session_id: "0195a1b2-c3d4-7e5f-8a9b-f0e4ed000002".to_string(),
            resumed_from: json!({"run_id": "source", "steps": 2}),
            reused: copied.stats.clone(),
            stage: copied.steps.last().and_then(|step| step.stage.clone()),
        };
        let run = RcaTurnRun {
            trigger: RunTrigger::Resume,
            session_id: None,
            ..continuation(&org, &run_id, &inc)
        };
        // No agent here: the turn stops at its credentials, after its first write.
        let started = tokio::time::timeout(
            Duration::from_secs(60),
            start_forked_rca_turn(run, fork, fresh_prompt(&inc)),
        )
        .await
        .expect("the start ends");
        assert!(started.is_err());

        let row = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        let before = Tally::resumed(&row).patch().stats.unwrap();
        assert_eq!(
            (before.steps, before.tool_calls),
            (Some(2), Some(copied.stats.tool_calls))
        );

        // The resumed turn redoes the third step.
        let mut tally = Tally::resumed(&row);
        tally.apply(Progress::of(&events[cut + 1..]));
        let live = tally.patch();
        let total = project_rca_thread(&events, &[], false, false).stats;
        let stats = live.stats.unwrap();
        assert_eq!(total.steps, 3);
        assert_eq!(
            (stats.steps, stats.tool_calls),
            (Some(total.steps), Some(total.tool_calls)),
            "live counts are the final ones"
        );
        assert_eq!(live.stage.as_deref(), Some("changes"));
    }

    fn fresh_prompt(incident_id: &str) -> RcaPrompt {
        RcaPrompt::Initial {
            trigger: RunTrigger::Resume,
            subject: RcaPromptSubject::Incident {
                id: incident_id.to_string(),
                title: "checkout errors".to_string(),
                alerts: 1,
                severity: "P2".to_string(),
            },
            guidance: None,
        }
    }

    /// The incident became a case after the session was copied: the copy may hold history.
    #[tokio::test]
    async fn a_resume_on_a_case_marked_after_the_copy_starts_a_fresh_session() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Resume).await;
        let fork = ForkedSession {
            session_id: "0195a1b2-c3d4-7e5f-8a9b-f0e4ed000003".to_string(),
            resumed_from: json!({"run_id": "source", "steps": 2}),
            reused: ThreadStats::default(),
            stage: Some("changes".to_string()),
        };
        infra::table::alert_incidents::mark_security_case(&org, &inc)
            .await
            .unwrap();
        let run = RcaTurnRun {
            trigger: RunTrigger::Resume,
            session_id: None,
            ..continuation(&org, &run_id, &inc)
        };

        // No agent here: the turn stops at its credentials, after its first write.
        let started = tokio::time::timeout(
            Duration::from_secs(60),
            start_forked_rca_turn(run, fork, fresh_prompt(&inc)),
        )
        .await
        .expect("the start ends");
        assert!(started.is_err());

        let row = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        let session = row.session_id.expect("the start saved its session");
        assert_ne!(session, "0195a1b2-c3d4-7e5f-8a9b-f0e4ed000003");
        let used: Value = runs_table::decode(row.context_used.as_deref()).unwrap();
        assert_eq!(used["history_reads_allowed"], false);
        assert!(used.get("resumed_from").is_none());
        assert_eq!(row.stage, None, "nothing copied is carried over");
    }

    // ---- the health probe ----

    /// A probe that never answers gives up after [HEALTH_CHECK_TIMEOUT].
    #[tokio::test(start_paused = true)]
    async fn a_health_probe_that_never_answers_is_agent_unavailable() {
        let began = Instant::now();
        let result = probe_health(std::future::pending::<anyhow::Result<HealthResponse>>()).await;
        assert_eq!(began.elapsed(), HEALTH_CHECK_TIMEOUT);
        assert_eq!(
            result,
            Err(RcaTurnError::AgentUnavailable(
                "health check timed out".to_string()
            ))
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_health_probe_answer_decides_before_the_deadline() {
        let refused = probe_health(async {
            Err::<HealthResponse, _>(anyhow::anyhow!("503 Service Unavailable"))
        });
        assert_eq!(
            refused.await,
            Err(RcaTurnError::AgentUnavailable(
                "503 Service Unavailable".to_string()
            ))
        );
        let began = Instant::now();
        let late_ok = probe_health(async {
            tokio::time::sleep(HEALTH_CHECK_TIMEOUT - Duration::from_millis(1)).await;
            Ok::<_, anyhow::Error>(health("healthy"))
        });
        assert_eq!(late_ok.await, Ok(()));
        assert!(began.elapsed() < HEALTH_CHECK_TIMEOUT);
    }

    fn health(status: &str) -> HealthResponse {
        serde_json::from_value(json!({ "status": status })).unwrap()
    }

    #[tokio::test]
    async fn a_200_health_answer_that_reports_unhealthy_is_agent_unavailable() {
        let unhealthy = probe_health(async { Ok::<_, anyhow::Error>(health("unhealthy")) });
        assert_eq!(
            unhealthy.await,
            Err(RcaTurnError::AgentUnavailable(
                "health check answered but the agent is not healthy".to_string()
            ))
        );
        let ok = probe_health(async { Ok::<_, anyhow::Error>(health("ok")) });
        assert_eq!(ok.await, Ok(()));
    }

    // ---- the continuation's start retries ----

    fn started() -> TurnStarted {
        TurnStarted {
            session_id: "0195a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b".to_string(),
            turn_id: "turn-2".to_string(),
        }
    }

    fn unreachable() -> RcaTurnError {
        RcaTurnError::AgentUnavailable("connection refused".to_string())
    }

    /// The gaps between the start attempts, as the paused clock saw them.
    fn gaps(attempts: &[Instant]) -> Vec<Duration> {
        attempts.windows(2).map(|w| w[1] - w[0]).collect()
    }

    /// Each gap is its backoff wait plus at most the time the run re-read took.
    fn assert_waits(gaps: &[Duration], waits: &[Duration]) {
        assert_eq!(gaps.len(), waits.len(), "{gaps:?}");
        for (gap, wait) in gaps.iter().zip(waits) {
            assert!(
                *gap >= *wait && *gap < *wait + Duration::from_secs(3),
                "{gaps:?}"
            );
        }
    }

    /// 10x time: auto-advance fires the DB acquire timeout; faster makes CI stalls false backoffs.
    fn fast_clock() -> tokio::task::JoinHandle<()> {
        tokio::spawn(async {
            loop {
                std::thread::sleep(Duration::from_millis(1));
                tokio::time::advance(Duration::from_millis(10)).await;
            }
        })
    }

    #[tokio::test(start_paused = true)]
    async fn an_unreachable_agent_is_retried_after_each_backoff_wait() {
        let clock = fast_clock();
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let attempts: Arc<Mutex<Vec<Instant>>> = Arc::default();
        let log = attempts.clone();
        let ending = ending(&org, &run_id, &without_report(rca_session())).await;

        let result = ending
            .start_continuation(
                continuation(&org, &run_id, &inc),
                move |_run| {
                    let mut log = log.lock();
                    log.push(Instant::now());
                    std::future::ready(if log.len() < 3 {
                        Err(unreachable())
                    } else {
                        Ok(started())
                    })
                },
                || true,
            )
            .await;

        assert_eq!(result, Ok(Some(started())));
        assert_waits(&gaps(&attempts.lock()), &CONTINUATION_RETRY_BACKOFF[..2]);
        assert_eq!(stored(&org, &run_id).await.state, RunState::Running);
        clock.abort();
    }

    /// When every wait is spent, the run fails `interrupted` with the start's code.
    #[tokio::test(start_paused = true)]
    async fn a_continuation_that_never_reaches_the_agent_fails_interrupted() {
        let clock = fast_clock();
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let attempts: Arc<Mutex<Vec<Instant>>> = Arc::default();
        let log = attempts.clone();
        let mut ending = ending(&org, &run_id, &without_report(rca_session())).await;

        let ended = ending
            .resume_with(
                continuation(&org, &run_id, &inc),
                "turn-1",
                move |_run| {
                    log.lock().push(Instant::now());
                    std::future::ready(Err(unreachable()))
                },
                || true,
            )
            .await;

        assert_eq!(ended, Some(true));
        assert_eq!(attempts.lock().len(), CONTINUATION_RETRY_BACKOFF.len() + 1);
        assert_waits(&gaps(&attempts.lock()), &CONTINUATION_RETRY_BACKOFF);
        let run = stored(&org, &run_id).await;
        clock.abort();
        assert_eq!(run.state, RunState::Failed);
        let error = run.error.unwrap();
        assert_eq!(
            error.code, ERROR_INTERRUPTED,
            "earlier turns stay resumable"
        );
        assert!(
            error
                .details
                .as_deref()
                .is_some_and(|details| details.contains(ERROR_AGENT_UNAVAILABLE)),
            "{error:?}"
        );
        assert_eq!(run.continuations, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_cancel_during_the_wait_stops_the_retries() {
        let clock = fast_clock();
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let attempts = Arc::new(Mutex::new(0));
        let count = attempts.clone();
        let mut ending = ending(&org, &run_id, &without_report(rca_session())).await;
        let (cancel_org, cancel_run) = (org.clone(), run_id.clone());

        let ended = ending
            .resume_with(
                continuation(&org, &run_id, &inc),
                "turn-1",
                move |_run| {
                    *count.lock() += 1;
                    let (org, run_id) = (cancel_org.clone(), cancel_run.clone());
                    // The user cancels while the agent is unreachable.
                    async move {
                        cancel_write(&org, &run_id).await;
                        Err(unreachable())
                    }
                },
                || true,
            )
            .await;

        assert_eq!(ended, Some(false));
        assert_eq!(*attempts.lock(), 1, "no start after the run ended");
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Cancelled);
        assert_eq!(run.error, None);
        let stats = run.stats.unwrap();
        assert_eq!(
            (stats.steps, stats.tool_calls),
            (Some(3), Some(VISIBLE_TOOL_CALLS)),
            "the final counts are written"
        );
        assert!(failures(&timeline(&org, &inc).await).is_empty());
        clock.abort();
    }

    /// Every scheduler node may sweep the same lost turn; only the first claim continues it.
    #[tokio::test]
    async fn two_nodes_ending_one_lost_turn_start_one_continuation() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = without_report(rca_session());
        let nodes = [
            ending(&org, &run_id, &events).await,
            ending(&org, &run_id, &events).await,
        ];
        let starts = Arc::new(Mutex::new(0));

        for mut node in nodes {
            let count = starts.clone();
            let ended = node
                .resume_with(
                    continuation(&org, &run_id, &inc),
                    "turn-1",
                    move |_run| {
                        *count.lock() += 1;
                        std::future::ready(Ok(started()))
                    },
                    || true,
                )
                .await;
            assert_eq!(ended, Some(false));
        }

        assert_eq!(*starts.lock(), 1, "the second claim starts nothing");
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Running);
        assert_eq!(run.continuations, 1);
    }

    // Real clock: even the 10x fast_clock turns a 500 ms CI stall into a false 5 s backoff.
    #[tokio::test]
    async fn other_start_errors_fail_the_continuation_at_once() {
        let _db = db().await;
        for (error, can_retry, code) in [
            (RcaTurnError::Busy, true, "busy"),
            (RcaTurnError::TurnLimit, true, "turn_limit"),
            (
                RcaTurnError::Credentials("no SA".to_string()),
                true,
                ERROR_CREDENTIALS,
            ),
            (unreachable(), false, ERROR_AGENT_UNAVAILABLE),
        ] {
            let (org, inc) = new_incident(None).await;
            let run_id = start(&org, &inc, RunTrigger::Manual).await;
            let attempts = Arc::new(Mutex::new(0));
            let count = attempts.clone();
            let mut ending = ending(&org, &run_id, &without_report(rca_session())).await;
            let began = Instant::now();

            let ended = ending
                .resume_with(
                    continuation(&org, &run_id, &inc),
                    "turn-1",
                    |_run| {
                        *count.lock() += 1;
                        std::future::ready(Err(error.clone()))
                    },
                    || can_retry,
                )
                .await;

            assert_eq!(ended, Some(true), "{error:?}");
            assert_eq!(*attempts.lock(), 1, "{error:?}");
            assert!(
                began.elapsed() < CONTINUATION_RETRY_BACKOFF[0],
                "{error:?}: no wait, took {:?}",
                began.elapsed()
            );
            let run = stored(&org, &run_id).await;
            assert_eq!(run.state, RunState::Failed, "{error:?}");
            let stored_error = run.error.unwrap();
            assert_eq!(stored_error.code, ERROR_INTERRUPTED, "{error:?}");
            assert!(
                stored_error
                    .details
                    .as_deref()
                    .is_some_and(|details| details.contains(code)),
                "{stored_error:?}"
            );
        }
    }

    #[tokio::test]
    async fn a_continuation_rechecks_that_its_run_is_live() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        cancel_write(&org, &run_id).await;

        let started = start_rca_turn(continuation(&org, &run_id, &inc), RcaPrompt::Continue).await;

        assert!(
            matches!(started, Err(RcaTurnError::Other(_))),
            "{started:?}"
        );
    }

    // ---- the observer ----

    #[test]
    fn the_observer_counts_the_visible_tool_parts_once() {
        let events = rca_session();
        let thread = project_rca_thread(&events, &[], false, false);

        let mut whole = Tally::default();
        whole.apply(Progress::of(&events));
        let mut batched = Tally::default();
        for event in &events {
            batched.apply(Progress::of(std::slice::from_ref(event)));
        }

        for tally in [whole, batched] {
            let patch = tally.patch();
            let stats = patch.stats.unwrap();
            assert_eq!(stats.tool_calls, Some(thread.stats.tool_calls));
            assert_eq!(stats.tool_calls, Some(VISIBLE_TOOL_CALLS));
            assert_eq!(
                stats.tokens,
                Some(json!({"input": 3_000, "output": 600, "reasoning": 50, "cache_read": 400}))
            );
            assert_eq!(patch.stage.as_deref(), Some("metrics"));
            assert_eq!(patch.stage_index, Some(6));
            let summary = patch.summary.unwrap();
            assert_eq!(summary.tool_calls, Some(VISIBLE_TOOL_CALLS));
        }
    }

    /// o2-ai re-records a changed message whole; one committed before the turn is counted already.
    #[test]
    fn the_observer_skips_re_records_of_held_messages() {
        let events = rca_session();
        let copies = crate::ai_chat::record_v2::tests::to_v2(&events);
        let mut fresh = Tally::default();
        fresh.apply(Progress::of(&copies));
        assert_eq!(
            fresh.patch().stats.unwrap().tool_calls,
            Some(VISIBLE_TOOL_CALLS)
        );

        assert!(held_messages(&events, -1).is_empty());
        let mut resumed = Tally {
            held: held_messages(&events, events.last().unwrap().seq),
            ..Default::default()
        };
        assert_eq!(resumed.apply(Progress::of(&copies)), (false, false));
        let stats = resumed.patch().stats.unwrap();
        assert_eq!((stats.steps, stats.tool_calls), (Some(0), Some(0)));
    }

    fn step_counts(events: &[DurableEvent]) -> (Option<u32>, Option<u32>, u32) {
        let mut whole = Tally::default();
        whole.apply(Progress::of(events));
        let mut batched = Tally::default();
        for event in events {
            batched.apply(Progress::of(std::slice::from_ref(event)));
        }
        (
            whole.patch().stats.unwrap().steps,
            batched.patch().stats.unwrap().steps,
            project_rca_thread(events, &[], false, false).stats.steps,
        )
    }

    /// The live step count is the count the run ends with.
    #[test]
    fn the_observer_and_the_finalizer_count_the_same_steps() {
        let (whole, batched, ended) = step_counts(&rca_session());
        assert_eq!(ended, 3, "Investigation, context, metrics");
        assert_eq!(
            whole,
            Some(ended),
            "the observer counts steps by the projection's rule"
        );
        assert_eq!(batched, Some(ended), "batches do not change the count");
    }

    #[test]
    fn a_failed_record_step_opens_no_step() {
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        let step = |s: &mut Session, id: &str, status: &str, stage: &str| {
            s.tool(
                "msg_a1",
                id,
                "record_step",
                status,
                json!({"stage": stage, "title": stage}),
                json!({}),
                100,
                110,
            )
        };
        step(&mut s, "prt_s1", "completed", "context");
        s.tool(
            "msg_a1",
            "prt_t1",
            "o2_SearchSQL",
            "completed",
            search_sql("SELECT 1"),
            hits(1),
            200,
            210,
        );
        step(&mut s, "prt_s2", "running", "metrics");
        step(&mut s, "prt_s2", "error", "metrics");
        step(&mut s, "prt_s3", "error", "traces");

        let thread = project_rca_thread(&s.events, &[], false, false);
        let stages: Vec<Option<&str>> = thread.steps.iter().map(|st| st.stage.as_deref()).collect();
        assert_eq!(stages, [Some("context")]);
        let (whole, batched, ended) = step_counts(&s.events);
        assert_eq!(ended, 1);
        assert_eq!(whole, Some(1));
        assert_eq!(
            batched,
            Some(1),
            "the error update removes the counted step"
        );
    }

    #[test]
    fn rows_before_the_first_step_count_one_implicit_step() {
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        for i in 0..3 {
            s.tool(
                "msg_a1",
                &format!("prt_t{i}"),
                "o2_SearchSQL",
                "completed",
                search_sql("SELECT 1"),
                hits(2),
                100,
                110,
            );
        }
        s.tool(
            "msg_a1",
            "prt_b1",
            "bash",
            "completed",
            json!({"command": "ls"}),
            json!({}),
            120,
            121,
        );
        s.tool(
            "msg_a1",
            "prt_s1",
            "record_step",
            "completed",
            json!({"stage": "changes", "title": "Look for deploys"}),
            json!({}),
            200,
            201,
        );
        s.tool(
            "msg_a1",
            "prt_t9",
            "o2_SearchSQL",
            "completed",
            search_sql("SELECT 2"),
            hits(1),
            300,
            310,
        );

        let thread = project_rca_thread(&s.events, &[], false, false);
        let titles: Vec<&str> = thread.steps.iter().map(|st| st.title.as_str()).collect();
        assert_eq!(titles, ["Investigation", "Look for deploys"]);
        assert_eq!(thread.steps[0].tool_calls.len(), 3);
        let (whole, batched, ended) = step_counts(&s.events);
        assert_eq!(ended, 2);
        assert_eq!((whole, batched), (Some(2), Some(2)));

        // A hidden tool alone before the first step makes no implicit step.
        let mut hidden = Session::new();
        hidden.message("msg_a1", "assistant", json!({"created": T}));
        hidden.tool(
            "msg_a1",
            "prt_b1",
            "bash",
            "completed",
            json!({"command": "ls"}),
            json!({}),
            1,
            2,
        );
        assert_eq!(step_counts(&hidden.events), (Some(0), Some(0), 0));
    }

    /// A stage outside the seven names is no stage, live or in the thread.
    #[test]
    fn an_unknown_stage_is_never_the_runs_stage() {
        let mut tally = Tally::default();
        tally.apply(Progress::of(&step_batch("prt_s1", "gather")));
        let patch = tally.patch();
        assert_eq!((patch.stage, patch.stage_index), (None, None));
        assert_eq!(patch.stats.unwrap().steps, Some(1), "it is still a step");

        tally.apply(Progress::of(&step_batch("prt_s2", "converge")));
        let patch = tally.patch();
        assert_eq!(
            (patch.stage.as_deref(), patch.stage_index),
            (Some("converge"), Some(7))
        );
    }

    fn tool_batch(i: usize) -> Vec<DurableEvent> {
        let mut s = Session::new();
        s.tool(
            "msg_a1",
            &format!("prt_t{i}"),
            "o2_SearchSQL",
            "completed",
            search_sql("SELECT 1"),
            hits(1),
            0,
            1,
        );
        s.events
    }

    fn step_batch(id: &str, stage: &str) -> Vec<DurableEvent> {
        let mut s = Session::new();
        s.tool(
            "msg_a1",
            id,
            "record_step",
            "completed",
            json!({"stage": stage, "title": stage}),
            json!({}),
            0,
            1,
        );
        s.events
    }

    /// One progress write as the test sees it.
    #[derive(Debug, Clone)]
    struct Write {
        at: Duration,
        stage: Option<String>,
        tool_calls: Option<u32>,
    }

    #[tokio::test(start_paused = true)]
    async fn progress_writes_at_most_every_five_seconds_plus_each_stage_change() {
        let writes: Arc<Mutex<Vec<Write>>> = Arc::default();
        let log = writes.clone();
        let began = Instant::now();
        let (tx, rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(write_progress(
            Tally::default(),
            rx,
            "run_1",
            move |patch: RunUpdate| {
                log.lock().push(Write {
                    at: began.elapsed(),
                    stage: patch.stage.clone(),
                    tool_calls: patch.stats.and_then(|s| s.tool_calls),
                });
                std::future::ready(Ok(true))
            },
        ));

        let mut stage_sent_at = Vec::new();
        for i in 0..30u64 {
            tokio::time::sleep_until(began + Duration::from_millis(i * 20_000 / 30)).await;
            tx.send(Progress::of(&tool_batch(i as usize))).unwrap();
            if i == 10 || i == 20 {
                let stage = if i == 10 { "context" } else { "metrics" };
                tx.send(Progress::of(&step_batch(&format!("prt_s{i}"), stage)))
                    .unwrap();
                stage_sent_at.push(began.elapsed());
            }
        }
        // Past the last interval, so the last counts are written.
        tokio::time::sleep_until(began + Duration::from_secs(30)).await;
        drop(tx);
        assert!(!task.await.unwrap(), "the turn ended first: no refusal");

        let writes = writes.lock().clone();
        let mut stage_writes = Vec::new();
        let mut timed_writes = 0;
        let mut previous: Option<&Write> = None;
        for write in &writes {
            let stage_changed = previous.map_or(write.stage.is_some(), |p| p.stage != write.stage);
            if stage_changed {
                stage_writes.push(write.at);
            } else {
                timed_writes += 1;
                if let Some(p) = previous {
                    assert!(
                        write.at - p.at >= PROGRESS_INTERVAL,
                        "a stats write {:?} after the last one: {writes:?}",
                        write.at - p.at
                    );
                }
            }
            previous = Some(write);
        }
        assert_eq!(
            stage_writes, stage_sent_at,
            "a stage change writes at once: {writes:?}"
        );
        assert!(timed_writes <= 4, "{timed_writes} stats writes: {writes:?}");
        assert!(writes.len() <= 4 + 2, "{writes:?}");
        let last = writes.last().unwrap();
        assert_eq!(last.tool_calls, Some(30));
        assert_eq!(last.stage.as_deref(), Some("metrics"));
    }

    #[tokio::test(start_paused = true)]
    async fn the_observer_stops_at_the_first_refused_write() {
        let calls = Arc::new(Mutex::new(0));
        let counter = calls.clone();
        let (tx, rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(write_progress(
            Tally::default(),
            rx,
            "run_1",
            move |_patch: RunUpdate| {
                *counter.lock() += 1;
                std::future::ready(Ok(false))
            },
        ));

        tx.send(Progress::of(&step_batch("prt_s1", "context")))
            .unwrap();
        assert!(task.await.unwrap(), "a refused write is reported");

        assert_eq!(*calls.lock(), 1);
        assert!(
            tx.send(Progress::of(&tool_batch(1))).is_err(),
            "nothing listens"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_progress_write_is_no_refusal() {
        let calls = Arc::new(Mutex::new(0));
        let counter = calls.clone();
        let (tx, rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(write_progress(
            Tally::default(),
            rx,
            "run_1",
            move |_patch: RunUpdate| {
                *counter.lock() += 1;
                std::future::ready(Err(anyhow::anyhow!("the database is down")))
            },
        ));

        tx.send(Progress::of(&step_batch("prt_s1", "context")))
            .unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        tx.send(Progress::of(&step_batch("prt_s2", "metrics")))
            .unwrap();
        tokio::time::sleep(Duration::from_secs(1)).await;
        drop(tx);
        assert!(!task.await.unwrap());
        assert_eq!(*calls.lock(), 2, "each stage change tried its write");
    }

    #[tokio::test(start_paused = true)]
    async fn a_failed_progress_write_is_retried_one_interval_later() {
        let writes: Arc<Mutex<Vec<Duration>>> = Arc::default();
        let log = writes.clone();
        let began = Instant::now();
        let (tx, rx) = mpsc::unbounded_channel();
        let task = tokio::spawn(write_progress(
            Tally::default(),
            rx,
            "run_1",
            move |_patch: RunUpdate| {
                let mut log = log.lock();
                log.push(began.elapsed());
                std::future::ready(if log.len() == 1 {
                    Err(anyhow::anyhow!("the database is down"))
                } else {
                    Ok(true)
                })
            },
        ));

        tx.send(Progress::of(&step_batch("prt_s1", "context")))
            .unwrap();
        tokio::time::sleep(PROGRESS_INTERVAL * 3).await;
        drop(tx);
        assert!(!task.await.unwrap());

        let writes = writes.lock().clone();
        assert_eq!(
            writes.len(),
            2,
            "one retry, then nothing is dirty: {writes:?}"
        );
        assert!(writes[1] - writes[0] >= PROGRESS_INTERVAL, "{writes:?}");
    }

    // ---- the sweeper ----

    fn turn(
        session_id: &str,
        turn_id: &str,
        status: &str,
        started_at: i64,
        ended_at: Option<i64>,
        error_code: Option<&str>,
    ) -> ai_chat_turns::Model {
        ai_chat_turns::Model {
            org_id: String::new(),
            session_id: session_id.to_string(),
            turn_id: turn_id.to_string(),
            status: status.to_string(),
            error_code: error_code.map(str::to_string),
            start_seq: None,
            end_seq: None,
            started_at,
            ended_at,
            first_event_at: None,
            version_of: None,
            decisions: None,
            agent_type: None,
            handoff_from: None,
        }
    }

    #[test]
    fn a_lost_turn_ends_as_its_row_says() {
        let timeout = 600;
        let now = 10_000_000_000_000;
        let sec = 1_000_000;
        let deadline = stale_threshold_us(timeout);
        let running = |age: i64| turn("s", "t", ai_chat_turns::TURN_RUNNING, now - age, None, None);
        assert_eq!(
            lost_turn_result(&running(deadline + sec), now, timeout),
            Some(TurnResult::Interrupted)
        );
        assert_eq!(
            lost_turn_result(&running(deadline - sec), now, timeout),
            None
        );

        let ended = |status: &str, code: Option<&str>, age: i64| {
            turn("s", "t", status, now - age - sec, Some(now - age), code)
        };
        assert_eq!(
            lost_turn_result(
                &ended(ai_chat_turns::TURN_COMPLETED, None, 60 * sec),
                now,
                timeout
            ),
            None
        );
        let late = 121 * sec;
        for (status, code, result) in [
            (ai_chat_turns::TURN_COMPLETED, None, TurnResult::Persisted),
            (
                ai_chat_turns::TURN_CANCELLED,
                Some(CHAT_DELETED),
                TurnResult::Deleted,
            ),
            (ai_chat_turns::TURN_CANCELLED, None, TurnResult::Cancelled),
            (
                ai_chat_turns::TURN_INTERRUPTED,
                None,
                TurnResult::Interrupted,
            ),
            (
                ai_chat_turns::TURN_FAILED,
                Some(TURN_TIMEOUT_CODE),
                TurnResult::Timeout,
            ),
            (
                ai_chat_turns::TURN_FAILED,
                Some("persistence_failed"),
                TurnResult::Error,
            ),
        ] {
            assert_eq!(
                lost_turn_result(&ended(status, code, late), now, timeout),
                Some(result),
                "{status} {code:?}"
            );
        }
    }

    async fn with_session(org_id: &str, run_id: &str, session_id: &str) {
        let patch = RunUpdate {
            session_id: Some(session_id.to_string()),
            ..Default::default()
        };
        assert!(rca_runs::update_run(org_id, run_id, patch).await.unwrap());
    }

    async fn add_turn(org_id: &str, mut row: ai_chat_turns::Model) {
        row.org_id = org_id.to_string();
        turn_rows::Entity::insert(turn_rows::ActiveModel::from(row).reset_all())
            .exec(infra::db::get_orm_client_rw().await)
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn the_sweep_finalizes_lost_turns_and_stale_runs() {
        let _db = db().await;
        let timeout = get_o2_config().incidents.rca_timeout_secs;
        let now = now_micros();
        let sec = 1_000_000;
        let dead = now - stale_threshold_us(timeout) - sec;

        let (org, dead_inc) = new_incident(None).await;
        let dead_run = start(&org, &dead_inc, RunTrigger::Manual).await;
        with_session(&org, &dead_run, "ses-dead").await;
        add_turn(
            &org,
            turn(
                "ses-dead",
                "t1",
                ai_chat_turns::TURN_RUNNING,
                dead,
                None,
                None,
            ),
        )
        .await;

        let ended_inc = crate::alerts::rca_runs::tests::add_incident(&org, None).await;
        let ended_run = start(&org, &ended_inc, RunTrigger::Manual).await;
        with_session(&org, &ended_run, "ses-ended").await;
        // The run's last write came during its turn; a later one reads as a resume.
        crate::alerts::rca_runs::tests::age(&org, &ended_inc, &ended_run, 200).await;
        add_turn(
            &org,
            turn(
                "ses-ended",
                "t1",
                ai_chat_turns::TURN_COMPLETED,
                now - 200 * sec,
                Some(now - 121 * sec),
                None,
            ),
        )
        .await;

        let live_inc = crate::alerts::rca_runs::tests::add_incident(&org, None).await;
        let live_run = start(&org, &live_inc, RunTrigger::Manual).await;
        with_session(&org, &live_run, "ses-live").await;
        add_turn(
            &org,
            turn(
                "ses-live",
                "t1",
                ai_chat_turns::TURN_RUNNING,
                now - 10 * sec,
                None,
                None,
            ),
        )
        .await;
        // A live turn holds its session's lease.
        let _live_lease = lease::acquire(&org, "ses-live", 1).await.unwrap();

        let just_inc = crate::alerts::rca_runs::tests::add_incident(&org, None).await;
        let just_run = start(&org, &just_inc, RunTrigger::Manual).await;
        with_session(&org, &just_run, "ses-just").await;
        add_turn(
            &org,
            turn(
                "ses-just",
                "t1",
                ai_chat_turns::TURN_COMPLETED,
                now - 20 * sec,
                Some(now - 10 * sec),
                None,
            ),
        )
        .await;

        let stale_inc = crate::alerts::rca_runs::tests::add_incident(&org, None).await;
        let stale_run = start(&org, &stale_inc, RunTrigger::AutoNewIncident).await;
        crate::alerts::rca_runs::tests::age(&org, &stale_inc, &stale_run, timeout as i64 + 121)
            .await;
        let fresh_inc = crate::alerts::rca_runs::tests::add_incident(&org, None).await;
        let fresh_run = start(&org, &fresh_inc, RunTrigger::AutoNewIncident).await;

        assert!(sweep_rca_runs().await.unwrap() >= 3);
        sweep_rca_runs().await.unwrap();

        let code = |run: config::meta::alerts::rca_runs::RcaRun| run.error.map(|e| e.code);
        let dead = stored(&org, &dead_run).await;
        assert_eq!(dead.state, RunState::Failed);
        assert_eq!(code(dead).as_deref(), Some(ERROR_INTERRUPTED));
        let ended = stored(&org, &ended_run).await;
        assert_eq!(ended.state, RunState::Failed);
        assert_eq!(code(ended).as_deref(), Some(ERROR_NO_REPORT));
        let stale = stored(&org, &stale_run).await;
        assert_eq!(stale.state, RunState::Failed);
        assert_eq!(code(stale).as_deref(), Some(runs_table::STALE_ERROR_CODE));
        assert_eq!(
            failures(&timeline(&org, &stale_inc).await).len(),
            1,
            "swept once"
        );
        for run_id in [&live_run, &just_run, &fresh_run] {
            assert_eq!(stored(&org, run_id).await.state, RunState::Running);
        }
    }

    #[tokio::test]
    async fn no_turn_stale_holds_are_skipped_but_lost_turn_holds_fail() {
        let _db = db().await;
        let timeout = get_o2_config().incidents.rca_timeout_secs;
        let now = now_micros();
        for had_turn in [false, true] {
            let (org, incident) = new_incident(None).await;
            let run_id = start(&org, &incident, RunTrigger::Manual).await;
            let hold = hold_page(&org, &incident).await;
            if had_turn {
                with_session(&org, &run_id, "ses-lost-hold").await;
                add_turn(
                    &org,
                    turn(
                        "ses-lost-hold",
                        "lost-hold",
                        ai_chat_turns::TURN_RUNNING,
                        now - stale_threshold_us(timeout) - 1_000_000,
                        None,
                        None,
                    ),
                )
                .await;
            }
            crate::alerts::rca_runs::tests::age(&org, &incident, &run_id, timeout as i64 + 121)
                .await;
            let run = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
            assert!(sweep_run(run, now, timeout).await.unwrap());
            assert_eq!(stored(&org, &run_id).await.state, RunState::Failed);
            let expected = if had_turn {
                AnalysisStatus::Failed
            } else {
                AnalysisStatus::Skipped
            };
            assert_eq!(hold_status(&org, &hold).await, expected);
        }
    }

    async fn turn_row(org_id: &str, session_id: &str, turn_id: &str) -> ai_chat_turns::Model {
        turn_rows::Entity::find_by_id((
            org_id.to_string(),
            session_id.to_string(),
            turn_id.to_string(),
        ))
        .one(infra::db::get_orm_client_rw().await)
        .await
        .unwrap()
        .expect("the turn row exists")
    }

    #[tokio::test]
    async fn the_sweep_closes_a_dead_running_turn_row_only() {
        let _db = db().await;
        let timeout = get_o2_config().incidents.rca_timeout_secs;
        let now = now_micros();
        let sec = 1_000_000;

        let (org, dead_inc) = new_incident(None).await;
        let dead_run = start(&org, &dead_inc, RunTrigger::Manual).await;
        with_session(&org, &dead_run, "ses-d4-dead").await;
        let mut dead = turn(
            "ses-d4-dead",
            "t1",
            ai_chat_turns::TURN_RUNNING,
            now - stale_threshold_us(timeout) - sec,
            None,
            None,
        );
        (dead.start_seq, dead.end_seq) = (Some(3), Some(7));
        add_turn(&org, dead).await;

        let ended_inc = crate::alerts::rca_runs::tests::add_incident(&org, None).await;
        let ended_run = start(&org, &ended_inc, RunTrigger::Manual).await;
        with_session(&org, &ended_run, "ses-d4-ended").await;
        // The run's last write came during its turn; a later one reads as a resume.
        crate::alerts::rca_runs::tests::age(&org, &ended_inc, &ended_run, 300).await;
        let mut ended = turn(
            "ses-d4-ended",
            "t1",
            ai_chat_turns::TURN_FAILED,
            now - 300 * sec,
            Some(now - 200 * sec),
            Some(TURN_TIMEOUT_CODE),
        );
        (ended.start_seq, ended.end_seq) = (Some(0), Some(4));
        add_turn(&org, ended).await;
        let ended_before = turn_row(&org, "ses-d4-ended", "t1").await;

        sweep_rca_runs().await.unwrap();

        let closed = turn_row(&org, "ses-d4-dead", "t1").await;
        assert_eq!(closed.status, ai_chat_turns::TURN_INTERRUPTED);
        assert_eq!(closed.error_code.as_deref(), Some(STREAM_INTERRUPTED));
        assert_eq!((closed.start_seq, closed.end_seq), (Some(3), Some(7)));
        assert!(closed.ended_at.is_some_and(|at| at >= now));
        let run = stored(&org, &dead_run).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, ERROR_INTERRUPTED);

        assert_eq!(turn_row(&org, "ses-d4-ended", "t1").await, ended_before);
        let run = stored(&org, &ended_run).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, ERROR_TIMEOUT);
    }

    /// A young `running` turn whose lease is free lost its node: it ends now and the run tries
    /// its one continuation. One whose lease is held is live and left alone.
    #[tokio::test]
    async fn the_sweep_ends_a_running_turn_only_once_its_lease_is_free() {
        let _db = db().await;
        let timeout = get_o2_config().incidents.rca_timeout_secs;
        let now = now_micros();
        let young = now - 10_000_000;

        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        with_session(&org, &run_id, "ses-orphan").await;
        add_turn(
            &org,
            turn(
                "ses-orphan",
                "t1",
                ai_chat_turns::TURN_RUNNING,
                young,
                None,
                None,
            ),
        )
        .await;

        let held = lease::acquire(&org, "ses-orphan", 1).await.unwrap();
        let run = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert!(!sweep_run(run, now, timeout).await.unwrap());
        assert_eq!(stored(&org, &run_id).await.state, RunState::Running);
        assert_eq!(
            turn_row(&org, "ses-orphan", "t1").await.status,
            ai_chat_turns::TURN_RUNNING
        );

        // The node holding it died: its lease went with it.
        drop(held);
        let run = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert!(sweep_run(run, now, timeout).await.unwrap());
        let closed = turn_row(&org, "ses-orphan", "t1").await;
        assert_eq!(closed.status, ai_chat_turns::TURN_INTERRUPTED);
        assert_eq!(closed.error_code.as_deref(), Some(STREAM_INTERRUPTED));
        let row = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert_eq!(row.continuations, 1, "the run tried its one continuation");
        // No agent runs in tests, so the continuation cannot start and the run fails.
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, ERROR_INTERRUPTED);
    }

    async fn epoch(org_id: &str, session_id: &str) -> i64 {
        ai_chat_sessions::get_with(infra::db::get_orm_client_rw().await, org_id, session_id)
            .await
            .unwrap()
            .unwrap()
            .session_epoch
    }

    /// A closed turn past its grace ends only once the sweeper moved the session's epoch; while
    /// it cannot, the run waits, and past the retry bound it ends with no report.
    #[tokio::test]
    async fn the_sweep_ends_a_closed_turn_only_once_its_session_is_fenced() {
        let _db = db().await;
        let timeout = get_o2_config().incidents.rca_timeout_secs;
        let now = now_micros();
        let sec = 1_000_000;
        let closed = |session: &str, ended: i64| {
            turn(
                session,
                "t1",
                ai_chat_turns::TURN_COMPLETED,
                ended - 60 * sec,
                Some(ended),
                None,
            )
        };
        let (org, inc) = new_incident(None).await;
        let mut runs = Vec::new();
        for (session, ended) in [
            ("ses-fence-ok", now - 121 * sec),
            ("ses-fence-wait", now - 121 * sec),
            ("ses-fence-gone", now - FENCE_RETRY_US - 121 * sec),
            ("ses-fence-busy", now - FENCE_RETRY_US - 121 * sec),
        ] {
            let incident = if runs.is_empty() {
                inc.clone()
            } else {
                crate::alerts::rca_runs::tests::add_incident(&org, None).await
            };
            let run_id = start(&org, &incident, RunTrigger::Manual).await;
            with_session(&org, &run_id, session).await;
            crate::alerts::rca_runs::tests::age(&org, &incident, &run_id, 900).await;
            ai_chat_sessions::get_or_create(&org, session, "u1", "u1@x", "sre", now - 900 * sec)
                .await
                .unwrap();
            add_turn(&org, closed(session, ended)).await;
            runs.push(run_id);
        }
        // The epoch of an inactive chat never moves, so its fence is never proven.
        for session in ["ses-fence-wait", "ses-fence-gone"] {
            use infra::table::entity::ai_chat_sessions as sessions;
            use sea_orm::{ColumnTrait, QueryFilter, sea_query::Expr};

            sessions::Entity::update_many()
                .col_expr(
                    sessions::Column::Status,
                    Expr::value(ai_chat_sessions::STATUS_DELETED),
                )
                .filter(sessions::Column::SessionId.eq(session))
                .exec(infra::db::get_orm_client_rw().await)
                .await
                .unwrap();
        }
        // Another node working the session holds its lease: that is no failed fence.
        let _busy = lease::acquire(&org, "ses-fence-busy", 1).await.unwrap();
        let reports = without_report_total(&org);

        let sweep = |run_id: String| {
            let org = org.clone();
            async move {
                let run = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
                sweep_run(run, now, timeout).await.unwrap()
            }
        };
        assert!(sweep(runs[0].clone()).await);
        assert_eq!(
            epoch(&org, "ses-fence-ok").await,
            2,
            "the sweeper moved the epoch"
        );
        let ok = stored(&org, &runs[0]).await;
        assert_eq!(ok.state, RunState::Failed);
        assert_eq!(ok.error.unwrap().code, ERROR_NO_REPORT);

        assert!(!sweep(runs[1].clone()).await);
        assert_eq!(epoch(&org, "ses-fence-wait").await, 1);
        assert_eq!(stored(&org, &runs[1]).await.state, RunState::Running);

        assert!(sweep(runs[2].clone()).await);
        assert_eq!(epoch(&org, "ses-fence-gone").await, 1);
        let gone = stored(&org, &runs[2]).await;
        assert_eq!(gone.state, RunState::Failed);
        assert!(gone.report.is_none());
        let error = gone.error.unwrap();
        assert_eq!(error.code, ERROR_NO_REPORT);
        assert_eq!(error.details.as_deref(), Some(UNFENCED_DETAILS));
        assert_eq!(without_report_total(&org), reports + 2);

        assert!(!sweep(runs[3].clone()).await);
        assert_eq!(stored(&org, &runs[3]).await.state, RunState::Running);
    }

    /// An end that can never be proven settled saves nothing from its ledger.
    #[tokio::test]
    async fn an_unfenced_end_saves_no_report_from_its_ledger() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = checked_session(&ALL_STAGES).events;
        let unfenced = RunEnd {
            settled: false,
            unfenced: true,
            ..ending(&org, &run_id, &events).await
        };
        assert!(unfenced.end(TurnResult::Timeout, "turn-1", None).await);
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert!(run.report.is_none());
        assert_eq!(saved_total(&org, SavedBy::TurnTimeout), 0);
        let error = run.error.unwrap();
        assert_eq!(error.code, ERROR_TIMEOUT);
        assert_eq!(error.details.as_deref(), Some(UNFENCED_DETAILS));
    }

    /// A committed report is not delivered while a later batch may still land after it.
    #[tokio::test]
    async fn an_unsettled_end_never_completes_on_a_committed_report() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = one_report("# Report");
        assert!(decode_run(&events).submit.is_some());
        let unsettled = RunEnd {
            settled: false,
            ..ending(&org, &run_id, &events).await
        };
        assert!(!unsettled.end(TurnResult::Persisted, "turn-1", None).await);
        assert_eq!(stored(&org, &run_id).await.state, RunState::Running);
        let unfenced = RunEnd {
            settled: false,
            unfenced: true,
            ..ending(&org, &run_id, &events).await
        };
        assert!(unfenced.end(TurnResult::Persisted, "turn-1", None).await);
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert!(run.report.is_none());
    }

    /// An orphan's end deferred on a failed fence; the later sweep still tries its continuation.
    #[tokio::test]
    async fn a_swept_interrupted_turn_still_gets_its_continuation() {
        let _db = db().await;
        let timeout = get_o2_config().incidents.rca_timeout_secs;
        let now = now_micros();
        let sec = 1_000_000;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        with_session(&org, &run_id, "ses-deferred").await;
        crate::alerts::rca_runs::tests::age(&org, &inc, &run_id, 300).await;
        add_turn(
            &org,
            turn(
                "ses-deferred",
                "t1",
                ai_chat_turns::TURN_INTERRUPTED,
                now - 300 * sec,
                Some(now - 200 * sec),
                Some(STREAM_INTERRUPTED),
            ),
        )
        .await;

        let run = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert!(sweep_run(run, now, timeout).await.unwrap());
        let row = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert_eq!(row.continuations, 1, "the run tried its one continuation");
    }

    #[tokio::test]
    async fn a_claim_protects_the_run_until_the_next_turn_is_admitted() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let timeout = get_o2_config().incidents.rca_timeout_secs;
        let now = now_micros();
        with_session(&org, &run_id, "ses-claimed").await;
        crate::alerts::rca_runs::tests::age(&org, &inc, &run_id, 300).await;
        add_turn(
            &org,
            turn(
                "ses-claimed",
                "t1",
                ai_chat_turns::TURN_INTERRUPTED,
                now - 300_000_000,
                Some(now - 200_000_000),
                Some(STREAM_INTERRUPTED),
            ),
        )
        .await;

        let selected = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        let stale_end = ending(&org, &run_id, &without_report(rca_session())).await;
        let claim = continuation_claim(0, RunUpdate::default());
        assert!(rca_runs::update_run(&org, &run_id, claim).await.unwrap());
        let claimed = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();

        // The other node can be before selection, before the primary reload, or before the write.
        assert!(!sweep_run(claimed.clone(), now, timeout).await.unwrap());
        assert!(!sweep_run(selected, now, timeout).await.unwrap());
        finalize_rca_run(
            org.clone(),
            run_id.clone(),
            "t1".to_string(),
            TurnEnd {
                result: TurnResult::Interrupted,
                committed_seq: ai_chat_sessions::NO_SEQ,
                error_message: None,
                settled: true,
            },
        )
        .await;
        assert!(
            !stale_end
                .end(TurnResult::PersistenceFailed, "t1", None)
                .await
        );
        let current = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert_eq!(current.state, RunState::Running.as_str());
        assert_eq!(current.updated_at, claimed.updated_at);
        assert_eq!(current.result, claimed.result);
        assert!(failures(&timeline(&org, &inc).await).is_empty());
    }

    #[tokio::test]
    async fn a_second_interrupted_turn_is_not_wedged_by_a_later_run_update() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let now = now_micros();
        with_session(&org, &run_id, "ses-second-int").await;
        add_turn(
            &org,
            turn(
                "ses-second-int",
                "t1",
                ai_chat_turns::TURN_INTERRUPTED,
                now - 120_000_000,
                Some(now - 90_000_000),
                Some(STREAM_INTERRUPTED),
            ),
        )
        .await;
        add_turn(
            &org,
            turn(
                "ses-second-int",
                "t2",
                ai_chat_turns::TURN_INTERRUPTED,
                now - 60_000_000,
                Some(now - 10_000_000),
                Some(STREAM_INTERRUPTED),
            ),
        )
        .await;
        let claim = continuation_claim(0, RunUpdate::default());
        assert!(rca_runs::update_run(&org, &run_id, claim).await.unwrap());
        let row = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        let turns = ai_chat_turns::list_for_session(&org, "ses-second-int")
            .await
            .unwrap();
        assert!(row.updated_at > turns.last().unwrap().ended_at.unwrap());
        assert!(!continuation_pending(&turns, &row));
        assert!(!resumed_after(&turns, &row));

        finalize_rca_run(
            org.clone(),
            run_id.clone(),
            "t2".to_string(),
            TurnEnd {
                result: TurnResult::Interrupted,
                committed_seq: ai_chat_sessions::NO_SEQ,
                error_message: None,
                settled: true,
            },
        )
        .await;
        let done = stored(&org, &run_id).await;
        assert_eq!(done.state, RunState::Failed);
        assert_eq!(done.error.unwrap().code, ERROR_INTERRUPTED);
    }

    /// The superseded-turn guard: a turn followed by a continuation no longer ends the run.
    #[tokio::test]
    async fn a_turn_followed_by_another_does_not_end_the_run() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let now = now_micros();
        with_session(&org, &run_id, "ses-cont").await;
        add_turn(
            &org,
            turn(
                "ses-cont",
                "t1",
                ai_chat_turns::TURN_INTERRUPTED,
                now - 60_000_000,
                Some(now - 30_000_000),
                None,
            ),
        )
        .await;
        add_turn(
            &org,
            turn(
                "ses-cont",
                "t2",
                ai_chat_turns::TURN_RUNNING,
                now - 20_000_000,
                None,
                None,
            ),
        )
        .await;

        finalize_rca_run(
            org.clone(),
            run_id.clone(),
            "t1".to_string(),
            TurnEnd {
                result: TurnResult::Interrupted,
                committed_seq: 10,
                error_message: None,
                settled: true,
            },
        )
        .await;

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Running);
        assert_eq!(run.error, None);
    }

    #[tokio::test]
    async fn a_broken_turn_names_its_error_code_in_the_details() {
        let _db = db().await;
        let now = now_micros();
        for (result, turn_code, message, code, details) in [
            (
                TurnResult::Error,
                Some("restore_failed"),
                None,
                ERROR_AGENT_ERROR,
                Some("turn: restore_failed"),
            ),
            (
                TurnResult::Timeout,
                Some(TURN_TIMEOUT_CODE),
                None,
                ERROR_TIMEOUT,
                Some("turn: turn_timeout"),
            ),
            (
                TurnResult::Interrupted,
                Some(STREAM_INTERRUPTED),
                None,
                ERROR_INTERRUPTED,
                Some("turn: stream_interrupted"),
            ),
            (
                TurnResult::PersistenceFailed,
                Some("persistence_failed"),
                None,
                ERROR_PERSISTENCE_FAILED,
                Some("turn: persistence_failed"),
            ),
            (TurnResult::Error, None, None, ERROR_AGENT_ERROR, None),
            // o2-ai sent an error frame, then `complete`: the agent failed, it did not choose.
            (
                TurnResult::Persisted,
                Some("restore_failed"),
                None,
                ERROR_AGENT_ERROR,
                Some("turn: restore_failed"),
            ),
            (
                TurnResult::Persisted,
                Some("llm_overload"),
                Some("Overloaded"),
                ERROR_AGENT_ERROR,
                Some("turn: llm_overload: Overloaded"),
            ),
            (TurnResult::Persisted, None, None, ERROR_NO_REPORT, None),
            (
                TurnResult::Deleted,
                Some(CHAT_DELETED),
                None,
                ERROR_TRANSCRIPT_DELETED,
                None,
            ),
        ] {
            let (org, inc) = new_incident(None).await;
            let run_id = start(&org, &inc, RunTrigger::Manual).await;
            // A session whose index row is gone: no events, only the turn record.
            let session = format!("ses-{run_id}");
            with_session(&org, &run_id, &session).await;
            add_turn(
                &org,
                turn(
                    &session,
                    "t1",
                    ai_chat_turns::TURN_FAILED,
                    now - 60_000_000,
                    Some(now),
                    turn_code,
                ),
            )
            .await;

            finalize_rca_run(
                org.clone(),
                run_id.clone(),
                "t1".to_string(),
                TurnEnd {
                    result,
                    committed_seq: ai_chat_sessions::NO_SEQ,
                    error_message: message.map(str::to_string),
                    settled: true,
                },
            )
            .await;

            let label = format!("{result:?} {turn_code:?}");
            let run = stored(&org, &run_id).await;
            assert_eq!(run.state, RunState::Failed, "{label}");
            let error = run.error.unwrap();
            assert_eq!(error.code, code, "{label}");
            assert_eq!(error.details.as_deref(), details, "{label}");
            let events = timeline(&org, &inc).await;
            let config::meta::alerts::incidents::IncidentEventType::AIAnalysisFailed {
                error_details,
                ..
            } = failures(&events)[0]
            else {
                unreachable!()
            };
            assert_eq!(
                error_details.as_deref(),
                details,
                "{label}: the event carries them too"
            );
        }
    }

    // ---- questions and the answer deadline ----

    const NEED: &str = "deploy time of checkout-api";
    const QUESTION_TEXT: &str = "When did checkout-api deploy?";
    const QUESTION_ID: &str = "call_prt_q1";

    /// A turn whose last sentinel is an `ask_responders` call: an open question.
    fn asking() -> Vec<DurableEvent> {
        let mut s = ledger_session(&["changes"]);
        crate::ai_chat::rca_ledger::tests::ask(&mut s, "msg_a1", "prt_q1", QUESTION_TEXT, 3_500);
        s.events
    }

    /// The `ai_analysis_needs_input` events: run, question, need, question text, deadline.
    async fn needs_input(org: &str, inc: &str) -> Vec<(String, String, String, String, i64)> {
        timeline(org, inc)
            .await
            .into_iter()
            .filter_map(|e| match e {
                config::meta::alerts::incidents::IncidentEventType::AiAnalysisNeedsInput {
                    run_id,
                    question_id,
                    need,
                    question,
                    deadline_at,
                } => Some((run_id, question_id, need, question, deadline_at)),
                _ => None,
            })
            .collect()
    }

    async fn ask_twice_before(org: &str, run_id: &str) {
        for _ in 0..2 {
            let asked = RunUpdate {
                questions_asked_inc: true,
                ..Default::default()
            };
            assert!(rca_runs::update_run(org, run_id, asked).await.unwrap());
        }
    }

    /// Pause the run with an answer deadline `deadline`.
    async fn pause_until(org: &str, run_id: &str, deadline: i64) {
        let patch = RunUpdate {
            state: Some(RunState::WaitingInput),
            input_deadline_at: Some(Some(deadline)),
            pending_question_id: Some(Some(QUESTION_ID.to_string())),
            questions_asked_inc: true,
            ..Default::default()
        };
        assert!(rca_runs::update_run(org, run_id, patch).await.unwrap());
    }

    #[tokio::test]
    async fn sg26_an_open_question_pauses_the_run_once() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let events = asking();
        let wait_minutes = get_o2_config().incidents.rca_answer_wait_minutes;
        assert_eq!(wait_minutes, 30, "the default wait");
        let wait_us = wait_minutes as i64 * 60_000_000;

        let before = now_micros();
        assert!(!end(&org, &run_id, &events, TurnResult::Persisted).await);
        let after = now_micros();

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::WaitingInput);
        let deadline = run.input_deadline_at.expect("a deadline");
        assert!(
            (before + wait_us..=after + wait_us).contains(&deadline),
            "turn end + {wait_minutes} min"
        );
        assert_eq!(run.pending_question_id.as_deref(), Some(QUESTION_ID));
        assert_eq!(run.questions_asked, 1);
        assert_eq!((run.report, run.error, run.ended_at), (None, None, None));
        assert!(run.stats.unwrap().steps.is_some(), "the turn's counts");
        let incident = incident_row(&org, &inc).await;
        assert_eq!(incident.rca_state.as_deref(), Some("waiting_input"));
        let summary =
            infra::table::rca_runs::decode::<serde_json::Value>(incident.rca_summary.as_deref())
                .unwrap();
        assert_eq!(summary["detail"], NEED);
        assert_eq!(summary["deadline_at"], deadline);
        let expected = vec![(
            run_id.clone(),
            QUESTION_ID.to_string(),
            NEED.to_string(),
            QUESTION_TEXT.to_string(),
            deadline,
        )];
        assert_eq!(needs_input(&org, &inc).await, expected);

        assert!(!end(&org, &run_id, &events, TurnResult::Persisted).await);
        let again = stored(&org, &run_id).await;
        assert_eq!(again.state, RunState::WaitingInput);
        assert_eq!(
            (again.input_deadline_at, again.questions_asked),
            (Some(deadline), 1)
        );
        assert_eq!(
            needs_input(&org, &inc).await,
            expected,
            "the event is appended once"
        );
        let events = timeline(&org, &inc).await;
        assert_eq!(completes(&events), 0);
        assert!(failures(&events).is_empty());
    }

    /// An alert run never waits; a question with no report ends it.
    #[tokio::test]
    async fn sg30_an_alert_run_never_waits_for_an_answer() {
        let _db = db().await;
        let org = format!("rca_{}", runs_table::new_run_id().to_lowercase());
        let rca_runs::StartOutcome::Started { run_id } = rca_runs::start_run(rca_runs::StartRun {
            org_id: org.clone(),
            subject: RunSubject::Alert {
                alert_id: "al_1".to_string(),
                incident_id: None,
            },
            trigger: RunTrigger::OncallPage,
            mode: RunMode::Fresh,
            started_by: "system".to_string(),
            guidance: None,
            skip_cooldown: true,
            oncall_subjects: None,
            context_used: None,
        })
        .await
        .unwrap() else {
            panic!("the alert run did not start");
        };

        assert!(end(&org, &run_id, &asking(), TurnResult::Persisted).await);

        // It does not wait: the turn's recorded hypotheses are saved without a submit.
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(record_of(&run).saved_by, Some(SavedBy::NoSubmit));
        assert_eq!(
            (
                run.questions_asked,
                run.input_deadline_at,
                run.pending_question_id
            ),
            (0, None, None)
        );
    }

    #[tokio::test]
    async fn sg26_a_third_question_closes_the_deadline_and_starts_the_finalize_turn() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        ask_twice_before(&org, &run_id).await;
        let events = asking();
        let ending = ending(&org, &run_id, &events).await;
        let question = ending
            .transcript
            .as_ref()
            .and_then(|t| t.open_question.clone())
            .unwrap();
        let prompts: Arc<Mutex<Vec<RcaPrompt>>> = Arc::default();
        let log = prompts.clone();

        let ended = ending
            .close_deadline_now_with(
                &question,
                Some(continuation(&org, &run_id, &inc)),
                move |_run, prompt| {
                    log.lock().push(prompt);
                    std::future::ready(Ok(started()))
                },
                || true,
            )
            .await;

        assert_eq!(ended, None, "the finalize turn ends the run");
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Running);
        let closed = run.deadline_closed_at.expect("the deadline is closed");
        assert_eq!(run.questions_asked, 2, "a third question is not counted");
        let prompts = prompts.lock().clone();
        assert_eq!(
            prompts,
            [RcaPrompt::Deadline {
                question_id: QUESTION_ID.to_string(),
                deadline_us: closed,
            }]
        );
        assert!(prompts[0].render().starts_with(&format!(
            "[o2-run event=answer_deadline question={QUESTION_ID}]\n"
        )));
        assert!(needs_input(&org, &inc).await.is_empty(), "no pause");
    }

    #[tokio::test]
    async fn sg26_a_third_question_whose_finalize_turn_cannot_start_ends_blocked() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        ask_twice_before(&org, &run_id).await;
        let ending = ending(&org, &run_id, &asking()).await;

        let ended = tokio::time::timeout(
            Duration::from_secs(60),
            ending.end(
                TurnResult::Persisted,
                "turn-1",
                Some(continuation(&org, &run_id, &inc)),
            ),
        )
        .await
        .expect("the finalize attempt ends");

        assert!(ended);
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.outcome.as_deref(), Some("blocked"));
        assert!(run.deadline_closed_at.is_some());
        assert_eq!(run.questions_asked, 2);
        assert!(needs_input(&org, &inc).await.is_empty());
    }

    #[tokio::test]
    async fn sg27_two_sweeps_start_one_finalize_turn() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        let deadline = now_micros() - 1_000_000;
        pause_until(&org, &run_id, deadline).await;
        let listed: Vec<RunRow> = runs_table::list_waiting_past_deadline(now_micros(), 10_000)
            .await
            .unwrap()
            .into_iter()
            .filter(|r| r.run_id == run_id)
            .collect();
        assert_eq!(listed.len(), 1, "the run is past its deadline");
        let row = listed[0].clone();
        let prompts: Arc<Mutex<Vec<RcaPrompt>>> = Arc::default();
        let sweep = |row: RunRow| {
            let log = prompts.clone();
            close_deadline_with(row, move |_run, prompt| {
                log.lock().push(prompt);
                std::future::ready(Ok(started()))
            })
        };

        let (a, b) = tokio::join!(sweep(row.clone()), sweep(row));

        assert_eq!((a.unwrap(), b.unwrap()), (false, false));
        assert_eq!(
            *prompts.lock(),
            [RcaPrompt::Deadline {
                question_id: QUESTION_ID.to_string(),
                deadline_us: deadline,
            }],
            "one finalize turn"
        );
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Running);
        assert!(run.deadline_closed_at.is_some());
        assert_eq!(
            (run.input_deadline_at, run.pending_question_id),
            (None, None)
        );
        assert_eq!(
            RCA_QUESTIONS_TOTAL
                .with_label_values(&[org.as_str(), QUESTION_DEADLINE])
                .get(),
            1
        );
        assert!(
            runs_table::list_waiting_past_deadline(now_micros(), 10_000)
                .await
                .unwrap()
                .iter()
                .all(|r| r.run_id != run_id)
        );
    }

    /// Pause the run and close its deadline, as the sweeper's winner does.
    async fn deadline_closed(org: &str, run_id: &str) {
        let deadline = now_micros() - 1_000_000;
        pause_until(org, run_id, deadline).await;
        assert!(
            runs_table::close_deadline(org, run_id, deadline)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn sg26_two_finalizers_of_a_third_question_start_one_finalize_turn() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        ask_twice_before(&org, &run_id).await;
        let events = asking();
        // Both read the run before either closed its deadline.
        let finalizers = [
            ending(&org, &run_id, &events).await,
            ending(&org, &run_id, &events).await,
        ];
        let question = finalizers[0]
            .transcript
            .as_ref()
            .and_then(|t| t.open_question.clone())
            .unwrap();
        let starts = Arc::new(Mutex::new(0));

        for finalizer in finalizers {
            let count = starts.clone();
            let ended = finalizer
                .close_deadline_now_with(
                    &question,
                    Some(continuation(&org, &run_id, &inc)),
                    move |_run, _prompt| {
                        *count.lock() += 1;
                        std::future::ready(Ok(started()))
                    },
                    || true,
                )
                .await;
            assert_eq!(ended, None);
        }

        assert_eq!(*starts.lock(), 1, "one finalize turn");
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Running);
        assert!(run.deadline_closed_at.is_some());
    }

    #[tokio::test]
    async fn sg28_a_closed_deadline_whose_finalize_turn_never_started_ends_blocked() {
        let _db = db().await;
        let timeout = get_o2_config().incidents.rca_timeout_secs;
        let now = now_micros();
        let sec = 1_000_000;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        with_session(&org, &run_id, "ses-closed").await;
        let asked_at = now - stale_threshold_us(timeout) - 300 * sec;
        add_turn(
            &org,
            turn(
                "ses-closed",
                "t1",
                ai_chat_turns::TURN_COMPLETED,
                asked_at - sec,
                Some(asked_at),
                None,
            ),
        )
        .await;
        deadline_closed(&org, &run_id).await;
        crate::alerts::rca_runs::tests::age(&org, &inc, &run_id, timeout as i64 + 121).await;

        let run = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
        assert!(sweep_run(run, now, timeout).await.unwrap());

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.outcome.as_deref(), Some("blocked"));
    }

    #[tokio::test]
    async fn sg28_a_deadline_turn_without_a_report_completes_blocked() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        deadline_closed(&org, &run_id).await;

        assert!(end(&org, &run_id, &asking(), TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.outcome.as_deref(), Some("blocked"));
        assert_eq!(run.error, None);
        let report = run.report.clone().unwrap();
        assert!(
            report.starts_with("## Blocked: no answer by the deadline"),
            "{report}"
        );
        assert!(report.contains(&format!("**Question:** {QUESTION_TEXT}")));
        assert!(report.contains(&format!("**Needed:** {NEED}")));
        assert!(
            report.contains("### Hypotheses") && report.contains(H1),
            "the ledger"
        );
        let record = record_of(&run);
        assert!(record.verdict.is_none(), "no verdict");
        assert_eq!(
            record.outcome_reason,
            Some(config::meta::oncall::rca_run::OutcomeReason::AnswerDeadline)
        );
        let card = config::meta::oncall::rca_run::summary_from_record(
            &run_id,
            RunState::Completed,
            "terminal".to_string(),
            &record,
        )
        .card;
        assert_eq!(
            card.needs.as_deref(),
            Some(NEED),
            "the unanswered need outranks ledger blind spots"
        );
        assert_eq!(list_detail(&org, &inc).await, format!("Needs: {NEED}"));
        assert_eq!(completes(&timeline(&org, &inc).await), 1);
        assert!(
            needs_input(&org, &inc).await.is_empty(),
            "it never pauses again"
        );
    }

    #[tokio::test]
    async fn sg27_a_report_after_the_deadline_is_blocked() {
        let _db = db().await;
        let (org, inc) = new_incident(None).await;
        let run_id = start(&org, &inc, RunTrigger::Manual).await;
        deadline_closed(&org, &run_id).await;
        let mut session = ledger_session(&["context", "changes", "metrics"]);
        crate::ai_chat::rca_ledger::tests::ask(
            &mut session,
            "msg_a1",
            "prt_q1",
            QUESTION_TEXT,
            3_500,
        );
        submit(
            &mut session,
            "prt_p1",
            "completed",
            json!({
                "markdown": SECOND_REPORT,
                "verdict": verdict(H1, "high", "root_cause_identified"),
            }),
            4_000,
        );
        let events = session.events;

        assert!(end(&org, &run_id, &events, TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.outcome.as_deref(), Some("blocked"));
        assert_eq!(run.report.as_deref(), Some(SECOND_REPORT));
        assert_eq!(
            record_of(&run).outcome_reason,
            Some(config::meta::oncall::rca_run::OutcomeReason::AnswerDeadline)
        );
        let card = config::meta::oncall::rca_run::summary_from_record(
            &run_id,
            RunState::Completed,
            "terminal".to_string(),
            &record_of(&run),
        )
        .card;
        assert_eq!(card.needs.as_deref(), Some(NEED));
    }

    #[test]
    fn sg28_the_deadline_detail_says_needs_once() {
        for (need, detail) in [
            ("Needs change history", Some("Needs: change history")),
            ("needs: deploy history ", Some("Needs: deploy history")),
            (
                "deploy time of checkout-api",
                Some("Needs: deploy time of checkout-api"),
            ),
            ("Needsless words", Some("Needs: Needsless words")),
            ("Needs", None),
            ("  ", None),
        ] {
            assert_eq!(needs_detail(need).as_deref(), detail, "{need:?}");
        }
    }
}
