// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

// Only the enterprise handler calls these; OSS builds compile them for their tests.
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
mod alert_streams;
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
mod has_data;

use axum::{
    Json,
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use openobserve_core::{auth::try_check_permissions, authz::unavailable::require_permission};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// One registry row as the service list returns it; display fields are computed per request.
#[derive(Debug, serde::Serialize)]
struct ServiceRow {
    #[serde(flatten)]
    record: infra::table::service_streams::ServiceRecord,
    /// Discovery fell back to the stream's name, so the row names no service.
    named_after_stream: bool,
    #[cfg(feature = "enterprise")]
    #[serde(flatten)]
    display: openobserve_core::service_identity::display_feed::DisplayFields,
}

/// GET /api/{org_id}/service_streams/_analytics
///
/// Get comprehensive dimension analytics including cardinality classification
///
/// Returns:
/// - Cardinality of each dimension
/// - Cardinality class (VeryLow/Low/Medium/High/VeryHigh)
/// - Recommended priority dimensions for correlation
/// - Sample values for each dimension
///
/// This endpoint provides the data needed to understand which dimensions
/// are stable (good for correlation) vs transient (good for filtering only)
#[utoipa::path(
    get,
    path = "/{org_id}/service_streams/_analytics",
    context_path = "/api",
    tag = "Service Streams",
    operation_id = "GetServiceStreamAnalytics",
    params(
        ("org_id" = String, Path, description = "Organization ID")
    ),
    responses(
        (status = 200, description = "Dimension analytics", body = DimensionAnalyticsSummary),
        (status = 401, description = "Unauthorized - Authentication required"),
        (status = 403, description = "Forbidden - Enterprise feature"),
        (status = 500, description = "Internal server error")
    ),
    security(
        ("Authorization" = [])
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Service Streams", "operation": "list"}))
    )
)]
pub async fn get_dimension_analytics(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>, // Require authentication
) -> Response {
    // Note: No stream-specific permissions needed - this is org-level analytics

    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            try_check_permissions(
                &org_id,
                &org_id,
                &user_email.user_id,
                "service_streams",
                "GET",
                None,
                true,
                false,
                false,
            )
            .await,
            "Unauthorized Access",
        ) {
            return res;
        }
        let semantic_groups = db::system_settings::get_semantic_field_groups(&org_id).await;
        match o2_enterprise::enterprise::service_streams::storage::ServiceStorage::calculate_dimension_analytics(&org_id, semantic_groups)
            .await
        {
            Ok(mut analytics) => {
                openobserve_core::service_identity::display_feed::ensure(&org_id).await;
                analytics.value_display = Some(service_value_display(&org_id, &analytics).await);
                MetaHttpResponse::json(analytics)
            }
            Err(e) => MetaHttpResponse::internal_error(
                format!("Failed to calculate dimension analytics: {e}")
            ),
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        MetaHttpResponse::forbidden("Service Discovery is an enterprise-only feature")
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/service_streams",
    context_path = "/api",
    tag = "Service Streams",
    operation_id = "ListServiceStreams",
    params(
        ("org_id" = String, Path, description = "Organization ID")
    ),
    responses(
        (status = 200, description = "List of discovered services. When RBAC is enforced, a non-admin caller gets only the services with a stream they can read, each listing only those streams"),
        (status = 401, description = "Unauthorized"),
        (status = 403, description = "Forbidden - Enterprise feature, or no service_streams permission"),
        (status = 500, description = "Internal server error")
    ),
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Service Streams", "operation": "list"}))
    )
)]
#[tracing::instrument(name = "service_streams.list", skip_all)]
pub async fn list_services(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    let _ = &user_email;
    #[cfg(feature = "enterprise")]
    {
        use tracing::Instrument;

        if let Err(res) = require_permission(
            try_check_permissions(
                &org_id,
                &org_id,
                &user_email.user_id,
                "service_streams",
                "GET",
                None,
                true,
                false,
                false,
            )
            .await,
            "Unauthorized Access",
        ) {
            return res;
        }
        let load = tracing::info_span!("db.load");
        let records = match infra::table::service_streams::list(&org_id)
            .instrument(load.clone())
            .await
        {
            Ok(r) => r.into_iter().filter_map(without_o2_streams).collect(),
            Err(e) => {
                return MetaHttpResponse::internal_error(format!("Failed to list services: {e}"));
            }
        };
        let identity_config = db::system_settings::get_service_identity_config(&org_id)
            .instrument(load)
            .await;
        let records = if identity_config.service_optional {
            o2_enterprise::enterprise::service_streams::storage::merge_by_disambiguation(records)
        } else {
            records
        };
        // after the merge, which needs every record's streams to spot a stream-name fallback
        let checker = openobserve_core::authz::active_checker();
        let records = match openobserve_core::authz::readable_service_records(
            checker.as_ref(),
            openobserve_core::authz::list::SITE_SERVICE_STREAMS,
            &user_email.user_id,
            &org_id,
            records,
        )
        .instrument(tracing::info_span!("authz.filter"))
        .await
        {
            Ok(records) => records,
            Err(e) => return openobserve_core::authz::list::authz_unavailable_response(e),
        };
        openobserve_core::service_identity::display_feed::ensure(&org_id).await;
        // The ids ingest names a service from, set `distinguish_by` included.
        let tracked = &identity_config.naming_alias_ids();
        let _enrich = tracing::info_span!("enrich").entered();
        let rows: Vec<ServiceRow> = records
            .into_iter()
            .map(|record| {
                let dimensions: std::collections::HashMap<String, String> = record
                    .all_dimensions
                    .as_object()
                    .map(|m| {
                        m.iter()
                            .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                            .collect()
                    })
                    .unwrap_or_default();
                ServiceRow {
                    named_after_stream:
                        o2_enterprise::enterprise::service_streams::processor::named_after_its_stream(
                            &dimensions,
                            tracked,
                        ),
                    display: openobserve_core::service_identity::display_feed::display_of(
                        &org_id,
                        &record.service_name,
                        &record.disambiguation,
                        &record.all_dimensions,
                    ),
                    record,
                }
            })
            .collect();
        MetaHttpResponse::json(rows)
    }
    #[cfg(not(feature = "enterprise"))]
    match infra::table::service_streams::list(&org_id).await {
        // Without discovery's identity config there is no stream-name fallback to detect.
        Ok(records) => MetaHttpResponse::json(
            records
                .into_iter()
                .filter_map(without_o2_streams)
                .map(|record| ServiceRow {
                    record,
                    named_after_stream: false,
                })
                .collect::<Vec<_>>(),
        ),
        Err(e) => MetaHttpResponse::internal_error(format!("Failed to list services: {e}")),
    }
}

/// POST /api/{org_id}/service_streams/_correlate
///
/// Find related telemetry streams for a given log/trace/metric event
///
/// Request body:
/// {
///   "source_stream": "default",
///   "source_type": "logs",
///   "available_dimensions": {
///     "k8s-cluster": "prod",
///     "k8s-namespace": "app",
///     "k8s-deployment": "api",
///     "k8s-pod": "api-xyz",
///     "host": "node-123"
///   }
/// }
///
/// Response includes:
/// - The matched service
/// - Which dimensions were used for matching (minimal set)
/// - Which dimensions are available for additional filtering
/// - The related streams (logs/traces/metrics/profiles) the caller can read, with their dimension
///   requirements; with RBAC enforced, a non-admin caller may get empty lists for a matched service
#[utoipa::path(
    post,
    path = "/{org_id}/service_streams/_correlate",
    context_path = "/api",
    tag = "Service Streams",
    operation_id = "CorrelateServiceStreams",
    params(
        ("org_id" = String, Path, description = "Organization ID")
    ),
    request_body(
        content = CorrelationRequest,
        description = "Correlation request parameters"
    ),
    responses(
        (status = 200, description = "Correlation results", body = CorrelationResponse),
        (status = 400, description = "Bad request"),
        (status = 401, description = "Unauthorized - Authentication required"),
        (status = 403, description = "Forbidden - Enterprise feature, or no service_streams permission"),
        (status = 404, description = "No matching service found"),
        (status = 500, description = "Internal server error")
    ),
    security(
        ("Authorization" = [])
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Service Streams", "operation": "create"}))
    )
)]
pub async fn correlate_streams(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>, // Require authentication
    #[cfg(feature = "enterprise")] Json(mut req): Json<CorrelationRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            try_check_permissions(
                &org_id,
                &org_id,
                &user_email.user_id,
                "service_streams",
                "GET",
                None,
                true,
                false,
                false,
            )
            .await,
            "Unauthorized Access",
        ) {
            return res;
        }
        let cap = o2_enterprise::enterprise::common::config::get_config()
            .service_streams
            .max_streams_per_type;
        has_data::keep_first_check_streams(&mut req, cap);
        let identity_config = db::system_settings::get_service_identity_config(&org_id).await;
        log::debug!(
            "[correlation] Loaded service_identity config for org {}: sets={}, tracked_alias_ids={:?}",
            org_id,
            identity_config.sets.len(),
            identity_config.tracked_alias_ids
        );
        let semantic_groups = db::system_settings::get_semantic_field_groups(&org_id).await;
        let alert_entries = match req.incident_id.as_deref() {
            Some(id) => {
                let user = &user_email.user_id;
                match alert_streams::incident_entries(&org_id, user, id, &semantic_groups).await {
                    Ok(entries) => entries,
                    Err(refused) => return refused,
                }
            }
            None => Vec::new(),
        };

        // Enhanced debug logging for correlation troubleshooting
        log::debug!(
            "[correlation] org_id={}, available_dimensions={:?}, source_stream={}, source_type={}",
            org_id,
            req.available_dimensions,
            req.source_stream,
            req.source_type
        );
        log::debug!(
            "[correlation] identity_config: sets_count={}, tracked_alias_ids={:?}",
            identity_config.sets.len(),
            identity_config.tracked_alias_ids
        );
        log::debug!(
            "[correlation] semantic_groups_count={}",
            semantic_groups.len()
        );

        match correlate_record(
            &org_id,
            &user_email.user_id,
            &req,
            &identity_config,
            &semantic_groups,
        )
        .await
        .map(|found| alert_streams::with_alert_streams(found, alert_entries))
        {
            Ok(Some((mut response, places))) => {
                log::debug!(
                    "[correlation] success: found match for org_id={}, source_stream={}",
                    org_id,
                    req.source_stream
                );
                // F27: echo the request's source stream/type so the FE never has to
                // guess which resolved stream (and field aliases) the source maps to.
                response.source_stream = Some(req.source_stream.clone());
                response.source_type = Some(req.source_type.clone());
                let checker = openobserve_core::authz::active_checker();
                let (org, user) = (org_id.as_str(), user_email.user_id.as_str());
                let readable = move |streams: config::meta::service_streams::RelatedStreams| async move {
                    openobserve_core::authz::readable_related_streams(
                        checker.as_ref(),
                        openobserve_core::authz::list::SITE_SERVICE_STREAMS_CORRELATE,
                        user,
                        org,
                        streams,
                    )
                    .await
                };
                let probe = has_data::LiveProbe {
                    org_id: org,
                    user_id: user,
                };
                if let Err(e) = has_data::filter_then_annotate(
                    &req,
                    &mut response,
                    &places,
                    readable,
                    &probe,
                    config::utils::time::now_micros(),
                    has_data::BUDGET,
                )
                .await
                {
                    return openobserve_core::authz::list::authz_unavailable_response(e);
                }
                // all_streams is a flattened copy, so it would still list the dropped streams
                response.build_all_streams();
                MetaHttpResponse::json(response)
            }
            Ok(None) => {
                log::debug!(
                    "[correlation] no_match: no service found for org_id={}, source_stream={}, available_dimensions={:?}",
                    org_id,
                    req.source_stream,
                    req.available_dimensions
                );
                // No service found - this is a successful API call with no results
                // Return 200 with null to indicate "no match" (not an error)
                (StatusCode::OK, Json(serde_json::json!(null))).into_response()
            }
            Err(e) => {
                if let Some(err) = openobserve_core::authz::unavailable::list_unavailable(&e) {
                    return openobserve_core::authz::list::authz_unavailable_response(err);
                }
                log::error!(
                    "[correlation] error: failed correlation for org_id={}, source_stream={}, error={}",
                    org_id,
                    req.source_stream,
                    e
                );
                MetaHttpResponse::internal_error(format!("Failed to correlate streams: {e}"))
            }
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        (
            StatusCode::FORBIDDEN,
            Json(MetaHttpResponse::error(
                StatusCode::FORBIDDEN,
                "Service Discovery is an enterprise-only feature",
            )),
        )
            .into_response()
    }
}

#[derive(Debug, serde::Deserialize, serde::Serialize, utoipa::ToSchema)]
pub struct CorrelationRequest {
    /// Source stream name
    pub source_stream: String,
    /// Source stream type (logs/traces/metrics)
    pub source_type: String,
    /// Available dimensions from the source event
    pub available_dimensions: std::collections::HashMap<String, String>,
    /// Name the record's own service from all its dimensions, not the first match
    #[serde(default)]
    pub resolve_from_source: bool,
    /// Every semantic dimension of the record, untracked ones included; names its own service
    #[serde(default)]
    pub source_dimensions: Option<std::collections::HashMap<String, String>>,
    /// Correlation window start in microseconds; spans are read over the last hour without it
    #[serde(default)]
    pub start_time: Option<i64>,
    /// Correlation window end in microseconds
    #[serde(default)]
    pub end_time: Option<i64>,
    /// Answer `has_data` per returned metric stream over the window, or the last hour without one
    #[serde(default)]
    pub check_data: bool,
    /// With `check_data`, only these metric streams are checked; every one when absent
    #[serde(default)]
    pub check_streams: Option<Vec<String>>,
    /// The incident whose alerts' streams the answer lists first, each scoped like its alert
    #[serde(default)]
    pub incident_id: Option<String>,
}

#[cfg(feature = "enterprise")]
impl CorrelationRequest {
    /// An older client sends only `available_dimensions`, so those stand in for the record.
    fn record_dims(&self) -> &std::collections::HashMap<String, String> {
        self.source_dimensions
            .as_ref()
            .unwrap_or(&self.available_dimensions)
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/service_streams/config/identity",
    context_path = "/api",
    tag = "Service Streams",
    operation_id = "GetServiceIdentityConfig",
    params(("org_id" = String, Path, description = "Organization ID")),
    responses(
        (status = 200, description = "Current identity config"),
        (status = 401, description = "Unauthorized"),
        (status = 500, description = "Internal server error")
    ),
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Service Streams", "operation": "list"}))
    )
)]
pub async fn get_identity_config(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        try_check_permissions(
            &org_id,
            &org_id,
            &user_email.user_id,
            "service_streams",
            "GET",
            None,
            true,
            false,
            false,
        )
        .await,
        "Unauthorized Access",
    ) {
        return res;
    }

    #[cfg(not(feature = "enterprise"))]
    let _ = &user_email;

    let cfg = db::system_settings::get_service_identity_config(&org_id).await;
    MetaHttpResponse::json(cfg)
}

#[utoipa::path(
    put,
    path = "/{org_id}/service_streams/config/identity",
    context_path = "/api",
    tag = "Service Streams",
    operation_id = "SaveServiceIdentityConfig",
    params(("org_id" = String, Path, description = "Organization ID")),
    request_body(content = serde_json::Value, description = "ServiceIdentityConfig JSON"),
    responses(
        (status = 200, description = "Config saved"),
        (status = 400, description = "Invalid config"),
        (status = 401, description = "Unauthorized"),
        (status = 500, description = "Internal server error")
    ),
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Service Streams", "operation": "update"}))
    )
)]
pub async fn save_identity_config(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<config::meta::correlation::ServiceIdentityConfig>,
) -> Response {
    use config::meta::system_settings::{SettingScope, SystemSetting};

    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        try_check_permissions(
            &org_id,
            &org_id,
            &user_email.user_id,
            "service_streams",
            "PUT",
            None,
            true,
            false,
            false,
        )
        .await,
        "Unauthorized Access",
    ) {
        return res;
    }

    if let Err(e) = body.validate() {
        return MetaHttpResponse::bad_request(e);
    }

    // Validate that all tracked_alias_ids exist in canonical groups (defaults + custom DB groups)
    #[cfg(feature = "enterprise")]
    {
        use std::collections::HashSet;
        // Defaults from bundled JSON
        let mut known_ids: HashSet<String> =
            o2_enterprise::enterprise::common::semantic_config::load_defaults_from_file()
                .into_iter()
                .map(|g| g.id)
                .collect();
        // User-defined semantic groups stored in system_settings
        known_ids.extend(
            db::system_settings::get_semantic_field_groups(&org_id)
                .await
                .into_iter()
                .map(|g| g.id),
        );
        let unknown: Vec<&str> = body
            .tracked_alias_ids
            .iter()
            .filter(|id| !known_ids.contains(*id))
            .map(String::as_str)
            .collect();
        if !unknown.is_empty() {
            return MetaHttpResponse::bad_request(format!(
                "Unknown alias group IDs: {}",
                unknown.join(", ")
            ));
        }
        // F26: a typo in distinguish_by creates a set with permanent zero coverage —
        // discovery never extracts the unknown id, so its rows can never match.
        for set in &body.sets {
            let unknown: Vec<&str> = set
                .distinguish_by
                .iter()
                .filter(|id| !known_ids.contains(*id))
                .map(String::as_str)
                .collect();
            if !unknown.is_empty() {
                return MetaHttpResponse::bad_request(format!(
                    "set '{}': unknown distinguish_by group IDs: {}",
                    set.id,
                    unknown.join(", ")
                ));
            }
        }
    }

    // Captured before the write so we can find sets that disappeared or changed shape (F10).
    #[cfg(feature = "enterprise")]
    let old_config = db::system_settings::get_service_identity_config(&org_id).await;

    let value = match serde_json::to_value(&body) {
        Ok(v) => v,
        Err(e) => return MetaHttpResponse::internal_error(format!("Serialization error: {e}")),
    };

    let setting = SystemSetting {
        id: None,
        scope: SettingScope::Org,
        org_id: Some(org_id.clone()),
        user_id: None,
        setting_key: "service_identity".to_string(),
        setting_category: Some("service_streams".to_string()),
        setting_value: value,
        description: None,
        created_at: 0,
        updated_at: 0,
        created_by: None,
        updated_by: Some(user_email.user_id),
    };

    match db::system_settings::set_service_identity_config(&setting).await {
        Ok(_) => {
            #[cfg(feature = "enterprise")]
            {
                // F10: rows filed under removed/changed sets would otherwise match every
                // request for their service (anchor rule) until the 24h stale job fires.
                for set_id in config::meta::correlation::obsolete_set_ids(&old_config, &body) {
                    if let Err(e) =
                        infra::table::service_streams::delete_by_set_id(&org_id, &set_id).await
                    {
                        log::warn!(
                            "[ServiceStreams] save_identity_config: failed to delete rows for obsolete set '{set_id}' in org '{org_id}': {e}"
                        );
                    }
                }
                o2_enterprise::enterprise::service_streams::cache::clear_org_cache(&org_id).await;
                if let Err(e) =
                    infra::coordinator::service_streams::emit_reload_event(&org_id).await
                {
                    log::warn!(
                        "[ServiceStreams] save_identity_config: failed to emit reload event for org '{org_id}': {e}"
                    );
                }
            }
            MetaHttpResponse::json(serde_json::json!({"message": "saved"}))
        }
        Err(e) => MetaHttpResponse::internal_error(format!("Failed to save config: {e}")),
    }
}

/// DELETE /api/{org_id}/service_streams/_reset
///
/// Reset (delete) all discovered services for an organization.
///
/// Services will be automatically re-discovered as new telemetry data arrives.
/// This is useful after changing service identity configuration to force
/// a clean re-discovery with the updated settings.
#[utoipa::path(
    delete,
    path = "/{org_id}/service_streams/_reset",
    context_path = "/api",
    tag = "Service Streams",
    operation_id = "ResetServiceStreams",
    summary = "Reset service stream discovery",
    params(
        ("org_id" = String, Path, description = "Organization ID")
    ),
    responses(
        (status = 200, description = "Services reset successfully", content_type = "application/json", body = Object),
        (status = 401, description = "Unauthorized - Authentication required"),
        (status = 403, description = "Forbidden - Enterprise feature"),
        (status = 500, description = "Internal server error")
    ),
    security(
        ("Authorization" = [])
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Service Streams", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn reset_services(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(res) = require_permission(
            try_check_permissions(
                &org_id,
                &org_id,
                &user_email.user_id,
                "service_streams",
                "DELETE",
                None,
                true,
                false,
                false,
            )
            .await,
            "Unauthorized Access",
        ) {
            return res;
        }
        // Go through the enterprise storage layer so the local cache is cleared and the
        // reset is replicated to the super-cluster.
        match o2_enterprise::enterprise::service_streams::storage::ServiceStorage::delete_all(
            &org_id,
        )
        .await
        {
            Ok(deleted_count) => {
                // Org-scope reload: other nodes wholesale-replace their org cache from
                // the now-empty DB. Without this the pre-reset rows are served forever
                // (the cache has no TTL) (F6).
                if let Err(e) =
                    infra::coordinator::service_streams::emit_reload_event(&org_id).await
                {
                    log::warn!(
                        "[ServiceStreams] _reset: failed to emit reload event for org '{org_id}': {e}"
                    );
                }
                MetaHttpResponse::json(serde_json::json!({
                    "deleted_count": deleted_count,
                    "message": format!("Successfully deleted {} discovered service(s) for org '{}'", deleted_count, org_id),
                    "note": "Services will be automatically re-discovered as new telemetry data arrives. This typically begins within minutes of the next data ingestion."
                }))
            }
            Err(e) => MetaHttpResponse::internal_error(format!("Failed to reset services: {e}")),
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        MetaHttpResponse::forbidden("Service Discovery is an enterprise-only feature")
    }
}

// Re-export shared types from config for API documentation (utoipa)
// These types are the same for both enterprise and non-enterprise builds
pub use config::meta::service_streams::{
    CardinalityClass, CorrelationResponse, DimensionAnalytics, DimensionAnalyticsSummary,
    RelatedStreams, ServiceStreams, StreamInfo, StreamSummary,
};

/// Each `service` dimension value (the key) mapped to its display name.
#[cfg(feature = "enterprise")]
async fn service_value_display(
    org_id: &str,
    analytics: &config::meta::service_streams::DimensionAnalyticsSummary,
) -> std::collections::HashMap<String, String> {
    let mut values = std::collections::BTreeSet::new();
    for dimension in analytics
        .dimensions
        .iter()
        .filter(|d| d.dimension_name == "service")
    {
        values.extend(dimension.value_counts.keys().cloned());
        values.extend(dimension.value_children.keys().cloned());
        values.extend(
            dimension
                .sample_values
                .values()
                .flat_map(|by_stream| by_stream.values().flatten().cloned()),
        );
    }
    openobserve_core::service_identity::display_feed::labels(org_id, values)
        .await
        .into_iter()
        .collect()
}

/// Older rows may still list O2's own streams; a row listing nothing else is no service.
fn without_o2_streams(
    mut record: infra::table::service_streams::ServiceRecord,
) -> Option<infra::table::service_streams::ServiceRecord> {
    use config::meta::stream::StreamType;
    let mut kept = record.profiles_streams.as_array().map_or(0, Vec::len);
    let mut dropped = 0;
    for (stream_type, streams) in [
        (StreamType::Logs, &mut record.logs_streams),
        (StreamType::Traces, &mut record.traces_streams),
        (StreamType::Metrics, &mut record.metrics_streams),
    ] {
        if let Some(names) = streams.as_array_mut() {
            let before = names.len();
            names.retain(|name| {
                name.as_str()
                    .is_none_or(|name| infra::schema::is_service_source_stream(stream_type, name))
            });
            dropped += before - names.len();
            kept += names.len();
        }
    }
    (kept > 0 || dropped == 0).then_some(record)
}

/// `correlate` once, from the record's own dimensions when the caller asks for it.
#[cfg(feature = "enterprise")]
async fn correlate_record(
    org_id: &str,
    user_id: &str,
    req: &CorrelationRequest,
    identity_config: &config::meta::correlation::ServiceIdentityConfig,
    semantic_groups: &[config::meta::correlation::FieldAlias],
) -> anyhow::Result<
    Option<(
        config::meta::service_streams::CorrelationResponse,
        Vec<has_data::PlaceStreams>,
    )>,
> {
    use config::meta::service_streams::CorrelationResponse;
    use o2_enterprise::enterprise::service_streams::{
        ServicePlace,
        storage::{correlate_location, match_location},
    };
    use openobserve_core::service_identity::signals::record_services::{
        Reader, Spans, correlate_with_places, window,
    };
    let streams_of = |(response, places): (CorrelationResponse, Vec<ServicePlace>)| {
        let places = places.into_iter().map(|p| (p.location, p.streams));
        (response, places.collect::<Vec<has_data::PlaceStreams>>())
    };
    let dims = &req.available_dimensions;
    if !req.resolve_from_source {
        let Some(found) =
            match_location(org_id, dims, identity_config, semantic_groups, None).await?
        else {
            return Ok(None);
        };
        let answer = correlate_location(org_id, &found, identity_config, semantic_groups, None);
        return Ok(answer.await.map(streams_of));
    }
    let now = config::utils::time::now_micros();
    let answer = correlate_with_places(
        org_id,
        Reader::User(user_id),
        dims,
        req.record_dims(),
        Spans::Window(window(req.start_time, req.end_time, now)),
        identity_config,
        semantic_groups,
    )
    .await?;
    Ok(answer.map(streams_of))
}

#[cfg(test)]
pub(crate) mod tests {
    use std::collections::HashMap;

    use config::meta::{
        service_streams::{
            CardinalityClass, CorrelationResponse, DimensionAnalytics, RelatedStreams,
            ServiceStreams, StreamInfo, StreamSummary,
        },
        stream::StreamType,
    };

    use super::{CorrelationRequest, ServiceRow};

    #[cfg(feature = "enterprise")]
    // Shadow tests share the core slot even when each test uses a separate checker.
    pub(crate) static SHADOW_TESTS: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

    #[cfg(feature = "enterprise")]
    pub(crate) fn shadow_list_counts(site: &str, stream_type: StreamType) -> (u64, u64) {
        use config::metrics::authz::{
            AUTHZ_LIST_SHADOW_COMPARED_TOTAL, AUTHZ_LIST_SHADOW_MISMATCH_TOTAL,
        };

        let compared = AUTHZ_LIST_SHADOW_COMPARED_TOTAL.with_label_values(&[site, "list"]);
        let mismatch = AUTHZ_LIST_SHADOW_MISMATCH_TOTAL.with_label_values(&[
            site,
            stream_type.as_str(),
            "new_allows_more",
        ]);
        (compared.get(), mismatch.get())
    }

    #[cfg(feature = "enterprise")]
    pub(crate) async fn assert_authz_unavailable(response: axum::response::Response) {
        assert_eq!(
            response.status(),
            axum::http::StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(response.headers()["retry-after"], "3");
        assert_eq!(response.headers()["x-o2-authz"], "unavailable");
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
            serde_json::json!({
                "code": 503,
                "error_code": "authz_unavailable",
                "message": "Permission service unavailable, try again",
            })
        );
    }

    // -----------------------------------------------------------------------
    // Group A: CorrelationRequest serialization / deserialization
    // -----------------------------------------------------------------------

    #[test]
    fn test_correlation_request_deserialization() {
        let json = r#"{
            "source_stream": "default",
            "source_type": "logs",
            "available_dimensions": {
                "k8s-cluster": "prod",
                "k8s-namespace": "app"
            }
        }"#;
        let req: CorrelationRequest = serde_json::from_str(json).unwrap();
        assert_eq!(req.source_stream, "default");
        assert_eq!(req.source_type, "logs");
        assert!(!req.resolve_from_source, "an old client keeps today's pick");
        assert!(!req.check_data, "an old client runs no existence queries");
        assert_eq!(req.available_dimensions.len(), 2);
        assert_eq!(req.available_dimensions.get("k8s-cluster").unwrap(), "prod");
        assert_eq!(
            req.available_dimensions.get("k8s-namespace").unwrap(),
            "app"
        );
    }

    #[test]
    fn test_correlation_request_serialization_roundtrip() {
        let mut dims = HashMap::new();
        dims.insert("host".to_string(), "node-1".to_string());

        let req = CorrelationRequest {
            source_stream: "my_stream".to_string(),
            source_type: "traces".to_string(),
            available_dimensions: dims,
            resolve_from_source: true,
            source_dimensions: None,
            start_time: None,
            end_time: None,
            check_data: false,
            check_streams: None,
            incident_id: None,
        };

        let json = serde_json::to_string(&req).unwrap();
        let deserialized: CorrelationRequest = serde_json::from_str(&json).unwrap();

        assert_eq!(deserialized.source_stream, "my_stream");
        assert_eq!(deserialized.source_type, "traces");
        assert!(deserialized.resolve_from_source);
        assert_eq!(
            deserialized.available_dimensions.get("host").unwrap(),
            "node-1"
        );
    }

    #[test]
    fn test_correlation_request_empty_dimensions() {
        let json = r#"{
            "source_stream": "default",
            "source_type": "metrics",
            "available_dimensions": {}
        }"#;
        let req: CorrelationRequest = serde_json::from_str(json).unwrap();
        assert_eq!(req.source_stream, "default");
        assert_eq!(req.source_type, "metrics");
        assert!(req.available_dimensions.is_empty());
    }

    #[test]
    fn test_correlation_request_missing_required_field() {
        let json = r#"{
            "source_stream": "default",
            "available_dimensions": {}
        }"#;
        let result = serde_json::from_str::<CorrelationRequest>(json);
        assert!(result.is_err());
    }

    // -----------------------------------------------------------------------
    // Group B: CardinalityClass — boundary values and methods
    // -----------------------------------------------------------------------

    #[test]
    fn test_cardinality_class_boundary_values() {
        assert_eq!(
            CardinalityClass::from_cardinality(0),
            CardinalityClass::VeryLow
        );
        assert_eq!(
            CardinalityClass::from_cardinality(10),
            CardinalityClass::VeryLow
        );
        assert_eq!(
            CardinalityClass::from_cardinality(11),
            CardinalityClass::Low
        );
        assert_eq!(
            CardinalityClass::from_cardinality(100),
            CardinalityClass::Low
        );
        assert_eq!(
            CardinalityClass::from_cardinality(101),
            CardinalityClass::Medium
        );
        assert_eq!(
            CardinalityClass::from_cardinality(1000),
            CardinalityClass::Medium
        );
        assert_eq!(
            CardinalityClass::from_cardinality(1001),
            CardinalityClass::High
        );
        assert_eq!(
            CardinalityClass::from_cardinality(10000),
            CardinalityClass::High
        );
        assert_eq!(
            CardinalityClass::from_cardinality(10001),
            CardinalityClass::VeryHigh
        );
    }

    // -----------------------------------------------------------------------
    // Group C: DimensionAnalytics
    // -----------------------------------------------------------------------

    #[test]
    fn test_dimension_analytics_new() {
        let analytics = DimensionAnalytics::new("k8s-cluster".to_string());
        assert_eq!(analytics.dimension_name, "k8s-cluster");
        assert_eq!(analytics.cardinality, 0);
        assert_eq!(analytics.cardinality_class, CardinalityClass::VeryLow);
        assert_eq!(analytics.service_count, 0);
        assert!(analytics.sample_values.is_empty());
        assert!(analytics.first_seen > 0);
        assert!(analytics.last_updated > 0);
    }

    #[test]
    fn test_dimension_analytics_update() {
        let mut analytics = DimensionAnalytics::new("environment".to_string());
        let mut samples = HashMap::new();
        let mut logs_streams = HashMap::new();
        logs_streams.insert(
            "default".to_string(),
            vec!["prod".to_string(), "staging".to_string(), "dev".to_string()],
        );
        samples.insert("logs".to_string(), logs_streams);
        analytics.update(3, 10, samples.clone(), HashMap::new(), HashMap::new());

        assert_eq!(analytics.cardinality, 3);
        assert_eq!(analytics.cardinality_class, CardinalityClass::VeryLow);
        assert_eq!(analytics.service_count, 10);
        assert_eq!(analytics.sample_values, samples);
    }

    #[test]
    fn test_dimension_analytics_update_truncates_sample_values() {
        let mut analytics = DimensionAnalytics::new("host".to_string());
        let mut samples = HashMap::new();
        let mut logs_streams = HashMap::new();
        let values: Vec<String> = (0..20).map(|i| format!("host-{i}")).collect();
        logs_streams.insert("default".to_string(), values);
        samples.insert("logs".to_string(), logs_streams);
        analytics.update(20, 5, samples, HashMap::new(), HashMap::new());

        // Should be truncated to 10 per stream
        let truncated = &analytics.sample_values["logs"]["default"];
        assert_eq!(truncated.len(), 10);
        assert_eq!(truncated[0], "host-0");
        assert_eq!(truncated[9], "host-9");
    }

    #[test]
    fn test_dimension_analytics_is_suitable_for_correlation() {
        let mut analytics = DimensionAnalytics::new("cluster".to_string());
        analytics.update(5, 10, HashMap::new(), HashMap::new(), HashMap::new());
        assert!(analytics.is_suitable_for_correlation());

        analytics.update(5000, 10, HashMap::new(), HashMap::new(), HashMap::new());
        assert!(!analytics.is_suitable_for_correlation());
    }

    // -----------------------------------------------------------------------
    // Group D: Response format / structure tests
    // -----------------------------------------------------------------------

    #[test]
    fn test_correlation_response_json_structure() {
        let response = CorrelationResponse::new(
            "api-server".to_string(),
            {
                let mut m = HashMap::new();
                m.insert("k8s-cluster".to_string(), "prod".to_string());
                m
            },
            {
                let mut m = HashMap::new();
                m.insert("host".to_string(), "node-1".to_string());
                m
            },
            RelatedStreams {
                logs: vec![StreamInfo::with_type(
                    "app_logs".to_string(),
                    StreamType::Logs,
                )],
                traces: vec![],
                metrics: vec![StreamInfo::with_type(
                    "app_metrics".to_string(),
                    StreamType::Metrics,
                )],
                profiles: vec![],
            },
        );

        let json = serde_json::to_value(&response).unwrap();

        assert_eq!(json["service_name"], "api-server");
        assert_eq!(json["matched_dimensions"]["k8s-cluster"], "prod");
        assert_eq!(json["additional_dimensions"]["host"], "node-1");
        assert!(json["related_streams"]["logs"].is_array());
        assert!(json["related_streams"]["traces"].is_array());
        assert!(json["related_streams"]["metrics"].is_array());
        assert_eq!(json["related_streams"]["logs"].as_array().unwrap().len(), 1);
        assert_eq!(
            json["related_streams"]["traces"].as_array().unwrap().len(),
            0
        );
        assert_eq!(
            json["related_streams"]["metrics"].as_array().unwrap().len(),
            1
        );
        assert_eq!(json["all_streams"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn test_correlation_response_empty_streams() {
        let response = CorrelationResponse::new(
            "orphan-service".to_string(),
            HashMap::new(),
            HashMap::new(),
            RelatedStreams {
                logs: vec![],
                traces: vec![],
                metrics: vec![],
                profiles: vec![],
            },
        );

        assert!(response.all_streams.is_empty());

        let json = serde_json::to_value(&response).unwrap();
        assert!(json.get("all_streams").is_none());
    }

    #[test]
    fn test_stream_summary_full_correlation() {
        let summary = StreamSummary {
            logs_count: 2,
            traces_count: 1,
            metrics_count: 3,
            has_full_correlation: true,
        };

        let json = serde_json::to_value(&summary).unwrap();
        assert_eq!(json["has_full_correlation"], true);
    }

    #[test]
    fn test_service_streams_empty_fields_skipped_in_json() {
        let streams = ServiceStreams {
            logs: vec!["app_logs".to_string()],
            traces: vec![],
            metrics: vec![],
            profiles: vec![],
        };

        let json = serde_json::to_value(&streams).unwrap();
        assert!(json.get("logs").is_some());
        assert!(json.get("traces").is_none());
        assert!(json.get("metrics").is_none());
        assert!(json.get("profiles").is_none());
    }

    #[test]
    fn test_stream_info_new_defaults_to_logs() {
        let stream = StreamInfo::new("my_stream".to_string());
        assert_eq!(stream.stream_type, StreamType::Logs);
        assert!(stream.filters.is_empty());
    }

    #[test]
    fn test_stream_info_with_filters() {
        let mut filters = HashMap::new();
        filters.insert("env".to_string(), "prod".to_string());
        filters.insert("region".to_string(), "us-east-1".to_string());

        let stream = StreamInfo::with_filters("app".to_string(), filters.clone());
        assert_eq!(stream.stream_name, "app");
        assert_eq!(stream.stream_type, StreamType::Logs);
        assert_eq!(stream.filters, filters);
    }

    #[test]
    fn test_stream_info_json_omits_empty_filters() {
        let stream = StreamInfo::with_type("app".to_string(), StreamType::Logs);
        let json = serde_json::to_value(&stream).unwrap();
        assert!(json.get("filters").is_none());
    }

    #[test]
    fn test_stream_info_json_includes_nonempty_filters() {
        let mut filters = HashMap::new();
        filters.insert("ns".to_string(), "default".to_string());
        let stream =
            StreamInfo::with_type_and_filters("app".to_string(), StreamType::Traces, filters);
        let json = serde_json::to_value(&stream).unwrap();

        assert!(json.get("filters").is_some());
        assert_eq!(json["filters"]["ns"], "default");
    }

    // -----------------------------------------------------------------------
    // Group E: FieldAlias additional coverage
    // -----------------------------------------------------------------------

    #[test]
    fn test_field_alias_with_group() {
        use config::meta::correlation::FieldAlias;

        let group = FieldAlias::with_group(
            "k8s-pod",
            "K8s Pod",
            "Kubernetes",
            &["pod", "pod_name", "k8s.pod.name"],
        );
        assert_eq!(group.id, "k8s-pod");
        assert_eq!(group.display, "K8s Pod");
        assert_eq!(group.group, Some("Kubernetes".to_string()));
        assert_eq!(group.fields.len(), 3);
    }

    #[test]
    fn test_field_alias_new() {
        use config::meta::correlation::FieldAlias;

        let group = FieldAlias::new("environment", "Environment", &["env", "environment"]);
        assert_eq!(group.id, "environment");
        assert_eq!(group.display, "Environment");
        assert!(group.group.is_none());
        assert_eq!(group.fields.len(), 2);
    }

    #[test]
    fn test_field_alias_validate_id_edge_cases() {
        use config::meta::correlation::FieldAlias;

        assert!(FieldAlias::validate_id("a"));
        assert!(FieldAlias::validate_id("1"));
        assert!(FieldAlias::validate_id("k8s-cluster-01"));
        assert!(FieldAlias::validate_id("123"));
        assert!(!FieldAlias::validate_id("K8S"));
        assert!(!FieldAlias::validate_id("k8s_cluster"));
        assert!(!FieldAlias::validate_id("k8s cluster"));
        assert!(!FieldAlias::validate_id("k8s.cluster"));
    }

    #[test]
    fn test_cardinality_class_serde_roundtrip() {
        for class in [
            CardinalityClass::VeryLow,
            CardinalityClass::Low,
            CardinalityClass::Medium,
            CardinalityClass::High,
            CardinalityClass::VeryHigh,
        ] {
            let json = serde_json::to_string(&class).unwrap();
            let deserialized: CardinalityClass = serde_json::from_str(&json).unwrap();
            assert_eq!(class, deserialized);
        }
    }

    /// The picker reads the flag beside the row's own fields, not nested under it.
    #[test]
    fn test_a_service_row_carries_named_after_stream_beside_its_fields() {
        let record = infra::table::service_streams::ServiceRecord {
            id: "s1".into(),
            org_id: "default".into(),
            service_name: "slo_slices".into(),
            set_id: "default".into(),
            disambiguation: serde_json::json!({}),
            all_dimensions: serde_json::json!({}),
            logs_streams: serde_json::json!(["slo_slices"]),
            traces_streams: serde_json::json!([]),
            metrics_streams: serde_json::json!([]),
            profiles_streams: serde_json::json!([]),
            field_name_mapping: None,
            last_seen: 0,
        };
        let row = serde_json::to_value(ServiceRow {
            record,
            named_after_stream: true,
            #[cfg(feature = "enterprise")]
            display: Default::default(),
        })
        .unwrap();
        assert_eq!(row["service_name"], "slo_slices");
        assert_eq!(row["named_after_stream"], true);
    }

    #[test]
    fn listed_services_drop_streams_o2_writes_or_derives() {
        let record =
            |logs: serde_json::Value, traces: serde_json::Value, metrics: serde_json::Value| {
                infra::table::service_streams::ServiceRecord {
                    id: "id".into(),
                    org_id: "org".into(),
                    service_name: "svc".into(),
                    set_id: "k8s".into(),
                    disambiguation: serde_json::json!({}),
                    all_dimensions: serde_json::json!({}),
                    logs_streams: logs,
                    traces_streams: traces,
                    metrics_streams: metrics,
                    profiles_streams: serde_json::json!([]),
                    field_name_mapping: None,
                    last_seen: 1,
                }
            };
        let none = serde_json::json!([]);
        assert!(
            super::without_o2_streams(record(
                none.clone(),
                none.clone(),
                serde_json::json!(["traces_service_graph_request_total"])
            ))
            .is_none()
        );
        assert!(
            super::without_o2_streams(record(
                serde_json::json!(["triggers"]),
                none.clone(),
                none.clone()
            ))
            .is_none()
        );
        let mixed = super::without_o2_streams(record(
            serde_json::json!(["shop_logs", "triggers"]),
            serde_json::json!(["default", "_evaluator"]),
            none.clone(),
        ))
        .unwrap();
        assert_eq!(mixed.logs_streams, serde_json::json!(["shop_logs"]));
        assert_eq!(mixed.traces_streams, serde_json::json!(["default"]));
        assert!(super::without_o2_streams(record(none.clone(), none.clone(), none)).is_some());
    }
}
