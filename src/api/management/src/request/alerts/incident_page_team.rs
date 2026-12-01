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
use axum::{extract::FromRequest, response::IntoResponse};
use axum::{
    extract::{Path, Query, Request, rejection::QueryRejection},
    http::HeaderMap,
    response::Response,
};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
use common::meta::incidents_v2::incidents_v2_off_response;
#[cfg(feature = "enterprise")]
use infra::table::alert_incidents::CaseFence;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_api_common::{auth::delegation::DelegatedCaller, extractors::ValidatedJson};
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::incidents::{
    declare::DeclareError,
    page_team::{self, OwningTeams, TeamPage},
};
use openobserve_core::auth::UserEmail;
use serde::Deserialize;
#[cfg(feature = "enterprise")]
use utoipa::ToSchema;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::{alerts::ack, security};

#[cfg(feature = "enterprise")]
#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct PageTeamRequest {
    team_id: String,
}

#[derive(Deserialize)]
pub struct OwningTeamsQuery {
    pub services: String,
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/page_team",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "PageIncidentTeam",
    summary = "Page an on-call team for an incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = PageTeamRequest,
    responses(
        (status = 200, description = "Team page intent", body = TeamPage),
        (status = 400, description = "Team ID is required"),
        (status = 403, description = "Caller cannot page the team"),
        (status = 404, description = "Incident not found"),
        (status = 409, description = "Incident is closed or Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/page_team",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "PageIncidentTeam",
    summary = "Page an on-call team for an incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn page(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, request);
        incidents_v2_off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        if !incidents_v2_enabled() {
            return incidents_v2_off_response();
        }
        let delegated = request.extensions().get::<DelegatedCaller>();
        let caller = ack::caller_of(&org, &user.user_id, delegated, request.headers());
        if caller.ai {
            return MetaHttpResponse::forbidden("Only a person can page an incident team");
        }
        let chat_action = delegated.is_some_and(DelegatedCaller::is_chat_action);
        let ValidatedJson(body) =
            match ValidatedJson::<PageTeamRequest>::from_request(request, &()).await {
                Ok(body) => body,
                Err(error) => return error.into_response(),
            };
        let page = page_team::page(&org, &incident, &body.team_id, &caller.email);
        let result = if chat_action {
            CaseFence {
                checked_case: false,
            }
            .run(page)
            .await
        } else {
            page.await
        };
        match result {
            Ok(result) => MetaHttpResponse::json(result),
            Err(error) => error_response(error),
        }
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/owning_teams",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentOwningTeams",
    summary = "Resolve owning teams for services on an incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("services" = String, Query)),
    responses(
        (status = 200, description = "Owning teams by service", body = OwningTeams),
        (status = 400, description = "Invalid services"),
        (status = 403, description = "Caller cannot read the incident"),
        (status = 404, description = "Incident not found"),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/owning_teams",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentOwningTeams",
    summary = "Resolve owning teams for services on an incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("services" = String, Query)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn owning_teams(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    headers: HeaderMap,
    query: Result<Query<OwningTeamsQuery>, QueryRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !incidents_v2_enabled() {
            return incidents_v2_off_response();
        }
        match owning_teams_request(&org, &incident, &user.user_id, &headers, query).await {
            Ok(response) | Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, headers, query);
        incidents_v2_off_response()
    }
}

#[cfg(feature = "enterprise")]
async fn owning_teams_request(
    org: &str,
    incident: &str,
    viewer: &str,
    headers: &HeaderMap,
    query: Result<Query<OwningTeamsQuery>, QueryRejection>,
) -> Result<Response, Response> {
    let Query(query) = query.map_err(IntoResponse::into_response)?;
    let (row, caller) = security::read_incident_for_v2(org, incident, viewer, headers).await?;
    let teams = page_team::owning_teams(&row, &query.services)
        .await
        .map_err(|error| match error {
            DeclareError::BadRequest(message) => MetaHttpResponse::bad_request(message),
            error => {
                log::error!("[incidents] owning_teams failed: {error:#}");
                MetaHttpResponse::internal_error("Could not resolve owning teams")
            }
        })?;
    security::guard_case(org, viewer, "GET", incident).await?;
    security::finish_incident_v2_read(&row, &caller, viewer, headers).await?;
    Ok(MetaHttpResponse::json(teams))
}

#[cfg(feature = "enterprise")]
fn error_response(error: DeclareError) -> Response {
    match error {
        DeclareError::BadRequest(message) => MetaHttpResponse::bad_request(message),
        DeclareError::Forbidden | DeclareError::SourceForbidden(_) | DeclareError::NoTeam => {
            MetaHttpResponse::forbidden("Caller cannot page the team")
        }
        DeclareError::NotFound => MetaHttpResponse::not_found("Incident not found"),
        DeclareError::Conflict(message) => MetaHttpResponse::conflict(message),
        DeclareError::Internal(error) => {
            log::error!("[incidents] page_team failed: {error:#}");
            MetaHttpResponse::internal_error("Could not page the incident team")
        }
    }
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use std::collections::HashMap;

    use axum::{body::to_bytes, http::StatusCode};
    use common::meta::incidents_v2::INCIDENTS_V2_OFF_MESSAGE;
    use config::{
        meta::oncall::{ResponderRole, SubjectRef, SubjectType},
        utils::time::now_micros,
    };
    use infra::table::{alert_incidents, oncall_ownership, oncall_responses, oncall_teams};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use serde_json::{Value, json};

    use super::*;

    async fn request(org: &str, id: &str, services: &str) -> Response {
        owning_teams(
            Path((org.to_owned(), id.to_owned())),
            Headers(UserEmail {
                user_id: "reader@example.invalid".to_owned(),
            }),
            HeaderMap::new(),
            Ok(Query(OwningTeamsQuery {
                services: services.to_owned(),
            })),
        )
        .await
    }

    async fn body(response: Response) -> Value {
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    async fn slack_page_reaches_the_web_request_validation() {
        use axum::body::Body;
        use config::utils::delegation::SCOPE_SLACK_ACTION;

        let request = Request::builder()
            .header("content-type", "application/json")
            .extension(DelegatedCaller {
                link_id: "link".into(),
                installation_id: "install".into(),
                org: "acme".into(),
                jti: "token".into(),
                scope: SCOPE_SLACK_ACTION.into(),
            })
            .body(Body::from("{}"))
            .unwrap();
        let response = with_incidents_v2(
            true,
            page(
                Path(("acme".into(), "incident".into())),
                Headers(UserEmail {
                    user_id: "ops@example.com".into(),
                }),
                request,
            ),
        )
        .await;
        assert_eq!(response.status(), StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn gaps_b1_owning_teams_resolves_services_in_order_and_marks_teams_on_incident() {
        if config::get_config().common.meta_store != "postgres" {
            return;
        }
        security::tests::meta_store().await;
        let org = config::ider::generate();
        let row = alert_incidents::create(
            &org,
            "P2",
            json!({"region": "east", "service": "old", "number": 12}),
            "AlertId",
            now_micros(),
            None,
        )
        .await
        .unwrap();
        let mut ids = HashMap::new();
        for (service, team_name) in [
            ("cart", "Cart operations"),
            ("shipping", "Shipping operations"),
            ("catalog", "Catalog operations"),
        ] {
            let team = oncall_teams::create(&org, team_name, "UTC", None)
                .await
                .unwrap();
            oncall_ownership::create(
                &org,
                &team.id,
                HashMap::from([
                    ("region".to_owned(), "east".to_owned()),
                    ("service".to_owned(), service.to_owned()),
                ]),
            )
            .await
            .unwrap();
            ids.insert(service, team.id);
        }
        assert!(
            alert_incidents::set_owner_team_if_unset(&org, &row.id, &ids["cart"])
                .await
                .unwrap()
        );
        oncall_responses::open(
            &org,
            &SubjectRef::new(SubjectType::Incident, row.id.as_str(), 1),
            Some(&ids["shipping"]),
            2,
            None,
            ResponderRole::Owner,
            None,
        )
        .await
        .unwrap();

        let response = with_incidents_v2(
            true,
            request(&org, &row.id, " shipping, cart, shipping,catalog, unknown "),
        )
        .await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            body(response).await,
            json!({"teams": [
                {"service": "shipping", "team_id": ids["shipping"], "team_name": "Shipping operations", "on_incident": true},
                {"service": "cart", "team_id": ids["cart"], "team_name": "Cart operations", "on_incident": true},
                {"service": "catalog", "team_id": ids["catalog"], "team_name": "Catalog operations", "on_incident": false},
                {"service": "unknown", "on_incident": false},
            ]})
        );
        let missing = with_incidents_v2(true, request(&org, "missing", "shipping")).await;
        assert_eq!(missing.status(), StatusCode::NOT_FOUND);
    }

    #[tokio::test]
    async fn gaps_b1_owning_teams_returns_conflict_when_v2_is_off() {
        let response = with_incidents_v2(false, request("org", "incident", "cart")).await;
        assert_eq!(response.status(), StatusCode::CONFLICT);
        assert_eq!(body(response).await["message"], INCIDENTS_V2_OFF_MESSAGE);
    }
}
