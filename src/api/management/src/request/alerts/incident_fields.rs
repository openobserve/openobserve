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
use axum::extract::Request;
use axum::{Json, extract::Path, http::StatusCode, response::Response};
#[cfg(feature = "enterprise")]
use common::meta::incidents_v2::incidents_v2_enabled;
use common::meta::incidents_v2::incidents_v2_off_response;
use config::meta::alerts::incident_custom_fields::{
    FieldDef, FieldDefInput, IncidentType, IncidentTypeInput,
};
#[cfg(feature = "enterprise")]
use config::meta::alerts::incident_custom_fields::{MAX_FIELDS, MAX_TYPES};
#[cfg(feature = "enterprise")]
use infra::{
    db::get_orm_client_rw,
    table::{
        incident_field_defs::{self, CatalogError},
        incident_types,
    },
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;
use serde::Serialize;
use utoipa::ToSchema;

#[cfg(feature = "enterprise")]
use super::incident_mitigations::json_body;
use crate::common::meta::http::HttpResponse as MetaHttpResponse;

#[derive(Serialize, ToSchema)]
pub struct FieldCatalog {
    fields: Vec<FieldDef>,
    limits: CatalogLimits,
}

#[derive(Serialize, ToSchema)]
pub struct TypeCatalog {
    types: Vec<IncidentType>,
    limits: CatalogLimits,
}

#[derive(Serialize, ToSchema)]
struct CatalogLimits {
    fields: usize,
    types: usize,
}

#[cfg(feature = "enterprise")]
impl CatalogLimits {
    const CURRENT: Self = Self {
        fields: MAX_FIELDS,
        types: MAX_TYPES,
    };
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/fields",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentFields",
    summary = "List incident fields",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    responses(
        (status = 200, description = "Incident fields and catalog limits", body = FieldCatalog),
        (status = 403, description = "Insufficient permissions", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_fields(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Result<Json<FieldCatalog>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize_read(&org, &user.user_id).await?;
        let fields = incident_field_defs::list(get_orm_client_rw().await, &org)
            .await
            .map_err(|error| error_response(error.into()))?;
        Ok(Json(FieldCatalog {
            fields,
            limits: CatalogLimits::CURRENT,
        }))
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/fields",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CreateIncidentField",
    summary = "Create an incident field",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    request_body = FieldDefInput,
    responses(
        (status = 200, description = "Incident field created", body = FieldDef),
        (status = 400, description = "Invalid incident field request", body = MetaHttpResponse),
        (status = 403, description = "Insufficient permissions", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_field(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] request: Request,
) -> Result<Json<FieldDef>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize_write(&org, &user.user_id).await?;
        let body = json_body(request).await?;
        incident_field_defs::create(&org, &user.user_id, body)
            .await
            .map_err(error_response)
            .map(Json)
    }
}

#[utoipa::path(
    put,
    path = "/v2/{org_id}/alerts/incidents/fields/{field_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "UpdateIncidentField",
    summary = "Update an incident field",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("field_id" = String, Path)),
    request_body = FieldDefInput,
    responses(
        (status = 200, description = "Incident field updated", body = FieldDef),
        (status = 400, description = "Invalid incident field request", body = MetaHttpResponse),
        (status = 404, description = "Incident field not found", body = MetaHttpResponse),
        (status = 403, description = "Insufficient permissions", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update_field(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] request: Request,
) -> Result<Json<FieldDef>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize_write(&org, &user.user_id).await?;
        let body = json_body(request).await?;
        incident_field_defs::update(&org, &id, body)
            .await
            .map_err(error_response)
            .map(Json)
    }
}

#[utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/fields/{field_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ArchiveIncidentField",
    summary = "Archive an incident field",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("field_id" = String, Path)),
    responses(
        (status = 204, description = "Incident field archived"),
        (status = 400, description = "Invalid incident field request", body = MetaHttpResponse),
        (status = 404, description = "Incident field not found", body = MetaHttpResponse),
        (status = 403, description = "Insufficient permissions", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn archive_field(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Result<StatusCode, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize_write(&org, &user.user_id).await?;
        incident_field_defs::archive(&org, &id)
            .await
            .map_err(error_response)?;
        Ok(StatusCode::NO_CONTENT)
    }
}

#[utoipa::path(
    get,
    path = "/v2/{org_id}/alerts/incidents/types",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ListIncidentTypes",
    summary = "List incident types",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    responses(
        (status = 200, description = "Incident types and catalog limits", body = TypeCatalog),
        (status = 403, description = "Insufficient permissions", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_types(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
) -> Result<Json<TypeCatalog>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize_read(&org, &user.user_id).await?;
        incident_types::ensure_default(&org)
            .await
            .map_err(error_response)?;
        let types = incident_types::list(get_orm_client_rw().await, &org)
            .await
            .map_err(|error| error_response(error.into()))?;
        Ok(Json(TypeCatalog {
            types,
            limits: CatalogLimits::CURRENT,
        }))
    }
}

#[utoipa::path(
    post,
    path = "/v2/{org_id}/alerts/incidents/types",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "CreateIncidentType",
    summary = "Create an incident type",
    security(("Authorization" = [])),
    params(("org_id" = String, Path)),
    request_body = IncidentTypeInput,
    responses(
        (status = 200, description = "Incident type created", body = IncidentType),
        (status = 400, description = "Invalid incident type request", body = MetaHttpResponse),
        (status = 403, description = "Insufficient permissions", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_type(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] request: Request,
) -> Result<Json<IncidentType>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize_write(&org, &user.user_id).await?;
        let body = json_body(request).await?;
        incident_types::create(&org, body)
            .await
            .map_err(error_response)
            .map(Json)
    }
}

#[utoipa::path(
    put,
    path = "/v2/{org_id}/alerts/incidents/types/{type_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "UpdateIncidentType",
    summary = "Update an incident type",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("type_id" = String, Path)),
    request_body = IncidentTypeInput,
    responses(
        (status = 200, description = "Incident type updated", body = IncidentType),
        (status = 400, description = "Invalid incident type request", body = MetaHttpResponse),
        (status = 404, description = "Incident type not found", body = MetaHttpResponse),
        (status = 403, description = "Insufficient permissions", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update_type(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] request: Request,
) -> Result<Json<IncidentType>, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize_write(&org, &user.user_id).await?;
        let body = json_body(request).await?;
        incident_types::update(&org, &id, body)
            .await
            .map_err(error_response)
            .map(Json)
    }
}

#[utoipa::path(
    delete,
    path = "/v2/{org_id}/alerts/incidents/types/{type_id}",
    context_path = "/api",
    tag = "Incidents",
    operation_id = "ArchiveIncidentType",
    summary = "Archive an incident type",
    security(("Authorization" = [])),
    params(("org_id" = String, Path), ("type_id" = String, Path)),
    responses(
        (status = 204, description = "Incident type archived"),
        (status = 400, description = "Invalid incident type request", body = MetaHttpResponse),
        (status = 404, description = "Incident type not found", body = MetaHttpResponse),
        (status = 403, description = "Insufficient permissions", body = MetaHttpResponse),
        (status = 409, description = "Incidents v2 is off", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Alerts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn archive_type(
    Path((org, id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Result<StatusCode, Response> {
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, id, user);
        Err(incidents_v2_off_response())
    }
    #[cfg(feature = "enterprise")]
    {
        authorize_write(&org, &user.user_id).await?;
        incident_types::archive(&org, &id)
            .await
            .map_err(error_response)?;
        Ok(StatusCode::NO_CONTENT)
    }
}

#[cfg(feature = "enterprise")]
async fn authorize_read(org: &str, caller: &str) -> Result<(), Response> {
    if !incidents_v2_enabled() {
        return Err(incidents_v2_off_response());
    }
    require_incident_permission(org, caller, "GET").await
}

#[cfg(feature = "enterprise")]
async fn authorize_write(org: &str, caller: &str) -> Result<(), Response> {
    if !incidents_v2_enabled() {
        return Err(incidents_v2_off_response());
    }
    if !openobserve_core::users::is_org_admin(org, caller).await {
        return Err(MetaHttpResponse::forbidden(
            "An organization admin must manage incident fields and types",
        ));
    }
    require_incident_permission(org, caller, "PUT").await
}

#[cfg(feature = "enterprise")]
async fn require_incident_permission(
    org: &str,
    caller: &str,
    method: &str,
) -> Result<(), Response> {
    if openobserve_core::auth::check_permissions(
        org,
        org,
        caller,
        "incidents",
        method,
        None,
        true,
        false,
        false,
    )
    .await
    {
        return Ok(());
    }
    Err(MetaHttpResponse::forbidden("Unauthorized Access"))
}

#[cfg(feature = "enterprise")]
fn error_response(error: CatalogError) -> Response {
    match error {
        CatalogError::Invalid(message) => MetaHttpResponse::bad_request(message),
        CatalogError::NotFound => MetaHttpResponse::not_found("Incident field or type not found"),
        CatalogError::Db(error) => {
            log::error!(
                "[incidents] Could not access the incident field and type catalogs: {error}"
            );
            MetaHttpResponse::internal_error("Could not access incident fields or types")
        }
    }
}
