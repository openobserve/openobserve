// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published
// by the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program. If not, see <http://www.gnu.org/licenses/>.

use std::{
    collections::{HashMap, HashSet},
    net::{IpAddr, SocketAddr},
    sync::Arc,
};

use anyhow::{Ok, Result};
use config::{
    tantivy::tokenizer::{CollectType, O2Tokenizer},
    utils::mcp_marker::ToolMethod,
};
use serde::Deserialize;
use serde_json::{Value, json};
use tantivy::{
    Index, IndexWriter, TantivyDocument,
    collector::TopDocs,
    query::QueryParser,
    schema::{
        Field, IndexRecordOption, STORED, Schema, TextFieldIndexing, TextOptions, Value as _,
    },
    tokenizer::{Language, LowerCaser, Stemmer, TextAnalyzer},
};
use tokio::sync::OnceCell;
use utoipa::openapi::OpenApi;

use super::{
    schema::simplify_schema,
    types::{MCPTool, RunScope, SummaryFieldsConfig, ToolAccess},
};

/// Extension key for MCP configuration
const MCP_EXTENSION_KEY: &str = "x-o2-mcp";

/// Analyzer of tool names: CamelCase split, lowercased, stemmed.
const NAME_ANALYZER: &str = "o2_stem";

/// Tantivy's built-in analyzer for descriptions and categories: lowercased, stemmed.
const TEXT_ANALYZER: &str = "en_stem";

/// Maximum allowed query length to prevent DoS via pathological inputs
const MAX_SEARCH_QUERY_LEN: usize = 500;
// A read under one of these route segments returns telemetry rows.
const TELEMETRY_SEGMENTS: [&str; 6] = [
    "prometheus",
    "traces",
    "profiles",
    "patterns",
    "values",
    "resources",
];
const TELEMETRY_PREFIXES: [&str; 4] = ["_search", "_around", "_values", "_correlate"];

/// The one POST tool that only reads: SearchSQL runs on this search route.
const SEARCH_PATH: &str = "/api/{org_id}/_search";

/// MCP extension configuration from x-o2-mcp OpenAPI extension
///
/// Example usage in utoipa::path:
/// ```ignore
/// extensions(
///     ("x-o2-mcp" = json!({"enabled": false}))  // Not an MCP tool
/// )
/// extensions(
///     ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Short description", "category": "logs", "pinned": true}))
/// )
/// ```
#[derive(Debug, Clone, Deserialize, Default)]
pub struct McpExtension {
    /// Whether this tool is exposed via MCP; a route is a tool only when it says `true`.
    #[serde(default)]
    pub enabled: bool,
    /// Custom short description for MCP (overrides OpenAPI summary/description)
    pub description: Option<String>,
    /// Tool category for hierarchical organization (e.g., "logs", "metrics", "alerts")
    pub category: Option<String>,
    /// Whether this tool requires user confirmation before execution (destructive ops)
    pub requires_confirmation: Option<bool>,
    /// The tool only reads, whatever its HTTP method says (MCP `readOnlyHint`).
    #[serde(rename = "readOnlyHint")]
    pub read_only: Option<bool>,
    /// The tool removes something or cannot be undone (MCP `destructiveHint`).
    #[serde(rename = "destructiveHint")]
    pub destructive: Option<bool>,
    /// Declarative summary field configuration for response filtering
    pub summary_fields: Option<SummaryFieldsConfig>,
    /// Whether this tool is pinned — always included in tools/list without needing tool_search.
    /// Use for high-frequency tools (e.g., StreamList, SearchSQL) so LLMs can call them
    /// directly without a discovery round-trip.
    #[serde(default)]
    pub pinned: bool,
}

/// What a tool does, announced to MCP clients in its `annotations` and `_meta`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ToolClass {
    pub read_only: bool,
    pub destructive: bool,
    /// `read`, `create`, `update` or `delete`.
    pub operation: &'static str,
    /// A read that returns telemetry (logs, metrics, traces, profiles) rather than configuration.
    pub telemetry: bool,
}

impl ToolClass {
    /// Only `readOnlyHint: true` makes a read; the HTTP method and route only name the operation.
    pub fn of(method: &str, path: &str, ext: Option<&McpExtension>) -> Self {
        let method = method.to_ascii_uppercase();
        let read_only = ext.and_then(|e| e.read_only).unwrap_or(false);
        let operation = match super::ledger::operation_of(&method, path) {
            _ if read_only => "read",
            "read" if method == "POST" => "create",
            "read" => "update",
            operation => operation,
        };
        let destructive = !read_only
            && ext
                .and_then(|e| e.destructive)
                .unwrap_or(operation == "delete");
        Self {
            read_only,
            destructive,
            operation,
            telemetry: read_only && is_telemetry_route(path),
        }
    }

    pub fn annotations(self) -> Value {
        json!({"readOnlyHint": self.read_only, "destructiveHint": self.destructive})
    }

    pub fn meta(self) -> Value {
        json!({"o2/operation": self.operation, "o2/telemetry": self.telemetry})
    }
}

/// Build the schema exposed to MCP clients from the schema retained for HTTP execution.
fn public_tool_schema(http_path: &str, mut execution_schema: Value) -> Value {
    if !http_path.contains("{org_id}") {
        return execution_schema;
    }

    let Some(schema) = execution_schema.as_object_mut() else {
        return execution_schema;
    };
    if let Some(properties) = schema.get_mut("properties").and_then(Value::as_object_mut) {
        properties.remove("org_id");
    }

    let required_is_empty =
        if let Some(required) = schema.get_mut("required").and_then(Value::as_array_mut) {
            required.retain(|field| field.as_str() != Some("org_id"));
            required.is_empty()
        } else {
            false
        };
    if required_is_empty {
        schema.remove("required");
    }

    execution_schema
}

fn is_telemetry_route(path: &str) -> bool {
    path.split('/').any(|segment| {
        TELEMETRY_SEGMENTS.contains(&segment)
            || TELEMETRY_PREFIXES.iter().any(|p| segment.starts_with(p))
    })
}

/// Extract MCP extensions from OpenAPI spec
///
/// Returns a map of operation_id -> McpExtension
fn extract_mcp_extensions(api: &OpenApi) -> HashMap<String, McpExtension> {
    let mut extensions = HashMap::new();
    for (operation_id, mcp_value) in raw_mcp_extensions(api) {
        match serde_json::from_value::<McpExtension>(mcp_value.clone()) {
            std::result::Result::Ok(mcp_ext) => {
                extensions.insert(operation_id.clone(), mcp_ext);
            }
            Err(e) => {
                log::warn!("Failed to parse {MCP_EXTENSION_KEY} extension for {operation_id}: {e}");
            }
        }
    }
    extensions
}

/// Operations whose `x-o2-mcp` states `enabled: true` and `readOnlyHint: true` in so many words;
/// a default never counts.
fn explicitly_read_only(api: &OpenApi) -> HashSet<String> {
    raw_mcp_extensions(api)
        .into_iter()
        .filter(|(_, value)| {
            value.get("enabled") == Some(&Value::Bool(true))
                && value.get("readOnlyHint") == Some(&Value::Bool(true))
        })
        .map(|(operation_id, _)| operation_id.clone())
        .collect()
}

/// Every operation's raw `x-o2-mcp` value, by operation id.
fn raw_mcp_extensions(api: &OpenApi) -> Vec<(&String, &Value)> {
    let mut extensions = Vec::new();
    for path_item in api.paths.paths.values() {
        // Check all HTTP methods
        for operation in [
            path_item.get.as_ref(),
            path_item.post.as_ref(),
            path_item.put.as_ref(),
            path_item.delete.as_ref(),
            path_item.patch.as_ref(),
            path_item.head.as_ref(),
            path_item.options.as_ref(),
            path_item.trace.as_ref(),
        ]
        .into_iter()
        .flatten()
        {
            if let Some(operation_id) = &operation.operation_id
                && let Some(ext_map) = &operation.extensions
                && let Some(mcp_value) = ext_map.get(MCP_EXTENSION_KEY)
            {
                extensions.push((operation_id, mcp_value));
            }
        }
    }
    extensions
}

/// Only a parsable `x-o2-mcp` stating `enabled: true` publishes a tool; anything else is off.
fn is_tool_enabled(extension: Option<&McpExtension>) -> bool {
    extension.is_some_and(|extension| extension.enabled)
}

/// A stated `requires_confirmation` wins; otherwise every tool that is not a read asks.
fn needs_approval(extension: Option<&McpExtension>, class: ToolClass) -> bool {
    extension
        .and_then(|ext| ext.requires_confirmation)
        .unwrap_or(!class.read_only)
}

/// All MCP tools, each behind an `Arc` so the tool -- most of its weight is
/// its JSON input schema -- is stored once and shared with the search index
/// instead of being cloned per lookup structure.
static TOOLS_CACHE: OnceCell<Vec<Arc<MCPTool>>> = OnceCell::const_new();
static PINNED_TOOLS_CACHE: OnceCell<Vec<MCPTool>> = OnceCell::const_new();
/// Store only ToolMetadata instead of full Tool to avoid creating 200+ HTTP clients
static TOOL_METADATA_CACHE: OnceCell<HashMap<String, rmcp_openapi::ToolMetadata>> =
    OnceCell::const_new();
/// Single shared HTTP client for all tool executions
static SHARED_HTTP_CLIENT: OnceCell<rmcp_openapi::HttpClient> = OnceCell::const_new();
/// Full-text search index for tool discovery
static TOOL_SEARCH_INDEX: OnceCell<ToolSearchIndex> = OnceCell::const_new();
/// Summary field configurations extracted from x-o2-mcp extensions, keyed by tool name
static SUMMARY_CONFIG_CACHE: OnceCell<HashMap<String, SummaryFieldsConfig>> = OnceCell::const_new();
/// Each tool's class and whether it needs approval, by name.
static TOOL_CLASS_CACHE: OnceCell<HashMap<String, (ToolClass, bool)>> = OnceCell::const_new();

/// In-memory tantivy search index for tool discovery
pub(crate) struct ToolSearchIndex {
    index: Index,
    reader: tantivy::IndexReader,
    name_field: Field,
    description_field: Field,
    category_field: Field,
    tool_name_field: Field,
    /// Pre-built name→tool map to avoid rebuilding on every search; shares the
    /// tools in `TOOLS_CACHE` rather than holding a second copy of every schema
    tools_by_name: HashMap<String, Arc<MCPTool>>,
}

fn name_analyzer(collect_type: CollectType) -> TextAnalyzer {
    TextAnalyzer::builder(O2Tokenizer::new(collect_type))
        .filter(LowerCaser)
        .filter(Stemmer::new(Language::English))
        .build()
}

/// Build a tantivy index over `tools`, independent of the process-wide index.
pub(crate) fn build_index(tools: &[Arc<MCPTool>]) -> Result<ToolSearchIndex> {
    let analyzed = |analyzer: &str| {
        TextOptions::default().set_indexing_options(
            TextFieldIndexing::default()
                .set_index_option(IndexRecordOption::WithFreqsAndPositions)
                .set_tokenizer(analyzer),
        )
    };

    let mut schema_builder = Schema::builder();
    let name_field = schema_builder.add_text_field("name", analyzed(NAME_ANALYZER));
    let description_field = schema_builder.add_text_field("description", analyzed(TEXT_ANALYZER));
    let category_field = schema_builder.add_text_field("category", analyzed(TEXT_ANALYZER));
    let tool_name_field = schema_builder.add_text_field("tool_name", STORED);
    let schema = schema_builder.build();

    let index = Index::create_in_ram(schema);

    // Register the name analyzer for indexing (Ingest mode emits root + split tokens)
    index
        .tokenizers()
        .register(NAME_ANALYZER, name_analyzer(CollectType::Ingest));

    let mut writer: IndexWriter = index.writer(15_000_000)?;

    for tool in tools {
        let mut doc = TantivyDocument::new();
        // The O2 tokenizer handles CamelCase splitting at index time
        doc.add_text(name_field, &tool.name);
        if let Some(ref desc) = tool.description {
            doc.add_text(description_field, desc);
        }
        if let Some(ref cat) = tool.category {
            doc.add_text(category_field, cat);
        }
        // Store the exact tool name for lookup
        doc.add_text(tool_name_field, &tool.name);
        writer.add_document(doc)?;
    }
    writer.commit()?;

    // Query-time mode keeps a CamelCase word whole, so it matches the root token only
    index
        .tokenizers()
        .register(NAME_ANALYZER, name_analyzer(CollectType::Search));

    // Create a long-lived reader (avoids per-query reader creation)
    let reader = index
        .reader()
        .map_err(|e| anyhow::anyhow!("Failed to create index reader: {e}"))?;

    // Pre-build name→tool map (avoids per-query HashMap allocation)
    let tools_by_name: HashMap<String, Arc<MCPTool>> = tools
        .iter()
        .map(|t| (t.name.clone(), Arc::clone(t)))
        .collect();

    Ok(ToolSearchIndex {
        index,
        reader,
        name_field,
        description_field,
        category_field,
        tool_name_field,
        tools_by_name,
    })
}

/// Build the process-wide tool search index from the list of MCP tools.
fn build_search_index(tools: &[Arc<MCPTool>]) -> Result<()> {
    // Idempotent: skip if already initialized (e.g., by test init)
    if TOOL_SEARCH_INDEX.get().is_some() {
        log::debug!("Tool search index already initialized; skipping rebuild");
        return Ok(());
    }

    let start = std::time::Instant::now();
    TOOL_SEARCH_INDEX
        .set(build_index(tools)?)
        .map_err(|_| anyhow::anyhow!("Tool search index should've been empty at this point"))?;

    log::info!(
        "Built tool search index for {} tools in {:?}",
        tools.len(),
        start.elapsed()
    );

    Ok(())
}

/// The top `limit` tools of `search_index` matching `query`, best BM25 score first.
pub(crate) fn search_in(
    search_index: &ToolSearchIndex,
    query: &str,
    limit: usize,
    access: ToolAccess,
) -> Vec<MCPTool> {
    // Validate input
    let query = query.trim();
    if query.is_empty() || limit == 0 {
        log::debug!("tool_search: empty query or zero limit");
        return Vec::new();
    }

    // Truncate overly long queries to prevent excessive CPU/memory usage.
    // Walk back from MAX_SEARCH_QUERY_LEN to a valid UTF-8 char boundary to
    // avoid a panic on multi-byte characters (e.g. CJK, emoji).
    let query = if query.len() > MAX_SEARCH_QUERY_LEN {
        log::warn!(
            "tool_search: query length {} exceeds max {}, truncating",
            query.len(),
            MAX_SEARCH_QUERY_LEN
        );
        let mut safe_len = MAX_SEARCH_QUERY_LEN;
        while !query.is_char_boundary(safe_len) {
            safe_len -= 1;
        }
        &query[..safe_len]
    } else {
        query
    };

    // Use the cached reader instead of creating one per query
    let searcher = search_index.reader.searcher();

    let mut query_parser = QueryParser::for_index(
        &search_index.index,
        vec![
            search_index.name_field,
            search_index.description_field,
            search_index.category_field,
        ],
    );
    query_parser.set_field_boost(search_index.name_field, 5.0);

    // Try parsing the query; fall back to a lenient parse if it fails
    let parsed_query = match query_parser.parse_query(query) {
        std::result::Result::Ok(q) => q,
        Err(e) => {
            log::debug!(
                "tool_search: strict parse failed ({}), using lenient parse",
                e
            );
            let (q, _) = query_parser.parse_query_lenient(query);
            q
        }
    };

    // A narrowed caller ranks every tool, so hidden ones cannot crowd out what it may see.
    let pool = match access {
        ToolAccess::Any => limit,
        ToolAccess::ReadOnly(_) | ToolAccess::RoleReadOnly | ToolAccess::GrantReadOnly => {
            search_index.tools_by_name.len().max(limit)
        }
    };
    let top_docs = match searcher.search(&parsed_query, &TopDocs::with_limit(pool).order_by_score())
    {
        std::result::Result::Ok(docs) => docs,
        Err(e) => {
            log::error!("tool_search: search failed for query '{}': {}", query, e);
            return Vec::new();
        }
    };

    // Use the pre-built name→tool map instead of rebuilding per query
    let mut results = Vec::new();
    for (_score, doc_address) in top_docs {
        if results.len() == limit {
            break;
        }
        if let std::result::Result::Ok(doc) = searcher.doc::<TantivyDocument>(doc_address)
            && let Some(tool_name_value) = doc.get_first(search_index.tool_name_field)
            && let Some(tool_name) = tool_name_value.as_str()
            && let Some(tool) = search_index.tools_by_name.get(tool_name)
        {
            if access.allows(tool_name) {
                results.push(tool.as_ref().clone());
            }
        } else {
            log::warn!(
                "tool_search: failed to retrieve tool from document at {:?}",
                doc_address
            );
        }
    }

    log::debug!(
        "tool_search: query '{}' returned {} results",
        query,
        results.len()
    );
    results
}

/// URL of this node's own HTTP listener, which tool calls are looped back to.
fn loopback_base_url(
    scheme: &str,
    bind_addr: &str,
    ipv6_enabled: bool,
    port: u16,
    base_uri: &str,
) -> Result<url::Url> {
    // In IPv6 mode the server binds `[::]` and ignores `ZO_HTTP_ADDR` (see `server_addr`).
    let specific_ip = bind_addr
        .trim_matches(['[', ']'])
        .parse::<IpAddr>()
        .ok()
        .filter(|ip| !ipv6_enabled && !ip.is_unspecified());
    let authority = specific_ip.map_or_else(
        || format!("localhost:{port}"),
        |ip| SocketAddr::new(ip, port).to_string(),
    );
    url::Url::parse(&format!("{scheme}://{authority}{base_uri}"))
        .map_err(|e| anyhow::anyhow!("Invalid base URL: {e}"))
}

/// Top `limit` tools `access` may see matching `query` by BM25 score, with their input schemas.
pub fn tool_search(query: &str, limit: usize, access: ToolAccess) -> Vec<MCPTool> {
    match TOOL_SEARCH_INDEX.get() {
        Some(search_index) => search_in(search_index, query, limit, access),
        None => {
            log::error!("tool_search: search index not initialized");
            Vec::new()
        }
    }
}

/// Initialize MCP tools from OpenAPI spec using rmcp-openapi
///
/// OPTIMIZATION: Instead of creating 200+ HTTP clients (one per tool via `generate_openapi_tools`),
/// we now:
/// 1. Only extract ToolMetadata (fast, ~186ms)
/// 2. Create a single shared HttpClient (fast, ~93ms for one client)
/// 3. Store ToolMetadata separately for tool execution
///
/// This reduces init time from ~20s to ~300ms.
///
/// ## Tool Filtering and Description
///
/// Tools are filtered and described using the `x-o2-mcp` OpenAPI extension:
///
/// - `enabled: false` - Tool is excluded from MCP
/// - `description: "..."` - Uses custom short description (falls back to OpenAPI description)
#[inline(always)]
pub fn init_mcp_tools(api: &OpenApi) -> Result<()> {
    let start = std::time::Instant::now();

    // Extract x-o2-mcp extensions from OpenAPI spec BEFORE converting to rmcp_openapi
    let mcp_extensions = extract_mcp_extensions(api);
    let stated_read_only = explicitly_read_only(api);
    log::debug!(
        "Found {} operations with x-o2-mcp extensions",
        mcp_extensions.len()
    );

    let api_json = serde_json::to_value(api)?;
    let spec = rmcp_openapi::Spec::from_value(api_json)?;

    let (client_builder, base_url) = loopback_client_builder()?;

    // Create a single shared HTTP client instead of 200+ clients
    let shared_client =
        rmcp_openapi::HttpClient::with_client(client_builder.build()?).with_base_url(base_url)?;

    // Only extract metadata - this is fast (~186ms for 209 tools)
    // We skip generate_openapi_tools which creates 200+ HTTP clients (~19.5s)
    let tools_metadata = spec.to_tool_metadata(None, false, false, false)?;

    let mut tools: Vec<Arc<MCPTool>> = Vec::with_capacity(tools_metadata.len());
    let mut metadata_map: HashMap<String, rmcp_openapi::ToolMetadata> =
        HashMap::with_capacity(tools_metadata.len());

    let mut summary_configs: HashMap<String, SummaryFieldsConfig> = HashMap::new();
    let mut classes: HashMap<String, (ToolClass, bool)> =
        HashMap::with_capacity(tools_metadata.len());
    let mut tool_methods: HashMap<String, ToolMethod> = HashMap::new();
    let mut excluded_count = 0;
    let mut custom_desc_count = 0;

    for metadata in tools_metadata {
        if !is_tool_enabled(mcp_extensions.get(&metadata.name)) {
            excluded_count += 1;
            continue;
        }

        // rmcp-openapi handles Draft 2020-12 compatibility, but has a bug where it doesn't
        // deduplicate the `required` array when merging path + query parameters.
        // Keep this complete schema for validation and HTTP path construction.
        let mut execution_schema = metadata.parameters.clone();
        if let Some(obj) = execution_schema.as_object_mut()
            && let Some(required) = obj.get_mut("required")
            && let Some(required_arr) = required.as_array_mut()
        {
            let mut seen = std::collections::HashSet::new();
            required_arr.retain(|item| seen.insert(item.clone()));
        }

        // Simplify schemas for tools with large versioned schemas (e.g., Dashboard v1-v8).
        let execution_schema = simplify_schema(&metadata.name, execution_schema);
        let input_schema = public_tool_schema(&metadata.path, execution_schema.clone());

        // Get description from x-o2-mcp extension or fall back to OpenAPI description
        let description = if let Some(mcp_ext) = mcp_extensions.get(&metadata.name) {
            if let Some(ref desc) = mcp_ext.description {
                custom_desc_count += 1;
                Some(desc.clone())
            } else {
                metadata.description.clone()
            }
        } else {
            metadata.description.clone()
        };

        // Get category from x-o2-mcp extension
        let category = mcp_extensions
            .get(&metadata.name)
            .and_then(|ext| ext.category.clone());

        let class = ToolClass::of(
            &metadata.method,
            &metadata.path,
            mcp_extensions.get(&metadata.name),
        );
        let requires_confirmation = needs_approval(mcp_extensions.get(&metadata.name), class);
        classes.insert(metadata.name.clone(), (class, requires_confirmation));

        // Get pinned from x-o2-mcp extension
        let pinned = mcp_extensions
            .get(&metadata.name)
            .map(|ext| ext.pinned)
            .unwrap_or(false);

        // Collect summary_fields config for response filtering
        if let Some(mcp_ext) = mcp_extensions.get(&metadata.name)
            && let Some(ref sf) = mcp_ext.summary_fields
        {
            summary_configs.insert(metadata.name.clone(), sf.clone());
        }

        let mcp_tool = MCPTool {
            name: metadata.name.clone(),
            title: None,
            description,
            input_schema: input_schema.clone(),
            output_schema: None,
            annotations: Some(class.annotations()),
            meta: Some(class.meta()),
            http_method: metadata.method.clone(),
            http_path: metadata.path.clone(),
            category,
            requires_confirmation,
            pinned,
        };

        let read_only = stated_read_only.contains(&metadata.name);
        let method = metadata.method.to_uppercase();
        tool_methods.insert(metadata.name.clone(), ToolMethod { method, read_only });

        // Validation and HTTP execution retain private path parameters that are
        // intentionally absent from the MCP-facing input schema.
        let mut updated_metadata = metadata;
        updated_metadata.parameters = execution_schema;

        metadata_map.insert(updated_metadata.name.clone(), updated_metadata);
        tools.push(Arc::new(mcp_tool));
    }
    tools.sort_by(|a, b| a.name.cmp(&b.name));

    log::info!(
        "Converted {} OpenAPI operations to MCP tools (excluded {}, {} custom descriptions) in {:?}",
        tools.len(),
        excluded_count,
        custom_desc_count,
        start.elapsed()
    );

    TOOLS_CACHE
        .set(tools)
        .expect("MCP tools should've been empty at this point");
    log::info!(
        "{} MCP tools are explicitly read-only",
        tool_methods.values().filter(|tool| tool.read_only).count()
    );
    config::utils::mcp_marker::register_tools(tool_methods);

    // Collect pinned tools for direct exposure in tools/list
    let pinned_tools: Vec<MCPTool> = TOOLS_CACHE
        .get()
        .unwrap()
        .iter()
        .filter(|t| t.pinned)
        .map(|t| t.as_ref().clone())
        .collect();
    log::info!(
        "Pinned {} MCP tools for direct tools/list exposure",
        pinned_tools.len()
    );
    PINNED_TOOLS_CACHE
        .set(pinned_tools)
        .expect("Pinned tools cache should've been empty at this point");

    // Build the full-text search index for tool_search
    if let Some(cached_tools) = TOOLS_CACHE.get() {
        build_search_index(cached_tools)?;
    }

    TOOL_METADATA_CACHE
        .set(metadata_map)
        .map_err(|_| anyhow::anyhow!("Tool metadata should've been empty at this point"))?;

    SHARED_HTTP_CLIENT
        .set(shared_client)
        .map_err(|_| anyhow::anyhow!("Shared HTTP client should've been empty at this point"))?;

    log::info!(
        "Loaded {} summary_fields configs for response filtering",
        summary_configs.len()
    );
    log::debug!(
        "Summary config tools: {:?}",
        summary_configs.keys().collect::<Vec<_>>()
    );
    SUMMARY_CONFIG_CACHE
        .set(summary_configs)
        .map_err(|_| anyhow::anyhow!("Summary config cache should've been empty at this point"))?;
    TOOL_CLASS_CACHE
        .set(classes)
        .map_err(|_| anyhow::anyhow!("Tool class cache should've been empty at this point"))?;

    Ok(())
}

/// Names of the tools `init_mcp_tools` would expose for `api`, without touching the caches.
pub fn enabled_tool_names(api: &OpenApi) -> Result<Vec<String>> {
    let mcp_extensions = extract_mcp_extensions(api);
    let spec = rmcp_openapi::Spec::from_value(serde_json::to_value(api)?)?;
    let mut names: Vec<String> = spec
        .to_tool_metadata(None, false, false, false)?
        .into_iter()
        .map(|metadata| metadata.name)
        .filter(|name| is_tool_enabled(mcp_extensions.get(name)))
        .collect();
    names.sort();
    Ok(names)
}

/// Get all MCP tools derived from OpenObserve's OpenAPI spec
pub fn get_mcp_tools() -> Vec<MCPTool> {
    TOOLS_CACHE
        .get()
        .expect("MCP tools should've been set at this point")
        .iter()
        .map(|t| t.as_ref().clone())
        .collect()
}

/// Get tools marked as pinned — always exposed in tools/list without tool_search
pub fn get_pinned_tools() -> &'static [MCPTool] {
    PINNED_TOOLS_CACHE
        .get()
        .expect("Pinned tools cache should've been set at this point")
}

/// Get tool metadata by name for execution
pub fn get_tool_metadata(name: &str) -> Option<rmcp_openapi::ToolMetadata> {
    TOOL_METADATA_CACHE
        .get()
        .expect("Tool metadata should've been set at this point")
        .get(name)
        .cloned()
}

/// Whether the registered tool `name` needs the user's approval; a tool without a class asks.
pub fn requires_confirmation(metadata: &rmcp_openapi::ToolMetadata) -> bool {
    TOOL_CLASS_CACHE
        .get()
        .and_then(|classes| classes.get(&metadata.name))
        .is_none_or(|(_, requires)| *requires)
}

/// What the registered tool `name` does; `None` for a tool the server lacks.
pub fn tool_class(name: &str) -> Option<ToolClass> {
    if let Some((class, _)) = TOOL_CLASS_CACHE.get().and_then(|classes| classes.get(name)) {
        return Some(*class);
    }
    let metadata = find_tool_metadata(name)?;
    Some(ToolClass::of(&metadata.method, &metadata.path, None))
}

/// [`get_tool_metadata`] that answers `None` while MCP tools are not initialized.
pub fn find_tool_metadata(name: &str) -> Option<rmcp_openapi::ToolMetadata> {
    TOOL_METADATA_CACHE.get()?.get(name).cloned()
}

pub fn is_read_only(metadata: &rmcp_openapi::ToolMetadata) -> bool {
    is_read_only_route(&metadata.method, &metadata.path)
}

/// A GET, or a search on its search route (SearchSQL runs there).
pub fn is_read_only_route(method: &str, path: &str) -> bool {
    let method = method.to_ascii_uppercase();
    method == "GET" || (method == "POST" && path == SEARCH_PATH)
}

/// Whether a run token may call the registered tool `name`: a read on a route its scope admits.
pub(crate) fn run_may_call(name: &str, in_scope: RunScope) -> bool {
    TOOL_METADATA_CACHE
        .get()
        .and_then(|tools| tools.get(name))
        .is_some_and(|metadata| {
            let method = metadata.method.to_ascii_uppercase();
            is_read_only_route(&method, &metadata.path)
                && in_scope(&method, &scope_path(&metadata.path))
        })
}

/// A tool's route as a delegated token's scope reads it: relative to `/api`, each `{param}` filled.
pub fn scope_path(path: &str) -> String {
    let segments: Vec<&str> = path
        .trim_start_matches("/api/")
        .split('/')
        .map(|s| if s.starts_with('{') { "zz" } else { s })
        .collect();
    segments.join("/")
}

/// Get the summary fields config for a tool (if configured via x-o2-mcp extension)
pub fn get_summary_config(tool_name: &str) -> Option<SummaryFieldsConfig> {
    SUMMARY_CONFIG_CACHE
        .get()
        .and_then(|cache| cache.get(tool_name).cloned())
}

/// Register summary field configs for testing (safe to call multiple times).
pub fn register_summary_configs(configs: HashMap<String, SummaryFieldsConfig>) {
    let _ = SUMMARY_CONFIG_CACHE.set(configs);
}

/// A client for this node's own API: base URL with `ZO_BASE_URI`, no redirects.
pub(crate) fn loopback_client_builder() -> Result<(reqwest::ClientBuilder, url::Url)> {
    let zo_config = config::get_config();
    // Include ZO_BASE_URI so tool calls hit the routes actually mounted under it
    let base_url = loopback_base_url(
        &config::cluster::get_http_schema(),
        &zo_config.http.addr,
        zo_config.http.ipv6_enabled,
        zo_config.http.port,
        &zo_config.common.base_uri,
    )?;

    let mut client_builder = reqwest::Client::builder()
        .user_agent(format!("openobserve/{}", config::VERSION))
        .timeout(std::time::Duration::from_secs(30))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none());
    if zo_config.http.tls_enabled {
        // Loopback to our own listener, whose cert is issued for the service name, not localhost
        client_builder = client_builder.danger_accept_invalid_certs(true);
    }
    Ok((client_builder, base_url))
}

/// Get the shared HTTP client for tool execution
pub fn get_shared_http_client() -> &'static rmcp_openapi::HttpClient {
    SHARED_HTTP_CLIENT
        .get()
        .expect("Shared HTTP client should've been set at this point")
}

/// Initialize MCP tools for testing with a minimal OpenAPI spec
/// This is safe to call multiple times - it will only initialize once
#[cfg(test)]
pub async fn init_test_tools() {
    use utoipa::openapi::{Info, OpenApi, Paths};

    // Use get_or_init to safely initialize only once, even with concurrent calls
    let _ = TOOLS_CACHE
        .get_or_init(|| async {
            let api = OpenApi::new(Info::new("Test API", "1.0.0"), Paths::new());

            // Convert to rmcp_openapi spec and extract metadata
            let api_json = serde_json::to_value(&api).unwrap_or_default();
            let spec = rmcp_openapi::Spec::from_value(api_json).unwrap();
            let tools_metadata = spec.to_tool_metadata(None, false, false, false).unwrap();

            // Convert to MCPTool format with simplified schemas
            let mut tools: Vec<Arc<MCPTool>> = tools_metadata
                .into_iter()
                .map(|metadata| {
                    let input_schema = simplify_schema(&metadata.name, metadata.parameters);
                    Arc::new(MCPTool {
                        name: metadata.name,
                        title: None,
                        description: metadata.description,
                        input_schema,
                        output_schema: None,
                        annotations: None,
                        meta: None,
                        http_method: metadata.method,
                        http_path: metadata.path,
                        category: None,
                        requires_confirmation: false,
                        pinned: false,
                    })
                })
                .collect();

            tools.sort_by(|a, b| a.name.cmp(&b.name));
            tools
        })
        .await;

    // Initialize empty pinned tools cache for tests
    PINNED_TOOLS_CACHE
        .get_or_init(|| async { Vec::new() })
        .await;

    // Initialize the shared HTTP client for tests (using a mock base URL)
    SHARED_HTTP_CLIENT
        .get_or_init(|| async {
            rmcp_openapi::HttpClient::new()
                .with_base_url(url::Url::parse("http://localhost:5080").unwrap())
                .unwrap()
        })
        .await;

    // Three unlisted tools, so the access gate has a read, an untagged and a write tool to judge.
    TOOL_METADATA_CACHE
        .get_or_init(|| async {
            [
                ("TestReadTool", "GET"),
                ("TestUntaggedTool", "GET"),
                ("TestWriteTool", "POST"),
            ]
            .into_iter()
            .map(|(name, method)| {
                let metadata = rmcp_openapi::ToolMetadata {
                    name: name.to_string(),
                    title: None,
                    description: None,
                    parameters: serde_json::json!({"type": "object"}),
                    output_schema: None,
                    method: method.to_string(),
                    path: "/api/{org_id}/test".to_string(),
                    security: None,
                    parameter_mappings: Default::default(),
                };
                (name.to_string(), metadata)
            })
            .collect()
        })
        .await;
    let tool = |method: &str, read_only| ToolMethod {
        method: method.to_string(),
        read_only,
    };
    config::utils::mcp_marker::register_tools(HashMap::from([
        ("TestReadTool".to_string(), tool("GET", true)),
        ("TestUntaggedTool".to_string(), tool("GET", false)),
        ("TestWriteTool".to_string(), tool("POST", false)),
    ]));
    TOOL_CLASS_CACHE
        .get_or_init(|| async {
            let read = McpExtension {
                read_only: Some(true),
                ..Default::default()
            };
            [
                ("TestReadTool", "GET", Some(&read)),
                ("TestUntaggedTool", "GET", None),
                ("TestWriteTool", "POST", None),
            ]
            .into_iter()
            .map(|(name, method, extension)| {
                let class = ToolClass::of(method, "/api/{org_id}/test", extension);
                (name.to_string(), (class, needs_approval(extension, class)))
            })
            .collect()
        })
        .await;

    // One list tool with a summary config, so tests can reach list normalization.
    SUMMARY_CONFIG_CACHE
        .get_or_init(|| async {
            std::collections::HashMap::from([(
                "ListHeaderSets".to_string(),
                vec!["name".to_string()],
            )])
        })
        .await;

    // Initialize empty search index for tests
    TOOL_SEARCH_INDEX
        .get_or_init(|| async { build_index(&[]).unwrap() })
        .await;
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use super::{McpExtension, ToolClass, needs_approval, public_tool_schema};

    #[test]
    fn only_a_stated_read_only_hint_makes_a_read_that_skips_approval() {
        let parsed = |value: serde_json::Value| serde_json::from_value::<McpExtension>(value).ok();
        let (alerts, generate) = ("/api/{org_id}/alerts", "/api/{org_id}/alerts/generate_sql");
        for (case, method, path, extension, read_only) in [
            ("no x-o2-mcp", "get", alerts, None, false),
            (
                "GET, no readOnlyHint",
                "get",
                alerts,
                parsed(json!({"enabled": true})),
                false,
            ),
            (
                "POST read",
                "post",
                generate,
                parsed(json!({"enabled": true, "readOnlyHint": true})),
                true,
            ),
        ] {
            let class = ToolClass::of(method, path, extension.as_ref());
            assert_eq!(class.read_only, read_only, "{case}");
            assert_eq!(
                needs_approval(extension.as_ref(), class),
                !read_only,
                "{case}"
            );
        }
    }

    #[test]
    fn the_method_and_route_name_the_operation() {
        let read = McpExtension {
            read_only: Some(true),
            ..Default::default()
        };
        let class = |method: &str, path: &str| ToolClass::of(method, path, None);
        let read_class = |method: &str, path: &str| ToolClass::of(method, path, Some(&read));
        assert!(read_class("post", "/api/{org_id}/_search").telemetry);
        assert_eq!(class("post", "/api/{org_id}/alerts").operation, "create");
        assert_eq!(
            class("put", "/api/{org_id}/alerts/{alert_id}").operation,
            "update"
        );
        let delete = class("delete", "/api/{org_id}/alerts/{alert_id}");
        assert!(delete.destructive && delete.operation == "delete");
        assert!(!read_class("get", "/api/{org_id}/alerts").telemetry);
        assert!(read_class("get", "/api/{org_id}/prometheus/api/v1/query").telemetry);
    }

    #[test]
    fn x_o2_mcp_hints_win_over_the_method() {
        let read = McpExtension {
            read_only: Some(true),
            ..Default::default()
        };
        let post_read = ToolClass::of("post", "/api/{org_id}/alerts/generate_sql", Some(&read));
        assert!(post_read.read_only && post_read.operation == "read");
        let destructive = McpExtension {
            destructive: Some(true),
            ..Default::default()
        };
        let put = ToolClass::of(
            "put",
            "/api/{org_id}/streams/{s}/settings",
            Some(&destructive),
        );
        assert!(put.destructive && put.operation == "update");
        assert_eq!(
            put.annotations(),
            json!({"readOnlyHint": false, "destructiveHint": true})
        );
        assert_eq!(
            put.meta(),
            json!({"o2/operation": "update", "o2/telemetry": false})
        );
    }
    use super::{ToolSearchIndex, build_index, loopback_base_url, search_in};
    use crate::types::MCPTool;

    fn tool(name: &str, description: &str, category: &str) -> Arc<MCPTool> {
        Arc::new(MCPTool {
            name: name.to_string(),
            title: None,
            description: Some(description.to_string()),
            input_schema: json!({ "type": "object" }),
            output_schema: None,
            annotations: None,
            meta: None,
            http_method: "GET".to_string(),
            http_path: String::new(),
            category: Some(category.to_string()),
            requires_confirmation: false,
            pinned: false,
        })
    }

    fn widget_index() -> ToolSearchIndex {
        build_index(&[
            tool("CreateWidget", "Create a new widget", "widgets"),
            tool("ListWidgets", "List all widgets", "widgets"),
            tool("DeleteGizmo", "Delete a gizmo by ID", "gizmos"),
        ])
        .unwrap()
    }

    fn found(index: &ToolSearchIndex, query: &str, limit: usize) -> Vec<String> {
        search_in(index, query, limit, super::ToolAccess::Any)
            .into_iter()
            .map(|tool| tool.name)
            .collect()
    }

    #[test]
    fn exact_words_rank_the_matching_tool_first() {
        let index = widget_index();
        assert_eq!(found(&index, "list widgets", 3)[0], "ListWidgets");
        assert_eq!(found(&index, "create widget", 3)[0], "CreateWidget");
        assert_eq!(found(&index, "delete gizmo", 3)[0], "DeleteGizmo");
    }

    #[test]
    fn a_camel_case_query_finds_that_tool() {
        assert_eq!(found(&widget_index(), "ListWidgets", 1), ["ListWidgets"]);
    }

    #[test]
    fn unmatched_blank_and_zero_limit_queries_find_nothing() {
        let index = widget_index();
        assert!(found(&index, "zebra", 3).is_empty());
        assert!(found(&index, "   ", 3).is_empty());
        assert!(found(&index, "widgets", 0).is_empty());
    }

    #[test]
    fn the_limit_caps_the_results() {
        assert_eq!(found(&widget_index(), "widgets", 1).len(), 1);
    }

    #[test]
    fn a_singular_query_finds_plural_descriptions() {
        let index = build_index(&[tool("Op1", "List all widgets", "misc")]).unwrap();
        assert_eq!(found(&index, "widget", 3), ["Op1"]);
    }

    #[test]
    fn a_singular_query_finds_plural_categories() {
        let index = build_index(&[tool("Op1", "Do things", "widgets")]).unwrap();
        assert_eq!(found(&index, "widget", 3), ["Op1"]);
    }

    #[test]
    fn a_singular_query_finds_plural_names() {
        let index = build_index(&[tool("ListWidgets", "", "")]).unwrap();
        assert_eq!(found(&index, "widget", 3), ["ListWidgets"]);
    }

    #[test]
    fn a_plural_query_finds_singular_words() {
        let index = build_index(&[tool("GetGizmo", "Get a gizmo", "gizmo")]).unwrap();
        assert_eq!(found(&index, "gizmos", 3), ["GetGizmo"]);
    }

    #[test]
    fn verb_forms_find_the_same_tool() {
        let index = widget_index();
        for query in ["creating widgets", "created widget", "creates"] {
            assert_eq!(found(&index, query, 3)[0], "CreateWidget", "{query}");
        }
    }

    #[test]
    fn loopback_targets_the_address_the_server_binds() {
        // (scheme, ZO_HTTP_ADDR, ZO_HTTP_IPV6_ENABLED, ZO_BASE_URI, expected)
        for (scheme, addr, ipv6, base_uri, expected) in [
            ("http", "", false, "", "http://localhost:5080/"),
            ("https", "", false, "/o2", "https://localhost:5080/o2"),
            ("http", "0.0.0.0", false, "", "http://localhost:5080/"),
            ("http", "[::]", false, "", "http://localhost:5080/"),
            ("http", "10.1.2.3", false, "", "http://10.1.2.3:5080/"),
            (
                "http",
                "127.0.0.2",
                false,
                "/o2",
                "http://127.0.0.2:5080/o2",
            ),
            ("http", "[::1]", false, "", "http://[::1]:5080/"),
            ("http", "10.1.2.3", true, "", "http://localhost:5080/"),
        ] {
            let url = loopback_base_url(scheme, addr, ipv6, 5080, base_uri).unwrap();
            assert_eq!(
                url.as_str(),
                expected,
                "{scheme} {addr:?} ipv6={ipv6} {base_uri:?}"
            );
        }
    }

    #[test]
    fn organization_path_parameter_is_private() {
        let execution_schema = json!({
            "type": "object",
            "properties": {
                "org_id": {
                    "type": "string",
                    "description": "Organization name"
                },
                "stream_name": {"type": "string"}
            },
            "required": ["org_id", "stream_name"]
        });

        let public_schema =
            public_tool_schema("/api/{org_id}/{stream_name}", execution_schema.clone());

        assert!(public_schema["properties"].get("org_id").is_none());
        assert_eq!(public_schema["required"], json!(["stream_name"]));
        assert!(execution_schema["properties"].get("org_id").is_some());
        assert_eq!(
            execution_schema["required"],
            json!(["org_id", "stream_name"])
        );
    }

    #[test]
    fn body_organization_field_is_not_removed() {
        let schema = json!({
            "type": "object",
            "properties": {
                "request_body": {
                    "type": "object",
                    "properties": {
                        "org_id": {"type": "string"}
                    }
                }
            }
        });

        assert_eq!(
            public_tool_schema("/api/organizations", schema.clone()),
            schema
        );
    }

    #[test]
    fn only_a_parsable_enabled_true_publishes_a_tool() {
        let cases = [
            ("Missing", None),
            ("Empty", Some(json!({}))),
            ("DescriptionOnly", Some(json!({"description": "d"}))),
            ("Hidden", Some(json!({"enabled": false}))),
            ("Shown", Some(json!({"enabled": true}))),
            ("StringFlag", Some(json!({"enabled": "true"}))),
            (
                "BadSibling",
                Some(json!({"enabled": true, "pinned": "yes"})),
            ),
            ("NotAnObject", Some(json!(false))),
        ];
        let mut paths = serde_json::Map::new();
        for (name, extension) in &cases {
            let mut op = json!({"operationId": name, "responses": {"200": {"description": "ok"}}});
            if let Some(extension) = extension {
                op["x-o2-mcp"] = extension.clone();
            }
            paths.insert(format!("/{name}"), json!({ "get": op }));
        }
        let spec = json!({
            "openapi": "3.1.0", "info": {"title": "t", "version": "1"}, "paths": paths,
        });
        let api: utoipa::openapi::OpenApi = serde_json::from_value(spec).unwrap();
        assert_eq!(super::enabled_tool_names(&api).unwrap(), ["Shown"]);
    }
}
