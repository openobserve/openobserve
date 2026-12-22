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
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::meta::search::Request;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "cloud")]
use openobserve_core::organization::is_org_in_free_trial_period;
#[cfg(feature = "enterprise")]
use {
    crate::common::{
        meta::http::HttpResponse as MetaHttpResponse,
        utils::http::{
            get_or_create_trace_id, get_search_event_context_from_request,
            get_stream_type_from_request,
        },
    },
    crate::search::{
        query_manager::cancel_in_cluster,
        utils::{StreamPermissionResourceType, check_cipher_key_permissions},
    },
    axum::http::HeaderMap,
    config::{
        get_config,
        meta::{search::SearchEventType, sql::resolve_stream_names, stream::StreamType},
        utils::json,
    },
    db::search_job::search_jobs::*,
    hashbrown::HashMap,
    infra::table::entity::search_jobs::Model as JobModel,
    search_service::search_jobs::get_result,
};

#[cfg(feature = "enterprise")]
use crate::search::error_utils::map_error_to_http_response;
use crate::service::auth::UserEmail;

// 1. submit
/// SearchSQL

#[utoipa::path(
    post,
    path = "/{org_id}/search_jobs",
    context_path = "/api",
    tag = "Search Jobs",
    operation_id = "SubmitSearchJob",
    summary = "Submit search job",
    description = "Submits a new asynchronous search job for execution. Search jobs are useful for long-running queries that \
                   might exceed normal timeout limits or for scheduling queries to run in the background. The job is \
                   queued for execution and returns a job ID that can be used to monitor progress and retrieve results later.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(config::meta::search::Request), description = "Search query", content_type = "application/json", example = json!({
        "query": {
            "sql": "select * from k8s ",
            "start_time": 1675182660872049i64,
            "end_time": 1675185660872049i64,
            "limit": 100,
            "offset": 0,
        }
    })),
    responses(
        (status = 200, description = "Search Job submitted successfully", body = crate::common::meta::http::HttpResponse),
        (status = 400, description = "Bad Request", body = Object),
        (status = 500, description = "Internal Server Error", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search Jobs", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Submit async search job", "category": "search"}))
    )
)]
pub async fn submit_job(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Query(query): Query<HashMap<String, String>>,
    Headers(_user_email): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] headers: HeaderMap,
    Json(req): Json<Request>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let cfg = get_config();

        let http_span =
            super::context::http_span!("/api/{org_id}/_search", org_id = org_id.clone());

        let trace_id = get_or_create_trace_id(&headers, &http_span);
        let user_id = _user_email.user_id;

        #[cfg(feature = "cloud")]
        {
            match is_org_in_free_trial_period(&org_id).await {
                Ok(false) => {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(MetaHttpResponse::error(
                            StatusCode::FORBIDDEN,
                            format!("org {org_id} has expired its trial period"),
                        )),
                    )
                        .into_response();
                }
                Err(e) => {
                    return (
                        StatusCode::FORBIDDEN,
                        Json(MetaHttpResponse::error(
                            StatusCode::FORBIDDEN,
                            e.to_string(),
                        )),
                    )
                        .into_response();
                }
                _ => {}
            }
        }

        let stream_type = get_stream_type_from_request(&query).unwrap_or_default();

        let mut req = req;
        if let Err(e) = req.decode() {
            return MetaHttpResponse::bad_request(e);
        }

        // update timeout
        if req.timeout == 0 {
            req.timeout = cfg.limit.search_job_timeout;
        }

        // set search event type
        req.search_type = Some(SearchEventType::SearchJob);
        if req.search_event_context.is_none() {
            req.search_event_context = req
                .search_type
                .as_ref()
                .and_then(|event_type| get_search_event_context_from_request(event_type, &query));
        }

        // get stream name
        let stream_names = match job_stream_names(&req.query.sql, &trace_id) {
            Ok(v) => v,
            Err(res) => return res,
        };

        if let Some(res) = crate::search::check_sql_stream_permissions(
            &req.query.sql,
            &org_id,
            &user_id,
            stream_type,
            StreamPermissionResourceType::Search,
            &trace_id,
        )
        .await
        {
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

        // add stream_names for rbac
        let stream_names = json::to_string(&stream_names).unwrap();

        // submit query to db
        let res = submit(
            &trace_id,
            &org_id,
            &user_id,
            stream_type.as_str(),
            &stream_names,
            &json::to_string(&req).unwrap(),
            req.query.start_time,
            req.query.end_time,
        )
        .await;

        match res {
            Ok(job_id) => MetaHttpResponse::ok(format!(
                "[Job_Id: {job_id}] Search Job submitted successfully."
            )),
            Err(err) => {
                log::error!("[trace_id {trace_id}] sumbit query error: {err}");
                MetaHttpResponse::internal_error(err.to_string())
            }
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        drop(org_id);
        drop(req);
        (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
    }
}

// 2. status_all
/// ListSearchJobs

#[utoipa::path(
    get,
    path = "/{org_id}/search_jobs",
    context_path = "/api",
    tag = "Search Jobs",
    operation_id = "ListSearchJobs",
    summary = "List search jobs",
    description = "Retrieves a list of all search jobs for the organization, including their current status, execution details, \
                   and metadata. This includes both active and completed jobs, allowing you to monitor the progress of \
                   running searches and access historical job information for analysis and debugging purposes.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name")
    ),
    responses(
        (status = 200, description = "List of search jobs", body = Vec<infra::table::entity::search_jobs::Model>, example = json!([{
            "id": "abc123",
            "trace_id": "xyz789",
            "org_id": "default",
            "user_id": "user1",
            "stream_type": "logs",
            "stream_names": "[\"stream1\"]",
            "payload": "...",
            "start_time": 1675182660872049i64,
            "end_time": 1675185660872049i64,
            "created_at": 1675182660872049i64,
            "updated_at": 1675182660872049i64,
            "status": 1,
            "cluster": "cluster1",
            "result_path": "/path/to/result"
        }])),
        (status = 400, description = "Bad Request", body = Object)
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search Jobs", "operation": "list"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List all search jobs",
            "category": "search",
            "summary_fields": ["id", "org_id", "stream_type", "stream_names", "status", "created_at"]
        }))
    )
)]
pub async fn list_status(Path(org_id): Path<String>) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let res = list_status_by_org_id(&org_id).await;
        let res = match res {
            Ok(res) => res,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };

        Json(res).into_response()
    }

    #[cfg(not(feature = "enterprise"))]
    {
        drop(org_id);
        (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
    }
}

// 3. status
/// GetSearchJobStatus

#[utoipa::path(
    get,
    path = "/{org_id}/search_jobs/{job_id}",
    context_path = "/api",
    tag = "Search Jobs",
    operation_id = "GetSearchJobStatus",
    summary = "Get search job status",
    description = "Retrieves the current status and metadata for a specific search job. This includes execution state, timing information, error messages if any, and other job details. Use this to monitor job progress and determine when results are ready for retrieval or if the job encountered any issues during execution.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("job_id" = String, Path, description = "Search job ID")
    ),
    responses(
        (status = 200, description = "Search job status", body = infra::table::entity::search_jobs::Model, example = json!({
            "id": "abc123",
            "trace_id": "xyz789",
            "org_id": "default",
            "user_id": "user1",
            "stream_type": "logs",
            "stream_names": "[\"stream1\"]",
            "payload": "...",
            "start_time": 1675182660872049i64,
            "end_time": 1675185660872049i64,
            "created_at": 1675182660872049i64,
            "updated_at": 1675182660872049i64,
            "status": 1,
            "cluster": "cluster1",
            "result_path": "/path/to/result"
        })),
        (status = 400, description = "Bad Request", body = Object)
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search Jobs", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get search job status", "category": "search"}))
    )
)]
pub async fn get_status(
    Path((org_id, job_id)): Path<(String, String)>,
    Headers(_user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = _user_email.user_id;
        let res = get(&job_id, &org_id).await;
        let model = match res {
            Ok(res) => res,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        if model.status == 4 {
            return MetaHttpResponse::not_found(format!("[Job_Id: {job_id}] Search Job not found"));
        }

        // check permissions
        if let Some(res) = check_permissions(&model, &org_id, &user_id).await {
            return res;
        }
        Json(model).into_response()
    }

    #[cfg(not(feature = "enterprise"))]
    {
        drop(org_id);
        drop(job_id);
        (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
    }
}

// 4. cancel
/// CancelSearchJob

#[utoipa::path(
    post,
    path = "/{org_id}/search_jobs/{job_id}/cancel",
    context_path = "/api",
    tag = "Search Jobs",
    operation_id = "CancelSearchJob",
    summary = "Cancel search job",
    description = "Cancels a running or pending search job, stopping its execution and freeing up resources. This is useful for stopping long-running queries that are no longer needed or consuming too many resources. Once cancelled, the job cannot be resumed and no results will be available.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("job_id" = String, Path, description = "Search job ID")
    ),
    responses(
        (status = 200, description = "Search job cancelled successfully", body = crate::common::meta::http::HttpResponse, example = json!({
            "code": 200,
            "message": "[Job_Id: abc123] Running Search Job cancelled successfully."
        })),
        (status = 400, description = "Bad Request", body = Object)
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search Jobs", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Cancel a running search job", "category": "search"}))
    )
)]
pub async fn cancel_job(
    Path(path): Path<(String, String)>,
    Headers(_user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = _user_email.user_id;
        let (org_id, job_id) = path;
        let res = cancel_job_inner(&org_id, &job_id, &user_id).await;
        if res.status() != StatusCode::OK {
            res
        } else {
            MetaHttpResponse::ok(format!(
                "[Job_Id: {job_id}] Running Search Job cancelled successfully."
            ))
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        drop(path);
        (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
    }
}

// 5. get
/// GetSearchJobResult

#[utoipa::path(
    get,
    path = "/{org_id}/search_jobs/{job_id}/result",
    context_path = "/api",
    tag = "Search Jobs",
    operation_id = "GetSearchJobResult",
    summary = "Get search job results",
    description = "Retrieves the results from a completed search job with optional pagination. The job must have finished \
                   successfully before results can be accessed. Results include the matching records, total count, execution \
                   timing, and metadata. Use pagination parameters to retrieve large result sets in manageable chunks.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("job_id" = String, Path, description = "Search job ID"),
        ("from" = Option<i64>, Query, description = "Pagination start offset"),
        ("size" = Option<i64>, Query, description = "Number of results to return")
    ),
    responses(
        (status = 200, description = "Search job results", body = config::meta::search::Response, example = json!({
            "took": 155,
            "hits": [],
            "total": 27179431,
            "from": 0,
            "size": 100
        })),
        (status = 400, description = "Bad Request", body = Object),
        (status = 404, description = "Not Found", body = Object)
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search Jobs", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get search job results", "category": "search"}))
    )
)]
pub async fn get_job_result(
    Path(path): Path<(String, String)>,
    Query(req): Query<config::meta::search::PaginationQuery>,
    Headers(_user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = _user_email.user_id;

        let from = req.from.unwrap_or(0);
        let size = req.size.unwrap_or(100);

        let org_id = path.0.clone();
        let job_id = path.1.clone();
        let res = get(&job_id, &org_id).await;
        let model = match res {
            Ok(res) => res,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };
        if model.status == 4 {
            return MetaHttpResponse::not_found(format!("[Job_Id: {job_id}] Search Job not found"));
        }

        // check permissions
        if let Some(res) = check_permissions(&model, &org_id, &user_id).await {
            return res;
        }
        if let Some(res) = check_unredacted_access(&model, &org_id, &user_id).await {
            return res;
        }
        if let Some(res) = check_license(&model) {
            return res;
        }

        if let Some(msg) = model.error_message {
            MetaHttpResponse::internal_error(format!("job_id: {job_id} error: {msg}",))
        } else if let (Some(path), Some(cluster)) = (model.result_path, model.cluster) {
            let response = get_result(&path, &cluster, from, size).await;
            if let Err(e) = response {
                return MetaHttpResponse::internal_error(e);
            }
            Json(response.unwrap()).into_response()
        } else {
            MetaHttpResponse::not_found(format!(
                "[Job_Id: {job_id}] don't have result_path or cluster"
            ))
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        drop(path);
        let _ = req;
        (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
    }
}

// 6. delete
/// DeleteSearchJob

#[utoipa::path(
    delete,
    path = "/{org_id}/search_jobs/{job_id}",
    context_path = "/api",
    tag = "Search Jobs",
    operation_id = "DeleteSearchJob",
    summary = "Delete search job",
    description = "Permanently deletes a search job and its associated results from the system. This action first cancels the job if it's still running, then removes all job data including metadata and stored results. Use this to clean up completed jobs and free up storage space. This operation cannot be undone.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("job_id" = String, Path, description = "Search job ID")
    ),
    responses(
        (status = 200, description = "Search job deleted successfully", body = crate::common::meta::http::HttpResponse, example = json!({
            "code": 200,
            "message": "[Job_Id: abc123] Running Search Job deleted successfully."
        })),
        (status = 400, description = "Bad Request", body = Object),
        (status = 404, description = "Not Found", body = Object)
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search Jobs", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Delete a search job", "category": "search", "requires_confirmation": true}))
    )
)]
pub async fn delete_job(
    Path(path): Path<(String, String)>,
    Headers(_user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = _user_email.user_id;
        let (org_id, job_id) = path;

        // 1. cancel the query
        let res = cancel_job_inner(&org_id, &job_id, &user_id).await;
        if res.status() != StatusCode::OK && res.status() != StatusCode::BAD_REQUEST {
            return res;
        }

        // 2. make the job_id in search_job table delete
        match set_job_deleted(job_id.as_str()).await {
            Ok(true) => MetaHttpResponse::ok(format!(
                "[Job_Id: {job_id}] Running Search Job deleted successfully."
            )),
            Ok(false) => {
                MetaHttpResponse::not_found(format!("[Job_Id: {job_id}] Search Job not found"))
            }
            Err(e) => MetaHttpResponse::bad_request(e),
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        drop(path);
        (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
    }
}

// 7. retry
/// RetrySearchJob

#[utoipa::path(
    post,
    path = "/{org_id}/search_jobs/{job_id}/retry",
    context_path = "/api",
    tag = "Search Jobs",
    operation_id = "RetrySearchJob",
    summary = "Retry search job",
    description = "Retries a previously failed or cancelled search job by resubmitting it for execution. This is useful for handling transient failures or resource constraints that may have caused the original job to fail. Only cancelled or finished (failed) jobs can be retried. The job will be re-queued with the same original parameters and query.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("job_id" = String, Path, description = "Search job ID")
    ),
    responses(
        (status = 200, description = "Search job retry initiated successfully", body = crate::common::meta::http::HttpResponse, example = json!({
            "code": 200,
            "message": "[Job_Id: abc123] Search Job retry successfully."
        })),
        (status = 400, description = "Bad Request", body = Object),
        (status = 403, description = "Forbidden - Job cannot be retried", body = Object)
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Search Jobs", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Retry a failed search job", "category": "search"}))
    )
)]
pub async fn retry_job(
    Path(path): Path<(String, String)>,
    Headers(_user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let user_id = _user_email.user_id;

        let (org_id, job_id) = path;

        // 1. check the status of the job, only cancel, finish can be retry
        let status = get(&job_id, &org_id).await;
        let model = match status {
            Ok(v) => v,
            Err(e) => return MetaHttpResponse::bad_request(e),
        };

        // check permissions
        if let Some(res) = check_permissions(&model, &org_id, &user_id).await {
            return res;
        }
        if let Some(res) = check_job_owner(&model, &org_id, &user_id).await {
            return res;
        }
        if let Some(res) = check_license(&model) {
            return res;
        }

        if model.status != 2 && model.status != 3 {
            return MetaHttpResponse::forbidden(format!(
                "[Job_Id: {job_id}] Only canceled, finished search job can be retry"
            ));
        }

        // 2. make the job_id as pending in search_job table
        let res = retry_search_job(&job_id).await;
        match res {
            Ok(_) => {
                MetaHttpResponse::ok(format!("[Job_Id: {job_id}] Search Job retry successfully."))
            }
            Err(e) => MetaHttpResponse::bad_request(e),
        }
    }

    #[cfg(not(feature = "enterprise"))]
    {
        drop(path);
        (StatusCode::FORBIDDEN, Json("Not Supported")).into_response()
    }
}

#[cfg(feature = "enterprise")]
async fn cancel_job_inner(org_id: &str, job_id: &str, user_id: &str) -> Response {
    // 1. use job_id to query the trace_id
    let job = get(job_id, org_id).await;
    if job.is_err() {
        return MetaHttpResponse::not_found(format!("[Job_Id: {job_id}] Search Job not found"));
    }
    let job = job.unwrap();

    // check permissions
    if let Some(res) = check_manage_permissions(&job, org_id, user_id).await {
        return res;
    }
    if let Some(res) = check_job_owner(&job, org_id, user_id).await {
        return res;
    }

    // 2. use job_id to make search_job cancel
    if let Err(e) = cancel_job_by_job_id(job_id).await {
        return MetaHttpResponse::bad_request(e);
    }

    // 3. use cancel query function to cancel the query
    match cancel_in_cluster(org_id, &job.trace_id).await {
        Ok(status) => Json(vec![status]).into_response(),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

// The route's `type` query param is caller-controlled, so gate on the type the job was submitted
// with.
#[cfg(feature = "enterprise")]
fn check_license(job: &JobModel) -> Option<Response> {
    use config::meta::feature::Feature;
    let feature = match StreamType::from(job.stream_type.as_str()) {
        StreamType::EnrichmentTables => return None,
        StreamType::Metrics => Feature::Metrics,
        StreamType::Traces => Feature::Traces,
        StreamType::Profiles => Feature::ContinuousProfiling,
        _ => Feature::Logs,
    };
    if o2_enterprise::enterprise::license::check_features(&[feature]) {
        return None;
    }
    let name: &str = feature.into();
    let err = infra::errors::ErrorCodes::LicenseFeatureNotEntitled(name.to_string());
    Some(
        (
            StatusCode::FORBIDDEN,
            Json(MetaHttpResponse::error_code(err)),
        )
            .into_response(),
    )
}

// check permissions
#[cfg(feature = "enterprise")]
async fn check_permissions(job: &JobModel, org_id: &str, user_id: &str) -> Option<Response> {
    check_job_streams(job, org_id, user_id, true).await
}

// Stopping or deleting one's own job reads no data, so the Security gate does not apply.
#[cfg(feature = "enterprise")]
async fn check_manage_permissions(job: &JobModel, org_id: &str, user_id: &str) -> Option<Response> {
    check_job_streams(job, org_id, user_id, false).await
}

#[cfg(feature = "enterprise")]
async fn check_job_streams(
    job: &JobModel,
    org_id: &str,
    user_id: &str,
    security_gate: bool,
) -> Option<Response> {
    let stream_type = StreamType::from(job.stream_type.as_str());
    if let Ok(req) = json::from_str::<Request>(&job.payload) {
        let sql = &req.query.sql;
        let trace_id = &job.trace_id;
        let resource = StreamPermissionResourceType::Search;
        let refused = match crate::search::check_sql_stream_grants(
            sql,
            org_id,
            user_id,
            stream_type,
            resource,
            trace_id,
        )
        .await
        {
            Some(res) => Some(res),
            None if security_gate => {
                crate::search::check_sql_security_gate(sql, org_id, user_id, stream_type, trace_id)
                    .await
            }
            None => None,
        };
        if refused.is_some() {
            return refused;
        }
        return crate::search::check_query_fn_permissions(
            org_id,
            user_id,
            req.query.query_fn.as_deref().as_slice(),
        )
        .await;
    }
    let stream_names: Vec<String> = json::from_str(&job.stream_names).unwrap();
    for stream_name in stream_names.iter() {
        if let Some(res) = openobserve_core::authz::check_stream_grant(
            stream_name,
            org_id,
            user_id,
            &stream_type,
            StreamPermissionResourceType::Search,
        )
        .await
        {
            return Some(res);
        }
    }
    if !security_gate {
        return None;
    }
    let streams: Vec<_> = stream_names
        .iter()
        .map(|name| (name.as_str(), stream_type))
        .collect();
    openobserve_core::authz::check_security_gate(org_id, user_id, &streams).await
}

// A job stores what its submitter could read, so its results may hold raw protected values.
#[cfg(feature = "enterprise")]
async fn check_unredacted_access(job: &JobModel, org_id: &str, user_id: &str) -> Option<Response> {
    if job.user_id == user_id {
        return None;
    }
    let stream_type = StreamType::from(job.stream_type.as_str());
    let allowed = match json::from_str::<Request>(&job.payload) {
        Ok(req) => {
            match search_service::raw_streams::try_may_read_unredacted(
                org_id,
                stream_type,
                &req.query.sql,
                user_id,
            )
            .await
            {
                Ok(allowed) => allowed,
                Err(e) => {
                    return Some(openobserve_core::authz::unavailable::unavailable_response(
                        openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                        e.into(),
                    ));
                }
            }
        }
        Err(_) => false,
    };
    if allowed {
        return None;
    }
    Some(MetaHttpResponse::forbidden(format!(
        "[Job_Id: {}] The results may hold unredacted data; only the job owner or a user allowed \
         to read the protected streams unredacted can view them",
        job.id
    )))
}

// Search-jobs RBAC is org-level, so it cannot keep one user from changing another's job.
#[cfg(feature = "enterprise")]
async fn check_job_owner(job: &JobModel, org_id: &str, user_id: &str) -> Option<Response> {
    if job.user_id == user_id || openobserve_core::users::is_org_admin(org_id, user_id).await {
        return None;
    }
    Some(MetaHttpResponse::forbidden(format!(
        "[Job_Id: {}] Only the job owner or an org admin can change this search job",
        job.id
    )))
}

/// The job's streams, refused now when one is protected, as its querier would refuse it.
#[cfg(feature = "enterprise")]
fn job_stream_names(sql: &str, trace_id: &str) -> Result<Vec<String>, Response> {
    let stream_names = resolve_stream_names(sql)
        .map_err(|e| map_error_to_http_response(&e.into(), Some(trace_id.to_string())))?;
    match search::sql::check_streams(stream_names.iter().map(String::as_str), None) {
        Some(code) => Err(map_error_to_http_response(
            &infra::errors::Error::ErrorCode(code),
            Some(trace_id.to_string()),
        )),
        None => Ok(stream_names),
    }
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use config::meta::user::{UserRole, UserType};

    use super::*;
    use crate::common::meta::http::ERROR_HEADER;

    const OWNER: &str = "owner@search-jobs.test";
    const ADMIN: &str = "admin@search-jobs.test";
    const OTHER: &str = "other@search-jobs.test";
    const ROOT: &str = "root@search-jobs.test";

    fn refusal(sql: &str) -> (StatusCode, String) {
        let res = job_stream_names(sql, "t").expect_err("refused");
        let code = res.headers().get(ERROR_HEADER).unwrap().to_str().unwrap();
        (res.status(), code.to_string())
    }

    #[test]
    fn a_search_job_on_a_protected_stream_is_refused_before_it_is_queued() {
        assert_eq!(
            refusal(r#"SELECT * FROM "_o2_alert_calibration_digests""#),
            (StatusCode::FORBIDDEN, "20014".to_string())
        );
        assert_eq!(
            refusal(r#"SELECT * FROM "_o2_ai_chat_events""#),
            (StatusCode::BAD_REQUEST, "20002".to_string())
        );
        assert_eq!(
            job_stream_names(r#"SELECT * FROM "default""#, "t").ok(),
            Some(vec!["default".to_string()])
        );
    }

    #[test]
    fn cancelling_or_deleting_a_job_skips_the_security_gate() {
        let text = include_str!("search_job.rs");
        let start = text
            .find("async fn cancel_job_inner(")
            .expect("cancel_job_inner");
        let body = &text[start..];
        let body = &body[..body.find("\n}\n").expect("fn end")];
        assert!(body.contains("check_manage_permissions("));
        assert!(!body.contains("check_permissions(&job"));
        for handler in ["pub async fn cancel_job(", "pub async fn delete_job("] {
            let start = text.find(handler).expect("handler");
            let body = &text[start..];
            let body = &body[..body.find("\n}\n").expect("fn end")];
            assert!(body.contains("cancel_job_inner("), "{handler}");
        }
    }

    async fn meta_store() -> bool {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return false;
        }
        ONCE.get_or_init(|| async {
            std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;
        true
    }

    fn cache_member(org: &str, email: &str, role: UserRole) {
        common::infra::config::USERS.insert(
            email.to_string(),
            infra::table::users::UserRecord {
                email: email.to_string(),
                password: String::new(),
                salt: String::new(),
                first_name: String::new(),
                last_name: String::new(),
                password_ext: None,
                user_type: UserType::Internal,
                is_root: role == UserRole::Root,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        common::infra::config::ORG_USERS.insert(
            format!("{org}/{email}"),
            infra::table::org_users::OrgUserRecord {
                role,
                token: String::new(),
                rum_token: None,
                org_id: org.to_string(),
                email: email.to_string(),
                created_at: 0,
                allow_static_token: false,
            },
        );
    }

    /// A fresh org whose members can all read every stream, since OpenFGA is off in tests.
    fn org_with_members() -> String {
        let org = format!("sj_owner_{}", config::ider::ksuid());
        cache_member(&org, OWNER, UserRole::User);
        cache_member(&org, OTHER, UserRole::User);
        cache_member(&org, ADMIN, UserRole::Admin);
        cache_member(config::DEFAULT_ORG, ROOT, UserRole::Root);
        org
    }

    async fn job_of(org: &str, owner: &str, status: i64) -> String {
        let payload = r#"{"query":{"sql":"SELECT * FROM \"app\"","start_time":0,"end_time":1}}"#;
        let trace_id = config::ider::generate_trace_id();
        let id = submit(&trace_id, org, owner, "logs", r#"["app"]"#, payload, 0, 1)
            .await
            .unwrap();
        if status == 3 {
            cancel_job_by_job_id(&id).await.unwrap();
        }
        assert_eq!(stored_status(org, &id).await, status);
        id
    }

    async fn stored_status(org: &str, id: &str) -> i64 {
        get(id, org).await.unwrap().status
    }

    fn path(org: &str, id: &str) -> Path<(String, String)> {
        Path((org.to_string(), id.to_string()))
    }

    fn as_user(user: &str) -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: user.to_string(),
        })
    }

    #[tokio::test]
    async fn a_non_owner_non_admin_cannot_cancel_retry_or_delete_a_job() {
        if !meta_store().await {
            return;
        }
        let org = org_with_members();
        let pending = job_of(&org, OWNER, 0).await;
        let cancelled = job_of(&org, OWNER, 3).await;

        let res = cancel_job(path(&org, &pending), as_user(OTHER)).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        let res = delete_job(path(&org, &pending), as_user(OTHER)).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert_eq!(stored_status(&org, &pending).await, 0);

        let res = retry_job(path(&org, &cancelled), as_user(OTHER)).await;
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
        assert_eq!(stored_status(&org, &cancelled).await, 3);
    }

    // No querier runs in tests, so cancel answers 400 after it has already cancelled the row.
    #[tokio::test]
    async fn the_owner_an_org_admin_and_root_can_cancel_retry_and_delete_a_job() {
        if !meta_store().await {
            return;
        }
        let org = org_with_members();
        for caller in [OWNER, ADMIN, ROOT] {
            let id = job_of(&org, OWNER, 0).await;
            let res = cancel_job(path(&org, &id), as_user(caller)).await;
            assert_ne!(res.status(), StatusCode::FORBIDDEN, "{caller} cancel");
            assert_eq!(stored_status(&org, &id).await, 3, "{caller} cancel");

            let res = retry_job(path(&org, &id), as_user(caller)).await;
            assert_eq!(res.status(), StatusCode::OK, "{caller} retry");
            assert_eq!(stored_status(&org, &id).await, 0, "{caller} retry");

            let res = delete_job(path(&org, &id), as_user(caller)).await;
            assert_eq!(res.status(), StatusCode::OK, "{caller} delete");
            assert_eq!(stored_status(&org, &id).await, 4, "{caller} delete");
        }
    }

    #[tokio::test]
    async fn a_non_owner_with_stream_read_still_reads_status_and_result() {
        if !meta_store().await {
            return;
        }
        let org = org_with_members();
        let id = job_of(&org, OWNER, 0).await;

        let res = get_status(path(&org, &id), as_user(OTHER)).await;
        assert_eq!(res.status(), StatusCode::OK);
        let query = config::meta::search::PaginationQuery {
            from: None,
            size: None,
        };
        let res = get_job_result(path(&org, &id), Query(query), as_user(OTHER)).await;
        assert_eq!(
            res.status(),
            StatusCode::NOT_FOUND,
            "a pending job has no result yet"
        );
    }
}
