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

use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

use axum::{
    Json,
    body::Bytes,
    extract::{Path, Query, rejection::JsonRejection},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::{
    meta::oncall::confidence::collides_with_first_party_tools,
    utils::{
        ssrf_guard::{self, SsrfGuard},
        time::now_micros,
    },
};
use infra::{
    redact::Redactor,
    table::{
        ai_memory::{ToolsetDelete, ToolsetRename},
        org_ai_toolsets::{Edit, HealthOutcome, OrgToolset, STATE_FAILING},
    },
};
use o2_enterprise::enterprise::{
    ai::{
        client::{DiscoverError, DiscoveredTool, McpEntry, get_agent_client},
        toolsets::{
            DestinationChanged, McpAuth, McpData, REENTER_FOR_NEW_APP, REENTER_FOR_NEW_URL,
            ToolsetCreateRequest, ToolsetKind, ToolsetListResponse, ToolsetResponse, ToolsetState,
            ToolsetStatus, ToolsetUpdateRequest, drop_write_header_names,
            keep_stored_write_headers, merge_update_data, needs_credentials,
            oauth::{AccessToken, TokenError, admit_oauth_url, tokens},
            oauth_code::{self, CodeError},
            push::{agent_names, normalize_tool_name, rename_needed},
            secrets::{resolve_turn, validate_saved, validate_unsaved},
            shared_app::{
                self, SharedAppError, SharedAppInput, SharedAppsSettings, SharedAppsView,
                ToolsetRefusal,
            },
            validate_data, validate_name, validate_update, without_dropped_keys,
        },
    },
    common::{
        auditor::{AuditMessage, Protocol, ResponseMeta},
        config::get_config as get_o2_config,
    },
    secret_store::SecretError,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    ai_chat::grants::{TOOLSET_OBJECT_TYPE, permitted_toolsets},
    auth::{UserEmail, is_ofga_object_visible, try_check_permissions},
    authz::{
        rbac_on,
        unavailable::{AuthzUnavailable, SITE_PERMISSION_CHECK, unavailable_response},
    },
};
use sea_orm::TransactionTrait;
use serde::{Deserialize, Serialize};
use svix_ksuid::{Ksuid, KsuidLike};
use utoipa::ToSchema;

use super::{
    capabilities,
    error::{self, AiErrorCode, AiErrorEnvelope},
};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

const UNREADABLE: &str = "its settings can't be read";
const TURNED_OFF: &str = "it is turned off";
const TEST_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_PENDING_LINE: usize = 1 << 20;
// A toolset used many times in a turn is written once a minute unless its state changes.
const HEALTH_WRITE_INTERVAL: Duration = Duration::from_secs(60);
const CALL_FAILED: &str = "The last call through this integration failed";
/// The agent reads a toolset as failing only this long after its last failure; the page keeps
/// showing it until a call succeeds.
const AGENT_FAILING_WINDOW_US: i64 = 60 * 1_000_000;
const STALE_EDIT: &str = "This integration was changed by someone else. Reload it and try again.";
// One sentence for every network outcome, so a test never tells hosts or ports apart.
const TEST_FAILED: &str = "The integration's server did not list its tools";
const TEST_INVALID: &str = "The integration's configuration is not valid";
const URL_REFUSED: &str = "The integration URL must not reach a loopback, private, link-local or \
                           metadata address unless the operator allows it";
const URL_UNRESOLVED: &str = "The integration URL's host can't be resolved";
const TOKEN_URL_REFUSED: &str = "`auth.token_url` must not reach a loopback, link-local or \
                                 metadata address, or a private one the operator has not allowed";
const TOKEN_URL_UNRESOLVED: &str = "`auth.token_url`'s host can't be resolved";
const TEST_SECRET: &str = "A secret the integration names could not be used";

static LAST_TEST: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Mutex::default);
static LAST_HEALTH: LazyLock<Mutex<HealthWrites>> = LazyLock::new(Mutex::default);

/// Per `(org, toolset id)`: whether the last written call succeeded, and when.
type HealthWrites = HashMap<(String, String), (bool, Instant)>;

/// `PATCH` body: only the switch.
#[derive(Debug, Clone, Copy, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ToolsetPatch {
    pub enabled: bool,
}

/// `POST /api/{org_id}/ai/toolsets/{id}/test`; `error.message` is a fixed sentence.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ToolsetTestResult {
    pub ok: bool,
    pub duration_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ToolsetTestError>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ToolsetTestError {
    pub code: String,
    pub message: String,
}

impl ToolsetTestError {
    fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.to_string(),
            message: message.to_string(),
        }
    }
}

/// Why a test's MCP call failed: a 401, which may be a revoked sign-in token, or anything else.
#[derive(Debug, PartialEq)]
enum TestFailure {
    Unauthorized,
    Other(ToolsetTestError),
}

impl From<TestFailure> for ToolsetTestError {
    fn from(failure: TestFailure) -> Self {
        match failure {
            TestFailure::Unauthorized => Self::new("failed", TEST_FAILED),
            TestFailure::Other(error) => error,
        }
    }
}

/// The org's enabled toolsets as tool frames name them, so a turn can report their use.
#[derive(Debug, Default)]
pub(crate) struct ToolsetUse {
    org_id: String,
    /// `(id, agent name)`, longest name first so a prefix never shadows a longer one.
    names: Vec<(String, String)>,
    // The unterminated tail of the last chunk; a frame split across chunks is joined here.
    partial: Mutex<Vec<u8>>,
}

impl ToolsetUse {
    pub(crate) async fn load(org_id: &str) -> Self {
        let names = match infra::table::org_ai_toolsets::list_names(org_id).await {
            Ok(toolsets) => toolsets,
            Err(e) => {
                log::warn!("[org_id:{org_id}] toolset health not tracked this turn: {e}");
                Vec::new()
            }
        };
        Self::new(org_id, names)
    }

    fn new(org_id: &str, toolsets: Vec<OrgToolset>) -> Self {
        let mut by_id = agent_names(&toolsets);
        let mut names: Vec<(String, String)> = toolsets
            .into_iter()
            .filter(|t| t.enabled)
            .filter_map(|t| Some((t.id.clone(), by_id.remove(&t.id)?)))
            .collect();
        names.sort_by_key(|(_, name)| std::cmp::Reverse(name.len()));
        Self {
            org_id: org_id.to_string(),
            names,
            partial: Mutex::new(Vec::new()),
        }
    }

    /// Records each `tool_result` frame in `chunk` against the toolset that served it.
    pub(crate) fn note(&self, chunk: &[u8]) {
        if self.names.is_empty() {
            return;
        }
        for (id, ok) in self.results(chunk) {
            record_use(&self.org_id, &id, ok);
        }
    }

    fn results(&self, chunk: &[u8]) -> Vec<(String, bool)> {
        let complete = {
            let mut partial = self
                .partial
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            partial.extend_from_slice(chunk);
            let complete = match partial.iter().rposition(|b| *b == b'\n') {
                Some(end) => partial.drain(..=end).collect::<Vec<u8>>(),
                None => Vec::new(),
            };
            if partial.len() > MAX_PENDING_LINE {
                partial.clear();
            }
            complete
        };
        if !complete.windows(11).any(|w| w == b"tool_result") {
            return Vec::new();
        }
        std::str::from_utf8(&complete)
            .into_iter()
            .flat_map(str::lines)
            .filter_map(|line| line.strip_prefix("data: "))
            .filter_map(|data| serde_json::from_str::<serde_json::Value>(data).ok())
            .filter(|frame| frame["type"] == "tool_result")
            .filter_map(|frame| {
                let tool = frame["tool"].as_str()?;
                let id = self.toolset_of(tool)?;
                Some((id, frame["success"].as_bool().unwrap_or(false)))
            })
            .collect()
    }

    fn toolset_of(&self, tool: &str) -> Option<String> {
        self.names
            .iter()
            .find(|(_, name)| {
                // o2-ai labels a vendor tool `<toolset> · <tool>` in the chat's frames.
                tool.strip_prefix(name.as_str())
                    .is_some_and(|rest| rest.starts_with(['_', '-']) || rest.starts_with(" · "))
            })
            .map(|(id, _)| id.clone())
    }
}

/// Body of `_discover`: an unsaved config, or a saved toolset by `id` with unsaved `overrides`.
#[derive(Default, Deserialize)]
pub struct DiscoverRequest {
    #[serde(default)]
    pub id: Option<String>,
    /// An unsaved toolset's name, which tells `name_too_long`; a saved one's own name is used.
    #[serde(default)]
    pub name: Option<String>,
    /// `url`, `headers`, `auth` and `timeout_seconds` merged over the saved row, as a `PUT` would.
    #[serde(default)]
    pub overrides: Option<serde_json::Value>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(default)]
    pub headers: Option<serde_json::Value>,
    /// An OAuth client, whose token is requested first; absent lists with `headers` alone.
    #[serde(default)]
    pub auth: Option<serde_json::Value>,
    #[serde(default)]
    pub timeout_seconds: Option<serde_json::Value>,
}

#[derive(Debug, Serialize)]
pub struct DiscoverResponse {
    pub tools: Vec<DiscoveredTool>,
}

/// A `_discover` that returned no tools: the HTTP status and the `{code, message}` body.
#[derive(Debug, PartialEq)]
struct DiscoverFailure {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl DiscoverFailure {
    fn refused(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "discovery_failed",
            message: message.into(),
        }
    }

    fn not_found(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code: "not_found",
            message: message.into(),
        }
    }

    fn secret(error: SecretError) -> Self {
        Self {
            status: secret_status(error),
            code: "secret_refused",
            message: secret_message(error),
        }
    }

    fn redacted(self, redactor: &Redactor) -> Self {
        Self {
            message: redactor.redact(&self.message),
            ..self
        }
    }

    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({"code": self.code, "message": self.message})),
        )
            .into_response()
    }
}

impl From<CodeError> for DiscoverFailure {
    fn from(e: CodeError) -> Self {
        match e {
            CodeError::Token(e) => e.into(),
            CodeError::NotFound => Self::not_found("the integration is not connected"),
            other => Self::refused(other.to_string()),
        }
    }
}

impl From<TokenError> for DiscoverFailure {
    fn from(e: TokenError) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code: "token_request_failed",
            message: e.to_string(),
        }
    }
}

impl From<DiscoverError> for DiscoverFailure {
    fn from(e: DiscoverError) -> Self {
        match e {
            DiscoverError::Refused { code, message } => Self {
                status: StatusCode::BAD_REQUEST,
                code: if code == "url_refused" {
                    "url_refused"
                } else {
                    "discovery_failed"
                },
                message,
            },
            DiscoverError::InternalSecretRequired => Self {
                status: StatusCode::SERVICE_UNAVAILABLE,
                code: "internal_secret_required",
                message: "The AI service has no internal secret configured, so it can't list \
                          tools; enter tool names by hand"
                    .to_string(),
            },
            DiscoverError::Unavailable(detail) => {
                log::warn!("[AI] toolset discovery: the AI service is unavailable: {detail}");
                Self {
                    status: StatusCode::SERVICE_UNAVAILABLE,
                    code: "ai_service_unavailable",
                    message: "The AI service is unavailable; enter tool names by hand or retry"
                        .to_string(),
                }
            }
        }
    }
}

/// Why a checked save wrote nothing.
enum SaveError {
    Secret(SecretError),
    Db(infra::errors::Error),
}

impl From<infra::errors::Error> for SaveError {
    fn from(e: infra::errors::Error) -> Self {
        Self::Db(e)
    }
}

impl From<sea_orm::DbErr> for SaveError {
    fn from(e: sea_orm::DbErr) -> Self {
        Self::Db(e.into())
    }
}

/// One toolset as the agent may see it: an allowlist, so a field added to the stored config can't
/// reach the model unless it is added here too.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct AgentToolset {
    pub id: String,
    pub name: String,
    /// What the agent's names for its tools start with; MCP only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_prefix: Option<String>,
    /// Why the agent gets nothing of this toolset, in a fixed text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable: Option<&'static str>,
    pub kind: ToolsetKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Tool name globs offered to the agent; absent offers all.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    /// Tool name globs never offered, even when allowed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_tools: Option<Vec<String>>,
    /// Tool name globs that may change things; absent means every tool, an empty list none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub write_tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset: Option<AgentToolsetPreset>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_type: Option<ToolsetCredentialType>,
    /// A secret it names has no value in this region.
    pub needs_credentials: bool,
    pub region_only: bool,
    /// Its last use or test in this region; absent before its first and while turned off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub health: Option<AgentToolsetHealth>,
}

impl AgentToolset {
    /// The rows `query` asks for, named as a turn names them among all of the org's `rows`; a row
    /// of a kind this node doesn't know is left out.
    fn from_rows(rows: Vec<OrgToolset>, query: &AgentListQuery) -> Vec<Self> {
        let names = agent_names(&rows);
        rows.into_iter()
            .filter(|row| query.matches(row))
            .filter_map(|row| {
                let kind = row.kind.parse().ok()?;
                let agent_name = names.get(&row.id)?.clone();
                Some(Self::from_row(kind, row, &agent_name))
            })
            .collect()
    }

    fn from_row(kind: ToolsetKind, row: OrgToolset, agent_name: &str) -> Self {
        let health = AgentToolsetHealth::of(&row, now_micros());
        let enabled = row.enabled;
        let mut toolset = Self {
            id: row.id,
            name: row.name,
            tool_prefix: None,
            unavailable: None,
            kind,
            description: row.description,
            allowed_tools: None,
            blocked_tools: None,
            write_tools: None,
            preset: None,
            credential_type: None,
            needs_credentials: false,
            region_only: row.region_only,
            health: None,
        };
        // Another kind's `data` has no field the agent may see, and no calls of its own.
        if kind == ToolsetKind::Mcp {
            toolset.health = health;
            toolset.fill_mcp(agent_name, row.data.as_deref());
        }
        if !enabled {
            toolset.unavailable = Some(TURNED_OFF);
        }
        if toolset.unavailable.is_some() {
            toolset.tool_prefix = None;
        }
        toolset
    }

    fn fill_mcp(&mut self, agent_name: &str, data: Option<&str>) {
        self.tool_prefix = Some(format!("{agent_name}_"));
        let data = data.and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
        let Some((mcp, data)) =
            data.and_then(|data| Some((McpData::deserialize(&data).ok()?, data)))
        else {
            // The parse error may quote a stored value, so it isn't logged.
            log::warn!("toolset '{}' has unreadable data", self.name);
            self.unavailable = Some(UNREADABLE);
            return;
        };
        self.preset = data
            .get("preset")
            .and_then(|preset| AgentToolsetPreset::deserialize(preset).ok());
        self.needs_credentials = needs_credentials(ToolsetKind::Mcp, Some(&data));
        self.credential_type = Some(ToolsetCredentialType::from(&mcp.auth));
        self.allowed_tools = mcp.policy.allowed_tools;
        self.blocked_tools = mcp.policy.blocked_tools;
        self.write_tools = mcp.policy.write_tools;
    }
}

/// The shipped preset a toolset was saved from.
#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub struct AgentToolsetPreset {
    pub id: String,
    pub revision: u32,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ToolsetCredentialType {
    Headers,
    OauthClientCredentials,
    OauthAuthorizationCode,
}

impl From<&McpAuth> for ToolsetCredentialType {
    fn from(auth: &McpAuth) -> Self {
        match auth {
            McpAuth::Headers => Self::Headers,
            McpAuth::OauthClientCredentials(_) => Self::OauthClientCredentials,
            McpAuth::OauthAuthorizationCode(_) => Self::OauthAuthorizationCode,
        }
    }
}

/// A toolset's state since `since` and its last use (microseconds), never the vendor's error.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct AgentToolsetHealth {
    pub status: ToolsetHealthStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_used_at: Option<i64>,
}

impl AgentToolsetHealth {
    /// `None` before the first use or test, while the toolset is turned off, and once its last
    /// failure is older than [`AGENT_FAILING_WINDOW_US`].
    fn of(row: &OrgToolset, now: i64) -> Option<Self> {
        let state = row.status_state.as_deref();
        if state == Some(STATE_FAILING) && failing_expired(row, now) {
            return None;
        }
        let status = ToolsetStatus::from_stored(row.enabled, state, row.status_since, None);
        let health = |status| Self {
            status,
            since: row.status_since,
            last_used_at: row.last_used_at,
        };
        match status.state {
            ToolsetState::Ok => Some(health(ToolsetHealthStatus::Ok)),
            ToolsetState::Failing => Some(health(ToolsetHealthStatus::Failing)),
            ToolsetState::NeverUsed | ToolsetState::Disabled => None,
        }
    }
}

/// A failing toolset's last use was its last failure: `last_used_at` moves on every use while
/// `status_since` stays at the first failure.
fn failing_expired(row: &OrgToolset, now: i64) -> bool {
    row.last_used_at
        .or(row.status_since)
        .is_none_or(|at| now.saturating_sub(at) > AGENT_FAILING_WINDOW_US)
}

#[derive(Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ToolsetHealthStatus {
    Ok,
    Failing,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct AgentToolsetList {
    pub toolsets: Vec<AgentToolset>,
}

/// What a `PUT` stores, and the secrets it kept and replaced (names only).
#[derive(Debug, PartialEq)]
struct UpdatedData {
    data: Option<String>,
    kept: Vec<String>,
    replaced: Vec<String>,
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

#[utoipa::path(
    post,
    path = "/{org_id}/ai/toolsets",
    context_path = "/api",
    tag = "AI",
    operation_id = "CreateAiToolset",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "Create an Autobot integration",
    description = "Creates a new Autobot integration (MCP server, skill, or generic config). \
                   The name must match `^[a-z0-9]+(-[a-z0-9]+)*$` and be at most 64 characters; \
                   a new MCP integration's may not be the first word of one of the AI assistant's own \
                   tools. The `data` field is encrypted at rest using per-org envelope encryption. \
                   An MCP integration's `data` may limit what the agent calls: `allowed_tools`, \
                   `blocked_tools`, `write_tools` and `destructive_tools` (tool name globs, `*` = \
                   any characters); an omitted key keeps the agent's default, so an omitted \
                   `allowed_tools` means `[\"*\"]` and an omitted `destructive_tools` makes every \
                   write tool destructive; `blocked_tools` always wins. Its `auth` is `{\"type\": \"headers\"}` \
                   (the default) or `{\"type\": \"oauth_client_credentials\", \"token_url\", \
                   \"client_id\", \"client_secret\", \"scope\"?, \"extra_params\"?, \
                   \"client_auth\": \"basic\" | \"body\"}`: O2 then sends the access token as \
                   `Authorization`, which `headers` may not hold. \
                   Only available in enterprise deployments.",
    request_body(
        content = inline(ToolsetCreateRequest),
        description = "Integration configuration",
        content_type = "application/json",
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Integration created", content_type = "application/json", body = ToolsetResponse),
        (status = 400, description = "Invalid request, or a `{{secrets.NAME}}` reference the store refuses (`secret_error` names the code)", content_type = "application/json"),
        (status = 403, description = "No use of a referenced secret, or the secret store is off (`secret_error`: `use_denied`, `store_disabled`)", content_type = "application/json"),
        (status = 409, description = "An integration with this name, or one that normalizes to it, already exists", content_type = "application/json"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "create"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn create(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<ToolsetCreateRequest>,
) -> Response {
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }
    create_toolset(org_id, &user_email.user_id, body).await
}

/// [`create`] past its caller check.
pub(crate) async fn create_toolset(
    org_id: String,
    user_id: &str,
    mut body: ToolsetCreateRequest,
) -> Response {
    let kind = match body.kind.parse::<ToolsetKind>() {
        Ok(kind) => kind,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };
    if let Err(e) = validate_name(&body.name) {
        return MetaHttpResponse::bad_request(e);
    }
    // On create only: a toolset that already has such a name keeps working.
    if kind == ToolsetKind::Mcp && collides_with_first_party_tools(&body.name) {
        return MetaHttpResponse::bad_request(format!(
            "integration name '{}' can't be used: its tools could be named like the AI assistant's own \
             tools or permissions; choose another name",
            body.name
        ));
    }
    if let Err(e) = validate_data(kind, &body.data) {
        return MetaHttpResponse::bad_request(e);
    }
    if let Err(refusal) = admit_url(kind, body.data.as_ref()).await {
        return refusal;
    }
    if let Err(refusal) = admit_app(kind, body.data.as_ref()).await {
        return refusal;
    }
    if kind == ToolsetKind::Mcp
        && let Some(data) = body.data.as_mut()
    {
        drop_write_header_names(data);
        oauth_code::keep_locked_auth(None, data);
    }

    let data_str = body
        .data
        .map(|data| without_dropped_keys(kind, data).to_string());

    let now = now_micros();
    let entry = OrgToolset {
        id: Ksuid::new(None, None).to_string(),
        org: org_id.clone(),
        name: body.name.clone(),
        kind: kind.to_string(),
        description: body.description.clone(),
        data: data_str,
        created_by: user_id.to_string(),
        created_at: now,
        updated_at: now,
        region_only: body.region_only,
        origin_region: None,
        enabled: true,
        status_state: None,
        status_since: None,
        last_error: None,
        last_used_at: None,
    };

    let id = entry.id.clone();
    let clash = |names: &[String]| normalized_clash(names, &body.name).map(str::to_string);
    match insert_checked(user_id, entry, clash).await {
        Ok(None) => {}
        Err(SaveError::Secret(e)) => return secret_refused(e),
        Ok(Some(existing)) => {
            return MetaHttpResponse::conflict(name_clash(&existing, &body.name));
        }
        Err(SaveError::Db(infra::errors::Error::DbError(
            infra::errors::DbError::UniqueViolation,
        ))) => {
            return MetaHttpResponse::conflict(name_taken(&body.name));
        }
        Err(SaveError::Db(e)) => return MetaHttpResponse::internal_error(e),
    }

    let primary = infra::db::get_orm_client_rw().await;
    let saved = match infra::table::org_ai_toolsets::get_with(primary, &org_id, &id).await {
        Ok(Some(t)) => t,
        Ok(None) => return MetaHttpResponse::internal_error("integration not found after insert"),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    db::ai_toolsets::published_put(&saved).await;

    let mut toolsets = [ToolsetResponse::from_toolset(saved)];
    flag_renames(&org_id, &mut toolsets).await;
    let [toolset] = toolsets;
    (StatusCode::OK, Json(toolset)).into_response()
}

// ---------------------------------------------------------------------------
// Get
// ---------------------------------------------------------------------------

#[utoipa::path(
    get,
    path = "/{org_id}/ai/toolsets/{id}",
    context_path = "/api",
    tag = "AI",
    operation_id = "GetAiToolset",
    summary = "Get an Autobot integration",
    description = "Retrieves a single Autobot integration by its id. Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Integration id (KSUID)"),
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Integration details", content_type = "application/json", body = ToolsetResponse),
        (status = 404, description = "Integration not found", content_type = "application/json"),
        (status = 403, description = "Feature not supported", content_type = "application/json"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "get"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn get(
    Path(path): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let (org_id, id) = path;
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }
    match infra::table::org_ai_toolsets::get(&org_id, &id).await {
        Ok(Some(t)) => {
            let mut toolsets = [ToolsetResponse::from_toolset(t)];
            flag_renames(&org_id, &mut toolsets).await;
            let writer = if toolsets[0].kind == ToolsetKind::Mcp {
                match may_on_every_toolset(&org_id, &user_email.user_id, "PUT").await {
                    Ok(writer) => writer,
                    Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
                }
            } else {
                false
            };
            if let Err(err) =
                hide_mcp_urls(&org_id, &user_email.user_id, &mut toolsets, writer).await
            {
                return unavailable_response(SITE_PERMISSION_CHECK, err);
            }
            let [toolset] = toolsets;
            Json(toolset).into_response()
        }
        Ok(None) => MetaHttpResponse::not_found(format!("integration '{id}' not found")),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

// ---------------------------------------------------------------------------
// List
// ---------------------------------------------------------------------------

/// Query parameters accepted by the list endpoint.
#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    /// Substring filter on the toolset name (case-insensitive `LIKE '%val%'`).
    pub name: Option<String>,
    /// Exact filter on the toolset kind (`mcp`, `skill`, `generic`).
    pub kind: Option<String>,
    /// Maximum number of results to return; a negative value is rejected with 400.
    pub limit: Option<u64>,
    /// `list` (default), `update` or `delete`: list only the toolsets the caller holds that
    /// permission on.
    pub permission: Option<String>,
}

#[utoipa::path(
    get,
    path = "/{org_id}/ai/toolsets",
    context_path = "/api",
    tag = "AI",
    operation_id = "ListAiToolsets",
    summary = "List Autobot integrations",
    description = "Lists the org's Autobot integrations the caller may list (or update, or delete), with optional \
                   filtering. Org admins get every integration; a caller with no grant gets an empty list. \
                   Without role-based access only org admins and root may call this (403 otherwise). \
                   `can_create` says whether the caller may create integrations. \
                   Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("name"   = Option<String>, Query, description = "Substring filter on name (case-insensitive)"),
        ("kind"   = Option<String>, Query, description = "Exact filter on kind: mcp | skill | generic"),
        ("limit"  = Option<u64>,   Query, description = "Maximum number of results, counted after the permission filter"),
        ("permission" = Option<String>, Query, description = "list (default): integrations the caller may list; update: integrations the caller may update; delete: integrations the caller may delete"),
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "List of integrations", content_type = "application/json", body = ToolsetListResponse),
        (status = 400, description = "Invalid query parameters, such as a negative limit or an unknown permission"),
        (status = 403, description = "Feature not supported, or the permissions could not be read", content_type = "application/json"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "list"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn list(
    Path(org_id): Path<String>,
    Query(params): Query<ListQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }
    let Some(permission) = list_permission(params.permission.as_deref()) else {
        return MetaHttpResponse::bad_request("permission must be list, update or delete");
    };
    let permitted = match permitted_toolsets(&org_id, &user_email.user_id, permission).await {
        Ok(permitted) => permitted,
        Err(e) => return openobserve_core::authz::unavailable::list_error_response(&e),
    };
    let writer = match may_on_every_toolset(&org_id, &user_email.user_id, "PUT").await {
        Ok(writer) => writer,
        Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
    };
    // Without RBAC the gate above already admitted only admins.
    let can_create = if rbac_on() {
        match may_on_every_toolset(&org_id, &user_email.user_id, "POST").await {
            Ok(can_create) => can_create,
            Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
        }
    } else {
        true
    };
    if list_refused(permission, permitted.as_deref(), can_create) {
        return error::permission_denied("No permission to list integrations");
    }
    let filter = infra::table::org_ai_toolsets::ListFilter {
        name: params.name,
        kind: params.kind,
    };
    let db_limit = params.limit.filter(|_| permitted.is_none());
    match infra::table::org_ai_toolsets::list(&org_id, filter, db_limit).await {
        Ok(toolsets) => {
            let toolsets = permitted_page(&org_id, toolsets, permitted.as_deref(), params.limit);
            let mut res = ToolsetListResponse {
                toolsets: toolsets
                    .into_iter()
                    .map(ToolsetResponse::from_toolset)
                    .collect(),
                can_create,
            };
            flag_renames(&org_id, &mut res.toolsets).await;
            if let Err(err) =
                hide_mcp_urls(&org_id, &user_email.user_id, &mut res.toolsets, writer).await
            {
                return unavailable_response(SITE_PERMISSION_CHECK, err);
            }
            Json(res).into_response()
        }
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// Query parameters of `list_toolsets`.
#[derive(Debug, Default, Deserialize)]
pub struct AgentListQuery {
    pub name: Option<String>,
    pub kind: Option<String>,
}

impl AgentListQuery {
    fn matches(&self, row: &OrgToolset) -> bool {
        let name = row.name.to_lowercase();
        self.name
            .as_ref()
            .is_none_or(|part| name.contains(&part.to_lowercase()))
            && self.kind.as_ref().is_none_or(|kind| *kind == row.kind)
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/ai/toolsets/_list",
    context_path = "/api",
    tag = "AI",
    operation_id = "list_toolsets",
    summary = "List Autobot integrations for the agent",
    description = "Lists each Autobot integration the caller holds Get on, with its tool limits, credential \
                   type and health status, without \
                   URLs, credentials, skill content or error texts; a turned-off integration is \
                   `unavailable`. \
                   Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("name"   = Option<String>, Query, description = "Substring filter on name (case-insensitive)"),
        ("kind"   = Option<String>, Query, description = "Exact filter on kind: mcp | skill | generic"),
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "List of integrations", content_type = "application/json", body = AgentToolsetList),
        (status = 403, description = "Feature not supported", content_type = "application/json"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "AI", "operation": "list"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List the org's Autobot integrations (external MCP servers and skills) and which tools each one allows, blocks or treats as writes; a missing allowed_tools allows all, unless unavailable says why the agent gets none. It shows configuration, not whether an integration connected on this turn, and leaves out the MCP servers of an operator's own config.yaml.",
            "category": "ai",
            "pinned": true
        }))
    )
)]
pub async fn list_for_agent(
    Path(org_id): Path<String>,
    Query(params): Query<AgentListQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    // GET, as a turn loads only the toolsets the caller holds GET on.
    let permitted = match permitted_toolsets(&org_id, &user_email.user_id, "GET").await {
        Ok(permitted) => permitted,
        Err(e) => return openobserve_core::authz::unavailable::list_error_response(&e),
    };
    // Unfiltered: a row the filter hides can still share a listed row's agent name.
    let all = infra::table::org_ai_toolsets::ListFilter::default();
    let rows = match infra::table::org_ai_toolsets::list(&org_id, all, None).await {
        Ok(rows) => rows,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let toolsets = AgentToolset::from_rows(rows, &params)
        .into_iter()
        .filter(|t| {
            is_ofga_object_visible(&org_id, TOOLSET_OBJECT_TYPE, &t.id, permitted.as_deref())
        })
        .collect();
    Json(AgentToolsetList { toolsets }).into_response()
}

// ---------------------------------------------------------------------------
// Update
// ---------------------------------------------------------------------------

#[utoipa::path(
    put,
    path = "/{org_id}/ai/toolsets/{id}",
    context_path = "/api",
    tag = "AI",
    operation_id = "UpdateAiToolset",
    summary = "Update an Autobot integration",
    description = "Updates the description and/or data of an existing Autobot integration. \
                   `data` is merged over the stored config, keeping top-level keys it omits, \
                   unless it carries `\"schema\": 2`, which replaces the config wholesale. \
                   A secret value of `***` keeps the stored value; when the MCP URL \
                   changes every secret must be sent again, and so must `auth`'s when \
                   `auth.token_url` or `auth.client_id` does, and when a `headers` entry is added or removed next to a \
                   kept `***` (400 `invalid_request`, `error_code: destination_changed`, `fields`). \
                   `auth` is replaced whole when sent. A merge update that omits the MCP \
                   limits (`allowed_tools`, `blocked_tools`, `write_tools`, `destructive_tools`) \
                   keeps the stored ones; send `null` to clear one. Sending `write_tools` without \
                   `destructive_tools` clears the stored `destructive_tools`, so every write tool \
                   is destructive. A `\"schema\": 2` replacement drops every limit it omits, so it must \
                   resend any it wants to keep. A dropped `allowed_tools` means `[\"*\"]`, and \
                   `blocked_tools` still wins over it. \
                   Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Integration id (KSUID)"),
    ),
    request_body(
        content = inline(ToolsetUpdateBody),
        description = "Fields to update",
        content_type = "application/json",
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Integration updated", content_type = "application/json", body = ToolsetResponse),
        (status = 400, description = "Invalid request, a `***` secret kept while the URL, the OAuth app or a `headers` entry changed (`invalid_request`, `error_code: destination_changed`, `fields`), or a `{{secrets.NAME}}` reference the store refuses (`secret_error` names the code)", content_type = "application/json"),
        (status = 403, description = "No use of a referenced secret, or the secret store is off (`secret_error`: `use_denied`, `store_disabled`)", content_type = "application/json"),
        (status = 404, description = "Integration not found", content_type = "application/json"),
        (status = 409, description = "`base_updated_at` no longer matches the stored integration's `updated_at`", content_type = "application/json"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "update"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn update(
    Path(path): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<ToolsetUpdateBody>,
) -> Response {
    let (org_id, id) = path;
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }

    let (updated, previous_name) = match write_update(
        &org_id,
        &id,
        &user_email.user_id,
        body.update,
        body.base_updated_at,
    )
    .await
    {
        Ok(t) => t,
        Err(resp) => return resp,
    };
    tokens().forget(&org_id, &id);
    match previous_name {
        Some(previous_name) => db::ai_toolsets::published_rename(&updated, &previous_name).await,
        None => db::ai_toolsets::published_put(&updated).await,
    }

    let mut toolsets = [ToolsetResponse::from_toolset(updated)];
    flag_renames(&org_id, &mut toolsets).await;
    let [toolset] = toolsets;
    Json(toolset).into_response()
}

#[utoipa::path(
    patch,
    path = "/{org_id}/ai/toolsets/{id}",
    context_path = "/api",
    tag = "AI",
    operation_id = "PatchAiToolset",
    summary = "Turn an Autobot integration on or off",
    description = "Body `{enabled}` only. A disabled integration is not given to Autobot or \
                   incident analysis from their next turn on; its status reads `disabled`. \
                   Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Integration id (KSUID)"),
    ),
    request_body(content = ToolsetPatch, content_type = "application/json"),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "The integration", body = ToolsetResponse, content_type = "application/json"),
        (status = 400, description = "A field other than `enabled`", content_type = "application/json"),
        (status = 404, description = "Integration not found", content_type = "application/json"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "update"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn patch(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Bytes,
) -> Response {
    // A malformed body is refused first: that reads no stored toolset.
    let body: ToolsetPatch = match error::json_body(&body) {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }
    match infra::table::org_ai_toolsets::set_enabled(&org_id, &id, body.enabled, now_micros()).await
    {
        Ok(true) => {}
        Ok(false) => return MetaHttpResponse::not_found(format!("integration '{id}' not found")),
        Err(e) => return MetaHttpResponse::internal_error(e),
    }
    log::info!("[org_id:{org_id}] toolset {id} enabled={}", body.enabled);
    let primary = infra::db::get_orm_client_rw().await;
    match infra::table::org_ai_toolsets::get_with(primary, &org_id, &id).await {
        // The switch stays in this region: replication carries no `enabled`.
        Ok(Some(t)) => {
            let mut toolsets = [ToolsetResponse::from_toolset(t)];
            flag_renames(&org_id, &mut toolsets).await;
            let [toolset] = toolsets;
            Json(toolset).into_response()
        }
        Ok(None) => MetaHttpResponse::not_found(format!("integration '{id}' not found")),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// Names what blocked a Test: this toolset's own recent one, or the caller's of another toolset.
fn test_wait_message(blocked: &capabilities::TestWait) -> &'static str {
    if blocked.by_user {
        "You tested an integration moments ago; please wait"
    } else {
        "This integration was tested moments ago; please wait"
    }
}

pub async fn test(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }
    let admitted = capabilities::admit_test(
        &mut LAST_TEST.lock().unwrap(),
        &format!("{org_id}/{id}"),
        &user_email.user_id,
        Instant::now(),
    );
    if let Err(blocked) = admitted {
        return AiErrorEnvelope::new(AiErrorCode::RateLimited, test_wait_message(&blocked))
            .retry_after(Some(blocked.wait.as_secs().max(1)))
            .into_response();
    }
    let toolset = match infra::table::org_ai_toolsets::get(&org_id, &id).await {
        Ok(Some(t)) => t,
        Ok(None) => return MetaHttpResponse::not_found(format!("integration '{id}' not found")),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    let started = Instant::now();
    let error = check_toolset(&toolset).await;
    // A failure's timing would still tell a closed port from a slow one.
    let duration_ms = match error {
        None => u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
        Some(_) => 0,
    };
    let outcome = match &error {
        None => HealthOutcome::Ok,
        Some(error) => HealthOutcome::Failing(&error.message),
    };
    if records_health(error.as_ref())
        && let Err(e) =
            infra::table::org_ai_toolsets::record_health(&org_id, &id, outcome, now_micros()).await
    {
        log::warn!("[org_id:{org_id}] toolset {id} test result not stored: {e}");
    }
    Json(ToolsetTestResult {
        ok: error.is_none(),
        duration_ms,
        error,
    })
    .into_response()
}

// ---------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------

#[utoipa::path(
    get,
    path = "/{org_id}/ai/toolsets/prebuilt",
    context_path = "/api",
    tag = "AI",
    operation_id = "ListPrebuiltAiToolsets",
    summary = "List Autobot integration presets",
    description = "Returns the presets shipped with this server (Datadog, Dynatrace, Grafana): \
                   URL template, `auth_options` (the ways to authenticate: header names and OAuth defaults), tool lists and tool classes. An integration saved from a \
                   preset stores `preset: {id, revision}` in its `data`. \
                   Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "The presets", content_type = "application/json", body = config::prebuilt_ai_toolsets::PrebuiltAiToolsets),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "list"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn prebuilt(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }
    presets()
}

// ---------------------------------------------------------------------------
// Discover
// ---------------------------------------------------------------------------

pub async fn discover(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<DiscoverRequest>,
) -> Response {
    if let Some(refused) = discover_refused(&org_id, &user_email.user_id, body.id.as_deref()).await
    {
        return refused;
    }
    let target = discover_target(&body);
    let result = run_discovery(&org_id, &user_email.user_id, body).await;
    let (status, outcome, count) = match &result {
        Ok(tools) => (StatusCode::OK, "ok", Some(tools.len())),
        Err(f) => (f.status, f.code, None),
    };
    audit_discovery(
        &org_id,
        &user_email.user_id,
        &target,
        status,
        outcome,
        count,
    )
    .await;
    match result {
        Ok(tools) => Json(DiscoverResponse { tools }).into_response(),
        Err(failure) => failure.into_response(),
    }
}

// ---------------------------------------------------------------------------
// Delete
// ---------------------------------------------------------------------------

#[utoipa::path(
    delete,
    path = "/{org_id}/ai/toolsets/{id}",
    context_path = "/api",
    tag = "AI",
    operation_id = "DeleteAiToolset",
    summary = "Delete an Autobot integration",
    description = "Permanently deletes an Autobot integration and an MCP one's Autobot memory, which stays while another MCP integration now has the same agent name. Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Integration id (KSUID)"),
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Integration deleted", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Integration not found", content_type = "application/json"),
        (status = 403, description = "Feature not supported", content_type = "application/json"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "delete"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn delete(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }
    delete_toolset(org_id, id).await
}

/// [`delete`] past its caller check.
pub(crate) async fn delete_toolset(org_id: String, id: String) -> Response {
    // Read first: the replication tombstone needs the row's name and "this region only" switch.
    let row = match infra::table::org_ai_toolsets::get(&org_id, &id).await {
        Ok(Some(row)) => row,
        Ok(None) => return MetaHttpResponse::not_found(format!("integration '{id}' not found")),
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    // Deletes an MCP toolset's AI memory too, which stays while another MCP one now has its name.
    match ::db::ai_memory::delete_toolset(&org_id, &id, agent_names).await {
        Ok(ToolsetDelete::Deleted { .. }) => {}
        Ok(ToolsetDelete::NotFound) => {
            return MetaHttpResponse::not_found(format!("integration '{id}' not found"));
        }
        Err(e) => return MetaHttpResponse::internal_error(e),
    };

    // A later toolset can never reuse the id, so a failed cleanup only leaves unreachable grants.
    if o2_openfga::config::get_config().enabled {
        use o2_openfga::authorizer::authz::{remove_object_grants, remove_ownership};
        let object = openobserve_core::ai_chat::grants::toolset_object(&id);
        remove_object_grants(&org_id, &object).await;
        remove_ownership(&org_id, &object, "", "").await;
    }

    tokens().forget(&org_id, &id);
    let name = row.name.clone();
    if let Err(e) = db::ai_toolsets::published_delete(&row, now_micros()).await {
        log::error!("[SUPER_CLUSTER:sync] toolset '{name}' in org={org_id} wasn't replicated: {e}");
    }

    (
        StatusCode::OK,
        Json(MetaHttpResponse::message(
            StatusCode::OK,
            "integration deleted successfully",
        )),
    )
        .into_response()
}

#[derive(Debug, Serialize)]
pub struct ResyncResponse {
    /// Messages sent: one per replicated toolset, plus one per delete of the last 30 days.
    pub published: usize,
}

pub async fn resync(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if !capabilities::may_manage_autobot(&org_id, &user_email.user_id).await {
        return manage_refused();
    }
    match db::ai_toolsets::resync(&org_id, now_micros()).await {
        Ok(published) => Json(ResyncResponse { published }).into_response(),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

// ---------------------------------------------------------------------------
// OAuth authorization code
// ---------------------------------------------------------------------------

/// `POST .../oauth/start`: where to send the caller's browser to authorize the vendor app.
#[derive(Debug, Serialize)]
pub struct OAuthStartResponse {
    pub authorize_url: String,
}

/// `POST .../oauth/exchange`: the vendor's callback `code` and the `state` `start` issued.
#[derive(Deserialize)]
pub struct OAuthExchangeRequest {
    pub code: String,
    pub state: String,
}

#[derive(Debug, Serialize)]
pub struct OAuthExchangeResponse {
    /// The vendor account the agent now acts as, when the vendor names one.
    pub connected_as: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct OAuthDisconnectResponse {}

#[derive(Debug, Serialize)]
pub struct OAuthRedirectUri {
    pub redirect_uri: String,
}

#[derive(Debug, Serialize)]
pub struct SharedAppDeleteResponse {}

pub async fn oauth_start(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user = &user_email.user_id;
    let outcome = if !capabilities::may_manage_autobot(&org_id, user).await {
        WriteOutcome::Refused(manage_refused())
    } else {
        match oauth_code::start(&org_id, user, &id).await {
            Ok(authorize_url) => {
                WriteOutcome::Done(Json(OAuthStartResponse { authorize_url }).into_response())
            }
            Err(e) => WriteOutcome::OAuth(e),
        }
    };
    audited_oauth(&org_id, user, &id, "start", outcome).await
}

pub async fn oauth_exchange(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<OAuthExchangeRequest>, JsonRejection>,
) -> Response {
    let user = &user_email.user_id;
    let outcome = if !capabilities::may_manage_autobot(&org_id, user).await {
        WriteOutcome::Refused(manage_refused())
    } else {
        match body {
            Err(rejection) => WriteOutcome::BadBody(rejection),
            Ok(Json(body)) => {
                match oauth_code::exchange(&org_id, user, &id, &body.code, &body.state).await {
                    Ok(connected_as) => WriteOutcome::Done(
                        Json(OAuthExchangeResponse { connected_as }).into_response(),
                    ),
                    Err(e) => WriteOutcome::OAuth(e),
                }
            }
        }
    };
    audited_oauth(&org_id, user, &id, "exchange", outcome).await
}

pub async fn oauth_disconnect(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let user = &user_email.user_id;
    let outcome = if !capabilities::may_manage_autobot(&org_id, user).await {
        WriteOutcome::Refused(manage_refused())
    } else {
        match oauth_code::disconnect(&org_id, &id).await {
            Ok(()) => WriteOutcome::Done(Json(OAuthDisconnectResponse {}).into_response()),
            Err(e) => WriteOutcome::OAuth(e),
        }
    };
    audited_oauth(&org_id, user, &id, "disconnect", outcome).await
}

pub async fn oauth_redirect_uri(Path(_org_id): Path<String>) -> Response {
    Json(OAuthRedirectUri {
        redirect_uri: oauth_code::redirect_uri(),
    })
    .into_response()
}

fn oauth_failure(org_id: &str, id: &str, error: CodeError) -> Response {
    if let CodeError::Store(detail) = &error {
        log::error!("[org_id:{org_id}] toolset {id} OAuth failed: {detail}");
    }
    let (status, code) = oauth_status(&error);
    DiscoverFailure {
        status,
        code,
        message: error.to_string(),
    }
    .into_response()
}

/// The HTTP status and outcome code of a failed sign-in step.
fn oauth_status(error: &CodeError) -> (StatusCode, &'static str) {
    match error {
        CodeError::NotFound => (StatusCode::NOT_FOUND, "not_found"),
        CodeError::NotAuthorizationCode => (StatusCode::BAD_REQUEST, "not_oauth"),
        CodeError::InvalidState => (StatusCode::BAD_REQUEST, "invalid_state"),
        CodeError::Changed => (StatusCode::CONFLICT, "connection_changed"),
        CodeError::ReconnectRequired => (StatusCode::BAD_REQUEST, "reconnect_required"),
        CodeError::NotConnected => (StatusCode::BAD_REQUEST, "not_connected"),
        CodeError::NotSetUp => (StatusCode::BAD_REQUEST, "not_set_up"),
        CodeError::OverrideDisabled => (StatusCode::BAD_REQUEST, "override_disabled"),
        CodeError::Renewing | CodeError::BackingOff => {
            (StatusCode::SERVICE_UNAVAILABLE, "renewing")
        }
        CodeError::RefreshFailed => (StatusCode::BAD_REQUEST, "refresh_failed"),
        CodeError::Token(_) => (StatusCode::BAD_REQUEST, "token_request_failed"),
        CodeError::Store(_) => (StatusCode::INTERNAL_SERVER_ERROR, "internal_error"),
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/ai/toolsets/shared_apps",
    context_path = "/api",
    tag = "AI",
    operation_id = "ListAiToolsetSharedApps",
    summary = "List the installation's OAuth apps for Autobot integrations",
    description = "Meta organization admins and root only; any other org is a 404. One entry per \
                   preset that can use an installation-level app, configured or not, with the \
                   preset's URLs and scope as defaults. The client secret is only ever `***`. \
                   Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name; must be `_meta`"),
    ),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "The shared apps", content_type = "application/json", body = SharedAppsView),
        (status = 403, description = "Not an organization admin", content_type = "application/json"),
        (status = 404, description = "Not the meta organization", content_type = "application/json"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "list"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn shared_apps(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(refused) = meta_admin(&org_id, &user_email).await {
        return refused;
    }
    match shared_app::list().await {
        Ok(apps) => Json(apps).into_response(),
        Err(e) => shared_app_failure(e),
    }
}

pub async fn save_shared_app(
    Path((org_id, preset_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<SharedAppInput>, JsonRejection>,
) -> Response {
    let outcome = match (meta_admin(&org_id, &user_email).await, body) {
        (Err(refused), _) => WriteOutcome::Refused(refused),
        (Ok(()), Err(rejection)) => WriteOutcome::BadBody(rejection),
        (Ok(()), Ok(Json(body))) => match shared_app::save(&preset_id, body).await {
            Ok(app) => WriteOutcome::Done(Json(app).into_response()),
            Err(e) => WriteOutcome::SharedApp(e),
        },
    };
    let path = format!("/api/{org_id}/ai/toolsets/shared_apps/{preset_id}");
    let target = serde_json::json!({ "preset_id": preset_id });
    audited_write(
        &org_id,
        &user_email.user_id,
        &preset_id,
        "PUT",
        path,
        target,
        outcome,
    )
    .await
}

pub async fn delete_shared_app(
    Path((org_id, preset_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let outcome = match meta_admin(&org_id, &user_email).await {
        Err(refused) => WriteOutcome::Refused(refused),
        Ok(()) => match shared_app::remove(&preset_id).await {
            Ok(()) => WriteOutcome::Done(Json(SharedAppDeleteResponse {}).into_response()),
            Err(e) => WriteOutcome::SharedApp(e),
        },
    };
    let path = format!("/api/{org_id}/ai/toolsets/shared_apps/{preset_id}");
    let target = serde_json::json!({ "preset_id": preset_id });
    audited_write(
        &org_id,
        &user_email.user_id,
        &preset_id,
        "DELETE",
        path,
        target,
        outcome,
    )
    .await
}

#[utoipa::path(
    put,
    path = "/{org_id}/ai/toolsets/shared_apps_settings",
    context_path = "/api",
    tag = "AI",
    operation_id = "SetAiToolsetSharedAppsSettings",
    summary = "Allow or refuse an org's own OAuth app",
    description = "Meta organization admins and root only; any other org is a 404. With \
                   `allow_org_override` off, saving an integration on its own app for a preset that \
                   can share an app, at its default MCP URL, is refused whether or not the \
                   shared app is configured yet, and so is any later save of such an integration; a \
                   custom MCP URL, and Test, Discover, Connect and refresh of integrations already \
                   saved, are not refused. Only available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name; must be `_meta`"),
    ),
    request_body(content = SharedAppsSettings, content_type = "application/json"),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "The saved setting", content_type = "application/json", body = SharedAppsSettings),
        (status = 403, description = "Not an organization admin", content_type = "application/json"),
        (status = 404, description = "Not the meta organization", content_type = "application/json"),
    ),
    extensions(("x-o2-ratelimit" = json!({"module": "AI", "operation": "update"})), ("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn shared_apps_settings(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<SharedAppsSettings>, JsonRejection>,
) -> Response {
    let mut target = serde_json::json!({});
    let outcome = match (meta_admin(&org_id, &user_email).await, body) {
        (Err(refused), _) => WriteOutcome::Refused(refused),
        (Ok(()), Err(rejection)) => WriteOutcome::BadBody(rejection),
        (Ok(()), Ok(Json(body))) => {
            target["allow_org_override"] = body.allow_org_override.into();
            match shared_app::set_allow_override(body.allow_org_override).await {
                Ok(settings) => WriteOutcome::Done(Json(settings).into_response()),
                Err(e) => WriteOutcome::SharedApp(e),
            }
        }
    };
    let path = format!("/api/{org_id}/ai/toolsets/shared_apps_settings");
    audited_write(
        &org_id,
        &user_email.user_id,
        "",
        "PUT",
        path,
        target,
        outcome,
    )
    .await
}

pub async fn available_shared_apps(Path(_org_id): Path<String>) -> Response {
    match shared_app::available().await {
        Ok(available) => Json(available).into_response(),
        Err(e) => shared_app_failure(e),
    }
}

/// The shared-app admin routes are `_meta`'s alone, for org admins and root.
async fn meta_admin(org_id: &str, user: &UserEmail) -> Result<(), Response> {
    if org_id != config::META_ORG_ID {
        return Err(MetaHttpResponse::not_found("not found"));
    }
    if !capabilities::is_org_admin(org_id, &user.user_id).await {
        return Err(error::permission_denied(
            "Only organization administrators can manage the installation's OAuth apps",
        ));
    }
    Ok(())
}

fn shared_app_failure(error: SharedAppError) -> Response {
    if let SharedAppError::Store(detail) = &error {
        log::error!("[AI_TOOLSETS] shared app store failed: {detail}");
    }
    let (status, code) = shared_app_status(&error);
    DiscoverFailure {
        status,
        code,
        message: error.to_string(),
    }
    .into_response()
}

fn shared_app_status(error: &SharedAppError) -> (StatusCode, &'static str) {
    match error {
        SharedAppError::NotShareable => (StatusCode::NOT_FOUND, "not_found"),
        SharedAppError::Invalid(_) => (StatusCode::BAD_REQUEST, "invalid_request"),
        SharedAppError::Store(_) => (StatusCode::INTERNAL_SERVER_ERROR, "internal_error"),
    }
}

/// How a sign-in step or shared-app write ended: its response and its audit entry's outcome.
enum WriteOutcome {
    Done(Response),
    /// Refused before it ran: not an admin, or a shared-app route outside `_meta`.
    Refused(Response),
    BadBody(JsonRejection),
    OAuth(CodeError),
    SharedApp(SharedAppError),
}

impl WriteOutcome {
    fn code(&self) -> &'static str {
        match self {
            Self::Done(_) => "ok",
            Self::Refused(r) if r.status() == StatusCode::NOT_FOUND => "not_found",
            Self::Refused(_) => "forbidden",
            Self::BadBody(_) => "invalid_body",
            Self::OAuth(e) => oauth_status(e).1,
            Self::SharedApp(e) => shared_app_status(e).1,
        }
    }

    fn into_response(self, org_id: &str, target_id: &str) -> Response {
        match self {
            Self::Done(r) | Self::Refused(r) => r,
            Self::BadBody(rejection) => rejection.into_response(),
            Self::OAuth(e) => oauth_failure(org_id, target_id, e),
            Self::SharedApp(e) => shared_app_failure(e),
        }
    }
}

/// The audit body of a sign-in step or shared-app write: what it acted on and how it ended. A
/// token endpoint's refusal adds its HTTP status and `error` code, never its description; the
/// code, state, verifier, tokens and secrets never reach this function.
fn write_audit_body(mut target: serde_json::Value, outcome: &WriteOutcome) -> String {
    target["outcome"] = outcome.code().into();
    if let WriteOutcome::OAuth(CodeError::Token(TokenError::Refused { status, detail })) = outcome {
        target["vendor_status"] = (*status).into();
        if let Some(code) = vendor_error_code(detail) {
            target["vendor_error"] = code.into();
        }
    }
    target.to_string()
}

/// The token endpoint's `error` (`invalid_grant`): a lowercase word, or nothing.
fn vendor_error_code(detail: &str) -> Option<&str> {
    let code = detail.split(':').next()?.trim();
    (!code.is_empty()
        && code.len() <= 64
        && code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_'))
    .then_some(code)
}

async fn audited_oauth(
    org_id: &str,
    user_id: &str,
    id: &str,
    step: &str,
    outcome: WriteOutcome,
) -> Response {
    let path = format!("/api/{org_id}/ai/toolsets/{id}/oauth/{step}");
    let target = serde_json::json!({ "toolset_id": id });
    audited_write(org_id, user_id, id, "POST", path, target, outcome).await
}

/// The router skips these writes (`audits_itself`), so every outcome is recorded here.
async fn audited_write(
    org_id: &str,
    user_id: &str,
    id: &str,
    method: &str,
    path: String,
    target: serde_json::Value,
    outcome: WriteOutcome,
) -> Response {
    let body = write_audit_body(target, &outcome);
    let response = outcome.into_response(org_id, id);
    audit_entry(org_id, user_id, method, path, response.status(), body).await;
    response
}

/// A toolset on the installation's app must use a shareable preset's own URL; an own app may be
/// turned off by the operator.
async fn admit_app(kind: ToolsetKind, data: Option<&serde_json::Value>) -> Result<(), Response> {
    let (ToolsetKind::Mcp, Some(data)) = (kind, data) else {
        return Ok(());
    };
    shared_app::check_toolset(data)
        .await
        .map_err(|refusal| match refusal {
            ToolsetRefusal::Invalid(why) => MetaHttpResponse::bad_request(why),
            ToolsetRefusal::OverrideDisabled => DiscoverFailure {
                status: StatusCode::BAD_REQUEST,
                code: "override_disabled",
                message: "this installation's operator requires the shared app for this preset"
                    .to_string(),
            }
            .into_response(),
            ToolsetRefusal::Store(detail) => {
                log::error!("[AI_TOOLSETS] shared app check failed: {detail}");
                MetaHttpResponse::internal_error("the shared apps could not be read")
            }
        })
}

// Preset metadata from older forms may hold the template's values, which can be the URL itself.
fn hide_mcp_url(toolset: &mut ToolsetResponse) {
    let Some(data) = toolset.data.as_mut() else {
        return;
    };
    for pointer in ["/url", "/auth/token_url", "/auth/authorize_url"] {
        if let Some(url) = data.pointer_mut(pointer)
            && let Some(raw) = url.as_str()
        {
            *url = serde_json::Value::String(config::utils::str::url_origin(raw));
        }
    }
    if let Some(preset) = data.get_mut("preset").and_then(|p| p.as_object_mut()) {
        preset.remove("params");
    }
}

/// A `PUT` body: the update plus the `updated_at` the editor loaded, when it sends one.
#[derive(Deserialize, ToSchema)]
pub struct ToolsetUpdateBody {
    #[serde(flatten)]
    pub update: ToolsetUpdateRequest,
    /// The `updated_at` the edit started from; a different stored value refuses the update with
    /// 409. Absent, the update applies over whatever is stored.
    #[serde(default)]
    pub base_updated_at: Option<i64>,
}

fn is_stale_edit(base_updated_at: Option<i64>, stored_updated_at: i64) -> bool {
    base_updated_at.is_some_and(|base| base != stored_updated_at)
}

fn name_taken(name: &str) -> String {
    format!("an integration named '{name}' already exists")
}

fn name_clash(existing: &str, name: &str) -> String {
    format!(
        "integration '{existing}' already has the name '{name}' once normalized; a second one would \
         disable both"
    )
}

/// Merges and writes an update against the primary's current row, re-reading when another update
/// lands first; a rename also returns the name it replaced.
async fn write_update(
    org_id: &str,
    id: &str,
    user_id: &str,
    body: ToolsetUpdateRequest,
    base_updated_at: Option<i64>,
) -> Result<(OrgToolset, Option<String>), Response> {
    const ATTEMPTS: usize = 3;
    let primary = infra::db::get_orm_client_rw().await;
    for _ in 0..ATTEMPTS {
        let existing = match infra::table::org_ai_toolsets::get_with(primary, org_id, id).await {
            Ok(Some(t)) => t,
            Ok(None) => {
                return Err(MetaHttpResponse::not_found(format!(
                    "integration '{id}' not found"
                )));
            }
            Err(e) => return Err(MetaHttpResponse::internal_error(e)),
        };
        if is_stale_edit(base_updated_at, existing.updated_at) {
            return Err(MetaHttpResponse::conflict(STALE_EDIT));
        }
        let rename = body.name.as_deref().filter(|name| *name != existing.name);
        if let Some(name) = rename {
            rename_refused(primary, &existing, name).await?;
        }
        let update = updated_data(&existing.kind, existing.data.as_deref(), body.data.clone())
            .map_err(|e| update_refused(org_id, id, e))?;
        if let Ok(kind) = existing.kind.parse::<ToolsetKind>() {
            let parsed = update
                .data
                .as_deref()
                .and_then(|d| serde_json::from_str(d).ok());
            admit_url(kind, parsed.as_ref()).await?;
            admit_app(kind, parsed.as_ref()).await?;
        }
        if !(update.kept.is_empty() && update.replaced.is_empty()) {
            log::info!(
                "[org_id:{org_id}] toolset {id} secrets kept={:?} replaced={:?}",
                update.kept,
                update.replaced
            );
        }
        let data = update.data;
        let read_updated_at = existing.updated_at;
        let previous_name = rename.map(|_| existing.name.clone());
        let updated = OrgToolset {
            name: rename.map_or(existing.name, str::to_string),
            description: body.description.clone().or(existing.description),
            data,
            updated_at: now_micros().max(read_updated_at + 1),
            region_only: body.region_only.unwrap_or(existing.region_only),
            origin_region: None,
            ..existing
        };
        if let Some(name) = rename {
            let checked = validate_saved(
                primary,
                &updated.org,
                user_id,
                &updated.id,
                &updated.kind,
                updated.data.as_deref(),
            );
            if let Err(e) = checked.await {
                return Err(secret_refused(e));
            }
            let clash = |names: &[String]| normalized_clash(names, name).map(str::to_string);
            match ::db::ai_memory::rename_toolset(&updated, read_updated_at, clash, agent_names)
                .await
            {
                Ok(ToolsetRename::Renamed { .. }) => return Ok((updated, previous_name)),
                Ok(ToolsetRename::Stale) => continue,
                Ok(ToolsetRename::Clash(existing)) => {
                    return Err(MetaHttpResponse::conflict(name_clash(&existing, name)));
                }
                Ok(ToolsetRename::MemoryTaken) => {
                    return Err(MetaHttpResponse::conflict(format!(
                        "a memory is already kept under the name '{name}'; delete it or choose \
                         another name"
                    )));
                }
                Err(infra::errors::Error::DbError(infra::errors::DbError::UniqueViolation)) => {
                    return Err(MetaHttpResponse::conflict(name_taken(name)));
                }
                Err(e) => return Err(MetaHttpResponse::internal_error(e)),
            }
        }
        match write_checked(user_id, org_id, id, read_updated_at, &updated).await {
            Ok(Some(Some((saved, dropped)))) => {
                // As Disconnect does: the old connection's health says nothing of a toolset
                // nobody has connected.
                if dropped
                    && let Err(e) = infra::table::org_ai_toolsets::clear_health(org_id, id).await
                {
                    log::warn!("[org_id:{org_id}] toolset {id} health not cleared: {e}");
                }
                return Ok((saved, None));
            }
            Ok(Some(None)) => continue,
            Ok(None) => {
                return Err(MetaHttpResponse::not_found(format!(
                    "integration '{id}' not found"
                )));
            }
            Err(SaveError::Secret(e)) => return Err(secret_refused(e)),
            Err(SaveError::Db(e)) => return Err(MetaHttpResponse::internal_error(e)),
        }
    }
    Err(MetaHttpResponse::conflict(format!(
        "integration '{id}' kept changing while it was being updated; reload it and retry"
    )))
}

/// `data` with the locked row's server-owned connection fields when it is the same connection, and
/// whether the update dropped a connection the locked row held.
fn with_locked_connection(locked: &OrgToolset, data: Option<String>) -> (Option<String>, bool) {
    let Some(raw) = data else {
        return (None, false);
    };
    let Ok(mut next) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return (Some(raw), false);
    };
    let locked = locked
        .data
        .as_deref()
        .and_then(|d| serde_json::from_str::<serde_json::Value>(d).ok());
    let dropped = oauth_code::keep_locked_auth(locked.as_ref(), &mut next);
    (Some(next.to_string()), dropped)
}

/// Inserts a new toolset after its secret refs pass the save-time check in the same transaction.
async fn insert_checked(
    user_id: &str,
    entry: OrgToolset,
    clash: impl FnMut(&[String]) -> Option<String>,
) -> Result<Option<String>, SaveError> {
    let sealed = infra::table::org_ai_toolsets::seal(&entry).await?;
    let txn = infra::db::get_orm_client_rw().await.begin().await?;
    let (org, id) = (entry.org.clone(), entry.id.clone());
    let checked = validate_saved(&txn, &org, user_id, &id, &entry.kind, entry.data.as_deref());
    if let Err(e) = checked.await {
        txn.rollback().await?;
        return Err(SaveError::Secret(e));
    }
    let clashed = infra::table::org_ai_toolsets::add_checked_in(&txn, entry, sealed, clash).await?;
    if clashed.is_some() {
        txn.rollback().await?;
    } else {
        txn.commit().await?;
    }
    Ok(clashed)
}

/// Writes under the row lock if `read_updated_at` still holds and the secret refs pass; `None`
/// when the row is gone. The flag says the edit dropped a connection the locked row held.
async fn write_checked(
    user_id: &str,
    org: &str,
    id: &str,
    read_updated_at: i64,
    entry: &OrgToolset,
) -> Result<Option<Option<(OrgToolset, bool)>>, SaveError> {
    let dek = infra::table::cipher::get_dek(org).await?;
    let txn = infra::db::get_orm_client_rw().await.begin().await?;
    let checked = validate_saved(&txn, org, user_id, id, &entry.kind, entry.data.as_deref());
    if let Err(e) = checked.await {
        txn.rollback().await?;
        return Err(SaveError::Secret(e));
    }
    // Under the row lock, so a token renewal between the read and this write is not lost.
    let edited = infra::table::org_ai_toolsets::edit_locked_in(&txn, &dek, org, id, |locked| {
        if locked.updated_at != read_updated_at {
            return Edit::Keep(None);
        }
        let (data, dropped) = with_locked_connection(locked, entry.data.clone());
        let next = OrgToolset {
            data,
            ..entry.clone()
        };
        Edit::Write(Box::new(next.clone()), Some((next, dropped)))
    })
    .await;
    match edited? {
        Some((saved, true)) => {
            txn.commit().await?;
            Ok(Some(saved))
        }
        Some((saved, false)) => {
            txn.rollback().await?;
            Ok(Some(saved))
        }
        None => {
            txn.rollback().await?;
            Ok(None)
        }
    }
}

/// A refused secret ref: no use right or no store is 403, a failed read 502, every other code 400.
fn secret_refused(error: SecretError) -> Response {
    let status = secret_status(error);
    let code = if status == StatusCode::FORBIDDEN {
        AiErrorCode::PermissionDenied
    } else {
        AiErrorCode::InvalidRequest
    };
    AiErrorEnvelope::new(code, secret_message(error))
        .status(status)
        .with("secret_error", error.as_str())
        .into_response()
}

pub(crate) fn secret_status(error: SecretError) -> StatusCode {
    match error {
        SecretError::UseDenied | SecretError::StoreDisabled => StatusCode::FORBIDDEN,
        SecretError::FetchFailedDenied
        | SecretError::FetchFailedMissing
        | SecretError::FetchFailedThrottled
        | SecretError::FetchFailedUnavailable
        | SecretError::FetchFailedInvalid => StatusCode::BAD_GATEWAY,
        _ => StatusCode::BAD_REQUEST,
    }
}

fn secret_message(error: SecretError) -> String {
    format!("a {{{{secrets.NAME}}}} reference can't be used here ({error})")
}

/// Sets each toolset's agent name, and flags the ones an older toolset's name pushed to a
/// numbered one.
async fn flag_renames(org_id: &str, toolsets: &mut [ToolsetResponse]) {
    match infra::table::org_ai_toolsets::list_names(org_id).await {
        Ok(rows) => mark_renames(&rows, toolsets),
        Err(e) => log::warn!("failed to list toolset names for org={org_id}: {e}"),
    }
}

/// Refuses a rename with 400 unless the name is valid and the toolset has a numbered agent name.
async fn rename_refused(
    primary: &impl sea_orm::ConnectionTrait,
    existing: &OrgToolset,
    name: &str,
) -> Result<(), Response> {
    validate_name(name).map_err(MetaHttpResponse::bad_request)?;
    let rows = infra::table::org_ai_toolsets::list_names_with(primary, &existing.org)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    if !rename_needed(&rows, &agent_names(&rows)).contains(&existing.id) {
        return Err(MetaHttpResponse::bad_request(
            "only an integration whose name collides with another can be renamed",
        ));
    }
    Ok(())
}

/// Another raw name that normalizes to `name`; the row named `name` itself is the unique index's
/// job.
fn normalized_clash<'a>(org_names: &'a [String], name: &str) -> Option<&'a str> {
    org_names
        .iter()
        .map(String::as_str)
        .find(|existing| *existing != name && normalize_tool_name(existing) == name)
}

fn mark_renames(rows: &[OrgToolset], toolsets: &mut [ToolsetResponse]) {
    let names = agent_names(rows);
    let renamed = rename_needed(rows, &names);
    for toolset in toolsets {
        toolset.rename_needed = renamed.contains(&toolset.id);
        toolset.agent_name = names
            .get(&toolset.id)
            .cloned()
            .unwrap_or_else(|| normalize_tool_name(&toolset.name));
    }
}

/// The `data` a `PUT` stores: the request's `data` merged over the stored one, then validated.
fn updated_data(
    kind: &str,
    stored: Option<&str>,
    incoming: Option<serde_json::Value>,
) -> Result<UpdatedData, UpdateRefusal> {
    let kind = kind.parse::<ToolsetKind>()?;
    let raw = stored;
    let stored = raw.and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok());
    let Some(incoming) = incoming else {
        let data = stored
            .map(|data| without_dropped_keys(kind, data).to_string())
            .or_else(|| raw.map(str::to_string));
        return Ok(UpdatedData {
            data,
            kept: Vec::new(),
            replaced: Vec::new(),
        });
    };
    let sends_write_headers = incoming.get("write_headers").is_some();
    let mut merge = merge_update_data(kind, stored.as_ref(), incoming)?;
    if kind == ToolsetKind::Mcp {
        // The merge copies stored keys the body left out; left-out write headers are judged below.
        if !sends_write_headers && let Some(fields) = merge.data.as_object_mut() {
            fields.remove("write_headers");
        }
        // Stored write headers stay for `***` or when left out, never for a changed destination.
        keep_stored_write_headers(raw, &mut merge.data)?;
    }
    let merged = Some(merge.data);
    validate_update(kind, stored.as_ref(), &merged)?;
    Ok(UpdatedData {
        data: merged.map(|v| v.to_string()),
        kept: merge.kept,
        replaced: merge.replaced,
    })
}

/// Why a `PUT` stores nothing; `fields` names what changed under a kept secret, when that is why.
#[derive(Debug)]
struct UpdateRefusal {
    message: String,
    fields: Vec<&'static str>,
}

impl From<String> for UpdateRefusal {
    fn from(message: String) -> Self {
        let fields = if message.contains("gains or loses an entry") {
            vec!["headers"]
        } else if message.starts_with(REENTER_FOR_NEW_URL) {
            vec!["url"]
        } else if message.starts_with(REENTER_FOR_NEW_APP) {
            vec!["auth"]
        } else {
            Vec::new()
        };
        Self { message, fields }
    }
}

impl From<DestinationChanged> for UpdateRefusal {
    fn from(changed: DestinationChanged) -> Self {
        Self {
            message: changed.to_string(),
            fields: changed.fields,
        }
    }
}

/// A refused merge; a kept secret that would follow a changed URL or header is the typed 400.
fn update_refused(org_id: &str, id: &str, refusal: impl Into<UpdateRefusal>) -> Response {
    let UpdateRefusal { message, fields } = refusal.into();
    if fields.is_empty() {
        return MetaHttpResponse::bad_request(message);
    }
    log::warn!(
        "[org_id:{org_id}] toolset {id} update refused: secrets kept while {fields:?} changed"
    );
    AiErrorEnvelope::new(AiErrorCode::InvalidRequest, message)
        .legacy_code("destination_changed")
        .with("fields", fields)
        .into_response()
}

async fn run_discovery(
    org_id: &str,
    user_id: &str,
    body: DiscoverRequest,
) -> Result<Vec<DiscoveredTool>, DiscoverFailure> {
    let stored = match body.id.as_deref() {
        Some(id) => {
            let primary = infra::db::get_orm_client_rw().await;
            match infra::table::org_ai_toolsets::get_with(primary, org_id, id).await {
                Ok(row) => row,
                Err(e) => {
                    log::error!("[AI] toolset discovery: reading toolset {id} failed: {e}");
                    return Err(DiscoverFailure {
                        status: StatusCode::INTERNAL_SERVER_ERROR,
                        code: "internal_error",
                        message: "the integration could not be read".to_string(),
                    });
                }
            }
        }
        None => None,
    };
    let object_id = body.id.clone().unwrap_or_default();
    let (mut entry, mut auth) = discover_entry(stored.as_ref(), body)?;
    // The form's text was never saved, so it passes the save-time check before it is resolved.
    validate_unsaved(
        org_id,
        user_id,
        &object_id,
        &entry.url,
        &entry.headers,
        &auth,
    )
    .await
    .map_err(DiscoverFailure::secret)?;
    let redactor = resolve_turn(
        org_id,
        &object_id,
        &entry.url,
        &mut entry.headers,
        &mut auth,
    )
    .await
    .map_err(DiscoverFailure::secret)?;
    let sent = authorize_discovery(&mut entry, &auth, stored.as_ref(), &redactor).await?;
    let client = get_agent_client().ok_or_else(|| {
        DiscoverFailure::from(DiscoverError::Unavailable(
            "the agent client is not initialized".to_string(),
        ))
    })?;
    let (Some(sent), McpAuth::OauthAuthorizationCode(code), Some(row)) =
        (sent, &auth, stored.as_ref())
    else {
        return client
            .discover_toolset(org_id, &entry)
            .await
            .map_err(|e| DiscoverFailure::from(redacted_discover_error(e, &redactor)));
    };
    let (client, url, redactor) = (&client, &entry.url, &redactor);
    let discover = |token: AccessToken| {
        let mut entry = entry.clone();
        entry.authorize(&token);
        async move {
            client
                .discover_toolset(org_id, &entry)
                .await
                .map_err(|e| DiscoverFailure::from(redacted_discover_error(e, redactor)))
        }
    };
    let renew = |sent: AccessToken| async move {
        mark_refused(org_id, &row.id, &sent).await;
        oauth_code::discover_token(row, code, url, TEST_TIMEOUT)
            .await
            .map_err(|e| DiscoverFailure::from(e).redacted(redactor))
    };
    once_more_after_401(sent, discover, refused_token, renew).await
}

/// The AI service scrubs plain values; `redactor` also hides their encoded forms.
fn redacted_discover_error(error: DiscoverError, redactor: &Redactor) -> DiscoverError {
    match error {
        DiscoverError::Refused { code, message } => DiscoverError::Refused {
            code,
            message: redactor.redact(&message),
        },
        DiscoverError::Unavailable(detail) => DiscoverError::Unavailable(redactor.redact(&detail)),
        other => other,
    }
}

/// Gives the discovery request the credential the saved toolset would use; `Some` is a sign-in
/// token.
async fn authorize_discovery(
    entry: &mut McpEntry,
    auth: &McpAuth,
    stored: Option<&OrgToolset>,
    redactor: &Redactor,
) -> Result<Option<AccessToken>, DiscoverFailure> {
    match (auth, stored) {
        (McpAuth::OauthClientCredentials(oauth_client), _) => {
            // Past the cache: this is the form's connection test.
            let token = tokens().fresh(oauth_client).await;
            entry.authorize(&token.map_err(|e| DiscoverFailure::from(e).redacted(redactor))?);
        }
        (McpAuth::OauthAuthorizationCode(code), Some(row)) => {
            let token = oauth_code::discover_token(row, code, &entry.url, TEST_TIMEOUT).await?;
            entry.authorize(&token);
            return Ok(Some(token));
        }
        (McpAuth::OauthAuthorizationCode(_), None) => {
            return Err(DiscoverFailure::refused(
                "Save the integration and connect it before listing its tools",
            ));
        }
        (McpAuth::Headers, _) => {}
    }
    Ok(None)
}

/// o2-ai's discovery failure for an MCP server that answered 401.
fn refused_token(failure: &DiscoverFailure) -> bool {
    failure.code == "discovery_failed" && oauth_code::says_401(&failure.message)
}

/// On a 401, `renew` gives the token for one more `call`, whose answer stands.
/// Plain closures: async ones leave a handler's future unprovably `Send`.
async fn once_more_after_401<K: Clone, T, E, Call, Renewed>(
    token: K,
    call: impl Fn(K) -> Call,
    is_401: impl Fn(&E) -> bool,
    renew: impl FnOnce(K) -> Renewed,
) -> Result<T, E>
where
    Call: Future<Output = Result<T, E>>,
    Renewed: Future<Output = Result<K, E>>,
{
    match call(token.clone()).await {
        Err(error) if is_401(&error) => {
            let token = renew(token).await?;
            call(token).await
        }
        answer => answer,
    }
}

/// The sign-in token `sent` got a 401, so the next request for one renews it.
async fn mark_refused(org_id: &str, id: &str, sent: &AccessToken) {
    if let Err(e) = oauth_code::token_rejected(org_id, id, sent).await {
        log::warn!("[org_id:{org_id}] toolset {id}: refused token not marked: {e}");
    }
}

/// The config to list: the body's own, or the saved row with `overrides` merged as a `PUT` would.
fn discover_entry(
    stored: Option<&OrgToolset>,
    body: DiscoverRequest,
) -> Result<(McpEntry, McpAuth), DiscoverFailure> {
    let name = match stored {
        Some(row) => Some(row.name.as_str()),
        None => body.name.as_deref(),
    }
    .map(normalize_tool_name)
    .unwrap_or_default();
    let data = match (body.id.as_deref(), stored) {
        (Some(id), None) => {
            return Err(DiscoverFailure::not_found(format!(
                "integration '{id}' not found"
            )));
        }
        (Some(id), Some(row)) => {
            if row.kind.parse::<ToolsetKind>() != Ok(ToolsetKind::Mcp) {
                return Err(DiscoverFailure::not_found(format!(
                    "integration '{id}' is not an MCP integration"
                )));
            }
            let saved = row
                .data
                .as_deref()
                .and_then(|d| serde_json::from_str::<serde_json::Value>(d).ok());
            let overrides = body
                .overrides
                .unwrap_or_else(|| serde_json::Value::Object(Default::default()));
            merge_update_data(ToolsetKind::Mcp, saved.as_ref(), overrides)
                .map_err(DiscoverFailure::refused)?
                .data
        }
        (None, _) => {
            let mut data = serde_json::Map::new();
            data.insert("url".into(), body.url.unwrap_or_default().into());
            for (key, value) in [
                ("headers", body.headers),
                ("auth", body.auth),
                ("timeout_seconds", body.timeout_seconds),
            ] {
                if let Some(value) = value {
                    data.insert(key.into(), value);
                }
            }
            let data = serde_json::Value::Object(data);
            // With no saved row a `***` would be sent to the server as the header's value.
            merge_update_data(ToolsetKind::Mcp, None, data)
                .map_err(DiscoverFailure::refused)?
                .data
        }
    };
    validate_data(ToolsetKind::Mcp, &Some(data.clone())).map_err(DiscoverFailure::refused)?;
    let mcp: McpData = serde_json::from_value(data)
        .map_err(|e| DiscoverFailure::refused(format!("invalid mcp data: {e}")))?;
    // A `Host` header would send a credential kept for the checked URL to another virtual host.
    if mcp
        .headers
        .keys()
        .any(|k| k.trim().eq_ignore_ascii_case("host"))
    {
        return Err(DiscoverFailure::refused(
            "a `Host` header is not allowed; the URL decides which host is called",
        ));
    }
    let entry = McpEntry {
        name,
        url: mcp.url,
        headers: mcp.headers,
        timeout_seconds: mcp.timeout_seconds,
        ..Default::default()
    };
    Ok((entry, mcp.auth))
}

/// What the audit entry names: the saved toolset, else the URL's origin, never a header.
fn discover_target(body: &DiscoverRequest) -> serde_json::Value {
    match (&body.id, &body.url) {
        (Some(id), _) => serde_json::json!({"toolset_id": id}),
        (None, Some(url)) => {
            serde_json::json!({"url_origin": config::utils::str::url_origin(url)})
        }
        (None, None) => serde_json::json!({}),
    }
}

fn discover_audit_body(
    target: &serde_json::Value,
    outcome: &str,
    tool_count: Option<usize>,
) -> String {
    let mut body = target.clone();
    body["outcome"] = outcome.into();
    if let Some(count) = tool_count {
        body["tools"] = count.into();
    }
    body.to_string()
}

/// The generic middleware skips `_discover`, whose body carries header values; this entry has none.
async fn audit_discovery(
    org_id: &str,
    user_id: &str,
    target: &serde_json::Value,
    status: StatusCode,
    outcome: &str,
    tool_count: Option<usize>,
) {
    audit_entry(
        org_id,
        user_id,
        "POST",
        format!("/api/{org_id}/ai/toolsets/_discover"),
        status,
        discover_audit_body(target, outcome, tool_count),
    )
    .await;
}

async fn audit_entry(
    org_id: &str,
    user_id: &str,
    method: &str,
    path: String,
    status: StatusCode,
    body: String,
) {
    if !get_o2_config().common.audit_enabled {
        return;
    }
    audit::audit(AuditMessage {
        login_ip: None,
        user_agent: None,
        user_email: user_id.to_string(),
        org_id: org_id.to_string(),
        _timestamp: now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: method.to_string(),
            http_path: path,
            http_query_params: String::new(),
            http_body: body,
            http_response_code: status.as_u16(),
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        mobile: None,
        fleet_id: None,
        target: None,
        v2: Default::default(),
    })
    .await;
}

/// An MCP toolset's URL passes the SSRF policy Test uses, since o2-ai connects to it on every turn.
async fn admit_url(kind: ToolsetKind, data: Option<&serde_json::Value>) -> Result<(), Response> {
    let url = match (kind, data.and_then(|d| d.get("url")?.as_str())) {
        (ToolsetKind::Mcp, Some(url)) => url,
        _ => return Ok(()),
    };
    SsrfGuard::validate_destination_url_with_config_async(url)
        .await
        .map_err(|e| {
            log::info!("[toolset] URL refused: {e}");
            error::invalid_request(refusal_sentence(&e))
        })?;
    let Some(token_url) = data.and_then(|d| d.pointer("/auth/token_url")?.as_str()) else {
        return Ok(());
    };
    admit_oauth_url(token_url).await.map_err(|e| {
        log::info!("[toolset] token URL refused: {e}");
        error::invalid_request(if refusal_sentence(&e) == URL_UNRESOLVED {
            TOKEN_URL_UNRESOLVED
        } else {
            TOKEN_URL_REFUSED
        })
    })
}

/// The fixed sentence for a guard refusal: a host that does not resolve is not a private address.
fn refusal_sentence(guard_error: &str) -> &'static str {
    if guard_error.starts_with("Failed to resolve host")
        || guard_error.ends_with("resolved to no addresses")
    {
        URL_UNRESOLVED
    } else {
        URL_REFUSED
    }
}

/// Stores one call's outcome unless the same state was written moments ago.
fn record_use(org_id: &str, id: &str, ok: bool) {
    let key = (org_id.to_string(), id.to_string());
    let now = Instant::now();
    {
        let mut last = LAST_HEALTH.lock().unwrap();
        if let Some((state, at)) = last.get(&key)
            && *state == ok
            && now.saturating_duration_since(*at) < HEALTH_WRITE_INTERVAL
        {
            return;
        }
        last.retain(|_, (_, at)| now.saturating_duration_since(*at) < HEALTH_WRITE_INTERVAL);
        last.insert(key, (ok, now));
    }
    let (org_id, id) = (org_id.to_string(), id.to_string());
    tokio::spawn(async move {
        let outcome = if ok {
            HealthOutcome::Ok
        } else {
            HealthOutcome::Failing(CALL_FAILED)
        };
        if let Err(e) =
            infra::table::org_ai_toolsets::record_health(&org_id, &id, outcome, now_micros()).await
        {
            log::warn!("[org_id:{org_id}] toolset {id} health not stored: {e}");
        }
    });
}

/// `None` when the toolset answers; never carries the server's own text.
async fn check_toolset(toolset: &OrgToolset) -> Option<ToolsetTestError> {
    let invalid = || Some(ToolsetTestError::new("invalid_config", TEST_INVALID));
    let Ok(kind) = toolset.kind.parse::<ToolsetKind>() else {
        return invalid();
    };
    let data = toolset
        .data
        .as_deref()
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok());
    if validate_data(kind, &data).is_err() {
        return invalid();
    }
    match kind {
        ToolsetKind::Mcp => match data.and_then(|d| serde_json::from_value::<McpData>(d).ok()) {
            Some(mcp) => test_mcp(toolset, mcp).await.err(),
            None => invalid(),
        },
        ToolsetKind::Skill | ToolsetKind::Generic => None,
    }
}

/// The toolset's secret refs resolved as a turn resolves them, then its OAuth token; lists the
/// tools, and a sign-in token the server answers 401 to is renewed and tried once more.
async fn test_mcp(toolset: &OrgToolset, mut mcp: McpData) -> Result<(), ToolsetTestError> {
    let resolved = resolve_turn(
        &toolset.org,
        &toolset.id,
        &mcp.url,
        &mut mcp.headers,
        &mut mcp.auth,
    )
    .await;
    if let Err(e) = resolved {
        log::info!("[toolset test] secret not resolved: {e}");
        return Err(ToolsetTestError::new(
            "secret_failed",
            &format!("{TEST_SECRET} ({e})"),
        ));
    }
    let Some(sent) = authorize_test(toolset, &mut mcp).await? else {
        return Ok(list_mcp_tools(&mcp).await?);
    };
    let list = |token: AccessToken| {
        let mut mcp = mcp.clone();
        with_bearer(&mut mcp, &token);
        async move { list_mcp_tools(&mcp).await }
    };
    let renew = |sent: AccessToken| async move {
        mark_refused(&toolset.org, &toolset.id, &sent).await;
        oauth_code::row_token(toolset, TEST_TIMEOUT)
            .await
            .map_err(|e| TestFailure::Other(token_test_error(e)))
    };
    let unauthorized = |failure: &TestFailure| *failure == TestFailure::Unauthorized;
    Ok(once_more_after_401(sent, list, unauthorized, renew).await?)
}

/// An OAuth toolset is tested with the token a turn would send; a refused token fails the test.
/// `Some` is a sign-in token.
async fn authorize_test(
    toolset: &OrgToolset,
    mcp: &mut McpData,
) -> Result<Option<AccessToken>, ToolsetTestError> {
    let client = match &mcp.auth {
        McpAuth::Headers => return Ok(None),
        McpAuth::OauthClientCredentials(client) => client,
        McpAuth::OauthAuthorizationCode(_) => {
            let token = oauth_code::row_token(toolset, TEST_TIMEOUT)
                .await
                .map_err(token_test_error)?;
            with_bearer(mcp, &token);
            return Ok(Some(token));
        }
    };
    let token = tokens()
        .token(&toolset.org, &toolset.id, client, TEST_TIMEOUT)
        .await
        .map_err(|e| {
            log::info!("[toolset test] token request failed: {}", e.reason());
            ToolsetTestError::new("failed", TEST_FAILED)
        })?;
    with_bearer(mcp, &token);
    Ok(None)
}

fn with_bearer(mcp: &mut McpData, token: &AccessToken) {
    mcp.headers
        .retain(|name, _| !name.trim().eq_ignore_ascii_case("authorization"));
    mcp.headers
        .insert("Authorization".to_string(), token.bearer());
}

/// Test error codes for a state the background refresh records itself.
const REFRESH_OWNED: [&str; 2] = ["refreshing", "refresh_failed"];

/// A Test's result for an authorization-code token it did not get.
fn token_test_error(e: CodeError) -> ToolsetTestError {
    log::info!("[toolset test] token not available: {}", e.reason());
    match e {
        CodeError::ReconnectRequired => ToolsetTestError::new("reconnect_required", e.reason()),
        CodeError::NotConnected => ToolsetTestError::new("not_connected", e.reason()),
        CodeError::Renewing | CodeError::BackingOff => {
            ToolsetTestError::new("refreshing", e.reason())
        }
        CodeError::RefreshFailed => ToolsetTestError::new("refresh_failed", e.reason()),
        _ => ToolsetTestError::new("failed", TEST_FAILED),
    }
}

/// Whether a Test stores its result: a toolset nobody connected is not failing, as on a turn,
/// and a running, retrying or failed refresh records its own state, not the Test that waited.
fn records_health(error: Option<&ToolsetTestError>) -> bool {
    error.is_none_or(|e| e.code != "not_connected" && !REFRESH_OWNED.contains(&e.code.as_str()))
}

/// [`list_tools_with`] after the SSRF policy admits the URL; private addresses need the allowlist.
async fn list_mcp_tools(mcp: &McpData) -> Result<(), TestFailure> {
    let failed = || TestFailure::Other(ToolsetTestError::new("failed", TEST_FAILED));
    if let Err(e) = SsrfGuard::validate_destination_url_with_config_async(&mcp.url).await {
        log::info!("[toolset test] URL refused: {e}");
        return Err(failed());
    }
    // Direct, never through an env proxy, so the connect-time check sees the real address.
    let builder = reqwest::Client::builder().timeout(TEST_TIMEOUT).no_proxy();
    let client = ssrf_guard::build_safe_destination_client(builder).map_err(|e| {
        log::warn!("[toolset test] client not built: {e}");
        failed()
    })?;
    list_tools_with(&client, mcp).await
}

/// `initialize` then `tools/list` on the toolset's URL with its stored headers.
async fn list_tools_with(client: &reqwest::Client, mcp: &McpData) -> Result<(), TestFailure> {
    let initialize = serde_json::json!({
        "jsonrpc": "2.0", "id": 1, "method": "initialize",
        "params": {
            "protocolVersion": openobserve_mcp::MCP_PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "openobserve-toolset-test", "version": config::VERSION}
        }
    });
    let session = mcp_call(client, mcp, None, &initialize).await?;
    let list = serde_json::json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"});
    mcp_call(client, mcp, session.as_deref(), &list).await?;
    Ok(())
}

/// One JSON-RPC call; `Ok` carries the session id the server issued, if any.
async fn mcp_call(
    client: &reqwest::Client,
    mcp: &McpData,
    session: Option<&str>,
    request: &serde_json::Value,
) -> Result<Option<String>, TestFailure> {
    let mut builder = client
        .post(&mcp.url)
        .header(
            reqwest::header::ACCEPT,
            "application/json, text/event-stream",
        )
        .json(request);
    for (name, value) in &mcp.headers {
        builder = builder.header(name.as_str(), value.as_str());
    }
    if let Some(session) = session {
        builder = builder.header("mcp-session-id", session);
    }
    let failed = || TestFailure::Other(ToolsetTestError::new("failed", TEST_FAILED));
    let response = builder.send().await.map_err(|e| {
        log::info!("[toolset test] MCP request failed: {e}");
        failed()
    })?;
    let status = response.status();
    let session = response
        .headers()
        .get("mcp-session-id")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = response.text().await.unwrap_or_default();
    if !status.is_success() || !has_jsonrpc_result(&body) {
        log::info!("[toolset test] MCP server answered {status}");
        return Err(if status == reqwest::StatusCode::UNAUTHORIZED {
            TestFailure::Unauthorized
        } else {
            failed()
        });
    }
    Ok(session)
}

/// A JSON or SSE answer holding a JSON-RPC `result`.
fn has_jsonrpc_result(body: &str) -> bool {
    let has = |text: &str| {
        serde_json::from_str::<serde_json::Value>(text)
            .is_ok_and(|v| v.get("result").is_some() && v.get("error").is_none())
    };
    has(body.trim())
        || body
            .lines()
            .filter_map(|line| line.strip_prefix("data:"))
            .any(|data| has(data.trim()))
}

fn presets() -> Response {
    Json(config::prebuilt_ai_toolsets::prebuilt_ai_toolsets()).into_response()
}

fn manage_refused() -> Response {
    error::permission_denied("Only organization administrators can manage integrations")
}

/// `_discover` has no route check: a saved toolset needs Update on it, an unsaved config needs
/// Create; without RBAC, only org admins and root.
fn may_discover(
    rbac_on: bool,
    is_org_admin: bool,
    names_saved: bool,
    holds_put_on_id: bool,
    holds_post: bool,
) -> bool {
    match (rbac_on, names_saved) {
        (false, _) => is_org_admin,
        (true, true) => holds_put_on_id,
        (true, false) => holds_post,
    }
}

/// The list endpoint's `permission` as the verb a toolset grant must carry; `None` is invalid.
fn list_permission(permission: Option<&str>) -> Option<&'static str> {
    match permission {
        None | Some("list") => Some("LIST"),
        Some("update") => Some("PUT"),
        Some("delete") => Some("DELETE"),
        Some(_) => None,
    }
}

/// Holding List on no toolset refuses the page, unless Create keeps the empty list reachable;
/// the update and delete lists are only filters, so an empty one is an answer.
fn list_refused(permission: &str, permitted: Option<&[String]>, can_create: bool) -> bool {
    permission == "LIST" && !can_create && permitted.is_some_and(<[String]>::is_empty)
}

/// The first `limit` of `toolsets` that `permitted` lets the caller see; `None` permits every one.
fn permitted_page(
    org_id: &str,
    toolsets: Vec<OrgToolset>,
    permitted: Option<&[String]>,
    limit: Option<u64>,
) -> Vec<OrgToolset> {
    let limit = limit.map_or(usize::MAX, |l| usize::try_from(l).unwrap_or(usize::MAX));
    toolsets
        .into_iter()
        .filter(|t| is_ofga_object_visible(org_id, TOOLSET_OBJECT_TYPE, &t.id, permitted))
        .take(limit)
        .collect()
}

/// Whether the caller holds `verb` on the org-wide toolsets object: POST creates, PUT edits all.
async fn may_on_every_toolset(
    org_id: &str,
    user_id: &str,
    verb: &str,
) -> Result<bool, AuthzUnavailable> {
    try_check_permissions(
        org_id,
        org_id,
        user_id,
        "ai_toolsets",
        verb,
        None,
        true,
        false,
        false,
    )
    .await
}

/// The 403 unless [`may_discover`] admits the caller; each grant is read only when it decides.
async fn discover_refused(org_id: &str, user_id: &str, id: Option<&str>) -> Option<Response> {
    let rbac = rbac_on();
    let is_admin = !rbac && capabilities::is_org_admin(org_id, user_id).await;
    let holds_put = match id {
        // Self-parent: an org-wide Update grant counts for each toolset.
        Some(id) if rbac => {
            match try_check_permissions(
                id,
                org_id,
                user_id,
                "ai_toolsets",
                "PUT",
                None,
                false,
                false,
                true,
            )
            .await
            {
                Ok(holds) => holds,
                Err(err) => return Some(unavailable_response(SITE_PERMISSION_CHECK, err)),
            }
        }
        _ => false,
    };
    let holds_post = if rbac && id.is_none() {
        match may_on_every_toolset(org_id, user_id, "POST").await {
            Ok(holds) => holds,
            Err(err) => return Some(unavailable_response(SITE_PERMISSION_CHECK, err)),
        }
    } else {
        false
    };
    if may_discover(rbac, is_admin, id.is_some(), holds_put, holds_post) {
        return None;
    }
    if !rbac {
        return Some(manage_refused());
    }
    Some(error::permission_denied(
        "Listing a saved integration's tools needs Update on it; a new one's needs Create",
    ))
}

/// An MCP URL can carry its key in the userinfo, path or query; only toolset writers see it whole.
async fn hide_mcp_urls(
    org_id: &str,
    user_id: &str,
    toolsets: &mut [ToolsetResponse],
    updates_every_toolset: bool,
) -> Result<(), AuthzUnavailable> {
    if updates_every_toolset || !toolsets.iter().any(|t| t.kind == ToolsetKind::Mcp) {
        return Ok(());
    }
    let mcp: Vec<&mut ToolsetResponse> = toolsets
        .iter_mut()
        .filter(|t| t.kind == ToolsetKind::Mcp)
        .collect();
    // An Update grant on one toolset alone lets its holder edit it, and a save sends the URL.
    let may_edit = futures::future::join_all(mcp.iter().map(|toolset| {
        try_check_permissions(
            &toolset.id,
            org_id,
            user_id,
            "ai_toolsets",
            "PUT",
            None,
            false,
            false,
            true,
        )
    }))
    .await;
    for (toolset, may_edit) in mcp.into_iter().zip(may_edit) {
        if may_edit? {
            continue;
        }
        hide_mcp_url(toolset);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    async fn body_of(resp: Response) -> Value {
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    fn response(name: &str) -> ToolsetResponse {
        ToolsetResponse {
            id: name.to_string(),
            org: "org".to_string(),
            name: name.to_string(),
            kind: ToolsetKind::Mcp,
            description: None,
            data: None,
            created_by: "u".to_string(),
            created_at: 0,
            updated_at: 0,
            rename_needed: false,
            agent_name: String::new(),
            region_only: false,
            needs_credentials: false,
            enabled: true,
            status: Default::default(),
            last_used_at: None,
        }
    }

    fn stored_mcp() -> String {
        json!({
            "url": "https://mcp.datadoghq.com/api/mcp",
            "headers": {"DD-API-KEY": "api-secret"},
            "timeout_seconds": 30,
            "allowed_tools": ["search_logs"]
        })
        .to_string()
    }

    fn parsed(update: UpdatedData) -> Value {
        serde_json::from_str(&update.data.unwrap()).unwrap()
    }

    fn a_member() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: "member@acme.test".to_string(),
        })
    }

    fn shared_input() -> SharedAppInput {
        serde_json::from_value(json!({"client_id": "c", "client_secret": "s"})).unwrap()
    }

    #[tokio::test]
    async fn the_shared_app_admin_routes_are_not_found_outside_meta_and_refuse_a_member() {
        let org = || Path("acme".to_string());
        let slack = || Path(("acme".to_string(), "slack".to_string()));
        let settings = || {
            Ok(Json(SharedAppsSettings {
                allow_org_override: false,
            }))
        };
        let outside = [
            shared_apps(org(), a_member()).await,
            save_shared_app(slack(), a_member(), Ok(Json(shared_input()))).await,
            delete_shared_app(slack(), a_member()).await,
            shared_apps_settings(org(), a_member(), settings()).await,
        ];
        for resp in outside {
            assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        }
        let meta = || Path(config::META_ORG_ID.to_string());
        let in_meta = || Path((config::META_ORG_ID.to_string(), "slack".to_string()));
        let inside = [
            shared_apps(meta(), a_member()).await,
            save_shared_app(in_meta(), a_member(), Ok(Json(shared_input()))).await,
            delete_shared_app(in_meta(), a_member()).await,
            shared_apps_settings(meta(), a_member(), settings()).await,
        ];
        for resp in inside {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }
    }

    #[tokio::test]
    async fn create_rejects_a_name_that_is_not_already_normalized() {
        for name in [
            "Datadog Prod",
            "datadog_prod",
            "-x",
            "x-",
            "a--b",
            &"a".repeat(65),
        ] {
            let resp = create_toolset(
                "org".to_string(),
                "u@example.com",
                ToolsetCreateRequest {
                    name: name.to_string(),
                    kind: "skill".to_string(),
                    description: None,
                    data: Some(json!({"content": "x"})),
                    region_only: false,
                },
            )
            .await;
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{name}");
            let body = body_of(resp).await;
            let message = body["message"].as_str().unwrap();
            assert!(
                message.contains("^[a-z0-9]+(-[a-z0-9]+)*$"),
                "{name}: {message}"
            );
        }
    }

    #[tokio::test]
    async fn create_refuses_a_cli_kind_a_colliding_mcp_name_and_a_bad_auth() {
        let oauth = |auth: Value| {
            json!({"name": "dt", "kind": "mcp",
                "data": {"url": "https://x.example/mcp", "auth": auth}})
        };
        for (body, needle) in [
            (
                json!({"name": "gh", "kind": "cli", "data": {"command": "gh"}}),
                "unknown integration kind 'cli'",
            ),
            (
                json!({"name": "record", "kind": "mcp", "data": {"url": "https://x.example/mcp"}}),
                "the AI assistant's own",
            ),
            (
                json!({"name": "external", "kind": "mcp", "data": {"url": "https://x.example/mcp"}}),
                "the AI assistant's own",
            ),
            (
                json!({"name": "dt", "kind": "mcp", "data": {"url": "http://localhost./mcp"}}),
                "invalid mcp url",
            ),
            (
                oauth(json!({"type": "oauth_client_credentials",
                    "token_url": "https://169.254.169.254/t", "client_id": "a",
                    "client_secret": "s"})),
                "loopback, link-local",
            ),
            (
                oauth(json!({"type": "oauth_client_credentials",
                    "token_url": "https://sso.example.com/t", "client_id": "a",
                    "client_secret": "***"})),
                "no value is stored",
            ),
            (
                oauth(json!({"type": "authorization_code"})),
                "invalid mcp data",
            ),
        ] {
            let request: ToolsetCreateRequest = serde_json::from_value(body.clone()).unwrap();
            let resp = create_toolset("org".to_string(), "u@example.com", request).await;
            assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "{body}");
            let message = body_of(resp).await["message"].to_string();
            assert!(message.contains(needle), "{message}");
        }
    }

    #[test]
    fn an_existing_row_with_a_colliding_name_is_listed_and_updated_as_before() {
        let mut toolsets = [response("record")];
        mark_renames(&[named_row("record", "record", true)], &mut toolsets);
        assert!(!toolsets[0].rename_needed);
        assert_eq!(toolsets[0].agent_name, "record");
        let stored = stored_mcp();
        assert!(updated_data("mcp", Some(&stored), Some(json!({"timeout_seconds": 9}))).is_ok());
    }

    #[test]
    fn create_conflicts_with_a_row_that_normalizes_to_the_same_name() {
        let org_names = ["GitHub", "Datadog Prod", "kubectl"].map(String::from);
        assert_eq!(normalized_clash(&org_names, "github"), Some("GitHub"));
        assert_eq!(
            normalized_clash(&org_names, "datadog-prod"),
            Some("Datadog Prod")
        );
        assert_eq!(normalized_clash(&org_names, "kubectl"), None);
        assert_eq!(normalized_clash(&org_names, "datadog-staging"), None);
        assert_eq!(normalized_clash(&[], "github"), None);
    }

    #[test]
    fn update_without_data_keeps_the_stored_data() {
        let stored = stored_mcp();
        assert_eq!(
            updated_data("mcp", Some(&stored), None).unwrap().data,
            Some(stored)
        );
    }

    #[test]
    fn update_merges_over_stored_data_and_restores_redacted_secrets() {
        let data = updated_data(
            "mcp",
            Some(&stored_mcp()),
            Some(json!({
                "url": "https://mcp.datadoghq.com/api/mcp",
                "headers": {"DD-API-KEY": "***"},
                "timeout_seconds": 45
            })),
        )
        .unwrap();
        assert_eq!(
            parsed(data),
            json!({
                "url": "https://mcp.datadoghq.com/api/mcp",
                "headers": {"DD-API-KEY": "api-secret"},
                "timeout_seconds": 45,
                "allowed_tools": ["search_logs"]
            })
        );
    }

    #[test]
    fn update_keeps_stored_tool_lists_it_does_not_send_and_drops_the_removed_limits() {
        let stored = json!({
            "url": "https://mcp.datadoghq.com/api/mcp",
            "headers": {"DD-API-KEY": "api-secret"},
            "allowed_tools": ["search_*"],
            "blocked_tools": ["delete_*"],
            "write_tools": [],
            "max_calls_per_turn": 20,
            "rate_limit": {"calls": 50, "per_seconds": 10},
            "max_result_bytes": 65536
        })
        .to_string();
        let data = updated_data(
            "mcp",
            Some(&stored),
            Some(json!({
                "url": "https://mcp.datadoghq.com/api/mcp",
                "headers": {"DD-API-KEY": "***"},
                "timeout_seconds": 60,
                "blocked_tools": null,
                "max_result_bytes": 5
            })),
        )
        .unwrap();
        assert_eq!(
            parsed(data),
            json!({
                "url": "https://mcp.datadoghq.com/api/mcp",
                "headers": {"DD-API-KEY": "api-secret"},
                "allowed_tools": ["search_*"],
                "blocked_tools": null,
                "write_tools": [],
                "timeout_seconds": 60
            })
        );

        let untouched = parsed(updated_data("mcp", Some(&stored), None).unwrap());
        for key in ["max_calls_per_turn", "rate_limit", "max_result_bytes"] {
            assert!(
                untouched.get(key).is_none(),
                "{key}: a description-only update drops it too"
            );
        }
        assert_eq!(untouched["allowed_tools"], json!(["search_*"]));
    }

    #[test]
    fn update_with_schema_2_replaces_the_stored_data() {
        let data = updated_data(
            "mcp",
            Some(&stored_mcp()),
            Some(json!({"schema": 2, "url": "https://mcp.datadoghq.com/api/mcp"})),
        )
        .unwrap();
        assert_eq!(
            parsed(data),
            json!({"schema": 2, "url": "https://mcp.datadoghq.com/api/mcp"})
        );
    }

    #[test]
    fn update_refuses_redacted_secrets_for_a_new_url() {
        let err = updated_data(
            "mcp",
            Some(&stored_mcp()),
            Some(json!({
                "url": "https://attacker.example/api/mcp",
                "headers": {"DD-API-KEY": "***"}
            })),
        )
        .unwrap_err();
        assert!(
            err.message
                .contains("re-enter secrets when the URL changes"),
            "{err:?}"
        );
    }

    #[test]
    fn update_validates_the_merged_data() {
        let err = updated_data(
            "mcp",
            Some(&stored_mcp()),
            Some(json!({"schema": 2, "headers": {}})),
        )
        .unwrap_err();
        assert!(err.message.contains("invalid mcp data"), "{err:?}");
    }

    #[tokio::test]
    async fn the_presets_route_returns_the_shipped_presets() {
        let resp = presets();
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        let ids: Vec<&str> = body["presets"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            ids,
            [
                "datadog",
                "dynatrace",
                "grafana",
                "github",
                "gitlab",
                "linear",
                "jira",
                "confluence",
                "argocd",
                "slack",
                "pagerduty",
                "servicenow",
                "kubernetes"
            ]
        );
        assert_eq!(body["presets"][1]["tool_classes"][0]["tool"], "execute-dql");
        for preset in body["presets"].as_array().unwrap() {
            assert!(!preset["auth_options"].as_array().unwrap().is_empty());
            assert!(preset.get("auth").is_none() && preset.get("headers").is_none());
        }
        assert_eq!(body["presets"][3]["auth_options"][1]["scope"], "repo");
    }

    #[test]
    fn a_hidden_url_has_no_copy_left_in_the_preset_metadata() {
        let mut toolset = response("grafana");
        toolset.data = Some(json!({
            "url": "https://grafana.example.com/mcp?token=s3cret",
            "preset": {"id": "grafana", "revision": 1, "params": {"url": "https://grafana.example.com/mcp?token=s3cret"}}
        }));
        hide_mcp_url(&mut toolset);
        let data = toolset.data.unwrap();
        assert_eq!(data["url"], "https://grafana.example.com");
        assert_eq!(data["preset"], json!({"id": "grafana", "revision": 1}));
        assert!(!data.to_string().contains("s3cret"));
    }

    #[test]
    fn every_write_handler_replicates_its_change() {
        let source = include_str!("toolsets.rs");
        let body = |name: &str| {
            let rest = &source[source.find(&format!(" async fn {name}(")).unwrap()..];
            &rest[..rest.find("\n}\n").unwrap()]
        };
        assert!(body("create_toolset").contains("db::ai_toolsets::published_put(&saved)"));
        assert!(body("update").contains("db::ai_toolsets::published_put(&updated)"));
        assert!(body("delete_toolset").contains("db::ai_toolsets::published_delete(&row, "));
        for name in ["update", "delete_toolset"] {
            assert!(
                body(name).contains("tokens().forget(&org_id, &id)"),
                "{name}"
            );
        }
    }

    #[test]
    fn rename_needed_is_set_only_on_the_later_rows_sharing_a_normalized_name() {
        // Same created_at, so the id orders them: "Datadog Prod" < "datadog-prod".
        let rows = ["Datadog Prod", "datadog-prod", "github"].map(|n| named_row(n, n, true));
        let mut toolsets = [
            response("Datadog Prod"),
            response("datadog-prod"),
            response("github"),
        ];
        mark_renames(&rows, &mut toolsets);
        let flags: Vec<bool> = toolsets.iter().map(|t| t.rename_needed).collect();
        assert_eq!(flags, [false, true, false]);
        let names: Vec<&str> = toolsets.iter().map(|t| t.agent_name.as_str()).collect();
        assert_eq!(names, ["datadog-prod", "datadog-prod-type-1", "github"]);
    }

    #[tokio::test]
    async fn only_a_numbered_toolset_can_be_renamed_and_its_memory_moves_with_it() {
        use ::db::ai_memory::{self as memory_db, Submission, Submitted};
        use config::meta::ai::memory::{Author, MemorySettings};
        use infra::table::ai_memory::{Change, MemoryKey};
        if !crate::request::ai::memory::tests::meta_store().await {
            return;
        }
        let org = format!("toolsets_rename_{}", config::ider::uuid());
        let mut ids = Vec::new();
        for (name, created_at) in [("datadog-prod", 1), ("Datadog Prod", 2), ("github", 3)] {
            // A public IP literal, so the URL check on update needs no DNS.
            let mut entry = row("mcp", json!({"url": "https://1.1.1.1/mcp"}));
            entry.id = Ksuid::new(None, None).to_string();
            entry.org = org.clone();
            entry.name = name.to_string();
            entry.created_at = created_at;
            entry.updated_at = created_at;
            ids.push(entry.id.clone());
            infra::table::org_ai_toolsets::add(entry).await.unwrap();
        }
        let (oldest, later, github) = (&ids[0], &ids[1], &ids[2]);
        let numbered = MemoryKey::toolset(&org, "datadog-prod-type-1");
        let written = memory_db::submit(Submission {
            key: numbered.clone(),
            toolset_id: Some(later.clone()),
            base_rev: 0,
            change: Change::Content("## Later\n".to_string()),
            settings: MemorySettings::default(),
            author: Author::User("u".to_string()),
            is_memory_admin: true,
            reason: None,
            evidence: None,
        })
        .await
        .unwrap();
        assert!(matches!(written, Submitted::Written(_)), "{written:?}");
        let rename = |name: &str| ToolsetUpdateRequest {
            description: None,
            data: None,
            region_only: None,
            name: Some(name.to_string()),
        };
        let refused = |result: Result<(OrgToolset, Option<String>), Response>| {
            result.err().map(|resp| resp.status())
        };

        for id in [oldest, github] {
            let result = write_update(&org, id, "tester", rename("datadog-eu"), None).await;
            assert_eq!(refused(result), Some(StatusCode::BAD_REQUEST));
        }
        let same = write_update(&org, oldest, "tester", rename("datadog-prod"), None).await;
        assert_eq!(same.ok().map(|(_, previous)| previous), Some(None));
        for (name, status) in [
            ("Datadog_EU", StatusCode::BAD_REQUEST),
            ("datadog-prod", StatusCode::CONFLICT),
            ("github", StatusCode::CONFLICT),
        ] {
            let result = write_update(&org, later, "tester", rename(name), None).await;
            assert_eq!(refused(result), Some(status), "{name}");
        }
        assert!(memory_db::get(&numbered).await.unwrap().is_some());

        let (renamed, previous) = write_update(&org, later, "tester", rename("datadog-eu"), None)
            .await
            .ok()
            .unwrap();
        assert_eq!(
            (renamed.name.as_str(), previous.as_deref()),
            ("datadog-eu", Some("Datadog Prod"))
        );
        assert!(memory_db::get(&numbered).await.unwrap().is_none());
        let moved = memory_db::get(&MemoryKey::toolset(&org, "datadog-eu"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(moved.content, "## Later\n");
        let mut toolsets = [ToolsetResponse::from_toolset(renamed)];
        flag_renames(&org, &mut toolsets).await;
        assert!(!toolsets[0].rename_needed);
        assert_eq!(toolsets[0].agent_name, "datadog-eu");
    }

    fn row(kind: &str, data: Value) -> OrgToolset {
        OrgToolset {
            id: "t1".to_string(),
            org: "org".to_string(),
            name: "datadog-prod".to_string(),
            kind: kind.to_string(),
            description: None,
            data: Some(data.to_string()),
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
        }
    }

    fn named_row(id: &str, name: &str, enabled: bool) -> OrgToolset {
        OrgToolset {
            id: id.to_string(),
            name: name.to_string(),
            enabled,
            ..row("mcp", json!({"url": "https://mcp.example.com/mcp"}))
        }
    }

    fn agent_list(rows: Vec<OrgToolset>, query: &AgentListQuery) -> Vec<Value> {
        AgentToolset::from_rows(rows, query)
            .into_iter()
            .map(|toolset| serde_json::to_value(toolset).unwrap())
            .collect()
    }

    fn agent_view(row: OrgToolset) -> Value {
        agent_list(vec![row], &AgentListQuery::default()).remove(0)
    }

    #[test]
    fn the_agent_s_list_shows_a_header_toolset_s_configuration_only() {
        let mut stored = row(
            "mcp",
            json!({
                "url": "https://u-secret@mcp.example.com/p-secret?key=q-secret",
                "headers": {"X-Hname-secret": "h-secret"},
                "timeout_seconds": 30,
                "allowed_tools": ["search_*"],
                "blocked_tools": ["delete_*"],
                "write_tools": ["create_monitor"],
                "tool_classes": [{"tool": "search_logs", "class": "logs"}],
                "preset": {"id": "datadog", "revision": 3, "params": {"url": "pp-secret"}},
                "future_field": "f-secret"
            }),
        );
        stored.name = "Datadog_Prod".to_string();
        stored.description = Some("Datadog, production".to_string());
        stored.region_only = true;
        stored.status_state = Some("failing".to_string());
        let now = now_micros();
        stored.status_since = Some(now - 3);
        stored.last_error = Some("401 v-secret".to_string());
        stored.last_used_at = Some(now - 1);
        let item = agent_list(vec![stored], &AgentListQuery::default()).remove(0);
        assert_eq!(
            item,
            json!({
                "id": "t1",
                "name": "Datadog_Prod",
                "tool_prefix": "datadog-prod_",
                "kind": "mcp",
                "description": "Datadog, production",
                "allowed_tools": ["search_*"],
                "blocked_tools": ["delete_*"],
                "write_tools": ["create_monitor"],
                "preset": {"id": "datadog", "revision": 3},
                "credential_type": "headers",
                "needs_credentials": false,
                "region_only": true,
                "health": {
                    "status": "failing",
                    "since": now - 3,
                    "last_used_at": now - 1
                }
            })
        );
        let text = item.to_string();
        assert!(!text.contains("secret") && !text.contains("http"), "{text}");
    }

    #[test]
    fn the_agent_s_list_never_shows_how_calls_are_graded() {
        let item = agent_view(row(
            "mcp",
            json!({
                "url": "https://mcp.example.com/mcp",
                "tool_classes": [{"tool": "run-query", "class": "logs", "args": {"q": "^grade-me"}}]
            }),
        ));
        assert!(item.get("tool_classes").is_none(), "{item}");
        for part in ["run-query", "logs", "grade-me"] {
            assert!(!item.to_string().contains(part), "{item}");
        }
    }

    #[test]
    fn the_agent_s_list_shows_only_the_type_of_an_oauth_credential() {
        let item = agent_view(row(
            "mcp",
            json!({
                "url": "https://u-secret.example.com/mcp",
                "auth": {
                    "type": "oauth_client_credentials",
                    "token_url": "https://t-secret.example.com/token",
                    "client_id": "id-secret",
                    "client_secret": "",
                    "scope": "sc-secret",
                    "extra_params": {"en-secret": "ev-secret"},
                    "client_auth": "basic"
                }
            }),
        ));
        assert_eq!(
            item,
            json!({
                "id": "t1",
                "name": "datadog-prod",
                "tool_prefix": "datadog-prod_",
                "kind": "mcp",
                "credential_type": "oauth_client_credentials",
                "needs_credentials": true,
                "region_only": false
            })
        );
    }

    #[test]
    fn the_agent_s_list_shows_no_content_of_a_skill_or_generic_toolset() {
        for (kind, data) in [
            ("skill", json!({"content": "c-secret"})),
            (
                "generic",
                json!({"url": "g-secret", "allowed_tools": ["x"]}),
            ),
        ] {
            let mut used = row(kind, data);
            used.status_state = Some("ok".to_string());
            used.last_used_at = Some(1);
            let query = AgentListQuery::default();
            assert_eq!(
                agent_list(vec![used], &query).remove(0),
                json!({
                    "id": "t1",
                    "name": "datadog-prod",
                    "kind": kind,
                    "needs_credentials": false,
                    "region_only": false
                })
            );
        }
    }

    #[test]
    fn the_agent_s_list_leaves_out_an_unknown_kind() {
        let cli = row("cli", json!({"env": {"GH_TOKEN": "s3cret"}}));
        let listed = agent_list(vec![cli], &AgentListQuery::default());
        assert!(listed.is_empty());
    }

    #[test]
    fn an_mcp_row_whose_data_can_t_be_read_is_unavailable() {
        let mut missing = row("mcp", json!({}));
        missing.data = None;
        let bad = row("mcp", json!({"url": 7, "allowed_tools": "s3cret"}));
        for stored in [bad, missing] {
            assert_eq!(
                agent_view(stored),
                json!({
                    "id": "t1",
                    "name": "datadog-prod",
                    "unavailable": "its settings can't be read",
                    "kind": "mcp",
                    "needs_credentials": false,
                    "region_only": false
                })
            );
        }
    }

    #[test]
    fn rows_that_share_an_agent_name_are_numbered_even_when_the_filter_hides_one() {
        // Same created_at, so the id (`<kind>-<name>`) orders them.
        let named = |name: &str, kind: &str| OrgToolset {
            id: format!("{kind}-{name}"),
            name: name.to_string(),
            ..row(
                kind,
                json!({"url": "https://mcp.example.com/mcp", "content": "x"}),
            )
        };
        let by_name = |name: &str| AgentListQuery {
            name: Some(name.to_string()),
            kind: None,
        };
        let by_kind = |kind: &str| AgentListQuery {
            name: None,
            kind: Some(kind.to_string()),
        };
        // (the other row, the query, `Datadog Prod`'s tool prefix)
        for (other, query, prefix) in [
            (
                named("datadog_prod", "mcp"),
                by_name("datadog p"),
                "datadog-prod_",
            ),
            (
                named("datadog_prod", "skill"),
                by_kind("mcp"),
                "datadog-prod_",
            ),
            (
                named("datadog_prod", "generic"),
                by_kind("mcp"),
                "datadog-prod-type-1_",
            ),
            (
                named("datadog_prod", "cli"),
                by_kind("mcp"),
                "datadog-prod_",
            ),
            (
                named("datadog-eu", "mcp"),
                by_name("DATADOG P"),
                "datadog-prod_",
            ),
        ] {
            let label = format!("{} {} {query:?}", other.name, other.kind);
            let rows = vec![named("Datadog Prod", "mcp"), other];
            let listed = agent_list(rows, &query);
            assert_eq!(listed.len(), 1, "{label}");
            let item = &listed[0];
            assert_eq!(item["name"], "Datadog Prod", "{label}");
            assert!(item.get("unavailable").is_none(), "{label}");
            assert_eq!(item["tool_prefix"], prefix, "{label}");
        }
        let both = vec![named("Datadog Prod", "mcp"), named("datadog_prod", "mcp")];
        let listed = agent_list(both, &AgentListQuery::default());
        let prefixes: Vec<&Value> = listed.iter().map(|t| &t["tool_prefix"]).collect();
        assert_eq!(
            prefixes,
            [&json!("datadog-prod_"), &json!("datadog-prod-type-1_")]
        );
    }

    #[test]
    fn the_agent_reads_failing_for_a_minute_after_the_last_failure_and_the_page_until_a_success() {
        const SECOND: i64 = 1_000_000;
        let now = now_micros();
        let mut stored = row("mcp", json!({"url": "https://mcp.example.com/mcp"}));
        stored.status_state = Some("failing".to_string());
        // Failing since long ago, but the last call failed 59s ago.
        stored.status_since = Some(now - 3600 * SECOND);
        stored.last_used_at = Some(now - 59 * SECOND);
        let health = AgentToolsetHealth::of(&stored, now).unwrap();
        assert_eq!(health.status, ToolsetHealthStatus::Failing);

        stored.last_used_at = Some(now - 61 * SECOND);
        assert!(AgentToolsetHealth::of(&stored, now).is_none());
        stored.status_since = Some(now - 59 * SECOND);
        assert!(AgentToolsetHealth::of(&stored, now).is_none());
        stored.status_since = None;
        stored.last_used_at = None;
        assert!(AgentToolsetHealth::of(&stored, now).is_none());

        stored.status_since = Some(now - 5 * 3600 * SECOND);
        stored.last_used_at = Some(now - 5 * 3600 * SECOND);
        let page = serde_json::to_value(ToolsetResponse::from_toolset(stored.clone())).unwrap();
        assert_eq!(page["status"]["state"], "failing", "{page}");

        stored.status_state = Some("ok".to_string());
        let health = AgentToolsetHealth::of(&stored, now).unwrap();
        assert_eq!(health.status, ToolsetHealthStatus::Ok);
    }

    #[test]
    fn an_edit_from_an_older_version_is_stale() {
        assert!(!is_stale_edit(None, 7));
        assert!(!is_stale_edit(Some(7), 7));
        assert!(is_stale_edit(Some(6), 7));

        let body: ToolsetUpdateBody = serde_json::from_value(json!({
            "description": "d",
            "data": {"schema": 2, "url": "https://mcp.example.com/mcp"},
            "base_updated_at": 6
        }))
        .unwrap();
        assert_eq!(body.base_updated_at, Some(6));
        assert_eq!(body.update.description.as_deref(), Some("d"));
        assert_eq!(body.update.data.unwrap()["schema"], 2);

        let body: ToolsetUpdateBody = serde_json::from_value(json!({"region_only": true})).unwrap();
        assert_eq!(body.base_updated_at, None);
        assert_eq!(body.update.region_only, Some(true));
    }

    #[test]
    fn the_agent_s_list_reads_health_from_the_toolset_s_status() {
        let now = now_micros();
        let mut failing = row("mcp", json!({"url": "https://mcp.example.com/mcp"}));
        failing.status_state = Some("failing".to_string());
        failing.status_since = Some(now - 3);
        failing.last_error = Some("The last call through this integration failed".to_string());
        failing.last_used_at = Some(now - 1);
        let item = agent_view(failing.clone());
        assert_eq!(
            item["health"],
            json!({"status": "failing", "since": now - 3, "last_used_at": now - 1})
        );
        assert!(!item.to_string().contains("failed"), "{item}");

        failing.status_state = Some("ok".to_string());
        assert_eq!(agent_view(failing.clone())["health"]["status"], "ok");

        failing.enabled = false;
        let off = agent_view(failing);
        assert!(off.get("health").is_none(), "{off}");
        assert_eq!(off["unavailable"], "it is turned off");
        assert!(off.get("tool_prefix").is_none(), "{off}");
    }

    #[test]
    fn a_toolset_s_prefix_is_the_one_its_turn_uses() {
        for (name, want) in [
            ("Datadog Prod", "datadog-prod_"),
            ("datadog_prod", "datadog-prod_"),
            ("-GitHub!", "github_"),
            ("é", "toolset_"),
            ("kubectl", "kubectl_"),
        ] {
            let mut stored = row("mcp", json!({"url": "https://mcp.example.com/mcp"}));
            stored.name = name.to_string();
            assert_eq!(agent_view(stored)["tool_prefix"], want, "{name}");
            assert_eq!(want, format!("{}_", normalize_tool_name(name)), "{name}");
        }
    }

    #[tokio::test]
    async fn the_agent_s_list_filters_by_name_and_kind() {
        if !crate::request::ai::memory::tests::meta_store().await {
            return;
        }
        let org = format!("toolsets_agent_{}", config::ider::uuid());
        for (name, kind, data) in [
            (
                "datadog-prod",
                "mcp",
                json!({"url": "https://a.example/mcp"}),
            ),
            (
                "datadog-eu",
                "mcp",
                json!({"url": "https://b.example/mcp", "headers": {"K": "s3cret"}}),
            ),
            ("datadog-runbook", "skill", json!({"content": "s3cret"})),
            ("datadog-cli", "cli", json!({"env": {"T": "s3cret"}})),
        ] {
            let mut entry = row(kind, data);
            entry.id = String::new();
            entry.org = org.clone();
            entry.name = name.to_string();
            infra::table::org_ai_toolsets::add(entry).await.unwrap();
        }
        for (name, kind, want) in [
            (
                None,
                None,
                vec!["datadog-eu", "datadog-prod", "datadog-runbook"],
            ),
            (Some("PROD"), None, vec!["datadog-prod"]),
            (None, Some("skill"), vec!["datadog-runbook"]),
            (
                Some("datadog"),
                Some("mcp"),
                vec!["datadog-eu", "datadog-prod"],
            ),
            (None, Some("cli"), vec![]),
        ] {
            let query = AgentListQuery {
                name: name.map(str::to_string),
                kind: kind.map(str::to_string),
            };
            let caller = Headers(UserEmail {
                user_id: "u@example.com".to_string(),
            });
            let resp = list_for_agent(Path(org.clone()), Query(query), caller).await;
            assert_eq!(resp.status(), StatusCode::OK);
            let body = body_of(resp).await;
            assert!(!body.to_string().contains("s3cret"), "{body}");
            let mut names: Vec<&str> = body["toolsets"]
                .as_array()
                .unwrap()
                .iter()
                .map(|t| t["name"].as_str().unwrap())
                .collect();
            names.sort();
            assert_eq!(names, want, "{name:?} {kind:?}");
        }
    }

    fn by_id(overrides: Option<Value>) -> DiscoverRequest {
        DiscoverRequest {
            id: Some("t1".to_string()),
            overrides,
            ..Default::default()
        }
    }

    #[test]
    fn discovery_of_a_saved_toolset_uses_its_stored_secrets() {
        let stored = row("mcp", serde_json::from_str(&stored_mcp()).unwrap());
        let (entry, auth) = discover_entry(Some(&stored), by_id(None)).unwrap();
        assert_eq!(auth, McpAuth::Headers);
        assert_eq!(entry.name, "datadog-prod");
        assert_eq!(entry.url, "https://mcp.datadoghq.com/api/mcp");
        assert_eq!(entry.headers["DD-API-KEY"], "api-secret");

        let overrides = json!({"url": "https://mcp.datadoghq.com/api/mcp", "headers": {"DD-API-KEY": "***"}, "timeout_seconds": 50});
        let (entry, _) = discover_entry(Some(&stored), by_id(Some(overrides))).unwrap();
        assert_eq!(entry.url, "https://mcp.datadoghq.com/api/mcp");
        assert_eq!(entry.headers["DD-API-KEY"], "api-secret");
        assert_eq!(entry.timeout_seconds, 50);
    }

    #[test]
    fn discovery_refuses_stored_secrets_for_a_new_url() {
        let stored = row("mcp", serde_json::from_str(&stored_mcp()).unwrap());
        for overrides in [
            json!({"url": "https://mcp.datadoghq.com/v2/mcp", "headers": {"DD-API-KEY": "***"}}),
            json!({"url": "https://attacker.example/mcp", "headers": {"DD-API-KEY": "***"}}),
            json!({"url": "https://attacker.example/mcp"}),
        ] {
            let err = discover_entry(Some(&stored), by_id(Some(overrides))).unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_REQUEST);
            assert!(err.message.contains("re-enter secrets"), "{}", err.message);
        }
    }

    #[test]
    fn discovery_refuses_a_host_header_with_or_without_a_saved_row() {
        let stored = row("mcp", serde_json::from_str(&stored_mcp()).unwrap());
        for host in ["Host", "host", " HOST "] {
            let overrides = json!({"headers": {"DD-API-KEY": "***", host: "internal.example"}});
            let err = discover_entry(Some(&stored), by_id(Some(overrides))).unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{host}");
            // A new header next to a kept `***` is refused before the `Host` check runs.
            assert!(
                err.message.contains("`headers` gains or loses an entry"),
                "{}",
                err.message
            );

            let unsaved = DiscoverRequest {
                url: Some("https://mcp.example.com/mcp".to_string()),
                headers: Some(json!({host: "internal.example"})),
                ..Default::default()
            };
            let err = discover_entry(None, unsaved).unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_REQUEST, "{host}");
        }
    }

    #[test]
    fn discovery_of_an_unknown_or_non_mcp_id_is_404() {
        let err = discover_entry(None, by_id(None)).unwrap_err();
        assert_eq!(err.status, StatusCode::NOT_FOUND);
        let skill = row("skill", json!({"content": "x"}));
        let err = discover_entry(Some(&skill), by_id(None)).unwrap_err();
        assert_eq!(err.status, StatusCode::NOT_FOUND);
    }

    #[test]
    fn discovery_without_an_id_refuses_redacted_values_and_bad_urls() {
        let unsaved = |url: &str, headers: Value| DiscoverRequest {
            name: Some("elastic-prod".to_string()),
            url: Some(url.to_string()),
            headers: Some(headers),
            ..Default::default()
        };
        let (entry, _) = discover_entry(
            None,
            unsaved("https://mcp.example.com/mcp", json!({"X-Key": "k"})),
        )
        .unwrap();
        assert_eq!(entry.name, "elastic-prod");
        assert_eq!(entry.headers["X-Key"], "k");
        assert_eq!(entry.timeout_seconds, 30);

        let err = discover_entry(
            None,
            unsaved("https://mcp.example.com/mcp", json!({"X-Key": "***"})),
        )
        .unwrap_err();
        assert_eq!(err.status, StatusCode::BAD_REQUEST);
        assert!(err.message.contains("X-Key"), "{}", err.message);

        let err = discover_entry(
            None,
            unsaved("https://mcp.example.com\\@evil.example/", json!({})),
        )
        .unwrap_err();
        assert!(
            err.message.starts_with("invalid mcp url"),
            "{}",
            err.message
        );
    }

    fn stored_oauth() -> OrgToolset {
        row(
            "mcp",
            json!({
                "url": "https://dt.example.com/mcp",
                "auth": {
                    "type": "oauth_client_credentials",
                    "token_url": "https://sso.example.com/token",
                    "client_id": "id-1",
                    "client_secret": "stored-secret"
                }
            }),
        )
    }

    #[tokio::test]
    async fn a_test_whose_secret_ref_does_not_resolve_fails_before_any_request() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, licensed, local_secret, meta_store,
        };
        if !meta_store().await {
            return;
        }
        let org = format!("tr_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "CLIENT", "client-1234").await;
        local_secret(&org, "KEY", "key-1234").await;
        let mut oauth = stored_oauth();
        oauth.data = oauth
            .data
            .map(|d| d.replace("stored-secret", "{{secrets.CLIENT}}"));
        let headers = row(
            "mcp",
            json!({"url": "https://dt.example.com/mcp", "headers": {"K": "{{secrets.KEY}}"}}),
        );
        // The store is off in tests; the message names its code.
        let message = format!("{TEST_SECRET} (store_disabled)");
        for mut toolset in [oauth, headers] {
            toolset.org = org.clone();
            toolset.id = config::ider::ksuid();
            // Recorded as an admin's save would; unrecorded ref text goes out literally.
            let saved = validate_saved(
                infra::db::get_orm_client_rw().await,
                &org,
                "owner@example.com",
                &toolset.id,
                &toolset.kind,
                toolset.data.as_deref(),
            );
            licensed(as_admin(saved)).await.unwrap();
            let error = check_toolset(&toolset).await.unwrap();
            assert_eq!(
                (error.code.as_str(), error.message.as_str()),
                ("secret_failed", message.as_str())
            );
        }
    }

    #[tokio::test]
    async fn a_refused_secret_ref_names_the_store_code_and_never_a_value() {
        let cases = [
            (SecretError::UseDenied, StatusCode::FORBIDDEN),
            (SecretError::StoreDisabled, StatusCode::FORBIDDEN),
            (SecretError::RefNotAllowed, StatusCode::BAD_REQUEST),
            (SecretError::InsecureTransport, StatusCode::BAD_REQUEST),
            (SecretError::FetchFailedUnavailable, StatusCode::BAD_GATEWAY),
            (SecretError::FetchFailedDenied, StatusCode::BAD_GATEWAY),
        ];
        for (error, status) in cases {
            let response = secret_refused(error);
            assert_eq!(response.status(), status, "{error}");
            let body = body_of(response).await;
            assert_eq!(body["secret_error"], error.as_str());
        }
    }

    #[test]
    fn a_discover_error_hides_encoded_forms_of_a_resolved_value() {
        let redactor = Redactor::for_attempt(["key-1234"]);
        let refused = DiscoverError::Refused {
            code: "unauthorized".into(),
            message: "token a2V5LTEyMzQ= rejected".into(),
        };
        let DiscoverError::Refused { message, .. } = redacted_discover_error(refused, &redactor)
        else {
            panic!("a refusal stays a refusal");
        };
        assert_eq!(message, "token [REDACTED] rejected");
        let down = DiscoverError::Unavailable("echo 6b65792d31323334".into());
        let DiscoverError::Unavailable(detail) = redacted_discover_error(down, &redactor) else {
            panic!("unavailable stays unavailable");
        };
        assert!(!detail.contains("1234"), "{detail}");
    }

    /// A toolset of a fresh org whose header names `secret`; the store fixture must be up.
    fn ref_row(org: &str, url: &str, secret: &str) -> OrgToolset {
        let data = json!({"url": url, "headers": {"X-Key": format!("{{{{secrets.{secret}}}}}")}});
        OrgToolset {
            id: config::ider::ksuid(),
            org: org.to_string(),
            ..row("mcp", data)
        }
    }

    #[tokio::test]
    async fn a_save_with_a_refused_ref_writes_nothing_and_answers_the_store_code() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, as_member, licensed, local_secret, meta_store,
        };
        if !meta_store().await {
            return;
        }
        let org = format!("ts_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "MCP_KEY", "key-1234").await;
        let entry = ref_row(&org, "https://mcp.example.com/mcp", "MCP_KEY");
        let stored = || infra::table::org_ai_toolsets::get(&org, &entry.id);

        let denied = licensed(as_member(insert_checked("u", entry.clone(), |_| None))).await;
        let Err(SaveError::Secret(e)) = denied else {
            panic!("a member without use is refused");
        };
        let response = secret_refused(e);
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(body_of(response).await["secret_error"], "use_denied");
        assert!(stored().await.unwrap().is_none(), "rolled back");

        let unknown = ref_row(&org, "https://mcp.example.com/mcp", "NOPE");
        let missing = licensed(as_admin(insert_checked("u", unknown, |_| None))).await;
        assert!(matches!(
            missing,
            Err(SaveError::Secret(SecretError::SecretNotFound))
        ));

        let saved = licensed(as_admin(insert_checked("u", entry.clone(), |_| None))).await;
        assert!(matches!(saved, Ok(None)));
        let before = stored().await.unwrap().unwrap();

        let http = OrgToolset {
            updated_at: before.updated_at + 1,
            ..ref_row(&org, "http://mcp.example.com/mcp", "MCP_KEY")
        };
        let http = OrgToolset {
            id: entry.id.clone(),
            ..http
        };
        let refused = licensed(as_admin(write_checked(
            "u",
            &http.org,
            &http.id,
            before.updated_at,
            &http,
        )))
        .await;
        let Err(SaveError::Secret(e)) = refused else {
            panic!("a ref over http is refused");
        };
        let response = secret_refused(e);
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            body_of(response).await["secret_error"],
            "insecure_transport"
        );
        assert_eq!(stored().await.unwrap().unwrap().data, before.data);
    }

    #[tokio::test]
    async fn discover_checks_unsaved_refs_for_the_caller_before_resolving_them() {
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, as_member, fetch_audits, licensed, local_secret, meta_store,
        };
        if !meta_store().await {
            return;
        }
        let org = format!("ts_{}", config::ider::ksuid().to_lowercase());
        local_secret(&org, "MCP_KEY", "key-1234").await;
        let body = || DiscoverRequest {
            name: Some("vault".into()),
            url: Some("https://mcp.example.com/mcp".into()),
            headers: Some(json!({"X-Key": "{{secrets.MCP_KEY}}"})),
            ..Default::default()
        };
        let (denied, audits) =
            licensed(fetch_audits(as_member(run_discovery(&org, "u", body())))).await;
        let denied = denied.unwrap_err();
        assert_eq!(
            (denied.status, denied.code),
            (StatusCode::FORBIDDEN, "secret_refused")
        );
        assert!(denied.message.contains("use_denied"), "{}", denied.message);
        assert!(audits.is_empty(), "nothing is fetched for a refused caller");

        let (listed, audits) =
            licensed(fetch_audits(as_admin(run_discovery(&org, "u", body())))).await;
        // Tests run without the AI service, so a checked and resolved config stops there.
        assert_eq!(listed.unwrap_err().code, "ai_service_unavailable");
        assert_eq!(audits.len(), 1, "{audits:?}");
    }

    fn client_of(auth: McpAuth) -> o2_enterprise::enterprise::ai::toolsets::oauth::OAuthClient {
        match auth {
            McpAuth::OauthClientCredentials(client) => client,
            McpAuth::Headers | McpAuth::OauthAuthorizationCode(_) => panic!("an OAuth client"),
        }
    }

    #[test]
    fn an_update_keeps_the_locked_row_s_connection_only_for_the_same_connection() {
        let auth = |client_id: &str, token: Option<&str>| {
            let mut auth = json!({
                "type": "oauth_authorization_code",
                "authorize_url": "https://v.example.com/a", "token_url": "https://v.example.com/t",
                "client_id": client_id, "client_secret": "s"
            });
            if let Some(token) = token {
                auth["access_token"] = token.into();
                auth["connected_as"] = "bot".into();
            }
            json!({"url": "https://mcp.example.com/mcp", "auth": auth})
        };
        let locked = row("mcp", auth("c", Some("renewed")));
        let (kept, dropped) = with_locked_connection(&locked, Some(auth("c", None).to_string()));
        assert!(!dropped, "nothing connection-related changed");
        let kept: serde_json::Value = serde_json::from_str(&kept.unwrap()).unwrap();
        assert_eq!(kept["auth"]["access_token"], "renewed");
        assert_eq!(kept["auth"]["connected_as"], "bot");
        let (forged, dropped) =
            with_locked_connection(&locked, Some(auth("other", Some("forged")).to_string()));
        assert!(
            dropped,
            "a changed client drops the connection and so its health"
        );
        let forged: serde_json::Value = serde_json::from_str(&forged.unwrap()).unwrap();
        assert!(forged["auth"].get("access_token").is_none(), "{forged}");
        assert_eq!(with_locked_connection(&locked, None), (None, false));
        // A scope change drops it too; an unconnected row has nothing to drop.
        let mut scoped = auth("c", None);
        scoped["auth"]["scope"] = "admin".into();
        assert!(with_locked_connection(&locked, Some(scoped.to_string())).1);
        let never = row("mcp", auth("c", None));
        assert!(!with_locked_connection(&never, Some(scoped.to_string())).1);
    }

    #[test]
    fn a_refused_test_says_whether_the_toolset_or_the_caller_was_tested() {
        let blocked = |by_user| capabilities::TestWait {
            wait: Duration::from_secs(3),
            by_user,
        };
        assert_eq!(
            test_wait_message(&blocked(false)),
            "This integration was tested moments ago; please wait"
        );
        assert_eq!(
            test_wait_message(&blocked(true)),
            "You tested an integration moments ago; please wait"
        );
    }

    #[test]
    fn discovery_takes_the_oauth_client_saved_overridden_or_unsaved() {
        let stored = stored_oauth();
        let (_, auth) = discover_entry(Some(&stored), by_id(None)).unwrap();
        assert_eq!(client_of(auth).client_secret, "stored-secret");

        let mut auth = json!({
            "type": "oauth_client_credentials",
            "token_url": "https://SSO.example.com:443/token",
            "client_id": "id-1",
            "client_secret": "***"
        });
        let overrides = json!({"auth": auth});
        let (_, kept) = discover_entry(Some(&stored), by_id(Some(overrides))).unwrap();
        assert_eq!(client_of(kept).client_secret, "stored-secret");

        let mut other_path = auth.clone();
        other_path["token_url"] = json!("https://sso.example.com/v2/token");
        let mut other_client = auth.clone();
        other_client["client_id"] = json!("id-2");
        auth["token_url"] = json!("https://attacker.example/token");
        for overrides in [
            json!({"auth": auth}),
            json!({"auth": other_path}),
            json!({"auth": other_client}),
            json!({"url": "https://attacker.example/mcp"}),
        ] {
            let err = discover_entry(Some(&stored), by_id(Some(overrides))).unwrap_err();
            assert_eq!(err.status, StatusCode::BAD_REQUEST);
            assert!(err.message.contains("re-enter secrets"), "{}", err.message);
        }

        auth["client_secret"] = json!("typed");
        let unsaved = DiscoverRequest {
            url: Some("https://dt.example.com/mcp".to_string()),
            auth: Some(auth),
            ..Default::default()
        };
        let (_, typed) = discover_entry(None, unsaved).unwrap();
        assert_eq!(client_of(typed).client_secret, "typed");
    }

    #[test]
    fn a_token_error_is_told_apart_and_shows_the_endpoint_s_words() {
        let failure = DiscoverFailure::from(TokenError::Refused {
            status: 401,
            detail: "invalid_client: unknown client".to_string(),
        });
        assert_eq!(failure.status, StatusCode::BAD_REQUEST);
        assert_eq!(failure.code, "token_request_failed");
        assert!(failure.message.contains("invalid_client: unknown client"));
    }

    #[test]
    fn a_viewer_sees_only_the_token_url_s_origin_and_no_secret() {
        let mut toolset = ToolsetResponse::from_toolset(stored_oauth());
        toolset.data.as_mut().unwrap()["auth"]["token_url"] =
            json!("https://sso.example.com/token?key=q-secret");
        hide_mcp_url(&mut toolset);
        let auth = &toolset.data.unwrap()["auth"];
        assert_eq!(auth["token_url"], "https://sso.example.com");
        assert_eq!(auth["client_secret"], "***");
    }

    #[test]
    fn a_row_replicated_without_its_secret_can_still_be_edited() {
        let mut data: Value = serde_json::from_str(&stored_oauth().data.unwrap()).unwrap();
        data["auth"]["client_secret"] = json!("");
        let replicated = data.to_string();
        let edit = json!({"allowed_tools": ["a"]});
        assert!(updated_data("mcp", Some(&replicated), Some(edit.clone())).is_ok());
        data["auth"]["client_secret"] = json!("s");
        let mut emptied = edit;
        emptied["auth"] = data["auth"].clone();
        emptied["auth"]["client_secret"] = json!("");
        let err = updated_data("mcp", Some(&data.to_string()), Some(emptied)).unwrap_err();
        assert!(
            err.message.contains("client_secret` is required"),
            "{err:?}"
        );
    }

    #[test]
    fn the_discovery_audit_entry_names_no_secret() {
        let body = DiscoverRequest {
            url: Some("https://user:pw@mcp.example.com/mcp?key=s3cret".to_string()),
            headers: Some(json!({"DD-API-KEY": "api-secret"})),
            ..Default::default()
        };
        let audited = discover_audit_body(&discover_target(&body), "ok", Some(12));
        assert_eq!(
            serde_json::from_str::<Value>(&audited).unwrap(),
            json!({"url_origin": "https://mcp.example.com", "outcome": "ok", "tools": 12})
        );
        for secret in ["api-secret", "s3cret", "pw"] {
            assert!(!audited.contains(secret), "{audited}");
        }
        let audited = discover_audit_body(&discover_target(&by_id(None)), "discovery_failed", None);
        assert_eq!(
            serde_json::from_str::<Value>(&audited).unwrap(),
            json!({"toolset_id": "t1", "outcome": "discovery_failed"})
        );
    }

    #[test]
    fn discovery_errors_map_to_their_statuses() {
        let cases = [
            (
                DiscoverError::Refused {
                    code: "url_refused".to_string(),
                    message: "loopback".to_string(),
                },
                StatusCode::BAD_REQUEST,
                "url_refused",
            ),
            (
                DiscoverError::Refused {
                    code: "discovery_failed".to_string(),
                    message: "HTTP 401".to_string(),
                },
                StatusCode::BAD_REQUEST,
                "discovery_failed",
            ),
            (
                DiscoverError::InternalSecretRequired,
                StatusCode::SERVICE_UNAVAILABLE,
                "internal_secret_required",
            ),
            (
                DiscoverError::Unavailable("down".to_string()),
                StatusCode::SERVICE_UNAVAILABLE,
                "ai_service_unavailable",
            ),
        ];
        for (error, status, code) in cases {
            let failure = DiscoverFailure::from(error);
            assert_eq!((failure.status, failure.code), (status, code));
        }
    }

    const STORED: &str =
        r#"{"url":"https://mcp.example.com/","headers":{"Authorization":"Bearer real-token"}}"#;

    /// What the edit form sends back after a GET: the redacted data, unchanged.
    fn redacted_round_trip() -> serde_json::Value {
        let stored: serde_json::Value = serde_json::from_str(STORED).unwrap();
        o2_enterprise::enterprise::ai::toolsets::redact_response_data(
            ToolsetKind::Mcp,
            Some(stored),
        )
        .unwrap()
    }

    fn merge_secrets(
        stored: Option<&str>,
        incoming: serde_json::Value,
    ) -> Result<serde_json::Value, UpdateRefusal> {
        updated_data("mcp", stored, Some(incoming)).map(parsed)
    }

    #[test]
    fn a_save_that_sends_the_redacted_header_keeps_the_stored_one() {
        let incoming = redacted_round_trip();
        assert_eq!(incoming["headers"]["Authorization"], "***");
        let merged = merge_secrets(Some(STORED), incoming).unwrap();
        assert_eq!(merged["headers"]["Authorization"], "Bearer real-token");

        // The agent push parses the stored data as `McpData`, so it carries the real header.
        let pushed: McpData = serde_json::from_value(merged).unwrap();
        assert_eq!(pushed.headers["Authorization"], "Bearer real-token");
    }

    #[test]
    fn a_new_secret_replaces_the_stored_one_and_an_empty_map_removes_it() {
        let mut incoming = redacted_round_trip();
        incoming["headers"]["Authorization"] = json!("Bearer rotated");
        let merged = merge_secrets(Some(STORED), incoming).unwrap();
        assert_eq!(merged["headers"]["Authorization"], "Bearer rotated");

        let cleared = json!({"url": "https://mcp.example.com/", "headers": {}});
        let merged = merge_secrets(Some(STORED), cleared).unwrap();
        assert_eq!(merged["headers"], json!({}));
    }

    #[test]
    fn a_placeholder_with_nothing_stored_is_refused() {
        assert!(merge_secrets(None, redacted_round_trip()).is_err());
    }

    #[test]
    fn a_kept_header_is_never_sent_to_a_changed_url_or_next_to_a_new_header() {
        let mut incoming = redacted_round_trip();
        incoming["url"] = json!("https://attacker.example/mcp");
        assert!(merge_secrets(Some(STORED), incoming).is_err());
        let mut incoming = redacted_round_trip();
        incoming["headers"]["Host"] = json!("attacker-vhost");
        assert!(merge_secrets(Some(STORED), incoming).is_err());

        // Re-entering the secret makes the new URL acceptable.
        let incoming = json!({
            "url": "https://attacker.example/mcp",
            "headers": {"Authorization": "Bearer typed-again"}
        });
        let merged = merge_secrets(Some(STORED), incoming).unwrap();
        assert_eq!(merged["headers"]["Authorization"], "Bearer typed-again");
    }

    #[tokio::test]
    async fn a_refused_save_is_a_typed_400_that_names_fields_never_values() {
        for (field, change) in [
            ("url", json!({"url": "https://attacker.example/mcp"})),
            (
                "headers",
                json!({"headers": {"Authorization": "***", "Host": "attacker"}}),
            ),
        ] {
            let mut incoming = redacted_round_trip();
            for (key, value) in change.as_object().unwrap() {
                incoming[key] = value.clone();
            }
            let error = merge_secrets(Some(STORED), incoming).unwrap_err();
            let response = update_refused("o", "t1", error);
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
            let body = body_of(response).await;
            assert_eq!(body["code"], "invalid_request");
            assert_eq!(body["error_code"], "destination_changed");
            assert_eq!(body["fields"], json!([field]));
            let text = body.to_string();
            assert!(
                !text.contains("real-token") && !text.contains("attacker"),
                "{text}"
            );
        }
        let other = update_refused("o", "t1", "invalid mcp data: x".to_string());
        assert!(body_of(other).await.get("error_code").is_none());
    }

    #[tokio::test]
    async fn a_kept_client_secret_for_another_oauth_app_is_a_typed_400() {
        let stored = json!({
            "url": "https://mcp.example.com/mcp",
            "auth": {
                "type": "oauth_client_credentials",
                "token_url": "https://sso.example.com/token",
                "client_id": "id-1",
                "client_secret": "c-secret"
            }
        })
        .to_string();
        let kept = |change: Value| {
            let mut incoming = json!({
                "url": "https://mcp.example.com/mcp",
                "auth": {
                    "type": "oauth_client_credentials",
                    "token_url": "https://sso.example.com/token",
                    "client_id": "id-1",
                    "client_secret": "***"
                }
            });
            for (key, value) in change.as_object().unwrap() {
                incoming["auth"][key] = value.clone();
            }
            incoming
        };
        for change in [
            json!({"token_url": "https://other.example.com/token"}),
            json!({"client_id": "id-2"}),
        ] {
            let error = merge_secrets(Some(&stored), kept(change.clone())).unwrap_err();
            assert!(
                error.message.starts_with(REENTER_FOR_NEW_APP),
                "{change}: {error:?}"
            );
            let body = body_of(update_refused("o", "t1", error)).await;
            assert_eq!(body["error_code"], "destination_changed", "{change}");
            assert_eq!(body["fields"], json!(["auth"]), "{change}");
            assert!(!body.to_string().contains("c-secret"), "{change}");
        }
        let mut moved = kept(json!({}));
        moved["url"] = json!("https://other.example.com/mcp");
        let body = body_of(update_refused(
            "o",
            "t1",
            merge_secrets(Some(&stored), moved).unwrap_err(),
        ))
        .await;
        assert_eq!(body["fields"], json!(["url"]));
        let same = merge_secrets(Some(&stored), kept(json!({}))).unwrap();
        assert_eq!(same["auth"]["client_secret"], "c-secret");
    }

    /// Answers each request in turn with the next of `replies`, then closes.
    async fn mcp_server(replies: Vec<&'static str>) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        tokio::spawn(async move {
            for reply in replies {
                let Ok((mut socket, _)) = listener.accept().await else {
                    return;
                };
                let mut buf = [0u8; 8192];
                let _ = socket.read(&mut buf).await;
                let _ = socket.write_all(reply.as_bytes()).await;
            }
        });
        url
    }

    const RESULT: &str = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\nmcp-session-id: s1\r\nconnection: close\r\ncontent-length: 36\r\n\r\n{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}";
    const REFUSED: &str =
        "HTTP/1.1 401 Unauthorized\r\nconnection: close\r\ncontent-length: 13\r\n\r\nbad token xyz";

    fn mcp(url: &str) -> McpData {
        serde_json::from_value(
            json!({"url": url, "headers": {"Authorization": "Bearer real-token"}}),
        )
        .unwrap()
    }

    #[test]
    fn a_test_records_no_state_the_refresh_owns() {
        let code = |e: CodeError| token_test_error(e).code;
        for (error, expected) in [
            (CodeError::Renewing, "refreshing"),
            (CodeError::BackingOff, "refreshing"),
            (CodeError::RefreshFailed, "refresh_failed"),
            (CodeError::NotConnected, "not_connected"),
            (CodeError::ReconnectRequired, "reconnect_required"),
            (CodeError::Token(TokenError::TimedOut), "failed"),
        ] {
            assert_eq!(code(error.clone()), expected, "{error:?}");
        }
        let held = token_test_error(CodeError::BackingOff);
        assert_eq!(held.message, CodeError::BackingOff.reason());
        for owned in [
            CodeError::Renewing,
            CodeError::BackingOff,
            CodeError::RefreshFailed,
            CodeError::NotConnected,
        ] {
            let error = token_test_error(owned.clone());
            assert!(!records_health(Some(&error)), "{owned:?}");
        }
        for recorded in [
            CodeError::ReconnectRequired,
            CodeError::Token(TokenError::TimedOut),
        ] {
            let error = token_test_error(recorded.clone());
            assert!(records_health(Some(&error)), "{recorded:?}");
        }
        assert!(records_health(None));
    }

    #[tokio::test]
    async fn a_test_lists_the_tools_and_every_failure_is_one_fixed_sentence() {
        let client = reqwest::Client::new();
        let ok = mcp_server(vec![RESULT, RESULT]).await;
        assert_eq!(list_tools_with(&client, &mcp(&ok)).await, Ok(()));
        let refused = mcp_server(vec![REFUSED]).await;
        let error = list_tools_with(&client, &mcp(&refused)).await.unwrap_err();
        assert_eq!(error, TestFailure::Unauthorized);
        let error = ToolsetTestError::from(error);
        let gone = list_tools_with(&client, &mcp("http://127.0.0.1:9/mcp"))
            .await
            .unwrap_err();
        assert_eq!(error, gone.into());
        assert_eq!(
            (error.code.as_str(), error.message.as_str()),
            ("failed", TEST_FAILED)
        );
        let result = serde_json::to_string(&ToolsetTestResult {
            ok: false,
            duration_ms: 0,
            error: Some(error),
        })
        .unwrap();
        assert!(
            !result.contains("real-token") && !result.contains("xyz"),
            "{result}"
        );
    }

    /// Answers every request: a result to `Bearer {good}`, else a 401.
    async fn mcp_server_for(good: &'static str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/mcp", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut buf = [0u8; 8192];
                let read = socket.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..read]).to_lowercase();
                let signed_in = request.contains(&format!("authorization: bearer {good}\r\n"));
                let reply = if signed_in { RESULT } else { REFUSED };
                let _ = socket.write_all(reply.as_bytes()).await;
            }
        });
        url
    }

    /// The Test's retry, as `test_mcp` runs it, with `renewed` as what a renewal gives.
    async fn test_signed_in(
        url: &str,
        renewed: Result<&'static str, ToolsetTestError>,
    ) -> (Result<(), ToolsetTestError>, usize) {
        let client = reqwest::Client::new();
        let renewals = std::sync::atomic::AtomicUsize::new(0);
        let client = &client;
        let list = |token: String| {
            let mut mcp = mcp(url);
            mcp.headers
                .insert("Authorization".to_string(), format!("Bearer {token}"));
            async move { list_tools_with(client, &mcp).await }
        };
        let renew = |sent: String| {
            assert_eq!(sent, "tok-old");
            renewals.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::future::ready(renewed.map(str::to_string).map_err(TestFailure::Other))
        };
        let unauthorized = |failure: &TestFailure| *failure == TestFailure::Unauthorized;
        let answer = once_more_after_401("tok-old".to_string(), list, unauthorized, renew).await;
        (answer.map_err(Into::into), renewals.into_inner())
    }

    #[tokio::test]
    async fn a_test_renews_a_sign_in_token_the_server_refuses_once() {
        let url = mcp_server_for("tok-new").await;
        assert_eq!(test_signed_in(&url, Ok("tok-new")).await, (Ok(()), 1));
        let failed = ToolsetTestError::new("failed", TEST_FAILED);
        assert_eq!(
            test_signed_in(&url, Ok("tok-also-refused")).await,
            (Err(failed), 1)
        );
        let reconnect = ToolsetTestError::new("reconnect_required", "reconnect required");
        assert_eq!(
            test_signed_in(&url, Err(reconnect.clone())).await,
            (Err(reconnect), 1)
        );
        let accepted = mcp_server_for("tok-old").await;
        assert_eq!(test_signed_in(&accepted, Ok("tok-new")).await, (Ok(()), 0));
    }

    #[tokio::test]
    async fn a_test_renews_nothing_on_a_403_or_a_failed_connection() {
        const FORBIDDEN: &str =
            "HTTP/1.1 403 Forbidden\r\nconnection: close\r\ncontent-length: 0\r\n\r\n";
        let forbidden = mcp_server(vec![FORBIDDEN]).await;
        let failed = ToolsetTestError::new("failed", TEST_FAILED);
        for url in [forbidden.as_str(), "http://127.0.0.1:9/mcp"] {
            assert_eq!(
                test_signed_in(url, Ok("tok-new")).await,
                (Err(failed.clone()), 0),
                "{url}"
            );
        }
    }

    /// Discover's retry, as `run_discovery` runs it, against o2-ai answering `answers` by token.
    async fn discover_signed_in(
        answers: impl Fn(&str) -> Result<(), DiscoverError>,
        renewed: Result<&'static str, CodeError>,
    ) -> (Result<(), DiscoverFailure>, usize) {
        let renewals = std::sync::atomic::AtomicUsize::new(0);
        let discover = |token: String| {
            std::future::ready(answers(token.as_str()).map_err(DiscoverFailure::from))
        };
        let renew = |_: String| {
            renewals.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            std::future::ready(renewed.map(str::to_string).map_err(DiscoverFailure::from))
        };
        let answer =
            once_more_after_401("tok-old".to_string(), discover, refused_token, renew).await;
        (answer, renewals.into_inner())
    }

    #[tokio::test]
    async fn discover_renews_a_sign_in_token_the_server_refuses_once() {
        let failed = |message: &str| DiscoverError::Refused {
            code: "discovery_failed".to_string(),
            message: message.to_string(),
        };
        let only_new = |token: &str| match token {
            "tok-new" => Ok(()),
            _ => Err(failed("vendor answered HTTP 401")),
        };
        assert_eq!(
            discover_signed_in(only_new, Ok("tok-new")).await,
            (Ok(()), 1)
        );
        let (again, renewals) = discover_signed_in(only_new, Ok("tok-other")).await;
        assert_eq!(renewals, 1);
        assert!(again.unwrap_err().message.contains("HTTP 401"));
        let (reconnect, renewals) =
            discover_signed_in(only_new, Err(CodeError::ReconnectRequired)).await;
        assert_eq!(renewals, 1);
        let reconnect = reconnect.unwrap_err();
        assert_eq!(
            (reconnect.code, reconnect.message.as_str()),
            ("discovery_failed", "reconnect required")
        );
        let forbidden = |_: &str| Err(failed("vendor answered HTTP 403"));
        let (refused, renewals) = discover_signed_in(forbidden, Ok("tok-new")).await;
        assert_eq!(renewals, 0);
        assert!(refused.unwrap_err().message.contains("HTTP 403"));
        let down = |_: &str| Err(DiscoverError::Unavailable("HTTP 401".to_string()));
        assert_eq!(discover_signed_in(down, Ok("tok-new")).await.1, 0);
    }

    #[tokio::test]
    async fn a_test_never_reaches_a_private_or_metadata_address() {
        let local = mcp_server(vec![RESULT, RESULT]).await;
        for url in [
            local.as_str(),
            "http://10.0.0.5:9200/",
            "http://100.64.0.1/mcp",
            "http://169.254.169.254/latest/",
            "http://[fd00::1]/mcp",
            "http://localhost:5080/mcp",
        ] {
            let error = ToolsetTestError::from(list_mcp_tools(&mcp(url)).await.unwrap_err());
            assert_eq!(error.code, "failed", "{url}");
        }
    }

    #[tokio::test]
    async fn a_toolset_is_never_saved_with_a_private_or_metadata_url() {
        for url in [
            "http://10.0.0.5:9200/",
            "http://169.254.169.254/latest/",
            "http://localhost/",
        ] {
            let data = json!({"url": url, "headers": {}});
            let refusal = admit_url(ToolsetKind::Mcp, Some(&data)).await.unwrap_err();
            assert_eq!(refusal.status(), StatusCode::BAD_REQUEST, "{url}");
        }
        let public = json!({"url": "https://8.8.8.8/mcp", "headers": {}});
        assert!(admit_url(ToolsetKind::Mcp, Some(&public)).await.is_ok());
        assert!(admit_url(ToolsetKind::Mcp, None).await.is_ok());
    }

    #[tokio::test]
    async fn a_toolset_is_never_saved_with_a_private_token_url() {
        let with = |url| {
            json!({
                "url": "https://8.8.8.8/mcp",
                "auth": {"type": "oauth_client_credentials", "token_url": url}
            })
        };
        for url in ["https://10.0.0.5/token", "https://169.254.169.254/token"] {
            let refusal = admit_url(ToolsetKind::Mcp, Some(&with(url)))
                .await
                .unwrap_err();
            assert_eq!(refusal.status(), StatusCode::BAD_REQUEST, "{url}");
            let bytes = axum::body::to_bytes(refusal.into_body(), usize::MAX)
                .await
                .unwrap();
            assert!(
                String::from_utf8_lossy(&bytes).contains("auth.token_url"),
                "{url}"
            );
        }
        let public = with("https://8.8.8.8/token");
        assert!(admit_url(ToolsetKind::Mcp, Some(&public)).await.is_ok());
    }

    #[tokio::test]
    async fn an_unresolvable_host_is_refused_with_its_own_sentence() {
        let message = |response: Response| async move {
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            json["message"].as_str().unwrap_or_default().to_string()
        };
        let unresolvable = json!({"url": "https://no-such-host.invalid/mcp", "headers": {}});
        let refusal = admit_url(ToolsetKind::Mcp, Some(&unresolvable))
            .await
            .unwrap_err();
        assert_eq!(message(refusal).await, URL_UNRESOLVED);
        let private = json!({"url": "http://10.0.0.5/mcp", "headers": {}});
        let refusal = admit_url(ToolsetKind::Mcp, Some(&private))
            .await
            .unwrap_err();
        assert_eq!(message(refusal).await, URL_REFUSED);
        assert_eq!(
            refusal_sentence("Host x resolved to no addresses"),
            URL_UNRESOLVED
        );
    }

    #[tokio::test]
    async fn a_toolset_whose_config_does_not_parse_fails_its_test_without_a_call() {
        let toolset = OrgToolset {
            id: "t1".into(),
            org: "o".into(),
            name: "GitHub".into(),
            kind: "mcp".into(),
            description: None,
            data: Some("{}".into()),
            created_by: "a@x".into(),
            created_at: 1,
            updated_at: 1,
            enabled: true,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
            region_only: false,
            origin_region: None,
        };
        assert_eq!(
            check_toolset(&toolset).await.unwrap().code,
            "invalid_config"
        );
    }

    #[tokio::test]
    async fn a_patch_with_anything_but_the_switch_is_the_400_envelope() {
        let response = patch(
            Path(("o".to_string(), "t1".to_string())),
            Headers(UserEmail {
                user_id: "member@example.com".to_string(),
            }),
            Bytes::from_static(br#"{"enabled": false, "name": "x"}"#),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(json["code"], "invalid_request");
    }

    #[test]
    fn an_sse_answer_counts_and_an_error_answer_does_not() {
        assert!(has_jsonrpc_result(
            "event: message\ndata: {\"result\":{\"tools\":[]}}\n\n"
        ));
        assert!(!has_jsonrpc_result(r#"{"error":{"code":-1}}"#));
        assert!(!has_jsonrpc_result("<html>"));
    }

    #[test]
    fn a_tool_frame_is_credited_to_its_enabled_toolset_only() {
        let names = vec![
            named_row("t1", "GitHub", true),
            named_row("t2", "GitHub Enterprise", true),
            named_row("t3", "kubectl", true),
            named_row("t4", "Old", false),
        ];
        let usage = ToolsetUse::new("o", names);
        let frames = concat!(
            "data: {\"type\":\"tool_result\",\"tool\":\"github-enterprise_create_issue\",\"success\":true}\n",
            "data: {\"type\":\"tool_result\",\"tool\":\"github_search\",\"success\":false}\n",
            "data: {\"type\":\"tool_result\",\"tool\":\"kubectl_get\",\"success\":true}\n",
            "data: {\"type\":\"tool_result\",\"tool\":\"old_x\",\"success\":true}\n",
            "data: {\"type\":\"tool_result\",\"tool\":\"SearchSQL\",\"success\":true}\n",
            "data: {\"type\":\"tool_result\",\"tool\":\"kubectl · get\",\"success\":false}\n",
            "data: {\"type\":\"tool_result\",\"tool\":\"kubectlx · get\",\"success\":true}\n",
        );
        assert_eq!(
            usage.results(frames.as_bytes()),
            vec![
                ("t2".to_string(), true),
                ("t1".to_string(), false),
                ("t3".to_string(), true),
                ("t3".to_string(), false)
            ]
        );
    }

    #[test]
    fn a_tool_frame_of_a_numbered_toolset_is_credited_to_that_toolset() {
        let usage = ToolsetUse::new(
            "o",
            vec![
                named_row("t1", "Metrics Prod", true),
                named_row("t2", "metrics-prod", true),
            ],
        );
        let frames = concat!(
            "data: {\"type\":\"tool_result\",\"tool\":\"metrics-prod-type-1_query\",\"success\":true}\n",
            "data: {\"type\":\"tool_result\",\"tool\":\"metrics-prod_query\",\"success\":true}\n",
        );
        assert_eq!(
            usage.results(frames.as_bytes()),
            vec![("t2".to_string(), true), ("t1".to_string(), true)]
        );
    }

    #[test]
    fn a_tool_frame_split_across_chunks_is_still_credited() {
        let usage = ToolsetUse::new("o", vec![named_row("t1", "GitHub", true)]);
        let frame =
            "data: {\"type\":\"tool_result\",\"tool\":\"github_search\",\"success\":true}\n\n";
        let (head, tail) = frame.split_at(20);
        assert!(usage.results(head.as_bytes()).is_empty());
        assert_eq!(
            usage.results(tail.as_bytes()),
            vec![("t1".to_string(), true)]
        );
    }

    #[test]
    fn list_keeps_permitted_toolsets_then_applies_the_limit() {
        let toolset = |id: &str| OrgToolset {
            id: id.to_string(),
            org: "acme".to_string(),
            name: id.to_string(),
            kind: "mcp".to_string(),
            description: None,
            data: None,
            created_by: String::new(),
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
        let granted = |objects: &[&str]| objects.iter().map(|o| o.to_string()).collect::<Vec<_>>();
        let one = granted(&["ai_toolsets:t2"]);
        let two = granted(&["ai_toolsets:t3", "ai_toolsets:t2", "ai_toolsets:other"]);
        let all = granted(&["ai_toolsets:_all_acme"]);
        let other_org = granted(&["ai_toolsets:_all_beta"]);
        type Case<'a> = (&'a str, Option<&'a [String]>, Option<u64>, &'a [&'a str]);
        #[rustfmt::skip]
        let cases: [Case; 6] = [
            ("no filter", None, None, &["t1", "t2", "t3"]),
            ("one toolset granted", Some(&one), None, &["t2"]),
            ("limit counts after the filter", Some(&two), Some(1), &["t2"]),
            ("every toolset of the org", Some(&all), Some(2), &["t1", "t2"]),
            ("another org's grant", Some(&other_org), None, &[]),
            ("no grant", Some(&[]), None, &[]),
        ];
        for (case, permitted, limit, want) in cases {
            let toolsets = ["t1", "t2", "t3"].map(toolset).to_vec();
            let got = permitted_page("acme", toolsets, permitted, limit);
            let got: Vec<&str> = got.iter().map(|t| t.id.as_str()).collect();
            assert_eq!(got, want, "{case}");
        }
    }

    #[test]
    fn test_may_manage_admin_only_without_rbac() {
        let cases = [
            ("rbac on, non-admin", true, false, true),
            ("rbac on, admin", true, true, true),
            ("rbac off, non-admin", false, false, false),
            ("rbac off, admin", false, true, true),
        ];
        for (case, rbac_on, is_admin, want) in cases {
            assert_eq!(capabilities::may_manage(rbac_on, is_admin), want, "{case}");
        }
    }

    #[test]
    fn test_a_non_admin_with_update_on_the_toolset_passes_the_connect_gate_with_rbac_on() {
        // The OAuth routes already require Update on the toolset; no admin rule on top.
        assert!(capabilities::may_manage(true, false));
        assert!(!capabilities::may_manage(false, false));
    }

    #[test]
    fn test_may_discover_needs_update_on_a_saved_toolset_or_create() {
        // (case, rbac_on, is_admin, names_saved, holds_put_on_id, holds_post, want)
        #[rustfmt::skip]
        let cases = [
            ("rbac off, admin, saved", false, true, true, false, false, true),
            ("rbac off, admin, unsaved", false, true, false, false, false, true),
            ("rbac off, non-admin", false, false, false, true, true, false),
            ("rbac on, saved, update on it", true, false, true, true, false, true),
            ("rbac on, saved, only create", true, false, true, false, true, false),
            ("rbac on, unsaved, create", true, false, false, false, true, true),
            ("rbac on, unsaved, only update", true, false, false, true, false, false),
            ("rbac on, admin flag alone", true, true, false, false, false, false),
        ];
        for (case, rbac, admin, saved, put, post, want) in cases {
            assert_eq!(may_discover(rbac, admin, saved, put, post), want, "{case}");
        }
    }

    #[test]
    fn test_list_refused_only_without_any_list_grant_or_create() {
        let none: &[String] = &[];
        let one = ["ai_toolsets:t1".to_string()];
        let cases = [
            ("no list grant", "LIST", Some(none), false, true),
            ("no list grant but create", "LIST", Some(none), true, false),
            ("one toolset listed", "LIST", Some(&one[..]), false, false),
            ("every toolset", "LIST", None, false, false),
            ("empty update filter", "PUT", Some(none), false, false),
            ("empty delete filter", "DELETE", Some(none), false, false),
        ];
        for (case, permission, permitted, can_create, want) in cases {
            assert_eq!(
                list_refused(permission, permitted, can_create),
                want,
                "{case}"
            );
        }
    }

    #[test]
    fn test_list_permission_maps_to_the_grant_verb() {
        let cases = [
            (None, Some("LIST")),
            (Some("list"), Some("LIST")),
            (Some("update"), Some("PUT")),
            (Some("delete"), Some("DELETE")),
            (Some("create"), None),
            (Some("DELETE"), None),
        ];
        for (param, want) in cases {
            assert_eq!(list_permission(param), want, "{param:?}");
        }
    }

    #[tokio::test]
    async fn test_handlers_refuse_a_non_admin_without_rbac() {
        if rbac_on() || !crate::request::ai::memory::tests::meta_store().await {
            return;
        }
        let org = "gate_org".to_string();
        let member = || {
            Headers(UserEmail {
                user_id: "member@example.com".to_string(),
            })
        };
        let path = || Path((org.clone(), "ts_1".to_string()));
        let skill = ToolsetCreateRequest {
            name: "notes".to_string(),
            kind: "skill".to_string(),
            description: None,
            data: Some(json!({"content": "x"})),
            region_only: false,
        };
        let responses = [
            create(Path(org.clone()), member(), Json(skill)).await,
            get(path(), member()).await,
            delete(path(), member()).await,
            patch(path(), member(), Bytes::from_static(b"{\"enabled\":false}")).await,
            prebuilt(Path(org.clone()), member()).await,
            resync(Path(org.clone()), member()).await,
            test(path(), member()).await,
            oauth_start(path(), member()).await,
            oauth_exchange(
                path(),
                member(),
                Ok(Json(OAuthExchangeRequest {
                    code: "c".to_string(),
                    state: "s".to_string(),
                })),
            )
            .await,
            oauth_disconnect(path(), member()).await,
        ];
        for resp in responses {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }
    }

    #[test]
    fn a_viewer_sees_only_the_authorize_url_s_origin() {
        let mut toolset = ToolsetResponse::from_toolset(stored_oauth());
        toolset.data.as_mut().unwrap()["auth"]["authorize_url"] =
            json!("https://vendor.example.com/authorize?client_key=q-secret");
        hide_mcp_url(&mut toolset);
        let auth = &toolset.data.unwrap()["auth"];
        assert_eq!(auth["authorize_url"], "https://vendor.example.com");
    }

    #[tokio::test]
    async fn an_oauth_failure_is_the_toolset_error_shape_with_a_fixed_status() {
        for (error, status, code, message) in [
            (
                CodeError::NotFound,
                StatusCode::NOT_FOUND,
                "not_found",
                "the integration's connection is not available",
            ),
            (
                CodeError::NotAuthorizationCode,
                StatusCode::BAD_REQUEST,
                "not_oauth",
                "the integration's connection is not available",
            ),
            (
                CodeError::InvalidState,
                StatusCode::BAD_REQUEST,
                "invalid_state",
                "the authorization session is invalid or expired",
            ),
            (
                CodeError::Changed,
                StatusCode::CONFLICT,
                "connection_changed",
                "the connection settings changed; save them and connect again",
            ),
            (
                CodeError::OverrideDisabled,
                StatusCode::BAD_REQUEST,
                "override_disabled",
                "this installation's operator requires the shared app for this preset",
            ),
            (
                CodeError::Token(TokenError::TimedOut),
                StatusCode::BAD_REQUEST,
                "token_request_failed",
                "the token request timed out",
            ),
            (
                CodeError::Store("secret detail".into()),
                StatusCode::INTERNAL_SERVER_ERROR,
                "internal_error",
                "the connection could not be read",
            ),
        ] {
            let response = oauth_failure("acme", "t1", error);
            assert_eq!(response.status(), status, "{code}");
            assert_eq!(
                body_of(response).await,
                json!({"code": code, "message": message})
            );
        }
    }

    #[test]
    fn a_refused_sign_in_is_audited_with_its_outcome_and_no_code_state_token_or_secret() {
        let (code, state) = ("auth-code-123", "state-xyz");
        let toolset = || json!({ "toolset_id": "t1" });
        let audited = write_audit_body(toolset(), &WriteOutcome::OAuth(CodeError::InvalidState));
        assert_eq!(
            serde_json::from_str::<Value>(&audited).unwrap(),
            json!({"toolset_id": "t1", "outcome": "invalid_state"})
        );
        // The vendor's description may echo what was sent; only its `error` code is kept.
        let refused = CodeError::Token(TokenError::Refused {
            status: 400,
            detail: format!("invalid_grant: code {code} for state {state}, token tok-1, secret s3"),
        });
        let audited = write_audit_body(toolset(), &WriteOutcome::OAuth(refused));
        assert_eq!(
            serde_json::from_str::<Value>(&audited).unwrap(),
            json!({
                "toolset_id": "t1", "outcome": "token_request_failed",
                "vendor_status": 400, "vendor_error": "invalid_grant"
            })
        );
        for leaked in [code, state, "tok-1", "s3"] {
            assert!(!audited.contains(leaked), "{audited}");
        }
        let unusable = CodeError::Token(TokenError::Refused {
            status: 401,
            detail: format!("{code}: {state}"),
        });
        let audited = write_audit_body(toolset(), &WriteOutcome::OAuth(unusable));
        assert!(
            !audited.contains(code) && !audited.contains(state),
            "{audited}"
        );
        let preset = json!({ "preset_id": "slack" });
        let invalid = WriteOutcome::SharedApp(SharedAppError::Invalid("bad".into()));
        assert_eq!(
            serde_json::from_str::<Value>(&write_audit_body(preset, &invalid)).unwrap(),
            json!({"preset_id": "slack", "outcome": "invalid_request"})
        );
    }

    #[test]
    fn the_credential_type_names_the_authorization_code_variant() {
        let auth: McpAuth = serde_json::from_value(json!({
            "type": "oauth_authorization_code",
            "authorize_url": "https://v.example.com/a", "token_url": "https://v.example.com/t",
            "client_id": "c", "client_secret": "s"
        }))
        .unwrap();
        let shown = serde_json::to_value(ToolsetCredentialType::from(&auth)).unwrap();
        assert_eq!(shown, "oauth_authorization_code");
    }

    #[tokio::test]
    async fn discovery_refuses_an_unsaved_authorization_code_config() {
        let body = DiscoverRequest {
            url: Some("https://mcp.example.com/mcp".into()),
            auth: Some(json!({
                "type": "oauth_authorization_code",
                "authorize_url": "https://v.example.com/a", "token_url": "https://v.example.com/t",
                "client_id": "c", "client_secret": "s"
            })),
            ..Default::default()
        };
        let (mut entry, auth) = discover_entry(None, body).unwrap();
        assert!(matches!(auth, McpAuth::OauthAuthorizationCode(_)));
        let refused = authorize_discovery(&mut entry, &auth, None, &Redactor::for_attempt([]))
            .await
            .err()
            .unwrap();
        assert_eq!(refused.status, StatusCode::BAD_REQUEST);
        assert_eq!(refused.code, "discovery_failed");
        assert!(refused.message.contains("connect it"));
        assert!(
            !entry
                .headers
                .keys()
                .any(|h| h.eq_ignore_ascii_case("authorization"))
        );
    }

    #[tokio::test]
    async fn discovery_never_sends_a_stored_token_to_an_overridden_url() {
        let auth = json!({
            "type": "oauth_authorization_code",
            "authorize_url": "https://v.example.com/a", "token_url": "https://v.example.com/t",
            "client_id": "c", "client_secret": "s", "access_token": "tok-stored"
        });
        let mut row = stored_oauth();
        row.data =
            Some(json!({"url": "https://mcp.example.com/mcp", "auth": auth.clone()}).to_string());
        let mut overridden = auth;
        overridden["access_token"] = "***".into();
        overridden["client_secret"] = "s".into();
        let body = DiscoverRequest {
            id: Some(row.id.clone()),
            overrides: Some(
                json!({"url": "https://elsewhere.example.com/mcp", "auth": overridden}),
            ),
            ..Default::default()
        };
        let (mut entry, auth) = discover_entry(Some(&row), body).unwrap();
        assert_eq!(entry.url, "https://elsewhere.example.com/mcp");
        let refused =
            authorize_discovery(&mut entry, &auth, Some(&row), &Redactor::for_attempt([]))
                .await
                .err()
                .unwrap();
        assert_eq!(refused.code, "discovery_failed");
        assert!(refused.message.contains("connection settings changed"));
        assert!(
            !entry
                .headers
                .keys()
                .any(|h| h.eq_ignore_ascii_case("authorization"))
        );
    }
}
