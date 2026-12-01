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

use axum::{
    Json,
    extract::{Path, Request},
    http::StatusCode,
    response::{IntoResponse, Response},
};
use common::meta::incidents_v2::{INCIDENTS_V2_OFF_MESSAGE, incidents_v2_enabled};
#[cfg(feature = "enterprise")]
use config::meta::alerts::incidents::Incident;
use infra::table::alert_incidents::ArchivedIncident;
#[cfg(feature = "enterprise")]
use infra::{
    errors::Error,
    table::{
        alert_incidents::{self, ArchiveError, CaseChanged, CaseFence},
        entity::alert_incidents::Model,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[cfg(feature = "enterprise")]
use crate::common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use crate::request::security;

#[cfg(feature = "enterprise")]
const MAX_IDS: usize = 100;
pub(crate) const ARCHIVED_CODE: &str = "archived";

#[derive(Debug, Deserialize, ToSchema)]
pub struct BulkArchiveRequest {
    #[schema(min_items = 1, max_items = 100)]
    pub ids: Vec<String>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct BulkArchiveResponse {
    pub results: Vec<BulkArchiveResult>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct BulkArchiveResult {
    pub id: String,
    pub status: BulkArchiveStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<BulkArchiveCode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived_at: Option<i64>,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BulkArchiveStatus {
    Archived,
    Error,
}

#[derive(Debug, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BulkArchiveCode {
    NotFound,
    NotResolved,
    AlreadyArchived,
    Forbidden,
    Error,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ArchiveConflict {
    pub code: &'static str,
    pub message: String,
}

#[cfg(feature = "enterprise")]
#[derive(Clone, Copy)]
enum Action {
    Archive,
    Restore,
}

#[cfg(feature = "enterprise")]
enum ChangeError {
    NotVisible,
    Forbidden,
    Archive(ArchiveError),
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/archive",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ArchiveIncident",
    summary = "Archive a resolved incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 200, description = "Archived incident", body = Incident),
        (status = 404, description = "Incident not found", body = MetaHttpResponse),
        (status = 403, description = "Caller lacks permission", body = MetaHttpResponse),
        (status = 409, description = "Incident is not resolved, is already archived, or Incidents v2 is off", body = ArchiveConflict),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/archive",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ArchiveIncident",
    summary = "Archive a resolved incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = ArchiveConflict)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn archive(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if !incidents_v2_enabled() {
        return off_response();
    }
    #[cfg(feature = "enterprise")]
    {
        single_change(&org, &id, &user.user_id, Action::Archive).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user);
        off_response()
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/restore",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RestoreIncident",
    summary = "Restore an archived incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses(
        (status = 200, description = "Restored incident", body = Incident),
        (status = 404, description = "Incident not found", body = MetaHttpResponse),
        (status = 403, description = "Caller lacks permission", body = MetaHttpResponse),
        (status = 409, description = "Incident is not archived or Incidents v2 is off", body = ArchiveConflict),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/{incident_id}/restore",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "RestoreIncident",
    summary = "Restore an archived incident",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("incident_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = ArchiveConflict)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn restore(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    if !incidents_v2_enabled() {
        return off_response();
    }
    #[cfg(feature = "enterprise")]
    {
        single_change(&org, &id, &user.user_id, Action::Restore).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user);
        off_response()
    }
}

#[cfg_attr(feature = "enterprise", utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/archive",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "BulkArchiveIncidents",
    summary = "Archive up to 100 resolved incidents",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    request_body = BulkArchiveRequest,
    responses(
        (status = 200, description = "Per-incident results", body = BulkArchiveResponse),
        (status = 400, description = "Expected 1 to 100 incident IDs", body = MetaHttpResponse),
        (status = 403, description = "Caller lacks permission", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = ArchiveConflict),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
#[cfg_attr(not(feature = "enterprise"), utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/archive",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "BulkArchiveIncidents",
    summary = "Archive up to 100 resolved incidents",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    responses((status = 409, description = "Incidents v2 is off", body = ArchiveConflict)),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
))]
pub async fn bulk_archive(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    request: Request,
) -> Response {
    if !incidents_v2_enabled() {
        return off_response();
    }
    #[cfg(feature = "enterprise")]
    {
        bulk_change(&org, &user.user_id, request).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, request);
        off_response()
    }
}

pub(crate) fn archived_conflict(error: ArchivedIncident) -> Response {
    conflict(ARCHIVED_CODE, error)
}

#[cfg(feature = "enterprise")]
pub(crate) fn archived_store_cause(error: &Error) -> Option<ArchivedIncident> {
    match error {
        Error::OtherError(inner) => inner.downcast_ref::<ArchivedIncident>().copied(),
        _ => None,
    }
}

#[cfg(feature = "enterprise")]
pub(crate) fn archived_cause(error: &anyhow::Error) -> Option<ArchivedIncident> {
    error
        .downcast_ref::<ArchivedIncident>()
        .copied()
        .or_else(|| error.downcast_ref::<Error>().and_then(archived_store_cause))
}

fn off_response() -> Response {
    conflict("v2_disabled", INCIDENTS_V2_OFF_MESSAGE)
}

fn conflict(code: &'static str, message: impl ToString) -> Response {
    let body = ArchiveConflict {
        code,
        message: message.to_string(),
    };
    (StatusCode::CONFLICT, Json(body)).into_response()
}

#[cfg(feature = "enterprise")]
async fn may_archive(org: &str, user: &str) -> bool {
    if security::rca_scope::is_sys_rca_agent(org, user) {
        return false;
    }
    openobserve_core::auth::check_permissions(
        org,
        org,
        user,
        "incidents",
        "DELETE",
        None,
        true,
        false,
        false,
    )
    .await
}

#[cfg(feature = "enterprise")]
async fn single_change(org: &str, id: &str, user: &str, action: Action) -> Response {
    if !may_archive(org, user).await {
        return MetaHttpResponse::forbidden("Incidents DELETE permission is required");
    }
    let row = match change(org, id, user, action).await {
        Ok(row) => row,
        Err(error) => return change_error(error),
    };
    match openobserve_core::alerts::incidents::model_to_incident(row).await {
        Ok(incident) => MetaHttpResponse::json(incident),
        Err(error) => MetaHttpResponse::internal_error(error),
    }
}

#[cfg(feature = "enterprise")]
async fn bulk_change(org: &str, user: &str, request: Request) -> Response {
    if !may_archive(org, user).await {
        return MetaHttpResponse::forbidden("Incidents DELETE permission is required");
    }
    let body: BulkArchiveRequest = match super::incident_mitigations::json_body(request).await {
        Ok(body) => body,
        Err(response) => return response,
    };
    if !(1..=MAX_IDS).contains(&body.ids.len()) {
        return MetaHttpResponse::bad_request(format!("Send between 1 and {MAX_IDS} incident IDs"));
    }
    let mut seen = std::collections::HashSet::new();
    let mut results = Vec::new();
    for id in body.ids {
        if seen.insert(id.clone()) {
            let outcome = change(org, &id, user, Action::Archive).await;
            results.push(bulk_result(org, id, outcome));
        }
    }
    MetaHttpResponse::json(BulkArchiveResponse { results })
}

#[cfg(feature = "enterprise")]
async fn change(org: &str, id: &str, user: &str, action: Action) -> Result<Model, ChangeError> {
    let row = alert_incidents::get_rw(org, id)
        .await
        .map_err(|error| ChangeError::Archive(ArchiveError::Store(error)))?
        .ok_or(ChangeError::Archive(ArchiveError::NotFound))?;
    guard_case(org, user, row.security_case).await?;
    let result = write(org, id, user, action, row.security_case).await;
    if matches!(&result, Err(ArchiveError::Store(Error::OtherError(error))) if error.is::<CaseChanged>())
    {
        guard_case(org, user, true).await?;
        return write(org, id, user, action, true)
            .await
            .map_err(ChangeError::Archive);
    }
    result.map_err(ChangeError::Archive)
}

#[cfg(feature = "enterprise")]
async fn guard_case(org: &str, user: &str, is_case: bool) -> Result<(), ChangeError> {
    if is_case && !security::security_allowed(org, user, "GET").await {
        return Err(ChangeError::NotVisible);
    }
    security::guard_siem_case(org, user, "PUT", is_case)
        .await
        .map_err(|_| ChangeError::Forbidden)
}

#[cfg(feature = "enterprise")]
async fn write(
    org: &str,
    id: &str,
    user: &str,
    action: Action,
    checked_case: bool,
) -> Result<Model, ArchiveError> {
    CaseFence { checked_case }
        .run(async {
            match action {
                Action::Archive => alert_incidents::archive(org, id, user).await,
                Action::Restore => alert_incidents::restore(org, id, user).await,
            }
        })
        .await
}

#[cfg(feature = "enterprise")]
fn bulk_result(org: &str, id: String, outcome: Result<Model, ChangeError>) -> BulkArchiveResult {
    let (status, code, archived_at) = match outcome {
        Ok(row) => (BulkArchiveStatus::Archived, None, row.archived_at),
        Err(error) => {
            let code = match error {
                ChangeError::NotVisible | ChangeError::Archive(ArchiveError::NotFound) => {
                    BulkArchiveCode::NotFound
                }
                ChangeError::Archive(ArchiveError::NotResolved) => BulkArchiveCode::NotResolved,
                ChangeError::Archive(ArchiveError::AlreadyArchived) => {
                    BulkArchiveCode::AlreadyArchived
                }
                ChangeError::Forbidden => BulkArchiveCode::Forbidden,
                ChangeError::Archive(
                    error @ (ArchiveError::Store(_) | ArchiveError::NotArchived),
                ) => {
                    log::error!("[incidents] Bulk archive of {org}/{id} failed: {error}");
                    BulkArchiveCode::Error
                }
            };
            (BulkArchiveStatus::Error, Some(code), None)
        }
    };
    BulkArchiveResult {
        id,
        status,
        code,
        archived_at,
    }
}

#[cfg(feature = "enterprise")]
fn change_error(error: ChangeError) -> Response {
    match error {
        ChangeError::NotVisible | ChangeError::Archive(ArchiveError::NotFound) => {
            MetaHttpResponse::not_found("Incident not found")
        }
        ChangeError::Forbidden => MetaHttpResponse::forbidden(security::case_refusal("PUT")),
        ChangeError::Archive(error @ ArchiveError::NotResolved) => conflict("not_resolved", error),
        ChangeError::Archive(error @ ArchiveError::AlreadyArchived) => {
            conflict("already_archived", error)
        }
        ChangeError::Archive(error @ ArchiveError::NotArchived) => conflict("not_archived", error),
        ChangeError::Archive(ArchiveError::Store(error)) => MetaHttpResponse::internal_error(error),
    }
}

#[cfg(test)]
mod tests;
