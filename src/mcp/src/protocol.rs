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

use std::str::FromStr;

use anyhow::{Result, anyhow};
use config::{
    meta::{
        agent_format,
        search::{OutputFormat, Response as SearchResponse},
    },
    utils::{mcp_marker, secret_redact},
};
use rmcp_openapi::error::{NetworkErrorCategory, ToolCallError, ToolCallExecutionError};
use serde_json::{Value, json};

use super::{
    approval, cancel,
    ledger::{self, Origin},
    response_filter::filter_response,
    tools::{
        find_tool_metadata, get_pinned_tools, get_shared_http_client, get_tool_metadata,
        is_read_only, requires_confirmation, tool_search,
    },
    types::*,
};

/// Answer given to tool calls when the MCP tool registry was never built.
const MCP_DISABLED_MESSAGE: &str = "MCP is disabled on this node (ZO_MCP_ENABLED=false)";
const READ_ONLY_REFUSAL: &str = "OpenObserve changes are not available to AutoResolve.";
const RUN_SCOPE_REFUSAL: &str = "This tool is not available to AutoResolve.";
const ROLE_READ_REFUSAL: &str = "This tool changes data, and your role can only read through MCP.";
const GRANT_READ_REFUSAL: &str = "This connection is read-only. To make changes, reconnect the app and choose What your role allows, or ask an admin of your organization if you can't choose it.";

/// The JSON-RPC error a cancelled request ends with; MCP sets none, so this is LSP's.
const REQUEST_CANCELLED_RPC_CODE: i32 = -32800;
/// Largest upstream text a tool result carries; more would swamp most models' context windows.
pub(crate) const MAX_TOOL_RESULT_BYTES: usize = 1024 * 1024;
const SQL_SIZE_HINT: &str = "For SQL, aggregate (GROUP BY, histogram) or select fewer fields.";

/// A failed request, carrying the JSON-RPC code the client should see.
#[derive(Debug)]
struct RpcError {
    code: MCPErrorCode,
    message: String,
    data: Option<Value>,
}

impl RpcError {
    fn invalid_params(message: String) -> Self {
        Self {
            code: MCPErrorCode::InvalidParams,
            message,
            data: None,
        }
    }
}

// An unapproved write is a typed refusal o2-ai can card; anything else is an internal error.
impl<E: Into<anyhow::Error>> From<E> for RpcError {
    fn from(error: E) -> Self {
        let error = error.into();
        match error.downcast_ref::<approval::ApprovalRequired>() {
            Some(refused) => Self {
                code: MCPErrorCode::Custom(approval::APPROVAL_REQUIRED_RPC_CODE),
                message: refused.to_string(),
                data: Some(refusal_data(refused)),
            },
            None => Self {
                code: MCPErrorCode::InternalError,
                message: error.to_string(),
                data: None,
            },
        }
    }
}

/// A failed tool call: the text the model reads and the `o2_error` o2-ai attributes it by.
#[derive(Debug)]
pub(crate) struct ToolFailure {
    text: String,
    status: u16,
    origin: &'static str,
}

impl ToolFailure {
    /// The MCP layer refused or could not run the call.
    pub(crate) fn mcp(status: u16, text: String) -> Self {
        Self {
            text,
            status,
            origin: "mcp",
        }
    }

    /// The API answered with a non-success HTTP status.
    pub(crate) fn backend(status: u16, text: String) -> Self {
        Self {
            text,
            status,
            origin: "backend",
        }
    }

    /// The result would pass the size limit; a SQL caller is told how to shrink it.
    pub(crate) fn too_large(bytes: usize, sql: bool) -> Self {
        let sql_hint = if sql {
            format!(" {SQL_SIZE_HINT}")
        } else {
            String::new()
        };
        Self::mcp(
            413,
            format!(
                "Result too large: {bytes} bytes exceeds the {MAX_TOOL_RESULT_BYTES}-byte limit. \
                 Retry with a narrower request (smaller `size` or `limit`, a shorter time range, \
                 fewer fields).{sql_hint}"
            ),
        )
    }

    fn into_result(self) -> ToolsCallResult {
        ToolsCallResult {
            content: vec![ToolContent::Text { text: self.text }],
            is_error: Some(true),
            structured_content: Some(
                json!({ "o2_error": {"status": self.status, "origin": self.origin} }),
            ),
        }
    }
}

/// Route an MCP request to the appropriate handler
pub async fn route_request(
    org_id: &str,
    request: MCPRequest,
    auth_token: Option<String>,
    origin: Option<&Origin>,
    access: ToolAccess,
) -> Result<MCPResponse> {
    // Validate JSON-RPC version
    if request.jsonrpc != JSONRPC_VERSION {
        return Ok(MCPResponse::error(
            request.id,
            MCPErrorCode::InvalidRequest,
            format!("Invalid JSON-RPC version. Expected {JSONRPC_VERSION}"),
            None,
        ));
    }

    // Modern (2026-07-28) clients declare their protocol version on every
    // request. An unsupported version must be answered with
    // UnsupportedProtocolVersionError listing the versions we do support so
    // the client can retry with one of them.
    if let Some(version) = request.meta_protocol_version().map(str::to_owned)
        && !is_supported_protocol_version(&version)
    {
        return Ok(MCPResponse::error(
            request.id,
            MCPErrorCode::UnsupportedProtocolVersion,
            "Unsupported protocol version".to_string(),
            Some(json!({
                "supported": MCP_SUPPORTED_PROTOCOL_VERSIONS,
                "requested": version,
            })),
        ));
    }
    let modern = request.is_modern();

    // Parse method
    let method = match MCPMethod::from_str(&request.method) {
        Ok(m) => m,
        Err(e) => {
            return Ok(MCPResponse::error(
                request.id,
                MCPErrorCode::MethodNotFound,
                e,
                None,
            ));
        }
    };

    // `ZO_MCP_ENABLED=false` skips building the tool registry at boot, so there
    // is nothing to list or execute -- answer without touching it.
    let mcp_enabled = config::get_config().common.mcp_enabled;

    // Route to handler
    let result: Result<Value, RpcError> = match method {
        MCPMethod::Initialize => handle_initialize(request.params).map_err(RpcError::from),
        MCPMethod::Ping => handle_ping().map_err(RpcError::from),
        MCPMethod::ToolsList if !mcp_enabled => Ok(json!({ "tools": [] })),
        MCPMethod::ToolsCall if !mcp_enabled => Err(anyhow!(MCP_DISABLED_MESSAGE).into()),
        MCPMethod::ToolsList => handle_tools_list(access).map_err(RpcError::from),
        MCPMethod::ToolsCall => {
            let session = origin.map(|o| o.session_id.as_str());
            run_tools_call(
                org_id,
                request.id.as_ref(),
                request.params,
                find_tool_metadata,
                (auth_token.as_deref(), session),
                |params| handle_tools_call(org_id, params, auth_token.clone(), origin, access),
            )
            .await
        }
        MCPMethod::ServerDiscover => handle_server_discover().map_err(RpcError::from),
        // Notifications are one-way; no response body required (HTTP layer returns 202)
        MCPMethod::NotificationsInitialized => Ok(Value::Null),
        MCPMethod::NotificationsCancelled => {
            if let Some(id) = request.params.get("requestId") {
                let session = origin.map(|o| o.session_id.as_str());
                if !cancel::cancel(org_id, auth_token.as_deref(), session, id) {
                    // The registry is per node and holds reads only, so a miss is not an error.
                    log::debug!("MCP cancel of request {id} in org {org_id}: no read runs here");
                }
            }
            Ok(Value::Null)
        }
    };

    match result {
        Ok(mut value) => {
            if modern {
                decorate_modern_result(&mut value, &method);
            }
            Ok(MCPResponse::success(request.id, value))
        }
        Err(e) => Ok(MCPResponse::error(request.id, e.code, e.message, e.data)),
    }
}

/// Cache lifetime advertised on `server/discover` results (1 hour); the
/// version/capability surface only changes across deployments.
const DISCOVER_TTL_MS: u64 = 3_600_000;
/// Cache lifetime advertised on modern `tools/list` results (5 minutes);
/// the tool set is fixed per process but kept shorter to bound staleness
/// across rolling upgrades.
const TOOLS_LIST_TTL_MS: u64 = 300_000;

/// Server identity for `_meta` (`io.modelcontextprotocol/serverInfo`).
fn server_info_meta() -> Value {
    json!({
        "name": MCP_SERVER_NAME,
        "version": MCP_SERVER_VERSION,
        "title": "OpenObserve MCP Server",
    })
}

/// Add the fields a 2026-07-28 result must or should carry: `resultType`,
/// `_meta` server identity, and cache-control fields on list results.
/// Legacy (initialize-negotiated) responses are left untouched so
/// 2025-11-25 clients never see fields their revision doesn't define.
fn decorate_modern_result(value: &mut Value, method: &MCPMethod) {
    let Some(obj) = value.as_object_mut() else {
        return;
    };
    obj.entry("resultType").or_insert_with(|| json!("complete"));
    if matches!(method, MCPMethod::ToolsList) {
        obj.entry("ttlMs")
            .or_insert_with(|| json!(TOOLS_LIST_TTL_MS));
        obj.entry("cacheScope").or_insert_with(|| json!("public"));
    }
    let meta = obj
        .entry("_meta")
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    if let Some(meta) = meta.as_object_mut() {
        meta.entry(META_KEY_SERVER_INFO)
            .or_insert_with(server_info_meta);
    }
}

/// Handle server/discover (2026-07-28)
///
/// Required entry point for modern clients (and the stdio
/// backward-compatibility probe): advertises supported protocol versions,
/// capabilities, and identity in a single cacheable result.
fn handle_server_discover() -> Result<Value> {
    Ok(json!({
        "resultType": "complete",
        "supportedVersions": MCP_SUPPORTED_PROTOCOL_VERSIONS,
        "capabilities": {
            "tools": {},
        },
        "instructions": "OpenObserve observability tools. Call tool_search to discover tools for streams, logs, metrics, traces, alerts, dashboards, etc., then execute them via tools_call.",
        "ttlMs": DISCOVER_TTL_MS,
        "cacheScope": "public",
        "_meta": { (META_KEY_SERVER_INFO): server_info_meta() },
    }))
}

/// Handle initialize request
///
/// Per MCP 2025-11-25: reads the client's requested `protocolVersion` and
/// negotiates by responding with the version we support. If the client
/// requests a version we don't support we still respond with ours so the
/// client can decide whether to proceed.
fn handle_initialize(_params: Value) -> Result<Value> {
    let result = InitializeResult {
        protocol_version: MCP_PROTOCOL_VERSION.to_string(),
        capabilities: ServerCapabilities {
            tools: ToolsCapability {},
        },
        server_info: ServerInfo {
            name: MCP_SERVER_NAME.to_string(),
            version: MCP_SERVER_VERSION.to_string(),
            title: Some("OpenObserve MCP Server".to_string()),
        },
    };

    Ok(serde_json::to_value(result)?)
}

/// Handle ping request
fn handle_ping() -> Result<Value> {
    Ok(json!({}))
}

/// Handle tools/list request
/// Returns tool_search + tools_call (2-step pattern)
fn handle_tools_list(access: ToolAccess) -> Result<Value> {
    let mut tools = vec![
        MCPTool {
            name: "tool_search".to_string(),
            title: Some("Search Tools".to_string()),
            description: Some("Search for available tools by name, description, or category. we have a lot of tools related to streams, logs, metrics, traces, alerts, dashboards, incidents, prometheus, patterns, LLM observability (model pricing, unpriced models), etc. Returns matching tools with their full input schemas so you can call them immediately via tools_call.".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "query": {
                        "type": "string",
                        "description": "Search query (e.g., 'create alert', 'list streams', 'search logs')"
                    },
                    "limit": {
                        "type": "integer",
                        "description": "Max results to return (default: 3, max: 20)"
                    }
                },
                "required": ["query"]
            }),
            output_schema: None,
            annotations: None,
            meta: None,
            http_method: String::new(),
            http_path: String::new(),
            category: None,
            requires_confirmation: false,
            pinned: false,
        },
        MCPTool {
            name: "tools_call".to_string(),
            title: Some("Execute Tool".to_string()),
            description: Some("Execute a tool by name with the arguments from its schema. Use tool_search first to discover tools and their schemas.".to_string()),
            input_schema: json!({
                "type": "object",
                "properties": {
                    "tool": {
                        "type": "string",
                        "description": "Tool name to execute"
                    },
                    "args": {
                        "type": "object",
                        "description": "Arguments matching the tool's inputSchema"
                    },
                    "detail": {
                        "type": "string",
                        "enum": ["summary", "full"],
                        "default": "summary",
                        "description": "Response detail level. 'summary' returns key fields only (default), 'full' returns complete response."
                    }
                },
                "required": ["tool", "args"]
            }),
            output_schema: None,
            annotations: None,
            meta: None,
            http_method: String::new(),
            http_path: String::new(),
            category: None,
            requires_confirmation: false,
            pinned: false,
        },
    ];

    // Append pinned tools so LLMs can call common tools without a tool_search round-trip
    tools.extend(visible(access, get_pinned_tools().iter().cloned()));

    let result = ToolsListResult { tools };
    Ok(serde_json::to_value(&result)?)
}

/// Default and maximum limits for tool_search results
const DEFAULT_SEARCH_LIMIT: usize = 3;
const MAX_SEARCH_LIMIT: usize = 20;

/// Handle tool_search - search for tools by query
fn handle_tool_search(query: &str, limit: Option<usize>, access: ToolAccess) -> Result<Value> {
    let limit = limit.unwrap_or(DEFAULT_SEARCH_LIMIT).min(MAX_SEARCH_LIMIT);
    let results = tool_search(query, limit, access);

    // Return tools with full schemas so the LLM can call them immediately
    let tool_summaries: Vec<ToolSummary> = results
        .into_iter()
        .map(|tool| ToolSummary {
            name: tool.name,
            title: tool.title,
            description: tool.description,
            input_schema: tool.input_schema,
            annotations: tool.annotations,
            meta: tool.meta,
            requires_confirmation: if tool.requires_confirmation {
                Some(true)
            } else {
                None
            },
        })
        .collect();

    Ok(json!({ "tools": tool_summaries }))
}

/// A read-only caller is refused any tool that may change something, before it is sent or carded.
fn refuse_change(
    access: ToolAccess,
    metadata: &rmcp_openapi::ToolMetadata,
) -> Result<(), RpcError> {
    if matches!(access, ToolAccess::ReadOnly(_)) && !is_read_only(metadata) {
        return Err(RpcError {
            code: MCPErrorCode::InvalidRequest,
            message: READ_ONLY_REFUSAL.to_string(),
            data: None,
        });
    }
    Ok(())
}

/// Handle tools_call - execute a tool directly by name
async fn handle_direct_call(
    org_id: &str,
    tool_name: &str,
    args: Value,
    detail: &DetailLevel,
    auth_token: Option<String>,
    origin: Option<&Origin>,
    access: ToolAccess,
) -> Result<Value, RpcError> {
    let tool_metadata = callable(access, tool_name)?;
    refuse_change(access, &tool_metadata)?;
    approval::check(
        org_id,
        &tool_metadata.name,
        requires_confirmation(&tool_metadata),
        origin,
        &args,
    )
    .await?;

    let result = execute_tool(
        get_shared_http_client(),
        org_id,
        &tool_metadata,
        args,
        detail,
        auth_token.as_deref(),
        origin,
    )
    .await;
    Ok(serde_json::to_value(result)?)
}

/// The tools of `tools` that `access` may see, in order.
fn visible(access: ToolAccess, tools: impl IntoIterator<Item = MCPTool>) -> Vec<MCPTool> {
    tools
        .into_iter()
        .filter(|tool| access.allows(&tool.name))
        .collect()
}

/// A caller is told what refuses the tool: a run's scope, or a person's read-only role or
/// connection.
fn callable(access: ToolAccess, tool_name: &str) -> Result<rmcp_openapi::ToolMetadata, RpcError> {
    let metadata = get_tool_metadata(tool_name)
        .ok_or_else(|| RpcError::invalid_params(format!("Unknown tool: {tool_name}")))?;
    if access.allows(tool_name) {
        return Ok(metadata);
    }
    let message = match access {
        ToolAccess::ReadOnly(_) if is_read_only(&metadata) => RUN_SCOPE_REFUSAL,
        ToolAccess::ReadOnly(_) => READ_ONLY_REFUSAL,
        ToolAccess::GrantReadOnly => GRANT_READ_REFUSAL,
        _ => ROLE_READ_REFUSAL,
    };
    Err(RpcError {
        code: MCPErrorCode::InvalidRequest,
        message: message.to_string(),
        data: None,
    })
}

/// Handle tools/call request
/// Routes to tool_search or tools_call
async fn handle_tools_call(
    org_id: &str,
    params: Value,
    auth_token: Option<String>,
    origin: Option<&Origin>,
    access: ToolAccess,
) -> Result<Value, RpcError> {
    // Parse parameters
    let call_params: ToolsCallParams = serde_json::from_value(params)
        .map_err(|e| RpcError::invalid_params(format!("Invalid tools/call parameters: {e}")))?;

    match call_params.name.as_str() {
        "tool_search" => {
            let args: ToolSearchArgs =
                serde_json::from_value(call_params.arguments).map_err(|e| {
                    RpcError::invalid_params(format!("Invalid arguments for tool_search: {e}"))
                })?;
            let result = handle_tool_search(&args.query, args.limit, access)?;
            Ok(json!({
                "content": [{"type": "text", "text": serde_json::to_string(&result)?}]
            }))
        }
        "tools_call" => {
            let args: ToolsCallSimpleArgs =
                serde_json::from_value(call_params.arguments).map_err(|e| {
                    RpcError::invalid_params(format!("Invalid arguments for tools_call: {e}"))
                })?;
            handle_direct_call(
                org_id,
                &args.tool,
                args.args,
                &args.detail,
                auth_token,
                origin,
                access,
            )
            .await
        }
        // Pinned tools are exposed directly in tools/list and called by name.
        // Route them straight to execution with their arguments.
        name => {
            handle_direct_call(
                org_id,
                name,
                call_params.arguments,
                &DetailLevel::default(),
                auth_token,
                origin,
                access,
            )
            .await
        }
    }
}

/// Only a read may be cancelled: a write dropped mid-flight is applied without its ledger record.
fn call_reads_only(
    params: &Value,
    metadata: impl Fn(&str) -> Option<rmcp_openapi::ToolMetadata>,
) -> bool {
    let tool = match params.get("name").and_then(Value::as_str) {
        Some("tool_search") => return true,
        Some("tools_call") => params
            .get("arguments")
            .and_then(|args| args.get("tool"))
            .and_then(Value::as_str),
        name => name,
    };
    tool.and_then(metadata).is_some_and(|m| is_read_only(&m))
}

/// A tools/call whose request id registers for cancel only when the call reads.
async fn run_tools_call<F, Fut>(
    org_id: &str,
    request_id: Option<&Value>,
    params: Value,
    metadata: impl Fn(&str) -> Option<rmcp_openapi::ToolMetadata>,
    (auth_token, session): (Option<&str>, Option<&str>),
    call: F,
) -> Result<Value, RpcError>
where
    F: FnOnce(Value) -> Fut,
    Fut: std::future::Future<Output = Result<Value, RpcError>>,
{
    let reads = call_reads_only(&params, metadata);
    let id = request_id.filter(|_| reads);
    cancellable(org_id, auth_token, session, id, call(params)).await
}

/// Run `call` until it ends or the caller cancels its request id; a notification has no id.
async fn cancellable(
    org_id: &str,
    auth_token: Option<&str>,
    session: Option<&str>,
    request_id: Option<&Value>,
    call: impl std::future::Future<Output = Result<Value, RpcError>>,
) -> Result<Value, RpcError> {
    // Without credentials or a session every caller of the org would share one cancel key.
    let anonymous = auth_token.is_none() && session.is_none();
    let Some(id) = request_id.filter(|_| !anonymous) else {
        return call.await;
    };
    let mut flight = cancel::InFlight::register(org_id, auth_token, session, id);
    let call = flight.scope(call);
    let ended = tokio::select! {
        result = call => Some(result),
        () = flight.cancelled() => None,
    };
    match ended {
        Some(result) => {
            flight.finish();
            result
        }
        // `flight` drops unfinished here and stops the search the call sent.
        None => Err(RpcError {
            code: MCPErrorCode::Custom(REQUEST_CANCELLED_RPC_CODE),
            message: "Request cancelled".to_string(),
            data: None,
        }),
    }
}

/// Move top-level arguments that actually belong in `request_body` into it.
///
/// rmcp-openapi nests an operation's body under a `request_body` property while
/// path/query params stay top-level. LLMs don't reliably honor that split and
/// often place body fields at the top level. For each top-level argument key
/// that is *not* a declared top-level parameter but *is* a property of the
/// tool's `request_body` schema, relocate it into `request_body`. Existing
/// `request_body` values always win, and genuinely unknown keys are left
/// untouched so they still surface as validation errors.
fn normalize_request_body_fields(schema: &Value, arguments: &mut Value) {
    let Some(args_obj) = arguments.as_object_mut() else {
        return;
    };

    // Top-level declared properties of the tool's input schema.
    let Some(top_props) = schema.get("properties").and_then(Value::as_object) else {
        return;
    };

    // The body sub-schema must be an object with its own properties; otherwise
    // there is nowhere to relocate fields to (e.g. body-less tools).
    let Some(body_props) = top_props
        .get("request_body")
        .and_then(|rb| rb.get("properties"))
        .and_then(Value::as_object)
    else {
        return;
    };

    // Keys present at the top level that are body fields, not top-level params.
    let movable: Vec<String> = args_obj
        .keys()
        .filter(|k| {
            k.as_str() != "request_body"
                && !top_props.contains_key(k.as_str())
                && body_props.contains_key(k.as_str())
        })
        .cloned()
        .collect();

    if movable.is_empty() {
        return;
    }

    // Pull the values out before borrowing request_body mutably.
    let mut moved = serde_json::Map::new();
    for key in movable {
        if let Some(val) = args_obj.remove(&key) {
            moved.insert(key, val);
        }
    }

    let request_body = args_obj
        .entry("request_body")
        .or_insert_with(|| Value::Object(serde_json::Map::new()));
    let Some(body_obj) = request_body.as_object_mut() else {
        // request_body provided but not an object — restore and let it error.
        for (key, val) in moved {
            args_obj.insert(key, val);
        }
        return;
    };
    for (key, val) in moved {
        body_obj.entry(key).or_insert(val);
    }
}

/// Bind path-scoped tool calls to the organization selected by the MCP endpoint URL.
fn bind_organization(http_path: &str, arguments: &mut Value, org_id: &str) {
    if !http_path.contains("{org_id}") {
        return;
    }
    let Some(arguments) = arguments.as_object_mut() else {
        return;
    };
    arguments.insert("org_id".to_string(), Value::String(org_id.to_string()));
}

/// Percent-encode path arguments as single segments; rmcp-openapi substitutes them raw.
fn encode_path_parameters(
    metadata: &rmcp_openapi::ToolMetadata,
    arguments: &mut Value,
) -> Result<()> {
    let Some(arguments) = arguments.as_object_mut() else {
        return Ok(());
    };
    for (name, mapping) in &metadata.parameter_mappings {
        if mapping.location != "path" {
            continue;
        }
        let Some(value) = arguments.get_mut(name) else {
            continue;
        };
        match value {
            Value::String(s) if s.is_empty() || s == "." || s == ".." => {
                return Err(anyhow!("Invalid path parameter '{name}'"));
            }
            Value::String(s) => *s = encode_path_segment(s),
            Value::Array(_) | Value::Object(_) => {
                return Err(anyhow!("Path parameter '{name}' must be a scalar"));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Encode only what can reroute or re-substitute a value; permission checks read the raw path.
fn encode_path_segment(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for c in value.chars() {
        // The URL parser drops tab/LF/CR and trailing spaces, which can leave a bare `..`.
        if matches!(c, '%' | '/' | '\\' | '?' | '#' | ' ' | '{' | '}') || c.is_ascii_control() {
            encoded.push_str(&format!("%{:02X}", c as u32));
        } else {
            encoded.push(c);
        }
    }
    encoded
}

/// Default MCP `SearchSQL` calls to partitioned execution unless the caller sets a mode; a table
/// output format is taken out and returned, as MCP renders it after redacting the rows.
fn apply_search_defaults(tool_name: &str, arguments: &mut Value) -> Option<OutputFormat> {
    if tool_name != "SearchSQL" {
        return None;
    }
    let body = arguments
        .get_mut("request_body")
        .and_then(Value::as_object_mut)?;
    let opts = body.entry("agent_options").or_insert_with(|| json!({}));
    if opts.is_null() {
        *opts = json!({});
    }
    let opts_obj = opts.as_object_mut()?;
    if opts_obj.get("mode").is_none_or(Value::is_null) {
        opts_obj.insert("mode".to_string(), json!("partition"));
    }
    let format = opts_obj
        .get("output_format")
        .and_then(|format| serde_json::from_value::<OutputFormat>(format.clone()).ok())
        .filter(|format| *format != OutputFormat::Json)?;
    opts_obj.remove("output_format");
    Some(format)
}

/// `body`'s rows as the table `format` names, redacted first, as the table text drops the field
/// names the rule reads; a body that is no search response is kept.
fn rendered_table(body: &str, format: OutputFormat) -> String {
    let Ok(mut response) = serde_json::from_str::<SearchResponse>(body) else {
        return body.to_string();
    };
    response
        .hits
        .iter_mut()
        .for_each(secret_redact::redact_value);
    agent_format::apply_output_format(&mut response, format);
    serde_json::to_string(&response).unwrap_or_else(|_| body.to_string())
}

fn structured_content(content_text: &str) -> Option<Value> {
    // The spec types structuredContent as an object; arrays and scalars stay text-only
    serde_json::from_str::<Value>(content_text)
        .ok()
        .filter(Value::is_object)
}

/// A clone of `client` carrying the caller's own credential, this call's loopback marker and
/// the assistant session the call is for.
fn signed_client(
    client: &rmcp_openapi::HttpClient,
    auth_token: Option<&str>,
    org_id: &str,
    metadata: &rmcp_openapi::ToolMetadata,
    arguments: &Value,
    origin: Option<&Origin>,
) -> rmcp_openapi::HttpClient {
    use reqwest::header::{AUTHORIZATION, HeaderMap, HeaderValue};

    let mut headers = HeaderMap::new();
    if let Some(Ok(value)) = auth_token.map(HeaderValue::from_str) {
        headers.insert(AUTHORIZATION, value);
    }
    if let Some(Ok(value)) = cancel::search_trace_id().map(|id| HeaderValue::from_str(&id)) {
        headers.insert(cancel::TRACE_ID_HEADER, value);
    }
    let method = metadata.method.to_uppercase();
    let now = config::utils::time::now_micros() / 1_000_000;
    let credential = auth_token.unwrap_or_default();
    let marker = sent_path(metadata, arguments)
        .map(|path| mcp_marker::sign(org_id, &metadata.name, &method, &path, credential, now))
        .and_then(|marker| HeaderValue::from_str(&marker).ok());
    match marker {
        Some(mut value) => {
            let session = origin
                .and_then(|origin| value.to_str().ok().map(|m| (m, &origin.session_id)))
                .map(|(marker, session)| mcp_marker::sign_session(marker, session))
                .and_then(|session| HeaderValue::from_str(&session).ok());
            if let Some(session) = session {
                headers.insert(mcp_marker::SESSION_HEADER, session);
            }
            value.set_sensitive(true);
            headers.insert(mcp_marker::HEADER, value);
        }
        // Only an MCP OAuth caller needs the marker; its REST call is then refused.
        None => log::debug!("MCP tool {} sent without a loopback marker", metadata.name),
    }
    client.clone().with_default_headers(headers)
}

/// The path rmcp-openapi's `build_url` will send, below `/api` and from the org on.
fn sent_path(metadata: &rmcp_openapi::ToolMetadata, arguments: &Value) -> Option<String> {
    let mut path = metadata.path.clone();
    for (name, mapping) in &metadata.parameter_mappings {
        let Some(value) = arguments.get(name).filter(|_| mapping.location == "path") else {
            continue;
        };
        let value = match value {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        path = path.replace(&format!("{{{}}}", mapping.original_name), &value);
    }
    let url = url::Url::parse("http://loopback/")
        .ok()?
        .join(path.trim_start_matches('/'))
        .ok()?;
    url.path().strip_prefix("/api/").map(str::to_string)
}

/// What a client may be told of a failed API request; the cause stays in the server log.
fn execution_failure_text(
    error: &ToolCallExecutionError,
    tool: &rmcp_openapi::ToolMetadata,
) -> &'static str {
    // rmcp-openapi adds `timeout_seconds` only to tools with query, header or cookie parameters.
    let accepts_timeout = tool.parameters["properties"]
        .get("timeout_seconds")
        .is_some();
    match error {
        ToolCallExecutionError::NetworkError {
            category: NetworkErrorCategory::Timeout,
            ..
        } => {
            if accepts_timeout {
                "the request timed out; retry with a narrower request or a larger `timeout_seconds`"
            } else {
                "the request timed out; retry with a narrower request"
            }
        }
        ToolCallExecutionError::NetworkError { .. }
        | ToolCallExecutionError::HttpError { .. }
        | ToolCallExecutionError::ResponseParsingError { .. } => {
            "the request to the OpenObserve API could not be completed"
        }
    }
}

/// The HTTP status an execution failure stands for: a gateway timeout, or a bad gateway.
fn execution_status(error: &ToolCallExecutionError) -> u16 {
    match error {
        ToolCallExecutionError::NetworkError {
            category: NetworkErrorCategory::Timeout,
            ..
        } => 504,
        _ => 502,
    }
}

/// A tool whose request is a SQL query.
fn is_sql_tool(metadata: &rmcp_openapi::ToolMetadata) -> bool {
    metadata.path.ends_with("/_search")
}

/// `text` cut to `MAX_TOOL_RESULT_BYTES` at a character boundary, marked when it was longer.
fn clipped(text: String) -> String {
    if text.len() <= MAX_TOOL_RESULT_BYTES {
        return text;
    }
    let mut end = MAX_TOOL_RESULT_BYTES;
    // Index 0 is always a character boundary, so this stops before `end` underflows.
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}… [truncated]", &text[..end])
}

/// `body` with its credentials redacted: JSON by every rule, other text by token and URL shape.
fn redacted(body: &str) -> String {
    match serde_json::from_str::<Value>(body) {
        Ok(mut value) => {
            secret_redact::redact_value(&mut value);
            value.to_string()
        }
        Err(_) => secret_redact::redact_text(body).into_owned(),
    }
}

/// A failed call's body as the model may see it; one too long to redact is withheld.
pub(crate) fn shown_error_body(body: &str) -> String {
    if body.len() > MAX_TOOL_RESULT_BYTES {
        return withheld_error_body();
    }
    clipped(redacted(body))
}

/// Shown in place of an error body over `MAX_TOOL_RESULT_BYTES`, which is never redacted.
pub(crate) fn withheld_error_body() -> String {
    format!("the response body is over the {MAX_TOOL_RESULT_BYTES}-byte limit and is not shown")
}

/// The filtered, redacted text of a successful `body`, or its length when over the limit.
fn redacted_content(tool: &str, body: &str, detail: &DetailLevel) -> Result<String, usize> {
    // Redacted before the filter, which can drop the keys that mark a value secret.
    let text = filter_response(tool, &redacted(body), detail);
    if text.len() > MAX_TOOL_RESULT_BYTES {
        return Err(text.len());
    }
    Ok(text)
}

/// Execute a tool through `client`; every failure comes back as an `isError` result.
async fn execute_tool(
    client: &rmcp_openapi::HttpClient,
    org_id: &str,
    metadata: &rmcp_openapi::ToolMetadata,
    mut arguments: Value,
    detail: &DetailLevel,
    auth_token: Option<&str>,
    origin: Option<&Origin>,
) -> ToolsCallResult {
    // LLMs frequently hoist request-body fields to the top level of the tool
    // arguments (e.g. `tabId` on AddPanel/UpdatePanel, which the schema nests
    // under `request_body`). That fails rmcp-openapi validation with
    // "invalid parameter '<field>'". Be liberal in what we accept at the MCP
    // adapter — relocate such fields into `request_body` before validation —
    // so the underlying HTTP API contract stays untouched.
    normalize_request_body_fields(&metadata.parameters, &mut arguments);
    bind_organization(&metadata.path, &mut arguments, org_id);
    let ledger_plan = ledger::plan(org_id, metadata, &arguments, origin);
    if let Err(e) = encode_path_parameters(metadata, &mut arguments) {
        return ToolFailure::mcp(400, format!("Tool execution failed: {e}")).into_result();
    }
    let table = apply_search_defaults(&metadata.name, &mut arguments);

    let before = match &ledger_plan {
        Some(plan) => plan.before(auth_token).await,
        None => None,
    };

    // Signed only now, so the ledger pre-read does not age the marker toward its 30 s window.
    let client = signed_client(client, auth_token, org_id, metadata, &arguments, origin);
    let http_response = match client.execute_tool_call(metadata, &arguments).await {
        Ok(response) => response,
        Err(ToolCallError::Validation(e)) => {
            return ToolFailure::mcp(400, format!("Tool execution failed: {e}")).into_result();
        }
        Err(ToolCallError::Execution(e)) => {
            log::warn!("MCP tool {} failed: {e}", metadata.name);
            let reason = execution_failure_text(&e, metadata);
            return ToolFailure::mcp(
                execution_status(&e),
                format!("Tool execution failed: {reason}"),
            )
            .into_result();
        }
    };

    if let Some(plan) = ledger_plan {
        ledger::finish(
            plan,
            before,
            http_response.status_code,
            &http_response.body,
            auth_token,
        )
        .await;
    }

    if !http_response.is_success {
        let status = http_response.status_code;
        let text = format!("Error {status}: {}", shown_error_body(&http_response.body));
        return ToolFailure::backend(status, text).into_result();
    }

    let body = match table {
        Some(format) => rendered_table(&http_response.body, format),
        None => http_response.body,
    };
    let content_text = match redacted_content(&metadata.name, &body, detail) {
        Ok(text) => text,
        Err(len) => return ToolFailure::too_large(len, is_sql_tool(metadata)).into_result(),
    };

    ToolsCallResult {
        structured_content: structured_content(&content_text),
        content: vec![ToolContent::Text { text: content_text }],
        is_error: None,
    }
}

/// What o2-ai needs to card the refused call: its class as the listing announces it.
fn refusal_data(refused: &approval::ApprovalRequired) -> Value {
    let class = crate::tools::tool_class(&refused.tool);
    json!({
        "code": approval::APPROVAL_REQUIRED,
        "tool": refused.tool,
        "reason": refused.refusal.reason(),
        "operation": class.map_or("update", |c| c.operation),
        "destructive": class.is_some_and(|c| c.destructive),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools;

    static STOPPED_SEARCHES: std::sync::Mutex<Vec<(String, String)>> =
        std::sync::Mutex::new(Vec::new());

    #[test]
    fn structured_content_is_only_ever_an_object() {
        assert_eq!(
            structured_content(r#"{"total":1}"#),
            Some(json!({"total": 1}))
        );
        for text in ["[]", r#"[{"id":"a"}]"#, "42", r#""ok""#, "null", "not json"] {
            assert_eq!(structured_content(text), None, "{text}");
        }
    }

    /// Schema shaped like AddPanel: top-level params + a nested request_body
    /// whose properties include `tabId`.
    fn add_panel_schema() -> Value {
        json!({
            "type": "object",
            "properties": {
                "org_id": {"type": "string"},
                "dashboard_id": {"type": "string"},
                "hash": {"type": "string"},
                "request_body": {
                    "type": "object",
                    "properties": {
                        "panel": {"type": "object"},
                        "tabId": {"type": "string"}
                    }
                }
            }
        })
    }

    #[test]
    fn hoisted_body_field_is_moved_into_request_body() {
        let schema = add_panel_schema();
        let mut args = json!({
            "org_id": "default",
            "dashboard_id": "d1",
            "hash": "h0",
            "tabId": "tab-1",
            "request_body": { "panel": {"id": "p1"} }
        });
        normalize_request_body_fields(&schema, &mut args);

        assert!(
            args.get("tabId").is_none(),
            "top-level tabId should be removed"
        );
        assert_eq!(args["request_body"]["tabId"], json!("tab-1"));
        assert_eq!(args["request_body"]["panel"]["id"], json!("p1"));
    }

    #[test]
    fn creates_request_body_when_absent() {
        let schema = add_panel_schema();
        let mut args = json!({"org_id": "default", "tabId": "tab-2"});
        normalize_request_body_fields(&schema, &mut args);
        assert_eq!(args["request_body"]["tabId"], json!("tab-2"));
    }

    #[test]
    fn existing_body_value_takes_precedence() {
        let schema = add_panel_schema();
        let mut args = json!({
            "tabId": "top",
            "request_body": {"tabId": "body"}
        });
        normalize_request_body_fields(&schema, &mut args);
        assert_eq!(args["request_body"]["tabId"], json!("body"));
        assert!(args.get("tabId").is_none());
    }

    #[test]
    fn declared_top_level_param_is_left_in_place() {
        // DeletePanel-style: tabId is a real top-level param, no request_body.
        let schema = json!({
            "type": "object",
            "properties": {
                "org_id": {"type": "string"},
                "tabId": {"type": "string"}
            }
        });
        let mut args = json!({"org_id": "default", "tabId": "tab-1"});
        normalize_request_body_fields(&schema, &mut args);
        assert_eq!(args["tabId"], json!("tab-1"));
        assert!(args.get("request_body").is_none());
    }

    #[test]
    fn unknown_key_is_left_untouched() {
        let schema = add_panel_schema();
        let mut args = json!({"org_id": "default", "bogus": 1});
        normalize_request_body_fields(&schema, &mut args);
        assert_eq!(args["bogus"], json!(1));
        assert!(args.get("request_body").is_none());
    }

    #[test]
    fn organization_path_argument_is_injected_and_overwritten() {
        for (arguments, expected) in [
            (json!({}), json!({"org_id": "acme"})),
            (json!({"org_id": "acme"}), json!({"org_id": "acme"})),
            (json!({"org_id": "other"}), json!({"org_id": "acme"})),
        ] {
            let mut arguments = arguments;
            bind_organization("/api/{org_id}/streams", &mut arguments, "acme");
            assert_eq!(arguments, expected);
        }
    }

    #[test]
    fn organization_is_not_injected_without_path_parameter() {
        let mut arguments = json!({"request_body": {"org_id": "body-org"}});
        bind_organization("/api/organizations", &mut arguments, "acme");
        assert_eq!(arguments, json!({"request_body": {"org_id": "body-org"}}));
    }

    fn dashboard_tool() -> rmcp_openapi::ToolMetadata {
        let mapping = |name: &str| {
            (
                name.to_string(),
                rmcp_openapi::tool::ParameterMapping {
                    sanitized_name: name.to_string(),
                    original_name: name.to_string(),
                    location: "path".to_string(),
                    explode: false,
                },
            )
        };
        rmcp_openapi::ToolMetadata {
            name: "GetDashboard".to_string(),
            title: None,
            description: None,
            parameters: json!({
                "type": "object",
                "properties": {
                    "org_id": {"type": "string"},
                    "dashboard_id": {"type": "string"}
                }
            }),
            output_schema: None,
            method: "GET".to_string(),
            path: "/api/{org_id}/dashboards/{dashboard_id}".to_string(),
            security: None,
            parameter_mappings: [mapping("org_id"), mapping("dashboard_id")].into(),
        }
    }

    async fn loopback_request_line(dashboard_id: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        config::cache_stored_grpc_token("instance");
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = url::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            socket
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
                .await
                .unwrap();
            String::from_utf8_lossy(&buf).to_string()
        });

        let metadata = dashboard_tool();
        let mut arguments = json!({"org_id": "acme", "dashboard_id": dashboard_id});
        encode_path_parameters(&metadata, &mut arguments).unwrap();
        let client = rmcp_openapi::HttpClient::new().with_base_url(base).unwrap();
        let origin = Origin {
            user_email: "u@example.com".to_string(),
            session_id: "0b6c2c1e-8f5a-4f4e-9a57-3d1f0c2b9e11".to_string(),
            turn_id: None,
            approval: None,
        };
        signed_client(&client, None, "acme", &metadata, &arguments, Some(&origin))
            .execute_tool_call(&metadata, &arguments)
            .await
            .unwrap();
        let head = server.await.unwrap();
        let request_line = head.lines().next().unwrap().to_string();
        let markers: Vec<&str> = head
            .lines()
            .filter_map(|line| line.strip_prefix("x-o2-mcp: "))
            .collect();
        let path = request_line.split(' ').nth(1).unwrap();
        let routed = path.strip_prefix("/api/").unwrap();
        let now = config::utils::time::now_micros() / 1_000_000;
        assert_eq!(markers.len(), 1, "{head}");
        assert_eq!(
            mcp_marker::verify(markers[0], "acme", "GET", routed, "", now).as_deref(),
            Some("GetDashboard"),
            "{request_line}"
        );
        let session = head
            .lines()
            .find_map(|line| line.strip_prefix("x-o2-mcp-session: "))
            .and_then(|session| mcp_marker::verify_session(session, markers[0]));
        assert_eq!(
            session.as_deref(),
            Some(origin.session_id.as_str()),
            "{head}"
        );
        request_line
    }

    #[test]
    fn path_parameter_encodes_only_route_changing_characters() {
        for (raw, expected) in [
            ("job:http_requests:rate5m", "job:http_requests:rate5m"),
            ("user@example.com", "user@example.com"),
            ("../../other/x?y#z%2e", "..%2F..%2Fother%2Fx%3Fy%23z%252e"),
            (".\t.", ".%09."),
            ("\\..\\x", "%5C..%5Cx"),
            (".. ", "..%20"),
            ("{org_id}", "%7Borg_id%7D"),
        ] {
            let mut arguments = json!({"org_id": "acme", "dashboard_id": raw});
            encode_path_parameters(&dashboard_tool(), &mut arguments).unwrap();
            assert_eq!(
                arguments,
                json!({"org_id": "acme", "dashboard_id": expected}),
                "{raw:?}"
            );
        }
    }

    #[test]
    fn empty_dot_segment_and_non_scalar_path_parameters_are_rejected() {
        for dashboard_id in [
            json!(""),
            json!("."),
            json!(".."),
            json!(["../x"]),
            json!({"a": "../x"}),
        ] {
            let mut arguments = json!({"org_id": "acme", "dashboard_id": dashboard_id});
            assert!(
                encode_path_parameters(&dashboard_tool(), &mut arguments).is_err(),
                "{dashboard_id}"
            );
        }
    }

    #[tokio::test]
    async fn traversal_argument_stays_on_its_route() {
        for (raw, expected) in [
            (
                "../../other/secret",
                "/api/acme/dashboards/..%2F..%2Fother%2Fsecret",
            ),
            (".\t.", "/api/acme/dashboards/.%09."),
            ("\\..\\..\\other", "/api/acme/dashboards/%5C..%5C..%5Cother"),
            (".. ", "/api/acme/dashboards/..%20"),
            (
                "job:http_requests:rate5m",
                "/api/acme/dashboards/job:http_requests:rate5m",
            ),
            ("user@example.com", "/api/acme/dashboards/user@example.com"),
            ("%2e%2e", "/api/acme/dashboards/%252e%252e"),
            (".%2E", "/api/acme/dashboards/.%252E"),
            ("x?y#z", "/api/acme/dashboards/x%3Fy%23z"),
        ] {
            assert_eq!(
                loopback_request_line(raw).await,
                format!("GET {expected} HTTP/1.1"),
                "{raw:?}"
            );
        }
    }

    #[tokio::test]
    async fn placeholder_argument_is_not_substituted_twice() {
        assert_eq!(
            loopback_request_line("{org_id}").await,
            "GET /api/acme/dashboards/%7Borg_id%7D HTTP/1.1"
        );
    }

    #[tokio::test]
    async fn test_handle_initialize() {
        let result = handle_initialize(Value::Null);
        assert!(result.is_ok());

        let value = result.unwrap();
        assert!(value.is_object());

        let obj = value.as_object().unwrap();
        assert!(obj.contains_key("protocolVersion"));
        assert!(obj.contains_key("capabilities"));
        assert!(obj.contains_key("serverInfo"));
    }

    #[tokio::test]
    async fn test_handle_ping() {
        let result = handle_ping();
        assert!(result.is_ok());

        let value = result.unwrap();
        assert!(value.is_object());
        assert_eq!(value.as_object().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn test_route_request_invalid_jsonrpc_version() {
        let request = MCPRequest {
            jsonrpc: "1.0".to_string(),
            id: Some(Value::from(1)),
            method: "ping".to_string(),
            params: Value::Null,
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        assert!(response.error.is_some());
        assert_eq!(response.error.unwrap().code, -32600);
    }

    #[tokio::test]
    async fn test_route_request_method_not_found() {
        let request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(1)),
            method: "invalid_method".to_string(),
            params: Value::Null,
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        assert!(response.error.is_some());
        assert_eq!(response.error.unwrap().code, -32601);
    }

    #[tokio::test]
    async fn test_route_request_initialize_success() {
        let request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(1)),
            method: "initialize".to_string(),
            params: Value::Null,
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        assert!(response.result.is_some());
        assert!(response.error.is_none());
    }

    #[tokio::test]
    async fn test_server_discover() {
        let request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(1)),
            method: "server/discover".to_string(),
            params: json!({
                "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
            }),
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        assert!(response.error.is_none());
        let result = response.result.unwrap();
        assert_eq!(result["resultType"], json!("complete"));
        let versions = result["supportedVersions"].as_array().unwrap();
        assert!(versions.contains(&json!("2026-07-28")));
        assert!(versions.contains(&json!("2025-11-25")));
        assert!(result["capabilities"]["tools"].is_object());
        assert!(result["ttlMs"].is_u64());
        assert_eq!(result["cacheScope"], json!("public"));
        assert_eq!(
            result["_meta"]["io.modelcontextprotocol/serverInfo"]["name"],
            json!(MCP_SERVER_NAME)
        );
    }

    #[test]
    fn initialize_advertises_only_implemented_capabilities() {
        let result = handle_initialize(Value::Null).unwrap();
        assert_eq!(result["capabilities"], json!({ "tools": {} }));
    }

    #[test]
    fn server_discover_advertises_only_implemented_capabilities() {
        let result = handle_server_discover().unwrap();
        assert_eq!(result["capabilities"], json!({ "tools": {} }));
    }

    #[tokio::test]
    async fn test_unsupported_meta_protocol_version() {
        let request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(1)),
            method: "tools/list".to_string(),
            params: json!({
                "_meta": { "io.modelcontextprotocol/protocolVersion": "1900-01-01" }
            }),
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        let error = response.error.unwrap();
        assert_eq!(error.code, -32022);
        let data = error.data.unwrap();
        assert_eq!(data["requested"], json!("1900-01-01"));
        assert!(
            data["supported"]
                .as_array()
                .unwrap()
                .contains(&json!("2026-07-28"))
        );
    }

    #[tokio::test]
    async fn test_modern_tools_list_is_decorated() {
        tools::init_test_tools().await;

        let request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(1)),
            method: "tools/list".to_string(),
            params: json!({
                "_meta": { "io.modelcontextprotocol/protocolVersion": "2026-07-28" }
            }),
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        let result = response.result.unwrap();
        assert_eq!(result["resultType"], json!("complete"));
        assert!(result["ttlMs"].is_u64());
        assert_eq!(result["cacheScope"], json!("public"));
        assert!(result["_meta"]["io.modelcontextprotocol/serverInfo"].is_object());
        assert!(result["tools"].is_array());
    }

    #[tokio::test]
    async fn test_legacy_tools_list_is_not_decorated() {
        tools::init_test_tools().await;

        let request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(1)),
            method: "tools/list".to_string(),
            params: Value::Null,
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        let result = response.result.unwrap();
        let obj = result.as_object().unwrap();
        assert!(!obj.contains_key("resultType"));
        assert!(!obj.contains_key("ttlMs"));
        assert!(!obj.contains_key("cacheScope"));
        assert!(!obj.contains_key("_meta"));
    }

    #[tokio::test]
    async fn test_route_request_ping_success() {
        let request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(2)),
            method: "ping".to_string(),
            params: Value::Null,
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        assert!(response.result.is_some());
        assert!(response.error.is_none());
        assert_eq!(response.id, Some(Value::from(2)));
    }

    #[tokio::test]
    async fn test_handle_tools_list() {
        // Initialize MCP tools before testing
        tools::init_test_tools().await;

        let result = handle_tools_list(ToolAccess::Any);
        assert!(result.is_ok());

        let value = result.unwrap();
        assert!(value.is_object());

        let obj = value.as_object().unwrap();
        assert!(obj.contains_key("tools"));

        // Should return exactly tool_search + tools_call
        let tools = obj.get("tools").unwrap().as_array().unwrap();
        assert_eq!(tools.len(), 2);

        let tool_names: Vec<&str> = tools
            .iter()
            .map(|t| t.get("name").unwrap().as_str().unwrap())
            .collect();
        assert!(tool_names.contains(&"tool_search"));
        assert!(tool_names.contains(&"tools_call"));
    }

    #[tokio::test]
    async fn test_tool_search_flow() {
        // Initialize MCP tools before testing
        tools::init_test_tools().await;

        // Step 1: Call tools/list - should return tool_search + tools_call
        let list_request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(1)),
            method: "tools/list".to_string(),
            params: Value::Null,
        };

        let list_response = route_request("default", list_request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        assert!(list_response.result.is_some());

        let tools_list = list_response.result.unwrap();
        let tools = tools_list.get("tools").unwrap().as_array().unwrap();
        assert_eq!(
            tools.len(),
            2,
            "Should return exactly tool_search + tools_call"
        );

        let tool_names: Vec<&str> = tools
            .iter()
            .map(|t| t.get("name").unwrap().as_str().unwrap())
            .collect();
        assert!(tool_names.contains(&"tool_search"));
        assert!(tool_names.contains(&"tools_call"));

        // Step 2: Call tool_search - should return results (empty for test data)
        let search_request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(2)),
            method: "tools/call".to_string(),
            params: json!({
                "name": "tool_search",
                "arguments": {
                    "query": "create alert"
                }
            }),
        };

        let search_response = route_request("default", search_request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        assert!(search_response.result.is_some());
        assert!(search_response.error.is_none());
    }

    #[tokio::test]
    async fn test_handle_tool_search() {
        // Initialize MCP tools before testing
        tools::init_test_tools().await;

        let result = handle_tool_search("some query", None, ToolAccess::Any);
        assert!(result.is_ok());

        let value = result.unwrap();
        assert!(value.is_object());
        let obj = value.as_object().unwrap();
        assert!(obj.contains_key("tools"));
    }

    #[test]
    fn an_unapproved_write_is_a_typed_json_rpc_refusal() {
        let refused = anyhow::Error::new(approval::ApprovalRequired {
            tool: "UpdateAlert".into(),
            refusal: approval::Refusal::Missing,
        });
        let error_response = |id: Option<Value>, error: anyhow::Error| {
            let error = RpcError::from(error);
            MCPResponse::error(id, error.code, error.message, error.data)
        };
        let response = serde_json::to_value(error_response(Some(json!(3)), refused)).unwrap();
        assert_eq!(
            response["error"]["code"],
            approval::APPROVAL_REQUIRED_RPC_CODE
        );
        assert_eq!(response["error"]["data"]["code"], "approval_required");
        assert_eq!(response["error"]["data"]["tool"], "UpdateAlert");
        assert_eq!(response["error"]["data"]["reason"], "missing");
        assert_eq!(response["error"]["data"]["operation"], "update");
        assert_eq!(response["error"]["data"]["destructive"], false);
        let other = serde_json::to_value(error_response(None, anyhow!("boom"))).unwrap();
        assert_eq!(other["error"]["code"], -32603);
    }

    #[tokio::test]
    async fn test_unknown_tool_call() {
        // Initialize MCP tools before testing
        tools::init_test_tools().await;

        let request = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(Value::from(1)),
            method: "tools/call".to_string(),
            params: json!({
                "name": "unknown_tool",
                "arguments": {}
            }),
        };

        let response = route_request("default", request, None, None, ToolAccess::Any)
            .await
            .unwrap();
        let error = response.error.unwrap();
        assert_eq!(error.code, -32602);
        assert_eq!(error.message, "Unknown tool: unknown_tool");
    }

    #[tokio::test]
    async fn read_only_access_reaches_only_read_tools() {
        tools::init_test_tools().await;
        let tool = |name: &str| MCPTool {
            name: name.to_string(),
            title: None,
            description: Some(format!("{name} widgets")),
            input_schema: json!({"type": "object"}),
            output_schema: None,
            annotations: None,
            meta: None,
            http_method: "GET".to_string(),
            http_path: "/api/{org_id}/test".to_string(),
            category: None,
            requires_confirmation: false,
            pinned: true,
        };
        let names = ["TestReadTool", "TestUntaggedTool", "TestWriteTool"];
        let index = tools::build_index(&names.map(|name| std::sync::Arc::new(tool(name)))).unwrap();
        for (access, sees, refusal) in [
            (ToolAccess::Any, [true, true, true], ""),
            (
                ToolAccess::RoleReadOnly,
                [true, false, false],
                ROLE_READ_REFUSAL,
            ),
            (
                ToolAccess::GrantReadOnly,
                [true, false, false],
                GRANT_READ_REFUSAL,
            ),
        ] {
            let listed: Vec<String> = visible(access, names.map(tool))
                .into_iter()
                .map(|t| t.name)
                .collect();
            let mut found: Vec<String> = tools::search_in(&index, "widgets", 3, access)
                .into_iter()
                .map(|t| t.name)
                .collect();
            found.sort();
            for (name, sees) in names.into_iter().zip(sees) {
                assert_eq!(
                    listed.iter().any(|listed| listed == name),
                    sees,
                    "{access:?} lists {name}"
                );
                assert_eq!(
                    found.iter().any(|found| found == name),
                    sees,
                    "{access:?} finds {name}"
                );
                match callable(access, name) {
                    Ok(metadata) => {
                        assert!(sees && metadata.name == name, "{access:?} runs {name}")
                    }
                    Err(e) => {
                        assert!(!sees, "{access:?} must run {name}");
                        assert_eq!(e.code, MCPErrorCode::InvalidRequest);
                        assert_eq!(e.message, refusal);
                    }
                }
            }
        }
    }

    #[tokio::test]
    async fn malformed_tools_call_requests_are_invalid_params() {
        tools::init_test_tools().await;

        for params in [
            json!({}),
            json!({ "name": "tool_search", "arguments": {} }),
            json!({ "name": "tools_call", "arguments": { "tool": "x" } }),
            json!({ "name": "tools_call", "arguments": { "tool": "x", "args": {}, "detail": "everything" } }),
        ] {
            let request = MCPRequest {
                jsonrpc: JSONRPC_VERSION.to_string(),
                id: Some(Value::from(1)),
                method: "tools/call".to_string(),
                params: params.clone(),
            };
            let response = route_request("default", request, None, None, ToolAccess::Any)
                .await
                .unwrap();
            assert_eq!(response.error.unwrap().code, -32602, "{params}");
        }
    }

    #[test]
    fn unexpected_failures_stay_internal_errors() {
        let error = RpcError::from(anyhow!("boom"));
        assert_eq!(error.code, MCPErrorCode::InternalError);
        assert_eq!(error.message, "boom");
    }

    /// Schema like a real tool's: required path parameters plus `timeout_seconds`.
    fn lookup_tool() -> rmcp_openapi::ToolMetadata {
        let mut tool = dashboard_tool();
        tool.parameters = json!({
            "type": "object",
            "properties": {
                "org_id": {"type": "string"},
                "dashboard_id": {"type": "string"},
                "timeout_seconds": {"type": "integer", "minimum": 1, "maximum": 300}
            },
            "required": ["org_id", "dashboard_id"]
        });
        tool
    }

    async fn loopback_listener() -> (tokio::net::TcpListener, url::Url) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = url::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        (listener, base)
    }

    async fn client_answering(status: &'static str, body: Vec<u8>) -> rmcp_openapi::HttpClient {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (listener, base) = loopback_listener().await;
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (mut request, mut chunk) = (Vec::new(), [0u8; 1024]);
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
            }
            let head = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n",
                body.len()
            );
            let _ = socket.write_all(head.as_bytes()).await;
            let _ = socket.write_all(&body).await;
        });
        rmcp_openapi::HttpClient::new().with_base_url(base).unwrap()
    }

    async fn client_never_answered() -> rmcp_openapi::HttpClient {
        let (listener, base) = loopback_listener().await;
        tokio::spawn(async move {
            let _held = listener.accept().await;
            tokio::time::sleep(std::time::Duration::from_secs(5)).await;
        });
        rmcp_openapi::HttpClient::new().with_base_url(base).unwrap()
    }

    async fn client_refused() -> rmcp_openapi::HttpClient {
        let (listener, base) = loopback_listener().await;
        drop(listener);
        rmcp_openapi::HttpClient::new().with_base_url(base).unwrap()
    }

    async fn run(client: &rmcp_openapi::HttpClient, arguments: Value) -> ToolsCallResult {
        config::cache_stored_grpc_token("instance");
        execute_tool(
            client,
            "acme",
            &lookup_tool(),
            arguments,
            &DetailLevel::Summary,
            None,
            None,
        )
        .await
    }

    fn text_of(result: &ToolsCallResult) -> &str {
        match &result.content[..] {
            [ToolContent::Text { text }] => text,
            other => panic!("expected one text block, got {other:?}"),
        }
    }

    fn json_body_of(len: usize) -> Vec<u8> {
        let pad = "x".repeat(len - r#"{"pad":""}"#.len());
        format!(r#"{{"pad":"{pad}"}}"#).into_bytes()
    }

    #[tokio::test]
    async fn invalid_arguments_are_a_tool_error_with_the_validation_message() {
        // Validation fails before any request is sent, so the server is never reached.
        let client = client_refused().await;
        for (arguments, expected) in [
            (json!({ "dashboard_id": "d1", "bogus": 1 }), "bogus"),
            (json!({}), "dashboard_id"),
            (json!({ "dashboard_id": 5 }), "not of type"),
            (json!({ "dashboard_id": ".." }), "dashboard_id"),
        ] {
            let result = run(&client, arguments.clone()).await;
            assert_eq!(result.is_error, Some(true), "{arguments}");
            let text = text_of(&result);
            assert!(text.contains(expected), "{arguments}: {text}");
        }
    }

    #[tokio::test]
    async fn an_unreachable_api_is_a_tool_error_that_hides_the_address() {
        let result = run(&client_refused().await, json!({ "dashboard_id": "d1" })).await;

        assert_eq!(result.is_error, Some(true));
        let text = text_of(&result);
        assert!(text.contains("could not be completed"), "{text}");
        assert!(
            !text.contains("127.0.0.1") && !text.contains("localhost"),
            "{text}"
        );
    }

    #[tokio::test]
    async fn a_timeout_is_a_tool_error_that_says_how_to_retry() {
        let client = client_never_answered().await;
        let arguments = json!({ "dashboard_id": "d1", "timeout_seconds": 1 });
        let result = run(&client, arguments).await;

        assert_eq!(result.is_error, Some(true));
        let text = text_of(&result);
        assert!(
            text.contains("timed out") && text.contains("`timeout_seconds`"),
            "{text}"
        );
        assert!(!text.contains("127.0.0.1"), "{text}");
    }

    #[tokio::test]
    async fn an_upstream_error_status_stays_a_tool_error() {
        let client = client_answering("404 Not Found", br#"{"message":"nope"}"#.to_vec()).await;
        let result = run(&client, json!({ "dashboard_id": "d1" })).await;

        assert_eq!(result.is_error, Some(true));
        assert_eq!(text_of(&result), r#"Error 404: {"message":"nope"}"#);
        assert_eq!(
            result.structured_content,
            Some(json!({"o2_error": {"status": 404, "origin": "backend"}}))
        );
    }

    /// A backend 403 inside a successful MCP exchange keeps its status and says it came from the
    /// API.
    #[tokio::test]
    async fn a_backend_forbidden_is_attributed_to_the_backend() {
        let client = client_answering("403 Forbidden", br#"{"message":"no"}"#.to_vec()).await;
        let result = run(&client, json!({ "dashboard_id": "d1" })).await;

        assert_eq!(text_of(&result), r#"Error 403: {"message":"no"}"#);
        assert_eq!(
            result.structured_content,
            Some(json!({"o2_error": {"status": 403, "origin": "backend"}}))
        );
    }

    #[tokio::test]
    async fn a_successful_object_result_carries_structured_content() {
        let client = client_answering("200 OK", br#"{"id":"d1"}"#.to_vec()).await;
        let result = run(&client, json!({ "dashboard_id": "d1" })).await;

        assert_eq!(result.is_error, None);
        assert_eq!(result.structured_content, Some(json!({ "id": "d1" })));
    }

    #[tokio::test]
    async fn a_result_over_the_limit_is_refused_with_guidance() {
        let body = json_body_of(MAX_TOOL_RESULT_BYTES + 1);
        let result = run(
            &client_answering("200 OK", body).await,
            json!({ "dashboard_id": "d1" }),
        )
        .await;

        assert_eq!(result.is_error, Some(true));
        assert_eq!(
            result.structured_content,
            Some(json!({"o2_error": {"status": 413, "origin": "mcp"}}))
        );
        let text = text_of(&result);
        assert!(text.starts_with("Result too large"), "{text}");
        assert!(!text.contains(SQL_SIZE_HINT), "not a SQL tool: {text}");
        assert!(
            text.contains(&(MAX_TOOL_RESULT_BYTES + 1).to_string()),
            "{text}"
        );
        assert!(
            text.contains(&format!("{MAX_TOOL_RESULT_BYTES}-byte limit")),
            "{text}"
        );
        assert!(text.contains("narrower request"), "{text}");
        assert!(text.len() < 512, "{}", text.len());
    }

    #[tokio::test]
    async fn an_oversized_error_body_keeps_its_status_and_is_withheld() {
        let http = client_answering(
            "500 Internal Server Error",
            json_body_of(2 * MAX_TOOL_RESULT_BYTES),
        )
        .await;
        let result = run(&http, json!({"dashboard_id": "d1"})).await;
        assert_eq!(result.is_error, Some(true));
        let text = text_of(&result);
        assert_eq!(
            text,
            format!(
                "Error 500: the response body is over the {MAX_TOOL_RESULT_BYTES}-byte limit and \
                 is not shown"
            ),
            "{}",
            &text[..text.len().min(120)]
        );
    }

    #[test]
    fn clipping_cuts_at_a_character_boundary() {
        assert_eq!(clipped("short".to_string()), "short");

        // 3-byte characters: the limit falls inside one, so the cut must move back.
        let clipped_text = clipped("€".repeat(MAX_TOOL_RESULT_BYTES));
        let kept = clipped_text.strip_suffix("… [truncated]").unwrap();
        assert!(kept.len() <= MAX_TOOL_RESULT_BYTES);
        assert!(kept.chars().all(|c| c == '€'));
    }

    #[test]
    fn the_timeout_hint_names_timeout_seconds_only_for_tools_that_accept_it() {
        let timeout = ToolCallExecutionError::NetworkError {
            message: String::new(),
            category: NetworkErrorCategory::Timeout,
        };
        let mut without = lookup_tool();
        without.parameters["properties"]
            .as_object_mut()
            .unwrap()
            .remove("timeout_seconds");

        assert!(execution_failure_text(&timeout, &lookup_tool()).contains("`timeout_seconds`"));
        let text = execution_failure_text(&timeout, &without);
        assert!(
            text.contains("timed out") && !text.contains("timeout_seconds"),
            "{text}"
        );
    }

    struct CapturedLogs;

    static LOGGED: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

    impl log::Log for CapturedLogs {
        fn enabled(&self, _: &log::Metadata) -> bool {
            true
        }

        fn log(&self, record: &log::Record) {
            LOGGED.lock().unwrap().push(record.args().to_string());
        }

        fn flush(&self) {}
    }

    #[tokio::test]
    async fn the_cause_of_a_failed_call_is_logged_but_not_shown() {
        let _ = log::set_logger(&CapturedLogs);
        log::set_max_level(log::LevelFilter::Warn);

        let result = run(&client_refused().await, json!({ "dashboard_id": "d1" })).await;

        assert!(!text_of(&result).contains("127.0.0.1"));
        // Copied out so a failed assertion cannot poison the lock the logger takes.
        let logged = LOGGED.lock().unwrap().clone();
        assert!(
            logged
                .iter()
                .any(|line| line.contains("MCP tool GetDashboard failed")
                    && line.contains("127.0.0.1")),
            "{logged:?}"
        );
    }

    #[tokio::test]
    async fn a_result_at_the_limit_is_returned_unchanged() {
        let body = json_body_of(MAX_TOOL_RESULT_BYTES);
        let result = run(
            &client_answering("200 OK", body).await,
            json!({ "dashboard_id": "d1" }),
        )
        .await;

        assert_eq!(result.is_error, None);
        assert_eq!(text_of(&result).len(), MAX_TOOL_RESULT_BYTES);
    }

    fn operation(name: &str, method: &str, path: &str) -> rmcp_openapi::ToolMetadata {
        let params: &[(&str, &str, Value)] = &[
            ("org_id", "path", json!({"type": "string"})),
            ("stream_name", "path", json!({"type": "string"})),
            ("size", "query", json!({"type": "integer"})),
            ("request_body", "body", json!({"type": "object"})),
        ];
        let used: Vec<_> = params
            .iter()
            .filter(|(p, location, _)| *location != "path" || path.contains(&format!("{{{p}}}")))
            .collect();
        rmcp_openapi::ToolMetadata {
            name: name.to_string(),
            title: None,
            description: None,
            parameters: json!({
                "type": "object",
                "properties": used.iter().map(|(p, _, s)| (p.to_string(), s.clone())).collect::<serde_json::Map<_, _>>(),
            }),
            output_schema: None,
            method: method.to_string(),
            path: path.to_string(),
            security: None,
            parameter_mappings: used
                .iter()
                .map(|(p, location, _)| {
                    let mapping = rmcp_openapi::tool::ParameterMapping {
                        sanitized_name: p.to_string(),
                        original_name: p.to_string(),
                        location: location.to_string(),
                        explode: false,
                    };
                    (p.to_string(), mapping)
                })
                .collect(),
        }
    }

    #[tokio::test]
    async fn a_read_only_caller_runs_only_reads() {
        use ToolAccess::{Any, ReadOnly};
        let search = operation("SearchSQL", "POST", "/api/{org_id}/_search");
        assert!(is_read_only(&search));
        let change = operation("CreateDashboard", "POST", "/api/{org_id}/dashboards");
        let list = operation("StreamList", "GET", "/api/{org_id}/streams");
        let cases = [
            ("run token, change", ReadOnly(|_, _| true), &change, false),
            ("run token, GET read", ReadOnly(|_, _| true), &list, true),
            ("run token, search", ReadOnly(|_, _| true), &search, true),
            ("person, change", Any, &change, true),
        ];
        for (case, access, tool, runs) in cases {
            match refuse_change(access, tool) {
                Ok(()) => assert!(runs, "{case}: ran"),
                Err(e) => assert_eq!(
                    (runs, e.code, e.message.as_str()),
                    (false, MCPErrorCode::InvalidRequest, READ_ONLY_REFUSAL),
                    "{case}"
                ),
            }
        }
    }

    /// Captures one HTTP request and returns a JSON `200 OK` only on `expected_target`.
    async fn client_capturing_request(
        expected_target: &'static str,
        response_body: &'static str,
    ) -> (
        rmcp_openapi::HttpClient,
        tokio::task::JoinHandle<(String, Value)>,
    ) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (listener, base) = loopback_listener().await;
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (mut request, mut chunk) = (Vec::new(), [0u8; 4096]);
            loop {
                let text = String::from_utf8_lossy(&request).to_string();
                if let Some((head, sent)) = text.split_once("\r\n\r\n") {
                    let length = head
                        .lines()
                        .find_map(|l| {
                            l.to_lowercase()
                                .strip_prefix("content-length:")
                                .map(|v| v.trim().parse::<usize>().unwrap())
                        })
                        .unwrap_or(0);
                    if sent.len() >= length {
                        break;
                    }
                }
                let n = socket.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
            }
            let request = String::from_utf8_lossy(&request).to_string();
            let (head, body_str) = request.split_once("\r\n\r\n").unwrap();
            let request_line = head.lines().next().unwrap().to_string();
            let (status, body) = if request_line.starts_with(expected_target) {
                ("200 OK", response_body)
            } else {
                ("404 Not Found", "{}")
            };
            let resp_head = format!(
                "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n",
                body.len()
            );
            let _ = socket.write_all(resp_head.as_bytes()).await;
            let _ = socket.write_all(body.as_bytes()).await;
            let sent_json = serde_json::from_str(body_str).unwrap_or(Value::Null);
            (request_line, sent_json)
        });
        (
            rmcp_openapi::HttpClient::new().with_base_url(base).unwrap(),
            server,
        )
    }

    #[tokio::test]
    async fn search_sql_uses_search_route_and_defaults_to_partition_mode() {
        use config::meta::{agent_format::apply_output_format, search::Response};

        const HITS: &str = r#"{"took":1,"hits":[{"passcode":"huntertwo","msg":"ok"}],"total":1,"from":0,"size":10,"cached_ratio":0,"scan_size":0,"idx_scan_size":0,"scan_records":0}"#;
        config::cache_stored_grpc_token("instance");
        let tool = operation("SearchSQL", "POST", "/api/{org_id}/_search");
        assert!(is_read_only(&tool));
        let query = json!({"sql": "SELECT * FROM t", "start_time": 1, "end_time": 2, "size": 10});

        // MCP renders table formats itself, after redacting rows by field name.
        let cases = [
            (
                "missing agent_options defaults mode to partition",
                json!({"request_body": {"query": query.clone()}}),
                json!({"mode": "partition"}),
                None,
            ),
            (
                "null agent_options defaults mode to partition",
                json!({"request_body": {"query": query.clone(), "agent_options": null}}),
                json!({"mode": "partition"}),
                None,
            ),
            (
                "csv is rendered here when mode defaults to partition",
                json!({"request_body": {"query": query.clone(), "agent_options": {"output_format": "csv"}}}),
                json!({"mode": "partition"}),
                Some("csv"),
            ),
            (
                "explicit mode is kept and md_table is rendered here",
                json!({"request_body": {"query": query.clone(), "agent_options": {"mode": "default", "output_format": "md_table"}}}),
                json!({"mode": "default"}),
                Some("md_table"),
            ),
            (
                "explicit partition mode is kept",
                json!({"request_body": {"query": query.clone(), "agent_options": {"mode": "partition"}}}),
                json!({"mode": "partition"}),
                None,
            ),
        ];

        for (case, arguments, expected_agent_options, table) in cases {
            let (client, server) = client_capturing_request("POST /api/acme/_search ", HITS).await;
            let result = execute_tool(
                &client,
                "acme",
                &tool,
                arguments,
                &DetailLevel::Summary,
                None,
                None,
            )
            .await;
            assert_eq!(result.is_error, None, "{case}: {}", text_of(&result));
            let (request_line, sent_body) = server.await.unwrap();
            assert!(
                request_line.starts_with("POST /api/acme/_search "),
                "{case}: {request_line}"
            );
            assert_eq!(
                sent_body["agent_options"], expected_agent_options,
                "{case}: {sent_body}"
            );
            let shown = text_of(&result);
            assert!(!shown.contains("huntertwo"), "{case}: {shown}");
            if let Some(format) = table {
                let body = result.structured_content.unwrap();
                assert_eq!(body["format"], format, "{case}");
                assert!(
                    body["data"].as_str().unwrap().contains("[REDACTED]"),
                    "{case}"
                );
            }
        }
        // The assistant reads `_search` itself, whose table text stays as the rows hold it.
        let mut assistant: Response = serde_json::from_str(HITS).unwrap();
        apply_output_format(&mut assistant, config::meta::search::OutputFormat::Csv);
        assert!(assistant.data.unwrap_or_default().contains("huntertwo"));
    }

    /// The header lines `execute_tool` sends for a call with `auth_token`, names lowercased.
    async fn headers_sent_with(
        auth_token: Option<&str>,
    ) -> std::collections::HashMap<String, String> {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        config::cache_stored_grpc_token("instance");
        let (listener, base) = loopback_listener().await;
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (mut request, mut chunk) = (Vec::new(), [0u8; 4096]);
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                request.extend_from_slice(&chunk[..n]);
            }
            let _ = socket
                .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}")
                .await;
            String::from_utf8_lossy(&request).to_string()
        });
        let client = rmcp_openapi::HttpClient::new().with_base_url(base).unwrap();
        let arguments = json!({"org_id": "acme", "dashboard_id": "d1"});
        let result = execute_tool(
            &client,
            "acme",
            &dashboard_tool(),
            arguments,
            &DetailLevel::Summary,
            auth_token,
            None,
        )
        .await;
        assert_eq!(result.is_error, None, "{}", text_of(&result));
        let request = server.await.unwrap();
        request
            .lines()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
            .map(|(name, value)| (name.to_ascii_lowercase(), value.trim().to_string()))
            .collect()
    }

    #[tokio::test]
    async fn a_tool_call_carries_a_marker_bound_to_the_callers_credential() {
        let (path, now) = (
            "acme/dashboards/d1",
            config::utils::time::now_micros() / 1_000_000,
        );
        let auth = "Bearer caller-token";
        let sent = headers_sent_with(Some(auth)).await;
        assert_eq!(sent.get("authorization").map(String::as_str), Some(auth));
        let marker = sent.get("x-o2-mcp").expect("a marker");
        let verify = |cred| mcp_marker::verify(marker, "acme", "GET", path, cred, now);
        assert_eq!(verify(auth).as_deref(), Some("GetDashboard"));
        assert_eq!(verify("Bearer another-token"), None);

        let sent = headers_sent_with(None).await;
        assert!(!sent.contains_key("authorization"), "{sent:?}");
        let marker = sent.get("x-o2-mcp").expect("a marker");
        let verify = |cred| mcp_marker::verify(marker, "acme", "GET", path, cred, now);
        assert_eq!(verify("").as_deref(), Some("GetDashboard"));
        assert_eq!(verify(auth), None);
    }

    #[test]
    fn apply_search_defaults_ignores_other_tools() {
        let mut args = json!({"request_body": {"query": {"sql": "SELECT 1"}}});
        let original = args.clone();
        apply_search_defaults("CreateDashboard", &mut args);
        assert_eq!(args, original);
    }

    #[tokio::test]
    async fn webhook_urls_and_bearer_tokens_never_reach_the_model() {
        config::cache_stored_grpc_token("instance");
        let (hook, bearer) = (
            "https://hooks.slack.com/services/T0/B0/hookpath",
            "Bearer Zx81kQ",
        );
        crate::tools::init_test_tools().await;
        let secrets = ["hookpath", "Zx81kQ", "huntertwo", "shapelesssecret"];
        let json_body = json!({"url": hook, "note": format!("sent {bearer}")}).to_string();
        let text_body = format!("rejected {bearer} for {hook}");
        let (lookup, mut around, mut header_sets) = (lookup_tool(), lookup_tool(), lookup_tool());
        around.name = "SearchAround".to_string();
        header_sets.name = "ListHeaderSets".to_string();
        let oversized_cookies = json!({
            "set-cookie": ["shapelesssecret"],
            "pad": "x".repeat(MAX_TOOL_RESULT_BYTES),
        })
        .to_string();
        let oversized = json!({
            "took": 1,
            "hits": [{"passcode": "huntertwo"}],
            "pad": "x".repeat(MAX_TOOL_RESULT_BYTES),
        })
        .to_string();
        // Over the limit only until its password is redacted.
        let oversized_password = json!({
            "password": "x".repeat(MAX_TOOL_RESULT_BYTES),
            "note": format!("sent {bearer}"),
        })
        .to_string();
        let dashboard = json!({"dashboard_id": "d1"});
        for detail in [DetailLevel::Summary, DetailLevel::Full] {
            let mut calls = vec![
                (
                    "oversized password, under the limit once redacted",
                    client_answering("200 OK", oversized_password.clone().into_bytes()).await,
                    &lookup,
                    dashboard.clone(),
                    None,
                ),
                (
                    "200 OK",
                    client_answering("200 OK", json_body.clone().into_bytes()).await,
                    &lookup,
                    dashboard.clone(),
                    None,
                ),
                (
                    "403",
                    client_answering("403 Forbidden", text_body.clone().into_bytes()).await,
                    &lookup,
                    dashboard.clone(),
                    Some(true),
                ),
            ];
            // Over-limit bodies the filter cuts; list normalization drops the `set-cookie` key
            // itself.
            let (case, tool, body) = if detail == DetailLevel::Summary {
                ("oversized search, cut by the filter", &around, &oversized)
            } else {
                (
                    "oversized set-cookie, unwrapped into items",
                    &header_sets,
                    &oversized_cookies,
                )
            };
            let client = client_answering("200 OK", body.clone().into_bytes()).await;
            calls.push((case, client, tool, dashboard.clone(), None));
            for (case, client, tool, arguments, failed) in calls {
                let result =
                    execute_tool(&client, "acme", tool, arguments, &detail, None, None).await;
                let text = text_of(&result);
                assert_eq!(result.is_error, failed, "{case} {detail}: {text}");
                assert!(text.contains("[REDACTED]"), "{case} {detail}: {text}");
                assert!(
                    !secrets.iter().any(|secret| text.contains(secret)),
                    "{case} {detail}: {text}"
                );
            }
        }
    }

    /// A `notifications/cancelled` for a running call ends it with the cancelled error.
    #[tokio::test]
    async fn a_cancel_notification_stops_the_running_call() {
        let auth = "Bearer run-token";
        let call = tokio::spawn(async move {
            let run = std::future::pending::<Result<Value, RpcError>>();
            cancellable("acme", Some(auth), None, Some(&json!(41)), run).await
        });
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let cancel = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: None,
            method: "notifications/cancelled".to_string(),
            params: json!({"requestId": 41, "reason": "run cancelled"}),
        };
        let answer = route_request(
            "acme",
            cancel,
            Some(auth.to_string()),
            None,
            ToolAccess::Any,
        )
        .await
        .unwrap();
        assert!(answer.error.is_none());
        let ended = tokio::time::timeout(std::time::Duration::from_secs(2), call)
            .await
            .expect("the call ends on cancel")
            .unwrap();
        let error = ended.expect_err("a cancelled call is an error");
        assert_eq!(error.code, MCPErrorCode::Custom(REQUEST_CANCELLED_RPC_CODE));
    }

    fn cancel_notice(id: u64) -> MCPRequest {
        MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: None,
            method: "notifications/cancelled".to_string(),
            params: json!({"requestId": id}),
        }
    }

    /// Runs a read or a write tools/call through the router's wiring and cancels it mid-flight;
    /// a write is then let finish.
    async fn cancel_mid_flight(id: u64, reads: bool) -> Result<Value, RpcError> {
        let auth = "Bearer mid-flight";
        let tools = [
            operation("SearchSQL", "POST", "/api/{org_id}/_search"),
            operation("UpdateAlert", "PUT", "/api/{org_id}/alerts/{alert_id}"),
        ];
        let lookup = |name: &str| tools.iter().find(|t| t.name == name).cloned();
        let tool = if reads { "SearchSQL" } else { "UpdateAlert" };
        let params = json!({"name": "tools_call", "arguments": {"tool": tool, "args": {}}});
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let request_id = json!(id);
        let call = |_: Value| async move {
            let _ = released.await;
            Ok::<Value, RpcError>(json!("applied"))
        };
        let run = run_tools_call(
            "acme",
            Some(&request_id),
            params,
            lookup,
            (Some(auth), None),
            call,
        );
        tokio::pin!(run);
        let first = tokio::time::timeout(std::time::Duration::ZERO, &mut run).await;
        assert!(first.is_err(), "the call is in flight");
        route_request(
            "acme",
            cancel_notice(id),
            Some(auth.to_string()),
            None,
            ToolAccess::Any,
        )
        .await
        .unwrap();
        // A released read would race its cancel inside `select!`, so only the write is released.
        if !reads {
            let _ = release.send(());
        }
        run.await
    }

    #[test]
    fn only_read_calls_are_cancellable() {
        let tools = [
            operation("SearchSQL", "POST", "/api/{org_id}/_search"),
            operation("StreamList", "GET", "/api/{org_id}/streams"),
            operation("UpdateAlert", "PUT", "/api/{org_id}/alerts/{alert_id}"),
        ];
        let lookup = |name: &str| tools.iter().find(|t| t.name == name).cloned();
        let via =
            |tool: &str| json!({"name": "tools_call", "arguments": {"tool": tool, "args": {}}});
        let cases = [
            (
                "tool_search",
                json!({"name": "tool_search", "arguments": {"query": "x"}}),
                true,
            ),
            ("search via tools_call", via("SearchSQL"), true),
            (
                "pinned GET",
                json!({"name": "StreamList", "arguments": {}}),
                true,
            ),
            ("write via tools_call", via("UpdateAlert"), false),
            (
                "pinned write",
                json!({"name": "UpdateAlert", "arguments": {}}),
                false,
            ),
            ("unknown tool", via("Nope"), false),
            ("no name", json!({}), false),
        ];
        for (case, params, reads) in cases {
            assert_eq!(call_reads_only(&params, lookup), reads, "{case}");
        }
    }

    /// A write already sent must finish and record its action, so its cancel is ignored.
    #[tokio::test]
    async fn a_cancel_is_ignored_for_a_write_and_stops_a_read() {
        assert_eq!(
            cancel_mid_flight(51, false).await.ok(),
            Some(json!("applied"))
        );
        let read = cancel_mid_flight(52, true).await;
        assert_eq!(
            read.unwrap_err().code,
            MCPErrorCode::Custom(REQUEST_CANCELLED_RPC_CODE)
        );
    }

    /// Callers with neither credentials nor a session would share one key, so none registers.
    #[tokio::test]
    async fn an_anonymous_call_cannot_be_cancelled_by_another_caller() {
        let (release, released) = tokio::sync::oneshot::channel::<()>();
        let id = json!(53);
        let run = cancellable("acme", None, None, Some(&id), async move {
            let _ = released.await;
            Ok::<Value, RpcError>(json!("done"))
        });
        tokio::pin!(run);
        assert!(
            tokio::time::timeout(std::time::Duration::ZERO, &mut run)
                .await
                .is_err()
        );
        assert!(
            !cancel::cancel("acme", None, None, &id),
            "nothing to cancel"
        );
        let _ = release.send(());
        assert_eq!(run.await.ok(), Some(json!("done")));
    }

    /// Two clients on one token both run request 41; a cancel from one stops only its own call.
    #[tokio::test]
    async fn a_cancel_reaches_only_the_client_session_that_sent_it() {
        let auth = "Bearer shared-run-token";
        let origin = |session: &str| Origin {
            session_id: session.to_string(),
            user_email: "sre@example.com".to_string(),
            turn_id: None,
            approval: None,
        };
        let a = origin("6f1d0c3e-2b4a-4c8e-9a7d-1e2f3a4b5c6d");
        let b = origin("7a2e1d4f-3c5b-4d9f-8b6e-2f3a4b5c6d7e");
        let run = |session: String| {
            tokio::spawn(async move {
                let call = std::future::pending::<Result<Value, RpcError>>();
                cancellable("acme", Some(auth), Some(&session), Some(&json!(41)), call).await
            })
        };
        let call_a = run(a.session_id.clone());
        let call_b = run(b.session_id.clone());
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        let cancel = MCPRequest {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: None,
            method: "notifications/cancelled".to_string(),
            params: json!({"requestId": 41}),
        };
        route_request(
            "acme",
            cancel,
            Some(auth.to_string()),
            Some(&b),
            ToolAccess::Any,
        )
        .await
        .unwrap();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(2), call_b)
            .await
            .expect("b ends on its cancel")
            .unwrap();
        assert_eq!(
            ended.unwrap_err().code,
            MCPErrorCode::Custom(REQUEST_CANCELLED_RPC_CODE)
        );
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        assert!(!call_a.is_finished(), "a still runs");
        call_a.abort();
    }

    fn record_stopped_search(
        org_id: String,
        trace_id: String,
    ) -> futures_util::future::BoxFuture<'static, ()> {
        STOPPED_SEARCHES.lock().unwrap().push((org_id, trace_id));
        Box::pin(async {})
    }

    fn search_stopped(trace_id: &str) -> bool {
        STOPPED_SEARCHES
            .lock()
            .unwrap()
            .iter()
            .any(|(org, id)| org == "acme" && id == trace_id)
    }

    /// Dropping a read leaves its search running, so the cancel must stop it by the trace id sent.
    #[tokio::test]
    async fn a_cancelled_read_stops_the_search_it_sent() {
        use tokio::io::AsyncReadExt;

        cancel::set_search_cancel(record_stopped_search);
        config::cache_stored_grpc_token("instance");
        let (listener, base) = loopback_listener().await;
        let (head_tx, head_rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let (mut head, mut chunk) = (Vec::new(), [0u8; 1024]);
            while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                let n = socket.read(&mut chunk).await.unwrap();
                if n == 0 {
                    break;
                }
                head.extend_from_slice(&chunk[..n]);
            }
            let _ = head_tx.send(String::from_utf8_lossy(&head).to_string());
            let _ = socket.read(&mut chunk).await;
        });
        let client = rmcp_openapi::HttpClient::new().with_base_url(base).unwrap();
        let auth = "Bearer search-cancel";
        let call = tokio::spawn(async move {
            let tool = operation("StreamList", "GET", "/api/{org_id}/streams");
            let run = async {
                let detail = DetailLevel::default();
                let result =
                    execute_tool(&client, "acme", &tool, json!({}), &detail, Some(auth), None)
                        .await;
                Ok::<Value, RpcError>(serde_json::to_value(result)?)
            };
            cancellable("acme", Some(auth), None, Some(&json!(71)), run).await
        });
        let head = tokio::time::timeout(std::time::Duration::from_secs(5), head_rx)
            .await
            .expect("the read reaches the search")
            .unwrap();
        let trace_id = head
            .lines()
            .find_map(|line| line.strip_prefix("x-openobserve-trace-id: "))
            .unwrap_or_else(|| panic!("no trace id sent: {head}"))
            .to_string();
        assert_eq!(trace_id.len(), 32, "{head}");
        assert!(!search_stopped(&trace_id), "the search still runs");

        route_request(
            "acme",
            cancel_notice(71),
            Some(auth.to_string()),
            None,
            ToolAccess::Any,
        )
        .await
        .unwrap();
        let ended = tokio::time::timeout(std::time::Duration::from_secs(2), call)
            .await
            .expect("the call ends on cancel")
            .unwrap();
        assert_eq!(
            ended.unwrap_err().code,
            MCPErrorCode::Custom(REQUEST_CANCELLED_RPC_CODE)
        );
        assert!(search_stopped(&trace_id), "the cancel stops that search");
    }

    /// A read that ends on its own stops nothing; a call without an id sends no trace id.
    #[tokio::test]
    async fn a_finished_read_stops_no_search() {
        cancel::set_search_cancel(record_stopped_search);
        let auth = Some("Bearer finished-read");
        let traced = || async { Ok::<Value, RpcError>(json!(cancel::search_trace_id())) };
        let sent = cancellable("acme", auth, None, Some(&json!(72)), traced())
            .await
            .unwrap();
        let trace_id = sent
            .as_str()
            .expect("a registered read runs under a trace id");
        assert!(!search_stopped(trace_id));

        let untracked = cancellable("acme", auth, None, None, traced()).await;
        assert_eq!(untracked.unwrap(), Value::Null);
    }
}
