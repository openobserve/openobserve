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

#[cfg(feature = "enterprise")]
use ::search::AuditContext;
#[cfg(feature = "enterprise")]
use audit::report_http as report_to_audit;
use axum::{
    body::Bytes,
    extract::{Path, Query},
    http::HeaderMap,
    response::Response,
};
#[cfg(feature = "enterprise")]
use common::utils::http::get_extract_patterns_from_request;
use config::{
    get_config,
    meta::{
        search::{SearchEventType, StreamResponses, ValuesEventContext},
        sql::{OrderBy, resolve_stream_names},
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
use tracing::Span;

#[cfg(feature = "enterprise")]
use crate::search::utils::{
    StreamPermissionResourceType, check_cipher_key_permissions, check_stream_permissions,
};
use crate::{
    common::{
        meta::http::HttpResponse as MetaHttpResponse,
        utils::http::{
            get_clear_cache_from_request, get_client_search_type,
            get_fallback_order_by_col_from_request, get_is_multi_stream_search_from_request,
            get_is_ui_histogram_from_request, get_or_create_trace_id,
            get_search_event_context_from_request, get_stream_type_from_request,
            get_use_cache_from_request,
        },
    },
    search::{
        build_search_request_per_field,
        error_utils::map_error_to_http_response,
        utils::{SearchStreamGuard, enrich_field_error},
    },
};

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
    let cfg = get_config();

    // Create a tracing span
    let http_span = if cfg.common.should_create_span() {
        tracing::info_span!("/api/{org_id}/_search_stream", org_id = org_id.clone())
    } else {
        Span::none()
    };
    let trace_id = get_or_create_trace_id(&headers, &http_span);

    let user_id = user_email.user_id;

    // Log the request
    log::debug!(
        "[HTTP2_STREAM trace_id {trace_id}] Received HTTP/2 stream request at handler for org_id: {org_id}"
    );

    #[cfg(feature = "enterprise")]
    let body_bytes = String::from_utf8_lossy(&body).to_string();

    let stream_type = get_stream_type_from_request(&query).unwrap_or_default();
    let is_ui_histogram = get_is_ui_histogram_from_request(&query);
    let is_multi_stream_search = get_is_multi_stream_search_from_request(&query);
    #[cfg(feature = "enterprise")]
    let extract_patterns = get_extract_patterns_from_request(&query);
    #[cfg(not(feature = "enterprise"))]
    let extract_patterns = false;

    // Parse the search request
    let mut req: config::meta::search::Request = match json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            #[cfg(feature = "enterprise")]
            let error_message = e.to_string();

            let http_response = map_error_to_http_response(&(e.into()), Some(trace_id.clone()));

            // Add audit before closing
            #[cfg(feature = "enterprise")]
            {
                report_to_audit(
                    user_id,
                    org_id.clone(),
                    trace_id,
                    http_response.status().into(),
                    Some(error_message),
                    "POST".to_string(),
                    format!("/api/{}/_search_stream", org_id),
                    query
                        .iter()
                        .map(|(k, v)| format!("{}={}", k, v))
                        .collect::<Vec<_>>()
                        .join("&"),
                    body_bytes,
                )
                .await;
            }
            return http_response;
        }
    };

    if let Err(e) = req.decode() {
        #[cfg(feature = "enterprise")]
        let error_message = e.to_string();

        let http_response = map_error_to_http_response(&(e.into()), Some(trace_id.clone()));

        // Add audit before closing
        #[cfg(feature = "enterprise")]
        {
            report_to_audit(
                user_id,
                org_id.clone(),
                trace_id,
                http_response.status().into(),
                Some(error_message),
                "POST".to_string(),
                format!("/api/{}/streams", org_id),
                query
                    .iter()
                    .map(|(k, v)| format!("{}={}", k, v))
                    .collect::<Vec<_>>()
                    .join("&"),
                body_bytes,
            )
            .await;
        }
        return http_response;
    }

    // Sampling is not available for /_search_stream endpoint
    if req.query.sampling_config.is_some() || req.query.sampling_ratio.is_some() {
        log::warn!(
            "[trace_id {}] Sampling is not available for /_search_stream endpoint. Ignoring sampling parameters.",
            trace_id
        );
        req.query.sampling_config = None;
        req.query.sampling_ratio = None;
    }

    // get stream name
    let stream_names = match resolve_stream_names(&req.query.sql) {
        Ok(v) => v.clone(),
        Err(e) => {
            #[cfg(feature = "enterprise")]
            let error_message = e.to_string();

            let http_response = map_error_to_http_response(&(e.into()), Some(trace_id.clone()));

            // Add audit before closing
            #[cfg(feature = "enterprise")]
            {
                report_to_audit(
                    user_id,
                    org_id.clone(),
                    trace_id,
                    http_response.status().into(),
                    Some(error_message),
                    "POST".to_string(),
                    format!("/api/{}/_search_stream", org_id),
                    query
                        .iter()
                        .map(|(k, v)| format!("{}={}", k, v))
                        .collect::<Vec<_>>()
                        .join("&"),
                    body_bytes,
                )
                .await;
            }
            return http_response;
        }
    };
    #[cfg(feature = "enterprise")]
    if let Some(refused) = super::search_license_refusal(&org_id, &req.query.sql, stream_type) {
        return refused;
    }

    let mut sql = match get_sql(&req.query, &org_id, stream_type, req.search_type).await {
        Ok(sql) => sql,
        Err(e) => {
            log::error!("[trace_id: {trace_id}] Error getting histogram interval: {e:?}");

            #[cfg(feature = "enterprise")]
            let error_message = e.to_string();

            let http_response = map_error_to_http_response(&e, Some(trace_id.clone()));

            // Add audit before closing
            #[cfg(feature = "enterprise")]
            {
                report_to_audit(
                    user_id,
                    org_id.clone(),
                    trace_id,
                    http_response.status().into(),
                    Some(error_message),
                    "POST".to_string(),
                    format!("/api/{}/_search_stream", org_id),
                    query
                        .iter()
                        .map(|(k, v)| format!("{}={}", k, v))
                        .collect::<Vec<_>>()
                        .join("&"),
                    body_bytes,
                )
                .await;
            }
            return http_response;
        }
    };
    // Update histogram interval -- initial interval assignment
    // Need to calculate the histogram interval before converting the query to a histogram query
    // when `is_ui_histogram` is true. This is because if a query is already a histogram query
    // with interval, for http2 streaming at the point of converting the query to a
    // histogram query the interval will be generated again and not honor the original interval
    // mentioned in the query.
    if let Some(interval) = sql.histogram_interval {
        req.query.histogram_interval = interval;
    }

    // Convert the original query to a histogram query
    let mut converted_histogram_query: Option<String> = None;
    let mut histogram_breakdown_field: Option<String> = None;
    if is_ui_histogram {
        histogram_breakdown_field = if !is_multi_stream_search {
            if let Some(stream_name) = stream_names.first() {
                search::sql::histogram::resolve_histogram_breakdown_field(
                    &org_id,
                    stream_name,
                    stream_type,
                )
                .await
            } else {
                None
            }
        } else {
            None
        };

        // Convert the original query to a histogram query
        match search::sql::histogram::convert_to_histogram_query(
            &req.query.sql,
            &stream_names,
            is_multi_stream_search,
            histogram_breakdown_field.as_deref(),
        ) {
            Ok(histogram_query) => {
                req.query.sql = histogram_query;
                converted_histogram_query = Some(req.query.sql.clone());
                // Recalculate histogram interval
                // The sql object needs to be updated as well
                // Since the original query is now converted to a histogram query
                // and the histogram interval needs to be recalculated
                // and order by would be also be modified
                sql = match get_sql(&req.query, &org_id, stream_type, req.search_type).await {
                    Ok(v) => v,
                    Err(e) => {
                        log::error!("[trace_id: {trace_id}] Error parsing sql: {e:?}");

                        #[cfg(feature = "enterprise")]
                        let error_message = e.to_string();

                        let http_response = map_error_to_http_response(&e, Some(trace_id.clone()));

                        // Add audit before closing
                        #[cfg(feature = "enterprise")]
                        {
                            report_to_audit(
                                user_id,
                                org_id.clone(),
                                trace_id,
                                http_response.status().into(),
                                Some(error_message),
                                "POST".to_string(),
                                format!("/api/{}/_search_stream", org_id),
                                query
                                    .iter()
                                    .map(|(k, v)| format!("{}={}", k, v))
                                    .collect::<Vec<_>>()
                                    .join("&"),
                                body_bytes,
                            )
                            .await;
                        }
                        return http_response;
                    }
                };
                // Update histogram interval -- second occurrence of histogram interval
                if let Some(interval) = sql.histogram_interval {
                    req.query.histogram_interval = interval;
                }
            }
            Err(e) => {
                return map_error_to_http_response(&(e), Some(trace_id));
            }
        }
    }

    req.clear_cache = get_clear_cache_from_request(&query);

    #[cfg(feature = "enterprise")]
    if req.clear_cache
        && !super::can_clear_cache(&org_id, &user_id, stream_type, &stream_names).await
    {
        // Add audit before closing
        report_to_audit(
            user_id,
            org_id.clone(),
            trace_id,
            403,
            Some("Unauthorized to clear cache - requires stream edit permission".to_string()),
            "POST".to_string(),
            format!("/api/{}/_search_stream", org_id),
            query
                .iter()
                .map(|(k, v)| format!("{}={}", k, v))
                .collect::<Vec<_>>()
                .join("&"),
            body_bytes,
        )
        .await;
        return MetaHttpResponse::forbidden("Unauthorized Access");
    }

    // Set use_cache from query params
    req.use_cache = get_use_cache_from_request(&query) && !req.clear_cache;

    // Set search type from the body, else the URL
    req.search_type = match get_client_search_type(req.search_type, &query) {
        Ok(v) => v,
        Err(e) => {
            #[cfg(feature = "enterprise")]
            let error_message = e.to_string();

            let http_response = map_error_to_http_response(&(e.into()), Some(trace_id.clone()));

            // Add audit before closing
            #[cfg(feature = "enterprise")]
            {
                report_to_audit(
                    user_id,
                    org_id.clone(),
                    trace_id,
                    http_response.status().into(),
                    Some(error_message),
                    "POST".to_string(),
                    format!("/api/{}/_search_stream", org_id),
                    query
                        .iter()
                        .map(|(k, v)| format!("{}={}", k, v))
                        .collect::<Vec<_>>()
                        .join("&"),
                    body_bytes,
                )
                .await;
            }
            return http_response;
        }
    };

    let fallback_order_by_col = get_fallback_order_by_col_from_request(&query);

    // Set search event context if not set
    if req.search_event_context.is_none() {
        req.search_event_context = req
            .search_type
            .as_ref()
            .and_then(|event_type| get_search_event_context_from_request(event_type, &query));
    }

    #[cfg(feature = "enterprise")]
    // Check permissions for each stream
    let permission_resource_type = stream_resource_type(req.search_type, extract_patterns);

    #[cfg(not(feature = "enterprise"))]
    if let Some(res) = crate::search::digest_query_refusal(&req.query.sql, stream_type, &trace_id) {
        return res;
    }

    #[cfg(feature = "enterprise")]
    if let Some(res) = crate::search::check_sql_stream_permissions(
        &req.query.sql,
        &org_id,
        &user_id,
        stream_type,
        permission_resource_type,
        &trace_id,
    )
    .await
        && !crate::search::security_scope_admits(
            &req.query.sql,
            &org_id,
            &user_id,
            stream_type,
            permission_resource_type,
            &query,
        )
        .await
    {
        report_to_audit(
            user_id,
            org_id.clone(),
            trace_id,
            res.status().into(),
            Some("Unauthorized Access".to_string()),
            "POST".to_string(),
            format!("/api/{}/_search_stream", org_id),
            query
                .iter()
                .map(|(k, v)| format!("{}={}", k, v))
                .collect::<Vec<_>>()
                .join("&"),
            body_bytes,
        )
        .await;
        return res;
    }

    #[cfg(feature = "enterprise")]
    if let Some(res) = check_cipher_key_permissions(&org_id, &user_id, &req.query.sql).await {
        report_to_audit(
            user_id,
            org_id.clone(),
            trace_id,
            res.status().into(),
            Some("Unauthorized Access to key".to_string()),
            "POST".to_string(),
            format!("/api/{}/_search_stream", org_id),
            query
                .iter()
                .map(|(k, v)| format!("{}={}", k, v))
                .collect::<Vec<_>>()
                .join("&"),
            body_bytes,
        )
        .await;
        return res;
    }

    #[cfg(feature = "enterprise")]
    if let Some(res) = crate::search::check_query_fn_permissions(
        &org_id,
        &user_id,
        req.query.query_fn.as_deref().as_slice(),
    )
    .await
    {
        report_to_audit(
            user_id,
            org_id.clone(),
            trace_id,
            res.status().into(),
            Some("Unauthorized Access".to_string()),
            "POST".to_string(),
            format!("/api/{}/_search_stream", org_id),
            query
                .iter()
                .map(|(k, v)| format!("{}={}", k, v))
                .collect::<Vec<_>>()
                .join("&"),
            body_bytes,
        )
        .await;
        return res;
    }

    // 0 means size 0 with no positive SQL LIMIT, so use the default; negative stays unlimited.
    match sql.limit {
        0 => req.query.size = cfg.limit.query_default_limit,
        n if n > 0 => req.query.size = n,
        _ => {}
    }

    let req_order_by = sql.order_by.first().map(|v| v.1).unwrap_or_default();

    if req.search_type.is_none() {
        req.search_type = Some(SearchEventType::Other);
    }

    // Create a channel for streaming results
    let (tx, rx) = mpsc::channel::<Result<StreamResponses, infra::errors::Error>>(100);
    let schema_streams = std::sync::Arc::new(stream_names.clone());
    let schema_org: std::sync::Arc<str> = org_id.as_str().into();

    #[cfg(feature = "enterprise")]
    let audit_ctx = Some(AuditContext {
        method: "POST".to_string(),
        path: format!("/api/{}/streams", org_id),
        query_params: query
            .iter()
            .map(|(k, v)| format!("{}={}", k, v))
            .collect::<Vec<_>>()
            .join("&"),
        body: body_bytes,
    });
    #[cfg(not(feature = "enterprise"))]
    let audit_ctx = None;
    let search_type = req.search_type;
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
        extract_patterns,
    ));

    // Cancel the running query if the client disconnects before the search
    // produces a terminal event (e.g. the browser tab is closed).
    let mut guard = SearchStreamGuard::new(org_id.clone(), trace_id.clone());

    // Return streaming response
    let events = tokio_stream::wrappers::ReceiverStream::new(rx).then(move |result| {
        with_suggestion_source(
            result,
            schema_org.clone(),
            stream_type,
            schema_streams.clone(),
        )
    });
    let stream = events.flat_map(move |result| {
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
            Err((err, suggest_from)) => {
                guard.mark_finished();
                log::error!("[HTTP2_STREAM trace_id {trace_id}] Error in search stream: {err}");
                let err_res = match err {
                    infra::errors::Error::ErrorCode(ref code) => {
                        // if err code is cancelled return cancelled response
                        match code {
                            infra::errors::ErrorCodes::SearchCancelQuery(_) => {
                                StreamResponses::Cancelled
                            }
                            _ => openobserve_core::http::error_code_event(
                                code,
                                suggest_from.as_ref().unwrap_or(code),
                                err.http_status(),
                                &trace_id,
                            ),
                        }
                    }
                    // A server-side refusal (e.g. ZO_SDR_FAIL_CLOSED) keeps its 503.
                    infra::errors::Error::ResourceError(_) => {
                        StreamResponses::error(err.http_status(), err.to_string(), None)
                    }
                    _ => StreamResponses::error(500, err.to_string(), None),
                };
                err_res.to_chunks()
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
    let cfg = get_config();

    // Create a tracing span
    let http_span = if cfg.common.should_create_span() {
        tracing::info_span!("/api/{org_id}/_values_stream", org_id = org_id.clone())
    } else {
        Span::none()
    };
    let trace_id = get_or_create_trace_id(&headers, &http_span);

    let user_id = user_email.user_id;

    // Log the request
    log::debug!(
        "[HTTP2_STREAM trace_id {trace_id}] Received values HTTP/2 stream request for org_id: {org_id}"
    );

    let mut stream_type = get_stream_type_from_request(&query).unwrap_or_default();

    #[cfg(feature = "enterprise")]
    let body_bytes = String::from_utf8_lossy(&body).to_string();

    // Parse the values request
    let mut values_req: config::meta::search::ValuesRequest = match json::from_slice(&body) {
        Ok(v) => v,
        Err(e) => {
            #[cfg(feature = "enterprise")]
            let error_message = e.to_string();

            let http_response = map_error_to_http_response(&(e.into()), Some(trace_id.clone()));

            // Add audit before closing
            #[cfg(feature = "enterprise")]
            {
                report_to_audit(
                    user_id,
                    org_id.clone(),
                    trace_id,
                    http_response.status().into(),
                    Some(error_message),
                    "POST".to_string(),
                    format!("/api/{}/_values_stream", org_id),
                    query
                        .iter()
                        .map(|(k, v)| format!("{}={}", k, v))
                        .collect::<Vec<_>>()
                        .join("&"),
                    body_bytes,
                )
                .await;
            }
            return http_response;
        }
    };
    // check default values limit
    if values_req.size.is_none() {
        values_req.size = Some(config::get_config().limit.query_values_default_num);
    }
    let no_count = values_req.no_count;
    let top_k = values_req.size;

    // check stream type from request
    if values_req.stream_type != stream_type {
        stream_type = values_req.stream_type;
    }

    #[cfg(feature = "enterprise")]
    {
        // the request's SQL or filter may read streams other than the one it names
        if let Err(e) = search_service::check_org_search_allowed(&org_id) {
            return MetaHttpResponse::search_refused(e);
        }
    }

    // Get use_cache from query params
    values_req.use_cache = get_use_cache_from_request(&query);

    let keyword = if !values_req.keyword.is_empty() {
        values_req.keyword.trim().to_string()
    } else {
        match query.get("keyword") {
            None => "".to_string(),
            Some(v) => v.trim().to_string(),
        }
    };
    // Build search requests per field and use only the first one
    let reqs = match build_search_request_per_field(
        &values_req,
        &org_id,
        stream_type,
        &values_req.stream_name,
        &keyword,
    )
    .await
    {
        Ok(r) => r,
        Err(e) => {
            #[cfg(feature = "enterprise")]
            let error_message = e.to_string();

            let http_response = map_error_to_http_response(&(e.into()), Some(trace_id.clone()));

            // Add audit before closing
            #[cfg(feature = "enterprise")]
            {
                report_to_audit(
                    user_id,
                    org_id.clone(),
                    trace_id,
                    http_response.status().into(),
                    Some(error_message),
                    "POST".to_string(),
                    format!("/api/{}/_values_stream", org_id),
                    query
                        .iter()
                        .map(|(k, v)| format!("{}={}", k, v))
                        .collect::<Vec<_>>()
                        .join("&"),
                    body_bytes.clone(),
                )
                .await;
            }
            return http_response;
        }
    };
    if reqs.is_empty() {
        let http_response = MetaHttpResponse::bad_request("No valid fields to process");
        // Add audit before closing
        #[cfg(feature = "enterprise")]
        {
            report_to_audit(
                user_id,
                org_id.clone(),
                trace_id,
                http_response.status().into(),
                Some("No valid fields to process".to_string()),
                "POST".to_string(),
                format!("/api/{}/_values_stream", org_id),
                query
                    .iter()
                    .map(|(k, v)| format!("{}={}", k, v))
                    .collect::<Vec<_>>()
                    .join("&"),
                body_bytes.clone(),
            )
            .await;
        }
        return http_response;
    }

    // Take only the first request
    let (req, stream_type, field_name) = reqs.into_iter().next().unwrap();

    // Get stream name directly from the values request
    let stream_names = vec![values_req.stream_name.clone()];

    // The generated SQL embeds the caller's WHERE, so a subquery can name the digest too.
    if let Some(res) = crate::search::digest_query_refusal(&req.query.sql, stream_type, &trace_id) {
        #[cfg(feature = "enterprise")]
        report_to_audit(
            user_id,
            org_id.clone(),
            trace_id,
            res.status().into(),
            Some("Unauthorized Access".to_string()),
            "POST".to_string(),
            format!("/api/{}/_values_stream", org_id),
            query
                .iter()
                .map(|(k, v)| format!("{}={}", k, v))
                .collect::<Vec<_>>()
                .join("&"),
            body_bytes.clone(),
        )
        .await;
        return res;
    }

    // The router checked the URL `type`, but the body's type and the filter's SQL decide what is
    // read; SQL the parser rejects cannot run, so then the named stream is all it could read.
    #[cfg(feature = "enterprise")]
    {
        let streams = crate::search::resolve_typed_stream_names(&req.query.sql, stream_type)
            .unwrap_or_else(|_| vec![(values_req.stream_name.clone(), stream_type)]);
        if let Some(res) = crate::search::feature_refusal(&org_id, &streams) {
            report_to_audit(
                user_id,
                org_id.clone(),
                trace_id,
                res.status().into(),
                Some("The license or contract does not entitle this feature".to_string()),
                "POST".to_string(),
                format!("/api/{}/_values_stream", org_id),
                query
                    .iter()
                    .map(|(k, v)| format!("{}={}", k, v))
                    .collect::<Vec<_>>()
                    .join("&"),
                body_bytes.clone(),
            )
            .await;
            return res;
        }
    }

    // Check permissions for each stream
    #[cfg(feature = "enterprise")]
    for stream_name in stream_names.iter() {
        if let Some(res) = check_stream_permissions(
            stream_name,
            &org_id,
            &user_id,
            &stream_type,
            StreamPermissionResourceType::Search,
        )
        .await
        {
            // Add audit before closing
            #[cfg(feature = "enterprise")]
            {
                report_to_audit(
                    user_id,
                    org_id.clone(),
                    trace_id,
                    res.status().into(),
                    Some("Unauthorized Access".to_string()),
                    "POST".to_string(),
                    format!("/api/{}/_values_stream", org_id),
                    query
                        .iter()
                        .map(|(k, v)| format!("{}={}", k, v))
                        .collect::<Vec<_>>()
                        .join("&"),
                    body_bytes.clone(),
                )
                .await;
            }
            return res;
        }
    }

    // the generated SQL embeds the caller's WHERE, so cipher keys it names need the same check
    #[cfg(feature = "enterprise")]
    if let Some(res) = check_cipher_key_permissions(&org_id, &user_id, &req.query.sql).await {
        report_to_audit(
            user_id,
            org_id.clone(),
            trace_id,
            res.status().into(),
            Some("Unauthorized Access to key".to_string()),
            "POST".to_string(),
            format!("/api/{}/_values_stream", org_id),
            query
                .iter()
                .map(|(k, v)| format!("{}={}", k, v))
                .collect::<Vec<_>>()
                .join("&"),
            body_bytes.clone(),
        )
        .await;
        return res;
    }
    #[cfg(feature = "enterprise")]
    if let Some(res) = crate::search::check_query_fn_permissions(
        &org_id,
        &user_id,
        values_req.vrl_fn.as_deref().as_slice(),
    )
    .await
    {
        report_to_audit(
            user_id,
            org_id.clone(),
            trace_id,
            res.status().into(),
            Some("Unauthorized Access".to_string()),
            "POST".to_string(),
            format!("/api/{}/_values_stream", org_id),
            query
                .iter()
                .map(|(k, v)| format!("{}={}", k, v))
                .collect::<Vec<_>>()
                .join("&"),
            body_bytes.clone(),
        )
        .await;
        return res;
    }

    // Create a channel for streaming results
    let (tx, rx) =
        mpsc::channel::<Result<config::meta::search::StreamResponses, infra::errors::Error>>(100);

    let values_event_context = ValuesEventContext {
        field: field_name,
        top_k,
        no_count,
    };

    #[cfg(feature = "enterprise")]
    let audit_ctx = Some(AuditContext {
        method: "POST".to_string(),
        path: format!("/api/{}/streams", org_id),
        query_params: query
            .iter()
            .map(|(k, v)| format!("{}={}", k, v))
            .collect::<Vec<_>>()
            .join("&"),
        body: body_bytes,
    });
    #[cfg(not(feature = "enterprise"))]
    let audit_ctx = None;

    // Pattern extraction is not supported for values endpoint
    let extract_patterns = false;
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
        extract_patterns,
    ));

    // Cancel the running query if the client disconnects before the search
    // produces a terminal event (e.g. the browser tab is closed).
    let mut guard = SearchStreamGuard::new(org_id.clone(), trace_id.clone());

    // Return streaming response
    let stream = tokio_stream::wrappers::ReceiverStream::new(rx).flat_map(move |result| {
        let chunks_iter = match result {
            Ok(v) => {
                if matches!(v, config::meta::search::StreamResponses::Done) {
                    guard.mark_finished();
                }
                v.to_chunks()
            }
            Err(err) => {
                guard.mark_finished();
                log::error!("[HTTP2_STREAM trace_id {trace_id}] Error in values stream: {err}");
                let err_res = match err {
                    infra::errors::Error::ErrorCode(ref code) => {
                        let message = code.get_message();
                        let error_detail = code.get_error_detail();
                        let http_response = map_error_to_http_response(&err, None);

                        config::meta::search::StreamResponses::error(
                            http_response.status().into(),
                            message,
                            Some(error_detail),
                        )
                    }
                    infra::errors::Error::ResourceError(_) => {
                        config::meta::search::StreamResponses::error(
                            err.http_status(),
                            err.to_string(),
                            None,
                        )
                    }
                    _ => config::meta::search::StreamResponses::error(500, err.to_string(), None),
                };
                err_res.to_chunks()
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

// Helper function to get histogram interval from sql query
async fn get_sql(
    query: &config::meta::search::Query,
    org_id: &str,
    stream_type: StreamType,
    search_type: Option<SearchEventType>,
) -> Result<search::sql::Sql, infra::errors::Error> {
    search::sql::Sql::new(&query.clone().try_into()?, org_id, stream_type, search_type).await
}

/// A failed search paired with the error code to suggest fields from: the engine saw only the
/// pruned scan schema, so suggestions use the streams' real fields, as `_search` does.
async fn with_suggestion_source(
    result: Result<StreamResponses, infra::errors::Error>,
    org_id: std::sync::Arc<str>,
    stream_type: StreamType,
    stream_names: std::sync::Arc<Vec<String>>,
) -> Result<StreamResponses, (infra::errors::Error, Option<infra::errors::ErrorCodes>)> {
    let err = match result {
        Ok(v) => return Ok(v),
        Err(err) => err,
    };
    let suggest_from = match &err {
        infra::errors::Error::ErrorCode(code) => {
            let full = infra::errors::Error::ErrorCode(code.clone());
            match enrich_field_error(full, &org_id, stream_type, &stream_names).await {
                infra::errors::Error::ErrorCode(code) => Some(code),
                _ => None,
            }
        }
        _ => None,
    };
    Err((err, suggest_from))
}

/// The permission a stream search needs; Patterns and Insights have their own grants. [pure]
#[cfg(feature = "enterprise")]
fn stream_resource_type(
    search_type: Option<config::meta::search::SearchEventType>,
    extract_patterns: bool,
) -> StreamPermissionResourceType {
    use config::meta::search::SearchEventType::Insights;

    match (extract_patterns, search_type) {
        (true, _) => StreamPermissionResourceType::PatternExtract,
        (false, Some(Insights)) => StreamPermissionResourceType::Insights,
        (false, _) => StreamPermissionResourceType::Search,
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
            (None, false, "search"),
            (Some(UI), false, "search"),
            (Some(Insights), false, "insights"),
            (None, true, "patterns"),
            (Some(UI), true, "patterns"),
            (Some(Insights), true, "patterns"),
        ];
        for (search_type, extract_patterns, expected) in cases {
            let got = match stream_resource_type(search_type, extract_patterns) {
                R::Search => "search",
                R::Insights => "insights",
                R::PatternExtract => "patterns",
            };
            assert_eq!(got, expected, "{search_type:?} patterns={extract_patterns}");
        }
    }
}
