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
use axum::{
    Json,
    http::{StatusCode, header},
    response::IntoResponse,
};
use axum::{
    extract::{Path, Query, Request},
    http::HeaderMap,
    response::Response,
};
use common::meta::incidents_v2::incidents_v2_off_response;
#[cfg(not(feature = "enterprise"))]
use config::meta::alerts::reviews::ReviewFormat;
use config::meta::alerts::reviews::{
    ApproveReview, Delivery, DraftReview, PutReview, Review, ReviewExportQuery, ReviewListQuery,
    ReviewPage, ReviewReason, SubmitReview,
};
#[cfg(feature = "enterprise")]
use openobserve_api_common::auth::delegation::DelegatedCaller;
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::alerts::incidents::reviews::{self, Error};
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use serde::de::DeserializeOwned;

#[cfg(feature = "enterprise")]
use super::{ack, incident_mitigations::json_body};
use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security::{self, rca_scope};

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "GetIncidentReview",
    summary = "Get an incident review",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 200, description = "Review", body = Review),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get(
    Path((org, incident)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, headers);
        MetaHttpResponse::forbidden("Incident reviews require enterprise features")
    }
    #[cfg(feature = "enterprise")]
    {
        let caller = match authorize_read(&org, &incident, &user.user_id, &headers).await {
            Ok(caller) => caller,
            Err(response) => return response,
        };
        let result = reviews::get(&org, &incident).await;
        if result.is_ok() && !rca_scope::record_history_response(&org, &caller, true).await {
            return review_read_refusal();
        }
        review_response(&org, &user.user_id, result).await
    }
}

#[utoipa::path(
    put,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "EditIncidentReview",
    summary = "Edit an incident review",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = PutReview,
    responses(
        (status = 200, description = "Review", body = Review),
        (status = 400, description = "Invalid review request"),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
        (status = 409, description = "Review conflict or Incidents v2 is off"),
        (status = 413, description = "Review exceeds the size limit"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn put(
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
        let principal = user.user_id.as_str();
        let body: PutReview = match write_body(&org, &incident, principal, request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        let result = reviews::put(&org, &incident, principal, &body).await;
        review_response(&org, principal, result).await
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review/draft",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "DraftIncidentReview",
    summary = "Request an incident review draft",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = DraftReview,
    responses(
        (status = 200, description = "Review", body = Review),
        (status = 400, description = "Invalid review request"),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
        (status = 409, description = "Review conflict or Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn draft(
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
        let principal = user.user_id.as_str();
        let body: DraftReview = match write_body(&org, &incident, principal, request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        let result = reviews::request_draft(&org, &incident, Some(principal), body.sections).await;
        review_response(&org, principal, result).await
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review/submit",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "SubmitIncidentReview",
    summary = "Submit an incident review",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = SubmitReview,
    responses(
        (status = 200, description = "Review", body = Review),
        (status = 400, description = "Invalid review request"),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
        (status = 409, description = "Review conflict or Incidents v2 is off"),
        (status = 422, description = "Review requirements were not met"),
        (status = 413, description = "Review exceeds the size limit"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn submit(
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
        let principal = user.user_id.as_str();
        let body: SubmitReview = match write_body(&org, &incident, principal, request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        let result = reviews::submit(&org, &incident, principal, &body).await;
        review_response(&org, principal, result).await
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review/approve",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ApproveIncidentReview",
    summary = "Approve and publish an incident review",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = ApproveReview,
    responses(
        (status = 200, description = "Review", body = Review),
        (status = 400, description = "Invalid review request"),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
        (status = 409, description = "Review conflict or Incidents v2 is off"),
        (status = 422, description = "Review requirements were not met"),
        (status = 413, description = "Review exceeds the size limit"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn approve(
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
        let principal = user.user_id.as_str();
        let body: ApproveReview = match write_body(&org, &incident, principal, request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        let result = reviews::approve(&org, &incident, principal, &body).await;
        review_response(&org, principal, result).await
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review/skip",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "SkipIncidentReview",
    summary = "Skip an incident review",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    request_body = ReviewReason,
    responses(
        (status = 200, description = "Review", body = Review),
        (status = 400, description = "Invalid review request"),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
        (status = 409, description = "Review conflict or Incidents v2 is off"),
        (status = 413, description = "Review exceeds the size limit"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn skip(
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
        let principal = user.user_id.as_str();
        let body: ReviewReason = match write_body(&org, &incident, principal, request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        let result = reviews::skip(&org, &incident, principal, &body).await;
        review_response(&org, principal, result).await
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review/resolve_conflict",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ResolveIncidentReviewConflict",
    summary = "Resolve an incident review conflict",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 403, description = "Caller cannot access the incident review", body = MetaHttpResponse),
        (status = 409, description = "Conflict resolution is unavailable or Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn resolve_conflict(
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
        let principal = user.user_id.as_str();
        if let Err(response) = authorize_write(&org, &incident, principal, request).await {
            return response;
        }
        MetaHttpResponse::conflict("Phase 2")
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review/deliveries/{key}/retry",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RetryIncidentReviewDelivery",
    summary = "Retry an incident review delivery",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("key" = String, Path)),
    responses(
        (status = 200, description = "Delivery", body = Delivery),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
        (status = 409, description = "Review conflict or Incidents v2 is off"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn retry_delivery(
    Path((org, incident, key)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, key, user, request);
        incidents_v2_off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        let principal = user.user_id.as_str();
        if let Err(response) = authorize_write(&org, &incident, principal, request).await {
            return response;
        }
        match reviews::retry_delivery(&org, &incident, &key).await {
            Ok(delivery) => MetaHttpResponse::json(delivery),
            Err(error) => error_response(error),
        }
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review/evidence/{item}/redact",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RedactIncidentReviewEvidence",
    summary = "Redact incident review evidence",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ("item" = String, Path)),
    request_body = ReviewReason,
    responses(
        (status = 200, description = "Review", body = Review),
        (status = 400, description = "Invalid review request"),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
        (status = 409, description = "Review conflict or Incidents v2 is off"),
        (status = 413, description = "Review exceeds the size limit"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn redact(
    Path((org, incident, item)): Path<(String, String, String)>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, item, user, request);
        incidents_v2_off_response()
    }
    #[cfg(feature = "enterprise")]
    {
        let principal = user.user_id.as_str();
        let body: ReviewReason = match write_body(&org, &incident, principal, request).await {
            Ok(body) => body,
            Err(response) => return response,
        };
        let result = reviews::redact(&org, &incident, &item, principal, &body).await;
        review_response(&org, principal, result).await
    }
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/review/export",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ExportIncidentReview",
    summary = "Export an incident review",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path), ReviewExportQuery),
    responses(
        (status = 200, description = "Review export", content(
            (String = "text/markdown"),
            (String = "text/html"),
            ([u8] = "application/pdf"),
        )),
        (status = 400, description = "Invalid review request"),
        (status = 403, description = "Caller cannot access the incident review"),
        (status = 404, description = "Incident or review not found"),
        (status = 503, description = "PDF unavailable. Use markdown export."),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn export(
    Path((org, incident)): Path<(String, String)>,
    Query(query): Query<ReviewExportQuery>,
    Headers(user): Headers<UserEmail>,
    headers: HeaderMap,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, incident, user, headers);
        if matches!(query.format, ReviewFormat::Pdf) {
            return MetaHttpResponse::service_unavailable(
                "PDF is unavailable. Use markdown export.",
            );
        }
        MetaHttpResponse::forbidden("Incident reviews require enterprise features")
    }
    #[cfg(feature = "enterprise")]
    {
        let caller = match authorize_read(&org, &incident, &user.user_id, &headers).await {
            Ok(caller) => caller,
            Err(response) => return response,
        };
        match reviews::export(&org, &incident, &user.user_id, &query).await {
            Ok(_) if !rca_scope::record_history_response(&org, &caller, true).await => {
                review_read_refusal()
            }
            Ok(file) => (
                [
                    (header::CONTENT_TYPE, file.content_type.to_owned()),
                    (
                        header::CONTENT_DISPOSITION,
                        format!("attachment; filename=incident-review.{}", file.extension),
                    ),
                ],
                file.bytes,
            )
                .into_response(),
            Err(error) => error_response(error),
        }
    }
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/reviews",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentReviews",
    summary = "List incident reviews",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ReviewListQuery),
    responses(
        (status = 200, description = "Review page", body = ReviewPage),
        (status = 400, description = "Invalid review request"),
        (status = 403, description = "Caller cannot access the incident review"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list(
    Path(org): Path<String>,
    Query(query): Query<ReviewListQuery>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, query, user, request);
        MetaHttpResponse::forbidden("Incident reviews require enterprise features")
    }
    #[cfg(feature = "enterprise")]
    {
        let principal = user.user_id.as_str();
        let delegated = request.extensions().get::<DelegatedCaller>();
        if delegated.is_some() || ack::caller_of(&org, principal, delegated, request.headers()).ai {
            return MetaHttpResponse::forbidden("Only a person can list incident reviews");
        }
        if !openobserve_core::auth::check_permissions(
            &org,
            &org,
            principal,
            "incidents",
            "GET",
            None,
            true,
            false,
            false,
        )
        .await
        {
            return MetaHttpResponse::forbidden("Unauthorized Access");
        }
        let include_cases = security::security_allowed(&org, principal, "GET").await;
        let mut page = match reviews::list(&org, &query, include_cases).await {
            Ok(page) => page,
            Err(error) => return error_response(error),
        };
        let mut visible = Vec::with_capacity(page.reviews.len());
        for mut review in page.reviews {
            if security::guard_case_or_incidents(&org, principal, &review.incident_id, "GET", "GET")
                .await
                .is_ok()
            {
                reviews::filter_review_for_viewer(&org, principal, &mut review).await;
                visible.push(review);
            }
        }
        if page.next_cursor.is_some() {
            page.next_cursor = match visible
                .last()
                .map(|review| {
                    infra::table::incident_reviews::Cursor {
                        due_at: review.due_at,
                        id: review.id.clone(),
                    }
                    .encode()
                })
                .transpose()
            {
                Ok(cursor) => cursor,
                Err(error) => return error_response(error.into()),
            };
        }
        page.reviews = visible;
        MetaHttpResponse::json(page)
    }
}

#[cfg(feature = "enterprise")]
async fn authorize_read(
    org: &str,
    incident: &str,
    principal: &str,
    headers: &HeaderMap,
) -> Result<rca_scope::RcaCaller, Response> {
    security::guard_case_or_incidents(org, principal, incident, "GET", "GET").await?;
    let caller = rca_scope::rca_caller(org, principal, headers).await;
    if caller.is_rca()
        && (caller.own_incident() != Some(incident)
            || !rca_scope::may_read_run_history(org, &caller, incident).await)
    {
        return Err(review_read_refusal());
    }
    Ok(caller)
}

#[cfg(feature = "enterprise")]
async fn authorize_write(
    org: &str,
    incident: &str,
    principal: &str,
    request: Request,
) -> Result<Request, Response> {
    if !common::meta::incidents_v2::incidents_v2_enabled() {
        return Err(incidents_v2_off_response());
    }
    let delegated = request.extensions().get::<DelegatedCaller>();
    if delegated.is_some() || ack::caller_of(org, principal, delegated, request.headers()).ai {
        return Err(MetaHttpResponse::forbidden(
            "Only a person can change an incident review",
        ));
    }
    security::guard_case_or_incidents(org, principal, incident, "PUT", "PUT").await?;
    Ok(request)
}

#[cfg(feature = "enterprise")]
async fn write_body<T: DeserializeOwned>(
    org: &str,
    incident: &str,
    principal: &str,
    request: Request,
) -> Result<T, Response> {
    let request = authorize_write(org, incident, principal, request).await?;
    json_body(request).await
}

#[cfg(feature = "enterprise")]
async fn review_response(org: &str, principal: &str, result: Result<Review, Error>) -> Response {
    match result {
        Ok(mut review) => {
            reviews::filter_review_for_viewer(org, principal, &mut review).await;
            MetaHttpResponse::json(review)
        }
        Err(error) => error_response(error),
    }
}

#[cfg(feature = "enterprise")]
fn review_read_refusal() -> Response {
    MetaHttpResponse::forbidden("This analysis cannot read that incident review")
}

#[cfg(feature = "enterprise")]
fn error_response(error: Error) -> Response {
    match error {
        Error::NotFound => MetaHttpResponse::not_found("Incident review not found"),
        Error::Forbidden => {
            MetaHttpResponse::forbidden("Caller cannot change this incident review")
        }
        Error::Conflict(message) => MetaHttpResponse::conflict(message),
        Error::Stale { current_version } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"current_version": current_version})),
        )
            .into_response(),
        Error::Unreviewed { unreviewed } => (
            StatusCode::CONFLICT,
            Json(serde_json::json!({"unreviewed": unreviewed})),
        )
            .into_response(),
        Error::Empty { empty } => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(serde_json::json!({"empty": empty})),
        )
            .into_response(),
        Error::BadRequest(message) => MetaHttpResponse::bad_request(message),
        Error::Unprocessable(message) => (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(MetaHttpResponse::error(
                StatusCode::UNPROCESSABLE_ENTITY,
                message,
            )),
        )
            .into_response(),
        Error::TooLarge => (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(MetaHttpResponse::error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "Incident review exceeds the size limit",
            )),
        )
            .into_response(),
        Error::Unavailable(message) => MetaHttpResponse::service_unavailable(message),
        Error::Internal(error) => {
            log::error!("[incidents] Review request failed: {error:#}");
            MetaHttpResponse::internal_error("Incident review request failed")
        }
    }
}
