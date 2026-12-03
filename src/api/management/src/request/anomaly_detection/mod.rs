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

use std::collections::HashMap;

use axum::{
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::triggers::TriggerModule;
use openobserve_api_common::extractors::Headers;
pub use openobserve_core::anomaly_detection::{
    CreateAnomalyConfigRequest, UpdateAnomalyConfigRequest,
};
#[cfg(feature = "enterprise")]
use openobserve_core::auth::check_folder_write_permissions;
#[cfg(feature = "enterprise")]
use openobserve_core::background_access::{
    anomaly_sources, anomaly_update_sources, guard_loaded, guard_write, rbac_enforced,
    runnable_anomaly_sources,
};
use openobserve_core::{
    anomaly_detection::explore_state::{self, ExploreResponse},
    auth::UserEmail,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    request::alerts::{AlertVisibility, permitted_alert_visibility, visible_alert},
    service::anomaly_detection as anomaly_service,
};

/// Query of the explore endpoint; a point link sends one bucket as start and end with pad 0.
#[derive(Debug, Default, Serialize, Deserialize, ToSchema)]
pub struct ExploreQuery {
    pub start: Option<i64>,
    pub end: Option<i64>,
    pub pad: Option<u8>,
    pub model_version: Option<i64>,
}

/// Anomaly detection can be turned off at runtime via O2_ANOMALY_DETECTION_DISABLED.
/// When off, every endpoint in this module returns 403. Returns the short-circuit
/// response to bail with, or `None` when the feature is live.
pub(crate) fn disabled_response() -> Option<Response> {
    if o2_enterprise::enterprise::common::config::get_config()
        .anomaly_detection
        .disabled
    {
        Some(
            MetaHttpResponse::error(
                StatusCode::FORBIDDEN.as_u16(),
                "Anomaly detection is disabled".to_string(),
            )
            .into_response(),
        )
    } else {
        None
    }
}

/// List all anomaly detection configurations for an organization
#[utoipa::path(
    get,
    path = "/{org_id}/anomaly_detection",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "ListAnomalyConfigs",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<AnomalyConfigResponse>),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "List anomaly detection configs", "category": "anomaly_detection"})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "list"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id))]
pub async fn list_configs(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    let visibility = match permitted_alert_visibility(&org_id, &user_email.user_id).await {
        Ok(visibility) => visibility,
        Err(e) => return e.into(),
    };
    match anomaly_service::list_configs(&org_id, None, None).await {
        Ok(configs) => {
            let mut configs = visible_configs(&visibility, configs);
            add_active_downtimes(&org_id, &mut configs).await;
            MetaHttpResponse::json(configs)
        }
        Err(e) => {
            tracing::error!("Failed to list anomaly configs: {}", e);
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// Sets `active_downtime` on each config an active downtime's Anomaly detections target matches.
#[cfg(feature = "enterprise")]
async fn add_active_downtimes(org_id: &str, configs: &mut [serde_json::Value]) {
    if !o2_enterprise::enterprise::common::config::get_config()
        .downtimes
        .enabled
        || db::downtimes::list_cached(org_id).is_empty()
    {
        return;
    }
    let semantic_groups = db::system_settings::get_semantic_field_groups(org_id).await;
    let now = config::utils::time::now_micros();
    for value in configs.iter_mut() {
        let Some(obj) = value.as_object_mut() else {
            continue;
        };
        let text = |key: &str| obj.get(key).and_then(|v| v.as_str()).map(str::to_string);
        let (Some(anomaly_id), Some(folder_id)) = (text("anomaly_id"), text("folder_id")) else {
            continue;
        };
        let tags: Vec<String> = obj
            .get("tags")
            .and_then(|t| serde_json::from_value(t.clone()).ok())
            .unwrap_or_default();
        let query_mode = text("query_mode").unwrap_or_default();
        let dims = o2_enterprise::enterprise::downtimes::scope::anomaly_dimensions(
            openobserve_core::alerts::downtimes::anomaly_sql(
                &query_mode,
                text("custom_sql").as_deref(),
            ),
            openobserve_core::alerts::downtimes::anomaly_filters(&query_mode, obj.get("filters")),
            &tags,
            &semantic_groups,
        );
        if let Some(downtime) = openobserve_core::alerts::downtimes::active_for_anomaly(
            org_id,
            &anomaly_id,
            &folder_id,
            &dims,
            now,
        ) && let Ok(active) = serde_json::to_value(downtime)
        {
            obj.insert("active_downtime".to_string(), active);
        }
    }
}

#[cfg(not(feature = "enterprise"))]
async fn add_active_downtimes(_org_id: &str, _configs: &mut [serde_json::Value]) {}

/// Get a specific anomaly detection configuration
#[utoipa::path(
    get,
    path = "/{org_id}/anomaly_detection/{config_id}",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "GetAnomalyConfig",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("config_id" = String, Path, description = "Anomaly config identifier"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AnomalyConfigResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not Found", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "Get an anomaly detection config by ID", "category": "anomaly_detection"})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "get"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id, anomaly_id = %anomaly_id))]
pub async fn get_config(Path((org_id, anomaly_id)): Path<(String, String)>) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    match anomaly_service::get_config(&org_id, &anomaly_id).await {
        Ok(Some(config)) => MetaHttpResponse::json(config),
        Ok(None) => MetaHttpResponse::error(
            StatusCode::NOT_FOUND.as_u16(),
            format!("Anomaly config not found: {}", anomaly_id),
        )
        .into_response(),
        Err(e) => {
            tracing::error!("Failed to get anomaly config: {}", e);
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// State, readings and the explore link of a detector, for its page and its alerts
#[utoipa::path(
    get,
    path = "/{org_id}/anomaly_detection/{config_id}/explore",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "GetAnomalyExplore",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("config_id" = String, Path, description = "Anomaly config identifier"),
        ("start" = Option<i64>, Query, description = "Window start in microseconds; send with end"),
        ("end" = Option<i64>, Query, description = "Window end in microseconds; send with start"),
        ("pad" = Option<u8>, Query, description = "0 opens the window with no lead-in buckets"),
        ("model_version" = Option<i64>, Query, description = "Model the caller's data was loaded with"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ExploreResponse),
        (status = 400, description = "Bad Request", content_type = "application/json", body = MetaHttpResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not Found", content_type = "application/json", body = MetaHttpResponse),
        (status = 409, description = "Model version changed", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        // Built for the detector page and alert links; agents get no explore data in Phase 1
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "get"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id, anomaly_id = %anomaly_id))]
pub async fn get_explore(
    Path((org_id, anomaly_id)): Path<(String, String)>,
    Query(query): Query<ExploreQuery>,
) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    let requested = match requested_window(&query) {
        Ok(requested) => requested,
        Err(msg) => {
            return MetaHttpResponse::error(StatusCode::BAD_REQUEST.as_u16(), msg).into_response();
        }
    };
    let db = infra::db::get_orm_client_rw().await;
    let detector =
        match infra::table::anomaly_detection::config::get_by_id(db, &org_id, &anomaly_id).await {
            Ok(Some(detector)) => detector,
            Ok(None) => {
                return MetaHttpResponse::error(
                    StatusCode::NOT_FOUND.as_u16(),
                    format!("Anomaly config not found: {anomaly_id}"),
                )
                .into_response();
            }
            Err(e) => return explore_error(e),
        };
    let model_version =
        explore_state::served_model_version(detector.is_trained, detector.current_model_version);
    if explore_state::is_stale_model(query.model_version, model_version) {
        return MetaHttpResponse::error(
            StatusCode::CONFLICT.as_u16(),
            format!("Anomaly model changed: current model_version is {model_version}"),
        )
        .into_response();
    }
    match explore_response(&org_id, &detector, model_version, requested, query.pad).await {
        Ok(resp) => MetaHttpResponse::json(resp),
        Err(e) => explore_error(e),
    }
}

fn explore_error(e: impl std::fmt::Display) -> Response {
    tracing::error!("Failed to build the anomaly explore response: {e}");
    MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
        .into_response()
}

/// Both bounds or neither, in order. [pure]
fn requested_window(query: &ExploreQuery) -> Result<Option<(i64, i64)>, String> {
    match (query.start, query.end) {
        (None, None) => Ok(None),
        (Some(start), Some(end)) if start < end => Ok(Some((start, end))),
        (Some(_), Some(_)) => Err("start must be before end".to_string()),
        _ => Err("start and end must be sent together".to_string()),
    }
}

/// The lead-in of an explore link: none for `pad=0`, else the 3 buckets of `explore_target`.
fn explore_target(
    detector: &infra::table::entity::anomaly_detection_config::Model,
    start_us: i64,
    pad: Option<u8>,
) -> Option<o2_enterprise::enterprise::anomaly_detection::types::ExploreTarget> {
    use o2_enterprise::enterprise::anomaly_detection::query_builder;
    if pad == Some(0) {
        query_builder::explore_target_with_lead(detector, start_us, 0)
    } else {
        query_builder::explore_target(detector, start_us)
    }
}

async fn explore_response(
    org_id: &str,
    detector: &infra::table::entity::anomaly_detection_config::Model,
    model_version: i64,
    requested: Option<(i64, i64)>,
    pad: Option<u8>,
) -> anyhow::Result<ExploreResponse> {
    let anomaly_id = detector.anomaly_id.as_str();
    let bucket_us = o2_enterprise::enterprise::anomaly_detection::absence::interval_to_micros(
        &detector.histogram_interval,
    )
    .unwrap_or(0);
    let now_us = config::utils::time::now_micros();
    let range = explore_state::read_range(now_us);
    let buckets = if detector.is_trained {
        explore_state::read_buckets(org_id, anomaly_id, model_version, range, bucket_us).await?
    } else {
        vec![]
    };
    let last_detection_run =
        db::scheduler::get(org_id, TriggerModule::AnomalyDetection, anomaly_id)
            .await
            .ok()
            .and_then(|trigger| trigger.start_time);
    // The trigger also fires while untrained, so only a moved cursor or a point counts as a run.
    let has_run = detector.last_processed_timestamp.is_some() || !buckets.is_empty();
    let mut decision =
        explore_state::decide(&buckets, bucket_us, range.0, has_run, detector.is_trained);
    let freshness = explore_state::freshness(
        is_peer_cluster().await,
        last_detection_run,
        detector.last_processed_timestamp,
        bucket_us,
        now_us.saturating_sub(eval_delay_us()),
    );
    let (start_us, end_us) =
        explore_state::served_link_window(&mut decision, &freshness, requested, bucket_us, now_us);
    let target = explore_target(
        detector,
        start_us,
        if requested.is_some() { pad } else { None },
    );
    let measure = target
        .as_ref()
        .map(anomaly_service::anomaly_measure)
        .unwrap_or_default();
    let point = match requested {
        Some(_) if detector.is_trained => {
            explore_state::requested_bucket(
                org_id,
                anomaly_id,
                model_version,
                &buckets,
                start_us,
                bucket_us,
            )
            .await
            .unwrap_or_else(|e| {
                // The link still opens; only its readings are missing.
                log::warn!("[anomaly_detection {anomaly_id}] point read failed: {e}");
                None
            })
        }
        _ => None,
    };
    let snapshot = match (requested, &decision.window, &decision.summary) {
        (Some(_), ..) => Some(explore_state::bucket_snapshot(
            point.as_ref(),
            start_us,
            end_us,
            &measure,
        )),
        (None, Some(window), Some(summary)) => Some(explore_state::summary_snapshot(
            window,
            summary,
            &measure,
            decision.state == explore_state::ExploreState::Ongoing,
        )),
        _ => None,
    };
    let link = target
        .as_ref()
        .map(|t| {
            anomaly_service::anomaly_explore_link(
                org_id,
                anomaly_id,
                &detector.stream_type,
                t,
                end_us,
                snapshot.as_ref(),
            )
        })
        .unwrap_or_default();

    Ok(ExploreResponse {
        target: if link.target.is_empty() {
            explore_state::link_target(&detector.stream_type).to_string()
        } else {
            link.target
        },
        url: link.url,
        label: link.label,
        filter_applied: link.filter_applied,
        name: detector.name.clone(),
        measure,
        stream: target
            .as_ref()
            .map(|t| t.stream.clone())
            .unwrap_or_else(|| detector.stream_name.clone()),
        filter: target.as_ref().and_then(|t| t.filter.clone()),
        state: decision.state,
        state_source: "buckets".to_string(),
        summary: decision.summary,
        model_version,
        last_detection_run: freshness.last_detection_run,
        cursor_us: freshness.cursor_us,
        no_new_data_since_us: freshness.no_new_data_since_us,
        window: decision.window,
        explore_start_us: target.as_ref().map_or(start_us, |t| t.start_us),
    })
}

/// A run judges only up to now minus this delay, so its cursor trails the wall clock by it.
fn eval_delay_us() -> i64 {
    o2_enterprise::enterprise::anomaly_detection::detector::eval_delay_us_from_secs(
        o2_enterprise::enterprise::common::config::get_config()
            .anomaly_detection
            .eval_delay_secs,
    )
}

/// Only the job cluster runs the scheduler, so other members of a super cluster hide run state.
async fn is_peer_cluster() -> bool {
    let super_cluster = o2_enterprise::enterprise::common::config::get_config()
        .super_cluster
        .enabled;
    if !super_cluster {
        return false;
    }
    let job_cluster = o2_enterprise::enterprise::super_cluster::kv::scheduler::get_job_cluster()
        .await
        .ok();
    explore_state::is_peer_cluster(true, job_cluster.as_deref(), &config::get_cluster_name())
}

#[cfg(feature = "enterprise")]
async fn guard_stored(org_id: &str, anomaly_id: &str, user_id: &str) -> Option<Response> {
    guard_loaded(
        org_id,
        user_id,
        runnable_anomaly_sources(org_id, anomaly_id),
    )
    .await
    .err()
}

/// Refuses a manual run up front when the person lacks strict use of a destination's secrets.
/// An anomaly run's sends check again.
pub(crate) async fn run_now_secret_refusal(
    org_id: &str,
    anomaly_id: &str,
    user_id: &str,
) -> Option<Response> {
    // The detached run claims from the primary, so a replica could check an older set.
    let db = infra::db::get_orm_client_rw().await;
    let config = match infra::table::anomaly_detection::config::get_by_id(db, org_id, anomaly_id)
        .await
    {
        Ok(Some(config)) => config,
        Ok(None) => return None,
        Err(e) => {
            tracing::error!("Failed to load anomaly config for the send check: {}", e);
            return Some(
                MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                    .into_response(),
            );
        }
    };
    // An unreadable set must refuse, not check nothing: a later reader may parse it differently.
    let names: Vec<String> = match config.alert_destinations.map(serde_json::from_value) {
        None => Vec::new(),
        Some(Ok(names)) => names,
        Some(Err(e)) => {
            tracing::error!("Unreadable anomaly destinations for the send check: {}", e);
            return Some(
                MetaHttpResponse::error(
                    StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                    "The anomaly config's destinations could not be read.",
                )
                .into_response(),
            );
        }
    };
    openobserve_core::alerts::destinations::authorize_human_sends(org_id, user_id, &names)
        .await
        .err()
        .map(|refusal| openobserve_core::http::secret_refusal_response(&refusal))
}

/// The create's own checks answer first, so a bad body is never reported as a refused read.
#[cfg(feature = "enterprise")]
async fn guard_create(
    org_id: &str,
    user_id: &str,
    req: &CreateAnomalyConfigRequest,
) -> Result<(), Response> {
    if !rbac_enforced().await {
        return Ok(());
    }
    anomaly_service::check_create_config(org_id, req)
        .await
        .map_err(create_error)?;
    let sources = anomaly_sources(
        org_id,
        &req.stream_type,
        &req.stream_name,
        req.custom_sql.as_deref(),
    );
    guard_write(org_id, user_id, &sources).await
}

/// The update's own checks answer first, so a bad body is never reported as a refused read.
#[cfg(feature = "enterprise")]
async fn guard_update(
    org_id: &str,
    anomaly_id: &str,
    user_id: &str,
    req: &UpdateAnomalyConfigRequest,
) -> Result<(), Response> {
    if !rbac_enforced().await {
        return Ok(());
    }
    anomaly_service::check_update_config(org_id, anomaly_id, req)
        .await
        .map_err(update_error)?;
    let sources = anomaly_update_sources(org_id, anomaly_id, req.custom_sql.as_deref());
    guard_loaded(org_id, user_id, sources).await
}

fn create_error(e: anyhow::Error) -> Response {
    tracing::error!("Failed to create anomaly config: {}", e);
    let status = if e.to_string().contains("validation error") {
        StatusCode::BAD_REQUEST
    } else {
        StatusCode::INTERNAL_SERVER_ERROR
    };
    MetaHttpResponse::error(status.as_u16(), e.to_string()).into_response()
}

fn update_error(e: anyhow::Error) -> Response {
    // Before "not found": the rejected payload is caller-controlled and can contain it.
    if e.to_string().contains("validation error") {
        return MetaHttpResponse::error(StatusCode::BAD_REQUEST.as_u16(), e.to_string())
            .into_response();
    }
    if e.to_string().contains("not found") {
        return MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), e.to_string())
            .into_response();
    }
    tracing::error!("Failed to update anomaly config: {}", e);
    MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
        .into_response()
}

/// The configs of `configs` the caller may list, as the v2 alert list filters them. [pure]
fn visible_configs(
    visibility: &AlertVisibility,
    configs: Vec<serde_json::Value>,
) -> Vec<serde_json::Value> {
    configs
        .into_iter()
        .filter(|config| {
            let text = |key: &str| config.get(key).and_then(|v| v.as_str()).unwrap_or_default();
            visible_alert(
                visibility,
                text("anomaly_id"),
                text("folder_id"),
                text("name"),
            )
        })
        .collect()
}

/// The folder a create writes into: the body's, else the `?folder=` the route gate checked. [pure]
fn create_folder(body: Option<String>, query: Option<&String>) -> Option<String> {
    body.filter(|folder| !folder.is_empty())
        .or_else(|| query.filter(|folder| !folder.is_empty()).cloned())
}

/// Falls back to `fallback` when `owner` is absent or empty.
fn resolve_owner(owner: Option<String>, fallback: &str) -> Option<String> {
    if owner.as_deref().unwrap_or("").is_empty() {
        Some(fallback.to_string())
    } else {
        owner
    }
}

/// Create a new anomaly detection configuration
#[utoipa::path(
    post,
    path = "/{org_id}/anomaly_detection",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "CreateAnomalyConfig",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("folder" = Option<String>, Query, description = "Folder to create the config in when the body names none"),
    ),
    responses(
        (status = 200, description = "Created", content_type = "application/json", body = AnomalyConfigResponse),
        (status = 400, description = "Bad Request", content_type = "application/json", body = MetaHttpResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    request_body(
        content = CreateAnomalyConfigRequest,
        description = "Anomaly detection configuration",
        content_type = "application/json",
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "Create an anomaly detection config", "category": "anomaly_detection"})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "create"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id))]
pub async fn create_config(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    Json(mut req): Json<CreateAnomalyConfigRequest>,
) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    req.owner = resolve_owner(req.owner, &user_email.user_id);
    req.folder_id = create_folder(req.folder_id, query.get("folder"));
    // The route gate resolves `?folder=`; this body folder is what actually gets written.
    #[cfg(feature = "enterprise")]
    if let Some(folder) = req.folder_id.as_deref().filter(|f| !f.is_empty())
        && !check_folder_write_permissions(&org_id, &user_email.user_id, "alert_folders", folder)
            .await
    {
        return MetaHttpResponse::forbidden("Unauthorized Access");
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) = guard_create(&org_id, &user_email.user_id, &req).await {
        return resp;
    }
    match anomaly_service::create_config(&org_id, req).await {
        Ok(config) => MetaHttpResponse::json(config),
        Err(e) => create_error(e),
    }
}

/// Update an existing anomaly detection configuration
#[utoipa::path(
    put,
    path = "/{org_id}/anomaly_detection/{config_id}",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "UpdateAnomalyConfig",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("config_id" = String, Path, description = "Anomaly config identifier"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AnomalyConfigResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not Found", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Bad Request", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    request_body(
        content = UpdateAnomalyConfigRequest,
        description = "Updated configuration",
        content_type = "application/json",
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "Update an anomaly detection config", "category": "anomaly_detection"})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "update"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id, anomaly_id = %anomaly_id))]
pub async fn update_config(
    Path((org_id, anomaly_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(mut req): Json<UpdateAnomalyConfigRequest>,
) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    // only a named owner moves ownership; an omitted or empty one keeps the stored owner
    req.owner = req.owner.filter(|owner| !owner.is_empty());
    // An update carrying a folder_id is also a move, so the destination needs its own check.
    #[cfg(feature = "enterprise")]
    if let Some(folder) = req.folder_id.as_deref().filter(|f| !f.is_empty())
        && !check_folder_write_permissions(&org_id, &user_email.user_id, "alert_folders", folder)
            .await
    {
        return MetaHttpResponse::forbidden("Unauthorized Access");
    }
    #[cfg(feature = "enterprise")]
    if let Err(resp) = guard_update(&org_id, &anomaly_id, &user_email.user_id, &req).await {
        return resp;
    }
    match anomaly_service::update_config(&org_id, &anomaly_id, req).await {
        Ok(config) => MetaHttpResponse::json(config),
        Err(e) => update_error(e),
    }
}

/// Delete an anomaly detection configuration
#[utoipa::path(
    delete,
    path = "/{org_id}/anomaly_detection/{config_id}",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "DeleteAnomalyConfig",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("config_id" = String, Path, description = "Anomaly config identifier"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = DeleteResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not Found", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "Delete an anomaly detection config by ID", "category": "anomaly_detection", "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "delete"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id, anomaly_id = %anomaly_id))]
pub async fn delete_config(Path((org_id, anomaly_id)): Path<(String, String)>) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    match anomaly_service::delete_config(&org_id, &anomaly_id).await {
        Ok(_) => MetaHttpResponse::message(
            StatusCode::OK.as_u16(),
            "Anomaly config deleted successfully".to_string(),
        )
        .into_response(),
        Err(e) if e.to_string().contains("not found") => {
            MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), e.to_string()).into_response()
        }
        Err(e) => {
            tracing::error!("Failed to delete anomaly config: {}", e);
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// Trigger manual training for a configuration
#[utoipa::path(
    post,
    path = "/{org_id}/anomaly_detection/{config_id}/train",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "TrainAnomalyModel",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("config_id" = String, Path, description = "Anomaly config identifier"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not Found", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "Start training the model for an anomaly detection config", "category": "anomaly_detection"})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "create"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id, anomaly_id = %anomaly_id))]
pub async fn train_model(
    Path((org_id, anomaly_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    if let Some(resp) = guard_stored(&org_id, &anomaly_id, &user_email.user_id).await {
        return resp;
    }
    match anomaly_service::train_model(&org_id, &anomaly_id).await {
        Ok(result) => MetaHttpResponse::json(result),
        Err(e) if e.to_string().contains("not found") => {
            MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), e.to_string()).into_response()
        }
        Err(e) => {
            tracing::error!("Failed to train model: {}", e);
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// Cancel an in-progress training run
#[utoipa::path(
    delete,
    path = "/{org_id}/anomaly_detection/{config_id}/train",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "CancelAnomalyTraining",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("config_id" = String, Path, description = "Anomaly config identifier"),
    ),
    responses(
        (status = 200, description = "Training cancelled"),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not Found", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "Cancel in-progress training for an anomaly detection config", "category": "anomaly_detection", "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "delete"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id, anomaly_id = %anomaly_id))]
pub async fn cancel_training(Path((org_id, anomaly_id)): Path<(String, String)>) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    match anomaly_service::cancel_training(&org_id, &anomaly_id).await {
        Ok(()) => MetaHttpResponse::ok("Training cancelled"),
        Err(e) if e.to_string().contains("not found") => {
            MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), e.to_string()).into_response()
        }
        Err(e) => {
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// Trigger manual detection for a configuration
#[utoipa::path(
    post,
    path = "/{org_id}/anomaly_detection/{config_id}/detect",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "DetectAnomalies",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("config_id" = String, Path, description = "Anomaly config identifier"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not Found", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-mcp" = json!({"description": "Run anomaly detection now for a config", "category": "anomaly_detection"})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "create"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id, anomaly_id = %anomaly_id))]
pub async fn detect_anomalies(
    Path((org_id, anomaly_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    #[cfg(feature = "enterprise")]
    if let Some(resp) = guard_stored(&org_id, &anomaly_id, &user_email.user_id).await {
        return resp;
    }
    if let Some(resp) = run_now_secret_refusal(&org_id, &anomaly_id, &user_email.user_id).await {
        return resp;
    }
    match anomaly_service::detect_anomalies(&org_id, &anomaly_id, &user_email.user_id).await {
        Ok(result) => MetaHttpResponse::json(result),
        Err(e) if e.to_string().contains("not found") || e.to_string().contains("disabled") => {
            MetaHttpResponse::error(StatusCode::NOT_FOUND.as_u16(), e.to_string()).into_response()
        }
        Err(e) => {
            tracing::error!("Failed to detect anomalies: {}", e);
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// Get detection history for a configuration
#[utoipa::path(
    get,
    path = "/{org_id}/anomaly_detection/{config_id}/history",
    context_path = "/api",
    tag = "Anomaly Detection",
    operation_id = "GetDetectionHistory",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("config_id" = String, Path, description = "Anomaly config identifier"),
        ("limit" = Option<i64>, Query, description = "Maximum number of results"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<DetectionHistoryItem>),
        (status = 403, description = "Forbidden", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        // The core getter is still a stub returning [], so an agent would report no history
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Anomaly Detection", "operation": "list"}))
    )
)]
#[tracing::instrument(skip_all, fields(org_id = %org_id, anomaly_id = %anomaly_id))]
pub async fn get_detection_history(
    Path((org_id, anomaly_id)): Path<(String, String)>,
    Query(query): Query<HistoryQuery>,
) -> Response {
    if let Some(resp) = disabled_response() {
        return resp;
    }
    let limit = query.limit.unwrap_or(100);

    match anomaly_service::get_detection_history(&org_id, &anomaly_id, limit).await {
        Ok(history) => MetaHttpResponse::json(history),
        Err(e) => {
            tracing::error!("Failed to get detection history: {}", e);
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

// Request/Response types

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct FilterRequest {
    pub field: String,
    pub operator: String,
    pub value: String,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct HistoryQuery {
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct AnomalyConfigResponse {
    // The config row is returned flat, with every column as a top-level key
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct DetectionHistoryItem {
    pub timestamp: i64,
    pub anomalies_detected: usize,
    pub points_scored: usize,
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct DeleteResponse {
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::{ExploreQuery, create_folder, requested_window, resolve_owner, visible_configs};

    #[test]
    fn test_list_keeps_only_the_configs_the_caller_may_list() {
        let config = |id: &str, folder: &str| serde_json::json!({"anomaly_id": id, "folder_id": folder, "name": format!("n-{id}")});
        let all = || vec![config("a1", "A"), config("b1", "B")];
        let grants =
            |objects: &[&str]| Some((false, objects.iter().map(|o| o.to_string()).collect()));
        let cases = [
            (None, vec!["a1", "b1"]),
            (Some((true, Default::default())), vec!["a1", "b1"]),
            (grants(&["afolder:A"]), vec!["a1"]),
            (grants(&["alert:b1"]), vec!["b1"]),
            (grants(&["afolder:default"]), vec![]),
        ];
        for (visibility, expected) in cases {
            let ids: Vec<String> = visible_configs(&visibility, all())
                .iter()
                .map(|c| c["anomaly_id"].as_str().unwrap().to_string())
                .collect();
            assert_eq!(ids, expected, "{visibility:?}");
        }
    }

    #[test]
    fn test_create_writes_the_body_folder_else_the_gated_query_folder() {
        let s = |v: &str| Some(v.to_string());
        let cases = [
            (s("body"), s("query"), s("body")),
            (None, s("query"), s("query")),
            (s(""), s("query"), s("query")),
            (None, s(""), None),
            (None, None, None),
        ];
        for (body, query, expected) in cases {
            assert_eq!(
                create_folder(body.clone(), query.as_ref()),
                expected,
                "{body:?} {query:?}"
            );
        }
    }

    #[test]
    fn test_owner_fallback_when_absent() {
        let result = resolve_owner(None, "fallback@example.com");
        assert_eq!(result, Some("fallback@example.com".to_string()));
    }

    #[test]
    fn test_owner_fallback_when_empty_string() {
        let result = resolve_owner(Some("".to_string()), "fallback@example.com");
        assert_eq!(result, Some("fallback@example.com".to_string()));
    }

    #[test]
    fn test_owner_preserved_when_set() {
        let result = resolve_owner(
            Some("custom@example.com".to_string()),
            "fallback@example.com",
        );
        assert_eq!(result, Some("custom@example.com".to_string()));
    }

    mod stream_access {
        use axum::{Json, body::to_bytes, extract::Path, http::StatusCode, response::Response};
        use openobserve_api_common::extractors::Headers;
        use openobserve_core::{auth::UserEmail, authz::fake_checker};
        use sea_orm::{ActiveModelTrait, ConnectionTrait, IntoActiveModel, Schema};
        use serde_json::json;

        use super::super::*;

        fn denied_user() -> Headers<UserEmail> {
            Headers(UserEmail {
                user_id: format!("{}@example.com", config::ider::ksuid()),
            })
        }

        async fn status_and_message(resp: Response) -> (StatusCode, String) {
            let status = resp.status();
            let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
            (
                status,
                body["message"].as_str().unwrap_or_default().to_string(),
            )
        }

        async fn stored_config(org: &str, id: &str, enabled: bool) {
            stored_config_sending_to(org, id, enabled, &[]).await;
        }

        async fn stored_config_sending_to(org: &str, id: &str, enabled: bool, sends: &[&str]) {
            stored_config_with(org, id, enabled, json!(sends)).await;
        }

        async fn stored_config_with(
            org: &str,
            id: &str,
            enabled: bool,
            destinations: serde_json::Value,
        ) {
            use infra::table::entity::anomaly_detection_config::{Entity, Model};

            let db = infra::db::get_orm_client_rw().await;
            let backend = db.get_database_backend();
            let create = Schema::new(backend)
                .create_table_from_entity(Entity)
                .if_not_exists()
                .take();
            db.execute(backend.build(&create)).await.unwrap();
            let model: Model = serde_json::from_value(json!({
                "anomaly_id": id, "org_id": org, "stream_name": "secret",
                "stream_type": "logs", "enabled": enabled, "name": "a1",
                "query_mode": "filters", "filters": [], "detection_function": "count(*)",
                "histogram_interval": "5m", "schedule_interval": "1h",
                "detection_window_seconds": 3600, "training_window_days": 7,
                "retrain_interval_days": 7, "threshold": 97, "seasonality": "none",
                "is_trained": false, "current_model_version": 0, "rcf_num_trees": 50,
                "rcf_tree_size": 256, "rcf_shingle_size": 8, "alert_enabled": false,
                "folder_id": "f1", "status": 0, "retries": 0, "last_updated": 0,
                "created_at": 1000, "updated_at": 1000, "alert_destinations": destinations
            }))
            .unwrap();
            model.into_active_model().insert(db).await.unwrap();
        }

        #[tokio::test]
        async fn an_invalid_create_from_a_denied_user_gets_the_validation_400() {
            fake_checker();
            let req: CreateAnomalyConfigRequest = serde_json::from_value(json!({
                "name": "a1", "stream_name": "secret", "stream_type": "logs",
                "query_mode": "bogus", "detection_function": "count(*)",
                "histogram_interval": "5m", "schedule_interval": "1h",
                "detection_window_seconds": 3600
            }))
            .unwrap();
            let resp = create_config(
                Path("ad_org1".to_string()),
                Query(Default::default()),
                denied_user(),
                Json(req),
            )
            .await;
            let (status, message) = status_and_message(resp).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(message.contains("validation error"), "{message}");
        }

        #[tokio::test]
        async fn an_invalid_update_from_a_denied_user_gets_the_validation_400() {
            fake_checker();
            let id = config::ider::ksuid();
            stored_config("ad_org1", &id, true).await;
            let req = UpdateAnomalyConfigRequest {
                histogram_interval: Some("0m".to_string()),
                ..Default::default()
            };
            let resp =
                update_config(Path(("ad_org1".to_string(), id)), denied_user(), Json(req)).await;
            let (status, message) = status_and_message(resp).await;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            assert!(message.contains("validation error"), "{message}");
        }

        /// Stores an enabled config whose one destination sends a secret header; returns its id.
        async fn config_sending_a_secret_header(user: &Headers<UserEmail>) -> String {
            use config::meta::destinations::{Destination, DestinationType, Endpoint, Module};
            use infra::table::entity::{destinations, templates};
            use svix_ksuid::KsuidLike as _;

            #[cfg(feature = "enterprise")]
            fake_checker().grant_admin("ad_org1", &user.0.user_id);
            #[cfg(not(feature = "enterprise"))]
            let _ = user;
            let id = config::ider::ksuid();
            let hook = format!("ad_hook_{id}");
            stored_config_sending_to("ad_org1", &id, true, &[&hook]).await;
            let destination = Destination {
                id: Some(svix_ksuid::Ksuid::new(None, None)),
                name: hook.clone(),
                org_id: "ad_org1".into(),
                module: Module::Alert {
                    template: None,
                    destination_type: DestinationType::Http(Endpoint {
                        url: "https://hooks.example.com/events".into(),
                        headers: Some(
                            [("Authorization".into(), "{{secrets.TOKEN}}".into())].into(),
                        ),
                        ..Default::default()
                    }),
                },
            };
            let db = infra::db::get_orm_client_rw().await;
            let backend = db.get_database_backend();
            let schema = Schema::new(backend);
            for mut table in [
                schema.create_table_from_entity(templates::Entity),
                schema.create_table_from_entity(destinations::Entity),
            ] {
                db.execute(backend.build(table.if_not_exists()))
                    .await
                    .unwrap();
            }
            // A send check reads the row from the primary, so a cached copy alone is not found.
            infra::table::destinations::put(destination).await.unwrap();
            id
        }

        /// Runs `call` with secret references enabled and asserts it was a secret refusal.
        async fn assert_refused_with_refs_enabled<F>(call: F)
        where
            F: std::future::Future<Output = Response>,
        {
            // SAFETY: nextest runs this test alone in its process; nothing reads env concurrently.
            unsafe { std::env::set_var("O2_SECRET_STORE_REFS_ENABLED", "true") };
            config::refresh_config().unwrap();
            let resp = call.await;
            // SAFETY: as above.
            unsafe { std::env::remove_var("O2_SECRET_STORE_REFS_ENABLED") };
            config::refresh_config().unwrap();
            let status = resp.status();
            let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_default();
            // A meta store without the members table answers unavailable; both are refusals.
            let refused = [
                (StatusCode::FORBIDDEN, "secret_use_denied"),
                (StatusCode::SERVICE_UNAVAILABLE, "permissions_unavailable"),
            ];
            assert!(
                refused.contains(&(status, body["code"].as_str().unwrap_or_default())),
                "{status} {body}"
            );
        }

        #[tokio::test]
        async fn run_now_refuses_a_person_without_use_of_a_destination_secret() {
            let user = denied_user();
            let id = config_sending_a_secret_header(&user).await;
            assert_refused_with_refs_enabled(detect_anomalies(
                Path(("ad_org1".to_string(), id)),
                user,
            ))
            .await;
        }

        #[tokio::test]
        async fn run_now_refuses_when_the_destination_set_is_unreadable() {
            let id = config::ider::ksuid();
            stored_config_with("ad_org1", &id, true, json!({"not": "a list"})).await;
            let user = denied_user();
            let refused = run_now_secret_refusal("ad_org1", &id, &user.0.user_id)
                .await
                .expect("an unreadable destination set must refuse the run");
            assert_eq!(refused.status(), StatusCode::INTERNAL_SERVER_ERROR);
        }

        /// The alert manual trigger falls back to a detection run for an anomaly id.
        #[cfg(feature = "enterprise")]
        #[tokio::test]
        async fn alert_trigger_of_an_anomaly_refuses_a_person_without_use_of_a_destination_secret()
        {
            use infra::table::entity::{alerts, folders};

            let db = infra::db::get_orm_client_rw().await;
            let backend = db.get_database_backend();
            let schema = Schema::new(backend);
            for mut table in [
                schema.create_table_from_entity(folders::Entity),
                schema.create_table_from_entity(alerts::Entity),
            ] {
                db.execute(backend.build(table.if_not_exists()))
                    .await
                    .unwrap();
            }
            let user = denied_user();
            let id = config_sending_a_secret_header(&user).await;
            assert_refused_with_refs_enabled(crate::request::alerts::trigger_alert(
                Path(("ad_org1".to_string(), id)),
                user,
            ))
            .await;
        }

        #[tokio::test]
        async fn detect_and_train_on_a_disabled_config_answer_before_the_stream_check() {
            fake_checker();
            let id = config::ider::ksuid();
            stored_config("ad_org1", &id, false).await;
            let detected =
                detect_anomalies(Path(("ad_org1".to_string(), id.clone())), denied_user()).await;
            assert_ne!(detected.status(), StatusCode::FORBIDDEN);
            let trained = train_model(Path(("ad_org1".to_string(), id)), denied_user()).await;
            let (status, message) = status_and_message(trained).await;
            assert_ne!(status, StatusCode::FORBIDDEN);
            assert!(message.contains("disabled"), "{message}");
        }
    }

    #[test]
    fn test_explore_window_needs_both_bounds_in_order() {
        let q = |start, end| ExploreQuery {
            start,
            end,
            ..Default::default()
        };
        assert_eq!(requested_window(&q(None, None)), Ok(None));
        assert_eq!(requested_window(&q(Some(1), Some(2))), Ok(Some((1, 2))));
        assert!(requested_window(&q(Some(2), Some(2))).is_err());
        assert!(requested_window(&q(Some(1), None)).is_err());
        assert!(requested_window(&q(None, Some(2))).is_err());
    }
}
