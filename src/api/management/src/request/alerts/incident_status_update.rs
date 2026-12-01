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

use axum::{
    Json,
    extract::{Path, Request},
    http::StatusCode,
    response::{IntoResponse, Response},
};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
#[cfg(feature = "enterprise")]
use config::meta::alerts::incidents::{
    StakeholderDraft, StakeholderDraftRequest, StakeholderSendRequest, StakeholderSent,
};
#[cfg(feature = "enterprise")]
use openobserve_api_common::auth::delegation::DelegatedCaller;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::{
    ack::Caller,
    incidents::status_update::{self, Error},
};
use openobserve_core::auth::UserEmail;
use serde::Serialize;
use utoipa::ToSchema;

#[cfg(feature = "enterprise")]
use super::{ack, incident_archive, incident_mitigations::json_body};
#[cfg(feature = "enterprise")]
use crate::{common::meta::http::HttpResponse as MetaHttpResponse, request::security};

#[derive(Serialize, ToSchema)]
struct V2Disabled {
    code: &'static str,
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_update/draft",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DraftIncidentStatusUpdate",
    summary = "Draft a stakeholder update from incident facts",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = StakeholderDraftRequest,
    responses(
        (status = 200, description = "Update draft", body = StakeholderDraft),
        (status = 400, description = "Invalid update request", body = MetaHttpResponse),
        (status = 403, description = "Caller cannot draft updates", body = MetaHttpResponse),
        (status = 404, description = "Incident not found", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off or the incident changed", body = V2Disabled),
        (status = 500, description = "Could not draft the update", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_update/draft",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DraftIncidentStatusUpdate",
    summary = "Draft a stakeholder update from incident facts",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = V2Disabled)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn draft(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, request);
        off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        let delegated = request.extensions().get::<DelegatedCaller>();
        let caller = ack::caller_of(&org, &user.user_id, delegated, request.headers());
        let case = match authorize(&org, &incident, &caller, "GET", delegated).await {
            Ok(case) => case,
            Err(response) => return response,
        };
        let body: StakeholderDraftRequest = match json_body(request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        match status_update::draft(&org, &incident, body.audience, case).await {
            Ok(draft) => Json(draft).into_response(),
            Err(error) => error_response(error),
        }
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_update/send",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "SendIncidentStatusUpdate",
    summary = "Send a stakeholder update to the incident team channel",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = StakeholderSendRequest,
    responses(
        (status = 200, description = "Update sent", body = StakeholderSent),
        (status = 400, description = "Invalid update request", body = MetaHttpResponse),
        (status = 403, description = "Caller cannot send updates", body = MetaHttpResponse),
        (status = 404, description = "Incident not found", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off, the incident is archived, or its classification changed", body = V2Disabled),
        (status = 422, description = "No team channel destination configured", body = MetaHttpResponse),
        (status = 500, description = "Could not record the update", body = MetaHttpResponse),
        (status = 502, description = "Update recorded, but destination delivery failed", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/status_update/send",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "SendIncidentStatusUpdate",
    summary = "Send a stakeholder update to the incident team channel",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = V2Disabled)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn send(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, request);
        off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        let delegated = request.extensions().get::<DelegatedCaller>();
        let caller = ack::caller_of(&org, &user.user_id, delegated, request.headers());
        let case = match authorize(&org, &incident, &caller, "PUT", delegated).await {
            Ok(case) => case,
            Err(response) => return response,
        };
        let body: StakeholderSendRequest = match json_body(request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        match status_update::send(&org, &incident, &user.user_id, &body, case).await {
            Ok(sent) => Json(sent).into_response(),
            Err(error) => error_response(error),
        }
    }
}

pub fn off_response() -> Response {
    (
        StatusCode::CONFLICT,
        Json(V2Disabled {
            code: "v2_disabled",
        }),
    )
        .into_response()
}

#[cfg(feature = "enterprise")]
async fn authorize(
    org: &str,
    incident: &str,
    caller: &Caller,
    case_method: &str,
    delegated: Option<&DelegatedCaller>,
) -> Result<bool, Response> {
    if !incidents_v2_enabled() {
        return Err(off_response());
    }
    if caller.ai {
        return Err(MetaHttpResponse::forbidden(
            "Only a person can draft or send incident status updates",
        ));
    }
    let row = security::read_incident_v2_row(org, incident).await?;
    if row.security_case && delegated.is_some_and(DelegatedCaller::is_slack_action) {
        return Err(MetaHttpResponse::forbidden(security::case_refusal(
            case_method,
        )));
    }
    security::guard_case_or_incidents(org, &caller.email, incident, case_method, "POST").await?;
    Ok(row.security_case)
}

#[cfg(feature = "enterprise")]
fn error_response(error: Error) -> Response {
    match error {
        Error::Disabled => off_response(),
        Error::NotFound => MetaHttpResponse::not_found(error),
        Error::CaseChanged => MetaHttpResponse::conflict(error),
        Error::Archived(archived) => incident_archive::archived_conflict(archived),
        Error::InvalidText => MetaHttpResponse::bad_request(error),
        Error::NoDestination => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(MetaHttpResponse::error(
                StatusCode::UNPROCESSABLE_ENTITY,
                error,
            )),
        )
            .into_response(),
        Error::Delivery(ref cause) => {
            log::warn!("[incidents] Stakeholder update delivery failed: {cause}");
            (
                StatusCode::BAD_GATEWAY,
                Json(MetaHttpResponse::error(StatusCode::BAD_GATEWAY, error)),
            )
                .into_response()
        }
        Error::Internal(error) => {
            log::error!("[incidents] Stakeholder update request failed: {error:#}");
            MetaHttpResponse::internal_error("Stakeholder update request failed")
        }
    }
}

#[cfg(test)]
mod tests;
