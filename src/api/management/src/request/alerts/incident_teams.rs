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
use axum::{
    Json,
    extract::{FromRequest, Path, Query, Request, rejection::QueryRejection},
    http::{StatusCode, header},
    response::{IntoResponse, Redirect},
};
use axum::{body::Bytes, http::HeaderMap, response::Response};
#[cfg(feature = "enterprise")]
use axum_extra::extract::{
    CookieJar,
    cookie::{Cookie, SameSite},
};
use config::meta::alerts::incident_teams::{
    ConnectRequest, ConnectResponse, ConsentStartResponse, TeamsStatus,
};
#[cfg(feature = "enterprise")]
use config::meta::alerts::incident_teams::{
    TEAMS_CONNECT_TOKEN_TTL_US, TeamsApiError, TeamsConsentCallback,
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::teams::{inbound, management};
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::{Headers, ValidatedJson};
#[cfg(feature = "enterprise")]
use openobserve_core::{auth::UserEmail, users::is_org_admin};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

pub const MAX_BODY_BYTES: usize = 1_048_576;

#[cfg(feature = "enterprise")]
const CONSENT_COOKIE: &str = "incident_teams_consent";

pub async fn messages(headers: HeaderMap, body: Bytes) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let auth = headers
            .get(header::AUTHORIZATION)
            .and_then(|value| value.to_str().ok());
        let reply = inbound::receive(auth, &body).await;
        let status =
            StatusCode::from_u16(reply.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        match reply.body {
            Some(body) => (status, Json(body)).into_response(),
            None => status.into_response(),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (headers, body);
        MetaHttpResponse::not_found("Teams is not enabled")
    }
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/teams",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentTeamsStatus",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    responses(
        (status = 200, description = "Teams connection status", body = TeamsStatus),
        (status = 403, description = "Teams requires the enterprise edition and an organization admin"),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false}))),
)]
pub async fn status(
    #[cfg(feature = "enterprise")] Path(org): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !is_org_admin(&org, &user.user_id).await {
            return admin_required();
        }
        match management::status(&org).await {
            Ok(body) => MetaHttpResponse::json(body),
            Err(error) => api_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    enterprise_required()
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/teams/consent/start",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "StartIncidentTeamsConsent",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    responses(
        (status = 200, description = "Admin consent URL", body = ConsentStartResponse),
        (status = 403, description = "An organization admin browser session is required"),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false}))),
)]
pub async fn consent_start(
    #[cfg(feature = "enterprise")] Path(org): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] jar: CookieJar,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !is_org_admin(&org, &user.user_id).await || !has_browser_auth(&jar) {
            return admin_required();
        }
        let session = config::ider::uuid();
        match management::consent_start(&org, &user.user_id, &session).await {
            Ok(body) => (jar.add(consent_cookie(session)), Json(body)).into_response(),
            Err(error) => api_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    enterprise_required()
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/teams/consent/callback",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CompleteIncidentTeamsConsent",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path),
        ("state" = String, Query),
        ("tenant" = Option<String>, Query),
        ("admin_consent" = Option<String>, Query),
        ("error" = Option<String>, Query),
    ),
    responses(
        (status = 303, description = "Redirect to incident settings"),
        (status = 403, description = "Teams requires the enterprise edition"),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false}))),
)]
pub async fn consent_callback(
    #[cfg(feature = "enterprise")] Path(org): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] jar: CookieJar,
    #[cfg(feature = "enterprise")] query: Result<Query<TeamsConsentCallback>, QueryRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !is_org_admin(&org, &user.user_id).await || !has_browser_auth(&jar) {
            return consent_redirect(false).into_response();
        }
        let (Some(session), Ok(Query(query))) = (jar.get(CONSENT_COOKIE), query) else {
            return consent_redirect(false).into_response();
        };
        let connected =
            match management::consent_callback(&org, &user.user_id, session.value(), query).await {
                Ok(()) => true,
                Err(error) => {
                    log::warn!("Teams consent for {org} returned status {}", error.status);
                    false
                }
            };
        (
            jar.remove(consent_cookie(String::new())),
            consent_redirect(connected),
        )
            .into_response()
    }
    #[cfg(not(feature = "enterprise"))]
    enterprise_required()
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/teams/connect",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ConnectIncidentTeamsChannel",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    request_body = ConnectRequest,
    responses(
        (status = 200, description = "Connected Teams channel", body = ConnectResponse),
        (status = 403, description = "Organization admin or on-call team edit access required"),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false}))),
)]
pub async fn connect(
    #[cfg(feature = "enterprise")] Path(org): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] request: Request,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ValidatedJson(body) =
            match ValidatedJson::<ConnectRequest>::from_request(request, &()).await {
                Ok(body) => body,
                Err(error) => return error.into_response(),
            };
        if !is_org_admin(&org, &user.user_id).await
            && !crate::request::oncall::can_edit_team(&org, &body.team_id, &user.user_id).await
        {
            return MetaHttpResponse::forbidden(
                "An organization admin or on-call team editor must connect a channel",
            );
        }
        match management::connect(&org, &user.user_id, body).await {
            Ok(body) => MetaHttpResponse::json(body),
            Err(error) => api_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    enterprise_required()
}

#[utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/teams/channels/{team_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DisconnectIncidentTeamsChannel",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("team_id" = String, Path)),
    responses(
        (status = 204, description = "Teams channel disconnected"),
        (status = 403, description = "Organization admin required"),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false}))),
)]
pub async fn disconnect(
    #[cfg(feature = "enterprise")] Path((org, team_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !is_org_admin(&org, &user.user_id).await {
            return admin_required();
        }
        match management::disconnect(&org, &user.user_id, &team_id).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(error) => api_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    enterprise_required()
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/teams/package",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DownloadIncidentTeamsPackage",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    responses(
        (status = 200, description = "Teams app package", body = String, content_type = "application/zip"),
        (status = 403, description = "Organization admin required"),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false}))),
)]
pub async fn package(
    #[cfg(feature = "enterprise")] Path(org): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !is_org_admin(&org, &user.user_id).await {
            return admin_required();
        }
        match management::package(&org).await {
            Ok(bytes) => (
                [
                    (header::CONTENT_TYPE, "application/zip"),
                    (
                        header::CONTENT_DISPOSITION,
                        "attachment; filename=openobserve-teams.zip",
                    ),
                ],
                bytes,
            )
                .into_response(),
            Err(error) => api_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    enterprise_required()
}

#[cfg(not(feature = "enterprise"))]
fn enterprise_required() -> Response {
    MetaHttpResponse::forbidden("Teams requires the enterprise edition")
}

#[cfg(feature = "enterprise")]
fn admin_required() -> Response {
    MetaHttpResponse::forbidden("An organization admin must manage Teams")
}

#[cfg(feature = "enterprise")]
fn api_error(error: TeamsApiError) -> Response {
    let status = StatusCode::from_u16(error.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    (status, Json(MetaHttpResponse::error(status, error.message))).into_response()
}

#[cfg(feature = "enterprise")]
fn has_browser_auth(jar: &CookieJar) -> bool {
    ["auth_tokens", "auth_ext"]
        .into_iter()
        .any(|name| jar.get(name).is_some())
}

#[cfg(feature = "enterprise")]
fn consent_cookie(value: String) -> Cookie<'static> {
    let mut cookie = Cookie::new(CONSENT_COOKIE, value);
    cookie.set_path("/");
    cookie.set_http_only(true);
    cookie.set_secure(config::get_config().auth.cookie_secure_only);
    cookie.set_same_site(SameSite::Lax);
    cookie.set_max_age(time::Duration::microseconds(TEAMS_CONNECT_TOKEN_TTL_US));
    cookie
}

#[cfg(feature = "enterprise")]
fn consent_redirect(connected: bool) -> Redirect {
    let base = &config::get_config().common.base_uri;
    let result = if connected { "connected" } else { "error" };
    Redirect::to(&format!("{base}/web/settings/incidents?teams={result}"))
}

#[cfg(all(test, not(feature = "enterprise")))]
mod tests {
    use axum::{body::to_bytes, http::StatusCode};

    use super::*;

    #[tokio::test]
    async fn management_routes_require_enterprise() {
        for response in [
            status().await,
            consent_start().await,
            consent_callback().await,
            connect().await,
            disconnect().await,
            package().await,
        ] {
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
            let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["message"], "Teams requires the enterprise edition");
        }
    }
}
