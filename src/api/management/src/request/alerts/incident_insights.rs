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
use axum::extract::Query;
use axum::{
    extract::{Path, Request},
    response::Response,
};
#[cfg(not(feature = "enterprise"))]
use common::meta::incidents_v2::incidents_v2_off_response;
#[cfg(feature = "enterprise")]
use config::meta::alerts::insights::InsightsQuery;
use config::meta::alerts::insights::InsightsResponse;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::incidents::insights::{self, InsightsError};
use openobserve_core::auth::UserEmail;

#[cfg(feature = "enterprise")]
use super::incident_moves;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security;

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/insights",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentInsights",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path),
        ("start_time" = i64, Query, description = "Range start in microseconds"),
        ("end_time" = i64, Query, description = "Range end in microseconds"),
        ("team" = Option<String>, Query),
        ("service" = Option<String>, Query),
    ),
    responses(
        (status = 200, description = "Incident reliability aggregates", body = InsightsResponse),
        (status = 400, description = "Invalid range or filter", body = MetaHttpResponse),
        (status = 403, description = "Caller refused", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Err(response) = incident_moves::authorize(&org, &user.user_id, &request) {
            return response;
        }
        let Query(query) = match Query::<InsightsQuery>::try_from_uri(request.uri()) {
            Ok(query) => query,
            Err(error) => return MetaHttpResponse::bad_request(error.body_text()),
        };
        let can_read_cases = security::guard_siem_case(&org, &user.user_id, "GET", true)
            .await
            .is_ok();
        match insights::get(&org, query, can_read_cases).await {
            Ok(data) => MetaHttpResponse::json(data),
            Err(InsightsError::Disabled) => common::meta::incidents_v2::incidents_v2_off_response(),
            Err(InsightsError::InvalidRange) => {
                MetaHttpResponse::bad_request("Insights range must be ordered and at most 365 days")
            }
            Err(InsightsError::Load(error)) => {
                log::error!("[incidents] Could not load Insights for {org}: {error}");
                MetaHttpResponse::internal_error("Could not load incident Insights")
            }
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, request);
        incidents_v2_off_response()
    }
}
