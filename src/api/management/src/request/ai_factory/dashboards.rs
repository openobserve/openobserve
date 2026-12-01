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

//! AI Factory dashboards: the definitions the app's tabs render, served from the enterprise
//! build only. Mounted in both builds so OSS answers 403, not 404.

use axum::{extract::Path, response::Response as HttpResponse};
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::ai_factory::{dashboards::dashboard, service::ServiceError};

fn unauthorized_response() -> HttpResponse {
    MetaHttpResponse::forbidden("Unauthorized Access")
}

#[cfg(feature = "enterprise")]
fn licensed() -> bool {
    o2_enterprise::enterprise::license::check_features(&[config::meta::feature::Feature::AiFactory])
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    get,
    path = "/{org_id}/ai_factory/dashboards/{name}",
    context_path = "/api",
    tag = "AI Factory",
    operation_id = "GetAiFactoryDashboard",
    summary = "AI Factory: dashboard definition",
    description = "A dashboard definition that ships with the AI Factory app: facility, gpu-fleet, compute-fabric or compute-trays.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("name" = String, Path, description = "Dashboard name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 400, description = "Bad request", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "Not found", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "AI Factory", "operation": "get"}))
    )
)]
pub async fn get_ai_factory_dashboard(
    Path((_org_id, name)): Path<(String, String)>,
) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    match dashboard(&name) {
        Ok(body) => MetaHttpResponse::json(body),
        Err(ServiceError::BadRequest(m)) => MetaHttpResponse::bad_request(m),
        Err(ServiceError::NotFound(m)) => MetaHttpResponse::not_found(m),
        Err(ServiceError::Internal(e)) => {
            log::error!("[AI_FACTORY] dashboard request failed: {e:#}");
            MetaHttpResponse::internal_error("the AI Factory dashboard could not be read")
        }
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_ai_factory_dashboard(Path(_): Path<(String, String)>) -> HttpResponse {
    unauthorized_response()
}
