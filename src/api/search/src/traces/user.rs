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
        search::{PaginatedResponse, Request, Response as SearchResponse},
        stream::StreamType,
        traces::session::quote_identifier,
    },
    metrics,
    utils::json,
};
use hashbrown::HashMap;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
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

#[derive(Debug, PartialEq, Serialize)]
struct UserResponseItem {
    user_id: String,
    first_event: i64,
    last_event: i64,
    total_events: u32,
    gen_ai_usage_total_tokens: i64,
    gen_ai_usage_cost: f64,
}

/// GetLatestUsers
///
/// #{"ratelimit_module":"Traces", "ratelimit_module_operation":"list"}#
#[utoipa::path(
    get,
    path = "/{org_id}/{stream_name}/traces/user",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetLatestUsers",
    summary = "Get recent user data",
    description = "Retrieves the most recent LLM user data from a specific trace stream within a time range. Users group multiple traces that share the same user ID. Returns user summaries including user IDs, event counts, LLM usage statistics, cost, and timing information.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
        ("filter" = Option<String>, Query, description = "filter, eg: a=b AND c=d"),
        ("from" = i64, Query, description = "from"),
        ("size" = i64, Query, description = "size"),
        ("start_time" = i64, Query, description = "start time"),
        ("end_time" = i64, Query, description = "end time"),
        ("timeout" = Option<i64>, Query, description = "timeout, seconds"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::PaginatedResponse, example = json!({
            "took": 155,
            "total": 2,
            "from": 0,
            "size": 10,
            "hits": [
                {
                    "user_id": "user-12345",
                    "first_event": 1234567890,
                    "last_event": 1234567900,
                    "total_events": 16,
                    "gen_ai_usage_total_tokens": 885,
                    "gen_ai_usage_cost": 105.30
                }
            ]
        })),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "List recent LLM users from a trace stream: user_id, event count, token usage, cost.", "category": "traces"})),
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"}))
    )
)]
pub async fn get_latest_users(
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
            "/api/{org_id}/{stream_name}/traces/user",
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
    // F2: the filter is spliced into WHERE, so it has to be one boolean expression.
    if let Err(e) = config::utils::sql::validate_optional_where_fragment(&filter) {
        return MetaHttpResponse::bad_request(format!("invalid filter: {e}"));
    }

    let from = query
        .get("from")
        .map_or(0, |v| v.parse::<i64>().unwrap_or(0))
        .max(0);
    let size = query
        .get("size")
        .map_or(10, |v| v.parse::<i64>().unwrap_or(10))
        .max(0);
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

    let stream_type = StreamType::Traces;
    let layout =
        super::schema_compat::stream_llm_layout(org_id.as_str(), stream_name.as_str(), stream_type)
            .await;
    let llm_cols = if layout.has_gen_ai {
        super::schema_compat::LlmColumns::current()
    } else {
        super::schema_compat::LlmColumns::legacy()
    };
    let user_id_col = llm_cols.user_id;
    let user_id_opt = Some(user_id.to_string());

    let query_sql = build_latest_users_page_sql(&stream_name, user_id_col, &filter, layout);
    let total_sql = build_latest_users_total_sql(&stream_name, user_id_col, &filter);
    if let Some(response) =
        super::check_sql_permissions(&org_id, user_id, &query_sql, &trace_id).await
    {
        return response;
    }
    if let Some(response) =
        super::check_sql_permissions(&org_id, user_id, &total_sql, &trace_id).await
    {
        return response;
    }

    let cache = CacheMode::from_flags(get_use_cache_from_request(&query), false);
    let total_req = Request::new(total_sql, start_time, end_time)
        .with_size(1)
        .with_timeout(timeout);

    let (users_data, total) = if size == 0 {
        // Never send LIMIT 0: DataFusion expands size 0 into the default 10k row limit.
        let resp_total = match search_service::search(
            SearchInput::new(&trace_id, &org_id, stream_type, total_req)
                .with_cache(cache)
                .with_user_id(user_id_opt.as_deref())
                .with_range_limit(RangeLimit::Skip),
        )
        .instrument(http_span.clone())
        .await
        {
            Ok(res) => res,
            Err(err) => {
                return user_error_response(&org_id, stream_type, start, &err, trace_id);
            }
        };
        append_partial_warning(&mut range_error, &resp_total);
        (Vec::new(), parse_total_users(&resp_total.hits))
    } else {
        // Fetch one extra grouped row to detect `has_more` and skip total scan on short page 1.
        let page_req = Request::new(query_sql, start_time, end_time)
            .with_from(from)
            .with_size(size.saturating_add(1))
            .with_timeout(timeout);
        let resp_page = match search_service::search(
            SearchInput::new(&trace_id, &org_id, stream_type, page_req)
                .with_cache(cache)
                .with_user_id(user_id_opt.as_deref())
                .with_range_limit(RangeLimit::Skip),
        )
        .instrument(http_span.clone())
        .await
        {
            Ok(res) => res,
            Err(err) => {
                return user_error_response(&org_id, stream_type, start, &err, trace_id);
            }
        };
        append_partial_warning(&mut range_error, &resp_page);

        let page_size = usize::try_from(size).unwrap_or(usize::MAX);
        let mut users_data = parse_user_items(&resp_page.hits);
        let has_more = users_data.len() > page_size;
        users_data.truncate(page_size);

        let total = if from == 0 && !has_more {
            users_data.len()
        } else {
            match search_service::search(
                SearchInput::new(&trace_id, &org_id, stream_type, total_req)
                    .with_cache(cache)
                    .with_user_id(user_id_opt.as_deref())
                    .with_range_limit(RangeLimit::Skip),
            )
            .instrument(http_span.clone())
            .await
            {
                Ok(resp_total) => {
                    append_partial_warning(&mut range_error, &resp_total);
                    resolve_total_users(
                        parse_total_users(&resp_total.hits),
                        from,
                        users_data.len(),
                        has_more,
                    )
                }
                Err(err) => {
                    log::warn!(
                        "[trace_id {trace_id}] get users total count failed, using lower bound: {err:?}"
                    );
                    append_warning(
                        &mut range_error,
                        "Total user count query failed; total is a lower bound",
                    );
                    resolve_total_users(0, from, users_data.len(), has_more)
                }
            }
        };
        (users_data, total)
    };

    let time = start.elapsed().as_secs_f64();
    record_user_metrics(&org_id, stream_type, "200", time);

    MetaHttpResponse::json(PaginatedResponse {
        took: (time * 1000.0) as usize,
        total,
        from,
        size,
        hits: users_data
            .into_iter()
            .map(|v| json::to_value(v).unwrap())
            .collect(),
        trace_id,
        function_error: range_error,
    })
}

fn user_error_response(
    org_id: &str,
    stream_type: StreamType,
    start: std::time::Instant,
    err: &infra::errors::Error,
    trace_id: String,
) -> Response {
    record_user_metrics(org_id, stream_type, "500", start.elapsed().as_secs_f64());
    log::error!("get users latest data error: {err:?}");
    map_error_to_http_response(err, Some(trace_id))
}

fn record_user_metrics(org_id: &str, stream_type: StreamType, status: &str, elapsed: f64) {
    let labels = [
        "/api/org/traces/user",
        status,
        org_id,
        stream_type.as_str(),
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

fn append_warning(base: &mut String, warning: &str) {
    if warning.is_empty() {
        return;
    }
    if !base.is_empty() {
        base.push_str("; ");
    }
    base.push_str(warning);
}

fn append_partial_warning(base: &mut String, resp: &SearchResponse) {
    if !resp.is_partial && resp.function_error.is_empty() {
        return;
    }
    let warning = if resp.function_error.is_empty() {
        "Partial search results returned".to_string()
    } else {
        resp.function_error.join("; ")
    };
    append_warning(base, &warning);
}

/// Preserves the SQL page order so consecutive pages remain consistent.
fn parse_user_items(hits: &[json::Value]) -> Vec<UserResponseItem> {
    hits.iter()
        .filter_map(|item| {
            let user_id = item.get("user_id").and_then(|v| v.as_str())?.to_string();
            let total_events = item
                .get("total_events")
                .map_or(0, json::get_int_value)
                .max(0);
            Some(UserResponseItem {
                user_id,
                first_event: item.get("first_event").map_or(0, json::get_int_value),
                last_event: item.get("last_event").map_or(0, json::get_int_value),
                total_events: u32::try_from(total_events).unwrap_or(u32::MAX),
                gen_ai_usage_total_tokens: item
                    .get("gen_ai_usage_total_tokens")
                    .map_or(0, json::get_int_value),
                gen_ai_usage_cost: item
                    .get("gen_ai_usage_cost")
                    .map_or(0.0, json::get_float_value),
            })
        })
        .collect()
}

fn parse_total_users(hits: &[json::Value]) -> usize {
    hits.first()
        .and_then(|hit| hit.get("total_users"))
        .map_or(0, json::get_int_value)
        .max(0) as usize
}

fn resolve_total_users(approx_total: usize, from: i64, page_len: usize, has_more: bool) -> usize {
    let offset = usize::try_from(from).unwrap_or(0);
    if page_len == 0 && !has_more {
        if offset == 0 { 0 } else { approx_total }
    } else {
        let floor = offset
            .saturating_add(page_len)
            .saturating_add(usize::from(has_more));
        approx_total.max(floor)
    }
}

fn user_where_clause(user_id_col: &str, filter: &str) -> String {
    // Parentheses keep an OR in the filter from escaping the user-id predicate it is ANDed onto.
    if filter.is_empty() {
        format!("{user_id_col} IS NOT NULL AND {user_id_col} != ''")
    } else {
        format!("{user_id_col} IS NOT NULL AND {user_id_col} != '' AND ({filter})")
    }
}

fn build_latest_users_page_sql(
    stream_name: &str,
    user_id_col: &str,
    filter: &str,
    layout: super::schema_compat::StreamLlmLayout,
) -> String {
    let stream_ident = quote_identifier(stream_name);
    let user_filter = user_where_clause(user_id_col, filter);
    let (total_tokens_expr, cost_expr) = if layout.has_gen_ai {
        (
            super::session::usage_rule("gen_ai_usage_total_tokens", layout.has_operation_name),
            super::session::usage_rule("gen_ai_usage_cost", layout.has_operation_name),
        )
    } else {
        (
            "sum(llm_usage_tokens_total)".to_string(),
            "sum(llm_usage_cost_total)".to_string(),
        )
    };
    // Join distinct (user, trace) pairs to per-trace usage with filters in WHERE so shared traces,
    // child-span usage, match_all(), and subquery filters all preserve exact semantics.
    format!(
        "SELECT ut.user_id as user_id, \
        min(tu.trace_start_time) as first_event, \
        max(tu.trace_end_time) as last_event, \
        max(tu.trace_last_ts) as zo_sql_timestamp, \
        count(*) as total_events, \
        COALESCE(sum(tu.trace_total_tokens), 0) as gen_ai_usage_total_tokens, \
        COALESCE(sum(tu.trace_cost), 0) as gen_ai_usage_cost \
        FROM (SELECT DISTINCT {user_id_col} as user_id, trace_id \
        FROM {stream_ident} \
        WHERE {user_filter}) ut \
        JOIN (SELECT trace_id, \
        min(start_time) as trace_start_time, \
        max(end_time) as trace_end_time, \
        max({TIMESTAMP_COL_NAME}) as trace_last_ts, \
        {total_tokens_expr} as trace_total_tokens, \
        {cost_expr} as trace_cost \
        FROM {stream_ident} \
        GROUP BY trace_id) tu \
        ON ut.trace_id = tu.trace_id \
        GROUP BY ut.user_id \
        ORDER BY zo_sql_timestamp DESC, user_id ASC"
    )
}

fn build_latest_users_total_sql(stream_name: &str, user_id_col: &str, filter: &str) -> String {
    let stream_ident = quote_identifier(stream_name);
    let user_filter = user_where_clause(user_id_col, filter);
    format!(
        "SELECT approx_distinct({user_id_col}) as total_users \
        FROM {stream_ident} \
        WHERE {user_filter}"
    )
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::{super::schema_compat::StreamLlmLayout, *};

    #[test]
    fn parse_user_items_preserves_sql_sort_order_and_fields() {
        let hits = vec![
            json!({
                "user_id": "user-newer-ts",
                "first_event": 500,
                "last_event": 1000,
                "total_events": 3,
                "gen_ai_usage_total_tokens": 450,
                "gen_ai_usage_cost": 0.03
            }),
            json!({
                "user_id": "user-older-ts-longer-span",
                "first_event": 100,
                "last_event": 9000,
                "total_events": 1,
                "gen_ai_usage_total_tokens": 200,
                "gen_ai_usage_cost": 0.01
            }),
            json!({"other": "missing_user_id"}),
        ];
        let items = parse_user_items(&hits);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].user_id, "user-newer-ts");
        assert_eq!(items[0].first_event, 500);
        assert_eq!(items[0].last_event, 1000);
        assert_eq!(items[0].total_events, 3);
        assert_eq!(items[0].gen_ai_usage_total_tokens, 450);
        assert!((items[0].gen_ai_usage_cost - 0.03).abs() < 1e-10);
        assert_eq!(items[1].user_id, "user-older-ts-longer-span");
    }

    #[test]
    fn total_users_query_and_resolution_enforce_pagination_floor() {
        let unfiltered = build_latest_users_total_sql("a\"b", "user_id", "");
        assert_eq!(
            unfiltered,
            "SELECT approx_distinct(user_id) as total_users \
             FROM \"a\"\"b\" \
             WHERE user_id IS NOT NULL AND user_id != ''"
        );
        let filtered = build_latest_users_total_sql("a\"b", "user_id", "service_name = 'api'");
        assert_eq!(
            filtered,
            "SELECT approx_distinct(user_id) as total_users \
             FROM \"a\"\"b\" \
             WHERE user_id IS NOT NULL AND user_id != '' AND (service_name = 'api')"
        );
        assert_eq!(parse_total_users(&[json!({"total_users": 420})]), 420);
        assert_eq!(parse_total_users(&[]), 0);

        assert_eq!(resolve_total_users(420, 0, 10, true), 420);
        // HLL undercount must never hide the next page when the extra row proved `has_more`.
        assert_eq!(resolve_total_users(9, 0, 10, true), 11);
        assert_eq!(resolve_total_users(18, 10, 10, true), 21);
        assert_eq!(resolve_total_users(18, 10, 10, false), 20);
        assert_eq!(resolve_total_users(0, 10, 10, true), 21);
        assert_eq!(resolve_total_users(5, 0, 0, false), 0);
        assert_eq!(resolve_total_users(50, 100, 0, false), 50);
    }

    #[test]
    fn append_warning_and_partial_warning_preserve_all_messages() {
        let mut msg = String::new();
        let clean = SearchResponse::default();
        append_partial_warning(&mut msg, &clean);
        assert!(msg.is_empty());

        let partial = SearchResponse {
            is_partial: true,
            ..Default::default()
        };
        append_partial_warning(&mut msg, &partial);
        assert_eq!(msg, "Partial search results returned");

        let with_err = SearchResponse {
            is_partial: true,
            function_error: vec!["node timeout".to_string()],
            ..Default::default()
        };
        append_partial_warning(&mut msg, &with_err);
        assert_eq!(msg, "Partial search results returned; node timeout");

        append_warning(
            &mut msg,
            "Total user count query failed; total is a lower bound",
        );
        assert_eq!(
            msg,
            "Partial search results returned; node timeout; \
             Total user count query failed; total is a lower bound"
        );
    }

    #[test]
    fn user_sql_authorizes_every_stream_referenced_by_filters() {
        for filter in [
            "user_id IN (SELECT user_id FROM \"other\")",
            "1=1) UNION SELECT user_id FROM \"other\" WHERE (1=1",
        ] {
            assert!(config::utils::sql::validate_optional_where_fragment(filter).is_ok());
            let page_sql = build_latest_users_page_sql(
                "default",
                "user_id",
                filter,
                StreamLlmLayout::default(),
            );
            let total_sql = build_latest_users_total_sql("default", "user_id", filter);
            for sql in [&page_sql, &total_sql] {
                let tables = openobserve_core::authz::resolve_sql_tables(sql).unwrap();
                let names: Vec<_> = tables.iter().map(|t| t.table()).collect();
                assert!(
                    names.contains(&"default") && names.contains(&"other"),
                    "{sql}"
                );
            }
        }
    }

    #[test]
    fn user_page_sql_joins_distinct_user_traces_to_per_trace_usage_with_where_filters() {
        let current = build_latest_users_page_sql(
            "a\"b",
            "user_id",
            "match_all('timeout') AND user_id = 'Alice'",
            StreamLlmLayout {
                has_gen_ai: true,
                has_operation_name: true,
            },
        );
        assert!(current.contains(
            "FROM (SELECT DISTINCT user_id as user_id, trace_id FROM \"a\"\"b\" \
             WHERE user_id IS NOT NULL AND user_id != '' \
             AND (match_all('timeout') AND user_id = 'Alice')) ut"
        ));
        assert!(!current.contains("FROM \"a\"b\""));
        assert!(!current.contains("max(CASE WHEN"));
        assert!(!current.contains("max(user_id)"));
        assert!(
            current.contains("FROM \"a\"\"b\" GROUP BY trace_id) tu ON ut.trace_id = tu.trace_id")
        );
        assert!(current.contains("max(tu.trace_last_ts) as zo_sql_timestamp"));
        assert!(current.contains("count(*) as total_events"));
        assert!(!current.contains("count(DISTINCT trace_id)"));
        assert!(
            current.ends_with("GROUP BY ut.user_id ORDER BY zo_sql_timestamp DESC, user_id ASC")
        );
        assert!(!current.contains("array_agg"));
        assert!(!current.contains("trace_id IN"));
        let llm_call = "(gen_ai_operation_name IS NULL OR gen_ai_operation_name IN \
                        ('chat', 'text_completion', 'generate_content', 'embeddings'))";
        for (column, alias) in [
            ("gen_ai_usage_total_tokens", "trace_total_tokens"),
            ("gen_ai_usage_cost", "trace_cost"),
        ] {
            assert!(current.contains(&format!(
                "COALESCE(NULLIF(sum(CASE WHEN {llm_call} THEN {column} ELSE 0 END), 0), \
                 sum(CASE WHEN gen_ai_operation_name = 'invoke_agent' THEN {column} END), 0) \
                 as {alias}"
            )));
        }

        let no_op = build_latest_users_page_sql(
            "default",
            "user_id",
            "a = 1 OR b = 2",
            StreamLlmLayout {
                has_gen_ai: true,
                has_operation_name: false,
            },
        );
        assert!(no_op.contains("AND (a = 1 OR b = 2)) ut"));
        assert!(no_op.contains("sum(gen_ai_usage_total_tokens) as trace_total_tokens"));
        assert!(no_op.contains("sum(gen_ai_usage_cost) as trace_cost"));
        assert!(!no_op.contains("gen_ai_operation_name"));

        let legacy =
            build_latest_users_page_sql("default", "llm_user_id", "", StreamLlmLayout::default());
        assert!(legacy.contains(
            "SELECT DISTINCT llm_user_id as user_id, trace_id FROM \"default\" \
             WHERE llm_user_id IS NOT NULL AND llm_user_id != ''"
        ));
        assert!(legacy.contains("sum(llm_usage_tokens_total) as trace_total_tokens"));
        assert!(legacy.contains("sum(llm_usage_cost_total) as trace_cost"));
        assert!(
            legacy.ends_with("GROUP BY ut.user_id ORDER BY zo_sql_timestamp DESC, user_id ASC")
        );
    }
}
