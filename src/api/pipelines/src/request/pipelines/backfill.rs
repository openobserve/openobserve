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

//! HTTP handlers for backfill job management
#[cfg(feature = "enterprise")]
use axum::Json;
use axum::{
    extract::{Path, Query},
    response::Response,
};
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::backfill;
pub use openobserve_core::alerts::backfill::BackfillRequest;
#[cfg(feature = "enterprise")]
use openobserve_core::auth::UserEmail;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[cfg(feature = "enterprise")]
async fn ensure_user_pipeline(org_id: &str, pipeline_id: &str) -> Result<(), Response> {
    openobserve_core::pipeline::get_user_pipeline(org_id, pipeline_id)
        .await
        .map(|_| ())
        .map_err(Into::into)
}

#[derive(Debug, Serialize, Deserialize, ToSchema)]
pub struct BackfillResponse {
    pub job_id: String,
    pub message: String,
}

#[cfg(feature = "enterprise")]
/// Create a backfill job
///
/// Creates a new backfill job to fill gaps in summary streams.
#[utoipa::path(
    post,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "CreateBackfillJob",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
    ),
    request_body(
        content = BackfillRequest,
        description = "Backfill parameters",
        example = json!({
            "start_time": 1704067200000000i64,
            "end_time": 1704153600000000i64,
            "chunk_period_minutes": 60,
            "delay_between_chunks_secs": 5,
            "delete_before_backfill": false
        })
    ),
    responses(
        (status = 200, description = "Backfill job created successfully", body = BackfillResponse),
        (status = 400, description = "Bad request"),
        (status = 404, description = "Pipeline not found"),
        (status = 500, description = "Internal server error"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "create"}))
    )
)]
pub async fn create_backfill(
    Path((org_id, pipeline_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<BackfillRequest>,
) -> Response {
    if let Err(response) = ensure_user_pipeline(&org_id, &pipeline_id).await {
        return response;
    }
    if let Err(response) = guard_backfill(
        &org_id,
        &pipeline_id,
        &user_email.user_id,
        backfill::check_backfill_job(
            &pipeline_id,
            req.start_time,
            req.end_time,
            req.delete_before_backfill,
        ),
    )
    .await
    {
        return response;
    }

    log::info!(
        "[BACKFILL API] Create backfill job request for pipeline {} in org {}, range: {}-{}, delete: {}",
        pipeline_id,
        org_id,
        req.start_time,
        req.end_time,
        req.delete_before_backfill
    );

    match backfill::create_backfill_job(
        &org_id,
        &pipeline_id,
        req.start_time,
        req.end_time,
        req.chunk_period_minutes,
        req.delay_between_chunks_secs,
        req.delete_before_backfill,
    )
    .await
    {
        Ok(job_id) => {
            log::info!(
                "[BACKFILL API] Created backfill job {} for pipeline {}",
                job_id,
                pipeline_id
            );
            MetaHttpResponse::json(BackfillResponse {
                job_id: job_id.clone(),
                message: format!("Backfill job {} created successfully", job_id),
            })
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to create backfill job for pipeline {}: {}",
                pipeline_id,
                e
            );
            MetaHttpResponse::bad_request(e.to_string())
        }
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "CreateBackfillJob",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
    ),
    request_body(
        content = BackfillRequest,
        description = "Backfill parameters"
    ),
    responses(
        (status = 403, description = "Enterprise feature", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "create"}))
    )
)]
pub async fn create_backfill(Path((_org_id, _pipeline_id)): Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(feature = "enterprise")]
/// List all backfill jobs for an organization
///
/// Returns a list of all backfill jobs in the specified organization.
#[utoipa::path(
    get,
    path = "/{org_id}/pipelines/backfill",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "ListBackfillJobs",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
    ),
    responses(
        (status = 200, description = "List of backfill jobs", body = Vec<backfill::BackfillJobStatus>),
        (status = 500, description = "Internal server error"),
    ),
    extensions(
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List all backfill jobs",
            "category": "pipelines",
            "summary_fields": ["job_id", "pipeline_id", "pipeline_name", "status", "progress_percent", "enabled"]
        })),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "list"}))
    )
)]
pub async fn list_backfills(Path(org_id): Path<String>) -> Response {
    match backfill::list_backfill_jobs(&org_id).await {
        Ok(jobs) => {
            log::debug!(
                "[BACKFILL API] Listed {} backfill jobs for org {}",
                jobs.len(),
                org_id
            );
            MetaHttpResponse::json(jobs)
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to list backfill jobs for org {}: {}",
                org_id,
                e
            );
            MetaHttpResponse::internal_error(e.to_string())
        }
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/{org_id}/pipelines/backfill",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "ListBackfillJobs",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
    ),
    responses(
        (status = 403, description = "Enterprise feature", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true}))
    )
)]
pub async fn list_backfills(Path(_org_id): Path<String>) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(feature = "enterprise")]
/// Get backfill job status
///
/// Returns the status of a specific backfill job.
#[utoipa::path(
    get,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "GetBackfillJob",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("job_id" = String, Path, description = "Backfill job ID"),
    ),
    responses(
        (status = 200, description = "Backfill job status", body = backfill::BackfillJobStatus),
        (status = 404, description = "Job not found"),
        (status = 500, description = "Internal server error"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "get"}))
    )
)]
pub async fn get_backfill(
    Path((org_id, pipeline_id, job_id)): Path<(String, String, String)>,
) -> Response {
    if let Err(response) = ensure_user_pipeline(&org_id, &pipeline_id).await {
        return response;
    }

    match backfill::get_backfill_job(&org_id, &job_id).await {
        Ok(job) => {
            // Verify the job belongs to the specified pipeline
            if job.pipeline_id != pipeline_id {
                log::warn!(
                    "[BACKFILL API] Job {} belongs to pipeline {}, not {}",
                    job_id,
                    job.pipeline_id,
                    pipeline_id
                );
                return MetaHttpResponse::not_found(format!(
                    "Backfill job {} not found for pipeline {}",
                    job_id, pipeline_id
                ));
            }

            log::debug!(
                "[BACKFILL API] Retrieved backfill job {} for org {}",
                job_id,
                org_id
            );
            MetaHttpResponse::json(job)
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to get backfill job {} for org {}: {}",
                job_id,
                org_id,
                e
            );
            MetaHttpResponse::not_found(e.to_string())
        }
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    get,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "GetBackfillJob",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("job_id" = String, Path, description = "Backfill job ID"),
    ),
    responses(
        (status = 403, description = "Enterprise feature", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "get"}))
    )
)]
pub async fn get_backfill(
    Path((_org_id, _pipeline_id, _job_id)): Path<(String, String, String)>,
) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(feature = "enterprise")]
/// Enable or disable a backfill job
///
/// Enables (resumes) or disables (pauses) a backfill job.
#[utoipa::path(
    put,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}/enable",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "EnableBackfillJob",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("job_id" = String, Path, description = "Backfill job ID"),
        ("value" = bool, Query, description = "Enable (true) or disable (false) the backfill job"),
    ),
    responses(
        (status = 200, description = "Backfill job status updated successfully"),
        (status = 400, description = "Bad request"),
        (status = 404, description = "Job not found"),
        (status = 500, description = "Internal server error"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "update"}))
    )
)]
pub async fn enable_backfill(
    Path((org_id, pipeline_id, job_id)): Path<(String, String, String)>,
    Query(query): Query<std::collections::HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let enable = query
        .get("value")
        .and_then(|v| v.parse::<bool>().ok())
        .unwrap_or(false);
    if let Err(response) = ensure_user_pipeline(&org_id, &pipeline_id).await {
        return response;
    }

    // Verify the job belongs to the specified pipeline
    match backfill::get_backfill_job(&org_id, &job_id).await {
        Ok(job) => {
            if job.pipeline_id != pipeline_id {
                return MetaHttpResponse::not_found(format!(
                    "Backfill job {} not found for pipeline {}",
                    job_id, pipeline_id
                ));
            }
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to get backfill job {} for org {}: {}",
                job_id,
                org_id,
                e
            );
            return MetaHttpResponse::not_found(e.to_string());
        }
    }
    if enable
        && let Err(response) = guard_backfill(
            &org_id,
            &pipeline_id,
            &user_email.user_id,
            std::future::ready(Ok(())),
        )
        .await
    {
        return response;
    }

    log::info!(
        "[BACKFILL API] {} backfill job {} for org {}",
        if enable { "Enabling" } else { "Disabling" },
        job_id,
        org_id
    );

    match backfill::enable_backfill_job(&org_id, &job_id, enable).await {
        Ok(_) => {
            log::info!(
                "[BACKFILL API] {} backfill job {} for org {}",
                if enable { "Enabled" } else { "Disabled" },
                job_id,
                org_id
            );
            MetaHttpResponse::json(serde_json::json!({
                "message": format!(
                    "Backfill job {} successfully",
                    if enable { "enabled" } else { "disabled" }
                )
            }))
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to {} backfill job {} for org {}: {}",
                if enable { "enable" } else { "disable" },
                job_id,
                org_id,
                e
            );
            MetaHttpResponse::bad_request(e.to_string())
        }
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    put,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}/enable",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "EnableBackfillJob",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("job_id" = String, Path, description = "Backfill job ID"),
        ("value" = bool, Query, description = "Enable (true) or disable (false) the backfill job"),
    ),
    responses(
        (status = 403, description = "Enterprise feature", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "update"}))
    )
)]
pub async fn enable_backfill(
    Path((_org_id, _pipeline_id, _job_id)): Path<(String, String, String)>,
    Query(_query): Query<std::collections::HashMap<String, String>>,
) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(feature = "enterprise")]
/// Delete a backfill job
///
/// Deletes a backfill job permanently.
#[utoipa::path(
    delete,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "DeleteBackfillJob",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("job_id" = String, Path, description = "Backfill job ID"),
    ),
    responses(
        (status = 200, description = "Backfill job deleted successfully"),
        (status = 404, description = "Job not found"),
        (status = 500, description = "Internal server error"),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "delete"}))
    )
)]
pub async fn delete_backfill(
    Path((org_id, pipeline_id, job_id)): Path<(String, String, String)>,
) -> Response {
    if let Err(response) = ensure_user_pipeline(&org_id, &pipeline_id).await {
        return response;
    }

    // Verify the job belongs to the specified pipeline
    match backfill::get_backfill_job(&org_id, &job_id).await {
        Ok(job) => {
            if job.pipeline_id != pipeline_id {
                log::warn!(
                    "[BACKFILL API] Job {} belongs to pipeline {}, not {}",
                    job_id,
                    job.pipeline_id,
                    pipeline_id
                );
                return MetaHttpResponse::not_found(format!(
                    "Backfill job {} not found for pipeline {}",
                    job_id, pipeline_id
                ));
            }
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to get backfill job {} for org {}: {}",
                job_id,
                org_id,
                e
            );
            return MetaHttpResponse::not_found(e.to_string());
        }
    }

    log::info!(
        "[BACKFILL API] Delete backfill job {} for org {}",
        job_id,
        org_id
    );

    match backfill::delete_backfill_job(&org_id, &job_id).await {
        Ok(_) => {
            log::info!(
                "[BACKFILL API] Deleted backfill job {} for org {}",
                job_id,
                org_id
            );
            MetaHttpResponse::json(serde_json::json!({
                "message": "Backfill job deleted successfully"
            }))
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to delete backfill job {} for org {}: {}",
                job_id,
                org_id,
                e
            );
            MetaHttpResponse::not_found(e.to_string())
        }
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    delete,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "DeleteBackfillJob",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("job_id" = String, Path, description = "Backfill job ID"),
    ),
    responses(
        (status = 403, description = "Enterprise feature", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "delete"}))
    )
)]
pub async fn delete_backfill(
    Path((_org_id, _pipeline_id, _job_id)): Path<(String, String, String)>,
) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

#[cfg(feature = "enterprise")]
/// Update an existing backfill job
#[utoipa::path(
    put,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "UpdateBackfillJob",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("job_id" = String, Path, description = "Backfill job ID"),
    ),
    request_body(
        content = BackfillRequest,
        description = "Backfill job parameters"
    ),
    responses(
        (status = 200, description = "Backfill job updated successfully"),
        (status = 400, description = "Bad request"),
        (status = 404, description = "Backfill job not found"),
        (status = 500, description = "Internal server error")
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "update"}))
    )
)]
pub async fn update_backfill(
    Path((org_id, pipeline_id, job_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<BackfillRequest>,
) -> Response {
    if let Err(response) = ensure_user_pipeline(&org_id, &pipeline_id).await {
        return response;
    }

    // Verify the job belongs to the specified pipeline
    match backfill::get_backfill_job(&org_id, &job_id).await {
        Ok(job) => {
            if job.pipeline_id != pipeline_id {
                log::warn!(
                    "[BACKFILL API] Job {} belongs to pipeline {}, not {}",
                    job_id,
                    job.pipeline_id,
                    pipeline_id
                );
                return MetaHttpResponse::not_found(format!(
                    "Backfill job {} not found for pipeline {}",
                    job_id, pipeline_id
                ));
            }
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to get backfill job {} for org {}: {}",
                job_id,
                org_id,
                e
            );
            return MetaHttpResponse::not_found(e.to_string());
        }
    }

    if let Err(response) = guard_backfill(
        &org_id,
        &pipeline_id,
        &user_email.user_id,
        backfill::check_backfill_update(&org_id, &job_id, &req),
    )
    .await
    {
        return response;
    }

    log::info!(
        "[BACKFILL API] Updating backfill job {} for org {}",
        job_id,
        org_id
    );

    match backfill::update_backfill_job(&org_id, &job_id, req).await {
        Ok(_) => {
            log::info!(
                "[BACKFILL API] Updated backfill job {} for org {}",
                job_id,
                org_id
            );
            MetaHttpResponse::json(serde_json::json!({
                "message": "Backfill job updated successfully"
            }))
        }
        Err(e) => {
            log::error!(
                "[BACKFILL API] Failed to update backfill job {} for org {}: {}",
                job_id,
                org_id,
                e
            );
            MetaHttpResponse::bad_request(e.to_string())
        }
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    put,
    path = "/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}",
    context_path = "/api",
    tag = "Pipelines",
    operation_id = "UpdateBackfillJob",
    security(
        ("Authorization" = [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization ID"),
        ("pipeline_id" = String, Path, description = "Pipeline ID"),
        ("job_id" = String, Path, description = "Backfill job ID"),
    ),
    request_body(
        content = BackfillRequest,
        description = "Backfill job parameters"
    ),
    responses(
        (status = 403, description = "Enterprise feature", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Pipeline", "operation": "update"}))
    )
)]
pub async fn update_backfill(
    Path((_org_id, _pipeline_id, _job_id)): Path<(String, String, String)>,
) -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

/// A backfill reruns its pipeline over past data; `checks` are the job's own and answer first.
#[cfg(feature = "enterprise")]
async fn guard_backfill(
    org_id: &str,
    pipeline_id: &str,
    user_id: &str,
    checks: impl Future<Output = Result<(), anyhow::Error>>,
) -> Result<(), Response> {
    if !openobserve_core::background_access::rbac_enforced().await {
        return Ok(());
    }
    checks
        .await
        .map_err(|e| MetaHttpResponse::bad_request(e.to_string()))?;
    let pipeline = openobserve_core::pipeline::get_user_pipeline(org_id, pipeline_id)
        .await
        .map_err(Response::from)?;
    let sources = async {
        openobserve_core::background_access::pipeline_sources(&pipeline)
            .await
            .map(Some)
    };
    openobserve_core::background_access::guard_loaded(org_id, user_id, sources).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn oss_backfill_stubs_answer_403_before_parsing_a_body() {
        use axum::{
            Router,
            body::Body,
            http::{Request, StatusCode},
            routing::{patch, post},
        };
        use tower::ServiceExt;

        let app = Router::new()
            .route("/{org}/pipelines/{pid}/backfill", post(create_backfill))
            .route(
                "/{org}/pipelines/{pid}/backfill/{job}",
                patch(update_backfill),
            );
        for (method, uri) in [
            ("POST", "/o/pipelines/p/backfill"),
            ("PATCH", "/o/pipelines/p/backfill/j"),
        ] {
            let req = Request::builder()
                .method(method)
                .uri(uri)
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{method} {uri}");
        }
    }

    #[test]
    fn test_backfill_request_optional_fields_absent_when_none() {
        let req = BackfillRequest {
            start_time: 1000,
            end_time: 2000,
            chunk_period_minutes: None,
            delay_between_chunks_secs: None,
            delete_before_backfill: false,
        };
        let json = serde_json::to_value(&req).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("chunk_period_minutes"));
        assert!(!obj.contains_key("delay_between_chunks_secs"));
    }

    #[test]
    fn test_backfill_request_optional_fields_present_when_some() {
        let req = BackfillRequest {
            start_time: 1000,
            end_time: 2000,
            chunk_period_minutes: Some(60),
            delay_between_chunks_secs: Some(5),
            delete_before_backfill: false,
        };
        let json = serde_json::to_value(&req).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("chunk_period_minutes"));
        assert!(obj.contains_key("delay_between_chunks_secs"));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_job_s_own_check_answers_before_the_pipeline_is_read() {
        openobserve_core::authz::fake_checker();
        let failed = std::future::ready(Err(anyhow::anyhow!("start_time must be before end_time")));
        let resp = guard_backfill("bf_org1", "no_such_pipeline", "denied@example.com", failed)
            .await
            .unwrap_err();
        assert_eq!(resp.status(), axum::http::StatusCode::BAD_REQUEST);
    }
}
