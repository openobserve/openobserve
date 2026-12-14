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

#[cfg(any(feature = "enterprise", test))]
use std::collections::HashSet;

use ::promql;
use axum::{
    body::{Body, Bytes},
    extract::{Path, Query},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
};
use config::{
    meta::search::{CardinalityLevel, StreamResponses, generate_aggregation_search_interval},
    utils::time::{now_micros, parse_milliseconds, parse_str_to_timestamp_micros},
};
use futures::StreamExt;
use infra::errors;
use ingestion_common::IngestUser;
use openobserve_api_common::extractors::Headers;
use openobserve_core::{auth::UserEmail, metrics};
use promql_parser::parser;
use promql_service::{self as core_promql, search::Grid};
#[cfg(feature = "enterprise")]
use {
    config::meta::stream::StreamType,
    o2_openfga::meta::mapping::OFGA_MODELS,
    openobserve_core::authz::unavailable::{self, AuthzUnavailable},
};

use crate::{
    common::{
        meta::http::HttpResponse as MetaHttpResponse,
        utils::http::{client_search_type, get_or_create_trace_id},
    },
    search::error_utils::map_error_to_http_response,
};

/// Metric Checks [`authorize_metrics`] keeps in flight at once.
#[cfg(feature = "enterprise")]
const METRIC_CHECK_CONCURRENCY: usize = 16;

#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, PartialEq)]
enum MetricGrants {
    All,
    Only(HashSet<String>),
}

#[cfg(any(feature = "enterprise", test))]
impl MetricGrants {
    /// Reads OpenFGA objects `{model}:{id}`; an `{model}:_all_{org}` object grants every metric.
    fn from_objects(org_id: &str, model: &str, objects: &[String]) -> Self {
        let all = format!("{model}:_all_{org_id}");
        if objects.contains(&all) {
            return Self::All;
        }
        let prefix = format!("{model}:");
        Self::Only(
            objects
                .iter()
                .filter_map(|object| object.strip_prefix(&prefix))
                .map(str::to_string)
                .collect(),
        )
    }

    /// Grants name a metric by its OpenFGA id, as `check_metric_permissions` checks it.
    fn allows(&self, metric: &str) -> bool {
        match self {
            Self::All => true,
            Self::Only(ids) => {
                ids.contains(&config::utils::str::into_ofga_supported_format(metric))
            }
        }
    }

    fn retain_names(&self, names: &mut Vec<String>) {
        names.retain(|name| self.allows(name));
    }

    /// Applies `limit` after filtering, keeping the alphabetically first metrics as listing does.
    fn retain_keys<V>(&self, map: &mut hashbrown::HashMap<String, V>, limit: Option<usize>) {
        map.retain(|name, _| self.allows(name));
        if let Some(limit) = limit
            && map.len() > limit
        {
            let mut names = map.keys().cloned().collect::<Vec<_>>();
            names.sort();
            for name in names.into_iter().skip(limit) {
                map.remove(&name);
            }
        }
    }

    /// A limit applied before filtering would cut permitted metrics; `0` stays so the read is
    /// skipped.
    fn take_limit(&self, limit: &mut Option<usize>) -> Option<usize> {
        match self {
            Self::Only(_) if *limit != Some(0) => limit.take(),
            _ => None,
        }
    }
}

/// prometheus remote-write endpoint for metrics
#[utoipa::path(
    post,
    path = "/{org_id}/prometheus/api/v1/write",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusRemoteWrite",
    summary = "Ingest Prometheus metrics",
    description = "Receives Prometheus metrics data via remote write protocol. Accepts protobuf-encoded WriteRequest payloads containing time series data and stores them for querying. Compatible with standard Prometheus remote write configuration.",
        security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = String, description = "prometheus WriteRequest", content_type = "application/x-protobuf"),
    responses(
        (status = 200, description = "Ingested; empty body"),
        (status = 400, description = "Not a protobuf body, the payload cannot be ingested, or part of it was not written", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
        (status = 503, description = "Ingester overloaded; retry", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn remote_write(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let user = IngestUser::from_user_email(&user_email.user_id);
    let content_type = headers
        .get("Content-Type")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if content_type == "application/x-protobuf" {
        match metrics::prom::remote_write(&org_id, body, user).await {
            Ok(outcome) => remote_write_response(outcome),
            Err(e) => match e.downcast_ref::<errors::Error>() {
                Some(errors::Error::ResourceError(_)) => MetaHttpResponse::service_unavailable(e),
                _ => MetaHttpResponse::bad_request(e),
            },
        }
    } else {
        MetaHttpResponse::bad_request("Bad Request")
    }
}

fn remote_write_response(outcome: metrics::prom::RemoteWriteOutcome) -> Response {
    let headers = outcome.written.response_headers();
    match outcome.rejected {
        None => (StatusCode::OK, headers).into_response(),
        Some(reason) => (headers, MetaHttpResponse::bad_request(reason)).into_response(),
    }
}

/// prometheus instant queries

// refer: https://prometheus.io/docs/prometheus/latest/querying/api/#instant-queries
#[utoipa::path(
    get,
    path = "/{org_id}/prometheus/api/v1/query",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusQuery",
    summary = "Execute Prometheus instant query",
    description = "Executes a Prometheus instant query at a single point in time. Returns current values for metrics matching the query expression. Compatible with Prometheus instant query API for seamless integration with existing monitoring tools.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("query" = String, Query, description = "Prometheus expression query string"),
        ("time" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: Evaluation timestamp. Optional"),
        ("timeout" = Option<String>, Query, description = "Evaluation timeout"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::response_schema::QueryResponseSchema, example = json!({
            "status" : "success",
            "data" : {
               "resultType" : "vector",
               "result" : [
                  {
                     "metric" : {
                        "__name__" : "up",
                        "job" : "prometheus",
                        "instance" : "localhost:9090"
                     },
                     "value": [ 1435781451.781, "1" ]
                  },
                  {
                     "metric" : {
                        "__name__" : "up",
                        "job" : "node",
                        "instance" : "localhost:9100"
                     },
                     "value" : [ 1435781451.781, "0" ]
                  }
               ]
            }
        })),
        (status = 400, description = "Invalid query or time", content_type = "application/json", body = ()),
        (status = 403, description = "No permission on the metric stream", content_type = "application/json", body = ()),
        (status = 429, description = "Search disabled after exceeding the licensed ingestion limit, or rate limited", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Execute PromQL instant query", "category": "metrics"}))
    )
)]
pub async fn query_get(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestQuery>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    query(&org_id, req, &user_email.user_id, &headers).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/prometheus/api/v1/query",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusQueryPost",
    summary = "Execute Prometheus instant query with form parameters",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(config::meta::promql::RequestQuery), description = "Form fields; they win over the same fields in the query string", content_type = "application/x-www-form-urlencoded"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::response_schema::QueryResponseSchema),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn query_post(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestQuery>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    axum::Form(form): axum::Form<config::meta::promql::RequestQuery>,
) -> Response {
    let req = if form.query.is_some() { form } else { req };
    query(&org_id, req, &user_email.user_id, &headers).await
}

async fn query(
    org_id: &str,
    req: config::meta::promql::RequestQuery,
    user_email: &str,
    headers: &HeaderMap,
) -> Response {
    let cfg = config::get_config();
    let http_span = if cfg.common.should_create_span() {
        tracing::info_span!(
            "/api/{org_id}/prometheus/api/v1/query",
            org_id = org_id.to_string()
        )
    } else {
        tracing::Span::none()
    };
    let trace_id = get_or_create_trace_id(headers, &http_span);
    #[cfg(feature = "enterprise")]
    {
        if let Err(e) = search_service::gate::check_search_allowed(org_id, None) {
            return MetaHttpResponse::too_many_requests(e);
        }
        let ast = match promql::parse(&req.query.clone().unwrap_or_default()) {
            Ok(v) => v,
            Err(e) => {
                log::error!("[trace_id: {trace_id}] parse promql error: {e}");
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                        e.to_string(),
                        Some(trace_id),
                    )),
                )
                    .into_response();
            }
        };
        let mut visitor = promql::ast::name_visitor::MetricNameVisitor::default();
        if let Err(e) = promql::ast::visitor::walk_expr(&mut visitor, &ast) {
            log::error!("[trace_id: {trace_id}] promql metric name error: {e}");
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                    e.to_string(),
                    Some(trace_id),
                )),
            )
                .into_response();
        }

        if let Some(res) = check_metric_permissions(org_id, user_email, visitor.into_names()).await
        {
            return res;
        }
    }

    let start = match req.time {
        None => now_micros(),
        Some(v) => match parse_str_to_timestamp_micros(&v) {
            Ok(v) => v,
            Err(e) => {
                log::error!("parse time error: {e}");
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                        e.to_string(),
                        None,
                    )),
                )
                    .into_response();
            }
        },
    };
    let end = start;
    let timeout = search_timeout(req.timeout);

    let req = core_promql::MetricsQueryRequest {
        query: req.query.unwrap_or_default(),
        start,
        end,
        step: 300_000_000, // 5m
        query_exemplars: false,
        use_cache: None,
        search_type: None,
        regions: vec![],
        clusters: vec![],
        search_event_context: Some(req.search_event_context),
    };

    search(&trace_id, org_id, req, user_email, timeout, false).await
}

/// prometheus range queries

// refer: https://prometheus.io/docs/prometheus/latest/querying/api/#range-queries
#[utoipa::path(
    get,
    path = "/{org_id}/prometheus/api/v1/query_range",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusRangeQuery",
    summary = "Execute Prometheus range query",
    description = "Executes a Prometheus range query over a specified time period. Returns time series data with multiple data points for metrics matching the query expression. Compatible with Prometheus range query API for time series analysis and visualization.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("query" = String, Query, description = "Prometheus expression query string"),
        ("start" = String, Query, description = "<rfc3339 | unix_timestamp>: Start timestamp, inclusive"),
        ("end" = String, Query, description = "<rfc3339 | unix_timestamp>: End timestamp, inclusive"),
        ("step" = Option<String>, Query, description = "Query resolution step width in duration format or float number of seconds"),
        ("timeout" = Option<String>, Query, description = "Evaluation timeout"),
        ("use_streaming" = Option<bool>, Query, description = "Answer with a server-sent event stream instead of JSON"),
        ("exact_grid" = Option<bool>, Query, description = "Evaluate on start + k * step exactly, with no step-boundary rounding and no result cache; start and end must be whole milliseconds, step at least 1s, and an @ pin must not read past end"),
    ),
    responses(
        (status = 200, description = "JSON result, or a server-sent event stream when use_streaming is true", content((config::meta::promql::response_schema::QueryResponseSchema = "application/json", example = json!({
            "status" : "success",
            "data" : {
               "resultType" : "matrix",
               "result" : [
                  {
                     "metric" : {
                        "__name__" : "up",
                        "job" : "prometheus",
                        "instance" : "localhost:9090"
                     },
                     "values" : [
                        [ 1435781430.781, "1" ],
                        [ 1435781445.781, "1" ],
                        [ 1435781460.781, "1" ]
                     ]
                  },
                  {
                     "metric" : {
                        "__name__" : "up",
                        "job" : "node",
                        "instance" : "localhost:9091"
                     },
                     "values" : [
                        [ 1435781430.781, "0" ],
                        [ 1435781445.781, "0" ],
                        [ 1435781460.781, "1" ]
                     ]
                  }
               ]
            }
        })), ("text/event-stream"))),
        (status = 400, description = "Invalid query, time range, step or search type", content_type = "application/json", body = ()),
        (status = 403, description = "No permission on the metric stream", content_type = "application/json", body = ()),
        (status = 429, description = "Search disabled after exceeding the licensed ingestion limit, or rate limited", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Execute PromQL range query", "category": "metrics", "pinned": true}))
    )
)]
pub async fn query_range_get(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestRangeQuery>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    query_range(&org_id, req, &user_email.user_id, &headers, false).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/prometheus/api/v1/query_range",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusRangeQueryPost",
    summary = "Execute Prometheus range query with form parameters",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(config::meta::promql::RequestRangeQuery), description = "Form fields; they win over the same fields in the query string", content_type = "application/x-www-form-urlencoded"),
    responses(
        (status = 200, description = "JSON result, or a server-sent event stream when use_streaming is true", content((config::meta::promql::response_schema::QueryResponseSchema = "application/json"), ("text/event-stream"))),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn query_range_post(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestRangeQuery>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    axum::Form(form): axum::Form<config::meta::promql::RequestRangeQuery>,
) -> Response {
    query_range(
        &org_id,
        merged_range_request(req, form),
        &user_email.user_id,
        &headers,
        false,
    )
    .await
}

/// prometheus query exemplars

// refer: https://prometheus.io/docs/prometheus/latest/querying/api/#querying-exemplars
#[utoipa::path(
    get,
    path = "/{org_id}/prometheus/api/v1/query_exemplars",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusQueryExemplars",
    summary = "Query Prometheus exemplars",
    description = "Queries exemplars for metrics within a specified time range. Exemplars are references to trace data that are associated with specific metric data points, enabling correlation between metrics and traces for observability workflows.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("query" = String, Query, description = "Prometheus expression query string; an empty one fails to parse"),
        ("start" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: Start timestamp, inclusive; defaults to now"),
        ("end" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: End timestamp, inclusive; defaults to now"),
        ("step" = Option<String>, Query, description = "Query resolution step width in duration format or float number of seconds"),
        ("timeout" = Option<String>, Query, description = "Evaluation timeout"),
        ("use_cache" = Option<bool>, Query, description = "Use the result cache"),
        ("search_type" = Option<String>, Query, description = "Search event type the query is recorded under"),
        ("regions" = Option<String>, Query, description = "Comma-separated regions to query; all when empty"),
        ("clusters" = Option<String>, Query, description = "Comma-separated clusters to query; all when empty"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::response_schema::ExemplarsResponseSchema, example = json!({
            "status": "success",
            "data": [
                {
                    "seriesLabels": {
                        "__name__": "test_exemplar_metric_total",
                        "instance": "localhost:8090",
                        "job": "prometheus",
                        "service": "bar"
                    },
                    "exemplars": [
                        {
                            "labels": {
                                "trace_id": "EpTxMJ40fUus7aGY"
                            },
                            "value": "6",
                            "timestamp": 1600096945.479
                        }
                    ]
                },
                {
                    "seriesLabels": {
                        "__name__": "test_exemplar_metric_total",
                        "instance": "localhost:8090",
                        "job": "prometheus",
                        "service": "foo"
                    },
                    "exemplars": [
                        {
                            "labels": {
                                "trace_id": "Olp9XHlq763ccsfa"
                            },
                            "value": "19",
                            "timestamp": 1600096955.479
                        },
                        {
                            "labels": {
                                "trace_id": "hCtjygkIHwAN9vs4"
                            },
                            "value": "20",
                            "timestamp": 1600096965.489
                        }
                    ]
                }
            ]
        })),
        (status = 400, description = "Invalid query, time range, step or search type", content_type = "application/json", body = ()),
        (status = 403, description = "No permission on the metric stream", content_type = "application/json", body = ()),
        (status = 429, description = "Search disabled after exceeding the licensed ingestion limit, or rate limited", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
pub async fn query_exemplars_get(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestRangeQuery>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    query_range(&org_id, req, &user_email.user_id, &headers, true).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/prometheus/api/v1/query_exemplars",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusQueryExemplarsPost",
    summary = "Query Prometheus exemplars with form parameters",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(config::meta::promql::RequestRangeQuery), description = "Form fields; they win over the same fields in the query string", content_type = "application/x-www-form-urlencoded"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::response_schema::ExemplarsResponseSchema),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn query_exemplars_post(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestRangeQuery>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    axum::Form(form): axum::Form<config::meta::promql::RequestRangeQuery>,
) -> Response {
    let req = if form.query.is_some() { form } else { req };
    query_range(&org_id, req, &user_email.user_id, &headers, true).await
}

async fn query_range(
    org_id: &str,
    req: config::meta::promql::RequestRangeQuery,
    user_email: &str,
    headers: &HeaderMap,
    query_exemplars: bool,
) -> Response {
    let cfg = config::get_config();
    let http_span = if cfg.common.should_create_span() {
        tracing::info_span!(
            "/api/{org_id}/prometheus/api/v1/query_range",
            org_id = org_id.to_string()
        )
    } else {
        tracing::Span::none()
    };
    let trace_id = get_or_create_trace_id(headers, &http_span);
    if let Some(Err(e)) = req.search_type.map(client_search_type) {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                e.to_string(),
                Some(trace_id),
            )),
        )
            .into_response();
    }
    #[cfg(feature = "enterprise")]
    {
        if let Err(e) = search_service::gate::check_search_allowed(org_id, None) {
            return MetaHttpResponse::too_many_requests(e);
        }

        let ast = match promql::parse(&req.query.clone().unwrap_or_default()) {
            Ok(v) => v,
            Err(e) => {
                log::error!("[trace_id: {trace_id}] parse promql error: {e}");
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                        e.to_string(),
                        Some(trace_id),
                    )),
                )
                    .into_response();
            }
        };
        let mut visitor = promql::ast::name_visitor::MetricNameVisitor::default();
        if let Err(e) = promql::ast::visitor::walk_expr(&mut visitor, &ast) {
            log::error!("[trace_id: {trace_id}] promql metric name error: {e}");
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                    e.to_string(),
                    Some(trace_id),
                )),
            )
                .into_response();
        }

        if let Some(res) = check_metric_permissions(org_id, user_email, visitor.into_names()).await
        {
            return res;
        }
    }

    let start = match req.start {
        None => now_micros(),
        Some(v) => match parse_str_to_timestamp_micros(&v) {
            Ok(v) => v,
            Err(e) => {
                log::error!("parse time error: {e}");
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                        e.to_string(),
                        Some(trace_id),
                    )),
                )
                    .into_response();
            }
        },
    };
    let end = match req.end {
        None => now_micros(),
        Some(v) => match parse_str_to_timestamp_micros(&v) {
            Ok(v) => v,
            Err(e) => {
                log::error!("parse time error: {e}");
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                        e.to_string(),
                        Some(trace_id),
                    )),
                )
                    .into_response();
            }
        },
    };
    let mut step = match req.step {
        None => 0,
        Some(v) => match parse_milliseconds(&v) {
            Ok(v) => (v * 1_000) as i64,
            Err(e) => {
                log::error!("parse time error: {e}");
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                        e.to_string(),
                        Some(trace_id),
                    )),
                )
                    .into_response();
            }
        },
    };
    if let Err(e) = validate_range_window(start, end) {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                e,
                Some(trace_id),
            )),
        )
            .into_response();
    }
    let exact_grid = req.exact_grid.unwrap_or(false);
    if let Err(e) = validate_exact_grid(exact_grid, start, end, step) {
        return (
            StatusCode::BAD_REQUEST,
            axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                e,
                Some(trace_id),
            )),
        )
            .into_response();
    }
    if step == 0 {
        step = promql::round_step((end - start) / promql::MAX_DATA_POINTS);
    }
    if step < promql::micros(promql::MINIMAL_INTERVAL) {
        step = promql::micros(promql::MINIMAL_INTERVAL);
    }

    let timeout = search_timeout(req.timeout);

    let search_req = core_promql::MetricsQueryRequest {
        query: req.query.unwrap_or_default(),
        start,
        end,
        step,
        query_exemplars,
        use_cache: req.use_cache,
        search_type: req.search_type,
        regions: req.regions,
        clusters: req.clusters,
        search_event_context: Some(req.search_event_context),
    };
    if let Some(use_streaming) = req.use_streaming
        && use_streaming
        && !query_exemplars
    {
        search_streaming(
            &trace_id, org_id, search_req, user_email, timeout, exact_grid,
        )
        .await
    } else {
        search(
            &trace_id, org_id, search_req, user_email, timeout, exact_grid,
        )
        .await
    }
}

/// prometheus query metric metadata

// refer: https://prometheus.io/docs/prometheus/latest/querying/api/#querying-metric-metadata
#[utoipa::path(
    get,
    path = "/{org_id}/prometheus/api/v1/metadata",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusMetadata",
    summary = "Get metric metadata",
    description = "Retrieves metadata information about metrics including their type, help text, and units. Provides essential information for understanding metric semantics and proper usage in queries and visualizations. With RBAC, `metric` is checked against that metric; without it the result holds only the metrics the caller may read, and `limit` applies after that filter.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("limit" = String, Query, description = "Maximum number of metrics to return"),
        ("metric" = Option<String>, Query, description = "A metric name to filter metadata for. All metric metadata is retrieved if left empty"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::ApiFuncResponse<std::collections::HashMap<String, Vec<config::meta::promql::MetadataObject>>>, example = json!({
            "status": "success",
            "data": {
              "cortex_ring_tokens": [
                {
                  "type": "gauge",
                  "help": "Number of tokens in the ring",
                  "unit": ""
                }
              ],
              "http_requests_total": [
                {
                  "type": "counter",
                  "help": "Number of HTTP requests",
                  "unit": ""
                },
                {
                  "type": "counter",
                  "help": "Amount of HTTP requests",
                  "unit": ""
                }
              ]
            }
        })),
        (status = 403, description = "No read permission on the requested metric", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get Prometheus metadata", "category": "metrics"}))
    )
)]
pub async fn metadata(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestMetadata>,
    Headers(_user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let mut req = req;
    #[cfg(feature = "enterprise")]
    let grants = match req.metric.clone() {
        Some(metric) => {
            if let Some(res) =
                check_metric_permissions(&org_id, &_user_email.user_id, [metric]).await
            {
                return res;
            }
            MetricGrants::All
        }
        None => match metric_grants(&org_id, &_user_email.user_id).await {
            Ok(grants) => grants,
            Err(res) => return res,
        },
    };
    #[cfg(feature = "enterprise")]
    let limit = grants.take_limit(&mut req.limit);

    match metrics::prom::get_metadata(&org_id, req).await {
        Ok(resp) => {
            #[cfg(feature = "enterprise")]
            let resp = {
                let mut resp = resp;
                grants.retain_keys(&mut resp, limit);
                resp
            };
            (
                StatusCode::OK,
                axum::Json(config::meta::promql::ApiFuncResponse::ok(resp, None)),
            )
                .into_response()
        }
        Err(err) => {
            log::error!("get_metadata failed: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_internal(
                    err.to_string(),
                    None,
                )),
            )
                .into_response()
        }
    }
}

/// prometheus finding series by label matchers

// refer: https://prometheus.io/docs/prometheus/latest/querying/api/#finding-series-by-label-matchers
#[utoipa::path(
    get,
    path = "/{org_id}/prometheus/api/v1/series",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusSeries",
    summary = "Find metric series",
    description = "Finds time series that match given label matchers. Returns the unique combinations of metric names and labels that exist in the specified time range. Useful for discovering available metrics and their label combinations.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("match[]" = String, Query, description = "<series_selector>: Series selector argument that selects the series to return"),
        ("start" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: Start timestamp, optional, defaults to 24 hours before end"),
        ("end" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: End timestamp, optional, defaults to now"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object, example = json!({
            "status" : "success",
            "data" : [
               {
                  "__name__" : "up",
                  "job" : "prometheus",
                  "instance" : "localhost:9090"
               },
               {
                  "__name__" : "up",
                  "job" : "node",
                  "instance" : "localhost:9091"
               },
               {
                  "__name__" : "process_start_time_seconds",
                  "job" : "prometheus",
                  "instance" : "localhost:9090"
               }
            ]
        })),
        (status = 400, description = "Invalid match[] or time range", content_type = "application/json", body = ()),
        (status = 403, description = "No permission on the metric stream", content_type = "application/json", body = ()),
        (status = 429, description = "Search disabled after exceeding the licensed ingestion limit, or rate limited", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get Prometheus series, start and end time are optional (default: last 24 hours)", "category": "metrics"}))
    )
)]
pub async fn series_get(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestSeries>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    series(&org_id, req, &user_email.user_id).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/prometheus/api/v1/series",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusSeriesPost",
    summary = "Find Prometheus series with form parameters",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(config::meta::promql::RequestSeries), description = "Form fields; they win over the same fields in the query string", content_type = "application/x-www-form-urlencoded"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn series_post(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestSeries>,
    Headers(user_email): Headers<UserEmail>,
    axum::Form(form): axum::Form<config::meta::promql::RequestSeries>,
) -> Response {
    let req = if form.matcher.is_some() || form.start.is_some() || form.end.is_some() {
        form
    } else {
        req
    };
    series(&org_id, req, &user_email.user_id).await
}

async fn series(
    org_id: &str,
    req: config::meta::promql::RequestSeries,
    _user_email: &str,
) -> Response {
    let config::meta::promql::RequestSeries {
        matcher,
        start,
        end,
    } = req;
    let (selector, start, end) = match validate_metadata_params(matcher, start, end) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                    e, None,
                )),
            )
                .into_response();
        }
    };

    #[cfg(feature = "enterprise")]
    {
        if let Err(e) = search_service::gate::check_search_allowed(org_id, None) {
            return MetaHttpResponse::too_many_requests(e);
        }
    }

    #[cfg(feature = "enterprise")]
    if let Some(res) =
        check_metric_permissions(org_id, _user_email, series_metric_names(selector.as_ref())).await
    {
        return res;
    }

    match metrics::prom::get_series(org_id, selector, start, end).await {
        Ok(resp) => (
            StatusCode::OK,
            axum::Json(config::meta::promql::ApiFuncResponse::ok(resp, None)),
        )
            .into_response(),
        Err(err) => {
            log::error!("get_series failed: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_internal(
                    err.to_string(),
                    None,
                )),
            )
                .into_response()
        }
    }
}

/// prometheus getting label names

// refer: https://prometheus.io/docs/prometheus/latest/querying/api/#getting-label-names
#[utoipa::path(
    get,
    path = "/{org_id}/prometheus/api/v1/labels",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusLabels",
    summary = "Get metric label names",
    description = "Returns a list of label names available in the metric data within the specified time range. Optionally filter by series selector to get labels for specific metrics. Useful for building dynamic queries and understanding data structure. With RBAC, the metric in `match[]` is checked per metric; without `match[]` the caller needs read on all metrics.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("match[]" = String, Query, description = "Series selector argument that selects the series from which to read the label names"),
        ("start" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: Start timestamp"),
        ("end" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: End timestamp"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::ApiFuncResponse<Vec<String>>, example = json!({
            "status": "success",
            "data": [
                "__name__",
                "call",
                "code",
                "config",
                "dialer_name",
                "endpoint",
                "event",
                "goversion",
                "handler",
                "instance",
                "interval",
                "job",
                "le",
                "listener_name",
                "name",
                "quantile",
                "reason",
                "role",
                "scrape_job",
                "slice",
                "version"
            ]
        })),
        (status = 400, description = "Invalid match[] or time range", content_type = "application/json", body = ()),
        (status = 403, description = "No read permission on the requested metric, or on all metrics when match[] is absent", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get Prometheus label names, must have start and end time", "category": "metrics"}))
    )
)]
pub async fn labels_get(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestLabels>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    labels(&org_id, req, &user_email.user_id).await
}

#[utoipa::path(
    post,
    path = "/{org_id}/prometheus/api/v1/labels",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusLabelsPost",
    summary = "List Prometheus labels with form parameters",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(config::meta::promql::RequestLabels), description = "Form fields; they win over the same fields in the query string", content_type = "application/x-www-form-urlencoded"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::ApiFuncResponse<Vec<String>>),
        (status = 403, description = "No read permission on the requested metric, or on all metrics when match[] is absent", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn labels_post(
    Path(org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestLabels>,
    Headers(user_email): Headers<UserEmail>,
    axum::Form(form): axum::Form<config::meta::promql::RequestLabels>,
) -> Response {
    let req = if form.matcher.is_some() || form.start.is_some() || form.end.is_some() {
        form
    } else {
        req
    };
    labels(&org_id, req, &user_email.user_id).await
}

async fn labels(
    org_id: &str,
    req: config::meta::promql::RequestLabels,
    _user_email: &str,
) -> Response {
    let config::meta::promql::RequestLabels {
        matcher,
        start,
        end,
    } = req;
    let (selector, start, end) = match validate_metadata_params(matcher, start, end) {
        Ok(v) => v,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                    e, None,
                )),
            )
                .into_response();
        }
    };

    #[cfg(feature = "enterprise")]
    {
        // without match[] the label names of every metric are returned
        let denied = match selector
            .as_ref()
            .and_then(metrics::prom::try_into_metric_name)
        {
            Some(metric) => check_metric_permissions(org_id, _user_email, [metric]).await,
            None => require_all_metrics(org_id, _user_email).await.err(),
        };
        if let Some(res) = denied {
            return res;
        }
    }

    match metrics::prom::get_labels(org_id, selector, start, end).await {
        Ok(resp) => (
            StatusCode::OK,
            axum::Json(config::meta::promql::ApiFuncResponse::ok(resp, None)),
        )
            .into_response(),
        Err(err) => {
            log::error!("get_labels failed: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_internal(
                    err.to_string(),
                    None,
                )),
            )
                .into_response()
        }
    }
}

/// prometheus query label values

// refer: https://prometheus.io/docs/prometheus/latest/querying/api/#querying-label-values
#[utoipa::path(
    get,
    path = "/{org_id}/prometheus/api/v1/label/{label_name}/values",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusLabelValues",
    summary = "Get label values",
    description = "Returns values for a label within the specified time range. Labels other than __name__ require match[] to identify a metric; requests without a metric return 400 because querying all metrics streams is unsupported. With RBAC, the metric in `match[]` is checked per metric, and __name__ values without a metric list only the metrics the caller may read.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("label_name" = String, Path, description = "Label name"),
        ("match[]" = String, Query, description = "Series selector argument that selects the series from which to read the label values"),
        ("start" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: Start timestamp, optional, defaults to 24 hours before end (all time for __name__)"),
        ("end" = Option<String>, Query, description = "<rfc3339 | unix_timestamp>: End timestamp"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::ApiFuncResponse<Vec<String>>, example = json!({
            "status" : "success",
            "data" : [
               "node",
               "prometheus"
            ]
        })),
        (status = 400, description = "Invalid parameters or match[] does not identify a metric", content_type = "application/json", body = ()),
        (status = 403, description = "No read permission on the requested metric", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get Prometheus label values", "category": "metrics"}))
    )
)]
pub async fn label_values(
    Path((org_id, label_name)): Path<(String, String)>,
    Query(req): Query<config::meta::promql::RequestLabelValues>,
    Headers(_user_email): Headers<UserEmail>,
) -> Response {
    let config::meta::promql::RequestLabelValues {
        matcher,
        start,
        end,
    } = req;
    let (selector, start, end) =
        match validate_label_values_params(&label_name, matcher, start, end) {
            Ok(v) => v,
            Err(e) => {
                return (
                    StatusCode::BAD_REQUEST,
                    axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                        e, None,
                    )),
                )
                    .into_response();
            }
        };

    // only `__name__` values may be asked for without naming a metric
    #[cfg(feature = "enterprise")]
    let grants = match selector
        .as_ref()
        .and_then(metrics::prom::try_into_metric_name)
    {
        Some(metric) => {
            if let Some(res) =
                check_metric_permissions(&org_id, &_user_email.user_id, [metric]).await
            {
                return res;
            }
            MetricGrants::All
        }
        None if label_name == config::meta::promql::NAME_LABEL => {
            match metric_grants(&org_id, &_user_email.user_id).await {
                Ok(grants) => grants,
                Err(res) => return res,
            }
        }
        None => {
            if let Err(res) = require_all_metrics(&org_id, &_user_email.user_id).await {
                return res;
            }
            MetricGrants::All
        }
    };

    match metrics::prom::get_label_values(&org_id, label_name, selector, start, end).await {
        Ok(resp) => {
            #[cfg(feature = "enterprise")]
            let resp = {
                let mut resp = resp;
                grants.retain_names(&mut resp);
                resp
            };
            (
                StatusCode::OK,
                axum::Json(config::meta::promql::ApiFuncResponse::ok(resp, None)),
            )
                .into_response()
        }
        Err(err) => {
            log::error!("get_label_values failed: {err}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_internal(
                    err.to_string(),
                    None,
                )),
            )
                .into_response()
        }
    }
}

fn validate_label_values_params(
    label_name: &str,
    matcher: Option<String>,
    start: Option<String>,
    end: Option<String>,
) -> Result<(Option<parser::VectorSelector>, i64, i64), String> {
    if label_name != config::meta::promql::NAME_LABEL {
        let (selector, start, end) = validate_metadata_params(matcher, start, end)?;
        metrics::prom::label_values_metric_name(selector.as_ref()).map_err(|e| e.to_string())?;
        return Ok((selector, start, end));
    }

    let (selector, start, end) = parse_selector_params(matcher, start, end)?;

    if let Some(ref sel) = selector {
        metrics::prom::validate_name_label_values_selector(sel).map_err(|e| {
            let err = e.to_string();
            log::error!("{err}");
            err
        })?;
    }

    Ok((selector, start, end))
}

fn parse_selector_params(
    matcher: Option<String>,
    start: Option<String>,
    end: Option<String>,
) -> Result<(Option<parser::VectorSelector>, i64, i64), String> {
    let selector = match matcher {
        None => None,
        Some(matcher) => match promql::parse(&matcher) {
            Err(err) => {
                let err = format!("parse promql error: {err}");
                log::error!("{err}");
                return Err(err);
            }
            Ok(parser::Expr::VectorSelector(sel)) => {
                let err = if sel.offset.is_some() {
                    Some("match[]: unexpected offset modifier")
                } else if sel.at.is_some() {
                    Some("match[]: unexpected @ modifier")
                } else {
                    None
                };
                if let Some(err) = err {
                    log::error!("{err}");
                    return Err(err.to_owned());
                }
                Some(sel)
            }
            Ok(_expr) => {
                let err = "vector selector expected";
                log::error!("{err}");
                return Err(err.to_owned());
            }
        },
    };
    let start = if let Some(start) = start
        && !start.is_empty()
    {
        parse_str_to_timestamp_micros(&start).map_err(|e| e.to_string())?
    } else {
        0
    };
    let end = if let Some(end) = end
        && !end.is_empty()
    {
        parse_str_to_timestamp_micros(&end).map_err(|e| e.to_string())?
    } else {
        now_micros()
    };
    if start > end {
        let err = "start must not be later than end";
        log::error!("{err}");
        return Err(err.to_owned());
    }
    Ok((selector, start, end))
}

fn validate_metadata_params(
    matcher: Option<String>,
    start: Option<String>,
    end: Option<String>,
) -> Result<(Option<parser::VectorSelector>, i64, i64), String> {
    let (selector, start, end) = parse_selector_params(matcher, start, end)?;
    if let Some(ref sel) = selector
        && metrics::prom::try_into_metric_name(sel).is_none()
    {
        let err = "match[] must specify a metric name or a non-empty exact __name__ matcher";
        log::error!("{err}");
        return Err(err.to_owned());
    }
    Ok((selector, start, end))
}

fn validate_range_window(start: i64, end: i64) -> Result<(), String> {
    // `end - start` and the gRPC epoch conversion both overflow on a negative or reversed window.
    if start < 0 {
        return Err(format!(
            "start must not be before the Unix epoch, got {start}"
        ));
    }
    if end < start {
        return Err(format!("end {end} must not be before start {start}"));
    }
    Ok(())
}

/// Form fields win; `exact_grid` is merged on its own because a form rarely carries it.
fn merged_range_request(
    query: config::meta::promql::RequestRangeQuery,
    form: config::meta::promql::RequestRangeQuery,
) -> config::meta::promql::RequestRangeQuery {
    let exact_grid = form.exact_grid.or(query.exact_grid);
    let mut req = if form.query.is_some() { form } else { query };
    req.exact_grid = exact_grid;
    req
}

/// An exact grid keeps `start`, `end` and a sent `step` (0 when absent) as they are, so
/// `@ start()` / `@ end()` must not round and a step must not be raised to the minimum.
fn validate_exact_grid(exact_grid: bool, start: i64, end: i64, step: i64) -> Result<(), String> {
    if !exact_grid {
        return Ok(());
    }
    if start % 1_000 != 0 || end % 1_000 != 0 {
        return Err("exact_grid needs start and end in whole milliseconds".to_string());
    }
    let minimal = promql::micros(promql::MINIMAL_INTERVAL);
    if step > 0 && step < minimal {
        return Err(format!("exact_grid needs a step of at least {minimal} µs"));
    }
    Ok(())
}

/// prometheus formatting query expressions

// refer: https://prometheus.io/docs/prometheus/latest/querying/api/#formatting-query-expressions
#[utoipa::path(
    get,
    path = "/{org_id}/prometheus/api/v1/format_query",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusFormatQuery",
    summary = "Format Prometheus query",
    description = "Formats and prettifies a Prometheus query expression. Returns the query in a standardized, readable format which helps with query validation, debugging, and ensuring consistent query formatting across applications.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("query" = String, Query, description = "Prometheus expression query string."),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::ApiFuncResponse<String>, example = json!({
            "status" : "success",
            "data" : "foo / bar"
        })),
        (status = 400, description = "The query does not parse", content_type = "application/json", body = ()),
        (status = 500, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Format PromQL query", "category": "metrics"}))
    )
)]
pub async fn format_query_get(
    Path(_org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestFormatQuery>,
) -> Response {
    format_query(&req.query)
}

#[utoipa::path(
    post,
    path = "/{org_id}/prometheus/api/v1/format_query",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusFormatQueryPost",
    summary = "Format a PromQL expression with form parameters",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("query" = String, Query, description = "PromQL expression; the extractor rejects a request without it, and a non-empty form value wins"),
    ),
    request_body(content = inline(config::meta::promql::RequestFormatQuery), description = "Form fields; they win over the same fields in the query string", content_type = "application/x-www-form-urlencoded"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::promql::ApiFuncResponse<String>),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn format_query_post(
    Path(_org_id): Path<String>,
    Query(req): Query<config::meta::promql::RequestFormatQuery>,
    axum::Form(form): axum::Form<config::meta::promql::RequestFormatQuery>,
) -> Response {
    let query = if !form.query.is_empty() {
        &form.query
    } else {
        &req.query
    };
    format_query(query)
}

/// PromQL as a small JSON tree, for the visual builder to read a hand-written query.
#[utoipa::path(
    post,
    path = "/{org_id}/prometheus/api/v1/parse_tree",
    context_path = "/api",
    tag = "Metrics",
    operation_id = "PrometheusParseTree",
    summary = "Parse a PromQL query into a tree",
    description = "Parses a PromQL query and returns OpenObserve's JSON tree of it: selectors and matrices (with any offset), calls, aggregates (by or without), binary operations including a plain or, numbers and parentheses, with every other construct marked unsupported. Distinct from Prometheus's parse_query, whose response shape differs.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = config::meta::promql::RequestParseTree, description = "The query to parse", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object, example = json!({
            "status": "success",
            "data": { "type": "selector", "name": "up", "matchers": [] }
        })),
        (status = 400, description = "The query does not parse", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Metrics", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
pub async fn parse_tree(
    Path(_org_id): Path<String>,
    axum::Json(req): axum::Json<config::meta::promql::RequestParseTree>,
) -> Response {
    match promql::ast::tree::parse_tree(&req.query) {
        Ok(tree) => (
            StatusCode::OK,
            axum::Json(config::meta::promql::ApiFuncResponse::ok(tree, None)),
        )
            .into_response(),
        Err(err) => (
            StatusCode::BAD_REQUEST,
            axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                err, None,
            )),
        )
            .into_response(),
    }
}

fn format_query(query: &str) -> Response {
    let expr = match promql::parse(query) {
        Ok(expr) => expr,
        Err(err) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                    err, None,
                )),
            )
                .into_response();
        }
    };
    (
        StatusCode::OK,
        axum::Json(config::meta::promql::ApiFuncResponse::ok(
            expr.prettify(),
            None,
        )),
    )
        .into_response()
}

/// Requires read permission on every named metric for any non-root caller; `None` means allowed.
#[cfg(feature = "enterprise")]
async fn check_metric_permissions(
    org_id: &str,
    user_id: &str,
    names: impl IntoIterator<Item = String>,
) -> Option<Response> {
    let mut names = names.into_iter().peekable();
    if names.peek().is_none() || db::user::is_root_user(user_id) {
        return None;
    }
    // With RBAC off the batch sends no Check, so a non-member is refused here.
    if openobserve_core::users::get_user(Some(org_id), user_id)
        .await
        .is_none()
    {
        return Some(MetaHttpResponse::forbidden("Unauthorized Access"));
    }
    let checker = openobserve_core::authz::active_checker();
    authorize_metrics(checker.as_ref(), org_id, user_id, names).await
}

/// One Check per distinct metric, in parallel: 403 when one is denied, 503 when OpenFGA cannot
/// answer. An org-wide probe would add calls for a custom role, so none is sent.
#[cfg(feature = "enterprise")]
async fn authorize_metrics(
    checker: &dyn openobserve_core::authz::StreamAccessChecker,
    org_id: &str,
    user_id: &str,
    names: impl IntoIterator<Item = String>,
) -> Option<Response> {
    use openobserve_core::authz::{TypedStream, list};

    if !checker.enforces_rbac().await
        || checker.is_root(user_id).await
        || checker.is_root_or_admin(org_id, user_id).await
    {
        return None;
    }
    let wanted: HashSet<String> = names.into_iter().collect();
    let answers = futures::stream::iter(wanted)
        .map(|name| async move {
            let stream = TypedStream {
                org_id: org_id.to_string(),
                stream_type: StreamType::Metrics,
                name,
            };
            let (allowed, denials) =
                list::error_denials_of(checker.can_read_stream(user_id, &stream)).await;
            (allowed, denials.first())
        })
        .buffer_unordered(METRIC_CHECK_CONCURRENCY);
    metric_permission_response(answers).await
}

#[cfg(feature = "enterprise")]
async fn metric_permission_response(
    mut answers: impl futures::Stream<Item = (bool, Option<unavailable::UnavailableReason>)> + Unpin,
) -> Option<Response> {
    // An outage leaves the query undecided until all other metrics have been checked.
    let mut first_outage = None;
    while let Some((allowed, outage)) = answers.next().await {
        match (allowed, outage) {
            (true, _) => {}
            (false, None) => return Some(MetaHttpResponse::forbidden("Unauthorized Access")),
            (false, Some(reason)) => {
                first_outage.get_or_insert(reason);
            }
        }
    }
    first_outage.map(|reason| {
        unavailable::unavailable_response(unavailable::SITE_STREAM_CHECK, reason.into())
    })
}

/// No `match[]` reads no metric (`get_series` answers `[]`), so it needs no grant.
#[cfg(any(feature = "enterprise", test))]
fn series_metric_names(selector: Option<&parser::VectorSelector>) -> Vec<String> {
    selector
        .and_then(metrics::prom::try_into_metric_name)
        .into_iter()
        .collect()
}

/// A Check, not `org_wide_readable`, so an unreachable OpenFGA still admits offline-access roles.
#[cfg(feature = "enterprise")]
async fn reads_all_metrics(org_id: &str, user_id: &str) -> Result<bool, AuthzUnavailable> {
    use openobserve_core::auth::AuthExtractor;

    if db::user::is_root_user(user_id) {
        return Ok(true);
    }
    let Some(user) = db::org_users::get_cached_user_org(org_id, user_id) else {
        return Ok(false);
    };
    // `use_all_org` rewrites the org id in the object to `_all_{org}`
    openobserve_core::authz::try_check_permissions(
        user_id,
        AuthExtractor {
            auth: "".to_string(),
            method: "GET".to_string(),
            o2_type: format!("{}:{org_id}", metrics_model()),
            org_id: org_id.to_string(),
            bypass_check: false,
            parent_id: "".to_string(),
            use_all_org: true,
            use_self_context: false,
            use_self_parent: false,
            feature: None,
        },
        user.role,
        user.is_external,
    )
    .await
}

/// [`reads_all_metrics`] as a handler answer: 403 when denied, 503 when OpenFGA cannot answer.
#[cfg(feature = "enterprise")]
async fn require_all_metrics(org_id: &str, user_id: &str) -> Result<(), Response> {
    unavailable::require_permission(
        reads_all_metrics(org_id, user_id).await,
        "Unauthorized Access",
    )
}

/// Ignores `list_only_permitted`: this list is the only gate on the metric names a caller sees.
#[cfg(feature = "enterprise")]
async fn metric_grants(org_id: &str, user_id: &str) -> Result<MetricGrants, Response> {
    match reads_all_metrics(org_id, user_id).await {
        Ok(true) => return Ok(MetricGrants::All),
        Ok(false) => {}
        Err(err) => {
            return Err(unavailable::unavailable_response(
                unavailable::SITE_PERMISSION_CHECK,
                err,
            ));
        }
    }
    if db::org_users::get_cached_user_org(org_id, user_id).is_none() {
        return Err(MetaHttpResponse::forbidden("Unauthorized Access"));
    }
    let model = metrics_model();
    match db::authz::list_permitted_objects(org_id, user_id, "GET", model).await {
        Ok(None) => Ok(MetricGrants::All),
        // ListObjects answers `_all_` for admin/editor/viewer unasked; only the Check may grant all
        Ok(Some(objects)) => match MetricGrants::from_objects(org_id, model, &objects) {
            MetricGrants::All => Err(MetaHttpResponse::forbidden("Unauthorized Access")),
            grants => Ok(grants),
        },
        Err(e) => Err(unavailable::list_error_response(&e)),
    }
}

#[cfg(feature = "enterprise")]
fn metrics_model() -> &'static str {
    let type_str = StreamType::Metrics.as_str();
    OFGA_MODELS
        .get(type_str)
        .map_or(type_str, |model| model.key)
}

fn search_timeout(timeout: Option<String>) -> i64 {
    match timeout {
        None => 0,
        Some(v) => match parse_milliseconds(&v) {
            Ok(v) => (v / 1000) as i64, // seconds
            Err(e) => {
                log::error!("parse timeout error: {e}");
                0
            }
        },
    }
}

async fn search(
    trace_id: &str,
    org_id: &str,
    req: core_promql::MetricsQueryRequest,
    user_email: &str,
    timeout: i64,
    exact_grid: bool,
) -> Response {
    // check super cluster
    #[cfg(not(feature = "enterprise"))]
    let is_super_cluster = false;
    #[cfg(feature = "enterprise")]
    let is_super_cluster = o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled;

    let grid = if exact_grid {
        Grid::Exact { pin_end: req.end }
    } else {
        Grid::Rounded
    };
    match core_promql::search::search_on_grid(
        trace_id,
        org_id,
        &req,
        user_email,
        timeout,
        is_super_cluster,
        grid,
    )
    .await
    {
        Ok(resp) if !req.query_exemplars => (
            StatusCode::OK,
            axum::Json(config::meta::promql::ApiFuncResponse::ok_with_warnings(
                config::meta::promql::QueryResult {
                    result_type: resp.value.get_type().to_string(),
                    result: resp.value,
                },
                resp.warnings,
                Some(trace_id.to_string()),
            )),
        )
            .into_response(),
        Ok(resp) => (
            StatusCode::OK,
            axum::Json(config::meta::promql::ApiFuncResponse::ok_with_warnings(
                resp.value,
                resp.warnings,
                Some(trace_id.to_string()),
            )),
        )
            .into_response(),
        Err(err) => {
            let err = match err {
                errors::Error::ErrorCode(code) => code.get_error_detail(),
                _ => err.to_string(),
            };
            (
                StatusCode::BAD_REQUEST,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                    err,
                    Some(trace_id.to_string()),
                )),
            )
                .into_response()
        }
    }
}

async fn search_streaming(
    trace_id: &str,
    org_id: &str,
    mut req: core_promql::MetricsQueryRequest,
    user_email: &str,
    timeout: i64,
    exact_grid: bool,
) -> Response {
    // check super cluster
    #[cfg(not(feature = "enterprise"))]
    let is_super_cluster = false;
    #[cfg(feature = "enterprise")]
    let is_super_cluster = o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled;

    let (partitions, grid) = match plan_streaming(&mut req, exact_grid) {
        Ok(plan) => plan,
        Err(e) => {
            return (
                StatusCode::BAD_REQUEST,
                axum::Json(config::meta::promql::ApiFuncResponse::<()>::err_bad_data(
                    e,
                    Some(trace_id.to_string()),
                )),
            )
                .into_response();
        }
    };
    log::info!(
        "[PROMQL_STREAM trace_id {trace_id}] Generated {} partitions for [{},{}], partitions: {partitions:?}",
        partitions.len(),
        req.start,
        req.end,
    );
    let (tx, rx) = tokio::sync::mpsc::channel::<Result<StreamResponses, infra::errors::Error>>(
        partitions.len(),
    );
    // Spawn the search task in a separate task
    let req_trace_id = trace_id.to_string();
    let org_id = org_id.to_string();
    let user_email = user_email.to_string();
    let req_step = req.step;
    tokio::spawn(async move {
        // Send metadata first before any responses
        let promql_metadata = StreamResponses::PromqlMetadata {
            step: req_step,
            trace_id: Some(req_trace_id.clone()),
        };
        if tx.send(Ok(promql_metadata)).await.is_err() {
            log::warn!(
                "[PROMQL_STREAM trace_id {req_trace_id}] Sender is closed, stop sending metadata to client",
            );
            return;
        }

        let total_partitions = partitions.len();
        for (i, (start, end)) in partitions.into_iter().enumerate() {
            let mut req = req.clone();
            req.start = start;
            req.end = end;
            match core_promql::search::search_on_grid(
                &req_trace_id,
                &org_id,
                &req,
                &user_email,
                timeout,
                is_super_cluster,
                grid,
            )
            .await
            {
                Ok(resp) => {
                    let res = StreamResponses::PromqlResponse {
                        data: config::meta::promql::QueryResult {
                            result_type: resp.value.get_type().to_string(),
                            result: resp.value,
                        },
                        warnings: resp.warnings,
                        trace_id: Some(req_trace_id.clone()),
                    };
                    if tx.send(Ok(res)).await.is_err() {
                        log::warn!(
                            "[PROMQL_STREAM trace_id {req_trace_id}] Sender is closed, stop sending data to client",
                        );
                        break;
                    }
                }
                Err(err) => {
                    log::error!("[PROMQL_STREAM trace_id {req_trace_id}] Error in search: {err}");
                    let err_res = match err {
                        infra::errors::Error::ErrorCode(ref code) => {
                            let message = code.get_message();
                            let error_detail = code.get_error_detail();
                            let http_response = map_error_to_http_response(&err, None);
                            StreamResponses::error(
                                http_response.status().into(),
                                message,
                                Some(error_detail),
                            )
                        }
                        _ => StreamResponses::error(500, err.to_string(), None),
                    };
                    if tx.send(Ok(err_res)).await.is_err() {
                        log::warn!(
                            "[PROMQL_STREAM trace_id {req_trace_id}] Sender is closed, stop sending error to client",
                        );
                        break;
                    }
                }
            }

            // Send progress
            let percent = ((i + 1) * 100) / total_partitions;
            if tx
                .send(Ok(StreamResponses::Progress { percent }))
                .await
                .is_err()
            {
                log::warn!(
                    "[PROMQL_STREAM trace_id {req_trace_id}] Sender is closed, stop sending progress event to client",
                );
                break;
            }
        }
        // Send Done
        if tx.send(Ok(StreamResponses::Done)).await.is_err() {
            log::warn!(
                "[PROMQL_STREAM trace_id {req_trace_id}] Sender is closed, stop sending done event to client",
            );
        }
    });

    // Return streaming response
    let trace_id = trace_id.to_string();
    let stream = tokio_stream::wrappers::ReceiverStream::new(rx).flat_map(move |result| {
        let chunks_iter = match result {
            Ok(v) => v.to_chunks(),
            Err(err) => {
                log::error!("[PROMQL_STREAM trace_id {trace_id}] Error in search stream: {err}");
                let err_res = match err {
                    infra::errors::Error::ErrorCode(ref code) => {
                        // if err code is cancelled return cancelled response
                        match code {
                            infra::errors::ErrorCodes::SearchCancelQuery(_) => {
                                StreamResponses::Cancelled
                            }
                            _ => {
                                let message = code.get_message();
                                let error_detail = code.get_error_detail();
                                let http_response = map_error_to_http_response(&err, None);

                                StreamResponses::error(
                                    http_response.status().into(),
                                    message,
                                    Some(error_detail),
                                )
                            }
                        }
                    }
                    _ => StreamResponses::error(500, err.to_string(), None),
                };
                err_res.to_chunks()
            }
        };

        // Convert the iterator to a stream only once
        futures::stream::iter(chunks_iter)
    });

    Response::builder()
        .status(StatusCode::OK)
        .header("content-type", "text/event-stream")
        .body(Body::from_stream(stream))
        .unwrap()
}

/// The partitions a streamed range query runs as, and the grid each runs on. `@ start()` /
/// `@ end()` and pinned reads follow the whole request, which no partition sees.
fn plan_streaming(
    req: &mut core_promql::MetricsQueryRequest,
    exact_grid: bool,
) -> Result<(Vec<(i64, i64)>, Grid), String> {
    if let Ok(Some(query)) = promql::ast::at_modifier::resolve_query_on(
        &req.query, req.start, req.end, req.step, exact_grid,
    ) {
        req.query = query;
    }
    let (start, end, grid) = if exact_grid {
        core_promql::search::check_pinned_reads(&req.query, req.end)?;
        (req.start, req.end, Grid::Exact { pin_end: req.end })
    } else {
        let (start, end) = promql::adjust_start_end(req.start, req.end, req.step);
        (start, end, Grid::Rounded)
    };
    Ok((
        generate_search_partition(&req.query, start, end, req.step),
        grid,
    ))
}

/// Generate search partitions based on the query's lookback window and step
/// The mini partition should be at least twice the size of the lookback window to avoid redundant
/// computations on the same data.
/// Partitions are aligned to natural time boundaries (e.g., hour boundaries for 1h step,
/// 30-minute boundaries for 30m step). The first and last partitions may not be fully aligned
/// to accommodate the query's actual start/end times.
fn generate_search_partition(query: &str, start: i64, end: i64, step: i64) -> Vec<(i64, i64)> {
    if start >= end {
        return vec![(start, end)];
    }
    let mut lookback_window = get_max_lookback_window(query);
    if lookback_window == 0 {
        lookback_window = promql::micros(promql::DEFAULT_LOOKBACK);
    }
    let mini_step = std::cmp::max(lookback_window * 2, step);
    let interval = generate_aggregation_search_interval(start, end, CardinalityLevel::Low);
    let mut partition_step = interval.get_interval_microseconds();
    if partition_step < mini_step {
        partition_step = mini_step;
    }
    partition_step -= partition_step % step;

    // Ensure partition_step is at least 3x step to avoid empty partitions
    if partition_step <= step {
        partition_step = step * 3;
    }

    if end - start <= partition_step {
        return vec![(start, end)];
    }

    let mut groups: Vec<(i64, i64)> = Vec::new();

    // Calculate the offset from the aligned boundary
    // For example, if partition_step is 1 hour and start is 10:23, offset is 23 minutes
    // Boundaries keep start's step phase so every partition evaluates on the query's own grid.
    let offset = (start - start.rem_euclid(step)).rem_euclid(partition_step);

    // Determine where aligned partitions start
    let mut group_start = if offset == 0 {
        // Start is already aligned, begin from start
        start
    } else {
        // First partition: from start to next aligned boundary
        // we need to subtract the step to avoid the overlap of the next partition
        let mut first_end = start - offset + partition_step - step;
        // A single-point first partition is folded into the next aligned partition.
        if first_end == start {
            first_end += partition_step;
            if end - first_end < step * 3 {
                first_end = end;
            }
        }
        groups.push((start, first_end));
        first_end + step
    };
    while group_start < end {
        let mut group_end = std::cmp::min(group_start + partition_step, end);

        // If this would be the last partition and it's too small, merge with previous
        if group_end == end && !groups.is_empty() && (group_end - group_start < step * 3) {
            groups.last_mut().unwrap().1 = group_end;
            break;
        }
        // we need to subtract the step to avoid the overlap of the next partition
        if group_end < end {
            group_end -= step;
        }
        groups.push((group_start, group_end));

        // because of each partition will return data point with start and end timestamp,
        // so the next partition should start from next data point after current end
        group_start = group_end + step;
    }

    // Handle case where entire range is within one partition
    if groups.is_empty() {
        groups.push((start, end));
    }

    groups
}

fn get_max_lookback_window(query: &str) -> i64 {
    let ast = match promql::parse(query) {
        Ok(ast) => ast,
        Err(_) => {
            return 0;
        }
    };
    let mut visitor = MaxLookbackWindowVisitor::default();
    if let Err(err) = promql::ast::visitor::walk_expr(&mut visitor, &ast) {
        log::error!("visit promql expr error: {err}");
        return 0;
    }
    visitor.get_range_micros()
}

use promql_parser::parser::Expr;

struct MaxLookbackWindowVisitor {
    range: std::time::Duration,
}

impl MaxLookbackWindowVisitor {
    fn new() -> Self {
        MaxLookbackWindowVisitor {
            range: std::time::Duration::from_micros(0),
        }
    }

    fn get_range_micros(&self) -> i64 {
        promql::micros(self.range)
    }
}

impl Default for MaxLookbackWindowVisitor {
    fn default() -> Self {
        Self::new()
    }
}

impl promql_parser::util::ExprVisitor for MaxLookbackWindowVisitor {
    type Error = &'static str;

    fn pre_visit(&mut self, expr: &Expr) -> Result<bool, Self::Error> {
        // Ok(false) aborts the whole walk, so a leaf must not return it or later selectors are lost
        if let Expr::MatrixSelector(ms) = expr
            && ms.range > self.range
        {
            self.range = ms.range;
        }
        Ok(true)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_grid_parses_from_the_query_string_and_needs_whole_millis() {
        use axum::extract::Query;

        let parse = |q: &str| {
            let uri: axum::http::Uri = format!("/q?query=up&{q}").parse().unwrap();
            Query::<config::meta::promql::RequestRangeQuery>::try_from_uri(&uri)
                .map(|Query(req)| req.exact_grid)
        };
        assert_eq!(parse("exact_grid=true").unwrap(), Some(true));
        assert_eq!(parse("exact_grid=false").unwrap(), Some(false));
        assert_eq!(parse("start=1").unwrap(), None);
        assert!(parse("exact_grid=maybe").is_err());
        assert!(validate_exact_grid(true, 1_000, 2_000, 0).is_ok());
        assert!(validate_exact_grid(true, 1_500, 2_000, 0).is_err());
        assert!(validate_exact_grid(false, 1_500, 2_001, 0).is_ok());
    }

    /// The clamp to the minimal step would silently change the grid the caller asked for.
    #[test]
    fn exact_grid_refuses_a_step_below_the_minimum_instead_of_raising_it() {
        let minimal = promql::micros(promql::MINIMAL_INTERVAL);
        assert!(validate_exact_grid(true, 1_000, 2_000_000, minimal / 2).is_err());
        assert!(validate_exact_grid(true, 1_000, 2_000_000, minimal).is_ok());
        assert!(validate_exact_grid(false, 1_000, 2_000_000, minimal / 2).is_ok());
    }

    #[test]
    fn a_posted_form_keeps_exact_grid_from_the_query_string() {
        use axum::extract::Query;

        let parse = |q: &str| {
            let uri: axum::http::Uri = format!("/q?{q}").parse().unwrap();
            Query::<config::meta::promql::RequestRangeQuery>::try_from_uri(&uri)
                .unwrap()
                .0
        };
        let merged = merged_range_request(parse("exact_grid=true"), parse("query=up&step=60"));
        assert_eq!(merged.query.as_deref(), Some("up"));
        assert_eq!(merged.exact_grid, Some(true));
        let merged =
            merged_range_request(parse("exact_grid=true"), parse("query=up&exact_grid=false"));
        assert_eq!(merged.exact_grid, Some(false), "a form field wins");
    }

    /// A 2 h `up @ end()` stream on an exact grid: every partition keeps the request-end pin.
    #[test]
    fn an_exact_grid_stream_checks_pins_against_the_whole_request() {
        use core_promql::search::resolve_on_grid;

        const SECOND: i64 = 1_000_000;
        let (start, step) = (1_792_000_000 * SECOND + 7_000, 60 * SECOND);
        let end = start + 2 * 3_600 * SECOND;
        let request = |query: &str| core_promql::MetricsQueryRequest {
            query: query.to_string(),
            start,
            end,
            step,
            query_exemplars: false,
            use_cache: None,
            search_type: None,
            search_event_context: None,
            regions: vec![],
            clusters: vec![],
        };
        let mut req = request("up @ end()");
        let (partitions, grid) = plan_streaming(&mut req, true).unwrap();
        assert_eq!(grid, Grid::Exact { pin_end: end });
        assert!(partitions.len() > 1, "{partitions:?}");
        assert_eq!(
            (partitions[0].0, partitions[partitions.len() - 1].1),
            (start, end)
        );
        assert_eq!(req.query, "up @ 1792007200.007");
        for &(from, to) in &partitions {
            let query = resolve_on_grid(&req.query, from, to, step, grid);
            assert_eq!(query, Ok(None), "[{from}, {to}] keeps the request's pin");
        }
        let (from, to) = partitions[0];
        let own_end = Grid::Exact { pin_end: to };
        assert!(resolve_on_grid(&req.query, from, to, step, own_end).is_err());

        let mut late = request("up @ 1792007201");
        assert!(plan_streaming(&mut late, true).is_err());
        assert!(plan_streaming(&mut request("up @ 1792007201"), false).is_ok());
    }

    /// o2-ai gates its new arguments on these schema properties, so a rename breaks it silently.
    #[test]
    fn the_mcp_tool_schemas_advertise_exact_grid_and_cutoff_time() {
        use openobserve_mcp::tools::{get_mcp_tools, init_mcp_tools};
        use utoipa::OpenApi;

        #[derive(OpenApi)]
        #[openapi(paths(
            query_range_get,
            crate::traces::details::get_trace_details,
            crate::search::search
        ))]
        struct Doc;

        init_mcp_tools(&Doc::openapi()).unwrap();
        let tools = get_mcp_tools();
        let property = |tool: &str, field: &str| {
            let tool = tools.iter().find(|t| t.name == tool).unwrap();
            tool.input_schema
                .pointer(&format!("/properties/{field}/type"))
                .cloned()
        };
        assert_eq!(
            property("PrometheusRangeQuery", "exact_grid"),
            Some(serde_json::json!("boolean"))
        );
        assert_eq!(
            property("GetTraceDetails", "cutoff_time"),
            Some(serde_json::json!("integer"))
        );
        let pinned = openobserve_mcp::tools::get_pinned_tools();
        assert!(pinned.iter().any(|t| t.name == "PrometheusRangeQuery"));
    }

    #[test]
    fn validate_range_window_rejects_negative_and_inverted_windows() {
        assert!(validate_range_window(0, 0).is_ok());
        assert!(validate_range_window(1_000, 2_000).is_ok());
        assert!(validate_range_window(-1, 10).is_err());
        assert!(validate_range_window(i64::MIN, 10).is_err());
        assert!(validate_range_window(10, 9).is_err());
    }

    #[test]
    fn metric_reads_check_permission_for_every_non_root_user() {
        let text = include_str!("mod.rs");
        for signature in [
            "async fn query(",
            "async fn query_range(",
            "async fn series(",
            "async fn labels(",
            "pub async fn label_values(",
            "pub async fn metadata(",
        ] {
            let start = text
                .find(signature)
                .unwrap_or_else(|| panic!("{signature} not found"));
            let body = &text[start..];
            let body = &body[..body.find("\n}\n").expect("handler end")];
            assert!(
                body.contains("check_metric_permissions("),
                "{signature} must check every metric it reads"
            );
            assert!(
                !body.contains(concat!("AuthExtractor", " {")),
                "{signature} must check metrics through the shared helpers"
            );
        }
        let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
        assert!(
            !flat.contains(concat!("if user.is_external", " && !")),
            "a metric permission check must not depend on how the user signed in"
        );
        assert!(
            !text.contains(concat!("authz::check_stream_", "permissions(")),
            "metrics must be authorized in one batch, not one Check per metric"
        );
    }

    #[cfg(feature = "enterprise")]
    fn metric_fake(user: &str, granted: &[&str]) -> openobserve_core::authz::FakeStreamChecker {
        let fake = openobserve_core::authz::FakeStreamChecker::default();
        for name in granted {
            fake.grant_read(
                user,
                &openobserve_core::authz::TypedStream {
                    org_id: "promql_authz_org".to_string(),
                    stream_type: StreamType::Metrics,
                    name: name.to_string(),
                },
            );
        }
        fake
    }

    #[cfg(feature = "enterprise")]
    async fn authorize(
        fake: &openobserve_core::authz::FakeStreamChecker,
        user: &str,
        names: &[&str],
    ) -> Option<Response> {
        let names = names.iter().map(|name| name.to_string());
        authorize_metrics(fake, "promql_authz_org", user, names).await
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn metrics_all_allowed_pass_and_one_denied_metric_answers_403() {
        use openobserve_core::authz::list::ListMode;

        let user = "promql-authz-deny@example.com";
        for mode in [ListMode::Off, ListMode::On] {
            let fake = metric_fake(user, &["up", "cpu"]);
            fake.set_list_mode(user, mode);
            assert!(authorize(&fake, user, &["up", "cpu"]).await.is_none());
            let resp = authorize(&fake, user, &["up", "cpu", "mem"]).await;
            assert_eq!(resp.map(|r| r.status()), Some(StatusCode::FORBIDDEN));
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn metrics_outage_answers_503_not_403() {
        use openobserve_core::authz::list::{ListMode, UnavailableReason};

        let user = "promql-authz-outage@example.com";
        for mode in [ListMode::Off, ListMode::On] {
            let fake = metric_fake(user, &["up", "cpu"]);
            fake.set_list_mode(user, mode);
            fake.fail_every_call(user, UnavailableReason::Timeout);
            let resp = authorize(&fake, user, &["up", "cpu"])
                .await
                .expect("an outage must not allow");
            assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE, "{mode:?}");
            assert_eq!(resp.headers()["x-o2-authz"], "unavailable", "{mode:?}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_metric_denial_decides_the_query_in_either_completion_order() {
        let outage = (false, Some(unavailable::UnavailableReason::Timeout));
        let denied = (false, None);
        for answers in [[outage, denied], [denied, outage]] {
            let response = metric_permission_response(futures::stream::iter(answers)).await;
            assert_eq!(response.map(|r| r.status()), Some(StatusCode::FORBIDDEN));
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn metrics_named_twice_are_checked_once() {
        let user = "promql-authz-dedup@example.com";
        let fake = metric_fake(user, &["up", "cpu"]);
        assert!(
            authorize(&fake, user, &["up", "cpu", "up", "up"])
                .await
                .is_none()
        );
        assert_eq!(fake.calls(user).streams, 2);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_custom_role_reading_two_metrics_sends_two_calls_in_every_mode() {
        use openobserve_core::authz::list::{ListMode, SMALL_REQUEST_OBJECTS};

        let user = "promql-authz-calls@example.com";
        for mode in [ListMode::Off, ListMode::Shadow, ListMode::On] {
            let fake = metric_fake(user, &["up", "cpu"]);
            fake.set_list_mode(user, mode);
            fake.set_small_request_objects(user, SMALL_REQUEST_OBJECTS);
            assert!(authorize(&fake, user, &["up", "cpu"]).await.is_none());
            let calls = fake.calls(user);
            let sent = calls.streams + calls.org_wide.len() + calls.total();
            assert_eq!((sent, calls.streams), (2, 2), "{mode:?}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn metrics_read_org_wide_still_pass_without_an_org_wide_probe() {
        let user = "promql-authz-wide@example.com";
        let fake = metric_fake(user, &[]);
        fake.grant_read_all(user, "promql_authz_org", StreamType::Metrics);
        assert!(authorize(&fake, user, &["a", "b", "c"]).await.is_none());
        let calls = fake.calls(user);
        assert_eq!((calls.org_wide.len(), calls.streams), (0, 3));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn metrics_of_root_and_org_admin_send_no_check() {
        let fake = metric_fake("other@example.com", &[]);
        fake.grant_root("root@example.com");
        fake.grant_admin("promql_authz_org", "admin@example.com");
        for user in ["root@example.com", "admin@example.com"] {
            assert!(authorize(&fake, user, &["up", "cpu"]).await.is_none());
            assert_eq!(fake.calls(user).streams, 0, "{user}");
        }
    }

    #[tokio::test]
    async fn a_client_cannot_run_a_range_query_as_a_public_dashboard() {
        let req: config::meta::promql::RequestRangeQuery =
            serde_json::from_value(serde_json::json!({
                "query": "up", "search_type": "public_dashboard"
            }))
            .unwrap();
        let resp = query_range("org", req, "u@example.com", &HeaderMap::new(), false).await;
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(body.contains("public_dashboard"), "{body}");
    }

    #[tokio::test]
    async fn a_partial_remote_write_is_a_400_that_still_reports_what_was_written() {
        let written = metrics::prom::WrittenCounts {
            samples: 2,
            histograms: 0,
            exemplars: 1,
        };
        let resp = remote_write_response(written.into());
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()["x-prometheus-remote-write-samples-written"],
            "2"
        );

        let resp = remote_write_response(metrics::prom::RemoteWriteOutcome {
            written,
            rejected: Some(
                "not written (samples: 1, histograms: 0, exemplars: 0): too long".into(),
            ),
        });
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert_eq!(
            resp.headers()["x-prometheus-remote-write-samples-written"],
            "2"
        );
        assert_eq!(
            resp.headers()["x-prometheus-remote-write-exemplars-written"],
            "1"
        );
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert!(body.contains("samples: 1"), "{body}");
    }

    // cloud builds check the org's trial before the memtable, which needs a live org
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn a_full_memtable_refuses_remote_write_with_503_and_a_bad_body_with_400() {
        use config::memory::{self, MemoryConsumer};

        let full = memory::memory_budget().quota(MemoryConsumer::MemTable) as i64;
        let memtable = config::metrics::INGEST_MEMTABLE_ARROW_BYTES.with_label_values::<&str>(&[]);
        for (fill, status, message) in [
            (0, StatusCode::BAD_REQUEST, "Invalid snappy compressed data"),
            (
                full,
                StatusCode::SERVICE_UNAVAILABLE,
                "MemoryTableOverflowError",
            ),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert("Content-Type", "application/x-protobuf".parse().unwrap());
            memtable.add(fill);
            let resp = remote_write(
                Path("default".to_string()),
                Headers(UserEmail {
                    user_id: "a@a.com".to_string(),
                }),
                headers,
                Bytes::from_static(b"\xff"),
            )
            .await;
            memtable.sub(fill);
            let got = resp.status();
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let body = String::from_utf8_lossy(&body);
            assert_eq!(got, status, "{body}");
            assert!(body.contains(message), "{body}");
        }
    }

    #[test]
    fn series_without_match_checks_no_metric() {
        assert!(series_metric_names(None).is_empty());
        let selector = match parser::parse("up{job=\"x\"}").unwrap() {
            parser::Expr::VectorSelector(selector) => selector,
            other => panic!("unexpected {other:?}"),
        };
        assert_eq!(series_metric_names(Some(&selector)), ["up"]);
    }

    fn objects(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|id| id.to_string()).collect()
    }

    #[test]
    fn a_grant_on_the_org_named_metric_unlocks_only_that_metric() {
        let grants =
            MetricGrants::from_objects("default", "metrics", &objects(&["metrics:default"]));
        assert!(grants.allows("default"));
        assert!(!grants.allows("m_secret"));
        assert_ne!(grants, MetricGrants::All);
    }

    #[test]
    fn only_the_all_metrics_object_of_this_org_grants_every_metric() {
        let all = MetricGrants::from_objects(
            "default",
            "metrics",
            &objects(&["metrics:m_open", "metrics:_all_default"]),
        );
        assert_eq!(all, MetricGrants::All);
        for other in [
            "metrics:_all_other",
            "logs:_all_default",
            "stream:_all_default",
        ] {
            let grants = MetricGrants::from_objects("default", "metrics", &objects(&[other]));
            assert!(!grants.allows("m_open"), "{other}");
        }
    }

    #[test]
    fn metric_grants_match_the_openfga_id_of_the_name() {
        let grants = MetricGrants::from_objects(
            "default",
            "metrics",
            &objects(&["metrics:job.rate5m", "logs:m_secret", "metrics:m_open"]),
        );
        assert!(grants.allows("job:rate5m"));
        assert!(grants.allows("m_open"));
        assert!(!grants.allows("m_secret"));
    }

    #[test]
    fn metric_names_keep_only_permitted_ones() {
        let grants = MetricGrants::from_objects("default", "metrics", &objects(&["metrics:b"]));
        let mut names = objects(&["a", "b", "c"]);
        grants.retain_names(&mut names);
        assert_eq!(names, ["b"]);

        let mut names = objects(&["a", "b", "c"]);
        MetricGrants::All.retain_names(&mut names);
        assert_eq!(names, ["a", "b", "c"]);
    }

    #[test]
    fn metadata_limit_counts_only_permitted_metrics_in_name_order() {
        let grants = MetricGrants::from_objects(
            "default",
            "metrics",
            &objects(&["metrics:d", "metrics:b", "metrics:c"]),
        );
        let mut map: hashbrown::HashMap<String, ()> =
            ["a", "b", "c", "d"].map(|k| (k.to_string(), ())).into();
        grants.retain_keys(&mut map, Some(2));
        let mut keys = map.into_keys().collect::<Vec<_>>();
        keys.sort();
        assert_eq!(keys, ["b", "c"]);

        let mut map: hashbrown::HashMap<String, ()> =
            ["a", "b"].map(|k| (k.to_string(), ())).into();
        MetricGrants::All.retain_keys(&mut map, None);
        assert_eq!(map.len(), 2);
    }

    #[test]
    fn metadata_limit_moves_after_the_filter_except_zero() {
        let only = MetricGrants::from_objects("default", "metrics", &objects(&["metrics:b"]));

        let mut limit = Some(2);
        assert_eq!(only.take_limit(&mut limit), Some(2));
        assert_eq!(limit, None);

        let mut limit = Some(0);
        assert_eq!(only.take_limit(&mut limit), None);
        assert_eq!(limit, Some(0));

        let mut limit = Some(2);
        assert_eq!(MetricGrants::All.take_limit(&mut limit), None);
        assert_eq!(limit, Some(2));
    }

    async fn parse_tree_response(query: &str) -> (StatusCode, serde_json::Value) {
        let response = parse_tree(
            Path("org".to_string()),
            axum::Json(config::meta::promql::RequestParseTree {
                query: query.to_string(),
            }),
        )
        .await;
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&body).unwrap_or_default())
    }

    #[tokio::test]
    async fn parse_tree_returns_the_tree() {
        let (status, body) = parse_tree_response("rate(x[5m])").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["data"]["type"], "call");
        assert_eq!(body["data"]["func"], "rate");
    }

    #[tokio::test]
    async fn parse_tree_answers_400_with_the_parser_message() {
        let (status, body) = parse_tree_response("sum(x").await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(
            body["error"]
                .as_str()
                .unwrap_or_default()
                .contains("unclosed")
        );
    }

    #[test]
    fn test_validate_label_values_params() {
        assert!(validate_label_values_params("__name__", None, None, None).is_ok());
        assert!(validate_label_values_params("job", None, None, None).is_err());
        for matcher in [
            "",
            r#"{job="prometheus"}"#,
            r#"{__name__=~"up.*"}"#,
            r#"{__name__!="up",job="prometheus"}"#,
            r#"{__name__!~"up.*",job="prometheus"}"#,
            r#"{__name__="",job="prometheus"}"#,
        ] {
            assert!(
                validate_label_values_params("job", Some(matcher.to_owned()), None, None).is_err(),
                "{matcher}"
            );
        }
        for matcher in [
            "up",
            r#"{__name__="up"}"#,
            r#"up{job="prometheus" or job="other"}"#,
        ] {
            assert!(
                validate_label_values_params("job", Some(matcher.to_owned()), None, None).is_ok(),
                "{matcher}"
            );
        }
        // __name__ accepts regex and negation matchers but rejects non-__name__ and OR matchers
        for matcher in [
            "up",
            r#"{__name__=~"node.*"}"#,
            r#"{__name__=~".+", __name__!~"up.*"}"#,
            r#"{__name__=~".+", __name__!="up"}"#,
        ] {
            assert!(
                validate_label_values_params("__name__", Some(matcher.to_owned()), None, None)
                    .is_ok(),
                "{matcher}"
            );
        }
        for matcher in [
            r#"{job="prometheus"}"#,
            r#"up{job="prometheus"}"#,
            r#"{__name__=~"node.*", job="prometheus"}"#,
            r#"{__name__=~"up" or __name__=~"node_cpu"}"#,
        ] {
            assert!(
                validate_label_values_params("__name__", Some(matcher.to_owned()), None, None)
                    .is_err(),
                "{matcher}"
            );
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_label_values_missing_metric_returns_bad_request() {
        let response = label_values(
            Path(("default".to_owned(), "job".to_owned())),
            Query(config::meta::promql::RequestLabelValues {
                matcher: None,
                start: None,
                end: None,
            }),
            Headers(UserEmail {
                user_id: "test@example.com".to_owned(),
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["status"], "error");
        assert_eq!(body["errorType"], "bad_data");
        assert!(body["error"].as_str().unwrap().contains("match[]"));
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_label_values_name_unsupported_selectors_return_bad_request() {
        for matcher in [
            r#"{__name__=~"up" or __name__=~"node_cpu"}"#,
            r#"{__name__=~"node.*", job="missing"}"#,
        ] {
            let response = label_values(
                Path(("default".to_owned(), "__name__".to_owned())),
                Query(config::meta::promql::RequestLabelValues {
                    matcher: Some(matcher.to_owned()),
                    start: None,
                    end: None,
                }),
                Headers(UserEmail {
                    user_id: "test@example.com".to_owned(),
                }),
            )
            .await;
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{matcher}");
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["status"], "error", "{matcher}");
            assert_eq!(body["errorType"], "bad_data", "{matcher}");
            assert!(
                body["error"].as_str().unwrap().contains("match[]"),
                "{matcher}"
            );
        }
    }

    // A non-root caller missing from the user/org cache must get 403, not a panic.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_uncached_user_is_forbidden_not_a_panic() {
        let user = || {
            Headers(UserEmail {
                user_id: "uncached-promql-user@example.com".to_owned(),
            })
        };
        let responses = [
            query_get(
                Path("default".to_owned()),
                Query(serde_json::from_value(serde_json::json!({"query": "up"})).unwrap()),
                user(),
                HeaderMap::new(),
            )
            .await,
            query_range_get(
                Path("default".to_owned()),
                Query(
                    serde_json::from_value(serde_json::json!({
                        "query": "up", "start": "1700000000", "end": "1700000600", "step": "60"
                    }))
                    .unwrap(),
                ),
                user(),
                HeaderMap::new(),
            )
            .await,
            series_get(
                Path("default".to_owned()),
                Query(config::meta::promql::RequestSeries {
                    matcher: Some("up".to_owned()),
                    start: None,
                    end: None,
                }),
                user(),
            )
            .await,
            labels_get(
                Path("default".to_owned()),
                Query(config::meta::promql::RequestLabels {
                    matcher: None,
                    start: None,
                    end: None,
                }),
                user(),
            )
            .await,
            label_values(
                Path(("default".to_owned(), "__name__".to_owned())),
                Query(config::meta::promql::RequestLabelValues {
                    matcher: None,
                    start: None,
                    end: None,
                }),
                user(),
            )
            .await,
            metadata(
                Path("default".to_owned()),
                Query(config::meta::promql::RequestMetadata {
                    limit: None,
                    metric: None,
                }),
                user(),
            )
            .await,
        ];
        for (i, response) in responses.into_iter().enumerate() {
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "handler #{i}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn metric_discovery_answers_503_when_openfga_cannot_answer() {
        use common::infra::config::{ORG_USERS, USERS};
        use config::meta::user::{UserRole, UserType};
        use infra::table::{org_users::OrgUserRecord, users::UserRecord};

        const CHILD: &str = "O2_PROMQL_AUTHZ_OUTAGE_CHILD";
        // The OpenFGA switch is read once per process, so only a child can turn it on.
        if std::env::var_os(CHILD).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "promql::tests::metric_discovery_answers_503_when_openfga_cannot_answer",
                    "--test-threads=1",
                ])
                .env(CHILD, "1")
                .env("O2_OPENFGA_ENABLED", "true")
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        }
        let user = "svc-promql-outage@example.com";
        USERS.insert(
            user.to_string(),
            UserRecord {
                email: user.to_string(),
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                is_root: false,
                password_ext: None,
                user_type: UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        ORG_USERS.insert(
            format!("default/{user}"),
            OrgUserRecord {
                email: user.to_string(),
                org_id: "default".to_string(),
                role: UserRole::ServiceAccount,
                token: String::new(),
                rum_token: None,
                created_at: 0,
                allow_static_token: true,
            },
        );
        let headers = || {
            Headers(UserEmail {
                user_id: user.to_owned(),
            })
        };
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let responses = runtime.block_on(async {
            [
                labels_get(
                    Path("default".to_owned()),
                    Query(config::meta::promql::RequestLabels {
                        matcher: None,
                        start: None,
                        end: None,
                    }),
                    headers(),
                )
                .await,
                label_values(
                    Path(("default".to_owned(), "__name__".to_owned())),
                    Query(config::meta::promql::RequestLabelValues {
                        matcher: None,
                        start: None,
                        end: None,
                    }),
                    headers(),
                )
                .await,
                metadata(
                    Path("default".to_owned()),
                    Query(config::meta::promql::RequestMetadata {
                        limit: None,
                        metric: None,
                    }),
                    headers(),
                )
                .await,
            ]
        });
        for (i, response) in responses.into_iter().enumerate() {
            assert_eq!(
                response.status(),
                StatusCode::SERVICE_UNAVAILABLE,
                "handler #{i}"
            );
            assert_eq!(
                response.headers()["x-o2-authz"],
                "unavailable",
                "handler #{i}"
            );
        }
    }

    #[test]
    fn test_validate_metadata_params_rejects_non_exact_metric_names() {
        for query in [
            r#"{__name__!="up",job="x"}"#,
            r#"{__name__=~"up.*",job="x"}"#,
            r#"{__name__=~"up",job="x"}"#,
            r#"{__name__!~"up.*",job="x"}"#,
            r#"{__name__="",job="x"}"#,
            r#"{job="x"}"#,
        ] {
            let err = validate_metadata_params(Some(query.to_string()), None, None).unwrap_err();
            assert_eq!(
                err, "match[] must specify a metric name or a non-empty exact __name__ matcher",
                "{query}"
            );
        }
    }

    #[test]
    fn test_validate_metadata_params_accepts_exact_metric_names() {
        for query in ["up", r#"up{job="x"}"#, r#"{__name__="up",job="x"}"#] {
            let (selector, ..) =
                validate_metadata_params(Some(query.to_string()), None, None).unwrap();
            assert_eq!(
                selector
                    .as_ref()
                    .and_then(metrics::prom::try_into_metric_name),
                Some("up".to_string()),
                "{query}"
            );
        }
        assert!(
            validate_metadata_params(None, None, None)
                .unwrap()
                .0
                .is_none()
        );
    }

    #[test]
    fn test_search_timeout_none() {
        assert_eq!(search_timeout(None), 0);
    }

    #[test]
    fn test_search_timeout_plain_digits_treated_as_seconds() {
        // plain digits without unit -> treated as seconds by parse_milliseconds
        // "5" as seconds: 5*1000ms / 1000 = 5 seconds
        assert_eq!(search_timeout(Some("5".to_string())), 5);
    }

    #[test]
    fn test_search_timeout_ms_suffix() {
        // "5000ms" -> 5000ms / 1000 = 5 seconds
        assert_eq!(search_timeout(Some("5000ms".to_string())), 5);
    }

    #[test]
    fn test_search_timeout_zero() {
        assert_eq!(search_timeout(Some("0".to_string())), 0);
    }

    #[test]
    fn test_search_timeout_invalid_returns_zero() {
        assert_eq!(search_timeout(Some("not_a_number".to_string())), 0);
    }

    // --- get_max_lookback_window ---

    #[test]
    fn test_max_lookback_invalid_query_returns_zero() {
        assert_eq!(get_max_lookback_window("this is not promql"), 0);
    }

    #[test]
    fn test_max_lookback_instant_query_no_range() {
        // instant vector, no range selector -> 0
        assert_eq!(get_max_lookback_window("up"), 0);
    }

    #[test]
    fn test_max_lookback_range_query() {
        // rate over 5m -> should return 5m in micros
        let result = get_max_lookback_window("rate(http_requests_total[5m])");
        assert!(result > 0, "5m range query should return positive lookback");
        // 5 minutes = 300 seconds = 300_000_000 micros
        assert_eq!(result, 300_000_000);
    }

    // --- MaxLookbackWindowVisitor ---

    #[test]
    fn test_visitor_default_range_is_zero() {
        let v = MaxLookbackWindowVisitor::default();
        assert_eq!(v.get_range_micros(), 0);
    }

    #[test]
    fn test_visitor_new_range_is_zero() {
        let v = MaxLookbackWindowVisitor::new();
        assert_eq!(v.get_range_micros(), 0);
    }

    #[test]
    fn test_lookback_window_seen_after_a_vector_selector() {
        assert_eq!(
            get_max_lookback_window("a + rate(b[24h])"),
            24 * 3600 * 1_000_000
        );
    }

    #[test]
    fn test_lookback_window_seen_in_aggregation_param() {
        assert_eq!(
            get_max_lookback_window("topk(scalar(max_over_time(k[24h])), m)"),
            24 * 3600 * 1_000_000
        );
    }

    // --- generate_search_partition ---

    #[test]
    fn test_partition_start_equals_end() {
        let result = generate_search_partition("up", 1000, 1000, 60_000_000);
        assert_eq!(result, vec![(1000, 1000)]);
    }

    #[test]
    fn test_partition_start_greater_than_end() {
        let result = generate_search_partition("up", 2000, 1000, 60_000_000);
        assert_eq!(result, vec![(2000, 1000)]);
    }

    #[test]
    fn test_partition_small_range_returns_single_partition() {
        // Range smaller than partition step -> single partition
        let start = 0;
        let end = 60_000_000; // 1 minute
        let step = 60_000_000; // 1 minute step
        let result = generate_search_partition("up", start, end, step);
        assert!(!result.is_empty());
        assert_eq!(result.first().unwrap().0, start);
        assert_eq!(result.last().unwrap().1, end);
    }

    #[test]
    fn test_partition_coverage_start_to_end() {
        // All partitions together must cover [start, end]
        let start = 0_i64;
        let end = 7_200_000_000_i64; // 2 hours in micros
        let step = 60_000_000_i64; // 1 minute step
        let result = generate_search_partition("up", start, end, step);
        assert!(!result.is_empty());
        assert_eq!(result.first().unwrap().0, start);
        assert_eq!(result.last().unwrap().1, end);
    }

    #[test]
    fn test_partition_with_range_query() {
        let start = 0_i64;
        let end = 3_600_000_000_i64; // 1 hour
        let step = 60_000_000_i64; // 1 minute
        let result = generate_search_partition("rate(req[5m])", start, end, step);
        assert!(!result.is_empty());
        assert_eq!(result.first().unwrap().0, start);
        assert_eq!(result.last().unwrap().1, end);
    }

    #[test]
    fn test_partition_unaligned_start_issue_14764() {
        // 15m range, step=5m, start in the second half of a 10m partition block
        let start = 1_790_078_349_759_000_i64;
        let end = 1_790_079_249_759_000_i64;
        let step = 300_000_000_i64;
        let query = r#"sum by (flowid) (increase(x{outcome="submitted"}[5m])) > 0"#;
        let result = generate_search_partition(query, start, end, step);
        assert_partitions_valid(&result, start, end, step);
    }

    #[test]
    fn test_partition_every_start_phase() {
        let step = 60_000_000_i64;
        let base = 1_790_078_400_000_000_i64;
        for query in ["up", "increase(x[5m])"] {
            for step_mul in [1, 5] {
                let step = step * step_mul;
                for shift in (0..3_600_000_000_i64).step_by(17_000_000) {
                    let start = base + shift;
                    for points in [4_i64, 11, 16, 61, 200] {
                        for tail in [0, step / 3] {
                            let end = start + step * (points - 1) + tail;
                            let result = generate_search_partition(query, start, end, step);
                            assert_partitions_valid(&result, start, end, step);
                        }
                    }
                }
            }
        }
    }

    fn assert_partitions_valid(parts: &[(i64, i64)], start: i64, end: i64, step: i64) {
        assert_eq!(parts.first().unwrap().0, start, "{parts:?}");
        assert_eq!(parts.last().unwrap().1, end, "{parts:?}");
        for (s, e) in parts {
            assert!(s <= e, "partition end before start: {parts:?}");
            assert_eq!(
                (s - start) % step,
                0,
                "partition off the step grid: {parts:?}"
            );
        }
        for w in parts.windows(2) {
            assert_eq!(w[1].0, w[0].1 + step, "gap or overlap: {parts:?}");
        }
    }

    // --- validate_metadata_params ---

    #[test]
    fn test_validate_metadata_params_all_none() {
        let result = validate_metadata_params(None, None, None);
        assert!(result.is_ok());
        let (selector, start, end) = result.unwrap();
        assert!(selector.is_none());
        assert_eq!(start, 0);
        assert!(end > 0); // end defaults to now_micros()
    }

    #[test]
    fn test_validate_metadata_params_invalid_matcher() {
        let result = validate_metadata_params(Some("!!!invalid".to_string()), None, None);
        assert!(result.is_err());
    }

    #[test]
    fn test_validate_metadata_params_non_vector_selector() {
        // A range query is not a VectorSelector — should error
        let result = validate_metadata_params(Some("rate(up[5m])".to_string()), None, None);
        assert!(result.is_err());
    }

    #[test]
    fn test_validate_metadata_params_valid_metric_name() {
        let result = validate_metadata_params(Some("up".to_string()), None, None);
        assert!(result.is_ok());
        let (selector, ..) = result.unwrap();
        assert!(selector.is_some());
    }

    #[test]
    fn test_validate_metadata_params_matcher_missing_name() {
        // A matcher without a metric name should error
        let result = validate_metadata_params(Some("{job=\"prometheus\"}".to_string()), None, None);
        assert!(result.is_err());
    }

    #[test]
    fn test_validate_metadata_params_start_after_end() {
        let result = validate_metadata_params(
            None,
            Some("1700000200".to_string()),
            Some("1700000100".to_string()),
        );
        assert!(result.is_err());
    }

    #[test]
    fn test_validate_metadata_params_start_equals_end() {
        let result = validate_metadata_params(
            None,
            Some("1700000100".to_string()),
            Some("1700000100".to_string()),
        );
        assert!(result.is_ok());
    }
}
