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

use axum::{Json, extract::Path, response::Response};
use common::meta::http::HttpResponse;
use infra::table::org_storage_providers::{OrgStorageProvider, ProviderType};
use o2_enterprise::enterprise::secret_store::SecretError;
use openobserve_api_common::extractors::Headers;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::service::auth::UserEmail;

#[derive(Deserialize, ToSchema)]
pub struct SetupOrgStorageRequest {
    #[schema(value_type = String)]
    provider: ProviderType,
    data: serde_json::Value,
}

#[derive(Serialize, ToSchema)]
struct GetOrgStorageResponse {
    #[schema(value_type = Option<String>)]
    provider: Option<ProviderType>,
    #[schema(value_type = Option<Object>)]
    data: serde_json::Value,
    created_at: i64,
    updated_at: i64,
}

fn enforce_checks(provider: ProviderType, data: String) -> Result<String, anyhow::Error> {
    let cfg = o2_enterprise::enterprise::common::config::get_config();
    let data = openobserve_org_storage::enforce_checks(
        provider,
        data,
        &openobserve_org_storage::StorageProviderPolicy {
            check_enabled: cfg.org_storage.check_enabled,
            allowed_providers: &cfg.org_storage.allowed_providers,
            region: &cfg.org_storage.region,
            server_url: &cfg.org_storage.server_url,
        },
    )?;
    openobserve_org_storage::validate_fields(provider, &data)?;
    Ok(data)
}

/// Store a key credential in db
#[utoipa::path(
    post,
    path = "/{org_id}/storage",
    context_path = "/api",
    operation_id = "AddOrgStorage",
    summary = "Set up org level storage for data",
    description = "Sets up org level storage if enabled for the given org",
    request_body(
        content = inline(SetupOrgStorageRequest),
        description = "storage credentials",
        content_type = "application/json",
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    security(("Authorization" = [])),
    responses(
        (status = 201, description = "Stored", content_type = "application/json", body = inline(HttpResponse)),
        (status = 400, description = "Invalid request", content_type = "application/json")
    ),
    tag = "Organizations",
    extensions(("x-o2-ratelimit" = json!({"module": "Settings", "operation": "create"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn save(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<SetupOrgStorageRequest>,
) -> Response {
    let req = body;

    #[cfg(feature = "cloud")]
    {
        // for cloud, the org storage must be enabled first
        let org_settings = match db::organization::get_org_setting(&org_id).await {
            Ok(org) => org,
            Err(e) => {
                return HttpResponse::not_found(e.to_string());
            }
        };

        if !org_settings.org_storage_enabled {
            return HttpResponse::bad_request(
                "org level storage is not enabled for this organization, please contact administrators.",
            );
        }
    }

    // don't let org which already have set the storage use this route,
    // they can use PUT route for updating credentials
    match openobserve_org_storage::get_redacted_config(&org_id).await {
        Err(e) => {
            log::error!("error getting org storage config for org {org_id} : {e}");
            return HttpResponse::internal_error(e);
        }
        Ok(Some(_)) => {
            return HttpResponse::bad_request(
                "org level storage is already setup for this organization",
            );
        }
        Ok(None) => {}
    }

    let data = match req.provider.trim(&req.data.to_string()) {
        Ok(v) => v,
        Err(e) => return HttpResponse::bad_request(e),
    };
    let validated_data = match enforce_checks(req.provider, data) {
        Ok(v) => v,
        Err(e) => {
            return HttpResponse::bad_request(e);
        }
    };

    log::info!("setting up org-level storage for org {org_id}");

    let provider = OrgStorageProvider {
        org_id: org_id.clone(),
        provider_type: req.provider,
        created_at: chrono::Utc::now().timestamp_micros(),
        updated_at: chrono::Utc::now().timestamp_micros(),
        data: validated_data,
    };

    match openobserve_org_storage::set_storage(&org_id, &user_email.user_id, provider).await {
        Ok(_) => {
            log::info!("successfully set org-level storage for org {org_id}");
            HttpResponse::created("successfully setup storage")
        }
        Err(e) => {
            log::error!(
                "error in setting org level storage of type {} for org {} : {e}",
                req.provider,
                org_id
            );
            refused_or_bad_request(e)
        }
    }
}

/// get key with given name if present
#[utoipa::path(
    get,
    path = "/{org_id}/storage",
    context_path = "/api",
    operation_id = "GetStorageInformation",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    summary = "Get storage details",
    description = "retrieves storage details if configured in redacted manor",
    security(("Authorization" = [])),
    responses(
        (
            status = 200,
            description = "Storage details",
            body = GetOrgStorageResponse,
            content_type = "application/json",
        ),
    ),
    tag = "Organizations",
    extensions(("x-o2-ratelimit" = json!({"module": "Settings", "operation": "list"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get(Path(org_id): Path<String>) -> Response {
    match openobserve_org_storage::get_redacted_config(&org_id).await {
        Ok(Some(v)) => stored_config_response(&org_id, v),
        Ok(None) => HttpResponse::json(GetOrgStorageResponse {
            provider: None,
            data: serde_json::Value::Null,
            created_at: 0,
            updated_at: 0,
        }),
        Err(e) => {
            log::info!("error in getting redacted storage config for org : {org_id}");
            HttpResponse::internal_error(e)
        }
    }
}

/// update the credentials for given key
#[utoipa::path(
    put,
    path = "/{org_id}/storage",
    context_path = "/api",
    operation_id = "UpdateStorageDetails",
    summary = "Update storage details",
    description = "Updates the org level storage details such as credentials",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(
        content = inline(SetupOrgStorageRequest),
        description = "updated key data",
        content_type = "application/json",
    ),
    security(("Authorization" = [])),
    responses(
        (status = 201, description = "Stored", content_type = "application/json", body = inline(HttpResponse)),
        (status = 400, description = "Invalid request", content_type = "application/json")
    ),
    tag = "Organizations",
    extensions(("x-o2-ratelimit" = json!({"module": "Settings", "operation": "update"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn update(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<SetupOrgStorageRequest>,
) -> Response {
    #[cfg(feature = "cloud")]
    {
        // for cloud, org storage must be enabled first
        let org_settings = match db::organization::get_org_setting(&org_id).await {
            Ok(org) => org,
            Err(e) => {
                return HttpResponse::not_found(e.to_string());
            }
        };

        if !org_settings.org_storage_enabled {
            return HttpResponse::bad_request(
                "org level storage is not enabled for this organization, please contact administrators.",
            );
        }
    }

    let mut existing = match openobserve_org_storage::get_for_org(&org_id).await {
        Ok(Some(v)) => v,
        Ok(None) => {
            return HttpResponse::bad_request("org level storage is not set, cannot edit it");
        }
        Err(e) => {
            log::error!("error in getting redacted storage config for org : {org_id}");
            return HttpResponse::internal_error(e);
        }
    };

    if existing.provider_type != req.provider {
        return HttpResponse::bad_request("cannot change provider type after initial setup");
    }

    let data = match req.provider.trim(&req.data.to_string()) {
        Ok(v) => v,
        Err(e) => return HttpResponse::bad_request(e),
    };
    let new_creds =
        match openobserve_org_storage::merge_configs(existing.provider_type, &existing.data, &data)
        {
            Ok(v) => v,
            Err(e) => {
                return HttpResponse::bad_request(format!("error setting new config : {e}"));
            }
        };

    let validated_data = match enforce_checks(req.provider, new_creds) {
        Ok(v) => v,
        Err(e) => {
            return HttpResponse::bad_request(e);
        }
    };

    existing.data = validated_data;
    existing.updated_at = chrono::Utc::now().timestamp_micros();

    match openobserve_org_storage::set_storage(&org_id, &user_email.user_id, existing).await {
        Ok(_) => {
            log::info!("successfully updated org-level storage credentials for org {org_id}");
            HttpResponse::created("successfully updated storage credentials")
        }
        Err(e) => {
            log::error!(
                "error in updating org level storage credentials of type {} for org {} : {e}",
                req.provider,
                org_id
            );
            refused_or_bad_request(e)
        }
    }
}

/// A refused key ref answers with its store error code, as every other ref-taking route does.
fn refused_or_bad_request(e: anyhow::Error) -> Response {
    match e.downcast_ref::<SecretError>() {
        Some(code) => openobserve_core::http::secret_ref_response(code.as_str(), &code.to_string()),
        None => HttpResponse::bad_request(e),
    }
}

/// A cached row whose config cannot be read (one that failed to decrypt) answers 500, never panics.
fn stored_config_response(org_id: &str, v: OrgStorageProvider) -> Response {
    match serde_json::from_str::<serde_json::Value>(&v.data) {
        Ok(data) => HttpResponse::json(GetOrgStorageResponse {
            provider: Some(v.provider_type),
            data,
            created_at: v.created_at,
            updated_at: v.updated_at,
        }),
        Err(e) => {
            log::error!("[org_storage] org {org_id}: stored storage config cannot be read: {e}");
            HttpResponse::internal_error("stored storage config cannot be read")
        }
    }
}

#[cfg(test)]
mod tests {
    use axum::http::StatusCode;

    use super::*;

    #[test]
    fn an_unreadable_cached_config_answers_500_instead_of_panicking() {
        let row = |provider_type, data: &str| OrgStorageProvider {
            org_id: "o".to_string(),
            provider_type,
            created_at: 1,
            updated_at: 1,
            data: data.to_string(),
        };
        // An undecryptable row is cached with empty data, which the role-ARN redaction passes on.
        let unreadable = ProviderType::AwsRoleArn.redact("").unwrap();

        let broken = stored_config_response("o", row(ProviderType::AwsRoleArn, &unreadable));
        let fine = stored_config_response("o", row(ProviderType::AwsRoleArn, "{}"));

        assert_eq!(broken.status(), StatusCode::INTERNAL_SERVER_ERROR);
        assert_eq!(fine.status(), StatusCode::OK);
    }
}
