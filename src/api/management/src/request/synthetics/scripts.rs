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

//! Playwright script checks: the human author gate, the Q1 permission, secret reads, the source
//! endpoint, agent approval and the rollback command (design sections 4, 6 and 7).

use axum::{
    Json,
    extract::Path,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::meta::synthetics_script as script;
use openobserve_api_common::extractors::Headers;
use serde::Deserialize;
use utoipa::ToSchema;

use super::{audit_target, audited, can_deploy_agents, require_org_admin};
use crate::service::auth::UserEmail;

/// Headers that mark a request from MCP or the AI assistant.
const AUTOMATED_HEADERS: [&str; 3] = [
    "x-o2-mcp",
    "x-o2-assistant-session-id",
    "x-o2-assistant-turn-id",
];

#[derive(Debug, Deserialize, ToSchema)]
pub struct ScriptsApprovalRequest {
    pub approved: bool,
}

/// Script mode is on for this server: the flag is set and this is not the Cloud build.
pub(super) fn scripts_available() -> bool {
    !cfg!(feature = "cloud") && infra::table::synthetics_jobs::scripts_available()
}

/// MCP and the assistant mark their requests; a person in the UI or the API does not.
pub(super) fn is_automated(headers: &HeaderMap) -> bool {
    AUTOMATED_HEADERS
        .iter()
        .any(|name| headers.contains_key(*name))
}

/// Create and update of a script check: a person, with Q1, who may read every secret the script
/// gets. `stored_is_script` is `None` on create.
pub(super) async fn guard_script_save(
    org_id: &str,
    user_id: &str,
    headers: &HeaderMap,
    check: &config::meta::synthetics::Synthetic,
    stored_is_script: Option<bool>,
) -> Result<(), Response> {
    if !script::is_script_config(&check.config) && stored_is_script != Some(true) {
        return Ok(());
    }
    guard_person_with_q1(org_id, user_id, headers).await?;
    let mut check = check.clone();
    check.org_id = org_id.to_string();
    let failed = |e: anyhow::Error| {
        tracing::error!("[synthetics] script secret check: {e}");
        MetaHttpResponse::internal_error("script secret check failed")
    };
    if let Some(msg) = openobserve_synthetics::scripts::secret_access_refusal(&check, user_id)
        .await
        .map_err(failed)?
    {
        return Err(MetaHttpResponse::forbidden(msg));
    }
    match openobserve_synthetics::scripts::oversized_script_secret(&check).await {
        Ok(None) => Ok(()),
        Ok(Some(name)) => Err(MetaHttpResponse::bad_request(format!(
            "{} ({name})",
            script::ERR_SECRET_TOO_LONG
        ))),
        Err(e) => Err(failed(e)),
    }
}

/// Enable and run now of a script check: a person with Q1. Not a script check passes.
pub(super) async fn guard_script_start(
    org_id: &str,
    user_id: &str,
    headers: &HeaderMap,
    id: &str,
) -> Result<(), Response> {
    match openobserve_synthetics::service::is_script_check(org_id, id).await {
        Ok(false) => Ok(()),
        Ok(true) => guard_person_with_q1(org_id, user_id, headers).await,
        Err(e) => {
            tracing::error!("[synthetics] script check lookup: {e}");
            Err(MetaHttpResponse::internal_error("check lookup failed"))
        }
    }
}

/// Variable writes that change a script input: a person with Q1 (design section 6, rule 6).
pub(super) async fn guard_script_input(
    org_id: &str,
    user_id: &str,
    headers: &HeaderMap,
    names: &[&str],
) -> Result<(), Response> {
    let inputs = match openobserve_synthetics::scripts::script_input_names_of_org(org_id).await {
        Ok(inputs) => inputs,
        Err(e) => {
            tracing::error!("[synthetics] script inputs: {e}");
            return Err(MetaHttpResponse::internal_error(
                "script input lookup failed",
            ));
        }
    };
    if openobserve_synthetics::scripts::touches_script_input(&inputs, names) {
        guard_person_with_q1(org_id, user_id, headers).await?;
    }
    Ok(())
}

/// A variable write by name (`new_name`) or id (`id`, the stored row): either name can be an input.
pub(super) async fn guard_variable_write(
    org_id: &str,
    user_id: &str,
    headers: &HeaderMap,
    new_name: Option<&str>,
    id: Option<&str>,
) -> Result<(), Response> {
    let mut names: Vec<String> = new_name.map(str::to_string).into_iter().collect();
    if let Some(id) = id {
        let conn = infra::db::get_orm_client_ro().await;
        match infra::table::synthetics_variables::get(conn, org_id, id).await {
            Ok(Some(row)) => names.push(row.name),
            Ok(None) => {}
            Err(e) => {
                tracing::error!("[synthetics] variable lookup: {e}");
                return Err(MetaHttpResponse::internal_error("variable lookup failed"));
            }
        }
    }
    let names: Vec<&str> = names.iter().map(String::as_str).collect();
    guard_script_input(org_id, user_id, headers, &names).await
}

async fn guard_person_with_q1(
    org_id: &str,
    user_id: &str,
    headers: &HeaderMap,
) -> Result<(), Response> {
    if is_automated(headers) {
        return Err(MetaHttpResponse::forbidden(script::ERR_HUMAN_ONLY));
    }
    if !can_deploy_agents(org_id, user_id).await {
        return Err(MetaHttpResponse::forbidden(script::ERR_NO_PERMISSION));
    }
    Ok(())
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/{id}/script",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "GetSyntheticScript",
    summary = "Get the Playwright script source of a check",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
    ),
    responses(
        (status = 200, description = "`{filename, source, script_sha256, updated_at}`", content_type = "application/json", body = Object),
        (status = 404, description = "Not found, or not a script check"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_synthetic_script(Path((org_id, id)): Path<(String, String)>) -> Response {
    match openobserve_synthetics::service::get_synthetic(&org_id, &id).await {
        Ok(Some(check)) => match script::script_of(&check.config) {
            Some(source) => {
                let updated_at = check
                    .config
                    .get("script_revision")
                    .and_then(|r| r.get("updated_at"))
                    .and_then(|v| v.as_i64())
                    .unwrap_or(check.updated_at);
                MetaHttpResponse::json(serde_json::json!({
                    "filename": source.filename,
                    "script_sha256": script::source_sha256(&source.source),
                    "source": source.source,
                    "updated_at": updated_at,
                }))
            }
            None => MetaHttpResponse::not_found("not a script check"),
        },
        Ok(None) => MetaHttpResponse::not_found("check not found"),
        Err(e) => {
            tracing::error!("[synthetics] get_synthetic_script: {e}");
            MetaHttpResponse::internal_error(e.to_string())
        }
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/synthetics/locations/{location_id}/agents/{agent_id}/scripts_approval",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SetSyntheticsAgentScriptsApproval",
    summary = "Approve or revoke an agent for Playwright scripts (org admins only)",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("location_id" = String, Path, description = "Location id"),
        ("agent_id" = String, Path, description = "Agent id"),
    ),
    request_body(content = inline(ScriptsApprovalRequest), content_type = "application/json"),
    responses(
        (status = 200, description = "The agent's approval fields", content_type = "application/json", body = Object),
        (status = 400, description = "Scripts are off, or the agent has no script_agent token"),
        (status = 403, description = "Admin or Root role required"),
        (status = 404, description = "Agent not found"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn set_agent_scripts_approval(
    Path((org_id, location_id, agent_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    Json(body): Json<ScriptsApprovalRequest>,
) -> Response {
    if is_automated(&headers) {
        return MetaHttpResponse::forbidden(script::ERR_HUMAN_ONLY);
    }
    if let Err(resp) = require_org_admin(&org_id, &user_email.user_id).await {
        return resp;
    }
    match approve(
        &org_id,
        &location_id,
        &agent_id,
        body.approved,
        &user_email.user_id,
    )
    .await
    {
        Ok(agent) => {
            let op = if body.approved {
                "synthetics.agent.scripts_approve"
            } else {
                "synthetics.agent.scripts_revoke"
            };
            audited(
                MetaHttpResponse::json(serde_json::json!({
                    "id": agent.id,
                    "scripts_approved": agent.script_approval_holds(),
                    "scripts_approved_by": agent.scripts_approved_by,
                    "scripts_approved_at": agent.scripts_approved_at,
                })),
                audit_target(op, &agent.id, &agent.name),
            )
        }
        Err(ApprovalError::NotFound) => MetaHttpResponse::not_found("agent not found"),
        Err(ApprovalError::Refused(msg)) => MetaHttpResponse::bad_request(msg),
        Err(ApprovalError::Internal(e)) => {
            tracing::error!("[synthetics] set_agent_scripts_approval: {e}");
            MetaHttpResponse::internal_error(e)
        }
    }
}

#[derive(Debug)]
enum ApprovalError {
    NotFound,
    Refused(&'static str),
    Internal(String),
}

async fn approve(
    org_id: &str,
    location_id: &str,
    agent_id: &str,
    approved: bool,
    by: &str,
) -> Result<infra::table::synthetics_agents::SyntheticsAgentRecord, ApprovalError> {
    use infra::table::{synthetics_agents, synthetics_probe_tokens};
    let internal = |e: infra::errors::Error| ApprovalError::Internal(e.to_string());
    let agent = synthetics_agents::get(agent_id)
        .await
        .map_err(internal)?
        .filter(|a| a.org_id == org_id && a.location_id == location_id)
        .ok_or(ApprovalError::NotFound)?;
    if approved {
        if !scripts_available() {
            return Err(ApprovalError::Refused(script::ERR_DISABLED));
        }
        let token = agent
            .token_id
            .as_deref()
            .ok_or(ApprovalError::Refused(ERR_NOT_SCRIPT_TOKEN))?;
        let kind = synthetics_probe_tokens::kind_by_id(org_id, token)
            .await
            .map_err(internal)?;
        if kind.as_deref() != Some(script::TOKEN_KIND_SCRIPT_AGENT) {
            return Err(ApprovalError::Refused(ERR_NOT_SCRIPT_TOKEN));
        }
    }
    let now = config::utils::time::now_micros();
    synthetics_agents::set_scripts_approval(org_id, agent_id, approved, by, now)
        .await
        .map_err(internal)?
        .ok_or(ApprovalError::NotFound)
}

const ERR_NOT_SCRIPT_TOKEN: &str =
    "Only an agent that uses a script_agent token can be approved for scripts.";

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/scripts/disable_all",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "DisableAllSyntheticsScripts",
    summary = "Before a rollback: disable every script check, revoke script_agent tokens, clear approvals (root, _meta only)",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Must be _meta")),
    responses(
        (status = 200, description = "Counts of what changed", content_type = "application/json", body = Object),
        (status = 403, description = "Root on _meta only"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn disable_all_scripts(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    if org_id != config::META_ORG_ID
        || !db::user::is_root_user(&user_email.user_id)
        || is_automated(&headers)
    {
        return MetaHttpResponse::forbidden("Root on the _meta org only");
    }
    match openobserve_synthetics::service::disable_all_scripts().await {
        Ok(summary) => audited(
            MetaHttpResponse::json(&summary),
            audit_target(
                "synthetics.scripts.disable_all",
                "_meta",
                &format!(
                    "checks={} tokens={} approvals={}",
                    summary.checks_disabled, summary.tokens_revoked, summary.approvals_cleared
                ),
            ),
        ),
        Err(e) => {
            tracing::error!("[synthetics] disable_all_scripts: {e}");
            (StatusCode::INTERNAL_SERVER_ERROR, e.to_string()).into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // AC 79: MCP and the assistant mark their requests, and only those are refused.
    #[test]
    fn mcp_and_assistant_requests_are_automated() {
        let mut h = HeaderMap::new();
        assert!(!is_automated(&h));
        h.insert("x-o2-mcp", "secret".parse().unwrap());
        assert!(is_automated(&h));
        let mut h = HeaderMap::new();
        h.insert("x-o2-assistant-turn-id", "t".parse().unwrap());
        assert!(is_automated(&h));
    }

    // AC 28 / 83: approval and disable-all refuse an MCP or assistant caller before any lookup.
    #[tokio::test]
    async fn an_automated_caller_cannot_act_as_a_person() {
        let mut h = HeaderMap::new();
        h.insert("x-o2-mcp", "1".parse().unwrap());
        let resp = guard_person_with_q1("o", "alice@x", &h).await.unwrap_err();
        assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
    }
}
