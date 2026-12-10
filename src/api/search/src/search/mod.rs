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

use std::io::Error;

use arrow_schema::Schema;
use axum::{
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::Utc;
#[cfg(feature = "enterprise")]
use config::meta::feature::Feature;
use config::{
    META_ORG_ID, TIMESTAMP_COL_NAME, get_config,
    meta::{
        agent_format,
        function::decode_query_fn,
        search::{
            AgentSearchMode, Request, ResultSchemaResponse, SearchEventType,
            SearchHistoryHitResponse, SearchHistoryRequest, SearchPartitionRequest, ValuesRequest,
        },
        self_reporting::usage::{RequestStats, USAGE_STREAM, UsageType},
        sql::extract_where,
        stream::StreamType,
        traces::session::{key_in_predicate, quote_identifier, quote_sql_string},
    },
    utils::{base64, json, query_range::clamp_start_time, time::now_micros},
};
use context::{Prepared, Refusal, SearchCtx};
use db::enrichment_table;
#[cfg(feature = "enterprise")]
use error_utils::map_error_to_http_response;
use hashbrown::HashMap;
use http::HeaderMap;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use search::{
    datafusion::logical_plan::projections::get_result_schema,
    sql::visitor::pickup_where::pickup_where,
};
use search_service as SearchService;
use search_service::{
    input::SearchInput,
    query_range::get_max_query_range,
    streaming::{collect, collect::search_by_partitions},
};
use tracing::{Instrument, Span};
use transform as functions;
use usage_reporting::{http_report_metrics, report_request_usage_stats};
#[cfg(feature = "enterprise")]
use utils::check_stream_permissions;
use utils::{StreamPermissionResourceType, get_list_from_request};

use crate::common::{
    meta::http::HttpResponse as MetaHttpResponse,
    utils::http::{
        get_clear_cache_from_request, get_or_create_trace_id, get_use_cache_from_request,
        get_work_group,
    },
};

pub(crate) mod around;
pub(crate) mod context;
pub mod error_utils;
pub mod multi_streams;
pub mod patterns;
pub mod query_functions;
#[cfg(feature = "enterprise")]
pub mod query_manager;
pub mod saved_view;
#[cfg(feature = "enterprise")]
pub mod search_inspector;
pub mod search_job;
pub mod search_stream;
pub mod utils;

#[utoipa::path(
    post,
    path = "/{org_id}/_search",
    context_path = "/api",
    tag = "Search",
    operation_id = "SearchSQL",
    summary = "Search data with SQL",
    description = "Executes SQL queries against log streams with support for complex search patterns, time range filtering, aggregations, and histogram generation. Supports advanced features like multi-stream searches, caching, and UI optimizations for dashboard visualizations.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("type" = Option<String>, Query, description = "Stream type. one of: logs, metrics, traces. Defaults to logs."),
        ("is_ui_histogram" = Option<bool>, Query, description = "Whether to return histogram data for UI (default: false)"),
        ("validate" = Option<bool>, Query, description = "Validate query fields against stream schema and User-Defined Schema (UDS). When enabled, returns error if queried fields are not in schema or not allowed by UDS (default: false)"),
    ),
    request_body(content = inline(Request), description = "Search query", content_type = "application/json", example = json!({
        "query": {
            "sql": "select * from k8s",
            "start_time": 1675182660872049i64,
            "end_time": 1675185660872049i64,
            "from": 0,
            "size": 10
        }
    })),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::Response, example = json!({
            "took": 155,
            "hits": [
                {
                    "_p": "F",
                    "_timestamp": 1674213225158000i64,
                    "kubernetes": {
                        "container_hash": "dkr.ecr.us-west-2.amazonaws.com/openobserve@sha256:3dbbb0dc1eab2d5a3b3e4a75fd87d194e8095c92d7b2b62e7cdbd07020f54589",
                        "container_image": "dkr.ecr.us-west-2.amazonaws.com/openobserve:v0.0.3",
                        "container_name": "openobserve",
                        "docker_id": "eb0983bdb9ff9360d227e6a0b268fe3b24a0868c2c2d725a1516c11e88bf5789",
                        "host": "ip.us-east-2.compute.internal",
                        "namespace_name": "openobserve",
                        "pod_id": "35a0421f-9203-4d73-9663-9ff0ce26d409",
                        "pod_name": "openobserve-ingester-0"
                    },
                    "log": "[2023-01-20T11:13:45Z INFO  actix_web::middleware::logger] 10.2.80.192 \"POST /api/demo/_bulk HTTP/1.1\" 200 68",
                    "stream": "stderr"
                }
            ],
            "total": 27179431,
            "from": 0,
            "size": 1,
            "scan_size": 28943
        })),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "Search data with SQL, you can use `match_all('foo')` to search with full text search, also you can use `str_match(field, 'bar')` to search in a specific field; start_time, end_time can't be zero, need to be a valid micro timestamp. Note: in summary mode only took/hits/total/from/size/columns/scan_size/function_error are returned; rows are never capped, so `size` is what controls how many you get. Tip: set agent_options.output_format='csv' to receive tabular hits as a compact csv block (~40% fewer tokens than json); 'md_table' for small result sets. Note: MCP defaults agent_options.mode to 'partition', so the server scans time partitions one by one, stops early once enough rows are collected, and accumulates reusable aggregation cache per partition — no need to set mode or split the time range into a loop.",
            "category": "search",
            "pinned": true
        }))
    )
)]
pub async fn search(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    Query(url_query): Query<HashMap<String, String>>,
    Json(req): Json<Request>,
) -> Response {
    let start = std::time::Instant::now();
    let http_span = context::http_span!("/api/{org_id}/_search", org_id = org_id.clone());

    let ctx =
        match SearchCtx::from_request(org_id, user_email, &headers, &http_span, url_query).await {
            Ok(ctx) => ctx,
            Err(refusal) => return refusal.response,
        };

    let (org_id, trace_id, stream_type) = (&ctx.org_id, &ctx.trace_id, ctx.stream_type);
    let use_partition_mode = req
        .agent_options
        .as_ref()
        .is_some_and(|o| o.mode == AgentSearchMode::Partition);
    let output_format = req.agent_options.as_ref().map(|o| o.output_format);

    let Prepared {
        input,
        shape,
        stream_names,
    } = match context::prepare_search(&ctx, req, |_| StreamPermissionResourceType::Search).await {
        Ok(v) => v,
        Err(refusal) => return refusal.response,
    };

    let search_type = input.req.search_type;
    let res = if use_partition_mode {
        search_by_partitions(input).instrument(http_span).await
    } else {
        collect::search(input).instrument(http_span).await
    };

    match res {
        Ok(mut res) => {
            res.set_took(start.elapsed().as_millis() as usize);
            shape.apply(&mut res);
            if let Some(output_format) = output_format {
                agent_format::apply_output_format(&mut res, output_format);
            }

            Json(res).into_response()
        }
        Err(err) => {
            // swap the engine's pruned valid-fields list for the real schema
            // so the error response can carry useful suggestions
            let err = utils::enrich_field_error(err, org_id, stream_type, &stream_names).await;
            let search_type = search_type.map(|t| t.to_string()).unwrap_or("".to_string());
            http_report_metrics(
                start,
                org_id,
                stream_type,
                &err.http_status().to_string(),
                "_search",
                &search_type,
                "",
            );
            log::error!("[trace_id {trace_id}] search error: {err}");
            error_utils::map_error_to_http_response(&err, Some(trace_id.clone()))
        }
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/{stream_name}/_around",
    context_path = "/api",
    tag = "Search",
    operation_id = "SearchAround",
    summary = "Search around specific log entry",
    description = "Searches for log entries around a specific key (timestamp or record identifier) within a stream. Returns logs before and after the specified key, useful for investigating context around specific events or errors.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "stream_name name"),
        ("type" = Option<String>, Query, description = "Stream type. Must be one of: logs, metrics, traces. Defaults to logs if not specified."),
        ("key" = i64, Query, description = "around key"),
        ("size" = i64, Query, description = "around size"),
        ("regions" = Option<String>, Query, description = "regions, split by comma"),
        ("timeout" = Option<i64>, Query, description = "timeout, seconds"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::Response, example = json!({
            "took": 155,
            "hits": [
                {
                    "_p": "F",
                    "_timestamp": 1674213225158000i64,
                    "kubernetes": {
                        "container_hash": "dkr.ecr.us-west-2.amazonaws.com/openobserve@sha256:3dbbb0dc1eab2d5a3b3e4a75fd87d194e8095c92d7b2b62e7cdbd07020f54589",
                        "container_image": "dkr.ecr.us-west-2.amazonaws.com/openobserve:v0.0.3",
                        "container_name": "openobserve",
                        "docker_id": "eb0983bdb9ff9360d227e6a0b268fe3b24a0868c2c2d725a1516c11e88bf5789",
                        "host": "ip.us-east-2.compute.internal",
                        "namespace_name": "openobserve",
                        "pod_id": "35a0421f-9203-4d73-9663-9ff0ce26d409",
                        "pod_name": "openobserve-ingester-0"
                    },
                    "log": "[2023-01-20T11:13:45Z INFO  actix_web::middleware::logger] 10.2.80.192 \"POST /api/demo/_bulk HTTP/1.1\" 200 68",
                    "stream": "stderr"
                }
            ],
            "total": 10,
            "from": 0,
            "size": 10,
            "scan_size": 28943
        })),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Search logs around a timestamp. Note: in summary mode only took/hits/total/from/size/columns/scan_size/function_error are returned; rows are never capped, so `size` is what controls how many records you get around the key.", "category": "search"}))
    )
)]
pub async fn around_v1(
    Path((org_id, stream_name)): Path<(String, String)>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
    Query(url_query): Query<HashMap<String, String>>,
) -> Response {
    around_inner(org_id, stream_name, headers, user_email, url_query, None).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/{stream_name}/_around",
    context_path = "/api",
    tag = "Search",
    operation_id = "SearchAroundV2",
    summary = "Search around specific log record",
    description = "Advanced version of around search that accepts a full log record in the request body instead of just a key. Searches for log entries around the specified record, providing better context matching based on the complete record data.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "stream_name name"),
        ("size" = i64, Query, description = "around size"),
        ("regions" = Option<String>, Query, description = "regions, split by comma"),
        ("timeout" = Option<i64>, Query, description = "timeout, seconds"),
    ),
    request_body(content = String, description = "around record data", content_type = "application/json", example = json!({
        "_timestamp": 1675182660872049i64,
        "container_image": "dkr.ecr.us-west-2.amazonaws.com/openobserve:v0.0.3",
        "container_name": "openobserve",
        "docker_id": "eb0983bdb9ff9360d227e6a0b268fe3b24a0868c2c2d725a1516c11e88bf5789",
        "host": "ip.us-east-2.compute.internal",
        "namespace_name": "openobserve",
        "pod_id": "35a0421f-9203-4d73-9663-9ff0ce26d409",
        "pod_name": "openobserve-ingester-0"
    })),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::Response, example = json!({
            "took": 155,
            "hits": [
                {
                    "_p": "F",
                    "_timestamp": 1674213225158000i64,
                    "kubernetes": {
                        "container_hash": "dkr.ecr.us-west-2.amazonaws.com/openobserve@sha256:3dbbb0dc1eab2d5a3b3e4a75fd87d194e8095c92d7b2b62e7cdbd07020f54589",
                        "container_image": "dkr.ecr.us-west-2.amazonaws.com/openobserve:v0.0.3",
                        "container_name": "openobserve",
                        "docker_id": "eb0983bdb9ff9360d227e6a0b268fe3b24a0868c2c2d725a1516c11e88bf5789",
                        "host": "ip.us-east-2.compute.internal",
                        "namespace_name": "openobserve",
                        "pod_id": "35a0421f-9203-4d73-9663-9ff0ce26d409",
                        "pod_name": "openobserve-ingester-0"
                    },
                    "log": "[2023-01-20T11:13:45Z INFO  actix_web::middleware::logger] 10.2.80.192 \"POST /api/demo/_bulk HTTP/1.1\" 200 68",
                    "stream": "stderr"
                }
            ],
            "total": 10,
            "from": 0,
            "size": 10,
            "scan_size": 28943
        })),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn around_v2(
    Path((org_id, stream_name)): Path<(String, String)>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
    Query(url_query): Query<HashMap<String, String>>,
    body: axum::body::Bytes,
) -> Response {
    around_inner(
        org_id,
        stream_name,
        headers,
        user_email,
        url_query,
        Some(body),
    )
    .await
}

#[utoipa::path(
    get,
    path = "/{org_id}/{stream_name}/_values",
    context_path = "/api",
    tag = "Search",
    operation_id = "SearchValues",
    summary = "Get distinct field values",
    description = "Retrieves the top N distinct values for specified fields within a stream and time range. Supports filtering, keyword search, and frequency counting. Essential for building dynamic filters, dropdowns, and understanding data cardinality in dashboards and analytics.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "stream_name name"),
        ("type" = Option<String>, Query, description = "Stream type. Must be one of: logs, metrics, traces. Defaults to logs if not specified."),
        ("fields" = String, Query, description = "fields, split by comma"),
        ("filter" = Option<String>, Query, description = "filter, eg: a=b"),
        ("keyword" = Option<String>, Query, description = "keyword, eg: abc"),
        ("size" = i64, Query, description = "size"), // topN
        ("from" = i64, Query, description = "from"), // fromK
        ("start_time" = i64, Query, description = "start time"),
        ("end_time" = i64, Query, description = "end time"),
        ("regions" = Option<String>, Query, description = "regions, split by comma"),
        ("timeout" = Option<i64>, Query, description = "timeout, seconds"),
        ("no_count" = Option<bool>, Query, description = "no need count, true of false"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::Response, example = json!({
            "took": 155,
            "values": [
                {
                    "field": "field1",
                    "values": ["value1", "value2"]
                }
            ]
        })),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get distinct values for a field", "category": "search"}))
    )
)]
pub async fn values(
    Path((org_id, stream_name)): Path<(String, String)>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
    Query(url_query): Query<HashMap<String, String>>,
) -> Response {
    let http_span = context::http_span!(
        "/api/{org_id}/{stream_name}/_values",
        org_id = org_id.clone(),
        stream_name = stream_name.clone()
    );
    let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();

    let ctx =
        match SearchCtx::from_request(org_id, user_email, &headers, &http_span, url_query).await {
            Ok(ctx) => ctx,
            Err(refusal) => return refusal.response,
        };

    let field_reqs = match values_request_from_url(&ctx.url_query, &stream_name, ctx.stream_type) {
        Ok(values_req) => prepare_values(&ctx, values_req).await,
        Err(refusal) => Err(refusal),
    };
    let (field_reqs, from) = match field_reqs {
        Ok(v) => v,
        Err(refusal) => return refusal.response,
    };

    let (org_id, trace_id, stream_type) = (ctx.org_id.as_str(), &ctx.trace_id, ctx.stream_type);

    let mut resp = config::meta::search::Response::default();
    let mut work_group_set = Vec::with_capacity(field_reqs.len());
    let (mut size, mut range, mut sql, mut num_fn) = (0, (0, 0), String::new(), 0);
    for (input, field) in field_reqs {
        let query = &input.req.query;
        (size, range) = (query.size, (query.start_time, query.end_time));
        num_fn = query.query_fn.is_some() as u16;
        sql = query.sql.clone();

        let ret = match collect::search(input).instrument(http_span.clone()).await {
            Ok(res) => res,
            Err(err) => {
                http_report_metrics(start, org_id, stream_type, "500", "_values/v1", "", "");
                log::error!("search values error: {err:?}");
                return error_utils::map_error_to_http_response(&err, Some(trace_id.clone()));
            }
        };

        resp.hits.push(values_hit(&field, &ret.hits, from));
        resp.scan_size = std::cmp::max(resp.scan_size, ret.scan_size);
        resp.scan_records = std::cmp::max(resp.scan_records, ret.scan_records);
        resp.cached_ratio = std::cmp::max(resp.cached_ratio, ret.cached_ratio);
        resp.peak_memory_usage = Some(
            resp.peak_memory_usage
                .unwrap_or(0.0)
                .max(ret.peak_memory_usage.unwrap_or(0.0)),
        );
        // fields run one after another, so their took details add up
        resp.took_detail.add(&ret.took_detail);
        resp.is_partial |= ret.is_partial;
        search_service::merge_function_errors(&mut resp.function_error, ret.function_error);
        if resp.new_start_time.is_none() {
            (resp.new_start_time, resp.new_end_time) = (ret.new_start_time, ret.new_end_time);
        }
        work_group_set.push(ret.work_group);
    }

    resp.total = resp.hits.len();
    resp.size = size;
    resp.set_took(start.elapsed().as_millis() as usize);

    let time = start.elapsed().as_secs_f64();
    http_report_metrics(start, org_id, stream_type, "200", "_values/v1", "", "");

    let req_stats = RequestStats {
        records: resp.hits.len() as i64,
        response_time: time * 1000.0,
        size: resp.scan_size as f64,
        scan_files: (resp.scan_files > 0).then_some(resp.scan_files as i64),
        request_body: Some(sql),
        user_email: Some(ctx.user_id.clone()),
        min_ts: Some(range.0),
        max_ts: Some(range.1),
        cached_ratio: Some(resp.cached_ratio),
        search_type: Some(SearchEventType::Values),
        trace_id: Some(trace_id.clone()),
        took_wait_in_queue: Some(resp.took_detail.wait_in_queue),
        work_group: get_work_group(work_group_set),
        peak_memory_usage: resp.peak_memory_usage,
        ..Default::default()
    };
    report_request_usage_stats(
        req_stats,
        org_id,
        &stream_name,
        stream_type,
        UsageType::SearchTopNValues,
        num_fn,
        started_at,
    )
    .await;

    Json(resp).into_response()
}

/// The fields' shared request, whose SQL keeps their FROM and WHERE, and one GROUP BY search per
/// requested field the stream has; `no_count` drops the counts and sorts values alphabetically.
#[tracing::instrument(name = "handler:search:build_search_request_per_field", skip_all)]
async fn build_search_request_per_field(
    req: &ValuesRequest,
    org_id: &str,
    stream_type: StreamType,
    keyword: &str,
    from: i64,
) -> Result<(Request, Vec<(Request, String)>), Error> {
    let stream_name = req.stream_name.as_str();
    let schema = infra::schema::get(org_id, stream_name, stream_type)
        .await
        .unwrap_or_else(|_| Schema::empty());
    let fields = req
        .fields
        .iter()
        .filter(|field| schema.field_with_name(field).is_ok())
        .cloned()
        .collect::<Vec<_>>();
    let no_count = req.no_count;

    let (start_time, end_time) = if stream_type == StreamType::EnrichmentTables {
        let start_time = enrichment_table::get_start_time(org_id, stream_name).await;
        (start_time, now_micros())
    } else {
        (req.start_time.unwrap_or(0), req.end_time.unwrap_or(0))
    };
    // prepare_values refuses a missing time only after authorizing, as `_values` always did.
    let (start_time, end_time) = if start_time == end_time && start_time != 0 {
        (start_time - 1, end_time + 1)
    } else {
        (start_time, end_time)
    };

    let decoded_sql = base64::decode_url(&req.sql).unwrap_or_default();
    let mut query = config::meta::search::Query {
        sql: decoded_sql.clone(),
        size: req
            .size
            .unwrap_or(get_config().limit.query_values_default_num),
        start_time,
        end_time,
        query_fn: req.vrl_fn.as_deref().and_then(decode_query_fn),
        ..Default::default()
    };

    let sql_where = match req.filter.as_deref() {
        Some("") => String::new(),
        Some(filter) => {
            let predicate = values_filter_predicate(filter, &schema).map_err(Error::other)?;
            format!("WHERE {predicate}")
        }
        None if decoded_sql.is_empty() => String::new(),
        None => {
            query.uses_zo_fn = functions::get_all_transform_keys(org_id)
                .await
                .iter()
                .any(|fn_name| decoded_sql.contains(&format!("{fn_name}(")));
            match pickup_where(&decoded_sql).map_err(Error::other)? {
                Some(v) => format!("WHERE {v}"),
                None => String::new(),
            }
        }
    };

    let req = config::meta::search::Request {
        query,
        regions: req.regions.clone(),
        clusters: req.clusters.clone(),
        timeout: req.timeout.unwrap_or(0),
        search_type: Some(SearchEventType::Values),
        use_cache: req.use_cache,
        use_index: true,
        clear_cache: req.clear_cache,
        ..Default::default()
    };

    // The handlers drop the first `from` rows, since an explicit LIMIT makes the engine ignore it.
    let limit = req.query.size.saturating_add(from);
    let stream = quote_identifier(stream_name);
    let mut base = req.clone();
    base.query.sql = format!("SELECT {TIMESTAMP_COL_NAME} FROM {stream} {sql_where}");
    let mut requests = Vec::new();
    for field in fields {
        let column = quote_identifier(&field);
        let sql_where = values_field_where(&sql_where, &column, keyword);
        let sql = if no_count {
            format!(
                "SELECT {column} AS zo_sql_key FROM {stream} {sql_where} GROUP BY zo_sql_key order by zo_sql_key asc limit {limit}"
            )
        } else {
            format!(
                "SELECT {column} AS zo_sql_key, COUNT(*) AS zo_sql_num FROM {stream} {sql_where} GROUP BY zo_sql_key order by zo_sql_num desc, zo_sql_key asc limit {limit}"
            )
        };

        let mut req = req.clone();
        req.query.sql = sql;
        requests.push((req, field));
    }

    Ok((base, requests))
}

/// Parses a values request into one search per field the stream has, authorized first, and the
/// rows `from` skips at the front of each field's result.
pub(crate) async fn prepare_values(
    ctx: &SearchCtx,
    mut values_req: ValuesRequest,
) -> Result<(Vec<(SearchInput, String)>, usize), Refusal> {
    if let Some(refusal) = protected_values_refusal(&values_req.stream_name, &ctx.trace_id) {
        return Err(refusal);
    }

    values_req.use_cache = get_use_cache_from_request(&ctx.url_query);
    let keyword = match values_req.keyword.trim() {
        "" => ctx.url_query.get("keyword").map_or("", |v| v.trim()),
        keyword => keyword,
    }
    .to_string();
    let from = values_req.from.unwrap_or(0).max(0);
    let (base, reqs) =
        build_search_request_per_field(&values_req, &ctx.org_id, ctx.stream_type, &keyword, from)
            .await
            .map_err(|e| Refusal::bad_request(&e.to_string()))?;

    // Checked on the fields' shared FROM and WHERE, also when the stream has none of the fields.
    let clear_cache = base
        .clear_cache
        .then_some(std::slice::from_ref(&values_req.stream_name));
    let query_fn = values_req.vrl_fn.as_deref();
    let resource = StreamPermissionResourceType::Search;
    context::authorize(
        ctx,
        resource,
        &base.query.sql,
        query_fn.as_slice(),
        clear_cache,
    )
    .await?;

    if base.query.start_time == 0 {
        return Err(Refusal::bad_request("start_time is empty"));
    }
    if base.query.end_time == 0 {
        return Err(Refusal::bad_request("end_time is empty"));
    }

    let searches = reqs
        .into_iter()
        .map(|(req, field)| (ctx.search_input(req), field))
        .collect();
    Ok((searches, from as usize))
}

/// The `{field, values}` hit a values response carries for one field's GROUP BY rows past `from`.
pub(crate) fn values_hit(field: &str, rows: &[json::Value], from: usize) -> json::Value {
    let values = rows
        .iter()
        .skip(from)
        .map(|row| {
            let key = row.get("zo_sql_key").map(json::get_string_value);
            let num = row.get("zo_sql_num").and_then(json::Value::as_i64);
            json::json!({
                "zo_sql_key": key.unwrap_or_default(),
                "zo_sql_num": num.unwrap_or_default(),
            })
        })
        .collect::<Vec<_>>();
    json::json!({ "field": field, "values": values })
}

/// The `_values` URL parameters as the request body `_values_stream` takes.
fn values_request_from_url(
    query: &HashMap<String, String>,
    stream_name: &str,
    stream_type: StreamType,
) -> Result<ValuesRequest, Refusal> {
    let Some(fields) = query.get("fields") else {
        return Err(Refusal::bad_request("fields is empty"));
    };

    let int = |key: &str| query.get(key).and_then(|v| v.parse::<i64>().ok());

    Ok(ValuesRequest {
        fields: fields.split(',').map(String::from).collect(),
        keyword: String::new(),
        from: int("from"),
        size: int("size"),
        no_count: query
            .get("no_count")
            .is_some_and(|v| v.eq_ignore_ascii_case("true") || v == "1"),
        regions: get_list_from_request(query, "regions"),
        clusters: get_list_from_request(query, "clusters"),
        vrl_fn: query.get("query_fn").cloned(),
        start_time: int("start_time"),
        end_time: int("end_time"),
        filter: query.get("filter").filter(|v| !v.is_empty()).cloned(),
        timeout: int("timeout"),
        use_cache: false,
        clear_cache: get_clear_cache_from_request(query),
        stream_name: stream_name.to_string(),
        stream_type,
        sql: query.get("sql").cloned().unwrap_or_default(),
    })
}

/// `_around` v1 (key in the URL) and v2 (record in `body`).
async fn around_inner(
    org_id: String,
    stream_name: String,
    headers: HeaderMap,
    user_email: UserEmail,
    url_query: HashMap<String, String>,
    body: Option<axum::body::Bytes>,
) -> Response {
    let start = std::time::Instant::now();

    #[cfg(feature = "enterprise")]
    {
        // the request's SQL or filter may read streams other than the one it names
        if let Err(e) = search_service::check_org_search_allowed(&org_id) {
            return MetaHttpResponse::search_refused(e);
        }
    }

    let http_span = context::http_span!(
        "/api/{org_id}/{stream_name}/_around",
        org_id = org_id.clone(),
        stream_name = stream_name.clone()
    );

    let ctx =
        match SearchCtx::from_request(org_id, user_email, &headers, &http_span, url_query).await {
            Ok(ctx) => ctx,
            Err(refusal) => return refusal.response,
        };
    let stream_type = ctx.stream_type;
    let stream_name = around::resolve_around_stream(&stream_name, None, &ctx.url_query);

    #[cfg(feature = "enterprise")]
    if let Some(res) = check_stream_permissions(
        &stream_name,
        &ctx.org_id,
        &ctx.user_id,
        &stream_type,
        StreamPermissionResourceType::Search,
    )
    .await
    {
        return res;
    }

    #[cfg(feature = "enterprise")]
    if let Some(res) = check_query_fn_permissions(
        &ctx.org_id,
        &ctx.user_id,
        ctx.url_query.get("query_fn").map(String::as_str).as_slice(),
    )
    .await
    {
        return res;
    }

    let ret = around::around(&ctx, &ctx.trace_id, http_span, &stream_name, body).await;

    match ret {
        Ok(res) => Json(res).into_response(),
        Err(err) => {
            http_report_metrics(start, &ctx.org_id, stream_type, "500", "_around", "", "");
            log::error!("search around error: {err:?}");
            error_utils::map_error_to_http_response(&err, Some(ctx.trace_id))
        }
    }
}

/// Builds `"col" IN ('v1','v2')` from a `col=v1,v2` filter whose column must be in `schema`.
fn values_filter_predicate(filter: &str, schema: &Schema) -> Result<String, &'static str> {
    let Some((col, vals)) = filter.split_once('=') else {
        return Err("Invalid filter format");
    };
    if schema.field_with_name(col).is_err() {
        return Err("Unknown filter column");
    }
    Ok(key_in_predicate(col, vals.split(',')))
}

/// Appends the case-insensitive `keyword` match on the already-quoted `column` to `sql_where`.
fn values_field_where(sql_where: &str, column: &str, keyword: &str) -> String {
    if keyword.is_empty() {
        return sql_where.to_string();
    }
    let matcher = format!(
        "str_match_ignore_case({column}, {})",
        quote_sql_string(keyword)
    );
    if sql_where.is_empty() {
        format!("WHERE {matcher}")
    } else {
        format!("{sql_where} AND {matcher}")
    }
}

/// Every stream `sql` reads, typed by its schema prefix as the search engine resolves it.
pub(crate) fn resolve_typed_stream_names(
    sql: &str,
    stream_type: StreamType,
) -> Result<Vec<(String, StreamType)>, infra::errors::Error> {
    use config::meta::sql::TableReferenceExt;

    Ok(openobserve_core::authz::resolve_sql_tables(sql)?
        .iter()
        .map(|t| (t.stream_name(), t.get_stream_type(stream_type)))
        .collect())
}

/// The org's own usage records, which cloud never refuses, so its usage page always loads.
#[cfg(feature = "cloud")]
fn is_own_usage_stream(stream: &str, stream_type: StreamType) -> bool {
    stream == USAGE_STREAM && stream_type == StreamType::Logs
}

/// The licence 429 unless every stream `sql` reads, under the type its SQL names, is exempt.
#[cfg(feature = "enterprise")]
fn search_license_refusal(org_id: &str, sql: &str, stream_type: StreamType) -> Option<Response> {
    // an unparsed query is checked as the whole org, so a parse gap never opens the gate
    let refused = match resolve_typed_stream_names(sql, stream_type) {
        Ok(streams) => streams.iter().find_map(|(stream, stream_type)| {
            #[cfg(feature = "cloud")]
            if is_own_usage_stream(stream, *stream_type) {
                return None;
            }
            search_service::check_search_allowed(org_id, Some((stream, *stream_type))).err()
        }),
        Err(_) => search_service::check_search_allowed(org_id, None).err(),
    };
    refused.map(MetaHttpResponse::search_refused)
}

/// The feature a search of `stream` needs; `None` for data no feature owns.
#[cfg(feature = "enterprise")]
fn stream_feature(_stream: &str, stream_type: StreamType) -> Option<Feature> {
    #[cfg(feature = "cloud")]
    if is_own_usage_stream(_stream, stream_type) {
        return None;
    }
    Feature::of_stream_type(stream_type)
}

/// The licence, contract or usage-limit refusal for the features reading `streams` needs.
#[cfg(feature = "enterprise")]
pub(crate) fn feature_refusal(org_id: &str, streams: &[(String, StreamType)]) -> Option<Response> {
    use infra::errors::ErrorCodes;
    use o2_enterprise::enterprise::license::{Denial, org_denial};

    let mut required: Vec<Feature> = streams
        .iter()
        .filter_map(|(stream, stream_type)| stream_feature(stream, *stream_type))
        .collect();
    required.sort_unstable_by_key(|feature| feature.index());
    required.dedup();
    let names = |missing: Vec<Feature>| {
        let names: Vec<&str> = missing.into_iter().map(Into::into).collect();
        names.join(", ")
    };
    let err = match org_denial(org_id, &required)? {
        Denial::License(missing) => ErrorCodes::LicenseFeatureNotEntitled(names(missing)),
        Denial::Contract(missing) => ErrorCodes::ContractFeatureNotEntitled(names(missing)),
        Denial::UsageLimit(block) => search_service::usage_limit_code(&block),
    };
    Some(
        (
            StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::FORBIDDEN),
            Json(MetaHttpResponse::error_code(err)),
        )
            .into_response(),
    )
}

/// The refusal naming every feature `sql`'s streams need that the org may not use; `None` =
/// allowed.
#[cfg(feature = "enterprise")]
pub(crate) fn sql_feature_refusal(
    org_id: &str,
    sql: &str,
    stream_type: StreamType,
    trace_id: &str,
) -> Option<Response> {
    match resolve_typed_stream_names(sql, stream_type) {
        Ok(streams) => feature_refusal(org_id, &streams),
        Err(e) => Some(map_error_to_http_response(&e, Some(trace_id.to_string()))),
    }
}

/// Whether `sql` reads only the org's own usage records, for the router to let through.
#[cfg(feature = "cloud")]
pub fn reads_only_own_usage(sql: &str, stream_type: StreamType) -> bool {
    resolve_typed_stream_names(sql, stream_type).is_ok_and(|streams| {
        !streams.is_empty()
            && streams
                .iter()
                .all(|(stream, stream_type)| is_own_usage_stream(stream, *stream_type))
    })
}

/// Requires the features and permission for every stream `sql` reads, under the type its SQL
/// names; `None` = allowed.
#[cfg(feature = "enterprise")]
pub(crate) async fn check_sql_stream_permissions(
    sql: &str,
    org_id: &str,
    user_id: &str,
    stream_type: StreamType,
    permission_resource_type: StreamPermissionResourceType,
    trace_id: &str,
) -> Option<Response> {
    // The route gate leaves the feature to us: a schema prefix in the SQL can name another type.
    if let Some(res) = sql_feature_refusal(org_id, sql, stream_type, trace_id) {
        return Some(res);
    }
    check_sql_stream_access(
        sql,
        org_id,
        user_id,
        stream_type,
        permission_resource_type,
        trace_id,
    )
    .await
}

/// Requires permission on every stream `sql` reads but no feature, so a job on a locked feature
/// can still be cancelled or deleted; `None` = allowed.
#[cfg(feature = "enterprise")]
pub(crate) async fn check_sql_stream_access(
    sql: &str,
    org_id: &str,
    user_id: &str,
    stream_type: StreamType,
    permission_resource_type: StreamPermissionResourceType,
    trace_id: &str,
) -> Option<Response> {
    let streams = match resolve_typed_stream_names(sql, stream_type) {
        Ok(streams) => streams,
        Err(e) => return Some(map_error_to_http_response(&e, Some(trace_id.to_string()))),
    };
    if let Some(refusal) = calibration_refusal(&streams, trace_id) {
        return Some(refusal.response);
    }
    for (stream, stream_type) in streams {
        if let Some(res) = check_stream_permissions(
            &stream,
            org_id,
            user_id,
            &stream_type,
            permission_resource_type,
        )
        .await
        {
            return Some(res);
        }
    }
    None
}

/// Every text a `query_fn` may run as: the value and each base64 layer under it, each once.
#[cfg(feature = "enterprise")]
pub(crate) fn query_fn_layers(query_fn: &str) -> Vec<String> {
    // Handlers and the search service decode at most three times in a row; one more is margin.
    const MAX_DECODES: usize = 4;
    let mut layers = vec![query_fn.to_string()];
    for _ in 0..MAX_DECODES {
        let Some(last) = layers.last() else { break };
        match base64::decode_url(last) {
            Ok(decoded) if !layers.contains(&decoded) => layers.push(decoded),
            _ => break,
        }
    }
    layers
}

/// Refuses `query_fns` when any of their layers reads an enrichment table the caller may not read.
#[cfg(feature = "enterprise")]
pub(crate) async fn check_query_fn_permissions(
    org_id: &str,
    user_id: &str,
    query_fns: &[&str],
) -> Option<Response> {
    let mut sources = query_fns
        .iter()
        .flat_map(|f| query_fn_layers(f))
        .collect::<Vec<_>>();
    sources.sort_unstable();
    sources.dedup();
    for source in &sources {
        if let Err(refused) =
            openobserve_core::background_access::guard_vrl_function(org_id, user_id, source).await
        {
            return Some(refused);
        }
    }
    None
}

/// `clear_cache` rewrites an aggregation-cache entry every user shares, so it needs edit rights.
#[cfg(feature = "enterprise")]
pub(crate) async fn can_clear_cache(
    org_id: &str,
    user_id: &str,
    stream_type: StreamType,
    stream_names: &[String],
) -> bool {
    use o2_openfga::meta::mapping::{RESULT_LOGS_CACHE_KEY, is_cache_rbac_enabled};

    let (permission_type, method) = if stream_type == StreamType::Logs && is_cache_rbac_enabled() {
        (RESULT_LOGS_CACHE_KEY, "DELETE")
    } else {
        (stream_type.as_str(), "PUT")
    };
    for stream_name in stream_names {
        if !openobserve_core::auth::check_permissions(
            stream_name,
            org_id,
            user_id,
            permission_type,
            method,
            None,
            false,
            false,
            true,
        )
        .await
        {
            return false;
        }
    }
    true
}

/// Answered before any permission, so no handler streams, queues or swallows the refusal.
fn calibration_refusal(
    streams: &[(String, StreamType)],
    trace_id: &str,
) -> Option<context::Refusal> {
    let names = streams.iter().map(|(stream, _)| stream.as_str());
    match search::sql::protected_stream_refusal(names, None) {
        // The chat stream keeps answering "not found" from the search itself.
        Some(code @ infra::errors::ErrorCodes::SearchStreamProtected(_)) => Some(
            context::Refusal::error(infra::errors::Error::ErrorCode(code), trace_id),
        ),
        _ => None,
    }
}

/// Refused before the schema drops unknown fields, so the answer never tells which fields exist.
fn protected_values_refusal(stream_name: &str, trace_id: &str) -> Option<context::Refusal> {
    search::sql::protected_stream_refusal([stream_name], None)
        .map(|code| context::Refusal::error(infra::errors::Error::ErrorCode(code), trace_id))
}

/// The digest refusal on its own, for builds and handlers without the stream-permission check.
fn digest_query_refusal(
    sql: &str,
    stream_type: StreamType,
    trace_id: &str,
) -> Option<context::Refusal> {
    // SQL that does not parse is answered by the handler's own resolution or by the search.
    let streams = resolve_typed_stream_names(sql, stream_type).ok()?;
    calibration_refusal(&streams, trace_id)
}

/// A Security page's search (`security_scope=true`) may also read the org's Security sources.
#[cfg(feature = "enterprise")]
pub(crate) async fn security_scope_admits(
    sql: &str,
    org_id: &str,
    user_id: &str,
    stream_type: StreamType,
    permission_resource_type: StreamPermissionResourceType,
    query: &HashMap<String, String>,
) -> bool {
    if !crate::common::utils::http::get_security_scope_from_request(query)
        || !openobserve_core::security::security_licensed()
    {
        return false;
    }
    let Ok(streams) = resolve_typed_stream_names(sql, stream_type) else {
        return false;
    };
    // The scope widens stream access only; it never lifts a licence or contract refusal.
    if feature_refusal(org_id, &streams).is_some() {
        return false;
    }
    for (stream, stream_type) in streams {
        if stream_type == StreamType::Logs
            && openobserve_core::security::security_source_readable(org_id, user_id, &stream).await
        {
            continue;
        }
        if check_stream_permissions(
            &stream,
            org_id,
            user_id,
            &stream_type,
            permission_resource_type,
        )
        .await
        .is_some()
        {
            return false;
        }
    }
    true
}

#[utoipa::path(
    post,
    path = "/{org_id}/_search_partition",
    context_path = "/api",
    tag = "Search",
    operation_id = "SearchPartition",
    summary = "Search partition data",
    description = "Executes search queries on partitioned log data with specified parameters",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("type" = Option<String>, Query, description = "Stream type. Must be one of: logs, metrics, traces. Defaults to logs if not specified."),
    ),
    request_body(content = inline(config::meta::search::SearchPartitionRequest), description = "Search query", content_type = "application/json", example = json!({
        "sql": "select * from k8s ",
        "start_time": 1675182660872049i64,
        "end_time": 1675185660872049i64
    })),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::SearchPartitionResponse, example = json!({
            "took": 155,
            "file_num": 10,
            "original_size": 10240,
            "compressed_size": 1024,
            "partitions": [
                [1674213225158000i64, 1674213225158000i64],
                [1674213225158000i64, 1674213225158000i64],
            ]
        })),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get search partitions then you can call _search api by partitions to give the result looks faster", "category": "search"}))
    )
)]
pub async fn search_partition(
    Path(org_id): Path<String>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
    Query(url_query): Query<HashMap<String, String>>,
    Json(mut req): Json<SearchPartitionRequest>,
) -> Response {
    let start = std::time::Instant::now();
    let http_span = context::http_span!("/api/{org_id}/_search_partition", org_id = org_id.clone());
    let ctx =
        match SearchCtx::from_request(org_id, user_email, &headers, &http_span, url_query).await {
            Ok(ctx) => ctx,
            Err(refusal) => return refusal.response,
        };
    let (org_id, user_id, trace_id) = (&ctx.org_id, &ctx.user_id, &ctx.trace_id);
    let stream_type = ctx.stream_type;

    if let Err(e) = req.decode() {
        return MetaHttpResponse::bad_request(e);
    }

    let query_fn = req.query_fn.as_deref();
    let resource = StreamPermissionResourceType::Search;
    if let Err(refusal) =
        context::authorize(&ctx, resource, &req.sql, query_fn.as_slice(), None).await
    {
        return refusal.response;
    }

    let search_res = SearchService::search_partition(
        trace_id,
        org_id,
        Some(user_id),
        stream_type,
        &req,
        true, // allow streamings aggs cache for http search partition handler
    )
    .instrument(http_span)
    .await;

    let res = match search_res {
        Ok(res) => Json(res).into_response(),
        Err(err) => {
            log::error!("search error: {err:?}");
            error_utils::map_error_to_http_response(&err, Some(trace_id.clone()))
        }
    };

    http_report_metrics(
        start,
        org_id,
        stream_type,
        res.status().as_str(),
        "_search_partition",
        "",
        "",
    );
    res
}

#[utoipa::path(
    post,
    path = "/{org_id}/_search_history",
    context_path = "/api",
    tag = "Search",
    operation_id = "SearchHistory",
    summary = "Search query history",
    description = "Retrieves historical search queries and their execution details",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
    ),
    request_body(
        content = inline(config::meta::search::SearchHistoryRequest),
        description = "Search history request parameters",
        content_type = "application/json",
        example = json!({
            "stream_name": "default",
            "stream_type": "logs",
            "min_ts": 1632960000,
            "max_ts": 1633046400,
            "trace_id": "7f7898fd19424c47ba830a6fa9b25e1f",
            "size": 100
        })
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::Response, example = json ! ({
            "took": 40,
            "took_detail": {
                "total": 40,
                "idx_took": 0,
                "wait_in_queue": 0
            },
            "hits": [
                {
                "cached_ratio": 0,
                "end_time": 15,
                "org_id": "default",
                "scan_records": 1,
                "scan_size": 7.0,
                "sql": "SELECT COUNT(*) from \"default\"",
                "start_time": 0,
                "stream_name": "default",
                "stream_type": "logs",
                "took": 0.056222333,
                "trace_id": "7f7898fd19424c47ba830a6fa9b25e1f",
                "function": ".",
                },
            ],
            "total": 3,
            "from": 0,
            "size": 20,
            "cached_ratio": 0,
            "scan_size": 0,
            "idx_scan_size": 0,
            "scan_records": 3,
            "trace_id": "2lsPBWjwZxUJ5ugvZ4jApESZEpk",
            "is_partial": false,
            "result_cache_ratio": 0
        })),
        (status = 400, description = "Bad Request - Invalid parameters or body", content_type = "application/json", body = ()),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get search history", "category": "search"}))
    )
)]
pub async fn search_history(
    Path(org_id): Path<String>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
    Json(mut req): Json<SearchHistoryRequest>,
) -> Response {
    let start = std::time::Instant::now();
    let started_at = Utc::now().timestamp_micros();
    let http_span = context::http_span!("/api/{org_id}/_search_history", org_id = org_id.clone());
    let trace_id = get_or_create_trace_id(&headers, &http_span);
    let user_id = Some(user_email.user_id.clone());

    // restrict history only to path org_id
    req.org_id = Some(org_id.clone());
    // restrict history only to requested user_id
    req.user_email = user_id.clone();

    // Search
    let stream_name = USAGE_STREAM;
    let search_query_req = match req.to_query_req(stream_name) {
        Ok(r) => r,
        Err(e) => {
            return MetaHttpResponse::bad_request(e);
        }
    };

    let history_org_id = META_ORG_ID;
    let stream_type = StreamType::Logs;
    let search_res = SearchService::search(
        &trace_id,
        history_org_id,
        stream_type,
        user_id.clone(),
        &search_query_req,
    )
    .instrument(http_span)
    .await;

    let mut search_res = match search_res {
        Ok(res) => res,
        Err(err) => {
            http_report_metrics(
                start,
                &org_id,
                stream_type,
                "500",
                "_search_history",
                "",
                "",
            );
            log::error!("[trace_id {trace_id}] Search history error : {err:?}");
            return error_utils::map_error_to_http_response(&err, Some(trace_id));
        }
    };

    search_res.hits = search_res
        .hits
        .into_iter()
        .filter_map(|hit| match SearchHistoryHitResponse::try_from(hit) {
            Ok(response) => match serde_json::to_value(response) {
                Ok(json_value) => Some(json_value),
                Err(e) => {
                    log::error!("[trace_id {trace_id}] Serialization error: {e:?}");
                    None
                }
            },
            Err(e) => {
                log::error!("[trace_id {trace_id}] Deserialization error: {e:?}");
                None
            }
        })
        .collect::<Vec<_>>();

    search_res.trace_id = trace_id.clone();

    // report http metrics
    http_report_metrics(
        start,
        &org_id,
        stream_type,
        "200",
        "_search_history",
        "",
        "",
    );

    // prepare usage metrics
    let time_taken = start.elapsed().as_secs_f64();
    let took_wait_in_queue = Some(search_res.took_detail.wait_in_queue);
    let req_stats = RequestStats {
        records: search_res.hits.len() as i64,
        response_time: time_taken * 1000.0,
        size: search_res.scan_size as f64,
        request_body: Some(search_query_req.query.sql),
        user_email: user_id,
        min_ts: Some(req.start_time),
        max_ts: Some(req.end_time),
        cached_ratio: Some(search_res.cached_ratio),
        search_type: Some(SearchEventType::Other),
        trace_id: Some(trace_id),
        took_wait_in_queue,
        work_group: search_res.work_group.clone(),
        peak_memory_usage: search_res.peak_memory_usage,
        ..Default::default()
    };
    let num_fn = search_query_req.query.query_fn.is_some() as u16;
    report_request_usage_stats(
        req_stats,
        history_org_id,
        stream_name,
        StreamType::Logs,
        UsageType::SearchHistory,
        num_fn,
        started_at,
    )
    .await;

    Json(search_res).into_response()
}

#[utoipa::path(
    post,
    path = "/{org_id}/result_schema",
    context_path = "/api",
    tag = "Search",
    operation_id = "ResultSchema",
    summary = "Get search result schema",
    description = "Returns the schema definition for search results based on query parameters",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("is_streaming" = Option<bool>, Query, description = "Describe the schema of a streaming query"),
        ("cross_linking" = Option<bool>, Query, description = "Include cross-link fields"),
    ),
    request_body(content = inline(config::meta::search::Request), description = "Search query", content_type = "application/json", example = json!({
        "query": {
            "sql": "select k8s_namespace_name as ns, histogram(_timestamp) from k8s group by k8s_namespace_name, histogram(_timestamp)",
            "start_time": 1675182660872049i64,
            "end_time": 1675185660872049i64,
            "from": 0,
            "size": 10
        }
    })),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::search::ResultSchemaResponse, example = json!({
            "projections": ["ns","histogram(k8s._timestamp)"],
            "group_by": ["histogram(k8s._timestamp)"],
            "timeseries_field": "histogram(k8s._timestamp)",
        })),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn result_schema(
    Path(org_id): Path<String>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
    Query(url_query): Query<HashMap<String, String>>,
    Json(mut req): Json<Request>,
) -> Response {
    let ctx = match SearchCtx::from_request(org_id, user_email, &headers, &Span::none(), url_query)
        .await
    {
        Ok(ctx) => ctx,
        Err(refusal) => return refusal.response,
    };
    let (org_id, user_id, stream_type) = (&ctx.org_id, &ctx.user_id, ctx.stream_type);
    let url_query = &ctx.url_query;
    let use_cache = get_use_cache_from_request(url_query);
    let is_streaming = url_query
        .get("is_streaming")
        .and_then(|v| v.to_lowercase().parse::<bool>().ok())
        .unwrap_or_default();

    let stream_names = match context::prepare(&ctx, &mut req) {
        Ok(v) => v,
        Err(refusal) => return refusal.response,
    };

    let clear_cache = req.clear_cache.then_some(stream_names.as_slice());
    let query_fn = req.query.query_fn.as_deref();
    let resource = StreamPermissionResourceType::Search;
    if let Err(refusal) = context::authorize(
        &ctx,
        resource,
        &req.query.sql,
        query_fn.as_slice(),
        clear_cache,
    )
    .await
    {
        return refusal.response;
    }

    let max_query_range = get_max_query_range(&stream_names, org_id, user_id, stream_type).await;
    if let Some(clamped) =
        clamp_start_time(req.query.start_time, req.query.end_time, max_query_range)
    {
        req.query.start_time = clamped;
    }

    let query: proto::cluster_rpc::SearchQuery = match req.query.clone().try_into() {
        Ok(v) => v,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };
    let sql = match search::sql::Sql::new(&query, org_id, stream_type, req.search_type).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("Error parsing sql: {e}");
            return (
                StatusCode::BAD_REQUEST,
                Json(MetaHttpResponse::error(StatusCode::BAD_REQUEST, e)),
            )
                .into_response();
        }
    };
    // From the resolved SQL like the schema below, so the drilldown WHERE is the one that runs.
    let where_info = extract_where(&sql.sql);

    let res_schema = match get_result_schema(sql, is_streaming, use_cache).await {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                Json(MetaHttpResponse::error(StatusCode::BAD_REQUEST, e)),
            )
                .into_response();
        }
    };

    // Cross-linking: if enabled and requested, load and filter cross-links
    let cross_links = if get_config().common.enable_cross_linking
        && url_query
            .get("cross_linking")
            .map(|v| v == "true")
            .unwrap_or(false)
    {
        use std::collections::HashSet as StdHashSet;

        use db::organization::get_org_setting;

        let field_alias_map = &res_schema.field_alias_map;

        // Build set of all known field names (original + alias)
        let all_field_names: StdHashSet<String> = field_alias_map
            .keys()
            .cloned()
            .chain(field_alias_map.values().cloned())
            .collect();

        // Load org-level cross-links
        let org_links = match get_org_setting(org_id).await {
            Ok(settings) => settings.cross_links,
            Err(_) => vec![],
        };

        // Load stream-level cross-links for all streams in the query
        let mut stream_links = Vec::new();
        for stream_name in &stream_names {
            if let Some(links) = infra::schema::get_settings(org_id, stream_name, stream_type)
                .await
                .map(|s| s.cross_links.clone())
            {
                stream_links.extend(links);
            }
        }

        // Filter and populate alias for stream cross-links
        let filtered_stream: Vec<_> = stream_links
            .into_iter()
            .filter_map(|mut link| {
                if !link.fields.is_empty() {
                    let matched = link
                        .fields
                        .iter()
                        .any(|f| all_field_names.contains(&f.name));
                    if !matched {
                        return None;
                    }
                }
                for field in &mut link.fields {
                    if let Some(alias) = field_alias_map.get(&field.name) {
                        field.alias = Some(alias.to_string());
                    }
                }
                Some(link)
            })
            .collect();

        // Filter and populate alias for org cross-links
        let filtered_org: Vec<_> = org_links
            .into_iter()
            .filter_map(|mut link| {
                if !link.fields.is_empty() {
                    let matched = link
                        .fields
                        .iter()
                        .any(|f| all_field_names.contains(&f.name));
                    if !matched {
                        return None;
                    }
                }
                for field in &mut link.fields {
                    if let Some(alias) = field_alias_map.get(&field.name) {
                        field.alias = Some(alias.to_string());
                    }
                }
                Some(link)
            })
            .collect();

        Some(config::meta::search::CrossLinksResponse {
            stream_links: filtered_stream,
            org_links: filtered_org,
        })
    } else {
        None
    };

    Json(ResultSchemaResponse {
        projections: res_schema.projections,
        group_by: res_schema.group_by.into_iter().collect(),
        having: res_schema.having,
        timeseries_field: res_schema.timeseries,
        where_clause: where_info.where_clause,
        where_by_stream: where_info.where_by_stream,
        cross_links,
    })
    .into_response()
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field};

    use super::*;

    #[cfg(feature = "cloud")]
    #[test]
    fn only_sql_reading_nothing_but_the_usage_stream_is_usage_only() {
        assert!(reads_only_own_usage(
            r#"SELECT * FROM "usage""#,
            StreamType::Logs
        ));
        assert!(reads_only_own_usage(
            r#"SELECT * FROM "logs"."usage""#,
            StreamType::EnrichmentTables
        ));
        assert!(!reads_only_own_usage(
            r#"SELECT * FROM "usage""#,
            StreamType::Metrics
        ));
        assert!(!reads_only_own_usage(
            r#"SELECT * FROM "metrics"."usage""#,
            StreamType::Logs
        ));
        let joined = r#"SELECT * FROM "usage" u JOIN "default" d ON u.a = d.a"#;
        assert!(!reads_only_own_usage(joined, StreamType::Logs));
        assert!(!reads_only_own_usage("not sql", StreamType::Logs));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn the_sql_prefix_not_the_url_type_decides_the_feature_a_search_needs() {
        let needs = |sql: &str, url_type: StreamType| -> Vec<Option<Feature>> {
            resolve_typed_stream_names(sql, url_type)
                .unwrap()
                .iter()
                .map(|(stream, stream_type)| stream_feature(stream, *stream_type))
                .collect()
        };
        let enrichment = StreamType::EnrichmentTables;
        for (prefix, feature) in [
            ("logs", Feature::Logs),
            ("metrics", Feature::Metrics),
            ("traces", Feature::Traces),
        ] {
            let sql = format!(r#"SELECT * FROM "{prefix}"."triggers""#);
            assert_eq!(needs(&sql, enrichment), [Some(feature)], "{prefix}");
        }
        assert_eq!(needs(r#"SELECT * FROM "lookup""#, enrichment), [None]);
        let usage = (!cfg!(feature = "cloud")).then_some(Feature::Logs);
        assert_eq!(needs(r#"SELECT * FROM "usage""#, StreamType::Logs), [usage]);
        assert_eq!(
            needs(r#"SELECT * FROM "metrics"."usage""#, StreamType::Logs),
            [Some(Feature::Metrics)]
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_digest_query_is_refused_before_any_stream_permission() {
        let res = check_sql_stream_permissions(
            r#"SELECT * FROM "0ops" WHERE x IN (SELECT alert_id FROM "_o2_alert_calibration_digests")"#,
            "ops",
            "u-stream@example.com",
            StreamType::Logs,
            StreamPermissionResourceType::Search,
            "t",
        )
        .await
        .expect("refused");
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let code = res.headers().get(crate::common::meta::http::ERROR_HEADER);
        assert_eq!(code.unwrap().to_str().unwrap(), "20014");
        for sql in [
            r#"SELECT * FROM "_o2_ai_chat_events""#,
            r#"SELECT * FROM "default""#,
        ] {
            let streams = resolve_typed_stream_names(sql, StreamType::Logs).unwrap();
            assert!(calibration_refusal(&streams, "t").is_none(), "{sql}");
        }
    }

    #[test]
    fn the_digest_refusal_runs_in_every_build_and_only_for_the_digest() {
        let res = digest_query_refusal(
            r#"WITH d AS (SELECT * FROM "_o2_alert_calibration_digests") SELECT * FROM d"#,
            StreamType::Logs,
            "t",
        )
        .expect("refused")
        .response;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let code = res.headers().get(crate::common::meta::http::ERROR_HEADER);
        assert_eq!(code.unwrap().to_str().unwrap(), "20014");
        for sql in [
            r#"SELECT * FROM "_o2_ai_chat_events""#,
            r#"SELECT * FROM "default""#,
            "not sql",
        ] {
            assert!(
                digest_query_refusal(sql, StreamType::Logs, "t").is_none(),
                "{sql}"
            );
        }
    }

    #[test]
    fn values_refuse_a_protected_stream_whatever_fields_it_names() {
        let refused = protected_values_refusal("_o2_ai_chat_events", "t").expect("refused");
        assert_eq!(refused.response.status(), StatusCode::BAD_REQUEST);
        let code = refused
            .response
            .headers()
            .get(crate::common::meta::http::ERROR_HEADER);
        assert_eq!(code.unwrap().to_str().unwrap(), "20002");
        assert!(protected_values_refusal("default", "t").is_none());
        let text = include_str!("mod.rs");
        let body = &text[text
            .find("pub(crate) async fn prepare_values(")
            .expect("prepare")..];
        let refusal = body.find("protected_values_refusal(").expect("refusal");
        let schema = body.find("infra::schema::get(").unwrap_or(usize::MAX);
        let per_field = body
            .find("build_search_request_per_field(")
            .unwrap_or(usize::MAX);
        assert!(refusal < schema.min(per_field));
    }

    // Enterprise `authorize` checks real grants, which the test account has none of.
    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn prepare_values_checks_the_time_when_the_stream_has_none_of_the_fields() {
        let user = UserEmail {
            user_id: "user@example.com".to_string(),
        };
        let span = tracing::Span::none();
        let ctx = SearchCtx::from_request(
            "org".to_string(),
            user,
            &HeaderMap::new(),
            &span,
            HashMap::new(),
        )
        .await
        .ok()
        .unwrap();
        let url = HashMap::from([("fields".to_string(), "missing".to_string())]);
        let values_req = values_request_from_url(&url, "logs", StreamType::Logs)
            .ok()
            .unwrap();

        let refusal = prepare_values(&ctx, values_req).await.err().unwrap();
        assert_eq!(refusal.response.status(), StatusCode::BAD_REQUEST);
    }

    #[test]
    fn search_handlers_authorize_before_they_run() {
        let handlers = [
            (
                "context.rs",
                include_str!("context.rs"),
                "pub(crate) async fn prepare_search(",
            ),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub async fn search_partition(",
            ),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub async fn result_schema(",
            ),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub(crate) async fn prepare_values(",
            ),
            (
                "multi_streams.rs",
                include_str!("multi_streams.rs"),
                "pub async fn _search_partition_multi(",
            ),
            (
                "multi_streams.rs",
                include_str!("multi_streams.rs"),
                "async fn prepare_multi(",
            ),
        ];
        for (file, text, signature) in handlers {
            let start = text
                .find(signature)
                .unwrap_or_else(|| panic!("{file}: {signature} not found"));
            let body = &text[start..];
            let body = &body[..body.find("\n}\n").expect("handler end")];
            assert!(
                body.contains("authorize("),
                "{file}: {signature} must authorize, which refuses the digest in every build"
            );
        }
        let context = include_str!("context.rs");
        for build in ["not(feature = \"enterprise\")", "feature = \"enterprise\""] {
            let start = context
                .find(&format!("#[cfg({build})]\npub(crate) async fn authorize("))
                .unwrap_or_else(|| panic!("{build} authorize"));
            let body = &context[start..];
            assert!(
                body[..body.find("\n}\n").unwrap()].contains("digest_query_refusal("),
                "{build} authorize must refuse the digest"
            );
        }
        for (text, signature, prepare) in [
            (
                include_str!("mod.rs"),
                "pub async fn search(",
                "prepare_search(",
            ),
            (
                include_str!("search_stream.rs"),
                "pub async fn search_http2_stream(",
                "prepare_search(",
            ),
            (
                include_str!("multi_streams.rs"),
                "pub async fn search_multi(",
                "prepare_multi(",
            ),
            (
                include_str!("multi_streams.rs"),
                "pub async fn search_multi_stream(",
                "prepare_multi(",
            ),
            (
                include_str!("mod.rs"),
                "pub async fn values(",
                "prepare_values(",
            ),
            (
                include_str!("search_stream.rs"),
                "pub async fn values_http2_stream(",
                "prepare_values(",
            ),
        ] {
            let body = &text[text.find(signature).expect("handler")..];
            let body = &body[..body.find("\n}\n").expect("handler end")];
            assert!(body.contains(prepare), "{signature}");
        }
    }

    #[test]
    fn test_resolve_typed_stream_names_honours_the_schema_prefix() {
        assert_eq!(
            resolve_typed_stream_names("SELECT * FROM metrics.foreign_stream", StreamType::Logs)
                .unwrap(),
            vec![("foreign_stream".to_string(), StreamType::Metrics)]
        );
        assert_eq!(
            resolve_typed_stream_names(
                "SELECT * FROM \"a\" JOIN \"b\" ON a.x = b.x",
                StreamType::Logs
            )
            .unwrap()
            .len(),
            2
        );
        assert!(resolve_typed_stream_names("not sql", StreamType::Logs).is_err());
    }

    #[test]
    fn sql_search_handlers_authorize_the_streams_their_sql_resolves_to() {
        let handlers = [
            (
                "context.rs",
                include_str!("context.rs"),
                "pub(crate) async fn prepare_search(",
            ),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub async fn search_partition(",
            ),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub async fn result_schema(",
            ),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub(crate) async fn prepare_values(",
            ),
            (
                "search_job.rs",
                include_str!("search_job.rs"),
                "pub async fn submit_job(",
            ),
            (
                "search_job.rs",
                include_str!("search_job.rs"),
                "async fn check_permissions(",
            ),
            (
                "patterns.rs",
                include_str!("patterns.rs"),
                "pub async fn extract_patterns(",
            ),
            (
                "multi_streams.rs",
                include_str!("multi_streams.rs"),
                "pub async fn _search_partition_multi(",
            ),
            (
                "context.rs",
                include_str!("context.rs"),
                "#[cfg(feature = \"enterprise\")]\npub(crate) async fn authorize(",
            ),
            (
                "multi_streams.rs",
                include_str!("multi_streams.rs"),
                "async fn prepare_multi(",
            ),
        ];
        for (file, text, signature) in handlers {
            let start = text
                .find(signature)
                .unwrap_or_else(|| panic!("{file}: {signature} not found"));
            let body = &text[start..];
            let body = &body[..body.find("\n}\n").expect("handler end")];
            // Job management checks access alone, so a locked feature never traps a job.
            assert!(
                body.contains("check_sql_stream_permissions(")
                    || body.contains("check_sql_stream_access(")
                    || body.contains("authorize("),
                "{file}: {signature} must authorize each stream under the type its SQL names"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn query_fn_search_handlers_check_the_enrichment_tables_their_vrl_reads() {
        let handlers = [
            (
                "context.rs",
                include_str!("context.rs"),
                "pub(crate) async fn prepare_search(",
            ),
            ("mod.rs", include_str!("mod.rs"), "async fn around_inner("),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub(crate) async fn prepare_values(",
            ),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub async fn search_partition(",
            ),
            (
                "mod.rs",
                include_str!("mod.rs"),
                "pub async fn result_schema(",
            ),
            (
                "search_job.rs",
                include_str!("search_job.rs"),
                "pub async fn submit_job(",
            ),
            (
                "search_job.rs",
                include_str!("search_job.rs"),
                "async fn check_permissions(",
            ),
            (
                "patterns.rs",
                include_str!("patterns.rs"),
                "pub async fn extract_patterns(",
            ),
            (
                "multi_streams.rs",
                include_str!("multi_streams.rs"),
                "pub async fn _search_partition_multi(",
            ),
            (
                "multi_streams.rs",
                include_str!("multi_streams.rs"),
                "pub async fn around_multi(",
            ),
            (
                "context.rs",
                include_str!("context.rs"),
                "#[cfg(feature = \"enterprise\")]\npub(crate) async fn authorize(",
            ),
            (
                "multi_streams.rs",
                include_str!("multi_streams.rs"),
                "async fn prepare_multi(",
            ),
        ];
        for (file, text, signature) in handlers {
            let start = text
                .find(signature)
                .unwrap_or_else(|| panic!("{file}: {signature} not found"));
            let body = &text[start..];
            let body = &body[..body.find("\n}\n").expect("handler end")];
            assert!(
                body.contains("check_query_fn_permissions(") || body.contains("authorize("),
                "{file}: {signature} must check the enrichment tables its query_fn reads"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_query_fn_reading_a_denied_enrichment_table_is_refused() {
        use openobserve_core::authz::{TypedStream, fake_checker};
        use transform::enrichment::{ENRICHMENT_TABLES, StreamTable};

        fake_checker();
        let key = "qf_org1/enrichment_tables/qf_table".to_string();
        ENRICHMENT_TABLES.insert(
            key.clone(),
            StreamTable {
                org_id: "qf_org1".to_string(),
                stream_name: "qf_table".to_string(),
                data: std::sync::Arc::new(vec![]),
            },
        );
        let caller = format!("{}@example.com", config::ider::ksuid());
        let vrl = r#"row = get_enrichment_table_record!("qf_table", {"k": .k})"#;
        let encoded = base64::encode_url(vrl);
        for query_fn in [encoded.as_str(), vrl] {
            let refused = check_query_fn_permissions("qf_org1", &caller, &[query_fn]).await;
            assert_eq!(
                refused.map(|resp| resp.status()),
                Some(StatusCode::FORBIDDEN),
                "{query_fn}"
            );
        }
        let plain = base64::encode_url(".k = 1");
        assert!(
            check_query_fn_permissions("qf_org1", &caller, &[plain.as_str()])
                .await
                .is_none()
        );

        fake_checker().grant_read(
            &caller,
            &TypedStream {
                org_id: "qf_org1".to_string(),
                stream_type: StreamType::EnrichmentTables,
                name: "qf_table".to_string(),
            },
        );
        assert!(
            check_query_fn_permissions("qf_org1", &caller, &[encoded.as_str()])
                .await
                .is_none()
        );
        ENRICHMENT_TABLES.remove(&key);
    }

    #[cfg(feature = "enterprise")]
    mod query_fn_access {
        use axum::{Json, body::to_bytes, extract::Path};
        use config::meta::search::{MultiStreamRequest, Request};
        use openobserve_core::authz::fake_checker;
        use transform::enrichment::{ENRICHMENT_TABLES, StreamTable};

        use super::*;
        use crate::search::{multi_streams, search_stream, search_stream::values_http2_stream};

        const ORG: &str = "qf2_org";
        // 58 bytes, so its base64 ends in padding and the handler adds no trailing ` .`
        const VRL: &str = r#"row = get_enrichment_table_record!("qf2_table", {"k": .k})"#;
        const REFUSED: &str =
            "Unauthorized Access: no read permission on enrichment_tables/qf2_table";

        /// A caller the stream checks pass as root while the enrichment guard sees a plain user.
        async fn caller() -> String {
            fake_checker();
            ENRICHMENT_TABLES.insert(
                format!("{ORG}/enrichment_tables/qf2_table"),
                StreamTable {
                    org_id: ORG.to_string(),
                    stream_name: "qf2_table".to_string(),
                    data: std::sync::Arc::new(vec![]),
                },
            );
            {
                use arrow_schema::Schema;
                use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

                let schema = Schema::new(vec![Field::new("k", DataType::Utf8, true)]);
                STREAM_SCHEMAS_LATEST
                    .write()
                    .await
                    .insert(format!("{ORG}/logs/qf2_logs"), SchemaCache::new(schema));
            }
            let email = format!("{}@example.com", config::ider::ksuid());
            common::infra::config::ORG_USERS.insert(
                format!("{}/{email}", config::DEFAULT_ORG),
                infra::table::org_users::OrgUserRecord {
                    role: config::meta::user::UserRole::Root,
                    token: String::new(),
                    rum_token: None,
                    org_id: config::DEFAULT_ORG.into(),
                    email: email.clone(),
                    created_at: 0,
                    allow_static_token: true,
                },
            );
            email
        }

        fn twice(vrl: &str) -> String {
            base64::encode_url(&base64::encode_url(vrl))
        }

        fn user(email: &str) -> Headers<UserEmail> {
            Headers(UserEmail {
                user_id: email.to_string(),
            })
        }

        fn multi_body(query_fn: &str, per_query_response: bool) -> serde_json::Value {
            serde_json::json!({
                "sql": ["SELECT * FROM \"qf2_logs\""],
                "start_time": 1,
                "end_time": 2,
                "query_fn": query_fn,
                "per_query_response": per_query_response
            })
        }

        async fn assert_refused(resp: Response, shape: &str) {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{shape}");
            let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["message"], REFUSED, "{shape}");
        }

        #[test]
        fn the_vrl_encodes_with_padding() {
            assert!(base64::encode_url(VRL).ends_with('.'));
        }

        #[tokio::test]
        async fn a_body_query_fn_is_checked() {
            let email = caller().await;
            let req: Request = serde_json::from_value(serde_json::json!({
                "query": {"sql": "SELECT * FROM \"qf2_logs\"", "start_time": 1, "end_time": 2,
                          "query_fn": base64::encode_url(VRL)}
            }))
            .unwrap();
            let resp = search(
                Path(ORG.to_string()),
                user(&email),
                HeaderMap::new(),
                Query(HashMap::new()),
                Json(req),
            )
            .await;
            assert_refused(resp, "_search body").await;
        }

        #[tokio::test]
        async fn a_twice_encoded_url_query_fn_is_checked_as_run() {
            let email = caller().await;
            let url = |extra: &[(&str, &str)]| {
                let mut query: HashMap<String, String> = extra
                    .iter()
                    .map(|(k, v)| (k.to_string(), v.to_string()))
                    .collect();
                query.insert("query_fn".to_string(), twice(VRL));
                Query(query)
            };
            let path = || Path((ORG.to_string(), "qf2_logs".to_string()));
            let resp = values(
                path(),
                HeaderMap::new(),
                user(&email),
                url(&[("fields", "k")]),
            )
            .await;
            assert_refused(resp, "_values").await;
            let resp =
                around_v1(path(), HeaderMap::new(), user(&email), url(&[("key", "1")])).await;
            assert_refused(resp, "_around").await;
        }

        #[tokio::test]
        async fn a_twice_encoded_values_stream_vrl_is_checked_as_run() {
            let email = caller().await;
            let body = serde_json::json!({
                "fields": ["k"], "no_count": false, "vrl_fn": twice(VRL), "start_time": 1,
                "end_time": 2, "stream_name": "qf2_logs", "stream_type": "logs", "sql": ""
            });
            let resp = values_http2_stream(
                Path(ORG.to_string()),
                Query(HashMap::new()),
                user(&email),
                HeaderMap::new(),
                body.to_string().into(),
            )
            .await;
            assert_refused(resp, "_values_stream").await;
        }

        async fn search_body(email: &str, vrl: &str) -> Response {
            let req: Request = serde_json::from_value(serde_json::json!({
                "query": {"sql": "SELECT * FROM \"qf2_logs\"", "start_time": 1, "end_time": 2,
                          "query_fn": base64::encode_url(vrl)}
            }))
            .unwrap();
            search(
                Path(ORG.to_string()),
                user(email),
                HeaderMap::new(),
                Query(HashMap::new()),
                Json(req),
            )
            .await
        }

        #[tokio::test]
        async fn a_query_fn_that_compiles_only_once_suffixed_is_checked() {
            let email = caller().await;
            let vrl = "x = get_enrichment_table_record!(\"qf2_table\", {\"k\": .k})\n.r = x ==";
            assert_refused(search_body(&email, vrl).await, "_search suffix only").await;
        }

        #[tokio::test]
        async fn a_skip_vrl_marked_query_fn_is_checked_without_its_marker() {
            let email = caller().await;
            let vrl =
                r#"#ResultArray#SkipVRL#.r = get_enrichment_table_record!("qf2_table", {"k": 1})"#;
            assert_refused(search_body(&email, vrl).await, "_search SkipVRL").await;
        }

        fn thrice(vrl: &str) -> String {
            base64::encode_url(&twice(vrl))
        }

        #[tokio::test]
        async fn a_twice_encoded_streaming_body_query_fn_is_checked() {
            let email = caller().await;
            let body = |agent_options: serde_json::Value| {
                serde_json::json!({
                    "query": {"sql": "SELECT * FROM \"qf2_logs\"", "start_time": 1, "end_time": 2,
                              "query_fn": twice(VRL)},
                    "agent_options": agent_options
                })
            };
            let resp = search_stream::search_http2_stream(
                Path(ORG.to_string()),
                Query(HashMap::new()),
                user(&email),
                HeaderMap::new(),
                body(serde_json::Value::Null).to_string().into(),
            )
            .await;
            assert_refused(resp, "_search_stream").await;
            let req: Request =
                serde_json::from_value(body(serde_json::json!({"mode": "partition"}))).unwrap();
            let resp = search(
                Path(ORG.to_string()),
                user(&email),
                HeaderMap::new(),
                Query(HashMap::new()),
                Json(req),
            )
            .await;
            assert_refused(resp, "_search agent_options.mode=partition").await;
        }

        #[tokio::test]
        async fn a_triple_encoded_values_stream_vrl_is_checked() {
            let email = caller().await;
            let body = serde_json::json!({
                "fields": ["k"], "no_count": false, "vrl_fn": thrice(VRL), "start_time": 1,
                "end_time": 2, "stream_name": "qf2_logs", "stream_type": "logs", "sql": ""
            });
            let resp = values_http2_stream(
                Path(ORG.to_string()),
                Query(HashMap::new()),
                user(&email),
                HeaderMap::new(),
                body.to_string().into(),
            )
            .await;
            assert_refused(resp, "_values_stream thrice").await;
        }

        #[tokio::test]
        async fn a_triple_encoded_multi_stream_query_fn_is_checked() {
            let email = caller().await;
            let top_level = multi_body(&thrice(VRL), false);
            let per_query = serde_json::json!({
                "sql": [{"sql": "SELECT * FROM \"qf2_logs\"", "query_fn": thrice(VRL)}],
                "start_time": 1,
                "end_time": 2
            });
            for (shape, body) in [("top-level", top_level), ("per-query", per_query)] {
                let resp = multi_streams::search_multi_stream(
                    Path(ORG.to_string()),
                    Query(HashMap::new()),
                    user(&email),
                    HeaderMap::new(),
                    body.to_string().into(),
                )
                .await;
                assert_refused(resp, &format!("_search_multi_stream {shape} thrice")).await;
            }
        }

        #[tokio::test]
        async fn a_multi_search_top_level_query_fn_is_checked_as_run() {
            let email = caller().await;
            for (query_fn, per_query_response) in [
                (twice(VRL), false),
                (base64::encode_url(VRL), false),
                (base64::encode_url(VRL), true),
            ] {
                let shape = format!("{query_fn} per_query_response={per_query_response}");
                let body = multi_body(&query_fn, per_query_response);
                let req: MultiStreamRequest = serde_json::from_value(body.clone()).unwrap();
                let resp = multi_streams::search_multi(
                    Path(ORG.to_string()),
                    Query(HashMap::new()),
                    user(&email),
                    HeaderMap::new(),
                    Json(req),
                )
                .await;
                assert_refused(resp, &format!("_search_multi {shape}")).await;
                let resp = multi_streams::search_multi_stream(
                    Path(ORG.to_string()),
                    Query(HashMap::new()),
                    user(&email),
                    HeaderMap::new(),
                    body.to_string().into(),
                )
                .await;
                assert_refused(resp, &format!("_search_multi_stream {shape}")).await;
            }
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_security_scope_checks_other_streams_with_the_callers_resource_type() {
        let context = include_str!("context.rs");
        let call = &context[context
            .find("security_scope_admits(")
            .expect("authorize admits Security sources")..];
        let call = &call[..call.find(".await").expect("call end")];
        assert!(
            call.contains("resource"),
            "security scope must check with the caller's resource type"
        );
        let stream = include_str!("search_stream.rs");
        let call = &stream[stream
            .find("context::prepare_search(")
            .expect("search_stream prepares")..];
        let call = &call[..call.find(".await").expect("call end")];
        assert!(
            call.contains("stream_resource_type"),
            "an Insights search must not fall back to the Search permission"
        );
    }

    fn schema() -> Schema {
        Schema::new(vec![
            Field::new("level", DataType::Utf8, true),
            Field::new("we\"ird", DataType::Utf8, true),
        ])
    }

    #[test]
    fn test_values_filter_predicate_quotes_column_and_values() {
        assert_eq!(
            values_filter_predicate("level=error,o'brien", &schema()).unwrap(),
            "\"level\" IN ('error', 'o''brien')"
        );
        assert_eq!(
            values_filter_predicate("we\"ird=a", &schema()).unwrap(),
            "\"we\"\"ird\" IN ('a')"
        );
    }

    #[test]
    fn test_values_filter_predicate_rejects_bad_input() {
        assert_eq!(
            values_filter_predicate("level", &schema()),
            Err("Invalid filter format")
        );
        assert_eq!(
            values_filter_predicate("level) OR (1=1", &schema()),
            Err("Unknown filter column")
        );
        assert_eq!(
            values_filter_predicate("missing=a", &schema()),
            Err("Unknown filter column")
        );
    }

    #[test]
    fn test_values_field_where() {
        assert_eq!(values_field_where("", "\"level\"", ""), "");
        assert_eq!(
            values_field_where("WHERE a = 1", "\"level\"", ""),
            "WHERE a = 1"
        );
        assert_eq!(
            values_field_where("", "\"level\"", "it's"),
            "WHERE str_match_ignore_case(\"level\", 'it''s')"
        );
        assert_eq!(
            values_field_where("WHERE a = 1", "\"level\"", "err"),
            "WHERE a = 1 AND str_match_ignore_case(\"level\", 'err')"
        );
    }

    #[cfg(feature = "enterprise")]
    fn non_member() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: "outsider@example.com".to_string(),
        })
    }

    #[cfg(feature = "enterprise")]
    async fn assert_unauthorized(resp: Response) {
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(body.contains("Unauthorized Access"), "{body}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_around_refuses_a_caller_outside_the_org() {
        let query = || {
            Query(HashMap::from([
                (
                    "sql".to_string(),
                    base64::encode_url("SELECT * FROM \"victim\""),
                ),
                ("key".to_string(), "1790702573362064".to_string()),
            ]))
        };
        let path = || Path(("default".to_string(), "allowed".to_string()));
        assert_unauthorized(around_v1(path(), HeaderMap::new(), non_member(), query()).await).await;
        let resp = around_v2(
            path(),
            HeaderMap::new(),
            non_member(),
            query(),
            axum::body::Bytes::new(),
        )
        .await;
        assert_unauthorized(resp).await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_search_partition_refuses_a_caller_outside_the_org() {
        let resp = search_partition(
            Path("default".to_string()),
            HeaderMap::new(),
            non_member(),
            Query(HashMap::new()),
            Json(SearchPartitionRequest {
                sql: "SELECT * FROM \"victim\"".to_string(),
                start_time: 0,
                end_time: 1,
                encoding: config::meta::search::RequestEncoding::Empty,
                regions: vec![],
                clusters: vec![],
                query_fn: None,
                streaming_output: false,
                histogram_interval: 0,
                search_type: None,
                timezone: None,
                raw_streams: None,
            }),
        )
        .await;
        assert_unauthorized(resp).await;
    }
}
