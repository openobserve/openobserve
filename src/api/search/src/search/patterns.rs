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
    search_service::{input::CacheMode, patterns},
};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::search::{
    context::{self, SearchCtx},
    error_utils::map_error_to_http_response,
    utils::StreamPermissionResourceType,
};

#[cfg(feature = "enterprise")]
const QUERY_FN_UNSUPPORTED: &str =
    "Patterns do not support VRL functions. Remove the function and try again.";

/// Extract patterns from search results
///
/// This endpoint runs a search query and extracts patterns from the results.
/// It internally uses the same search infrastructure as _search but returns
/// only the extracted patterns. A query with a VRL function (`query_fn`) is refused.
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
        (status = 400, description = "Bad Request, or the query has a VRL function (`query_fn`)"),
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
    #[cfg(feature = "enterprise")]
    {
        let headers = axum::http::HeaderMap::new();
        let span = tracing::Span::none();
        // The URL carries no search options here, so only the body's apply and the type is logs.
        let ctx =
            match SearchCtx::from_request(org_id, user_email, &headers, &span, Default::default())
                .await
            {
                Ok(ctx) => ctx,
                Err(refusal) => return refusal.response,
            };
        let (org_id, user_id, trace_id) = (&ctx.org_id, &ctx.user_id, &ctx.trace_id);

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

        if has_query_fn(&req.query) {
            return MetaHttpResponse::bad_request(QUERY_FN_UNSUPPORTED);
        }
        req.query.query_fn = None;

        let stream_names = match ctx.read_request(&mut req) {
            Ok(names) => names,
            Err(refusal) => return refusal.response,
        };
        let clear_cache = (ctx.cache == CacheMode::Refresh).then_some(stream_names.as_slice());
        if let Err(refusal) = context::authorize(
            &ctx,
            StreamPermissionResourceType::PatternExtract,
            &req.query.sql,
            &[],
            clear_cache,
        )
        .await
        {
            log::warn!(
                "[PATTERNS trace_id {trace_id}] Refused user {user_id} for streams {stream_names:?}: {}",
                refusal.reason
            );
            return refusal.response;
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

        match patterns::extract(trace_id, org_id, user_id, req, &stream_names).await {
            Ok(Some(patterns)) => {
                with_audit_trace(MetaHttpResponse::json(patterns), trace_id.clone())
            }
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
                with_audit_trace(empty, trace_id.clone())
            }
            Err(e) => {
                log::error!("[PATTERNS trace_id {trace_id}] Error during pattern extraction: {e}");
                let response = map_error_to_http_response(&e, Some(trace_id.clone()));
                if audits_own_failure(&response) {
                    audit::report_http(
                        user_id.clone(),
                        org_id.clone(),
                        trace_id.clone(),
                        e.http_status(),
                        Some(e.to_string()),
                        method.to_string(),
                        uri.path().to_string(),
                        config::utils::audit_redact::redact_query(uri.query().unwrap_or("")),
                        String::from_utf8_lossy(&body).to_string(),
                    )
                    .await;
                }
                response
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
        drop(user_email);
        MetaHttpResponse::forbidden("Pattern extraction is an enterprise feature")
    }
}

/// Whether the query has a VRL function; a blank one counts as none, as in a search.
#[cfg(any(feature = "enterprise", test))]
fn has_query_fn(query: &config::meta::search::Query) -> bool {
    query
        .query_fn
        .as_deref()
        .is_some_and(|f| !f.trim().is_empty())
}

/// Tags a successful extraction with its trace, so its audit record links to the search.
#[cfg(feature = "enterprise")]
fn with_audit_trace(mut response: Response, trace_id: String) -> Response {
    response
        .extensions_mut()
        .insert(crate::common::meta::http::AuditTraceId(trace_id));
    response
}

/// The audit middleware records a 403 and an authz outage itself and skips other failures.
#[cfg(any(feature = "enterprise", test))]
fn audits_own_failure(response: &Response) -> bool {
    response.status() != axum::http::StatusCode::FORBIDDEN && !super::is_authz_outage(response)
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

    #[test]
    fn only_a_non_blank_query_fn_counts_as_a_vrl_function() {
        let has = |query_fn: Option<&str>| {
            super::has_query_fn(&config::meta::search::Query {
                query_fn: query_fn.map(str::to_string),
                ..Default::default()
            })
        };
        assert!(!has(None));
        assert!(!has(Some(" ")));
        assert!(has(Some("LmEgPSAx")));
        assert!(has(Some("#ResultArray#\n.")));
    }

    #[test]
    fn only_a_failure_the_audit_middleware_skips_is_audited_by_the_handler() {
        use openobserve_core::authz::unavailable::{UnavailableReason, authz_unavailable_response};

        use crate::common::meta::http::HttpResponse;

        let outage = authz_unavailable_response(UnavailableReason::Timeout.into());
        assert!(!super::audits_own_failure(&outage));
        assert!(!super::audits_own_failure(&HttpResponse::forbidden("no")));
        assert!(super::audits_own_failure(&HttpResponse::internal_error(
            "boom"
        )));
    }
}
