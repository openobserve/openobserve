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

use common::meta::{
    incidents_v2::incidents_v2_enabled,
    organization::{AiDataSharingLevel, OrgAiSettings},
};
use config::{
    meta::{
        alerts::{
            incidents::{IncidentEvent, IncidentEventType},
            rca_runs::{
                RcaRunItem, RunMode, RunState, RunStats, RunSubjectType, RunTrigger,
                STALE_GRACE_SECS, is_stale, stale_threshold_us,
            },
        },
        oncall::{
            SubjectRef,
            confidence::GradeTrust,
            rca_run::{
                EndedBy, LedgerCall, LedgerTool, RcaRunRecord, RcaSubmit, RunEndInput,
                RunEndResult, leading_history_with_calls, protocol_stage,
                record_run_end_with_evidence_metadata, stage_index,
            },
        },
    },
    metrics::{
        RCA_ANSWER_WAIT_SECONDS, RCA_CONFIDENCE_GRADE_TOTAL, RCA_FIRST_HYPOTHESIS_SECONDS,
        RCA_HYPOTHESIS_LEFT_TESTING_TOTAL, RCA_LEDGER_INVALID_CALL_TOTAL,
        RCA_LEDGER_TRUNCATED_TOTAL, RCA_OUTCOME_CLAIM_TOTAL, RCA_OUTCOME_TOTAL,
        RCA_QUESTIONS_TOTAL, RCA_RUN_CONTINUATIONS_TOTAL, RCA_RUN_DURATION_SECONDS, RCA_RUN_STEPS,
        RCA_RUN_TOOL_CALLS, RCA_RUNS_WITHOUT_REPORT_TOTAL, RCA_TIMELINE_UNVERIFIED_TOTAL,
        RCA_UNVERIFIED_CITATIONS_TOTAL, RCA_VERDICT_REVISED_TOTAL,
    },
    utils::time::now_micros,
};
use futures::StreamExt;
use infra::table::{
    ai_chat_sessions, ai_chat_turns,
    alert_incidents::CaseFence,
    incident_events,
    rca_delivery_obligations::Obligation,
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
            HealthResponse, POLICY_CONTEXT_KEY, QueryRequest, RCA_AGENT_TYPE, SESSION_ID_HEADER,
            get_agent_client,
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
use tokio::{
    sync::{mpsc, watch},
    time::Instant,
};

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
    CommittedPrefix, ReadError, StreamChatStore,
    admission::{self, AdmitError, AdmittedTurn},
    cancel::cancel_chat_turn,
    fork,
    projection::Folded,
    rca_ledger::{
        RunTranscript, TranscriptQuestion, decode_run_for_org, decode_run_with,
        is_completed_hypothesis, run_tool_classes,
    },
    rca_thread::{SUBMIT_REPORT, ThreadPart, ThreadStats, ToolPart, project_rca_thread},
    read_committed_events, read_committed_prefix,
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
const CAUSE_REPAIR_RETRY_US: i64 = 60_000_000;
/// A run pauses for at most this many questions; a third one closes the deadline.
const MAX_QUESTIONS: i32 = 2;
/// `rca_questions_total{result}` of a wait the deadline ended.
const QUESTION_DEADLINE: &str = "deadline";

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
    TurnLimit {
        scope: &'static str,
        limit: usize,
        active: usize,
    },
    Credentials(String),
    AgentUnavailable(String),
    /// Another turn of the run's session is running.
    Busy,
    Other(String),
}

impl RcaTurnError {
    pub fn error_code(&self) -> &'static str {
        match self {
            Self::TurnLimit { .. } => admission::TURN_LIMIT,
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
            AdmitError::TurnLimit(refusal) => Self::TurnLimit {
                scope: refusal.scope,
                limit: refusal.limit,
                active: refusal.active,
            },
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

/// Persist the session before admission; the detached turn always runs its finalizer.
pub async fn start_rca_turn(
    run: RcaTurnRun,
    prompt: RcaPrompt,
) -> Result<TurnStarted, RcaTurnError> {
    start_turn(run, prompt, None).await
}

/// Start on the persisted fork, preserving lineage and copied progress.
pub async fn start_forked_rca_turn(
    run: RcaTurnRun,
    fork: ForkedSession,
) -> Result<TurnStarted, RcaTurnError> {
    start_turn(run, RcaPrompt::Continue, Some(fork)).await
}

async fn start_turn(
    mut run: RcaTurnRun,
    prompt: RcaPrompt,
    fork: Option<ForkedSession>,
) -> Result<TurnStarted, RcaTurnError> {
    super::rca_capabilities::enrich_context(
        &mut run.context,
        &super::rca_capabilities::rca_capabilities(&run.org_id),
    );
    // A cancel may have ended the run since the decision to continue it.
    let mut recorded_context = None;
    if run.session_id.is_some() {
        match runs_table::get_rw(&run.org_id, &run.run_id).await {
            Ok(Some(row)) if runs_table::to_item(&row).state == RunState::Running => {
                recorded_context = runs_table::decode(row.context_used.as_deref());
            }
            Ok(_) => {
                return Err(RcaTurnError::Other(format!(
                    "run {} is no longer running",
                    run.run_id
                )));
            }
            Err(e) => return Err(RcaTurnError::Other(format!("{e:#}"))),
        }
    }
    let prompt = prompt.render();
    let AgentTools {
        mut mcps,
        skills,
        unavailable,
    } = load_agent_tools(&run.org_id).await;
    let toolsets = mcps.iter().map(|m| m.name.clone()).collect();
    // No person is behind an RCA turn, so it gets no user memory.
    let memory = load_turn_memory(&run.org_id, None, false, true, &mut mcps).await;

    let session_id = match run.session_id.clone() {
        Some(session_id) => {
            record_continuation_memory(&run, recorded_context, &memory, &mcps).await;
            session_id
        }
        None => {
            let mut patch = RunUpdate {
                context_used: Some(context_used(&run.context, &mcps, &skills, &memory)),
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
                        used["history_injected"] = Value::Bool(true);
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

    guard_history_fence(&run.org_id, &run.run_id).await?;

    // The run reads as SysRcaAgent; this is `sre_agent_email(org)` and its token.
    let (email, token) = crate::organization::get_sre_agent_credentials(&run.org_id)
        .await
        .map_err(|e| RcaTurnError::Credentials(format!("{e:#}")))?;
    let auth_header = crate::auth::build_basic_auth_header(&email, &token);
    let client = get_agent_client().ok_or_else(|| {
        RcaTurnError::AgentUnavailable("the agent client is not initialized".to_string())
    })?;
    // A refused or slow health check fails the run `agent_unavailable` before admission.
    probe_health(client.health(&auth_header)).await?;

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
    let admitted = guard_admitted_run(&run, admitted).await?;
    if let RunSubject::Incident(incident_id) = &run.subject
        && run.context.get("similar_causes").is_some()
    {
        if let Err(error) = guard_history_fence(&run.org_id, &run.run_id).await {
            admission::abandon_turn(admitted, ERROR_INTERRUPTED).await;
            return Err(error);
        }
        super::rca_context::retain_dispatch_similar_causes(
            &run.org_id,
            incident_id,
            &mut run.context,
        )
        .await;
    }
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
    let on_commit = observer(&run, row.session_id.clone(), row.last_committed_seq);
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
        auth_header,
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
            toolsets,
            spec.on_commit,
        )),
        ..spec
    };
    // No reader; the turn forwards no frames and goes on to its end.
    spawn_headless_turn(spec, settings);
    Ok(started)
}

async fn guard_admitted_run(
    run: &RcaTurnRun,
    admitted: AdmittedTurn,
) -> Result<AdmittedTurn, RcaTurnError> {
    let reason = match runs_table::get_rw(&run.org_id, &run.run_id).await {
        Ok(Some(row))
            if runs_table::to_item(&row).state == RunState::Running
                && row.session_id.as_deref() == Some(admitted.row.session_id.as_str()) =>
        {
            return Ok(admitted);
        }
        Ok(_) => format!("run {} no longer owns this turn", run.run_id),
        Err(error) => format!("using the session of run {}: {error}", run.run_id),
    };
    // The lease keeps repair from retiring a cancelled run's marker before this check.
    admission::abandon_turn(admitted, ERROR_INTERRUPTED).await;
    Err(RcaTurnError::Other(reason))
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

async fn guard_history_fence(org_id: &str, run_id: &str) -> Result<(), RcaTurnError> {
    let run = runs_table::get_rw(org_id, run_id)
        .await
        .map_err(|error| RcaTurnError::Other(error.to_string()))?
        .ok_or_else(|| RcaTurnError::Other(format!("run {run_id} is no longer present")))?;
    if !infra::table::rca_fence::is_fenced(&run)
        .await
        .map_err(|error| RcaTurnError::Other(error.to_string()))?
    {
        return Ok(());
    }
    if let Some(owed) = rca_runs::fail_run_with(
        org_id,
        run_id,
        runs_table::to_item(&run).trigger,
        runs_table::RECLASSIFIED_ERROR_CODE,
        runs_table::RECLASSIFIED_ERROR_REASON,
        None,
        RunUpdate {
            withhold_if_case: true,
            ..Default::default()
        },
    )
    .await
    .map_err(|error| RcaTurnError::Other(error.to_string()))?
    {
        apply_obligations(org_id, run_id, &owed).await;
    }
    Err(RcaTurnError::Other(
        runs_table::RECLASSIFIED_ERROR_REASON.to_string(),
    ))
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
    let history_injected = !past_causes.is_empty()
        || context
            .get("previous_analysis")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty())
        || context
            .get("similar_causes")
            .and_then(Value::as_array)
            .is_some_and(|value| !value.is_empty());
    json!({
        "past_causes": past_causes,
        "skills": skills,
        "toolsets": toolsets,
        "memory": memory_used(memory, mcps),
        "history_injected": history_injected,
        "history_read": false,
        "history_reads_allowed": context
            .get("history_reads_allowed")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        "capabilities": context.get("capabilities"),
    })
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
    let (org_id, run_id) = (run.org_id.clone(), run.run_id.clone());
    // Boxed: the finalizer may start a turn whose end spawns the finalizer again.
    let task: Pin<Box<dyn Future<Output = bool> + Send>> =
        Box::pin(finalize(org_id, run_id, turn_id, end, Some(run), false));
    runtime.spawn(task);
}

/// A committed report wins; cancellation permits only stats updates.
pub async fn finalize_rca_run(org_id: String, run_id: String, turn_id: String, end: TurnEnd) {
    finalize(org_id, run_id, turn_id, end, None, false).await;
}

/// A proven orphan can end before the stale threshold unless transcript repair is pending.
async fn finalize(
    org_id: String,
    run_id: String,
    turn_id: String,
    end: TurnEnd,
    resume: Option<RcaTurnRun>,
    orphaned: bool,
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
    let item = runs_table::to_item(&run);

    let (events, turns) = match read_session(&org_id, run.session_id.as_deref()).await {
        Ok((events, turns)) => (Some(events), turns),
        Err(e) => {
            let timeout = get_o2_config().incidents.rca_timeout_secs;
            let repair_theory = incidents_v2_enabled() && run.incident_id.is_some();
            if item.state.is_terminal()
                || ((!orphaned || repair_theory)
                    && !is_stale(item.state, run.updated_at, now_micros(), timeout))
            {
                log::warn!(
                    "[RCA_TURN] cannot read the transcript of run {run_id}: {e:#}; the sweeper retries"
                );
                return false;
            }
            if repair_theory {
                repair_cause_theory_before_stale_end(&run, read_committed_prefix).await;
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

    let classes = run_tool_classes(&run).await;
    let ending = RunEnd {
        thread: events
            .as_deref()
            .map(|events| project_rca_thread(events, &turns, false, false).stats),
        reusable_steps: events.as_deref().and_then(fork::reusable_steps),
        transcript: events
            .as_deref()
            .map(|events| decode_run_for_org(events, &classes, &org_id)),
        turn_error: turns
            .iter()
            .rev()
            .find(|turn| turn.turn_id == turn_id)
            .and_then(|turn| turn.error_code.clone()),
        turn_message: end.error_message,
        usage: events.as_deref().map(RunUsage::of).unwrap_or_default(),
        org_id,
        run,
        item,
    };
    ending.end(end.result, &turn_id, resume).await
}

/// Applies the run's due deliveries now; the escalation tick's sweep retries what fails.
async fn apply_obligations(org_id: &str, run_id: &str, owed: &[Obligation]) {
    if owed.is_empty() {
        return;
    }
    if let Err(e) = rca_service::apply_delivery_obligations(org_id, run_id).await {
        log::warn!("[RCA_TURN] delivery of run {run_id} deferred to the sweep: {e:#}");
    }
}

/// The subjects no obligation of the run covers; they keep best-effort delivery.
fn unowed(subjects: Vec<SubjectRef>, owed: &[Obligation]) -> Vec<SubjectRef> {
    subjects
        .into_iter()
        .filter(|subject| !owed.iter().any(|o| o.subject == *subject))
        .collect()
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
    let events = read_session_events(org_id, session_id).await?;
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
    let details = match super::incidents::rca_turn_failure(error).details {
        Some(details) => format!("start: {code}: {details}"),
        None => format!("start: {code}"),
    };
    (ERROR_INTERRUPTED, INTERRUPTED_REASON, details)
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
    usage: RunUsage,
}

impl RunEnd {
    async fn end(&self, result: TurnResult, turn_id: &str, resume: Option<RcaTurnRun>) -> bool {
        if !self.repair_cause_changes().await {
            return false;
        }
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

    async fn repair_cause_changes(&self) -> bool {
        match self.write_cause_changes().await {
            Ok(()) => true,
            Err(error) => {
                log::warn!(
                    "[RCA_TURN] cannot repair cause theory changes for {}: {error}",
                    self.run.run_id
                );
                false
            }
        }
    }

    async fn write_cause_changes(&self) -> anyhow::Result<()> {
        if incidents_v2_enabled()
            && let Some(transcript) = self.transcript.as_ref()
            && self.run.incident_id.is_some()
        {
            repair_loaded_cause_changes(&self.run, transcript).await?;
        }
        Ok(())
    }

    async fn end_live(
        &self,
        result: TurnResult,
        turn_id: &str,
        resume: Option<RcaTurnRun>,
    ) -> Option<RunState> {
        let transcript = self.transcript.as_ref();
        let deadline_closed = self.run.deadline_closed_at.is_some();
        // Only an incident run waits; once its deadline closed it never waits again.
        if self.item.subject_type == RunSubjectType::Incident
            && !deadline_closed
            && let Some(question) = transcript.and_then(|t| t.open_question.as_ref())
        {
            if self.run.questions_asked < MAX_QUESTIONS {
                return self.wait_for_answer(question).await;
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
        let (code, reason) = no_report_error(result, self.turn_error.is_some());
        self.fail_without_report(code, reason, self.turn_details(result))
            .await
    }

    async fn reconcile(&self, terminal: Option<RunState>) {
        reconcile_steering(&self.org_id, &self.run, self.transcript.as_ref(), terminal).await;
    }

    async fn wait_for_answer(&self, question: &TranscriptQuestion) -> Option<RunState> {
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
            Ok(true) => match runs_table::get_rw(&self.org_id, &self.run.run_id).await {
                Ok(Some(run)) if runs_table::to_item(&run).state == RunState::Failed => {
                    let owed = infra::table::rca_delivery_obligations::for_run(
                        &self.org_id,
                        &self.run.run_id,
                    )
                    .await;
                    match owed {
                        Ok(owed) => self.release_without_verdict(&owed).await,
                        Err(error) => {
                            log::error!("[RCA_TURN] cannot read fenced deliveries: {error}")
                        }
                    }
                    count_run_end(
                        &self.org_id,
                        self.item.trigger,
                        RunState::Failed,
                        infra::table::rca_fence::RECLASSIFIED_ERROR_CODE,
                    );
                    self.observe(RunState::Failed);
                    Some(RunState::Failed)
                }
                Ok(_) => None,
                Err(error) => {
                    log::error!("[RCA_TURN] cannot read paused run: {error}");
                    None
                }
            },
            // Ended meanwhile (a cancel): it keeps its counts.
            Ok(false) => {
                self.write_final_stats().await;
                None
            }
            // The run stays `running` with its turn ended; the sweeper finalizes it again.
            Err(e) => {
                log::warn!(
                    "[RCA_TURN] could not pause run {} on its question: {e}",
                    self.run.run_id
                );
                None
            }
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
        let Some(thread) = self.thread.as_ref() else {
            return RunUpdate {
                withhold_if_case: self.read_history(),
                queue_cause_theory_repair: incidents_v2_enabled(),
                ..Default::default()
            };
        };
        RunUpdate {
            withhold_if_case: self.read_history(),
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
            ..Default::default()
        }
    }

    fn read_history(&self) -> bool {
        infra::table::rca_fence::read_history(&self.run)
            || self.transcript.as_ref().is_some_and(|transcript| {
                transcript.tool_log.iter().any(|call| {
                    call.success
                        && call.result_count.is_some_and(|count| count > 0)
                        && matches!(
                            call.tool.as_str(),
                            "ListIncidents"
                                | "ListIncidentRcaRuns"
                                | "GetIncidentRcaRun"
                                | "GetIncidentBrief"
                                | "GetSimilarIncidents"
                                | "ListAutoObserveIncidents"
                        )
                })
            })
    }

    async fn completion_withheld(&self, owed: &[Obligation]) -> bool {
        match runs_table::get_rw(&self.org_id, &self.run.run_id).await {
            Ok(Some(run)) if runs_table::to_item(&run).state == RunState::Completed => false,
            Ok(Some(run)) => {
                let code = runs_table::error_of(&run)
                    .map(|error| error.code)
                    .unwrap_or_default();
                count_run_end(&self.org_id, self.item.trigger, RunState::Failed, &code);
                self.observe(RunState::Failed);
                self.release_without_verdict(owed).await;
                true
            }
            other => {
                log::error!(
                    "[RCA_TURN] cannot verify committed completion {}: {other:?}",
                    self.run.run_id
                );
                true
            }
        }
    }

    async fn write_final_stats(&self) {
        let Some(transcript) = self.transcript.as_ref() else {
            return;
        };
        let result = if self.run.result.is_none() {
            let authors = self.steer_authors().await;
            record_json(
                &self.run.run_id,
                &mut partial_end(transcript, &authors).record,
            )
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

    async fn complete(&self, transcript: &RunTranscript, submit: &RcaSubmit) -> Option<RunState> {
        let ended_by = if self.run.deadline_closed_at.is_some() {
            EndedBy::AnswerDeadline
        } else {
            EndedBy::Agent
        };
        let authors = self.steer_authors().await;
        let submit = &self.prepare_submit(submit);
        let trust = run_grade_trust(&self.run, &self.org_id);
        let mut end = record_run_end_with_evidence_metadata(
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
            incidents_v2_enabled(),
        );
        if ended_by == EndedBy::AnswerDeadline {
            end.record.answer_deadline_need = transcript
                .questions
                .last()
                .and_then(|q| need_text(&q.need))
                .map(str::to_string);
        }
        let record = &mut end.record;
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
        match rca_runs::complete_run_owing(&self.org_id, &self.run.run_id, &submit.markdown, patch)
            .await
        {
            Ok(Some(owed)) => {
                if self.completion_withheld(&owed).await {
                    return Some(RunState::Failed);
                }
                count_run_end(&self.org_id, self.item.trigger, RunState::Completed, "");
                count_record(&self.org_id, self.item.trigger, &end);
                self.report_defects(submit);
                self.observe(RunState::Completed);
                self.deliver(&submit.markdown, &end, &owed).await;
                Some(RunState::Completed)
            }
            // Ended meanwhile (a cancel wins over a report): it keeps its counts.
            Ok(None) => {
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
        let mut end = record_run_end_with_evidence_metadata(
            &RunEndInput {
                submit: None,
                calls: &transcript.calls,
                tool_log: &transcript.tool_log,
                stages_run: &transcript.stages_run,
                ended_by: EndedBy::AnswerDeadline,
                completed: true,
                steer_authors: &authors,
                ended_at_us: now_micros(),
            },
            &GradeTrust::default(),
            incidents_v2_enabled(),
        );
        end.record.answer_deadline_need = transcript
            .questions
            .last()
            .and_then(|q| need_text(&q.need))
            .map(str::to_string);
        let report = deadline_report(transcript.questions.last(), &end.record);
        let mut patch = RunUpdate {
            outcome: end.record.outcome.as_ref().map(|o| o.as_str().to_string()),
            result: record_json(&self.run.run_id, &mut end.record),
            ..self.counts()
        };
        if let Some(detail) = self.deadline_detail().or(end.summary_detail.clone()) {
            let summary = patch.summary.get_or_insert_with(RunSummaryPatch::default);
            summary.detail = Some(Some(detail));
        }
        match rca_runs::complete_run_owing(&self.org_id, &self.run.run_id, &report, patch).await {
            Ok(Some(owed)) => {
                if self.completion_withheld(&owed).await {
                    return Some(RunState::Failed);
                }
                count_run_end(&self.org_id, self.item.trigger, RunState::Completed, "");
                count_record(&self.org_id, self.item.trigger, &end);
                self.observe(RunState::Completed);
                self.deliver(&report, &end, &owed).await;
                Some(RunState::Completed)
            }
            Ok(None) => {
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

    /// Hand a completed run's report, verdict and grade to the on-call path; `owed` are the
    /// obligations its completion settled, and every record they miss is told directly.
    async fn deliver(&self, report: &str, end: &RunEndResult, owed: &[Obligation]) {
        let verdict = end.verdict.as_ref();
        let grade = end.record.grade.as_ref();
        apply_obligations(&self.org_id, &self.run.run_id, owed).await;
        match self.item.subject_type {
            RunSubjectType::Incident => {
                if owed.is_empty() {
                    rca_service::deliver_incident_result(
                        &self.org_id,
                        &self.run.subject_id,
                        report,
                        verdict,
                        grade,
                    )
                    .await;
                } else {
                    rca_service::deliver_alert_result(
                        &self.org_id,
                        &self.unowed_records(owed).await,
                        report,
                        verdict,
                        grade,
                        None,
                    )
                    .await;
                }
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
                    &unowed(self.subjects(), owed),
                    report,
                    verdict,
                    grade,
                    None,
                )
                .await;
            }
        }
    }

    fn prepare_submit(&self, submit: &RcaSubmit) -> RcaSubmit {
        let mut submit = submit.clone();
        let Some(verdict) = submit.verdict.as_mut() else {
            return submit;
        };
        if verdict.report_ref.trim().is_empty() {
            verdict.report_ref = format!("{}/rca/{}", self.run.subject_id, self.run.run_id);
        }
        if !common::meta::incidents_v2::incidents_v2_enabled() {
            for action in &mut verdict.proposed_actions {
                action.evidence_ids.clear();
            }
            if let Some(step) = verdict.next_step.as_mut() {
                step.evidence_ids.clear();
            }
        }
        submit
    }

    fn report_defects(&self, submit: &RcaSubmit) {
        if submit.defects.is_empty() {
            return;
        }
        log::warn!(
            "[RCA_TURN] org {} run {}: the submitted report needed repair: {}",
            self.org_id,
            self.run.run_id,
            submit.defects.join("; ")
        );
        RCA_LEDGER_INVALID_CALL_TOTAL
            .with_label_values(&[self.org_id.as_str(), SUBMIT_REPORT])
            .inc_by(submit.defects.len() as u64);
    }

    async fn resume(&self, run: RcaTurnRun, turn_id: &str) -> Option<bool> {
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
        &self,
        run: RcaTurnRun,
        turn_id: &str,
        start: S,
        can_retry: impl Fn() -> bool,
    ) -> Option<bool>
    where
        S: FnMut(RcaTurnRun) -> F,
        F: Future<Output = Result<TurnStarted, RcaTurnError>>,
    {
        let patch = RunUpdate {
            continuations_inc: true,
            ..self.counts()
        };
        match rca_runs::update_run(&self.org_id, &self.run.run_id, patch).await {
            Ok(true) => {}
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
        let mut end = match self.transcript.as_ref() {
            Some(transcript) => Some(partial_end(transcript, &self.steer_authors().await)),
            None => None,
        };
        let extra = RunUpdate {
            result: end
                .as_mut()
                .and_then(|end| record_json(&self.run.run_id, &mut end.record)),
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
            Ok(Some(owed)) => {
                if let Some(end) = end.as_ref() {
                    count_record(&self.org_id, self.item.trigger, end);
                }
                self.observe(RunState::Failed);
                self.release_without_verdict(&owed).await;
                Some(RunState::Failed)
            }
            Ok(None) => {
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
    async fn release_without_verdict(&self, owed: &[Obligation]) {
        apply_obligations(&self.org_id, &self.run.run_id, owed).await;
        match self.item.subject_type {
            RunSubjectType::Incident if owed.is_empty() => {
                rca_service::no_verdict_for_incident(&self.org_id, &self.run.subject_id).await
            }
            RunSubjectType::Incident => {
                let rest = self.unowed_records(owed).await;
                rca_service::no_verdict_for_subjects(&self.org_id, &rest).await
            }
            RunSubjectType::Alert => {
                let rest = unowed(self.subjects(), owed);
                rca_service::no_verdict_for_subjects(&self.org_id, &rest).await
            }
        }
    }

    /// The incident's records with no obligation on this run, such as one opened while it ran.
    async fn unowed_records(&self, owed: &[Obligation]) -> Vec<SubjectRef> {
        super::incidents::incident_records(&self.org_id, &self.run.subject_id)
            .await
            .into_iter()
            .filter(|record| !owed.iter().any(|o| o.response_id == record.id))
            .map(|record| record.subject)
            .collect()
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
            self.transcript.as_ref(),
        );
    }
}

pub(crate) fn observe_end(
    org_id: &str,
    state: RunState,
    started_at_us: i64,
    thread: Option<&ThreadStats>,
    transcript: Option<&RunTranscript>,
) {
    let seconds = now_micros().saturating_sub(started_at_us).max(0) as f64 / 1_000_000.0;
    RCA_RUN_DURATION_SECONDS
        .with_label_values(&[org_id, state.as_str()])
        .observe(seconds);
    if let Some(thread) = thread {
        observe_counts(org_id, thread);
    }
    observe_first_hypothesis(org_id, started_at_us, transcript);
}

/// Kept apart from `observe_end` so a path that reads the transcript late still times the run at
/// its end.
pub(crate) fn observe_first_hypothesis(
    org_id: &str,
    started_at_us: i64,
    transcript: Option<&RunTranscript>,
) {
    if let Some(seconds) = transcript.and_then(|t| first_hypothesis_seconds(t, started_at_us)) {
        RCA_FIRST_HYPOTHESIS_SECONDS
            .with_label_values(&[org_id])
            .observe(seconds);
    }
}

/// The transcript of a run ended outside its turn, or None when the session cannot be read.
pub(crate) async fn read_transcript(org_id: &str, run: &RunRow) -> Option<RunTranscript> {
    match read_session(org_id, run.session_id.as_deref()).await {
        Ok((events, _)) => Some(decode_run_for_org(
            &events,
            &run_tool_classes(run).await,
            org_id,
        )),
        Err(e) => {
            log::warn!(
                "[RCA_TURN] cannot read the transcript of run {}: {e:#}",
                run.run_id
            );
            None
        }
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

fn run_grade_trust(run: &RunRow, org_id: &str) -> GradeTrust {
    let current = super::rca_capabilities::rca_capabilities(org_id);
    let context = runs_table::decode::<Value>(run.context_used.as_deref());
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

fn partial_end(
    transcript: &RunTranscript,
    steer_authors: &BTreeMap<String, String>,
) -> RunEndResult {
    record_run_end_with_evidence_metadata(
        &RunEndInput {
            submit: None,
            calls: &transcript.calls,
            tool_log: &transcript.tool_log,
            stages_run: &transcript.stages_run,
            ended_by: EndedBy::Agent,
            completed: false,
            steer_authors,
            ended_at_us: now_micros(),
        },
        &GradeTrust::default(),
        incidents_v2_enabled(),
    )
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
    if !record.ledger.hypotheses.is_empty() {
        report.push_str("\n### Hypotheses\n\n");
        for hypothesis in &record.ledger.hypotheses {
            report.push_str(&format!(
                "- **{}** ({})",
                hypothesis.statement,
                hypothesis.status.as_str().replace('_', " ")
            ));
            if !hypothesis.reason.is_empty() {
                report.push_str(&format!(": {}", hypothesis.reason));
            }
            report.push('\n');
        }
    }
    if !record.blind_spots.is_empty() {
        report.push_str("\n### Not checked\n\n");
        for spot in &record.blind_spots {
            report.push_str(&format!("- **{}**: {}\n", spot.title, spot.why));
        }
    }
    report
}

/// `rca_runs.result`; `None` (logged) when the record does not serialize.
fn record_json(run_id: &str, record: &mut RcaRunRecord) -> Option<Value> {
    if !incidents_v2_enabled() {
        record.strip_gaps_b5_metadata();
        for entry in &mut record.leading_history {
            entry.since_us = None;
        }
    }
    match serde_json::to_value(record) {
        Ok(value) => Some(value),
        Err(e) => {
            log::error!("[RCA_TURN] cannot serialize the record of run {run_id}: {e}");
            None
        }
    }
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

fn observer(run: &RcaTurnRun, session_id: String, held_seq: i64) -> OnCommit {
    let (tx, rx) = mpsc::unbounded_channel();
    let linked = match &run.subject {
        RunSubject::Incident(_) => true,
        RunSubject::Alert { incident_id, .. } => incident_id.is_some(),
    };
    let theory = linked.then(|| {
        let (committed, batches) = watch::channel(held_seq);
        tokio::spawn(watch_cause_changes(
            run.org_id.clone(),
            run.run_id.clone(),
            session_id.clone(),
            held_seq,
            batches,
        ));
        committed
    });
    tokio::spawn(watch_progress(
        run.org_id.clone(),
        run.run_id.clone(),
        session_id,
        held_seq,
        rx,
    ));
    Arc::new(move |events: &[DurableEvent]| {
        if incidents_v2_enabled()
            && let Some(theory) = &theory
            && let Some(last) = events.last()
            && events.iter().any(|event| {
                event_parts(event)
                    .iter()
                    .any(|part| is_completed_hypothesis(part))
            })
        {
            theory.send_if_modified(|seq| {
                let advanced = last.seq > *seq;
                *seq = (*seq).max(last.seq);
                advanced
            });
        }
        let progress = Progress::of(events);
        if !progress.is_empty() {
            // A closed task stopped writing on purpose.
            let _ = tx.send(progress);
        }
    })
}

async fn watch_cause_changes(
    org_id: String,
    run_id: String,
    session_id: String,
    mut after: i64,
    mut batches: watch::Receiver<i64>,
) {
    while batches.changed().await.is_ok() {
        let through = *batches.borrow_and_update();
        if !incidents_v2_enabled() {
            continue;
        }
        let events = match read_session_events(&org_id, &session_id).await {
            Ok(events) => events,
            Err(error) => {
                log::warn!("[RCA_TURN] cannot read cause theory changes for {run_id}: {error:#}");
                continue;
            }
        };
        let end = events.partition_point(|event| event.seq <= through);
        match write_observed_cause_changes(&org_id, &run_id, after, &events[..end]).await {
            Ok(()) => after = through,
            Err(error) => {
                log::warn!("[RCA_TURN] cannot write cause theory changes for {run_id}: {error}");
            }
        }
    }
}

async fn write_observed_cause_changes(
    org_id: &str,
    run_id: &str,
    after: i64,
    events: &[DurableEvent],
) -> Result<(), sea_orm::DbErr> {
    if !incidents_v2_enabled() {
        return Ok(());
    }
    let transcript = decode_run_with(events, &Default::default());
    append_cause_changes(org_id, run_id, &transcript.calls, after).await
}

async fn read_session_events(org_id: &str, session_id: &str) -> anyhow::Result<Vec<DurableEvent>> {
    let primary = infra::db::get_orm_client_rw().await;
    let Some(row) = ai_chat_sessions::get_with(primary, org_id, session_id).await? else {
        return Ok(Vec::new());
    };
    Ok(read_committed_events(&row, ai_chat_sessions::NO_SEQ).await?)
}

async fn cause_fork_seed(run: &RunRow, session: &ai_chat_sessions::Model) -> anyhow::Result<i64> {
    if let Some(seed) = session.fork_seed_seq {
        return Ok(seed);
    }
    let used = runs_table::decode::<Value>(run.context_used.as_deref()).unwrap_or_default();
    if used["resumed_from"]["run_id"].as_str().is_none() {
        return Ok(ai_chat_sessions::NO_SEQ);
    }
    // Older forks recorded their first new seq at turn admission.
    let primary = infra::db::get_orm_client_rw().await;
    let turns =
        ai_chat_turns::list_for_session_with(primary, &run.org_id, &session.session_id).await?;
    Ok(turns
        .iter()
        .filter_map(|turn| turn.start_seq)
        .min()
        .map_or(session.last_committed_seq, |first| first.saturating_sub(1)))
}

async fn repair_loaded_cause_changes(
    run: &RunRow,
    transcript: &RunTranscript,
) -> anyhow::Result<()> {
    let after = match run.session_id.as_deref() {
        Some(session_id) => {
            let primary = infra::db::get_orm_client_rw().await;
            let Some(session) =
                ai_chat_sessions::get_with(primary, &run.org_id, session_id).await?
            else {
                return Ok(());
            };
            if session.status != ai_chat_sessions::STATUS_ACTIVE {
                return Ok(());
            }
            cause_fork_seed(run, &session).await?
        }
        None => ai_chat_sessions::NO_SEQ,
    };
    append_cause_changes(&run.org_id, &run.run_id, &transcript.calls, after).await?;
    Ok(())
}

async fn repair_cause_theory_prefix(
    run: &RunRow,
    session_id: &str,
    read: impl AsyncFn(&ai_chat_sessions::Model, i64) -> Result<CommittedPrefix, ReadError>,
) -> anyhow::Result<bool> {
    if infra::table::rca_fence::is_fenced(run).await? {
        return Ok(true);
    }
    let primary = infra::db::get_orm_client_rw().await;
    let Some(session) = ai_chat_sessions::get_with(primary, &run.org_id, session_id).await? else {
        return Ok(true);
    };
    if session.status != ai_chat_sessions::STATUS_ACTIVE {
        return Ok(true);
    }
    let after = cause_fork_seed(run, &session).await?;
    let prefix = read(&session, ai_chat_sessions::NO_SEQ).await?;
    write_observed_cause_changes(&run.org_id, &run.run_id, after, &prefix.events).await?;
    Ok(prefix.lost_from.is_none())
}

async fn repair_cause_theory_before_stale_end(
    run: &RunRow,
    read: impl AsyncFn(&ai_chat_sessions::Model, i64) -> Result<CommittedPrefix, ReadError>,
) {
    let Some(session_id) = run.session_id.as_deref() else {
        return;
    };
    if let Err(error) = repair_cause_theory_prefix(run, session_id, read).await {
        log::warn!(
            "[RCA_TURN] cannot read cause theory prefix for {}: {error:#}",
            run.run_id
        );
    }
}

async fn append_cause_changes(
    org_id: &str,
    run_id: &str,
    calls: &[LedgerCall],
    after: i64,
) -> Result<(), sea_orm::DbErr> {
    if !incidents_v2_enabled() {
        return Ok(());
    }
    let changes: Vec<_> = leading_history_with_calls(calls)
        .windows(2)
        .filter_map(|pair| {
            let [(old, _), (new, call)] = pair else {
                return None;
            };
            if call.seq <= after
                || call.part_id.is_empty()
                || old.statement.trim().is_empty()
                || new.statement.trim().is_empty()
            {
                return None;
            }
            Some(IncidentEvent {
                timestamp: call.at_us,
                seq: 0,
                event_type: IncidentEventType::CauseTheoryChanged {
                    run_id: run_id.to_owned(),
                    was: old.statement.clone(),
                    theory: new.statement.clone(),
                    part_id: call.part_id.clone(),
                    unconfirmed: true,
                },
            })
        })
        .collect();
    if !changes.is_empty() {
        incident_events::append_cause_theory_changes(org_id, run_id, &changes).await?;
    }
    Ok(())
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
    cancel_rca_run_in_episode(org_id, incident_id, user_id, None).await
}

pub(super) async fn cancel_rca_run_in_episode(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
    episode: Option<infra::table::alert_incidents::Episode>,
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
    cancel_loaded_run(org_id, incident_id, user_id, run, episode, stop_turn).await
}

pub async fn cancel_expected_rca_run(
    org_id: &str,
    incident_id: &str,
    run_id: &str,
    user_id: &str,
    case_fence: CaseFence,
) -> anyhow::Result<Option<String>> {
    if !incidents_v2_enabled() {
        return Ok(None);
    }
    infra::race_point!("rca_cancel.before_run_lookup");
    let Some(cancelled) =
        runs_table::cancel_expected_run(org_id, incident_id, run_id, user_id, case_fence).await?
    else {
        return Ok(None);
    };
    finish_cancellation(org_id, &cancelled.run, stop_turn).await;
    apply_obligations(org_id, run_id, &cancelled.obligations).await;
    Ok(Some(cancelled.run.run_id))
}

async fn cancel_loaded_run<S>(
    org_id: &str,
    incident_id: &str,
    user_id: &str,
    run: RunRow,
    episode: Option<infra::table::alert_incidents::Episode>,
    stop: S,
) -> anyhow::Result<Option<String>>
where
    S: AsyncFn(&str, &str),
{
    if !runs_table::to_item(&run).state.is_live() {
        return Ok(None);
    }
    let cancel = RunUpdate {
        episode,
        queue_cause_theory_repair: incidents_v2_enabled(),
        ..RunUpdate::cancelled(user_id, now_micros())
    };
    if !rca_runs::update_run(org_id, &run.run_id, cancel).await? {
        return Ok(None);
    }
    finish_cancellation(org_id, &run, stop).await;
    // No verdict is coming, so nothing may go on holding a page for one.
    rca_service::skip_analysis_for_incident(org_id, incident_id).await;
    Ok(Some(run.run_id))
}

async fn finish_cancellation<S>(org_id: &str, run: &RunRow, stop: S)
where
    S: AsyncFn(&str, &str),
{
    let run_id = &run.run_id;
    let item = runs_table::to_item(run);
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
        None,
    );

    // An answer can resume work in the same session while the cancel is waiting.
    if let Some(session_id) = run.session_id.as_deref() {
        stop(org_id, session_id).await;
    }
    // What the transcript shows read stays read; every other row is not read.
    let transcript = read_transcript(org_id, run).await;
    if incidents_v2_enabled()
        && let Some(transcript) = transcript.as_ref()
        && let Err(error) = repair_loaded_cause_changes(run, transcript).await
    {
        log::warn!(
            "[RCA_TURN] cannot repair cause theory changes for cancelled run {run_id}: {error}"
        );
    }
    observe_first_hypothesis(org_id, run.started_at, transcript.as_ref());
    reconcile_steering(org_id, run, transcript.as_ref(), Some(RunState::Cancelled)).await;
    log::info!(
        "[RCA_TURN] cancelled run {run_id} of incident {}",
        run.subject_id
    );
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
    let principal = item
        .trigger
        .is_user_started()
        .then_some(run.started_by.as_str());
    let context = super::rca_context::incident_context(
        &run.org_id,
        &incident_id,
        previous,
        None,
        super::rca_context::IncidentContextPrincipal::Run {
            user: principal,
            run_id: &run.run_id,
        },
    )
    .await;
    Ok(RcaTurnRun {
        org_id: run.org_id.clone(),
        run_id: run.run_id.clone(),
        subject: RunSubject::Incident(incident_id),
        trigger: item.trigger,
        mode: item.mode,
        context: rca_service::rca_context_json(&context),
        session_id: Some(session_id),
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
    let auth = match crate::organization::get_sre_agent_credentials(org_id).await {
        Ok((email, token)) => crate::auth::build_basic_auth_header(&email, &token),
        Err(e) => {
            // o2-ai still accepts the internal secret the client attaches.
            log::warn!(
                "[RCA_TURN] no SysRcaAgent credentials to cancel {org_id}/{session_id}: {e}"
            );
            String::new()
        }
    };
    match cancel_chat_turn(org_id, session_id, &auth).await {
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
    if incidents_v2_enabled() {
        sweep_cause_theory_repairs(now).await?;
    }
    Ok(ended)
}

async fn sweep_cause_theory_repairs(now: i64) -> anyhow::Result<()> {
    let repairs = runs_table::due_cause_theory_repairs(now, SWEEP_BATCH).await?;
    let mut pending = futures::stream::iter(repairs)
        .map(|(org, run_id)| async move { sweep_cause_theory_repair(&org, &run_id).await })
        .buffer_unordered(SWEEP_CONCURRENCY);
    while let Some(repair) = pending.next().await {
        repair?;
    }
    Ok(())
}

async fn sweep_cause_theory_repair(org: &str, run_id: &str) -> Result<(), sea_orm::DbErr> {
    match repair_queued_cause_changes(org, run_id, read_committed_prefix).await {
        Ok(true) => return Ok(()),
        Ok(false) => {}
        Err(error) => log::warn!("[RCA_TURN] cause theory repair for {run_id}: {error:#}"),
    }
    let next_at = now_micros().saturating_add(CAUSE_REPAIR_RETRY_US);
    runs_table::defer_cause_theory_repair(org, run_id, next_at).await
}

async fn repair_queued_cause_changes(
    org: &str,
    run_id: &str,
    read: impl AsyncFn(&ai_chat_sessions::Model, i64) -> Result<CommittedPrefix, ReadError>,
) -> anyhow::Result<bool> {
    if !incidents_v2_enabled() {
        return Ok(false);
    }
    if let Some(run) = runs_table::get_rw(org, run_id).await? {
        if !runs_table::to_item(&run).state.is_terminal() {
            return Ok(false);
        }
        if let Some(session_id) = run.session_id.as_deref() {
            let Some(lease) = free_turn_lease(org, session_id).await else {
                return Ok(false);
            };
            let complete = repair_cause_theory_prefix(&run, session_id, read).await;
            lease.release().await;
            if !complete? {
                return Ok(false);
            }
        }
    }
    if !incidents_v2_enabled() {
        return Ok(false);
    }
    runs_table::finish_cause_theory_repair(org, run_id).await?;
    Ok(true)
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
        transcript: Some(decode_run_for_org(
            &events,
            &run_tool_classes(&run).await,
            org_id,
        )),
        reusable_steps: fork::reusable_steps(&events),
        turn_error: None,
        turn_message: None,
        usage: RunUsage::of(&events),
        run,
        item,
    };
    if !ending.repair_cause_changes().await {
        return false;
    }
    let ended = ending.complete_at_deadline().await;
    ending.reconcile(ended).await;
    ended.is_some()
}

async fn sweep_run(run: RunRow, now: i64, timeout_secs: u64) -> anyhow::Result<bool> {
    if let Some(session_id) = run.session_id.clone() {
        let turns = ai_chat_turns::list_for_session(&run.org_id, &session_id).await?;
        // Allow the resumed turn its admission grace period before applying lost-turn rules.
        if let Some(turn) = turns.last()
            && !resumed_after(turn, run.updated_at)
        {
            let Some(result) = lost_turn_result(turn, now, timeout_secs) else {
                if turn.status == ai_chat_turns::TURN_RUNNING {
                    return end_orphaned_turn(run, turn, now).await;
                }
                return Ok(false);
            };
            if turn.status == ai_chat_turns::TURN_RUNNING
                && let Err(e) = ai_chat_turns::finish(
                    &run.org_id,
                    &session_id,
                    &turn.turn_id,
                    ai_chat_turns::TURN_INTERRUPTED,
                    Some(STREAM_INTERRUPTED),
                    None,
                    turn.end_seq,
                    now,
                )
                .await
            {
                log::warn!(
                    "[RCA_TURN] could not close the dead turn {} of run {}: {e}",
                    turn.turn_id,
                    run.run_id
                );
            }
            let end = TurnEnd {
                result,
                committed_seq: turn.end_seq.unwrap_or(ai_chat_sessions::NO_SEQ),
                error_message: None,
            };
            return Ok(finalize(
                run.org_id,
                run.run_id,
                turn.turn_id.clone(),
                end,
                None,
                false,
            )
            .await);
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
        usage: RunUsage::default(),
    };
    let Some(owed) = rca_runs::fail_run_with(
        &ending.org_id,
        &ending.run.run_id,
        ending.item.trigger,
        runs_table::STALE_ERROR_CODE,
        runs_table::STALE_ERROR_REASON,
        None,
        RunUpdate {
            queue_cause_theory_repair: incidents_v2_enabled(),
            ..Default::default()
        },
    )
    .await?
    else {
        return Ok(false);
    };
    ending.observe(RunState::Failed);
    match ending.item.subject_type {
        RunSubjectType::Incident => {
            rca_service::skip_analysis_for_incident(&ending.org_id, &ending.run.subject_id).await;
        }
        RunSubjectType::Alert => ending.release_without_verdict(&owed).await,
    }
    ending.reconcile(Some(RunState::Failed)).await;
    Ok(true)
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
    let end = TurnEnd {
        result: TurnResult::Interrupted,
        committed_seq: turn.end_seq.unwrap_or(ai_chat_sessions::NO_SEQ),
        error_message: None,
    };
    Ok(finalize(
        run.org_id,
        run.run_id,
        turn.turn_id.clone(),
        end,
        resume,
        true,
    )
    .await)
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

fn resumed_after(turn: &ai_chat_turns::Model, run_updated_at: i64) -> bool {
    let grace_us = i64::try_from(STALE_GRACE_SECS)
        .unwrap_or(i64::MAX)
        .saturating_mul(1_000_000);
    turn.status != ai_chat_turns::TURN_RUNNING
        && run_updated_at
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
    use config::meta::oncall::{AnalysisStatus, rca_run::record_run_end};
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
    }
    use crate::{
        ai_chat::{
            rca_ledger::{
                decode_run,
                tests::{H1, H2, hypothesis, ledger_session, submit, verdict},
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

    /// F3: a subject the run holds no obligation for still gets the direct delivery.
    #[test]
    fn only_the_subjects_without_an_obligation_are_told_directly() {
        use config::meta::oncall::SubjectType;
        use infra::table::rca_delivery_obligations::ObligationState;

        let armed = SubjectRef::new(SubjectType::Alert, "alert_a", 1);
        let late = SubjectRef::new(SubjectType::Alert, "alert_b", 1);
        let owed = [Obligation {
            id: "o1".to_string(),
            org_id: "org".to_string(),
            run_id: "run".to_string(),
            response_id: "resp_a".to_string(),
            subject: armed.clone(),
            ladder_run: 1,
            kind: None,
            state: ObligationState::Pending,
            attempts: 0,
            next_attempt_at_us: 0,
        }];
        let both = vec![armed.clone(), late.clone()];
        assert_eq!(unowed(both.clone(), &owed), [late]);
        assert_eq!(unowed(both.clone(), &[]), both);
    }

    // ---- the prompt ----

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

    fn theory_batch(session: &mut Session, part: &str, theory: &str, at: i64) {
        session.tool(
            "msg_theory",
            part,
            "record_hypothesis",
            "completed",
            hypothesis("h1", theory, "likely", vec![]),
            json!({}),
            at,
            at + 1,
        );
    }

    async fn theory_timeline(org: &str, incident: &str) -> Vec<Value> {
        infra::table::incident_events::get(org, incident)
            .await
            .unwrap()
            .into_iter()
            .filter(|event| {
                matches!(
                    event.event_type,
                    IncidentEventType::CauseTheoryChanged { .. }
                )
            })
            .map(|event| serde_json::to_value(event).unwrap())
            .collect()
    }

    async fn theory_session(org: &str, run: &str) -> String {
        let id = sea_orm::prelude::Uuid::new_v4().to_string();
        ai_chat_sessions::get_or_create(org, &id, "owner", "owner", RCA_AGENT_TYPE, now_micros())
            .await
            .unwrap();
        with_session(org, run, &id).await;
        id
    }

    fn theory_repair_events() -> Vec<DurableEvent> {
        let mut session = Session::new();
        session.message("msg_theory", "assistant", json!({"created": T}));
        theory_batch(&mut session, "prt_a", H1, 10);
        theory_batch(&mut session, "prt_b", H2, 20);
        theory_batch(&mut session, "prt_c", H1, 30);
        session.events
    }

    #[tokio::test]
    async fn gaps_b3_finalizer_excludes_revisions_at_or_before_the_fork_seed() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        if !crate::alerts::rca_runs::tests::s19_meta().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, incident) = new_incident(None).await;
            let run = start(&org, &incident, RunTrigger::Resume).await;
            let session = theory_session(&org, &run).await;
            let events = theory_repair_events();
            assert!(
                ai_chat_sessions::set_run_fork_seed(&org, &session, events[2].seq)
                    .await
                    .unwrap()
            );

            assert!(end(&org, &run, &events, TurnResult::Persisted).await);
            let changes = theory_timeline(&org, &incident).await;
            assert_eq!(changes.len(), 1);
            assert_eq!(changes[0]["data"]["part_id"], "prt_c");
            assert_eq!(changes[0]["data"]["was"], H2);
        })
        .await;
    }

    #[tokio::test]
    async fn gaps_b3_cancelled_run_repair_survives_read_failure() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        if !crate::alerts::rca_runs::tests::s19_meta().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, incident) = new_incident(None).await;
            let run = start(&org, &incident, RunTrigger::Manual).await;
            theory_session(&org, &run).await;
            let cancel = RunUpdate {
                state: Some(RunState::Cancelled),
                queue_cause_theory_repair: true,
                ..Default::default()
            };
            assert!(rca_runs::update_run(&org, &run, cancel).await.unwrap());

            let failed = repair_queued_cause_changes(&org, &run, async |_, _| {
                Err(ReadError::Search("unavailable".into()))
            })
            .await;
            assert!(failed.is_err());
            assert!(
                runs_table::due_cause_theory_repairs(now_micros(), 1_000)
                    .await
                    .unwrap()
                    .contains(&(org.clone(), run.clone()))
            );

            assert!(
                repair_queued_cause_changes(&org, &run, async |_, _| {
                    Ok(CommittedPrefix {
                        events: theory_repair_events(),
                        lost_from: None,
                    })
                })
                .await
                .unwrap()
            );
            assert_eq!(theory_timeline(&org, &incident).await.len(), 2);
            assert!(
                !runs_table::due_cause_theory_repairs(now_micros(), 1_000)
                    .await
                    .unwrap()
                    .contains(&(org, run))
            );
        })
        .await;
    }

    #[tokio::test]
    async fn gaps_b3_stale_run_repairs_verified_prefix_and_retries_the_tail() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        if !crate::alerts::rca_runs::tests::s19_meta().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, incident) = new_incident(None).await;
            let run = start(&org, &incident, RunTrigger::Manual).await;
            theory_session(&org, &run).await;
            let row = runs_table::get_rw(&org, &run).await.unwrap().unwrap();
            repair_cause_theory_before_stale_end(&row, async |_, _| {
                let mut events = theory_repair_events();
                let lost_from = events.pop().map(|event| event.seq);
                Ok(CommittedPrefix { events, lost_from })
            })
            .await;
            assert_eq!(theory_timeline(&org, &incident).await.len(), 1);
            let mut finalizer = ending(&org, &run, &[]).await;
            finalizer.thread = None;
            finalizer.transcript = None;
            assert!(finalizer.end(TurnResult::Interrupted, "turn-1", None).await);
            assert!(
                runs_table::due_cause_theory_repairs(now_micros(), 1_000)
                    .await
                    .unwrap()
                    .contains(&(org.clone(), run.clone()))
            );

            assert!(
                repair_queued_cause_changes(&org, &run, async |_, _| {
                    Ok(CommittedPrefix {
                        events: theory_repair_events(),
                        lost_from: None,
                    })
                })
                .await
                .unwrap()
            );
            let changes = theory_timeline(&org, &incident).await;
            assert_eq!(changes.len(), 2);
            assert_eq!(changes[1]["data"]["part_id"], "prt_c");
        })
        .await;
    }

    #[tokio::test]
    async fn gaps_b3_replacing_a_stale_run_queues_its_revisions() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        use crate::alerts::rca_runs::tests::{age, s19_meta};

        if !s19_meta().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, incident) = new_incident(None).await;
            let stale = start(&org, &incident, RunTrigger::Manual).await;
            theory_session(&org, &stale).await;
            let timeout = get_o2_config().incidents.rca_timeout_secs;
            age(&org, &incident, &stale, timeout as i64 + 121).await;

            let new = start(&org, &incident, RunTrigger::Manual).await;
            assert_ne!(new, stale);
            assert_eq!(stored(&org, &stale).await.state, RunState::Failed);
            assert!(
                runs_table::due_cause_theory_repairs(now_micros(), 1_000)
                    .await
                    .unwrap()
                    .contains(&(org.clone(), stale.clone()))
            );
            runs_table::finish_cause_theory_repair(&org, &stale)
                .await
                .unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn gaps_b3_cause_theory_changes_are_written_once_and_repaired_at_finalize() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        if !crate::alerts::rca_runs::tests::s19_meta().await {
            return;
        }
        with_incidents_v2(true, async {
            let (org, incident) = new_incident(None).await;
            let run = start(&org, &incident, RunTrigger::Manual).await;
            let mut session = Session::new();
            session.message("msg_theory", "assistant", json!({"created": T}));
            theory_batch(&mut session, "prt_empty", "", 5);
            theory_batch(&mut session, "prt_a1", H1, 10);
            let first = session.events.last().unwrap().seq;
            write_observed_cause_changes(&org, &run, -1, &session.events)
                .await
                .unwrap();
            assert!(theory_timeline(&org, &incident).await.is_empty());

            theory_batch(&mut session, "prt_b1", H2, 20);
            let (left, right) = tokio::join!(
                write_observed_cause_changes(&org, &run, first, &session.events),
                write_observed_cause_changes(&org, &run, first, &session.events),
            );
            left.unwrap();
            right.unwrap();
            let live = theory_timeline(&org, &incident).await;
            assert_eq!(live.len(), 1);
            assert_eq!(live[0]["type"], "CauseTheoryChanged");
            assert_eq!(live[0]["timestamp"], (T + 20) * 1_000);
            assert_eq!(
                live[0]["data"],
                json!({"run_id": run, "was": H1, "theory": H2, "part_id": "prt_b1", "unconfirmed": true}),
            );
            let second = session.events.last().unwrap().seq;

            theory_batch(&mut session, "prt_a2", H1, 30);
            write_observed_cause_changes(&org, &run, second, &session.events)
                .await
                .unwrap();
            theory_batch(&mut session, "prt_b2", H2, 40);
            assert!(end(&org, &run, &session.events, TurnResult::Persisted).await);
            assert!(!end(&org, &run, &session.events, TurnResult::Persisted).await);
            let changes = theory_timeline(&org, &incident).await;
            assert_eq!(changes.len(), 3);
            assert_eq!(changes[1]["data"]["part_id"], "prt_a2");
            assert_eq!(changes[1]["data"]["theory"], H1);
            assert_eq!(changes[2]["data"]["part_id"], "prt_b2");
            assert_eq!(changes[2]["data"]["theory"], H2);
        })
        .await;
    }

    #[tokio::test]
    async fn gaps_b3_cause_theory_changes_are_not_written_with_v2_off() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        if !crate::alerts::rca_runs::tests::s19_meta().await {
            return;
        }
        let (org, incident) = new_incident(None).await;
        let run = start(&org, &incident, RunTrigger::Manual).await;
        let mut session = Session::new();
        session.message("msg_theory", "assistant", json!({"created": T}));
        theory_batch(&mut session, "prt_a", H1, 10);
        theory_batch(&mut session, "prt_b", H2, 20);
        with_incidents_v2(false, async {
            write_observed_cause_changes(&org, &run, -1, &session.events)
                .await
                .unwrap();
            ending(&org, &run, &session.events)
                .await
                .write_cause_changes()
                .await
                .unwrap();
        })
        .await;
        assert!(theory_timeline(&org, &incident).await.is_empty());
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

    /// One ledger call `after_s` seconds after `started`.
    fn ledger_call(seq: i64, tool: LedgerTool, started: i64, after_s: i64) -> LedgerCall {
        LedgerCall {
            seq,
            part_id: String::new(),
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
        observe_end(org, RunState::Completed, started, None, Some(&transcript));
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
        observe_end(org, RunState::Failed, started, None, Some(&blind_spot_only));
        observe_end(org, RunState::Failed, started, None, None);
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
        observe_end(org, RunState::Completed, started, None, Some(&resumed));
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
        observe_end(org, RunState::Failed, started, None, Some(&only_copied));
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
            cancel_loaded_run(&org, &inc, "responder", seen, None, async |_, _| abort
                .abort())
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
                "timeline": [{"at": 1, "text": "Errors began", "status": "confirmed", "evidence_ids": ["e1"]}],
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
        let mut end = record_run_end(&RunEndInput {
            submit: transcript.submit.as_ref(),
            calls: &transcript.calls,
            tool_log: &transcript.tool_log,
            stages_run: &transcript.stages_run,
            ended_by: EndedBy::Agent,
            completed,
            steer_authors: &BTreeMap::new(),
            ended_at_us,
        });
        if !common::meta::incidents_v2::incidents_v2_enabled() {
            for entry in &mut end.record.leading_history {
                entry.since_us = None;
            }
        }
        end
    }

    #[tokio::test]
    async fn gaps_b2_run_record_omits_theory_times_with_v2_off() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        let events = crate::alerts::rca_live::tests::hypothesis_events();
        let transcript = decode_run(&events);
        let mut record = partial_end(&transcript, &BTreeMap::new()).record;
        let on = with_incidents_v2(true, async { record_json("run", &mut record).unwrap() }).await;
        assert_eq!(on["leading_history"][0]["since_us"], 1_004_000);
        assert_eq!(on["leading_history"][1]["since_us"], 1_005_000);

        let off =
            with_incidents_v2(false, async { record_json("run", &mut record).unwrap() }).await;
        let history = off["leading_history"].as_array().unwrap();
        assert_eq!(history.len(), 2);
        assert!(history.iter().all(|entry| entry.get("since_us").is_none()));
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

    #[tokio::test]
    async fn gaps_b3_rca_citations_are_gated_at_finalize_and_summary_serve() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        use crate::alerts::{
            rca_live::{RunParts, RunSession, StoreReader},
            rca_runs::tests::s19_meta,
        };

        if !s19_meta().await {
            return;
        }
        let mut v = verdict(H1, "high", "root_cause_identified");
        v["proposed_actions"] = json!([
            {"title": "Scale", "kind": "scale", "detail": "Add capacity", "evidence_ids": ["e1"]}
        ]);
        v["next_step"] = json!({"leads": ["B1"], "why": "Check the pool", "evidence_ids": ["e1"]});
        let events = reported(&ALL_STAGES, v);
        for enabled in [true, false] {
            let (org, inc) = new_incident(None).await;
            let run_id = start(&org, &inc, RunTrigger::Manual).await;
            assert!(
                with_incidents_v2(enabled, end(&org, &run_id, &events, TurnResult::Persisted))
                    .await
            );
            let run = runs_table::get_rw(&org, &run_id).await.unwrap().unwrap();
            let result: Value = serde_json::from_str(run.result.as_deref().unwrap()).unwrap();
            let verdict = &result["verdict"];
            let expected_ids = enabled.then(|| json!(["e1"]));
            assert_eq!(
                verdict["proposed_actions"][0].get("evidence_ids"),
                expected_ids.as_ref()
            );
            assert_eq!(
                verdict["next_step"].get("evidence_ids"),
                expected_ids.as_ref()
            );

            for serve_enabled in [true, false] {
                let summary = with_incidents_v2(serve_enabled, async {
                    RunParts::new(&org, &run, &RunSession::None, &StoreReader)
                        .summary(Some(&[]))
                        .await
                        .unwrap()
                })
                .await;
                let card = serde_json::to_value(summary.card).unwrap();
                assert_eq!(card.get("proposed_actions").is_some(), serve_enabled);
                let expected_numbers = (enabled && serve_enabled).then(|| json!([1]));
                assert_eq!(card.get("next_check_evidence"), expected_numbers.as_ref());
                if serve_enabled {
                    let action_numbers = if enabled { json!([1]) } else { json!([]) };
                    assert_eq!(card["proposed_actions"][0]["evidence"], action_numbers);
                }
            }
        }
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
        let events = reported(&ALL_STAGES, verdict(H1, "high", "root_cause_identified"));

        assert!(end(&org, &run_id, &events, TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Completed);
        assert_eq!(run.report.as_deref(), Some(SECOND_REPORT));
        let record = record_of(&run);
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

        assert!(end(&org, &run_id, &events, TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.as_ref().unwrap().code, ERROR_NO_REPORT);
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
        let submitted = ending.prepare_submit(transcript.submit.as_ref().unwrap());
        let delivered = record_run_end(&RunEndInput {
            submit: Some(&submitted),
            calls: &transcript.calls,
            tool_log: &transcript.tool_log,
            stages_run: &transcript.stages_run,
            ended_by: EndedBy::Agent,
            completed: true,
            steer_authors: &BTreeMap::new(),
            ended_at_us: now_micros(),
        })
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
        assert_eq!(submit_defects(&org), 1);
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
        let started =
            tokio::time::timeout(Duration::from_secs(60), start_forked_rca_turn(run, fork))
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
        let ending = ending(&org, &run_id, &without_report(rca_session())).await;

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
        let ending = ending(&org, &run_id, &without_report(rca_session())).await;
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

    // Real clock: even the 10x fast_clock turns a 500 ms CI stall into a false 5 s backoff.
    #[tokio::test]
    async fn other_start_errors_fail_the_continuation_at_once() {
        let _db = db().await;
        for (error, can_retry, code) in [
            (RcaTurnError::Busy, true, "busy"),
            (
                RcaTurnError::TurnLimit {
                    scope: "org",
                    limit: 10,
                    active: 10,
                },
                true,
                "turn_limit",
            ),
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
            let ending = ending(&org, &run_id, &without_report(rca_session())).await;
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
            recipients: Vec::new(),
            page_key: None,
        })
        .await
        .unwrap() else {
            panic!("the alert run did not start");
        };

        assert!(end(&org, &run_id, &asking(), TurnResult::Persisted).await);

        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(run.error.unwrap().code, ERROR_NO_REPORT);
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
    #[tokio::test]
    async fn fenced_completion_vs_reclassify_h_open_question_fails_without_need() {
        if !crate::alerts::rca_runs::tests::s19_meta().await {
            return;
        }
        let (org, incident_id) = new_incident(None).await;
        let run_id = start(&org, &incident_id, RunTrigger::Manual).await;
        rca_runs::update_run(
            &org,
            &run_id,
            RunUpdate {
                context_used: Some(json!({"history_read": true})),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        infra::table::alert_incidents::mark_security_case(&org, &incident_id)
            .await
            .unwrap();
        assert!(end(&org, &run_id, &asking(), TurnResult::Persisted).await);
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert_eq!(
            run.error.as_ref().unwrap().code,
            infra::table::rca_fence::RECLASSIFIED_ERROR_CODE
        );
        assert!(run.pending_question_id.is_none() && run.input_deadline_at.is_none());
        assert!(needs_input(&org, &incident_id).await.is_empty());
        let incident = incident_row(&org, &incident_id).await;
        let summary = runs_table::decode::<Value>(incident.rca_summary.as_deref()).unwrap();
        assert_eq!(
            summary["detail"],
            infra::table::rca_fence::RECLASSIFIED_ERROR_REASON
        );
        assert!(!summary.to_string().contains(QUESTION_TEXT));
        assert!(!summary.to_string().contains(NEED));
    }

    #[tokio::test]
    async fn fenced_completion_vs_reclassify_f_answer_deadline_drops_blind_spot() {
        if !crate::alerts::rca_runs::tests::s19_meta().await {
            return;
        }
        let (org, incident_id) = new_incident(None).await;
        let run_id = start(&org, &incident_id, RunTrigger::Manual).await;
        rca_runs::update_run(
            &org,
            &run_id,
            RunUpdate {
                context_used: Some(json!({"history_read": true})),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        let deadline = now_micros() - 1;
        pause_until(&org, &run_id, deadline).await;
        assert!(
            runs_table::close_deadline(&org, &run_id, deadline)
                .await
                .unwrap()
        );
        infra::table::alert_incidents::mark_security_case(&org, &incident_id)
            .await
            .unwrap();
        let ending = ending(&org, &run_id, &asking()).await;
        assert_eq!(ending.complete_at_deadline().await, Some(RunState::Failed));
        let run = stored(&org, &run_id).await;
        assert_eq!(run.state, RunState::Failed);
        assert!(
            run.report.is_none()
                && run.result.is_none()
                && run.outcome.is_none()
                && run.confidence.is_none()
        );
        let incident = incident_row(&org, &incident_id).await;
        let summary = runs_table::decode::<Value>(incident.rca_summary.as_deref()).unwrap();
        assert_eq!(summary["detail"], runs_table::RECLASSIFIED_ERROR_REASON);
        assert!(!summary.to_string().contains(NEED));
        assert!(!summary.to_string().contains(QUESTION_TEXT));
    }
    #[tokio::test]
    async fn history_attempts_without_consumption_preserve_reclassified_completion() {
        if !crate::alerts::rca_runs::tests::s19_meta().await {
            return;
        }
        for (success, count) in [
            (false, Some(1)),
            (true, None),
            (true, Some(0)),
            (true, Some(1)),
        ] {
            let (org, inc) = new_incident(None).await;
            let run_id = start(&org, &inc, RunTrigger::Manual).await;
            let mut ending = ending(&org, &run_id, &one_report(SECOND_REPORT)).await;
            let mut call = ending.transcript.as_ref().unwrap().tool_log[0].clone();
            call.tool = "ListIncidentRcaRuns".into();
            call.success = success;
            call.result_count = count;
            ending.transcript.as_mut().unwrap().tool_log.push(call);
            infra::table::alert_incidents::mark_security_case(&org, &inc)
                .await
                .unwrap();
            assert!(
                ending
                    .end(TurnResult::Persisted, "turn-history", None)
                    .await
            );
            let row = stored(&org, &run_id).await;
            let consumed = success && count.is_some_and(|count| count > 0);
            assert_eq!(
                row.state,
                if consumed {
                    RunState::Failed
                } else {
                    RunState::Completed
                }
            );
            assert_eq!(row.report.is_some() && row.result.is_some(), !consumed);
        }
    }
}
