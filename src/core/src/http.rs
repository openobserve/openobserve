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
use config::meta::search::StreamResponses;
use db::alerts::{destinations::DestinationError, templates::TemplateError};
use infra::errors;

use crate::{
    alerts::{alert::AlertError, destinations::SecretRefusal},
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
    if let Some(refused) = store_refusal_response(err) {
        return refused;
    }
    // the status code mapping lives on `infra::errors::Error` so that other
    // consumers (e.g. audit logging) stay consistent with the HTTP responses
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

/// The stream `error` event for `code`, plus the hint, suggestions and trace id a one-shot body
/// built from `suggest_from` carries.
pub fn error_code_event(
    code: &errors::ErrorCodes,
    suggest_from: &errors::ErrorCodes,
    status: u16,
    trace_id: &str,
) -> StreamResponses {
    let mut guidance =
        MetaHttpResponse::error_code_with_trace_id(suggest_from, Some(trace_id.to_string()));
    crate::error_suggest::enrich(&mut guidance, suggest_from);
    // UI clients render message and detail, so those stay; agents read the hint and suggestions
    StreamResponses::Error {
        code: status,
        message: code.get_message(),
        error_detail: Some(code.get_error_detail()),
        hint: guidance.hint,
        suggestions: guidance.suggestions,
        trace_id: guidance.trace_id,
        error_code: Some(code.get_code()),
    }
}

impl From<AlertError> for Response {
    fn from(value: AlertError) -> Self {
        match &value {
            AlertError::InfraError(err) => {
                store_refusal_response(err).unwrap_or_else(|| MetaHttpResponse::internal_error(err))
            }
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
            | AlertError::StreamNotFound { .. }
            | AlertError::AlertWorkflowNotFound { .. } => MetaHttpResponse::not_found(value),
            AlertError::DecodeVrl(err) => MetaHttpResponse::bad_request(err),
            AlertError::ParseCron(err) => MetaHttpResponse::bad_request(err),
            AlertError::SendNotificationError { .. } | AlertError::ResolveStreamNameError(_) => {
                MetaHttpResponse::internal_error(value)
            }
            AlertError::GetDestinationWithTemplateError(err) => {
                MetaHttpResponse::internal_error(err)
            }
            AlertError::FeatureNotLicensed(feature) => (
                StatusCode::FORBIDDEN,
                Json(MetaHttpResponse::error_code(
                    infra::errors::ErrorCodes::LicenseFeatureNotEntitled(feature.clone()),
                )),
            )
                .into_response(),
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
        }
    }
}

pub fn destination_error_response(value: DestinationError) -> Response {
    match &value {
        DestinationError::InUse(_) => MetaHttpResponse::conflict(value),
        DestinationError::InfraError(err) => {
            store_refusal_response(err).unwrap_or_else(|| MetaHttpResponse::internal_error(err))
        }
        DestinationError::NotFound => MetaHttpResponse::not_found(value),
        DestinationError::SlackAppNeedsEnterprise => MetaHttpResponse::forbidden(value),
        DestinationError::SlackApp(refusal) => {
            use axum::response::IntoResponse;
            let status = axum::http::StatusCode::from_u16(refusal.status)
                .unwrap_or(axum::http::StatusCode::BAD_REQUEST);
            (status, axum::Json(refusal.clone())).into_response()
        }
        other_err => MetaHttpResponse::bad_request(other_err),
    }
}

pub fn template_error_response(value: TemplateError) -> Response {
    match value {
        TemplateError::InfraError(err) => store_refusal_response(&err)
            .unwrap_or_else(|| MetaHttpResponse::internal_error(TemplateError::InfraError(err))),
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
        other_err => MetaHttpResponse::bad_request(other_err),
    }
}

impl From<DashboardError> for Response {
    fn from(value: DashboardError) -> Self {
        match value {
            DashboardError::InfraError(err) => store_refusal_response(&err)
                .unwrap_or_else(|| MetaHttpResponse::internal_error(err)),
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
            PipelineError::InfraError(err) => store_refusal_response(&err)
                .unwrap_or_else(|| MetaHttpResponse::internal_error(err)),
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

/// A store refusal answers with its own status and code, never as a server error.
pub fn secret_refusal_response(refusal: &SecretRefusal) -> Response {
    let status = StatusCode::from_u16(refusal.status()).unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    (status, Json(refusal.body())).into_response()
}

/// Store codes ride in `SecretStore`, or as a `SecretRefusal` inside `OtherError`.
pub fn store_refusal_response(err: &errors::Error) -> Option<Response> {
    match err {
        errors::Error::SecretStore(code) => Some(secret_refusal_response(&(*code).into())),
        errors::Error::OtherError(e) => e.downcast_ref().map(secret_refusal_response),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use config::meta::secret_store::SecretErrorCode;

    use super::*;

    #[test]
    fn a_store_code_keeps_its_status_wherever_it_is_mapped() {
        let code = || errors::Error::SecretStore(SecretErrorCode::PinMismatch);
        let wrapped = || {
            errors::Error::OtherError(SecretRefusal::from(SecretErrorCode::SecretUseDenied).into())
        };
        assert_eq!(
            destination_error_response(DestinationError::InfraError(code())).status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            Response::from(AlertError::InfraError(wrapped())).status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(
            template_error_response(TemplateError::InfraError(code())).status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            Response::from(PipelineError::InfraError(code())).status(),
            StatusCode::CONFLICT
        );
        assert_eq!(
            map_error_to_http_response(&code(), None).status(),
            StatusCode::CONFLICT
        );
        let other = errors::Error::Message("db down".into());
        assert_eq!(
            destination_error_response(DestinationError::InfraError(other)).status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
    }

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

    #[test]
    fn a_stream_error_keeps_its_text_and_suggests_from_the_full_schema() {
        let engine = errors::ErrorCodes::SearchFieldNotFound(
            "No field named satus. Valid fields are _timestamp.".to_string(),
        );
        let full = errors::ErrorCodes::SearchFieldNotFound(
            "No field named satus. Valid fields are _timestamp, status.".to_string(),
        );
        let StreamResponses::Error {
            code,
            message,
            error_detail,
            suggestions,
            trace_id,
            error_code,
            ..
        } = error_code_event(&engine, &full, 400, "t1")
        else {
            panic!("not an error event");
        };
        assert_eq!(code, 400);
        assert_eq!(message, engine.get_message());
        assert_eq!(error_detail, Some(engine.get_error_detail()));
        assert_eq!(suggestions, Some(vec!["status".to_string()]));
        assert_eq!(trace_id.as_deref(), Some("t1"));
        assert_eq!(error_code, Some(engine.get_code()));
    }
}
