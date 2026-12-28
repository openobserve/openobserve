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

use axum::{
    Json,
    http::{HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use db::alerts::{destinations::DestinationError, templates::TemplateError};
use infra::errors;

use crate::{
    alerts::alert::AlertError,
    authz::unavailable::{self, unavailable_response},
    common::meta::http::{ERROR_HEADER, HttpResponse as MetaHttpResponse},
    dashboards::{DashboardError, reports::ReportError},
    pipeline::db::PipelineError,
};
#[cfg(feature = "enterprise")]
use crate::{
    llm_evaluations::eval_jobs::EvalJobError, providers::ProviderError,
    ratelimit::rule::RatelimitError,
};

pub fn map_error_to_http_response(err: &errors::Error, trace_id: Option<String>) -> Response {
    // the status code mapping lives on `infra::errors::Error` so that other
    // consumers (e.g. audit logging) stay consistent with the HTTP responses
    if let Some(outage) = unavailable::search_unavailable(err) {
        return unavailable::authz_unavailable_response(outage);
    }
    let status =
        StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    match err {
        errors::Error::ErrorCode(code) => {
            let mut body = MetaHttpResponse::error_code_with_trace_id(code, trace_id);
            // attach hint/did-you-mean suggestions where the code carries
            // enough information (no-op for the rest)
            crate::error_suggest::enrich(&mut body, code);
            (
                status,
                [(ERROR_HEADER, HeaderValue::from(code.get_code()))],
                Json(body),
            )
                .into_response()
        }
        // These errors don't carry a structured error code, so we don't set the
        // `X-Error-Message` header (it should only carry error codes). The full
        // message is still returned in the JSON response body.
        _ => (status, Json(MetaHttpResponse::error(status, err))).into_response(),
    }
}

impl From<AlertError> for Response {
    fn from(value: AlertError) -> Self {
        match &value {
            AlertError::InfraError(err) => MetaHttpResponse::internal_error(err),
            AlertError::CreateDefaultFolderError => MetaHttpResponse::internal_error(value),
            AlertError::AlertNameMissing
            | AlertError::AlertNameOfgaUnsupported
            | AlertError::AlertNameContainsForwardSlash
            | AlertError::ProtectedStream(_)
            | AlertError::InvalidCondition(_)
            | AlertError::TemplateNotConfigured { .. }
            | AlertError::AlertTemplateNotForAlert { .. }
            | AlertError::RealtimeMissingCustomQuery
            // Both are user input errors -> 400, same as the other
            // trigger-condition validations.
            | AlertError::InvalidWarningThreshold(_)
            | AlertError::InvalidAggregationThreshold(_)
            | AlertError::InvalidMultiAlert(_)
            | AlertError::WarningThresholdOnRealtimeAlert
            | AlertError::WarningOnCoverageGate { .. }
            | AlertError::PromqlWarningWithoutCondition
            | AlertError::InvalidTag(_)
            // Feature 5: every variant names its own bound, so the body is
            // actionable. A dangling `slo_id` is user input too — the alert
            // being saved is what is wrong, not a missing resource the caller
            // asked for.
            | AlertError::InvalidSloAlert(_)
            | AlertError::SqlMissingQuery
            | AlertError::SqlContainsSelectStar
            | AlertError::PromRuleStreamMissing(_)
            | AlertError::PromqlMissingQuery
            | AlertError::PromqlMissingCondition
            | AlertError::SqlUnsupportedQueryType { .. }
            | AlertError::PeriodExceedsMaxQueryRange { .. }
            | AlertError::AlertIdMissing
            | AlertError::PendingPeriodOnRealtimeAlert
            | AlertError::NegativePendingPeriod
            | AlertError::KeepFiringForOutOfRange
            | AlertError::FrequencyOutOfRange
            | AlertError::SilenceOutOfRange
            | AlertError::ToleranceOutOfRange
            | AlertError::TzOffsetOutOfRange
            | AlertError::CronHasNoFutureOccurrence { .. }
            | AlertError::RecoveryOnRealtimeAlert
            | AlertError::RepeatSuppressionOnRealtimeAlert
            | AlertError::RecoveryDestinationsWithoutRecovery
            | AlertError::RecoveryDestinationIsPlatform { .. }
            | AlertError::RecoveryNeedsJsonPayload { .. }
            | AlertError::RecoveryNeedsRoutingKey { .. }
            | AlertError::MultiAlertGroupingError(_)
            | AlertError::GroupByColumnNotFound { .. }
            | AlertError::FieldNotFound { .. }
            | AlertError::JiraDestinationNotSupported { .. } => MetaHttpResponse::bad_request(value),
            // S-16 PR 4. A conflict, not a bad request: the alert being sent is
            // fine on its own terms — it is the SLOs that already exist and
            // measure from it that the request collides with. Both messages
            // name them, so the 409 body says what to change.
            AlertError::CreateAlreadyExists
            | AlertError::AlertSourceOfSlos { .. }
            | AlertError::AlertReferencedByComposites { .. }
            | AlertError::AlertSourceEditBreaksSlos { .. } => MetaHttpResponse::conflict(value),
            AlertError::RealtimeAlertStartsAutoResolves { .. } => {
                reasoned(StatusCode::BAD_REQUEST, &value)
            }
            AlertError::IncidentAlertStartsAutoResolves { .. } => {
                reasoned(StatusCode::CONFLICT, &value)
            }
            AlertError::EditConflict => {
                let mut body = MetaHttpResponse::error(StatusCode::CONFLICT, &value);
                body.error_detail = Some(crate::alerts::alert::EDIT_CONFLICT_DETAIL.to_string());
                (StatusCode::CONFLICT, Json(body)).into_response()
            }
            AlertError::CompositeGraphLockUnavailable(_) => (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(MetaHttpResponse::error(StatusCode::SERVICE_UNAVAILABLE, value)),
            )
                .into_response(),
            AlertError::CreateFolderNotFound
            | AlertError::MoveDestinationFolderNotFound
            | AlertError::AlertNotFound
            | AlertError::AlertDestinationNotFound { .. }
            | AlertError::AlertTemplateNotFound { .. }
            | AlertError::StreamNotFound { .. } => MetaHttpResponse::not_found(value),
            AlertError::DecodeVrl(err) => MetaHttpResponse::bad_request(err),
            AlertError::ParseCron(err) => MetaHttpResponse::bad_request(err),
            AlertError::InvalidCronFieldCount => MetaHttpResponse::bad_request(value),
            AlertError::SendNotificationError { .. } | AlertError::ResolveStreamNameError(_) => {
                MetaHttpResponse::internal_error(value)
            }
            AlertError::GetDestinationWithTemplateError(err) => {
                MetaHttpResponse::internal_error(err)
            }
            AlertError::FeatureNotContracted(features) => (
                StatusCode::FORBIDDEN,
                Json(MetaHttpResponse::error_code(
                    infra::errors::ErrorCodes::ContractFeatureNotEntitled(features.clone()),
                )),
            )
                .into_response(),
            AlertError::PermittedAlertsMissingUser => MetaHttpResponse::forbidden(""),
            AlertError::PermittedAlertsValidator(err) => MetaHttpResponse::forbidden(err),
            AlertError::NotSupportedAlertDestinationType(err) => MetaHttpResponse::forbidden(err),
            AlertError::PermissionDenied | AlertError::UserNotFound => {
                MetaHttpResponse::forbidden("Unauthorized access")
            }
            AlertError::AuthzUnavailable(err) => {
                unavailable_response(unavailable::SITE_PERMISSION_CHECK, *err)
            }
        }
    }
}

/// An alert refusal a client tells apart by `reason`, beside the usual code and message.
fn reasoned(status: StatusCode, refusal: &AlertError) -> Response {
    let body = serde_json::json!({
        "code": status.as_u16(),
        "message": refusal.to_string(),
        "reason": refusal.reason(),
    });
    (status, Json(body)).into_response()
}

pub fn destination_error_response(value: DestinationError) -> Response {
    match &value {
        DestinationError::InUse(_) => MetaHttpResponse::conflict(value),
        DestinationError::InfraError(err) => MetaHttpResponse::internal_error(err),
        DestinationError::NotFound => MetaHttpResponse::not_found(value),
        DestinationError::Stale => MetaHttpResponse::precondition_failed(value),
        DestinationError::SlackAppNeedsEnterprise => MetaHttpResponse::forbidden(value),
        DestinationError::SecretRef(code) => secret_ref_response(code, &value.to_string()),
        DestinationError::SlackApp(refusal) => {
            use axum::response::IntoResponse;
            let status = axum::http::StatusCode::from_u16(refusal.status)
                .unwrap_or(axum::http::StatusCode::BAD_REQUEST);
            (status, axum::Json(refusal.clone())).into_response()
        }
        other_err => MetaHttpResponse::bad_request(other_err),
    }
}

/// A refused `{{secrets.NAME}}` ref: 403 when the caller may not use it or the store is off, 502
/// when the provider could not be read, 503 on an outage, else 400; `secret_error` is the code.
pub fn secret_ref_response(code: &str, message: &str) -> Response {
    if code == "authz_unavailable" {
        let mut extra = serde_json::Map::new();
        extra.insert("secret_error".to_string(), code.into());
        let outage =
            unavailable::AuthzUnavailable::from(unavailable::UnavailableReason::MissingAnswer);
        return unavailable::authz_unavailable_response_with(outage, extra);
    }
    let status = match code {
        "use_denied" | "store_disabled" => StatusCode::FORBIDDEN,
        code if code.starts_with("fetch_failed") => StatusCode::BAD_GATEWAY,
        _ => StatusCode::BAD_REQUEST,
    };
    let body = serde_json::json!({
        "code": status.as_u16(),
        "message": message,
        "secret_error": code,
    });
    (status, Json(body)).into_response()
}

pub fn template_error_response(value: TemplateError) -> Response {
    match value {
        TemplateError::InfraError(err) => {
            MetaHttpResponse::internal_error(TemplateError::InfraError(err))
        }
        TemplateError::NotFound => MetaHttpResponse::not_found(TemplateError::NotFound),
        TemplateError::DeleteWithDestination(destination) => {
            MetaHttpResponse::conflict(TemplateError::DeleteWithDestination(destination))
        }
        TemplateError::DeleteWithBinding(by) => {
            MetaHttpResponse::conflict(TemplateError::DeleteWithBinding(by))
        }
        TemplateError::PrebuiltReadOnly(name) => {
            MetaHttpResponse::forbidden(TemplateError::PrebuiltReadOnly(name))
        }
        TemplateError::SecretRef(code) => {
            secret_ref_response(code, &TemplateError::SecretRef(code).to_string())
        }
        other_err => MetaHttpResponse::bad_request(other_err),
    }
}

impl From<DashboardError> for Response {
    fn from(value: DashboardError) -> Self {
        match value {
            DashboardError::InfraError(err) => MetaHttpResponse::internal_error(err),
            DashboardError::DashboardNotFound => MetaHttpResponse::not_found("Dashboard not found"),
            DashboardError::UpdateMissingHash => MetaHttpResponse::bad_request(
                "Request to update existing dashboard with missing or invalid hash value",
            ),
            DashboardError::UpdateConflictingHash => MetaHttpResponse::conflict(
                "Conflict: Failed to save due to concurrent changes. Please refresh the page after backing up your work to avoid losing changes.",
            ),
            DashboardError::PutMissingTitle => {
                MetaHttpResponse::bad_request("Dashboard should have title")
            }
            DashboardError::MoveMissingFolderParam => MetaHttpResponse::bad_request(
                "Please specify from & to folder from dashboard movement",
            ),
            DashboardError::MoveSourceFolderChanged => {
                MetaHttpResponse::conflict(DashboardError::MoveSourceFolderChanged)
            }
            DashboardError::MoveDestinationFolderNotFound
            | DashboardError::CreateFolderNotFound => {
                MetaHttpResponse::not_found("Folder not found")
            }
            DashboardError::CreateDefaultFolder => {
                MetaHttpResponse::internal_error("Error saving default folder")
            }
            DashboardError::MoveDashboardDeleteOld(dashb_id, folder_id, e) => {
                MetaHttpResponse::internal_error(format!(
                    "error deleting the dashboard {dashb_id} from old folder {folder_id} : {e}"
                ))
            }
            DashboardError::ListPermittedDashboardsError(err) => MetaHttpResponse::forbidden(err),
            DashboardError::UserNotFound => MetaHttpResponse::unauthorized("User not found"),
            DashboardError::PermissionDenied => MetaHttpResponse::forbidden("Permission denied"),
            DashboardError::AuthzUnavailable(err) => {
                unavailable_response(unavailable::SITE_PERMISSION_CHECK, err)
            }
            DashboardError::PanelUnsupportedVersion => MetaHttpResponse::bad_request(
                "Panel operations are only supported for v8 dashboards",
            ),
            DashboardError::TabNotFound(tab_id) => {
                MetaHttpResponse::not_found(format!("Tab not found: {tab_id}"))
            }
            DashboardError::PanelNotFound(panel_id) => {
                MetaHttpResponse::not_found(format!("Panel not found: {panel_id}"))
            }
            DashboardError::PanelAlreadyExists(panel_id, tab_id) => MetaHttpResponse::conflict(
                format!("Panel with id {panel_id} already exists in tab {tab_id}"),
            ),
            DashboardError::TooManyAnnotationSources(max) => MetaHttpResponse::bad_request(
                format!("A dashboard can have at most {max} annotation sources"),
            ),
            DashboardError::InvalidAnnotationSource(reason) => {
                MetaHttpResponse::bad_request(reason)
            }
        }
    }
}

impl From<ReportError> for Response {
    fn from(value: ReportError) -> Self {
        match &value {
            ReportError::SmtpNotEnabled | ReportError::ChromeNotEnabled => {
                MetaHttpResponse::internal_error(value)
            }
            ReportError::ReportUsernamePasswordNotSet
            | ReportError::NameContainsOpenFgaUnsupportedCharacters
            | ReportError::NameIsEmpty
            | ReportError::NameContainsForwardSlash
            | ReportError::CreateReportNameAlreadyUsed
            | ReportError::OrgMismatch
            | ReportError::NoDashboards
            | ReportError::InlineAttachmentTypeNotSupportedForPdf
            | ReportError::NoDashboardTabs
            | ReportError::NoDestinations
            | ReportError::TzOffsetOutOfRange
            | ReportError::CronHasNoFutureOccurrence { .. }
            | ReportError::NegativeInterval => MetaHttpResponse::bad_request(value),
            ReportError::ReportNotFound
            | ReportError::DashboardTabNotFound
            | ReportError::FolderNotFound => MetaHttpResponse::not_found(value),
            ReportError::ParseCronError(e) => MetaHttpResponse::bad_request(e),
            ReportError::DbError(e) => MetaHttpResponse::internal_error(e),
            ReportError::SendReportError(e) => MetaHttpResponse::internal_error(e),
            ReportError::CreateDefaultFolderError => MetaHttpResponse::internal_error(value),
        }
    }
}

impl From<PipelineError> for Response {
    fn from(value: PipelineError) -> Self {
        match value {
            PipelineError::InfraError(err) => MetaHttpResponse::internal_error(err),
            PipelineError::NotFound(_) => MetaHttpResponse::not_found(value),
            PipelineError::Modified(_) | PipelineError::RunInProgress(_) => {
                MetaHttpResponse::conflict(value)
            }
            PipelineError::Refused(refusal) => refusal.into_response(),
            error => MetaHttpResponse::bad_request(error),
        }
    }
}

#[cfg(feature = "enterprise")]
impl From<EvalJobError> for Response {
    fn from(value: EvalJobError) -> Self {
        match value {
            EvalJobError::InfraError(err) => {
                log::error!("[EvalJob] internal error: {err}");
                MetaHttpResponse::internal_error("Internal server error")
            }
            EvalJobError::NotFound => MetaHttpResponse::not_found(value),
            EvalJobError::ReconcilerError(err) => {
                log::error!("[EvalJob] reconciler error: {err}");
                MetaHttpResponse::internal_error("Internal server error")
            }
            EvalJobError::TaskPublish(err) => {
                log::error!("[EvalJob] task publish error: {err}");
                MetaHttpResponse::internal_error("Internal server error")
            }
            EvalJobError::InvalidStatus(_)
            | EvalJobError::InvalidStatusTransition { .. }
            | EvalJobError::InvalidJob(_) => MetaHttpResponse::bad_request(value),
        }
    }
}

#[cfg(feature = "enterprise")]
impl From<ProviderError> for Response {
    fn from(value: ProviderError) -> Self {
        match value {
            ProviderError::InfraError(err) => {
                log::error!("[Provider] internal error: {err}");
                MetaHttpResponse::internal_error("Internal server error")
            }
            ProviderError::MissingName => {
                MetaHttpResponse::bad_request("Provider name cannot be empty")
            }
            ProviderError::ProviderNameAlreadyExists => MetaHttpResponse::bad_request(
                "Provider with this name already exists in this organization",
            ),
            ProviderError::NotFound => MetaHttpResponse::not_found("Provider not found"),
            ProviderError::InvalidConfig(err) => MetaHttpResponse::bad_request(err),
            ProviderError::ProviderInUse(scorers) => MetaHttpResponse::conflict(format!(
                "Provider is used by active scorers: {scorers}. Unlink or replace the provider before deleting it."
            )),
            ProviderError::SecretRef(code) => secret_ref_response(code, &value.to_string()),
        }
    }
}

#[cfg(feature = "enterprise")]
impl From<RatelimitError> for Response {
    fn from(value: RatelimitError) -> Self {
        match value {
            RatelimitError::NotFound(_) => MetaHttpResponse::not_found(value),
            error => MetaHttpResponse::bad_request(error),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_error_code_response_sets_numeric_code_header() {
        // Error-code responses carry only the numeric error code in the header
        // (e.g. 20002 for SearchStreamNotFound), never the message.
        let err = errors::Error::ErrorCode(errors::ErrorCodes::SearchStreamNotFound(
            "nginx".to_string(),
        ));
        let resp = map_error_to_http_response(&err, None);
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert_eq!(resp.headers().get(ERROR_HEADER).unwrap(), "20002");
    }

    #[test]
    fn test_non_code_error_omits_header() {
        // Errors without a structured code don't set the header at all; the
        // message is surfaced only in the JSON body.
        let err = errors::Error::SerdeJsonError(
            serde_json::from_str::<serde_json::Value>("{").unwrap_err(),
        );
        let resp = map_error_to_http_response(&err, None);
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        assert!(resp.headers().get(ERROR_HEADER).is_none());
    }

    #[tokio::test]
    async fn an_alert_edit_refused_for_its_autoresolves_names_a_reason() {
        let names = || "Restart pods, Roll back".to_string();
        let cases = [
            (
                AlertError::RealtimeAlertStartsAutoResolves { names: names() },
                StatusCode::BAD_REQUEST,
                "realtime_alert",
            ),
            (
                AlertError::IncidentAlertStartsAutoResolves { names: names() },
                StatusCode::CONFLICT,
                "second_automatic",
            ),
        ];
        for (refusal, status, reason) in cases {
            let message = refusal.to_string();
            let resp = Response::from(refusal);
            assert_eq!(resp.status(), status, "{reason}");
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX).await;
            let body: serde_json::Value = serde_json::from_slice(&body.unwrap()).unwrap();
            assert_eq!(body["reason"], reason);
            assert_eq!(body["message"], message.as_str());
        }
    }

    #[tokio::test]
    async fn a_search_authz_outage_answers_the_shared_unavailable_response() {
        let err =
            errors::Error::ErrorCode(errors::ErrorCodes::AuthzUnavailable("timeout".to_string()));
        let resp = map_error_to_http_response(&err, Some("trace-1".to_string()));
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()[axum::http::header::RETRY_AFTER], "3");
        assert_eq!(resp.headers()["x-o2-authz"], "unavailable");
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["error_code"], "authz_unavailable");
        assert_eq!(body["code"], 503);
    }

    #[test]
    fn an_alert_or_dashboard_outage_is_a_503_and_a_deny_stays_a_403() {
        use crate::authz::unavailable::{AuthzUnavailable, UnavailableReason};

        let outage = AuthzUnavailable::from(UnavailableReason::Timeout);
        let resp: Response = AlertError::AuthzUnavailable(outage).into();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()["x-o2-authz"], "unavailable");
        let resp: Response = AlertError::PermissionDenied.into();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let resp: Response = DashboardError::AuthzUnavailable(outage).into();
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        let resp: Response = DashboardError::PermissionDenied.into();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn a_secret_ref_outage_is_a_retryable_503_not_a_400() {
        let code = "authz_unavailable";
        let resp = secret_ref_response(code, "try again");
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(resp.headers()[axum::http::header::RETRY_AFTER], "3");
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["secret_error"], code);
        assert_eq!(body["code"], 503);
        let resp = secret_ref_response("authz_unavailable", "x");
        assert_eq!(resp.headers()["x-o2-authz"], "unavailable");
        assert_eq!(
            secret_ref_response("ref_typo", "x").status(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            secret_ref_response("use_denied", "x").status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            secret_ref_response("fetch_failed:unavailable", "x").status(),
            StatusCode::BAD_GATEWAY
        );
    }
}
