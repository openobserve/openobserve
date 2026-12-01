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
use axum::{
    Json,
    extract::{FromRequest, Query},
    http::StatusCode,
    response::IntoResponse,
};
use axum::{
    extract::{Path, Request},
    response::Response,
};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
use common::meta::incidents_v2::incidents_v2_off_response;
#[cfg(feature = "enterprise")]
use infra::table::alert_incidents::{self, MoveError};
#[cfg(feature = "enterprise")]
use openobserve_api_common::auth::delegation::DelegatedCaller;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[cfg(feature = "enterprise")]
use super::ack;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

#[derive(Debug, Deserialize, ToSchema)]
pub struct MergeRequest {
    pub into: String,
    #[serde(default)]
    pub confirm_cross_team: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct MergeResponse {
    pub into: String,
    pub moved_alerts: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notified_teams: Vec<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct CrossTeamConflict {
    pub teams: [Option<String>; 2],
}

#[derive(Debug, Serialize, ToSchema)]
pub struct UnmergeResponse {
    pub restored_id: String,
}

#[derive(Debug, Deserialize, ToSchema)]
pub struct SplitRequest {
    pub alert_ids: Vec<String>,
    pub title: Option<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct SplitResponse {
    pub new_incident_id: String,
}

#[cfg(feature = "enterprise")]
#[derive(Deserialize)]
struct UnmergeQuery {
    source: Option<String>,
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/merge",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "MergeIncidents",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = MergeRequest,
    responses(
        (status = 200, description = "Source merged", body = MergeResponse),
        (status = 400, description = "Invalid request", body = MetaHttpResponse),
        (status = 403, description = "Caller or security case refused", body = MetaHttpResponse),
        (status = 404, description = "Incident not found", body = MetaHttpResponse),
        (status = 409, description = "Cross-team confirmation required, unavailable state, or Incidents v2 off", body = serde_json::Value),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn merge(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(response) = authorize(&org, &user.user_id, &request) {
            return response;
        }
        let body = match json_body::<MergeRequest>(request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        match alert_incidents::merge_incidents(
            &org,
            &incident,
            &body.into,
            body.confirm_cross_team,
            &user.user_id,
        )
        .await
        {
            Ok((moved_alerts, notified_teams)) => MetaHttpResponse::json(MergeResponse {
                into: body.into,
                moved_alerts,
                notified_teams,
            }),
            Err(error) => move_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, request);
        incidents_v2_off_response()
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/unmerge",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "UnmergeIncident",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path),
        ("incident_id" = String, Path),
        ("source" = Option<String>, Query, description = "Source incident when the path names the target"),
    ),
    responses(
        (status = 200, description = "Source restored", body = UnmergeResponse),
        (status = 400, description = "Invalid request", body = MetaHttpResponse),
        (status = 403, description = "Caller or security case refused", body = MetaHttpResponse),
        (status = 404, description = "Incident not found", body = MetaHttpResponse),
        (status = 409, description = "Unavailable state or Incidents v2 off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn unmerge(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(response) = authorize(&org, &user.user_id, &request) {
            return response;
        }
        let Query(query) = match Query::<UnmergeQuery>::try_from_uri(request.uri()) {
            Ok(query) => query,
            Err(error) => return MetaHttpResponse::bad_request(error.body_text()),
        };
        match alert_incidents::unmerge_incident(
            &org,
            &incident,
            query.source.as_deref(),
            &user.user_id,
        )
        .await
        {
            Ok(restored_id) => MetaHttpResponse::json(UnmergeResponse { restored_id }),
            Err(error) => move_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, request);
        incidents_v2_off_response()
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/split",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "SplitIncident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = SplitRequest,
    responses(
        (status = 200, description = "Selected alerts split into one incident", body = SplitResponse),
        (status = 400, description = "Invalid request or alert not a member", body = MetaHttpResponse),
        (status = 403, description = "Caller or security case refused", body = MetaHttpResponse),
        (status = 404, description = "Incident not found", body = MetaHttpResponse),
        (status = 409, description = "Unavailable state, last alert, or Incidents v2 off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn split(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(response) = authorize(&org, &user.user_id, &request) {
            return response;
        }
        let body = match json_body::<SplitRequest>(request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        match alert_incidents::split_members(
            &org,
            &incident,
            &body.alert_ids,
            &user.user_id,
            body.title.as_deref(),
        )
        .await
        {
            Ok(new_incident_id) => MetaHttpResponse::json(SplitResponse { new_incident_id }),
            Err(error) => move_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, request);
        incidents_v2_off_response()
    }
}

#[cfg(feature = "enterprise")]
pub(super) fn authorize(org: &str, actor: &str, request: &Request) -> Result<(), Response> {
    if !incidents_v2_enabled() {
        return Err(incidents_v2_off_response());
    }
    let delegated = request.extensions().get::<DelegatedCaller>();
    if delegated.is_some() || ack::caller_of(org, actor, delegated, request.headers()).ai {
        return Err(MetaHttpResponse::forbidden(
            "This route requires a human caller",
        ));
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn json_body<T: serde::de::DeserializeOwned>(request: Request) -> Result<T, Response> {
    Json::<T>::from_request(request, &())
        .await
        .map(|Json(body)| body)
        .map_err(|error| MetaHttpResponse::bad_request(error.body_text()))
}

#[cfg(feature = "enterprise")]
fn move_error(error: MoveError) -> Response {
    match error {
        MoveError::NotFound => MetaHttpResponse::not_found("Incident not found"),
        MoveError::Invalid(message) => MetaHttpResponse::bad_request(message),
        MoveError::Forbidden => MetaHttpResponse::forbidden("Security cases cannot use this route"),
        MoveError::Conflict(message) => MetaHttpResponse::conflict(message),
        MoveError::CrossTeam(teams) => {
            (StatusCode::CONFLICT, Json(CrossTeamConflict { teams })).into_response()
        }
        MoveError::Database(error) => {
            log::error!("[incidents] Incident move failed: {error}");
            MetaHttpResponse::internal_error("Could not move the incident alerts")
        }
    }
}

#[cfg(all(test, feature = "enterprise"))]
mod tests;
