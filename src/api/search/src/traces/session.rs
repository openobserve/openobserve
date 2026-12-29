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
    },
    metrics,
    utils::json,
};
use hashbrown::HashMap;
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, traces};
use search::datafusion::udf::json_array_udf::JSON_ARRAY_FIND_UDF_NAME;
use search_service::input::{CacheMode, RangeLimit, SearchInput};
use serde::Serialize;
use tracing::{Instrument, Span};

use crate::{
    common::{
        meta::http::HttpResponse as MetaHttpResponse,
        utils::http::{get_or_create_trace_id, get_use_cache_from_request},
    },
    search::error_utils::map_error_to_http_response,
};

/// Spans that tie on `start_time` fall back to `span_id`, so every read of a trace's first
/// prompt, cut or whole, takes it from the same span.
const FIRST_SPAN_ORDER: &str = "ORDER BY start_time ASC, span_id ASC";

/// Session-list pagination deliberately avoids an exact count query because
/// counting every distinct session is more expensive than fetching one page.
/// `total` is therefore a lower bound while `has_more` is true, and becomes
/// exact on the final page.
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
    /// The hits lack the rows of a node that failed or timed out; `function_error` says why.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    is_partial: bool,
    has_more: bool,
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
    description = "Retrieves the most recent LLM session data from a specific trace stream within a time range. Sessions group multiple traces that share the same session ID. Returns session summaries including session IDs, trace counts, LLM usage statistics, cost, and timing information. failed_turns counts the turns whose root span or last LLM call failed; failed_calls counts every other failed span; error_count counts all failed spans.",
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
        ("sort_by" = Option<String>, Query, description = "Session field to sort by: end_time, user_id, trace_count, duration, gen_ai_usage_total_tokens, gen_ai_usage_cost, status (failed sessions, then sessions with failed calls only, then clean ones) (default: end_time)"),
        ("sort_order" = Option<String>, Query, description = "Sort order: asc or desc (default: desc)"),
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
                    "error_count": 1,
                    "failed_turns": 0,
                    "failed_calls": 1
                }
            ]
        })),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "List recent LLM sessions from a trace stream: session_id, trace count, token usage, cost, failed turns (root span or last LLM call failed) and failed calls (other failed spans). An optional keyword narrows the list by matching either the user id or conversation text; user_id keeps only one user's sessions.", "category": "traces"})),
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

    let from = query
        .get("from")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0))
        .max(0);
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
            Ok(v) => {
                // Verify a session identifier column actually exists — even if
                // all required LLM fields pass, we cannot run a session query
                // without something to group by.
                if s.field_with_name(v.columns.session_id).is_err() {
                    return MetaHttpResponse::json(LatestSessionsResponse {
                        took: 0,
                        total: 0,
                        from,
                        size,
                        hits: vec![],
                        trace_id,
                        function_error: String::new(),
                        is_partial: false,
                        has_more: false,
                    });
                }
                Some(v)
            }
            Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
        },
        None => Some(super::schema_compat::ValidatedLlmSchema::fallback(false)),
    };
    let validated = match validated {
        Some(v) => v,
        None => {
            return MetaHttpResponse::json(LatestSessionsResponse {
                took: 0,
                total: 0,
                from,
                size,
                hits: vec![],
                trace_id,
                function_error: String::new(),
                is_partial: false,
                has_more: false,
            });
        }
    };
    let no_rank = StatusRank::Failed(Vec::new());
    let mut query_sql =
        build_latest_session_page_sql(&stream_name, &filter, &search, &sort, &no_rank, &validated);
    if let Some(response) =
        super::check_sql_permissions(&org_id, user_id, &query_sql, &trace_id).await
    {
        return response;
    }
    let mut searcher = SessionSearch {
        endpoint: "/api/org/traces/session",
        trace_id: &trace_id,
        org_id: &org_id,
        user_id,
        cache: CacheMode::from_flags(get_use_cache_from_request(&query), false),
        http_span,
        start,
        missing: Missing::default(),
    };
    let empty_page = |missing: &Missing| {
        MetaHttpResponse::json(LatestSessionsResponse {
            took: start.elapsed().as_millis() as usize,
            total: from as usize,
            from,
            size,
            hits: vec![],
            trace_id: trace_id.clone(),
            function_error: missing.function_error(&range_error),
            is_partial: missing.partial,
            has_more: false,
        })
    };
    if sort.field == LatestSessionSortField::Status {
        let window = Request::new(String::new(), start_time, end_time).with_timeout(timeout);
        let status = match read_status_rank(&mut searcher, &window, &stream_name, &validated).await
        {
            Ok(status) => status,
            Err(response) => return response,
        };
        query_sql = build_latest_session_page_sql(
            &stream_name,
            &filter,
            &search,
            &sort,
            &status,
            &validated,
        );
    }

    // Fetch one extra grouped session to determine whether a next page
    // exists without running a full distinct-session count query.
    let mut req = Request::new(query_sql, start_time, end_time)
        .with_from(from)
        .with_size(size.saturating_add(1))
        .with_timeout(timeout);
    let resp_page = match searcher.run(&req, "get sessions latest page").await {
        Ok(res) => res,
        Err(response) => return response,
    };
    let mut page: Vec<PageSession> = resp_page.hits.iter().filter_map(page_session).collect();
    let has_more = page.len() > size as usize;
    page.truncate(size as usize);
    let pagination_total = from as usize + page.len() + usize::from(has_more);
    if page.is_empty() {
        return empty_page(&searcher.missing);
    }
    // The page's spans lie between its first and its last one; the summary skips the rest
    // of the window.
    let first_ts = page.iter().map(|session| session.first_ts).min();
    let last_ts = page.iter().map(|session| session.last_ts).max();
    if let (Some(first_ts), Some(last_ts)) = (first_ts, last_ts)
        && first_ts > 0
        && last_ts >= first_ts
    {
        req.query.start_time = first_ts.max(start_time);
        req.query.end_time = last_ts.saturating_add(1).min(end_time);
    }
    let session_ids: Vec<String> = page.into_iter().map(|session| session.session_id).collect();

    let read_rules = SessionReadRules::for_org(&org_id).await;
    req.query.sql = build_latest_sessions_sql(&stream_name, &session_ids, &validated);
    req.query.from = 0;
    req.query.size = session_ids.len() as i64;
    let mut hits = match searcher.run(&req, "get sessions latest summary").await {
        Ok(res) => res.hits,
        Err(response) => return response,
    };
    let window = (start_time, end_time);
    if let Err(response) = add_turn_verdicts(
        &mut searcher,
        &req,
        window,
        &stream_name,
        &validated,
        &mut hits,
    )
    .await
    {
        return response;
    }
    // A first user message that holds no text (an image, a tool result) hides a later one
    // that does, so those sessions' first prompts are read whole.
    let textless: Vec<String> = hits
        .iter()
        .filter(|hit| {
            hit.get("gen_ai_input_messages")
                .is_some_and(cut_lost_the_text)
        })
        .filter_map(|hit| Some(hit.get("session_id")?.as_str()?.to_string()))
        .collect();
    if !textless.is_empty() {
        req.query.sql = build_session_first_prompts_sql(&stream_name, &textless, &validated);
        req.query.size = textless.len() as i64;
        match searcher
            .run(&req, "get sessions latest whole prompts")
            .await
        {
            Ok(res) => replace_prompts(&mut hits, res.hits),
            Err(response) => return response,
        }
    }
    let sessions_data = normalize_latest_session_hits(hits, &session_ids, &read_rules);

    let time = searcher.record("200");
    let function_error = searcher.missing.function_error(&range_error);
    let is_partial = searcher.missing.partial;
    MetaHttpResponse::json(LatestSessionsResponse {
        took: (time * 1000.0) as usize,
        total: pagination_total,
        from,
        size,
        hits: sessions_data,
        trace_id,
        function_error,
        is_partial,
        has_more,
    })
}

/// The searches of one sessions request: a failed one is logged, counted and answered.
struct SessionSearch<'a> {
    endpoint: &'static str,
    trace_id: &'a str,
    org_id: &'a str,
    user_id: &'a str,
    cache: CacheMode,
    http_span: Span,
    start: std::time::Instant,
    missing: Missing,
}

impl SessionSearch<'_> {
    /// Runs one search and notes a response that lacks some node's rows.
    async fn run(
        &mut self,
        req: &config::meta::search::Request,
        step: &str,
    ) -> Result<config::meta::search::Response, Response> {
        let response = search_service::search(
            SearchInput::new(self.trace_id, self.org_id, StreamType::Traces, req.clone())
                .with_cache(self.cache)
                .with_user_id(Some(self.user_id))
                .with_range_limit(RangeLimit::Skip),
        )
        .instrument(self.http_span.clone())
        .await
        .map_err(|err| {
            self.record("500");
            log::error!("{step} error: {err:?}");
            map_error_to_http_response(&err, Some(self.trace_id.to_string()))
        })?;
        self.missing.note(&response);
        Ok(response)
    }

    /// Counts the request under `status` and returns its duration in seconds.
    fn record(&self, status: &str) -> f64 {
        let seconds = self.start.elapsed().as_secs_f64();
        let labels = [
            self.endpoint,
            status,
            self.org_id,
            StreamType::Traces.as_str(),
            "",
            "",
        ];
        metrics::HTTP_RESPONSE_TIME
            .with_label_values(&labels)
            .observe(seconds);
        metrics::HTTP_INCOMING_REQUESTS
            .with_label_values(&labels)
            .inc();
        seconds
    }
}

/// What a response lacks: the notices of its searches that not every node answered.
#[derive(Default)]
struct Missing {
    partial: bool,
    notices: Vec<String>,
}

impl Missing {
    fn note(&mut self, response: &config::meta::search::Response) {
        if response.is_partial {
            self.add(&response.function_error);
        }
    }

    fn note_index(&mut self, index: &super::time_index::SessionTimeIndexResult) {
        if index.partial {
            self.add(&index.notices);
        }
    }

    fn add(&mut self, notices: &[String]) {
        self.partial = true;
        for notice in notices {
            if !self.notices.contains(notice) {
                self.notices.push(notice.clone());
            }
        }
    }

    /// The response's `function_error`: the range notice, then each search's notices.
    fn function_error(&self, range_notice: &str) -> String {
        let mut notices: Vec<&str> = Vec::with_capacity(self.notices.len() + 1);
        for notice in std::iter::once(range_notice).chain(self.notices.iter().map(String::as_str)) {
            if !notice.is_empty() && !notices.contains(&notice) {
                notices.push(notice);
            }
        }
        notices.join("; ")
    }
}

/// Same bound the time index applies to its trace lists.
const SESSION_TRACE_ID_LIMIT: i64 = 50_000;

/// Most traces the Status sort judges; their sessions' ids go into the page query.
const STATUS_SORT_CANDIDATE_LIMIT: i64 = 5_000;

/// Most traces one verdict query names.
const VERDICT_TRACE_CHUNK: usize = 1_000;

/// A session of the page query and the time range its spans cover.
struct PageSession {
    session_id: String,
    first_ts: i64,
    last_ts: i64,
}

fn page_session(hit: &json::Value) -> Option<PageSession> {
    let timestamp = |key: &str| json::get_int_value(hit.get(key).unwrap_or(&json::Value::Null));
    Some(PageSession {
        session_id: hit.get("session_id")?.as_str()?.to_string(),
        first_ts: timestamp("first_ts"),
        last_ts: timestamp("last_ts"),
    })
}

/// Sets each session's `failed_turns` and `failed_calls` from its turns judged on all their
/// spans: the summary reads only spans that carry the session id, a plain HTTP root does not.
async fn add_turn_verdicts(
    searcher: &mut SessionSearch<'_>,
    summary: &Request,
    window: (i64, i64),
    stream_name: &str,
    validated: &super::schema_compat::ValidatedLlmSchema,
    hits: &mut [json::Value],
) -> Result<(), Response> {
    let outcome = TurnOutcome::new(validated.has_ref_parent_id, validated.has_operation_name);
    let trace_ids: Vec<String> = hits
        .iter()
        .filter_map(|hit| hit.get("trace_ids")?.as_array())
        .flatten()
        .filter_map(|id| id.as_str().map(String::from))
        .collect();
    let mut verdicts = HashMap::with_capacity(trace_ids.len());
    let mut req = summary.clone();
    // A root without the session id may start before the page's first session span.
    (req.query.start_time, req.query.end_time) = window;
    req.query.from = 0;
    for chunk in trace_ids.chunks(VERDICT_TRACE_CHUNK) {
        req.query.sql = build_trace_verdicts_sql(stream_name, chunk, outcome);
        req.query.size = chunk.len() as i64;
        for row in searcher.run(&req, "get sessions turn verdicts").await?.hits {
            if let Some(trace_id) = row.get("trace_id").and_then(json::Value::as_str) {
                verdicts.insert(trace_id.to_string(), TraceVerdict::from_row(&row));
            }
        }
    }
    apply_turn_verdicts(hits, &verdicts);
    Ok(())
}

/// Replaces each hit's `trace_ids` with the failed turns and failed calls of those traces.
fn apply_turn_verdicts(hits: &mut [json::Value], verdicts: &HashMap<String, TraceVerdict>) {
    for hit in hits.iter_mut().filter_map(json::Value::as_object_mut) {
        let trace_ids = hit.remove("trace_ids");
        let turns = trace_ids
            .iter()
            .filter_map(json::Value::as_array)
            .flatten()
            .filter_map(|id| verdicts.get(id.as_str()?));
        let (failed_turns, failed_calls) = turns.fold((0i64, 0i64), |(t, c), verdict| {
            (t + i64::from(verdict.turn_failed), c + verdict.failed_calls)
        });
        hit.insert("failed_turns".to_string(), json::json!(failed_turns));
        hit.insert("failed_calls".to_string(), json::json!(failed_calls));
    }
}

/// The Status sort's rank over `window`: the traces with a span that may have failed their
/// turn, then the sessions of those that failed. Past the limit such a span ranks a session.
async fn read_status_rank(
    searcher: &mut SessionSearch<'_>,
    window: &Request,
    stream_name: &str,
    validated: &super::schema_compat::ValidatedLlmSchema,
) -> Result<StatusRank, Response> {
    let outcome = TurnOutcome::new(validated.has_ref_parent_id, validated.has_operation_name);
    let Some(may_fail) = outcome.may_fail_turn() else {
        return Ok(StatusRank::Failed(Vec::new()));
    };
    let session_id_col = validated.columns.session_id;
    let mut req = window.clone();
    req.query.sql = build_status_candidates_sql(stream_name, &may_fail);
    req.query.from = 0;
    req.query.size = STATUS_SORT_CANDIDATE_LIMIT + 1;
    let values = |hits: Vec<json::Value>, key: &str| -> Vec<String> {
        hits.iter()
            .filter_map(|hit| Some(hit.get(key)?.as_str()?.to_string()))
            .collect()
    };
    let candidates = values(
        searcher
            .run(&req, "get sessions status candidates")
            .await?
            .hits,
        "trace_id",
    );
    if candidates.len() as i64 > STATUS_SORT_CANDIDATE_LIMIT {
        return Ok(StatusRank::MayFail(may_fail));
    }
    if candidates.is_empty() {
        return Ok(StatusRank::Failed(candidates));
    }
    req.query.sql = build_failed_sessions_sql(stream_name, session_id_col, &candidates, outcome);
    req.query.size = candidates.len() as i64;
    let failed = searcher.run(&req, "get sessions failed").await?.hits;
    Ok(StatusRank::Failed(values(failed, "session_id")))
}

/// GetSessionDetails
///
/// Returns per-trace turn summaries for one LLM session. Session membership is
/// selected by the session id column, then each returned trace is aggregated by
/// `trace_id` across all spans, so child/tool spans count even when they do not
/// carry the session id attribute.
///
/// #{"ratelimit_module":"Traces", "ratelimit_module_operation":"list"}#
#[utoipa::path(
    get,
    path = "/{org_id}/{stream_name}/traces/session/details",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetSessionDetails",
    summary = "Get session turn details",
    description = "Retrieves per-turn trace summaries for a single LLM session. The response uses the same trace-summary hit shape as the trace latest endpoint, but aggregates each matched trace across all spans. turn_failed is true when the turn's root span or its last LLM call failed (last_call_failed tells the second); failed_calls counts its other failed spans. Each turn's gen_ai_input_messages holds only its last user message, not the whole conversation. is_partial is true when a node or the session time index answered incompletely, so some turns may be missing.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
        ("session_id" = String, Query, description = "Session/conversation id"),
        ("from" = i64, Query, description = "from"),
        ("size" = i64, Query, description = "size"),
        ("start_time" = Option<i64>, Query, description = "Caller range start in microseconds; optional, must be supplied together with end_time. Turns are found in the union of this range and the indexed session range, which is never narrowed; each returned turn's spans may be read from that turn's own indexed range."),
        ("end_time" = Option<i64>, Query, description = "Caller range end in microseconds; optional, must be supplied together with start_time"),
        ("hint_ts" = Option<i64>, Query, description = "Optional time hint in microseconds for the session time index lookup"),
        ("timeout" = Option<i64>, Query, description = "timeout, seconds"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::PaginatedResponse),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get per-turn trace summaries for a single LLM session by session_id. Each turn's prompt is its last user message; check is_partial for incomplete results.", "category": "traces"})),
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
                        is_partial: Some(false),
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
    let mut searcher = SessionSearch {
        endpoint: "/api/org/traces/session/details",
        trace_id: &trace_id,
        org_id: &org_id,
        user_id,
        cache: CacheMode::from_flags(get_use_cache_from_request(&query), false),
        http_span,
        start,
        missing: Missing::default(),
    };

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

    if let Some(index) = &index_result {
        searcher.missing.note_index(index);
    }
    let coverage_start = match (caller_range, index_result.as_ref()) {
        (Some(_), Some(index)) if !index.partial => {
            infra::db::trace_time_index::get_or_create_coverage_start()
                .await
                .ok()
        }
        _ => None,
    };
    let legacy_needed = legacy_scan_needed(caller_range, index_result.as_ref(), coverage_start);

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

        let resp_search = match searcher.run(&req, "get session details trace ids").await {
            Ok(res) => res,
            Err(response) => return response,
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
        let function_error = searcher.missing.function_error("");
        let is_partial = searcher.missing.partial;
        return MetaHttpResponse::json(PaginatedResponse {
            took: 0,
            total,
            from,
            size,
            hits: vec![],
            trace_id,
            function_error,
            is_partial: Some(is_partial),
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

    let page_range = session_page_range(
        effective_range,
        index_result.as_ref(),
        legacy_needed,
        &trace_ids,
    );
    req.query.start_time = page_range.start_time;
    // The index range is a closed interval; searches are half-open.
    req.query.end_time = page_range.end_time.saturating_add(1);

    let hits = match fetch_session_trace_hits(
        &mut searcher,
        &req,
        &trace_ids,
        &stream_name,
        &validated,
        has_ref_parent_id,
        has_infer,
    )
    .await
    {
        Ok(hits) => hits,
        Err(response) => return response,
    };

    let time = searcher.record("200");
    let function_error = searcher.missing.function_error("");
    let is_partial = searcher.missing.partial;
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
        function_error,
        is_partial: Some(is_partial),
    })
}

/// The legacy scan covers what the index cannot: traces ingested before coverage, or missed by
/// a partial index read. Only a complete index read over a range inside coverage replaces it.
fn legacy_scan_needed(
    caller_range: Option<super::time_index::TraceTimeRange>,
    index: Option<&super::time_index::SessionTimeIndexResult>,
    coverage_start: Option<i64>,
) -> bool {
    match (caller_range, index) {
        (None, _) => false,
        (Some(caller), Some(index)) if !index.partial => {
            coverage_start.is_none_or(|start| caller.start_time < start)
        }
        (Some(_), _) => true,
    }
}

/// Where the index alone answered the session it holds each turn's own range, so the spans are
/// read from the range of this page's turns instead of the whole effective range.
fn session_page_range(
    effective_range: super::time_index::TraceTimeRange,
    index: Option<&super::time_index::SessionTimeIndexResult>,
    legacy_needed: bool,
    trace_ids: &[String],
) -> super::time_index::TraceTimeRange {
    index
        .filter(|index| !legacy_needed && !index.partial)
        .and_then(|index| {
            let none = None::<super::time_index::TraceTimeRange>;
            trace_ids.iter().try_fold(none, |range, trace_id| {
                let turn = *index.traces.get(trace_id)?;
                Some(super::time_index::union_ranges(range, Some(turn)))
            })
        })
        .flatten()
        .unwrap_or(effective_range)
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

/// `req` carries the time range and options every query of the page runs with.
async fn fetch_session_trace_hits(
    searcher: &mut SessionSearch<'_>,
    req: &config::meta::search::Request,
    trace_ids: &[String],
    stream_name: &str,
    validated: &super::schema_compat::ValidatedLlmSchema,
    has_ref_parent_id: bool,
    has_infer: bool,
) -> Result<Vec<SessionTraceResponseItem>, Response> {
    let trace_id_predicate = traces::session::trace_id_predicate(trace_ids);
    let service_key_expr = if has_infer {
        "COALESCE(infer_service_name, service_name)"
    } else {
        "service_name"
    };
    let mut details_req = req.clone();
    details_req.query.sql = build_session_trace_details_sql(
        stream_name,
        validated,
        has_ref_parent_id,
        service_key_expr,
        &trace_id_predicate,
    );
    details_req.query.from = 0;
    details_req.query.size = trace_ids.len() as i64;
    let details = searcher
        .run(&details_req, "get session details trace aggregates")
        .await?;

    let mut traces_data: HashMap<String, SessionTraceResponseItem> =
        HashMap::with_capacity(details.hits.len());
    // A single-service trace already lists its service from the aggregates.
    let mut multi_service_traces: Vec<String> = Vec::new();
    let mut multi_service_rows = 0;
    for item in details.hits {
        let Some((tid, service_count, hit)) = build_session_trace_response_item(&item) else {
            continue;
        };
        if service_count > 1 {
            multi_service_traces.push(tid.clone());
            multi_service_rows += service_count;
        }
        traces_data.insert(tid, hit);
    }
    let services = if multi_service_traces.is_empty() {
        Vec::new()
    } else {
        let svc_type_select = if has_infer {
            ", max(infer_service_type) AS service_type"
        } else {
            ""
        };
        let mut services_req = req.clone();
        services_req.query.sql = build_session_service_breakdown_sql(
            stream_name,
            service_key_expr,
            svc_type_select,
            &traces::session::trace_id_predicate(&multi_service_traces),
        );
        services_req.query.from = 0;
        services_req.query.size = multi_service_rows;
        searcher
            .run(&services_req, "get session details services")
            .await?
            .hits
    };

    for item in services {
        let Some(trace) = item
            .get("trace_id")
            .and_then(|v| v.as_str())
            .and_then(|tid| traces_data.get_mut(tid))
        else {
            continue;
        };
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
        trace.service_name.push(SessionTraceServiceNameItem {
            service_name: svc_name,
            count: svc_count.try_into().unwrap_or_default(),
            duration: svc_duration,
            service_type: svc_type,
        });
    }

    // A turn whose last user message holds no text (a tool result, an image) was cut past
    // its request, so its prompt is read whole.
    let textless: Vec<String> = trace_ids
        .iter()
        .filter(|tid| {
            let turn = traces_data.get(*tid);
            let prompt = turn.and_then(|turn| turn.gen_ai_input_messages.as_ref());
            prompt.is_some_and(cut_lost_the_text)
        })
        .cloned()
        .collect();
    if !textless.is_empty() {
        let mut prompts_req = req.clone();
        prompts_req.query.sql = build_session_trace_prompts_sql(
            stream_name,
            validated,
            &traces::session::trace_id_predicate(&textless),
        );
        prompts_req.query.from = 0;
        prompts_req.query.size = textless.len() as i64;
        let prompts = searcher
            .run(&prompts_req, "get session details whole prompts")
            .await?;
        for mut hit in prompts.hits {
            let prompt = hit.get_mut("gen_ai_input_messages").map(json::Value::take);
            let turn = hit.get("trace_id").and_then(json::Value::as_str);
            let turn = turn.and_then(|tid| traces_data.get_mut(tid));
            if let (Some(turn), Some(prompt)) = (turn, prompt)
                && !prompt.is_null()
            {
                turn.gen_ai_input_messages = Some(prompt);
            }
        }
    }

    Ok(trace_ids
        .iter()
        .filter_map(|tid| traces_data.remove(tid))
        .collect())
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

/// Each named trace's first prompt, whole, picked as the details query picks the one it cuts.
fn build_session_trace_prompts_sql(
    stream_name: &str,
    validated: &super::schema_compat::ValidatedLlmSchema,
    trace_id_predicate: &str,
) -> String {
    let column = input_messages_column(validated);
    format!(
        "SELECT trace_id, FIRST_VALUE({column} {FIRST_SPAN_ORDER}) \
         FILTER (WHERE {column} IS NOT NULL AND {column} != '') as gen_ai_input_messages \
         FROM {} WHERE {trace_id_predicate} \
         GROUP BY trace_id",
        traces::session::quote_identifier(stream_name)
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
    let outcome_selects =
        TurnOutcome::new(has_ref_parent_id, validated.has_operation_name).trace_selects();
    let trace_selects = format!(
        "count(*) AS span_count, \
         sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) AS error_count, \
         {outcome_selects}, \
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
                // Cut at the scan: a turn's prompt carries the whole conversation so far.
                format!(
                    "FIRST_VALUE({} {FIRST_SPAN_ORDER}) FILTER (WHERE {present})",
                    turn_request_expr("gen_ai_input_messages")
                ),
                // The page picks the session agent's harness patterns from its turns' agents.
                format!("{} as agent_name, ", trace_agent_expr(present)),
            )
        } else {
            ("''".to_string(), String::new())
        };
        let usage_selects = TraceUsage::new(validated.has_operation_name)
            .sum("gen_ai_usage_input_tokens", "gen_ai_usage_details_input")
            .sum("gen_ai_usage_output_tokens", "gen_ai_usage_details_output")
            .optional_sum(
                validated.has_total_tokens,
                "gen_ai_usage_total_tokens",
                "gen_ai_usage_details_total",
            )
            .sum("gen_ai_usage_cost", "gen_ai_usage_cost_details")
            .optional_sum(
                validated.has_cache_read_input_tokens,
                "gen_ai_usage_cache_read_input_tokens",
                "gen_ai_usage_cache_read_input_tokens",
            )
            .optional_sum(
                validated.has_cache_creation_input_tokens,
                "gen_ai_usage_cache_creation_input_tokens",
                "gen_ai_usage_cache_creation_input_tokens",
            )
            .optional_sum(
                validated.has_cost_cache_read_input,
                "gen_ai_usage_cost_cache_read_input",
                "gen_ai_usage_cost_cache_read_input",
            )
            .optional_sum(
                validated.has_cost_cache_creation_input,
                "gen_ai_usage_cost_cache_creation_input",
                "gen_ai_usage_cost_cache_creation_input",
            )
            .optional_sum(
                validated.has_cost_estimated_without_cache,
                "gen_ai_usage_cost_estimated_without_cache",
                "gen_ai_usage_cost_estimated_without_cache",
            )
            .optional_sum(
                validated.has_cost_cache_read_savings,
                "gen_ai_usage_cost_cache_read_savings",
                "gen_ai_usage_cost_cache_read_savings",
            )
            .optional_sum(
                validated.has_cost_net_cache_impact,
                "gen_ai_usage_cost_net_cache_impact",
                "gen_ai_usage_cost_net_cache_impact",
            )
            .selects();
        let unpriced_selects = validated.unpriced_selects();
        format!(
            "SELECT trace_id, min({TIMESTAMP_COL_NAME}) as zo_sql_timestamp, \
            min(start_time) as trace_start_time, max(end_time) as trace_end_time, \
            (max(end_time) - min(start_time)) as zo_sql_duration, \
            {usage_selects}, \
            {unpriced_selects}, \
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
            format!(
                "FIRST_VALUE({} {FIRST_SPAN_ORDER}) \
                 FILTER (WHERE llm_input IS NOT NULL AND llm_input != '')",
                turn_request_expr("llm_input")
            )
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
    let TraceVerdict {
        turn_failed,
        last_call_failed,
        failed_calls,
    } = TraceVerdict::from_row(item);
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
        turn_failed,
        last_call_failed,
        failed_calls,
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
        gen_ai_input_messages: item.get("gen_ai_input_messages").cloned(),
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
             FIRST_VALUE(NULLIF(gen_ai_agent_name, '') {FIRST_SPAN_ORDER}) \
             FILTER (WHERE {message_present}), \
             FIRST_VALUE(gen_ai_agent_name {FIRST_SPAN_ORDER}) \
             FILTER (WHERE gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != '')\
             )"
    )
}

/// The roles a user's message carries; LangChain names it `human`.
const USER_ROLES: [&str; 2] = ["user", "human"];

/// The prompt's first user message as a one-message prompt, or the prompt whole when it has
/// none: readers parse the shape they already know, and no prompt shape loses its text.
fn first_user_message_expr(column: &str) -> String {
    user_message_expr(column, 0)
}

/// The prompt's last user message, shaped like [`first_user_message_expr`]. A turn's first
/// prompt carries the conversation so far; its last user message is the turn's request.
fn turn_request_expr(column: &str) -> String {
    user_message_expr(column, -1)
}

/// [`turn_request_expr`] without the whole-prompt fallback: NULL when the prompt has no user
/// message, so a list of traces never carries a whole prompt.
pub(super) fn turn_request_or_null_expr(column: &str) -> String {
    user_message_match_expr(column, -1)
}

fn user_message_expr(column: &str, index: i64) -> String {
    format!(
        "COALESCE({}, {column})",
        user_message_match_expr(column, index)
    )
}

/// One scan matches any user role, in any case, in array order; NULL when none matches.
fn user_message_match_expr(column: &str, index: i64) -> String {
    let roles = USER_ROLES.map(|role| format!("'{role}'")).join(", ");
    format!("'[' || {JSON_ARRAY_FIND_UDF_NAME}({column}, 'role', array[{roles}], {index}) || ']'")
}

/// Whether a prompt cut at a user message lost the text it was cut for: the message it
/// starts at holds none (an image, a tool result), so one outside the cut may hold it.
fn cut_lost_the_text(prompt: &json::Value) -> bool {
    let parsed = match prompt {
        json::Value::String(text) => json::from_str::<json::Value>(text).ok(),
        _ => None,
    };
    let messages = parsed.as_ref().unwrap_or(prompt);
    let starts_at_user = messages
        .as_array()
        .and_then(|messages| messages.first())
        .and_then(|message| message.get("role"))
        .and_then(json::Value::as_str)
        .is_some_and(|role| {
            USER_ROLES
                .iter()
                .any(|user| role.eq_ignore_ascii_case(user))
        });
    starts_at_user && extract_first_user_message(messages, 1).is_none()
}

/// A trace's usage: the sum over its LLM-call spans, or over its agent spans when those
/// calls report none. One aggregate over the trace's spans, so it runs where they are
/// stored. An agent that reports the usage of the agents it calls is counted with them.
pub(super) fn usage_rule(column: &str, has_operation_name: bool) -> String {
    let llm_sum = super::schema_compat::usage_sum_expr(column, has_operation_name);
    if !has_operation_name {
        return llm_sum;
    }
    format!("COALESCE(NULLIF({llm_sum}, 0), sum(CASE WHEN {AGENT_SPAN} THEN {column} END), 0)")
}

/// The spans the usage rule falls back to.
const AGENT_SPAN: &str = "gen_ai_operation_name = 'invoke_agent'";

/// The usage columns of a per-trace query, each read by [`usage_rule`].
struct TraceUsage {
    has_operation_name: bool,
    /// `(source column, output alias)` of each usage sum.
    sums: Vec<(&'static str, &'static str)>,
    /// Aliases of the usage columns the stream lacks, read as zero.
    missing: Vec<&'static str>,
}

impl TraceUsage {
    fn new(has_operation_name: bool) -> Self {
        Self {
            has_operation_name,
            sums: Vec::new(),
            missing: Vec::new(),
        }
    }

    fn sum(mut self, column: &'static str, alias: &'static str) -> Self {
        self.sums.push((column, alias));
        self
    }

    /// A column the stream may lack; its alias then reads zero.
    fn optional_sum(mut self, present: bool, column: &'static str, alias: &'static str) -> Self {
        if present {
            self.sums.push((column, alias));
        } else {
            self.missing.push(alias);
        }
        self
    }

    /// The select list: each column's usage as its alias.
    fn selects(&self) -> String {
        let sums = self.sums.iter().map(|(column, alias)| {
            format!("{} as {alias}", usage_rule(column, self.has_operation_name))
        });
        let zeros = self.missing.iter().map(|alias| format!("0 as {alias}"));
        sums.chain(zeros).collect::<Vec<_>>().join(", ")
    }
}

/// A turn failed when its root span or its last LLM call failed; every other failed span
/// is a failed call. Each read is one aggregate over the trace's spans.
#[derive(Debug, Clone, Copy)]
struct TurnOutcome {
    has_ref_parent_id: bool,
    has_operation_name: bool,
}

impl TurnOutcome {
    const fn new(has_ref_parent_id: bool, has_operation_name: bool) -> Self {
        Self {
            has_ref_parent_id,
            has_operation_name,
        }
    }

    fn root(self) -> Option<&'static str> {
        self.has_ref_parent_id
            .then_some("(reference_parent_span_id IS NULL OR reference_parent_span_id = '')")
    }

    /// Without a parent column no span is known to be the root.
    fn not_root(self) -> &'static str {
        if self.has_ref_parent_id {
            "(reference_parent_span_id IS NOT NULL AND reference_parent_span_id != '')"
        } else {
            "TRUE"
        }
    }

    /// Spans with no operation name are tools or plain spans here, never LLM calls.
    fn llm_call(self) -> Option<String> {
        self.has_operation_name.then(|| {
            let ops = config::meta::traces::GENERATION_GEN_AI_OPERATIONS
                .iter()
                .map(|op| format!("'{op}'"))
                .collect::<Vec<_>>()
                .join(", ");
            format!("gen_ai_operation_name IN ({ops})")
        })
    }

    /// `root_failed` and `last_call_failed`, 1 or 0, of one trace. A root that is itself the
    /// LLM call counts only as the root, so it is never subtracted from the failed calls.
    fn failure_selects(self) -> String {
        let root_failed = match self.root() {
            Some(root) => {
                format!("max(CASE WHEN span_status = 'ERROR' AND {root} THEN 1 ELSE 0 END)")
            }
            None => "0".to_string(),
        };
        let last_call_failed = match self.llm_call() {
            Some(llm) => format!(
                "COALESCE(FIRST_VALUE(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END \
                 ORDER BY end_time DESC, span_id DESC) FILTER (WHERE {llm} AND {}), 0)",
                self.not_root()
            ),
            None => "0".to_string(),
        };
        format!("{root_failed} AS root_failed, {last_call_failed} AS last_call_failed")
    }

    /// [`Self::failure_selects`] plus `non_root_errors`; failed calls are
    /// `non_root_errors - last_call_failed`.
    fn trace_selects(self) -> String {
        format!(
            "{}, sum(CASE WHEN span_status = 'ERROR' AND {} THEN 1 ELSE 0 END) AS non_root_errors",
            self.failure_selects(),
            self.not_root()
        )
    }

    /// A failed span that may have failed its turn; `None` when no span can.
    fn may_fail_turn(self) -> Option<String> {
        let spans: Vec<String> = self
            .root()
            .map(str::to_string)
            .into_iter()
            .chain(self.llm_call())
            .collect();
        (!spans.is_empty()).then(|| format!("span_status = 'ERROR' AND ({})", spans.join(" OR ")))
    }
}

/// One trace's turn, read from the columns of [`TurnOutcome::trace_selects`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct TraceVerdict {
    turn_failed: bool,
    last_call_failed: bool,
    /// Failed spans other than the one that failed the turn.
    failed_calls: i64,
}

impl TraceVerdict {
    fn from_row(row: &json::Value) -> Self {
        let flag = |key: &str| json::get_int_value(row.get(key).unwrap_or_default());
        let last_call_failed = flag("last_call_failed");
        Self {
            turn_failed: flag("root_failed") == 1 || last_call_failed == 1,
            last_call_failed: last_call_failed == 1,
            failed_calls: (flag("non_root_errors") - last_call_failed).max(0),
        }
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

/// Hard cap on the list search `keyword`, in characters. Longer input is
/// truncated, never rejected; the UI applies the same cap before sending.
const SESSION_SEARCH_MAX_LEN: usize = 256;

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

#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub(super) struct LatestSessionSearch {
    pub(super) keyword: Option<String>,
    pub(super) user_id: Option<String>,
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

impl Default for LatestSessionSort {
    fn default() -> Self {
        Self {
            field: LatestSessionSortField::EndTime,
            order: LatestSessionSortOrder::Desc,
        }
    }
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

/// The Status sort's rank: 2 failed, 1 failed calls only, 0 clean. A last-call failure needs
/// per-trace grouping, which the page query lacks, so the failed sessions are read first.
#[derive(Debug, Clone, PartialEq, Eq)]
enum StatusRank {
    /// The window's failed sessions.
    Failed(Vec<String>),
    /// Too many sessions to read: one with a span that may have failed a turn ranks as failed.
    MayFail(String),
}

impl StatusRank {
    fn sql(&self, session_id_col: &str) -> String {
        const ANY_ERROR: &str = "max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END)";
        match self {
            Self::Failed(failed) if failed.is_empty() => ANY_ERROR.to_string(),
            Self::Failed(failed) => format!(
                "CASE WHEN {session_id_col} IN ({}) THEN 2 ELSE {ANY_ERROR} END",
                quoted_list(failed)
            ),
            Self::MayFail(may_fail) => format!(
                "max(CASE WHEN {may_fail} THEN 2 WHEN span_status = 'ERROR' THEN 1 ELSE 0 END)"
            ),
        }
    }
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
pub(super) fn input_messages_column(
    validated: &super::schema_compat::ValidatedLlmSchema,
) -> &'static str {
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

fn build_latest_session_page_sql(
    stream_name: &str,
    filter: &str,
    search: &LatestSessionSearch,
    sort: &LatestSessionSort,
    status: &StatusRank,
    validated: &super::schema_compat::ValidatedLlmSchema,
) -> String {
    let session_id_col = validated.columns.session_id;
    let filter = normalize_latest_session_filter(filter, stream_name, session_id_col);
    // Separate checks: SDKs put `user.id` on the agent span, messages on its chat child.
    let checks: Vec<String> = std::iter::once(filter)
        .filter(|filter| !filter.is_empty())
        .chain(search.predicates(validated))
        .map(|condition| format!("max(CASE WHEN {condition} THEN 1 ELSE 0 END) = 1"))
        .collect();
    let membership_filter = if checks.is_empty() {
        String::new()
    } else {
        format!(" HAVING {}", checks.join(" AND "))
    };
    let direction = sort.order.sql();
    let (sort_projection, order_by) =
        match latest_session_sort_expression(sort.field, status, validated) {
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
    let stream_ident = traces::session::quote_identifier(stream_name);
    // `first_ts`/`last_ts` hand the time range of the page's spans to the summary query.
    format!(
        "SELECT {session_id_col} as session_id, \
         max(end_time) as session_last_activity{sort_projection}, \
         min({TIMESTAMP_COL_NAME}) as first_ts, max({TIMESTAMP_COL_NAME}) as last_ts \
         FROM {stream_ident} \
         WHERE {session_id_col} IS NOT NULL AND {session_id_col} != '' \
         GROUP BY {session_id_col}{membership_filter} \
         ORDER BY {order_by}"
    )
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

/// The session-level value a sort ranks by; `None` ranks by last activity alone.
fn latest_session_sort_expression(
    field: LatestSessionSortField,
    status: &StatusRank,
    validated: &super::schema_compat::ValidatedLlmSchema,
) -> Option<String> {
    if let Some(column) = latest_session_usage_sort_column(field, validated) {
        // One rule over the session's spans; the summary sums the rule per trace instead.
        let usage = usage_rule(column, validated.has_operation_name);
        return Some(format!("COALESCE({usage}, 0)"));
    }
    match field {
        LatestSessionSortField::EndTime => None,
        LatestSessionSortField::UserId => {
            Some(format!("min(NULLIF({}, ''))", validated.columns.user_id))
        }
        LatestSessionSortField::TraceCount => Some("count(DISTINCT trace_id)".to_string()),
        LatestSessionSortField::Duration => Some(
            "CASE WHEN max(end_time) > min(start_time) \
             THEN max(end_time) - min(start_time) ELSE 0 END"
                .to_string(),
        ),
        // Only a stream without a total-tokens column lands here.
        LatestSessionSortField::TotalTokens | LatestSessionSortField::Cost => Some("0".to_string()),
        LatestSessionSortField::Status => Some(status.sql(validated.columns.session_id)),
    }
}

/// The window's traces with a failed span that may have failed their turn, with or without
/// the session id; only those spans are scanned into groups.
fn build_status_candidates_sql(stream_name: &str, may_fail: &str) -> String {
    format!(
        "SELECT trace_id FROM {} WHERE {may_fail} GROUP BY trace_id",
        traces::session::quote_identifier(stream_name)
    )
}

/// The sessions of the named traces whose turn failed, judged on all spans of each trace.
fn build_failed_sessions_sql(
    stream_name: &str,
    session_id_col: &str,
    trace_ids: &[String],
    outcome: TurnOutcome,
) -> String {
    format!(
        "SELECT session_id FROM (SELECT trace_id, max(NULLIF({session_id_col}, '')) AS session_id, {} \
         FROM {} WHERE {} GROUP BY trace_id) \
         WHERE session_id IS NOT NULL AND (root_failed = 1 OR last_call_failed = 1) \
         GROUP BY session_id",
        outcome.failure_selects(),
        traces::session::quote_identifier(stream_name),
        traces::session::trace_id_predicate(trace_ids)
    )
}

/// Each named trace's verdict, read over all of its spans.
fn build_trace_verdicts_sql(
    stream_name: &str,
    trace_ids: &[String],
    outcome: TurnOutcome,
) -> String {
    format!(
        "SELECT trace_id, {} FROM {} WHERE {} GROUP BY trace_id",
        outcome.trace_selects(),
        traces::session::quote_identifier(stream_name),
        traces::session::trace_id_predicate(trace_ids)
    )
}

fn quoted_list(values: &[String]) -> String {
    values
        .iter()
        .map(|value| config::utils::sql::quote_sql_string(value))
        .collect::<Vec<_>>()
        .join(",")
}

fn build_latest_sessions_sql(
    stream_name: &str,
    session_ids: &[String],
    validated: &super::schema_compat::ValidatedLlmSchema,
) -> String {
    let session_id_col = validated.columns.session_id;
    let user_id_col = validated.columns.user_id;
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

    let usage_selects = TraceUsage::new(validated.has_operation_name)
        .sum(input_tokens_col, "gen_ai_usage_input_tokens")
        .sum(output_tokens_col, "gen_ai_usage_output_tokens")
        .optional_sum(
            validated.has_total_tokens,
            total_tokens_col,
            "gen_ai_usage_total_tokens",
        )
        .sum(cost_col, "gen_ai_usage_cost")
        .optional_sum(
            validated.has_cache_read_input_tokens,
            "gen_ai_usage_cache_read_input_tokens",
            "gen_ai_usage_cache_read_input_tokens",
        )
        .optional_sum(
            validated.has_cache_creation_input_tokens,
            "gen_ai_usage_cache_creation_input_tokens",
            "gen_ai_usage_cache_creation_input_tokens",
        )
        .optional_sum(
            validated.has_cost_cache_read_input,
            "gen_ai_usage_cost_cache_read_input",
            "gen_ai_usage_cost_cache_read_input",
        )
        .optional_sum(
            validated.has_cost_cache_creation_input,
            "gen_ai_usage_cost_cache_creation_input",
            "gen_ai_usage_cost_cache_creation_input",
        )
        .optional_sum(
            validated.has_cost_estimated_without_cache,
            "gen_ai_usage_cost_estimated_without_cache",
            "gen_ai_usage_cost_estimated_without_cache",
        )
        .optional_sum(
            validated.has_cost_cache_read_savings,
            "gen_ai_usage_cost_cache_read_savings",
            "gen_ai_usage_cost_cache_read_savings",
        )
        .optional_sum(
            validated.has_cost_net_cache_impact,
            "gen_ai_usage_cost_net_cache_impact",
            "gen_ai_usage_cost_net_cache_impact",
        )
        .selects();
    // Only the prompt's first user message is aggregated: the prompt whole would hold
    // megabytes of conversation per trace in the hash table.
    let (first_message_expr, session_first_message_expr) = if validated.has_input_messages {
        first_prompt_selects(
            input_messages_col,
            &first_user_message_expr(input_messages_col),
        )
    } else {
        (
            "'' as gen_ai_input_messages".to_string(),
            "'' as gen_ai_input_messages",
        )
    };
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
            "FIRST_VALUE(agent_name ORDER BY first_message_time ASC, trace_id ASC) \
                 FILTER (WHERE first_message_time IS NOT NULL) as agent_name, "
                .to_string(),
        )
    } else {
        // No first message, so no harness text to hide.
        (String::new(), String::new())
    };

    // The session filter sits in the scan, so only the page's sessions are grouped.
    // Each inner row is one session and trace, so count(*) is the trace count.
    let per_trace = format!(
        "SELECT {session_id_col} as session_id, trace_id, {agent_name_expr}\
         min(start_time) as start_time, \
         max(end_time) as end_time, \
         {usage_selects}, \
         {unpriced_selects}, \
         sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) as error_count, \
         array_agg(DISTINCT {user_id_col}) \
             FILTER (WHERE {user_id_col} IS NOT NULL AND {user_id_col} != '') as user_ids, \
         {first_message_expr} \
         FROM {stream_ident} \
         WHERE {session_id_col} IN ({session_ids_sql}) \
         GROUP BY {session_id_col}, trace_id"
    );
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
         array_agg(trace_id) as trace_ids, \
         array_distinct(flatten(array_agg(user_ids))) as user_ids, \
         {session_first_message_expr} \
         FROM ({per_trace}) \
         GROUP BY session_id"
    )
}

/// The per-trace and the per-session select of a session's first prompt; `prompt` is what
/// each trace keeps of it.
fn first_prompt_selects(column: &str, prompt: &str) -> (String, &'static str) {
    let present = format!("{column} IS NOT NULL AND {column} != ''");
    (
        format!(
            "FIRST_VALUE({prompt} {FIRST_SPAN_ORDER}) \
             FILTER (WHERE {present}) as gen_ai_input_messages, \
             min(start_time) FILTER (WHERE {present}) as first_message_time"
        ),
        // A first message span without a user message still names the session's first.
        "FIRST_VALUE(gen_ai_input_messages ORDER BY first_message_time ASC, trace_id ASC) \
         FILTER (WHERE first_message_time IS NOT NULL) as gen_ai_input_messages",
    )
}

/// Each named session's first prompt, whole, picked as the summary query picks the one it
/// cuts.
fn build_session_first_prompts_sql(
    stream_name: &str,
    session_ids: &[String],
    validated: &super::schema_compat::ValidatedLlmSchema,
) -> String {
    let session_id_col = validated.columns.session_id;
    let column = input_messages_column(validated);
    let (trace_prompt, session_prompt) = first_prompt_selects(column, column);
    let session_ids_sql = session_ids
        .iter()
        .map(|session_id| config::utils::sql::quote_sql_string(session_id))
        .collect::<Vec<_>>()
        .join(",");
    format!(
        "SELECT session_id, {session_prompt} \
         FROM (SELECT {session_id_col} as session_id, trace_id, {trace_prompt} \
         FROM {} \
         WHERE {session_id_col} IN ({session_ids_sql}) \
         GROUP BY {session_id_col}, trace_id) \
         GROUP BY session_id",
        traces::session::quote_identifier(stream_name)
    )
}

/// Puts each whole prompt in place of the cut one of the hit with the same session id.
fn replace_prompts(hits: &mut [json::Value], whole: Vec<json::Value>) {
    let mut prompts: HashMap<String, json::Value> = whole
        .into_iter()
        .filter_map(|mut hit| {
            let prompt = hit.get_mut("gen_ai_input_messages")?.take();
            Some((hit.get("session_id")?.as_str()?.to_string(), prompt))
        })
        .collect();
    for hit in hits {
        let session = hit.get("session_id").and_then(json::Value::as_str);
        let whole = session.and_then(|session| prompts.remove(session));
        if let (Some(whole), Some(hit)) = (whole, hit.as_object_mut())
            && !whole.is_null()
        {
            hit.insert("gen_ai_input_messages".to_string(), whole);
        }
    }
}

#[derive(Default)]
struct SessionReadRules {
    harness: HashMap<String, Vec<config::meta::gen_ai::CompiledHarnessPattern>>,
    title: config::meta::gen_ai::SessionTitleMode,
}

impl SessionReadRules {
    async fn for_org(org_id: &str) -> Self {
        let config = db::system_settings::get_saved_gen_ai_agent_mapping_config(org_id).await;
        Self {
            harness: harness_by_agent(&config.harness_patterns),
            title: config.session_title,
        }
    }
}

/// Save refuses duplicate agents; for older stored duplicates the first rule wins.
fn harness_by_agent(
    rules: &[config::meta::gen_ai::HarnessPatternRule],
) -> HashMap<String, Vec<config::meta::gen_ai::CompiledHarnessPattern>> {
    let mut harness = HashMap::with_capacity(rules.len());
    for r in rules {
        harness
            .entry(r.agent.clone())
            .or_insert_with(|| config::meta::gen_ai::compile_harness_patterns(&r.patterns));
    }
    harness
}

const FIRST_MESSAGE_LEN: usize = 400;
const SESSION_TITLE_LEN: usize = 60;

fn normalize_latest_session_hits(
    mut hits: Vec<json::Value>,
    session_ids: &[String],
    rules: &SessionReadRules,
) -> Vec<json::Value> {
    for hit in &mut hits {
        let patterns = hit
            .get("agent_name")
            .and_then(|value| value.as_str())
            .and_then(|agent| rules.harness.get(agent));
        // Hide harness text before the cut, or a long wrapper pushes the request past it.
        let full = hit.get("gen_ai_input_messages").and_then(|value| {
            extract_first_user_message(
                value,
                if patterns.is_some() {
                    usize::MAX
                } else {
                    FIRST_MESSAGE_LEN
                },
            )
        });
        let (first_user_message, hidden, only) = match (full, patterns) {
            (Some(text), Some(patterns)) => {
                let stripped = config::meta::gen_ai::strip_harness(&text, patterns);
                (
                    truncate_message(stripped.text, FIRST_MESSAGE_LEN),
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
            continue;
        };

        hit.remove("zo_sql_timestamp");
        hit.remove("gen_ai_input_messages");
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

        if let Some(json::Value::Array(user_ids)) = hit.get_mut("user_ids") {
            user_ids.retain(|value| value.as_str().is_some_and(|value| !value.is_empty()));
            user_ids.sort_by(|left, right| left.as_str().cmp(&right.as_str()));
            user_ids.dedup();
        }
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

#[derive(Debug, Serialize)]
struct SessionTraceResponseItem {
    trace_id: String,
    user_ids: Vec<String>,
    start_time: i64,
    end_time: i64,
    duration: i64,
    spans: [u16; 2],
    /// The root span or the last LLM call failed.
    turn_failed: bool,
    /// The last LLM call that is not the root failed.
    last_call_failed: bool,
    /// Failed spans other than the one that failed the turn.
    failed_calls: i64,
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

fn truncate_message(value: String, max_len: usize) -> Option<String> {
    if value.trim().is_empty() {
        return None;
    }
    Some(value.chars().take(max_len).collect())
}

fn content_value_to_text(value: &json::Value) -> Option<String> {
    match value {
        json::Value::Null => None,
        json::Value::Bool(value) => Some(value.to_string()),
        json::Value::Number(value) => Some(value.to_string()),
        json::Value::String(value) => (!value.trim().is_empty()).then(|| value.to_string()),
        json::Value::Array(values) => {
            let parts: Vec<String> = values.iter().filter_map(content_value_to_text).collect();
            (!parts.is_empty()).then(|| parts.join("\n"))
        }
        json::Value::Object(value) => {
            if let Some(part_type) = value.get("type").and_then(|value| value.as_str()) {
                // OpenAI Responses names a user's text part `input_text`.
                if part_type == "text" || part_type == "input_text" {
                    return value
                        .get("content")
                        .or_else(|| value.get("text"))
                        .and_then(content_value_to_text);
                }
                return None;
            }

            value
                .get("text")
                .or_else(|| value.get("content"))
                .or_else(|| value.get("parts"))
                .and_then(content_value_to_text)
        }
    }
}

fn any_value_to_text(value: &json::Value) -> Option<String> {
    content_value_to_text(value).or_else(|| match value {
        json::Value::Null => None,
        json::Value::Array(value) if value.is_empty() => None,
        json::Value::Object(value) if value.is_empty() => None,
        _ => json::to_string(value).ok(),
    })
}

/// Extract the first user message from an OTEL `gen_ai_input_messages` AnyValue.
pub(super) fn extract_first_user_message(value: &json::Value, max_len: usize) -> Option<String> {
    match value {
        json::Value::Null => None,
        json::Value::String(value) => match json::from_str::<json::Value>(value) {
            Ok(json::Value::String(parsed)) => truncate_message(parsed, max_len),
            Ok(parsed) => extract_first_user_message(&parsed, max_len),
            Err(_) => truncate_message(value.to_string(), max_len),
        },
        json::Value::Array(values) => {
            let contains_messages = values.iter().any(|value| {
                value
                    .as_object()
                    .is_some_and(|value| value.contains_key("role"))
            });

            if contains_messages {
                for message in values {
                    let Some(message) = message.as_object() else {
                        continue;
                    };
                    let role = message
                        .get("role")
                        .and_then(|value| value.as_str())
                        .unwrap_or("");
                    if !role.eq_ignore_ascii_case("user") && !role.eq_ignore_ascii_case("human") {
                        continue;
                    }

                    if let Some(content) = message
                        .get("content")
                        .or_else(|| message.get("text"))
                        .or_else(|| message.get("parts"))
                        .and_then(content_value_to_text)
                        .and_then(|value| truncate_message(value, max_len))
                    {
                        return Some(content);
                    }
                }
                return None;
            }

            any_value_to_text(value).and_then(|value| truncate_message(value, max_len))
        }
        json::Value::Object(value) => {
            if let Some(messages) = value.get("messages").or_else(|| value.get("contents")) {
                return extract_first_user_message(messages, max_len);
            }

            if let Some(role) = value.get("role").and_then(|value| value.as_str())
                && !role.eq_ignore_ascii_case("user")
                && !role.eq_ignore_ascii_case("human")
            {
                return None;
            }

            any_value_to_text(&json::Value::Object(value.clone()))
                .and_then(|value| truncate_message(value, max_len))
        }
        json::Value::Bool(_) | json::Value::Number(_) => {
            any_value_to_text(value).and_then(|value| truncate_message(value, max_len))
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    // The agent's harness text is hidden before the 400-character cut.
    #[test]
    fn session_hits_hide_the_agents_harness_text_and_take_a_title() {
        let wrapper = format!("<system-reminder>{}</system-reminder>", "x".repeat(600));
        // The summary query hands over the first user message as a one-message prompt.
        let messages = json!([{"role": "user", "content": format!("{wrapper}\nFix the Thread durations in the trace view please")}]).to_string();
        let hits = vec![
            json!({"session_id": "a", "agent_name": "omp", "gen_ai_input_messages": messages.clone()}),
            json!({"session_id": "b", "agent_name": "support-bot", "gen_ai_input_messages": messages}),
            json!({"session_id": "c", "agent_name": "omp", "gen_ai_input_messages": r#"[{"role":"user","content":"<job>nightly</job>"}]"#}),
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

        let (_, service_count, hit) = build_session_trace_response_item(&item).unwrap();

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
                "COALESCE(FIRST_VALUE(NULLIF(gen_ai_agent_name, '') \
                 ORDER BY start_time ASC, span_id ASC) \
                 FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != ''), \
                 FIRST_VALUE(gen_ai_agent_name ORDER BY start_time ASC, span_id ASC) \
                 FILTER (WHERE gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != '')) \
                 as agent_name"
            ),
            "{sql}"
        );
        // Without messages there is no harness text to hide, so no agent is read.
        assert!(!details(true, false).contains("gen_ai_agent_name"));
        assert!(!details(false, true).contains("gen_ai_agent_name"));

        let item = |agent: &str| json!({"trace_id": "t", "trace_start_time": 1, "trace_end_time": 2, "agent_name": agent});
        let (_, _, hit) = build_session_trace_response_item(&item("omp")).unwrap();
        assert_eq!(hit.agent_name.as_deref(), Some("omp"));
        let (_, _, hit) = build_session_trace_response_item(&item("")).unwrap();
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
            build_latest_sessions_sql("default", &["session-1".to_string()], &validated);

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
            &StatusRank::Failed(Vec::new()),
            &validated,
        );
        let sql = build_latest_sessions_sql(
            "bench_traces",
            &["session-1".to_string(), "session'2".to_string()],
            &validated,
        );

        // The legacy membership subquery filter is unwrapped to its predicate.
        assert!(!page_sql.contains("IN (SELECT gen_ai_conversation_id"));
        assert!(page_sql.contains("max(end_time) as session_last_activity"));
        assert!(page_sql.contains(
            "HAVING max(CASE WHEN gen_ai_conversation_id IS NOT NULL \
             AND gen_ai_conversation_id <> '' AND gen_ai_agent_id = 'agent-123' \
             THEN 1 ELSE 0 END) = 1"
        ));
        assert!(page_sql.contains("ORDER BY session_last_activity DESC, session_id DESC"));
        assert!(!page_sql.contains("min(start_time) as session_start_time"));
        assert!(sql.contains("count(*) as trace_count"));
        assert!(sql.ends_with(
            "FROM \"bench_traces\" WHERE gen_ai_conversation_id IN ('session-1','session''2') \
             GROUP BY gen_ai_conversation_id, trace_id) GROUP BY session_id"
        ));
        assert!(sql.contains("sum(gen_ai_usage_input_tokens) as gen_ai_usage_input_tokens"));
        assert!(sql.contains("sum(gen_ai_usage_total_tokens) as gen_ai_usage_total_tokens"));
        assert!(sql.contains("array_agg(DISTINCT user_id)"));
        // Only the prompt's first user message is aggregated, wrapped as a one-message prompt.
        assert!(sql.contains(
            "FIRST_VALUE(COALESCE(\
             '[' || json_array_find(gen_ai_input_messages, 'role', array['user', 'human'], 0) \
             || ']', \
             gen_ai_input_messages) ORDER BY start_time ASC, span_id ASC)"
        ));
        assert!(!sql.contains("array_agg(DISTINCT trace_id)"));
    }

    #[test]
    fn latest_session_page_sql_without_filter_has_no_membership_having() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &StatusRank::Failed(Vec::new()),
            &validated,
        );

        assert!(sql.contains(
            "FROM \"bench_traces\" WHERE gen_ai_conversation_id IS NOT NULL \
             AND gen_ai_conversation_id != '' GROUP BY gen_ai_conversation_id ORDER BY"
        ));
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
            &StatusRank::Failed(Vec::new()),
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
            &StatusRank::Failed(Vec::new()),
            &validated,
        );
        assert!(default_sql.contains("ORDER BY session_last_activity DESC, session_id DESC"));
        assert!(!default_sql.contains("session_sort_value"));

        let ascending_sql = build_latest_session_page_sql(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &sort(LatestSessionSortField::EndTime, LatestSessionSortOrder::Asc),
            &StatusRank::Failed(Vec::new()),
            &validated,
        );
        assert!(ascending_sql.contains("ORDER BY session_last_activity ASC, session_id ASC"));
        assert!(!ascending_sql.contains("session_sort_value"));
    }

    #[test]
    fn session_page_sql_orders_by_each_summary_value_before_pagination() {
        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        validated.has_total_tokens = true;
        let cases = [
            (LatestSessionSortField::UserId, "min(NULLIF(user_id, ''))"),
            (
                LatestSessionSortField::TraceCount,
                "count(DISTINCT trace_id)",
            ),
            (
                LatestSessionSortField::Duration,
                "CASE WHEN max(end_time) > min(start_time) \
                 THEN max(end_time) - min(start_time) ELSE 0 END",
            ),
            (
                LatestSessionSortField::TotalTokens,
                "COALESCE(sum(gen_ai_usage_total_tokens), 0)",
            ),
            (
                LatestSessionSortField::Cost,
                "COALESCE(sum(gen_ai_usage_cost), 0)",
            ),
            (
                LatestSessionSortField::Status,
                "max(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END)",
            ),
        ];

        for (field, value) in cases {
            let sql = build_latest_session_page_sql(
                "bench_traces",
                "",
                &LatestSessionSearch::default(),
                &sort(field, LatestSessionSortOrder::Asc),
                &StatusRank::Failed(Vec::new()),
                &validated,
            );
            let (head, tail) = sql
                .split_once(" FROM \"bench_traces\" ")
                .unwrap_or_else(|| panic!("{field:?}: {sql}"));
            assert_eq!(
                head,
                format!(
                    "SELECT gen_ai_conversation_id as session_id, \
                     max(end_time) as session_last_activity, {value} as session_sort_value, \
                     min(_timestamp) as first_ts, max(_timestamp) as last_ts"
                ),
                "{field:?}"
            );
            assert_eq!(
                tail,
                "WHERE gen_ai_conversation_id IS NOT NULL AND gen_ai_conversation_id != '' \
                 GROUP BY gen_ai_conversation_id ORDER BY session_sort_value ASC NULLS LAST, \
                 session_last_activity DESC, session_id DESC",
                "{field:?}"
            );
        }
    }

    #[test]
    fn session_page_sort_uses_legacy_usage_columns_and_missing_token_default() {
        let mut legacy = super::super::schema_compat::ValidatedLlmSchema::fallback(false);
        legacy.has_total_tokens = true;
        assert_eq!(
            latest_session_sort_expression(
                LatestSessionSortField::UserId,
                &StatusRank::Failed(Vec::new()),
                &legacy
            ),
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
            &StatusRank::Failed(Vec::new()),
            &legacy,
        );
        assert!(page.contains(", 0 as session_sort_value"), "{page}");
    }

    /// The layers of a summary query, outermost first.
    struct SessionSql<'a> {
        /// The per-session select list.
        per_session: &'a str,
        /// The per-trace select list with its FROM: all that is read from spans.
        per_trace: &'a str,
        /// The scan's WHERE: the spans that are grouped.
        kept: &'a str,
        /// What follows the per-trace rows.
        tail: &'a str,
    }

    fn split_per_trace(sql: &str) -> SessionSql<'_> {
        let (per_session, rest) = sql
            .split_once(" FROM (SELECT ")
            .unwrap_or_else(|| panic!("no per-trace subquery: {sql}"));
        let close = rest
            .rfind(") GROUP BY session_id")
            .unwrap_or_else(|| panic!("no session grouping: {sql}"));
        let (per_trace, scan) = rest[..close]
            .rsplit_once(" WHERE ")
            .unwrap_or_else(|| panic!("no scan filter: {sql}"));
        let (kept, _) = scan
            .rsplit_once(" GROUP BY ")
            .unwrap_or_else(|| panic!("no per-trace grouping: {sql}"));
        SessionSql {
            per_session,
            per_trace,
            kept,
            tail: &rest[close + 2..],
        }
    }

    #[test]
    fn session_usage_rule_runs_per_trace_and_sums_per_session() {
        // Agent-only traces must sum per trace, not take the session's largest agent span.
        let mut validated = with_operation_name();
        validated.has_input_messages = true;
        validated.has_cost_status = true;
        let sql = build_latest_sessions_sql("bench_traces", &["sA".to_string()], &validated);
        let parts = split_per_trace(&sql);
        let (per_session, per_trace) = (parts.per_session, parts.per_trace);

        assert!(per_trace.starts_with("gen_ai_conversation_id as session_id, trace_id, "));
        assert_eq!(parts.kept, "gen_ai_conversation_id IN ('sA')");
        assert_eq!(parts.tail, "GROUP BY session_id");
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
            // Each trace's usage is one aggregate over its spans; the session sums its traces.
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
            "FIRST_VALUE(agent_name ORDER BY first_message_time ASC, trace_id ASC) \
             FILTER (WHERE first_message_time IS NOT NULL) as agent_name",
            "FIRST_VALUE(gen_ai_input_messages ORDER BY first_message_time ASC, trace_id ASC)",
        ] {
            assert!(per_session.contains(rollup), "{rollup}: {per_session}");
        }
        for per_trace_value in [
            "sum(CASE WHEN span_status = 'ERROR' THEN 1 ELSE 0 END) as error_count",
            "array_agg(DISTINCT user_id)",
            "as first_message_time",
            "COALESCE(FIRST_VALUE(NULLIF(gen_ai_agent_name, '') \
             ORDER BY start_time ASC, span_id ASC) \
             FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != ''), \
             FIRST_VALUE(gen_ai_agent_name ORDER BY start_time ASC, span_id ASC) \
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
        let harness = harness_by_agent(&[
            rule("omp", "tag a"),
            rule("omp", "tag b"),
            rule("task", "tag c"),
        ]);
        assert_eq!(harness.len(), 2);
        let labels = |agent: &str| -> Vec<String> {
            harness[agent].iter().map(|(_, l)| l.clone()).collect()
        };
        assert_eq!(labels("omp"), ["a"]);
        assert_eq!(labels("task"), ["c"]);
    }

    #[test]
    fn session_first_message_and_agent_come_from_the_same_trace() {
        // Two traces can share a first-message time; the trace id then picks one for both.
        let mut validated = with_operation_name();
        validated.has_input_messages = true;
        let sql = build_latest_sessions_sql("bench_traces", &["sA".to_string()], &validated);
        let per_session = split_per_trace(&sql).per_session;
        let of_first_trace = "ORDER BY first_message_time ASC, trace_id ASC) \
                              FILTER (WHERE first_message_time IS NOT NULL)";
        for value in ["agent_name", "gen_ai_input_messages"] {
            assert!(
                per_session.contains(&format!("FIRST_VALUE({value} {of_first_trace} as {value}")),
                "{value}: {per_session}"
            );
        }
    }

    #[test]
    fn session_usage_sort_ranks_by_session_usage_and_keeps_membership() {
        // The Tokens/Cost sort applies the usage rule once over the session's spans.
        let filter = "gen_ai_agent_id = 'agent-1'";
        let keyword = "(str_match_ignore_case(user_id, 'refund') OR \
                       (str_match_ignore_case(gen_ai_input_messages, 'refund') OR \
                       str_match_ignore_case(gen_ai_output_messages, 'refund')))";
        let mut validated = gen_ai_with_messages();
        validated.has_total_tokens = true;
        validated.has_operation_name = true;
        for (field, column) in [
            (
                LatestSessionSortField::TotalTokens,
                "gen_ai_usage_total_tokens",
            ),
            (LatestSessionSortField::Cost, "gen_ai_usage_cost"),
        ] {
            let sql = build_latest_session_page_sql(
                "bench_traces",
                filter,
                &search(Some("refund")),
                &sort(field, LatestSessionSortOrder::Desc),
                &StatusRank::Failed(Vec::new()),
                &validated,
            );
            let usage = usage_rule(column, true);
            assert!(
                usage.contains("gen_ai_operation_name = 'invoke_agent'"),
                "{usage}"
            );
            assert_eq!(
                sql,
                format!(
                    "SELECT gen_ai_conversation_id as session_id, \
                     max(end_time) as session_last_activity, \
                     COALESCE({usage}, 0) as session_sort_value, \
                     min(_timestamp) as first_ts, max(_timestamp) as last_ts \
                     FROM \"bench_traces\" \
                     WHERE gen_ai_conversation_id IS NOT NULL AND gen_ai_conversation_id != '' \
                     GROUP BY gen_ai_conversation_id \
                     HAVING max(CASE WHEN {filter} THEN 1 ELSE 0 END) = 1 \
                     AND max(CASE WHEN {keyword} THEN 1 ELSE 0 END) = 1 \
                     ORDER BY session_sort_value DESC NULLS LAST, \
                     session_last_activity DESC, session_id DESC"
                )
            );
        }
    }

    #[test]
    fn session_list_filters_by_session_id_before_grouping() {
        let mut gen_ai = gen_ai_with_messages();
        gen_ai.has_total_tokens = true;
        gen_ai.has_operation_name = true;
        let mut legacy = super::super::schema_compat::ValidatedLlmSchema::fallback(false);
        legacy.has_input_messages = true;
        legacy.has_output_messages = true;
        legacy.has_total_tokens = true;
        let fields = [
            LatestSessionSortField::EndTime,
            LatestSessionSortField::UserId,
            LatestSessionSortField::TraceCount,
            LatestSessionSortField::Duration,
            LatestSessionSortField::TotalTokens,
            LatestSessionSortField::Cost,
            LatestSessionSortField::Status,
        ];
        let searches = [
            ("", LatestSessionSearch::default()),
            (
                "gen_ai_agent_id = 'agent-1'",
                LatestSessionSearch {
                    keyword: Some("kiwiword".to_string()),
                    user_id: Some("qa-user".to_string()),
                },
            ),
        ];

        for validated in [&gen_ai, &legacy] {
            let sid = validated.columns.session_id;
            for field in fields {
                for (filter, search) in &searches {
                    let sql = build_latest_session_page_sql(
                        "bench_traces",
                        filter,
                        search,
                        &sort(field, LatestSessionSortOrder::Desc),
                        &StatusRank::Failed(Vec::new()),
                        validated,
                    );
                    assert!(!sql.contains("FROM (SELECT"), "{sql}");
                    assert!(!sql.contains("GROUP BY trace_id"), "{sql}");
                    let (_, after_from) = sql
                        .split_once("FROM \"bench_traces\" ")
                        .unwrap_or_else(|| panic!("{sql}"));
                    let (scan_filter, _) = after_from
                        .split_once(" GROUP BY ")
                        .unwrap_or_else(|| panic!("{sql}"));
                    assert_eq!(
                        scan_filter,
                        format!("WHERE {sid} IS NOT NULL AND {sid} != ''"),
                        "{sql}"
                    );
                }
            }
            let summary = build_latest_sessions_sql("bench_traces", &["s1".to_string()], validated);
            assert!(
                summary.ends_with(&format!(
                    "FROM \"bench_traces\" WHERE {sid} IN ('s1') \
                     GROUP BY {sid}, trace_id) GROUP BY session_id"
                )),
                "{summary}"
            );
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
    fn usage_rule_falls_back_to_the_agent_spans_of_the_trace() {
        assert_eq!(
            usage_rule("gen_ai_usage_cost", true),
            format!(
                "COALESCE(NULLIF(sum(CASE WHEN {LLM_CALL} THEN gen_ai_usage_cost ELSE 0 END), 0), \
                 sum(CASE WHEN gen_ai_operation_name = 'invoke_agent' \
                 THEN gen_ai_usage_cost END), 0)"
            )
        );
        // Without the operation name the rule is a plain sum and reads no agent span.
        assert_eq!(
            usage_rule("gen_ai_usage_cost", false),
            "sum(gen_ai_usage_cost)"
        );
    }

    #[test]
    fn session_queries_read_usage_without_a_join() {
        // A join ahead of the grouping sends every span of the window to one node.
        let validated = with_operation_name();
        let details = build_session_trace_details_sql(
            "s",
            &validated,
            true,
            "service_name",
            "trace_id IN ('t1')",
        );
        let sessions = build_latest_sessions_sql("s", &["s1".to_string()], &validated);
        let page = |field| {
            build_latest_session_page_sql(
                "s",
                "",
                &LatestSessionSearch::default(),
                &sort(field, LatestSessionSortOrder::Desc),
                &StatusRank::Failed(Vec::new()),
                &validated,
            )
        };
        let by_tokens = page(LatestSessionSortField::TotalTokens);
        let by_cost = page(LatestSessionSortField::Cost);
        for sql in [&details, &sessions, &by_tokens, &by_cost] {
            assert!(!sql.contains(" JOIN "), "{sql}");
            assert!(
                sql.contains("gen_ai_operation_name = 'invoke_agent'"),
                "{sql}"
            );
        }
        // Sorts that read no usage read no agent span.
        for field in [
            LatestSessionSortField::EndTime,
            LatestSessionSortField::TraceCount,
        ] {
            assert!(!page(field).contains("invoke_agent"));
        }
    }

    #[test]
    fn session_usage_sums_count_only_llm_call_spans() {
        let validated = with_operation_name();
        // LLM calls first; agent spans only when those report nothing.
        let rule = |column: &str| {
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
            let expected = format!("{} as {alias}", rule(column));
            assert!(details.contains(&expected), "{alias}: {details}");
        }
        assert!(details.contains("0 as gen_ai_usage_cache_creation_input_tokens"));

        let sessions =
            build_latest_sessions_sql("bench_traces", &["session-1".to_string()], &validated);
        for column in [
            "gen_ai_usage_input_tokens",
            "gen_ai_usage_output_tokens",
            "gen_ai_usage_total_tokens",
            "gen_ai_usage_cost",
        ] {
            let expected = format!("{} as {column}", rule(column));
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
                &StatusRank::Failed(Vec::new()),
                &validated,
            );
            let expected = format!("COALESCE({}, 0) as session_sort_value", rule(column));
            assert!(page.contains(&expected), "{page}");
        }
    }

    #[test]
    fn session_sql_without_operation_name_keeps_plain_sums() {
        let mut validated = with_operation_name();
        validated.has_operation_name = false;
        let sessions =
            build_latest_sessions_sql("bench_traces", &["session-1".to_string()], &validated);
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
            &StatusRank::Failed(Vec::new()),
            &validated,
        );
        for sql in [&sessions, &details, &page] {
            assert!(!sql.contains("gen_ai_operation_name"), "{sql}");
        }
        assert!(sessions.contains("sum(gen_ai_usage_input_tokens) as gen_ai_usage_input_tokens"));
        assert!(sessions.contains("WHERE gen_ai_conversation_id IN ('session-1')"));
        assert!(details.contains("sum(gen_ai_usage_cost) as gen_ai_usage_cost_details"));
        assert!(page.contains("COALESCE(sum(gen_ai_usage_cost), 0) as session_sort_value"));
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
            &StatusRank::Failed(Vec::new()),
            &gen_ai_with_messages(),
        );

        assert!(sql.contains(
            "GROUP BY gen_ai_conversation_id HAVING \
             max(CASE WHEN (str_match_ignore_case(user_id, 'refund') OR \
             (str_match_ignore_case(gen_ai_input_messages, 'refund') OR \
             str_match_ignore_case(gen_ai_output_messages, 'refund'))) THEN 1 ELSE 0 END) = 1 \
             ORDER BY"
        ));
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
            &StatusRank::Failed(Vec::new()),
            &gen_ai_with_messages(),
        );

        assert!(sql.contains(
            "HAVING max(CASE WHEN gen_ai_agent_id = 'agent-1' OR gen_ai_agent_id = 'agent-2' \
             THEN 1 ELSE 0 END) = 1 \
             AND max(CASE WHEN (str_match_ignore_case(user_id, 'refund') OR \
             (str_match_ignore_case(gen_ai_input_messages, 'refund') OR \
             str_match_ignore_case(gen_ai_output_messages, 'refund'))) THEN 1 ELSE 0 END) = 1 \
             ORDER BY"
        ));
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
            &StatusRank::Failed(Vec::new()),
            &gen_ai_with_messages(),
        );

        assert!(!sql.contains("IN (SELECT gen_ai_conversation_id"));
        assert!(sql.contains("gen_ai_agent_id = 'agent-123'"));
        assert!(sql.contains(
            "HAVING max(CASE WHEN gen_ai_conversation_id IS NOT NULL \
             AND gen_ai_conversation_id <> '' AND gen_ai_agent_id = 'agent-123' \
             THEN 1 ELSE 0 END) = 1 \
             AND max(CASE WHEN (str_match_ignore_case(user_id, 'luis') OR"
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
            &StatusRank::Failed(Vec::new()),
            &validated,
        );

        assert!(sql.contains("str_match_ignore_case(llm_user_id, 'refund')"));
        assert!(sql.contains(
            "(str_match_ignore_case(llm_input, 'refund') OR \
             str_match_ignore_case(llm_output, 'refund'))"
        ));
        assert!(sql.contains("SELECT llm_session_id as session_id, "));
        assert!(sql.contains("GROUP BY llm_session_id HAVING"));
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
            &StatusRank::Failed(Vec::new()),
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
            &StatusRank::Failed(Vec::new()),
            &user_only,
        );
        assert!(user_sql.contains(
            "HAVING max(CASE WHEN (str_match_ignore_case(user_id, 'refund')) \
             THEN 1 ELSE 0 END) = 1"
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
            &StatusRank::Failed(Vec::new()),
            &gen_ai_with_messages(),
        );
        assert!(sql.contains(
            "HAVING max(CASE WHEN gen_ai_agent_id = 'agent-1' OR gen_ai_agent_id = 'agent-2' \
             THEN 1 ELSE 0 END) = 1 \
             AND max(CASE WHEN user_id = 'o''brien' THEN 1 ELSE 0 END) = 1 ORDER BY"
        ));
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
            &StatusRank::Failed(Vec::new()),
            &gen_ai_with_messages(),
        );
        // User and messages may sit on different spans, so each is its own session-level condition.
        assert!(sql.contains(
            "OR str_match_ignore_case(gen_ai_output_messages, 'refund'))) THEN 1 ELSE 0 END) = 1 \
             AND max(CASE WHEN user_id = 'qa-u1' THEN 1 ELSE 0 END) = 1 ORDER BY"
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
            &StatusRank::Failed(Vec::new()),
            &gen_ai_with_messages(),
        );

        assert!(!sql.contains("IN (SELECT"), "{sql}");
        assert!(sql.contains("str_match_ignore_case(user_id, '100% refund')"));
    }

    #[test]
    fn latest_sessions_sql_keeps_legacy_aliases_and_optional_defaults() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(false);
        let sql =
            build_latest_sessions_sql("legacy_traces", &["session-1".to_string()], &validated);

        assert!(sql.contains("SELECT llm_session_id as session_id, trace_id, "));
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
                "gen_ai_input_messages": r#"[{"role":"user","content":"show me the weather"}]"#,
                "user_ids": ["zeta", "alpha", "zeta", ""]
            }),
            json!({
                "session_id": "session-2",
                "start_time": 200,
                "end_time": 250,
                "zo_sql_timestamp": 200,
                "gen_ai_input_messages": null,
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
    fn partial_searches_reach_the_response_once_each() {
        let partial = |notices: &[&str]| config::meta::search::Response {
            is_partial: true,
            function_error: notices.iter().map(|notice| notice.to_string()).collect(),
            ..Default::default()
        };
        let mut missing = Missing::default();
        // A search every node answered adds nothing, whatever notice it carries.
        missing.note(&config::meta::search::Response {
            function_error: vec!["function warning".to_string()],
            ..Default::default()
        });
        assert!(!missing.partial);
        assert_eq!(missing.function_error("range clamped"), "range clamped");

        missing.note(&partial(&["node-2: timeout", "partial data"]));
        missing.note(&partial(&["partial data"]));
        assert!(missing.partial);
        assert_eq!(
            missing.function_error("range clamped"),
            "range clamped; node-2: timeout; partial data"
        );
        assert_eq!(missing.function_error(""), "node-2: timeout; partial data");
    }

    #[test]
    fn page_session_reads_the_span_range_of_a_page_row() {
        let hit = json!({
            "session_id": "s1",
            "session_last_activity": 30,
            "first_ts": 10,
            "last_ts": 20,
        });
        let session = page_session(&hit).unwrap();
        assert_eq!(session.session_id, "s1");
        assert_eq!((session.first_ts, session.last_ts), (10, 20));
        assert!(page_session(&json!({"first_ts": 10})).is_none());
    }

    #[test]
    fn session_details_cut_each_turns_prompt_to_its_request() {
        let mut validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        validated.has_input_messages = true;
        let details = |validated: &super::super::schema_compat::ValidatedLlmSchema| {
            build_session_trace_details_sql(
                "bench_traces",
                validated,
                false,
                "service_name",
                "trace_id IN ('t1')",
            )
        };
        assert!(details(&validated).contains(
            "FIRST_VALUE(COALESCE(\
             '[' || json_array_find(gen_ai_input_messages, 'role', array['user', 'human'], -1) \
             || ']', \
             gen_ai_input_messages) ORDER BY start_time ASC, span_id ASC) \
             FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != '') \
             as gen_ai_input_messages"
        ));
        let mut legacy = super::super::schema_compat::ValidatedLlmSchema::fallback(false);
        legacy.has_input_messages = true;
        assert!(details(&legacy).contains(
            "FIRST_VALUE(COALESCE(\
             '[' || json_array_find(llm_input, 'role', array['user', 'human'], -1) || ']', \
             llm_input) ORDER BY start_time ASC, span_id ASC)"
        ));
    }

    #[test]
    fn session_sql_quotes_a_stream_name_that_contains_a_quote() {
        let validated = super::super::schema_compat::ValidatedLlmSchema::fallback(true);
        let page = build_latest_session_page_sql(
            "bench\"traces",
            "",
            &LatestSessionSearch::default(),
            &LatestSessionSort::default(),
            &StatusRank::Failed(Vec::new()),
            &validated,
        );
        let summary =
            build_latest_sessions_sql("bench\"traces", &["session-1".to_string()], &validated);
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
        for sql in [&page, &summary, &details, &services] {
            assert!(sql.contains("FROM \"bench\"\"traces\""), "{sql}");
            assert!(!sql.contains("FROM \"bench\"traces\""), "{sql}");
        }
    }

    const IMAGE_MESSAGE: &str =
        r#"{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:x"}}]}"#;

    #[test]
    fn a_cut_prompt_lost_its_text_only_when_it_starts_at_a_textless_user_message() {
        let tool_result = r#"[{"role":"user","content":[{"type":"tool_result","tool_use_id":"t",
            "content":[{"type":"text","text":"18C"}]}]},{"role":"assistant","content":"18C."}]"#;
        let cases = [
            // The cut starts at a tool result or an image: the request sits before it.
            (tool_result.to_string(), true),
            (format!("[{IMAGE_MESSAGE}]"), true),
            (r#"[{"role":"human","content":""}]"#.to_string(), true),
            // The cut starts at the request.
            (r#"[{"role":"user","content":"hello"}]"#.to_string(), false),
            (
                r#"[{"role":"user","parts":[{"type":"text","content":"hello"}]}]"#.to_string(),
                false,
            ),
            // Not cut: a prompt without a user message, or one that is no message array.
            (
                r#"[{"role":"system","content":"be brief"}]"#.to_string(),
                false,
            ),
            ("plain prompt".to_string(), false),
            (String::new(), false),
        ];
        for (prompt, lost) in cases {
            assert_eq!(cut_lost_the_text(&json!(prompt)), lost, "{prompt}");
        }
        // A prompt already parsed reads the same.
        assert!(cut_lost_the_text(&json!([{"role": "user", "content": []}])));
    }

    #[test]
    fn a_textless_first_user_message_gives_way_to_a_later_one_of_the_whole_prompt() {
        let whole = format!(
            r#"[{IMAGE_MESSAGE},{{"role":"assistant","content":"I see a chart."}},
            {{"role":"user","content":"Describe the chart"}}]"#
        );
        let mut hits = vec![
            json!({"session_id": "s1", "gen_ai_input_messages": format!("[{IMAGE_MESSAGE}]")}),
            json!({"session_id": "s2",
                   "gen_ai_input_messages": r#"[{"role":"user","content":"hello"}]"#}),
        ];
        replace_prompts(
            &mut hits,
            vec![json!({"session_id": "s1", "gen_ai_input_messages": whole})],
        );
        let page = ["s1".to_string(), "s2".to_string()];
        let hits = normalize_latest_session_hits(hits, &page, &SessionReadRules::default());
        assert_eq!(hits[0]["first_user_message"], "Describe the chart");
        assert_eq!(hits[1]["first_user_message"], "hello");
    }

    #[test]
    fn whole_prompt_queries_pick_the_prompt_the_cut_ones_picked() {
        let validated = gen_ai_with_messages();
        assert_eq!(
            build_session_trace_prompts_sql("bench_traces", &validated, "trace_id IN ('t1')"),
            "SELECT trace_id, FIRST_VALUE(gen_ai_input_messages \
             ORDER BY start_time ASC, span_id ASC) \
             FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != '') \
             as gen_ai_input_messages \
             FROM \"bench_traces\" WHERE trace_id IN ('t1') \
             GROUP BY trace_id"
        );

        let sessions = ["s1".to_string()];
        let whole = build_session_first_prompts_sql("bench_traces", &sessions, &validated);
        let summary = build_latest_sessions_sql("bench_traces", &sessions, &validated);
        let (whole, summary) = (split_per_trace(&whole), split_per_trace(&summary));
        // Same spans, same sessions, and the same trace's prompt for each session.
        assert!(whole.per_trace.ends_with(" FROM \"bench_traces\""));
        assert_eq!(whole.kept, summary.kept);
        let session_pick = "FIRST_VALUE(gen_ai_input_messages \
                            ORDER BY first_message_time ASC, trace_id ASC)";
        assert!(
            whole.per_session.contains(session_pick),
            "{}",
            whole.per_session
        );
        assert!(summary.per_session.contains(session_pick));
        // Whole, not cut to its first user message.
        assert!(whole.per_trace.contains(
            "FIRST_VALUE(gen_ai_input_messages ORDER BY start_time ASC, span_id ASC) \
             FILTER (WHERE gen_ai_input_messages IS NOT NULL AND gen_ai_input_messages != '') \
             as gen_ai_input_messages, min(start_time)"
        ));
    }

    #[test]
    fn a_partial_index_read_keeps_the_legacy_scan_and_the_whole_range() {
        use super::super::time_index::{SessionTimeIndexResult, TraceTimeRange, union_ranges};

        let range = |start_time, end_time| TraceTimeRange {
            start_time,
            end_time,
        };
        let index = |partial: bool| SessionTimeIndexResult {
            range: range(100, 400),
            traces: HashMap::from_iter([
                ("t1".to_string(), range(100, 150)),
                ("t2".to_string(), range(300, 400)),
            ]),
            partial,
            notices: vec!["node-2: timeout".to_string()],
        };
        let page = ["t1".to_string()];
        let coverage_start = Some(50);
        let inside_coverage = range(80, 500);
        for caller_range in [None, Some(inside_coverage)] {
            let effective = union_ranges(caller_range, Some(range(100, 400))).unwrap();
            let complete = index(false);
            let legacy = legacy_scan_needed(caller_range, Some(&complete), coverage_start);
            assert!(!legacy, "{caller_range:?}");
            let narrowed = session_page_range(effective, Some(&complete), legacy, &page);
            assert_eq!(narrowed, range(100, 150), "{caller_range:?}");

            let partial = index(true);
            let legacy = legacy_scan_needed(caller_range, Some(&partial), coverage_start);
            assert_eq!(legacy, caller_range.is_some(), "{caller_range:?}");
            let whole = session_page_range(effective, Some(&partial), legacy, &page);
            assert_eq!(whole, effective, "{caller_range:?}");

            // The detail reads that follow answer fully; the response still lacks turns.
            let mut missing = Missing::default();
            missing.note_index(&complete);
            assert!(!missing.partial);
            missing.note_index(&partial);
            missing.note(&config::meta::search::Response::default());
            assert!(missing.partial, "{caller_range:?}");
            assert_eq!(missing.function_error(""), "node-2: timeout");
        }
        // A complete read still needs the legacy scan before coverage or without a known start.
        assert!(legacy_scan_needed(
            Some(range(10, 500)),
            Some(&index(false)),
            coverage_start
        ));
        assert!(legacy_scan_needed(
            Some(inside_coverage),
            Some(&index(false)),
            None
        ));
        assert!(legacy_scan_needed(
            Some(inside_coverage),
            None,
            coverage_start
        ));
    }

    /// Runs `sql` over a `bench_traces` table of `columns`; each row maps a column to its text.
    async fn run_on_spans(
        columns: Vec<(&str, datafusion::arrow::array::ArrayRef)>,
        sql: &str,
    ) -> Vec<HashMap<String, String>> {
        use std::sync::Arc;

        use datafusion::{
            arrow::{
                datatypes::{Field, Schema},
                record_batch::RecordBatch,
                util::display::array_value_to_string,
            },
            datasource::MemTable,
            prelude::SessionContext,
        };
        use search::datafusion::udf::json_array_udf::JSON_ARRAY_FIND_UDF;

        let fields: Vec<Field> = columns
            .iter()
            .map(|(name, values)| Field::new(*name, values.data_type().clone(), true))
            .collect();
        let schema = Arc::new(Schema::new(fields));
        let values = columns.into_iter().map(|(_, values)| values).collect();
        let batch = RecordBatch::try_new(schema.clone(), values).unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(JSON_ARRAY_FIND_UDF.clone());
        let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("bench_traces", Arc::new(table)).unwrap();
        let batches = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        let mut rows = Vec::new();
        for batch in &batches {
            let schema = batch.schema();
            for row in 0..batch.num_rows() {
                let names = schema.fields().iter().map(|field| field.name().clone());
                let texts = batch
                    .columns()
                    .iter()
                    .map(|column| array_value_to_string(column, row).unwrap());
                rows.push(names.zip(texts).collect());
            }
        }
        rows
    }

    #[tokio::test]
    async fn prompt_cuts_take_the_first_and_the_last_user_message_in_array_order() {
        use std::sync::Arc;

        use datafusion::arrow::array::StringArray;

        let cases = [
            ("human", "user"),
            ("user", "human"),
            ("USER", "user"),
            ("Human", "uSeR"),
        ];
        let prompts: Vec<String> = cases
            .iter()
            .map(|(first, second)| {
                json!([
                    {"role": "system", "content": "s"},
                    {"role": first, "content": "first"},
                    {"role": "assistant", "content": "a"},
                    {"role": second, "content": "second"},
                    {"role": "assistant", "content": "b"},
                ])
                .to_string()
            })
            .collect();
        let column = Arc::new(StringArray::from(prompts)) as datafusion::arrow::array::ArrayRef;
        let sql = format!(
            "SELECT {} AS title, {} AS request FROM bench_traces",
            first_user_message_expr("c"),
            turn_request_expr("c")
        );
        let rows = run_on_spans(vec![("c", column)], &sql).await;
        assert_eq!(rows.len(), cases.len());
        for ((first, second), row) in cases.iter().zip(&rows) {
            let title: json::Value = json::from_str(&row["title"]).unwrap();
            let request: json::Value = json::from_str(&row["request"]).unwrap();
            assert_eq!(
                title,
                json!([{"role": first, "content": "first"}]),
                "{first} then {second}"
            );
            assert_eq!(
                request,
                json!([{"role": second, "content": "second"}]),
                "{first} then {second}"
            );
        }
    }

    // Partitions can hand a trace's spans over in any order.
    #[tokio::test]
    async fn cut_and_whole_prompt_queries_break_a_start_time_tie_alike() {
        use std::sync::Arc;

        use datafusion::arrow::array::{ArrayRef, Int64Array, StringArray};

        let validated = gen_ai_with_messages();
        let sessions = ["s1".to_string()];
        let queries = [
            build_session_trace_details_sql(
                "bench_traces",
                &validated,
                false,
                "service_name",
                "trace_id IN ('t1')",
            ),
            build_session_trace_prompts_sql("bench_traces", &validated, "trace_id IN ('t1')"),
            build_latest_sessions_sql("bench_traces", &sessions, &validated),
            build_session_first_prompts_sql("bench_traces", &sessions, &validated),
        ];
        let prompt = |span: &str| json!([{"role": "user", "content": span}]).to_string();
        for spans in [["a", "b"], ["b", "a"]] {
            let strings =
                |values: [String; 2]| Arc::new(StringArray::from(values.to_vec())) as ArrayRef;
            let same = |value: &str| strings([value.to_string(), value.to_string()]);
            let ints = |value: i64| Arc::new(Int64Array::from(vec![value; 2])) as ArrayRef;
            let columns = || {
                vec![
                    ("trace_id", same("t1")),
                    ("span_id", strings(spans.map(str::to_string))),
                    ("gen_ai_conversation_id", same("s1")),
                    ("gen_ai_input_messages", strings(spans.map(prompt))),
                    ("gen_ai_agent_name", same("agent")),
                    ("gen_ai_response_model", same("model")),
                    ("span_status", same("OK")),
                    ("user_id", same("u")),
                    ("service_name", same("svc")),
                    ("operation_name", same("chat")),
                    ("start_time", ints(10)),
                    ("end_time", ints(20)),
                    (TIMESTAMP_COL_NAME, ints(10)),
                    ("duration", ints(10)),
                    ("gen_ai_usage_input_tokens", ints(1)),
                    ("gen_ai_usage_output_tokens", ints(1)),
                    ("gen_ai_usage_cost", ints(1)),
                ]
            };
            for sql in &queries {
                let rows = run_on_spans(columns(), sql).await;
                let picked: json::Value =
                    json::from_str(&rows[0]["gen_ai_input_messages"]).unwrap();
                assert_eq!(
                    picked,
                    json!([{"role": "user", "content": "a"}]),
                    "{spans:?}: {sql}"
                );
            }
        }
    }

    /// `(session, trace, span, parent, gen_ai_operation_name, span_status, end_time)`.
    type OutcomeSpan = (
        &'static str,
        &'static str,
        &'static str,
        &'static str,
        Option<&'static str>,
        &'static str,
        i64,
    );

    /// One trace per case of the turn rule, in two sessions plus a clean one.
    const OUTCOME_SPANS: [OutcomeSpan; 23] = [
        // Answered after a failed tool and a failed tool child that has no operation name.
        (
            "s_ok",
            "recovered",
            "r",
            "",
            Some("invoke_agent"),
            "OK",
            100,
        ),
        ("s_ok", "recovered", "c1", "r", Some("chat"), "OK", 10),
        (
            "s_ok",
            "recovered",
            "t1",
            "r",
            Some("execute_tool"),
            "ERROR",
            20,
        ),
        ("s_ok", "recovered", "t2", "t1", None, "ERROR", 30),
        ("s_ok", "recovered", "c2", "r", Some("chat"), "OK", 90),
        // An LLM call failed, was retried, and the turn answered.
        ("s_ok", "retried", "r", "", Some("invoke_agent"), "OK", 100),
        ("s_ok", "retried", "c1", "r", Some("chat"), "ERROR", 10),
        ("s_ok", "retried", "c2", "r", Some("chat"), "OK", 90),
        // The turn ended on a failed tool after its last LLM call answered.
        ("s_ok", "ended", "r", "", Some("invoke_agent"), "OK", 100),
        ("s_ok", "ended", "c1", "r", Some("chat"), "OK", 50),
        (
            "s_ok",
            "ended",
            "t1",
            "r",
            Some("execute_tool"),
            "ERROR",
            99,
        ),
        // The last LLM call failed after a failed tool.
        ("s_fail", "final", "r", "", Some("invoke_agent"), "OK", 100),
        (
            "s_fail",
            "final",
            "t1",
            "r",
            Some("execute_tool"),
            "ERROR",
            20,
        ),
        ("s_fail", "final", "c1", "r", Some("chat"), "ERROR", 90),
        // The root span is the LLM call, and it failed.
        ("s_fail", "single", "c", "", Some("chat"), "ERROR", 10),
        // The root span failed.
        (
            "s_root",
            "root",
            "r",
            "",
            Some("invoke_agent"),
            "ERROR",
            100,
        ),
        ("s_root", "root", "c1", "r", Some("chat"), "OK", 90),
        ("s_clean", "clean", "r", "", Some("invoke_agent"), "OK", 100),
        ("s_clean", "clean", "c1", "r", Some("chat"), "OK", 40),
        (
            "s_clean",
            "clean",
            "t1",
            "r",
            Some("execute_tool"),
            "OK",
            60,
        ),
        ("s_clean", "clean", "c2", "r", Some("chat"), "OK", 90),
        // A plain HTTP root without the session id failed; its chat child carries the id.
        ("", "http", "h", "", None, "ERROR", 100),
        ("s_http", "http", "c1", "h", Some("chat"), "OK", 90),
    ];

    fn outcome_columns() -> Vec<(&'static str, datafusion::arrow::array::ArrayRef)> {
        use std::sync::Arc;

        use datafusion::arrow::array::{ArrayRef, Int64Array, StringArray};

        let text = |pick: fn(&OutcomeSpan) -> Option<&'static str>| {
            Arc::new(StringArray::from(
                OUTCOME_SPANS.iter().map(pick).collect::<Vec<_>>(),
            )) as ArrayRef
        };
        let int = |pick: fn(&OutcomeSpan) -> i64| {
            Arc::new(Int64Array::from(
                OUTCOME_SPANS.iter().map(pick).collect::<Vec<_>>(),
            )) as ArrayRef
        };
        vec![
            (
                "gen_ai_conversation_id",
                text(|s| (!s.0.is_empty()).then_some(s.0)),
            ),
            ("trace_id", text(|s| Some(s.1))),
            ("span_id", text(|s| Some(s.2))),
            ("reference_parent_span_id", text(|s| Some(s.3))),
            ("gen_ai_operation_name", text(|s| s.4)),
            ("span_status", text(|s| Some(s.5))),
            ("end_time", int(|s| s.6)),
            ("start_time", int(|s| s.6 - 5)),
            (TIMESTAMP_COL_NAME, int(|s| s.6 - 5)),
            ("duration", int(|_| 5)),
            ("gen_ai_input_messages", text(|_| None)),
            ("gen_ai_agent_name", text(|_| Some("omp"))),
            ("gen_ai_response_model", text(|_| Some("m"))),
            ("user_id", text(|_| Some("u"))),
            ("service_name", text(|_| Some("omp"))),
            ("operation_name", text(|_| Some("op"))),
            ("gen_ai_usage_input_tokens", int(|_| 1)),
            ("gen_ai_usage_output_tokens", int(|_| 1)),
            ("gen_ai_usage_cost", int(|_| 1)),
        ]
    }

    fn outcome_schema() -> super::super::schema_compat::ValidatedLlmSchema {
        let mut validated = gen_ai_with_messages();
        validated.has_operation_name = true;
        validated.has_ref_parent_id = true;
        validated
    }

    #[tokio::test]
    async fn a_turn_fails_only_on_its_root_or_its_last_llm_call() {
        let validated = outcome_schema();
        let sql = build_session_trace_details_sql(
            "bench_traces",
            &validated,
            true,
            "service_name",
            "trace_id IS NOT NULL",
        );
        let rows = run_on_spans(outcome_columns(), &sql).await;
        let mut turns: Vec<(String, bool, i64)> = rows
            .iter()
            .map(|row| {
                let item = json::Value::Object(
                    row.iter()
                        .map(|(key, value)| {
                            let value = value
                                .parse::<i64>()
                                .map_or_else(|_| json!(value), |number| json!(number));
                            (key.clone(), value)
                        })
                        .collect(),
                );
                let (tid, _, hit) = build_session_trace_response_item(&item).unwrap();
                (tid, hit.turn_failed, hit.failed_calls)
            })
            .collect();
        turns.sort();
        assert_eq!(
            turns,
            [
                ("clean", false, 0),
                ("ended", false, 1),
                ("final", true, 1),
                ("http", true, 0),
                ("recovered", false, 2),
                ("retried", false, 1),
                ("root", true, 0),
                ("single", true, 0),
            ]
            .map(|(tid, failed, calls)| (tid.to_string(), failed, calls))
        );
    }

    #[tokio::test]
    async fn without_a_parent_column_the_lone_llm_call_fails_its_turn_once() {
        let validated = super::super::schema_compat::ValidatedLlmSchema {
            has_ref_parent_id: false,
            ..outcome_schema()
        };
        let sql = format!(
            "SELECT trace_id, {} FROM bench_traces WHERE trace_id = 'single' GROUP BY trace_id",
            TurnOutcome::new(validated.has_ref_parent_id, validated.has_operation_name)
                .trace_selects()
        );
        let rows = run_on_spans(outcome_columns(), &sql).await;
        assert_eq!(rows[0]["root_failed"], "0");
        assert_eq!(rows[0]["last_call_failed"], "1");
        assert_eq!(rows[0]["non_root_errors"], "1");
    }

    #[tokio::test]
    async fn session_list_judges_each_turn_on_all_spans_of_its_trace() {
        let sessions = ["s_ok", "s_fail", "s_root", "s_clean", "s_http"].map(String::from);
        let validated = outcome_schema();
        let summary = build_latest_sessions_sql("bench_traces", &sessions, &validated);
        let rows = run_on_spans(outcome_columns(), &summary).await;
        let mut hits: Vec<json::Value> = rows
            .iter()
            .map(|row| {
                let trace_ids: Vec<&str> = row["trace_ids"]
                    .trim_matches(|c| c == '[' || c == ']')
                    .split(", ")
                    .collect();
                json!({"session_id": row["session_id"], "error_count": row["error_count"], "trace_ids": trace_ids})
            })
            .collect();
        let trace_ids: Vec<String> = hits
            .iter()
            .flat_map(|hit| hit["trace_ids"].as_array().unwrap().clone())
            .map(|id| id.as_str().unwrap().to_string())
            .collect();
        let outcome = TurnOutcome::new(true, true);
        let verdict_sql = build_trace_verdicts_sql("bench_traces", &trace_ids, outcome);
        let verdicts = run_on_spans(outcome_columns(), &verdict_sql)
            .await
            .into_iter()
            .map(|row| {
                let row: serde_json::Map<String, json::Value> = row
                    .into_iter()
                    .map(|(key, value)| {
                        let value = value
                            .parse::<i64>()
                            .map_or_else(|_| json!(value), |number| json!(number));
                        (key, value)
                    })
                    .collect();
                let row = json::Value::Object(row);
                (
                    row["trace_id"].as_str().unwrap().to_string(),
                    TraceVerdict::from_row(&row),
                )
            })
            .collect();
        apply_turn_verdicts(&mut hits, &verdicts);
        let mut summary: Vec<(String, i64, i64, String)> = hits
            .iter()
            .map(|hit| {
                assert!(hit.get("trace_ids").is_none(), "{hit}");
                (
                    hit["session_id"].as_str().unwrap().to_string(),
                    hit["failed_turns"].as_i64().unwrap(),
                    hit["failed_calls"].as_i64().unwrap(),
                    hit["error_count"].as_str().unwrap().to_string(),
                )
            })
            .collect();
        summary.sort();
        // `error_count` still counts the session's own spans; the HTTP root carries no id.
        assert_eq!(
            summary,
            [
                ("s_clean", 0, 0, "0"),
                ("s_fail", 2, 1, "3"),
                ("s_http", 1, 0, "0"),
                ("s_ok", 0, 4, "4"),
                ("s_root", 1, 0, "1"),
            ]
            .map(|(s, turns, calls, errors)| (
                s.to_string(),
                turns,
                calls,
                errors.to_string()
            ))
        );
    }

    #[tokio::test]
    async fn status_sort_ranks_failed_then_failed_calls_then_clean_as_the_badge_reads() {
        let validated = outcome_schema();
        let outcome = TurnOutcome::new(true, true);
        let may_fail = outcome.may_fail_turn().unwrap();
        let candidates_sql = build_status_candidates_sql("bench_traces", &may_fail);
        let mut candidates: Vec<String> = run_on_spans(outcome_columns(), &candidates_sql)
            .await
            .into_iter()
            .map(|row| row["trace_id"].clone())
            .collect();
        candidates.sort();
        // The retried LLM error makes its trace a candidate; the HTTP root counts without an id.
        assert_eq!(candidates, ["final", "http", "retried", "root", "single"]);

        let failed_sql = build_failed_sessions_sql(
            "bench_traces",
            "gen_ai_conversation_id",
            &candidates,
            outcome,
        );
        let mut failed: Vec<String> = run_on_spans(outcome_columns(), &failed_sql)
            .await
            .into_iter()
            .map(|row| row["session_id"].clone())
            .collect();
        failed.sort();
        assert_eq!(failed, ["s_fail", "s_http", "s_root"]);

        let page = build_latest_session_page_sql(
            "bench_traces",
            "",
            &LatestSessionSearch::default(),
            &sort(LatestSessionSortField::Status, LatestSessionSortOrder::Desc),
            &StatusRank::Failed(failed),
            &validated,
        );
        let order: Vec<String> = run_on_spans(outcome_columns(), &page)
            .await
            .into_iter()
            .map(|row| row["session_id"].clone())
            .collect();
        // Failed sessions share rank 2 and break the tie on last activity, then id.
        assert_eq!(order, ["s_root", "s_fail", "s_http", "s_ok", "s_clean"]);
    }
}
