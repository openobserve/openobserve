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

use std::collections::HashMap;

use common::meta::incidents_v2::incidents_v2_enabled;
use config::{
    meta::{
        alerts::rca_steering::{
            MAX_AGENT_NOTE_CHARS, STEER_NOTICE, SteerHeader, SteerStatus, parse_steer_header,
        },
        oncall::{
            confidence::{
                SignalClass, ToolCallRecord, ToolClassMap, ToolClassRule, signal_class,
                stream_type, toolset_signal_class,
            },
            rca_run::{
                LedgerCall, LedgerTool, RcaSubmit, call_coverage, capture_result, change_rows,
                evidence_target, exit_code, observed_window, parse_submit, summarize_result,
            },
        },
    },
    utils::json::{Map, Value},
};
use infra::table::{org_ai_toolsets::OrgToolset, rca_runs};
use o2_enterprise::enterprise::ai::{
    chat::batcher::DurableEvent, toolsets::push::normalize_tool_name,
};

use super::{
    projection::{Folded, obj},
    rca_thread::{
        SUBMIT_REPORT, ThreadPart, ToolPart, error_text, key_arg, ms_to_us, tool_body, user_text,
    },
    record_v2::event_parts,
};

const RECORD_HYPOTHESIS: &str = "record_hypothesis";
const RECORD_BLIND_SPOT: &str = "record_blind_spot";
const ACKNOWLEDGE_STEERING: &str = "acknowledge_steering";
pub(crate) const ASK_RESPONDERS: &str = "ask_responders";

type PartPosition = (i64, usize);

/// A run's committed transcript as the verdict pipeline reads it.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct RunTranscript {
    /// Completed `record_hypothesis` and `record_blind_spot` calls, in seq order.
    pub calls: Vec<LedgerCall>,
    /// Visible tool calls that completed or failed, in thread order.
    pub tool_log: Vec<ToolCallRecord>,
    /// The stages of the run's `record_step` calls, each once, in order.
    pub stages_run: Vec<String>,
    /// The input of the last completed `submit_report` that parses.
    pub submit: Option<RcaSubmit>,
    /// The steering messages in the session, in message order.
    pub steers: Vec<TranscriptSteer>,
    /// Completed `acknowledge_steering` calls, in seq order; the first per steer id counts.
    pub acks: Vec<TranscriptAck>,
    /// Completed `ask_responders` calls, in seq order.
    pub questions: Vec<TranscriptQuestion>,
    /// The last completed sentinel is an unanswered ask_responders call.
    pub open_question: Option<TranscriptQuestion>,
}

/// A steering message the session holds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptSteer {
    pub steer_id: String,
    /// The opencode user message that carries it.
    pub opencode_message_id: String,
    /// µs: the message's `time.created`.
    pub created_us: i64,
    pub read_at_us: Option<i64>,
}

/// One completed `acknowledge_steering` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptAck {
    pub steer_id: String,
    /// `Applied` or `Declined`.
    pub action: SteerStatus,
    /// Trimmed, at most [MAX_AGENT_NOTE_CHARS]; `None` when empty.
    pub note: Option<String>,
    /// µs: the tool part's end time, else its start.
    pub acted_at_us: i64,
}

/// One completed `ask_responders` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TranscriptQuestion {
    /// The call's `callID`.
    pub question_id: String,
    pub question: String,
    pub need: String,
    pub hypothesis_id: Option<String>,
    /// µs: the call's start.
    pub at_us: i64,
}

/// One steering message inside a user message: its header and the responder's text.
pub(crate) struct SteerBlock {
    pub(crate) header: SteerHeader,
    /// Without the header and the fixed notice line, as the responder wrote it.
    pub(crate) text: String,
}

/// Only server headers at message boundaries split responder text into steering blocks.
pub(crate) fn split_steers(text: &str) -> (String, Vec<SteerBlock>) {
    let mut preamble: Vec<&str> = Vec::new();
    let mut blocks: Vec<(SteerHeader, Vec<&str>)> = Vec::new();
    let mut after_blank = true;
    for line in text.split('\n') {
        let header = if after_blank {
            parse_steer_header(line)
        } else {
            None
        };
        after_blank = line.trim().is_empty();
        if let Some(header) = header {
            blocks.push((header, Vec::new()));
        } else if let Some((_, body)) = blocks.last_mut() {
            body.push(line);
        } else {
            preamble.push(line);
        }
    }
    let blocks = blocks
        .into_iter()
        .map(|(header, body)| {
            let body = match body.first() {
                Some(first) if first.trim_end_matches('\r') == STEER_NOTICE => &body[1..],
                _ => &body[..],
            };
            let text = body
                .iter()
                .map(|&line| match line.strip_prefix(' ') {
                    Some(rest) if rest.starts_with("[o2-") => rest,
                    _ => line,
                })
                .collect::<Vec<_>>()
                .join("\n")
                .trim()
                .to_string();
            SteerBlock { header, text }
        })
        .collect();
    (preamble.join("\n").trim().to_string(), blocks)
}

/// The question of a completed `ask_responders` part.
pub(crate) fn question_of(call: &ToolPart<'_>) -> TranscriptQuestion {
    let text = |key: &str| {
        call.arg(key)
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or_default()
            .to_string()
    };
    let hypothesis_id = Some(text("hypothesis_id")).filter(|id| !id.is_empty());
    TranscriptQuestion {
        question_id: call.call_id(),
        question: text("question"),
        need: text("need"),
        hypothesis_id,
        at_us: call.started_at().unwrap_or_default(),
    }
}

fn ack_of(call: &ToolPart<'_>) -> Option<TranscriptAck> {
    let steer_id = call.arg("steer_id")?.as_str()?.trim();
    if steer_id.is_empty() {
        return None;
    }
    let action = match call.arg("action")?.as_str()?.trim() {
        "applied" => SteerStatus::Applied,
        "declined" => SteerStatus::Declined,
        _ => return None,
    };
    let note = call
        .arg("note")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|note| !note.is_empty())
        .map(|note| note.chars().take(MAX_AGENT_NOTE_CHARS).collect());
    Some(TranscriptAck {
        steer_id: steer_id.to_string(),
        action,
        note,
        acted_at_us: call
            .ended_at()
            .or_else(|| call.started_at())
            .unwrap_or_default(),
    })
}

/// [`decode_run_with`] for an org without toolsets.
#[cfg(test)]
pub(crate) fn decode_run(events: &[DurableEvent]) -> RunTranscript {
    decode_run_with(events, &ToolClassMap::default())
}

/// The org's MCP toolsets by the name the agent uses, with their `tool_classes`; a read that
/// fails knows none.
pub async fn org_tool_classes(org_id: &str) -> ToolClassMap {
    let filter = infra::table::org_ai_toolsets::ListFilter {
        name: None,
        kind: Some("mcp".to_string()),
    };
    let rows = match infra::table::org_ai_toolsets::list(org_id, filter, None).await {
        Ok(rows) => rows,
        Err(e) => {
            log::warn!("[AI] org={org_id}: reading the toolsets failed: {e}");
            return ToolClassMap::default();
        }
    };
    ToolClassMap::new(
        rows.into_iter()
            .map(|row| (normalize_tool_name(&row.name), tool_class_rules(&row))),
    )
}

/// [`org_tool_classes`], plus the toolsets `run` was given that the org has since deleted.
pub async fn run_tool_classes(run: &rca_runs::Model) -> ToolClassMap {
    org_tool_classes(&run.org_id)
        .await
        .with_toolsets(given_toolsets(run.context_used.as_deref()))
}

pub(crate) fn decode_run_for_org(
    events: &[DurableEvent],
    classes: &ToolClassMap,
    org_id: &str,
) -> RunTranscript {
    let mut transcript = decode_run_with(events, classes);
    if incidents_v2_enabled() {
        for call in &mut transcript.tool_log {
            if has_opaque_replay_sources(org_id, call) {
                call.replay_source_incomplete = Some(true);
            }
        }
    }
    transcript
}

pub(crate) fn is_completed_hypothesis(part: &Map<String, Value>) -> bool {
    ToolPart::of(part)
        .is_some_and(|call| call.tool == RECORD_HYPOTHESIS && call.status == "completed")
}

/// Decode the committed events of an RCA session, grading toolset calls by `classes`.
pub fn decode_run_with(events: &[DurableEvent], classes: &ToolClassMap) -> RunTranscript {
    let folded = Folded::fold(events);
    let order = part_order(events);

    let mut transcript = RunTranscript::default();
    let mut submits: Vec<(PartPosition, Value)> = Vec::new();
    let mut acks: Vec<(i64, TranscriptAck)> = Vec::new();
    let mut questions: Vec<(PartPosition, TranscriptQuestion)> = Vec::new();
    // Steers not read yet; the next assistant message reads them all.
    let mut unread: Vec<usize> = Vec::new();
    let mut unanswered_user: Option<usize> = None;
    let mut last_read_user: Option<usize> = None;
    let mut last_sentinel: Option<(PartPosition, usize, Option<TranscriptQuestion>)> = None;
    let empty = Map::new();
    for (position, (msg_id, info)) in folded.infos.iter().enumerate() {
        let created_us = obj(info.get("time")).and_then(|t| ms_to_us(t.get("created")));
        let parts = folded.parts.get(msg_id).unwrap_or(&empty);
        match info.get("role").and_then(Value::as_str) {
            Some("user") => {
                let (_, blocks) = split_steers(&user_text(parts));
                for block in blocks {
                    unread.push(transcript.steers.len());
                    transcript.steers.push(TranscriptSteer {
                        steer_id: block.header.steer_id,
                        opencode_message_id: msg_id.clone(),
                        created_us: created_us.unwrap_or_default(),
                        read_at_us: None,
                    });
                }
                unanswered_user = Some(position);
                continue;
            }
            Some("assistant") => {
                for i in unread.drain(..) {
                    transcript.steers[i].read_at_us = created_us;
                }
                if let Some(user) = unanswered_user.take() {
                    last_read_user = Some(user);
                }
            }
            _ => continue,
        }
        for part in parts.values().filter_map(Value::as_object) {
            let Some(call) = ToolPart::of(part) else {
                continue;
            };
            let part_id = part.get("id").and_then(Value::as_str).unwrap_or_default();
            let part_position = order.get(part_id).copied().unwrap_or((-1, 0));
            let (seq, _) = part_position;
            let mut question = None;
            match call.kind() {
                ThreadPart::Step(Some(stage)) => {
                    if !transcript.stages_run.iter().any(|s| s == stage) {
                        transcript.stages_run.push(stage.to_string());
                    }
                }
                ThreadPart::Step(None) | ThreadPart::FailedStep => {}
                ThreadPart::Hidden if call.status == "completed" => {
                    let tool = match call.tool {
                        RECORD_HYPOTHESIS => Some(LedgerTool::Hypothesis),
                        RECORD_BLIND_SPOT => Some(LedgerTool::BlindSpot),
                        SUBMIT_REPORT => {
                            submits.push((part_position, Value::Object(call.args())));
                            None
                        }
                        ACKNOWLEDGE_STEERING => {
                            if let Some(ack) = ack_of(&call) {
                                acks.push((seq, ack));
                            }
                            None
                        }
                        ASK_RESPONDERS => {
                            let asked = question_of(&call);
                            questions.push((part_position, asked.clone()));
                            question = Some(asked);
                            None
                        }
                        _ => None,
                    };
                    if let Some(tool) = tool {
                        transcript.calls.push(LedgerCall {
                            seq,
                            part_id: part_id.to_owned(),
                            at_us: call.started_at().unwrap_or_default(),
                            tool,
                            input: Value::Object(call.args()),
                        });
                    }
                }
                ThreadPart::Hidden => {}
                ThreadPart::Row => {
                    if let Some(record) = tool_record(&call, classes) {
                        transcript.tool_log.push(record);
                    }
                }
            }
            if is_completed_question_sentinel(&call)
                && last_sentinel
                    .as_ref()
                    .is_none_or(|(last, ..)| part_position >= *last)
            {
                last_sentinel = Some((part_position, position, question));
            }
        }
    }
    transcript
        .calls
        .sort_by_key(|call| order.get(&call.part_id).copied().unwrap_or((-1, 0)));
    submits.sort_by_key(|(position, _)| std::cmp::Reverse(*position));
    transcript.submit = submits.iter().find_map(|(_, input)| parse_submit(input));
    acks.sort_by_key(|(seq, _)| *seq);
    transcript.acks = acks.into_iter().map(|(_, ack)| ack).collect();
    questions.sort_by_key(|(position, _)| *position);
    transcript.questions = questions.into_iter().map(|(_, q)| q).collect();
    transcript.open_question = match last_sentinel {
        Some((_, position, Some(question)))
            if last_read_user.is_none_or(|user| user < position) =>
        {
            Some(question)
        }
        _ => None,
    };
    transcript
}

fn is_completed_question_sentinel(call: &ToolPart<'_>) -> bool {
    call.status == "completed"
        && matches!(
            call.tool,
            RECORD_HYPOTHESIS | RECORD_BLIND_SPOT | SUBMIT_REPORT | ASK_RESPONDERS
        )
}

fn part_order(events: &[DurableEvent]) -> HashMap<String, PartPosition> {
    let mut order = HashMap::new();
    let mut first_completion = HashMap::new();
    for event in events {
        for (index, part) in event_parts(event).into_iter().enumerate() {
            let Some(id) = part.get("id").and_then(Value::as_str) else {
                continue;
            };
            let position = (event.seq, index);
            order.insert(id.to_owned(), position);
            // A whole-message snapshot can repeat an already completed sentinel.
            if ToolPart::of(&part).is_some_and(|call| is_completed_question_sentinel(&call)) {
                first_completion.entry(id.to_owned()).or_insert(position);
            }
        }
    }
    order.extend(first_completion);
    order
}

/// The tool log entry of a visible tool part that completed or failed.
fn tool_record(call: &ToolPart<'_>, classes: &ToolClassMap) -> Option<ToolCallRecord> {
    let completed = match call.status {
        "completed" => true,
        "error" => false,
        _ => return None,
    };
    let args = call.args();
    let key_arg = key_arg(call.tool, &args).unwrap_or_default();
    let input = Value::Object(args);
    let signal = match call.vendor(classes.names()) {
        Some((toolset, tool)) => toolset_signal_class(toolset, tool, &input, classes),
        None => signal_class(call.tool, &input),
    };
    let mut target = evidence_target(call.tool, &input);
    target.signal = signal;
    let empty = Map::new();
    let state = call.state.unwrap_or(&empty);
    let body = completed.then(|| tool_body(state));
    let failure = body
        .as_ref()
        .and_then(|body| completed_call_failure(call.tool, state, body));
    let success = completed && failure.is_none();
    let change_rows = body
        .as_ref()
        .filter(|_| success)
        .and_then(|body| change_rows(call.tool, body));
    // A SQL read of a change record is as much a read of the change as a diff is.
    let signal = if change_rows.is_some() {
        SignalClass::Change
    } else {
        signal
    };
    let (result_summary, result_count, error_type, observed, coverage) = match (&body, failure) {
        (Some(body), None) => {
            let (summary, count) = summarize_result(call.tool, body);
            (
                summary,
                count,
                None,
                observed_window(call.tool, body, &target),
                Some(call_coverage(call.tool, &input, body, &target)),
            )
        }
        (_, failure) => (
            String::new(),
            None,
            Some(failure.unwrap_or_else(|| error_text(state.get("error")))),
            None,
            None,
        ),
    };
    let started_at = call.started_at();
    let ended_at = call.ended_at();
    let capture = if incidents_v2_enabled() {
        ended_at
            .zip(coverage.as_ref())
            .zip(body.as_ref())
            .and_then(|((at, coverage), body)| {
                capture_result(call.tool, &input, body, &target, coverage, at)
            })
    } else {
        None
    };
    let duration_ms = started_at.zip(ended_at).map_or(0, |(start, end)| {
        u64::try_from((end - start) / 1000).unwrap_or(0)
    });
    Some(ToolCallRecord {
        call_id: call.call_id(),
        tool: call.tool.to_string(),
        key_arg,
        stream_type: stream_type(call.tool, &input),
        success,
        result_count,
        started_at_us: started_at.unwrap_or_default(),
        duration_ms,
        error_type,
        signal,
        target,
        observed,
        change_rows,
        result_summary,
        coverage,
        replay_source_incomplete: replay_source_incomplete(call.tool, &input),
        capture,
    })
}

fn replay_source_incomplete(tool: &str, input: &Value) -> Option<bool> {
    if !matches!(tool, "SearchSQL" | "ExtractPatterns") || !incidents_v2_enabled() {
        return None;
    }
    let query_fn = input
        .pointer("/request_body/query/query_fn")
        .and_then(Value::as_str)
        .is_some_and(|value| !value.is_empty());
    let uses_zo_fn = input
        .pointer("/request_body/query/uses_zo_fn")
        .and_then(Value::as_bool)
        .unwrap_or_default();
    let encoded_sql = input
        .pointer("/request_body/encoding")
        .and_then(Value::as_str)
        == Some("base64");
    Some(query_fn || uses_zo_fn || encoded_sql)
}

fn has_opaque_replay_sources(org_id: &str, call: &ToolCallRecord) -> bool {
    use crate::authz::{recorded_sql_sources_are_complete, trace_filter_replay_sql};

    if call.replay_source_incomplete == Some(false) {
        return call
            .target
            .sql
            .as_deref()
            .is_none_or(|sql| !recorded_sql_sources_are_complete(org_id, sql));
    }
    if call.tool == "GetLatestTraces"
        && let (Some(filter), [stream]) = (
            call.target.filter.as_deref(),
            call.target.streams.as_slice(),
        )
    {
        return !recorded_sql_sources_are_complete(
            org_id,
            &trace_filter_replay_sql(stream, filter),
        );
    }
    false
}

/// A row's `tool_classes`; none when absent or unreadable, as the toolset itself is still known.
fn tool_class_rules(row: &OrgToolset) -> Vec<ToolClassRule> {
    row.data
        .as_deref()
        .and_then(|data| serde_json::from_str::<Value>(data).ok())
        .and_then(|data| serde_json::from_value(data.get("tool_classes")?.clone()).ok())
        .unwrap_or_default()
}

/// The toolset names a run's `context_used` records.
fn given_toolsets(context_used: Option<&str>) -> Vec<String> {
    rca_runs::decode::<Value>(context_used)
        .and_then(|used| serde_json::from_value(used.get("toolsets")?.clone()).ok())
        .unwrap_or_default()
}

/// Why a completed shell or `cli_*` call failed: a non-zero exit, or the CLI endpoint's error.
fn completed_call_failure(tool: &str, state: &Map<String, Value>, body: &Value) -> Option<String> {
    match exit_code(tool, state.get("metadata"), body) {
        Some(0) => None,
        Some(code) => Some(format!("exit {code}")),
        None if tool.starts_with("cli_") => body.get("error").map(|e| error_text(Some(e))),
        None => None,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use config::{
        meta::alerts::rca_steering::SteerKind,
        utils::json::{Value, json},
    };

    use super::*;
    use crate::ai_chat::rca_thread::tests::{Session, T, hits, search_sql};

    pub(crate) const SQL_ERRORS: &str = "SELECT count(*) FROM app_logs WHERE level = 'error'";
    pub(crate) const SQL_FAILED: &str = "SELECT * FROM db_logs";
    pub(crate) const PROMQL: &str = "sum(rate(db_pool_wait_seconds[5m]))";
    pub(crate) const INCIDENT_ARG: &str = r#"{"incident_id":"inc_1"}"#;
    pub(crate) const H1: &str = "The orders-db pool ran dry";
    pub(crate) const H2: &str = "A node ran out of CPU";
    const EVIDENCE_START: i64 = 1_792_179_000_000_000;
    const EVIDENCE_END: i64 = EVIDENCE_START + 3_600_000_000;

    /// One evidence item of a `record_hypothesis` input.
    pub(crate) fn item(id: &str, tool: &str, query: &str, polarity: &str, strength: &str) -> Value {
        json!({"id": id, "tool": tool, "query": query, "polarity": polarity, "strength": strength, "observation": format!("{id} observed")})
    }

    pub(crate) fn hypothesis(
        id: &str,
        statement: &str,
        status: &str,
        evidence: Vec<Value>,
    ) -> Value {
        json!({"id": id, "statement": statement, "status": status, "reason": format!("{id} is {status}"), "evidence": evidence})
    }

    /// A `submit_report` verdict.
    pub(crate) fn verdict(probable_cause: &str, confidence: &str, outcome: &str) -> Value {
        json!({
            "probable_cause": probable_cause,
            "claimed_confidence": confidence,
            "claimed_outcome": outcome,
            "page_recommendation": {"action": "page", "reason": "customers see errors"},
            "report_ref": "report",
        })
    }

    pub(crate) fn ledger_session(stages: &[&str]) -> Session {
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        for (i, stage) in stages.iter().enumerate() {
            let at = 100 + i as i64 * 10;
            s.tool(
                "msg_a1",
                &format!("prt_s{i}"),
                "record_step",
                "completed",
                json!({"stage": stage, "title": format!("Step {stage}")}),
                json!({"output": "{\"type\":\"rca_step\"}"}),
                at,
                at + 1,
            );
        }
        s.tool(
            "msg_a1",
            "prt_g1",
            "o2_GetIncident",
            "completed",
            json!({"incident_id": "inc_1", "_o2_session": "secret"}),
            json!({"output": "{\"id\":\"inc_1\",\"title\":\"checkout errors\"}"}),
            200,
            260,
        );
        s.tool(
            "msg_a1",
            "prt_b1",
            "bash",
            "completed",
            json!({"command": "ls"}),
            json!({"output": "a\nb"}),
            300,
            310,
        );
        s.tool(
            "msg_a1",
            "prt_t1",
            "o2_SearchSQL",
            "completed",
            search_sql(SQL_ERRORS),
            hits(42),
            1_100,
            1_142,
        );
        let mut h1a = hypothesis(
            "h1",
            H1,
            "testing",
            vec![item(
                "e1",
                "SearchSQL",
                SQL_ERRORS,
                "supports",
                "supporting",
            )],
        );
        h1a["_o2_session"] = json!("secret");
        s.tool(
            "msg_a1",
            "prt_h1a",
            "record_hypothesis",
            "completed",
            h1a,
            json!({"output": "{\"type\":\"rca_hypothesis\"}"}),
            1_200,
            1_201,
        );
        s.tool(
            "msg_a1",
            "prt_t2",
            "o2_tools_call",
            "completed",
            json!({"tool": "o2_PrometheusRangeQuery", "args": {"query": PROMQL}}),
            json!({"output": "{\"data\":{\"result\":[{\"values\":[[1,\"1\"],[2,\"2\"]]},{\"values\":[[1,\"3\"]]}]}}"}),
            2_100,
            2_350,
        );
        s.tool(
            "msg_a1",
            "prt_t3",
            "o2_SearchSQL",
            "error",
            search_sql(SQL_FAILED),
            json!({"error": "connection refused"}),
            2_400,
            2_410,
        );
        s.tool(
            "msg_a1",
            "prt_hx",
            "record_hypothesis",
            "error",
            hypothesis("h1", "An errored call", "symptom", vec![]),
            json!({"error": "invalid input"}),
            2_500,
            2_501,
        );
        s.tool(
            "msg_a1",
            "prt_t4",
            "o2_GetLatestTraces",
            "running",
            json!({"stream_name": "default"}),
            json!({}),
            2_600,
            2_600,
        );
        s.tool(
            "msg_a1",
            "prt_h2",
            "record_hypothesis",
            "completed",
            hypothesis(
                "h2",
                H2,
                "ruled_out",
                vec![item(
                    "e3",
                    "GetIncident",
                    INCIDENT_ARG,
                    "rules_out",
                    "decisive",
                )],
            ),
            json!({"output": "{}"}),
            2_700,
            2_701,
        );
        let h1b = hypothesis(
            "h1",
            H1,
            "root_cause",
            vec![
                item("e1", "SearchSQL", SQL_ERRORS, "supports", "decisive"),
                item("e2", "PrometheusRangeQuery", PROMQL, "supports", "decisive"),
                item("e4", "SearchSQL", SQL_FAILED, "supports", "supporting"),
            ],
        );
        s.tool(
            "msg_a1",
            "prt_h1b",
            "record_hypothesis",
            "pending",
            h1b.clone(),
            json!({}),
            3_000,
            3_000,
        );
        s.tool(
            "msg_a1",
            "prt_h1b",
            "record_hypothesis",
            "completed",
            h1b,
            json!({"output": "{}"}),
            3_000,
            3_001,
        );
        s.tool(
            "msg_a1",
            "prt_l1",
            "record_blind_spot",
            "completed",
            json!({"id": "b1", "axis": "traces", "title": "Trace sampling at 1%", "why": "Few traces kept", "fix": "sampling_rules"}),
            json!({"output": "{}"}),
            3_100,
            3_101,
        );
        s
    }

    /// Adds one `submit_report` part.
    pub(crate) fn submit(s: &mut Session, id: &str, status: &str, input: Value, at: i64) {
        s.tool(
            "msg_a1",
            id,
            "submit_report",
            status,
            input,
            json!({"output": "{\"type\":\"rca_report\"}"}),
            at,
            at + 1,
        );
    }

    fn seq_of(events: &[DurableEvent], part_id: &str) -> i64 {
        events
            .iter()
            .filter(|e| e.data["part"]["id"] == part_id)
            .map(|e| e.seq)
            .next_back()
            .unwrap()
    }

    fn us(ms: i64) -> i64 {
        (T + ms) * 1000
    }

    #[test]
    fn ledger_calls_are_the_completed_record_calls_in_seq_order() {
        let events = ledger_session(&["context"]).events;
        let run = decode_run(&events);

        let calls: Vec<(LedgerTool, &str, i64, i64)> = run
            .calls
            .iter()
            .map(|c| (c.tool, c.input["id"].as_str().unwrap(), c.seq, c.at_us))
            .collect();
        assert_eq!(
            calls,
            vec![
                (
                    LedgerTool::Hypothesis,
                    "h1",
                    seq_of(&events, "prt_h1a"),
                    us(1_200)
                ),
                (
                    LedgerTool::Hypothesis,
                    "h2",
                    seq_of(&events, "prt_h2"),
                    us(2_700)
                ),
                (
                    LedgerTool::Hypothesis,
                    "h1",
                    seq_of(&events, "prt_h1b"),
                    us(3_000)
                ),
                (
                    LedgerTool::BlindSpot,
                    "b1",
                    seq_of(&events, "prt_l1"),
                    us(3_100)
                ),
            ]
        );
        assert!(
            run.calls.windows(2).all(|w| w[0].seq < w[1].seq),
            "seq order"
        );
        assert_eq!(run.calls[0].input["status"], "testing");
        assert_eq!(run.calls[2].input["status"], "root_cause");
        assert!(
            run.calls
                .iter()
                .all(|c| c.input.get("_o2_session").is_none()),
            "the session argument is not the agent's input"
        );
        assert!(
            run.calls
                .iter()
                .all(|c| c.input["statement"] != "An errored call"),
            "an errored call is not in the ledger"
        );
    }

    #[test]
    fn the_tool_log_holds_the_visible_finished_calls_as_the_thread_names_them() {
        let events = ledger_session(&["context"]).events;
        let run = decode_run(&events);

        let ids: Vec<&str> = run.tool_log.iter().map(|r| r.call_id.as_str()).collect();
        assert_eq!(
            ids,
            ["call_prt_g1", "call_prt_t1", "call_prt_t2", "call_prt_t3"]
        );
        let (get, sql, prom, failed) = (
            &run.tool_log[0],
            &run.tool_log[1],
            &run.tool_log[2],
            &run.tool_log[3],
        );

        // The thread's key argument, for the same parts.
        let thread_key =
            |tool: &str, input: Value| key_arg(tool, input.as_object().unwrap()).unwrap();
        assert_eq!(get.tool, "GetIncident");
        assert_eq!(get.key_arg, INCIDENT_ARG);
        assert_eq!(
            get.key_arg,
            thread_key("GetIncident", json!({"incident_id": "inc_1"}))
        );
        assert_eq!(get.signal, SignalClass::Context);
        assert_eq!(get.stream_type, None);
        assert!(get.success);

        assert_eq!(sql.tool, "SearchSQL");
        assert_eq!(sql.key_arg, SQL_ERRORS);
        assert_eq!(sql.key_arg, thread_key("SearchSQL", search_sql(SQL_ERRORS)));
        assert_eq!(sql.stream_type.as_deref(), Some("logs"));
        assert_eq!(sql.signal, SignalClass::Logs);
        assert_eq!(
            sql.target,
            evidence_target("SearchSQL", &search_sql(SQL_ERRORS))
        );
        assert_eq!(sql.target.sql.as_deref(), Some(SQL_ERRORS));
        assert_eq!(sql.target.streams, ["app_logs"]);
        assert_eq!(sql.result_summary, "42 rows · took 3 ms");
        assert_eq!(sql.result_count, Some(42));
        assert_eq!((sql.started_at_us, sql.duration_ms), (us(1_100), 42));
        assert!(sql.success);
        assert_eq!(sql.error_type, None);

        assert_eq!(prom.tool, "PrometheusRangeQuery", "tools_call is unwrapped");
        assert_eq!(prom.key_arg, PROMQL);
        assert_eq!(
            prom.key_arg,
            thread_key("PrometheusRangeQuery", json!({"query": PROMQL}))
        );
        assert_eq!(prom.stream_type, None);
        assert_eq!(prom.signal, SignalClass::Metrics);
        assert_eq!(prom.target.promql.as_deref(), Some(PROMQL));
        assert_eq!(prom.result_summary, "2 series · 3 points");
        assert_eq!(prom.result_count, Some(2));
        assert_eq!((prom.started_at_us, prom.duration_ms), (us(2_100), 250));

        assert_eq!(failed.tool, "SearchSQL");
        assert_eq!(failed.key_arg, SQL_FAILED);
        assert!(!failed.success);
        assert_eq!(failed.result_count, None);
        assert!(
            failed
                .error_type
                .as_deref()
                .is_some_and(|e| e.contains("connection refused")),
            "{:?}",
            failed.error_type
        );
    }

    /// Impact-window cap: a finished search records the span of data timestamps its rows showed.
    #[test]
    fn a_tool_record_keeps_the_span_of_data_its_rows_showed() {
        use config::meta::oncall::rca_run::TimeWindow;

        // Queried 19:05–19:50; the rows end at 19:35:08.
        let input = json!({"type": "logs", "request_body": {"query": {
            "sql": SQL_ERRORS, "start_time": 1_792_177_500_000_000_i64, "end_time": 1_792_180_200_000_000_i64}}});
        let rows = json!({"took": 3, "total": 2, "hits": [
            {"_timestamp": 1_792_178_590_943_220_i64, "status": 503},
            {"_timestamp": 1_792_179_308_166_386_i64, "status": 503},
        ]});
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        s.tool(
            "msg_a1",
            "prt_t1",
            "o2_SearchSQL",
            "completed",
            input.clone(),
            json!({"output": rows.to_string()}),
            1_100,
            1_142,
        );
        s.tool(
            "msg_a1",
            "prt_t2",
            "o2_SearchSQL",
            "error",
            input,
            json!({"error": "connection refused"}),
            1_200,
            1_210,
        );
        let run = decode_run(&s.events);

        assert_eq!(
            run.tool_log[0].observed,
            Some(TimeWindow {
                start: 1_792_178_590_943_220,
                end: 1_792_179_308_166_386
            })
        );
        assert_eq!(run.tool_log[1].observed, None);
    }

    #[test]
    fn a_toolset_s_calls_are_tool_log_rows_and_never_control_tools() {
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        let parts = [
            (
                "toolset_read_output",
                json!({"ref": "call_1", "offset": 16000}),
            ),
            (
                "record_search",
                json!({"stage": "metrics", "title": "vendor"}),
            ),
            ("submit_search", json!({"markdown": "## Vendor"})),
            (
                "record_step",
                json!({"stage": "metrics", "title": "Metrics"}),
            ),
            ("submit_report", json!({"markdown": "## Root cause"})),
        ];
        for (i, (tool, input)) in parts.into_iter().enumerate() {
            s.tool(
                "msg_a1",
                &format!("prt_v{i}"),
                tool,
                "completed",
                input,
                json!({"output": "{}"}),
                1_000 + i as i64 * 10,
                1_005 + i as i64 * 10,
            );
        }
        let classes = ToolClassMap::default()
            .with_toolsets(["record", "submit", "toolset"].map(String::from));
        let run = decode_run_with(&s.events, &classes);

        assert_eq!(run.stages_run, ["metrics"], "only the agent's own step");
        assert_eq!(run.submit.unwrap().markdown, "## Root cause");
        let tools: Vec<&str> = run.tool_log.iter().map(|r| r.tool.as_str()).collect();
        assert_eq!(tools, ["record_search", "submit_search"]);
    }

    #[test]
    fn a_toolset_call_is_classed_by_its_own_toolset_and_tool_never_by_shell_rules() {
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        let calls = [
            ("vendor_search_logs", json!({"q": "x"})),
            ("vendor_run_query", json!({"command": "git diff HEAD~1"})),
            ("vendor-eu_search_logs", json!({"q": "x"})),
            ("cli_search_logs", json!({"command": "x"})),
        ];
        for (i, (tool, args)) in calls.into_iter().enumerate() {
            s.tool(
                "msg_a1",
                &format!("prt_g{i}"),
                tool,
                "completed",
                args,
                json!({"output": "{}"}),
                1_000 + i as i64 * 10,
                1_005 + i as i64 * 10,
            );
        }
        let rules = || -> Vec<ToolClassRule> {
            serde_json::from_value(json!([{"tool": "search_logs", "class": "logs"}])).unwrap()
        };
        let classes = ToolClassMap::new([
            ("vendor".to_string(), rules()),
            ("vendor-eu".to_string(), vec![]),
            ("cli".to_string(), rules()),
        ]);
        let run = decode_run_with(&s.events, &classes);
        let signals: Vec<SignalClass> = run.tool_log.iter().map(|r| r.signal).collect();
        assert_eq!(
            signals,
            [
                SignalClass::Logs,
                SignalClass::Unclassified,
                SignalClass::Unclassified,
                SignalClass::Infra,
            ],
            "a cli_* call is the operator's, whatever the org's toolsets are called"
        );
    }

    #[test]
    fn a_run_s_own_toolsets_stay_known_after_the_org_deletes_them() {
        assert_eq!(
            given_toolsets(Some(r#"{"toolsets": ["vendor"], "skills": []}"#)),
            ["vendor"]
        );
        for unread in [None, Some("{}"), Some("not json")] {
            assert!(given_toolsets(unread).is_empty());
        }

        let mut s = Session::new();
        s.message("msg_a1", "assistant", json!({"created": T}));
        s.tool(
            "msg_a1",
            "prt_g1",
            "vendor_run_query",
            "completed",
            json!({"command": "git diff HEAD~1"}),
            json!({"output": "{}"}),
            100,
            105,
        );
        let deleted = ToolClassMap::default().with_toolsets(["vendor".to_string()]);
        let signal =
            |classes: &ToolClassMap| decode_run_with(&s.events, classes).tool_log[0].signal;
        assert_eq!(signal(&deleted), SignalClass::Unclassified);
    }

    #[test]
    fn a_toolset_s_tool_classes_grade_its_calls() {
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        for (i, query) in ["fetch logs | limit 5", "fetch bizevents"]
            .iter()
            .enumerate()
        {
            s.tool(
                "msg_a1",
                &format!("prt_d{i}"),
                "dynatrace-prod_execute-dql",
                "completed",
                json!({"query": query}),
                json!({"output": "{}"}),
                1_000 + i as i64 * 10,
                1_005 + i as i64 * 10,
            );
        }
        let rules = serde_json::from_value(json!([
            {"tool": "execute-dql", "class": "logs", "args": {"query": "^\\s*fetch\\s+logs\\b"}}
        ]))
        .unwrap();
        let classes = ToolClassMap::new([("dynatrace-prod".to_string(), rules)]);
        let run = decode_run_with(&s.events, &classes);
        let signals: Vec<(SignalClass, SignalClass)> = run
            .tool_log
            .iter()
            .map(|r| (r.signal, r.target.signal))
            .collect();
        assert_eq!(
            signals,
            [
                (SignalClass::Logs, SignalClass::Logs),
                (SignalClass::Unclassified, SignalClass::Unclassified)
            ]
        );
        assert_eq!(
            decode_run(&s.events).tool_log[0].signal,
            SignalClass::Unclassified
        );
    }

    /// A SearchSQL that returned a deploy row with old and new values is a change read.
    #[test]
    fn a_searched_change_record_is_a_change_read() {
        let deploys = "SELECT version, previous_version, config_diff FROM ta_persona_deploy_events";
        let rows = json!({"took": 5, "total": 1, "hits": [{"_timestamp": 1_792_140_000_000_000_i64,
            "service": "inventory-svc", "version": "v3.8.1", "previous_version": "v3.8.0",
            "config_diff": "DB_POOL_MAX_SIZE: 50 -> 5"}]});
        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        s.tool(
            "msg_a1",
            "prt_t1",
            "o2_SearchSQL",
            "completed",
            search_sql(deploys),
            json!({"output": rows.to_string()}),
            1_100,
            1_142,
        );
        s.tool(
            "msg_a1",
            "prt_t2",
            "o2_SearchSQL",
            "completed",
            search_sql(SQL_ERRORS),
            hits(3),
            1_200,
            1_210,
        );
        let run = decode_run(&s.events);

        let deploy = &run.tool_log[0];
        assert_eq!(deploy.signal, SignalClass::Change);
        assert!(deploy.reads_change("v3.8.1"), "{:?}", deploy.change_rows);
        assert!(!deploy.reads_change("v3.9.0"));
        assert_eq!(run.tool_log[1].signal, SignalClass::Logs);
        assert_eq!(run.tool_log[1].change_rows, None);
    }

    /// An org AI Toolset call keeps opencode's `<server>_<tool>` name in the tool log.
    #[test]
    fn toolset_calls_are_recorded_with_their_server_and_cited_by_their_tool() {
        use config::meta::oncall::confidence::match_citation;

        let mut s = Session::new();
        s.message("msg_u1", "user", json!({"created": T}));
        s.message("msg_a1", "assistant", json!({"created": T + 100}));
        s.tool(
            "msg_a1",
            "prt_c1",
            "orca-demo-code_read_file",
            "completed",
            json!({"path": "src/payment/charge.js"}),
            json!({"output": "module.exports.charge = ..."}),
            1_100,
            1_112,
        );
        s.tool(
            "msg_a1",
            "prt_c2",
            "orca-demo-code_git_show",
            "completed",
            json!({"sha": "4f2c1e"}),
            json!({"output": "diff --git a/src/payment/charge.js"}),
            1_200,
            1_220,
        );
        let run = decode_run(&s.events);

        let (read, show) = (&run.tool_log[0], &run.tool_log[1]);
        assert_eq!(read.tool, "orca-demo-code_read_file");
        assert_eq!(read.signal, SignalClass::Context);
        assert_eq!(show.tool, "orca-demo-code_git_show");
        assert_eq!(show.signal, SignalClass::Change);
        for cited in ["read_file", "orca-demo-code_read_file"] {
            let matched =
                match_citation(cited, r#"{"path":"src/payment/charge.js"}"#, &run.tool_log);
            assert_eq!(
                matched.map(|r| r.call_id.as_str()),
                Ok("call_prt_c1"),
                "{cited}"
            );
        }
        let matched = match_citation("git_show", r#"{"sha":"4f2c1e"}"#, &run.tool_log);
        assert_eq!(matched.map(|r| r.call_id.as_str()), Ok("call_prt_c2"));
    }

    #[test]
    fn stages_run_once_each_and_the_last_completed_report_is_the_submit() {
        let mut s = ledger_session(&["context", "topology", "context", "gather", "changes"]);
        submit(
            &mut s,
            "prt_p1",
            "completed",
            json!({"markdown": "first", "verdict": verdict(H1, "low", "inconclusive")}),
            4_000,
        );
        submit(
            &mut s,
            "prt_p2",
            "completed",
            json!({"markdown": "second", "verdict": verdict(H1, "high", "root_cause_identified")}),
            4_100,
        );
        submit(
            &mut s,
            "prt_p3",
            "error",
            json!({"markdown": "third"}),
            4_200,
        );
        let run = decode_run(&s.events);

        assert_eq!(run.stages_run, ["context", "topology", "changes"]);
        let submit = run.submit.expect("a submit");
        assert_eq!(submit.markdown, "second");
        assert_eq!(submit.verdict.unwrap().probable_cause, H1);
        assert_eq!(decode_run(&ledger_session(&[]).events).submit, None);
    }

    #[test]
    fn a_shell_call_carries_its_command_in_the_target() {
        let mut s = Session::new();
        s.message("msg_a1", "assistant", json!({"created": T}));
        for (id, tool, input) in [
            (
                "prt_c1",
                "cli_kubectl",
                json!({"command": "kubectl get pods"}),
            ),
            ("prt_c2", "shell", json!({"cmd": "git show abc"})),
            ("prt_c3", "bash", json!({"command": "gh pr diff 812"})),
        ] {
            s.tool(
                "msg_a1",
                id,
                tool,
                "completed",
                input,
                json!({"output": "a\nb", "metadata": {"exit": 0}}),
                100,
                110,
            );
        }
        let run = decode_run(&s.events);

        let log: Vec<(&str, &str, Option<&str>)> = run
            .tool_log
            .iter()
            .map(|r| {
                (
                    r.tool.as_str(),
                    r.key_arg.as_str(),
                    r.target.command.as_deref(),
                )
            })
            .collect();
        assert_eq!(
            log,
            [
                ("cli_kubectl", "kubectl get pods", Some("kubectl get pods")),
                ("shell", "git show abc", Some("git show abc")),
            ]
        );
        assert_eq!(run.tool_log[0].signal, SignalClass::Infra);
    }

    /// A shell or CLI call that exits non-zero, or whose CLI endpoint failed, ran but read nothing.
    #[test]
    fn a_completed_call_that_exited_non_zero_failed() {
        let mut s = Session::new();
        s.message("msg_a1", "assistant", json!({"created": T}));
        for (id, tool, output) in [
            (
                "prt_c1",
                "shell",
                json!({"output": "diff --git", "metadata": {"exit": 0}}),
            ),
            (
                "prt_c2",
                "shell",
                json!({"output": "HTTP 403", "metadata": {"exit": 1}}),
            ),
            (
                "prt_c3",
                "cli_gh",
                json!({"output": "{\"return_code\": 0, \"stdout\": \"a\\nb\"}"}),
            ),
            (
                "prt_c4",
                "cli_gh",
                json!({"output": "{\"return_code\": 2, \"stderr\": \"no\"}"}),
            ),
            (
                "prt_c5",
                "cli_gh",
                json!({"output": "{\"error\": \"HTTP 502\"}"}),
            ),
        ] {
            s.tool(
                "msg_a1",
                id,
                tool,
                "completed",
                json!({"command": "gh pr diff 812"}),
                output,
                100,
                110,
            );
        }
        let run = decode_run(&s.events);
        let log: Vec<(bool, Option<&str>, &str)> = run
            .tool_log
            .iter()
            .map(|r| {
                (
                    r.success,
                    r.error_type.as_deref(),
                    r.result_summary.as_str(),
                )
            })
            .collect();
        assert_eq!(
            log,
            [
                (true, None, "exit 0 · 1 line"),
                (false, Some("exit 1"), ""),
                (true, None, "exit 0 · 2 lines"),
                (false, Some("exit 2"), ""),
                (false, Some("HTTP 502"), ""),
            ]
        );
    }

    /// The `[ref …]` line o2-ai appends does not break reading the result.
    #[test]
    fn a_result_with_its_ref_line_still_parses() {
        let mut s = Session::new();
        s.message("msg_a1", "assistant", json!({"created": T}));
        let mut output = hits(3);
        output["output"] = json!(format!(
            "{}\n\n[ref tkx3uh]",
            output["output"].as_str().unwrap()
        ));
        s.tool(
            "msg_a1",
            "prt_c1",
            "o2_SearchSQL",
            "completed",
            search_sql("SELECT 1"),
            output,
            100,
            110,
        );
        let run = decode_run(&s.events);
        assert_eq!(run.tool_log[0].result_count, Some(3));
    }

    // ---- steering and questions in the transcript ----

    pub(crate) const RESPONDER: &str = "a.rao@acme.io";
    pub(crate) const S1: &str = "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1";
    pub(crate) const S2: &str = "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ2";
    pub(crate) const S3: &str = "stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ3";

    /// A steering message of [RESPONDER] as the relay sends it.
    pub(crate) fn steer_message(
        steer_id: &str,
        kind: SteerKind,
        question_id: Option<&str>,
        text: &str,
    ) -> String {
        let header = SteerHeader {
            steer_id: steer_id.to_string(),
            author: RESPONDER.to_string(),
            at_us: T * 1000,
            kind,
            question_id: question_id.map(str::to_string),
        };
        config::meta::alerts::rca_steering::render_steer_message(&header, text)
    }

    /// A user message with one text part, `created` ms after [T].
    pub(crate) fn user_message(s: &mut Session, id: &str, text: &str, created: i64) {
        s.message(id, "user", json!({"created": T + created}));
        s.part(
            id,
            json!({"id": format!("prt_{id}"), "type": "text", "text": text}),
        );
    }

    /// A completed `ask_responders` call about `h1`.
    pub(crate) fn ask(s: &mut Session, message_id: &str, id: &str, question: &str, at: i64) {
        s.tool(
            message_id,
            id,
            ASK_RESPONDERS,
            "completed",
            json!({"question": question, "need": "deploy time of checkout-api", "hypothesis_id": "h1"}),
            json!({"output": "{\"type\":\"ask_responders\"}"}),
            at,
            at + 1,
        );
    }

    /// A completed `acknowledge_steering` call.
    pub(crate) fn ack(
        s: &mut Session,
        message_id: &str,
        id: &str,
        steer_id: &str,
        action: &str,
        note: &str,
        at: i64,
    ) {
        s.tool(
            message_id,
            id,
            ACKNOWLEDGE_STEERING,
            "completed",
            json!({"steer_id": steer_id, "action": action, "note": note}),
            json!({"output": "{\"type\":\"steering_ack\"}"}),
            at,
            at + 5,
        );
    }

    #[test]
    fn sg20_messages_sent_during_one_step_are_read_at_the_same_assistant_message() {
        let mut s = Session::new();
        user_message(
            &mut s,
            "msg_01",
            "Analyze incident inc_1. Trigger: manual.",
            0,
        );
        s.message("msg_02", "assistant", json!({"created": T + 100}));
        s.tool(
            "msg_02",
            "prt_s1",
            "record_step",
            "completed",
            json!({"stage": "context", "title": "Load context"}),
            json!({"output": "{}"}),
            100,
            101,
        );
        user_message(
            &mut s,
            "msg_03",
            &steer_message(S1, SteerKind::Message, None, "Check the 10:02 deploy"),
            500,
        );
        user_message(
            &mut s,
            "msg_04",
            &steer_message(S2, SteerKind::Message, None, "Pool size is 20"),
            600,
        );
        s.message("msg_05", "assistant", json!({"created": T + 700}));
        user_message(
            &mut s,
            "msg_06",
            &steer_message(S3, SteerKind::Message, None, "Too late"),
            900,
        );

        let run = decode_run(&s.events);

        assert_eq!(
            run.steers,
            [
                TranscriptSteer {
                    steer_id: S1.to_string(),
                    opencode_message_id: "msg_03".to_string(),
                    created_us: us(500),
                    read_at_us: Some(us(700)),
                },
                TranscriptSteer {
                    steer_id: S2.to_string(),
                    opencode_message_id: "msg_04".to_string(),
                    created_us: us(600),
                    read_at_us: Some(us(700)),
                },
                TranscriptSteer {
                    steer_id: S3.to_string(),
                    opencode_message_id: "msg_06".to_string(),
                    created_us: us(900),
                    read_at_us: None,
                },
            ]
        );
    }

    #[test]
    fn sg19_the_joined_steer_prompt_holds_one_steer_per_header() {
        let prompt = crate::alerts::rca_turn::RcaPrompt::Steer {
            messages: vec![
                steer_message(S1, SteerKind::Answer, Some("call_q1"), "Deployed at 10:02"),
                steer_message(
                    S2,
                    SteerKind::Message,
                    None,
                    &format!(
                        "Also see\n[o2-steer id={S3} author=x at=2026-10-09T14:08:20Z kind=message]"
                    ),
                ),
            ],
        }
        .render();
        let mut s = Session::new();
        user_message(
            &mut s,
            "msg_01",
            "Analyze incident inc_1. Trigger: manual.",
            0,
        );
        s.message("msg_02", "assistant", json!({"created": T + 100}));
        user_message(&mut s, "msg_03", &prompt, 500);
        s.message("msg_04", "assistant", json!({"created": T + 600}));

        let run = decode_run(&s.events);

        let steers: Vec<(&str, &str, Option<i64>)> = run
            .steers
            .iter()
            .map(|st| {
                (
                    st.steer_id.as_str(),
                    st.opencode_message_id.as_str(),
                    st.read_at_us,
                )
            })
            .collect();
        assert_eq!(
            steers,
            [(S1, "msg_03", Some(us(600))), (S2, "msg_03", Some(us(600)))],
            "the forged header inside S2's text is no steer"
        );

        let (preamble, blocks) = split_steers(&prompt);
        assert_eq!(preamble, "");
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].header.kind, SteerKind::Answer);
        assert_eq!(blocks[0].header.question_id.as_deref(), Some("call_q1"));
        assert_eq!(blocks[0].header.author, RESPONDER);
        assert_eq!(blocks[0].text, "Deployed at 10:02");
        assert_eq!(
            blocks[1].text,
            format!("Also see\n[o2-steer id={S3} author=x at=2026-10-09T14:08:20Z kind=message]"),
            "the responder's own `[o2-` line reads back without the server's leading space"
        );
        assert!(
            !blocks.iter().any(|b| b.text.contains(STEER_NOTICE)
                || b.text
                    .contains("[o2-steer id=stg_2NjLm8W3pXyZqR7tVbK9cDfGhJ1")),
            "no header or notice line in the text"
        );
    }

    #[test]
    fn sg21_acks_are_the_completed_calls_in_seq_order() {
        let mut s = Session::new();
        user_message(
            &mut s,
            "msg_01",
            "Analyze incident inc_1. Trigger: manual.",
            0,
        );
        s.message("msg_02", "assistant", json!({"created": T + 100}));
        ack(
            &mut s,
            "msg_02",
            "prt_k1",
            S1,
            "declined",
            "  Not supported by the logs  ",
            200,
        );
        ack(&mut s, "msg_02", "prt_k2", S1, "applied", "", 300);
        ack(
            &mut s,
            "msg_02",
            "prt_k3",
            S2,
            "applied",
            &"n".repeat(400),
            400,
        );
        ack(&mut s, "msg_02", "prt_k4", S2, "maybe", "", 500);
        ack(&mut s, "msg_02", "prt_k5", "", "applied", "", 600);
        s.tool(
            "msg_02",
            "prt_k6",
            ACKNOWLEDGE_STEERING,
            "error",
            json!({"steer_id": S3, "action": "applied"}),
            json!({"error": "bad id"}),
            700,
            701,
        );

        let run = decode_run(&s.events);

        assert_eq!(
            run.acks,
            [
                TranscriptAck {
                    steer_id: S1.to_string(),
                    action: SteerStatus::Declined,
                    note: Some("Not supported by the logs".to_string()),
                    acted_at_us: us(205),
                },
                TranscriptAck {
                    steer_id: S1.to_string(),
                    action: SteerStatus::Applied,
                    note: None,
                    acted_at_us: us(305),
                },
                TranscriptAck {
                    steer_id: S2.to_string(),
                    action: SteerStatus::Applied,
                    note: Some("n".repeat(MAX_AGENT_NOTE_CHARS)),
                    acted_at_us: us(405),
                },
            ]
        );
        assert!(run.calls.is_empty(), "an ack is no ledger call");
        assert!(run.tool_log.is_empty(), "an ack is no tool row");
    }

    /// Each completed `ask_responders` is a question whose id is the call's `callID`.
    #[test]
    fn sg25_questions_carry_the_call_id() {
        let mut s = Session::new();
        user_message(
            &mut s,
            "msg_01",
            "Analyze incident inc_1. Trigger: manual.",
            0,
        );
        s.message("msg_02", "assistant", json!({"created": T + 100}));
        ask(
            &mut s,
            "msg_02",
            "prt_q1",
            "  When did checkout-api deploy?  ",
            200,
        );
        s.tool(
            "msg_02",
            "prt_q2",
            ASK_RESPONDERS,
            "error",
            json!({"question": "x", "need": "y"}),
            json!({"error": "limit"}),
            300,
            301,
        );

        let run = decode_run(&s.events);

        assert_eq!(
            run.questions,
            [TranscriptQuestion {
                question_id: "call_prt_q1".to_string(),
                question: "When did checkout-api deploy?".to_string(),
                need: "deploy time of checkout-api".to_string(),
                hypothesis_id: Some("h1".to_string()),
                at_us: us(200),
            }]
        );
        assert_eq!(run.open_question, Some(run.questions[0].clone()));
    }

    #[test]
    fn sg26_the_open_question_predicate() {
        let base = || {
            let mut s = Session::new();
            user_message(
                &mut s,
                "msg_01",
                "Analyze incident inc_1. Trigger: manual.",
                0,
            );
            s.message("msg_02", "assistant", json!({"created": T + 100}));
            s.tool(
                "msg_02",
                "prt_s1",
                "record_step",
                "completed",
                json!({"stage": "changes", "title": "Changes"}),
                json!({"output": "{}"}),
                100,
                101,
            );
            ask(
                &mut s,
                "msg_02",
                "prt_q1",
                "When did checkout-api deploy?",
                200,
            );
            s
        };
        let open = |s: &Session| decode_run(&s.events).open_question.map(|q| q.question_id);

        let s = base();
        assert_eq!(
            open(&s).as_deref(),
            Some("call_prt_q1"),
            "the last sentinel"
        );

        let mut visible_after = base();
        visible_after.tool(
            "msg_02",
            "prt_t1",
            "o2_SearchSQL",
            "completed",
            search_sql(SQL_ERRORS),
            hits(1),
            300,
            310,
        );
        assert_eq!(
            open(&visible_after).as_deref(),
            Some("call_prt_q1"),
            "a visible tool call is no sentinel"
        );

        let mut stepped = base();
        stepped.tool(
            "msg_02",
            "prt_s2",
            "record_step",
            "completed",
            json!({"title": "Await flag change actor"}),
            json!({"output": "{}"}),
            300,
            301,
        );
        assert_eq!(
            open(&stepped).as_deref(),
            Some("call_prt_q1"),
            "a step marker after the ask keeps it open"
        );

        let mut acked = base();
        ack(&mut acked, "msg_02", "prt_a1", S1, "applied", "ok", 300);
        assert_eq!(
            open(&acked).as_deref(),
            Some("call_prt_q1"),
            "a steering ack after the ask keeps it open"
        );

        let mut submitted = base();
        submitted.tool(
            "msg_02",
            "prt_p1",
            "submit_report",
            "completed",
            json!({"markdown": "report"}),
            json!({"output": "{}"}),
            300,
            301,
        );
        assert_eq!(open(&submitted), None, "a report follows");

        let mut recorded = base();
        recorded.tool(
            "msg_02",
            "prt_h1",
            "record_hypothesis",
            "completed",
            hypothesis("h1", H1, "testing", vec![]),
            json!({"output": "{}"}),
            300,
            301,
        );
        assert_eq!(open(&recorded), None, "another sentinel came after it");

        let mut answered = base();
        user_message(
            &mut answered,
            "msg_03",
            &steer_message(S1, SteerKind::Answer, Some("call_prt_q1"), "10:02"),
            500,
        );
        assert_eq!(
            open(&answered).as_deref(),
            Some("call_prt_q1"),
            "an answer the agent has not read yet leaves it open"
        );
        answered.message("msg_04", "assistant", json!({"created": T + 600}));
        assert_eq!(open(&answered), None, "a steering message read after it");

        let mut pending = base();
        pending.tool(
            "msg_02",
            "prt_q2",
            ASK_RESPONDERS,
            "running",
            json!({"question": "x", "need": "y"}),
            json!({}),
            300,
            300,
        );
        assert_eq!(
            open(&pending).as_deref(),
            Some("call_prt_q1"),
            "only a completed call is a sentinel"
        );
    }

    /// One 2.x record holds every call of a message; the last completed report still wins.
    #[test]
    fn a_2x_run_decodes_like_its_1x_source() {
        let mut s = ledger_session(&["context", "topology", "context"]);
        let first = json!({"markdown": "first", "verdict": verdict(H1, "low", "inconclusive")});
        submit(&mut s, "prt_p1", "completed", first, 4_000);
        let second =
            json!({"markdown": "second", "verdict": verdict(H1, "high", "root_cause_identified")});
        submit(&mut s, "prt_p2", "completed", second, 4_100);
        submit(
            &mut s,
            "prt_p3",
            "error",
            json!({"markdown": "third"}),
            4_200,
        );
        ask(
            &mut s,
            "msg_a1",
            "prt_q1",
            "When did checkout-api deploy?",
            4_300,
        );
        let v2 = crate::ai_chat::record_v2::tests::to_v2(&s.events);
        let without_seqs = |mut run: RunTranscript| {
            for call in &mut run.calls {
                call.seq = 0;
                call.part_id.clear();
            }
            run
        };
        let expected = decode_run(&s.events);
        let actual = decode_run(&v2);
        assert_eq!(actual.submit.as_ref().unwrap().markdown, "second");
        assert_eq!(actual.calls.len(), 4);
        assert!(actual.open_question.is_some());
        assert_eq!(without_seqs(actual), without_seqs(expected));
    }

    #[test]
    fn gaps_b3_repeated_snapshots_preserve_question_sentinel_order() {
        use crate::ai_chat::record_v2::tests::to_v2;

        for (tool, input) in [
            (RECORD_HYPOTHESIS, hypothesis("h1", H1, "testing", vec![])),
            (
                RECORD_BLIND_SPOT,
                json!({"id": "b1", "title": "No deploy history", "why": "Missing data"}),
            ),
            (SUBMIT_REPORT, json!({"markdown": "report"})),
        ] {
            let mut session = Session::new();
            session.message("msg_first", "assistant", json!({"created": T}));
            ask(
                &mut session,
                "msg_first",
                "prt_q1",
                "When did it deploy?",
                200,
            );
            session.message("msg_close", "assistant", json!({"created": T + 210}));
            session.tool(
                "msg_close",
                "prt_close",
                tool,
                "completed",
                input,
                json!({"output": "{}"}),
                220,
                221,
            );
            session.message("msg_next", "assistant", json!({"created": T + 230}));
            ask(&mut session, "msg_next", "prt_q2", "Who deployed it?", 240);

            let mut records = to_v2(&session.events);
            let mut repeated_question = records[0].clone();
            repeated_question.seq = 2;
            let closed = decode_run(&[
                records[0].clone(),
                records[1].clone(),
                repeated_question.clone(),
            ]);
            assert_eq!(closed.questions.len(), 1, "{tool}");
            assert!(closed.open_question.is_none(), "{tool}");

            let mut next_question = records.pop().unwrap();
            next_question.seq = 3;
            let mut repeated_close = records[1].clone();
            repeated_close.seq = 4;
            records.extend([repeated_question, next_question, repeated_close]);
            let reopened = decode_run(&records);
            let open = reopened.open_question.unwrap();
            assert_eq!(open.question_id, "call_prt_q2", "{tool}");
        }
    }

    #[test]
    fn gaps_b3_repeated_message_snapshots_preserve_hypothesis_commit_order() {
        use crate::ai_chat::record_v2::tests::to_v2;

        let mut session = Session::new();
        let mut records = Vec::new();
        for (message, part, statement) in [
            ("msg_a", "part_a", H1),
            ("msg_b", "part_b", H2),
            ("msg_a", "part_c", H1),
        ] {
            session.message(message, "assistant", json!({"created": T}));
            session.tool(
                message,
                part,
                "record_hypothesis",
                "completed",
                hypothesis("h1", statement, "likely", vec![]),
                json!({}),
                100,
                110,
            );
            let mut record = to_v2(&session.events)
                .into_iter()
                .find(|record| record.data["message"]["id"] == message)
                .unwrap();
            record.seq = records.len() as i64;
            records.push(record);
        }

        let run = decode_run(&records);
        let history = config::meta::oncall::rca_run::leading_history_with_calls(&run.calls);
        assert_eq!(
            history
                .iter()
                .map(|(lead, call)| (lead.statement.as_str(), call.part_id.as_str(), call.seq))
                .collect::<Vec<_>>(),
            [
                (H1, "call_part_a", 0),
                (H2, "call_part_b", 1),
                (H1, "call_part_c", 2)
            ]
        );
    }

    fn produced_record(id: &str, tool: &str, input: Value, body: Value) -> ToolCallRecord {
        let mut session = Session::new();
        session.message("msg_a1", "assistant", json!({"created":T}));
        session.tool(
            "msg_a1",
            id,
            &format!("o2_{tool}"),
            "completed",
            input,
            json!({"output":body.to_string()}),
            100,
            110,
        );
        decode_run(&session.events).tool_log.remove(0)
    }

    #[tokio::test]
    async fn gaps_b5_replay_source_provenance() {
        use o2_enterprise::enterprise::common::config::with_incidents_v2;

        let record = |input| produced_record("c1", "SearchSQL", input, json!({"hits":[]}));
        let plain = search_sql(SQL_ERRORS);
        let mut transformed = plain.clone();
        transformed["request_body"]["query"]["query_fn"] = json!("LnJlc3VsdA");
        let mut encoded = plain.clone();
        encoded["request_body"]["encoding"] = json!("base64");
        with_incidents_v2(true, async {
            assert_eq!(record(plain).replay_source_incomplete, Some(false));
            assert_eq!(record(encoded).replay_source_incomplete, Some(true));
            assert_eq!(
                record(transformed.clone()).replay_source_incomplete,
                Some(true)
            );
        })
        .await;
        with_incidents_v2(false, async {
            assert!(record(transformed).replay_source_incomplete.is_none());
        })
        .await;
    }

    fn timed_sql(sql: &str, start: i64, end: i64) -> Value {
        json!({"type":"logs", "request_body":{"query":{"sql":sql, "start_time":start, "end_time":end, "from":0}}})
    }

    fn rule_item(record: &ToolCallRecord) -> Value {
        let mut item = item("e3", "SearchSQL", "", "rules_out", "decisive");
        item["ref"] = json!(config::meta::oncall::confidence::call_ref(&record.call_id));
        item["claim_scope"] =
            json!({"stream":"db_logs", "start_us":EVIDENCE_START, "end_us":EVIDENCE_END});
        item
    }

    fn produced_grade(
        mut records: Vec<ToolCallRecord>,
        rules: Vec<Value>,
        trust: &config::meta::oncall::confidence::GradeTrust,
    ) -> config::meta::oncall::confidence::ConfidenceGrade {
        use std::collections::BTreeMap;

        use config::meta::oncall::{confidence::grade_confidence_with, rca_run::build_ledger};

        records.extend([
            produced_record(
                "m1",
                "PrometheusRangeQuery",
                json!({"query":"up"}),
                json!({"data":{"result":[]}}),
            ),
            produced_record(
                "l1",
                "SearchSQL",
                timed_sql("SELECT * FROM app", EVIDENCE_START, EVIDENCE_END),
                json!({"hits":[{}], "is_partial":false}),
            ),
        ]);
        let calls = [
            LedgerCall {
                seq: 1,
                part_id: String::new(),
                at_us: 1,
                tool: LedgerTool::Hypothesis,
                input: hypothesis(
                    "h1",
                    "pool exhausted",
                    "root_cause",
                    vec![
                        item("e1", "PrometheusRangeQuery", "up", "supports", "decisive"),
                        item(
                            "e2",
                            "SearchSQL",
                            "SELECT * FROM app",
                            "supports",
                            "decisive",
                        ),
                    ],
                ),
            },
            LedgerCall {
                seq: 2,
                part_id: String::new(),
                at_us: 2,
                tool: LedgerTool::Hypothesis,
                input: hypothesis("h2", "DB host fault", "ruled_out", rules),
            },
        ];
        let (ledger, blind_spots, _) = build_ledger(&calls, Some(3));
        let submit = parse_submit(&json!({"markdown":"report", "verdict":verdict("pool exhausted", "high", "root_cause_identified")})).unwrap();
        grade_confidence_with(
            submit.verdict.as_ref().unwrap(),
            ledger.as_ref(),
            &blind_spots,
            &records,
            &BTreeMap::new(),
            trust,
        )
    }

    #[test]
    fn raw_metadata_free_legacy_runs_keep_their_high_grade() {
        use std::collections::BTreeMap;

        use config::meta::oncall::{
            agent::Confidence,
            rca_run::{EndedBy, RCA_STAGES, RunEndInput, record_run_end},
        };

        let stages = RCA_STAGES.map(|(name, _)| name);
        for extra in [false, true] {
            let mut session = ledger_session(&stages);
            if extra {
                session.tool(
                    "msg_a1",
                    "legacy_extra",
                    "o2_SearchSQL",
                    "completed",
                    timed_sql(
                        "SELECT * FROM app ORDER BY _timestamp ASC",
                        EVIDENCE_START,
                        EVIDENCE_END,
                    ),
                    json!({"output":json!({"hits":[{"_timestamp":EVIDENCE_START + 60_000_000}],
                        "next_after":null}).to_string()}),
                    3_500,
                    3_501,
                );
            }
            submit(
                &mut session,
                "legacy_report",
                "completed",
                json!({"markdown":"report", "verdict":verdict(H1, "high", "root_cause_identified")}),
                4_000,
            );
            let transcript = decode_run(&session.events);
            assert!(transcript.tool_log.iter().all(|record| {
                record
                    .coverage
                    .as_ref()
                    .is_none_or(|coverage| !coverage.has_grading_metadata())
            }));
            if extra {
                let coverage = transcript
                    .tool_log
                    .iter()
                    .find(|record| record.call_id == "call_legacy_extra")
                    .unwrap()
                    .coverage
                    .as_ref()
                    .unwrap();
                assert!(coverage.requested_window.is_some());
                assert!(coverage.effective_window.is_some());
                assert_eq!(coverage.page_offset, Some(0));
                assert_eq!(coverage.observed_from_us, Some(EVIDENCE_START + 60_000_000));
            }
            let end = record_run_end(&RunEndInput {
                submit: transcript.submit.as_ref(),
                calls: &transcript.calls,
                tool_log: &transcript.tool_log,
                stages_run: &transcript.stages_run,
                ended_by: EndedBy::Agent,
                completed: true,
                steer_authors: &BTreeMap::new(),
                ended_at_us: us(5_000),
            });
            let grade = end.record.grade.unwrap();
            assert_eq!(
                (grade.claimed, grade.graded, grade.band),
                (Confidence::High, Confidence::High, Confidence::High)
            );
            assert_eq!(grade.ruled_out, [H2]);
        }
    }

    #[test]
    fn raw_partial_reads_and_narrowed_windows_cannot_rule_out() {
        use config::meta::oncall::{agent::Confidence, confidence::GradeTrust};

        for (body, counts) in [
            (json!({"hits":[], "is_partial":true}), false),
            (
                json!({"hits":[], "is_partial":false, "has_more":true}),
                false,
            ),
            (json!({"hits":[], "is_partial":false}), true),
            (json!({"hits":[], "has_more":false}), true),
            (
                json!({"hits":[], "is_partial":false, "new_start_time":EVIDENCE_START + 1, "new_end_time":EVIDENCE_END}),
                false,
            ),
            (
                json!({"hits":[], "is_partial":false, "next_after":{"id":7}}),
                false,
            ),
            (json!({"hits":[]}), false),
        ] {
            let record = produced_record(
                "r1",
                "SearchSQL",
                timed_sql("SELECT * FROM db_logs", EVIDENCE_START, EVIDENCE_END),
                body.clone(),
            );
            let evidence = rule_item(&record);
            let grade = produced_grade(vec![record], vec![evidence], &GradeTrust::default());
            assert_eq!(!grade.ruled_out.is_empty(), counts, "{body}");
            assert_eq!(
                grade.graded,
                if counts {
                    Confidence::High
                } else {
                    Confidence::Medium
                },
                "{body}"
            );
        }
    }

    #[test]
    fn raw_complete_reads_must_cover_the_claim_without_a_gap() {
        use config::meta::oncall::confidence::GradeTrust;

        let mid = EVIDENCE_START + 1_800_000_000;
        for (second_start, counts) in [(mid + 1, true), (mid + 2, false)] {
            let first = produced_record(
                "r1",
                "SearchSQL",
                timed_sql("SELECT * FROM db_logs", EVIDENCE_START, mid),
                json!({"hits":[], "is_partial":false}),
            );
            let second = produced_record(
                "r2",
                "SearchSQL",
                timed_sql("SELECT * FROM db_logs", second_start, EVIDENCE_END),
                json!({"hits":[], "is_partial":false}),
            );
            let mut evidence = vec![rule_item(&first), rule_item(&second)];
            evidence[1]["id"] = json!("e4");
            let grade = produced_grade(vec![first, second], evidence, &GradeTrust::default());
            assert_eq!(!grade.ruled_out.is_empty(), counts);
        }
    }

    #[test]
    fn raw_search_cannot_prove_absence_across_regions() {
        use config::meta::oncall::confidence::GradeTrust;

        let record = produced_record(
            "r1",
            "SearchSQL",
            timed_sql("SELECT * FROM db_logs", EVIDENCE_START, EVIDENCE_END),
            json!({"hits":[], "is_partial":false}),
        );
        let evidence = rule_item(&record);
        let trust = GradeTrust {
            super_cluster: true,
            serving_region: Some("west".into()),
        };
        assert!(
            produced_grade(vec![record.clone()], vec![evidence.clone()], &trust)
                .ruled_out
                .is_empty()
        );
        let trust = GradeTrust {
            super_cluster: false,
            serving_region: Some("west".into()),
        };
        let mut wrong_region = evidence;
        wrong_region["claim_scope"]["region"] = json!("east");
        assert!(
            produced_grade(vec![record], vec![wrong_region], &trust)
                .ruled_out
                .is_empty()
        );
    }

    #[test]
    fn raw_service_scope_needs_positive_selectors() {
        use config::meta::oncall::confidence::GradeTrust;

        for (selector, counted) in [
            ("service_name = 'checkout'", true),
            ("'checkout' = service_name", true),
            ("service_name IN ('checkout', 'billing')", true),
            ("service_name = 'checkout' AND level = 'error'", true),
            ("(service_name = 'checkout')", true),
            ("service_name != 'checkout'", false),
            ("NOT (service_name = 'checkout')", false),
            ("service_name NOT IN ('checkout')", false),
            ("service_name LIKE 'checkout%'", false),
            ("service_name NOT LIKE 'checkout%'", false),
            ("service_name = 'checkout' OR level = 'error'", false),
            (
                "service_name = 'checkout' AND service_name != 'checkout'",
                false,
            ),
            ("service_name = 'billing' AND message = 'checkout'", false),
            ("message = 'checkout'", false),
        ] {
            for tool in ["SearchSQL", "GetLatestTraces"] {
                let sql = format!("SELECT * FROM db_logs WHERE {selector}");
                let input = if tool == "SearchSQL" {
                    timed_sql(&sql, EVIDENCE_START, EVIDENCE_END)
                } else {
                    json!({"stream_name":"db_logs", "start_time":EVIDENCE_START,
                        "end_time":EVIDENCE_END, "filter":selector})
                };
                let record =
                    produced_record("scope", tool, input, json!({"hits":[], "is_partial":false}));
                let mut evidence = rule_item(&record);
                evidence["tool"] = json!(tool);
                evidence["claim_scope"]["service"] = json!("checkout");
                let grade = produced_grade(vec![record], vec![evidence], &GradeTrust::default());
                assert_eq!(!grade.ruled_out.is_empty(), counted, "{tool}: {selector}");
            }
        }
    }

    #[test]
    fn raw_native_service_scope_binds_the_resolved_service() {
        use config::meta::oncall::confidence::GradeTrust;

        for (service, counted) in [("checkout", true), ("billing", false)] {
            let record = produced_record(
                "native_scope",
                "CompareServiceVersions",
                json!({"request_body":{"service":service}}),
                json!({"service":service, "is_partial":false,
                    "_o2_request_bounds":{"effective_window":{"start_us":EVIDENCE_START, "end_us":EVIDENCE_END}},
                    "arms":{"a":{"version":"v2"}, "b":{"version":"v1"}},
                    "traces":{"insufficient":false, "error_rate":{"delta":0.2, "lo":0.1, "hi":0.3,
                        "insufficient":false, "straddles_zero":false, "ci_kind":"variance"}}}),
            );
            let mut evidence = rule_item(&record);
            evidence["tool"] = json!("CompareServiceVersions");
            evidence["claim_scope"]
                .as_object_mut()
                .unwrap()
                .remove("stream");
            evidence["claim_scope"]["service"] = json!("checkout");
            let grade = produced_grade(vec![record], vec![evidence], &GradeTrust::default());
            assert_eq!(!grade.ruled_out.is_empty(), counted, "{service}");
        }
    }

    #[test]
    fn raw_series_store_the_shared_onset_and_flat_series_store_none() {
        for (step, expected) in [
            (true, Some(EVIDENCE_START + 50 * 60_000_000)),
            (false, None),
        ] {
            let values: Vec<Value> = (0..60)
                .map(|minute| {
                    let value = if step && minute >= 50 {
                        100.0
                    } else {
                        10.0 + (minute % 3) as f64
                    };
                    json!([EVIDENCE_START / 1_000_000 + minute * 60, value.to_string()])
                })
                .collect();
            let record = produced_record(
                "series",
                "PrometheusRangeQuery",
                json!({"query":"error_rate", "start":EVIDENCE_START / 1_000_000, "end":EVIDENCE_END / 1_000_000}),
                json!({"data":{"resultType":"matrix", "result":[{"metric":{}, "values":values}]}}),
            );
            assert_eq!(record.coverage.unwrap().observed_from_us, expected);
        }
    }

    #[test]
    fn raw_sql_buckets_use_each_series_own_baseline() {
        let mut rows = Vec::new();
        for minute in 0..60 {
            let at = EVIDENCE_START + minute * 60_000_000;
            rows.push(json!({"bucket":at, "service_name":"rising", "host_id":1,
                "value":if minute < 50 {10} else {100}}));
            rows.push(json!({"bucket":at, "service_name":"flat", "host_id":2,
                "value":1000}));
        }
        let counted_rows: Vec<_> = rows
            .iter()
            .cloned()
            .map(|mut row| {
                row.as_object_mut().unwrap().remove("host_id");
                row
            })
            .collect();
        for (sql, rows) in [
            (
                "SELECT histogram(_timestamp, '1 minute') AS bucket, service_name, host_id, \
                AVG(duration_ms) AS value FROM app GROUP BY bucket, service_name, host_id",
                rows,
            ),
            (
                "SELECT histogram(_timestamp, '1 minute') AS bucket, service_name, \
                COUNT(_timestamp) AS value FROM app GROUP BY bucket, service_name",
                counted_rows,
            ),
        ] {
            let record = produced_record(
                "buckets",
                "SearchSQL",
                timed_sql(sql, EVIDENCE_START, EVIDENCE_END),
                json!({"hits":rows, "is_partial":false}),
            );
            assert_eq!(
                record.coverage.unwrap().observed_from_us,
                Some(EVIDENCE_START + 50 * 60_000_000),
                "{sql}"
            );
        }
    }

    #[test]
    fn raw_rows_date_only_ascending_or_aggregated_reads_with_time_columns() {
        let rows = json!({"hits":[{"_timestamp":EVIDENCE_START + 60_000_000}, {"_timestamp":EVIDENCE_START + 120_000_000}], "is_partial":false});
        for (sql, body, expected) in [
            (
                "SELECT * FROM app ORDER BY _timestamp ASC",
                rows.clone(),
                Some(EVIDENCE_START + 60_000_000),
            ),
            (
                "SELECT * FROM app ORDER BY _timestamp DESC LIMIT 10",
                rows.clone(),
                None,
            ),
            ("SELECT * FROM app LIMIT 10", rows.clone(), None),
            (
                "SELECT COALESCE(_timestamp, 0) AS ts FROM app LIMIT 10",
                json!({"hits":[{"ts":EVIDENCE_START + 60_000_000}], "is_partial":false}),
                None,
            ),
            (
                "SELECT _timestamp AS ts, (SELECT COUNT(*) FROM app) AS total FROM app LIMIT 10",
                json!({"hits":[{"ts":1792179060000000_i64,"total":12}]}),
                None,
            ),
            (
                "SELECT _timestamp AS ts, COUNT(*) OVER () AS total FROM app LIMIT 10",
                json!({"hits":[{"ts":EVIDENCE_START + 60_000_000,"total":12}]}),
                None,
            ),
            (
                "SELECT count(*) FROM app ORDER BY _timestamp ASC",
                json!({"hits":[{"count":12}], "is_partial":false}),
                None,
            ),
            (
                "SELECT * FROM app ORDER BY _timestamp ASC",
                json!({"hits":[], "format":"ndjson", "data":json!({"_timestamp":EVIDENCE_START + 60_000_000}).to_string()}),
                Some(EVIDENCE_START + 60_000_000),
            ),
            (
                "SELECT * FROM app ORDER BY _timestamp ASC",
                json!({"hits":[], "format":"csv", "data":format!("message,_timestamp\n\"error, seen\",{}\n", EVIDENCE_START + 60_000_000)}),
                Some(EVIDENCE_START + 60_000_000),
            ),
            (
                "SELECT * FROM app ORDER BY _timestamp ASC",
                json!({"hits":[], "format":"md_table", "data":format!("| message | _timestamp |\n| --- | --- |\n| error\\|seen | {} |", EVIDENCE_START + 60_000_000)}),
                Some(EVIDENCE_START + 60_000_000),
            ),
            (
                "SELECT MIN(_timestamp) AS first_seen FROM app",
                json!({"hits":[{"first_seen":EVIDENCE_START + 60_000_000}]}),
                Some(EVIDENCE_START + 60_000_000),
            ),
            (
                "SELECT COALESCE(MIN(_timestamp), 0) AS first_seen FROM app",
                json!({"hits":[{"first_seen":EVIDENCE_START + 60_000_000}]}),
                Some(EVIDENCE_START + 60_000_000),
            ),
        ] {
            let record = produced_record(
                "rows",
                "SearchSQL",
                timed_sql(sql, EVIDENCE_START, EVIDENCE_END),
                body,
            );
            assert_eq!(record.coverage.unwrap().observed_from_us, expected, "{sql}");
        }
    }

    #[test]
    fn produced_coverage_and_ledger_fields_survive_record_and_summary() {
        use std::collections::BTreeMap;

        use config::meta::{
            alerts::rca_runs::RunState,
            oncall::rca_run::{
                EndedBy, RcaRunRecord, RunEndInput, record_run_end, summary_from_record,
            },
        };

        let record = produced_record(
            "rows",
            "SearchSQL",
            timed_sql(
                "SELECT * FROM app ORDER BY _timestamp ASC",
                EVIDENCE_START,
                EVIDENCE_END,
            ),
            json!({"hits":[{"_timestamp":EVIDENCE_START + 60_000_000}], "is_partial":false}),
        );
        let mut hypothesis = hypothesis(
            "h1",
            "pool exhausted",
            "root_cause",
            vec![item(
                "e1",
                "SearchSQL",
                "SELECT * FROM app ORDER BY _timestamp ASC",
                "supports",
                "decisive",
            )],
        );
        hypothesis["prediction"] = json!("Errors rise");
        hypothesis["refutation"] = json!("Errors stay flat");
        hypothesis["checks"] = json!([{"check":"silence", "result":"unchecked"}]);
        let calls = [LedgerCall {
            seq: 1,
            part_id: String::new(),
            at_us: 1,
            tool: LedgerTool::Hypothesis,
            input: hypothesis,
        }];
        let log = [record];
        let authors = BTreeMap::new();
        let end = record_run_end(&RunEndInput {
            submit: None,
            calls: &calls,
            tool_log: &log,
            stages_run: &[],
            ended_by: EndedBy::Agent,
            completed: false,
            steer_authors: &authors,
            ended_at_us: 2,
        });
        let stored: RcaRunRecord =
            serde_json::from_str(&serde_json::to_string(&end.record).unwrap()).unwrap();
        assert_eq!(stored, end.record);
        assert_eq!(stored.evidence[0].coverage, log[0].coverage);
        assert_eq!(stored.cited_calls[0].coverage, log[0].coverage);
        let summary = summary_from_record("run", RunState::Failed, "v".into(), &stored);
        assert_eq!(summary.evidence[0].coverage, log[0].coverage);
        assert_eq!(
            summary.hypotheses[0].prediction.as_deref(),
            Some("Errors rise")
        );
        assert_eq!(summary.hypotheses[0].checks.as_ref().unwrap().len(), 1);
    }

    #[test]
    fn raw_native_comparisons_need_variance_and_independent_runtime_evidence() {
        use std::collections::BTreeMap;

        use config::meta::oncall::{
            agent::Confidence,
            confidence::{GradeTrust, call_ref, grade_confidence_with},
            rca_run::build_ledger,
        };

        for (ci_kind, corroborating_tool, expected) in [
            ("variance", "GetLatestTraces", Confidence::Medium),
            ("variance", "SearchSQL", Confidence::High),
            ("sketch_band", "SearchSQL", Confidence::Medium),
        ] {
            let native = produced_record(
                "native",
                "CompareServiceVersions",
                json!({"request_body":{"service":"checkout"}}),
                json!({"service":"checkout", "arms":{"a":{"version":"v2", "start_time":EVIDENCE_START, "end_time":EVIDENCE_END},
                    "b":{"version":"v1", "start_time":EVIDENCE_START, "end_time":EVIDENCE_END}},
                    "traces":{"insufficient":false, "error_rate":{"delta":0.2, "lo":0.1, "hi":0.3,
                        "insufficient":false, "straddles_zero":false, "ci_kind":ci_kind}}}),
            );
            let corroborating = produced_record(
                "corroboration",
                corroborating_tool,
                if corroborating_tool == "SearchSQL" {
                    timed_sql("SELECT * FROM app", EVIDENCE_START, EVIDENCE_END)
                } else {
                    json!({"stream_name":"spans", "start_time":EVIDENCE_START, "end_time":EVIDENCE_END})
                },
                json!({"hits":[{}], "is_partial":false}),
            );
            let rule = produced_record(
                "rule",
                "SearchSQL",
                timed_sql("SELECT * FROM db_logs", EVIDENCE_START, EVIDENCE_END),
                json!({"hits":[], "is_partial":false}),
            );
            let mut native_item = item("e1", "CompareServiceVersions", "", "supports", "decisive");
            native_item["ref"] = json!(call_ref(&native.call_id));
            let mut corroboration = item("e2", corroborating_tool, "", "supports", "decisive");
            corroboration["ref"] = json!(call_ref(&corroborating.call_id));
            let calls = [
                LedgerCall {
                    seq: 1,
                    part_id: String::new(),
                    at_us: 1,
                    tool: LedgerTool::Hypothesis,
                    input: hypothesis(
                        "h1",
                        "pool exhausted",
                        "root_cause",
                        vec![native_item, corroboration],
                    ),
                },
                LedgerCall {
                    seq: 2,
                    part_id: String::new(),
                    at_us: 2,
                    tool: LedgerTool::Hypothesis,
                    input: hypothesis("h2", "DB host fault", "ruled_out", vec![rule_item(&rule)]),
                },
            ];
            let (ledger, spots, _) = build_ledger(&calls, Some(3));
            let submit = parse_submit(&json!({"markdown":"report", "verdict":verdict("pool exhausted", "high", "root_cause_identified")})).unwrap();
            let grade = grade_confidence_with(
                submit.verdict.as_ref().unwrap(),
                ledger.as_ref(),
                &spots,
                &[native, corroborating, rule],
                &BTreeMap::new(),
                &GradeTrust::default(),
            );
            assert_eq!(grade.graded, expected, "{ci_kind}, {corroborating_tool}");
        }
    }
}
