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

//! One audit entry and one health update per finished toolset call, as its part is stored.

use std::{collections::HashMap, sync::Arc};

use config::{
    meta::oncall::confidence::{ToolsetNames, call_ref, strip_call_ref},
    utils::json::{Map, Value},
};
use infra::table::org_ai_toolsets::{self, HealthOutcome};
use o2_enterprise::enterprise::{
    ai::{
        chat::{OnCommit, TurnIdentity, batcher::DurableEvent},
        toolsets::push::load_agent_names,
    },
    common::{
        auditor::{AuditMessage, Protocol, ResponseMeta},
        config::get_config as get_o2_config,
    },
};

use super::{rca_thread::ToolPart, record_v2::event_parts};

/// What opencode 1.x writes on a call that was running when its turn was stopped.
const ABORTED_TEXT: &str = "Tool execution aborted";
/// opencode 2.x's message for that call, under its error type `aborted`.
const INTERRUPTED_TEXT: &str = "Tool execution interrupted";
/// What a failed call leaves as the toolset's `last_error`, the same as the live stream's.
pub(crate) const CALL_FAILED: &str = "The last call through this integration failed";
/// [CALL_FAILED] as saved before the rename; stored rows and older nodes still carry it.
const LEGACY_CALL_FAILED: &str = "The last call through this toolset failed";
/// o2-ai's `toolset_policy.refusal`, whole: each names the toolset, which no vendor is told.
const REFUSALS: [&str; 4] = [
    "{tool} in {toolset} isn't allowed",
    "{tool} in {toolset} may change things and isn't available on this turn",
    "{tool} in {toolset} can't be called: its full name is over 64 characters",
    "{toolset} isn't connected for this turn",
];

/// A finished toolset call, as audit and health record it.
#[derive(Debug, Clone, PartialEq)]
pub struct ToolsetCall {
    pub toolset: String,
    /// The vendor tool, as the agent names it.
    pub tool: String,
    pub call_id: String,
    pub call_ref: Option<String>,
    /// Size of the stored result; a spilled one's is its pointer's.
    pub result_bytes: usize,
    pub duration_ms: Option<i64>,
    /// Microseconds; the part's end, else its start.
    pub at: Option<i64>,
    /// Set when the part's state is `error`.
    pub failure: Option<Failure>,
}

/// Why a call's part ended in `error`; fixed kinds, as its text can echo arguments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Failure {
    /// The call failed at, or on the way to, the vendor.
    Tool,
    /// Our own policy check refused it, so nothing reached the vendor.
    Refused,
    /// The turn was stopped while it ran.
    Aborted,
}

impl Failure {
    fn of(state: Option<&Map<String, Value>>, toolset: &str, tool: &str) -> Self {
        let Some(state) = state else {
            return Self::Tool;
        };
        let error = state
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or_default();
        // Only opencode sets `interrupted`; a vendor can only choose the text.
        let interrupted = state
            .get("metadata")
            .and_then(|m| m.get("interrupted"))
            .and_then(Value::as_bool);
        let kind = state.get("error_type").and_then(Value::as_str);
        let stopped = kind == Some("aborted")
            && (error == INTERRUPTED_TEXT
                || error
                    .strip_prefix(INTERRUPTED_TEXT)
                    .is_some_and(|rest| rest.starts_with(": ")));
        if (interrupted == Some(true) && error == ABORTED_TEXT) || stopped {
            Self::Aborted
        } else if is_policy_refusal(error, toolset, tool) {
            Self::Refused
        } else {
            Self::Tool
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Tool => "tool error",
            Self::Refused => "refused by the integration's policy",
            Self::Aborted => "aborted",
        }
    }

    fn status(self) -> u16 {
        match self {
            Self::Tool => 502,
            Self::Refused => 403,
            Self::Aborted => 499,
        }
    }
}

/// Who ran the turn whose parts are stored.
#[derive(Debug, Clone)]
struct TurnOwner {
    org_id: String,
    /// The audit log is searched by email, never by the internal user id.
    user_email: String,
    session_id: String,
    turn_id: String,
}

impl TurnOwner {
    fn new(identity: &TurnIdentity, user_email: &str) -> Self {
        Self {
            org_id: identity.org_id.clone(),
            user_email: user_email.to_string(),
            session_id: identity.session_id.clone(),
            turn_id: identity.turn_id.clone(),
        }
    }
}

/// `on_commit` that also records the batch's calls of `toolsets`, the turn's own: one deleted while
/// the turn runs is still recorded. `user_email` is the email of `identity.user_id`.
pub fn with_toolset_calls(
    identity: &TurnIdentity,
    user_email: &str,
    toolsets: ToolsetNames,
    inner: Option<OnCommit>,
) -> OnCommit {
    let owner = Arc::new(TurnOwner::new(identity, user_email));
    Arc::new(move |events: &[DurableEvent]| {
        if let Some(inner) = &inner {
            inner(events);
        }
        let calls = toolset_calls(events, &toolsets);
        if calls.is_empty() {
            return;
        }
        let owner = owner.clone();
        tokio::spawn(async move { record(&owner, calls).await });
    })
}

/// The finished calls of `toolsets` among committed events, in event order.
pub fn toolset_calls(events: &[DurableEvent], toolsets: &ToolsetNames) -> Vec<ToolsetCall> {
    events
        .iter()
        .flat_map(|event| {
            let parts = event_parts(event);
            parts
                .iter()
                .filter_map(|part| call_of(part, toolsets))
                .collect::<Vec<_>>()
        })
        .collect()
}

/// Whether a saved `last_error` is a failed call, not a failed connection.
pub(crate) fn is_call_failed(error: &str) -> bool {
    matches!(error, CALL_FAILED | LEGACY_CALL_FAILED)
}

fn call_of(part: &Map<String, Value>, toolsets: &ToolsetNames) -> Option<ToolsetCall> {
    let call = ToolPart::of(part)?;
    let failed = match call.status {
        "completed" => false,
        "error" => true,
        _ => return None,
    };
    let (toolset, tool) = call.vendor(toolsets)?;
    let (start, end) = (call.started_at(), call.ended_at());
    let call_id = call.call_id();
    let result_bytes = call
        .state
        .and_then(|s| s.get("output")?.as_str())
        .map_or(0, |output| strip_call_ref(output).len());
    Some(ToolsetCall {
        toolset: toolset.to_string(),
        tool: tool.to_string(),
        call_ref: (!call_id.is_empty()).then(|| call_ref(&call_id)),
        call_id,
        result_bytes,
        duration_ms: start.zip(end).map(|(s, e)| (e - s) / 1000),
        at: end.or(start),
        failure: failed.then(|| Failure::of(call.state, toolset, tool)),
    })
}

fn is_policy_refusal(error: &str, toolset: &str, tool: &str) -> bool {
    let error = error.strip_prefix("Error: ").unwrap_or(error);
    REFUSALS.iter().any(|form| {
        // The toolset goes in last: its name holds no braces, a tool's neither.
        error == form.replace("{tool}", tool).replace("{toolset}", toolset)
    })
}

async fn record(owner: &TurnOwner, calls: Vec<ToolsetCall>) {
    let now = config::utils::time::now_micros();
    // Health is kept per toolset id; a toolset deleted meanwhile has none to update.
    let ids = match load_agent_names(&owner.org_id).await {
        Ok(names) => names,
        Err(e) => {
            log::warn!(
                "[AI] org={}: listing toolsets for health failed: {e}",
                owner.org_id
            );
            Default::default()
        }
    };
    for call in calls {
        if get_o2_config().common.audit_enabled {
            audit::audit(audit_message(owner, &call, now)).await;
        }
        // Neither says anything about the vendor.
        if matches!(call.failure, Some(Failure::Refused | Failure::Aborted)) {
            continue;
        }
        let outcome = match call.failure {
            None => HealthOutcome::Ok,
            Some(_) => HealthOutcome::Failing(CALL_FAILED),
        };
        let at = call.at.unwrap_or(now);
        for id in toolset_ids(&ids, &call.toolset) {
            if let Err(e) = org_ai_toolsets::record_health(&owner.org_id, id, outcome, at).await {
                log::warn!(
                    "[AI] org={} toolset={}: recording health failed: {e}",
                    owner.org_id,
                    call.toolset
                );
            }
        }
    }
}

/// The ids of the toolsets the agent calls `toolset`, from the org's agent `names` by id.
fn toolset_ids<'a>(
    names: &'a HashMap<String, String>,
    toolset: &'a str,
) -> impl Iterator<Item = &'a String> {
    names
        .iter()
        .filter(move |(_, name)| *name == toolset)
        .map(|(id, _)| id)
}

fn audit_message(owner: &TurnOwner, call: &ToolsetCall, now: i64) -> AuditMessage {
    let body = serde_json::json!({
        "chat": owner.session_id,
        "turn": owner.turn_id,
        "toolset": call.toolset,
        "tool": call.tool,
        "call_id": call.call_id,
        "call_ref": call.call_ref,
        "result_bytes": call.result_bytes,
        "duration_ms": call.duration_ms,
    });
    AuditMessage {
        login_ip: None,
        user_agent: None,
        user_email: owner.user_email.clone(),
        org_id: owner.org_id.clone(),
        _timestamp: call.at.unwrap_or(now),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "POST".to_string(),
            http_path: format!("/api/{}/ai/toolsets/{}/call", owner.org_id, call.toolset),
            http_query_params: String::new(),
            http_body: body.to_string(),
            http_response_code: call.failure.map_or(200, Failure::status),
            error_msg: call.failure.map(|f| f.as_str().to_string()),
            trace_id: None,
        },
        delegated: None,
        mobile: None,
        fleet_id: None,
        target: None,
        v2: Default::default(),
    }
}

#[cfg(test)]
mod tests {
    use config::utils::json::json;

    use super::*;
    use crate::ai_chat::rca_thread::tests::{Session, T};

    fn owner(user: &str) -> TurnOwner {
        TurnOwner {
            org_id: "org".to_string(),
            user_email: user.to_string(),
            session_id: "chat-1".to_string(),
            turn_id: "turn-1".to_string(),
        }
    }

    fn session() -> Session {
        let mut s = Session::new();
        s.message("msg_a1", "assistant", json!({"created": T}));
        let parts = [
            (
                "toolset_read_output",
                "completed",
                json!({"ref": "r"}),
                json!({"output": "x"}),
            ),
            ("dd_search_logs", "running", json!({"q": 1}), json!({})),
            (
                "dd_search_logs",
                "completed",
                json!({"q": "service:checkout"}),
                json!({"output": "{\"hits\":3}"}),
            ),
            (
                "dd-prod_logs_search",
                "completed",
                json!({"q": "get pods"}),
                json!({"output": "{\"error\":\"denied\"}"}),
            ),
            (
                "dd_get_monitor",
                "error",
                json!({"id": "secret-id"}),
                json!({"error": "HTTP 401 for id=secret-id"}),
            ),
            (
                "gone_search_logs",
                "completed",
                json!({"q": 1}),
                json!({"output": "x"}),
            ),
            (
                "record_step",
                "completed",
                json!({"stage": "metrics"}),
                json!({"output": "x"}),
            ),
            (
                "o2_dd_search",
                "completed",
                json!({"q": 1}),
                json!({"output": "x"}),
            ),
            (
                "invalid",
                "completed",
                json!({"tool": "dd_search_logs"}),
                json!({"output": "x"}),
            ),
        ];
        for (i, (tool, status, input, result)) in parts.into_iter().enumerate() {
            s.tool(
                "msg_a1",
                &format!("prt_{i}"),
                tool,
                status,
                input,
                result,
                100,
                350,
            );
        }
        s
    }

    fn toolsets() -> ToolsetNames {
        ["dd", "dd-prod", "record"]
            .map(String::from)
            .into_iter()
            .collect()
    }

    #[test]
    fn only_finished_calls_of_the_turn_s_toolsets_are_recorded_from_their_part() {
        let calls = toolset_calls(&session().events, &toolsets());
        let summary: Vec<(&str, &str, Option<Failure>, usize)> = calls
            .iter()
            .map(|c| {
                (
                    c.toolset.as_str(),
                    c.tool.as_str(),
                    c.failure,
                    c.result_bytes,
                )
            })
            .collect();
        assert_eq!(
            summary,
            [
                ("dd", "search_logs", None, 10),
                ("dd-prod", "logs_search", None, 18),
                ("dd", "get_monitor", Some(Failure::Tool), 0),
            ],
            "the outcome is the part's state, never its text"
        );
        assert!(toolset_calls(&session().events, &ToolsetNames::default()).is_empty());
        assert_eq!(calls[0].call_id, "call_prt_2");
        assert_eq!(calls[0].duration_ms, Some(250));
        for call in &calls {
            assert_eq!(
                call.call_ref.as_deref(),
                Some(call_ref(&call.call_id).as_str())
            );
        }
    }

    #[test]
    fn a_call_opencode_2_stopped_is_recorded_as_aborted() {
        let tool = |id: &str, kind: &str| {
            json!({
                "type": "tool", "id": id, "name": "dd_search_logs",
                "state": {
                    "status": "error", "input": {},
                    "error": {"type": kind, "message": "Tool execution interrupted"},
                },
                "time": {"created": 100, "completed": 350},
            })
        };
        let message = json!({
            "id": "msg_a1", "type": "assistant", "time": {"created": T},
            "content": [tool("call_1", "aborted"), tool("call_2", "tool.execution")],
        });
        let record = DurableEvent {
            id: "evt_0".to_string(),
            aggregate_id: "ses_1".to_string(),
            seq: 0,
            event_type: crate::ai_chat::record_v2::MESSAGE_UPDATED.to_string(),
            data: json!({"message": message}),
        };
        let failures: Vec<_> = toolset_calls(&[record], &toolsets())
            .into_iter()
            .map(|c| (c.call_id, c.failure))
            .collect();
        assert_eq!(
            failures,
            [
                ("call_1".to_string(), Some(Failure::Aborted)),
                ("call_2".to_string(), Some(Failure::Tool)),
            ],
            "only opencode's own `aborted` type makes it a stop"
        );
    }

    #[test]
    fn only_our_own_refusal_or_abort_is_not_the_vendor_s_failure() {
        let failure = |error: &str, metadata: Value| {
            let state = json!({"status": "error", "error": error, "metadata": metadata});
            Failure::of(state.as_object(), "dd-prod", "logs_delete")
        };
        for refusal in [
            "logs_delete in dd-prod isn't allowed",
            "Error: logs_delete in dd-prod isn't allowed",
            "logs_delete in dd-prod may change things and isn't available on this turn",
            "logs_delete in dd-prod can't be called: its full name is over 64 characters",
            "dd-prod isn't connected for this turn",
        ] {
            assert_eq!(failure(refusal, json!({})), Failure::Refused, "{refusal}");
        }
        for vendor in [
            "logs_delete isn't allowed",
            "logs_delete in dd isn't allowed",
            "other in dd-prod isn't allowed",
            "logs_delete in dd-prod isn't allowed (HTTP 403)",
            "upstream: logs_delete in dd-prod isn't allowed",
            "the toolset policy check did not answer, so this call was not made",
            "Tool execution aborted",
            "MCP error -32000: Connection closed",
            "",
        ] {
            assert_eq!(failure(vendor, json!({})), Failure::Tool, "{vendor}");
        }
        let interrupted = json!({"interrupted": true});
        assert_eq!(
            failure("Tool execution aborted", interrupted.clone()),
            Failure::Aborted
        );
        assert_eq!(failure("HTTP 500", interrupted), Failure::Tool);
        let v2 = |kind: &str, error: &str| {
            let state = json!({"status": "error", "error": error, "error_type": kind});
            Failure::of(state.as_object(), "dd-prod", "logs_delete")
        };
        assert_eq!(
            v2("aborted", "Tool execution interrupted"),
            Failure::Aborted
        );
        assert_eq!(
            v2("aborted", "Tool execution interrupted: logs_delete"),
            Failure::Aborted
        );
        assert_eq!(
            v2("aborted", "The user declined this tool call"),
            Failure::Tool
        );
        assert_eq!(
            v2("tool.failed", "Tool execution interrupted"),
            Failure::Tool
        );
        assert_eq!(
            v2("aborted", "Tool execution interrupted soon"),
            Failure::Tool
        );
        assert_eq!(Failure::of(None, "dd", "x"), Failure::Tool);
        assert_eq!(
            (Failure::Refused.status(), Failure::Aborted.status()),
            (403, 499)
        );
    }

    #[test]
    fn a_numbered_toolset_s_call_is_recorded_against_its_own_id() {
        use infra::table::org_ai_toolsets::OrgToolset;
        use o2_enterprise::enterprise::ai::toolsets::push::agent_names;
        let row = |id: &str, name: &str| OrgToolset {
            id: id.to_string(),
            org: "org".to_string(),
            name: name.to_string(),
            kind: "mcp".to_string(),
            description: None,
            data: Some(r#"{"url":"https://x.example/mcp"}"#.to_string()),
            created_by: "u".to_string(),
            created_at: 1,
            updated_at: 1,
            region_only: false,
            origin_region: None,
            enabled: true,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
        };
        // Same created_at, so the id orders them: "b" is the second.
        let rows = vec![row("a", "Metrics Prod"), row("b", "metrics-prod")];
        let classes = crate::ai_chat::rca_ledger::tool_classes(&rows);
        let mut s = Session::new();
        s.message("msg_a1", "assistant", json!({"created": T}));
        let output = json!({"output": "x"});
        let tool = "metrics-prod-type-1_query";
        s.tool(
            "msg_a1",
            "prt_0",
            tool,
            "completed",
            json!({}),
            output,
            100,
            350,
        );
        let calls = toolset_calls(&s.events, classes.names());
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].toolset, "metrics-prod-type-1");
        let names = agent_names(&rows);
        let ids: Vec<&String> = toolset_ids(&names, &calls[0].toolset).collect();
        assert_eq!(ids, [&"b".to_string()]);
        let entry = audit_message(&owner("alice@example.com"), &calls[0], 1);
        assert_eq!(
            entry.response_meta.http_path,
            "/api/org/ai/toolsets/metrics-prod-type-1/call"
        );
    }

    #[test]
    fn an_audit_entry_carries_the_user_s_email_not_the_user_id() {
        let identity = TurnIdentity {
            org_id: "org".to_string(),
            session_id: "chat-1".to_string(),
            user_id: "3MbGiUlyUserKsuid".to_string(),
            agent_type: "sre",
            turn_id: "turn-1".to_string(),
            trace_id: "trace".to_string(),
            epoch: 1,
            last_committed_seq: 0,
            opencode_session_id: None,
        };
        let calls = toolset_calls(&session().events, &toolsets());
        let owner = TurnOwner::new(&identity, "alice@example.com");
        let entry = audit_message(&owner, &calls[0], 1);
        assert_eq!(entry.user_email, "alice@example.com");
        assert_eq!(entry.org_id, "org");
    }

    #[test]
    fn an_audit_entry_never_carries_arguments() {
        let calls = toolset_calls(&session().events, &toolsets());
        let rca = owner("sysrcaagent@org.example");
        let entry = audit_message(&rca, &calls[0], 1);
        assert_eq!(entry.user_email, "sysrcaagent@org.example");
        assert_eq!(
            entry.response_meta.http_path,
            "/api/org/ai/toolsets/dd/call"
        );
        assert_eq!(entry.response_meta.http_response_code, 200);
        let body: Value = serde_json::from_str(&entry.response_meta.http_body).unwrap();
        assert_eq!(body["chat"], "chat-1");
        assert_eq!(body["turn"], "turn-1");
        assert_eq!(body["tool"], "search_logs");
        assert_eq!(body["result_bytes"], 10);
        assert!(body.get("arguments").is_none(), "{body}");

        for call in &calls {
            let text = serde_json::to_string(&audit_message(&rca, call, 1)).unwrap();
            for argument in ["service:checkout", "get pods", "secret-id"] {
                assert!(!text.contains(argument), "{text}");
            }
        }
        let failed = audit_message(&owner("alice@example.com"), &calls[2], 1);
        assert_eq!(failed.response_meta.http_response_code, 502);
        assert_eq!(
            failed.response_meta.error_msg.as_deref(),
            Some("tool error")
        );
        assert!(
            failed
                .response_meta
                .http_body
                .contains(&call_ref("call_prt_4"))
        );
    }
}
