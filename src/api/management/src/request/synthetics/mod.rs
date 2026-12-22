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

mod last_check;
mod variables;

use axum::{
    Json,
    extract::{Path, Query},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::meta::audit::{ChangeAction, ObjectType};
use infra::table::synthetics_jobs::LEASE_TOKEN_PREFIX;
use openobserve_api_common::{
    auth::validator::authenticate_lease, extractors::Headers, request::bulk_change,
};
use openobserve_synthetics::job_api::{AttemptError, JobCaller, LeasePrincipal, PresentedLease};
use serde::Deserialize;
use utoipa::ToSchema;
pub use variables::*;

use crate::service::auth::UserEmail;
// OSS has an arm that always returns false, so every guard below is gated
// rather than relying on it — per-resource RBAC is enterprise, and an OSS build
// must not 403 its way through a feature it ships.
#[cfg(feature = "enterprise")]
use crate::service::auth::try_check_permissions;
#[cfg(feature = "enterprise")]
use crate::service::authz::unavailable::{AuthzUnavailable, require_permission};

// ── Local query / body types ──────────────────────────────────────────────────

/// The placeholder names a save is about to add, so the used-by list can say which parents break.
#[derive(Debug, Default, Deserialize)]
pub struct ReferencedByQuery {
    pub placeholders: Option<String>,
}

impl ReferencedByQuery {
    /// `None` when the caller asked nothing, so the response stays exactly what it was.
    fn placeholder_names(&self) -> Option<std::collections::BTreeSet<String>> {
        let names: std::collections::BTreeSet<String> = self
            .placeholders
            .as_deref()?
            .split(',')
            .map(str::trim)
            .filter(|n| !n.is_empty())
            .map(str::to_owned)
            .collect();
        (!names.is_empty()).then_some(names)
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct ListSyntheticsQuery {
    pub folder: Option<String>,
    #[serde(rename = "type")]
    pub check_type: Option<config::meta::synthetics::SyntheticType>,
    pub enabled: Option<bool>,
    pub location: Option<String>,
    pub tag: Option<String>,
    pub page: Option<u64>,
    pub page_size: Option<u64>,
}

impl From<ListSyntheticsQuery> for config::meta::synthetics::ListSyntheticsParams {
    fn from(q: ListSyntheticsQuery) -> Self {
        Self {
            folder_id: q.folder,
            listable_folder_ids: None,
            check_type: q.check_type,
            enabled: q.enabled,
            location: q.location,
            tag: q.tag,
            page: q.page,
            page_size: q.page_size,
        }
    }
}

#[derive(Debug, Default, Deserialize)]
pub struct FolderQuery {
    pub folder: Option<String>,
}

#[derive(Debug, serde::Deserialize, utoipa::ToSchema)]
pub struct BulkDeleteSyntheticsRequestBody {
    pub ids: Vec<String>,
}

#[derive(Debug, serde::Deserialize, utoipa::ToSchema)]
pub struct MoveSyntheticsRequestBody {
    pub synthetic_ids: Vec<String>,
    pub dst_folder_id: String,
}

/// Refuses a check that pins itself to an environment the caller cannot use.
#[cfg(feature = "enterprise")]
async fn require_env_access(
    org_id: &str,
    user_id: &str,
    environments: &[String],
) -> Result<(), Response> {
    for id in environments {
        let env = env_by_id(org_id, id).await?;
        match can_use_env(org_id, user_id, env.fga_key()).await {
            Ok(true) => {}
            Ok(false) => return Err(env_forbidden(&env.name)),
            Err(err) => return Err(authz_outage_response(err)),
        }
    }
    Ok(())
}

/// An update needs write access to every environment the check runs in, and to each one it leaves.
#[cfg(feature = "enterprise")]
async fn require_update_env_access(
    org_id: &str,
    user_id: &str,
    submitted: &[String],
    stored: &[String],
) -> Result<(), Response> {
    require_env_access(org_id, user_id, submitted).await?;
    for id in stored.iter().filter(|id| !submitted.contains(id)) {
        let env = match openobserve_synthetics::service::get_environment_by_id(org_id, id).await {
            Ok(Some(env)) => env,
            // A deleted environment has nothing left to protect.
            Ok(None) => continue,
            Err(e) => {
                tracing::error!("[synthetics] require_update_env_access: {e}");
                return Err(env_load_failed());
            }
        };
        match can_use_env(org_id, user_id, env.fga_key()).await {
            Ok(true) => {}
            Ok(false) => return Err(env_forbidden(&env.name)),
            Err(err) => return Err(authz_outage_response(err)),
        }
    }
    Ok(())
}

/// The environments a stored check runs in; a failed read refuses rather than checking nothing.
#[cfg(feature = "enterprise")]
async fn stored_environments(org_id: &str, id: &str) -> Result<Vec<String>, Response> {
    match openobserve_synthetics::service::environments_of(org_id, id).await {
        Ok(Some(environments)) => Ok(environments),
        Ok(None) => Err(MetaHttpResponse::not_found("check not found")),
        Err(e) => {
            tracing::error!("[synthetics] stored_environments: {e}");
            Err(env_load_failed())
        }
    }
}

#[cfg(feature = "enterprise")]
async fn env_by_id(
    org_id: &str,
    id: &str,
) -> Result<openobserve_synthetics::service::SyntheticsEnvironmentRecord, Response> {
    match openobserve_synthetics::service::get_environment_by_id(org_id, id).await {
        Ok(Some(env)) => Ok(env),
        Ok(None) => Err(MetaHttpResponse::bad_request(format!(
            "environments: no environment with id '{id}' in this org"
        ))),
        Err(e) => {
            tracing::error!("[synthetics] env_by_id: {e}");
            Err(MetaHttpResponse::forbidden("Forbidden"))
        }
    }
}

/// Running in an environment hands the check its secrets, so it takes the same PUT that edits them.
#[cfg(feature = "enterprise")]
async fn can_use_env(org_id: &str, user_id: &str, key: &str) -> Result<bool, AuthzUnavailable> {
    try_check_permissions(
        key,
        org_id,
        user_id,
        "synthetic_environment",
        "PUT",
        None,
        false,
        false,
        true,
    )
    .await
}

#[cfg(feature = "enterprise")]
fn env_load_failed() -> Response {
    MetaHttpResponse::error(
        StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
        "could not load the check's environments",
    )
    .into_response()
}

fn authz_outage_response(err: openobserve_core::authz::unavailable::AuthzUnavailable) -> Response {
    openobserve_core::authz::unavailable::unavailable_response(
        openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
        err,
    )
}

#[cfg(feature = "enterprise")]
fn env_forbidden(name: &str) -> Response {
    MetaHttpResponse::forbidden(format!(
        "Forbidden: no write access to environment '{name}'"
    ))
}

/// The install command embeds an `o2syn_` token, gated like `agent-setup`: default-folder PUT.
async fn can_deploy_agents(
    org_id: &str,
    user_id: &str,
) -> Result<bool, openobserve_core::authz::unavailable::AuthzUnavailable> {
    #[cfg(feature = "enterprise")]
    {
        try_check_permissions(
            config::meta::folder::DEFAULT_FOLDER,
            org_id,
            user_id,
            "synthetic_folder",
            "PUT",
            None,
            false,
            false,
            true,
        )
        .await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_id);
        Ok(true)
    }
}

/// Agent tokens need an org admin on top of the folder route check: `?folder=` can satisfy that
/// check, yet every token authorizes runners across the whole org.
async fn require_org_admin(org_id: &str, user_id: &str) -> Result<(), Response> {
    if openobserve_core::users::is_org_admin(org_id, user_id).await {
        Ok(())
    } else {
        Err(MetaHttpResponse::forbidden("Admin or Root role required"))
    }
}

/// A response that carries raw `o2syn_` tokens, which no cache may keep.
fn token_response<T: serde::Serialize>(body: T) -> Response {
    (
        [(axum::http::header::CACHE_CONTROL, "no-store")],
        Json(body),
    )
        .into_response()
}

// ── Runs API ──────────────────────────────────────────────────────────────────

#[derive(Debug, Default, Deserialize)]
pub struct ListRunsQuery {
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub page: Option<i64>,
    pub page_size: Option<i64>,
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/{id}/runs",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "ListSyntheticsRuns",
    summary = "List runs for a check",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
        ("start_time" = Option<i64>, Query, description = "Filter runs with scheduled_ts >= start_time (microseconds)"),
        ("end_time" = Option<i64>, Query, description = "Filter runs with scheduled_ts <= end_time (microseconds)"),
        ("page" = Option<i64>, Query, description = "Page number (0-indexed, default 0)"),
        ("page_size" = Option<i64>, Query, description = "Results per page (default 20)"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = openobserve_synthetics::service::ListRunsResponse),
        (status = 500, description = "Error",   content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"}))
    )
)]
pub async fn list_runs(
    Path((org_id, id)): Path<(String, String)>,
    Query(q): Query<ListRunsQuery>,
) -> Response {
    let page = q.page.unwrap_or(0).max(0);
    let page_size = q.page_size.unwrap_or(20).clamp(1, 200);
    match openobserve_synthetics::service::list_runs(
        &org_id,
        &id,
        q.start_time,
        q.end_time,
        page,
        page_size,
    )
    .await
    {
        Ok(resp) => MetaHttpResponse::json(resp),
        Err(e) => {
            tracing::error!("[synthetics] list_runs: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/{id}/runs/{run_id}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "GetSyntheticsRun",
    summary = "Get a single run by ID",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
        ("run_id" = String, Path, description = "Run ID (KSUID)"),
    ),
    responses(
        (status = 200, description = "Success",   content_type = "application/json", body = openobserve_synthetics::service::RunSummary),
        (status = 404, description = "Not found"),
        (status = 500, description = "Error",     content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "get"}))
    )
)]
pub async fn get_run_detail(
    Path((org_id, id, run_id)): Path<(String, String, String)>,
) -> Response {
    match openobserve_synthetics::service::get_run_detail(&org_id, &id, &run_id).await {
        Ok(Some(run)) => MetaHttpResponse::json(run),
        Ok(None) => MetaHttpResponse::not_found("run not found"),
        Err(e) => {
            tracing::error!("[synthetics] get_run_detail: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

// ── Artifact download ─────────────────────────────────────────────────────────

#[derive(Debug, Deserialize)]
pub struct ArtifactQuery {
    pub key: String,
}

// Documents create_location's body only; a `locations` key always selects the batch form.
struct CreateLocationBody;

impl utoipa::PartialSchema for CreateLocationBody {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        use openobserve_synthetics::service::CreateLocationRequest;
        use utoipa::openapi::{
            Ref, RefOr,
            schema::{AdditionalProperties, ArrayBuilder, ObjectBuilder, OneOfBuilder, Schema},
        };
        let mut one = CreateLocationRequest::schema();
        if let RefOr::T(Schema::Object(object)) = &mut one {
            object.additional_properties = Some(Box::new(AdditionalProperties::FreeForm(false)));
        }
        let item = Ref::from_schema_name(CreateLocationRequest::name());
        let batch = ObjectBuilder::new()
            .property("locations", ArrayBuilder::new().items(item))
            .required("locations")
            .build();
        RefOr::T(Schema::OneOf(
            OneOfBuilder::new().item(one).item(batch).build(),
        ))
    }
}

impl ToSchema for CreateLocationBody {
    fn schemas(
        schemas: &mut Vec<(
            String,
            utoipa::openapi::RefOr<utoipa::openapi::schema::Schema>,
        )>,
    ) {
        use openobserve_synthetics::service::CreateLocationRequest;
        schemas.push((
            CreateLocationRequest::name().into_owned(),
            <CreateLocationRequest as utoipa::PartialSchema>::schema(),
        ));
    }
}

// Only documents create_location's answer: one location, or a result per batch item.
#[derive(serde::Serialize, ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum CreateLocationVariants {
    One(Box<openobserve_synthetics::service::CreateLocationResponse>),
    Batch { results: Vec<CreateLocationResult> },
}

config::any_of_schema!(CreateLocationAnswer, CreateLocationVariants);

#[derive(serde::Serialize, ToSchema)]
#[allow(dead_code)]
struct CreateLocationResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pool: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    label: Option<String>,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

// Only documents job_ack's answer: one ack, or a result per batch item.
#[derive(serde::Serialize, ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum JobAckVariants {
    One(Box<openobserve_synthetics::job_api::AckResponse>),
    Batch { results: Vec<JobAckResult> },
}

config::any_of_schema!(JobAckAnswer, JobAckVariants);

#[derive(serde::Serialize, ToSchema)]
#[allow(dead_code)]
struct JobAckResult {
    job_id: String,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    run_complete: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// Streams artifact bytes from the object store. Proxy target for local disk
/// mode where presigned URLs are impossible.
/// Keys are validated against the authed org + synthetic so a caller can only
/// read artifacts belonging to that synthetic.
async fn stream_artifact(org_id: &str, synthetics_id: &str, key: &str) -> Response {
    let prefix = format!("synthetics/{org_id}/{synthetics_id}/");
    if !key.starts_with(&prefix) || key.contains("..") {
        return MetaHttpResponse::bad_request("invalid artifact key").into_response();
    }
    let content_type = if key.ends_with(".png") {
        "image/png"
    } else {
        "application/zip"
    };
    match infra::storage::get_bytes("default", key).await {
        Ok(bytes) => (
            StatusCode::OK,
            [(axum::http::header::CONTENT_TYPE, content_type)],
            bytes,
        )
            .into_response(),
        Err(e) => {
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// GET /{org_id}/synthetics/{id}/artifact?key= — proxy download (local disk mode).
pub async fn get_artifact(
    Path((org_id, id)): Path<(String, String)>,
    Query(query): Query<ArtifactQuery>,
) -> Response {
    stream_artifact(&org_id, &id, &query.key).await
}

/// POST /{org_id}/synthetics/{id}/artifacts/presign — batch-sign download URLs.
/// Body: { "keys": [...] } (keys come from stream records: screenshot_key, trace_key).
/// Returns { mode: "presigned" | "proxy", expires_in, urls: [{key, url}] }.
pub async fn presign_artifacts(
    Path((org_id, id)): Path<(String, String)>,
    Json(body): Json<serde_json::Value>,
) -> Response {
    match serde_json::from_value::<openobserve_synthetics::job_api::PresignArtifactsRequest>(body) {
        Ok(req) => {
            match openobserve_synthetics::job_api::presign_artifacts(&org_id, &id, req).await {
                Ok(resp) => MetaHttpResponse::json(resp),
                Err(e) => {
                    tracing::error!(
                        synthetics_id = %id,
                        "[synthetics] presign_artifacts: {e}"
                    );
                    MetaHttpResponse::bad_request(e.to_string())
                }
            }
        }
        Err(e) => MetaHttpResponse::bad_request(e.to_string()),
    }
}

pub async fn job_artifact_urls(
    Path(org_id): Path<String>,
    headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let caller = match authorize_job_caller(&headers, &org_id).await {
        Ok(caller) => caller,
        Err(resp) => return resp,
    };
    match serde_json::from_value::<openobserve_synthetics::job_api::ArtifactUrlsRequest>(body) {
        Ok(req) => match openobserve_synthetics::job_api::artifact_urls(req, &caller).await {
            Ok(resp) => MetaHttpResponse::json(resp),
            Err(e) => {
                if let Some(response) = as_attempt_error_response(&e) {
                    return response;
                }
                let msg = e.to_string();
                if msg.starts_with("forbidden") {
                    return MetaHttpResponse::forbidden(msg);
                }
                tracing::error!("[synthetics] artifact_urls: {e}");
                MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg)
                    .into_response()
            }
        },
        Err(e) => MetaHttpResponse::bad_request(e.to_string()),
    }
}

pub async fn job_upload(
    Path(org_id): Path<String>,
    headers: axum::http::HeaderMap,
    Query(params): Query<std::collections::HashMap<String, String>>,
    body: axum::body::Bytes,
) -> Response {
    // Ungated. This is the tenant boundary for an artifact upload, and the
    // route is registered in every build now — an OSS build that skipped it
    // would accept writes into any org's artifact prefix from anyone who can
    // reach the endpoint.
    let caller = match authorize_job_caller(&headers, &org_id).await {
        Ok(caller) => caller,
        Err(resp) => return resp,
    };
    let key = match params.get("key") {
        Some(k) => k.clone(),
        None => return MetaHttpResponse::bad_request("missing key param"),
    };
    // Keys are namespaced `synthetics/{org_id}/...` — reject a key that tries to
    // write outside the caller's org (defense in depth over the token check).
    if !key.starts_with(&format!("synthetics/{org_id}/")) {
        return MetaHttpResponse::forbidden("artifact key does not belong to this org");
    }
    let presented = match headers
        .get("x-o2-lease-token")
        .map(|h| h.to_str())
        .transpose()
    {
        Ok(token) => token.map(|value| PresentedLease::new(value.to_owned())),
        Err(_) => return MetaHttpResponse::bad_request("invalid lease token header"),
    };
    let row =
        match openobserve_synthetics::job_api::authorize_upload(&caller, presented.as_ref(), &key)
            .await
        {
            Ok(row) => row,
            Err(error) => return attempt_error_response(&error),
        };
    let body = match openobserve_synthetics::job_api::redact_upload(&row, body.to_vec()).await {
        Ok(Some(body)) => axum::body::Bytes::from(body),
        // The structured result still lands through the ack; only the raw artifact is kept out.
        Ok(None) => return MetaHttpResponse::ok("dropped"),
        Err(e) => {
            tracing::error!("[synthetics] job_upload redaction: {e}");
            return MetaHttpResponse::internal_error("artifact could not be checked");
        }
    };
    match infra::storage::put(&org_id, &key, body).await {
        Ok(_) => MetaHttpResponse::ok("uploaded"),
        Err(e) => {
            tracing::error!("[synthetics] job_upload: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

// ── Checks ──────────────────────────────────────────────────────────────────

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "ListSynthetics",
    summary = "List synthetics",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Filter by folder ID (KSUID)"),
        ("type" = Option<String>, Query, description = "Filter by check type (http|browser|tcp|tls|ssh)"),
        ("enabled" = Option<bool>, Query, description = "Filter by enabled status"),
        ("location" = Option<String>, Query, description = "Filter by location"),
        ("tag" = Option<String>, Query, description = "Filter by tag"),
        ("page" = Option<u64>, Query, description = "Page number (0-indexed)"),
        ("page_size" = Option<u64>, Query, description = "Results per page"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::synthetics::SyntheticListResponse),
        (status = 500, description = "Error",   content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"}))
    )
)]
pub async fn list_synthetics(
    Path(org_id): Path<String>,
    Query(query): Query<ListSyntheticsQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    let params: config::meta::synthetics::ListSyntheticsParams = query.into();
    #[cfg(feature = "enterprise")]
    let params = match listable_synthetics_folders(
        &org_id,
        &user_email.user_id,
        params.folder_id.as_deref(),
        false,
    )
    .await
    {
        Ok(listable_folder_ids) => config::meta::synthetics::ListSyntheticsParams {
            listable_folder_ids,
            ..params
        },
        Err(resp) => return resp,
    };
    match openobserve_synthetics::service::list_synthetics(&org_id, &params).await {
        Ok(mut resp) => {
            last_check::enrich(&org_id, &mut resp.checks).await;
            openobserve_core::synthetics::fill_active_downtimes(&org_id, &mut resp.checks);
            MetaHttpResponse::json(resp)
        }
        Err(e) => {
            tracing::error!("[synthetics] list_synthetics: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// The synthetics folders the caller may list; the route gate skips a list naming no folder.
#[cfg(feature = "enterprise")]
async fn listable_synthetics_folders(
    org_id: &str,
    user_id: &str,
    folder: Option<&str>,
    allow_empty: bool,
) -> Result<Option<Vec<String>>, Response> {
    let folder_type = o2_openfga::meta::mapping::OFGA_MODELS
        .get("synthetic_folder")
        .map_or("synthetic_folder", |model| model.key);
    let listable = db::authz::listable_folders(org_id, user_id, folder_type)
        .await
        .map_err(|e| openobserve_core::authz::unavailable::list_error_response(&e))?;
    admit_listable(listable, folder, allow_empty).map_err(MetaHttpResponse::forbidden)
}

/// `Err` says which list access is missing; `None` (every folder) admits any request.
#[cfg(any(feature = "enterprise", test))]
fn admit_listable(
    listable: Option<Vec<String>>,
    folder: Option<&str>,
    allow_empty: bool,
) -> Result<Option<Vec<String>>, &'static str> {
    let Some(folders) = listable else {
        return Ok(None);
    };
    if folders.is_empty() && !allow_empty {
        return Err("You cannot list any synthetics folder; ask an admin for list access to one.");
    }
    if folder.is_some_and(|folder| !folders.iter().any(|f| f == folder)) {
        return Err("You cannot list this synthetics folder; ask an admin for list access to it.");
    }
    Ok(Some(folders))
}

/// The synthetics folders the caller may list, whatever `list_only_permitted` says.
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub(crate) async fn listable_folders(
    org_id: &str,
    user_id: Option<&str>,
) -> Result<Vec<config::meta::folder::Folder>, Response> {
    #[cfg(feature = "enterprise")]
    let listable =
        listable_synthetics_folders(org_id, user_id.unwrap_or_default(), None, false).await?;
    #[cfg(not(feature = "enterprise"))]
    let listable: Option<Vec<String>> = None;
    let mut folders =
        infra::table::folders::list_folders(org_id, config::meta::folder::FolderType::Synthetics)
            .await
            .map_err(MetaHttpResponse::internal_error)?;
    if lacks_listable_default(&folders, listable.as_deref()) {
        let default = openobserve_synthetics::service::create_default_synthetics_folder(org_id)
            .await
            .map_err(MetaHttpResponse::internal_error)?;
        folders.insert(0, default);
    }
    Ok(retain_listable(folders, listable.as_deref()))
}

/// `default` is minted on first use, so a caller who may list it must not miss it before then.
fn lacks_listable_default(
    folders: &[config::meta::folder::Folder],
    listable: Option<&[String]>,
) -> bool {
    let default = config::meta::folder::DEFAULT_FOLDER;
    !folders.iter().any(|folder| folder.folder_id == default)
        && listable.is_none_or(|ids| ids.iter().any(|id| id == default))
}

/// Keeps the folders `listable` names; `None` keeps every folder.
fn retain_listable(
    folders: Vec<config::meta::folder::Folder>,
    listable: Option<&[String]>,
) -> Vec<config::meta::folder::Folder> {
    match listable {
        None => folders,
        Some(ids) => folders
            .into_iter()
            .filter(|folder| ids.contains(&folder.folder_id))
            .collect(),
    }
}

/// Returns the first added child the caller cannot read: adding a reference uses it (§5.7).
#[cfg(feature = "enterprise")]
async fn caller_can_read_children(
    org_id: &str,
    user_id: &str,
    body: &config::meta::synthetics::Synthetic,
    existing_id: Option<&str>,
) -> Result<Option<String>, anyhow::Error> {
    // Read regardless of the body's type: an update keeps the stored type whatever it claims.
    let incoming = body
        .config
        .get("steps")
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .map(config::meta::synthetics_composition::subtest_refs)
        .unwrap_or_default();
    // Only added references are gated; else an author could lose edits to their own test.
    let stored = match existing_id {
        Some(id) => infra::table::synthetics_refs::refs_for_parents(
            infra::db::get_orm_client_ro().await,
            org_id,
            &[id.to_owned()],
        )
        .await?
        .remove(id)
        .unwrap_or_default(),
        None => Vec::new(),
    };
    for child_id in config::meta::synthetics_composition::added_references(&stored, &incoming) {
        // A missing child is left to the service validation, which answers 400.
        let Some(folder) = openobserve_synthetics::service::folder_of(org_id, &child_id).await?
        else {
            continue;
        };
        if !try_check_permissions(
            &child_id,
            org_id,
            user_id,
            "synthetics",
            "GET",
            Some(&folder),
            false,
            true,
            false,
        )
        .await?
        {
            return Ok(Some(child_id));
        }
    }
    Ok(None)
}

/// Parents the caller may see by name; the rest are counted, never named (§5.3 redaction).
async fn readable_parents(
    org_id: &str,
    user_id: &str,
    parents: Vec<infra::table::synthetics_refs::ParentRef>,
) -> Result<(Vec<serde_json::Value>, usize), openobserve_core::authz::unavailable::AuthzUnavailable>
{
    #[cfg(not(feature = "enterprise"))]
    let _ = (org_id, user_id);
    let mut references = Vec::new();
    #[cfg(feature = "enterprise")]
    let mut hidden = 0;
    #[cfg(not(feature = "enterprise"))]
    let hidden = 0;
    for parent in parents {
        #[cfg(feature = "enterprise")]
        if !try_check_permissions(
            &parent.id,
            org_id,
            user_id,
            "synthetics",
            "GET",
            Some(&parent.folder_id),
            false,
            true,
            false,
        )
        .await?
        {
            hidden += 1;
            continue;
        }
        references.push(serde_json::json!({
            "id": parent.id,
            "name": parent.name,
            "folder_id": parent.folder_id,
        }));
    }
    Ok((references, hidden))
}

/// Adds `undefined_placeholders` to every readable parent; an empty list means it defines them all.
fn stamp_undefined_placeholders(
    references: &mut [serde_json::Value],
    definitions: &std::collections::HashMap<String, config::meta::synthetics::Synthetic>,
    names: &std::collections::BTreeSet<String>,
    shared: &openobserve_synthetics::service::composition::SharedTier,
) {
    use openobserve_synthetics::service::composition;
    for reference in references.iter_mut() {
        let undefined = reference
            .get("id")
            .and_then(serde_json::Value::as_str)
            .and_then(|id| definitions.get(id))
            .map(|parent| composition::undefined_for_check(parent, names, shared))
            .unwrap_or_default();
        reference["undefined_placeholders"] = serde_json::json!(undefined);
    }
}

fn composition_conflict(
    code: &str,
    message: &str,
    references: Vec<serde_json::Value>,
    hidden: usize,
) -> Response {
    (
        StatusCode::CONFLICT,
        Json(serde_json::json!({
            "code": code,
            "message": message,
            "references": references,
            "hidden_reference_count": hidden,
        })),
    )
        .into_response()
}

/// Maps a composition failure to HTTP, or returns the error back when it is not one.
async fn composition_error_response(
    org_id: &str,
    user_id: &str,
    e: anyhow::Error,
) -> Result<Response, anyhow::Error> {
    use openobserve_synthetics::service::composition::CompositionError as CE;
    let Some(ce) = e.downcast_ref::<CE>() else {
        return Err(e);
    };
    Ok(match ce {
        CE::Invalid(msg) => MetaHttpResponse::bad_request(format!("validation: {msg}")),
        CE::Lock(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({
                "code": "composition_lock_unavailable",
                "message": ce.to_string(),
            })),
        )
            .into_response(),
        CE::ReferencedBy(parents) => {
            let (references, hidden) =
                match readable_parents(org_id, user_id, parents.clone()).await {
                    Ok(readable) => readable,
                    Err(err) => return Ok(authz_outage_response(err)),
                };
            composition_conflict(
                "child_referenced",
                "this check is referenced by other checks; remove those references first",
                references,
                hidden,
            )
        }
        CE::ReferencedCannotHoldSubtest(parents) => {
            let (references, hidden) =
                match readable_parents(org_id, user_id, parents.clone()).await {
                    Ok(readable) => readable,
                    Err(err) => return Ok(authz_outage_response(err)),
                };
            composition_conflict(
                "referenced_check_cannot_hold_subtest",
                "this check is used as a subtest, so it cannot contain a subtest of its own",
                references,
                hidden,
            )
        }
    })
}

/// A blank override means no override.
fn normalized_template(template: Option<String>) -> Option<String> {
    template
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
}

/// A template override must name a user template that applies to synthetics; "" clears it.
async fn checked_template(
    org_id: &str,
    body: &mut config::meta::synthetics::Synthetic,
) -> Result<(), Response> {
    body.template = normalized_template(body.template.take());
    if let Some(name) = body.template.as_deref() {
        openobserve_core::alerts::templates::check_binding(
            org_id,
            name,
            config::meta::alerts::notification_kind::NotificationKind::Synthetics,
        )
        .await
        .map_err(|e| MetaHttpResponse::bad_request(e.as_str()))?;
    }
    Ok(())
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "CreateSynthetic",
    summary = "Create a synthetic",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Folder ID to create the synthetic in"),
    ),
    request_body(content = config::meta::synthetics::Synthetic, description = "Synthetic definition", content_type = "application/json"),
    responses(
        (status = 200, description = "Created", content_type = "application/json", body = config::meta::synthetics::Synthetic),
        (status = 500, description = "Error",   content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Create a synthetic check. Set the top-level folder argument to the destination synthetics folder ID. Placement uses this argument."})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn create_synthetic(
    Path(org_id): Path<String>,
    Query(folder_query): Query<FolderQuery>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<config::meta::synthetics::Synthetic>,
) -> Response {
    // The permission gate for POST /synthetics checks the `?folder=` query
    // param, so the destination folder MUST come from the same place —
    // otherwise a crafted body.folder_id could create a check in a folder
    // the user can't access (gate checks query, write used body). Make the
    // query authoritative and ignore any folder in the body, exactly like
    // regular alerts' create_alert (get_folder(query)). Default when absent.
    // (`mut` re-bind here, not in the signature, so the OSS build — where
    // this block is cfg'd out — doesn't warn about an unused `mut`.)
    let mut body = body;
    body.folder_id = folder_query
        .folder
        .filter(|f| !f.is_empty())
        .unwrap_or_else(|| config::meta::folder::DEFAULT_FOLDER.to_string());

    #[cfg(feature = "enterprise")]
    if let Err(response) =
        require_env_access(&org_id, &user_email.user_id, &body.environments).await
    {
        return response;
    }

    #[cfg(feature = "enterprise")]
    match caller_can_read_children(&org_id, &user_email.user_id, &body, None).await {
        Ok(None) => {}
        Ok(Some(child)) => {
            return MetaHttpResponse::forbidden(format!(
                "you do not have read access to check {child}"
            ));
        }
        Err(e) => {
            if let Some(outage) = openobserve_core::authz::unavailable::list_unavailable(&e) {
                return authz_outage_response(outage);
            }
            return MetaHttpResponse::error(
                StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                e.to_string(),
            )
            .into_response();
        }
    }

    if let Err(response) = checked_template(&org_id, &mut body).await {
        return response;
    }
    let created_by = user_email.user_id.as_str();
    match openobserve_synthetics::service::create_synthetic(&org_id, body, created_by).await {
        Ok(check) => {
            config::meta::audit::AuditChange::created(ObjectType::SyntheticsCheck, &check.id)
                .attach(MetaHttpResponse::json(check))
        }
        Err(e) => {
            if let Some(response) = secret_ref_error(&e) {
                return response;
            }
            let e = match composition_error_response(&org_id, &user_email.user_id, e).await {
                Ok(resp) => return resp,
                Err(e) => e,
            };
            let msg = e.to_string();
            if msg.starts_with("validation: ") {
                return MetaHttpResponse::bad_request(msg);
            }
            tracing::error!("[synthetics] create_synthetic: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
        }
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/{id}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "GetSynthetic",
    summary = "Get a synthetic by ID",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = config::meta::synthetics::Synthetic),
        (status = 404, description = "Not found"),
        (status = 500, description = "Error",   content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "get"}))
    )
)]
pub async fn get_synthetic(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    // get_by_id returns full decrypted credentials — requires write permission.
    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        try_check_permissions(
            &id,
            &org_id,
            &user_email.user_id,
            "synthetics",
            "PUT",
            None,
            false,
            true,
            false,
        )
        .await,
        "Forbidden",
    ) {
        return res;
    }
    match openobserve_synthetics::service::get_synthetic(&org_id, &id).await {
        Ok(Some(check)) => MetaHttpResponse::json(check),
        Ok(None) => MetaHttpResponse::not_found("check not found"),
        Err(e) => {
            tracing::error!("[synthetics] get_synthetic: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

/// The update body: a full check, except that an absent `template` keeps the stored override.
#[derive(Deserialize)]
pub struct SyntheticUpdate {
    #[serde(flatten)]
    check: config::meta::synthetics::Synthetic,
    /// Absent keeps the stored override; `null` or "" clears it; a name sets it.
    #[serde(default, deserialize_with = "double_option")]
    template: Option<Option<String>>,
}

/// `#[serde(default)]` alone decodes an explicit `null` to the outer `None`, losing "clear".
fn double_option<'de, D, T>(de: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Deserialize::deserialize(de).map(Some)
}

impl SyntheticUpdate {
    /// The check to save: the sent override, or the stored one when the field is absent.
    async fn into_check(
        self,
        stored: impl std::future::Future<Output = anyhow::Result<Option<String>>>,
    ) -> anyhow::Result<config::meta::synthetics::Synthetic> {
        let mut check = self.check;
        check.template = match self.template {
            Some(template) => template,
            None => stored.await?,
        };
        Ok(check)
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/synthetics/{id}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "UpdateSynthetic",
    summary = "Update a synthetic",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
        ("folder" = Option<String>, Query, description = "Current folder ID of the synthetic (for RBAC)"),
    ),
    request_body(content = config::meta::synthetics::Synthetic, description = "Updated synthetic definition. An absent `template` keeps the stored override; `null` or \"\" clears it.", content_type = "application/json"),
    responses(
        (status = 200, description = "Updated",   content_type = "application/json", body = config::meta::synthetics::Synthetic),
        (status = 403, description = "Forbidden"),
        (status = 404, description = "Not found"),
        (status = 500, description = "Error",     content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "update"}))
    )
)]
pub async fn update_synthetic(
    Path((org_id, id)): Path<(String, String)>,
    Query(_folder_query): Query<FolderQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(update): Json<SyntheticUpdate>,
) -> Response {
    // The stored override is read only after the permission checks pass.
    #[cfg(feature = "enterprise")]
    let body = &update.check;
    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        try_check_permissions(
            &id,
            &org_id,
            &user_email.user_id,
            "synthetics",
            "PUT",
            _folder_query.folder.as_deref(),
            false,
            true,
            false,
        )
        .await,
        "Forbidden",
    ) {
        return res;
    }

    // An update that changes folder_id is also a move, so the destination needs
    // its own check — the gate above only covers `?folder=`. Compared against the
    // stored folder because a plain edit round-trips the current one unchanged.
    #[cfg(feature = "enterprise")]
    if !body.folder_id.is_empty() {
        let current = openobserve_synthetics::service::folder_of(&org_id, &id)
            .await
            .ok()
            .flatten();
        if current.as_deref() != Some(body.folder_id.as_str())
            && let Err(res) = openobserve_core::authz::unavailable::require_permission(
                openobserve_core::auth::try_check_folder_write_permissions(
                    &org_id,
                    &user_email.user_id,
                    "synthetic_folder",
                    &body.folder_id,
                )
                .await,
                "Forbidden",
            )
        {
            return res;
        }
    }

    #[cfg(feature = "enterprise")]
    {
        let stored = match stored_environments(&org_id, &id).await {
            Ok(stored) => stored,
            Err(response) => return response,
        };
        if let Err(response) =
            require_update_env_access(&org_id, &user_email.user_id, &body.environments, &stored)
                .await
        {
            return response;
        }
    }

    #[cfg(feature = "enterprise")]
    match caller_can_read_children(&org_id, &user_email.user_id, body, Some(id.as_str())).await {
        Ok(None) => {}
        Ok(Some(child)) => {
            return MetaHttpResponse::forbidden(format!(
                "you do not have read access to check {child}"
            ));
        }
        Err(e) => {
            if let Some(outage) = openobserve_core::authz::unavailable::list_unavailable(&e) {
                return authz_outage_response(outage);
            }
            return MetaHttpResponse::error(
                StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                e.to_string(),
            )
            .into_response();
        }
    }

    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";

    let mut body = match update
        .into_check(openobserve_synthetics::service::template_of(&org_id, &id))
        .await
    {
        Ok(body) => body,
        Err(e) => {
            tracing::error!("[synthetics] update_synthetic: load stored template: {e}");
            return MetaHttpResponse::error(
                StatusCode::INTERNAL_SERVER_ERROR.as_u16(),
                e.to_string(),
            )
            .into_response();
        }
    };
    // A kept override is checked again, because its template can change after it was set.
    if let Err(response) = checked_template(&org_id, &mut body).await {
        return response;
    }
    match openobserve_synthetics::service::update_synthetic(&org_id, &id, body, user_id).await {
        Ok(check) => MetaHttpResponse::json(check),
        Err(e) => {
            if let Some(response) = secret_ref_error(&e) {
                return response;
            }
            let e = match composition_error_response(&org_id, user_id, e).await {
                Ok(resp) => return resp,
                Err(e) => e,
            };
            let msg = e.to_string();
            if msg.starts_with("validation: ") {
                return MetaHttpResponse::bad_request(msg);
            }
            if msg.contains("not found") {
                return MetaHttpResponse::not_found(msg);
            }
            tracing::error!("[synthetics] update_synthetic: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
        }
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/synthetics/{id}",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "DeleteSynthetic",
    summary = "Delete a synthetic",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
        ("folder" = Option<String>, Query, description = "Current folder ID of the synthetic (for RBAC)"),
    ),
    responses(
        (status = 200, description = "Deleted"),
        (status = 404, description = "Not found"),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "requires_confirmation": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "delete"}))
    )
)]
pub async fn delete_synthetic(
    Path((org_id, id)): Path<(String, String)>,
    Query(_folder_query): Query<FolderQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        try_check_permissions(
            &id,
            &org_id,
            &user_email.user_id,
            "synthetics",
            "DELETE",
            _folder_query.folder.as_deref(),
            false,
            true,
            false,
        )
        .await,
        "Forbidden",
    ) {
        return res;
    }
    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";

    match openobserve_synthetics::service::delete_synthetic(&org_id, &id).await {
        Ok(true) => MetaHttpResponse::ok("check deleted"),
        Ok(false) => MetaHttpResponse::not_found("check not found"),
        Err(e) => {
            let e = match composition_error_response(&org_id, user_id, e).await {
                Ok(resp) => return resp,
                Err(e) => e,
            };
            tracing::error!("[synthetics] delete_synthetic: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

#[utoipa::path(
    delete,
    path = "/{org_id}/synthetics",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "BulkDeleteSynthetics",
    summary = "Bulk delete synthetics",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Folder ID of the synthetics (for RBAC)"),
    ),
    request_body(content = BulkDeleteSyntheticsRequestBody, description = "IDs to delete", content_type = "application/json"),
    responses(
        (status = 200, description = "Deleted", content_type = "application/json", body = MetaHttpResponse),
        (status = 403, description = "Forbidden"),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_synthetics_bulk(
    Path(org_id): Path<String>,
    Query(_folder_query): Query<FolderQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    #[cfg(not(feature = "enterprise"))] Headers(_user_email): Headers<UserEmail>,
    Json(body): Json<BulkDeleteSyntheticsRequestBody>,
) -> Response {
    // The route gate checks only `?folder=`, so check each id against its stored folder.
    #[cfg(feature = "enterprise")]
    for id in &body.ids {
        let folder = match openobserve_synthetics::service::folder_of(&org_id, id).await {
            Ok(Some(folder)) => folder,
            Ok(None) => return MetaHttpResponse::forbidden("Forbidden"),
            Err(e) => return MetaHttpResponse::internal_error(e.to_string()),
        };
        if let Err(res) = require_permission(
            try_check_permissions(
                id,
                &org_id,
                &user_email.user_id,
                "synthetics",
                "DELETE",
                Some(&folder),
                false,
                true,
                false,
            )
            .await,
            "Forbidden",
        ) {
            return res;
        }
    }

    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";

    let mut deleted = Vec::new();
    let result = openobserve_synthetics::service::delete_synthetics_bulk(
        &org_id,
        &body.ids,
        _folder_query.folder.as_deref(),
        &mut deleted,
    )
    .await;
    let removed = deleted.iter().map(|id| (ObjectType::SyntheticsCheck, id));
    let change = bulk_change(&org_id, ChangeAction::Delete, removed);
    match result {
        Ok(_) => change.attach(MetaHttpResponse::ok("checks deleted")),
        Err(e) => {
            let e = match composition_error_response(&org_id, user_id, e).await {
                Ok(resp) => return resp,
                Err(e) => e,
            };
            tracing::error!("[synthetics] delete_synthetics_bulk: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

#[utoipa::path(
    patch,
    path = "/v2/{org_id}/synthetics/move",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "MoveSynthetics",
    summary = "Move synthetics to a different folder",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("folder" = Option<String>, Query, description = "Source folder ID (for RBAC)"),
    ),
    request_body(content = MoveSyntheticsRequestBody, description = "IDs and destination folder", content_type = "application/json"),
    responses(
        (status = 200, description = "Moved"),
        (status = 403, description = "Forbidden"),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "update"}))
    )
)]
pub async fn move_synthetics(
    Path(org_id): Path<String>,
    Query(_folder_query): Query<FolderQuery>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<MoveSyntheticsRequestBody>,
) -> Response {
    // RBAC: moving a check is a write — require PUT on each check being
    // moved (same shape get_synthetic/update use). Mirrors alerts'
    // move_to_folder check; without it a List+Delete-only role could move
    // checks between folders. The move route is bypass:true, so this
    // in-handler check is the only gate.
    #[cfg(feature = "enterprise")]
    for id in &body.synthetic_ids {
        if let Err(res) = require_permission(
            try_check_permissions(
                id,
                &org_id,
                &user_email.user_id,
                "synthetics",
                "PUT",
                None,
                false,
                true,
                false,
            )
            .await,
            "Forbidden",
        ) {
            return res;
        }
    }

    #[cfg(feature = "enterprise")]
    if let Err(res) = openobserve_core::authz::unavailable::require_permission(
        openobserve_core::auth::try_check_folder_write_permissions(
            &org_id,
            &user_email.user_id,
            "synthetic_folder",
            &body.dst_folder_id,
        )
        .await,
        "Forbidden",
    ) {
        return res;
    }

    match openobserve_synthetics::service::move_synthetics(
        &org_id,
        &body.synthetic_ids,
        &body.dst_folder_id,
    )
    .await
    {
        Ok(_) => MetaHttpResponse::ok("checks moved"),
        Err(e) => {
            tracing::error!("[synthetics] move_synthetics: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/synthetics/{id}/enable",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SetSyntheticEnabled",
    summary = "Enable or pause a synthetic",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
    ),
    request_body(content = Object, description = r#"{"enabled": true}"#, content_type = "application/json"),
    responses(
        (status = 200, description = "Success"),
        (status = 400, description = "Missing enabled field"),
        (status = 404, description = "Not found"),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "update"}))
    )
)]
pub async fn set_synthetic_enabled(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    Json(body): Json<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        try_check_permissions(
            &id,
            &org_id,
            &user_email.user_id,
            "synthetics",
            "PUT",
            None,
            false,
            true,
            false,
        )
        .await,
        "Forbidden",
    ) {
        return res;
    }
    let enabled = match body.get("enabled").and_then(|v| v.as_bool()) {
        Some(v) => v,
        None => return MetaHttpResponse::bad_request("missing boolean field 'enabled'"),
    };
    match openobserve_synthetics::service::set_synthetic_enabled(&org_id, &id, enabled).await {
        Ok(true) => MetaHttpResponse::ok(if enabled {
            "check enabled"
        } else {
            "check paused"
        }),
        Ok(false) => MetaHttpResponse::not_found("check not found"),
        Err(e) => {
            tracing::error!("[synthetics] set_synthetic_enabled: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/{id}/run",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "RunSyntheticNow",
    summary = "Trigger an immediate run of a synthetic",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
    ),
    responses(
        (status = 202, description = "Accepted — scheduler will fire within 5 seconds"),
        (status = 404, description = "Not found"),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"}))
    )
)]
pub async fn run_synthetic_now(
    Path((org_id, id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    if let Err(res) = require_permission(
        try_check_permissions(
            &id,
            &org_id,
            &user_email.user_id,
            "synthetics",
            "PUT",
            None,
            false,
            true,
            false,
        )
        .await,
        "Forbidden",
    ) {
        return res;
    }
    #[cfg(feature = "enterprise")]
    {
        let stored = match stored_environments(&org_id, &id).await {
            Ok(stored) => stored,
            Err(response) => return response,
        };
        if let Err(response) = require_env_access(&org_id, &user_email.user_id, &stored).await {
            return response;
        }
    }
    match openobserve_synthetics::service::run_synthetic_now(&org_id, &id).await {
        Ok(()) => (StatusCode::ACCEPTED, "").into_response(),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("not found") {
                return MetaHttpResponse::not_found(msg);
            }
            tracing::error!("[synthetics] run_synthetic_now: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
        }
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/{id}/referenced-by",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "GetSyntheticReferencedBy",
    summary = "Checks that embed this check as a subtest, redacted to those the caller can read",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("id" = String, Path, description = "Check ID"),
        ("placeholders" = Option<String>, Query, description = "Comma-separated placeholder names; each readable parent reports which of them it does not define"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"}))
    )
)]
pub async fn get_referenced_by(
    Path((org_id, id)): Path<(String, String)>,
    Query(query): Query<ReferencedByQuery>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let conn = infra::db::get_orm_client_ro().await;
    match infra::table::synthetics_refs::list_parents_with_definitions(conn, &org_id, &id).await {
        Ok((parents, definitions)) => {
            // Slugs, not KSUIDs — the UI links to `?folder=<slug>` like every other surface.
            let parents =
                openobserve_synthetics::service::composition::to_public_refs(parents).await;
            let (mut references, hidden) =
                match readable_parents(&org_id, &user_email.user_id, parents).await {
                    Ok(readable) => readable,
                    Err(err) => return authz_outage_response(err),
                };
            // After redaction only: evaluating first would leak unreadable parents through timing.
            if let Some(names) = query.placeholder_names() {
                let shared =
                    openobserve_synthetics::service::composition::load_shared_tier(conn, &org_id)
                        .await
                        .unwrap_or_default();
                stamp_undefined_placeholders(&mut references, &definitions, &names, &shared);
            }
            MetaHttpResponse::json(
                serde_json::json!({ "references": references, "hidden_reference_count": hidden }),
            )
        }
        Err(e) => {
            tracing::error!("[synthetics] get_referenced_by: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

// ── Job API (probe-facing, bypass RBAC, authenticated via o2syn_ token) ──────

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/jobs/resolve",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SyntheticsJobResolve",
    summary = "Resolve a job — probe fetches check config (authenticated via o2syn_ token)",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    security(("Authorization" = [])),
    request_body(content = Object, description = r#"{"job_id": 42}"#, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = openobserve_synthetics::job_api::ResolveResponse),
        (status = 404, description = "Job not found"),
        (status = 422, description = "Config error — the run is settled as failed and the probe stops"),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn job_resolve(
    Path(org_id): Path<String>,
    headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let caller = match authorize_job_caller(&headers, &org_id).await {
        Ok(caller) => caller,
        Err(resp) => return resp,
    };
    let req = match serde_json::from_value::<openobserve_synthetics::job_api::ResolveRequest>(body)
    {
        Ok(r) => r,
        Err(e) => {
            return MetaHttpResponse::bad_request(e.to_string());
        }
    };
    let req_job_id = req.job_id.clone();
    let presented = req.lease_token.clone();
    match openobserve_synthetics::job_api::resolve(req, &caller).await {
        Ok(resp) => MetaHttpResponse::json(resp),
        Err(e) => {
            if let Some(cfg_err) = e.downcast_ref::<openobserve_synthetics::job_api::ConfigError>()
            {
                return settle_config_error(&req_job_id, &caller, presented.as_ref(), cfg_err)
                    .await;
            }
            if let Some(response) = as_attempt_error_response(&e) {
                return response;
            }
            let msg = e.to_string();
            if msg.starts_with("forbidden") {
                return MetaHttpResponse::forbidden(msg);
            }
            if msg.contains("not found") {
                return MetaHttpResponse::not_found(msg);
            }
            tracing::error!("[synthetics] job_resolve: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
        }
    }
}

/// Settles the job as a config error: it alerts, is not billed, and tells the probe to stop.
async fn settle_config_error(
    job_id: &str,
    caller: &JobCaller,
    presented: Option<&PresentedLease>,
    err: &openobserve_synthetics::job_api::ConfigError,
) -> Response {
    let ack = openobserve_synthetics::job_api::AckRequest {
        job_id: job_id.to_owned(),
        lease_token: presented.cloned(),
        claimed_by: None,
        status: "error".to_owned(),
        response_time_ms: 0.0,
        error: Some(err.message.clone()),
        trigger_type: openobserve_synthetics::job_api::job_trigger_type(job_id).await,
        status_reason: Some(err.status_reason.to_owned()),
        attempts: 0,
        error_source: openobserve_synthetics::alerting::ERROR_SOURCE_CONFIG.to_owned(),
        steps_executed: 0,
        steps_defined: 0,
        browser_ms: 0,
        node_writes_result: true,
    };
    match process_ack(ack, caller).await {
        Ok(outcome) if !outcome.applied => attempt_error_response(&AttemptError::Superseded),
        Ok(_) => config_error_response(err),
        Err(e) => {
            tracing::error!(job_id, "[synthetics] job_resolve: config-error ack: {e}");
            // 5xx so the probe retries the resolve and the settlement runs again.
            MetaHttpResponse::internal_error(format!("config-error settlement failed: {e}"))
        }
    }
}

fn config_error_response(err: &openobserve_synthetics::job_api::ConfigError) -> Response {
    (
        StatusCode::UNPROCESSABLE_ENTITY,
        Json(serde_json::json!({
            "code": "config_error",
            "status_reason": err.status_reason,
            "message": err.message
        })),
    )
        .into_response()
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/jobs/lease",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SyntheticsJobLease",
    summary = "Lease a batch of jobs for a probe pool (authenticated via o2syn_ token)",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    security(("Authorization" = [])),
    request_body(content = Object, description = r#"{"pool": "aws-browser", "limit": 10}"#, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 500, description = "Error",   content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn job_lease(
    Path(org_id): Path<String>,
    headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let (token_id, token_location) = match authorize_probe(&headers, &org_id).await {
            Ok(token) => token,
            Err(resp) => return resp,
        };
        let req = match serde_json::from_value::<
            o2_enterprise::enterprise::synthetics::job_api::LeaseRequest,
        >(body)
        {
            Ok(r) => r,
            Err(e) => {
                return MetaHttpResponse::bad_request(e.to_string());
            }
        };
        match o2_enterprise::enterprise::synthetics::job_api::lease(
            req,
            &org_id,
            &token_id,
            token_location.as_deref(),
        )
        .await
        {
            Ok(resp) => MetaHttpResponse::json(resp),
            Err(e) => {
                let msg = e.to_string();
                if msg.starts_with("forbidden") {
                    return MetaHttpResponse::forbidden(msg);
                }
                tracing::error!("[synthetics] job_lease: {e}");
                MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg)
                    .into_response()
            }
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, headers, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/jobs/ack",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SyntheticsJobAck",
    summary = "Acknowledge a completed check — probe submits result (authenticated via o2syn_ token)",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    security(("Authorization" = [])),
    request_body(content = Object, description = r#"{"job_id": 42, "status": "up", "response_time_ms": 1200, "error": null}"#, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = JobAckAnswer),
        (status = 500, description = "Error",   content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false}))
    )
)]
pub async fn job_ack(
    Path(org_id): Path<String>,
    headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    use openobserve_synthetics::job_api::{AckBatchRequest, AckRequest};

    let caller = match authorize_job_caller(&headers, &org_id).await {
        Ok(caller) => caller,
        Err(resp) => return resp,
    };

    // Batch of rich acks: {"acks": [{...}, ...]}. Cadence is the sender's
    // choice — browser probe acks per execution (array of one), protocol
    // agents accumulate per lease cycle. The bare single-job shape stays
    // accepted for compatibility.
    if body.get("acks").is_some() {
        let req = match serde_json::from_value::<AckBatchRequest>(body) {
            Ok(r) => r,
            Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
        };
        if let JobCaller::Lease(principal) = &caller
            && req.acks.iter().any(|ack| ack.job_id != principal.job_id)
        {
            return MetaHttpResponse::error(StatusCode::UNAUTHORIZED, AttemptError::OtherJob)
                .into_response();
        }
        let mut results = Vec::with_capacity(req.acks.len());
        // One send for the WHOLE batch: `report_usage` spawns a task per call.
        let mut usage = Vec::new();
        for ack in req.acks {
            let job_id = ack.job_id.clone();
            match process_ack(ack, &caller).await {
                Ok(outcome) => {
                    let mut resp = outcome.response;
                    usage.append(&mut resp.usage_events);
                    results.push(serde_json::json!({
                        "job_id": job_id,
                        "ok": true,
                        "run_complete": resp.run_complete,
                    }));
                }
                Err(e) => {
                    if matches!(caller, JobCaller::Lease(_))
                        && let Some(response) = as_attempt_error_response(&e)
                    {
                        report_step_usage(usage);
                        return response;
                    }
                    // No response, so no events: `ack_complete` is what
                    // authorises a bill (spec §4.1 step 3c).
                    tracing::error!(job_id = %job_id, "[synthetics] job_ack: {e}");
                    results.push(serde_json::json!({
                        "job_id": job_id,
                        "ok": false,
                        "error": e.to_string(),
                    }));
                }
            }
        }
        report_step_usage(usage);
        return MetaHttpResponse::json(serde_json::json!({ "results": results }));
    }

    let req = match serde_json::from_value::<AckRequest>(body) {
        Ok(r) => r,
        Err(e) => {
            return MetaHttpResponse::bad_request(e.to_string());
        }
    };
    match process_ack(req, &caller).await {
        Ok(outcome) => {
            let mut resp = outcome.response;
            report_step_usage(std::mem::take(&mut resp.usage_events));
            MetaHttpResponse::json(resp)
        }
        Err(e) => {
            if let Some(response) = as_attempt_error_response(&e) {
                return response;
            }
            let msg = e.to_string();
            if msg.starts_with("forbidden") {
                return MetaHttpResponse::forbidden(msg);
            }
            tracing::error!("[synthetics] job_ack: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
        }
    }
}

/// Emits the synthetics step-billing usage rows an ack produced — SPEC §4.1
/// step 3g.
///
/// Deliberately NOT a `OnceCell` callback from `openobserve_synthetics::init()`:
/// `init()` runs only under `if LOCAL_NODE.is_scheduler()` while acks are served
/// on API nodes, so the cell would be unset and the emit silently do nothing (F6).
///
/// Fail-open: `report_usage` spawns and returns, and a probe that did its work
/// is owed its 200 whether or not the usage queue accepted the row.
///
/// Deliberately branchless — an empty-vector early return is unreachable from a
/// unit test, so a mutation turning it into "never send" survived once here.
fn report_step_usage(usage: Vec<config::meta::self_reporting::usage::UsageData>) {
    record_step_usage_metrics(&usage);
    usage_reporting::report_usage(usage);
}

/// SPEC §9B.1 rows 1-5 — the Prometheus half of the step-billing signals.
///
/// A deliberate SECOND copy of four numbers the usage stream already carries
/// (the stream stays the invoice's source of truth). `report_usage` returns
/// `()`, so comparing this counter against the stream is the only thing that
/// detects the fire-and-forget path losing rows; a counter at zero means nothing
/// reached this function at all.
///
/// It cannot see failures AFTER the hand-off — a queue rejecting every row still
/// advances it. Those are `zo_usage_enqueue_failures_total`, counted in
/// `usage_reporting::publish_usage`, which does get a `Result` back.
fn record_step_usage_metrics(usage: &[config::meta::self_reporting::usage::UsageData]) {
    use config::meta::self_reporting::usage::UsageEvent;

    for row in usage {
        // `size` is the count itself (§4.2), `f64` on the wire against a `u64`
        // counter. Every producer today is a widened `u32`/`u64`, so the floor
        // guards a future negative one, not a case that fires now.
        let size = if row.size > 0.0 { row.size as u64 } else { 0 };
        match row.event {
            // §4.3's executed/defined ratio is one PromQL division only if these share a counter.
            UsageEvent::SyntheticsBrowserSteps
            | UsageEvent::SyntheticsProtocolSteps
            | UsageEvent::_SyntheticsStepsDefined => {
                config::metrics::SYNTHETICS_STEPS_TOTAL
                    .with_label_values(&[row.org_id.as_str(), row.event.to_string().as_str()])
                    .inc_by(size);
            }
            // Milliseconds, so its own counter — see the metric's own note.
            UsageEvent::_SyntheticsBrowserMs => {
                config::metrics::SYNTHETICS_BROWSER_MS_TOTAL
                    .with_label_values(&[row.org_id.as_str()])
                    .inc_by(size);
            }
            // A NEW synthetics event is silently uncounted until it is added above.
            _ => {}
        }
    }
}

/// Runs one job ack through the enterprise service plus the per-ack side effects
/// (telemetry, run-complete notification). Shared by both forms of `job_ack`.
async fn process_ack(
    req: openobserve_synthetics::job_api::AckRequest,
    caller: &JobCaller,
) -> anyhow::Result<openobserve_synthetics::job_api::AckOutcome> {
    let status = req.status.clone();
    let response_time_ms = req.response_time_ms;
    #[cfg(feature = "enterprise")]
    let error_source = req.error_source.clone();
    let checked_at = config::utils::time::now_micros();

    let outcome = openobserve_synthetics::job_api::ack_attempt(req, caller).await?;
    let resp = &outcome.response;
    // The probe's text after redaction: the request's own copy may hold a secret's value.
    let error = outcome.error.clone();

    // Emit trigger usage record for synthetics telemetry.
    usage_reporting::publish_triggers_usage(config::meta::self_reporting::usage::TriggerData {
        _timestamp: checked_at,
        org: resp.org_id.clone(),
        module: config::meta::self_reporting::usage::TriggerDataType::Synthetics,
        key: format!("{}/{}", resp.synthetics_name, resp.synthetics_id),
        start_time: checked_at,
        end_time: checked_at,
        status: if resp.suppressed_by.is_some() {
            config::meta::self_reporting::usage::RunOutcome::Suppressed
        } else {
            config::meta::self_reporting::usage::RunOutcome::Succeeded
        },
        downtime_id: resp.suppressed_by.clone(),
        success_response: Some(status.clone()),
        error: error.clone(),
        evaluation_took_in_secs: Some(response_time_ms / 1000.0),
        ..Default::default()
    });
    if resp.suppressed_by.is_some() {
        openobserve_core::alerts::alert::count_suppressed_run(&resp.org_id, "synthetics");
    }

    // Notify once per run, not once per job ack — and only when the check's own
    // `alert_if_fails` / `cooldown_mins` settings say so. This used to fire on
    // every completed run that had a destination, which is why `alert_if_fails:
    // 3` alerted on the first failure and a 30-minute cooldown sent thirty
    // notifications.
    #[cfg(feature = "enterprise")]
    let should_notify = !matches!(
        resp.alert,
        openobserve_synthetics::job_api::AlertDecision::Silent
    ) && resp.suppressed_by.is_none();
    // Enterprise-gated because alert *destinations* are: the dispatch it ends in
    // (the shared notification path) is not built in OSS. An OSS build
    // runs the check, records the run and serves the result — it just has
    // nowhere to send a notification, exactly as it has for alerts.
    #[cfg(feature = "enterprise")]
    if should_notify && !resp.destinations.is_empty() {
        let notification = openobserve_core::synthetics::CheckNotification::from_ack(
            resp,
            &status,
            error.clone(),
            error_source.clone(),
            checked_at,
        );
        tokio::spawn(async move {
            openobserve_core::synthetics::notify_check_result(notification).await;
        });
    }
    // The gap notices are about our side, so they go out whatever the run's own alert decided.
    #[cfg(feature = "enterprise")]
    if let Some(gap) = openobserve_core::synthetics::GapNotification::from_ack(resp) {
        tokio::spawn(async move {
            openobserve_core::synthetics::notify_gap(gap).await;
        });
    }
    Ok(outcome)
}

// ── Agent liveness API (probe-facing, authenticated via o2syn_ token) ────────

/// Resolves the org owning the `o2syn_` token in a Basic Authorization header.
/// The auth middleware has already validated the token; this recovers the org
/// for scoping, which the middleware does not propagate on probe paths.
/// `(org_id, token id, location)` of the `o2syn_` token in a Basic Authorization header.
async fn probe_token_record(
    headers: &axum::http::HeaderMap,
) -> Option<(String, String, Option<String>)> {
    let auth = headers
        .get(axum::http::header::AUTHORIZATION)?
        .to_str()
        .ok()?;
    let decoded = config::utils::base64::decode(auth.strip_prefix("Basic ")?).ok()?;
    let token = decoded.split_once(':')?.1;
    infra::table::synthetics_probe_tokens::find_global_bound(token)
        .await
        .ok()
        .flatten()
        .map(|(t, location)| (t.org_id, t.id, location))
}

async fn authorize_job_caller(
    headers: &axum::http::HeaderMap,
    org_id: &str,
) -> Result<JobCaller, Response> {
    let lease_token = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|header| header.to_str().ok())
        .and_then(config::utils::base64::basic_password)
        .filter(|token| token.starts_with(LEASE_TOKEN_PREFIX));
    if let Some(token) = lease_token {
        let lease = authenticate_lease(org_id, &token)
            .await
            .ok_or_else(|| MetaHttpResponse::unauthorized("invalid lease token"))?;
        if let Some(refusal) =
            crate::request::alerts::external_events::inactive_org_response(&lease.org).await
        {
            return Err(refusal);
        }
        return Ok(JobCaller::Lease(LeasePrincipal {
            org: lease.org,
            job_id: lease.job_id,
            attempt: lease.attempt,
            lease_sha256: lease.lease_sha256,
        }));
    }
    let (_, location) = authorize_probe(headers, org_id).await?;
    Ok(JobCaller::Probe {
        org: org_id.to_owned(),
        location,
    })
}

fn attempt_error_response(error: &AttemptError) -> Response {
    match error {
        AttemptError::NotFound => MetaHttpResponse::not_found(error),
        AttemptError::WrongOrg | AttemptError::KeyOutsideAttempt => {
            MetaHttpResponse::forbidden(error)
        }
        AttemptError::Unavailable => MetaHttpResponse::internal_error(error),
        AttemptError::OtherJob => {
            MetaHttpResponse::error(StatusCode::UNAUTHORIZED, error).into_response()
        }
        AttemptError::Superseded => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"code": "lease_superseded"})),
        )
            .into_response(),
        AttemptError::LeaseRequired => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"code": "lease_required"})),
        )
            .into_response(),
        AttemptError::LocationRequired => (
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({"code": "location_required"})),
        )
            .into_response(),
        AttemptError::BadRequest(message) => MetaHttpResponse::bad_request(message),
    }
}

fn as_attempt_error_response(e: &anyhow::Error) -> Option<Response> {
    e.downcast_ref::<AttemptError>().map(attempt_error_response)
}

/// A check save the secret store refused answers with the store's code.
fn secret_ref_error(e: &anyhow::Error) -> Option<Response> {
    #[cfg(feature = "enterprise")]
    {
        e.downcast_ref::<o2_enterprise::enterprise::secret_store::SecretError>()
            .map(|code| {
                openobserve_core::http::secret_ref_response(code.as_str(), &code.to_string())
            })
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = e;
        None
    }
}

/// Authorizes a probe request against the `{org_id}` in the path: the Basic
/// `o2syn_` token must exist and belong to that org. Returns the token's id when the
/// token org matches, Err(response) otherwise — this is the tenant boundary for
/// every probe-facing route (the org in the URL, the token's org, and the
/// job's org must all agree; the service layer enforces the last leg).
/// The location the token is bound to, if any, comes back with its id.
async fn authorize_probe(
    headers: &axum::http::HeaderMap,
    org_id: &str,
) -> Result<(String, Option<String>), Response> {
    match probe_token_record(headers).await {
        Some((token_org, token_id, location)) if token_org == org_id => {
            match crate::request::alerts::external_events::inactive_org_response(&token_org).await {
                Some(refusal) => Err(refusal),
                None => Ok((token_id, location)),
            }
        }
        Some(_) => Err(MetaHttpResponse::forbidden(
            "probe token does not belong to this org",
        )),
        None => Err(MetaHttpResponse::unauthorized("invalid probe token")),
    }
}

#[utoipa::path(
    post,
    path = "/synthetics/agent/register",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SyntheticsAgentRegister",
    summary = "Register a probe agent for a location (authenticated via o2syn_ token)",
    security(("Authorization" = [])),
    request_body(content = Object, description = r#"{"name": "dc1-agent-01", "location_id": "...", "version": "1.2.0", "capabilities": {"types": ["http"], "icmp": false}}"#, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 404, description = "Location not found"),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
)]
pub async fn agent_register(
    Path(org_id): Path<String>,
    headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let (token_id, token_location) = match authorize_probe(&headers, &org_id).await {
            Ok((token_id, location)) => (Some(token_id), location),
            Err(resp) => return resp,
        };
        let req = match serde_json::from_value::<
            o2_enterprise::enterprise::synthetics::agent::RegisterRequest,
        >(body)
        {
            Ok(r) => r,
            Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
        };
        match o2_enterprise::enterprise::synthetics::agent::register(
            req,
            &org_id,
            token_id,
            token_location.as_deref(),
        )
        .await
        {
            Ok(resp) => MetaHttpResponse::json(resp),
            Err(e) => {
                let msg = e.to_string();
                // A refusal may name a location, so it must not fall into the 404 match.
                if msg.starts_with("forbidden") {
                    return MetaHttpResponse::forbidden(msg);
                }
                if msg.contains("not found") || msg.contains("disabled") {
                    return MetaHttpResponse::not_found(msg);
                }
                tracing::error!("[synthetics] agent_register: {e}");
                MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg)
                    .into_response()
            }
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, headers, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/synthetics/agent/heartbeat",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SyntheticsAgentHeartbeat",
    summary = "Refresh an agent's liveness (authenticated via o2syn_ token)",
    security(("Authorization" = [])),
    request_body(content = Object, description = r#"{"agent_id": "..."}"#, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 404, description = "Agent not found"),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
)]
pub async fn agent_heartbeat(
    Path(org_id): Path<String>,
    headers: axum::http::HeaderMap,
    Json(body): Json<serde_json::Value>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(resp) = authorize_probe(&headers, &org_id).await {
            return resp;
        }
        let req = match serde_json::from_value::<
            o2_enterprise::enterprise::synthetics::agent::HeartbeatRequest,
        >(body)
        {
            Ok(r) => r,
            Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
        };
        match o2_enterprise::enterprise::synthetics::agent::heartbeat(req, &org_id).await {
            Ok(resp) => MetaHttpResponse::json(resp),
            Err(e) => {
                let msg = e.to_string();
                if msg.contains("not found") {
                    return MetaHttpResponse::not_found(msg);
                }
                tracing::error!("[synthetics] agent_heartbeat: {e}");
                MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg)
                    .into_response()
            }
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, headers, body);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// ── Locations CRUD ────────────────────────────────────────────────────────────

/// Maps a location service error onto the right HTTP status.
fn location_error_response(e: anyhow::Error) -> Response {
    let msg = e.to_string();
    if msg.starts_with("validation:") {
        MetaHttpResponse::bad_request(msg)
    } else if msg.starts_with("forbidden:") {
        MetaHttpResponse::forbidden(msg)
    } else if msg.contains("not found") {
        MetaHttpResponse::not_found(msg)
    } else {
        tracing::error!("[synthetics] locations: {msg}");
        MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/synthetics/locations",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "CreateSyntheticsLocation",
    summary = "Create a probe location (kind=public is root-only)",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(CreateLocationBody), description = "One location, or `locations` for a batch", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = CreateLocationAnswer),
        (status = 400, description = "Validation error"),
        (status = 403, description = "Public locations are root-only"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_location(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<serde_json::Value>,
) -> Response {
    use openobserve_synthetics::service::{CreateLocationRequest, create_location};

    let is_root = db::user::is_root_user(&user_email.user_id);

    // Batch shape: {"locations": [{...}, ...]} → per-item results, same
    // pattern as batch acks. Single-object shape stays unchanged.
    if body.get("locations").is_some() {
        #[derive(serde::Deserialize)]
        struct Batch {
            locations: Vec<CreateLocationRequest>,
        }
        let batch = match serde_json::from_value::<Batch>(body) {
            Ok(b) => b,
            Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
        };
        let mut results = Vec::with_capacity(batch.locations.len());
        for req in batch.locations {
            let label = req.label.clone();
            match create_location(&org_id, is_root, req).await {
                Ok(resp) => results.push(serde_json::json!({
                    "id": resp.location.id, "pool": resp.location.pool, "ok": true,
                })),
                Err(e) => results.push(serde_json::json!({
                    "label": label, "ok": false, "error": e.to_string(),
                })),
            }
        }
        return MetaHttpResponse::json(serde_json::json!({ "results": results }));
    }

    let req = match serde_json::from_value::<CreateLocationRequest>(body) {
        Ok(r) => r,
        Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
    };
    // Checked before creating, so an outage creates nothing rather than hiding the token.
    let can_deploy = match can_deploy_agents(&org_id, &user_email.user_id).await {
        Ok(can_deploy) => can_deploy,
        Err(err) => return authz_outage_response(err),
    };
    match create_location(&org_id, is_root, req).await {
        Ok(mut loc) => {
            if !can_deploy {
                loc.token = None;
                loc.install = None;
            }
            MetaHttpResponse::json(loc)
        }
        Err(e) => location_error_response(e),
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/{org_id}/synthetics/agent-setup",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "SyntheticsAgentSetup",
    summary = "Org-level private-agent setup: o2syn_ token + docker install template",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = o2_enterprise::enterprise::synthetics::service::AgentSetupResponse),
        (status = 500, description = "Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn agent_setup(Path(org_id): Path<String>) -> Response {
    #[cfg(feature = "enterprise")]
    {
        match o2_enterprise::enterprise::synthetics::service::agent_setup(&org_id).await {
            Ok(resp) => MetaHttpResponse::json(resp),
            Err(e) => {
                tracing::error!("[synthetics] agent_setup: {e}");
                MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                    .into_response()
            }
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = org_id;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

// ── Agent token management (list / rotate / revoke) ─────────────────────────

#[derive(Debug, Deserialize)]
pub struct CreateAgentTokenRequest {
    /// Operator-chosen name (e.g. per region/site). Required; must be unique in
    /// the org and not "default".
    pub name: String,
    /// A private location of the org; only a token bound to one leases checks holding secret refs.
    #[serde(default)]
    pub location_id: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct RotateAgentTokenRequest {
    /// Optional operator-chosen name (e.g. per region/agent). Omitted → a
    /// timestamped name.
    pub name: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct SetAgentTokenEnabledRequest {
    pub enabled: bool,
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/agent-tokens",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "ListSyntheticsAgentTokens",
    summary = "List the org's private-agent (o2syn_) tokens with their raw values",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 403, description = "Admin or Root role required"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_agent_tokens(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(resp) = require_org_admin(&org_id, &user_email.user_id).await {
        return resp;
    }
    match openobserve_synthetics::service::list_agent_tokens(&org_id).await {
        Ok(tokens) => token_response(serde_json::json!({ "tokens": tokens })),
        Err(e) => {
            tracing::error!("[synthetics] list_agent_tokens: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

pub async fn create_agent_token(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<CreateAgentTokenRequest>,
) -> Response {
    if let Err(resp) = require_org_admin(&org_id, &user_email.user_id).await {
        return resp;
    }
    match openobserve_synthetics::service::create_agent_token(
        &org_id,
        &body.name,
        &user_email.user_id,
        body.location_id.as_deref(),
    )
    .await
    {
        Ok(secret) => token_response(secret),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("already exists")
                || msg.contains("reserved")
                || msg.contains("required")
            {
                return MetaHttpResponse::bad_request(msg);
            }
            tracing::error!("[synthetics] create_agent_token: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
        }
    }
}

pub async fn rotate_agent_token(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<RotateAgentTokenRequest>,
) -> Response {
    if let Err(resp) = require_org_admin(&org_id, &user_email.user_id).await {
        return resp;
    }
    match openobserve_synthetics::service::rotate_agent_token(
        &org_id,
        body.name,
        &user_email.user_id,
    )
    .await
    {
        Ok(secret) => token_response(secret),
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("already exists") {
                return MetaHttpResponse::bad_request(msg);
            }
            tracing::error!("[synthetics] rotate_agent_token: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
        }
    }
}

pub async fn set_agent_token_enabled(
    Path((org_id, name)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<SetAgentTokenEnabledRequest>,
) -> Response {
    if let Err(resp) = require_org_admin(&org_id, &user_email.user_id).await {
        return resp;
    }
    match openobserve_synthetics::service::set_agent_token_enabled(&org_id, &name, body.enabled)
        .await
    {
        Ok(()) => {
            let state = if body.enabled { "enabled" } else { "disabled" };
            MetaHttpResponse::json(serde_json::json!({
                "message": format!("Token {state} successfully")
            }))
        }
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("not found") {
                MetaHttpResponse::not_found(msg)
            } else {
                MetaHttpResponse::bad_request(msg)
            }
        }
    }
}

pub async fn get_location(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    match openobserve_synthetics::service::location_detail(&org_id, &id).await {
        Ok(mut detail) => {
            match can_deploy_agents(&org_id, &user_email.user_id).await {
                Ok(true) => {}
                Ok(false) => detail.install = None,
                Err(err) => return authz_outage_response(err),
            }
            MetaHttpResponse::json(detail)
        }
        Err(e) => {
            let msg = e.to_string();
            if msg.contains("not found") {
                return MetaHttpResponse::not_found(msg);
            }
            tracing::error!("[synthetics] get_location: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), msg).into_response()
        }
    }
}

pub async fn update_location(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let is_root = db::user::is_root_user(&user_email.user_id);
    let req = match serde_json::from_value::<openobserve_synthetics::service::UpdateLocationRequest>(
        body,
    ) {
        Ok(r) => r,
        Err(e) => return MetaHttpResponse::bad_request(e.to_string()),
    };
    match openobserve_synthetics::service::update_location(&org_id, is_root, &id, req).await {
        Ok(loc) => MetaHttpResponse::json(loc),
        Err(e) => location_error_response(e),
    }
}

pub async fn delete_location(
    Path((org_id, id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let is_root = db::user::is_root_user(&user_email.user_id);
    match openobserve_synthetics::service::delete_location(&org_id, is_root, &id).await {
        Ok(()) => MetaHttpResponse::json(serde_json::json!({"deleted": true})),
        Err(e) => location_error_response(e),
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/synthetics/locations",
    context_path = "/api",
    tag = "Synthetics",
    operation_id = "ListSyntheticsLocations",
    summary = "List available probe locations",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = openobserve_synthetics::service::SyntheticsCapabilitiesV2),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Synthetics", "operation": "list"}))
    )
)]
pub async fn list_locations(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    // A direct grant on one check opens its editor, which needs every location to pick from.
    let listable = match listable_synthetics_folders(&org_id, &user_email.user_id, None, true).await
    {
        Ok(listable) => listable,
        Err(resp) => return resp,
    };
    #[cfg(not(feature = "enterprise"))]
    let listable = None;
    match openobserve_synthetics::service::list_locations_for_org(&org_id, listable).await {
        Ok(capabilities) => MetaHttpResponse::json(capabilities),
        Err(e) => {
            tracing::error!("[synthetics] list_locations: {e}");
            MetaHttpResponse::error(StatusCode::INTERNAL_SERVER_ERROR.as_u16(), e.to_string())
                .into_response()
        }
    }
}

#[cfg(test)]
mod tests {
    #[cfg(feature = "enterprise")]
    mod lease_retry {
        use axum::{Json, extract::Path, http::StatusCode};
        use config::meta::{
            folder::{Folder, FolderType},
            organization::OrganizationType,
            synthetics::{Synthetic, SyntheticType},
        };
        use infra::{
            db::get_orm_client_rw,
            table::{
                entity::synthetics_jobs::{ActiveModel, Entity},
                folders, organizations, synthetics_checks,
                synthetics_jobs::{LEASE_TOKEN_PREFIX, LeaseIssuer},
                synthetics_locations,
                synthetics_probe_tokens::token_sha256,
                synthetics_runs,
            },
        };
        use o2_enterprise::enterprise::secret_store::test_utils::{
            as_admin, licensed, local_secret, meta_store,
        };
        use sea_orm::{ActiveModelTrait, EntityTrait, Set};

        async fn public_location(org: &str) -> String {
            location_of_kind(org, synthetics_locations::KIND_PUBLIC).await
        }

        async fn location_of_kind(org: &str, kind: &str) -> String {
            let id = config::ider::ksuid();
            synthetics_locations::add(&synthetics_locations::SyntheticsLocationRecord {
                id: id.clone(),
                org_id: Some(org.into()),
                kind: kind.into(),
                provider: "agent".into(),
                region: "dc1".into(),
                label: "dc1".into(),
                pool: config::ider::ksuid(),
                enabled: true,
                created_at: 1,
                updated_at: 1,
            })
            .await
            .unwrap();
            id
        }

        async fn check_with_ref(org: &str, location: &str) -> Synthetic {
            check_with_ref_also_at(org, location, &[]).await
        }

        /// Validated at `location` only; `also_at` is added after, so a later location edit is
        /// what the resolve sees.
        async fn check_with_ref_also_at(
            org: &str,
            location: &str,
            also_at: &[String],
        ) -> Synthetic {
            let folder = Folder {
                folder_id: "default".into(),
                name: "default".into(),
                description: "default".into(),
                icon: None,
            };
            let (folder_id, ..) = folders::get_or_create(org, folder, FolderType::Synthetics)
                .await
                .unwrap();
            let check = Synthetic {
                id: config::ider::ksuid(),
                name: "lease-retry".into(),
                folder_id: folder_id.to_string(),
                check_type: SyntheticType::Http,
                target: "https://api.example.com/health".into(),
                locations: vec![location.to_owned()],
                config: serde_json::json!({
                    "method": "GET",
                    "follow_redirects": false,
                    "headers": [{"name": "X-Key", "value": "Bearer {{secrets.K}}"}],
                }),
                ..Default::default()
            };
            let conn = get_orm_client_rw().await;
            o2_enterprise::enterprise::synthetics::secret_refs::validate(
                conn,
                org,
                "owner@example.com",
                &check.id,
                &check,
            )
            .await
            .unwrap();
            let mut check = check;
            check.locations.extend_from_slice(also_at);
            synthetics_checks::create(conn, org, check, true)
                .await
                .unwrap()
        }

        /// A job the dispatcher leased, and the Basic header its runner sends; `withheld` when the
        /// dispatcher sent its runner no ingest token.
        async fn dispatched_job(
            org: &str,
            check: &Synthetic,
            location: &str,
            withheld: bool,
        ) -> (String, String) {
            let conn = get_orm_client_rw().await;
            let now = config::utils::time::now_micros();
            let (id, run_id) = (config::ider::ksuid(), config::ider::ksuid());
            synthetics_runs::insert_run(
                conn,
                synthetics_runs::InsertRunParams {
                    id: &run_id,
                    synthetics_id: &check.id,
                    org_id: org,
                    scheduled_ts: now,
                    trigger_type: "manual",
                    job_count: 1,
                    created_at: now,
                },
            )
            .await
            .unwrap();
            let token = format!("{LEASE_TOKEN_PREFIX}{id}.{}", "a".repeat(43));
            ActiveModel {
                id: Set(id.clone()),
                synthetics_id: Set(check.id.clone()),
                synthetics_name: Set(check.name.clone()),
                org_id: Set(org.into()),
                location: Set(location.into()),
                pool: Set("pool".into()),
                scheduled_ts: Set(now),
                valid_until: Set(now + 600_000_000),
                status: Set(1),
                claimed_at: Set(Some(now)),
                lease_expires_at: Set(Some(now + 600_000_000)),
                dispatch_attempts: Set(1),
                run_id: Set(run_id),
                steps_configured: Set(1),
                metadata: Set("{}".into()),
                lease_token_sha256: Set(Some(token_sha256(&token))),
                lease_issuer: Set(Some(LeaseIssuer::Dispatcher.as_str().into())),
                ..Default::default()
            }
            .insert(conn)
            .await
            .unwrap();
            if withheld {
                let leased = infra::table::synthetics_jobs::get_by_id(conn, &id)
                    .await
                    .unwrap()
                    .unwrap();
                openobserve_synthetics::job_api::record_ingest_withheld(
                    conn,
                    &leased,
                    Some(&token_sha256(&token)),
                )
                .await
                .unwrap();
            }
            let basic = config::utils::base64::encode(&format!("lease:{token}"));
            (id, format!("Basic {basic}"))
        }

        #[tokio::test]
        async fn a_failed_result_row_keeps_the_lease_valid_for_the_repeated_ack() {
            if !meta_store().await {
                return;
            }
            licensed(as_admin(failed_row_case())).await;
        }

        async fn failed_row_case() {
            let org = format!("lr_{}", config::ider::ksuid().to_lowercase());
            let _ = organizations::add(&org, &org, OrganizationType::Custom).await;
            let location = public_location(&org).await;
            local_secret(&org, "K", "lease-retry-val").await;
            let check = check_with_ref(&org, &location).await;

            // A runner the dispatcher handed the ingest token is never leased the ref's value.
            let (unstamped, auth) = dispatched_job(&org, &check, &location, false).await;
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(axum::http::header::AUTHORIZATION, auth.parse().unwrap());
            let token = headers[axum::http::header::AUTHORIZATION].to_str().unwrap();
            let lease = config::utils::base64::basic_password(token).unwrap();
            let refused = super::super::job_resolve(
                Path(org.clone()),
                headers,
                Json(serde_json::json!({"job_id": unstamped, "lease_token": lease})),
            )
            .await;
            assert_eq!(refused.status(), StatusCode::CONFLICT);

            let (job_id, auth) = dispatched_job(&org, &check, &location, true).await;
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(axum::http::header::AUTHORIZATION, auth.parse().unwrap());
            let token = headers[axum::http::header::AUTHORIZATION].to_str().unwrap();
            let lease = config::utils::base64::basic_password(token).unwrap();

            let resolved = super::super::job_resolve(
                Path(org.clone()),
                headers.clone(),
                Json(serde_json::json!({"job_id": job_id, "lease_token": lease})),
            )
            .await;
            assert_eq!(resolved.status(), StatusCode::OK);

            // The org has no ingest token, so the node cannot store the row.
            for _ in 0..2 {
                let acked = super::super::job_ack(
                    Path(org.clone()),
                    headers.clone(),
                    Json(serde_json::json!({"job_id": job_id, "status": "down"})),
                )
                .await;
                assert_eq!(acked.status(), StatusCode::INTERNAL_SERVER_ERROR);
                let row = Entity::find_by_id(&job_id)
                    .one(get_orm_client_rw().await)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(row.status, 1, "the lease still authenticates the repeat");
            }
        }

        #[tokio::test]
        async fn a_config_error_with_an_unstored_result_row_stays_retryable() {
            if !meta_store().await {
                return;
            }
            licensed(as_admin(config_error_case())).await;
        }

        async fn config_error_case() {
            let org = format!("ce_{}", config::ider::ksuid().to_lowercase());
            organizations::add(&org, &org, OrganizationType::Custom)
                .await
                .unwrap();
            let location = public_location(&org).await;
            let private = location_of_kind(&org, synthetics_locations::KIND_PRIVATE).await;
            local_secret(&org, "K", "config-error-val").await;
            // A ref on a check that also runs on a private agent is refused as a config error.
            let check = check_with_ref_also_at(&org, &location, &[private]).await;
            let (job_id, auth) = dispatched_job(&org, &check, &location, true).await;
            let mut headers = axum::http::HeaderMap::new();
            headers.insert(axum::http::header::AUTHORIZATION, auth.parse().unwrap());
            let token = headers[axum::http::header::AUTHORIZATION].to_str().unwrap();
            let lease = config::utils::base64::basic_password(token).unwrap();
            let request = serde_json::json!({"job_id": job_id, "lease_token": lease});

            let Ok(caller) = super::super::authorize_job_caller(&headers, &org).await else {
                panic!("the dispatched lease authenticates");
            };
            let refused = openobserve_synthetics::job_api::resolve(
                serde_json::from_value(request.clone()).unwrap(),
                &caller,
            )
            .await
            .err()
            .expect("the private location refuses the ref");
            let refused = refused
                .downcast_ref::<openobserve_synthetics::job_api::ConfigError>()
                .expect("a config error");
            assert_eq!(
                refused.status_reason,
                openobserve_synthetics::job_api::REASON_CONFIG_SECRET_REFUSED
            );
            assert!(
                refused
                    .message
                    .ends_with(config::meta::synthetics::SECRET_PRIVATE_LOCATION),
                "{}",
                refused.message
            );

            // The org has no ingest token, so the config-error result row is never stored.
            for _ in 0..2 {
                let resolved = super::super::job_resolve(
                    Path(org.clone()),
                    headers.clone(),
                    Json(request.clone()),
                )
                .await;
                assert_eq!(resolved.status(), StatusCode::INTERNAL_SERVER_ERROR);
                let body = axum::body::to_bytes(resolved.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let body = String::from_utf8_lossy(&body);
                assert!(
                    body.contains("config-error settlement failed")
                        && body.contains("no enabled ingest token"),
                    "{body}"
                );
                let row = Entity::find_by_id(&job_id)
                    .one(get_orm_client_rw().await)
                    .await
                    .unwrap()
                    .unwrap();
                assert_eq!(row.status, 1, "the job settles only once its row is stored");
            }
        }
    }

    use config::meta::self_reporting::usage::{UsageData, UsageEvent};
    use openobserve_synthetics::{
        job_api::{AckResponse, AlertDecision},
        service::composition::CompositionError as CE,
    };

    use super::{
        ReferencedByQuery, admit_listable, composition_error_response, lacks_listable_default,
        retain_listable, stamp_undefined_placeholders,
    };

    fn seed_token_caller(org_id: &str, email: &str, role: config::meta::user::UserRole) {
        use common::infra::config::{ORG_USERS, USERS};
        USERS.insert(
            email.to_string(),
            infra::table::users::UserRecord {
                email: email.to_string(),
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                is_root: false,
                password_ext: None,
                user_type: config::meta::user::UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        ORG_USERS.insert(
            format!("{org_id}/{email}"),
            infra::table::org_users::OrgUserRecord {
                email: email.to_string(),
                org_id: org_id.to_string(),
                role,
                token: String::new(),
                rum_token: None,
                created_at: 0,
                allow_static_token: false,
            },
        );
    }

    #[tokio::test]
    async fn only_an_admin_of_the_path_org_passes_the_agent_token_gate() {
        use config::meta::user::UserRole;
        let email = "gate-admin@agent-token.test";
        seed_token_caller("agent-token-own", email, UserRole::Admin);
        seed_token_caller("agent-token-other", email, UserRole::Editor);
        assert!(
            super::require_org_admin("agent-token-own", email)
                .await
                .is_ok()
        );
        let denied = super::require_org_admin("agent-token-other", email)
            .await
            .unwrap_err();
        assert_eq!(denied.status(), axum::http::StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn every_agent_token_handler_refuses_a_non_admin() {
        use axum::{Json, extract::Path, http::StatusCode};
        use config::meta::user::UserRole;
        use openobserve_api_common::extractors::Headers;

        let org = "agent-token-refuse";
        for (email, role) in [
            ("sa@agent-token.test", UserRole::ServiceAccount),
            ("viewer@agent-token.test", UserRole::Viewer),
            ("editor@agent-token.test", UserRole::Editor),
        ] {
            seed_token_caller(org, email, role);
            let path = || Path(org.to_string());
            let caller = || {
                Headers(crate::service::auth::UserEmail {
                    user_id: email.to_string(),
                })
            };
            let create = super::CreateAgentTokenRequest {
                name: "eu".to_string(),
                location_id: None,
            };
            let named = Path((org.to_string(), "eu".to_string()));
            let disable = super::SetAgentTokenEnabledRequest { enabled: false };
            let responses = [
                super::list_agent_tokens(path(), caller()).await,
                super::create_agent_token(path(), caller(), Json(create)).await,
                super::rotate_agent_token(path(), caller(), Json(Default::default())).await,
                super::set_agent_token_enabled(named, caller(), Json(disable)).await,
            ];
            for (i, resp) in responses.iter().enumerate() {
                assert_eq!(resp.status(), StatusCode::FORBIDDEN, "{email} handler {i}");
            }
        }
    }

    #[tokio::test]
    async fn admin_and_root_can_use_every_agent_token_handler() {
        use axum::{Json, extract::Path, http::StatusCode};
        use config::meta::user::UserRole;
        use openobserve_api_common::extractors::Headers;

        std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
        let root = "root@agent-token.test";
        seed_token_caller(config::DEFAULT_ORG, root, UserRole::Root);
        let admin = "admin@agent-token.test";
        let now = config::utils::time::now_micros();
        for (email, org) in [
            (admin, format!("agent-token-admin-{now}")),
            (root, format!("agent-token-root-{now}")),
        ] {
            if email == admin {
                seed_token_caller(&org, email, UserRole::Admin);
            }
            let path = || Path(org.clone());
            let caller = || {
                Headers(crate::service::auth::UserEmail {
                    user_id: email.to_string(),
                })
            };
            let create = super::CreateAgentTokenRequest {
                name: "eu".to_string(),
                location_id: None,
            };
            let named = Path((org.clone(), "eu".to_string()));
            let disable = super::SetAgentTokenEnabledRequest { enabled: false };
            let responses = [
                super::create_agent_token(path(), caller(), Json(create)).await,
                super::rotate_agent_token(path(), caller(), Json(Default::default())).await,
                super::set_agent_token_enabled(named, caller(), Json(disable)).await,
                super::list_agent_tokens(path(), caller()).await,
            ];
            for (i, resp) in responses.iter().enumerate() {
                assert_eq!(resp.status(), StatusCode::OK, "{email} handler {i}");
                // The toggle, at index 2, answers no token.
                let cache = resp.headers().get(axum::http::header::CACHE_CONTROL);
                assert_eq!(
                    cache.is_some_and(|v| v == "no-store"),
                    i != 2,
                    "handler {i}"
                );
            }
            let tokens = openobserve_synthetics::service::list_agent_tokens(&org)
                .await
                .unwrap();
            assert_eq!(tokens.len(), 2, "{email}");
            assert!(tokens.iter().any(|t| t.name == "eu" && !t.enabled));
        }
    }

    #[test]
    fn the_ack_handler_stores_and_sends_only_the_redacted_error() {
        let source = include_str!("mod.rs");
        let (_, body) = source
            .split_once("\nasync fn process_ack(")
            .expect("process_ack");
        let (body, _) = body.split_once("\n}").unwrap();
        let raw_error = body.replace("req.error_source", "");
        assert!(
            !raw_error.contains("req.error"),
            "the probe's raw error text is never used"
        );
        assert!(body.contains("outcome.error"));
    }

    /// An update body as a client sends it; `template` is left out when `None`.
    fn update_body(template: Option<serde_json::Value>) -> super::SyntheticUpdate {
        let check = config::meta::synthetics::Synthetic {
            name: "login-check".to_string(),
            destinations: vec!["slack-ops".to_string()],
            ..Default::default()
        };
        let mut value = serde_json::to_value(check).unwrap();
        let fields = value.as_object_mut().unwrap();
        fields.remove("template");
        if let Some(template) = template {
            fields.insert("template".to_string(), template);
        }
        serde_json::from_value(value).unwrap()
    }

    async fn resolved(body: super::SyntheticUpdate) -> Option<String> {
        let check = body
            .into_check(async { Ok(Some("ops-short".to_string())) })
            .await
            .unwrap();
        // The rest of the check still reaches the save.
        assert_eq!(check.name, "login-check");
        assert_eq!(check.destinations, ["slack-ops"]);
        check.template
    }

    #[tokio::test]
    async fn an_update_without_template_keeps_the_stored_override() {
        let body = update_body(None);
        assert_eq!(body.template, None);
        assert_eq!(resolved(body).await.as_deref(), Some("ops-short"));
    }

    #[test]
    fn a_raw_update_body_reads_the_same_as_a_plain_check() {
        // An alias, an unknown field and nested config, as raw JSON a client sends.
        let raw = r#"{
            "name": "login-check", "type": "http", "target": "https://example.com",
            "config": {"headers": {"a": [1, 2]}}, "frequency": {"type": "minutes", "interval": 5},
            "locations": ["us-east-1"], "enabled": true, "destinations": ["slack-ops"],
            "cooldown_secs": 7, "client_metadata": {"x": 1}, "template": "ops-long"
        }"#;
        let update: super::SyntheticUpdate = serde_json::from_str(raw).unwrap();
        let plain: config::meta::synthetics::Synthetic = serde_json::from_str(raw).unwrap();
        assert_eq!(update.template, Some(Some("ops-long".to_string())));
        assert_eq!(update.check.template, None);
        let mut plain = serde_json::to_value(plain).unwrap();
        plain.as_object_mut().unwrap().remove("template");
        assert_eq!(serde_json::to_value(update.check).unwrap(), plain);
    }

    #[tokio::test]
    async fn an_update_with_null_template_clears_the_override() {
        let body = update_body(Some(serde_json::Value::Null));
        assert_eq!(body.template, Some(None));
        assert_eq!(resolved(body).await, None);
    }

    #[tokio::test]
    async fn an_update_with_empty_template_clears_the_override() {
        let template = resolved(update_body(Some(serde_json::json!("")))).await;
        assert_eq!(template.as_deref(), Some(""));
        // checked_template turns "" into no override before the save.
        assert_eq!(super::normalized_template(template), None);
        assert_eq!(
            super::normalized_template(Some(" ops-short ".to_string())).as_deref(),
            Some("ops-short")
        );
        assert_eq!(super::normalized_template(Some("   ".to_string())), None);
    }

    #[tokio::test]
    async fn an_update_with_a_template_sets_it_without_reading_the_stored_one() {
        let body = update_body(Some(serde_json::json!("ops-long")));
        assert_eq!(body.template, Some(Some("ops-long".to_string())));
        let check = body
            .into_check(async { panic!("a sent template must not load the stored one") })
            .await
            .unwrap();
        assert_eq!(check.template.as_deref(), Some("ops-long"));
    }

    #[tokio::test]
    async fn a_failed_stored_read_fails_the_update() {
        let body = update_body(None);
        let result = body
            .into_check(async { Err(anyhow::anyhow!("db down")) })
            .await;
        assert!(result.is_err());
    }

    #[test]
    fn listing_needs_a_listable_folder_and_shows_only_listable_ones() {
        let team = || Some(vec!["team".to_string()]);
        assert_eq!(admit_listable(None, None, false), Ok(None));
        assert_eq!(admit_listable(None, Some("any"), false), Ok(None));
        assert_eq!(admit_listable(team(), None, false), Ok(team()));
        assert_eq!(admit_listable(team(), Some("team"), false), Ok(team()));
        assert!(admit_listable(team(), Some("default"), false).is_err());
        assert!(admit_listable(Some(vec![]), None, false).is_err());
        // Locations admit an empty set: an editor opened by a check grant needs the picker.
        assert_eq!(admit_listable(Some(vec![]), None, true), Ok(Some(vec![])));
        assert_eq!(admit_listable(team(), None, true), Ok(team()));

        let folders = || {
            ["default", "team"].map(|id| config::meta::folder::Folder {
                folder_id: id.to_string(),
                ..Default::default()
            })
        };
        let ids = |listable: Option<&[String]>| {
            retain_listable(folders().into(), listable)
                .into_iter()
                .map(|folder| folder.folder_id)
                .collect::<Vec<_>>()
        };
        assert_eq!(ids(None), ["default", "team"]);
        assert_eq!(ids(team().as_deref()), ["team"]);

        let all = folders();
        let only_team = &all[1..];
        let with_default = Some(vec!["default".to_string()]);
        assert!(lacks_listable_default(only_team, None));
        assert!(lacks_listable_default(only_team, with_default.as_deref()));
        assert!(!lacks_listable_default(only_team, team().as_deref()));
        assert!(!lacks_listable_default(&all, None));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_runs_event_follows_the_alerting_decision() {
        use config::meta::alerts::notification_kind::NotificationEvent;
        assert_eq!(
            openobserve_core::synthetics::check_event(true, false, false),
            NotificationEvent::Resolved
        );
        assert_eq!(
            openobserve_core::synthetics::check_event(false, true, false),
            NotificationEvent::Informational
        );
        assert_eq!(
            openobserve_core::synthetics::check_event(false, false, true),
            NotificationEvent::Informational
        );
        assert_eq!(
            openobserve_core::synthetics::check_event(false, false, false),
            NotificationEvent::Firing
        );
    }

    async fn mapped(e: CE) -> (u16, serde_json::Value) {
        let resp = composition_error_response("acme", "u@x", anyhow::Error::new(e))
            .await
            .expect("a CompositionError always maps");
        let status = resp.status().as_u16();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, serde_json::from_slice(&bytes).unwrap_or_default())
    }

    #[tokio::test]
    async fn every_composition_error_maps_to_its_status_and_code() {
        let (status, body) = mapped(CE::Lock("down".into())).await;
        assert_eq!(
            (status, body["code"].as_str()),
            (503, Some("composition_lock_unavailable"))
        );
        let (status, _) = mapped(CE::Invalid("bad".into())).await;
        assert_eq!(status, 400);
        let (status, body) = mapped(CE::ReferencedBy(Vec::new())).await;
        assert_eq!(
            (status, body["code"].as_str()),
            (409, Some("child_referenced"))
        );
        let (status, body) = mapped(CE::ReferencedCannotHoldSubtest(Vec::new())).await;
        assert_eq!(
            (status, body["code"].as_str()),
            (409, Some("referenced_check_cannot_hold_subtest"))
        );
        assert!(
            composition_error_response("acme", "u@x", anyhow::anyhow!("other"))
                .await
                .is_err()
        );
    }

    fn ack_response(usage_events: Vec<UsageData>) -> AckResponse {
        AckResponse {
            run_complete: false,
            run_status: None,
            job_count: 1,
            org_id: "acme".to_string(),
            job_id: "job_1".to_string(),
            run_id: "run_1".to_string(),
            synthetics_id: "chk_1".to_string(),
            synthetics_name: "checkout".to_string(),
            synthetic_type: "browser".to_string(),
            target: "https://example.com".to_string(),
            destinations: Vec::new(),
            location: "us-east-1".to_string(),
            pool: "aws-browser".to_string(),
            trigger_type: "scheduled".to_string(),
            alert: AlertDecision::Silent,
            status_reason: None,
            consecutive_failures: 0,
            failing_locations: Vec::new(),
            passing_locations: Vec::new(),
            failing_environments: Vec::new(),
            usage_events,
            suppressed_by: None,
            coverage: None,
            gap_notice: None,
            template: None,
        }
    }

    fn steps(size: f64) -> UsageData {
        UsageData {
            event: UsageEvent::SyntheticsBrowserSteps,
            size,
            ..UsageData::init_for_reflection()
        }
    }

    /// SPEC §4.1 step 3g. A batch is one probe's lease cycle: every ack in it
    /// that billed must be reported, in order, in ONE send. An ack that ERRORED
    /// contributes nothing — it produced no `AckResponse`, and `ack_complete` is
    /// what authorises a bill (§4.1 step 3c).
    #[test]
    fn a_batch_reports_the_usage_of_every_ack_in_it() {
        let batch: Vec<anyhow::Result<AckResponse>> = vec![
            Ok(ack_response(vec![steps(14.0), steps(14.0)])),
            Err(anyhow::anyhow!("job not found")),
            // A private-venue or duplicate ack: succeeded, billed nothing.
            Ok(ack_response(Vec::new())),
            Ok(ack_response(vec![steps(28.0)])),
        ];

        let mut usage = Vec::new();
        for mut resp in batch.into_iter().flatten() {
            usage.append(&mut resp.usage_events);
        }

        assert_eq!(
            usage.iter().map(|u| u.size).collect::<Vec<_>>(),
            vec![14.0, 14.0, 28.0],
            "every billed ack in the batch, in order, and nothing from the errored one"
        );
    }

    // SPEC §9B.1 rows 1-5. Deterministic without a mutex: these counters are
    // labelled per org, so each test reads back only the label values it wrote.

    /// The four counts one ack can carry, read back from the labelled counters.
    fn recorded(org: &str) -> (u64, u64, u64, u64) {
        let steps = |event: &str| {
            config::metrics::SYNTHETICS_STEPS_TOTAL
                .with_label_values(&[org, event])
                .get()
        };
        (
            steps("SyntheticsBrowserSteps"),
            steps("SyntheticsProtocolSteps"),
            steps("_SyntheticsStepsDefined"),
            config::metrics::SYNTHETICS_BROWSER_MS_TOTAL
                .with_label_values(&[org])
                .get(),
        )
    }

    /// Reached through a function pointer so these calls do not count towards
    /// `the_emit_hand_off_counts_what_it_sends`, which counts call sites by name.
    fn record(usage: &[UsageData]) {
        let record_metrics: fn(&[UsageData]) = super::record_step_usage_metrics;
        record_metrics(usage);
    }

    fn usage_row(org: &str, event: UsageEvent, size: f64) -> UsageData {
        UsageData {
            org_id: org.to_string(),
            org_name: None,
            event,
            size,
            ..UsageData::init_for_reflection()
        }
    }

    /// **§9B.1 rows 1, 2, 3 and 5.** Every count lands under its own label, and
    /// under the right one.
    ///
    /// The three sizes differ deliberately: §4.3's `executed / defined` recorded
    /// upside down is what two equal numbers would hide.
    #[test]
    fn the_emit_counters_record_each_count_under_its_own_label() {
        let org = "o9b1-billable";
        let before = recorded(org);

        record(&[
            usage_row(org, UsageEvent::SyntheticsBrowserSteps, 4.0),
            usage_row(org, UsageEvent::_SyntheticsStepsDefined, 14.0),
            usage_row(org, UsageEvent::_SyntheticsBrowserMs, 9_100.0),
        ]);

        let after = recorded(org);
        assert_eq!(after.0 - before.0, 4, "browser steps");
        assert_eq!(after.1 - before.1, 0, "this ack carried no protocol steps");
        assert_eq!(after.2 - before.2, 14, "defined steps");
        assert_eq!(after.3 - before.3, 9_100, "browser milliseconds");
    }

    /// **§9B.1 row 4.** Browser and protocol steps meter at different rates; folding hides the mix.
    #[test]
    fn both_step_events_reach_the_step_counter() {
        let org = "o9b1-both";
        let before = recorded(org);

        record(&[
            usage_row(org, UsageEvent::SyntheticsBrowserSteps, 4.0),
            usage_row(org, UsageEvent::SyntheticsProtocolSteps, 9.0),
        ]);

        let after = recorded(org);
        assert_eq!(after.0 - before.0, 4, "browser steps");
        assert_eq!(after.1 - before.1, 9, "protocol steps");
    }

    /// Milliseconds and steps are different units, so `browser_ms` must never
    /// reach the step counter: dashboards sum a counter across its label values,
    /// and here that would read as "this org executed nine thousand steps".
    #[test]
    fn browser_milliseconds_never_reach_the_step_counter() {
        let org = "o9b1-units";
        let before = recorded(org);

        record(&[usage_row(org, UsageEvent::_SyntheticsBrowserMs, 9_100.0)]);

        let after = recorded(org);
        assert_eq!((after.0, after.1, after.2), (before.0, before.1, before.2));
        // …nor under a `_SyntheticsBrowserMs` label value of the step counter,
        // which `recorded` does not read but a dashboard summing the family does.
        assert_eq!(
            config::metrics::SYNTHETICS_STEPS_TOTAL
                .with_label_values(&[org, "_SyntheticsBrowserMs"])
                .get(),
            0,
        );
        assert_eq!(after.3 - before.3, 9_100);
    }

    /// `report_usage` is shared with every other billed dimension, so a row that
    /// is not one of §4.2's four must contribute nothing rather than open a label
    /// value named after it. The foreign event's OWN label value is asserted, not
    /// just the four: reading only the four let a mutant that dropped the `match`
    /// pass, counting every row under its own event name.
    #[test]
    fn a_non_synthetics_row_is_not_counted_as_steps() {
        let org = "o9b1-foreign";
        let before = recorded(org);
        let foreign = |event: UsageEvent| {
            config::metrics::SYNTHETICS_STEPS_TOTAL
                .with_label_values(&[org, event.to_string().as_str()])
                .get()
        };

        record(&[
            usage_row(org, UsageEvent::Ingestion, 1_000.0),
            usage_row(org, UsageEvent::AiCredits, 5.0),
        ]);

        assert_eq!(
            recorded(org),
            before,
            "none of the four synthetics counts moved"
        );
        for event in [UsageEvent::Ingestion, UsageEvent::AiCredits] {
            assert_eq!(
                foreign(event),
                0,
                "{event} opened a label value on the synthetics step counter",
            );
        }
    }

    /// Counting is per org — A1 asks about THIS org's drift from its own
    /// trailing baseline, which an aggregate cannot answer.
    #[test]
    fn each_org_is_counted_separately() {
        let (a, b) = ("o9b1-org-a", "o9b1-org-b");
        let (before_a, before_b) = (recorded(a), recorded(b));

        record(&[
            usage_row(a, UsageEvent::SyntheticsBrowserSteps, 3.0),
            usage_row(b, UsageEvent::SyntheticsBrowserSteps, 7.0),
        ]);

        assert_eq!(recorded(a).0 - before_a.0, 3);
        assert_eq!(recorded(b).0 - before_b.0, 7);
    }

    fn parent_defining(id: &str, names: &[&str]) -> config::meta::synthetics::Synthetic {
        config::meta::synthetics::Synthetic {
            id: id.into(),
            check_type: config::meta::synthetics::SyntheticType::Browser,
            variables: names
                .iter()
                .map(|n| config::meta::synthetics::SyntheticVariable {
                    name: (*n).into(),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    #[test]
    fn no_parameter_means_no_breakage_evaluation() {
        assert!(ReferencedByQuery::default().placeholder_names().is_none());
        assert!(
            ReferencedByQuery {
                placeholders: Some(" , ".into()),
            }
            .placeholder_names()
            .is_none()
        );
    }

    #[test]
    fn only_the_parents_that_fail_to_define_a_name_report_it() {
        let names = ReferencedByQuery {
            placeholders: Some("PROMO_CODE, REGION".into()),
        }
        .placeholder_names()
        .unwrap();
        let definitions = std::collections::HashMap::from([
            (
                "p1".to_string(),
                parent_defining("p1", &["PROMO_CODE", "REGION"]),
            ),
            ("p2".to_string(), parent_defining("p2", &["REGION"])),
        ]);
        // Only readable parents reach here; a hidden one is never in the list to be stamped.
        let mut references = vec![
            serde_json::json!({ "id": "p1", "name": "one", "folder_id": "f" }),
            serde_json::json!({ "id": "p2", "name": "two", "folder_id": "f" }),
        ];
        stamp_undefined_placeholders(
            &mut references,
            &definitions,
            &names,
            &openobserve_synthetics::service::composition::SharedTier::default(),
        );
        assert_eq!(
            references[0]["undefined_placeholders"],
            serde_json::json!([])
        );
        assert_eq!(
            references[1]["undefined_placeholders"],
            serde_json::json!(["PROMO_CODE"])
        );
    }
}
