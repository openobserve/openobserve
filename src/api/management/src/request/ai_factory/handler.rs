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

//! AI Factory read API: a licence guard and a call into the enterprise service.
//! Mounted in both builds so OSS answers 403, not 404.
//!
//! The `ai_factory` grant is a module grant: it delegates reads of the org-wide factory telemetry
//! the rollup is built from, as the `db_monitoring` grant does for database rows, so the source
//! streams' own ACLs are not asked per request. Incidents are not part of that delegation: they
//! keep their own `incidents` grant, and Security cases never appear here.

use axum::{extract::Path, response::Response as HttpResponse};
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use openobserve_core::authz::unavailable::{
    AuthzUnavailable, SITE_PERMISSION_CHECK, require_permission, unavailable_response,
};
#[cfg(feature = "enterprise")]
use {
    super::models::RangeQuery,
    axum::extract::Query,
    o2_enterprise::enterprise::ai_factory::{
        fleet::{gpu_detail, host_detail, rack_detail, racks},
        impact::incident_impact,
        service::{
            Query as ServiceQuery, ServiceError, ServiceResult, attribution, normalize_zero,
            overview,
        },
        workloads::{tenant_detail, tenants, workload_detail, workloads},
    },
    openobserve_core::ai_factory::CorePort,
};

pub(crate) fn unauthorized_response() -> HttpResponse {
    MetaHttpResponse::forbidden("Unauthorized Access")
}

#[cfg(feature = "enterprise")]
fn licensed() -> bool {
    o2_enterprise::enterprise::license::check_features(&[config::meta::feature::Feature::AiFactory])
}

/// Whether the caller holds `incidents` `method` (LIST or GET); everyone does when OpenFGA is off.
#[cfg(feature = "enterprise")]
async fn incidents_allowed(
    org_id: &str,
    user_id: &str,
    method: &str,
) -> Result<bool, AuthzUnavailable> {
    openobserve_core::auth::try_check_permissions(
        org_id,
        org_id,
        user_id,
        "incidents",
        method,
        None,
        true,
        false,
        false,
    )
    .await
}

#[cfg(feature = "enterprise")]
fn respond(result: ServiceResult) -> HttpResponse {
    match result {
        Ok(mut body) => {
            normalize_zero(&mut body);
            MetaHttpResponse::json(body)
        }
        Err(ServiceError::BadRequest(m)) => MetaHttpResponse::bad_request(m),
        Err(ServiceError::NotFound(m)) => MetaHttpResponse::not_found(m),
        Err(ServiceError::Internal(e)) => {
            log::error!("[AI_FACTORY] request failed: {e:#}");
            MetaHttpResponse::internal_error("the AI Factory read failed; see the server log")
        }
    }
}

#[cfg(feature = "enterprise")]
fn service_query(q: &RangeQuery) -> ServiceQuery {
    ServiceQuery {
        start: q.start,
        end: q.end,
        tenant: q.tenant.clone(),
        hide_incidents: false,
    }
}

#[cfg(feature = "enterprise")]
pub async fn get_overview(
    Path(org_id): Path<String>,
    Query(q): Query<RangeQuery>,
    Headers(user): Headers<UserEmail>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let mut q = service_query(&q);
    q.hide_incidents = match incidents_allowed(&org_id, &user.user_id, "LIST").await {
        Ok(allowed) => !allowed,
        Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
    };
    respond(overview(&CorePort, &org_id, &q).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_overview(Path(_): Path<String>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_attribution(
    Path(org_id): Path<String>,
    Query(q): Query<RangeQuery>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let q = service_query(&q);
    respond(attribution(&CorePort, &org_id, &q).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_attribution(Path(_): Path<String>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_racks(Path(org_id): Path<String>, Query(q): Query<RangeQuery>) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let q = service_query(&q);
    respond(racks(&CorePort, &org_id, &q).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_racks(Path(_): Path<String>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_rack(
    Path((org_id, rack)): Path<(String, String)>,
    Query(q): Query<RangeQuery>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let q = service_query(&q);
    respond(rack_detail(&CorePort, &org_id, &q, &rack).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_rack(Path(_): Path<(String, String)>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_host(
    Path((org_id, hostname)): Path<(String, String)>,
    Query(q): Query<RangeQuery>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let q = service_query(&q);
    respond(host_detail(&CorePort, &org_id, &q, &hostname).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_host(Path(_): Path<(String, String)>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_gpu(
    Path((org_id, uuid)): Path<(String, String)>,
    Query(q): Query<RangeQuery>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let q = service_query(&q);
    respond(gpu_detail(&CorePort, &org_id, &q, &uuid).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_gpu(Path(_): Path<(String, String)>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_workloads(
    Path(org_id): Path<String>,
    Query(q): Query<RangeQuery>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let kind = q.kind.clone();
    let q = service_query(&q);
    respond(workloads(&CorePort, &org_id, &q, kind.as_deref()).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_workloads(Path(_): Path<String>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_workload(
    Path((org_id, workload_id)): Path<(String, String)>,
    Query(q): Query<RangeQuery>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let q = service_query(&q);
    respond(workload_detail(&CorePort, &org_id, &q, &workload_id).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_workload(Path(_): Path<(String, String)>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_tenants(
    Path(org_id): Path<String>,
    Query(q): Query<RangeQuery>,
    Headers(user): Headers<UserEmail>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let mut q = service_query(&q);
    q.hide_incidents = match incidents_allowed(&org_id, &user.user_id, "LIST").await {
        Ok(allowed) => !allowed,
        Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
    };
    respond(tenants(&CorePort, &org_id, &q).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_tenants(Path(_): Path<String>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_tenant(
    Path((org_id, tenant_id)): Path<(String, String)>,
    Query(q): Query<RangeQuery>,
    Headers(user): Headers<UserEmail>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let mut q = service_query(&q);
    q.hide_incidents = match incidents_allowed(&org_id, &user.user_id, "LIST").await {
        Ok(allowed) => !allowed,
        Err(err) => return unavailable_response(SITE_PERMISSION_CHECK, err),
    };
    respond(tenant_detail(&CorePort, &org_id, &q, &tenant_id).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_tenant(Path(_): Path<(String, String)>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
pub async fn get_incident_impact(
    Path((org_id, incident_id)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    let answer = incidents_allowed(&org_id, &user.user_id, "GET").await;
    if let Err(res) = require_permission(answer, "Unauthorized Access") {
        return res;
    }
    respond(incident_impact(&CorePort, &org_id, &incident_id).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_incident_impact(Path(_): Path<(String, String)>) -> HttpResponse {
    unauthorized_response()
}
