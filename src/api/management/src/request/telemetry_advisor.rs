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
    telemetry_advisor::{RunResponse, UpdateAdvisorConfig},
    telemetry_advisor_rules::{ApplyRequest, FleetDiffRequest, PreviewRequest, TrackRequest},
};
use infra::table::entity::{
    advisor_configs::Model as AdvisorConfig, advisor_ignores::Model as AdvisorIgnore,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::UserEmail,
    telemetry_advisor::{
        label_merge::{LabelMergeParams, LabelMergeView},
        read::{
            AnalyseView, FieldParams, FieldsView, FindingParams, FindingView, IgnoreRequest, Page,
            StreamParams, StreamView, SummaryView, UsageView, ValueFieldsView,
        },
        rules::{
            EffectView, FleetDiffView, FleetTargetsQuery, FleetTargetsView, PatternsView,
            PreviewView, RuleView,
        },
    },
};
use serde::Serialize;
#[cfg(feature = "enterprise")]
use {
    axum::response::IntoResponse,
    config::meta::{stream::StreamType, telemetry_advisor::ANALYSED_STREAM_TYPES},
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
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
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
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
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
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/summary",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "GetTelemetryAdvisorSummary",
    summary = "Last Telemetry Advisor run and its open findings",
    description = "Returns the last run (time, region, streams covered and failed, error), the analysis window and the query history read so far, and the open findings by kind on the streams the caller can read.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = SummaryView),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Telemetry Advisor is disabled for this deployment", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/findings",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ListTelemetryAdvisorFindings",
    summary = "Judgments of the last Telemetry Advisor run",
    description = "Lists the judgments of the last run on streams the caller can read, largest estimated volume first, each with its ignore if a user ignored it. `state` picks open (default), ignored or all.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), FindingParams),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Page<FindingView>),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Telemetry Advisor is disabled for this deployment", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "list"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/streams",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ListTelemetryAdvisorStreams",
    summary = "Streams with their volume and use",
    description = "Lists the streams of the last run the caller can read, by volume per day: rows, searches in the window, last searched day, saved objects reading them and open findings.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), StreamParams),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Page<StreamView>),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Telemetry Advisor is disabled for this deployment", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "list"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/streams/{stream_type}/{stream_name}/usage",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "GetTelemetryAdvisorStreamUsage",
    summary = "Searches per day and saved objects reading one stream",
    description = "Searches per day over the analysis window, searches whose text could not be parsed, and the saved objects that read the stream. Objects the caller cannot open are counted, not named; kinds of object that are not checked are listed.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_type" = String, Path, description = "logs, metrics or traces"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = UsageView),
        (status = 400, description = "A stream type the Advisor does not analyse", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/streams/{stream_type}/{stream_name}/fields",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ListTelemetryAdvisorStreamFields",
    summary = "Fields of one stream with how searches use them",
    description = "Lists the stream's fields with their type, index settings and the searches in the window that filtered, grouped or selected on each. Once the stream is sampled, each field also has its estimated size and share of the sampled files, its empty ratio, average value size, distinct values in the sample and the patterns its values matched; `sample` says when and from how many files. `flag` keeps fields the last run judged unused or sensitive; `sort` is size, name or queries.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_type" = String, Path, description = "logs, metrics or traces"),
        ("stream_name" = String, Path, description = "Stream name"),
        FieldParams,
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = FieldsView),
        (status = 400, description = "A stream type the Advisor does not analyse", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "list"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/streams/{stream_type}/{stream_name}/value-fields",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ListTelemetryAdvisorValueFields",
    summary = "Fields with few values in one stream's latest sample",
    description = "Lists the fields with at most 50 distinct values and at most half of the rows empty in the stream's latest sample. The values themselves are not stored; an unsampled stream answers `sampled: false`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_type" = String, Path, description = "logs, metrics or traces"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = ValueFieldsView),
        (status = 400, description = "A stream type the Advisor does not analyse", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "list"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/streams/{stream_type}/{stream_name}/patterns",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ListTelemetryAdvisorLogPatterns",
    summary = "Log patterns of one stream's latest sample",
    description = "Lists up to 20 log patterns mined from the stream's latest sample: the template, its share of the sampled rows and its condition, never a row value. A pattern whose condition matched all its sampled rows and few others carries the search that counts it over 7 days, the same filter for the Logs page and the rows rule that drops it. `total` counts the stream's rows over the same days. An unsampled stream answers `sampled: false`.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_type" = String, Path, description = "logs"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = PatternsView),
        (status = 400, description = "Not a log stream", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "list"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/streams/{stream_type}/{stream_name}/label-merge",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "GetTelemetryAdvisorLabelMerge",
    summary = "What merging labels of one metric would change",
    description = "Analysis only. For the chosen labels of a metric stream: its active series in the latest indexed hour of the last day, with every label and with the chosen labels merged, counted from the `.midx` sidecars; the searches over the window that name a chosen label or keep every label; the saved objects whose result would change; and the gaps that keep the analysis from being complete. `__name__`, `le` and `quantile` cannot be merged.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_type" = String, Path, description = "metrics"),
        ("stream_name" = String, Path, description = "Stream name"),
        LabelMergeParams,
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = LabelMergeView),
        (status = 400, description = "Not a metric stream, or a label that is unknown or protected", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "list"}))
    )
)]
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

#[utoipa::path(
    post,
    path = "/{org_id}/advisor/streams/{stream_type}/{stream_name}/analyse",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "AnalyseTelemetryAdvisorStream",
    summary = "Sample one stream now",
    description = "Starts the same sample the scheduled run takes, for one logs or metrics stream: 28 files of the last 7 days, their footers and 1,000 rows of each. It computes no query history. Refused within an hour of the stream's last sample or while it is already running; it waits for one of the node's sampling slots. Needs read access to the stream, not update access.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_type" = String, Path, description = "logs or metrics"),
        ("stream_name" = String, Path, description = "Stream name"),
    ),
    responses(
        (status = 202, description = "Started", content_type = "application/json", body = AnalyseView),
        (status = 400, description = "A stream type that is not sampled, the Advisor is off for this organization, or the stream has no file in the 7 days before today", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 409, description = "Sampled less than an hour ago, or being sampled now", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "create"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/ignores",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ListTelemetryAdvisorIgnores",
    summary = "Ignored judgments",
    description = "Lists the judgments users ignored, on streams the caller can read, newest first.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<AdvisorIgnore>),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Telemetry Advisor is disabled for this deployment", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "list"}))
    )
)]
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

#[utoipa::path(
    post,
    path = "/{org_id}/advisor/ignores",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "IgnoreTelemetryAdvisorFinding",
    summary = "Ignore a judgment",
    description = "Takes a judgment off the lists and the counts until a user restores it; the facts stay. The caller must be able to read the stream. `field` names the field of an index_remove judgment and is empty otherwise.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = IgnoreRequest, description = "The judgment and an optional reason", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = AdvisorIgnore),
        (status = 400, description = "Not a judgment the Advisor makes", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 409, description = "The judgment is already ignored", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "create"}))
    )
)]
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

#[utoipa::path(
    delete,
    path = "/{org_id}/advisor/ignores/{ignore_id}",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "RestoreTelemetryAdvisorFinding",
    summary = "Restore an ignored judgment",
    description = "Removes the ignore, so the judgment returns to the lists on the next read. The caller must be able to read the stream.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("ignore_id" = String, Path, description = "Ignore id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
        (status = 404, description = "Disabled, no such ignore, or a stream the caller cannot read", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "delete"}))
    )
)]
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

#[utoipa::path(
    post,
    path = "/{org_id}/advisor/rules/preview",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "PreviewTelemetryAdvisorRule",
    summary = "Preview a drop rule",
    description = "Checks a rows, field or metric stream rule and answers what the user needs before applying it by hand: the count query the UI runs for a rows rule, the stored volume and field figures, the saved objects and past searches that would lose data, the collector snippet, the pipeline condition and any tracked rule with the same target. Writes nothing.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = PreviewRequest, description = "The rule and any corrected collector keys", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = PreviewView),
        (status = 400, description = "A rule the Advisor cannot make", content_type = "application/json", body = Object),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/rules",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ListTelemetryAdvisorRules",
    summary = "Rules the Advisor tracks",
    description = "Lists the drop rules users registered, on streams the caller can read, newest first.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Vec<RuleView>),
        (status = 404, description = "Telemetry Advisor is disabled for this deployment", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "list"}))
    )
)]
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

#[utoipa::path(
    post,
    path = "/{org_id}/advisor/rules",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "TrackTelemetryAdvisorRule",
    summary = "Register a rule the user applied",
    description = "Records that the user applied the previewed change by hand, under the id the preview gave. Changes nothing outside the Advisor. The caller must be able to read the stream; the same rule tracked twice answers 409.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = TrackRequest, description = "The previewed rule, its id and where it was applied", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = RuleView),
        (status = 400, description = "A rule the Advisor cannot make", content_type = "application/json", body = Object),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 409, description = "The same rule is already tracked", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "create"}))
    )
)]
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

#[utoipa::path(
    delete,
    path = "/{org_id}/advisor/rules/{rule_id}",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "StopTrackingTelemetryAdvisorRule",
    summary = "Stop tracking a rule",
    description = "Removes the rule from the Advisor. It undoes nothing: the change at the sender or in the pipeline stays.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("rule_id" = String, Path, description = "Rule id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Disabled, no such rule, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "delete"}))
    )
)]
pub async fn stop_tracking_advisor_rule(
    Path((org_id, rule_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(disabled) = deployment_disabled() {
            return disabled;
        }
        match rule_service::stop_tracking(&org_id, &user.user_id, &rule_id).await {
            Ok(()) => MetaHttpResponse::ok("stopped tracking"),
            Err(error) => read_error(error),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop((org_id, rule_id, user));
        not_enterprise()
    }
}

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/rules/{rule_id}/effect",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "GetTelemetryAdvisorRuleEffect",
    summary = "What one rule changed",
    description = "Answers the two counts the UI runs to judge the rule: the week before it was registered and the last day, with the stored volume to size them.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("rule_id" = String, Path, description = "Rule id"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = EffectView),
        (status = 404, description = "Disabled, no such rule, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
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

#[utoipa::path(
    get,
    path = "/{org_id}/advisor/rules/fleet-targets",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ListTelemetryAdvisorFleetTargets",
    summary = "Fleet configurations that send a rule's data",
    description = "Lists the Fleet configurations with a collector pipeline that sends the rule's data to the stream, each pipeline classed exclusive, shared (also exports elsewhere) or unresolved (its stream header is a variable). A configuration with another user's open draft is listed as blocked. Needs read on Fleet configurations.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), FleetTargetsQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = FleetTargetsView),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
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

#[utoipa::path(
    post,
    path = "/{org_id}/advisor/rules/fleet-diff",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "DiffTelemetryAdvisorFleetEdit",
    summary = "The Fleet edit a rule would save",
    description = "Returns the diff of the rule's processor added to one configuration pipeline, made on the caller's open draft or the latest published version, and the token an apply must carry. `refused` says why the snippet is the way instead. Writes nothing.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = FleetDiffRequest, description = "The rule and the configuration pipeline", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = FleetDiffView),
        (status = 400, description = "A rule the Advisor cannot make", content_type = "application/json", body = Object),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 409, description = "Another user has an open draft of the configuration", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "get"}))
    )
)]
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

#[utoipa::path(
    post,
    path = "/{org_id}/advisor/rules/apply",
    context_path = "/api",
    tag = "Telemetry Advisor",
    operation_id = "ApplyTelemetryAdvisorRule",
    summary = "Write a rule's change and track it",
    description = "Registers the rule as pending, then saves its processor as a Fleet draft or creates or extends the Advisor's own realtime pipeline, then confirms the rule. The caller needs the permission of the feature written to. 409 on a tracked target, another user's draft, a draft or a pipeline that changed since it was read.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = ApplyRequest, description = "The rule, the path and, for Fleet, the configuration and the diff token", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = RuleView),
        (status = 400, description = "A rule or a path the Advisor cannot write", content_type = "application/json", body = Object),
        (status = 404, description = "Disabled, or a stream the caller cannot read", content_type = "application/json", body = Object),
        (status = 409, description = "Already tracked, or the configuration or pipeline changed", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden, or not an enterprise build", content_type = "application/json", body = Object),
        (status = 503, description = "Permission service unavailable", content_type = "application/json", body = inline(openobserve_core::authz::unavailable::AuthzUnavailableBody),
            headers(("Retry-After" = u32, description = "3 seconds"), ("X-O2-Authz" = String, description = "unavailable"))),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Telemetry Advisor", "operation": "create"}))
    )
)]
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
        pipeline_create,
        pipeline_update,
        function_create,
        function_update,
    ) = tokio::join!(
        try_org_wide_allows(org_id, user_id, "fleet_configs", "GET"),
        try_org_wide_allows(org_id, user_id, "fleet_configs", "PUT"),
        try_org_wide_allows(org_id, user_id, "pipelines", "POST"),
        try_org_wide_allows(org_id, user_id, "pipelines", "PUT"),
        try_org_wide_allows(org_id, user_id, "functions", "POST"),
        try_org_wide_allows(org_id, user_id, "functions", "PUT"),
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
        pipeline_create: pipeline_create.map_err(unavailable)?,
        pipeline_update: pipeline_update.map_err(unavailable)?,
        function_create: function_create.map_err(unavailable)?,
        function_update: function_update.map_err(unavailable)?,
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
