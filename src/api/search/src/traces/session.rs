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

use axum::{extract::Path, http::HeaderMap, response::Response};
use config::{
    TIMESTAMP_COL_NAME, get_config,
    meta::{
        search::{PaginatedResponse, Request},
        stream::StreamType,
        traces::TRACE_SUMMARY_STREAM,
    },
    metrics,
    utils::{base64, json, time::now_micros},
};
use hashbrown::{HashMap, HashSet};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::UserEmail,
    traces::{
        self,
        session::{extract_first_user_message, extract_last_user_message, truncate_message},
    },
};
use search_service::input::{CacheMode, RangeLimit, SearchInput};
use serde::{Deserialize, Serialize};
use tracing::{Instrument, Span};

use crate::{
    common::{
        meta::http::HttpResponse as MetaHttpResponse,
        utils::http::{get_or_create_trace_id, get_use_cache_from_request},
    },
    search::error_utils::map_error_to_http_response,
};

/// Same bound the time index applies to its trace lists.
const SESSION_TRACE_ID_LIMIT: i64 = 50_000;
/// Caps inline `trace_id IN (...)` so large pages fall back instead of bloating SQL parsing.
const SUMMARY_TRACE_ID_LIMIT: usize = 1000;

const MAX_SESSION_CURSOR_LEN: usize = 4096;
const MAX_SESSION_CURSOR_ID_LEN: usize = 2048;
const SUMMARY_CURSOR_ERROR: &str = "Invalid cursor: summary unavailable, restart from page 1";

const AGENT_SPAN: &str = "gen_ai_operation_name = 'invoke_agent'";

/// Hard cap on the list search `keyword`, in characters. Longer input is
/// truncated, never rejected; the UI applies the same cap before sending.
const SESSION_SEARCH_MAX_LEN: usize = 256;

const FIRST_MESSAGE_LEN: usize = traces::trace_summary::FIRST_INPUT_PREVIEW_MAX_CHARS;
const SESSION_TITLE_LEN: usize = 60;

/// Lower bound on offset pages (exact on the final offset page); 0 on cursor pages where
/// prior rows are uncounted.
#[derive(Serialize, utoipa::ToSchema)]
struct LatestSessionsResponse {
    took: usize,
    total: usize,
    from: i64,
    size: i64,
    #[schema(value_type = Vec<Object>)]
    hits: Vec<json::Value>,
    #[serde(skip_serializing_if = "String::is_empty")]
    trace_id: String,
    #[serde(skip_serializing_if = "String::is_empty")]
    function_error: String,
    has_more: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SessionCursor {
    src: SessionsListSource,
    t: i64,
    s: String,
}

impl SessionCursor {
    async fn resolve_page<T>(
        source: Option<SessionsListSource>,
        summary: impl std::future::Future<Output = Option<T>>,
    ) -> Result<Option<T>, &'static str> {
        if source == Some(SessionsListSource::Raw) {
            return Ok(None);
        }
        match summary.await {
            None if source == Some(SessionsListSource::Rollup) => Err(SUMMARY_CURSOR_ERROR),
            page => Ok(page),
        }
    }

    fn encode_bounded(&self) -> Option<String> {
        if self.t < 0 || self.s.is_empty() || self.s.len() > MAX_SESSION_CURSOR_ID_LEN {
            return None;
        }
        let payload = serde_json::to_vec(self).ok()?;
        let encoded = base64::encode_url_no_pad(&payload);
        (encoded.len() <= MAX_SESSION_CURSOR_LEN).then_some(encoded)
    }

    fn decode(raw: &str) -> Result<Self, String> {
        if raw.is_empty() || raw.len() > MAX_SESSION_CURSOR_LEN {
            return Err("Invalid cursor: length out of bounds".to_string());
        }
        let bytes = base64::decode_url_no_pad(raw)
            .map_err(|_| "Invalid cursor: malformed base64url encoding".to_string())?;
        // Serde also accepts positional arrays for structs, but cursors require named fields.
        let value: serde_json::Value = serde_json::from_slice(&bytes)
            .map_err(|_| "Invalid cursor: malformed JSON payload".to_string())?;
        if !value["src"].is_string() {
            return Err("Invalid cursor: expected a JSON object with a source".to_string());
        }
        let cursor: Self = serde_json::from_value(value)
            .map_err(|_| "Invalid cursor: malformed JSON payload".to_string())?;
        if cursor.t < 0 || cursor.s.is_empty() || cursor.s.len() > MAX_SESSION_CURSOR_ID_LEN {
            return Err("Invalid cursor: payload out of bounds".to_string());
        }
        Ok(cursor)
    }

    fn from_query(query: &HashMap<String, String>) -> Result<Option<Self>, String> {
        query.get("cursor").map(|raw| Self::decode(raw)).transpose()
    }

    fn having_predicate(&self, last_event_expr: &str) -> String {
        let quoted_session = config::utils::sql::quote_sql_string(&self.s);
        format!(
            "({last_event_expr} < {} OR ({last_event_expr} = {} AND session_id < {quoted_session}))",
            self.t, self.t
        )
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
enum SessionsListSource {
    #[serde(rename = "s")]
    Rollup,
    #[serde(rename = "r")]
    Raw,
}

struct RollupEligibility<'a> {
    trace_summary_enabled: bool,
    filter: &'a str,
    search: &'a LatestSessionSearch,
    has_harness_patterns: bool,
    has_local_drops: bool,
    stats_loaded: bool,
    rollup_exists: bool,
    rollup_doc_time_min: Option<i64>,
    start_time: i64,
    end_time: i64,
    now_us: i64,
}

struct RollupSessionsRequest<'a> {
    org_id: &'a str,
    stream_name: &'a str,
    filter: &'a str,
    search: &'a LatestSessionSearch,
    sort: LatestSessionSort,
    validated: &'a super::schema_compat::ValidatedLlmSchema,
    cursor: Option<&'a SessionCursor>,
    from: i64,
    size: i64,
    start_time: i64,
    end_time: i64,
    timeout: i64,
    cache: CacheMode,
    trace_id: &'a str,
    caller_user_id: &'a str,
    user_id: Option<&'a str>,
    range_error: &'a str,
    started: std::time::Instant,
}

#[derive(Debug, PartialEq, Eq)]
struct PageSpanWindow {
    start_time: i64,
    end_time: i64,
    trace_count: usize,
}

#[derive(Debug, PartialEq, Eq)]
struct SummaryScope {
    trace_ids: Option<Vec<String>>,
    start_time: i64,
    end_time: i64,
}

#[derive(Clone, Copy, Debug)]
struct SessionTraceDetailsOptions {
    has_ref_parent_id: bool,
    has_infer: bool,
    messages: SessionDetailsMessages,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
enum SessionDetailsMessages {
    #[default]
    Full,
    Preview,
}

impl SessionDetailsMessages {
    fn from_query(query: &HashMap<String, String>) -> Self {
        if query
            .get("preview")
            .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1")
        {
            Self::Preview
        } else {
            Self::Full
        }
    }
}

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct LatestSessionSearch {
    pub(super) keyword: Option<String>,
    pub(super) user_id: Option<String>,
}

impl LatestSessionSearch {
    fn from_query(query: &HashMap<String, String>) -> Self {
        Self {
            keyword: normalize_session_search_term(query.get("keyword")),
            user_id: normalize_session_search_term(query.get("user_id")),
        }
    }

    /// Each holds on some span of the session, not necessarily the same one.
    fn predicates(&self, validated: &super::schema_compat::ValidatedLlmSchema) -> Vec<String> {
        let user_col = validated.columns.user_id;
        let keyword = self.keyword.as_deref().map(|keyword| {
            let user = session_search_predicate(user_col, keyword);
            match message_search_predicate(validated, keyword) {
                Some(messages) => format!("({user} OR {messages})"),
                None => format!("({user})"),
            }
        });
        let user = self.user_id.as_deref().map(|user| {
            format!(
                "{user_col} = {}",
                config::utils::sql::quote_sql_string(user)
            )
        });
        keyword.into_iter().chain(user).collect()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LatestSessionSortField {
    EndTime,
    UserId,
    TraceCount,
    Duration,
    TotalTokens,
    Cost,
    Status,
}

impl LatestSessionSortField {
    fn parse(value: &str) -> Result<Self, String> {
        match value.to_ascii_lowercase().as_str() {
            "end_time" => Ok(Self::EndTime),
            "user_id" => Ok(Self::UserId),
            "trace_count" => Ok(Self::TraceCount),
            "duration" => Ok(Self::Duration),
            "gen_ai_usage_total_tokens" => Ok(Self::TotalTokens),
            "gen_ai_usage_cost" => Ok(Self::Cost),
            "status" => Ok(Self::Status),
            _ => Err(format!(
                "Invalid sort_by field: '{value}'. Valid fields are: end_time, user_id, \
                 trace_count, duration, gen_ai_usage_total_tokens, gen_ai_usage_cost, status"
            )),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LatestSessionSortOrder {
    Asc,
    Desc,
}

impl LatestSessionSortOrder {
    fn parse(value: &str) -> Result<Self, String> {
        match value.to_ascii_lowercase().as_str() {
            "asc" => Ok(Self::Asc),
            "desc" => Ok(Self::Desc),
            _ => Err(format!(
                "Invalid sort_order: '{value}'. Valid values are: asc, desc"
            )),
        }
    }

    const fn sql(self) -> &'static str {
        match self {
            Self::Asc => "ASC",
            Self::Desc => "DESC",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct LatestSessionSort {
    field: LatestSessionSortField,
    order: LatestSessionSortOrder,
}

impl LatestSessionSort {
    fn from_query(query: &HashMap<String, String>) -> Result<Self, String> {
        let field = query
            .get("sort_by")
            .map(|value| LatestSessionSortField::parse(value))
            .transpose()?
            .unwrap_or(LatestSessionSortField::EndTime);
        let order = query
            .get("sort_order")
            .map(|value| LatestSessionSortOrder::parse(value))
            .transpose()?
            .unwrap_or(LatestSessionSortOrder::Desc);
        Ok(Self { field, order })
    }
}

impl Default for LatestSessionSort {
    fn default() -> Self {
        Self {
            field: LatestSessionSortField::EndTime,
            order: LatestSessionSortOrder::Desc,
        }
    }
}

#[derive(Default)]
struct SessionReadRules {
    harness: HashMap<String, Vec<config::meta::gen_ai::CompiledHarnessPattern>>,
    title: config::meta::gen_ai::SessionTitleMode,
}

impl SessionReadRules {
    async fn for_org(org_id: &str, agents: &HashSet<&str>) -> Self {
        let config =
            db::system_settings::get_cached_saved_gen_ai_agent_mapping_config(org_id).await;
        Self {
            harness: harness_by_agent(&config.harness_patterns, agents),
            title: config.session_title,
        }
    }
}

#[derive(Debug, Serialize)]
struct SessionTraceResponseItem {
    trace_id: String,
    user_ids: Vec<String>,
    start_time: i64,
    end_time: i64,
    duration: i64,
    spans: [u16; 2],
    service_name: Vec<SessionTraceServiceNameItem>,
    first_event: json::Value,
    gen_ai_usage_input_tokens: i64,
    gen_ai_usage_output_tokens: i64,
    gen_ai_usage_total_tokens: i64,
    gen_ai_usage_cost: f64,
    gen_ai_usage_cache_read_input_tokens: i64,
    gen_ai_usage_cache_creation_input_tokens: i64,
    gen_ai_usage_cost_cache_read_input: f64,
    gen_ai_usage_cost_cache_creation_input: f64,
    gen_ai_usage_cost_estimated_without_cache: f64,
    gen_ai_usage_cost_cache_read_savings: f64,
    gen_ai_usage_cost_net_cache_impact: f64,
    gen_ai_input_messages: Option<json::Value>,
    /// The trace's agent, on streams with message fields; the page picks harness patterns by it.
    #[serde(skip_serializing_if = "Option::is_none")]
    agent_name: Option<String>,
    models: Vec<String>,
    /// Tokens of this trace's spans that no price matched; their cost is missing.
    gen_ai_unpriced_tokens: i64,
    gen_ai_unpriced_models: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
struct SessionTraceServiceNameItem {
    service_name: String,
    count: u16,
    duration: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_type: Option<String>,
}

/// GetLatestSessions
///
/// #{"ratelimit_module":"Traces", "ratelimit_module_operation":"list"}#
#[utoipa::path(
    get,
    path = "/{org_id}/{stream_name}/traces/session",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetLatestSessions",
    summary = "Get recent session data",
    description = "Retrieves the most recent LLM session data from a specific trace stream within a time range. Sessions group multiple traces that share the same session ID. Returns session summaries including session IDs, trace counts, LLM usage statistics, cost, and timing information.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
        ("filter" = Option<String>, Query, description = "filter, eg: a=b AND c=d"),
        ("keyword" = Option<String>, Query, description = "Case-insensitive substring match on the session's user id or conversation text (the input or output messages of any span in the session). Literal text: no wildcards or operators. Trimmed and capped at 256 characters; combined with `filter` using AND."),
        ("user_id" = Option<String>, Query, description = "Exact match on the session's user id: only sessions with a span whose user id equals this value. Trimmed and capped at 256 characters; combined with `filter` and `keyword` using AND."),
        ("from" = i64, Query, description = "from"),
        ("size" = i64, Query, description = "size"),
        ("start_time" = i64, Query, description = "start time"),
        ("end_time" = i64, Query, description = "end time"),
        ("timeout" = Option<i64>, Query, description = "timeout, seconds"),
        ("sort_by" = Option<String>, Query, description = "Session field to sort by: end_time, user_id, trace_count, duration, gen_ai_usage_total_tokens, gen_ai_usage_cost, status (default: end_time)"),
        ("sort_order" = Option<String>, Query, description = "Sort order: asc or desc (default: desc)"),
        ("cursor" = Option<String>, Query, description = "Opaque next_cursor from the previous page. Requires default sort (end_time desc). Restart on page 1 if the cursor source becomes unavailable (400)."),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = LatestSessionsResponse, example = json!({
            "took": 155,
            "total": 11,
            "has_more": true,
            "from": 0,
            "size": 10,
            "hits": [
                {
                    "session_id": "session-abc-123",
                    "start_time": 1234567890,
                    "end_time": 1234567900,
                    "duration": 10,
                    "trace_count": 3,
                    "gen_ai_usage_input_tokens": 100,
                    "gen_ai_usage_output_tokens": 50,
                    "gen_ai_usage_total_tokens": 150,
                    "gen_ai_usage_cost": 0.005,
                    "error_count": 1
                }
            ]
        })),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "List recent LLM sessions from a trace stream: session_id, trace count, token usage, cost, error count. An optional keyword narrows the list by matching either the user id or conversation text; user_id keeps only one user's sessions.", "category": "traces"})),
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"}))
    )
)]
pub async fn get_latest_sessions(
    Path((org_id, stream_name)): Path<(String, String)>,
    axum::extract::Query(query): axum::extract::Query<HashMap<String, String>>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let start = std::time::Instant::now();
    let cfg = get_config();

    #[cfg(feature = "enterprise")]
    {
        // the request's SQL or filter may read streams other than the one it names
        if let Err(e) = search_service::gate::check_org_search_allowed(&org_id) {
            return MetaHttpResponse::too_many_requests(e.to_string());
        }
    }

    let http_span = if cfg.common.should_create_span() {
        tracing::info_span!(
            "/api/{org_id}/{stream_name}/traces/session",
            org_id = org_id.clone(),
            stream_name = stream_name.clone(),
            trace_id = tracing::field::Empty
        )
    } else {
        Span::none()
    };
    // Adopted after the span exists so the span is parented to the caller's trace.
    let trace_id = get_or_create_trace_id(&headers, &http_span);
    http_span.record("trace_id", trace_id.as_str());
    let user_id = &user_email.user_id;

    if let Some(response) = super::check_stream_permissions(&org_id, &stream_name, user_id).await {
        return response;
    }

    let filter = match query.get("filter") {
        Some(v) => v.to_string(),
        None => "".to_string(),
    };
    // F2: the filter is spliced into the page query, so it has to be one boolean expression.
    if let Err(e) = config::utils::sql::validate_optional_where_fragment(&filter) {
        return MetaHttpResponse::bad_request(format!("invalid filter: {e}"));
    }
    let search = LatestSessionSearch::from_query(&query);
    let sort = match LatestSessionSort::from_query(&query) {
        Ok(sort) => sort,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    let cursor = match SessionCursor::from_query(&query) {
        Ok(cursor) => cursor,
        Err(message) => return MetaHttpResponse::bad_request(message),
    };
    let source = cursor.as_ref().map(|c| c.src);
    if cursor.is_some() && sort != LatestSessionSort::default() {
        return MetaHttpResponse::bad_request(
            "cursor pagination is only supported with sort_by=end_time and sort_order=desc",
        );
    }

    let from = query
        .get("from")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0))
        .max(0);
    let effective_from = if cursor.is_some() { 0 } else { from };
    let size = query
        .get("size")
        .map_or(10, |v| v.parse::<i64>().unwrap_or(10))
        .max(1);
    let mut start_time = query
        .get("start_time")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0));
    if start_time == 0 {
        return MetaHttpResponse::bad_request("start_time is empty");
    }
    let end_time = query
        .get("end_time")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0));
    if end_time == 0 {
        return MetaHttpResponse::bad_request("end_time is empty");
    }

    let max_query_range = search_service::query_range::get_max_query_range(
        std::slice::from_ref(&stream_name),
        org_id.as_str(),
        user_id,
        StreamType::Traces,
    )
    .await;
    let mut range_error = String::new();
    if let Some(clamped) =
        config::utils::query_range::clamp_start_time(start_time, end_time, max_query_range)
    {
        start_time = clamped;
        range_error = format!(
            "Query duration is modified due to query range restriction of {max_query_range} hours"
        );
    }

    let timeout = query
        .get("timeout")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0));

    // Page by session id before aggregating, so summaries run only for the page's sessions.
    let stream_type = StreamType::Traces;
    let schema = infra::schema::get_stream_schema_from_cache(
        org_id.as_str(),
        stream_name.as_str(),
        stream_type,
    )
    .await;
    let validated = match schema.as_ref() {
        Some(s) => match super::schema_compat::validate_llm_schema(s, &stream_name) {
            Ok(v) if !v.session_id_columns.is_empty() => v,
            Ok(_) if source == Some(SessionsListSource::Rollup) => {
                return MetaHttpResponse::bad_request(SUMMARY_CURSOR_ERROR);
            }
            Ok(_) => {
                return MetaHttpResponse::json(LatestSessionsResponse {
                    took: 0,
                    total: 0,
                    from: effective_from,
                    size,
                    hits: vec![],
                    trace_id,
                    function_error: String::new(),
                    has_more: false,
                    next_cursor: None,
                });
            }
            Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
        },
        None => super::schema_compat::ValidatedLlmSchema::fallback(false),
    };
    let user_id_opt = Some(user_id.to_string());
    let cache = CacheMode::from_flags(get_use_cache_from_request(&query), false);

    let request = RollupSessionsRequest {
        org_id: &org_id,
        stream_name: &stream_name,
        filter: &filter,
        search: &search,
        sort,
        validated: &validated,
        cursor: cursor.as_ref(),
        from: effective_from,
        size,
        start_time,
        end_time,
        timeout,
        cache,
        trace_id: &trace_id,
        caller_user_id: user_id,
        user_id: user_id_opt.as_deref(),
        range_error: &range_error,
        started: start,
    };
    let summary = async {
        let schema = schema.as_ref()?;
        if !supports_summary_schema(schema, validated.has_gen_ai) {
            return None;
        }
        try_fetch_rollup_sessions(&request).await
    }
    .instrument(http_span.clone());
    match SessionCursor::resolve_page(source, summary).await {
        Ok(Some(resp)) => {
            record_latest_sessions_metrics(&org_id, "200", start.elapsed().as_secs_f64());
            return MetaHttpResponse::json(resp);
        }
        Err(message) => return MetaHttpResponse::bad_request(message),
        Ok(None) => {}
    }

    let query_sql = build_latest_session_page_sql_with_cursor(
        &stream_name,
        &filter,
        &search,
        &sort,
        &validated,
        cursor.as_ref(),
    );
    if let Some(response) =
        super::check_sql_permissions(&org_id, user_id, &query_sql, &trace_id).await
    {
        return response;
    }

    let mut req = Request::new(query_sql, start_time, end_time)
        .with_from(effective_from)
        // Fetch one extra grouped session to determine whether a next page
        // exists without running a full distinct-session count query.
        .with_size(size.saturating_add(1))
        .with_timeout(timeout);

    let resp_page = match search_service::search(
        SearchInput::new(&trace_id, &org_id, stream_type, req.clone())
            .with_cache(cache)
            .with_user_id(user_id_opt.as_deref())
            .with_range_limit(RangeLimit::Skip),
    )
    .instrument(http_span.clone())
    .await
    {
        Ok(res) => res,
        Err(err) => {
            let time = start.elapsed().as_secs_f64();
            metrics::HTTP_RESPONSE_TIME
                .with_label_values(&[
                    "/api/org/traces/session",
                    "500",
                    &org_id,
                    stream_type.as_str(),
                    "",
                    "",
                ])
                .observe(time);
            metrics::HTTP_INCOMING_REQUESTS
                .with_label_values(&[
                    "/api/org/traces/session",
                    "500",
                    &org_id,
                    stream_type.as_str(),
                    "",
                    "",
                ])
                .inc();
            log::error!("get sessions latest page error: {err:?}");
            return map_error_to_http_response(&err, Some(trace_id));
        }
    };
    let mut page_entries: Vec<(String, i64)> = resp_page
        .hits
        .iter()
        .filter_map(|hit| {
            let sid = hit.get("session_id").and_then(json::Value::as_str)?;
            let last_activity_ns = json::get_int_value(
                hit.get("session_last_activity")
                    .unwrap_or(&json::Value::Null),
            );
            Some((sid.to_string(), last_activity_ns.div_euclid(1_000)))
        })
        .collect();
    let has_more = page_entries.len() > size as usize;
    page_entries.truncate(size as usize);
    let candidate_cursor =
        if !resp_page.is_partial && has_more && sort == LatestSessionSort::default() {
            page_entries.last().and_then(|(sid, last_us)| {
                SessionCursor {
                    src: SessionsListSource::Raw,
                    t: *last_us,
                    s: sid.clone(),
                }
                .encode_bounded()
            })
        } else {
            None
        };
    let session_ids: Vec<String> = page_entries.into_iter().map(|(id, _)| id).collect();
    let pagination_total = latest_sessions_total(
        cursor.is_some(),
        effective_from,
        session_ids.len(),
        has_more,
    );
    if session_ids.is_empty() {
        return MetaHttpResponse::json(LatestSessionsResponse {
            took: start.elapsed().as_millis() as usize,
            total: pagination_total,
            from: effective_from,
            size,
            hits: vec![],
            trace_id,
            function_error: with_partial_warning(range_error, resp_page.is_partial),
            has_more,
            next_cursor: None,
        });
    }

    let page_hits = resp_page
        .hits
        .iter()
        .filter(|hit| {
            hit.get("session_id")
                .and_then(json::Value::as_str)
                .is_some()
        })
        .take(session_ids.len());
    // A partial page may have missed spans, so its range cannot bound the summary.
    let page = if resp_page.is_partial {
        None
    } else {
        page_span_window(page_hits, (start_time, end_time))
    };
    let page_trace_ids = match &page {
        Some(page) if page.trace_count <= SUMMARY_TRACE_ID_LIMIT => {
            let mut lookup = req.clone();
            lookup.query.sql =
                build_page_trace_ids_sql(&stream_name, &validated.session_id_columns, &session_ids);
            lookup.query.from = 0;
            lookup.query.size = SUMMARY_TRACE_ID_LIMIT as i64 + 1;
            lookup.query.start_time = page.start_time;
            lookup.query.end_time = page.end_time;
            match search_service::search(
                SearchInput::new(&trace_id, &org_id, stream_type, lookup)
                    .with_cache(cache)
                    .with_user_id(user_id_opt.as_deref())
                    .with_range_limit(RangeLimit::Skip),
            )
            .instrument(http_span.clone())
            .await
            {
                Ok(resp) => extract_page_trace_ids(&resp),
                Err(err) => {
                    log::warn!(
                        "[trace_id {trace_id}] session page trace-id lookup failed, falling back \
                         to full window scan: {err:?}"
                    );
                    None
                }
            }
        }
        _ => None,
    };
    let scope = summary_scope(page.as_ref(), page_trace_ids, (start_time, end_time));
    req.query.sql = build_latest_sessions_sql(
        &stream_name,
        &session_ids,
        &validated,
        scope.trace_ids.as_deref(),
    );
    req.query.from = 0;
    req.query.size = session_ids.len() as i64;
    req.query.start_time = scope.start_time;
    req.query.end_time = scope.end_time;
    if scope.trace_ids.is_none() {
        log::info!(
            "[trace_id {trace_id}] session summary groups every trace in the window: page traces \
             unavailable, partial or over {SUMMARY_TRACE_ID_LIMIT}"
        );
    }
    let resp_summary = match search_service::search(
        SearchInput::new(&trace_id, &org_id, stream_type, req)
            .with_cache(cache)
            .with_user_id(user_id_opt.as_deref())
            .with_range_limit(RangeLimit::Skip),
    )
    .instrument(http_span.clone())
    .await
    {
        Ok(res) => res,
        Err(err) => {
            let time = start.elapsed().as_secs_f64();
            metrics::HTTP_RESPONSE_TIME
                .with_label_values(&[
                    "/api/org/traces/session",
                    "500",
                    &org_id,
                    stream_type.as_str(),
                    "",
                    "",
                ])
                .observe(time);
            metrics::HTTP_INCOMING_REQUESTS
                .with_label_values(&[
                    "/api/org/traces/session",
                    "500",
                    &org_id,
                    stream_type.as_str(),
                    "",
                    "",
                ])
                .inc();
            log::error!("get sessions latest summary error: {err:?}");
            return map_error_to_http_response(&err, Some(trace_id));
        }
    };
    let read_rules = {
        let page_agents: HashSet<&str> = resp_summary
            .hits
            .iter()
            .filter_map(|hit| hit.get("agent_name").and_then(json::Value::as_str))
            .collect();
        SessionReadRules::for_org(&org_id, &page_agents).await
    };
    let sessions_data = normalize_latest_session_hits(resp_summary.hits, &session_ids, &read_rules);

    let time = start.elapsed().as_secs_f64();
    metrics::HTTP_RESPONSE_TIME
        .with_label_values(&[
            "/api/org/traces/session",
            "200",
            &org_id,
            stream_type.as_str(),
            "",
            "",
        ])
        .observe(time);
    metrics::HTTP_INCOMING_REQUESTS
        .with_label_values(&[
            "/api/org/traces/session",
            "200",
            &org_id,
            stream_type.as_str(),
            "",
            "",
        ])
        .inc();

    MetaHttpResponse::json(LatestSessionsResponse {
        took: (time * 1000.0) as usize,
        total: pagination_total,
        from: effective_from,
        size,
        hits: sessions_data,
        trace_id,
        function_error: with_partial_warning(
            range_error,
            resp_page.is_partial || resp_summary.is_partial,
        ),
        has_more,
        next_cursor: (!resp_summary.is_partial)
            .then_some(candidate_cursor)
            .flatten(),
    })
}

/// GetSessionDetails
///
/// Returns per-trace turn summaries for one LLM session. Session membership is
/// selected by the session id column, then each returned trace is aggregated by
/// `trace_id` across all spans so child/tool error spans are reflected in the
/// turn status even when they do not carry the session id attribute.
///
/// #{"ratelimit_module":"Traces", "ratelimit_module_operation":"list"}#
#[utoipa::path(
    get,
    path = "/{org_id}/{stream_name}/traces/session/details",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetSessionDetails",
    summary = "Get session turn details",
    description = "Retrieves per-turn trace summaries for a single LLM session. The response uses the same trace-summary hit shape as the trace latest endpoint, but aggregates each matched trace across all spans so turn status reflects child span errors.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
        ("session_id" = String, Query, description = "Session/conversation id"),
        ("from" = i64, Query, description = "from"),
        ("size" = i64, Query, description = "size"),
        ("start_time" = Option<i64>, Query, description = "Caller range start in microseconds; optional, must be supplied together with end_time. The effective range is the union of this range and the indexed session range — it is never narrowed."),
        ("end_time" = Option<i64>, Query, description = "Caller range end in microseconds; optional, must be supplied together with start_time"),
        ("hint_ts" = Option<i64>, Query, description = "Optional time hint in microseconds for the session time index lookup"),
        ("preview" = Option<bool>, Query, description = "When true, trim gen_ai_input_messages to a 400-character preview of the last user message"),
        ("timeout" = Option<i64>, Query, description = "timeout, seconds"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::PaginatedResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get per-turn trace summaries for a single LLM session by session_id.", "category": "traces"})),
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"}))
    )
)]
pub async fn get_session_details(
    Path((org_id, stream_name)): Path<(String, String)>,
    axum::extract::Query(query): axum::extract::Query<HashMap<String, String>>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let start = std::time::Instant::now();
    let cfg = get_config();

    #[cfg(feature = "enterprise")]
    {
        if let Err(e) = search_service::gate::check_search_allowed(
            &org_id,
            Some((&stream_name, StreamType::Traces)),
        ) {
            return MetaHttpResponse::too_many_requests(e.to_string());
        }
    }

    let http_span = if cfg.common.should_create_span() {
        tracing::info_span!(
            "/api/{org_id}/{stream_name}/traces/session/details",
            org_id = org_id.clone(),
            stream_name = stream_name.clone(),
            trace_id = tracing::field::Empty
        )
    } else {
        Span::none()
    };
    // Adopted after the span exists so the span is parented to the caller's trace.
    let trace_id = get_or_create_trace_id(&headers, &http_span);
    http_span.record("trace_id", trace_id.as_str());
    let user_id = &user_email.user_id;

    let session_id = match query.get("session_id") {
        Some(v) if !v.is_empty() => v.to_string(),
        _ => return MetaHttpResponse::bad_request("session_id is empty"),
    };

    if let Some(response) = super::check_stream_permissions(&org_id, &stream_name, user_id).await {
        return response;
    }

    let from = query
        .get("from")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0))
        .max(0);
    let size = query
        .get("size")
        .map_or(1000, |v| v.parse::<i64>().unwrap_or(1000))
        .max(0);
    let caller_range = match super::time_index::parse_optional_time_range(&query) {
        Ok(range) => range,
        Err(response) => return response,
    };
    let hint_ts = match query.get("hint_ts") {
        Some(value) => match value.parse::<i64>() {
            Ok(0) => None,
            Ok(value) => Some(value),
            Err(_) => return MetaHttpResponse::bad_request("Invalid hint_ts parameter"),
        },
        None => caller_range.map(|range| {
            range
                .start_time
                .saturating_add(range.end_time.saturating_sub(range.start_time) / 2)
        }),
    };
    let timeout = query
        .get("timeout")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0));
    let messages = SessionDetailsMessages::from_query(&query);

    let stream_type = StreamType::Traces;
    let schema = infra::schema::get_stream_schema_from_cache(
        org_id.as_str(),
        stream_name.as_str(),
        stream_type,
    )
    .await;
    let (validated, session_id_columns) = match schema.as_ref() {
        Some(s) => match super::schema_compat::validate_llm_schema(s, &stream_name) {
            Ok(v) => {
                let session_id_columns = traces::session::session_id_columns(s);
                if session_id_columns.is_empty() {
                    return MetaHttpResponse::json(PaginatedResponse {
                        took: 0,
                        total: 0,
                        from,
                        size,
                        hits: vec![],
                        trace_id,
                        function_error: String::new(),
                    });
                }
                (v, session_id_columns)
            }
            Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
        },
        None => {
            let validated = super::schema_compat::ValidatedLlmSchema::fallback(false);
            let session_id_columns = vec![validated.columns.session_id.to_string()];
            (validated, session_id_columns)
        }
    };
    let cache = CacheMode::from_flags(get_use_cache_from_request(&query), false);
    let user_id_opt = Some(user_id.to_string());

    // Resolve the session through the time index first: it yields the
    // session's full range plus its member traces, independent of the
    // caller's window.
    let index_result = match super::time_index::query_session(
        &org_id,
        &stream_name,
        &session_id,
        hint_ts,
    )
    .await
    {
        Ok(result) => result,
        Err(e) => {
            log::error!(
                "[trace_id {trace_id}] session time index query failed for {org_id}/{stream_name}: {e}"
            );
            None
        }
    };
    let effective_range = match super::time_index::union_ranges(
        caller_range,
        index_result.as_ref().map(|result| result.range),
    ) {
        Some(range) => range,
        None => {
            return MetaHttpResponse::bad_request(
                "A caller time range is required when the session time index has no result",
            );
        }
    };

    // The legacy source-stream scan covers what the index cannot: traces
    // ingested before index coverage. It is skipped only when the index
    // resolved the session and the caller range lies entirely inside
    // coverage — there the index is authoritative.
    let legacy_needed = match (caller_range, index_result.as_ref()) {
        (None, _) => false,
        (Some(_), None) => true,
        (Some(caller), Some(_)) => {
            match infra::db::trace_time_index::get_or_create_coverage_start().await {
                Ok(coverage_start) => caller.start_time < coverage_start,
                Err(_) => true,
            }
        }
    };

    let mut req = Request::new(
        String::new(),
        effective_range.start_time,
        effective_range.end_time,
    )
    .with_size(size)
    .with_timeout(timeout);

    // trace_id → sort timestamp, ordered like the legacy
    // "ORDER BY zo_sql_timestamp DESC, trace_id ASC". The index timestamp is
    // the trace's real start; on duplicates it wins over the window-clipped
    // legacy value because it is inserted first.
    let mut ordering: HashMap<String, i64> = HashMap::new();
    if let Some(result) = &index_result {
        for (tid, range) in &result.traces {
            ordering.insert(tid.clone(), range.start_time);
        }
    }
    if legacy_needed && let Some(caller) = caller_range {
        req.query.sql =
            traces::session::trace_ids_sql(&stream_name, &session_id_columns, &session_id, None);
        req.query.from = 0;
        // Fetch every id so `total` counts all turns after merging with index-discovered traces.
        req.query.size = SESSION_TRACE_ID_LIMIT;
        req.query.start_time = caller.start_time;
        req.query.end_time = caller.end_time;

        let resp_search = match search_service::search(
            SearchInput::new(&trace_id, &org_id, stream_type, req.clone())
                .with_cache(cache)
                .with_user_id(user_id_opt.as_deref())
                .with_range_limit(RangeLimit::Skip),
        )
        .instrument(http_span.clone())
        .await
        {
            Ok(res) => res,
            Err(err) => {
                let time = start.elapsed().as_secs_f64();
                metrics::HTTP_RESPONSE_TIME
                    .with_label_values(&[
                        "/api/org/traces/session/details",
                        "500",
                        &org_id,
                        stream_type.as_str(),
                        "",
                        "",
                    ])
                    .observe(time);
                metrics::HTTP_INCOMING_REQUESTS
                    .with_label_values(&[
                        "/api/org/traces/session/details",
                        "500",
                        &org_id,
                        stream_type.as_str(),
                        "",
                        "",
                    ])
                    .inc();
                log::error!("get session details trace ids error: {err:?}");
                return map_error_to_http_response(&err, Some(trace_id));
            }
        };

        for hit in &resp_search.hits {
            let Some(tid) = hit.get("trace_id").and_then(json::Value::as_str) else {
                continue;
            };
            if tid.trim().is_empty() {
                continue;
            }
            let ts = json::get_int_value(hit.get("zo_sql_timestamp").unwrap_or(&json::Value::Null));
            ordering.entry(tid.to_string()).or_insert(ts);
        }
    }

    let (total, trace_ids) = session_trace_page(ordering, from, size);
    if trace_ids.is_empty() {
        return MetaHttpResponse::json(PaginatedResponse {
            took: 0,
            total,
            from,
            size,
            hits: vec![],
            trace_id,
            function_error: String::new(),
        });
    }

    let has_ref_parent_id = schema
        .as_ref()
        .map(|s| s.field_with_name("reference_parent_span_id").is_ok())
        .unwrap_or(false);
    let has_infer = schema
        .as_ref()
        .map(|s| {
            s.field_with_name(traces::inferred::INFER_SERVICE_NAME)
                .is_ok()
        })
        .unwrap_or(false);

    let details_options = SessionTraceDetailsOptions {
        has_ref_parent_id,
        has_infer,
        messages,
    };
    let is_paginated = from > 0 || trace_ids.len() < total;
    let hits = match fetch_session_trace_hits(
        &trace_ids,
        is_paginated.then_some((session_id_columns.as_slice(), session_id.as_str())),
        &mut req,
        cache,
        &trace_id,
        &org_id,
        stream_type,
        user_id_opt,
        &stream_name,
        &validated,
        details_options,
        effective_range.start_time,
        // The index range is a closed interval; searches are half-open.
        effective_range.end_time.saturating_add(1),
    )
    .instrument(http_span.clone())
    .await
    {
        Ok(hits) => hits,
        Err(err) => {
            let time = start.elapsed().as_secs_f64();
            metrics::HTTP_RESPONSE_TIME
                .with_label_values(&[
                    "/api/org/traces/session/details",
                    "500",
                    &org_id,
                    stream_type.as_str(),
                    "",
                    "",
                ])
                .observe(time);
            metrics::HTTP_INCOMING_REQUESTS
                .with_label_values(&[
                    "/api/org/traces/session/details",
                    "500",
                    &org_id,
                    stream_type.as_str(),
                    "",
                    "",
                ])
                .inc();
            log::error!("get session details trace aggregates error: {err:?}");
            return map_error_to_http_response(&err, Some(trace_id));
        }
    };

    let time = start.elapsed().as_secs_f64();
    metrics::HTTP_RESPONSE_TIME
        .with_label_values(&[
            "/api/org/traces/session/details",
            "200",
            &org_id,
            stream_type.as_str(),
            "",
            "",
        ])
        .observe(time);
    metrics::HTTP_INCOMING_REQUESTS
        .with_label_values(&[
            "/api/org/traces/session/details",
            "200",
            &org_id,
            stream_type.as_str(),
            "",
            "",
        ])
        .inc();

    MetaHttpResponse::json(PaginatedResponse {
        took: (time * 1000.0) as usize,
        total,
        from,
        size,
        hits: hits
            .into_iter()
            .map(|v| json::to_value(v).unwrap())
            .collect(),
        trace_id,
        function_error: String::new(),
    })
}

/// Agent spans may repeat child usage, so count them only when LLM calls report none.
pub(super) fn usage_rule(column: &str, has_operation_name: bool) -> String {
    let llm_sum = super::schema_compat::usage_sum_expr(column, has_operation_name);
    if !has_operation_name {
        return llm_sum;
    }
    format!("COALESCE(NULLIF({llm_sum}, 0), sum(CASE WHEN {AGENT_SPAN} THEN {column} END), 0)")
}

fn session_trace_page(
    ordering: HashMap<String, i64>,
    from: i64,
    size: i64,
) -> (usize, Vec<String>) {
    let mut ordered: Vec<(String, i64)> = ordering.into_iter().collect();
    ordered.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let total = ordered.len();
    let page = ordered
        .into_iter()
        .skip(from as usize)
        .take(size as usize)
        .map(|(tid, _)| tid)
        .collect();
    (total, page)
}

#[allow(clippy::too_many_arguments)]
async fn fetch_session_harness_agent(
    paginated_session: Option<(&[String], &str)>,
    base_req: &Request,
    cache: CacheMode,
    req_trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id_opt: Option<&str>,
    stream_name: &str,
) -> Option<String> {
    let (session_id_columns, session_id) = paginated_session?;
    if session_id_columns.is_empty() {
        return None;
    }
    let mut agent_req = base_req.clone();
    agent_req.query.sql =
        build_session_harness_agent_sql(stream_name, session_id_columns, session_id);
    agent_req.query.from = 0;
    agent_req.query.size = 1;

    let resp = search_service::search(
        SearchInput::new(req_trace_id, org_id, stream_type, agent_req)
            .with_cache(cache)
            .with_user_id(user_id_opt)
            .with_range_limit(RangeLimit::Skip),
    )
    .await
    .ok()?;
    resp.hits
        .first()
        .and_then(|hit| hit.get("agent_name"))
        .and_then(json::Value::as_str)
        .filter(|name| !name.is_empty())
        .map(String::from)
}

#[allow(clippy::too_many_arguments)]
async fn fetch_session_trace_hits(
    trace_ids: &[String],
    paginated_session: Option<(&[String], &str)>,
    req: &mut Request,
    cache: CacheMode,
    req_trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    user_id_opt: Option<String>,
    stream_name: &str,
    validated: &super::schema_compat::ValidatedLlmSchema,
    options: SessionTraceDetailsOptions,
    start_time: i64,
    end_time: i64,
) -> Result<Vec<SessionTraceResponseItem>, infra::errors::Error> {
    let trace_id_predicate = traces::session::trace_id_predicate(trace_ids);
    let service_key_expr = if options.has_infer {
        "COALESCE(infer_service_name, service_name)"
    } else {
        "service_name"
    };
    req.query.sql = build_session_trace_details_sql(
        stream_name,
        validated,
        options.has_ref_parent_id,
        service_key_expr,
        &trace_id_predicate,
    );
    req.query.from = 0;
    req.query.size = trace_ids.len() as i64;
    req.query.start_time = start_time;
    req.query.end_time = end_time;

    let resp = search_service::search(
        SearchInput::new(req_trace_id, org_id, stream_type, req.clone())
            .with_cache(cache)
            .with_user_id(user_id_opt.as_deref())
            .with_range_limit(RangeLimit::Skip),
    )
    .await?;

    let harness_patterns = if options.messages == SessionDetailsMessages::Preview
        && validated.has_gen_ai
        && validated.has_input_messages
    {
        let config =
            db::system_settings::get_cached_saved_gen_ai_agent_mapping_config(org_id).await;
        if config.harness_patterns.is_empty() {
            None
        } else {
            let session_agent = fetch_session_harness_agent(
                paginated_session,
                req,
                cache,
                req_trace_id,
                org_id,
                stream_type,
                user_id_opt.as_deref(),
                stream_name,
            )
            .await
            .or_else(|| session_harness_agent(&resp.hits).map(String::from));
            session_agent.and_then(|agent| {
                let agents = HashSet::from([agent.as_str()]);
                harness_by_agent(&config.harness_patterns, &agents).remove(&agent)
            })
        }
    } else {
        None
    };

    let mut traces_data: HashMap<String, SessionTraceResponseItem> =
        HashMap::with_capacity(resp.hits.len());
    let mut multi_service_tids: Vec<String> = Vec::new();
    let mut multi_service_total = 0;

    for item in resp.hits {
        let Some((tid, service_count, hit)) =
            build_session_trace_response_item(&item, options.messages, harness_patterns.as_deref())
        else {
            continue;
        };
        if service_count > 1 {
            multi_service_tids.push(tid.clone());
            multi_service_total += service_count;
        }
        traces_data.insert(tid, hit);
    }

    if !multi_service_tids.is_empty() {
        let multi_trace_id_predicate = traces::session::trace_id_predicate(&multi_service_tids);
        let svc_type_select = if options.has_infer {
            ", max(infer_service_type) AS service_type"
        } else {
            ""
        };
        let svc_sql = build_session_service_breakdown_sql(
            stream_name,
            service_key_expr,
            svc_type_select,
            &multi_trace_id_predicate,
        );
        req.query.sql = svc_sql;
        req.query.from = 0;
        req.query.size = multi_service_total;
        req.query.start_time = start_time;
        req.query.end_time = end_time;

        let svc_res = search_service::search(
            SearchInput::new(req_trace_id, org_id, stream_type, req.clone())
                .with_cache(cache)
                .with_user_id(user_id_opt.as_deref())
                .with_range_limit(RangeLimit::Skip),
        )
        .await?;

        for item in svc_res.hits {
            let tid = item
                .get("trace_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let svc_name = item
                .get("service_name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let svc_count = json::get_int_value(item.get("svc_count").unwrap_or_default());
            let svc_duration = json::get_int_value(item.get("svc_duration").unwrap_or_default());
            let svc_type = item
                .get("service_type")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from);
            if let Some(trace) = traces_data.get_mut(&tid) {
                trace.service_name.push(SessionTraceServiceNameItem {
                    service_name: svc_name,
                    count: svc_count.try_into().unwrap_or_default(),
                    duration: svc_duration,
                    service_type: svc_type,
                });
            }
        }
    }

    Ok(trace_ids
        .iter()
        .filter_map(|tid| traces_data.remove(tid))
        .collect())
}

fn build_session_harness_agent_sql(
    stream_name: &str,
    session_id_columns: &[String],
    session_id: &str,
) -> String {
    let stream_ident = traces::session::quote_identifier(stream_name);
    let session_predicate = session_id_columns
        .iter()
        .map(|col| {
            format!(
                "{} = {}",
                traces::session::quote_identifier(col),
                traces::session::quote_sql_string(session_id)
            )
        })
        .collect::<Vec<_>>()
        .join(" OR ");
    format!(
        "SELECT FIRST_VALUE(gen_ai_agent_name ORDER BY {TIMESTAMP_COL_NAME} ASC) \
         FILTER (WHERE gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != '') as agent_name \
         FROM {stream_ident} WHERE ({session_predicate})"
    )
}

fn build_session_service_breakdown_sql(
    stream_name: &str,
    service_key_expr: &str,
    svc_type_select: &str,
    trace_id_predicate: &str,
) -> String {
    let stream_ident = traces::session::quote_identifier(stream_name);
    format!(
        "SELECT trace_id, {service_key_expr} AS service_name{svc_type_select}, \
         count(*) AS svc_count, max(duration) AS svc_duration \
         FROM {stream_ident} WHERE {trace_id_predicate} \
         GROUP BY trace_id, {service_key_expr}"
    )
}

fn build_session_trace_details_sql(
    stream_name: &str,
    validated: &super::schema_compat::ValidatedLlmSchema,
    has_ref_parent_id: bool,
    service_key_expr: &str,
    trace_id_predicate: &str,
) -> String {
    let user_id_col = validated.columns.user_id;
    let (root_service_name_expr, root_operation_name_expr) = if has_ref_parent_id {
        (
            "max(CASE WHEN reference_parent_span_id IS NULL OR reference_parent_span_id = '' THEN service_name END)",
            "max(CASE WHEN reference_parent_span_id IS NULL OR reference_parent_span_id = '' THEN operation_name END)",
        )
    } else {
        ("null", "null")
    };
    let trace_selects = format!(
        "count(*) AS span_count, \
         sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS error_count, \
         max(duration) AS max_duration, \
         approx_distinct({service_key_expr}) AS service_count, \
         {root_service_name_expr} AS root_service_name, \
         {root_operation_name_expr} AS root_operation_name, \
         first_value(service_name ORDER BY {TIMESTAMP_COL_NAME} ASC) AS first_service_name, \
         first_value(operation_name ORDER BY {TIMESTAMP_COL_NAME} ASC) AS first_operation_name, \
         array_agg(DISTINCT {user_id_col}) \
             FILTER (WHERE {user_id_col} IS NOT NULL AND {user_id_col} != '') AS user_ids"
    );
    let stream_ident = traces::session::quote_identifier(stream_name);

    if validated.has_gen_ai {
        let (first_msg_clause, agent_clause) = if validated.has_input_messages {
            let present = "gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != ''";
            (
                format!(
                    "FIRST_VALUE(gen_ai_input_messages ORDER BY start_time ASC) FILTER (WHERE {present})"
                ),
                // The page picks the session agent's harness patterns from its turns' agents.
                format!("{} as agent_name, ", trace_agent_expr(present)),
            )
        } else {
            ("''".to_string(), String::new())
        };
        let usage = |column: &str| usage_rule(column, validated.has_operation_name);
        let optional_usage =
            |has_field: bool, column: &str| optional_usage_expr(has_field, &usage(column), column);
        let input_tokens_expr = usage("gen_ai_usage_input_tokens");
        let output_tokens_expr = usage("gen_ai_usage_output_tokens");
        let cost_expr = usage("gen_ai_usage_cost");
        let total_tokens_expr = optional_usage_expr(
            validated.has_total_tokens,
            &usage("gen_ai_usage_total_tokens"),
            "gen_ai_usage_details_total",
        );
        let cache_read_tokens_expr = optional_usage(
            validated.has_cache_read_input_tokens,
            "gen_ai_usage_cache_read_input_tokens",
        );
        let cache_creation_tokens_expr = optional_usage(
            validated.has_cache_creation_input_tokens,
            "gen_ai_usage_cache_creation_input_tokens",
        );
        let cost_cache_read_expr = optional_usage(
            validated.has_cost_cache_read_input,
            "gen_ai_usage_cost_cache_read_input",
        );
        let cost_cache_creation_expr = optional_usage(
            validated.has_cost_cache_creation_input,
            "gen_ai_usage_cost_cache_creation_input",
        );
        let cost_estimated_without_cache_expr = optional_usage(
            validated.has_cost_estimated_without_cache,
            "gen_ai_usage_cost_estimated_without_cache",
        );
        let cost_cache_read_savings_expr = optional_usage(
            validated.has_cost_cache_read_savings,
            "gen_ai_usage_cost_cache_read_savings",
        );
        let cost_net_cache_impact_expr = optional_usage(
            validated.has_cost_net_cache_impact,
            "gen_ai_usage_cost_net_cache_impact",
        );
        let unpriced_selects = validated.unpriced_selects();
        format!(
            "SELECT trace_id, min({TIMESTAMP_COL_NAME}) as zo_sql_timestamp, \
            min(start_time) as trace_start_time, max(end_time) as trace_end_time, \
            (max(end_time) - min(start_time)) as zo_sql_duration, \
            {input_tokens_expr} as gen_ai_usage_details_input, \
            {output_tokens_expr} as gen_ai_usage_details_output, \
            {total_tokens_expr}, \
            {cost_expr} as gen_ai_usage_cost_details, \
            {unpriced_selects}, \
            {cache_read_tokens_expr}, \
            {cache_creation_tokens_expr}, \
            {cost_cache_read_expr}, \
            {cost_cache_creation_expr}, \
            {cost_estimated_without_cache_expr}, \
            {cost_cache_read_savings_expr}, \
            {cost_net_cache_impact_expr}, \
            array_agg(DISTINCT gen_ai_response_model) FILTER (WHERE gen_ai_response_model IS NOT NULL AND gen_ai_response_model != '') as gen_ai_response_models, \
            {first_msg_clause} as gen_ai_input_messages, \
            {agent_clause}\
            {trace_selects} \
            FROM {stream_ident} \
            WHERE {trace_id_predicate} \
            GROUP BY trace_id"
        )
    } else {
        let first_msg_clause = if validated.has_input_messages {
            "FIRST_VALUE(llm_input ORDER BY start_time ASC) FILTER (WHERE llm_input IS NOT NULL AND llm_input != '')".to_string()
        } else {
            "''".to_string()
        };
        let total_tokens_expr = if validated.has_total_tokens {
            "sum(llm_usage_tokens_total) as gen_ai_usage_details_total"
        } else {
            "0 as gen_ai_usage_details_total"
        };
        format!(
            "SELECT trace_id, min({TIMESTAMP_COL_NAME}) as zo_sql_timestamp, \
            min(start_time) as trace_start_time, max(end_time) as trace_end_time, \
            (max(end_time) - min(start_time)) as zo_sql_duration, \
            sum(llm_usage_tokens_input) as gen_ai_usage_details_input, \
            sum(llm_usage_tokens_output) as gen_ai_usage_details_output, \
            {total_tokens_expr}, \
            sum(llm_usage_cost_total) as gen_ai_usage_cost_details, \
            array_agg(DISTINCT llm_model_name) FILTER (WHERE llm_model_name IS NOT NULL AND llm_model_name != '') as gen_ai_response_models, \
            {first_msg_clause} as gen_ai_input_messages, \
            {trace_selects} \
            FROM {stream_ident} \
            WHERE {trace_id_predicate} \
            GROUP BY trace_id"
        )
    }
}

fn build_session_trace_response_item(
    item: &json::Value,
    messages: SessionDetailsMessages,
    harness_patterns: Option<&[config::meta::gen_ai::CompiledHarnessPattern]>,
) -> Option<(String, i64, SessionTraceResponseItem)> {
    let tid = item.get("trace_id")?.as_str()?.to_string();
    let mut user_ids = item
        .get("user_ids")
        .and_then(json::Value::as_array)
        .map(|values| {
            values
                .iter()
                .filter_map(json::Value::as_str)
                .filter(|value| !value.is_empty())
                .map(String::from)
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    user_ids.sort();
    user_ids.dedup();
    let trace_start_time = json::get_int_value(item.get("trace_start_time").unwrap_or_default());
    let trace_end_time = json::get_int_value(item.get("trace_end_time").unwrap_or_default());
    let span_count = json::get_int_value(item.get("span_count").unwrap_or_default());
    let error_count = json::get_int_value(item.get("error_count").unwrap_or_default());
    let max_duration = json::get_int_value(item.get("max_duration").unwrap_or_default());
    let service_count = json::get_int_value(item.get("service_count").unwrap_or_default());
    let root_service_name = item
        .get("root_service_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let root_operation_name = item
        .get("root_operation_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let first_service_name = item
        .get("first_service_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let first_operation_name = item
        .get("first_operation_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    let event_service_name = if !root_service_name.is_empty() {
        root_service_name
    } else {
        first_service_name
    };
    let event_operation_name = if !root_operation_name.is_empty() {
        root_operation_name
    } else {
        first_operation_name
    };

    let mut svc_list = Vec::new();
    if service_count <= 1 && !event_service_name.is_empty() {
        svc_list.push(SessionTraceServiceNameItem {
            service_name: event_service_name.clone(),
            count: span_count.try_into().unwrap_or_default(),
            duration: max_duration,
            service_type: None,
        });
    }

    let computed_duration = if trace_end_time - trace_start_time > max_duration * 1000 {
        (trace_end_time - trace_start_time) / 1000
    } else {
        max_duration
    };
    let (gen_ai_unpriced_tokens, gen_ai_unpriced_models) =
        super::schema_compat::parse_unpriced(item);
    let hit = SessionTraceResponseItem {
        trace_id: tid.clone(),
        user_ids,
        start_time: trace_start_time,
        end_time: trace_end_time,
        duration: computed_duration,
        spans: [
            span_count.try_into().unwrap_or_default(),
            error_count.try_into().unwrap_or_default(),
        ],
        service_name: svc_list,
        first_event: json::json!({
            "service_name": event_service_name,
            "operation_name": event_operation_name,
        }),
        gen_ai_usage_input_tokens: json::get_int_value(
            item.get("gen_ai_usage_details_input").unwrap_or_default(),
        ),
        gen_ai_usage_output_tokens: json::get_int_value(
            item.get("gen_ai_usage_details_output").unwrap_or_default(),
        ),
        gen_ai_usage_total_tokens: json::get_int_value(
            item.get("gen_ai_usage_details_total").unwrap_or_default(),
        ),
        gen_ai_usage_cost: json::get_float_value(
            item.get("gen_ai_usage_cost_details").unwrap_or_default(),
        ),
        gen_ai_usage_cache_read_input_tokens: json::get_int_value(
            item.get("gen_ai_usage_cache_read_input_tokens")
                .unwrap_or_default(),
        ),
        gen_ai_usage_cache_creation_input_tokens: json::get_int_value(
            item.get("gen_ai_usage_cache_creation_input_tokens")
                .unwrap_or_default(),
        ),
        gen_ai_usage_cost_cache_read_input: json::get_float_value(
            item.get("gen_ai_usage_cost_cache_read_input")
                .unwrap_or_default(),
        ),
        gen_ai_usage_cost_cache_creation_input: json::get_float_value(
            item.get("gen_ai_usage_cost_cache_creation_input")
                .unwrap_or_default(),
        ),
        gen_ai_usage_cost_estimated_without_cache: json::get_float_value(
            item.get("gen_ai_usage_cost_estimated_without_cache")
                .unwrap_or_default(),
        ),
        gen_ai_usage_cost_cache_read_savings: json::get_float_value(
            item.get("gen_ai_usage_cost_cache_read_savings")
                .unwrap_or_default(),
        ),
        gen_ai_usage_cost_net_cache_impact: json::get_float_value(
            item.get("gen_ai_usage_cost_net_cache_impact")
                .unwrap_or_default(),
        ),
        gen_ai_input_messages: match messages {
            SessionDetailsMessages::Full => item.get("gen_ai_input_messages").cloned(),
            SessionDetailsMessages::Preview => item
                .get("gen_ai_input_messages")
                .and_then(|value| preview_turn_input_messages(value, harness_patterns)),
        },
        agent_name: item
            .get("agent_name")
            .and_then(|v| v.as_str())
            .filter(|name| !name.is_empty())
            .map(String::from),
        models: item
            .get("gen_ai_response_models")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|v| v.as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default(),
        gen_ai_unpriced_tokens,
        gen_ai_unpriced_models,
    };

    Some((tid, service_count, hit))
}

/// A trace's agent comes from its first-message span, so a later-sorting sub-agent never wins.
fn trace_agent_expr(message_present: &str) -> String {
    format!(
        "COALESCE(\
             FIRST_VALUE(NULLIF(gen_ai_agent_name, '') ORDER BY start_time ASC) \
             FILTER (WHERE {message_present}), \
             FIRST_VALUE(gen_ai_agent_name ORDER BY start_time ASC) \
             FILTER (WHERE gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != '')\
             )"
    )
}

/// `<sum_expr> as <alias>` when the column exists, else `0 as <alias>`.
fn optional_usage_expr(has_field: bool, sum_expr: &str, alias: &str) -> String {
    if has_field {
        format!("{sum_expr} as {alias}")
    } else {
        format!("0 as {alias}")
    }
}

/// Older clients wrapped the agent predicate in a same-stream session
/// membership subquery. Inside the grouped page query that becomes an
/// unsupported `InSubquery` expression, while its inner WHERE clause has the
/// exact membership semantics we need. Only unwrap the narrow legacy shape;
/// leave every other filter untouched.
fn normalize_latest_session_filter(
    filter: &str,
    stream_name: &str,
    session_id_col: &str,
) -> String {
    let trimmed = filter.trim();
    let normalized_outer = trimmed.to_ascii_lowercase();
    let outer_prefix = format!("{} in (", session_id_col.to_ascii_lowercase());
    if !normalized_outer.starts_with(&outer_prefix) || !trimmed.ends_with(')') {
        return trimmed.to_string();
    }

    let inner = &trimmed[outer_prefix.len()..trimmed.len() - 1];
    let normalized_inner = inner
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase();
    let session_id_col = session_id_col.to_ascii_lowercase();
    let stream_name = stream_name.to_ascii_lowercase();
    let quoted_prefix = format!("select {session_id_col} from \"{stream_name}\" where ");
    let bare_prefix = format!("select {session_id_col} from {stream_name} where ");
    let group_suffix = format!(" group by {session_id_col}");
    if !(normalized_inner.starts_with(&quoted_prefix) || normalized_inner.starts_with(&bare_prefix))
        || !normalized_inner.ends_with(&group_suffix)
    {
        return trimmed.to_string();
    }

    search::sql::visitor::pickup_where::pickup_where(inner)
        .ok()
        .flatten()
        .unwrap_or_else(|| trimmed.to_string())
}

/// Trims a raw search term and caps it at [`SESSION_SEARCH_MAX_LEN`]
/// characters. An empty result means "no search" and yields `None`.
fn normalize_session_search_term(raw: Option<&String>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(trimmed.chars().take(SESSION_SEARCH_MAX_LEN).collect())
}

/// Case-insensitive literal substring match; `str_match_ignore_case` needs no wildcard escaping.
fn session_search_predicate(column: &str, term: &str) -> String {
    format!(
        "str_match_ignore_case({column}, {})",
        config::utils::sql::quote_sql_string(term)
    )
}

fn message_search_predicate(
    validated: &super::schema_compat::ValidatedLlmSchema,
    term: &str,
) -> Option<String> {
    match (validated.has_input_messages, validated.has_output_messages) {
        (true, true) => Some(format!(
            "({} OR {})",
            session_search_predicate(input_messages_column(validated), term),
            session_search_predicate(output_messages_column(validated), term)
        )),
        (false, true) => Some(session_search_predicate(
            output_messages_column(validated),
            term,
        )),
        (true, false) => Some(session_search_predicate(
            input_messages_column(validated),
            term,
        )),
        (false, false) => None,
    }
}

/// Stored column holding the prompt text for the stream's schema generation.
fn input_messages_column(validated: &super::schema_compat::ValidatedLlmSchema) -> &'static str {
    if validated.has_gen_ai {
        "gen_ai_input_messages"
    } else {
        "llm_input"
    }
}

/// Stored column holding the response text for the stream's schema generation.
fn output_messages_column(validated: &super::schema_compat::ValidatedLlmSchema) -> &'static str {
    if validated.has_gen_ai {
        "gen_ai_output_messages"
    } else {
        "llm_output"
    }
}

fn record_latest_sessions_metrics(org_id: &str, status: &str, elapsed: f64) {
    let labels = [
        "/api/org/traces/session",
        status,
        org_id,
        StreamType::Traces.as_str(),
        "",
        "",
    ];
    metrics::HTTP_RESPONSE_TIME
        .with_label_values(&labels)
        .observe(elapsed);
    metrics::HTTP_INCOMING_REQUESTS
        .with_label_values(&labels)
        .inc();
}

fn latest_sessions_total(cursor_used: bool, from: i64, page_len: usize, has_more: bool) -> usize {
    if cursor_used {
        0
    } else {
        from as usize + page_len + usize::from(has_more)
    }
}

fn rollup_window_eligible(start_time: i64, end_time: i64, now_us: i64) -> bool {
    let hour = traces::trace_summary::HOUR_MICROS;
    let settle = traces::trace_summary::ROLLUP_FLUSH_SETTLE_US;
    start_time > 0
        && end_time > start_time
        && start_time % hour == 0
        && end_time % hour == 0
        && end_time <= now_us.saturating_sub(settle)
}

fn select_sessions_list_source(input: &RollupEligibility<'_>) -> SessionsListSource {
    let hour = traces::trace_summary::HOUR_MICROS;
    let eligible = input.trace_summary_enabled
        && input.filter.trim().is_empty()
        && input.search.keyword.is_none()
        && input.search.user_id.is_none()
        && !input.has_harness_patterns
        && !input.has_local_drops
        && rollup_window_eligible(input.start_time, input.end_time, input.now_us)
        && input.stats_loaded
        && input.rollup_exists
        && input
            .rollup_doc_time_min
            .is_some_and(|min_ts| min_ts > 0 && input.start_time >= min_ts.saturating_add(hour));
    if eligible {
        SessionsListSource::Rollup
    } else {
        SessionsListSource::Raw
    }
}

// Mixed layouts need raw SQL because each summary row has one input preview and usage breakdown.
fn supports_summary_schema(schema: &arrow_schema::Schema, current: bool) -> bool {
    let other = if current {
        &[
            "llm_input",
            "llm_usage_tokens_input",
            "llm_usage_tokens_output",
            "llm_usage_cost_total",
        ][..]
    } else {
        &[
            "gen_ai_input_messages",
            "gen_ai_usage_output_tokens",
            "gen_ai_usage_cost",
            "gen_ai_operation_name",
        ][..]
    };
    other
        .iter()
        .all(|name| schema.field_with_name(name).is_err())
}

async fn try_fetch_rollup_sessions(
    params: &RollupSessionsRequest<'_>,
) -> Option<LatestSessionsResponse> {
    let cfg = get_config();
    let now_us = now_micros();
    let hour = traces::trace_summary::HOUR_MICROS;
    // Short-circuit on O(1) in-memory checks before touching `schema::exists` (uncached on miss).
    if !cfg.common.trace_summary_enabled
        || !params.filter.trim().is_empty()
        || params.search.keyword.is_some()
        || params.search.user_id.is_some()
        || !rollup_window_eligible(params.start_time, params.end_time, now_us)
        || traces::trace_summary::has_drop_overlapping(
            params.org_id,
            params.stream_name,
            params.start_time,
            params.end_time,
        )
    {
        return None;
    }
    let stats_loaded = infra::cache::stats::is_loaded();
    if !stats_loaded {
        return None;
    }
    let stats = infra::cache::stats::get_stream_stats(
        params.org_id,
        TRACE_SUMMARY_STREAM,
        StreamType::Logs,
    );
    if stats.doc_time_min <= 0 || params.start_time < stats.doc_time_min.saturating_add(hour) {
        return None;
    }
    let gen_ai_cfg =
        db::system_settings::get_cached_saved_gen_ai_agent_mapping_config(params.org_id).await;
    // Fall back to raw when harness rules exist so wrappers are stripped before the 400-char cut.
    if !gen_ai_cfg.harness_patterns.is_empty() {
        return None;
    }
    if !matches!(
        super::try_stream_permitted(params.org_id, params.stream_name, params.caller_user_id).await,
        Ok(true)
    ) {
        return None;
    }
    let rollup_exists =
        infra::schema::exists(params.org_id, StreamType::Logs, TRACE_SUMMARY_STREAM).await;
    let eligibility = RollupEligibility {
        trace_summary_enabled: cfg.common.trace_summary_enabled,
        filter: params.filter,
        search: params.search,
        has_harness_patterns: !gen_ai_cfg.harness_patterns.is_empty(),
        has_local_drops: false,
        stats_loaded,
        rollup_exists,
        rollup_doc_time_min: Some(stats.doc_time_min),
        start_time: params.start_time,
        end_time: params.end_time,
        now_us,
    };
    if select_sessions_list_source(&eligibility) == SessionsListSource::Raw {
        return None;
    }

    let sql = build_rollup_sessions_sql(
        params.stream_name,
        params.start_time,
        params.end_time,
        &params.sort,
        params.validated,
        params.cursor,
    );
    let req = Request::new(sql, params.start_time, params.end_time)
        .with_from(params.from)
        .with_size(params.size.saturating_add(1))
        .with_timeout(params.timeout);

    let resp = match search_service::search(
        SearchInput::new(params.trace_id, params.org_id, StreamType::Logs, req)
            .with_cache(params.cache)
            .with_user_id(params.user_id)
            .with_range_limit(RangeLimit::Skip),
    )
    .await
    {
        Ok(res) if !res.is_partial => res,
        Ok(_) => {
            log::warn!(
                "[trace_id {}] {TRACE_SUMMARY_STREAM} returned partial results for {}/{}, \
                 summary page unavailable",
                params.trace_id,
                params.org_id,
                params.stream_name
            );
            return None;
        }
        Err(err) => {
            log::warn!(
                "[trace_id {}] {TRACE_SUMMARY_STREAM} query failed for {}/{}, \
                 summary page unavailable: {err:?}",
                params.trace_id,
                params.org_id,
                params.stream_name
            );
            return None;
        }
    };

    let mut hits = resp.hits;
    let has_more = hits.len() > params.size as usize;
    hits.truncate(params.size as usize);
    let next_cursor = if has_more && params.sort == LatestSessionSort::default() {
        hits.last().and_then(|hit| {
            let sid = hit.get("session_id").and_then(json::Value::as_str)?;
            let last_us =
                json::get_int_value(hit.get("last_event_us").unwrap_or(&json::Value::Null));
            SessionCursor {
                src: SessionsListSource::Rollup,
                t: last_us,
                s: sid.to_string(),
            }
            .encode_bounded()
        })
    } else {
        None
    };

    let pagination_total =
        latest_sessions_total(params.cursor.is_some(), params.from, hits.len(), has_more);
    let read_rules = SessionReadRules {
        harness: HashMap::new(),
        title: gen_ai_cfg.session_title,
    };
    let sessions_data = normalize_rollup_session_hits(hits, &read_rules);
    Some(LatestSessionsResponse {
        took: params.started.elapsed().as_millis() as usize,
        total: pagination_total,
        from: params.from,
        size: params.size,
        hits: sessions_data,
        trace_id: params.trace_id.to_string(),
        function_error: params.range_error.to_string(),
        has_more,
        next_cursor,
    })
}

// Resolving IDs after grouping lets a higher-priority ID arrive in a later batch.
fn trace_session_expr(columns: &[String], rollup: bool) -> String {
    let mut expressions = columns.iter().map(|column| {
        let column = column.as_str();
        let name = match (column, rollup) {
            ("gen_ai.conversation.id", true) => "dotted_conversation_id",
            ("gen_ai.conversation.id", false) => "\"gen_ai.conversation.id\"",
            _ => column,
        };
        if columns.len() == 1 {
            format!("max({name})")
        } else {
            format!("NULLIF(max({name}), '')")
        }
    });
    match columns.len() {
        0 => "NULL".to_string(),
        1 => expressions.next().unwrap(),
        _ => format!("COALESCE({})", expressions.collect::<Vec<_>>().join(", ")),
    }
}

fn build_rollup_sessions_sql(
    stream_name: &str,
    start_time: i64,
    end_time: i64,
    sort: &LatestSessionSort,
    validated: &super::schema_compat::ValidatedLlmSchema,
    cursor: Option<&SessionCursor>,
) -> String {
    let rollup_ident = traces::session::quote_identifier(TRACE_SUMMARY_STREAM);
    let quoted_stream = config::utils::sql::quote_sql_string(stream_name);
    let session_expr = trace_session_expr(&validated.session_id_columns, true);
    let (users, min_user) = if validated.has_gen_ai {
        ("user_ids", "user_id_min")
    } else {
        ("llm_user_ids", "llm_user_id_min")
    };
    let total = if !validated.has_total_tokens {
        "0"
    } else if !validated.has_gen_ai {
        "sum(llm_total_tokens)"
    } else {
        "COALESCE(NULLIF(sum(total_tokens), 0), sum(agent_total_tokens), 0)"
    };
    let unpriced = if !validated.has_gen_ai || !validated.has_cost_status {
        "0"
    } else if validated.has_total_tokens {
        "sum(unpriced_total_tokens)"
    } else {
        "sum(unpriced_io_tokens)"
    };
    let having_clause = cursor.map_or_else(String::new, |cursor| {
        format!(
            " HAVING {}",
            cursor.having_predicate("COALESCE(max(trace_last_event_us), 0)")
        )
    });

    let direction = sort.order.sql();
    let trace_min_user_col = if sort.field == LatestSessionSortField::UserId {
        format!(", min(NULLIF({min_user}, '')) as trace_min_user_id")
    } else {
        String::new()
    };
    let (sort_projection, order_by) = match sort.field {
        LatestSessionSortField::EndTime => (
            String::new(),
            format!("last_event_us {direction}, session_id {direction}"),
        ),
        LatestSessionSortField::UserId => (
            ", min(trace_min_user_id) as session_sort_value".to_string(),
            format!(
                "session_sort_value {direction} NULLS LAST, last_event_us DESC, session_id DESC"
            ),
        ),
        LatestSessionSortField::TraceCount => (
            String::new(),
            format!("trace_count {direction} NULLS LAST, last_event_us DESC, session_id DESC"),
        ),
        LatestSessionSortField::Duration => (
            String::new(),
            format!("duration {direction} NULLS LAST, last_event_us DESC, session_id DESC"),
        ),
        LatestSessionSortField::TotalTokens => (
            String::new(),
            format!(
                "gen_ai_usage_total_tokens {direction} NULLS LAST, last_event_us DESC, session_id DESC"
            ),
        ),
        LatestSessionSortField::Cost => (
            String::new(),
            format!(
                "gen_ai_usage_cost {direction} NULLS LAST, last_event_us DESC, session_id DESC"
            ),
        ),
        LatestSessionSortField::Status => (
            ", max(CASE WHEN trace_error_count > 0 THEN 1 ELSE 0 END) as session_sort_value"
                .to_string(),
            format!(
                "session_sort_value {direction} NULLS LAST, last_event_us DESC, session_id DESC"
            ),
        ),
    };
    let (trace_unpriced_models_col, session_unpriced_models_col) = if validated.has_gen_ai
        && validated.has_cost_status
    {
        (
            ", array_agg(DISTINCT unpriced_models) \
                 FILTER (WHERE unpriced_models IS NOT NULL AND unpriced_models != '') as trace_unpriced_models",
            "array_distinct(flatten(array_agg(trace_unpriced_models))) as gen_ai_unpriced_models, ",
        )
    } else {
        ("", "")
    };

    format!(
        "SELECT session_id, \
         min(trace_start_min_us) * 1000 as start_time, \
         max(trace_end_max_us) * 1000 as end_time, \
         CASE WHEN max(trace_end_max_us) > min(trace_start_min_us) \
              THEN (max(trace_end_max_us) - min(trace_start_min_us)) * 1000 ELSE 0 END as duration, \
         COALESCE(max(trace_last_event_us), 0) as last_event_us, \
         count(*) as trace_count, \
         sum(trace_input_tokens) as gen_ai_usage_input_tokens, \
         sum(trace_output_tokens) as gen_ai_usage_output_tokens, \
         sum(trace_total_tokens) as gen_ai_usage_total_tokens, \
         sum(trace_cost) as gen_ai_usage_cost, \
         sum(trace_unpriced_tokens) as gen_ai_unpriced_tokens, \
         sum(trace_cache_read_input_tokens) as gen_ai_usage_cache_read_input_tokens, \
         sum(trace_cache_creation_input_tokens) as gen_ai_usage_cache_creation_input_tokens, \
         sum(trace_cost_cache_read_input) as gen_ai_usage_cost_cache_read_input, \
         sum(trace_cost_cache_creation_input) as gen_ai_usage_cost_cache_creation_input, \
         sum(trace_cost_estimated_without_cache) as gen_ai_usage_cost_estimated_without_cache, \
         sum(trace_cost_cache_read_savings) as gen_ai_usage_cost_cache_read_savings, \
         sum(trace_cost_net_cache_impact) as gen_ai_usage_cost_net_cache_impact, \
         {session_unpriced_models_col}\
         sum(trace_error_count) as error_count, \
         array_distinct(flatten(array_agg(trace_user_ids))) as user_ids, \
         FIRST_VALUE(trace_first_input_preview ORDER BY trace_first_input_ts_ns ASC) \
             FILTER (WHERE trace_first_input_ts_ns IS NOT NULL) as first_input_preview, \
         FIRST_VALUE(trace_agent_name ORDER BY trace_first_input_ts_ns ASC) \
             FILTER (WHERE trace_first_input_ts_ns IS NOT NULL) as agent_name{sort_projection} \
         FROM (SELECT trace_id, \
         {session_expr} as session_id, \
         array_agg(DISTINCT {users}) \
             FILTER (WHERE {users} IS NOT NULL AND {users} != '') as trace_user_ids, \
         COALESCE(\
             FIRST_VALUE(NULLIF(first_msg_agent_name, '') ORDER BY first_input_ts_ns ASC) \
             FILTER (WHERE first_input_ts_ns > 0), \
             FIRST_VALUE(gen_ai_agent_name ORDER BY first_agent_ts_ns ASC) \
             FILTER (WHERE gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != '')\
         ) as trace_agent_name, \
         min(start_min_us) as trace_start_min_us, \
         max(end_max_us) as trace_end_max_us, \
         max(last_event_us) as trace_last_event_us, \
         COALESCE(NULLIF(sum(input_tokens), 0), sum(agent_input_tokens), 0) as trace_input_tokens, \
         COALESCE(NULLIF(sum(output_tokens), 0), sum(agent_output_tokens), 0) as trace_output_tokens, \
         {total} as trace_total_tokens, \
         COALESCE(NULLIF(sum(cost), 0.0), sum(agent_cost), 0.0) as trace_cost, \
         COALESCE(NULLIF(sum(cache_read_input_tokens), 0), sum(agent_cache_read_input_tokens), 0) as trace_cache_read_input_tokens, \
         COALESCE(NULLIF(sum(cache_creation_input_tokens), 0), sum(agent_cache_creation_input_tokens), 0) as trace_cache_creation_input_tokens, \
         COALESCE(NULLIF(sum(cost_cache_read_input), 0.0), sum(agent_cost_cache_read_input), 0.0) as trace_cost_cache_read_input, \
         COALESCE(NULLIF(sum(cost_cache_creation_input), 0.0), sum(agent_cost_cache_creation_input), 0.0) as trace_cost_cache_creation_input, \
         COALESCE(NULLIF(sum(cost_estimated_without_cache), 0.0), sum(agent_cost_estimated_without_cache), 0.0) as trace_cost_estimated_without_cache, \
         COALESCE(NULLIF(sum(cost_cache_read_savings), 0.0), sum(agent_cost_cache_read_savings), 0.0) as trace_cost_cache_read_savings, \
         COALESCE(NULLIF(sum(cost_net_cache_impact), 0.0), sum(agent_cost_net_cache_impact), 0.0) as trace_cost_net_cache_impact, \
         {unpriced} as trace_unpriced_tokens, \
         sum(error_count) as trace_error_count, \
         min(first_input_ts_ns) \
             FILTER (WHERE first_input_ts_ns > 0) as trace_first_input_ts_ns, \
         FIRST_VALUE(first_input_preview ORDER BY first_input_ts_ns ASC) \
             FILTER (WHERE first_input_ts_ns > 0) as trace_first_input_preview\
         {trace_min_user_col}{trace_unpriced_models_col} \
         FROM {rollup_ident} \
         WHERE source_stream = {quoted_stream} \
         AND hour_bucket_us >= {start_time} \
         AND hour_bucket_us < {end_time} \
         GROUP BY trace_id) \
         WHERE session_id IS NOT NULL AND session_id != '' \
         GROUP BY session_id{having_clause} \
         ORDER BY {order_by}"
    )
}

fn build_latest_session_page_sql_with_cursor(
    stream_name: &str,
    filter: &str,
    search: &LatestSessionSearch,
    sort: &LatestSessionSort,
    validated: &super::schema_compat::ValidatedLlmSchema,
    cursor: Option<&SessionCursor>,
) -> String {
    let session_expr = trace_session_expr(&validated.session_id_columns, false);
    let filter = normalize_latest_session_filter(filter, stream_name, validated.columns.session_id);
    // Separate per-trace flags: SDKs put `user.id` on the agent span, messages on its chat child.
    let conditions: Vec<String> = std::iter::once(filter)
        .filter(|filter| !filter.is_empty())
        .chain(search.predicates(validated))
        .collect();
    let match_columns: String = conditions
        .iter()
        .enumerate()
        .map(|(index, predicate)| {
            format!(", max(CASE WHEN {predicate} THEN 1 ELSE 0 END) as session_match_{index}")
        })
        .collect();
    let mut having_checks: Vec<String> = (0..conditions.len())
        .map(|index| format!("max(session_match_{index}) = 1"))
        .collect();
    if let Some(cursor) = cursor {
        having_checks.push(
            cursor.having_predicate("CAST(COALESCE(max(trace_last_activity), 0) / 1000 AS BIGINT)"),
        );
    }
    let membership_filter = if having_checks.is_empty() {
        String::new()
    } else {
        format!(" HAVING {}", having_checks.join(" AND "))
    };
    let direction = sort.order.sql();
    let (trace_sort, session_sort) = latest_session_sort_expressions(sort.field, validated);
    let trace_sort_projection = trace_sort
        .map(|expression| format!(", {expression} as trace_sort_value"))
        .unwrap_or_default();
    let (sort_projection, order_by) = match session_sort {
        None => (
            String::new(),
            format!("session_last_activity {direction}, session_id {direction}"),
        ),
        Some(expression) => (
            format!(", {expression} as session_sort_value"),
            format!(
                "session_sort_value {direction} NULLS LAST, \
                 session_last_activity DESC, session_id DESC"
            ),
        ),
    };
    // Coalesce nullable `end_time` to 0 so ORDER BY and keyset HAVING agree on null rows.
    let trace_last_activity_expr = if sort.field == LatestSessionSortField::EndTime {
        "CAST(COALESCE(max(end_time), 0) / 1000 AS BIGINT) * 1000"
    } else {
        "COALESCE(max(end_time), 0)"
    };
    let stream_ident = traces::session::quote_identifier(stream_name);
    // Grouping all traces then dropping sessionless ones beats a `trace_id IN (SELECT ...)`.
    // Scalar range + count stay O(sessions) and let the summary narrow to the winning page.
    format!(
        "SELECT session_id, max(trace_last_activity) as session_last_activity, \
         count(*) as session_trace_count, min(trace_first_ts) as session_first_ts, \
         max(trace_last_ts) as session_last_ts{sort_projection} \
         FROM (SELECT {session_expr} as session_id, trace_id, \
         {trace_last_activity_expr} as trace_last_activity, min({TIMESTAMP_COL_NAME}) as trace_first_ts, \
         max({TIMESTAMP_COL_NAME}) as trace_last_ts{trace_sort_projection}{match_columns} \
         FROM {stream_ident} \
         GROUP BY trace_id) \
         WHERE session_id IS NOT NULL AND session_id != '' \
         GROUP BY session_id{membership_filter} \
         ORDER BY {order_by}"
    )
}

fn build_page_trace_ids_sql(
    stream_name: &str,
    columns: &[String],
    session_ids: &[String],
) -> String {
    let stream_ident = traces::session::quote_identifier(stream_name);
    let predicate = columns
        .iter()
        .map(|column| {
            config::meta::traces::session::key_in_predicate(
                column,
                session_ids.iter().map(String::as_str),
            )
        })
        .collect::<Vec<_>>()
        .join(" OR ");
    format!("SELECT DISTINCT trace_id FROM {stream_ident} WHERE {predicate}")
}

/// The usage column a Tokens/Cost sort ranks by, when the stream stores it.
fn latest_session_usage_sort_column(
    field: LatestSessionSortField,
    validated: &super::schema_compat::ValidatedLlmSchema,
) -> Option<&'static str> {
    match (field, validated.has_gen_ai) {
        (LatestSessionSortField::TotalTokens, true) if validated.has_total_tokens => {
            Some("gen_ai_usage_total_tokens")
        }
        (LatestSessionSortField::TotalTokens, false) if validated.has_total_tokens => {
            Some("llm_usage_tokens_total")
        }
        (LatestSessionSortField::Cost, true) => Some("gen_ai_usage_cost"),
        (LatestSessionSortField::Cost, false) => Some("llm_usage_cost_total"),
        _ => None,
    }
}

fn latest_session_sort_expressions(
    field: LatestSessionSortField,
    validated: &super::schema_compat::ValidatedLlmSchema,
) -> (Option<String>, Option<String>) {
    if let Some(column) = latest_session_usage_sort_column(field, validated) {
        // Usage rule holds per trace; a session's usage is the sum of its traces.
        let usage = usage_rule(column, validated.has_operation_name);
        return (
            Some(format!("COALESCE({usage}, 0)")),
            Some("sum(trace_sort_value)".to_string()),
        );
    }
    match field {
        LatestSessionSortField::EndTime => (None, None),
        LatestSessionSortField::UserId => (
            Some(format!("min(NULLIF({}, ''))", validated.columns.user_id)),
            Some("min(trace_sort_value)".to_string()),
        ),
        LatestSessionSortField::TraceCount => (None, Some("count(trace_id)".to_string())),
        LatestSessionSortField::Duration => (
            Some("min(start_time)".to_string()),
            Some(
                "CASE WHEN max(trace_last_activity) > min(trace_sort_value) \
                 THEN max(trace_last_activity) - min(trace_sort_value) ELSE 0 END"
                    .to_string(),
            ),
        ),
        // Only a stream without a total-tokens column lands here.
        LatestSessionSortField::TotalTokens | LatestSessionSortField::Cost => {
            (None, Some("0".to_string()))
        }
        LatestSessionSortField::Status => (
            Some("max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END)".to_string()),
            Some("max(trace_sort_value)".to_string()),
        ),
    }
}

fn build_latest_sessions_sql(
    stream_name: &str,
    session_ids: &[String],
    validated: &super::schema_compat::ValidatedLlmSchema,
    trace_ids: Option<&[String]>,
) -> String {
    let session_expr = trace_session_expr(&validated.session_id_columns, false);
    let user_id_col = validated.columns.user_id;
    let trace_filter = trace_ids.map_or_else(String::new, |ids| {
        format!("WHERE {} ", traces::session::trace_id_predicate(ids))
    });
    let session_ids_sql = session_ids
        .iter()
        .map(|session_id| config::utils::sql::quote_sql_string(session_id))
        .collect::<Vec<_>>()
        .join(",");

    let input_messages_col = input_messages_column(validated);
    let (input_tokens_col, output_tokens_col, total_tokens_col, cost_col) = if validated.has_gen_ai
    {
        (
            "gen_ai_usage_input_tokens",
            "gen_ai_usage_output_tokens",
            "gen_ai_usage_total_tokens",
            "gen_ai_usage_cost",
        )
    } else {
        (
            "llm_usage_tokens_input",
            "llm_usage_tokens_output",
            "llm_usage_tokens_total",
            "llm_usage_cost_total",
        )
    };

    let usage = |column: &str| usage_rule(column, validated.has_operation_name);
    let optional_usage =
        |has_field: bool, column: &str| optional_usage_expr(has_field, &usage(column), column);
    let input_tokens_expr = usage(input_tokens_col);
    let output_tokens_expr = usage(output_tokens_col);
    let cost_expr = usage(cost_col);
    let total_tokens_expr = optional_usage_expr(
        validated.has_total_tokens,
        &usage(total_tokens_col),
        "gen_ai_usage_total_tokens",
    );
    let (first_message_expr, session_first_message_expr) = if validated.has_input_messages {
        let present = format!("{input_messages_col} IS NOT NULL AND {input_messages_col} != ''");
        (
            format!(
                "FIRST_VALUE({input_messages_col} ORDER BY start_time ASC) \
                 FILTER (WHERE {present}) as gen_ai_input_messages, \
                 min(start_time) FILTER (WHERE {present}) as first_message_time"
            ),
            "FIRST_VALUE(gen_ai_input_messages ORDER BY first_message_time ASC) \
             FILTER (WHERE gen_ai_input_messages IS NOT NULL) as gen_ai_input_messages"
                .to_string(),
        )
    } else {
        (
            "'' as gen_ai_input_messages".to_string(),
            "'' as gen_ai_input_messages".to_string(),
        )
    };

    let cache_read_tokens_expr = optional_usage(
        validated.has_cache_read_input_tokens,
        "gen_ai_usage_cache_read_input_tokens",
    );
    let cache_creation_tokens_expr = optional_usage(
        validated.has_cache_creation_input_tokens,
        "gen_ai_usage_cache_creation_input_tokens",
    );
    let cost_cache_read_expr = optional_usage(
        validated.has_cost_cache_read_input,
        "gen_ai_usage_cost_cache_read_input",
    );
    let cost_cache_creation_expr = optional_usage(
        validated.has_cost_cache_creation_input,
        "gen_ai_usage_cost_cache_creation_input",
    );
    let cost_estimated_without_cache_expr = optional_usage(
        validated.has_cost_estimated_without_cache,
        "gen_ai_usage_cost_estimated_without_cache",
    );
    let cost_cache_read_savings_expr = optional_usage(
        validated.has_cost_cache_read_savings,
        "gen_ai_usage_cost_cache_read_savings",
    );
    let cost_net_cache_impact_expr = optional_usage(
        validated.has_cost_net_cache_impact,
        "gen_ai_usage_cost_net_cache_impact",
    );
    let unpriced_selects = validated.unpriced_selects();
    let session_unpriced_models = if validated.has_gen_ai && validated.has_cost_status {
        "array_distinct(flatten(array_agg(gen_ai_unpriced_models))) as gen_ai_unpriced_models, "
    } else {
        ""
    };
    let session_usage: String = [
        "gen_ai_usage_input_tokens",
        "gen_ai_usage_output_tokens",
        "gen_ai_usage_total_tokens",
        "gen_ai_usage_cost",
        "gen_ai_unpriced_tokens",
        "gen_ai_usage_cache_read_input_tokens",
        "gen_ai_usage_cache_creation_input_tokens",
        "gen_ai_usage_cost_cache_read_input",
        "gen_ai_usage_cost_cache_creation_input",
        "gen_ai_usage_cost_estimated_without_cache",
        "gen_ai_usage_cost_cache_read_savings",
        "gen_ai_usage_cost_net_cache_impact",
    ]
    .iter()
    .map(|alias| format!("sum({alias}) as {alias}, "))
    .collect();
    let stream_ident = traces::session::quote_identifier(stream_name);
    // Picks the agent's harness patterns when the session is read.
    let (agent_name_expr, session_agent_name_expr) = if validated.has_gen_ai
        && validated.has_input_messages
    {
        let present = format!("{input_messages_col} IS NOT NULL AND {input_messages_col} != ''");
        (
            format!("{} as agent_name, ", trace_agent_expr(&present)),
            "FIRST_VALUE(agent_name ORDER BY first_message_time ASC) \
                 FILTER (WHERE gen_ai_input_messages IS NOT NULL) as agent_name, "
                .to_string(),
        )
    } else {
        // No first message, so no harness text to hide.
        (String::new(), String::new())
    };

    // Without the page's trace ids, grouping every trace beats a membership semi-join.
    // Each inner row is one trace, so count(*) is the trace count.
    format!(
        "SELECT session_id, {session_agent_name_expr}\
         min(start_time) as start_time, \
         max(end_time) as end_time, \
         CASE WHEN max(end_time) > min(start_time) \
              THEN max(end_time) - min(start_time) ELSE 0 END as duration, \
         count(*) as trace_count, \
         {session_usage}\
         {session_unpriced_models}\
         sum(error_count) as error_count, \
         array_distinct(flatten(array_agg(user_ids))) as user_ids, \
         {session_first_message_expr} \
         FROM (SELECT {session_expr} as session_id, trace_id, {agent_name_expr}\
         min(start_time) as start_time, \
         max(end_time) as end_time, \
         {input_tokens_expr} as gen_ai_usage_input_tokens, \
         {output_tokens_expr} as gen_ai_usage_output_tokens, \
         {total_tokens_expr}, \
         {cost_expr} as gen_ai_usage_cost, \
         {unpriced_selects}, \
         {cache_read_tokens_expr}, \
         {cache_creation_tokens_expr}, \
         {cost_cache_read_expr}, \
         {cost_cache_creation_expr}, \
         {cost_estimated_without_cache_expr}, \
         {cost_cache_read_savings_expr}, \
         {cost_net_cache_impact_expr}, \
         sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) as error_count, \
         array_agg(DISTINCT {user_id_col}) \
             FILTER (WHERE {user_id_col} IS NOT NULL AND {user_id_col} != '') as user_ids, \
         {first_message_expr} \
         FROM {stream_ident} \
         {trace_filter}GROUP BY trace_id) \
         WHERE session_id IN ({session_ids_sql}) \
         GROUP BY session_id"
    )
}

/// Returns `None` if any page row has missing/invalid range or count, or clamps to an empty window.
fn page_span_window<'a>(
    page_hits: impl IntoIterator<Item = &'a json::Value>,
    window: (i64, i64),
) -> Option<PageSpanWindow> {
    let mut saw_row = false;
    let mut trace_count = 0usize;
    let (mut first, mut last) = (i64::MAX, i64::MIN);
    for hit in page_hits {
        let row_first = hit.get("session_first_ts")?.as_i64()?;
        let row_last = hit.get("session_last_ts")?.as_i64()?;
        let row_traces = hit.get("session_trace_count")?.as_i64()?;
        if row_first > row_last || row_traces <= 0 {
            return None;
        }
        saw_row = true;
        first = first.min(row_first);
        last = last.max(row_last);
        trace_count = trace_count.saturating_add(row_traces as usize);
    }
    if !saw_row {
        return None;
    }
    let start_time = first.max(window.0);
    // The span range is closed; searches are half-open.
    let end_time = last.saturating_add(1).min(window.1);
    if start_time >= end_time {
        return None;
    }
    Some(PageSpanWindow {
        start_time,
        end_time,
        trace_count,
    })
}

/// Returns `None` when the lookup was partial, empty, hit the cap, or contained malformed rows.
fn extract_page_trace_ids(resp: &config::meta::search::Response) -> Option<Vec<String>> {
    if resp.is_partial || resp.hits.is_empty() || resp.hits.len() > SUMMARY_TRACE_ID_LIMIT {
        return None;
    }
    let mut trace_ids = Vec::with_capacity(resp.hits.len());
    for hit in &resp.hits {
        let tid = hit.get("trace_id")?.as_str()?;
        if tid.is_empty() {
            return None;
        }
        trace_ids.push(tid.to_string());
    }
    trace_ids.sort_unstable();
    trace_ids.dedup();
    Some(trace_ids)
}

/// Narrowing is sound only when the lookup found the exact page traces; any extra trace means a
/// mixed-session trace spanned outside the page range and requires the full caller window.
fn summary_scope(
    page: Option<&PageSpanWindow>,
    trace_ids: Option<Vec<String>>,
    window: (i64, i64),
) -> SummaryScope {
    match (page, trace_ids) {
        (Some(page), Some(trace_ids)) if trace_ids.len() == page.trace_count => SummaryScope {
            trace_ids: Some(trace_ids),
            start_time: page.start_time,
            end_time: page.end_time,
        },
        _ => SummaryScope {
            trace_ids: None,
            start_time: window.0,
            end_time: window.1,
        },
    }
}

fn with_partial_warning(mut function_error: String, is_partial: bool) -> String {
    if is_partial {
        let msg = config::meta::search::PARTIAL_ERROR_RESPONSE_MESSAGE;
        if function_error.is_empty() {
            return msg.to_string();
        }
        if !function_error.contains(msg) {
            function_error.push_str("; ");
            function_error.push_str(msg);
        }
    }
    function_error
}

/// Save refuses duplicate agents; for older stored duplicates the first rule wins.
fn harness_by_agent(
    rules: &[config::meta::gen_ai::HarnessPatternRule],
    agents: &HashSet<&str>,
) -> HashMap<String, Vec<config::meta::gen_ai::CompiledHarnessPattern>> {
    let mut harness = HashMap::with_capacity(agents.len());
    for r in rules {
        let agent = r.agent.trim();
        if !agents.contains(agent) {
            continue;
        }
        harness
            .entry(agent.to_string())
            .or_insert_with(|| config::meta::gen_ai::compile_harness_patterns(&r.patterns));
    }
    harness
}

fn normalize_session_hit(hit: &mut json::Value, full: Option<String>, rules: &SessionReadRules) {
    let patterns = hit
        .get("agent_name")
        .and_then(|value| value.as_str())
        .and_then(|agent| rules.harness.get(agent));
    let (first_user_message, hidden, only) = match (full, patterns) {
        (Some(text), Some(patterns)) => {
            let stripped = config::meta::gen_ai::strip_harness(&text, patterns);
            (
                truncate_message(&stripped.text, FIRST_MESSAGE_LEN),
                stripped.hidden,
                stripped.only,
            )
        }
        (full, _) => (full, 0, None),
    };
    let title = match rules.title {
        config::meta::gen_ai::SessionTitleMode::FirstRequest => {
            first_user_message.as_deref().map(session_title)
        }
        config::meta::gen_ai::SessionTitleMode::Off => None,
    };
    let Some(hit) = hit.as_object_mut() else {
        return;
    };

    hit.remove("zo_sql_timestamp");
    hit.remove("gen_ai_input_messages");
    hit.remove("first_input_preview");
    hit.remove("last_event_us");
    hit.remove("session_sort_value");
    hit.insert(
        "first_user_message".to_string(),
        first_user_message.map_or(json::Value::Null, json::Value::String),
    );
    if hidden > 0 {
        hit.insert("harness_hidden".to_string(), json::json!(hidden));
    }
    if let Some(only) = only {
        hit.insert("harness_only".to_string(), json::Value::String(only));
    }
    if let Some(title) = title {
        hit.insert("session_title".to_string(), json::Value::String(title));
    }

    match hit.get_mut("user_ids") {
        Some(json::Value::Array(user_ids)) => {
            user_ids.retain(|value| value.as_str().is_some_and(|value| !value.is_empty()));
            user_ids.sort_by(|left, right| left.as_str().cmp(&right.as_str()));
            user_ids.dedup();
        }
        Some(slot @ json::Value::Null) => *slot = json::Value::Array(Vec::new()),
        _ => {}
    }
}

fn flatten_json_array_field(hit: &mut json::Value, key: &str) {
    let Some(slot) = hit.as_object_mut().and_then(|obj| obj.get_mut(key)) else {
        return;
    };
    match slot {
        json::Value::Array(items) => {
            let mut values: Vec<String> = items
                .iter()
                .filter_map(json::Value::as_str)
                .filter(|entry| !entry.is_empty())
                .filter_map(|entry| match serde_json::from_str::<Vec<String>>(entry) {
                    Ok(values) => Some(values),
                    Err(err) => {
                        log::warn!("Invalid trace summary {key} array: {err}");
                        None
                    }
                })
                .flatten()
                .collect();
            values.sort_unstable();
            values.dedup();
            *items = values.into_iter().map(json::Value::String).collect();
        }
        json::Value::Null => *slot = json::Value::Array(Vec::new()),
        _ => {}
    }
}

fn normalize_rollup_session_hits(
    mut hits: Vec<json::Value>,
    rules: &SessionReadRules,
) -> Vec<json::Value> {
    for hit in &mut hits {
        flatten_json_array_field(hit, "user_ids");
        flatten_json_array_field(hit, "gen_ai_unpriced_models");
        let preview = hit
            .get("first_input_preview")
            .and_then(json::Value::as_str)
            .filter(|value| !value.is_empty())
            .map(str::to_owned);
        normalize_session_hit(hit, preview, rules);
    }
    hits
}

fn normalize_latest_session_hits(
    mut hits: Vec<json::Value>,
    session_ids: &[String],
    rules: &SessionReadRules,
) -> Vec<json::Value> {
    for hit in &mut hits {
        let has_patterns = hit
            .get("agent_name")
            .and_then(|value| value.as_str())
            .is_some_and(|agent| rules.harness.contains_key(agent));
        // Hide harness text before the cut, or a long wrapper pushes the request past it.
        let full = hit.get("gen_ai_input_messages").and_then(|value| {
            extract_first_user_message(
                value,
                if has_patterns {
                    usize::MAX
                } else {
                    FIRST_MESSAGE_LEN
                },
            )
        });
        normalize_session_hit(hit, full, rules);
    }
    let page_order: HashMap<&str, usize> = session_ids
        .iter()
        .enumerate()
        .map(|(index, session_id)| (session_id.as_str(), index))
        .collect();
    // Phase 1 owns pagination and ordering. Distributed phase-2 aggregation
    // does not preserve its input order, so restore the exact selected-ID
    // sequence for every sort field.
    hits.sort_by_key(|hit| {
        hit.get("session_id")
            .and_then(|value| value.as_str())
            .and_then(|session_id| page_order.get(session_id))
            .copied()
            .unwrap_or(usize::MAX)
    });
    hits
}

/// The request's first line, cut at a word near `SESSION_TITLE_LEN` characters.
fn session_title(request: &str) -> String {
    let line = request
        .lines()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("")
        .trim();
    if line.chars().count() <= SESSION_TITLE_LEN {
        return line.to_string();
    }
    let cut: String = line.chars().take(SESSION_TITLE_LEN).collect();
    let cut = cut.rsplit_once(' ').map_or(cut.as_str(), |(head, _)| head);
    format!("{}…", cut.trim_end())
}

fn has_non_blank_user_message(value: &json::Value) -> bool {
    extract_last_user_message(value, FIRST_MESSAGE_LEN).is_some()
}

// Matches SessionDetails' earliest-turn agent choice regardless of GROUP BY hit order.
fn session_harness_agent(hits: &[json::Value]) -> Option<&str> {
    let mut candidates: Vec<(i64, &str, &str, Option<&json::Value>)> = hits
        .iter()
        .filter_map(|hit| {
            let agent = hit
                .get("agent_name")
                .and_then(json::Value::as_str)
                .filter(|name| !name.is_empty())?;
            let start = json::get_int_value(hit.get("trace_start_time").unwrap_or_default());
            let tid = hit
                .get("trace_id")
                .and_then(json::Value::as_str)
                .unwrap_or_default();
            Some((start, tid, agent, hit.get("gen_ai_input_messages")))
        })
        .collect();
    candidates.sort_unstable_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(b.1)));
    candidates
        .iter()
        .find(|(_, _, _, raw)| raw.is_some_and(has_non_blank_user_message))
        .or_else(|| candidates.first())
        .map(|(_, _, agent, _)| *agent)
}

fn harness_only_preview(
    full: &str,
    only: Option<&str>,
    patterns: &[config::meta::gen_ai::CompiledHarnessPattern],
) -> Option<String> {
    if full.chars().count() <= FIRST_MESSAGE_LEN {
        return truncate_message(full, FIRST_MESSAGE_LEN);
    }
    // Preserve a closed tag placeholder so long harness-only turns still match client tag rules.
    only.filter(|tag| *tag != "regex")
        .map(|tag| format!("<{tag}></{tag}>"))
        .filter(|placeholder| {
            placeholder.chars().count() <= FIRST_MESSAGE_LEN
                && config::meta::gen_ai::strip_harness(placeholder, patterns)
                    .only
                    .is_some()
        })
}

fn preview_turn_input_messages(
    value: &json::Value,
    harness_patterns: Option<&[config::meta::gen_ai::CompiledHarnessPattern]>,
) -> Option<json::Value> {
    let text = match harness_patterns.filter(|p| !p.is_empty()) {
        Some(patterns) => {
            // Hide harness text before the cut, or a long wrapper pushes the request past it.
            let full = extract_last_user_message(value, usize::MAX)?;
            let stripped = config::meta::gen_ai::strip_harness(&full, patterns);
            truncate_message(&stripped.text, FIRST_MESSAGE_LEN)
                .or_else(|| harness_only_preview(&full, stripped.only.as_deref(), patterns))?
        }
        None => extract_last_user_message(value, FIRST_MESSAGE_LEN)?,
    };
    Some(json::json!([{ "role": "user", "content": text }]))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use datafusion::{
        arrow::{
            array::{Float64Array, Int64Array, StringArray},
            datatypes::{DataType, Field, Schema},
            record_batch::RecordBatch,
            util::display::array_value_to_string,
        },
        datasource::MemTable,
        prelude::SessionContext,
    };
    use serde_json::json;

    use super::*;

    #[derive(Clone)]
    struct CursorRng(u64);

    impl CursorRng {
        fn new(seed: u64) -> Self {
            Self(seed)
        }

        fn next_u64(&mut self) -> u64 {
            let mut x = self.0;
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            self.0 = x;
            x
        }

        fn usize(&mut self, bound: usize) -> usize {
            (self.next_u64() as usize) % bound
        }
    }

    fn build_latest_session_page_sql(
        stream_name: &str,
        filter: &str,
        search: &LatestSessionSearch,
        sort: &LatestSessionSort,
        validated: &super::super::schema_compat::ValidatedLlmSchema,
    ) -> String {
        build_latest_session_page_sql_with_cursor(
            stream_name,
            filter,
            search,
            sort,
            validated,
            None,
        )
    }

    // The agent's harness text is hidden before the 400-character cut.
    #[test]
    fn session_hits_hide_the_agents_harness_text_and_take_a_title() {
        let wrapper = format!("<system-reminder>{}</system-reminder>", "x".repeat(600));
        let messages = json!([{"role": "user", "content": format!("{wrapper}\nFix the Thread durations in the trace view please")}]);
        let hits = vec![
            json!({"session_id": "a", "agent_name": "omp", "gen_ai_input_messages": messages.clone()}),
            json!({"session_id": "b", "agent_name": "support-bot", "gen_ai_input_messages": messages}),
            json!({"session_id": "c", "agent_name": "omp", "gen_ai_input_messages": [{"role": "user", "content": "<job>nightly</job>"}]}),
        ];
        let mut rules = SessionReadRules {
            title: config::meta::gen_ai::SessionTitleMode::FirstRequest,
            ..Default::default()
        };
        rules.harness.insert(
            "omp".to_string(),
            config::meta::gen_ai::compile_harness_patterns(&[
                "tag system-reminder".to_string(),
                "tag job".to_string(),
            ]),
        );
        let ids = ["a".to_string(), "b".to_string(), "c".to_string()];
        let out = normalize_latest_session_hits(hits, &ids, &rules);
        assert_eq!(
            out[0]["first_user_message"],
            "Fix the Thread durations in the trace view please"
        );
        assert_eq!(out[0]["harness_hidden"], 1);
        assert_eq!(
            out[0]["session_title"],
            "Fix the Thread durations in the trace view please"
        );
        // Another agent's sessions are untouched.
        assert!(out[1].get("harness_hidden").is_none());
        assert!(
            out[1]["first_user_message"]
                .as_str()
                .unwrap()
                .starts_with("<system-reminder>")
        );
        assert_eq!(out[2]["harness_only"], "job");
        assert!(out[2]["first_user_message"].is_null());
    }

    #[test]
    fn session_title_cuts_at_a_word() {
        assert_eq!(session_title("short ask"), "short ask");
        let long = "Rebase the AI observability branch onto origin main and fix every conflict";
        let title = session_title(long);
        assert!(title.ends_with('…'));
        assert!(title.chars().count() <= SESSION_TITLE_LEN + 1);
    }

    #[test]
    fn session_trace_details_sql_aggregates_by_trace_id() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let sql = build_session_trace_details_sql(
            "default",
            &validated,
            true,
            "service_name",
            "\"trace_id\" IN ('trace-1', 'trace-2')",
        );

        assert!(sql.contains("WHERE \"trace_id\" IN ('trace-1', 'trace-2')"));
        assert!(
            sql.contains("sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS error_count")
        );
        assert!(sql.contains("array_agg(DISTINCT user_id)"));
        assert!(!sql.contains("gen_ai_conversation_id"));
    }

    #[test]
    fn session_trace_response_item_maps_full_trace_errors() {
        let item = json!({
            "trace_id": "37a3437cc8127a738e2424193619be49",
            "trace_start_time": 1_000_000_000i64,
            "trace_end_time": 2_000_000_000i64,
            "span_count": 3,
            "error_count": 1,
            "max_duration": 900_000,
            "service_count": 1,
            "root_service_name": "o2-ai",
            "root_operation_name": "gen_ai.chat.completions",
            "first_service_name": "o2-ai",
            "first_operation_name": "fallback-op",
            "user_ids": ["user-b", "user-a", "user-b", ""],
            "gen_ai_usage_details_input": 10,
            "gen_ai_usage_details_output": 20,
            "gen_ai_usage_details_total": 30,
            "gen_ai_usage_cost_details": 0.001,
            "gen_ai_response_models": ["claude-sonnet-4-6"],
            "gen_ai_input_messages": "[]"
        });

        let (_, service_count, hit) =
            build_session_trace_response_item(&item, SessionDetailsMessages::Full, None).unwrap();

        assert_eq!(service_count, 1);
        assert_eq!(hit.spans, [3, 1]);
        assert_eq!(
            hit.user_ids,
            vec!["user-a".to_string(), "user-b".to_string()]
        );
        assert_eq!(hit.service_name[0].service_name, "o2-ai");
        assert_eq!(hit.models, vec!["claude-sonnet-4-6".to_string()]);
    }

    #[test]
    fn session_trace_details_carry_the_first_message_spans_agent() {
        let details = |gen_ai: bool, messages: bool| {
            let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(gen_ai);
            validated.has_input_messages = messages;
            build_session_trace_details_sql(
                "default",
                &validated,
                false,
                "service_name",
                "\"trace_id\" IN ('trace-1')",
            )
        };
        let sql = details(true, true);
        assert!(
            sql.contains(
                "COALESCE(FIRST_VALUE(NULLIF(gen_ai_agent_name, '') ORDER BY start_time ASC) \
                 FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != ''), \
                 FIRST_VALUE(gen_ai_agent_name ORDER BY start_time ASC) \
                 FILTER (WHERE gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != '')) \
                 as agent_name"
            ),
            "{sql}"
        );
        // Without messages there is no harness text to hide, so no agent is read.
        assert!(!details(true, false).contains("gen_ai_agent_name"));
        assert!(!details(false, true).contains("gen_ai_agent_name"));

        let item = |agent: &str| json!({"trace_id": "t", "trace_start_time": 1, "trace_end_time": 2, "agent_name": agent});
        let (_, _, hit) =
            build_session_trace_response_item(&item("omp"), SessionDetailsMessages::Full, None)
                .unwrap();
        assert_eq!(hit.agent_name.as_deref(), Some("omp"));
        let (_, _, hit) =
            build_session_trace_response_item(&item(""), SessionDetailsMessages::Full, None)
                .unwrap();
        assert_eq!(hit.agent_name, None);
    }

    #[test]
    fn gen_ai_session_sql_uses_flattened_user_id_column() {
        // Ingestion flattens the Gen-AI `user.id` attribute to a `user_id`
        // column, so the SQL must never emit the dotted attribute name —
        // DataFusion would read `user.id` as `<table>.<column>`.
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let details_sql = build_session_trace_details_sql(
            "default",
            &validated,
            false,
            "service_name",
            "\"trace_id\" IN ('trace-1')",
        );
        let sessions_sql =
            build_latest_sessions_sql("default", &["session-1".to_string()], &validated, None);

        for sql in [&details_sql, &sessions_sql] {
            assert!(sql.contains("array_agg(DISTINCT user_id)"));
            assert!(sql.contains("user_id IS NOT NULL AND user_id != ''"));
            assert!(!sql.contains("user.id"));
        }
    }

    #[test]
    fn legacy_session_trace_details_sql_uses_legacy_user_id_column() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(false);
        let sql = build_session_trace_details_sql(
            "default",
            &validated,
            false,
            "service_name",
            "\"trace_id\" IN ('trace-1')",
        );

        assert!(sql.contains("array_agg(DISTINCT llm_user_id)"));
        assert!(!sql.contains("array_agg(DISTINCT user_id)"));
    }

    #[test]
    fn shared_trace_ids_from_hits_preserves_exact_ids_and_deduplicates() {
        let hits = vec![
            json!({"trace_id": "abc-123"}),
            json!({"trace_id": "abc-123"}),
            json!({"trace_id": "bad';drop"}),
        ];

        assert_eq!(
            traces::session::trace_ids_from_hits(&hits),
            vec!["abc-123", "bad';drop"]
        );
    }

    #[test]
    fn latest_sessions_sql_pages_then_aggregates_by_session_id() {
        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        validated.has_input_messages = true;
        validated.has_total_tokens = true;
        validated.has_cache_read_input_tokens = true;
        let filter = "gen_ai_conversation_id IN (SELECT gen_ai_conversation_id FROM \"bench_traces\" WHERE gen_ai_conversation_id IS NOT NULL AND gen_ai_conversation_id != '' AND gen_ai_agent_id = 'agent-123' GROUP BY gen_ai_conversation_id)";
        assert!(config::utils::sql::validate_optional_where_fragment(filter).is_ok());
        let page_sql = build_latest_session_page_sql(
            "bench_traces",
            filter,
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &validated,
        );
        let sql = build_latest_sessions_sql(
            "bench_traces",
            &["session-1".to_string(), "session'2".to_string()],
            &validated,
            None,
        );

        // The legacy membership subquery filter is unwrapped to its predicate.
        assert!(!page_sql.contains("IN (SELECT gen_ai_conversation_id"));
        assert!(page_sql.contains("max(trace_last_activity) as session_last_activity"));
        assert!(page_sql.contains("gen_ai_agent_id = 'agent-123'"));
        assert!(page_sql.contains("HAVING max(session_match_0) = 1"));
        assert!(page_sql.contains("ORDER BY session_last_activity DESC, session_id DESC"));
        assert!(!page_sql.contains("min(start_time) as session_start_time"));
        assert!(sql.contains("count(*) as trace_count"));
        assert!(sql.contains("GROUP BY session_id"));
        assert!(sql.contains("WHERE session_id IN ('session-1','session''2') GROUP BY session_id"));
        assert!(sql.contains("sum(gen_ai_usage_input_tokens) as gen_ai_usage_input_tokens"));
        assert!(sql.contains("sum(gen_ai_usage_total_tokens) as gen_ai_usage_total_tokens"));
        assert!(sql.contains("array_agg(DISTINCT user_id)"));
        assert!(sql.contains("FIRST_VALUE(gen_ai_input_messages ORDER BY start_time ASC)"));
        assert!(!sql.contains("array_agg(DISTINCT trace_id)"));
        // Trace ids are never materialized into the query text.
        assert!(!sql.contains("trace_id IN ('"));
    }

    #[test]
    fn latest_session_page_sql_without_filter_has_no_membership_having() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &validated,
        );

        assert!(
            sql.contains(") WHERE session_id IS NOT NULL AND session_id != '' GROUP BY session_id")
        );
        assert!(!sql.contains("HAVING"));
        assert!(sql.contains("ORDER BY session_last_activity DESC, session_id DESC"));
    }

    #[test]
    fn latest_session_page_sql_keeps_unrelated_subqueries_unchanged() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let filter = "gen_ai_conversation_id IN (SELECT other_id FROM other_stream WHERE active = true GROUP BY other_id)";
        assert!(config::utils::sql::validate_optional_where_fragment(filter).is_ok());
        let sql = build_latest_session_page_sql(
            "bench_traces",
            filter,
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &validated,
        );

        assert!(sql.contains(filter));
        let tables = openobserve_core::authz::resolve_sql_tables(&sql).unwrap();
        assert!(tables.iter().any(|t| t.table() == "other_stream"));
    }

    fn sort(field: LatestSessionSortField, order: LatestSessionSortOrder) -> LatestSessionSort {
        LatestSessionSort { field, order }
    }

    #[test]
    fn session_sort_query_defaults_and_validates_allowlisted_values() {
        let mut query = HashMap::new();
        assert_eq!(
            LatestSessionSort::from_query(&query).unwrap(),
            LatestSessionSort::default()
        );

        query.insert("sort_by".to_string(), "TRACE_COUNT".to_string());
        query.insert("sort_order".to_string(), "ASC".to_string());
        assert_eq!(
            LatestSessionSort::from_query(&query).unwrap(),
            sort(
                LatestSessionSortField::TraceCount,
                LatestSessionSortOrder::Asc
            )
        );

        for unsupported in ["start_time", "session_id"] {
            query.insert("sort_by".to_string(), unsupported.to_string());
            assert!(LatestSessionSort::from_query(&query).is_err());
        }

        query.insert("sort_by".to_string(), "drop table".to_string());
        assert!(LatestSessionSort::from_query(&query).is_err());
        query.insert("sort_by".to_string(), "end_time".to_string());
        query.insert("sort_order".to_string(), "sideways".to_string());
        assert!(LatestSessionSort::from_query(&query).is_err());
    }

    #[test]
    fn session_page_sql_preserves_default_order_and_reverses_it_explicitly() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let default_sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &validated,
        );
        assert!(default_sql.contains("ORDER BY session_last_activity DESC, session_id DESC"));
        assert!(!default_sql.contains("session_sort_value"));

        let ascending_sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &sort(LatestSessionSortField::EndTime, LatestSessionSortOrder::Asc),
            &validated,
        );
        assert!(ascending_sql.contains("ORDER BY session_last_activity ASC, session_id ASC"));
        assert!(!ascending_sql.contains("session_sort_value"));
    }

    #[test]
    fn session_page_sql_orders_by_each_summary_value_before_pagination() {
        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        validated.has_total_tokens = true;
        // (field, per-trace value over all the trace's spans, session rollup)
        let cases = [
            (
                LatestSessionSortField::UserId,
                Some("min(NULLIF(user_id, '')) as trace_sort_value"),
                "min(trace_sort_value) as session_sort_value",
            ),
            (
                LatestSessionSortField::TraceCount,
                None,
                "count(trace_id) as session_sort_value",
            ),
            (
                LatestSessionSortField::Duration,
                Some("min(start_time) as trace_sort_value"),
                "THEN max(trace_last_activity) - min(trace_sort_value) ELSE 0 END \
                 as session_sort_value",
            ),
            (
                LatestSessionSortField::TotalTokens,
                Some("COALESCE(sum(gen_ai_usage_total_tokens), 0) as trace_sort_value"),
                "sum(trace_sort_value) as session_sort_value",
            ),
            (
                LatestSessionSortField::Cost,
                Some("COALESCE(sum(gen_ai_usage_cost), 0) as trace_sort_value"),
                "sum(trace_sort_value) as session_sort_value",
            ),
            (
                LatestSessionSortField::Status,
                Some("max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) as trace_sort_value"),
                "max(trace_sort_value) as session_sort_value",
            ),
        ];

        for (field, trace_value, session_value) in cases {
            let sql = build_latest_session_page_sql(
                "bench_traces",
                "",
                &LatestSessionSearch::default(),
                &sort(field, LatestSessionSortOrder::Asc),
                &validated,
            );
            let (per_session, per_trace, tail) = split_per_trace(&sql);
            assert!(per_session.ends_with(session_value), "{field:?}: {sql}");
            match trace_value {
                Some(value) => assert!(per_trace.contains(value), "{field:?}: {sql}"),
                None => assert!(!per_trace.contains("trace_sort_value"), "{field:?}: {sql}"),
            }
            assert_eq!(
                tail,
                "WHERE session_id IS NOT NULL AND session_id != '' \
                 GROUP BY session_id ORDER BY session_sort_value ASC NULLS LAST, \
                 session_last_activity DESC, session_id DESC"
            );
        }
    }

    #[test]
    fn session_page_sort_uses_legacy_usage_columns_and_missing_token_default() {
        let mut legacy = super::super::schema_compat::ValidatedLlmSchema::fallback(false);
        legacy.has_total_tokens = true;
        assert_eq!(
            latest_session_sort_expressions(LatestSessionSortField::UserId, &legacy).0,
            Some("min(NULLIF(llm_user_id, ''))".to_string())
        );
        assert_eq!(
            latest_session_usage_sort_column(LatestSessionSortField::TotalTokens, &legacy),
            Some("llm_usage_tokens_total")
        );
        assert_eq!(
            latest_session_usage_sort_column(LatestSessionSortField::Cost, &legacy),
            Some("llm_usage_cost_total")
        );

        legacy.has_total_tokens = false;
        assert_eq!(
            latest_session_usage_sort_column(LatestSessionSortField::TotalTokens, &legacy),
            None
        );
        let page = build_latest_session_page_sql(
            "legacy_traces",
            "",
            &LatestSessionSearch::default(),
            &sort(
                LatestSessionSortField::TotalTokens,
                LatestSessionSortOrder::Desc,
            ),
            &legacy,
        );
        assert!(page.contains(", 0 as session_sort_value"), "{page}");
    }

    fn split_per_trace(sql: &str) -> (&str, &str, &str) {
        let (per_session, rest) = sql
            .split_once(" FROM (SELECT ")
            .unwrap_or_else(|| panic!("no per-trace subquery: {sql}"));
        let (per_trace, tail) = rest
            .split_once(" GROUP BY trace_id) ")
            .unwrap_or_else(|| panic!("no per-trace grouping: {sql}"));
        (per_session, per_trace, tail)
    }

    #[test]
    fn session_usage_rule_runs_per_trace_and_sums_per_session() {
        // Agent-only traces must sum per trace, not take the session's largest agent span.
        let mut validated = with_operation_name();
        validated.has_input_messages = true;
        validated.has_cost_status = true;
        let sql = build_latest_sessions_sql("bench_traces", &["sA".to_string()], &validated, None);
        let (per_session, per_trace, tail) = split_per_trace(&sql);

        assert!(per_trace.starts_with("max(gen_ai_conversation_id) as session_id, trace_id, "));
        assert_eq!(tail, "WHERE session_id IN ('sA') GROUP BY session_id");
        assert!(
            !per_session.contains("gen_ai_operation_name"),
            "{per_session}"
        );
        for column in [
            "gen_ai_usage_input_tokens",
            "gen_ai_usage_output_tokens",
            "gen_ai_usage_total_tokens",
            "gen_ai_usage_cost",
            "gen_ai_usage_cache_read_input_tokens",
        ] {
            assert!(
                per_trace.contains(&format!("{} as {column}", usage_rule(column, true))),
                "{column}: {per_trace}"
            );
            assert!(
                per_session.contains(&format!("sum({column}) as {column}")),
                "{column}: {per_session}"
            );
        }
        // The other session aggregates roll up from the traces.
        for rollup in [
            "count(*) as trace_count",
            "min(start_time) as start_time",
            "max(end_time) as end_time",
            "sum(error_count) as error_count",
            "sum(gen_ai_unpriced_tokens) as gen_ai_unpriced_tokens",
            "array_distinct(flatten(array_agg(gen_ai_unpriced_models))) as gen_ai_unpriced_models",
            "array_distinct(flatten(array_agg(user_ids))) as user_ids",
            // The agent of the trace the first message came from.
            "FIRST_VALUE(agent_name ORDER BY first_message_time ASC) \
             FILTER (WHERE gen_ai_input_messages IS NOT NULL) as agent_name",
            "FIRST_VALUE(gen_ai_input_messages ORDER BY first_message_time ASC)",
        ] {
            assert!(per_session.contains(rollup), "{rollup}: {per_session}");
        }
        for per_trace_value in [
            "sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) as error_count",
            "array_agg(DISTINCT user_id)",
            "as first_message_time",
            "COALESCE(FIRST_VALUE(NULLIF(gen_ai_agent_name, '') ORDER BY start_time ASC) \
             FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != ''), \
             FIRST_VALUE(gen_ai_agent_name ORDER BY start_time ASC) \
             FILTER (WHERE gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != '')) \
             as agent_name",
        ] {
            assert!(per_trace.contains(per_trace_value), "{per_trace_value}");
        }
        assert!(!sql.contains("max(gen_ai_agent_name)"), "{sql}");
        assert!(!sql.contains("max(agent_name)"), "{sql}");
    }

    #[test]
    fn harness_by_agent_keeps_the_first_rule_for_an_agent() {
        let rule = |agent: &str, pattern: &str| config::meta::gen_ai::HarnessPatternRule {
            agent: agent.to_string(),
            patterns: vec![pattern.to_string()],
        };
        let agents = HashSet::from(["omp", "task"]);
        let harness = harness_by_agent(
            &[
                rule("omp", "tag a"),
                rule("omp", "tag b"),
                rule("task", "tag c"),
                rule("unused", "tag d"),
            ],
            &agents,
        );
        assert_eq!(harness.len(), 2);
        let labels = |agent: &str| -> Vec<String> {
            harness[agent].iter().map(|(_, l)| l.clone()).collect()
        };
        assert_eq!(labels("omp"), ["a"]);
        assert_eq!(labels("task"), ["c"]);
        assert!(!harness.contains_key("unused"));
    }

    #[test]
    fn session_usage_sort_ranks_by_per_trace_usage_and_keeps_membership() {
        // The Tokens/Cost sort must rank by the same per-trace sum the list shows.
        let filter = "gen_ai_agent_id = 'agent-1'";
        let mut validated = gen_ai_with_messages();
        validated.has_total_tokens = true;
        validated.has_operation_name = true;
        for field in [
            LatestSessionSortField::TotalTokens,
            LatestSessionSortField::Cost,
        ] {
            let sql = build_latest_session_page_sql(
                "bench_traces",
                filter,
                &search(Some("refund")),
                &sort(field, LatestSessionSortOrder::Desc),
                &validated,
            );
            let (per_session, per_trace, tail) = split_per_trace(&sql);
            assert_eq!(
                per_session,
                "SELECT session_id, max(trace_last_activity) as session_last_activity, \
                 count(*) as session_trace_count, min(trace_first_ts) as session_first_ts, \
                 max(trace_last_ts) as session_last_ts, \
                 sum(trace_sort_value) as session_sort_value"
            );
            assert!(per_trace.contains(
                "sum(CASE WHEN gen_ai_operation_name = 'invoke_agent' THEN gen_ai_usage"
            ));
            assert!(per_trace.ends_with(" FROM \"bench_traces\""), "{sql}");
            assert!(per_trace.contains(&format!(
                "max(CASE WHEN {filter} THEN 1 ELSE 0 END) as session_match_0"
            )));
            assert!(per_trace.contains("as session_match_1"));
            assert_eq!(
                tail,
                "WHERE session_id IS NOT NULL AND session_id != '' \
                 GROUP BY session_id HAVING max(session_match_0) = 1 AND max(session_match_1) = 1 \
                 ORDER BY session_sort_value DESC NULLS LAST, \
                 session_last_activity DESC, session_id DESC"
            );
        }
    }

    #[test]
    fn session_list_reads_every_span_of_the_sessions_traces() {
        // Session id is often on the agent span only; chat children carry usage and messages.
        let mut validated = gen_ai_with_messages();
        validated.has_total_tokens = true;
        validated.has_operation_name = true;
        let any_session = "WHERE session_id IS NOT NULL AND session_id != '' GROUP BY session_id";
        let page_sorts = [
            LatestSessionSortField::EndTime,
            LatestSessionSortField::UserId,
            LatestSessionSortField::TraceCount,
            LatestSessionSortField::Duration,
            LatestSessionSortField::TotalTokens,
            LatestSessionSortField::Cost,
            LatestSessionSortField::Status,
        ];
        let searches = [
            LatestSessionSearch::default(),
            LatestSessionSearch {
                keyword: Some("kiwiword".to_string()),
                user_id: Some("qa-user".to_string()),
            },
        ];
        let mut queries = vec![(
            build_latest_sessions_sql("bench_traces", &["s1".to_string()], &validated, None),
            "WHERE session_id IN ('s1') GROUP BY session_id",
        )];
        for field in page_sorts {
            for search in &searches {
                queries.push((
                    build_latest_session_page_sql(
                        "bench_traces",
                        "gen_ai_agent_id = 'agent-1'",
                        search,
                        &sort(field, LatestSessionSortOrder::Desc),
                        &validated,
                    ),
                    any_session,
                ));
            }
        }

        for (sql, sessions) in queries {
            let (_, per_trace, tail) = split_per_trace(&sql);
            assert!(
                per_trace.starts_with("max(gen_ai_conversation_id) as session_id, trace_id, "),
                "{sql}"
            );
            assert!(per_trace.ends_with(" FROM \"bench_traces\""), "{sql}");
            assert!(tail.starts_with(sessions), "{sql}");
            assert!(!tail.contains("gen_ai_conversation_id"), "{sql}");
            // Per-trace flags let the keyword and the user sit on different spans.
            if sql.contains("kiwiword") {
                assert!(per_trace.contains("as session_match_1"), "{sql}");
                assert!(per_trace.contains("as session_match_2"), "{sql}");
                assert!(tail.contains("HAVING max(session_match_0) = 1"), "{sql}");
            }
        }
    }

    #[test]
    fn session_trace_page_reports_every_turn_and_pages_newest_first() {
        // `total` is the session's turn count, not the page length.
        let ordering: HashMap<String, i64> = (0..5).map(|n| (format!("t{n}"), n)).collect();
        assert_eq!(
            session_trace_page(ordering.clone(), 0, 2),
            (5, vec!["t4".to_string(), "t3".to_string()])
        );
        assert_eq!(
            session_trace_page(ordering.clone(), 4, 2),
            (5, vec!["t0".to_string()])
        );
        assert_eq!(session_trace_page(ordering, 9, 2), (5, vec![]));
    }

    const LLM_CALL: &str = "(gen_ai_operation_name IS NULL OR gen_ai_operation_name IN \
                            ('chat', 'text_completion', 'generate_content', 'embeddings'))";

    fn with_operation_name() -> super::super::schema_compat::ValidatedLlmSchema {
        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        validated.has_total_tokens = true;
        validated.has_cache_read_input_tokens = true;
        validated.has_operation_name = true;
        validated
    }

    #[test]
    fn usage_rule_falls_back_to_every_agent_span_of_the_trace() {
        assert_eq!(
            usage_rule("gen_ai_usage_cost", true),
            format!(
                "COALESCE(NULLIF(sum(CASE WHEN {LLM_CALL} THEN gen_ai_usage_cost ELSE 0 END), 0), \
                 sum(CASE WHEN gen_ai_operation_name = 'invoke_agent' THEN gen_ai_usage_cost END), 0)"
            )
        );
        // Without the operation name the rule is a plain sum and reads no agent span.
        assert_eq!(
            usage_rule("gen_ai_usage_cost", false),
            "sum(gen_ai_usage_cost)"
        );
    }

    #[test]
    fn session_queries_read_usage_in_one_aggregate_without_a_join() {
        let validated = with_operation_name();
        let details = build_session_trace_details_sql(
            "s",
            &validated,
            true,
            "service_name",
            "trace_id IN ('t1')",
        );
        assert!(
            details.ends_with("FROM \"s\" WHERE trace_id IN ('t1') GROUP BY trace_id"),
            "{details}"
        );
        assert!(
            details.contains("approx_distinct(service_name) AS service_count"),
            "{details}"
        );
        let sessions = build_latest_sessions_sql("s", &["s1".to_string()], &validated, None);
        assert!(
            sessions.contains("FROM \"s\" GROUP BY trace_id)"),
            "{sessions}"
        );
        for field in [
            LatestSessionSortField::TotalTokens,
            LatestSessionSortField::Cost,
        ] {
            let sql = build_latest_session_page_sql(
                "s",
                "",
                &LatestSessionSearch::default(),
                &sort(field, LatestSessionSortOrder::Desc),
                &validated,
            );
            assert!(sql.contains("FROM \"s\" GROUP BY trace_id)"), "{sql}");
        }
        for sql in [&details, &sessions] {
            assert!(!sql.contains(" JOIN "), "{sql}");
        }
    }

    #[test]
    fn session_usage_sums_count_only_llm_call_spans() {
        let validated = with_operation_name();
        let llm_sum = |column: &str| {
            format!(
                "COALESCE(NULLIF(sum(CASE WHEN {LLM_CALL} THEN {column} ELSE 0 END), 0), \
                 sum(CASE WHEN gen_ai_operation_name = 'invoke_agent' THEN {column} END), 0)"
            )
        };
        let details = build_session_trace_details_sql(
            "default",
            &validated,
            false,
            "service_name",
            "trace_id IN ('t1')",
        );
        for (column, alias) in [
            ("gen_ai_usage_input_tokens", "gen_ai_usage_details_input"),
            ("gen_ai_usage_output_tokens", "gen_ai_usage_details_output"),
            ("gen_ai_usage_total_tokens", "gen_ai_usage_details_total"),
            ("gen_ai_usage_cost", "gen_ai_usage_cost_details"),
            (
                "gen_ai_usage_cache_read_input_tokens",
                "gen_ai_usage_cache_read_input_tokens",
            ),
        ] {
            let expected = format!("{} as {alias}", llm_sum(column));
            assert!(details.contains(&expected), "{alias}: {details}");
        }
        assert!(details.contains("0 as gen_ai_usage_cache_creation_input_tokens"));

        let sessions =
            build_latest_sessions_sql("bench_traces", &["session-1".to_string()], &validated, None);
        for column in [
            "gen_ai_usage_input_tokens",
            "gen_ai_usage_output_tokens",
            "gen_ai_usage_total_tokens",
            "gen_ai_usage_cost",
        ] {
            let expected = format!("{} as {column}", llm_sum(column));
            assert!(sessions.contains(&expected), "{column}: {sessions}");
        }

        for (field, column) in [
            (
                LatestSessionSortField::TotalTokens,
                "gen_ai_usage_total_tokens",
            ),
            (LatestSessionSortField::Cost, "gen_ai_usage_cost"),
        ] {
            let page = build_latest_session_page_sql(
                "bench_traces",
                "",
                &LatestSessionSearch::default(),
                &sort(field, LatestSessionSortOrder::Desc),
                &validated,
            );
            let expected = format!("COALESCE({}, 0) as trace_sort_value", llm_sum(column));
            assert!(page.contains(&expected), "{page}");
        }
    }

    #[test]
    fn session_sql_without_operation_name_keeps_plain_sums() {
        let mut validated = with_operation_name();
        validated.has_operation_name = false;
        let sessions =
            build_latest_sessions_sql("bench_traces", &["session-1".to_string()], &validated, None);
        let details = build_session_trace_details_sql(
            "bench_traces",
            &validated,
            false,
            "service_name",
            "trace_id IN ('t1')",
        );
        let page = build_latest_session_page_sql(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &sort(LatestSessionSortField::Cost, LatestSessionSortOrder::Desc),
            &validated,
        );
        for sql in [&sessions, &details, &page] {
            assert!(!sql.contains("gen_ai_operation_name"), "{sql}");
        }
        assert!(sessions.contains("sum(gen_ai_usage_input_tokens) as gen_ai_usage_input_tokens"));
        assert!(sessions.contains("WHERE session_id IN ('session-1')"));
        assert!(details.contains("sum(gen_ai_usage_cost) as gen_ai_usage_cost_details"));
        assert!(page.contains("COALESCE(sum(gen_ai_usage_cost), 0) as trace_sort_value"));
    }

    // ── List search (`keyword`) ─────────────────────────────────────────────

    fn search(keyword: Option<&str>) -> LatestSessionSearch {
        LatestSessionSearch {
            keyword: keyword.map(str::to_string),
            user_id: None,
        }
    }

    fn gen_ai_with_messages() -> super::super::schema_compat::ValidatedLlmSchema {
        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        validated.has_input_messages = true;
        validated.has_output_messages = true;
        validated
    }

    #[test]
    fn page_sql_keywords_user_and_messages_with_or_in_one_having_clause() {
        let sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &search(Some("refund")),
            &LatestSessionSort::default(),
            &gen_ai_with_messages(),
        );

        assert!(sql.contains(
            "max(CASE WHEN (str_match_ignore_case(user_id, 'refund') OR \
             (str_match_ignore_case(gen_ai_input_messages, 'refund') OR \
             str_match_ignore_case(gen_ai_output_messages, 'refund'))) THEN 1 ELSE 0 END) \
             as session_match_0"
        ));
        assert!(sql.contains("GROUP BY session_id HAVING max(session_match_0) = 1 ORDER BY"));
        assert_eq!(sql.matches("HAVING").count(), 1);
        assert!(sql.contains("ORDER BY session_last_activity DESC, session_id DESC"));
    }

    #[test]
    fn page_sql_checks_agent_filter_and_keyword_as_separate_session_conditions() {
        let filter = "gen_ai_agent_id = 'agent-1' OR gen_ai_agent_id = 'agent-2'";
        assert!(config::utils::sql::validate_optional_where_fragment(filter).is_ok());
        let sql = build_latest_session_page_sql(
            "bench_traces",
            filter,
            &search(Some("refund")),
            &LatestSessionSort::default(),
            &gen_ai_with_messages(),
        );

        assert!(sql.contains(
            "max(CASE WHEN gen_ai_agent_id = 'agent-1' OR gen_ai_agent_id = 'agent-2' \
             THEN 1 ELSE 0 END) as session_match_0, \
             max(CASE WHEN (str_match_ignore_case(user_id, 'refund') OR \
             (str_match_ignore_case(gen_ai_input_messages, 'refund') OR \
             str_match_ignore_case(gen_ai_output_messages, 'refund'))) THEN 1 ELSE 0 END) \
             as session_match_1"
        ));
        assert!(sql.contains("HAVING max(session_match_0) = 1 AND max(session_match_1) = 1"));
        assert_eq!(sql.matches("HAVING").count(), 1);
    }

    #[test]
    fn page_sql_keyword_unwraps_the_legacy_membership_subquery_filter() {
        let filter = "gen_ai_conversation_id IN (SELECT gen_ai_conversation_id FROM \"bench_traces\" WHERE gen_ai_conversation_id IS NOT NULL AND gen_ai_conversation_id != '' AND gen_ai_agent_id = 'agent-123' GROUP BY gen_ai_conversation_id)";
        let sql = build_latest_session_page_sql(
            "bench_traces",
            filter,
            &search(Some("luis")),
            &LatestSessionSort::default(),
            &gen_ai_with_messages(),
        );

        assert!(!sql.contains("IN (SELECT gen_ai_conversation_id"));
        assert!(sql.contains("gen_ai_agent_id = 'agent-123'"));
        assert!(sql.contains(
            "THEN 1 ELSE 0 END) as session_match_0, \
             max(CASE WHEN (str_match_ignore_case(user_id, 'luis') OR"
        ));
    }

    #[test]
    fn page_sql_keyword_uses_legacy_columns_on_a_legacy_stream() {
        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(false);
        validated.has_input_messages = true;
        validated.has_output_messages = true;
        let sql = build_latest_session_page_sql(
            "legacy_traces",
            "",
            &search(Some("refund")),
            &LatestSessionSort::default(),
            &validated,
        );

        assert!(sql.contains("str_match_ignore_case(llm_user_id, 'refund')"));
        assert!(sql.contains(
            "(str_match_ignore_case(llm_input, 'refund') OR \
             str_match_ignore_case(llm_output, 'refund'))"
        ));
        assert!(sql.contains("max(llm_session_id) as session_id"));
    }

    #[test]
    fn search_predicate_escapes_only_the_single_quote() {
        // A quote must not close the literal; nothing else is special for
        // str_match_ignore_case (no LIKE wildcards, no backslash escapes).
        assert_eq!(
            session_search_predicate("user_id", "o'brien"),
            "str_match_ignore_case(user_id, 'o''brien')"
        );
        assert_eq!(
            session_search_predicate("user_id", "a'; DROP TABLE x; --"),
            "str_match_ignore_case(user_id, 'a''; DROP TABLE x; --')"
        );
        assert_eq!(
            session_search_predicate("gen_ai_input_messages", "100% off_the\\path"),
            "str_match_ignore_case(gen_ai_input_messages, '100% off_the\\path')"
        );
    }

    #[test]
    fn page_sql_keyword_uses_only_available_message_columns() {
        let mut input_only = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        input_only.has_input_messages = true;
        let input_sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &search(Some("refund")),
            &LatestSessionSort::default(),
            &input_only,
        );
        assert!(input_sql.contains("str_match_ignore_case(user_id, 'refund') OR"));
        assert!(input_sql.contains("str_match_ignore_case(gen_ai_input_messages, 'refund')"));
        assert!(!input_sql.contains("gen_ai_output_messages"));

        let user_only = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let user_sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &search(Some("refund")),
            &LatestSessionSort::default(),
            &user_only,
        );
        assert!(user_sql.contains(
            "max(CASE WHEN (str_match_ignore_case(user_id, 'refund')) \
             THEN 1 ELSE 0 END) as session_match_0"
        ));
        assert!(!user_sql.contains("gen_ai_input_messages"));
        assert!(!user_sql.contains("gen_ai_output_messages"));
    }

    #[test]
    fn page_sql_user_id_matches_the_user_exactly() {
        let filter = "gen_ai_agent_id = 'agent-1' OR gen_ai_agent_id = 'agent-2'";
        let user = LatestSessionSearch {
            keyword: None,
            user_id: Some("o'brien".to_string()),
        };
        let sql = build_latest_session_page_sql(
            "bench_traces",
            filter,
            &user,
            &LatestSessionSort::default(),
            &gen_ai_with_messages(),
        );
        assert!(sql.contains(
            "max(CASE WHEN gen_ai_agent_id = 'agent-1' OR gen_ai_agent_id = 'agent-2' \
             THEN 1 ELSE 0 END) as session_match_0, \
             max(CASE WHEN user_id = 'o''brien' THEN 1 ELSE 0 END) as session_match_1"
        ));
        assert!(sql.contains("HAVING max(session_match_0) = 1 AND max(session_match_1) = 1"));
        assert!(!sql.contains("str_match_ignore_case"));

        let both = LatestSessionSearch {
            keyword: Some("refund".to_string()),
            user_id: Some("qa-u1".to_string()),
        };
        let sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &both,
            &LatestSessionSort::default(),
            &gen_ai_with_messages(),
        );
        // User and messages may sit on different spans, so each is its own session-level condition.
        assert!(sql.contains(
            "OR str_match_ignore_case(gen_ai_output_messages, 'refund'))) THEN 1 ELSE 0 END) \
             as session_match_0, \
             max(CASE WHEN user_id = 'qa-u1' THEN 1 ELSE 0 END) as session_match_1"
        ));
        assert!(!sql.contains("AND user_id = 'qa-u1'"));
    }

    #[test]
    fn user_id_is_read_from_the_query_and_empty_means_absent() {
        let mut query: HashMap<String, String> = HashMap::new();
        query.insert("user_id".into(), "  qa-u1 ".into());
        assert_eq!(
            LatestSessionSearch::from_query(&query).user_id.as_deref(),
            Some("qa-u1")
        );
        query.insert("user_id".into(), "  ".into());
        assert_eq!(
            LatestSessionSearch::from_query(&query),
            LatestSessionSearch::default()
        );
    }

    #[test]
    fn keyword_is_trimmed_capped_and_empty_means_absent() {
        let mut query: HashMap<String, String> = HashMap::new();
        assert_eq!(
            LatestSessionSearch::from_query(&query),
            LatestSessionSearch::default()
        );

        query.insert("keyword".into(), "  refund  ".into());
        assert_eq!(
            LatestSessionSearch::from_query(&query),
            search(Some("refund"))
        );

        query.insert("keyword".into(), "é".repeat(300));
        let parsed = LatestSessionSearch::from_query(&query);
        assert_eq!(
            parsed.keyword.as_deref().map(|s| s.chars().count()),
            Some(256)
        );

        query.insert("keyword".into(), "   ".into());
        assert_eq!(
            LatestSessionSearch::from_query(&query),
            LatestSessionSearch::default()
        );
    }

    #[test]
    fn page_sql_keeps_conditions_out_of_subqueries() {
        // A subquery inside `max(CASE ...)` is an unsupported `InSubquery` expression.
        let sql = build_latest_session_page_sql(
            "bench_traces",
            "gen_ai_agent_id = 'agent-1'",
            &search(Some("100% refund")),
            &LatestSessionSort::default(),
            &gen_ai_with_messages(),
        );

        assert!(!sql.contains("IN (SELECT"), "{sql}");
        assert!(sql.contains("str_match_ignore_case(user_id, '100% refund')"));
    }

    #[test]
    fn latest_sessions_sql_keeps_legacy_aliases_and_optional_defaults() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(false);
        let sql = build_latest_sessions_sql(
            "legacy_traces",
            &["session-1".to_string()],
            &validated,
            None,
        );

        assert!(sql.contains("max(llm_session_id) as session_id"));
        assert!(sql.contains("sum(llm_usage_tokens_input) as gen_ai_usage_input_tokens"));
        assert!(sql.contains("sum(llm_usage_cost_total) as gen_ai_usage_cost"));
        assert!(sql.contains("0 as gen_ai_usage_total_tokens"));
        assert!(sql.contains("0 as gen_ai_usage_cache_read_input_tokens"));
        assert!(sql.contains("'' as gen_ai_input_messages"));
    }

    #[test]
    fn normalize_latest_sessions_removes_internal_fields_and_stabilizes_users() {
        let hits = vec![
            json!({
                "session_id": "session-1",
                "start_time": 100,
                "end_time": 300,
                "zo_sql_timestamp": 300,
                "gen_ai_input_messages": [
                    {"role": "assistant", "content": "hi"},
                    {"role": "user", "content": "show me the weather"}
                ],
                "user_ids": ["zeta", "alpha", "zeta", ""]
            }),
            json!({
                "session_id": "session-2",
                "start_time": 200,
                "end_time": 250,
                "zo_sql_timestamp": 200,
                "gen_ai_input_messages": [],
                "user_ids": []
            }),
        ];

        let normalized = normalize_latest_session_hits(
            hits,
            &["session-2".to_string(), "session-1".to_string()],
            &SessionReadRules::default(),
        );
        assert_eq!(normalized[0]["session_id"], "session-2");
        assert_eq!(normalized[1]["first_user_message"], "show me the weather");
        assert_eq!(normalized[1]["user_ids"], json!(["alpha", "zeta"]));
        assert_eq!(normalized[1]["session_id"], "session-1");
        assert!(normalized[0].get("zo_sql_timestamp").is_none());
        assert!(normalized[0].get("gen_ai_input_messages").is_none());
    }

    #[test]
    fn test_extract_first_user_message_basic() {
        let messages = json::json!([
            {"role": "system", "content": "You are helpful"},
            {"role": "user", "content": "Hello, how are you doing today?"},
            {"role": "assistant", "content": "I'm fine, thanks!"}
        ]);
        let result = extract_first_user_message(&messages, 30);
        assert_eq!(result, Some("Hello, how are you doing today".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_trim_to_length() {
        let messages = json::json!([
            {"role": "user", "content": "short"}
        ]);
        let result = extract_first_user_message(&messages, 30);
        assert_eq!(result, Some("short".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_empty() {
        assert_eq!(extract_first_user_message(&json::json!([]), 30), None);
        assert_eq!(
            extract_first_user_message(&json::json!([{"role": "assistant", "content": "hi"}]), 30),
            None
        );
    }

    #[test]
    fn test_extract_first_user_message_case_insensitive_role() {
        let messages = json::json!([
            {"role": "User", "content": "Hello"}
        ]);
        let result = extract_first_user_message(&messages, 30);
        assert_eq!(result, Some("Hello".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_plain_string_any_value() {
        let result = extract_first_user_message(&json::json!("plain input"), 30);
        assert_eq!(result, Some("plain input".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_scalar_any_values() {
        assert_eq!(
            extract_first_user_message(&json::json!(42), 30),
            Some("42".to_string())
        );
        assert_eq!(
            extract_first_user_message(&json::json!(false), 30),
            Some("false".to_string())
        );
    }

    #[test]
    fn test_extract_first_user_message_from_json_encoded_scalar() {
        let result = extract_first_user_message(&json::json!("\"encoded input\""), 30);
        assert_eq!(result, Some("encoded input".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_json_encoded_messages() {
        let input = json::json!(r#"[{"role":"user","content":"encoded message"}]"#);
        let result = extract_first_user_message(&input, 30);
        assert_eq!(result, Some("encoded message".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_otel_parts() {
        let messages = json::json!([
            {
                "role": "user",
                "parts": [
                    {"type": "text", "content": "Weather in Paris?"}
                ]
            }
        ]);
        let result = extract_first_user_message(&messages, 30);
        assert_eq!(result, Some("Weather in Paris?".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_unstructured_object_any_value() {
        let input = json::json!({"prompt": "hello"});
        let result = extract_first_user_message(&input, 30);
        assert_eq!(result, Some("{\"prompt\":\"hello\"}".to_string()));
    }

    #[test]
    fn session_sql_quotes_a_stream_name_that_contains_a_quote() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let page = build_latest_session_page_sql(
            "bench\"traces",
            "",
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &validated,
        );
        let summary = build_latest_sessions_sql(
            "bench\"traces",
            &["session-1".to_string()],
            &validated,
            None,
        );
        let lookup = build_page_trace_ids_sql(
            "bench\"traces",
            &["gen_ai_conversation_id".into()],
            &["session-1".to_string()],
        );
        let details = build_session_trace_details_sql(
            "bench\"traces",
            &validated,
            false,
            "service_name",
            "\"trace_id\" IN ('trace-1')",
        );
        let services = build_session_service_breakdown_sql(
            "bench\"traces",
            "service_name",
            "",
            "\"trace_id\" IN ('trace-1')",
        );
        for sql in [&page, &lookup, &summary, &details, &services] {
            assert!(sql.contains("FROM \"bench\"\"traces\""), "{sql}");
            assert!(!sql.contains("FROM \"bench\"traces\""), "{sql}");
        }
    }

    #[test]
    fn latest_session_page_sql_returns_scalar_trace_count_and_timestamp_range() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &validated,
        );
        let (outer, per_trace, _) = split_per_trace(&sql);
        assert!(!outer.contains("array_agg"), "{sql}");
        assert!(outer.contains("count(*) as session_trace_count"), "{sql}");
        assert!(
            outer.contains("min(trace_first_ts) as session_first_ts"),
            "{sql}"
        );
        assert!(
            outer.contains("max(trace_last_ts) as session_last_ts"),
            "{sql}"
        );
        assert!(
            per_trace.contains("min(_timestamp) as trace_first_ts"),
            "{sql}"
        );
        assert!(
            per_trace.contains("max(_timestamp) as trace_last_ts"),
            "{sql}"
        );
    }

    #[test]
    fn page_trace_ids_sql_quotes_stream_column_and_session_ids() {
        let sql = build_page_trace_ids_sql(
            "bench_traces",
            &["gen_ai_conversation_id".into()],
            &["s1".to_string(), "s'2".to_string()],
        );
        assert_eq!(
            sql,
            "SELECT DISTINCT trace_id FROM \"bench_traces\" \
             WHERE \"gen_ai_conversation_id\" IN ('s1', 's''2')"
        );
    }

    #[test]
    fn latest_sessions_sql_filters_spans_to_the_page_traces_before_grouping() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let trace_ids = ["t1".to_string(), "t'2".to_string()];
        let sql = build_latest_sessions_sql(
            "bench_traces",
            &["s1".to_string()],
            &validated,
            Some(&trace_ids),
        );
        let (_, per_trace, tail) = split_per_trace(&sql);
        assert!(
            per_trace.ends_with(" FROM \"bench_traces\" WHERE \"trace_id\" IN ('t1', 't''2')"),
            "{sql}"
        );
        assert!(
            tail.starts_with("WHERE session_id IN ('s1') GROUP BY session_id"),
            "{sql}"
        );
    }

    #[test]
    fn page_span_window_bounds_range_and_rejects_malformed_or_empty_windows() {
        let hits = [
            json!({"session_id": "a", "session_trace_count": 2, "session_first_ts": 150, "session_last_ts": 400}),
            json!({"session_id": "b", "session_trace_count": 3, "session_first_ts": 300, "session_last_ts": 999}),
        ];
        assert_eq!(
            page_span_window(&hits, (100, 900)),
            Some(PageSpanWindow {
                start_time: 150,
                end_time: 900,
                trace_count: 5,
            })
        );
        assert_eq!(
            page_span_window(&hits[..1], (100, 900)),
            Some(PageSpanWindow {
                start_time: 150,
                end_time: 401,
                trace_count: 2,
            })
        );

        let bad_cases = [
            (vec![], (0, 10)),
            (
                vec![
                    json!({"session_trace_count": 0, "session_first_ts": 1, "session_last_ts": 2}),
                    json!({"session_trace_count": 1, "session_first_ts": 1, "session_last_ts": 2}),
                ],
                (0, 10),
            ),
            (
                vec![
                    json!({"session_trace_count": 1, "session_first_ts": 5, "session_last_ts": 4}),
                ],
                (0, 10),
            ),
            (
                vec![json!({"session_trace_count": 1, "session_last_ts": 4})],
                (0, 10),
            ),
            (
                vec![
                    json!({"session_trace_count": 1, "session_first_ts": 20, "session_last_ts": 30}),
                ],
                (0, 10),
            ),
            (
                vec![
                    json!({"session_trace_count": 1, "session_first_ts": 1, "session_last_ts": 2}),
                ],
                (10, 10),
            ),
        ];
        for (rows, window) in bad_cases {
            assert_eq!(page_span_window(&rows, window), None, "{rows:?}");
        }
    }

    #[test]
    fn extract_page_trace_ids_dedups_and_rejects_partial_overflow_or_malformed() {
        let resp = config::meta::search::Response {
            hits: vec![
                json!({"trace_id": "t2"}),
                json!({"trace_id": "t1"}),
                json!({"trace_id": "t1"}),
            ],
            ..Default::default()
        };
        assert_eq!(
            extract_page_trace_ids(&resp),
            Some(vec!["t1".to_string(), "t2".to_string()])
        );

        let partial = config::meta::search::Response {
            is_partial: true,
            ..resp
        };
        assert_eq!(extract_page_trace_ids(&partial), None);

        let mut empty = config::meta::search::Response::default();
        assert_eq!(extract_page_trace_ids(&empty), None);

        empty.hits = vec![json!({"trace_id": ""})];
        assert_eq!(extract_page_trace_ids(&empty), None);

        empty.hits = vec![json!({"trace_id": "t1"}), json!({"trace_id": null})];
        assert_eq!(extract_page_trace_ids(&empty), None);

        empty.hits = (0..=SUMMARY_TRACE_ID_LIMIT)
            .map(|i| json!({"trace_id": format!("t{i}")}))
            .collect();
        assert_eq!(extract_page_trace_ids(&empty), None);
    }

    #[test]
    fn summary_scope_and_partial_warning_preserve_fallback_semantics() {
        let page = PageSpanWindow {
            start_time: 150,
            end_time: 401,
            trace_count: 1,
        };
        assert_eq!(
            summary_scope(Some(&page), Some(vec!["t0".to_string()]), (100, 900)),
            SummaryScope {
                trace_ids: Some(vec!["t0".to_string()]),
                start_time: 150,
                end_time: 401,
            }
        );
        // A trace carrying session A inside the page range and B outside produces an extra id.
        assert_eq!(
            summary_scope(
                Some(&page),
                Some(vec!["t0".to_string(), "t1".to_string()]),
                (100, 900),
            ),
            SummaryScope {
                trace_ids: None,
                start_time: 100,
                end_time: 900,
            }
        );
        assert_eq!(
            summary_scope(Some(&page), None, (100, 900)),
            SummaryScope {
                trace_ids: None,
                start_time: 100,
                end_time: 900,
            }
        );
        assert_eq!(
            summary_scope(None, Some(vec!["t0".to_string()]), (100, 900)),
            SummaryScope {
                trace_ids: None,
                start_time: 100,
                end_time: 900,
            }
        );

        let partial_msg = config::meta::search::PARTIAL_ERROR_RESPONSE_MESSAGE;
        assert_eq!(with_partial_warning(String::new(), false), "");
        assert_eq!(with_partial_warning(String::new(), true), partial_msg);
        assert_eq!(
            with_partial_warning("clamped".to_string(), true),
            format!("clamped; {partial_msg}")
        );
    }

    #[test]
    fn session_details_messages_parses_preview_query_param() {
        let mut query = HashMap::new();
        assert_eq!(
            SessionDetailsMessages::from_query(&query),
            SessionDetailsMessages::Full
        );
        for (value, expected) in [
            ("true", SessionDetailsMessages::Preview),
            ("TRUE", SessionDetailsMessages::Preview),
            ("1", SessionDetailsMessages::Preview),
            ("false", SessionDetailsMessages::Full),
            ("0", SessionDetailsMessages::Full),
            ("yes", SessionDetailsMessages::Full),
        ] {
            query.insert("preview".to_string(), value.to_string());
            assert_eq!(
                SessionDetailsMessages::from_query(&query),
                expected,
                "{value}"
            );
        }
    }

    #[test]
    fn session_trace_response_item_preview_extracts_last_user_message_and_truncates_utf8() {
        let long_question = format!("café 🚀 {}", "é".repeat(500));
        let raw_messages = serde_json::to_string(&json!([
            {"role": "system", "content": "s".repeat(1000)},
            {"role": "user", "content": "turn 1 question"},
            {"role": "assistant", "content": "turn 1 answer"},
            {"role": "user", "content": long_question},
            {"role": "user", "content": "   "},
            {"role": "assistant", "content": "working on it"}
        ]))
        .unwrap();
        let base_item = |messages: serde_json::Value| {
            json!({
                "trace_id": "t-preview",
                "trace_start_time": 100,
                "trace_end_time": 200,
                "gen_ai_input_messages": messages
            })
        };

        let (_, _, full_hit) = build_session_trace_response_item(
            &base_item(json!(raw_messages)),
            SessionDetailsMessages::Full,
            None,
        )
        .unwrap();
        assert_eq!(full_hit.gen_ai_input_messages, Some(json!(raw_messages)));

        let (_, _, preview_hit) = build_session_trace_response_item(
            &base_item(json!(raw_messages)),
            SessionDetailsMessages::Preview,
            None,
        )
        .unwrap();
        let expected_preview: String = long_question.chars().take(FIRST_MESSAGE_LEN).collect();
        assert_eq!(
            preview_hit.gen_ai_input_messages,
            Some(json!([{"role": "user", "content": expected_preview}]))
        );

        let envelope = json!({
            "messages": [
                {"role": "user", "content": "first"},
                {"role": "human", "parts": [{"type": "text", "content": "second ask"}]}
            ]
        });
        let (_, _, env_hit) = build_session_trace_response_item(
            &base_item(envelope),
            SessionDetailsMessages::Preview,
            None,
        )
        .unwrap();
        assert_eq!(
            env_hit.gen_ai_input_messages,
            Some(json!([{"role": "user", "content": "second ask"}]))
        );

        let malformed = format!("[{{\"role\":\"user\",\"content\":\"{}", "🚀".repeat(500));
        let (_, _, malformed_hit) = build_session_trace_response_item(
            &base_item(json!(malformed)),
            SessionDetailsMessages::Preview,
            None,
        )
        .unwrap();
        let expected_malformed: String = malformed.chars().take(FIRST_MESSAGE_LEN).collect();
        assert_eq!(
            malformed_hit.gen_ai_input_messages,
            Some(json!([{"role": "user", "content": expected_malformed}]))
        );

        let (_, _, json_prompt_hit) = build_session_trace_response_item(
            &base_item(json!([{"role": "user", "content": "[]"}])),
            SessionDetailsMessages::Preview,
            None,
        )
        .unwrap();
        assert_eq!(
            json_prompt_hit.gen_ai_input_messages,
            Some(json!([{"role": "user", "content": "[]"}]))
        );

        for empty in [
            json!("[]"),
            json!(""),
            json!(null),
            json!([{"role": "assistant", "content": "only reply"}]),
        ] {
            let (_, _, empty_hit) = build_session_trace_response_item(
                &base_item(empty),
                SessionDetailsMessages::Preview,
                None,
            )
            .unwrap();
            assert_eq!(empty_hit.gen_ai_input_messages, None);
        }
    }

    #[test]
    fn session_trace_response_item_preview_handles_wrapped_batches_and_part_aliases() {
        let preview = |messages: serde_json::Value| {
            let item = json!({
                "trace_id": "t-alias",
                "trace_start_time": 100,
                "trace_end_time": 200,
                "gen_ai_input_messages": messages
            });
            build_session_trace_response_item(&item, SessionDetailsMessages::Preview, None)
                .unwrap()
                .2
                .gen_ai_input_messages
        };

        assert_eq!(
            preview(json!([{"message": {"role": "system", "content": "secret policy"}}])),
            None
        );
        assert_eq!(
            preview(json!({"message": {"role": "system", "content": "secret policy"}})),
            None
        );
        assert_eq!(
            preview(json!({"role": "assistant", "contents": [{"type": "text", "text": "reply"}]})),
            None
        );
        assert_eq!(preview(json!({"role": "user"})), None);
        assert_eq!(
            preview(json!({"message": {"content": "wrapped plain"}})),
            Some(json!([{"role": "user", "content": "wrapped plain"}]))
        );

        assert_eq!(
            preview(json!([
                {"message": {"role": "system", "content": "sys"}},
                {"message": {"role": "user", "content": "first wrapped"}},
                {"message": {"role": "assistant", "content": "ans"}},
                {"message": {"role": "user", "content": "last wrapped"}}
            ])),
            Some(json!([{"role": "user", "content": "last wrapped"}]))
        );

        assert_eq!(
            preview(json!([
                [{"role": "system", "content": "sys"}, {"role": "user", "content": "batch 1"}],
                [{"role": "user", "content": "batch 2"}, {"role": "assistant", "content": "done"}]
            ])),
            Some(json!([{"role": "user", "content": "batch 2"}]))
        );

        assert_eq!(
            preview(json!([
                {"role": "user", "content": "earlier plain ask"},
                {"role": "assistant", "content": "reply"},
                {"role": "user", "content": [{"type": "input_text", "text": "latest responses ask"}]}
            ])),
            Some(json!([{"role": "user", "content": "latest responses ask"}]))
        );

        assert_eq!(
            preview(json!([
                {"role": "user", "blocks": [{"type": "text", "text": "llama block ask"}]}
            ])),
            Some(json!([{"role": "user", "content": "llama block ask"}]))
        );

        assert_eq!(
            preview(json!([
                {
                    "role": "user",
                    "contents": [
                        {"message_content": {"type": "text", "text": "openinference ask"}}
                    ]
                }
            ])),
            Some(json!([{"role": "user", "content": "openinference ask"}]))
        );

        assert_eq!(
            preview(json!([
                {
                    "role": "user",
                    "content": null,
                    "blocks": [{"type": "text", "content": null, "text": "nullish block ask"}]
                }
            ])),
            Some(json!([{"role": "user", "content": "nullish block ask"}]))
        );

        assert_eq!(
            preview(json!([
                {
                    "lc": 1,
                    "type": "constructor",
                    "id": ["langchain_core", "messages", "system", "SystemMessage"],
                    "kwargs": {"content": "secret policy"}
                }
            ])),
            None
        );
        assert_eq!(
            preview(json!([
                [
                    {
                        "lc": 1,
                        "type": "constructor",
                        "id": ["langchain_core", "messages", "system", "SystemMessage"],
                        "kwargs": {"content": "secret"}
                    },
                    {
                        "lc": 1,
                        "type": "constructor",
                        "id": ["langchain_core", "messages", "human", "HumanMessage"],
                        "kwargs": {"content": "lc ask 1"}
                    }
                ],
                [
                    {
                        "lc": 1,
                        "type": "constructor",
                        "id": ["langchain_core", "messages", "human", "HumanMessageChunk"],
                        "kwargs": {"content": "lc ask 2"}
                    }
                ]
            ])),
            Some(json!([{"role": "user", "content": "lc ask 2"}]))
        );

        assert_eq!(
            preview(json!([
                [
                    {"type": "system", "data": {"content": "secret"}},
                    {"type": "human", "data": {"content": "dict ask 1"}}
                ],
                [
                    {"type": "human", "data": {"content": null, "text": "dict ask 2"}},
                    {"type": "ai", "data": {"content": "dict reply"}}
                ]
            ])),
            Some(json!([{"role": "user", "content": "dict ask 2"}]))
        );
        assert_eq!(
            preview(json!([{"type": "system", "data": {"content": "secret"}}])),
            None
        );

        assert_eq!(
            preview(json!([{"content": "first"}, {"content": "second"}])),
            Some(json!([{"role": "user", "content": "second"}]))
        );
        assert_eq!(
            extract_first_user_message(&json!([{"content": "first"}, {"content": "second"}]), 400),
            Some("first".to_string())
        );
        assert_eq!(
            preview(json!([
                {"type": "function_call", "name": "lookup", "arguments": "{}"},
                {"type": "function_call_output", "call_id": "c1", "output": "42"}
            ])),
            None
        );
        assert_eq!(
            preview(json!([
                {"type": "tool_call", "name": "ls"},
                {"type": "tool_result", "content": "Cargo.toml"}
            ])),
            None
        );
        assert_eq!(
            preview(json!([
                {"content": "user ask"},
                {"type": "function_call_output", "call_id": "c1", "output": "42"}
            ])),
            Some(json!([{"role": "user", "content": "user ask"}]))
        );
        assert_eq!(
            preview(json!([{"type": "tool_result", "message": {"content": "42"}}])),
            None
        );
        assert_eq!(
            preview(json!([{"message": {"type": "tool_result", "content": "42"}}])),
            None
        );
        assert_eq!(
            preview(json!(["ask", "   "])),
            Some(json!([{"role": "user", "content": "ask"}]))
        );
        let padded = format!("{}Hello", " ".repeat(399));
        assert_eq!(
            preview(json!([{"role": "user", "content": padded}])),
            Some(json!([{"role": "user", "content": "Hello"}]))
        );

        let mut deep = json!("leaf");
        for _ in 0..=traces::session::MAX_JSON_DEPTH {
            deep = json!({"messages": deep});
        }
        assert_eq!(preview(deep), None);

        let mut deep_arr = json!({"prompt": "nested"});
        for _ in 0..=traces::session::MAX_JSON_DEPTH {
            deep_arr = json!([deep_arr]);
        }
        assert_eq!(preview(deep_arr), None);
    }

    #[test]
    fn session_trace_response_item_preview_strips_harness_before_truncation() {
        let long_tag = "t".repeat(210);
        let patterns = config::meta::gen_ai::compile_harness_patterns(&[
            "tag system-reminder".to_string(),
            "tag job".to_string(),
            format!("tag {long_tag}"),
            r"regex \[INTERNAL\].*".to_string(),
        ]);
        let wrapper = format!("<system-reminder>{}</system-reminder>", "x".repeat(600));
        let item = |messages: serde_json::Value| {
            json!({
                "trace_id": "t-harness",
                "trace_start_time": 100,
                "trace_end_time": 200,
                "agent_name": "omp",
                "gen_ai_input_messages": messages
            })
        };

        let (_, _, hit) = build_session_trace_response_item(
            &item(json!([
                {"role": "user", "content": "older turn"},
                {"role": "user", "content": format!("{wrapper}\nFix the durations please")}
            ])),
            SessionDetailsMessages::Preview,
            Some(&patterns),
        )
        .unwrap();
        assert_eq!(
            hit.gen_ai_input_messages,
            Some(json!([{"role": "user", "content": "Fix the durations please"}]))
        );

        let (_, _, only_harness) = build_session_trace_response_item(
            &item(json!([{"role": "user", "content": "<job>nightly</job>"}])),
            SessionDetailsMessages::Preview,
            Some(&patterns),
        )
        .unwrap();
        assert_eq!(
            only_harness.gen_ai_input_messages,
            Some(json!([{"role": "user", "content": "<job>nightly</job>"}]))
        );

        let (_, _, long_only_harness) = build_session_trace_response_item(
            &item(json!([{"role": "user", "content": wrapper}])),
            SessionDetailsMessages::Preview,
            Some(&patterns),
        )
        .unwrap();
        assert_eq!(
            long_only_harness.gen_ai_input_messages,
            Some(json!([{"role": "user", "content": "<system-reminder></system-reminder>"}]))
        );
        let stripped = config::meta::gen_ai::strip_harness(
            long_only_harness.gen_ai_input_messages.unwrap()[0]["content"]
                .as_str()
                .unwrap(),
            &patterns,
        );
        assert_eq!(stripped.only.as_deref(), Some("system-reminder"));

        let long_regex = format!("[INTERNAL] {}", "z".repeat(600));
        let (_, _, long_regex_only) = build_session_trace_response_item(
            &item(json!([{"role": "user", "content": long_regex}])),
            SessionDetailsMessages::Preview,
            Some(&patterns),
        )
        .unwrap();
        assert_eq!(long_regex_only.gen_ai_input_messages, None);

        let oversized_tag_msg = format!("<{long_tag}>x</{long_tag}>");
        let (_, _, oversized_tag_only) = build_session_trace_response_item(
            &item(json!([{"role": "user", "content": oversized_tag_msg}])),
            SessionDetailsMessages::Preview,
            Some(&patterns),
        )
        .unwrap();
        assert_eq!(oversized_tag_only.gen_ai_input_messages, None);

        let unordered_hits = vec![
            json!({"trace_id": "t3", "trace_start_time": 300, "agent_name": "subagent", "gen_ai_input_messages": "[{\"role\":\"user\",\"content\":\"later\"}]"}),
            json!({"trace_id": "t1", "trace_start_time": 100, "agent_name": "sys-only", "gen_ai_input_messages": "[{\"role\":\"system\",\"content\":\"policy\"}]"}),
            json!({"trace_id": "t2", "trace_start_time": 200, "agent_name": "primary", "gen_ai_input_messages": "[{\"role\":\"user\",\"content\":\"\\nHello\"}]"}),
        ];
        assert_eq!(session_harness_agent(&unordered_hits), Some("primary"));
        assert!(has_non_blank_user_message(
            &json!([{"role": "user", "content": "\nHello"}])
        ));

        let agent_sql = build_session_harness_agent_sql(
            "bench\"traces",
            &[
                "gen_ai_conversation_id".to_string(),
                "session_id".to_string(),
            ],
            "sess'1",
        );
        assert_eq!(
            agent_sql,
            "SELECT FIRST_VALUE(gen_ai_agent_name ORDER BY _timestamp ASC) \
             FILTER (WHERE gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != '') as agent_name \
             FROM \"bench\"\"traces\" WHERE (\"gen_ai_conversation_id\" = 'sess''1' OR \"session_id\" = 'sess''1')"
        );
    }

    #[test]
    fn rollup_fallback_chooses_raw_for_pre_coverage_keyword_filter_or_missing_stats() {
        let hour = traces::trace_summary::HOUR_MICROS;
        let h0 = 1_700_002_800_000_000i64 - (1_700_002_800_000_000i64 % hour);
        let doc_min = Some(h0 + 123_456);
        let start = h0 + 2 * hour;
        let end = h0 + 4 * hour;
        let now = end + traces::trace_summary::ROLLUP_FLUSH_SETTLE_US + 1;
        let empty = LatestSessionSearch::default();
        let user_only = LatestSessionSearch {
            keyword: None,
            user_id: Some("alice".to_string()),
        };
        let comma_user = LatestSessionSearch {
            keyword: None,
            user_id: Some("a,b".to_string()),
        };
        let with_keyword = LatestSessionSearch {
            keyword: Some("refund".to_string()),
            user_id: None,
        };
        let default_elig = || RollupEligibility {
            trace_summary_enabled: true,
            filter: "",
            search: &empty,
            has_harness_patterns: false,
            has_local_drops: false,
            stats_loaded: true,
            rollup_exists: true,
            rollup_doc_time_min: doc_min,
            start_time: start,
            end_time: end,
            now_us: now,
        };

        assert_eq!(
            select_sessions_list_source(&default_elig()),
            SessionsListSource::Rollup
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                filter: "   ",
                search: &user_only,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );

        // First partial rollout hour (start < doc_time_min + 1h) must fall back to raw.
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                start_time: h0 + hour,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        // Sub-hour boundaries must fall back to raw to avoid partial-hour mismatch.
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                start_time: start + 1_000,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                end_time: end - 1_000,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        // Window ending within flush settle window falls back to raw.
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                now_us: end,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                has_harness_patterns: true,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                has_local_drops: true,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                search: &comma_user,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                search: &with_keyword,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                filter: "span_status = 'ERROR'",
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                stats_loaded: false,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                rollup_exists: false,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                rollup_doc_time_min: None,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                rollup_doc_time_min: Some(0),
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
        assert_eq!(
            select_sessions_list_source(&RollupEligibility {
                trace_summary_enabled: false,
                ..default_elig()
            }),
            SessionsListSource::Raw
        );
    }

    #[test]
    fn rollup_sessions_sql_projects_expected_columns_quotes_identifiers_and_applies_cursor() {
        let cursor = SessionCursor {
            src: SessionsListSource::Rollup,
            t: 1_700_000_500_000_000,
            s: "sess'; DROP TABLE x; --".to_string(),
        };
        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        validated.has_cost_status = true;
        let sql = build_rollup_sessions_sql(
            "llm'traces",
            1_700_002_800_000_000,
            1_700_006_400_000_000,
            &LatestSessionSort::default(),
            &validated,
            Some(&cursor),
        );
        assert!(sql.contains("FROM \"_o2_trace_summary\""));
        assert!(sql.contains("WHERE source_stream = 'llm''traces'"));
        assert!(sql.contains("AND hour_bucket_us >= 1700002800000000"));
        assert!(sql.contains("AND hour_bucket_us < 1700006400000000"));
        assert!(!sql.contains("strpos"));
        assert!(sql.contains(
            "sum(trace_cache_read_input_tokens) as gen_ai_usage_cache_read_input_tokens"
        ));
        assert!(sql.contains("sum(trace_unpriced_tokens) as gen_ai_unpriced_tokens"));
        assert!(sql.contains("gen_ai_unpriced_models"));
        assert!(sql.contains(
            "HAVING (COALESCE(max(trace_last_event_us), 0) < 1700000500000000 \
             OR (COALESCE(max(trace_last_event_us), 0) = 1700000500000000 AND session_id < 'sess''; DROP TABLE x; --'))"
        ));
        assert!(sql.contains("ORDER BY last_event_us DESC, session_id DESC"));

        let raw_sql = build_latest_session_page_sql_with_cursor(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &validated,
            Some(&cursor),
        );
        assert!(raw_sql.contains("COALESCE(max(end_time), 0)"));
        assert!(raw_sql.contains(
            "HAVING (CAST(COALESCE(max(trace_last_activity), 0) / 1000 AS BIGINT) < 1700000500000000 \
             OR (CAST(COALESCE(max(trace_last_activity), 0) / 1000 AS BIGINT) = 1700000500000000 \
             AND session_id < 'sess''; DROP TABLE x; --'))"
        ));
    }

    #[test]
    fn mixed_usage_or_message_layouts_require_raw_queries() {
        let schema = Schema::new(vec![
            Field::new("gen_ai_input_messages", DataType::Utf8, true),
            Field::new("llm_input", DataType::Utf8, true),
        ]);
        assert!(!supports_summary_schema(&schema, true));
        assert!(!supports_summary_schema(&schema, false));
    }

    #[tokio::test]
    async fn cursor_cannot_switch_sources() {
        use SessionsListSource::{Raw, Rollup};
        assert_eq!(
            SessionCursor::resolve_page(Some(Raw), async {
                panic!("raw cursor must skip summary search")
            })
            .await,
            Ok(None::<u8>)
        );
        for source in [None, Some(Rollup)] {
            assert_eq!(
                SessionCursor::resolve_page(source, async { Some(42) }).await,
                Ok(Some(42))
            );
        }
        assert_eq!(
            SessionCursor::resolve_page(Some(Rollup), async { None::<u8> }).await,
            Err(SUMMARY_CURSOR_ERROR)
        );
        assert_eq!(
            SessionCursor::resolve_page(None, async { None::<u8> }).await,
            Ok(None)
        );
    }

    #[test]
    fn session_cursor_encoding_decoding_and_validation() {
        let cases = [
            SessionCursor {
                src: SessionsListSource::Rollup,
                t: 1_700_000_000_000_000,
                s: "sess-123".to_string(),
            },
            SessionCursor {
                src: SessionsListSource::Raw,
                t: 0,
                s: "s'; DROP TABLE _o2_trace_summary; --".to_string(),
            },
            SessionCursor {
                src: SessionsListSource::Raw,
                t: 1_700_000_999_999_999,
                s: "café/session+with=special🚀".to_string(),
            },
        ];
        for case in &cases {
            let encoded = case.encode_bounded().unwrap();
            assert!(!encoded.contains('='));
            assert!(!encoded.contains('+'));
            assert!(!encoded.contains('/'));
            assert_eq!(SessionCursor::decode(&encoded).unwrap(), *case);
            let mut q = HashMap::new();
            q.insert("cursor".to_string(), encoded);
            assert_eq!(SessionCursor::from_query(&q).unwrap(), Some(case.clone()));
        }

        // Extreme session IDs never produce a cursor that `decode` would reject.
        assert_eq!(
            SessionCursor {
                src: SessionsListSource::Raw,
                t: 1,
                s: "a".repeat(MAX_SESSION_CURSOR_ID_LEN + 1),
            }
            .encode_bounded(),
            None
        );
        assert_eq!(
            SessionCursor {
                src: SessionsListSource::Raw,
                t: 1,
                s: "\u{0001}".repeat(800),
            }
            .encode_bounded(),
            None
        );

        assert_eq!(latest_sessions_total(false, 0, 2, true), 3);
        assert_eq!(latest_sessions_total(false, 2, 1, false), 3);
        assert_eq!(latest_sessions_total(true, 0, 1, false), 0);
        assert_eq!(latest_sessions_total(true, 0, 2, true), 0);

        let empty_q: HashMap<String, String> = HashMap::new();
        assert_eq!(SessionCursor::from_query(&empty_q).unwrap(), None);

        assert_eq!(serde_json::to_value(&cases[0]).unwrap()["src"], "s");
        assert_eq!(serde_json::to_value(&cases[1]).unwrap()["src"], "r");
        let missing_src = base64::encode_url_no_pad(br#"{"t":1,"s":"ok"}"#);
        let unknown_src = base64::encode_url_no_pad(br#"{"t":1,"s":"ok","src":"x"}"#);
        let oversized_id = base64::encode_url_no_pad(
            format!(
                "{{\"src\":\"r\",\"t\":1,\"s\":\"{}\"}}",
                "a".repeat(MAX_SESSION_CURSOR_ID_LEN + 1)
            )
            .as_bytes(),
        );
        let negative_t = base64::encode_url_no_pad(br#"{"src":"r","t":-1,"s":"ok"}"#);
        let empty_s = base64::encode_url_no_pad(br#"{"src":"r","t":1,"s":""}"#);
        let extra_field = base64::encode_url_no_pad(br#"{"src":"r","t":1,"s":"ok","extra":true}"#);
        let array_payload = base64::encode_url_no_pad(br#"["r",1,"ok"]"#);
        let non_json = base64::encode_url_no_pad(b"not-json");
        let padded_std = base64::encode(r#"{"src":"r","t":1,"s":"ok"}"#);
        let too_long = "A".repeat(MAX_SESSION_CURSOR_LEN + 1);

        for bad in [
            "",
            "!!!invalid-base64!!!",
            padded_std.as_str(),
            too_long.as_str(),
            missing_src.as_str(),
            unknown_src.as_str(),
            oversized_id.as_str(),
            negative_t.as_str(),
            empty_s.as_str(),
            extra_field.as_str(),
            array_payload.as_str(),
            non_json.as_str(),
        ] {
            assert!(
                SessionCursor::decode(bad).is_err(),
                "expected err for {bad:?}"
            );
        }
    }

    fn simulate_keyset_page(
        rows: &[(i64, String)],
        cursor: Option<&SessionCursor>,
        size: usize,
    ) -> (Vec<(i64, String)>, Option<String>) {
        let mut eligible: Vec<(i64, String)> = rows
            .iter()
            .filter(|(t, s)| match cursor {
                None => true,
                Some(c) => *t < c.t || (*t == c.t && s.as_str() < c.s.as_str()),
            })
            .cloned()
            .collect();
        eligible.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        let has_more = eligible.len() > size;
        eligible.truncate(size);
        let next = if has_more {
            eligible.last().and_then(|(t, s)| {
                SessionCursor {
                    src: SessionsListSource::Raw,
                    t: *t,
                    s: s.clone(),
                }
                .encode_bounded()
            })
        } else {
            None
        };
        (eligible, next)
    }

    #[test]
    fn keyset_pagination_dst_traverses_tied_timestamps_and_concurrent_writes_without_skips_or_dups()
    {
        let mut rng = CursorRng::new(42);
        let base_ts = 1_700_000_000_000_000i64;
        let mut sessions: Vec<(i64, String)> = Vec::new();
        for i in 0..240usize {
            let cluster = (rng.usize(24) as i64) * 1_000_000;
            let sid = if i % 17 == 0 {
                format!("s'{i:03};\"tie")
            } else {
                format!("sess-{i:03}")
            };
            sessions.push((base_ts + cluster, sid));
        }

        let mut expected = sessions.clone();
        expected.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));

        for page_size in [1usize, 2, 3, 7, 13, 50] {
            let mut cursor_str: Option<String> = None;
            let mut visited = Vec::new();
            let mut seen = HashSet::new();
            loop {
                let decoded = cursor_str
                    .as_deref()
                    .map(|c| SessionCursor::decode(c).unwrap());
                let (page, next) = simulate_keyset_page(&sessions, decoded.as_ref(), page_size);
                assert!(page.len() <= page_size);
                for row in page {
                    assert!(seen.insert(row.1.clone()), "duplicate session {}", row.1);
                    visited.push(row);
                }
                cursor_str = next;
                if cursor_str.is_none() {
                    break;
                }
            }
            assert_eq!(visited, expected, "page_size={page_size}");
        }

        let mut live = sessions.clone();
        let mut untouched: HashSet<String> = live.iter().map(|(_, s)| s.clone()).collect();
        let mut cursor_str: Option<String> = None;
        let mut seen = HashSet::new();
        let mut prev_key: Option<(i64, String)> = None;
        let mut step = 0usize;
        loop {
            let decoded = cursor_str
                .as_deref()
                .map(|c| SessionCursor::decode(c).unwrap());
            let (page, next) = simulate_keyset_page(&live, decoded.as_ref(), 7);
            for (t, s) in &page {
                assert!(
                    seen.insert(s.clone()),
                    "duplicate under concurrent writes: {s}"
                );
                if let Some((pt, ps)) = &prev_key {
                    assert!(
                        *t < *pt || (*t == *pt && s.as_str() < ps.as_str()),
                        "non-monotonic cursor order: ({t}, {s}) after ({pt}, {ps})"
                    );
                }
                prev_key = Some((*t, s.clone()));
            }
            step += 1;
            if step <= 10 {
                live.push((
                    base_ts + 99_000_000 + step as i64,
                    format!("new-head-{step}"),
                ));
                live.push((base_ts - 10_000 - step as i64, format!("new-tail-{step}")));
                if let Some(target) = live
                    .iter_mut()
                    .find(|(_, s)| untouched.contains(s) && !seen.contains(s))
                {
                    untouched.remove(&target.1);
                    target.0 = base_ts + 200_000_000 + step as i64;
                }
            }
            cursor_str = next;
            if cursor_str.is_none() {
                break;
            }
            assert!(step < 200, "pagination did not terminate");
        }
        for s in &untouched {
            assert!(
                seen.contains(s),
                "untouched session {s} was skipped during concurrent writes"
            );
        }
    }

    fn parity_span(start: i64, trace: i64, index: i64) -> json::Value {
        let session = trace / 2;
        let ts = start + trace * 100;
        let message = match (index, session % 4) {
            (0, _) => String::new(),
            (1, 0) => json!([{"role": "system", "content": "internal"}]).to_string(),
            (1, 1) => json!({"prompt": "hello"}).to_string(),
            (1, 2) => format!("{} b", "a".repeat(399)),
            _ => {
                json!([{"role": "user", "content": format!("request {trace}/{index}")}]).to_string()
            }
        };
        json!({
            "_timestamp": ts,
            "trace_id": format!("trace-{trace}"),
            "start_time": ts * 1000 + index,
            "end_time": (session % 7 != 0).then_some((ts + 10) * 1000),
            "span_status": "OK",
            "gen_ai_conversation_id": (index == 0 && session % 3 == 0).then(|| format!("session-{session}")),
            "session_id": (index == 1 && session % 3 != 2).then(|| format!("z-{session}")),
            "llm_session_id": (index == 2).then(|| format!("zz-{session}")),
            "user_id": format!("user,{}", (trace + index) % 13),
            "gen_ai_agent_name": (index != 1 || session % 2 == 0).then(|| format!("agent-{trace}-{index}")),
            "gen_ai_input_messages": message,
            "gen_ai_response_model": "model",
            "gen_ai_operation_name": if index == 0 { "invoke_agent" } else { "chat" },
            "gen_ai_usage_input_tokens": trace + index + 1,
            "gen_ai_usage_output_tokens": 3,
            "gen_ai_usage_total_tokens": (session % 5 != 0).then_some(trace + index + 4),
            "gen_ai_usage_cost": 0.0
        })
    }

    fn register_parity_table(
        ctx: &SessionContext,
        name: &str,
        rows: &[json::Value],
    ) -> Arc<Schema> {
        use datafusion::arrow::json::{ReaderBuilder, reader::infer_json_schema_from_iterator};

        let schema = Arc::new(infer_json_schema_from_iterator(rows.iter().map(Ok)).unwrap());
        let mut decoder = ReaderBuilder::new(schema.clone())
            .with_batch_size(rows.len())
            .build_decoder()
            .unwrap();
        for row in rows {
            let bytes = serde_json::to_vec(row).unwrap();
            assert_eq!(decoder.decode(&bytes).unwrap(), bytes.len());
        }
        let batch = decoder.flush().unwrap().unwrap();
        let table = MemTable::try_new(schema.clone(), vec![vec![batch]]).unwrap();
        ctx.register_table(name, Arc::new(table)).unwrap();
        schema
    }

    async fn parity_hits(ctx: &SessionContext, sql: &str) -> Vec<json::Value> {
        let batches = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        config::utils::arrow::record_batches_to_json_rows(&batches.iter().collect::<Vec<_>>())
            .unwrap()
            .into_iter()
            .map(json::Value::Object)
            .collect()
    }

    #[tokio::test]
    async fn randomly_split_traces_match_raw_sessions_in_order() {
        let hour = traces::trace_summary::HOUR_MICROS;
        let start = 470_000 * hour;
        let mut rng = CursorRng::new(0xabc123);
        let mut batches = vec![Vec::new(); 17];
        let mut raw = Vec::new();
        for trace in 0..600 {
            for index in 0..3 {
                let span = parity_span(start, trace, index);
                let batch = rng.usize(batches.len());
                batches[batch].push((
                    span["_timestamp"].as_i64().unwrap(),
                    span.as_object().unwrap().clone(),
                ));
                raw.push(span);
            }
        }
        let summaries: Vec<_> = batches
            .iter()
            .flat_map(|batch| {
                traces::trace_summary::aggregate_trace_summary_rows("raw", batch, false)
            })
            .map(|row| serde_json::to_value(row).unwrap())
            .collect();
        assert!(summaries.len() > 600);
        let ctx = SessionContext::new();
        let schema = register_parity_table(&ctx, "raw", &raw);
        register_parity_table(&ctx, TRACE_SUMMARY_STREAM, &summaries);
        let validated = super::super::schema_compat::validate_llm_schema(&schema, "raw").unwrap();
        let sort = LatestSessionSort::default();
        let page = build_latest_session_page_sql(
            "raw",
            "",
            &LatestSessionSearch::default(),
            &sort,
            &validated,
        );
        let ids: Vec<_> = parity_hits(&ctx, &page)
            .await
            .iter()
            .map(|hit| hit["session_id"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids.len(), 300);
        for id in ["session-0", "z-1", "zz-2"] {
            assert!(ids.iter().any(|sid| sid == id));
        }
        let details = build_latest_sessions_sql("raw", &ids, &validated, None);
        let rollup = build_rollup_sessions_sql("raw", start, start + hour, &sort, &validated, None);
        let rules = SessionReadRules::default();
        let expected =
            normalize_latest_session_hits(parity_hits(&ctx, &details).await, &ids, &rules);
        let actual = normalize_rollup_session_hits(parity_hits(&ctx, &rollup).await, &rules);
        assert_eq!(expected.len(), ids.len());
        assert_eq!(actual.len(), ids.len());
        for (raw, summary) in expected.iter().zip(&actual) {
            for key in [
                "session_id",
                "trace_count",
                "gen_ai_usage_input_tokens",
                "gen_ai_usage_output_tokens",
                "gen_ai_usage_total_tokens",
                "user_ids",
                "agent_name",
                "first_user_message",
            ] {
                assert_eq!(raw[key], summary[key], "{} {key}", raw["session_id"]);
            }
        }
    }

    fn rollup_memtable_batch() -> RecordBatch {
        let hour = traces::trace_summary::HOUR_MICROS;
        let h0 = 1_700_002_800_000_000i64 - (1_700_002_800_000_000i64 % hour);
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("hour_bucket_us", DataType::Int64, false),
            Field::new("source_stream", DataType::Utf8, false),
            Field::new("trace_id", DataType::Utf8, false),
            Field::new("gen_ai_conversation_id", DataType::Utf8, false),
            Field::new("user_ids", DataType::Utf8, false),
            Field::new("first_agent_ts_ns", DataType::Int64, false),
            Field::new("gen_ai_agent_name", DataType::Utf8, false),
            Field::new("user_id_min", DataType::Utf8, false),
            Field::new("first_msg_agent_name", DataType::Utf8, false),
            Field::new("gen_ai_agent_version", DataType::Utf8, false),
            Field::new("service_name", DataType::Utf8, false),
            Field::new("span_count", DataType::Int64, false),
            Field::new("llm_span_count", DataType::Int64, false),
            Field::new("error_count", DataType::Int64, false),
            Field::new("input_tokens", DataType::Int64, false),
            Field::new("output_tokens", DataType::Int64, false),
            Field::new("total_tokens", DataType::Int64, false),
            Field::new("cost", DataType::Float64, false),
            Field::new("cache_read_input_tokens", DataType::Int64, false),
            Field::new("cache_creation_input_tokens", DataType::Int64, false),
            Field::new("cost_cache_read_input", DataType::Float64, false),
            Field::new("cost_cache_creation_input", DataType::Float64, false),
            Field::new("cost_estimated_without_cache", DataType::Float64, false),
            Field::new("cost_cache_read_savings", DataType::Float64, false),
            Field::new("cost_net_cache_impact", DataType::Float64, false),
            Field::new("agent_input_tokens", DataType::Int64, false),
            Field::new("agent_output_tokens", DataType::Int64, false),
            Field::new("agent_total_tokens", DataType::Int64, false),
            Field::new("agent_cost", DataType::Float64, false),
            Field::new("agent_cache_read_input_tokens", DataType::Int64, false),
            Field::new("agent_cache_creation_input_tokens", DataType::Int64, false),
            Field::new("agent_cost_cache_read_input", DataType::Float64, false),
            Field::new("agent_cost_cache_creation_input", DataType::Float64, false),
            Field::new(
                "agent_cost_estimated_without_cache",
                DataType::Float64,
                false,
            ),
            Field::new("agent_cost_cache_read_savings", DataType::Float64, false),
            Field::new("agent_cost_net_cache_impact", DataType::Float64, false),
            Field::new("unpriced_total_tokens", DataType::Int64, false),
            Field::new("unpriced_models", DataType::Utf8, false),
            Field::new("start_min_us", DataType::Int64, false),
            Field::new("end_max_us", DataType::Int64, false),
            Field::new("last_event_us", DataType::Int64, false),
            Field::new("first_input_ts_ns", DataType::Int64, false),
            Field::new("first_input_preview", DataType::Utf8, false),
            Field::new("models", DataType::Utf8, false),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from(vec![
                    h0 + 1_000,
                    h0 + 2_000,
                    h0 + 3_000,
                    h0 + 4_000,
                    h0 - 1_000,
                    h0 + 5_000,
                ])),
                Arc::new(Int64Array::from(vec![h0, h0, h0, h0, h0 - hour, h0])),
                Arc::new(StringArray::from(vec![
                    "llm_s", "llm_s", "llm_s", "llm_s", "llm_s", "other_s",
                ])),
                Arc::new(StringArray::from(vec![
                    "t1", "t1", "t2", "t3", "t4", "t_other",
                ])),
                Arc::new(StringArray::from(vec![
                    "s_top", "", "s_a", "s'b", "s_old", "s_other",
                ])),
                Arc::new(StringArray::from(vec![
                    r#"["u1","u2"]"#,
                    "[]",
                    r#"["u10"]"#,
                    r#"["u3"]"#,
                    r#"["u4"]"#,
                    r#"["u9"]"#,
                ])),
                Arc::new(Int64Array::from(vec![
                    h0 + 1_000,
                    h0 + 2_000,
                    h0 + 3_000,
                    h0 + 4_000,
                    h0 - 1_000,
                    h0 + 5_000,
                ])),
                Arc::new(StringArray::from(vec![
                    "planner",
                    "zzz-later",
                    "coder",
                    "agent_only",
                    "planner",
                    "other",
                ])),
                Arc::new(StringArray::from(vec!["u1", "", "u10", "u3", "u4", "u9"])),
                Arc::new(StringArray::from(vec![
                    "",
                    "planner",
                    "coder",
                    "agent_only",
                    "planner",
                    "other",
                ])),
                Arc::new(StringArray::from(vec!["v1", "", "v1", "v2", "v1", "v1"])),
                Arc::new(StringArray::from(vec!["gw", "gw", "gw", "gw", "gw", "gw"])),
                Arc::new(Int64Array::from(vec![1, 2, 2, 1, 1, 1])),
                Arc::new(Int64Array::from(vec![0, 2, 1, 0, 1, 1])),
                Arc::new(Int64Array::from(vec![0, 1, 0, 0, 0, 0])),
                Arc::new(Int64Array::from(vec![0, 100, 40, 0, 10, 999])),
                Arc::new(Int64Array::from(vec![0, 50, 20, 0, 5, 999])),
                Arc::new(Int64Array::from(vec![0, 150, 60, 0, 15, 1998])),
                Arc::new(Float64Array::from(vec![0.0, 0.25, 0.1, 0.0, 0.01, 9.9])),
                Arc::new(Int64Array::from(vec![0, 20, 10, 0, 0, 0])),
                Arc::new(Int64Array::from(vec![0, 5, 0, 0, 0, 0])),
                Arc::new(Float64Array::from(vec![0.0, 0.01, 0.005, 0.0, 0.0, 0.0])),
                Arc::new(Float64Array::from(vec![0.0, 0.02, 0.0, 0.0, 0.0, 0.0])),
                Arc::new(Float64Array::from(vec![0.0, 0.30, 0.12, 0.0, 0.0, 0.0])),
                Arc::new(Float64Array::from(vec![0.0, 0.05, 0.02, 0.0, 0.0, 0.0])),
                Arc::new(Float64Array::from(vec![0.0, -0.03, -0.02, 0.0, 0.0, 0.0])),
                Arc::new(Int64Array::from(vec![100, 0, 0, 80, 0, 0])),
                Arc::new(Int64Array::from(vec![50, 0, 0, 20, 0, 0])),
                Arc::new(Int64Array::from(vec![150, 0, 0, 100, 0, 0])),
                Arc::new(Float64Array::from(vec![0.25, 0.0, 0.0, 0.5, 0.0, 0.0])),
                Arc::new(Int64Array::from(vec![0, 0, 0, 15, 0, 0])),
                Arc::new(Int64Array::from(vec![0, 0, 0, 0, 0, 0])),
                Arc::new(Float64Array::from(vec![0.0, 0.0, 0.0, 0.01, 0.0, 0.0])),
                Arc::new(Float64Array::from(vec![0.0, 0.0, 0.0, 0.0, 0.0, 0.0])),
                Arc::new(Float64Array::from(vec![0.0, 0.0, 0.0, 0.55, 0.0, 0.0])),
                Arc::new(Float64Array::from(vec![0.0, 0.0, 0.0, 0.05, 0.0, 0.0])),
                Arc::new(Float64Array::from(vec![0.0, 0.0, 0.0, -0.04, 0.0, 0.0])),
                Arc::new(Int64Array::from(vec![0, 30, 0, 0, 0, 0])),
                Arc::new(StringArray::from(vec![
                    "",
                    r#"["model-b"]"#,
                    "",
                    "",
                    "",
                    "",
                ])),
                Arc::new(Int64Array::from(vec![
                    h0 + 1_000,
                    h0 + 2_000,
                    h0 + 3_000,
                    h0 + 4_000,
                    h0 - 1_000,
                    h0 + 5_000,
                ])),
                Arc::new(Int64Array::from(vec![
                    h0 + 30_000,
                    h0 + 35_000,
                    h0 + 20_000,
                    h0 + 20_000,
                    h0 - 500,
                    h0 + 99_000,
                ])),
                Arc::new(Int64Array::from(vec![
                    h0 + 30_000,
                    h0 + 35_000,
                    h0 + 20_000,
                    h0 + 20_000,
                    h0 - 500,
                    h0 + 99_000,
                ])),
                Arc::new(Int64Array::from(vec![
                    0,
                    h0 + 2_000,
                    h0 + 3_000,
                    h0 + 4_000,
                    h0 - 1_000,
                    h0 + 5_000,
                ])),
                Arc::new(StringArray::from(vec![
                    "",
                    "hello from t1",
                    "hello from a",
                    "hello from b",
                    "out of window",
                    "other stream",
                ])),
                Arc::new(StringArray::from(vec![
                    "", "model-a", "model-a", "", "model-a", "model-a",
                ])),
            ],
        )
        .unwrap()
    }

    #[tokio::test]
    async fn rollup_and_raw_keyset_sql_execute_cleanly_in_datafusion_with_zero_skips_or_dups() {
        let hour = traces::trace_summary::HOUR_MICROS;
        let h0 = 1_700_002_800_000_000i64 - (1_700_002_800_000_000i64 % hour);
        let rollup_batch = rollup_memtable_batch();
        let ctx = SessionContext::new();
        ctx.register_table(
            TRACE_SUMMARY_STREAM,
            Arc::new(MemTable::try_new(rollup_batch.schema(), vec![vec![rollup_batch]]).unwrap()),
        )
        .unwrap();

        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        validated.has_cost_status = true;
        validated.has_total_tokens = true;
        validated.has_input_messages = true;
        let mut cursor: Option<SessionCursor> = None;
        let mut collected = Vec::new();
        loop {
            let sql = format!(
                "{} LIMIT 3",
                build_rollup_sessions_sql(
                    "llm_s",
                    h0,
                    h0 + hour,
                    &LatestSessionSort::default(),
                    &validated,
                    cursor.as_ref(),
                )
            );
            let batches = ctx.sql(&sql).await.unwrap().collect().await.unwrap();
            let mut page = Vec::new();
            for batch in batches {
                for r in 0..batch.num_rows() {
                    let sid = array_value_to_string(batch.column_by_name("session_id").unwrap(), r)
                        .unwrap();
                    let last_us: i64 =
                        array_value_to_string(batch.column_by_name("last_event_us").unwrap(), r)
                            .unwrap()
                            .parse()
                            .unwrap();
                    let total_toks: i64 = array_value_to_string(
                        batch.column_by_name("gen_ai_usage_total_tokens").unwrap(),
                        r,
                    )
                    .unwrap()
                    .parse()
                    .unwrap();
                    let unpriced_toks: i64 = array_value_to_string(
                        batch.column_by_name("gen_ai_unpriced_tokens").unwrap(),
                        r,
                    )
                    .unwrap()
                    .parse()
                    .unwrap();
                    let cache_read: i64 = array_value_to_string(
                        batch
                            .column_by_name("gen_ai_usage_cache_read_input_tokens")
                            .unwrap(),
                        r,
                    )
                    .unwrap()
                    .parse()
                    .unwrap();
                    let net_impact: f64 = array_value_to_string(
                        batch
                            .column_by_name("gen_ai_usage_cost_net_cache_impact")
                            .unwrap(),
                        r,
                    )
                    .unwrap()
                    .parse()
                    .unwrap();
                    let errs: i64 =
                        array_value_to_string(batch.column_by_name("error_count").unwrap(), r)
                            .unwrap()
                            .parse()
                            .unwrap();
                    let preview = array_value_to_string(
                        batch.column_by_name("first_input_preview").unwrap(),
                        r,
                    )
                    .unwrap();
                    let agent =
                        array_value_to_string(batch.column_by_name("agent_name").unwrap(), r)
                            .unwrap();
                    page.push((
                        sid,
                        last_us,
                        total_toks,
                        unpriced_toks,
                        cache_read,
                        net_impact,
                        errs,
                        preview,
                        agent,
                    ));
                }
            }
            let has_more = page.len() > 2;
            page.truncate(2);
            cursor = if has_more {
                page.last().map(|(sid, last_us, ..)| {
                    let enc = SessionCursor {
                        src: SessionsListSource::Rollup,
                        t: *last_us,
                        s: sid.clone(),
                    }
                    .encode_bounded()
                    .unwrap();
                    SessionCursor::decode(&enc).unwrap()
                })
            } else {
                None
            };
            collected.extend(page);
            if cursor.is_none() {
                break;
            }
        }

        // Order: s_top (35k), s_a (20k, 's_a' > 's\'b'), s'b (20k, agent-only 100 tokens).
        assert_eq!(collected.len(), 3);
        assert_eq!(
            collected[0],
            (
                "s_top".to_string(),
                h0 + 35_000,
                150,
                30,
                20,
                -0.03,
                1,
                "hello from t1".to_string(),
                "planner".to_string(),
            )
        );
        assert_eq!(
            collected[1],
            (
                "s_a".to_string(),
                h0 + 20_000,
                60,
                0,
                10,
                -0.02,
                0,
                "hello from a".to_string(),
                "coder".to_string(),
            )
        );
        assert_eq!(
            collected[2],
            (
                "s'b".to_string(),
                h0 + 20_000,
                100,
                0,
                15,
                -0.04,
                0,
                "hello from b".to_string(),
                "agent_only".to_string(),
            )
        );

        let user_sql = build_rollup_sessions_sql(
            "llm_s",
            h0,
            h0 + hour,
            &LatestSessionSort {
                field: LatestSessionSortField::UserId,
                order: LatestSessionSortOrder::Asc,
            },
            &validated,
            None,
        );
        let user_batches = ctx.sql(&user_sql).await.unwrap().collect().await.unwrap();
        let mut matched = Vec::new();
        for batch in &user_batches {
            for r in 0..batch.num_rows() {
                matched.push(
                    array_value_to_string(batch.column_by_name("session_id").unwrap(), r).unwrap(),
                );
            }
        }
        assert_eq!(matched, vec!["s_top", "s_a", "s'b"]);

        // Raw keyset SQL handles tied sub-microsecond timestamps and nullable `end_time` rows.
        let raw_schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("trace_id", DataType::Utf8, false),
            Field::new("gen_ai_conversation_id", DataType::Utf8, false),
            Field::new("end_time", DataType::Int64, true),
        ]));
        let raw_batch = RecordBatch::try_new(
            raw_schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![h0, h0, h0, h0, h0])),
                Arc::new(StringArray::from(vec!["rt1", "rt2", "rt3", "rt4", "rt5"])),
                Arc::new(StringArray::from(vec![
                    "s_aaa", "s_zzz", "s'mid", "s_null_b", "s_null_a",
                ])),
                Arc::new(Int64Array::from(vec![
                    Some((h0 + 20_000) * 1_000 + 800),
                    Some((h0 + 20_000) * 1_000 + 200),
                    Some((h0 + 10_000) * 1_000),
                    None,
                    None,
                ])),
            ],
        )
        .unwrap();
        ctx.register_table(
            "raw_traces",
            Arc::new(MemTable::try_new(raw_schema, vec![vec![raw_batch]]).unwrap()),
        )
        .unwrap();

        let mut raw_cursor: Option<SessionCursor> = None;
        let mut raw_ids = Vec::new();
        loop {
            let sql = format!(
                "{} LIMIT 2",
                build_latest_session_page_sql_with_cursor(
                    "raw_traces",
                    "",
                    &LatestSessionSearch::default(),
                    &LatestSessionSort::default(),
                    &validated,
                    raw_cursor.as_ref(),
                )
            );
            let batches = ctx.sql(&sql).await.unwrap().collect().await.unwrap();
            let mut page = Vec::new();
            for batch in batches {
                for r in 0..batch.num_rows() {
                    let sid = array_value_to_string(batch.column(0), r).unwrap();
                    let last_ns: i64 = array_value_to_string(batch.column(1), r)
                        .unwrap()
                        .parse()
                        .unwrap();
                    page.push((sid, last_ns.div_euclid(1_000)));
                }
            }
            let has_more = page.len() > 1;
            page.truncate(1);
            raw_cursor = if has_more {
                page.last().map(|(sid, last_us)| SessionCursor {
                    src: SessionsListSource::Raw,
                    t: *last_us,
                    s: sid.clone(),
                })
            } else {
                None
            };
            raw_ids.extend(page.into_iter().map(|(sid, _)| sid));
            if raw_cursor.is_none() {
                break;
            }
        }
        assert_eq!(
            raw_ids,
            vec!["s_zzz", "s_aaa", "s'mid", "s_null_b", "s_null_a"]
        );

        let rules = SessionReadRules {
            title: config::meta::gen_ai::SessionTitleMode::FirstRequest,
            ..Default::default()
        };
        let normalized = normalize_rollup_session_hits(
            vec![json!({
                "session_id": "s_top",
                "agent_name": "planner",
                "last_event_us": h0 + 35_000,
                "first_input_preview": "Fix pagination",
                "user_ids": [r#"["u2,alias","u1"]"#, r#"["u1"]"#],
                "gen_ai_unpriced_models": [r#"["model-b","model-a"]"#, r#"["model-b"]"#],
                "session_sort_value": 1
            })],
            &rules,
        );
        assert_eq!(normalized[0]["first_user_message"], "Fix pagination");
        assert_eq!(normalized[0]["session_title"], "Fix pagination");
        assert_eq!(normalized[0]["user_ids"], json!(["u1", "u2,alias"]));
        assert_eq!(
            normalized[0]["gen_ai_unpriced_models"],
            json!(["model-a", "model-b"])
        );
        assert!(normalized[0].get("last_event_us").is_none());
        assert!(normalized[0].get("first_input_preview").is_none());
        assert!(normalized[0].get("session_sort_value").is_none());
    }
}
