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

//! Telemetry Advisor settings and Run now; an OSS build answers 403 on every route.

use axum::{Json, extract::Path, response::Response};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::meta::telemetry_advisor::{RunResponse, UpdateAdvisorConfig};
use infra::table::entity::advisor_configs::Model as AdvisorConfig;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use serde::Serialize;
#[cfg(feature = "enterprise")]
use {
    axum::response::IntoResponse,
    o2_enterprise::enterprise::telemetry_advisor::{self, TelemetryAdvisorError},
};

#[cfg(feature = "enterprise")]
const DISABLED_MESSAGE: &str =
    "Telemetry Advisor is disabled for this deployment (O2_TELEMETRY_ADVISOR_ENABLED=false)";
/// The OpenFGA object every Advisor route checks, `telemetry_advisor:{org}`.
#[cfg(feature = "enterprise")]
const RESOURCE: &str = "telemetry_advisor";

/// The config and what this caller may do with it, so the page offers only what will be allowed.
#[derive(Serialize, utoipa::ToSchema)]
pub struct AdvisorConfigView {
    #[serde(flatten)]
    pub config: AdvisorConfig,
    pub can_edit: bool,
    pub can_run: bool,
}

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/config",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "GetTelemetryAdvisorConfig",
    summary = "Get the org's Telemetry Advisor settings",
    description = "Returns whether the Advisor runs for the organization, how often, and how many days of query history it analyses. An organization that never saved settings gets the defaults: off, daily, 30 days. `can_edit` and `can_run` say whether the caller may save the settings and request a run, by the same checks those routes make.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AdvisorConfigView),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 404, description = "Telemetry Advisor is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
pub async fn get_advisor_config(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use crate::request::alert_grants::org_wide_allows;
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let config = match telemetry_advisor::get_config(&org_id).await {
            Ok(config) => config,
            Err(error) => return error_response(&error),
        };
        // The PUT config and POST run routes check these grants on `telemetry_advisor:{org}`.
        let (can_edit, can_run) = tokio::join!(
            org_wide_allows(&org_id, &user.user_id, RESOURCE, "PUT"),
            org_wide_allows(&org_id, &user.user_id, RESOURCE, "POST"),
        );
        MetaHttpResponse::json(AdvisorConfigView {
            config,
            can_edit,
            can_run,
        })
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user));
        not_enterprise()
    }
}

#[utoipa::path(
    put,
    path = "/{org_id}/advisor/config",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "UpdateTelemetryAdvisorConfig",
    summary = "Update the org's Telemetry Advisor settings",
    description = "Applies a partial update; an absent field keeps its stored value. Turning the Advisor on schedules a run at once; turning it off removes the schedule.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = UpdateAdvisorConfig, description = "Any of enabled, frequency_minutes and window_days", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = infra::table::entity::advisor_configs::Model),
        (status = 400, description = "A frequency or window that is not offered, or an unknown field", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 404, description = "Telemetry Advisor is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "update"}))
    )
)]
pub async fn update_advisor_config(
    Path(org_id): Path<String>,
    Json(update): Json<UpdateAdvisorConfig>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        match telemetry_advisor::update_config(&org_id, update).await {
            Ok(config) => {
                if config.enabled {
                    openobserve_core::telemetry_advisor::prepare_writer_token(&org_id).await;
                }
                MetaHttpResponse::json(config)
            }
            Err(error) => error_response(&error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, update));
        not_enterprise()
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/advisor/run",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "RunTelemetryAdvisor",
    summary = "Run the Telemetry Advisor now",
    description = "Brings the organization's next run forward to now. A run that is already due or in progress answers the request instead of starting another one.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = RunResponse),
        (status = 400, description = "The Advisor is off for this organization", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 404, description = "Telemetry Advisor is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 500, description = "Internal Server Error", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "create"}))
    )
)]
pub async fn run_advisor(Path(org_id): Path<String>) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        match telemetry_advisor::request_run(&org_id).await {
            Ok(status) => MetaHttpResponse::json(RunResponse { status }),
            Err(error) => error_response(&error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop(org_id);
        not_enterprise()
    }
}

#[cfg(feature = "enterprise")]
fn deployment_disabled() -> Option<Response> {
    (!telemetry_advisor::is_enabled()).then(|| MetaHttpResponse::not_found(DISABLED_MESSAGE))
}

#[cfg(feature = "enterprise")]
fn error_response(error: &TelemetryAdvisorError) -> Response {
    let status = error.http_status();
    if status >= 500 {
        log::error!("[telemetry_advisor] {error}");
    }
    MetaHttpResponse::error(status, error.to_string()).into_response()
}

#[cfg(not(feature = "enterprise"))]
fn not_enterprise() -> Response {
    MetaHttpResponse::forbidden("Telemetry Advisor is an enterprise feature")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_config_carries_what_the_caller_may_do_beside_its_fields() {
        let config = AdvisorConfig {
            org: "acme".into(),
            enabled: true,
            frequency_minutes: 360,
            window_days: 30,
            history_from: None,
            history_to: None,
            created_at: 1,
            updated_at: 2,
        };
        let view = serde_json::to_value(AdvisorConfigView {
            config,
            can_edit: false,
            can_run: true,
        })
        .unwrap();
        assert_eq!(view["frequency_minutes"], 360);
        assert_eq!(
            (&view["can_edit"], &view["can_run"]),
            (&false.into(), &true.into())
        );
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn every_route_answers_403_without_the_enterprise_build() {
        let org = || Path("acme".to_string());
        let responses = [
            get_advisor_config(
                org(),
                Headers(UserEmail {
                    user_id: "u@acme".into(),
                }),
            )
            .await,
            update_advisor_config(org(), Json(UpdateAdvisorConfig::default())).await,
            run_advisor(org()).await,
        ];
        for response in responses {
            assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
        }
    }
}
