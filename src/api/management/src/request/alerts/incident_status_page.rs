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

#[cfg(feature = "enterprise")]
use axum::{Json, http::HeaderMap, response::IntoResponse};
use axum::{
    extract::{Path, Request},
    response::Response,
};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
use config::meta::status_pages::NoticeUpdateRequest;
#[cfg(feature = "enterprise")]
use infra::table::entity::incident_status_posts::Model as Post;
#[cfg(feature = "enterprise")]
use openobserve_api_common::auth::delegation::DelegatedCaller;
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    alerts::incidents::status_page::{
        self, Preview, PublishRequest, Published, RelinkRequest, ResolveRequest, StatusPageState,
    },
    auth::UserEmail,
};

#[cfg(feature = "enterprise")]
use super::{ack, incident_mitigations::json_body, incident_status_update::off_response};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security;

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_page",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentStatusPage",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 200, description = "Success", body = StatusPageState),
        (status = 403, description = "Access denied or enterprise license required"),
        (status = 404, description = "Incident, status page or post not found"),
        (status = 409, description = "Incidents v2 is off or the post changed"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, request);
        licensed_only()
    }
    #[cfg(feature = "enterprise")]
    {
        let result: Result<Response, Response> = async move {
            authorize(&org, &id, &user.user_id, "GET", request.headers()).await?;
            let post = status_page::current_post(&org, &id)
                .await
                .map_err(error_response)?;
            let state = status_page::get_state(&org, &id, post)
                .await
                .map_err(error_response)?;
            if let Some(post) = state.post.as_ref().filter(|_| !state.page_removed) {
                guard_page(&org, &user.user_id, &post.page_id, "GET").await?;
            }
            Ok(Json(state).into_response())
        }
        .await;
        result.unwrap_or_else(|response| response)
    }
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_page/preview",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "PreviewIncidentStatusPage",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 200, description = "Success", body = Preview),
        (status = 403, description = "Access denied or enterprise license required"),
        (status = 404, description = "Incident, status page or post not found"),
        (status = 409, description = "Incidents v2 is off or the post changed"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn preview(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, request);
        licensed_only()
    }
    #[cfg(feature = "enterprise")]
    {
        let result: Result<Response, Response> = async move {
            authorize(&org, &id, &user.user_id, "GET", request.headers()).await?;
            let settings = status_page::load_settings(&org)
                .await
                .map_err(error_response)?;
            let page = settings
                .page_id
                .as_deref()
                .ok_or_else(|| MetaHttpResponse::not_found("No status page configured"))?;
            guard_page(&org, &user.user_id, page, "GET").await?;
            let preview = status_page::preview(&org, &id, page, &settings)
                .await
                .map_err(error_response)?;
            Ok(Json(preview).into_response())
        }
        .await;
        result.unwrap_or_else(|response| response)
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_page",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "PublishIncidentStatusPage",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = PublishRequest,
    responses(
        (status = 200, description = "Success", body = Published),
        (status = 400, description = "Invalid status page request"),
        (status = 403, description = "Access denied or enterprise license required"),
        (status = 404, description = "Incident, status page or post not found"),
        (status = 409, description = "Incidents v2 is off or the post changed"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn publish(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, request);
        licensed_only()
    }
    #[cfg(feature = "enterprise")]
    {
        let result: Result<Response, Response> = async move {
            person_only(&org, &user.user_id, &request)?;
            authorize(&org, &id, &user.user_id, "POST", request.headers()).await?;
            let mut body: PublishRequest = json_body(request).await?;
            let settings = status_page::load_settings(&org)
                .await
                .map_err(error_response)?;
            let page = body
                .page_id
                .or(settings.page_id)
                .ok_or_else(|| MetaHttpResponse::bad_request("Select a status page"))?;
            guard_page(&org, &user.user_id, &page, "PUT").await?;
            body.page_id = Some(page);
            let published = status_page::publish(&org, &id, &user.user_id, body, settings.mode)
                .await
                .map_err(error_response)?;
            Ok(Json(published).into_response())
        }
        .await;
        result.unwrap_or_else(|response| response)
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_page/updates",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "AddIncidentStatusPageUpdate",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = NoticeUpdateRequest,
    responses(
        (status = 200, description = "Success", body = StatusPageState),
        (status = 400, description = "Invalid status page request"),
        (status = 403, description = "Access denied or enterprise license required"),
        (status = 404, description = "Incident, status page or post not found"),
        (status = 409, description = "Incidents v2 is off or the post changed"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn add_update(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, request);
        licensed_only()
    }
    #[cfg(feature = "enterprise")]
    {
        let result: Result<Response, Response> = async move {
            person_only(&org, &user.user_id, &request)?;
            let post = authorize_post(&org, &id, &user.user_id, request.headers()).await?;
            let body: NoticeUpdateRequest = json_body(request).await?;
            let state = status_page::add_update(&post, &user.user_id, body)
                .await
                .map_err(error_response)?;
            Ok(Json(state).into_response())
        }
        .await;
        result.unwrap_or_else(|response| response)
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_page/resolve",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ResolveIncidentStatusPage",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = ResolveRequest,
    responses(
        (status = 200, description = "Success", body = StatusPageState),
        (status = 400, description = "Invalid status page request"),
        (status = 403, description = "Access denied or enterprise license required"),
        (status = 404, description = "Incident, status page or post not found"),
        (status = 409, description = "Incidents v2 is off or the post changed"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn resolve(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, request);
        licensed_only()
    }
    #[cfg(feature = "enterprise")]
    {
        let result: Result<Response, Response> = async move {
            person_only(&org, &user.user_id, &request)?;
            let post = authorize_post(&org, &id, &user.user_id, request.headers()).await?;
            let body: ResolveRequest = json_body(request).await?;
            let state = status_page::resolve_override(&post, &user.user_id, &body.reason)
                .await
                .map_err(error_response)?;
            Ok(Json(state).into_response())
        }
        .await;
        result.unwrap_or_else(|response| response)
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_page/relink",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RelinkIncidentStatusPage",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = RelinkRequest,
    responses(
        (status = 200, description = "Success", body = StatusPageState),
        (status = 400, description = "Invalid status page request"),
        (status = 403, description = "Access denied or enterprise license required"),
        (status = 404, description = "Incident, status page or post not found"),
        (status = 409, description = "Incidents v2 is off or the post changed"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn relink(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user, request);
        licensed_only()
    }
    #[cfg(feature = "enterprise")]
    {
        let result: Result<Response, Response> = async move {
            person_only(&org, &user.user_id, &request)?;
            let post = authorize_post(&org, &id, &user.user_id, request.headers()).await?;
            let body: RelinkRequest = json_body(request).await?;
            let state = status_page::relink(&post, &user.user_id, body.confirm)
                .await
                .map_err(error_response)?;
            Ok(Json(state).into_response())
        }
        .await;
        result.unwrap_or_else(|response| response)
    }
}

#[cfg(not(feature = "enterprise"))]
fn licensed_only() -> Response {
    let error = status_page::licensed_only::<()>().unwrap_err().to_string();
    MetaHttpResponse::forbidden(error.trim_start_matches("enterprise: "))
}

#[cfg(feature = "enterprise")]
fn person_only(org: &str, actor: &str, request: &Request) -> Result<(), Response> {
    let delegated = request.extensions().get::<DelegatedCaller>();
    if delegated.is_some() || ack::is_ai_principal(org, actor, delegated, request.headers()) {
        return Err(MetaHttpResponse::forbidden(
            "Only a person can write incident status page text",
        ));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn authorize(
    org: &str,
    id: &str,
    actor: &str,
    method: &str,
    headers: &HeaderMap,
) -> Result<(), Response> {
    if !incidents_v2_enabled() {
        return Err(off_response());
    }
    let (row, _) = security::read_incident_for_v2(org, id, actor, headers).await?;
    if row.security_case {
        return Err(MetaHttpResponse::forbidden(
            "Security cases cannot post to a status page",
        ));
    }
    security::guard_case_or_incidents(org, actor, id, method, method).await
}

#[cfg(feature = "enterprise")]
async fn authorize_post(
    org: &str,
    id: &str,
    actor: &str,
    headers: &HeaderMap,
) -> Result<Post, Response> {
    authorize(org, id, actor, "POST", headers).await?;
    let post = status_page::current_post(org, id)
        .await
        .map_err(error_response)?
        .ok_or_else(|| MetaHttpResponse::not_found("Incident status page post not found"))?;
    guard_page(org, actor, &post.page_id, "PUT").await?;
    Ok(post)
}

#[cfg(feature = "enterprise")]
async fn guard_page(org: &str, actor: &str, page: &str, method: &str) -> Result<(), Response> {
    if !openobserve_core::auth::check_permissions(
        page,
        org,
        actor,
        "status_page",
        method,
        None,
        false,
        false,
        false,
    )
    .await
    {
        return Err(MetaHttpResponse::forbidden("Unauthorized Access"));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
fn error_response(error: status_page::Error) -> Response {
    use status_page::Error;

    match error {
        Error::Disabled => off_response(),
        Error::NotFound(message) => MetaHttpResponse::not_found(message),
        Error::Forbidden(message) => MetaHttpResponse::forbidden(message),
        Error::Invalid(message) => MetaHttpResponse::bad_request(message),
        Error::Conflict(message) => MetaHttpResponse::conflict(message),
        Error::Internal(error) => {
            log::error!("[incidents] Status page request failed: {error:#}");
            MetaHttpResponse::internal_error("Incident status page request failed")
        }
    }
}
