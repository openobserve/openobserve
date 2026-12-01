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
use axum::{Json, extract::FromRequest, http::StatusCode, response::IntoResponse};
use axum::{
    extract::{Path, Request},
    response::Response,
};
use common::meta::incidents_v2::incidents_v2_off_response;
#[cfg(feature = "enterprise")]
use config::meta::alerts::{
    ack::{AckSource, ProblemAckRequest},
    incidents::WatchLimit,
    recovery::transitions::RecoveryEvent,
    what_changed::ChangeRow,
};
#[cfg(feature = "enterprise")]
use infra::table::entity::alert_incidents as incident;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_api_common::{auth::delegation::DelegatedCaller, extractors::ValidatedJson};
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::{
    ack::Caller,
    incidents::mitigations::{
        self, ClaimRequest, Claimed, CurrentAttempt, MitigationError, RecordRequest, Recorded,
        Retracted, WatchReadSources,
    },
};
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use serde::de::DeserializeOwned;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::{alerts::ack, security};

#[cfg(feature = "enterprise")]
#[derive(serde::Serialize, utoipa::ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum RecordMitigationConflicts {
    Attempt(CurrentAttempt),
    Change {
        #[schema(required)]
        current_change: Option<Box<ChangeRow>>,
    },
    Ownership {
        #[schema(required)]
        acked: Option<String>,
        #[schema(required)]
        assigned_to: Option<String>,
    },
    Error(MetaHttpResponse),
}

#[cfg(feature = "enterprise")]
config::any_of_schema!(RecordMitigationConflict, RecordMitigationConflicts);

#[cfg(feature = "enterprise")]
#[derive(serde::Serialize, utoipa::ToSchema)]
struct RevivalBudgetConflict {
    code: u16,
    message: String,
    watch_cap: usize,
    watch_limit: WatchLimit,
}

#[cfg(feature = "enterprise")]
#[derive(serde::Serialize, utoipa::ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum RetractMitigationConflicts {
    Budget(RevivalBudgetConflict),
    Error(MetaHttpResponse),
}

#[cfg(feature = "enterprise")]
config::any_of_schema!(RetractMitigationConflict, RetractMitigationConflicts);

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/mitigations",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RecordIncidentMitigation",
    summary = "Record an incident mitigation",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = RecordRequest,
    responses(
        (status = 200, description = "Fix recorded", body = Recorded),
        (status = 400, description = "Invalid request or recovery condition"),
        (status = 403, description = "Caller cannot record the fix"),
        (status = 404, description = "Incident not found"),
        (status = 409, description = "Current attempt, observed change or incident state conflict", body = RecordMitigationConflict),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/mitigations",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RecordIncidentMitigation",
    summary = "Record an incident mitigation",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn record(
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
        match record_request(&org, &incident, &user.user_id, request).await {
            Ok(value) => MetaHttpResponse::json(value),
            Err(response) => response,
        }
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/mitigations/{attempt_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RetractIncidentMitigation",
    summary = "Retract an incident mitigation",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("attempt_id" = String, Path)),
    responses(
        (status = 200, description = "Fix retracted", body = Retracted),
        (status = 403, description = "Caller cannot retract the fix"),
        (status = 404, description = "Incident not found"),
        (status = 409, description = "Attempt cannot be retracted or Incidents v2 is off", body = RetractMitigationConflict),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/mitigations/{attempt_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RetractIncidentMitigation",
    summary = "Retract an incident mitigation",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path),
        ("incident_id" = String, Path),
        ("attempt_id" = String, Path),
    ),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn retract(
    Path((org, incident, attempt)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, attempt, user, request);
        incidents_v2_off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        let actor = &user.user_id;
        if let Err(response) = authorize(actor, &org, &request) {
            return response;
        }
        match mitigations::retract(&org, &incident, &attempt, actor).await {
            Ok(result) => MetaHttpResponse::json(result),
            Err(error) => error_response(error),
        }
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/mitigations/claims",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ClaimIncidentMitigation",
    summary = "Claim an incident mitigation option",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = ClaimRequest,
    responses(
        (status = 200, description = "Fix option claimed", body = Claimed),
        (status = 403, description = "Caller cannot claim the option"),
        (status = 404, description = "Incident not found"),
        (status = 409, description = "Incident is closed or Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/mitigations/claims",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ClaimIncidentMitigation",
    summary = "Claim an incident mitigation option",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = MetaHttpResponse)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn claim(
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
        let actor = &user.user_id;
        if let Err(response) = authorize(actor, &org, &request) {
            return response;
        }
        let body = match json_body(request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        match mitigations::claim(&org, &incident, actor, body).await {
            Ok(result) => MetaHttpResponse::json(result),
            Err(error) => error_response(error),
        }
    }
}

#[cfg(feature = "enterprise")]
pub(super) fn authorize(actor: &str, org: &str, request: &Request) -> Result<Caller, Response> {
    if !common::meta::incidents_v2::incidents_v2_enabled() {
        return Err(incidents_v2_off_response());
    }
    let delegated = request.extensions().get::<DelegatedCaller>();
    let caller = ack::caller_of(org, actor, delegated, request.headers());
    if caller.ai || delegated.is_some() {
        return Err(MetaHttpResponse::forbidden(
            "Only a person can change incident mitigations",
        ));
    }
    Ok(caller)
}

#[cfg(feature = "enterprise")]
pub(super) async fn json_body<T: DeserializeOwned>(request: Request) -> Result<T, Response> {
    ValidatedJson::<T>::from_request(request, &())
        .await
        .map(|ValidatedJson(body)| body)
        .map_err(IntoResponse::into_response)
}

#[cfg(feature = "enterprise")]
pub(super) fn error_response(error: MitigationError) -> Response {
    match error {
        MitigationError::BadRequest(message) => MetaHttpResponse::bad_request(message),
        MitigationError::Forbidden | MitigationError::SecurityCase => {
            MetaHttpResponse::forbidden(error)
        }
        MitigationError::AcknowledgementRequired | MitigationError::MeasurementChanged => {
            MetaHttpResponse::conflict(error)
        }
        MitigationError::RevivalBudget {
            watch_cap,
            watch_limit,
        } => (
            StatusCode::CONFLICT,
            Json(RevivalBudgetConflict {
                code: StatusCode::CONFLICT.as_u16(),
                message: error.to_string(),
                watch_cap,
                watch_limit,
            }),
        )
            .into_response(),
        MitigationError::ObservedChange(current) => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"current_change": *current})),
        )
            .into_response(),
        MitigationError::Missing => MetaHttpResponse::not_found(error),
        MitigationError::Refused(_) | MitigationError::Current(_) => {
            MetaHttpResponse::conflict(error)
        }
        MitigationError::Internal(error) => super::incident_archive::archived_cause(&error)
            .map(super::incident_archive::archived_conflict)
            .unwrap_or_else(|| MetaHttpResponse::internal_error(error)),
        MitigationError::Db(_) => MetaHttpResponse::internal_error(error),
    }
}

#[cfg(feature = "enterprise")]
pub(super) async fn guard_recovery_logs(
    org: &str,
    actor: &str,
    logs: Vec<String>,
) -> Result<(), MitigationError> {
    security::guard_stream_reads(org, actor, logs.iter().map(String::as_str))
        .await
        .map_err(|_| MitigationError::Forbidden)
}

#[cfg(feature = "enterprise")]
async fn record_request(
    org: &str,
    id: &str,
    actor: &str,
    request: Request,
) -> Result<Recorded, Response> {
    let caller = authorize(actor, org, &request)?;
    let body: RecordRequest = json_body(request).await?;
    body.validate().map_err(error_response)?;
    let row = infra::table::alert_incidents::get_rw(org, id)
        .await
        .map_err(MetaHttpResponse::internal_error)?
        .ok_or_else(|| MetaHttpResponse::not_found("Incident not found"))?;
    mitigations::ensure_recordable(&row).map_err(error_response)?;
    mitigations::ensure_open(&row, RecoveryEvent::Record).map_err(error_response)?;
    if row.acknowledged_by.is_none() && row.status == "open" {
        let result = ack::incident_ack(
            org.to_owned(),
            id.to_owned(),
            &caller,
            ProblemAckRequest {
                take_over: false,
                assign_self: Some(true),
                expected_holder: None,
                expected_lead: row.assigned_to.clone(),
            },
            true,
            AckSource::Api,
            true,
        )
        .await;
        if !result.status().is_success() && result.status() != StatusCode::CONFLICT {
            return Err(result);
        }
        if result.status() == StatusCode::CONFLICT {
            let fresh = infra::table::alert_incidents::get_rw(org, id)
                .await
                .map_err(MetaHttpResponse::internal_error)?;
            if fresh.is_some_and(|row| row.status == "open" && row.acknowledged_by.is_none()) {
                return Err(result);
            }
        }
    }
    let watch = body.watch.clone();
    let effect = body
        .expect_effect_secs
        .unwrap_or_else(|| common::meta::incidents_v2::recovery_settings().expect_effect_secs);
    let prepare = async move |row: &incident::Model| {
        mitigations::prepare_watch(
            row,
            actor,
            watch.as_ref(),
            effect,
            move |sources: WatchReadSources| guard_recovery_logs(org, actor, sources.logs),
        )
        .await
    };
    match mitigations::record(&row, actor, body, prepare).await {
        Ok(result) => Ok(result),
        Err(MitigationError::Current(mut attempt)) => {
            attempt.authorize_values(actor).await;
            Err((StatusCode::CONFLICT, Json(attempt)).into_response())
        }
        Err(error) => Err(error_response(error)),
    }
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use axum::body::{Body, to_bytes};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;
    use serde_json::{Value, json};
    use utoipa::Path as _;

    use super::*;

    fn mitigation_body(body: Value) -> Request {
        Request::builder()
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap()
    }

    async fn response_message(response: Response) -> String {
        let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        serde_json::from_slice::<MetaHttpResponse>(&bytes)
            .unwrap()
            .message
    }

    #[test]
    fn mitigation_operations_are_disabled_for_mcp() {
        for operation in [
            super::__path_record::operation(),
            super::__path_retract::operation(),
            super::__path_claim::operation(),
        ] {
            let document = serde_json::to_value(operation).unwrap();
            assert_eq!(document["x-o2-mcp"], json!({"enabled": false}));
        }
    }

    #[tokio::test]
    async fn gaps_b4_observed_rollout_rejects_malformed_and_oversized_option_keys() {
        with_incidents_v2(true, async {
            for (key, message) in [
                (
                    r#"deploy-scope:["checkout","v2",null]"#.to_owned(),
                    "Unreadable rollback option key",
                ),
                (
                    "x".repeat(1025),
                    "A summary is at most 2000 characters, a kind 64, an option key 1024, a ref 512 and a command 4096",
                ),
            ] {
                let response = record(
                    Path(("acme".to_owned(), "incident".to_owned())),
                    Headers(UserEmail {
                        user_id: "responder@example.test".to_owned(),
                    }),
                    mitigation_body(json!({
                        "summary": "Rolled back checkout",
                        "kind": "rollback",
                        "option_key": key,
                        "observed_ref": "v2",
                    })),
                )
                .await;
                assert_eq!(response.status(), StatusCode::BAD_REQUEST);
                assert_eq!(response_message(response).await, message);
            }
        })
        .await;
    }

    #[tokio::test]
    async fn gaps_b4_record_and_claim_return_the_v2_off_response() {
        with_incidents_v2(false, async {
            let path = || Path(("acme".to_owned(), "incident".to_owned()));
            let user = || {
                Headers(UserEmail {
                    user_id: "responder@example.test".to_owned(),
                })
            };
            let key = r#"deploy-scope:["checkout","v2","prod","east"]"#;
            let record_body = mitigation_body(json!({
                "summary": "Rolled back checkout",
                "kind": "rollback",
                "option_key": key,
                "observed_ref": "v2",
            }));
            let claim_body =
                mitigation_body(json!({"summary": "Investigating", "option_key": key}));
            for response in [
                record(path(), user(), record_body).await,
                claim(path(), user(), claim_body).await,
            ] {
                assert_eq!(response.status(), StatusCode::CONFLICT);
                assert_eq!(
                    response_message(response).await,
                    common::meta::incidents_v2::INCIDENTS_V2_OFF_MESSAGE,
                );
            }
        })
        .await;
    }
}
