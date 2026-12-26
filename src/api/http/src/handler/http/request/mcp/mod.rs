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

use axum::{
    Extension, Json,
    body::{Body, Bytes},
    extract::Path,
    http::{HeaderMap, StatusCode, header},
    response::Response,
};
use common::meta::http::HttpResponse as MetaHttpResponse;
use futures_util::StreamExt;
use openobserve_api_common::auth::delegation::{DelegatedCaller, in_autoresolve_scope};
#[cfg(feature = "enterprise")]
use openobserve_core::mcp_oauth::o2_oauth_on;
use openobserve_core::{
    authz::unavailable::{SITE_PERMISSION_CHECK, unavailable_response},
    mcp_oauth::{ACCESS_READ, McpCaller, ServiceAccountCaller, try_may_write_tools},
};
use openobserve_mcp::{
    MCP_PROTOCOL_VERSION_MODERN, MCP_SUPPORTED_PROTOCOL_VERSIONS, MCPRequest, ToolAccess,
    decode_mcp_header_value, handle_mcp_request, handle_mcp_request_stream,
    is_supported_protocol_version, ledger::Origin,
};
#[cfg(feature = "enterprise")]
use openobserve_mcp::{OAuthProtectedResourceMetadata, OAuthServerMetadata};
use serde_json::{Value, json};

/// MCP protocol version header name
const MCP_PROTOCOL_VERSION_HEADER: &str = "MCP-Protocol-Version";
/// Mirrors the JSON-RPC `method` field (required on 2026-07-28 requests)
const MCP_METHOD_HEADER: &str = "Mcp-Method";
/// Mirrors `params.name` on tools/call (required on 2026-07-28 requests)
const MCP_NAME_HEADER: &str = "Mcp-Name";

/// JSON-RPC error codes surfaced with a non-200 HTTP status per the
/// 2026-07-28 Streamable HTTP transport.
const JSONRPC_HEADER_MISMATCH: i32 = -32020;
const JSONRPC_UNSUPPORTED_PROTOCOL_VERSION: i32 = -32022;
const JSONRPC_METHOD_NOT_FOUND: i32 = -32601;
const JSONRPC_INVALID_REQUEST: i32 = -32600;

/// Who calls `/mcp`, before any permission is read.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Caller {
    Grant,
    /// An OAuth grant or token the person or an admin made read-only.
    ReadOnlyGrant,
    Run,
    Member,
}

/// The tools `/mcp` lets this request reach; only a person's permission is read, once.
/// An OpenFGA outage is a 503, never a read-only tool list.
async fn tool_access(
    org_id: &str,
    headers: &HeaderMap,
    grant: Option<&Extension<McpCaller>>,
    run: Option<&Extension<DelegatedCaller>>,
) -> Result<ToolAccess, Response> {
    let caller = match (grant, run) {
        (Some(Extension(grant)), _) if grant.access == ACCESS_READ => Caller::ReadOnlyGrant,
        (Some(_), _) => Caller::Grant,
        (None, Some(Extension(caller))) if caller.is_autoresolve_run() => Caller::Run,
        _ => Caller::Member,
    };
    let may_write = match caller {
        Caller::Member | Caller::Grant => {
            let user_id = headers.get("user_id").and_then(|v| v.to_str().ok());
            try_may_write_tools(org_id, user_id.unwrap_or_default())
                .await
                .map_err(|err| unavailable_response(SITE_PERMISSION_CHECK, err))?
        }
        Caller::Run | Caller::ReadOnlyGrant => None,
    };
    Ok(access_for(caller, may_write))
}

/// A run token reads only what its scope admits, whatever the agent in front lets through; a
/// person writes only with MCP `PUT`, through an OAuth grant too, and an unread permission is none.
fn access_for(caller: Caller, may_write: Option<bool>) -> ToolAccess {
    match (caller, may_write) {
        (Caller::Run, _) => ToolAccess::ReadOnly(run_scope),
        (Caller::ReadOnlyGrant, _) => ToolAccess::GrantReadOnly,
        (Caller::Member | Caller::Grant, Some(true)) => ToolAccess::Any,
        (Caller::Member | Caller::Grant, Some(false) | None) => ToolAccess::RoleReadOnly,
    }
}

/// Whether an AutoResolve run's token may call `method` on `path` (relative to `/api`).
fn run_scope(method: &str, path: &str) -> bool {
    axum::http::Method::from_bytes(method.as_bytes())
        .is_ok_and(|method| in_autoresolve_scope(&method, path))
}

/// Build an HTTP response carrying a JSON-RPC error body.
fn jsonrpc_error_response(
    status: StatusCode,
    id: Option<&Value>,
    code: i32,
    message: String,
    data: Option<Value>,
) -> Response {
    let mut error = json!({ "code": code, "message": message });
    if let Some(data) = data {
        error["data"] = data;
    }
    let body = json!({
        "jsonrpc": "2.0",
        "id": id.cloned().unwrap_or(Value::Null),
        "error": error,
    });
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

/// A request claiming to be the assistant's with a garbled session or approval header.
fn refused_origin(id: Option<&Value>, problem: &str) -> Response {
    jsonrpc_error_response(
        StatusCode::BAD_REQUEST,
        id,
        JSONRPC_INVALID_REQUEST,
        problem.to_string(),
        None,
    )
}

/// Autobot chat tool calls follow the org's Autobot switch; other MCP clients are not governed by
/// it.
fn assistant_call_refused(
    origin: &Origin,
    caller: Option<&Extension<DelegatedCaller>>,
    method: &str,
    autobot_on: bool,
) -> bool {
    method == "tools/call" && !autobot_on && !is_background_run(origin, caller)
}

/// RCA runs act as the org's SRE service account and AutoResolve runs carry a run token; neither
/// is an Autobot chat, so the switch does not stop their tool calls.
fn is_background_run(origin: &Origin, caller: Option<&Extension<DelegatedCaller>>) -> bool {
    caller.is_some_and(|Extension(caller)| caller.is_autoresolve_run())
        || openobserve_core::organization::is_system_service_account(&origin.user_email)
}

/// An unreadable setting counts as off.
#[cfg(feature = "enterprise")]
async fn autobot_on(org_id: &str) -> bool {
    openobserve_core::ai_chat::org_settings(org_id)
        .await
        .is_ok_and(|settings| settings.enabled)
}

#[cfg(not(feature = "enterprise"))]
async fn autobot_on(_org_id: &str) -> bool {
    true
}

/// The refusal of an Autobot chat's tool call in an org whose Autobot is off (or unreadable).
async fn refused_when_off(
    org_id: &str,
    origin: Option<&Origin>,
    caller: Option<&Extension<DelegatedCaller>>,
    request: &MCPRequest,
) -> Option<Response> {
    let origin = origin?;
    if request.method != "tools/call" {
        return None;
    }
    let on = autobot_on(org_id).await;
    assistant_call_refused(origin, caller, &request.method, on).then(|| {
        jsonrpc_error_response(
            StatusCode::OK,
            request.id.as_ref(),
            JSONRPC_INVALID_REQUEST,
            "Autobot is off for this organization".to_string(),
            None,
        )
    })
}

/// Validate the Streamable HTTP request metadata headers (dual-era).
///
/// Legacy (initialize-handshake, ≤2025-11-25) clients may omit all of these
/// headers. Modern requests — those whose body `_meta` declares a protocol
/// version — must carry `MCP-Protocol-Version`, `Mcp-Method`, and (for
/// tools/call) `Mcp-Name`, each matching the body. Per 2026-07-28:
/// header/body mismatches → 400 + HeaderMismatch (-32020); an unsupported
/// version (header or body) → 400 + UnsupportedProtocolVersionError
/// (-32022) listing the versions we support.
fn validate_mcp_headers(headers: &HeaderMap, request: &MCPRequest) -> Option<Response> {
    let id = request.id.as_ref();
    let unsupported = |requested: &str| {
        jsonrpc_error_response(
            StatusCode::BAD_REQUEST,
            id,
            JSONRPC_UNSUPPORTED_PROTOCOL_VERSION,
            "Unsupported protocol version".to_string(),
            Some(json!({
                "supported": MCP_SUPPORTED_PROTOCOL_VERSIONS,
                "requested": requested,
            })),
        )
    };
    let mismatch = |message: String| {
        jsonrpc_error_response(
            StatusCode::BAD_REQUEST,
            id,
            JSONRPC_HEADER_MISMATCH,
            message,
            None,
        )
    };

    let header_version = headers
        .get(MCP_PROTOCOL_VERSION_HEADER)
        .and_then(|v| v.to_str().ok());
    let meta_version = request.meta_protocol_version();

    if let Some(hv) = header_version {
        if !is_supported_protocol_version(hv) {
            return Some(unsupported(hv));
        }
        if let Some(mv) = meta_version
            && mv != hv
        {
            return Some(mismatch(format!(
                "Header mismatch: MCP-Protocol-Version header value '{hv}' does not match body value '{mv}'"
            )));
        }
    }
    if let Some(mv) = meta_version
        && !is_supported_protocol_version(mv)
    {
        return Some(unsupported(mv));
    }

    // Modern requests must mirror body fields into headers so that
    // intermediaries can route without parsing the body.
    if meta_version == Some(MCP_PROTOCOL_VERSION_MODERN) {
        if header_version.is_none() {
            return Some(mismatch(
                "Header mismatch: missing required MCP-Protocol-Version header".to_string(),
            ));
        }
        match headers.get(MCP_METHOD_HEADER).and_then(|v| v.to_str().ok()) {
            None => {
                return Some(mismatch(
                    "Header mismatch: missing required Mcp-Method header".to_string(),
                ));
            }
            Some(m) if m != request.method => {
                return Some(mismatch(format!(
                    "Header mismatch: Mcp-Method header value '{m}' does not match body value '{}'",
                    request.method
                )));
            }
            _ => {}
        }
        if request.method == "tools/call" {
            let body_name = request
                .params
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or_default();
            match headers
                .get(MCP_NAME_HEADER)
                .and_then(|v| v.to_str().ok())
                .map(decode_mcp_header_value)
            {
                None => {
                    return Some(mismatch(
                        "Header mismatch: missing required Mcp-Name header".to_string(),
                    ));
                }
                Some(None) => {
                    return Some(mismatch(
                        "Header mismatch: Mcp-Name header value is malformed".to_string(),
                    ));
                }
                Some(Some(name)) if name != body_name => {
                    return Some(mismatch(format!(
                        "Header mismatch: Mcp-Name header value '{name}' does not match body value '{body_name}'"
                    )));
                }
                _ => {}
            }
        }
    }

    None
}

/// The 403 for a browser page whose origin CORS doesn't allow, sent before any auth work.
pub(crate) fn refused_web_origin() -> Response {
    jsonrpc_error_response(
        StatusCode::FORBIDDEN,
        None,
        JSONRPC_INVALID_REQUEST,
        "Origin not allowed".to_string(),
        None,
    )
}

/// Handler for MCP POST requests (single request/response)
///
/// Dual-era (MCP 2025-11-25 + 2026-07-28) Streamable HTTP transport:
/// - Requests with `id` → 200 with JSON or SSE response
/// - Notifications (no `id`) → 202 Accepted, no body
/// - Validates protocol version and the 2026-07-28 request metadata headers (`Mcp-Method`,
///   `Mcp-Name`) on modern requests
/// - Maps modern JSON-RPC errors to HTTP status codes (unsupported version → 400, unknown method →
///   404)
#[utoipa::path(
    post,
    path = "/{org_id}/mcp",
    context_path = "/api",
    tag = "MCP",
    operation_id = "MCPRequest",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(MCPRequest), description = "MCP request payload", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json"),
        (status = 202, description = "Accepted (notification, no response body)"),
        (status = 400, description = "Bad Request (unsupported protocol version or header mismatch)"),
        (status = 404, description = "Not Found (unknown method, 2026-07-28 requests)"),
        (status = 500, description = "Internal Server Error"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "post"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    ),
)]
pub async fn handle_mcp_post(
    Path(org_id): Path<String>,
    caller: Option<Extension<McpCaller>>,
    headers: HeaderMap,
    run: Option<Extension<DelegatedCaller>>,
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))] service_account: Option<
        Extension<ServiceAccountCaller>,
    >,
    Json(mcp_request): Json<MCPRequest>,
) -> Response {
    let access = match tool_access(&org_id, &headers, caller.as_ref(), run.as_ref()).await {
        Ok(access) => access,
        Err(outage) => return outage,
    };
    #[cfg(feature = "enterprise")]
    let audited = called_tool(&mcp_request).and_then(|tool| {
        use openobserve_core::mcp_oauth::audit;
        match (&caller, &service_account) {
            (Some(Extension(caller)), _) => Some(audit::tool_call(
                &tool,
                &caller.grant_key,
                &caller.client_id,
            )),
            (None, Some(Extension(account))) => {
                Some(audit::service_account_tool_call(&tool, &account.email))
            }
            (None, None) => None,
        }
    });
    #[cfg_attr(not(feature = "enterprise"), allow(unused_mut))]
    let mut response = answer_mcp_post(&org_id, &headers, mcp_request, access, run.as_ref()).await;
    #[cfg(feature = "enterprise")]
    if let Some(target) = audited {
        response
            .extensions_mut()
            .insert(o2_enterprise::enterprise::common::auditor::AuditTarget {
                fleet_id: None,
                target,
            });
    }
    response
}

/// Every answer to a POST, a notification's 202 included, so the caller attaches its audit
/// target to whichever one it gets.
async fn answer_mcp_post(
    org_id: &str,
    headers: &HeaderMap,
    mcp_request: MCPRequest,
    access: ToolAccess,
    run: Option<&Extension<DelegatedCaller>>,
) -> Response {
    // Extract auth token from Authorization header
    let auth_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    // Validate protocol version and (for 2026-07-28 requests) the mirrored
    // request metadata headers before doing any work.
    if let Some(error_response) = validate_mcp_headers(headers, &mcp_request) {
        return error_response;
    }
    let modern = mcp_request.is_modern();
    // o2-ai's session header marks the assistant's calls, whose changes go to the action ledger.
    let origin = match Origin::checked(headers) {
        Ok(origin) => origin,
        Err(problem) => return refused_origin(mcp_request.id.as_ref(), problem),
    };
    if let Some(refusal) = refused_when_off(org_id, origin.as_ref(), run, &mcp_request).await {
        return refusal;
    }

    // JSON-RPC notifications (no `id`) require HTTP 202, no response body.
    // Process the notification but return 202.
    if mcp_request.id.is_none() && mcp_request.method != "initialize" {
        // Fire-and-forget: process notification asynchronously, don't wait
        let _ = handle_mcp_request(org_id, mcp_request, auth_token, origin.as_ref(), access).await;
        return Response::builder()
            .status(StatusCode::ACCEPTED)
            .body(Body::empty())
            .unwrap();
    }

    // Check Accept header to determine response format
    let accept_header = headers
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json");

    // Determine if client wants SSE streaming
    let wants_sse = accept_header.contains("text/event-stream");

    let response =
        match handle_mcp_request(org_id, mcp_request, auth_token, origin.as_ref(), access).await {
            Ok(r) => r,
            Err(e) => return mcp_failure(e),
        };

    // Per 2026-07-28, some JSON-RPC errors carry a non-200 HTTP status so
    // dual-era clients can distinguish a modern server from a legacy one.
    // Legacy responses keep 200 with the error in-band, as before.
    let status = match response.error.as_ref().map(|e| e.code) {
        Some(JSONRPC_UNSUPPORTED_PROTOCOL_VERSION) => StatusCode::BAD_REQUEST,
        Some(JSONRPC_METHOD_NOT_FOUND) if modern => StatusCode::NOT_FOUND,
        _ => StatusCode::OK,
    };

    if wants_sse && status == StatusCode::OK {
        // SSE response stream scoped to this request (single final event)
        let sse_data = format!(
            "data: {}\n\n",
            serde_json::to_string(&response).unwrap_or_default()
        );
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .header(header::CACHE_CONTROL, "no-cache")
            .header("X-Accel-Buffering", "no")
            .body(Body::from(sse_data))
            .unwrap()
    } else {
        Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(serde_json::to_string(&response).unwrap()))
            .unwrap()
    }
}

/// The cause goes to the log; the caller sees only the app's generic 500 body.
fn mcp_failure(e: impl std::fmt::Display) -> Response {
    log::error!("[MCP] request failed: {e}");
    MetaHttpResponse::internal_error("MCP request failed")
}

/// The API tool a `tools/call` runs, through `tools_call` or by a pinned tool's own name.
#[cfg(feature = "enterprise")]
fn called_tool(request: &MCPRequest) -> Option<String> {
    if request.method != "tools/call" {
        return None;
    }
    match request.params.get("name")?.as_str()? {
        "tool_search" => None,
        "tools_call" => request
            .params
            .get("arguments")?
            .get("tool")?
            .as_str()
            .map(str::to_string),
        name => Some(name.to_string()),
    }
}

/// Handler for MCP DELETE requests — session termination (MCP 2025-11-25)
///
/// Clients may DELETE the MCP endpoint to explicitly terminate a session.
/// Since O2 MCP is stateless, this always succeeds.
#[utoipa::path(
    delete,
    path = "/{org_id}/mcp",
    context_path = "/api",
    tag = "MCP",
    operation_id = "MCPSessionDelete",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 204, description = "Session terminated"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    ),
)]
pub async fn handle_mcp_delete(Path(_org_id): Path<String>) -> Response {
    // O2 MCP is stateless — no session state to clean up.
    Response::builder()
        .status(StatusCode::NO_CONTENT)
        .body(Body::empty())
        .unwrap()
}

/// Handler for MCP GET requests (streaming)
#[utoipa::path(
    get,
    path = "/{org_id}/mcp",
    context_path = "/api",
    tag = "MCP",
    operation_id = "MCPRequestStream",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
    ),
    request_body(content = inline(MCPRequest), description = "MCP request payload", content_type = "application/json"),
    responses(
        (status = 200, description = "Success (Streaming)", content_type = "application/json"),
        (status = 500, description = "Internal Server Error"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    ),
)]
pub async fn handle_mcp_get(
    Path(org_id): Path<String>,
    caller: Option<Extension<McpCaller>>,
    headers: HeaderMap,
    run: Option<Extension<DelegatedCaller>>,
    body: Bytes,
) -> Response {
    let access = match tool_access(&org_id, &headers, caller.as_ref(), run.as_ref()).await {
        Ok(access) => access,
        Err(outage) => return outage,
    };
    // Extract auth token from Authorization header
    let auth_token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    // MCP Streamable HTTP: a GET with empty body opens the server->client SSE
    // channel for server-initiated notifications. O2 never pushes
    // notifications, but per spec this channel MUST stay open — returning a
    // stream that ends immediately makes MCP clients (e.g. opencode) treat the
    // channel as dropped and reconnect in a tight ~1/sec loop. Hold the
    // connection open and emit a periodic keepalive comment until the client
    // disconnects (axum drops the stream on disconnect).
    if body.is_empty() {
        const MCP_SSE_KEEPALIVE_SECS: u64 = 30;
        // ": ...\n\n" is an SSE comment — ignored by clients, just keeps the
        // socket warm. An initial comment confirms the stream is live.
        let initial = futures_util::stream::once(async {
            Ok::<_, std::io::Error>(Bytes::from(": connected\n\n"))
        });
        let keepalive = futures_util::stream::unfold((), |_| async {
            tokio::time::sleep(std::time::Duration::from_secs(MCP_SSE_KEEPALIVE_SECS)).await;
            Some((Ok::<_, std::io::Error>(Bytes::from(": keepalive\n\n")), ()))
        });
        let body_stream = initial.chain(keepalive);
        return Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream")
            .header(header::CACHE_CONTROL, "no-cache")
            .header("X-Accel-Buffering", "no")
            .body(Body::from_stream(body_stream))
            .unwrap();
    }

    // Parse JSON from body manually (GET with body is non-standard but MCP spec allows it)
    let mcp_request: MCPRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => {
            return Response::builder()
                .status(StatusCode::BAD_REQUEST)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(format!(
                    "{{\"error\": \"Invalid JSON: {}\"}}",
                    e
                )))
                .unwrap();
        }
    };

    // Handle the request with streaming (returns SSE format)
    let origin = match Origin::checked(&headers) {
        Ok(origin) => origin,
        Err(problem) => return refused_origin(mcp_request.id.as_ref(), problem),
    };
    if let Some(refusal) =
        refused_when_off(&org_id, origin.as_ref(), run.as_ref(), &mcp_request).await
    {
        return refusal;
    }
    let stream =
        match handle_mcp_request_stream(&org_id, mcp_request, auth_token, origin.as_ref(), access)
            .await
        {
            Ok(s) => s,
            Err(e) => return mcp_failure(e),
        };

    let body_stream = stream.map(|result| result.map_err(|e| std::io::Error::other(e.to_string())));

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream")
        .header(header::CACHE_CONTROL, "no-cache")
        .header("X-Accel-Buffering", "no")
        .body(Body::from_stream(body_stream))
        .unwrap()
}

/// Lets a cancelled or abandoned MCP read stop its search on every querier.
#[cfg(feature = "enterprise")]
pub fn register_search_cancel() {
    openobserve_mcp::cancel::set_search_cancel(cancel_search);
}

#[cfg(feature = "enterprise")]
fn cancel_search(org_id: String, trace_id: String) -> futures_util::future::BoxFuture<'static, ()> {
    Box::pin(async move {
        use openobserve_api_search::search::query_manager::cancel_in_cluster;
        if let Err(e) = cancel_in_cluster(&org_id, &trace_id).await {
            log::warn!("[trace_id {trace_id}] MCP cancel did not stop the search: {e}");
        }
    })
}

/// Handler for OAuth 2.0 Authorization Server Metadata (Enterprise)
/// RFC 8414: https://datatracker.ietf.org/doc/html/rfc8414
/// Public (no auth) — describes the Dex authorization server, 404 when Dex is off.
#[cfg(feature = "enterprise")]
pub async fn oauth_authorization_server_metadata() -> Response {
    if !oauth_discovery_available().await {
        return oauth_discovery_unavailable();
    }

    let metadata = if o2_oauth_on() {
        match openobserve_core::mcp_oauth::keys::o2_issuer() {
            Some(issuer) => OAuthServerMetadata::build_o2(&issuer),
            None => return oauth_discovery_unavailable(),
        }
    } else {
        OAuthServerMetadata::build(&o2_dex::config::get_config().dex_url)
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_string(&metadata).unwrap()))
        .unwrap()
}

/// Handler for OAuth 2.0 Authorization Server Metadata (Non-Enterprise)
/// RFC 8414: https://datatracker.ietf.org/doc/html/rfc8414
/// This endpoint provides discovery information for OAuth clients
#[cfg(not(feature = "enterprise"))]
pub async fn oauth_authorization_server_metadata() -> Response {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::to_string(&serde_json::json!({
                "error": "OAuth discovery is only available in enterprise edition"
            }))
            .unwrap(),
        ))
        .unwrap()
}

/// Mirrors the UI's `sso_enabled`, so discovery never advertises OAuth the UI hides.
#[cfg(feature = "enterprise")]
async fn oauth_discovery_available() -> bool {
    oauth_discovery_open(o2_dex::config::get_config().dex_enabled || o2_oauth_on()).await
}

#[cfg(feature = "enterprise")]
async fn oauth_discovery_open(dex_enabled: bool) -> bool {
    dex_enabled && !o2_enterprise::enterprise::license::block_feature_for_report_failure().await
}

#[cfg(feature = "enterprise")]
fn oauth_discovery_unavailable() -> Response {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::to_string(&serde_json::json!({
                "error": "OAuth discovery requires Dex to be enabled and licensed features unblocked"
            }))
            .unwrap(),
        ))
        .unwrap()
}

/// Extract the org id from an RFC 9728 resource path of the form
/// `api/{org_id}/mcp`, returning `None` for any other shape.
///
/// The org id must be an opaque alphanumeric token: the value is echoed back in
/// the metadata document (and, for the 401 challenge, into a quoted header
/// parameter), so anything else is rejected rather than escaped.
#[cfg(any(feature = "enterprise", test))]
fn parse_mcp_resource_org(resource_path: &str) -> Option<&str> {
    let mut segments = resource_path.trim_matches('/').split('/');
    if segments.next()? != "api" {
        return None;
    }
    let org_id = segments.next()?;
    if segments.next()? != "mcp" || segments.next().is_some() {
        return None;
    }
    let valid = !org_id.is_empty()
        && org_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    valid.then_some(org_id)
}

/// Handler for OAuth 2.0 Protected Resource Metadata (Enterprise)
/// RFC 9728: https://datatracker.ietf.org/doc/html/rfc9728
/// Public (no auth) — points MCP clients at the Dex authorization server.
#[cfg(feature = "enterprise")]
#[utoipa::path(
    get,
    path = "/.well-known/oauth-protected-resource/{resource_path}",
    context_path = "",
    tag = "MCP",
    operation_id = "OAuthProtectedResourceMetadata",
    responses((status = 200, description = "Success", content_type = "application/json")),
    extensions(("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn oauth_protected_resource_metadata(Path(resource_path): Path<String>) -> Response {
    // RFC 9728 requires `authorization_servers` to name a live server, so this must go silent too.
    if !oauth_discovery_available().await {
        return oauth_discovery_unavailable();
    }

    let cfg = config::get_config();
    let o2_issuer = if o2_oauth_on() {
        match openobserve_core::mcp_oauth::keys::o2_issuer() {
            Some(issuer) => Some(issuer),
            None => return oauth_discovery_unavailable(),
        }
    } else {
        None
    };
    let o2_base = o2_issuer
        .clone()
        .unwrap_or_else(|| format!("{}{}", cfg.common.web_url, cfg.common.base_uri));
    let o2_base = o2_base.trim_end_matches('/');

    // `resource_path` is the RFC 9728 §3.1 suffix and is fully caller-controlled.
    // It is echoed into `resource`, which clients use as the RFC 8707 audience,
    // so reconstruct it from a recognised `api/{org}/mcp` shape instead of
    // reflecting arbitrary text. Anything else describes no resource we serve.
    let resource = match parse_mcp_resource_org(&resource_path) {
        Some(org) => format!("{o2_base}/api/{org}/mcp"),
        // Bare-root probe (empty suffix): advertise the deployment itself.
        None if resource_path.trim_matches('/').is_empty() => o2_base.to_string(),
        None => {
            return Response::builder()
                .status(StatusCode::NOT_FOUND)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(
                    serde_json::to_string(&serde_json::json!({
                        "error": "no protected resource metadata for that path"
                    }))
                    .unwrap(),
                ))
                .unwrap();
        }
    };

    let metadata = match &o2_issuer {
        Some(issuer) => OAuthProtectedResourceMetadata::build_o2(&resource, issuer),
        None => {
            OAuthProtectedResourceMetadata::build(&resource, &o2_dex::config::get_config().dex_url)
        }
    };
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(serde_json::to_string(&metadata).unwrap()))
        .unwrap()
}

/// Handler for OAuth 2.0 Protected Resource Metadata (Non-Enterprise)
#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/.well-known/oauth-protected-resource/{resource_path}",
    context_path = "",
    tag = "MCP",
    operation_id = "OAuthProtectedResourceMetadata",
    responses((status = 404, description = "Not Found - enterprise only", content_type = "application/json")),
    extensions(("x-o2-mcp" = json!({"enabled": false})))
)]
pub async fn oauth_protected_resource_metadata(Path(_resource_path): Path<String>) -> Response {
    Response::builder()
        .status(StatusCode::NOT_FOUND)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(
            serde_json::to_string(&serde_json::json!({
                "error": "OAuth discovery is only available in enterprise edition"
            }))
            .unwrap(),
        ))
        .unwrap()
}

/// Bare-root probe: some clients GET `/.well-known/oauth-protected-resource` with no suffix.
/// Delegates with an empty resource path (resource then = the O2 base + "/").
#[cfg(feature = "enterprise")]
pub async fn oauth_protected_resource_metadata_root() -> Response {
    oauth_protected_resource_metadata(Path(String::new())).await
}

#[cfg(not(feature = "enterprise"))]
pub async fn oauth_protected_resource_metadata_root() -> Response {
    oauth_protected_resource_metadata(Path(String::new())).await
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn assistant_origin(user_email: &str) -> Origin {
        Origin {
            user_email: user_email.to_string(),
            session_id: "0190a3c4-7d2e-7a10-9b3c-1f2e3d4c5b6a".to_string(),
            turn_id: None,
            approval: None,
        }
    }

    fn delegated(scope: &str) -> Extension<DelegatedCaller> {
        Extension(DelegatedCaller {
            link_id: "run-1".to_string(),
            installation_id: String::new(),
            org: "default".to_string(),
            jti: "jti-1".to_string(),
            scope: scope.to_string(),
        })
    }

    #[test]
    fn chat_tool_calls_stop_when_autobot_is_off() {
        let chat = assistant_origin("person@example.com");
        assert!(assistant_call_refused(&chat, None, "tools/call", false));
        assert!(!assistant_call_refused(&chat, None, "tools/call", true));
        assert!(!assistant_call_refused(&chat, None, "tools/list", false));
        let slack = delegated(config::utils::delegation::SCOPE_SLACK_ACTION);
        assert!(assistant_call_refused(
            &chat,
            Some(&slack),
            "tools/call",
            false
        ));
    }

    #[test]
    fn rca_and_autoresolve_tool_calls_pass_when_autobot_is_off() {
        let sre = format!(
            "{}default{}",
            config::meta::user::SRE_AGENT_EMAIL_PREFIX,
            config::meta::user::SRE_AGENT_EMAIL_SUFFIX
        );
        let rca = assistant_origin(&sre);
        assert!(!assistant_call_refused(&rca, None, "tools/call", false));
        let run = delegated(config::utils::delegation::SCOPE_AUTORESOLVE);
        let autoresolve = assistant_origin("person@example.com");
        assert!(!assistant_call_refused(
            &autoresolve,
            Some(&run),
            "tools/call",
            false
        ));
    }

    #[tokio::test]
    async fn non_assistant_calls_are_never_refused() {
        let call = modern_request("tools/call", Some("list_streams"));
        assert!(
            refused_when_off("default", None, None, &call)
                .await
                .is_none()
        );
    }

    /// The tool registry is set once per process, and several tests here need it.
    fn init_tools() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(|| {
            let api = crate::handler::http::router::openapi::mcp_spec();
            openobserve_mcp::tools::init_mcp_tools(&api).unwrap();
        });
    }

    fn ping_request() -> MCPRequest {
        MCPRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(1)),
            method: "ping".to_string(),
            params: Value::Null,
        }
    }

    /// A 2026-07-28 request: protocol version in `_meta`, plus `name` for tools/call
    fn modern_request(method: &str, name: Option<&str>) -> MCPRequest {
        let mut params = json!({
            "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
        });
        if let Some(name) = name {
            params["name"] = json!(name);
            params["arguments"] = json!({});
        }
        MCPRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(1)),
            method: method.to_string(),
            params,
        }
    }

    /// Matching 2026-07-28 request metadata headers
    fn modern_headers(method: &str, name: Option<&str>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(MCP_PROTOCOL_VERSION_HEADER, "2026-07-28".parse().unwrap());
        headers.insert(MCP_METHOD_HEADER, method.parse().unwrap());
        if let Some(name) = name {
            headers.insert(MCP_NAME_HEADER, name.parse().unwrap());
        }
        headers
    }

    #[tokio::test]
    async fn post_ping_is_available() {
        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            HeaderMap::new(),
            None,
            None,
            Json(ping_request()),
        )
        .await;

        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn post_rejects_unsupported_protocol_version() {
        let mut headers = HeaderMap::new();
        headers.insert(MCP_PROTOCOL_VERSION_HEADER, "unsupported".parse().unwrap());

        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            headers,
            None,
            None,
            Json(ping_request()),
        )
        .await;

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        // A failure inside MCP answers the app's generic 500; its cause stays in the log.
        let failed = mcp_failure(anyhow::anyhow!("pool timed out at 10.0.0.7"));
        assert_eq!(failed.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let body = axum::body::to_bytes(failed.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body, json!({"code": 500, "message": "MCP request failed"}));
    }

    #[tokio::test]
    async fn legacy_version_header_is_accepted() {
        let mut headers = HeaderMap::new();
        headers.insert(MCP_PROTOCOL_VERSION_HEADER, "2025-11-25".parse().unwrap());

        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            headers,
            None,
            None,
            Json(ping_request()),
        )
        .await;

        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn modern_server_discover_is_available() {
        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            modern_headers("server/discover", None),
            None,
            None,
            Json(modern_request("server/discover", None)),
        )
        .await;

        assert_eq!(response.status(), StatusCode::OK);
    }

    #[tokio::test]
    async fn modern_request_without_version_header_is_rejected() {
        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            HeaderMap::new(),
            None,
            None,
            Json(modern_request("server/discover", None)),
        )
        .await;

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn modern_request_missing_mcp_method_header_is_rejected() {
        let mut headers = modern_headers("server/discover", None);
        headers.remove(MCP_METHOD_HEADER);

        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            headers,
            None,
            None,
            Json(modern_request("server/discover", None)),
        )
        .await;

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn modern_tools_call_with_mismatched_name_header_is_rejected() {
        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            modern_headers("tools/call", Some("other_tool")),
            None,
            None,
            Json(modern_request("tools/call", Some("tool_search"))),
        )
        .await;

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn version_header_body_mismatch_is_rejected() {
        let mut headers = modern_headers("server/discover", None);
        headers.insert(MCP_PROTOCOL_VERSION_HEADER, "2025-11-25".parse().unwrap());

        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            headers,
            None,
            None,
            Json(modern_request("server/discover", None)),
        )
        .await;

        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn modern_unknown_method_returns_not_found() {
        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            modern_headers("bogus/method", None),
            None,
            None,
            Json(modern_request("bogus/method", None)),
        )
        .await;

        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn delete_session_is_available() {
        let response = handle_mcp_delete(Path("default".to_string())).await;

        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }

    #[tokio::test]
    async fn oss_openapi_initializes_mcp_tools() {
        init_tools();

        let tools = openobserve_mcp::tools::get_mcp_tools();
        assert!(!tools.is_empty());
        // stream-scoped time range stays an MCP tool; the org-level one opted out
        assert!(tools.iter().any(|tool| tool.name == "GetTraceTimeRange"));
        assert!(tools.iter().all(|tool| tool.name != "GetOrgTraceTimeRange"));
        for name in [
            "GetDbMonitoringDatabases",
            "GetDbMonitoringQueries",
            "GetDbMonitoringQueryInsights",
            "GetDbMonitoringInstanceMetrics",
        ] {
            let tool = tools
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("{name} is not an MCP tool"));
            assert_eq!(tool.category.as_deref(), Some("db_monitoring"), "{name}");
        }
        for (name, params) in [
            (
                "GetDbMonitoringQueryHistory",
                &["system", "instance", "namespace", "env", "service"][..],
            ),
            (
                "GetDbMonitoringQueries",
                &["baseline_start_time", "baseline_end_time"][..],
            ),
        ] {
            let tool = tools.iter().find(|tool| tool.name == name).unwrap();
            for param in params {
                assert!(
                    tool.input_schema["properties"].get(param).is_some(),
                    "{name} cannot express {param}"
                );
            }
        }
        // User changes are opted out of MCP in every edition.
        assert!(tools.iter().all(|tool| tool.name != "UserUpdate"));
        for (name, fields) in [
            ("CreateAlert", &["name", "folder_id"][..]),
            (
                "SetFleetDesired",
                &["config", "version", "verify", "auto_rollback"][..],
            ),
        ] {
            let tool = tools
                .iter()
                .find(|tool| tool.name == name)
                .unwrap_or_else(|| panic!("{name} is not an MCP tool"));
            let body = &tool.input_schema["properties"]["request_body"];
            for field in fields {
                assert!(
                    body["properties"].get(field).is_some(),
                    "{name} cannot express {field}"
                );
            }
        }

        // A body naming only some of the optional fields must pass request validation.
        let set_desired = openobserve_mcp::tools::get_tool_metadata("SetFleetDesired").unwrap();
        for optional in [
            serde_json::json!({"verify": true}),
            serde_json::json!({"auto_rollback": true}),
        ] {
            let mut body = serde_json::json!({"config": "c", "version": 1});
            body.as_object_mut()
                .unwrap()
                .extend(optional.as_object().unwrap().clone());
            let arguments = serde_json::json!({
                "org_id": "default",
                "fleet_id": "f",
                "request_body": body,
            });
            let result = openobserve_mcp::tools::get_shared_http_client()
                .execute_tool_call(&set_desired, &arguments)
                .await;
            if let Err(error) = result {
                assert!(
                    !format!("{error:?}").starts_with("Validation"),
                    "SetFleetDesired refused {body}: {error}"
                );
            }
        }
    }

    #[test]
    fn create_alert_tool_accepts_numeric_and_string_thresholds() {
        init_tools();

        let create = openobserve_mcp::tools::get_tool_metadata("CreateAlert").unwrap();
        let validator = jsonschema::validator_for(&create.parameters).unwrap();
        for value in [json!(0), json!(2.5), json!("x")] {
            let threshold = json!({"column": "value", "operator": ">=", "value": value});
            let body = json!({
                "name": "a",
                "stream_type": "metrics",
                "stream_name": "m",
                "query_condition": {
                    "type": "promql",
                    "promql": "up",
                    "promql_condition": threshold,
                    "aggregation": {"function": "avg", "having": threshold},
                },
                "trigger_condition": {"period": 1, "threshold": 1, "frequency": 1, "silence": 1},
                "destinations": ["d"],
            });
            let arguments = json!({"org_id": "default", "request_body": body});
            let errors: Vec<_> = validator
                .iter_errors(&arguments)
                .map(|error| error.to_string())
                .collect();
            assert!(errors.is_empty(), "CreateAlert refused {value}: {errors:?}");
        }
    }

    #[tokio::test]
    async fn a_run_token_cannot_call_a_change_tool() {
        use openobserve_mcp::tools::{get_tool_metadata, is_read_only};

        init_tools();
        let read = |name: &str| is_read_only(&get_tool_metadata(name).unwrap());
        let reads = ["SearchSQL", "StreamList", "CreateDashboard"];
        assert_eq!(reads.map(read), [true, true, false]);

        let run = DelegatedCaller {
            link_id: "r1".to_string(),
            installation_id: String::new(),
            org: "default".to_string(),
            jti: "j1".to_string(),
            scope: config::utils::delegation::SCOPE_AUTORESOLVE.to_string(),
        };
        let mut request = ping_request();
        request.method = "tools/call".to_string();
        request.params =
            json!({"name": "tools_call", "arguments": {"tool": "CreateDashboard", "args": {}}});
        let response = handle_mcp_post(
            Path("default".to_string()),
            None,
            HeaderMap::new(),
            Some(Extension(run)),
            None,
            Json(request),
        )
        .await;
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            body["error"]["message"],
            "OpenObserve changes are not available to AutoResolve."
        );
    }

    #[test]
    fn mcp_put_decides_write_tools_for_members_and_oauth_callers() {
        use Caller::{Grant, Member, ReadOnlyGrant, Run};
        for (case, caller, may_write, access) in [
            (
                "run token",
                Run,
                Some(true),
                ToolAccess::ReadOnly(run_scope),
            ),
            ("member with PUT", Member, Some(true), ToolAccess::Any),
            ("grant with PUT", Grant, Some(true), ToolAccess::Any),
            (
                "member without PUT",
                Member,
                Some(false),
                ToolAccess::RoleReadOnly,
            ),
            (
                "grant without PUT",
                Grant,
                Some(false),
                ToolAccess::RoleReadOnly,
            ),
            ("failed lookup", Member, None, ToolAccess::RoleReadOnly),
            ("grant failed lookup", Grant, None, ToolAccess::RoleReadOnly),
            (
                "read-only grant with PUT",
                ReadOnlyGrant,
                Some(true),
                ToolAccess::GrantReadOnly,
            ),
        ] {
            assert_eq!(
                std::mem::discriminant(&access_for(caller, may_write)),
                std::mem::discriminant(&access),
                "{case}"
            );
        }
    }

    // The Security tools come from the MCP-only spec part, so only the registry shows them.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_security_tools_are_reads_a_read_only_member_finds() {
        init_tools();
        config::cache_stored_grpc_token("instance");
        let security: Vec<_> = openobserve_mcp::tools::get_mcp_tools()
            .into_iter()
            .filter(|tool| tool.category.as_deref() == Some("security"))
            .collect();
        assert_eq!(security.len(), 15, "{security:?}");
        assert!(
            security
                .iter()
                .any(|tool| tool.name == "GetSecurityEntityRisk"),
            "the entity risk read is a tool"
        );
        for tool in &security {
            assert_eq!(
                tool.annotations,
                Some(json!({"readOnlyHint": true, "destructiveHint": false})),
                "{}",
                tool.name
            );
            assert!(!tool.requires_confirmation && !tool.pinned, "{}", tool.name);
        }
        let timeline = openobserve_mcp::tools::get_mcp_tools()
            .into_iter()
            .find(|tool| tool.name == "GetIncidentEvents")
            .expect("the case timeline is a tool");
        assert_eq!(timeline.category.as_deref(), Some("alerts"));

        let search = json!({"name": "tool_search", "arguments": {"query": "security entities", "limit": 20}});
        let found = answer(ToolAccess::RoleReadOnly, "tools/call", search).await;
        let text = found["result"]["content"][0]["text"].as_str().unwrap();
        let found: Value = serde_json::from_str(text).unwrap();
        let names: Vec<&str> = found["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|tool| tool["name"].as_str())
            .collect();
        assert!(names.contains(&"ListSecurityEntities"), "{names:?}");
    }

    // An empty list must stay distinguishable from a disabled, unreadable or unknown source.
    #[cfg(feature = "enterprise")]
    #[test]
    fn security_tools_keep_their_availability_fields() {
        use openobserve_mcp::{response_filter::filter_response, types::DetailLevel};
        init_tools();
        let cases = [
            (
                "ListSecurityAudit",
                json!({"audit_enabled": false, "start_time": 1, "end_time": 2, "events": [], "total": 0}),
                "audit_enabled",
            ),
            (
                "ListSecuritySources",
                json!({"streams": [], "sources": [], "suggestions": [], "notices": [], "streams_readable": false}),
                "streams_readable",
            ),
            (
                "ListSecurityIntelLists",
                json!({"lists": [{"name": "ioc", "docs": 3, "created_at": 1, "feed": null, "feed_unknown": true}]}),
                "feed_unknown",
            ),
        ];
        for (tool, body, field) in cases {
            for detail in [DetailLevel::Summary, DetailLevel::Full] {
                let filtered: Value =
                    serde_json::from_str(&filter_response(tool, &body.to_string(), &detail))
                        .unwrap();
                assert!(
                    filtered.to_string().contains(&format!("\"{field}\":")),
                    "{tool} {detail} lost {field}: {filtered}"
                );
            }
        }
    }

    /// One JSON-RPC request answered for `access`, as the parsed response body.
    async fn answer(access: ToolAccess, method: &str, params: Value) -> Value {
        let request = MCPRequest {
            jsonrpc: "2.0".to_string(),
            id: Some(json!(1)),
            method: method.to_string(),
            params,
        };
        let response = answer_mcp_post("default", &HeaderMap::new(), request, access, None).await;
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[tokio::test]
    async fn a_member_without_mcp_put_lists_and_runs_only_reads() {
        init_tools();
        config::cache_stored_grpc_token("instance");
        let access = ToolAccess::RoleReadOnly;
        let writes = |tools: &Value| -> Vec<String> {
            let names = tools.as_array().unwrap().iter();
            names
                .filter_map(|tool| tool["name"].as_str())
                .filter(|name| !["tool_search", "tools_call"].contains(name))
                .filter(|name| {
                    openobserve_mcp::tools::tool_class(name).is_none_or(|c| !c.read_only)
                })
                .map(str::to_string)
                .collect()
        };
        let listed = answer(access, "tools/list", json!({})).await;
        assert!(writes(&listed["result"]["tools"]).is_empty(), "{listed}");
        let search =
            json!({"name": "tool_search", "arguments": {"query": "dashboard", "limit": 20}});
        let found = answer(access, "tools/call", search).await;
        let text = found["result"]["content"][0]["text"].as_str().unwrap();
        let found: Value = serde_json::from_str(text).unwrap();
        assert!(!found["tools"].as_array().unwrap().is_empty(), "{found}");
        assert!(writes(&found["tools"]).is_empty(), "{found}");

        let call =
            |tool: &str| json!({"name": "tools_call", "arguments": {"tool": tool, "args": {}}});
        let write = answer(access, "tools/call", call("CreateDashboard")).await;
        assert_eq!(
            write["error"]["message"],
            "This tool changes data, and your role can only read through MCP.",
            "{write}"
        );
        let read = answer(access, "tools/call", call("StreamList")).await;
        assert!(read["error"].is_null(), "{read}");
    }

    #[tokio::test]
    async fn a_run_lists_finds_and_runs_only_the_reads_its_scope_admits() {
        init_tools();
        config::cache_stored_grpc_token("instance");
        let access = access_for(Caller::Run, None);
        let names = |tools: &Value| -> Vec<String> {
            let tools = tools.as_array().unwrap().iter();
            tools
                .filter_map(|tool| tool["name"].as_str().map(str::to_string))
                .collect()
        };
        let listed = names(&answer(access, "tools/list", json!({})).await["result"]["tools"]);
        assert!(listed.iter().any(|name| name == "StreamList"), "{listed:?}");
        #[cfg(feature = "enterprise")]
        assert!(
            !listed.iter().any(|name| name == "list_toolsets"),
            "{listed:?}"
        );

        let search = |query: &str| json!({"name": "tool_search", "arguments": {"query": query, "limit": 20}});
        let found = answer(access, "tools/call", search("list destinations")).await;
        let found: Value =
            serde_json::from_str(found["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        let found = names(&found["tools"]);
        assert!(
            !found.iter().any(|name| name == "ListDestinations"),
            "{found:?}"
        );

        let call =
            |tool: &str| json!({"name": "tools_call", "arguments": {"tool": tool, "args": {}}});
        let kept_out = answer(access, "tools/call", call("ListDestinations")).await;
        assert_eq!(
            kept_out["error"]["message"], "This tool is not available to AutoResolve.",
            "{kept_out}"
        );
        let read = answer(access, "tools/call", call("StreamList")).await;
        assert!(read["error"].is_null(), "{read}");
    }

    #[test]
    fn parse_mcp_resource_org_accepts_only_the_mcp_shape() {
        assert_eq!(parse_mcp_resource_org("api/default/mcp"), Some("default"));
        assert_eq!(parse_mcp_resource_org("/api/default/mcp/"), Some("default"));
        assert_eq!(
            parse_mcp_resource_org("api/3GjLqZseGw8M8qmh6zEx7dgGUTY/mcp"),
            Some("3GjLqZseGw8M8qmh6zEx7dgGUTY")
        );

        // Anything that is not exactly `api/{org}/mcp`, or whose org is not an
        // opaque token, describes no resource we serve.
        for bad in [
            "",
            "api/default",
            "api/default/mcp/extra",
            "other/default/mcp",
            "api//mcp",
            "https://evil.com/mcp",
            "api/https://evil.com/mcp",
            "api/../../evil/mcp",
            r#"api/x",Basic,realm="phish/mcp"#,
            "api/e vil/mcp",
        ] {
            assert_eq!(parse_mcp_resource_org(bad), None, "should reject {bad:?}");
        }
    }

    #[tokio::test]
    async fn protected_resource_metadata_responds() {
        let response = oauth_protected_resource_metadata(Path("api/default/mcp".to_string())).await;
        // Enterprise: 200; OSS build: 404. Either is a valid, non-panicking response.
        assert!(response.status() == StatusCode::OK || response.status() == StatusCode::NOT_FOUND);
    }

    /// The 401 challenge and RFC 9728 doc both go silent with Dex off; RFC 8414 must too.
    #[tokio::test]
    async fn oauth_discovery_endpoints_agree_on_availability() {
        let protected_resource =
            oauth_protected_resource_metadata(Path("api/default/mcp".to_string()))
                .await
                .status();
        let authorization_server = oauth_authorization_server_metadata().await.status();

        assert_eq!(
            protected_resource, authorization_server,
            "RFC 8414 and RFC 9728 discovery must both be served or both be absent"
        );
    }

    #[cfg(feature = "enterprise")]
    fn report_grace_license(now: i64, active: bool) -> o2_enterprise::enterprise::license::License {
        serde_json::from_value(serde_json::json!({
            "version":2,"license_id":"grace-authz","installation_id":"*","active":true,
            "created_at":now-1_000_000,"expires_at":now+86_400_000_000i64,"msv":"0.0.0",
            "company":"Test Co","address":"1 Test Way","contact_name":"Test User",
            "contact_email":"test@example.com","additional_emails":[],"base_urls":[],
            "limits":{"Ingestion":{"typ":"PerDayCount","value":100}},"company_id":"test",
            "environment_type":"online","limit_breach_allowed_count":0,
            "allow_search_after_limit_exceeded":false,"validator_url":"","validator_auth":"",
            "no_usage_report_allowed_duration":1,
            "waivers":[{"id":"g","type":"report_grace","starts_at":now-3_600_000_000i64,
                "ends_at":if active {now+3_600_000_000i64} else {now-1}}]
        }))
        .unwrap()
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn an_oauth_or_service_account_tool_call_is_audited() {
        use o2_enterprise::enterprise::common::auditor::AuditTarget;

        init_tools();
        let caller = McpCaller {
            org: "default".to_string(),
            user_id: "u".to_string(),
            email: "u@example.com".to_string(),
            grant_key: "g".to_string(),
            client_id: "c".to_string(),
            access: openobserve_core::mcp_oauth::ACCESS_ROLE,
            role: config::meta::user::UserRole::Editor,
            is_external: false,
        };
        let account = ServiceAccountCaller {
            email: "sa@example.com".to_string(),
        };
        for (grant, service_account, audited) in [
            (
                Some(caller),
                None,
                "mcp_tool_call tool=NoSuchTool grant=g client=c",
            ),
            (
                None,
                Some(account),
                "mcp_tool_call tool=NoSuchTool account=sa@example.com",
            ),
        ] {
            for id in [Some(json!(1)), None] {
                let request = MCPRequest {
                    jsonrpc: "2.0".to_string(),
                    id: id.clone(),
                    method: "tools/call".to_string(),
                    params: json!({"name": "NoSuchTool", "arguments": {}}),
                };
                let response = handle_mcp_post(
                    Path("default".to_string()),
                    grant.clone().map(Extension),
                    HeaderMap::new(),
                    None,
                    service_account.clone().map(Extension),
                    Json(request),
                )
                .await;
                let target = response.extensions().get::<AuditTarget>();
                assert_eq!(
                    target.map(|t| t.target.as_str()),
                    Some(audited),
                    "{audited} id {id:?}"
                );
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn report_grace_mcp_oauth_discovery_available_only_during_grace() {
        use o2_enterprise::enterprise::license::{
            TEST_STATICS_LOCK, replace_license_for_tests, set_last_reported_timestamp_for_tests,
        };
        let held = TEST_STATICS_LOCK.lock().await;
        let previous_ts = o2_enterprise::enterprise::license::last_reported_timestamp().await;
        let now = chrono::Utc::now().timestamp_micros();
        let previous = replace_license_for_tests(
            &held,
            Some(("grace".into(), report_grace_license(now, true))),
        )
        .await;
        set_last_reported_timestamp_for_tests(&held, now - 86_400_000_000i64);
        let dex_enabled = o2_dex::config::get_config().dex_enabled;
        let mut seen = Vec::new();
        for active in [true, false] {
            replace_license_for_tests(
                &held,
                Some(("grace".into(), report_grace_license(now, active))),
            )
            .await;
            seen.push((
                active,
                dex_enabled || o2_oauth_on(),
                oauth_discovery_open(true).await,
                oauth_discovery_open(false).await,
                oauth_authorization_server_metadata().await.status(),
                oauth_protected_resource_metadata(Path("api/default/mcp".into()))
                    .await
                    .status(),
            ));
        }
        // restored before asserting, so a failure here leaves no state for other tests
        replace_license_for_tests(&held, previous).await;
        set_last_reported_timestamp_for_tests(&held, previous_ts);
        for (active, issuer, with_dex, without_dex, server, resource) in seen {
            assert_eq!(with_dex, active, "grace active: {active}");
            assert!(!without_dex, "grace active: {active}");
            let expected = if active && issuer {
                StatusCode::OK
            } else {
                StatusCode::NOT_FOUND
            };
            assert_eq!(
                (server, resource),
                (expected, expected),
                "grace active: {active}"
            );
        }
    }
}
