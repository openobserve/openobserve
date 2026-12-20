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
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use config::{
    meta::{
        audit::{ChangeAction, ObjectType},
        user::UserRole,
    },
    utils::rand::generate_random_string,
};
use hashbrown::HashMap;
use openobserve_api_common::{extractors::Headers, request::bulk_change};
use openobserve_core::auth::UserEmail;
#[cfg(feature = "enterprise")]
use openobserve_core::{auth::try_check_permissions, authz::unavailable::require_permission};

use crate::{
    common::meta::{
        self,
        http::HttpResponse as MetaHttpResponse,
        service_account::{APIToken, ServiceAccountRequest, UpdateServiceAccountRequest},
        user::{UpdateUser, UserRequest, UserUpdateMode},
    },
    request::{BulkDeleteRequest, BulkDeleteResponse},
    service::users,
};

// Only documents update's answer: a fresh token when rotating, otherwise the update result.
#[derive(serde::Serialize, utoipa::ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum UpdateServiceAccountVariants {
    Rotated(APIToken),
    Updated(MetaHttpResponse),
}

config::any_of_schema!(UpdateServiceAccountAnswer, UpdateServiceAccountVariants);

#[derive(Debug, PartialEq)]
enum SaTarget {
    Updatable,
    System,
    NotServiceAccount,
}

/// ListServiceAccounts

#[utoipa::path(
    get,
    path = "/{org_id}/service_accounts",
    context_path = "/api",
    tag = "ServiceAccounts",
    operation_id = "ServiceAccountsList",
    summary = "List service accounts",
    description = "Retrieves a list of all service accounts in the organization. Service accounts are special user accounts \
                   designed for automated systems and applications to authenticate and access resources without human \
                   intervention. Each service account has an associated API token for programmatic access.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = crate::common::meta::user::UserList),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Service Accounts", "operation": "list"})),
        ("x-o2-mcp" = json!({
            "enabled": true,
            "readOnlyHint": true,
            "description": "List service accounts",
            "category": "users",
            "summary_fields": ["email", "role", "first_name", "last_name"]
        }))
    )
)]
pub async fn list(Path(org_id): Path<String>, Headers(user_email): Headers<UserEmail>) -> Response {
    let config = config::get_config();
    if !config.auth.service_account_enabled {
        return MetaHttpResponse::forbidden("Service Accounts Not Enabled");
    }

    let user_id = &user_email.user_id;
    let mut _user_list_from_rbac = None;
    // Get List of allowed objects
    #[cfg(feature = "enterprise")]
    {
        match openobserve_api_common::auth::validator::list_objects_for_user(
            &org_id,
            user_id,
            "GET",
            "service_accounts",
        )
        .await
        {
            Ok(user_list) => {
                _user_list_from_rbac = user_list;
            }
            Err(e) => {
                return openobserve_core::authz::unavailable::list_error_response(&e);
            }
        }
        // Get List of allowed objects ends
    }
    match users::list_users(
        user_id,
        &org_id,
        Some(UserRole::ServiceAccount),
        _user_list_from_rbac,
        false,
    )
    .await
    {
        Ok(resp) => resp,
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// CreateServiceAccount

#[utoipa::path(
    post,
    path = "/{org_id}/service_accounts",
    context_path = "/api",
    tag = "ServiceAccounts",
    operation_id = "ServiceAccountSave",
    summary = "Create service account",
    description = "Creates a new service account for automated systems and applications. Service accounts provide a secure way \
                   for non-human users to authenticate and access resources programmatically. Each service account is \
                   automatically assigned an API token that can be used for authentication in automated workflows and \
                   integrations.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = inline(ServiceAccountRequest), description = "ServiceAccount data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = crate::common::meta::service_account::ServiceAccountCreateResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Service Accounts", "operation": "create"})),
        ("x-o2-mcp" = json!({"description": "Create service account", "category": "users"}))
    )
)]
pub async fn save(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(service_account): Json<ServiceAccountRequest>,
) -> Response {
    let config = config::get_config();
    if !config.auth.service_account_enabled {
        return MetaHttpResponse::forbidden("Service Accounts Not Enabled");
    }

    let initiator_id = user_email.user_id;
    #[cfg(feature = "cloud")]
    {
        let email = service_account.email.trim().to_lowercase();
        match users::cloud_service_account_refusal(&email, &initiator_id).await {
            Ok(None) => {}
            Ok(Some(reason)) => return MetaHttpResponse::bad_request(reason),
            Err(e) => return MetaHttpResponse::internal_error(e),
        }
    }
    let user = UserRequest {
        email: service_account.email.trim().to_string(),
        first_name: service_account.first_name.trim().to_string(),
        last_name: service_account.last_name.trim().to_string(),
        password: generate_random_string(16),
        role: meta::user::UserOrgRole {
            base_role: UserRole::ServiceAccount,
            custom_role: None,
        },
        is_external: false,
        token: None,
    };

    match users::post_user(&org_id, user, &initiator_id).await {
        Ok(resp) => resp,
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// UpdateServiceAccount

#[utoipa::path(
    put,
    path = "/{org_id}/service_accounts/{email_id}",
    context_path = "/api",
    tag = "ServiceAccounts",
    operation_id = "ServiceAccountUpdate",
    summary = "Update service account",
    description = "Updates an existing service account's information such as first name and last name. You can also rotate the \
                   API token by adding the 'rotateToken=true' query parameter, which generates a new authentication token \
                   while invalidating the old one. This is useful for security maintenance and credential rotation policies.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("email_id" = String, Path, description = "Service Account email id"),
    ),
    request_body(content = inline(UpdateServiceAccountRequest), description = "Service Account data", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = UpdateServiceAccountAnswer),
        (status = 403, description = "Service accounts disabled, or a system service account", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "Not a service account of this organization", content_type = "application/json", body = MetaHttpResponse),
        (status = 500, description = "Failed to read the target account", content_type = "application/json", body = MetaHttpResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Service Accounts", "operation": "update"})),
        ("x-o2-mcp" = json!({"description": "Update service account", "category": "users"}))
    )
)]
pub async fn update(
    Path((org_id, email_id)): Path<(String, String)>,
    axum::extract::Query(query): axum::extract::Query<HashMap<String, String>>,
    Headers(user_email): Headers<UserEmail>,
    Json(service_account): Json<UpdateServiceAccountRequest>,
) -> Response {
    let config = config::get_config();
    if !config.auth.service_account_enabled {
        return MetaHttpResponse::forbidden("Service Accounts Not Enabled");
    }

    let email_id = email_id.trim().to_string();

    let user_record = match db::org_users::get_optional(&org_id, &email_id).await {
        Ok(record) => record,
        Err(e) => return MetaHttpResponse::internal_error(e),
    };
    match service_account_target(
        user_record.as_ref().map(|record| &record.role),
        openobserve_core::organization::is_system_service_account(&email_id),
    ) {
        SaTarget::Updatable => {}
        SaTarget::System => {
            return MetaHttpResponse::forbidden("System service accounts cannot be modified");
        }
        SaTarget::NotServiceAccount => {
            return MetaHttpResponse::not_found("Service account not found");
        }
    }

    let rotate_token = match query.get("rotateToken") {
        Some(s) => match s.to_lowercase().as_str() {
            "true" => true,
            "false" => false,
            _ => {
                return MetaHttpResponse::bad_request(
                    " 'rotateToken' query param with value 'true' or 'false' allowed",
                );
            }
        },
        None => false,
    };

    if rotate_token {
        // Non-enterprise: no RBAC middleware, so enforce Admin/Root role explicitly here.
        // Enterprise without OpenFGA: same — middleware is a no-op, so enforce here.
        // Enterprise with OpenFGA enabled: RBAC middleware already verified the caller has
        // permission before the handler was invoked, so no additional check is needed.
        #[cfg(not(feature = "enterprise"))]
        let needs_role_check = true;
        #[cfg(feature = "enterprise")]
        let needs_role_check = {
            use o2_openfga::config::get_config as get_openfga_config;
            !get_openfga_config().enabled
        };

        if needs_role_check {
            match users::get_user(Some(&org_id), &user_email.user_id).await {
                Some(initiator)
                    if initiator.role == UserRole::Admin || initiator.role == UserRole::Root => {}
                _ => {
                    return MetaHttpResponse::forbidden(
                        "Admin or Root role required to rotate service account tokens",
                    );
                }
            }
        }

        return match openobserve_core::organization::update_service_account_passcode(
            Some(&org_id),
            &email_id,
        )
        .await
        {
            Ok(passcode) => (
                StatusCode::OK,
                Json(APIToken {
                    token: passcode.passcode,
                    user: passcode.user,
                }),
            )
                .into_response(),
            Err(e) => (
                StatusCode::NOT_FOUND,
                Json(MetaHttpResponse::error(StatusCode::NOT_FOUND, e)),
            )
                .into_response(),
        };
    };

    let user = UpdateUser {
        change_password: false,
        first_name: Some(service_account.first_name.trim().to_string()),
        last_name: Some(service_account.last_name.trim().to_string()),
        old_password: None,
        new_password: None,
        role: None,
        token: None,
        remove_lockout: false,
    };
    let initiator_id = &user_email.user_id;

    match users::update_user(
        &org_id,
        &email_id,
        UserUpdateMode::OtherUpdate,
        initiator_id,
        user,
    )
    .await
    {
        Ok(resp) => resp,
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// RemoveServiceAccount

#[utoipa::path(
    delete,
    path = "/{org_id}/service_accounts/{email_id}",
    context_path = "/api",
    tag = "ServiceAccounts",
    operation_id = "RemoveServiceAccount",
    summary = "Delete service account",
    description = "Permanently removes a service account from the organization. This action immediately invalidates the associated API token and revokes all access permissions for the service account. Use this when decommissioning automated systems or cleaning up unused accounts. This operation cannot be undone.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("email_id" = String, Path, description = "Service Account email id"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 404, description = "NotFound", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Service Accounts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"description": "Delete service account", "category": "users", "requires_confirmation": true}))
    )
)]
pub async fn delete(
    Path((org_id, email_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    let config = config::get_config();
    if !config.auth.service_account_enabled {
        return MetaHttpResponse::forbidden("Service Accounts Not Enabled");
    }

    let initiator_id = user_email.user_id;
    match users::remove_user_from_org(
        &org_id,
        &email_id,
        &initiator_id,
        users::RemovalTarget::ServiceAccount,
    )
    .await
    {
        Ok(resp) => resp,
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// RemoveServiceAccountBulk
#[utoipa::path(
    delete,
    path = "/{org_id}/service_accounts/bulk",
    context_path = "/api",
    tag = "ServiceAccounts",
    operation_id = "RemoveServiceAccountBulk",
    summary = "Delete nultiple service account",
    description = "Permanently removes multiple service accounts from the organization. This action immediately invalidates the associated API token and revokes all access permissions for the service account. Use this when decommissioning automated systems or cleaning up unused accounts. This operation cannot be undone.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = BulkDeleteRequest, description = "emails of accounts to be deleted", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = BulkDeleteResponse),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Service Accounts", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_bulk(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<BulkDeleteRequest>,
) -> Response {
    let config = config::get_config();
    if !config.auth.service_account_enabled {
        return MetaHttpResponse::forbidden("Service Accounts Not Enabled");
    }

    let initiator_id = user_email.user_id;

    #[cfg(feature = "enterprise")]
    for email in &req.ids {
        if let Err(res) = require_permission(
            try_check_permissions(
                email,
                &org_id,
                &initiator_id,
                "service_accounts",
                "DELETE",
                None,
                false,
                false,
                true,
            )
            .await,
            "Unauthorized Access",
        ) {
            return res;
        }
    }

    let mut successful = Vec::with_capacity(req.ids.len());
    let mut unsuccessful = Vec::with_capacity(req.ids.len());
    let mut err = None;

    // Bulk fetch all users for the org to avoid N+1 queries
    let org_users = db::org_users::list_users_by_org(&org_id)
        .await
        .unwrap_or_default();

    // Build a set of SreAgent emails for fast lookup
    let sre_agent_emails: std::collections::HashSet<String> = org_users
        .iter()
        .filter(|user| user.role == UserRole::SreAgent)
        .map(|user| user.email.clone())
        .collect();

    for email in req.ids {
        // Check if this is a system service account before attempting deletion
        let is_system_account = sre_agent_emails.contains(&email)
            || openobserve_core::organization::is_system_service_account(&email);

        if is_system_account {
            log::warn!(
                "Attempted to delete system service account {org_id}/{email} via bulk delete"
            );
            unsuccessful.push(email);
            err = Some("System service accounts cannot be deleted".to_string());
            continue;
        }

        match users::remove_user_from_org(
            &org_id,
            &email,
            &initiator_id,
            users::RemovalTarget::ServiceAccount,
        )
        .await
        {
            Ok(v) => {
                if v.status().is_success() {
                    successful.push(email);
                } else {
                    log::error!(
                        "error in deleting service account {org_id}/{email} : {:?}",
                        v.status().canonical_reason()
                    );
                    unsuccessful.push(email);
                    err = v.status().canonical_reason().map(|v| v.to_string());
                }
            }
            Err(e) => {
                log::error!("error in deleting service account {org_id}/{email} : {e}");
                unsuccessful.push(email);
                err = Some(e.to_string());
            }
        }
    }

    let deleted = successful.iter().map(|id| (ObjectType::ServiceAccount, id));
    bulk_change(&org_id, ChangeAction::Delete, deleted).attach(MetaHttpResponse::json(
        BulkDeleteResponse {
            successful,
            unsuccessful,
            err,
        },
    ))
}

/// Decides whether the update target is an editable service account. [pure]
fn service_account_target(role: Option<&UserRole>, is_system_email: bool) -> SaTarget {
    match role {
        Some(UserRole::ServiceAccount) => SaTarget::Updatable,
        Some(UserRole::SreAgent) => SaTarget::System,
        Some(
            UserRole::Root | UserRole::Admin | UserRole::Editor | UserRole::Viewer | UserRole::User,
        ) => SaTarget::NotServiceAccount,
        None if is_system_email => SaTarget::System,
        None => SaTarget::NotServiceAccount,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_service_account_target() {
        let cases = [
            (Some(UserRole::Root), false, SaTarget::NotServiceAccount),
            (Some(UserRole::Admin), false, SaTarget::NotServiceAccount),
            (Some(UserRole::Editor), false, SaTarget::NotServiceAccount),
            (Some(UserRole::Viewer), false, SaTarget::NotServiceAccount),
            (Some(UserRole::User), false, SaTarget::NotServiceAccount),
            (Some(UserRole::ServiceAccount), false, SaTarget::Updatable),
            (Some(UserRole::SreAgent), false, SaTarget::System),
            (None, true, SaTarget::System),
            (None, false, SaTarget::NotServiceAccount),
        ];
        for (role, is_system_email, expected) in cases {
            assert_eq!(
                service_account_target(role.as_ref(), is_system_email),
                expected,
                "role {role:?}, system email {is_system_email}"
            );
        }
    }
}
