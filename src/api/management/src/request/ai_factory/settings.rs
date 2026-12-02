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

//! AI Factory settings: the rate cards, SLA terms and tenant rules live behind these two routes
//! only.

use axum::{extract::Path, response::Response as HttpResponse};
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use {
    axum::Json,
    config::meta::user::UserRole,
    o2_enterprise::enterprise::ai_factory::service::{ServiceError, get_settings, put_settings},
    openobserve_api_common::extractors::Headers,
    openobserve_core::ai_factory::CorePort,
    openobserve_core::auth::UserEmail,
};

fn unauthorized_response() -> HttpResponse {
    MetaHttpResponse::forbidden("Unauthorized Access")
}

#[cfg(feature = "enterprise")]
fn licensed() -> bool {
    o2_enterprise::enterprise::license::check_features(&[config::meta::feature::Feature::AiFactory])
}

/// With OpenFGA on, the route's `ai_factory` PUT grant decides. With it off that check allows
/// everyone, so a write needs an org Admin or Root instead.
#[cfg(feature = "enterprise")]
fn write_allowed(openfga_enabled: bool, is_admin: bool) -> bool {
    openfga_enabled || is_admin
}

#[cfg(feature = "enterprise")]
async fn may_write(org_id: &str, user_id: &str) -> bool {
    let is_admin = db::user::is_root_user(user_id)
        || matches!(
            openobserve_core::users::get_user(Some(org_id), user_id).await,
            Some(user) if matches!(user.role, UserRole::Root | UserRole::Admin)
        );
    write_allowed(o2_openfga::config::get_config().enabled, is_admin)
}

#[cfg(feature = "enterprise")]
fn respond(result: Result<serde_json::Value, ServiceError>) -> HttpResponse {
    match result {
        Ok(body) => MetaHttpResponse::json(body),
        Err(ServiceError::BadRequest(m)) => MetaHttpResponse::bad_request(m),
        Err(ServiceError::NotFound(m)) => MetaHttpResponse::not_found(m),
        Err(ServiceError::Internal(e)) => {
            log::error!("[AI_FACTORY] settings request failed: {e:#}");
            MetaHttpResponse::internal_error(
                "the AI Factory settings request failed; see the server log",
            )
        }
    }
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    get,
    path = "/{org_id}/ai_factory/settings",
    context_path = "/api",
    tag = "AI Factory",
    operation_id = "GetAiFactorySettings",
    summary = "AI Factory: settings",
    description = "The settings document with defaults filled in, and the help text of every threshold.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "AI Factory", "operation": "get"}))
    )
)]
pub async fn get_ai_factory_settings(Path(org_id): Path<String>) -> HttpResponse {
    if !licensed() {
        return unauthorized_response();
    }
    respond(get_settings(&CorePort, &org_id).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn get_ai_factory_settings(Path(_): Path<String>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    put,
    path = "/{org_id}/ai_factory/settings",
    context_path = "/api",
    tag = "AI Factory",
    operation_id = "PutAiFactorySettings",
    summary = "AI Factory: save settings",
    description = "Validates the whole document against the typed schema, rejecting unknown fields, and stores it.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = Object, description = "The full settings document", content_type = "application/json"),
    responses(
        (status = 200, description = "Stored document", content_type = "application/json", body = Object),
        (status = 400, description = "Invalid document", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "AI Factory", "operation": "update"}))
    )
)]
pub async fn put_ai_factory_settings(
    Path(org_id): Path<String>,
    Headers(user): Headers<UserEmail>,
    Json(doc): Json<serde_json::Value>,
) -> HttpResponse {
    if !licensed() || !may_write(&org_id, &user.user_id).await {
        return unauthorized_response();
    }
    respond(put_settings(&CorePort, &org_id, doc).await)
}

#[cfg(not(feature = "enterprise"))]
pub async fn put_ai_factory_settings(Path(_): Path<String>) -> HttpResponse {
    unauthorized_response()
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use super::write_allowed;

    #[test]
    fn without_openfga_only_an_admin_may_write_settings() {
        assert!(!write_allowed(false, false));
        assert!(write_allowed(false, true));
    }

    #[test]
    fn with_openfga_the_route_grant_decides() {
        assert!(write_allowed(true, false));
    }
}
