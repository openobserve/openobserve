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

//! `POST /v2/{org_id}/ai/toolsets/evaluate`: OpenObserve's decision on one toolset tool call.

use axum::{
    Json,
    body::Bytes,
    extract::Path,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use common::meta::organization::AiPermissionTier;
use config::meta::ai::tool_glob::any_matches;
use infra::table::{
    ai_chat_sessions, ai_grants,
    org_ai_toolsets::{self, ListFilter, OrgToolset},
};
use o2_enterprise::enterprise::{
    ai::toolsets::{McpData, McpPolicy, push::agent_names},
    common::config::get_config as get_o2_config,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    ai_chat::{
        admission::{AdmitError, resolve_owner},
        grants::turn_grants,
    },
    auth::UserEmail,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{
    memory::{TurnCaller, not_chat_owner, secret_ok_with, secret_refused, turn_refusal},
    settings,
};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

// A grant names its toolset's row id: another toolset can later take the same agent key.
const TOOLSET_OPERATION_PREFIX: &str = "toolset:";
const TOOL_MAX_CHARS: usize = 256;
const NO_TOOLSET: &str = "the tool belongs to no integration this chat may use";
const TOOLSETS_UNREADABLE: &str = "the integrations could not be read; please retry";
// The words o2-ai's approval policy uses for OpenObserve's own tools under these tiers.
const TIER_READ: &str = "the assistant may only read";
const TIER_PROPOSE: &str = "the assistant may only propose changes; make this change yourself";

/// One toolset tool call o2-ai asks about; `turn_id` is absent on a chat that is not saved.
#[derive(Debug, Deserialize)]
pub struct EvaluateRequest {
    pub session_id: String,
    #[serde(default)]
    pub turn_id: Option<String>,
    /// `<agent key>_<tool key>`, as the agent names it.
    pub tool: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EvaluateReply {
    pub decision: Decision,
    pub reason: Option<String>,
    /// The toolset's agent key.
    pub toolset: Option<String>,
    pub tool: String,
    pub destructive: bool,
    /// Whether an approval may be kept for the chat or for always.
    pub grantable: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Decision {
    Allow,
    Ask,
    Deny,
}

/// What one toolset tool call is: whose, and whether it writes or destroys.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ToolsetCall {
    /// The toolset's row id.
    pub id: String,
    pub toolset: String,
    pub write: bool,
    /// Only ever set on a write.
    pub destructive: bool,
}

impl ToolsetCall {
    /// The `operation` this call's standing approvals are stored and matched with.
    pub(crate) fn operation(&self) -> String {
        format!("{TOOLSET_OPERATION_PREFIX}{}", self.id)
    }

    /// The toolset with the longest agent key that `tool` starts with, followed by `_`.
    fn of(toolsets: &[UsableToolset], tool: &str) -> Option<Self> {
        let (toolset, tool_key) = toolsets
            .iter()
            .filter_map(|t| {
                let rest = tool.strip_prefix(t.key.as_str())?.strip_prefix('_')?;
                (!rest.is_empty()).then_some((t, rest))
            })
            .max_by_key(|(t, _)| t.key.len())?;
        let policy = &toolset.policy;
        let matches = |globs: &Option<Vec<String>>| {
            globs
                .as_deref()
                .is_none_or(|globs| any_matches(globs, tool_key))
        };
        let write = matches(&policy.write_tools);
        Some(Self {
            id: toolset.id.clone(),
            toolset: toolset.key.clone(),
            write,
            destructive: write && matches(&policy.destructive_tools),
        })
    }
}

/// An enabled MCP toolset the caller's turn may use, by the name the agent gives it.
#[derive(Debug, Clone)]
struct UsableToolset {
    id: String,
    key: String,
    policy: McpPolicy,
}

/// Called by o2-ai with the turn's own credential and the internal secret, before the agent runs
/// a toolset's tool; only for a running turn of the caller's chat, or a chat that is not saved.
pub async fn evaluate(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let caller = TurnCaller {
        org_id: &org_id,
        user_email: &user_email.user_id,
        headers: &headers,
    };
    evaluate_from(caller, &body, &get_o2_config().ai.internal_secret).await
}

/// The toolset call `tool` names for `user_email`, read as [`evaluate`] reads it; `None` when no
/// toolset the user may use has it, or the toolsets cannot be read.
pub(crate) async fn classify_for(
    org_id: &str,
    user_email: &str,
    tool: &str,
) -> Option<ToolsetCall> {
    match usable_toolsets(org_id, user_email).await {
        Ok(toolsets) => ToolsetCall::of(&toolsets, tool),
        Err(e) => {
            log::error!("[org_id:{org_id}] cannot read the toolsets to classify {tool}: {e}");
            None
        }
    }
}

/// [`evaluate`] with the configured secret passed in; the secret is checked before the body.
async fn evaluate_from(caller: TurnCaller<'_>, body: &[u8], secret: &str) -> Response {
    if !secret_ok_with(caller.headers, secret) {
        return secret_refused();
    }
    let request = match serde_json::from_slice::<EvaluateRequest>(body) {
        Ok(request) => request,
        Err(e) => return MetaHttpResponse::bad_request(format!("invalid request: {e}")),
    };
    let chars = request.tool.chars().count();
    if chars == 0 || chars > TOOL_MAX_CHARS {
        return MetaHttpResponse::bad_request(format!(
            "tool must be 1 to {TOOL_MAX_CHARS} characters"
        ));
    }
    if let Some((status, reply)) = session_refusal(&caller, &request).await {
        let code = reply["code"].as_str().unwrap_or("refused").to_string();
        audit_evaluation(&caller, &request, status, &code).await;
        return (status, Json(reply)).into_response();
    }
    let (reply, write) = decide(&caller, &request).await;
    // A read changes nothing and runs on every call, so only writes are audited.
    if write {
        let outcome = serde_json::to_value(reply.decision).unwrap_or_default();
        let outcome = outcome.as_str().unwrap_or_default();
        audit_evaluation(&caller, &request, StatusCode::OK, outcome).await;
    }
    Json(reply).into_response()
}

/// The 403 unless the named turn runs in the caller's chat; with no turn, a saved chat of that id
/// must still be the caller's.
async fn session_refusal(
    caller: &TurnCaller<'_>,
    request: &EvaluateRequest,
) -> Option<(StatusCode, Value)> {
    if let Some(turn_id) = request.turn_id.as_deref().filter(|t| !t.is_empty()) {
        return turn_refusal(caller, &request.session_id, turn_id).await;
    }
    let user_id = match resolve_owner(caller.user_email).await {
        Ok(user_id) => user_id,
        Err(AdmitError::NotRegistered) => return Some(not_chat_owner()),
        Err(_) => return Some(lookup_failed()),
    };
    match ai_chat_sessions::get(caller.org_id, &request.session_id).await {
        Ok(Some(chat)) if chat.user_id != user_id => Some(not_chat_owner()),
        Ok(_) => None,
        Err(e) => {
            log::error!(
                "[org_id:{}] cannot read chat {} for a toolset call: {e}",
                caller.org_id,
                request.session_id
            );
            Some(lookup_failed())
        }
    }
}

fn lookup_failed() -> (StatusCode, Value) {
    let reply = json!({"code": "internal_error", "message": "the chat could not be read"});
    (StatusCode::INTERNAL_SERVER_ERROR, reply)
}

/// The decision and whether the call writes; a toolset read failure denies.
async fn decide(caller: &TurnCaller<'_>, request: &EvaluateRequest) -> (EvaluateReply, bool) {
    let (org_id, user_email) = (caller.org_id, caller.user_email);
    let tool = request.tool.as_str();
    let toolsets = match usable_toolsets(org_id, user_email).await {
        Ok(toolsets) => toolsets,
        Err(e) => {
            log::error!("[org_id:{org_id}] cannot read the toolsets to evaluate {tool}: {e}");
            return (denied(tool, TOOLSETS_UNREADABLE), true);
        }
    };
    let call = ToolsetCall::of(&toolsets, tool);
    let write = call.as_ref().is_none_or(|call| call.write);
    let tier = settings::org_ai(org_id).await.permission_tier;
    let operation = call
        .as_ref()
        .map(ToolsetCall::operation)
        .unwrap_or_default();
    let granted = || has_grant(org_id, user_email, &request.session_id, tool, &operation);
    (verdict(tool, call, tier, granted).await, write)
}

/// The Contract's rules in order; `granted` is asked only for a write that may be granted.
async fn verdict<F, Fut>(
    tool: &str,
    call: Option<ToolsetCall>,
    tier: AiPermissionTier,
    granted: F,
) -> EvaluateReply
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = bool>,
{
    let Some(call) = call else {
        return denied(tool, NO_TOOLSET);
    };
    let mut reply = EvaluateReply {
        decision: Decision::Allow,
        reason: None,
        toolset: Some(call.toolset),
        tool: tool.to_string(),
        destructive: call.destructive,
        grantable: false,
    };
    if !call.write {
        return reply;
    }
    if let Some(refusal) = tier_refusal(tier) {
        reply.decision = Decision::Deny;
        reply.reason = Some(refusal.to_string());
        return reply;
    }
    reply.decision = Decision::Ask;
    if call.destructive {
        return reply;
    }
    reply.grantable = true;
    if granted().await {
        reply.decision = Decision::Allow;
    }
    reply
}

fn denied(tool: &str, reason: &str) -> EvaluateReply {
    EvaluateReply {
        decision: Decision::Deny,
        reason: Some(reason.to_string()),
        toolset: None,
        tool: tool.to_string(),
        destructive: false,
        grantable: false,
    }
}

fn tier_refusal(tier: AiPermissionTier) -> Option<&'static str> {
    match tier {
        AiPermissionTier::Read => Some(TIER_READ),
        AiPermissionTier::Propose => Some(TIER_PROPOSE),
        AiPermissionTier::ActWithApproval => None,
    }
}

/// The org's toolsets a chat turn of `user_email` loads, as the turn loader filters them.
async fn usable_toolsets(
    org_id: &str,
    user_email: &str,
) -> Result<Vec<UsableToolset>, infra::errors::Error> {
    let grants = turn_grants(org_id, user_email).await;
    let rows = org_ai_toolsets::list(org_id, ListFilter::default(), None).await?;
    Ok(usable(rows, |id| grants.may_use(org_id, id)))
}

/// Agent names come from every row, as a turn names them, before any is filtered out.
fn usable(rows: Vec<OrgToolset>, may_use: impl Fn(&str) -> bool) -> Vec<UsableToolset> {
    let names = agent_names(&rows);
    rows.into_iter()
        .filter(|t| t.kind == "mcp" && t.enabled && may_use(&t.id))
        .filter_map(|t| {
            let key = names.get(&t.id)?.clone();
            // A row the turn loader cannot parse is never offered to the agent.
            let data = serde_json::from_str::<McpData>(t.data.as_deref()?).ok()?;
            Some(UsableToolset {
                id: t.id,
                key,
                policy: data.policy,
            })
        })
        .collect()
}

/// Whether the caller kept an approval of `tool`, on the toolset `operation` names, for always
/// or for chat `session_id`.
async fn has_grant(
    org_id: &str,
    user_email: &str,
    session_id: &str,
    tool: &str,
    operation: &str,
) -> bool {
    match ai_grants::active_for_turn(org_id, user_email, Some(session_id)).await {
        Ok(grants) => grants
            .iter()
            .any(|g| g.tool == tool && g.operation == operation),
        Err(e) => {
            log::error!("[org_id:{org_id}] cannot read standing approvals for {tool}: {e}");
            false
        }
    }
}

/// The generic audit skips this route; refusals and writes are recorded, attributed to o2-ai.
async fn audit_evaluation(
    caller: &TurnCaller<'_>,
    request: &EvaluateRequest,
    status: StatusCode,
    outcome: &str,
) {
    if !get_o2_config().common.audit_enabled {
        return;
    }
    audit::audit(evaluation_audit_message(caller, request, status, outcome)).await;
}

fn evaluation_audit_message(
    caller: &TurnCaller<'_>,
    request: &EvaluateRequest,
    status: StatusCode,
    outcome: &str,
) -> o2_enterprise::enterprise::common::auditor::AuditMessage {
    use o2_enterprise::enterprise::common::auditor::{AuditMessage, Protocol, ResponseMeta};
    let org_id = caller.org_id;
    let http_body = json!({
        "session_id": request.session_id,
        "turn_id": request.turn_id,
        "tool": request.tool,
        "acting_user": caller.user_email,
        "decision": outcome,
    });
    let refused = status != StatusCode::OK || outcome == "deny";
    AuditMessage {
        login_ip: None,
        user_agent: None,
        user_email: "o2-ai".to_string(),
        org_id: org_id.to_string(),
        _timestamp: config::utils::time::now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "POST".to_string(),
            http_path: format!("api/v2/{org_id}/ai/toolsets/evaluate"),
            http_query_params: String::new(),
            http_body: http_body.to_string(),
            http_response_code: status.as_u16(),
            error_msg: refused.then(|| outcome.to_string()),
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
    use std::sync::atomic::{AtomicBool, Ordering};

    use o2_enterprise::enterprise::ai::client::INTERNAL_SECRET_HEADER;

    use super::*;

    /// A toolset whose row id is its key.
    fn toolset(key: &str, policy: Value) -> UsableToolset {
        UsableToolset {
            id: key.to_string(),
            key: key.to_string(),
            policy: serde_json::from_value(policy).unwrap(),
        }
    }

    fn call(toolset: &str, write: bool, destructive: bool) -> Option<ToolsetCall> {
        Some(ToolsetCall {
            id: toolset.to_string(),
            toolset: toolset.to_string(),
            write,
            destructive,
        })
    }

    fn row(id: &str, name: &str, kind: &str, enabled: bool, data: Option<Value>) -> OrgToolset {
        OrgToolset {
            id: id.to_string(),
            org: "o1".to_string(),
            name: name.to_string(),
            kind: kind.to_string(),
            description: None,
            data: data.map(|d| d.to_string()),
            created_by: "a@x".to_string(),
            created_at: id.len() as i64,
            updated_at: 0,
            region_only: false,
            origin_region: None,
            enabled,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
        }
    }

    /// The verdict, and whether the grant lookup ran.
    async fn judge(
        call: Option<ToolsetCall>,
        tier: AiPermissionTier,
        granted: bool,
    ) -> (EvaluateReply, bool) {
        let asked = AtomicBool::new(false);
        let reply = verdict("t_x", call, tier, || async {
            asked.store(true, Ordering::Relaxed);
            granted
        })
        .await;
        (reply, asked.load(Ordering::Relaxed))
    }

    #[test]
    fn a_tool_is_the_toolset_s_whose_key_is_the_longest_prefix_before_an_underscore() {
        let toolsets = [
            toolset("ops", json!({})),
            toolset("ops_eu", json!({"write_tools": []})),
            toolset("aws", json!({})),
            toolset("aws-prod", json!({"write_tools": []})),
        ];
        let of = |tool| ToolsetCall::of(&toolsets, tool);
        assert_eq!(of("ops_eu_list"), call("ops_eu", false, false));
        assert_eq!(of("ops_list"), call("ops", true, true));
        assert_eq!(of("aws-prod_list"), call("aws-prod", false, false));
        assert_eq!(of("aws_list"), call("aws", true, true));
        for unknown in ["gcp_list", "ops", "ops_", "awsx_list", "o2_SearchSQL", ""] {
            assert_eq!(of(unknown), None, "{unknown}");
        }
    }

    #[test]
    fn absent_lists_make_every_tool_a_write_and_every_write_destructive() {
        let toolsets = [
            toolset("bare", json!({})),
            toolset(
                "listed",
                json!({"write_tools": ["create.*", "delete_*"], "destructive_tools": ["delete_*"]}),
            ),
            toolset("writes", json!({"write_tools": ["*"]})),
            toolset(
                "safe",
                json!({"write_tools": ["*"], "destructive_tools": []}),
            ),
        ];
        let of = |tool| ToolsetCall::of(&toolsets, tool);
        assert_eq!(of("bare_list_issues"), call("bare", true, true));
        assert_eq!(of("listed_create_issue"), call("listed", true, false));
        assert_eq!(of("listed_delete_repo"), call("listed", true, true));
        assert_eq!(of("listed_list_issues"), call("listed", false, false));
        assert_eq!(of("writes_anything"), call("writes", true, true));
        assert_eq!(of("safe_anything"), call("safe", true, false));
    }

    #[tokio::test]
    async fn the_decision_follows_the_rules_in_order() {
        use AiPermissionTier::{ActWithApproval, Propose, Read};
        let (reply, asked) = judge(None, ActWithApproval, true).await;
        assert_eq!(reply, denied("t_x", NO_TOOLSET));
        assert!(!asked);

        let (reply, asked) = judge(call("t", false, false), Read, false).await;
        assert_eq!(
            (reply.decision, reply.reason, asked),
            (Decision::Allow, None, false)
        );
        assert_eq!(reply.toolset.as_deref(), Some("t"));

        for (tier, reason) in [(Read, TIER_READ), (Propose, TIER_PROPOSE)] {
            for destructive in [false, true] {
                let (reply, asked) = judge(call("t", true, destructive), tier, true).await;
                assert_eq!(reply.decision, Decision::Deny, "{tier:?}");
                assert_eq!(reply.reason.as_deref(), Some(reason));
                assert!(!reply.grantable && !asked);
            }
        }

        let (reply, asked) = judge(call("t", true, true), ActWithApproval, true).await;
        assert_eq!(
            (reply.decision, reply.destructive, reply.grantable, asked),
            (Decision::Ask, true, false, false),
            "a destructive write always asks, whatever was granted"
        );

        let (reply, asked) = judge(call("t", true, false), ActWithApproval, false).await;
        assert_eq!(
            (reply.decision, reply.destructive, reply.grantable, asked),
            (Decision::Ask, false, true, true)
        );
        let (reply, _) = judge(call("t", true, false), ActWithApproval, true).await;
        assert_eq!((reply.decision, reply.grantable), (Decision::Allow, true));
    }

    #[test]
    fn the_reply_has_the_contract_s_shape() {
        let reply = EvaluateReply {
            decision: Decision::Ask,
            reason: None,
            toolset: Some("github".into()),
            tool: "github_create_issue".into(),
            destructive: false,
            grantable: true,
        };
        assert_eq!(
            serde_json::to_value(reply).unwrap(),
            json!({"decision": "ask", "reason": null, "toolset": "github",
                   "tool": "github_create_issue", "destructive": false, "grantable": true})
        );
        let request: EvaluateRequest =
            serde_json::from_value(json!({"session_id": "s", "tool": "a_b"})).unwrap();
        assert_eq!(request.turn_id, None);
    }

    #[test]
    fn only_enabled_mcp_toolsets_the_caller_may_use_count_under_their_agent_names() {
        let mcp = Some(json!({"url": "https://mcp.example.com", "write_tools": ["create_*"]}));
        let rows = vec![
            row("a", "GitHub", "mcp", true, mcp.clone()),
            row("bb", "github", "mcp", true, mcp.clone()),
            row("ccc", "Off", "mcp", false, mcp.clone()),
            row(
                "dddd",
                "Skill",
                "skill",
                true,
                Some(json!({"content": "x"})),
            ),
            row("eeeee", "Hidden", "mcp", true, mcp.clone()),
            row(
                "ffffff",
                "Broken",
                "mcp",
                true,
                Some(json!({"no_url": true})),
            ),
        ];
        let usable = usable(rows, |id| id != "eeeee");
        let keys: Vec<&str> = usable.iter().map(|t| t.key.as_str()).collect();
        assert_eq!(keys, ["github", "github-type-1"]);
        assert_eq!(
            usable[0].policy.write_tools,
            Some(vec!["create_*".to_string()])
        );
    }

    #[tokio::test]
    async fn without_the_secret_the_call_is_refused_before_the_body_is_read() {
        for sent in [&[][..], &["s3crex"], &["s3cret", "s3cret"]] {
            let mut headers = HeaderMap::new();
            for value in sent {
                headers.append(INTERNAL_SECRET_HEADER, value.parse().unwrap());
            }
            let caller = TurnCaller {
                org_id: "acme",
                user_email: "u@example.com",
                headers: &headers,
            };
            let resp = evaluate_from(caller, b"not json", "s3cret").await;
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{sent:?}");
        }
    }

    #[tokio::test]
    async fn a_standing_approval_counts_for_always_or_this_chat_only() {
        if !super::super::memory::tests::meta_store().await {
            return;
        }
        let org = format!("toolset_grants_{}", config::ider::ksuid());
        let grant = async |user: &str, tool: &str, operation: &str, chat: Option<&str>| {
            let new = ai_grants::NewGrant {
                org_id: &org,
                user_email: user,
                tool,
                operation,
                scope: if chat.is_some() { "chat" } else { "always" },
                chat_id: chat,
                granted_by: user,
            };
            ai_grants::insert(&new, 1).await.unwrap();
        };
        let here = "toolset:ts1";
        grant("a@x", "gh_always", here, None).await;
        grant("a@x", "gh_chat", here, Some("s1")).await;
        grant("a@x", "gh_other_chat", here, Some("s2")).await;
        grant("b@x", "gh_other_user", here, None).await;
        grant("a@x", "gh_other_toolset", "toolset:ts2", None).await;
        grant("a@x", "gh_any_toolset", "toolset", None).await;
        grant("a@x", "gh_own_tool", "update", None).await;
        for (tool, want) in [
            ("gh_always", true),
            ("gh_chat", true),
            ("gh_other_chat", false),
            ("gh_other_user", false),
            ("gh_other_toolset", false),
            ("gh_any_toolset", false),
            ("gh_own_tool", false),
            ("gh_none", false),
        ] {
            let granted = has_grant(&org, "a@x", "s1", tool, here).await;
            assert_eq!(granted, want, "{tool}");
        }
    }

    #[tokio::test]
    async fn the_endpoint_decides_only_for_the_caller_s_own_chat() {
        use infra::table::{ai_chat_sessions, ai_chat_turns};

        use super::super::memory::tests::{member_with_email, meta_store};
        if !meta_store().await {
            return;
        }
        let org = format!("toolset_evaluate_{}", config::ider::ksuid());
        let (owner, owner_email) = member_with_email(&org, "owner").await;
        let (_, other_email) = member_with_email(&org, "other").await;
        let github_id = config::ider::ksuid().to_string();
        let mut github = row(&github_id, "GitHub", "mcp", true, None);
        github.org = org.clone();
        github.data = Some(
            json!({"url": "https://mcp.example.com", "write_tools": ["create_*", "delete_*"],
                   "destructive_tools": ["delete_*"]})
            .to_string(),
        );
        org_ai_toolsets::add(github).await.unwrap();
        let (session, turn) = (
            config::ider::ksuid().to_string(),
            config::ider::ksuid().to_string(),
        );
        let now = config::utils::time::now_micros();
        ai_chat_sessions::get_or_create(&org, &session, &owner, &owner_email, "o2-ai", now)
            .await
            .unwrap();
        ai_chat_turns::admit(&org, &session, &turn, 0, now)
            .await
            .unwrap();
        let mut headers = HeaderMap::new();
        headers.append(INTERNAL_SECRET_HEADER, "s3cret".parse().unwrap());
        let post = async |email: &str, session: &str, turn: Option<&str>, tool: &str| {
            let body = json!({"session_id": session, "turn_id": turn, "tool": tool});
            let caller = TurnCaller {
                org_id: &org,
                user_email: email,
                headers: &headers,
            };
            let resp = evaluate_from(caller, body.to_string().as_bytes(), "s3cret").await;
            let status = resp.status();
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await;
            let reply: Value = serde_json::from_slice(&bytes.unwrap()).unwrap();
            let outcome = reply["code"].as_str().or(reply["decision"].as_str());
            (status, outcome.unwrap_or_default().to_string())
        };
        let ok = |decision: &str| (StatusCode::OK, decision.to_string());
        let refused = |code: &str| (StatusCode::FORBIDDEN, code.to_string());
        let create = "github_create_issue";
        let turn = Some(turn.as_str());
        assert_eq!(
            post(&other_email, &session, turn, create).await,
            refused("not_chat_owner")
        );
        assert_eq!(
            post(&other_email, &session, None, create).await,
            refused("not_chat_owner")
        );
        assert_eq!(
            post(&owner_email, &session, Some("no-such-turn"), create).await,
            refused("turn_not_running")
        );
        assert_eq!(
            post(&owner_email, &session, turn, "github_list_issues").await,
            ok("allow")
        );
        assert_eq!(
            post(&owner_email, &session, turn, "github_delete_repo").await,
            ok("ask")
        );
        assert_eq!(
            post(&owner_email, &session, turn, "gitlab_create_issue").await,
            ok("deny")
        );
        assert_eq!(post(&owner_email, &session, turn, create).await, ok("ask"));
        let unsaved = config::ider::ksuid().to_string();
        assert_eq!(post(&other_email, &unsaved, None, create).await, ok("ask"));
        let operation = format!("toolset:{github_id}");
        let grant = ai_grants::NewGrant {
            org_id: &org,
            user_email: &owner_email,
            tool: create,
            operation: &operation,
            scope: "chat",
            chat_id: Some(&session),
            granted_by: &owner_email,
        };
        ai_grants::insert(&grant, now).await.unwrap();
        assert_eq!(
            post(&owner_email, &session, turn, create).await,
            ok("allow")
        );
        assert_eq!(
            post(&owner_email, &unsaved, None, create).await,
            ok("ask"),
            "another chat's grant is ignored"
        );
    }

    #[tokio::test]
    async fn an_rca_turn_of_the_sre_agent_gets_a_decision() {
        use o2_enterprise::enterprise::ai::{chat::registry::TurnCaps, client::RCA_AGENT_TYPE};
        use openobserve_core::{
            ai_chat::admission::admit_turn, organization::get_sre_agent_credentials,
        };

        use super::super::memory::tests::{member_with_email, meta_store};
        if !meta_store().await {
            return;
        }
        let org = config::ider::ksuid().to_lowercase();
        member_with_email(&org, "owner").await;
        // The account and the turn are made as `start_rca_turn` makes them.
        let (email, _) = get_sre_agent_credentials(&org).await.unwrap();
        let session = sea_orm::prelude::Uuid::new_v4().to_string();
        let caps = TurnCaps::from_config();
        let turn = admit_turn(
            &org,
            Some(&session),
            None,
            &email,
            RCA_AGENT_TYPE,
            "why",
            "trace",
            caps,
        )
        .await
        .unwrap();
        for (name, lists) in [
            (
                "Declared",
                json!({"write_tools": ["create_*"], "destructive_tools": []}),
            ),
            ("Bare", json!({})),
        ] {
            let mut data = lists;
            data["url"] = json!("https://mcp.example.com");
            let id = config::ider::ksuid();
            let mut toolset = row(&id, name, "mcp", true, Some(data));
            toolset.org = org.clone();
            org_ai_toolsets::add(toolset).await.unwrap();
        }
        let mut headers = HeaderMap::new();
        headers.append(INTERNAL_SECRET_HEADER, "s3cret".parse().unwrap());
        for (tool, want) in [
            ("declared_list_issues", "allow"),
            ("declared_create_issue", "ask"),
            ("bare_list_issues", "ask"),
        ] {
            let body = json!({"session_id": session, "turn_id": turn.turn_id, "tool": tool});
            let caller = TurnCaller {
                org_id: &org,
                user_email: &email,
                headers: &headers,
            };
            let resp = evaluate_from(caller, body.to_string().as_bytes(), "s3cret").await;
            assert_eq!(resp.status(), StatusCode::OK, "{tool}");
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await;
            let reply: Value = serde_json::from_slice(&bytes.unwrap()).unwrap();
            assert_eq!(reply["decision"], want, "{tool}: {reply}");
        }
    }

    #[tokio::test]
    async fn a_grant_dies_with_its_toolset_even_when_another_takes_its_name() {
        use super::super::{
            grants::record_from_confirm,
            memory::tests::{member_with_email, meta_store},
        };
        if !meta_store().await {
            return;
        }
        let org = format!("toolset_replaced_{}", config::ider::ksuid());
        let (_, email) = member_with_email(&org, "owner").await;
        let session = config::ider::ksuid().to_string();
        let add = async || {
            let id = config::ider::ksuid().to_string();
            let data = json!({"url": "https://mcp.example.com", "write_tools": ["create_*"],
                              "destructive_tools": []});
            let mut github = row(&id, "GitHub", "mcp", true, Some(data));
            github.org = org.clone();
            org_ai_toolsets::add(github).await.unwrap();
            id
        };
        let mut headers = HeaderMap::new();
        headers.append(INTERNAL_SECRET_HEADER, "s3cret".parse().unwrap());
        let decide = async |tool: &str| {
            let body = json!({"session_id": session, "turn_id": null, "tool": tool});
            let caller = TurnCaller {
                org_id: &org,
                user_email: &email,
                headers: &headers,
            };
            let resp = evaluate_from(caller, body.to_string().as_bytes(), "s3cret").await;
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX).await;
            let reply: Value = serde_json::from_slice(&bytes.unwrap()).unwrap();
            reply["decision"].as_str().unwrap_or_default().to_string()
        };
        let first = add().await;
        let tools = [
            ("always", "github_create_issue"),
            ("chat", "github_create_pr"),
        ];
        for (scope, tool) in tools {
            let resolved =
                json!({"type": "confirmation_resolved", "approved": true, "scope": scope});
            let outcome = record_from_confirm(&org, &session, &email, &resolved, Some(tool)).await;
            assert!(outcome.is_some_and(|o| o.stored), "{scope}");
            assert_eq!(decide(tool).await, "allow", "{scope}: the same toolset");
        }
        org_ai_toolsets::remove(&org, &first).await.unwrap();
        let second = add().await;
        assert_ne!(first, second);
        for (scope, tool) in tools {
            assert_eq!(
                decide(tool).await,
                "ask",
                "{scope}: the new toolset named github"
            );
        }
    }
}
