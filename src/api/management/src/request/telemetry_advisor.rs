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

//! Telemetry Advisor settings, Run now, its results and its ignore list; an OSS build answers 403.

use axum::{
    Json,
    extract::{Path, Query},
    response::Response,
};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::meta::{
    telemetry_advisor::UpdateAdvisorConfig,
    telemetry_advisor_rules::{ApplyRequest, FleetDiffRequest, PreviewRequest, TrackRequest},
};
use infra::table::entity::advisor_configs::Model as AdvisorConfig;
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::UserEmail,
    telemetry_advisor::{
        read::{FieldParams, FindingParams, IgnoreRequest, LabelMergeParams, StreamParams},
        rules::FleetTargetsQuery,
    },
};
use serde::Serialize;
#[cfg(feature = "enterprise")]
use {
    axum::response::IntoResponse,
    config::meta::{
        stream::StreamType,
        telemetry_advisor::{ANALYSED_STREAM_TYPES, RunResponse},
    },
    o2_enterprise::enterprise::telemetry_advisor::{self, TelemetryAdvisorError},
    openobserve_core::telemetry_advisor::{
        label_merge,
        read::ReadError,
        rule_apply::{self, Rights},
        rule_service, service,
    },
};

#[cfg(feature = "enterprise")]
const DISABLED_MESSAGE: &str =
    "Telemetry Advisor is disabled for this deployment (O2_TELEMETRY_ADVISOR_ENABLED=false)";
/// The OpenFGA object every Advisor route checks, `telemetry_advisor:{org}`.
#[cfg(feature = "enterprise")]
const RESOURCE: &str = "telemetry_advisor";

/// The config and what this caller may do with it, so the page offers only what will be allowed.
#[derive(Serialize)]
pub struct AdvisorConfigView {
    #[serde(flatten)]
    pub config: AdvisorConfig,
    pub can_edit: bool,
    pub can_run: bool,
}

pub async fn get_advisor_config(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use crate::request::alert_grants::try_org_wide_allows;
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let config = match telemetry_advisor::get_config(&org_id).await {
            Ok(config) => config,
            Err(error) => return error_response(&error),
        };
        // The PUT config and POST run routes check these grants on `telemetry_advisor:{org}`.
        let (can_edit, can_run) = match tokio::join!(
            try_org_wide_allows(&org_id, &user.user_id, RESOURCE, "PUT"),
            try_org_wide_allows(&org_id, &user.user_id, RESOURCE, "POST"),
        ) {
            (Ok(can_edit), Ok(can_run)) => (can_edit, can_run),
            (Err(e), _) | (_, Err(e)) => {
                return openobserve_core::authz::unavailable::unavailable_response(
                    openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
                    e,
                );
            }
        };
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

pub async fn get_advisor_summary(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(service::summary(&org_id, &user.user_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user));
        not_enterprise()
    }
}

pub async fn list_advisor_findings(
    Path(org_id): Path<String>,
    Query(params): Query<FindingParams>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(service::findings(&org_id, &user.user_id, &params).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, params, user));
        not_enterprise()
    }
}

pub async fn list_advisor_streams(
    Path(org_id): Path<String>,
    Query(params): Query<StreamParams>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(service::streams(&org_id, &user.user_id, &params).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, params, user));
        not_enterprise()
    }
}

pub async fn get_advisor_stream_usage(
    Path((org_id, stream_type, stream_name)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let stream_type = match analysed_type(&stream_type) {
            Ok(stream_type) => stream_type,
            Err(response) => return response,
        };
        let usage = service::stream_usage(&org_id, &user.user_id, stream_type, &stream_name);
        read_response(usage.await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, stream_type, stream_name, user));
        not_enterprise()
    }
}

pub async fn list_advisor_stream_fields(
    Path((org_id, stream_type, stream_name)): Path<(String, String, String)>,
    Query(params): Query<FieldParams>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let stream_type = match analysed_type(&stream_type) {
            Ok(stream_type) => stream_type,
            Err(response) => return response,
        };
        let fields =
            service::stream_fields(&org_id, &user.user_id, stream_type, &stream_name, &params);
        read_response(fields.await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, stream_type, stream_name, params, user));
        not_enterprise()
    }
}

pub async fn list_advisor_value_fields(
    Path((org_id, stream_type, stream_name)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let stream_type = match analysed_type(&stream_type) {
            Ok(stream_type) => stream_type,
            Err(response) => return response,
        };
        let fields = service::value_fields_of(&org_id, &user.user_id, stream_type, &stream_name);
        read_response(fields.await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, stream_type, stream_name, user));
        not_enterprise()
    }
}

pub async fn list_advisor_log_patterns(
    Path((org_id, stream_type, stream_name)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let stream_type = match analysed_type(&stream_type) {
            Ok(stream_type) => stream_type,
            Err(response) => return response,
        };
        let patterns = service::stream_patterns(&org_id, &user.user_id, stream_type, &stream_name);
        read_response(patterns.await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, stream_type, stream_name, user));
        not_enterprise()
    }
}

pub async fn get_advisor_label_merge(
    Path((org_id, stream_type, stream_name)): Path<(String, String, String)>,
    Query(params): Query<LabelMergeParams>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        if analysed_type(&stream_type).ok() != Some(StreamType::Metrics) {
            return read_error(ReadError::Invalid(format!(
                "labels are merged on metric streams, not {stream_type}"
            )));
        }
        let view = label_merge::label_merge(&org_id, &user.user_id, &stream_name, &params);
        read_response(view.await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, stream_type, stream_name, params, user));
        not_enterprise()
    }
}

pub async fn analyse_advisor_stream(
    Path((org_id, stream_type, stream_name)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let stream_type = match analysed_type(&stream_type) {
            Ok(stream_type) => stream_type,
            Err(response) => return response,
        };
        match service::analyse(&org_id, &user.user_id, stream_type, &stream_name).await {
            Ok(body) => (axum::http::StatusCode::ACCEPTED, axum::Json(body)).into_response(),
            Err(error) => read_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, stream_type, stream_name, user));
        not_enterprise()
    }
}

pub async fn list_advisor_ignores(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(service::list_ignores(&org_id, &user.user_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user));
        not_enterprise()
    }
}

pub async fn ignore_advisor_finding(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    Json(request): Json<IgnoreRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(service::add_ignore(&org_id, &user.user_id, request).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user, request));
        not_enterprise()
    }
}

pub async fn restore_advisor_finding(
    Path((org_id, ignore_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        match service::delete_ignore(&org_id, &user.user_id, &ignore_id).await {
            Ok(()) => MetaHttpResponse::ok("restored"),
            Err(error) => read_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, ignore_id, user));
        not_enterprise()
    }
}

pub async fn preview_advisor_rule(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    Json(request): Json<PreviewRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(rule_service::preview(&org_id, &user.user_id, request).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user, request));
        not_enterprise()
    }
}

pub async fn list_advisor_rules(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(rule_service::list_rules(&org_id, &user.user_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user));
        not_enterprise()
    }
}

pub async fn track_advisor_rule(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    Json(request): Json<TrackRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(rule_service::track(&org_id, &user.user_id, request).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user, request));
        not_enterprise()
    }
}

pub async fn stop_tracking_advisor_rule(
    Path((org_id, rule_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let rights = match rights(&org_id, &user.user_id).await {
            Ok(rights) => rights,
            Err(unavailable) => return unavailable,
        };
        read_response(rule_service::stop_tracking(&org_id, &user.user_id, &rule_id, rights).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, rule_id, user));
        not_enterprise()
    }
}

pub async fn get_advisor_rule_effect(
    Path((org_id, rule_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        read_response(rule_service::effect(&org_id, &user.user_id, &rule_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, rule_id, user));
        not_enterprise()
    }
}

pub async fn list_advisor_fleet_targets(
    Path(org_id): Path<String>,
    Query(query): Query<FleetTargetsQuery>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let rights = match rights(&org_id, &user.user_id).await {
            Ok(rights) => rights,
            Err(unavailable) => return unavailable,
        };
        read_response(rule_apply::fleet_targets(&org_id, &user.user_id, query, rights).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, query, user));
        not_enterprise()
    }
}

pub async fn diff_advisor_fleet_edit(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    Json(request): Json<FleetDiffRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let rights = match rights(&org_id, &user.user_id).await {
            Ok(rights) => rights,
            Err(unavailable) => return unavailable,
        };
        read_response(rule_apply::fleet_diff(&org_id, &user.user_id, request, rights).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user, request));
        not_enterprise()
    }
}

pub async fn apply_advisor_rule(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    Json(request): Json<ApplyRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        let rights = match rights(&org_id, &user.user_id).await {
            Ok(rights) => rights,
            Err(unavailable) => return unavailable,
        };
        read_response(rule_apply::apply(&org_id, &user.user_id, request, rights).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, user, request));
        not_enterprise()
    }
}

/// The grants on the features the Advisor writes to; it never writes past them.
#[cfg(feature = "enterprise")]
async fn rights(org_id: &str, user_id: &str) -> Result<Rights, Response> {
    use crate::request::alert_grants::try_org_wide_allows;
    let (
        fleet_read,
        fleet_write,
        fleet_publish,
        pipeline_create,
        pipeline_update,
        pipeline_delete,
        function_create,
        function_update,
        function_delete,
    ) = tokio::join!(
        try_org_wide_allows(org_id, user_id, "fleet_configs", "GET"),
        try_org_wide_allows(org_id, user_id, "fleet_configs", "PUT"),
        try_org_wide_allows(org_id, user_id, "fleet_configs", "POST"),
        try_org_wide_allows(org_id, user_id, "pipelines", "POST"),
        try_org_wide_allows(org_id, user_id, "pipelines", "PUT"),
        try_org_wide_allows(org_id, user_id, "pipelines", "DELETE"),
        try_org_wide_allows(org_id, user_id, "functions", "POST"),
        try_org_wide_allows(org_id, user_id, "functions", "PUT"),
        try_org_wide_allows(org_id, user_id, "functions", "DELETE"),
    );
    let unavailable = |e| {
        openobserve_core::authz::unavailable::unavailable_response(
            openobserve_core::authz::unavailable::SITE_PERMISSION_CHECK,
            e,
        )
    };
    Ok(Rights {
        fleet_read: fleet_read.map_err(unavailable)?,
        fleet_write: fleet_write.map_err(unavailable)?,
        fleet_publish: fleet_publish.map_err(unavailable)?,
        pipeline_create: pipeline_create.map_err(unavailable)?,
        pipeline_update: pipeline_update.map_err(unavailable)?,
        pipeline_delete: pipeline_delete.map_err(unavailable)?,
        function_create: function_create.map_err(unavailable)?,
        function_update: function_update.map_err(unavailable)?,
        function_delete: function_delete.map_err(unavailable)?,
    })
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

#[cfg(feature = "enterprise")]
fn analysed_type(stream_type: &str) -> Result<StreamType, Response> {
    ANALYSED_STREAM_TYPES
        .into_iter()
        .find(|t| t.as_str() == stream_type)
        .ok_or_else(|| {
            MetaHttpResponse::bad_request(format!(
                "the Advisor analyses logs, metrics and traces, not {stream_type}"
            ))
        })
}

#[cfg(feature = "enterprise")]
fn read_response<T: Serialize>(result: Result<T, ReadError>) -> Response {
    match result {
        Ok(body) => MetaHttpResponse::json(body),
        Err(error) => read_error(error),
    }
}

#[cfg(feature = "enterprise")]
fn read_error(error: ReadError) -> Response {
    let status: u16 = match error {
        ReadError::Authz(unavailable) => {
            return openobserve_core::authz::list::authz_unavailable_response(unavailable);
        }
        ReadError::Invalid(_) => 400,
        ReadError::NotFound(_) => 404,
        ReadError::Conflict(_) => 409,
        ReadError::Forbidden(_) => 403,
        ReadError::Other(_) => 500,
    };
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
        let user = || {
            Headers(UserEmail {
                user_id: "u@acme".into(),
            })
        };
        let stream = || Path(("acme".to_string(), "logs".to_string(), "app".to_string()));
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
            get_advisor_summary(org(), user()).await,
            list_advisor_findings(org(), Query(FindingParams::default()), user()).await,
            list_advisor_streams(org(), Query(StreamParams::default()), user()).await,
            get_advisor_stream_usage(stream(), user()).await,
            list_advisor_stream_fields(stream(), Query(FieldParams::default()), user()).await,
            list_advisor_value_fields(stream(), user()).await,
            list_advisor_log_patterns(stream(), user()).await,
            get_advisor_label_merge(stream(), Query(LabelMergeParams::default()), user()).await,
            analyse_advisor_stream(stream(), user()).await,
            list_advisor_ignores(org(), user()).await,
            restore_advisor_finding(Path(("acme".into(), "i1".into())), user()).await,
            list_advisor_rules(org(), user()).await,
            list_advisor_fleet_targets(
                org(),
                Query(FleetTargetsQuery {
                    kind: config::meta::telemetry_advisor_rules::RuleKind::Rows,
                    stream_type: config::meta::stream::StreamType::Logs,
                    stream_name: "app".into(),
                    id: "r1".into(),
                }),
                user(),
            )
            .await,
            stop_tracking_advisor_rule(Path(("acme".into(), "r1".into())), user()).await,
            get_advisor_rule_effect(Path(("acme".into(), "r1".into())), user()).await,
        ];
        for response in responses {
            assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
        }
    }
}
