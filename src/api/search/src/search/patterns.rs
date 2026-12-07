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
    extract::Path,
    http::{Method, Uri},
    response::Response,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use {
    o2_enterprise::enterprise::common::config::get_config as get_o2_config,
    openobserve_core::authz::{StreamPermissionResourceType, check_cipher_key_permissions},
    search_service::patterns,
};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::{
    common::utils::http::client_search_type, search::error_utils::map_error_to_http_response,
};

/// Extract patterns from search results
///
/// This endpoint runs a search query and extracts patterns from the results.
/// It internally uses the same search infrastructure as _search but returns
/// only the extracted patterns.
///
/// POST /api/{org_id}/streams/{stream_name}/patterns/extract
#[utoipa::path(
    post,
    path = "/{org_id}/streams/{stream_name}/patterns/extract",
    context_path = "/api",
    tag = "Patterns",
    operation_id = "ExtractPatterns",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    request_body(
        content = config::meta::search::Request,
        description = "Search query (same format as _search endpoint)",
        content_type = "application/json"
    ),
    responses(
        (status = 200, description = "Success", body = serde_json::Value),
        (status = 400, description = "Bad Request"),
        (status = 403, description = "Forbidden - Enterprise feature only or Unauthorized Access"),
        (status = 500, description = "Internal Server Error"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "description": "Extract log patterns", "category": "patterns", "readOnlyHint": true}))
    )
)]
#[axum::debug_handler]
pub async fn extract_patterns(
    Path((org_id, stream_name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    method: Method,
    uri: Uri,
    // `Bytes` honours the router's DefaultBodyLimit; a raw body read does not.
    body: Bytes,
) -> Response {
    let user_id = user_email.user_id;

    #[cfg(feature = "enterprise")]
    {
        let trace_id = config::ider::generate_trace_id();

        log::info!(
            "[PATTERNS trace_id {trace_id}] Pattern extraction requested for {org_id}/{stream_name}"
        );

        // Parse the request body
        let mut req: config::meta::search::Request = match config::utils::json::from_slice(&body) {
            Ok(v) => v,
            Err(e) => {
                log::error!("[PATTERNS trace_id {trace_id}] Failed to parse request body: {e}");
                return MetaHttpResponse::bad_request(format!("Invalid request body: {e}"));
            }
        };
        if let Err(msg) =
            config::utils::time::validate_time_range(req.query.start_time, req.query.end_time)
        {
            return MetaHttpResponse::bad_request(msg);
        }
        if let Some(Err(e)) = req.search_type.map(client_search_type) {
            return MetaHttpResponse::bad_request(e);
        }

        // Extract stream names from SQL query (just like _search_stream does)
        let stream_names = match config::meta::sql::resolve_stream_names(&req.query.sql) {
            Ok(names) => names,
            Err(e) => {
                log::error!(
                    "[PATTERNS trace_id {trace_id}] Failed to resolve stream names from SQL: {e}"
                );
                return MetaHttpResponse::bad_request(format!("Invalid SQL query: {e}"));
            }
        };

        log::info!(
            "[PATTERNS trace_id {trace_id}] Resolved stream names from SQL: {stream_names:?}",
        );

        if let Some(res) = crate::search::check_sql_stream_permissions(
            &req.query.sql,
            &org_id,
            &user_id,
            config::meta::stream::StreamType::Logs,
            StreamPermissionResourceType::PatternExtract,
            &trace_id,
        )
        .await
        {
            log::warn!(
                "[PATTERNS trace_id {trace_id}] Unauthorized access attempt by user {user_id} for streams {stream_names:?}"
            );
            return res;
        }
        if let Some(res) = check_cipher_key_permissions(&org_id, &user_id, &req.query.sql).await {
            return res;
        }
        if let Some(res) = crate::search::check_query_fn_permissions(
            &org_id,
            &user_id,
            req.query.query_fn.as_deref().as_slice(),
        )
        .await
        {
            return res;
        }

        // Bounds the sample the miner clusters; per-pattern sparklines come from their own exact
        // histogram query, so the sample need not be time-uniform.
        req.query.size = patterns::extraction_size(
            req.query.size,
            get_o2_config().log_patterns.max_logs_for_extraction,
            config::get_config().limit.query_default_limit,
        );

        log::info!(
            "[PATTERNS trace_id {trace_id}] Query configuration - size: {}",
            req.query.size,
        );

        // Set search_type if not already set (required by search execution)
        if req.search_type.is_none() {
            req.search_type = Some(config::meta::search::SearchEventType::Other);
        }

        match patterns::extract(&trace_id, &org_id, &user_id, req, &stream_names).await {
            Ok(Some(patterns)) => with_audit_trace(MetaHttpResponse::json(patterns), trace_id),
            Ok(None) => {
                log::warn!("[PATTERNS trace_id {trace_id}] No patterns were extracted");
                let empty = MetaHttpResponse::json(serde_json::json!({
                    "patterns": [],
                    "statistics": {
                        "total_logs_analyzed": 0,
                        "total_patterns_found": 0,
                        "coverage_percentage": 0.0,
                        "extraction_time_ms": 0
                    }
                }));
                with_audit_trace(empty, trace_id)
            }
            Err(e) => {
                log::error!("[PATTERNS trace_id {trace_id}] Error during pattern extraction: {e}");
                // The audit middleware skips failures other than 403, so record this one here.
                let code = e.http_status();
                if code != axum::http::StatusCode::FORBIDDEN.as_u16() {
                    crate::search::multi_streams::report_to_audit(
                        user_id,
                        org_id,
                        trace_id.clone(),
                        code,
                        Some(e.to_string()),
                        method.to_string(),
                        uri.path().to_string(),
                        uri.query().unwrap_or("").to_string(),
                        String::from_utf8_lossy(&body).to_string(),
                    )
                    .await;
                }
                map_error_to_http_response(&e, Some(trace_id))
            }
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        drop(org_id);
        drop(stream_name);
        drop(method);
        drop(uri);
        drop(body);
        drop(user_id);
        MetaHttpResponse::forbidden("Pattern extraction is an enterprise feature")
    }
}

/// Tags a successful extraction with its trace, so its audit record links to the search.
#[cfg(feature = "enterprise")]
fn with_audit_trace(mut response: Response, trace_id: String) -> Response {
    response
        .extensions_mut()
        .insert(crate::common::meta::http::AuditTraceId(trace_id));
    response
}

#[cfg(test)]
mod tests {
    #[test]
    fn test_pattern_extraction_uses_search_request() {
        // This endpoint now accepts config::meta::search::Request
        // which is the same format as the _search endpoint
        let search_req = config::meta::search::Request {
            query: config::meta::search::Query {
                sql: "SELECT * FROM logs WHERE severity='ERROR'".to_string(),
                start_time: 0,
                end_time: chrono::Utc::now().timestamp_micros(),
                size: 1000,
                ..Default::default()
            },
            ..Default::default()
        };

        let json = serde_json::to_string(&search_req).unwrap();
        assert!(json.contains("SELECT"));
    }
}
