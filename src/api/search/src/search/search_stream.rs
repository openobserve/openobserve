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
    body::Bytes,
    extract::{Path, Query},
    http::HeaderMap,
    response::Response,
};
use config::{
    get_config,
    meta::{
        search::{Request, SearchEventType, StreamResponses, ValuesEventContext, ValuesRequest},
        sql::OrderBy,
        stream::StreamType,
    },
    utils::json,
};
use futures::stream::StreamExt;
use hashbrown::HashMap;
use log;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use search::utils::is_permissable_function_error;
use search_service::streaming::process_search_stream_request;
use tokio::sync::mpsc;

#[cfg(feature = "enterprise")]
use crate::search::utils::StreamPermissionResourceType;
use crate::{
    common::utils::http::{
        get_fallback_order_by_col_from_request, get_is_multi_stream_search_from_request,
        get_is_ui_histogram_from_request, get_or_create_trace_id, get_use_cache_from_request,
    },
    search::{
        build_search_request_per_field,
        error_utils::map_error_to_http_response,
        preamble::{self, Refusal, SearchCtx},
        utils::SearchStreamGuard,
    },
};

/// A `_search_stream` request that passed parsing and authorization, ready to run.
struct StreamSearch {
    req: Request,
    stream_names: Vec<String>,
    is_ui_histogram: bool,
    is_multi_stream_search: bool,
    req_order_by: OrderBy,
    converted_histogram_query: Option<String>,
    histogram_breakdown_field: Option<String>,
}

/// Search HTTP2 streaming endpoint

#[utoipa::path(
    post,
    path = "/{org_id}/_search_stream",
    context_path = "/api",
    tag = "Search",
    operation_id = "SearchStreamHttp2",
    summary = "Stream search results",
    description = "Executes a search query and streams the results back in real-time using HTTP/2 server-sent events. This is ideal for large result sets or long-running queries where you want to receive data as it becomes available rather than waiting for the complete response. Results are streamed as JSON objects separated by newlines.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("is_ui_histogram" = bool, Query, description = "Whether to return histogram data for UI"),
        ("is_multi_stream_search" = bool, Query, description = "Indicate is search is for multi stream"),
    ),
    request_body(content = String, description = "Search query", content_type = "application/json", example = json!({
        "sql": "select * from logs LIMIT 10",
        "start_time": 1675182660872049i64,
        "end_time": 1675185660872049i64
    })),
    responses(
        (status = 200, description = "Success", content_type = "text/event-stream"),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn search_http2_stream(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let http_span = preamble::http_span!("/api/{org_id}/_search_stream", org_id = org_id.clone());
    let trace_id = get_or_create_trace_id(&headers, &http_span);
    log::debug!(
        "[HTTP2_STREAM trace_id {trace_id}] Received HTTP/2 stream request at handler for org_id: {org_id}"
    );
    let ctx = match SearchCtx::admit(org_id, user_email.user_id, trace_id, query).await {
        Ok(ctx) => ctx,
        Err(refusal) => return refusal.response,
    };
    #[cfg(feature = "enterprise")]
    let audit_ctx = ctx.audit_context("_search_stream", &body);

    let prepared = async {
        let search = prepare_stream_search(&ctx, &body).await?;
        #[cfg(feature = "enterprise")]
        preamble::authorize(
            &ctx,
            stream_resource_type(search.req.search_type),
            &search.req.query.sql,
            search.req.query.query_fn.as_deref().as_slice(),
            search.req.clear_cache,
            &search.stream_names,
        )
        .await?;
        Ok::<_, Refusal>(search)
    }
    .await;
    let StreamSearch {
        req,
        stream_names,
        is_ui_histogram,
        is_multi_stream_search,
        req_order_by,
        converted_histogram_query,
        histogram_breakdown_field,
    } = match prepared {
        Ok(v) => v,
        Err(refusal) => {
            #[cfg(feature = "enterprise")]
            return ctx.audit_refusal(refusal, &audit_ctx).await;
            #[cfg(not(feature = "enterprise"))]
            return refusal.response;
        }
    };
    let fallback_order_by_col = get_fallback_order_by_col_from_request(&ctx.url_query);

    // Create a channel for streaming results
    let (tx, rx) = mpsc::channel::<Result<StreamResponses, infra::errors::Error>>(100);

    #[cfg(feature = "enterprise")]
    let audit_ctx = Some(audit_ctx);
    #[cfg(not(feature = "enterprise"))]
    let audit_ctx = None;
    let search_type = req.search_type;
    let SearchCtx {
        org_id,
        user_id,
        trace_id,
        stream_type,
        ..
    } = ctx;
    // Spawn the search task in a separate task
    tokio::spawn(process_search_stream_request(
        trace_id.clone(),
        org_id.clone(),
        user_id,
        req,
        stream_type,
        stream_names,
        req_order_by,
        http_span,
        tx,
        None,
        fallback_order_by_col,
        audit_ctx,
        is_multi_stream_search,
        false,
    ));

    // Cancel the running query if the client disconnects before the search
    // produces a terminal event (e.g. the browser tab is closed).
    let mut guard = SearchStreamGuard::new(org_id.clone(), trace_id.clone());

    // Return streaming response
    let stream = tokio_stream::wrappers::ReceiverStream::new(rx).flat_map(move |result| {
        let chunks_iter = match result {
            Ok(mut v) => {
                if matches!(v, StreamResponses::Done) {
                    guard.mark_finished();
                }
                // Check if function error is only - query limit default error and only `ui`
                if let StreamResponses::SearchResponse {
                    ref mut results, ..
                } = v
                    && search_type == Some(SearchEventType::UI)
                    && is_permissable_function_error(&results.function_error)
                {
                    results.function_error.clear();
                    results.is_partial = false;
                }

                if is_ui_histogram
                    && let StreamResponses::SearchResponse {
                        ref mut results, ..
                    } = v
                {
                    results.converted_histogram_query = converted_histogram_query.clone();
                    results.histogram_breakdown_field = histogram_breakdown_field.clone();
                }
                v.to_chunks()
            }
            Err(err) => {
                guard.mark_finished();
                log::error!("[HTTP2_STREAM trace_id {trace_id}] Error in search stream: {err}");
                stream_error_event(&err).to_chunks()
            }
        };

        // Convert the iterator to a stream only once
        futures::stream::iter(chunks_iter)
    });

    axum::response::Response::builder()
        .header("content-type", "text/event-stream")
        .body(axum::body::Body::from_stream(stream))
        .unwrap()
}

/// Values  HTTP2 streaming endpoint

#[utoipa::path(
    post,
    path = "/{org_id}/_values_stream",
    context_path = "/api",
    tag = "Search",
    operation_id = "ValuesStreamHttp2",
    summary = "Get field values with HTTP/2 streaming",
    description = "Retrieves field values from logs using HTTP/2 streaming for real-time results",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = String, description = "Values query", content_type = "application/json", example = json!({
        "sql": "select * from logs LIMIT 10",
        "start_time": 1675182660872049i64,
        "end_time": 1675185660872049i64
    })),
    responses(
        (status = 200, description = "Success", content_type = "text/event-stream"),
        (status = 400, description = "Failure", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn values_http2_stream(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    let http_span = preamble::http_span!("/api/{org_id}/_values_stream", org_id = org_id.clone());
    let trace_id = get_or_create_trace_id(&headers, &http_span);
    log::debug!(
        "[HTTP2_STREAM trace_id {trace_id}] Received values HTTP/2 stream request for org_id: {org_id}"
    );
    let mut ctx = match SearchCtx::admit(org_id, user_email.user_id, trace_id, query).await {
        Ok(ctx) => ctx,
        Err(refusal) => return refusal.response,
    };
    #[cfg(feature = "enterprise")]
    let audit_ctx = ctx.audit_context("_values_stream", &body);
    let (req, stream_names, values_event_context) =
        match prepare_values_stream(&mut ctx, &body).await {
            Ok(v) => v,
            Err(refusal) => {
                #[cfg(feature = "enterprise")]
                return ctx.audit_refusal(refusal, &audit_ctx).await;
                #[cfg(not(feature = "enterprise"))]
                return refusal.response;
            }
        };

    // Create a channel for streaming results
    let (tx, rx) = mpsc::channel::<Result<StreamResponses, infra::errors::Error>>(100);

    #[cfg(feature = "enterprise")]
    let audit_ctx = Some(audit_ctx);
    #[cfg(not(feature = "enterprise"))]
    let audit_ctx = None;
    let SearchCtx {
        org_id,
        user_id,
        trace_id,
        stream_type,
        ..
    } = ctx;

    // Spawn the search task to process the request
    tokio::spawn(process_search_stream_request(
        trace_id.clone(),
        org_id.clone(),
        user_id,
        req,
        stream_type,
        stream_names,
        OrderBy::default(),
        http_span,
        tx,
        Some(values_event_context),
        None,
        audit_ctx,
        false,
        false,
    ));

    // Cancel the running query if the client disconnects before the search
    // produces a terminal event (e.g. the browser tab is closed).
    let mut guard = SearchStreamGuard::new(org_id.clone(), trace_id.clone());

    // Return streaming response
    let stream = tokio_stream::wrappers::ReceiverStream::new(rx).flat_map(move |result| {
        let chunks_iter = match result {
            Ok(v) => {
                if matches!(v, StreamResponses::Done) {
                    guard.mark_finished();
                }
                v.to_chunks()
            }
            Err(err) => {
                guard.mark_finished();
                log::error!("[HTTP2_STREAM trace_id {trace_id}] Error in values stream: {err}");
                stream_error_event(&err).to_chunks()
            }
        };

        // Convert the iterator to a stream only once
        futures::stream::iter(chunks_iter)
    });

    axum::response::Response::builder()
        .header("content-type", "text/event-stream")
        .body(axum::body::Body::from_stream(stream))
        .unwrap()
}

/// The SSE event a failed search ends its stream with.
pub(crate) fn stream_error_event(err: &infra::errors::Error) -> StreamResponses {
    match err {
        infra::errors::Error::ErrorCode(infra::errors::ErrorCodes::SearchCancelQuery(_)) => {
            StreamResponses::Cancelled
        }
        infra::errors::Error::ErrorCode(code) => StreamResponses::error(
            map_error_to_http_response(err, None).status().into(),
            code.get_message(),
            Some(code.get_error_detail()),
        ),
        // A server-side refusal (e.g. ZO_SDR_FAIL_CLOSED) keeps its 503.
        infra::errors::Error::ResourceError(_) => {
            StreamResponses::error(err.http_status(), err.to_string(), None)
        }
        _ => StreamResponses::error(500, err.to_string(), None),
    }
}

/// Parses and prepares a `_search_stream` body and plans its SQL; the handler authorizes it.
async fn prepare_stream_search(ctx: &SearchCtx, body: &[u8]) -> Result<StreamSearch, Refusal> {
    let (org_id, trace_id, stream_type) = (ctx.org_id.as_str(), &ctx.trace_id, ctx.stream_type);
    let is_ui_histogram = get_is_ui_histogram_from_request(&ctx.url_query);
    let is_multi_stream_search = get_is_multi_stream_search_from_request(&ctx.url_query);
    let mut req: Request =
        json::from_slice(body).map_err(|e| Refusal::error(e.into(), trace_id))?;
    // The SQL is planned with the body's search type only, before the URL fills it in.
    let body_search_type = req.search_type;
    let stream_names = preamble::prepare(ctx, &mut req)?;
    let sql_refusal = |e: infra::errors::Error| {
        log::error!("[trace_id: {trace_id}] Error parsing sql: {e:?}");
        Refusal::error(e, trace_id)
    };

    // Read an interval the query already names before the UI conversion generates a new one.
    let mut sql = get_sql(&req.query, org_id, stream_type, body_search_type)
        .await
        .map_err(sql_refusal)?;
    if let Some(interval) = sql.histogram_interval {
        req.query.histogram_interval = interval;
    }
    let mut converted_histogram_query = None;
    let mut histogram_breakdown_field = None;
    if is_ui_histogram {
        let (converted, breakdown_field) =
            preamble::convert_ui_histogram(ctx, &stream_names, is_multi_stream_search, &mut req)
                .await
                .map_err(|e| Refusal::error(e, trace_id))?;
        converted_histogram_query = Some(converted);
        histogram_breakdown_field = breakdown_field;
        sql = get_sql(&req.query, org_id, stream_type, body_search_type)
            .await
            .map_err(sql_refusal)?;
        if let Some(interval) = sql.histogram_interval {
            req.query.histogram_interval = interval;
        }
    }

    #[cfg(not(feature = "enterprise"))]
    if let Some(refusal) =
        crate::search::digest_query_refusal(&req.query.sql, stream_type, trace_id)
    {
        return Err(refusal);
    }

    // 0 means size 0 with no positive SQL LIMIT, so use the default; negative stays unlimited.
    match sql.limit {
        0 => req.query.size = get_config().limit.query_default_limit,
        n if n > 0 => req.query.size = n,
        _ => {}
    }
    let req_order_by = sql.order_by.first().map(|v| v.1).unwrap_or_default();
    if req.search_type.is_none() {
        req.search_type = Some(SearchEventType::Other);
    }
    Ok(StreamSearch {
        req,
        stream_names,
        is_ui_histogram,
        is_multi_stream_search,
        req_order_by,
        converted_histogram_query,
        histogram_breakdown_field,
    })
}

/// Parses a `_values_stream` body into its first field's search and authorizes it.
async fn prepare_values_stream(
    ctx: &mut SearchCtx,
    body: &[u8],
) -> Result<(Request, Vec<String>, ValuesEventContext), Refusal> {
    let mut values_req: ValuesRequest =
        json::from_slice(body).map_err(|e| Refusal::error(e.into(), &ctx.trace_id))?;
    if let Some(refusal) = super::protected_values_refusal(&values_req.stream_name, &ctx.trace_id) {
        return Err(refusal);
    }
    if values_req.size.is_none() {
        values_req.size = Some(get_config().limit.query_values_default_num);
    }
    ctx.stream_type = values_req.stream_type;
    values_req.use_cache = get_use_cache_from_request(&ctx.url_query);
    let keyword = if !values_req.keyword.is_empty() {
        values_req.keyword.trim().to_string()
    } else {
        ctx.url_query
            .get("keyword")
            .map_or_else(String::new, |v| v.trim().to_string())
    };
    let reqs = build_search_request_per_field(
        &values_req,
        &ctx.org_id,
        ctx.stream_type,
        &values_req.stream_name,
        &keyword,
    )
    .await
    .map_err(|e| Refusal::error(e.into(), &ctx.trace_id))?;
    let Some((req, _, field)) = reqs.into_iter().next() else {
        return Err(Refusal::bad_request("No valid fields to process"));
    };
    let stream_names = vec![values_req.stream_name.clone()];

    // The generated SQL embeds the caller's WHERE, so a subquery can name the digest too.
    if let Some(refusal) =
        crate::search::digest_query_refusal(&req.query.sql, ctx.stream_type, &ctx.trace_id)
    {
        return Err(refusal);
    }
    #[cfg(feature = "enterprise")]
    preamble::authorize(
        ctx,
        StreamPermissionResourceType::Search,
        &req.query.sql,
        values_req.vrl_fn.as_deref().as_slice(),
        req.clear_cache,
        &stream_names,
    )
    .await?;
    let values_event_context = ValuesEventContext {
        field,
        top_k: values_req.size,
        no_count: values_req.no_count,
    };
    Ok((req, stream_names, values_event_context))
}

// Helper function to get histogram interval from sql query
async fn get_sql(
    query: &config::meta::search::Query,
    org_id: &str,
    stream_type: StreamType,
    search_type: Option<SearchEventType>,
) -> Result<search::sql::Sql, infra::errors::Error> {
    search::sql::Sql::new(&query.clone().try_into()?, org_id, stream_type, search_type).await
}

/// The permission a stream search needs; Insights has its own grant. [pure]
#[cfg(feature = "enterprise")]
fn stream_resource_type(
    search_type: Option<config::meta::search::SearchEventType>,
) -> StreamPermissionResourceType {
    match search_type {
        Some(config::meta::search::SearchEventType::Insights) => {
            StreamPermissionResourceType::Insights
        }
        _ => StreamPermissionResourceType::Search,
    }
}

#[cfg(test)]
mod tests {
    use axum::{
        body::Bytes,
        extract::{Path, Query},
        http::{HeaderMap, StatusCode},
    };
    use hashbrown::HashMap;
    use openobserve_api_common::extractors::Headers;
    use openobserve_core::auth::UserEmail;

    const DIGEST: &str = "_o2_alert_calibration_digests";

    fn caller() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: "user@example.com".to_string(),
        })
    }

    async fn assert_protected(resp: axum::response::Response) {
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let code = resp
            .headers()
            .get(crate::common::meta::http::ERROR_HEADER)
            .map(|v| v.to_str().unwrap().to_string());
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body = String::from_utf8_lossy(&body);
        assert_eq!(code.as_deref(), Some("20014"), "{body}");
    }

    // Enterprise answers the same refusal from its audited stream-permission check.
    #[cfg(not(any(feature = "cloud", feature = "enterprise")))]
    #[tokio::test]
    async fn search_stream_refuses_a_digest_query_with_403_before_streaming() {
        let body = serde_json::json!({
            "query": {
                "sql": format!(r#"SELECT * FROM "{DIGEST}""#),
                "start_time": 1,
                "end_time": 2,
            }
        });
        let resp = super::search_http2_stream(
            Path("default".to_string()),
            Query(HashMap::new()),
            caller(),
            HeaderMap::new(),
            Bytes::from(body.to_string()),
        )
        .await;
        assert_protected(resp).await;
    }

    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn values_stream_refuses_the_digest_with_403_before_streaming() {
        use arrow_schema::{DataType, Field, Schema};
        use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};

        let schema = Schema::new(vec![
            Field::new(config::TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("rule_id", DataType::Utf8, true),
        ]);
        STREAM_SCHEMAS_LATEST
            .write()
            .await
            .insert(format!("default/logs/{DIGEST}"), SchemaCache::new(schema));
        let body = serde_json::json!({
            "fields": ["rule_id"],
            "no_count": false,
            "start_time": 1,
            "end_time": 2,
            "stream_name": DIGEST,
            "stream_type": "logs",
            "sql": "",
        });
        let resp = super::values_http2_stream(
            Path("default".to_string()),
            Query(HashMap::new()),
            caller(),
            HeaderMap::new(),
            Bytes::from(body.to_string()),
        )
        .await;
        assert_protected(resp).await;
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_stream_resource_type_follows_the_feature_run() {
        use config::meta::search::SearchEventType::{Insights, UI};

        use super::{StreamPermissionResourceType as R, stream_resource_type};

        let cases = [
            (None, "search"),
            (Some(UI), "search"),
            (Some(Insights), "insights"),
        ];
        for (search_type, expected) in cases {
            let got = match stream_resource_type(search_type) {
                R::Search => "search",
                R::Insights => "insights",
                R::PatternExtract => "patterns",
            };
            assert_eq!(got, expected, "{search_type:?}");
        }
    }
}
