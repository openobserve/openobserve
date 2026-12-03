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
use rmcp_openapi::error::{NetworkErrorCategory, ToolCallError, ToolCallExecutionError};
use serde_json::{Value, json};

use super::{
    approval, cancel,
    ledger::{self, Origin},
    response_filter::filter_response,
    streaming::{StreamClient, StreamRead, StreamedCall, TypedOneShot},
    tools::{
        get_pinned_tools, get_shared_http_client, get_stream_client, get_tool_metadata,
        is_read_only, requires_confirmation, tool_search,
    },
    types::*,
};

/// Answer given to tool calls when the MCP tool registry was never built.
const MCP_DISABLED_MESSAGE: &str = "MCP is disabled on this node (ZO_MCP_ENABLED=false)";
const READ_ONLY_REFUSAL: &str = "OpenObserve changes are not available to AutoResolve.";

/// The JSON-RPC error a cancelled request ends with; MCP sets none, so this is LSP's.
const REQUEST_CANCELLED_RPC_CODE: i32 = -32800;
/// Largest upstream text a tool result carries; more would swamp most models' context windows.
const MAX_TOOL_RESULT_BYTES: usize = 1024 * 1024;
/// Rows a stream may hold while it is read; a text format can render them under the result limit.
const MAX_STREAM_HELD_BYTES: usize = 2 * MAX_TOOL_RESULT_BYTES;
const SQL_SIZE_HINT: &str = "For SQL, aggregate (GROUP BY, histogram) or select fewer fields.";

/// A failed request, carrying the JSON-RPC code the client should see.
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
    code: Option<u16>,
}

impl ToolFailure {
    /// The MCP layer refused or could not run the call.
    pub(crate) fn mcp(status: u16, text: String) -> Self {
        Self {
            text,
            status,
            origin: "mcp",
            code: None,
        }
    }

    /// The API answered with a non-success HTTP status.
    pub(crate) fn backend(status: u16, text: String) -> Self {
        Self {
            text,
            status,
            origin: "backend",
            code: None,
        }
    }

    /// The search stream sent an `error` event inside a successful response.
    pub(crate) fn stream(status: u16, code: Option<u16>, text: String) -> Self {
        Self {
            text,
            status,
            origin: "stream",
            code,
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
        let mut error = json!({"status": self.status, "origin": self.origin});
        if let Some(code) = self.code {
            error["code"] = json!(code);
        }
        ToolsCallResult {
            content: vec![ToolContent::Text {
                text: clipped(self.text),
            }],
            is_error: Some(true),
            structured_content: Some(json!({ "o2_error": error })),
        }
    }
}

/// The one-shot client with the caller's credentials, and the client streamed tools run on.
#[derive(Clone, Copy)]
struct Clients<'a> {
    api: &'a rmcp_openapi::HttpClient,
    stream: &'a StreamClient,
}

/// What the API sent back, one-shot or as a stream read by its own client.
enum Upstream {
    OneShot(Box<rmcp_openapi::HttpResponse>),
    Stream(StreamedCall, Box<StreamRead>),
}

impl Upstream {
    fn status(&self) -> u16 {
        match self {
            Self::OneShot(response) => response.status_code,
            Self::Stream(_, read) => read.status,
        }
    }

    fn body(&self) -> &str {
        match self {
            Self::OneShot(response) => &response.body,
            Self::Stream(_, read) => &read.body,
        }
    }

    fn is_success(&self) -> bool {
        match self {
            Self::OneShot(response) => response.is_success,
            Self::Stream(_, read) => read.is_success(),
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
        MCPMethod::ToolsList => handle_tools_list().map_err(RpcError::from),
        MCPMethod::ToolsCall => {
            let call =
                handle_tools_call(org_id, request.params, auth_token.clone(), origin, access);
            let session = origin.map(|o| o.session_id.as_str());
            cancellable(
                org_id,
                auth_token.as_deref(),
                session,
                request.id.as_ref(),
                call,
            )
            .await
        }
        MCPMethod::ServerDiscover => handle_server_discover().map_err(RpcError::from),
        // Notifications are one-way; no response body required (HTTP layer returns 202)
        MCPMethod::NotificationsInitialized => Ok(Value::Null),
        MCPMethod::NotificationsCancelled => {
            if let Some(id) = request.params.get("requestId") {
                let session = origin.map(|o| o.session_id.as_str());
                cancel::cancel(org_id, auth_token.as_deref(), session, id);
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
fn handle_tools_list() -> Result<Value> {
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
    tools.extend_from_slice(get_pinned_tools());

    let result = ToolsListResult { tools };
    Ok(serde_json::to_value(&result)?)
}

/// Default and maximum limits for tool_search results
const DEFAULT_SEARCH_LIMIT: usize = 3;
const MAX_SEARCH_LIMIT: usize = 20;

/// Handle tool_search - search for tools by query
fn handle_tool_search(query: &str, limit: Option<usize>) -> Result<Value> {
    let limit = limit.unwrap_or(DEFAULT_SEARCH_LIMIT).min(MAX_SEARCH_LIMIT);
    let results = tool_search(query, limit);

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
    if access == ToolAccess::ReadOnly && !is_read_only(metadata) {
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
    // Find the tool metadata for execution
    let tool_metadata = get_tool_metadata(tool_name)
        .ok_or_else(|| RpcError::invalid_params(format!("Unknown tool: {tool_name}")))?;
    refuse_change(access, &tool_metadata)?;
    approval::check(
        org_id,
        &tool_metadata.name,
        requires_confirmation(&tool_metadata),
        origin,
        &args,
    )
    .await?;

    let client = authorized_client(auth_token.clone());
    let clients = Clients {
        api: &client,
        stream: get_stream_client(),
    };
    let result = execute_tool(
        clients,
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
            let result = handle_tool_search(&args.query, args.limit)?;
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

/// Run `call` until it ends or the caller cancels its request id; a notification has no id.
async fn cancellable(
    org_id: &str,
    auth_token: Option<&str>,
    session: Option<&str>,
    request_id: Option<&Value>,
    call: impl std::future::Future<Output = Result<Value, RpcError>>,
) -> Result<Value, RpcError> {
    let Some(id) = request_id else {
        return call.await;
    };
    let flight = cancel::InFlight::register(org_id, auth_token, session, id);
    // Dropping the call drops its upstream read, which cancels the search.
    tokio::select! {
        result = call => result,
        () = flight.cancelled() => Err(RpcError {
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

fn structured_content(content_text: &str) -> Option<Value> {
    // The spec types structuredContent as an object; arrays and scalars stay text-only
    serde_json::from_str::<Value>(content_text)
        .ok()
        .filter(Value::is_object)
}

/// The shared HTTP client, carrying the caller's own credentials when it sent any.
fn authorized_client(auth_token: Option<String>) -> rmcp_openapi::HttpClient {
    let shared_client = get_shared_http_client();
    match auth_token {
        Some(token) => shared_client.with_authorization(&token),
        None => shared_client.clone(),
    }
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

/// A tool whose request is a SQL query: the search route, one-shot or streamed.
fn is_sql_tool(metadata: &rmcp_openapi::ToolMetadata) -> bool {
    metadata.path.ends_with("/_search") || metadata.path.ends_with("/_search_stream")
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

/// Execute a tool through its client; every failure comes back as an `isError` result.
async fn execute_tool(
    clients: Clients<'_>,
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
    let streamed = StreamedCall::prepare(&metadata.name, &mut arguments, origin);
    let typed = streamed
        .is_none()
        .then(|| TypedOneShot::prepare(&metadata.name, &mut arguments, origin))
        .flatten();
    let started = std::time::Instant::now();

    let before = match &ledger_plan {
        Some(plan) => plan.before(auth_token).await,
        None => None,
    };

    let sent = match streamed {
        Some(call) => clients
            .stream
            .call(
                metadata,
                &arguments,
                auth_token,
                &call,
                MAX_STREAM_HELD_BYTES,
            )
            .await
            .map(|read| Upstream::Stream(call, Box::new(read))),
        None => {
            let one_shot = crate::streaming::one_shot_route(metadata);
            clients
                .api
                .execute_tool_call(one_shot.as_ref().unwrap_or(metadata), &arguments)
                .await
                .map(|response| Upstream::OneShot(Box::new(response)))
        }
    };
    let upstream = match sent {
        Ok(upstream) => upstream,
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
        ledger::finish(plan, before, upstream.status(), upstream.body(), auth_token).await;
    }

    if !upstream.is_success() {
        let status = upstream.status();
        return ToolFailure::backend(status, format!("Error {status}: {}", upstream.body()))
            .into_result();
    }

    let body = match upstream {
        Upstream::Stream(call, read) => {
            match call.finish(*read, started.elapsed().as_millis() as usize) {
                Ok(body) => body,
                Err(failure) => return failure.into_result(),
            }
        }
        Upstream::OneShot(response) => match &typed {
            Some(typed) => typed.finish(response.body),
            None => response.body,
        },
    };
    let content_text = filter_response(&metadata.name, &body, detail);
    if content_text.len() > MAX_TOOL_RESULT_BYTES {
        return ToolFailure::too_large(content_text.len(), is_sql_tool(metadata)).into_result();
    }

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
    use std::time::Duration;

    use super::*;
    use crate::tools;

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

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = url::Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = Vec::new();
            let mut chunk = [0u8; 1024];
            while !buf.windows(2).any(|w| w == b"\r\n") {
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
            String::from_utf8_lossy(&buf)
                .lines()
                .next()
                .unwrap()
                .to_string()
        });

        let metadata = dashboard_tool();
        let mut arguments = json!({"org_id": "acme", "dashboard_id": dashboard_id});
        encode_path_parameters(&metadata, &mut arguments).unwrap();
        rmcp_openapi::HttpClient::new()
            .with_base_url(base)
            .unwrap()
            .execute_tool_call(&metadata, &arguments)
            .await
            .unwrap();
        server.await.unwrap()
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

        let result = handle_tools_list();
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

        let result = handle_tool_search("some query", None);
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

    /// A stream client no one-shot test reaches.
    fn unused_stream_client() -> StreamClient {
        StreamClient::new(
            reqwest::Client::new(),
            url::Url::parse("http://127.0.0.1:9/").unwrap(),
        )
    }

    async fn run(client: &rmcp_openapi::HttpClient, arguments: Value) -> ToolsCallResult {
        let stream = unused_stream_client();
        let clients = Clients {
            api: client,
            stream: &stream,
        };
        execute_tool(
            clients,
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
            assert_eq!(
                result.structured_content,
                Some(json!({"o2_error": {"status": 400, "origin": "mcp"}})),
                "{arguments}"
            );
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
        assert_eq!(
            result.structured_content,
            Some(json!({"o2_error": {"status": 504, "origin": "mcp"}}))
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
    async fn an_oversized_error_body_keeps_its_status_and_is_clipped() {
        let body = json_body_of(2 * MAX_TOOL_RESULT_BYTES);
        let client = client_answering("500 Internal Server Error", body).await;
        let result = run(&client, json!({ "dashboard_id": "d1" })).await;

        assert_eq!(result.is_error, Some(true));
        let text = text_of(&result);
        assert!(
            text.starts_with(r#"Error 500: {"pad":"x"#),
            "{}",
            &text[..40]
        );
        assert!(text.ends_with("… [truncated]"));
        assert!(text.len() < MAX_TOOL_RESULT_BYTES + 64, "{}", text.len());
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
        let search = crate::streaming::route_through_streams(vec![
            operation("SearchSQL", "POST", "/api/{org_id}/_search"),
            operation("SearchStreamHttp2", "POST", "/api/{org_id}/_search_stream"),
        ])
        .unwrap()
        .remove(0);
        let change = operation("CreateDashboard", "POST", "/api/{org_id}/dashboards");
        let list = operation("StreamList", "GET", "/api/{org_id}/streams");
        let cases = [
            ("run token, change", ReadOnly, &change, false),
            ("run token, GET read", ReadOnly, &list, true),
            ("run token, streamed search", ReadOnly, &search, true),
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

    /// One step of a fake search stream: send SSE text, or stay silent for a while.
    enum Step {
        Send(String),
        Wait(u64),
    }

    /// What the fake stream saw: the request, and whether the client hung up on it.
    struct Seen {
        request: String,
        hung_up: bool,
    }

    fn sse(events: &[config::meta::search::StreamResponses]) -> String {
        events
            .iter()
            .flat_map(|e| e.to_chunks())
            .map(|c| String::from_utf8(c.unwrap().to_vec()).unwrap())
            .collect()
    }

    async fn read_request(socket: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;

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
        String::from_utf8_lossy(&request).to_string()
    }

    /// A search stream that plays `steps` on its streaming route (404 elsewhere), then closes, or
    /// with `hold` waits for the client to hang up.
    async fn sse_upstream(
        steps: Vec<Step>,
        hold: bool,
        idle_ms: u64,
    ) -> (StreamClient, tokio::task::JoinHandle<Seen>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let (listener, base) = loopback_listener().await;
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_request(&mut socket).await;
            if !request.lines().next().unwrap().contains("_stream") {
                let _ = socket
                    .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 2\r\n\r\n{}")
                    .await;
                return Seen {
                    request,
                    hung_up: false,
                };
            }
            let head =
                "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n";
            let mut hung_up = socket.write_all(head.as_bytes()).await.is_err();
            for step in steps {
                match step {
                    Step::Send(text) => hung_up |= socket.write_all(text.as_bytes()).await.is_err(),
                    Step::Wait(ms) => tokio::time::sleep(Duration::from_millis(ms)).await,
                }
                if hung_up {
                    break;
                }
            }
            if hold && !hung_up {
                let mut buf = [0u8; 64];
                let read = tokio::time::timeout(Duration::from_secs(5), socket.read(&mut buf));
                hung_up = matches!(read.await, Ok(Ok(0) | Err(_)));
            }
            Seen { request, hung_up }
        });
        let client = StreamClient::new(reqwest::Client::new(), base)
            .with_idle(Duration::from_millis(idle_ms));
        (client, server)
    }

    fn search_tool() -> rmcp_openapi::ToolMetadata {
        crate::streaming::route_through_streams(vec![
            operation("SearchSQL", "POST", "/api/{org_id}/_search"),
            operation("SearchStreamHttp2", "POST", "/api/{org_id}/_search_stream"),
        ])
        .unwrap()
        .remove(0)
    }

    async fn run_streamed(stream: &StreamClient, arguments: Value) -> ToolsCallResult {
        let api = client_refused().await;
        let clients = Clients { api: &api, stream };
        execute_tool(
            clients,
            "acme",
            &search_tool(),
            arguments,
            &DetailLevel::Summary,
            None,
            None,
        )
        .await
    }

    fn page(hits: Vec<Value>, streaming_aggs: bool) -> config::meta::search::StreamResponses {
        use config::meta::search::{Response, StreamResponses, TimeOffset};
        StreamResponses::SearchResponse {
            results: Response {
                hits,
                trace_id: "t1".to_string(),
                ..Default::default()
            },
            streaming_aggs,
            streaming_id: None,
            time_offset: TimeOffset {
                start_time: 0,
                end_time: 1,
            },
        }
    }

    fn rows(n: usize) -> Vec<Value> {
        (0..n).map(|i| json!({"i": i})).collect()
    }

    fn sql_search() -> Value {
        json!({"request_body": {"query": {"sql": "SELECT * FROM t", "start_time": 1, "end_time": 2, "size": 10}}})
    }

    #[tokio::test]
    async fn streamed_tools_fold_the_stream_into_their_one_shot_shape() {
        use config::meta::search::StreamResponses;

        let search = |query: Value| json!({"request_body": {"query": query}});
        let query = json!({"sql": "SELECT * FROM t", "start_time": 1, "end_time": 2, "size": 10});
        let default_limit = config::get_config().limit.query_default_limit as usize;
        let size_zero = json!({"sql": "SELECT k, count(*) FROM t GROUP BY k", "start_time": 1, "end_time": 2, "size": 0});
        let error = StreamResponses::Error {
            code: 400,
            message: "unknown field 'x'".to_string(),
            error_detail: None,
            hint: None,
            suggestions: Some(vec!["xy".to_string()]),
            trace_id: Some("t1".to_string()),
            error_code: Some(20004),
        };
        // (case, arguments, events, expected fields of the result, or the error text)
        type Case = (
            &'static str,
            Value,
            Vec<StreamResponses>,
            Result<Value, &'static str>,
        );
        let cases: Vec<Case> = vec![
            (
                "pages and hits chunks fold in order",
                search(query.clone()),
                vec![
                    page(rows(2), false),
                    StreamResponses::SearchResponseHits {
                        hits: vec![json!({"i": 2})],
                    },
                    page(vec![json!({"i": 3})], false),
                    StreamResponses::Done,
                ],
                Ok(json!({"hits": rows(4), "total": 4, "is_partial": false})),
            ),
            (
                "a default-limit result is cut and flagged as `_search` does",
                search(
                    json!({"sql": "SELECT * FROM t", "start_time": 1, "end_time": 2, "size": 0}),
                ),
                vec![page(rows(default_limit + 1), false), StreamResponses::Done],
                Ok(
                    json!({"total": default_limit, "is_partial": true, "function_error": [config::meta::search::CAPPED_RESULTS_MSG]}),
                ),
            ),
            (
                "aggregate partitions replace each other and fold to the final values",
                search(query.clone()),
                vec![
                    page(vec![json!({"k": "a", "n": 1})], true),
                    page(vec![json!({"k": "a", "n": 3})], true),
                    StreamResponses::Done,
                ],
                Ok(json!({"hits": [{"k": "a", "n": 3}], "total": 1, "is_partial": false})),
            ),
            (
                "a grouped result over the row cap still caps at it",
                search(size_zero),
                vec![
                    page(rows(3), true),
                    page(rows(default_limit + 5), true),
                    StreamResponses::Done,
                ],
                Ok(json!({"total": default_limit, "is_partial": true})),
            ),
            (
                "a stream cut before it ends is partial",
                search(query.clone()),
                vec![page(rows(1), false)],
                Ok(json!({"total": 1, "is_partial": true})),
            ),
            (
                "the output format applies to the folded rows",
                json!({"request_body": {"query": query.clone(), "agent_options": {"output_format": "csv"}}}),
                vec![page(rows(2), false), StreamResponses::Done],
                Ok(json!({"format": "csv", "data": "i\n0\n1"})),
            ),
            (
                "an error mid-stream is a tool error with its suggestions",
                search(query.clone()),
                vec![page(rows(1), false), error, StreamResponses::Done],
                Err(
                    r#"Error 400: {"code":20004,"message":"unknown field 'x'","suggestions":["xy"],"trace_id":"t1"}"#,
                ),
            ),
        ];
        for (case, arguments, events, expected) in cases {
            let (stream, server) = sse_upstream(vec![Step::Send(sse(&events))], false, 5_000).await;
            let result = run_streamed(&stream, arguments).await;
            let request = server.await.unwrap().request;
            match expected {
                Ok(fields) => {
                    assert_eq!(result.is_error, None, "{case}: {}", text_of(&result));
                    let body = result.structured_content.unwrap();
                    for (key, value) in fields.as_object().unwrap() {
                        assert_eq!(&body[key], value, "{case}: {key}");
                    }
                }
                Err(text) => {
                    assert_eq!(text_of(&result), text, "{case}");
                    assert_eq!(
                        result.structured_content,
                        Some(
                            json!({"o2_error": {"status": 400, "origin": "stream", "code": 20004}})
                        ),
                        "{case}"
                    );
                }
            }
            if case.contains("default-limit") {
                assert!(
                    request.contains(&format!("\"size\":{}", default_limit + 1)),
                    "{request}"
                );
            }
        }
    }

    /// The streamed request carries the route, query, body and the caller's credentials.
    #[tokio::test]
    async fn a_streamed_call_sends_the_one_shot_request_on_the_stream_route() {
        use config::meta::search::StreamResponses;

        let (stream, server) = sse_upstream(
            vec![Step::Send(sse(&[StreamResponses::Done]))],
            false,
            5_000,
        )
        .await;
        let api = client_refused().await;
        let mut arguments = sql_search();
        arguments["size"] = json!(7);
        let result = execute_tool(
            Clients {
                api: &api,
                stream: &stream,
            },
            "acme",
            &search_tool(),
            arguments,
            &DetailLevel::Summary,
            Some("Basic dXNlcjpwYXNz"),
            None,
        )
        .await;
        assert_eq!(result.is_error, None, "{}", text_of(&result));
        let request = server.await.unwrap().request;
        let first = request.lines().next().unwrap();
        assert!(
            first.starts_with("POST /api/acme/_search_stream?size=7 "),
            "{first}"
        );
        assert!(
            request.contains("authorization: Basic dXNlcjpwYXNz"),
            "{request}"
        );
        assert!(request.contains(r#""sql":"SELECT * FROM t""#), "{request}");
    }

    /// Progress keeps a slow search alive; silence ends it with what was folded, as partial.
    #[tokio::test]
    async fn a_streamed_search_ends_only_after_an_idle_gap() {
        use config::meta::search::StreamResponses;

        let progress = |percent| sse(&[StreamResponses::Progress { percent }]);
        let mut slow = vec![Step::Send(sse(&[page(rows(1), false)]))];
        for percent in 1..=8 {
            slow.extend([Step::Wait(100), Step::Send(progress(percent))]);
        }
        slow.push(Step::Send(sse(&[
            page(rows(1), false),
            StreamResponses::Done,
        ])));
        let (stream, server) = sse_upstream(slow, false, 300).await;
        let result = run_streamed(&stream, sql_search()).await;
        assert_eq!(result.is_error, None, "{}", text_of(&result));
        let body = result.structured_content.unwrap();
        assert_eq!(
            (&body["total"], &body["is_partial"]),
            (&json!(2), &json!(false)),
            "800 ms of progress outlives a 300 ms idle timeout"
        );
        assert!(!server.await.unwrap().hung_up);

        let heartbeats: Vec<Step> = (0..30)
            .flat_map(|_| {
                [
                    Step::Wait(100),
                    Step::Send(": heartbeat\n\nevent: progress\ndata:\n\n".to_string()),
                ]
            })
            .collect();
        for (case, gap) in [
            ("a silent gap", vec![Step::Wait(3_000)]),
            ("a heartbeat-only gap", heartbeats),
        ] {
            let mut steps = vec![Step::Send(sse(&[page(rows(2), false)]))];
            steps.extend(gap);
            let (stream, server) = sse_upstream(steps, true, 300).await;
            let started = std::time::Instant::now();
            let result = run_streamed(&stream, sql_search()).await;
            assert!(
                started.elapsed() < Duration::from_millis(1_500),
                "{case}: ended {:?} in, not after the 300 ms idle timeout",
                started.elapsed()
            );
            assert_eq!(result.is_error, None, "{case}: {}", text_of(&result));
            let body = result.structured_content.unwrap();
            assert_eq!(body["total"], json!(2), "{case}");
            assert_eq!(body["is_partial"], json!(true), "{case}");
            assert_eq!(
                body["advisory"],
                json!("no data for 0.3 s; result incomplete. Narrow the window or aggregate."),
                "{case}"
            );
            assert!(
                server.await.unwrap().hung_up,
                "{case}: the search is cancelled"
            );
        }
    }

    /// A stream that goes idle before any result is a tool error, not an empty result.
    #[tokio::test]
    async fn a_stream_idle_before_any_result_is_a_tool_error() {
        let steps = vec![Step::Send(": heartbeat\n\n".to_string()), Step::Wait(1_000)];
        let (stream, server) = sse_upstream(steps, true, 300).await;
        let result = run_streamed(&stream, sql_search()).await;
        assert_eq!(text_of(&result), "SQL stream idle for 0.3 s");
        assert_eq!(
            result.structured_content,
            Some(json!({"o2_error": {"status": 504, "origin": "mcp"}}))
        );
        assert!(server.await.unwrap().hung_up);
    }

    /// A run cancelled mid-search drops the call, which hangs up on the search and so cancels it.
    #[tokio::test]
    async fn cancelling_a_streamed_call_hangs_up_on_the_search() {
        let steps = vec![Step::Send(sse(&[page(rows(1), false)]))];
        let (stream, server) = sse_upstream(steps, true, 5_000).await;
        let cancelled = tokio::time::timeout(
            Duration::from_millis(300),
            run_streamed(&stream, sql_search()),
        )
        .await;
        assert!(cancelled.is_err(), "the call was still reading");
        assert!(server.await.unwrap().hung_up);
    }

    /// The size gate tells a SQL caller how to shrink the result.
    #[tokio::test]
    async fn an_oversized_sql_result_gets_the_aggregate_hint() {
        use config::meta::search::StreamResponses;

        let wide: Vec<Value> = (0..40)
            .map(|i| json!({"i": i, "pad": "x".repeat(32 * 1024)}))
            .collect();
        let steps = vec![Step::Send(sse(&[page(wide, false), StreamResponses::Done]))];
        let (stream, _server) = sse_upstream(steps, false, 5_000).await;
        let result = run_streamed(&stream, sql_search()).await;
        let text = text_of(&result);
        assert!(text.starts_with("Result too large"), "{text}");
        assert!(
            text.ends_with("For SQL, aggregate (GROUP BY, histogram) or select fewer fields."),
            "{text}"
        );
        assert_eq!(
            result.structured_content,
            Some(json!({"o2_error": {"status": 413, "origin": "mcp"}}))
        );
    }

    /// A terminal frame ends the read at once, even while the upstream keeps the body open.
    #[tokio::test]
    async fn a_done_frame_ends_the_read_without_waiting_for_idle() {
        use config::meta::search::StreamResponses;

        let steps = vec![Step::Send(sse(&[
            page(rows(2), false),
            StreamResponses::Done,
        ]))];
        let (stream, server) = sse_upstream(steps, true, 5_000).await;
        let started = std::time::Instant::now();
        let result = run_streamed(&stream, sql_search()).await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        let body = result.structured_content.unwrap();
        assert_eq!(
            (&body["total"], &body["is_partial"]),
            (&json!(2), &json!(false))
        );
        assert!(server.await.unwrap().hung_up);
    }

    /// The size gate applies while the stream is read: an oversized search is stopped, not
    /// buffered.
    #[tokio::test]
    async fn an_oversized_stream_is_refused_while_it_is_read() {
        let wide = |from: usize| -> Vec<Value> {
            (from..from + 40)
                .map(|i| json!({"i": i, "pad": "x".repeat(32 * 1024)}))
                .collect()
        };
        let steps = vec![
            Step::Send(sse(&[page(wide(0), false)])),
            Step::Send(sse(&[page(wide(40), false)])),
        ];
        let (stream, server) = sse_upstream(steps, true, 5_000).await;
        let started = std::time::Instant::now();
        let result = run_streamed(&stream, sql_search()).await;
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "{:?}",
            started.elapsed()
        );
        let text = text_of(&result);
        assert!(text.starts_with("Result too large"), "{text}");
        assert!(text.ends_with(SQL_SIZE_HINT), "{text}");
        assert!(server.await.unwrap().hung_up, "the search is cancelled");
    }

    /// The proxy forwards `notifications/cancelled` for a running SearchSQL; the search is cut.
    #[tokio::test]
    async fn a_cancel_notification_stops_the_running_search() {
        let steps = vec![Step::Send(sse(&[page(rows(1), false)]))];
        let (stream, server) = sse_upstream(steps, true, 5_000).await;
        let auth = "Bearer run-token";
        let call = tokio::spawn(async move {
            let run = async {
                serde_json::to_value(run_streamed(&stream, sql_search()).await)
                    .map_err(RpcError::from)
            };
            cancellable("acme", Some(auth), None, Some(&json!(41)), run).await
        });
        tokio::time::sleep(Duration::from_millis(200)).await;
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
        let ended = tokio::time::timeout(Duration::from_secs(2), call)
            .await
            .expect("the call ends on cancel")
            .unwrap();
        let error = ended.expect_err("a cancelled call is an error");
        assert_eq!(error.code, MCPErrorCode::Custom(REQUEST_CANCELLED_RPC_CODE));
        assert!(server.await.unwrap().hung_up, "the search is cancelled");
    }

    /// Two clients on one token both run request 41; a cancel from one stops only its own call.
    #[tokio::test]
    async fn a_cancel_reaches_only_the_client_session_that_sent_it() {
        let auth = "Bearer shared-run-token";
        let origin = |session: &str| Origin {
            session_id: session.to_string(),
            ..rca_origin()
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
        tokio::time::sleep(Duration::from_millis(100)).await;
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
        let ended = tokio::time::timeout(Duration::from_secs(2), call_b)
            .await
            .expect("b ends on its cancel")
            .unwrap();
        assert_eq!(
            ended.unwrap_err().code,
            MCPErrorCode::Custom(REQUEST_CANCELLED_RPC_CODE)
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert!(!call_a.is_finished(), "a still runs");
        call_a.abort();
    }

    fn rca_origin() -> Origin {
        Origin {
            user_email: format!(
                "{}acme{}",
                config::meta::user::SRE_AGENT_EMAIL_PREFIX,
                config::meta::user::SRE_AGENT_EMAIL_SUFFIX
            ),
            session_id: "0b9c5a52-4a7a-4a8e-9d7f-0d7c2b1e4f10".to_string(),
            turn_id: None,
            approval: None,
        }
    }

    /// An RCA read carries what grading needs even after o2-ai spills its rows out of the
    /// transcript.
    #[tokio::test]
    async fn an_rca_result_carries_a_grading_summary_that_survives_a_spill() {
        use config::meta::{
            oncall::rca_run::{TimeWindow, change_rows, evidence_target, observed_window},
            search::StreamResponses,
        };

        let input = json!({"request_body": {"query": {"sql": "SELECT * FROM deploys",
            "start_time": 1_792_177_500_000_000_i64, "end_time": 1_792_181_100_000_000_i64, "size": 10},
            "agent_options": {"output_format": "csv"}}});
        let deploy = json!({"_timestamp": 1_792_178_000_000_000_i64, "service": "api", "old_limit": "10", "new_limit": "20"});
        let events = sse(&[page(vec![deploy], false), StreamResponses::Done]);
        for (case, origin) in [("rca", Some(rca_origin())), ("chat", None)] {
            let (stream, server) =
                sse_upstream(vec![Step::Send(events.clone())], false, 5_000).await;
            let api = client_refused().await;
            let result = execute_tool(
                Clients {
                    api: &api,
                    stream: &stream,
                },
                "acme",
                &search_tool(),
                input.clone(),
                &DetailLevel::Summary,
                None,
                origin.as_ref(),
            )
            .await;
            let body = result.structured_content.unwrap();
            let request = server.await.unwrap().request;
            assert!(
                !request.contains(r#""timeout""#),
                "{case}: the engine default is long enough"
            );
            if origin.is_none() {
                assert!(body.get(crate::streaming::EVIDENCE_KEY).is_none(), "{case}");
                continue;
            }
            assert_eq!(body["format"], json!("csv"), "{case}");
            let evidence = body[crate::streaming::EVIDENCE_KEY].clone();
            let pointer = "This result was 90000 bytes, so it was written to /w/x.json (3 lines).";
            let meta = json!({"_o2_meta": {"evidence": evidence}});
            let spilled = json!({"output": format!("{pointer}\n{meta}")});
            let target = evidence_target("SearchSQL", &input);
            assert!(
                change_rows("SearchSQL", &spilled)
                    .unwrap()
                    .contains(r#""new_limit":"20""#)
            );
            assert_eq!(
                observed_window("SearchSQL", &spilled, &target),
                Some(TimeWindow {
                    start: 1_792_178_000_000_000,
                    end: 1_792_178_000_000_000
                })
            );
        }
    }

    #[test]
    fn an_rca_search_without_a_deadline_gets_the_turn_s() {
        use crate::streaming::fill_engine_timeout;

        let filled = |body: Value, engine: u64| {
            let mut body = body;
            fill_engine_timeout(&mut body, engine);
            body.get("timeout").cloned()
        };
        assert_eq!(filled(json!({}), 30), Some(json!(600)));
        assert_eq!(filled(json!({"timeout": 0}), 30), Some(json!(600)));
        assert_eq!(
            filled(json!({"timeout": 45}), 30),
            Some(json!(45)),
            "explicit wins"
        );
        assert_eq!(
            filled(json!({}), 600),
            None,
            "the engine default already covers it"
        );
    }

    /// A tracked total needs the one-shot search: the stream counts rows, not the backend total.
    #[tokio::test]
    async fn a_tracked_total_search_keeps_the_backend_count() {
        use tokio::io::AsyncWriteExt;

        let (listener, base) = loopback_listener().await;
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_request(&mut socket).await;
            let body = json!({"took": 3, "hits": [{"a": 1}, {"a": 2}], "total": 5000,
                "from": 0, "size": 2, "scan_size": 0})
            .to_string();
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(body.as_bytes()).await.unwrap();
            request
        });
        let api = rmcp_openapi::HttpClient::new().with_base_url(base).unwrap();
        let stream = unused_stream_client();
        let mut arguments = sql_search();
        arguments["request_body"]["query"]["track_total_hits"] = json!(true);
        let result = execute_tool(
            Clients {
                api: &api,
                stream: &stream,
            },
            "acme",
            &search_tool(),
            arguments,
            &DetailLevel::Summary,
            None,
            None,
        )
        .await;
        let request = tokio::time::timeout(Duration::from_secs(10), server)
            .await
            .expect("the one-shot route was called")
            .unwrap();
        let line = request.lines().next().unwrap();
        assert!(line.contains("/api/acme/_search "), "{line}");
        assert_eq!(result.structured_content.unwrap()["total"], json!(5000));
    }

    /// A markdown RCA read of a numeric delta carries a summary that says it holds no change.
    #[tokio::test]
    async fn an_rca_text_table_without_a_change_says_so_in_its_summary() {
        use config::meta::{oncall::rca_run::change_rows, search::StreamResponses};

        let input = json!({"request_body": {"query": {"sql": "SELECT * FROM t",
            "start_time": 1_792_177_500_000_000_i64, "end_time": 1_792_181_100_000_000_i64, "size": 10},
            "agent_options": {"output_format": "md_table"}}});
        let delta = json!({"service": "api", "old_count": 12, "new_count": 463});
        let events = sse(&[page(vec![delta], false), StreamResponses::Done]);
        let (stream, server) = sse_upstream(vec![Step::Send(events)], false, 5_000).await;
        let api = client_refused().await;
        let result = execute_tool(
            Clients {
                api: &api,
                stream: &stream,
            },
            "acme",
            &search_tool(),
            input,
            &DetailLevel::Summary,
            None,
            Some(&rca_origin()),
        )
        .await;
        tokio::time::timeout(Duration::from_secs(10), server)
            .await
            .expect("the stream route was called")
            .unwrap();
        let body = result.structured_content.unwrap();
        assert_eq!(body["format"], json!("md_table"));
        assert_eq!(body[crate::streaming::EVIDENCE_KEY], json!({}));
        assert_eq!(change_rows("SearchSQL", &body), None);
    }
    /// A 3 KiB deployment diff fits the ledger's 4 KiB budget, so its typed row reaches grading.
    #[tokio::test]
    async fn a_long_deployment_diff_keeps_its_typed_change_row() {
        use config::meta::{oncall::rca_run::change_rows, search::StreamResponses};

        let input = json!({"request_body": {"query": {"sql": "SELECT * FROM deploys",
            "start_time": 1_792_177_500_000_000_i64, "end_time": 1_792_181_100_000_000_i64, "size": 10},
            "agent_options": {"output_format": "md_table"}}});
        let diff = format!("- image: api:v1\n+ image: api:v2\n{}", "#".repeat(3 * 1024));
        let deploy = json!({"service": "api", "version": "v2", "diff": diff});
        let events = sse(&[page(vec![deploy], false), StreamResponses::Done]);
        let (stream, server) = sse_upstream(vec![Step::Send(events)], false, 5_000).await;
        let api = client_refused().await;
        let (tool, origin) = (search_tool(), rca_origin());
        let call = execute_tool(
            Clients {
                api: &api,
                stream: &stream,
            },
            "acme",
            &tool,
            input,
            &DetailLevel::Summary,
            None,
            Some(&origin),
        );
        let result = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the call ends");
        tokio::time::timeout(Duration::from_secs(10), server)
            .await
            .expect("the stream route was called")
            .unwrap();
        let body = result.structured_content.unwrap();
        let evidence = &body[crate::streaming::EVIDENCE_KEY];
        assert_eq!(evidence.get("truncated"), None, "{evidence}");
        let rows = change_rows("SearchSQL", &body).expect("the change survives the summary");
        let row: Value = serde_json::from_str(&rows).unwrap();
        assert_eq!(row["diff"], json!(diff));
    }

    /// A tracked-total RCA read runs one-shot, yet its typed summary still overrules markdown.
    #[tokio::test]
    async fn a_tracked_total_rca_read_keeps_its_typed_summary() {
        use config::meta::oncall::rca_run::change_rows;
        use tokio::io::AsyncWriteExt;

        let (listener, base) = loopback_listener().await;
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let request = read_request(&mut socket).await;
            let body = serde_json::to_string(&config::meta::search::Response {
                hits: vec![json!({"service": "api", "old_count": 10, "new_count": 20})],
                total: 5000,
                ..Default::default()
            })
            .unwrap();
            let head = format!(
                "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\n\r\n",
                body.len()
            );
            socket.write_all(head.as_bytes()).await.unwrap();
            socket.write_all(body.as_bytes()).await.unwrap();
            request
        });
        let api = rmcp_openapi::HttpClient::new().with_base_url(base).unwrap();
        let stream = unused_stream_client();
        let arguments = json!({"request_body": {"query": {"sql": "SELECT * FROM t",
            "start_time": 1_792_177_500_000_000_i64, "end_time": 1_792_181_100_000_000_i64,
            "size": 10, "track_total_hits": true},
            "agent_options": {"output_format": "md_table"}}});
        let (tool, origin) = (search_tool(), rca_origin());
        let call = execute_tool(
            Clients {
                api: &api,
                stream: &stream,
            },
            "acme",
            &tool,
            arguments,
            &DetailLevel::Summary,
            None,
            Some(&origin),
        );
        let result = tokio::time::timeout(Duration::from_secs(10), call)
            .await
            .expect("the call ends");
        let request = tokio::time::timeout(Duration::from_secs(10), server)
            .await
            .expect("the one-shot route was called")
            .unwrap();
        assert!(
            request
                .lines()
                .next()
                .unwrap()
                .contains("/api/acme/_search ")
        );
        assert!(!request.contains("md_table"), "the rows come back typed");
        let body = result.structured_content.unwrap();
        assert_eq!(body["format"], json!("md_table"));
        assert_eq!(body["total"], json!(5000));
        assert_eq!(body[crate::streaming::EVIDENCE_KEY], json!({}));
        assert_eq!(change_rows("SearchSQL", &body), None);
    }
}
