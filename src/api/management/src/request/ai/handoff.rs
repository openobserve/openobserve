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

//! A prompt for a coding agent, summarised from one of the caller's chats.

use std::{collections::HashMap, time::Duration};

use axum::{
    Json,
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use common::meta::organization::OrgAiSettings;
use config::utils::redact::redact_secrets;
use infra::table::ai_chat_turns;
use o2_enterprise::enterprise::{
    ai::client::{
        AiAgentClient, HANDOFF_AGENT_TYPE, QueryRequest, QueryResponse, get_agent_client,
    },
    common::config::get_config as get_o2_config,
};
use openobserve_core::ai_chat::{
    admission::resolve_owner,
    handoff::{CARRIED_TURN, HANDOFF_INPUT_CHARS, handoff_transcript, withhold_before},
    projection::scrub_model_names,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use super::{
    branch::{carried_and_own_turns, cut_at, cut_error_response},
    chat::{
        TurnCharge, agent_not_configured_error, not_enabled_error, refuse_if_unreachable,
        upstream_error,
    },
    chats::{admit_error_response, owned_chat, running_since, running_turn_id},
    error::{self, AiErrorCode, AiErrorEnvelope},
    shares::{guard, require_json},
};

const MAX_BODY_BYTES: usize = 4 * 1024;
const MAX_TURN_ID_CHARS: usize = 128;
// Above the agent client's own read deadline, so its error names the cause first.
const SUMMARY_TIMEOUT: Duration = Duration::from_secs(180);
// o2-ai's `_EMPTY_TURN_NOTICE` (src/server/app.py): an empty completion, never a summary.
const EMPTY_TURN_NOTICE: &str = "I wasn't able to produce an answer for that.";

/// `POST` body: the newest answer the summary covers.
#[derive(Debug, Deserialize, ToSchema)]
pub struct HandoffSummaryRequest {
    pub through_turn_id: String,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct HandoffSummaryResponse {
    /// The prompt for a coding agent; secrets read `[redacted]`.
    pub text: String,
    /// How many of the newest turns fit the summary's input.
    pub turns_used: usize,
    pub turns_total: usize,
    /// The oldest turn used was cut in the middle to fit.
    pub truncated: bool,
}

/// Who a summary is for; its model call carries no user credential.
struct Summary<'a> {
    org_id: &'a str,
    session_id: &'a str,
    user_email: &'a str,
}

impl Summary<'_> {
    /// One charged model turn; refunded unless the AI service answered.
    async fn ask(&self, transcript: String) -> Result<String, Response> {
        let Some(client) = get_agent_client() else {
            return Err(agent_not_configured_error());
        };
        let trace_id = config::ider::generate_trace_id();
        let charge_id = config::ider::uuid();
        let mut charge = TurnCharge::new(
            self.org_id,
            self.user_email,
            &trace_id,
            Some(self.session_id),
            &charge_id,
        )
        .for_handoff_summary();
        charge.charge().await.map_err(IntoResponse::into_response)?;
        let request = summary_request(transcript, self.org_id);
        let headers = trace_headers(&trace_id);
        let call = ask_summary_agent(&client, request, &headers);
        let reply = match tokio::time::timeout(SUMMARY_TIMEOUT, call).await {
            Ok(Ok(reply)) => reply,
            Ok(Err(e)) => {
                log::warn!(
                    "[AI-CHAT] handoff summary of {}/{} failed: {e:#}",
                    self.org_id,
                    self.session_id
                );
                charge.refund().await;
                return Err(upstream_error(&e).into_response());
            }
            Err(_) => {
                charge.refund().await;
                return Err(AiErrorEnvelope::new(
                    AiErrorCode::AgentUnavailable,
                    "The summary took too long; please retry",
                )
                .status(StatusCode::GATEWAY_TIMEOUT)
                .into_response());
            }
        };
        let Some(text) = summary_text(&reply.response) else {
            log::warn!(
                "[AI-CHAT] handoff summary of {}/{} came back empty",
                self.org_id,
                self.session_id
            );
            charge.refund().await;
            return Err(empty_summary());
        };
        charge.settle();
        Ok(text)
    }
}

/// HandoffSummaryAiChat
#[utoipa::path(
    post,
    path = "/{org_id}/ai/chats/{session_id}/handoff_summary",
    context_path = "/api",
    tag = "AI",
    operation_id = "HandoffSummaryAiChat",
    summary = "Summarise one of your AI conversations as a prompt for a coding agent",
    description = "Builds the conversation's transcript through the answer of `through_turn_id` \
                   (questions, each step's query and the answers, never result rows), redacts \
                   secrets, and asks the AI service for a self-contained prompt. Charged as one \
                   assistant turn; nothing is stored. Only the conversation's owner may call it, \
                   and not while an answer is running.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("session_id" = String, Path, description = "Chat session ID"),
    ),
    request_body(content = inline(HandoffSummaryRequest), content_type = "application/json"),
    responses(
        (status = 200, description = "The summary", body = inline(HandoffSummaryResponse)),
        (status = 400, description = "Invalid body", body = Object),
        (status = 402, description = "AI credits exhausted", body = Object),
        (status = 404, description = "Unknown conversation or turn", body = Object),
        (status = 409, description = "An answer is still running (`code: turn_busy`)", body = Object),
        (status = 412, description = "Paid usage needs organization consent", body = Object),
        (status = 415, description = "The body is not JSON", body = Object),
        (status = 502, description = "The AI service could not answer", body = Object),
        (status = 503, description = "History temporarily unreadable", body = Object),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "create"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn handoff_summary(
    Path((org_id, session_id)): Path<(String, String)>,
    in_req: axum::extract::Request,
) -> Response {
    let user_email = match guard(&in_req).and_then(|email| require_json(&in_req).map(|_| email)) {
        Ok(email) => email,
        Err(resp) => return resp,
    };
    if let Err(resp) = refuse_unless_ready(&org_id).await {
        return resp;
    }
    let owner = match resolve_owner(&user_email).await {
        Ok(owner) => owner,
        Err(e) => return admit_error_response(e),
    };
    let req = match read_request(in_req).await {
        Ok(req) => req,
        Err(resp) => return resp,
    };
    let row = match owned_chat(&org_id, &session_id, &owner).await {
        Ok(row) => row,
        Err(resp) => return resp,
    };
    if let Some(running) = running_turn_id(&org_id, &row.session_id).await {
        return turn_busy(running);
    }
    let records = match ai_chat_turns::list_for_session(&org_id, &row.session_id).await {
        Ok(records) => records,
        Err(e) => {
            log::error!("[AI-CHAT] cannot read the turns of {org_id}/{session_id}: {e}");
            return error::history_unavailable("Chat history is unavailable; please retry");
        }
    };
    let turns = match carried_and_own_turns(&row).await {
        Ok((carried, own)) => mark_carried(carried).chain(own).collect(),
        Err(resp) => return resp,
    };
    let now = config::utils::time::now_micros();
    let mut turns = match cut_at(
        turns,
        &records,
        &req.through_turn_id,
        None,
        running_since(now),
    ) {
        Ok(turns) => turns,
        Err(e) => return cut_error_response(e),
    };
    // Fails closed: an unreadable level must never fall back to the Raw default.
    let ai = match openobserve_core::ai_chat::org_settings(&org_id).await {
        Ok(ai) => ai,
        Err(e) => {
            log::error!("[AI-CHAT] cannot read the AI settings of {org_id}: {e}");
            return error::history_unavailable("AI settings are unavailable; please retry");
        }
    };
    withhold_before(&mut turns, changed_at_ms(&ai), ai.data_sharing_level);
    let transcript = handoff_transcript(&mut turns, &org_id, HANDOFF_INPUT_CHARS);
    let summary = Summary {
        org_id: &org_id,
        session_id: &row.session_id,
        user_email: &user_email,
    };
    match summary.ask(transcript.text).await {
        Ok(text) => Json(HandoffSummaryResponse {
            text,
            turns_used: transcript.turns_used,
            turns_total: transcript.turns_total,
            truncated: transcript.cut,
        })
        .into_response(),
        Err(resp) => resp,
    }
}

/// The summary agent has no tools, so it is sent no user credential: the internal secret suffices.
async fn ask_summary_agent(
    client: &AiAgentClient,
    request: QueryRequest,
    headers: &HashMap<String, String>,
) -> anyhow::Result<QueryResponse> {
    client
        .query_with_headers(HANDOFF_AGENT_TYPE, request, "", Some(headers), None)
        .await
}

/// The assistant must be on, reachable and configured for this org before anything is charged.
async fn refuse_unless_ready(org_id: &str) -> Result<(), Response> {
    let cfg = get_o2_config();
    if !cfg.ai.enabled {
        return Err(not_enabled_error());
    }
    super::settings::refuse_if_off(org_id).await?;
    refuse_if_unreachable(org_id)?;
    if !cfg.ai.has_agent_target() {
        return Err(error::not_enabled("AI agent URL is not set"));
    }
    Ok(())
}

async fn read_request(in_req: axum::extract::Request) -> Result<HandoffSummaryRequest, Response> {
    let body = axum::body::to_bytes(in_req.into_body(), MAX_BODY_BYTES)
        .await
        .map_err(|_| error::invalid_request("Request body too large"))?;
    let mut req: HandoffSummaryRequest = error::json_body(&body)?;
    req.through_turn_id = req.through_turn_id.trim().to_string();
    if req.through_turn_id.is_empty() || req.through_turn_id.chars().count() > MAX_TURN_ID_CHARS {
        return Err(error::invalid_request("Invalid through_turn_id"));
    }
    Ok(req)
}

/// The AI service's request: the transcript and the org, and it keeps no session, transcript or
/// reply for this turn.
fn summary_request(transcript: String, org_id: &str) -> QueryRequest {
    let mut request = QueryRequest::new(transcript, serde_json::json!({"org_id": org_id}));
    request.ephemeral = true;
    request
}

/// When the org's settings last changed, in the milliseconds turns are dated in.
fn changed_at_ms(ai: &OrgAiSettings) -> Option<f64> {
    ai.updated_at.map(|micros| micros as f64 / 1000.0)
}

// An imported or seeded turn's `created` came from a client, so it never proves the turn is new.
fn mark_carried(turns: Vec<Value>) -> impl Iterator<Item = Value> {
    turns.into_iter().map(|mut turn| {
        if let Some(obj) = turn.as_object_mut() {
            obj.insert(CARRIED_TURN.into(), Value::Bool(true));
        }
        turn
    })
}

/// The reply as the user may see it; `None` when nothing is left to copy.
fn summary_text(reply: &str) -> Option<String> {
    let reply = reply.trim();
    if reply.starts_with(EMPTY_TURN_NOTICE) {
        return None;
    }
    let text = redact_secrets(&scrub_model_names(reply));
    (!text.trim().is_empty()).then_some(text)
}

fn empty_summary() -> Response {
    AiErrorEnvelope::new(
        AiErrorCode::AgentUnavailable,
        "The summary came back empty; please retry",
    )
    .status(StatusCode::BAD_GATEWAY)
    .into_response()
}

// The charge's trace id, so the agent's spans join the trace the credit was billed under.
fn trace_headers(trace_id: &str) -> HashMap<String, String> {
    let traceparent = format!("00-{trace_id}-{}-01", config::ider::generate_span_id());
    HashMap::from([("traceparent".to_string(), traceparent)])
}

fn turn_busy(running: String) -> Response {
    AiErrorEnvelope::new(
        AiErrorCode::TurnBusy,
        "An answer is still running in this conversation; summarise it when it finishes",
    )
    .status(StatusCode::CONFLICT)
    .with("active_turn_id", running)
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Byte copy of the fixture o2-enterprise records and o2-ai replays (they pin its sha256);
    // `_comment` is hashed, so its stale OSS path stays until the fixture is re-recorded.
    const HANDOFF_FIXTURE: &str = r#"{
  "_comment": "Recorded by o2-enterprise ai::client::tests::handoff_summary_request_matches_the_o2_ai_fixture (O2_RECORD_AI_FIXTURE=<path> rewrites it); copy byte-identical into o2-ai tests/fixtures/ and openobserve src/api/management/src/request/ai/. The secret is a fixed test value.",
  "method": "POST",
  "path": "/o2_agent/handoff-summary/query",
  "headers": {
    "accept": "*/*",
    "authorization": "Basic __BASIC_CRED__",
    "content-type": "application/json",
    "traceparent": "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
    "x-o2-internal-secret": "fixture-internal-secret"
  },
  "body": {
    "query": "OpenObserve org: acme\n<transcript>\n## Turn 1\nUser: Why is checkout returning 502s?\nStep 1 (SearchSQL)\n```sql\nSELECT count(*) FROM \"default\" WHERE http_status = 502\n```\nRan on stream `default`\nAssistant: The 502s come from payments.\n</transcript>\n",
    "context": {
      "org_id": "acme"
    },
    "ephemeral": true
  },
  "reply": {
    "response": "Problem\n- checkout 502s",
    "history": [],
    "compacted": false
  }
}
"#;
    const HANDOFF_FIXTURE_SHA256: &str =
        "f32d7394b03199fd04d53b6077b3e50b9f43a277dcd21ffe5b1b8ef329eacdce";

    #[test]
    fn a_running_answer_is_a_409_turn_busy() {
        let resp = turn_busy("t1".into());
        assert_eq!(resp.status(), StatusCode::CONFLICT);
    }

    #[test]
    fn an_empty_reply_is_no_summary() {
        assert_eq!(summary_text(" \n\t "), None);
        assert_eq!(summary_text(""), None);
        assert_eq!(
            summary_text("  fix token=abc123\n").as_deref(),
            Some("fix token=[redacted]")
        );
        assert_eq!(empty_summary().status(), StatusCode::BAD_GATEWAY);
    }

    #[test]
    fn the_ai_services_empty_turn_notice_is_no_summary() {
        let notice = "I wasn't able to produce an answer for that. Please try again, or rephrase \
                      the question.";
        assert_eq!(summary_text(notice), None);
        assert_eq!(summary_text(&format!("\n {notice}\n")), None);
    }

    #[test]
    fn the_fixture_is_byte_identical_to_the_pinned_copy() {
        let hash = config::meta::secret_store::digest::sha256_hex(HANDOFF_FIXTURE.as_bytes());
        assert_eq!(hash, HANDOFF_FIXTURE_SHA256);
    }

    #[test]
    fn the_summary_request_is_the_one_o2_ai_replays() {
        let cred = config::utils::base64::encode(&format!("{}:{}", "alice@acme.io", "pw"));
        let fixture: Value =
            serde_json::from_str(&HANDOFF_FIXTURE.replace("__BASIC_CRED__", &cred)).unwrap();
        assert_eq!(
            fixture["headers"]["authorization"],
            format!("Basic {cred}").as_str()
        );
        let body = &fixture["body"];
        let transcript = body["query"].as_str().unwrap().to_string();
        let sent = serde_json::to_value(summary_request(transcript, "acme")).unwrap();
        assert_eq!(&sent, body);
    }

    #[test]
    fn the_settings_change_time_is_read_in_milliseconds() {
        let at = |updated_at| OrgAiSettings {
            updated_at,
            ..OrgAiSettings::default()
        };
        assert_eq!(changed_at_ms(&at(Some(5_000_000))), Some(5_000.0));
        assert_eq!(changed_at_ms(&at(None)), None);
    }

    #[test]
    fn an_imported_turn_is_marked_carried_whatever_it_claims() {
        let imported = serde_json::json!({"created": 9e15, "o2_carried": false});
        let marked: Vec<Value> = mark_carried(vec![imported]).collect();
        assert_eq!(marked[0][CARRIED_TURN], Value::Bool(true));
    }

    #[test]
    fn the_charge_trace_rides_on_the_traceparent() {
        let trace_id = config::ider::generate_trace_id();
        let headers = trace_headers(&trace_id);
        let parts: Vec<&str> = headers["traceparent"].split('-').collect();
        assert_eq!(parts.len(), 4);
        assert_eq!(
            (parts[0], parts[1], parts[3]),
            ("00", trace_id.as_str(), "01")
        );
        assert_eq!(parts[2].len(), 16);
    }

    #[tokio::test]
    async fn the_summary_call_carries_no_user_credential() {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        let app = axum::Router::new().fallback(move |headers: axum::http::HeaderMap| {
            let log = log.clone();
            async move {
                log.lock().unwrap().push(headers);
                (
                    [("content-type", "application/json")],
                    r#"{"response":"ok","history":[],"compacted":false}"#,
                )
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let client = AiAgentClient::new(&base, false)
            .unwrap()
            .with_internal_secret("s3cret");
        let request = summary_request("transcript".to_string(), "acme");
        ask_summary_agent(&client, request, &trace_headers("t1"))
            .await
            .unwrap();
        let seen = seen.lock().unwrap();
        let [sent] = seen.as_slice() else {
            panic!("expected one summary call");
        };
        assert!(sent.get("authorization").is_none());
        assert!(sent.get("x-o2-caller-email").is_none());
        assert_eq!(sent["x-o2-internal-secret"], "s3cret");
    }
}
