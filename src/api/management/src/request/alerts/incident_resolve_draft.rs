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

use axum::{extract::Path, response::Response};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::{incidents_v2_enabled, incidents_v2_off_response};
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use openobserve_core::autoresolve::incident::{ResolveDraft, resolve_draft};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security;

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/resolve_draft",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentResolveDraft",
    summary = "Get the incident resolution draft",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 200, description = "Resolution draft", body = ResolveDraft),
        (status = 403, description = "Caller cannot read the incident"),
        (status = 404, description = "Incident not found"),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
        (status = 500, description = "Could not read the resolution draft"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/resolve_draft",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentResolveDraft",
    summary = "Get the incident resolution draft",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 403, description = "Requires enterprise features", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn get(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user);
        MetaHttpResponse::forbidden("Incident resolution drafts require enterprise features")
    }
    #[cfg(feature = "enterprise")]
    {
        match get_draft(&org, &incident, &user.user_id).await {
            Ok(draft) => MetaHttpResponse::json(draft),
            Err(response) => response,
        }
    }
}

#[cfg(feature = "enterprise")]
async fn get_draft(org: &str, incident: &str, viewer: &str) -> Result<ResolveDraft, Response> {
    if !incidents_v2_enabled() {
        return Err(incidents_v2_off_response());
    }
    security::guard_case_or_incidents(org, viewer, incident, "GET", "GET").await?;
    let row = security::read_incident_v2_row(org, incident).await?;
    security::guard_siem_case(org, viewer, "GET", row.security_case).await?;
    resolve_draft(&row, viewer).await.map_err(|error| {
        log::error!(
            "[incidents] could not read the resolution draft for {org}/{incident}: {error:#}"
        );
        MetaHttpResponse::internal_error("Could not read the resolution draft")
    })
}

#[cfg(all(test, not(feature = "enterprise")))]
mod tests {
    use axum::http::StatusCode;

    use super::*;

    #[tokio::test]
    async fn resolve_draft_requires_enterprise() {
        let response = get(
            Path(("acme".into(), "incident-1".into())),
            Headers(UserEmail {
                user_id: "person@example.com".into(),
            }),
        )
        .await;
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }
}
