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
use infra::table::org_ingestion_tokens::is_writer_token_name;
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::UserEmail,
    ingestion::feature_writer::{RESERVED_NAME, SPLUNK_FOR_WRITER},
    ingestion_tokens,
};
use serde_json::json;

use crate::common::meta::{
    http::HttpResponse as MetaHttpResponse,
    organization::{
        CreateOrgIngestionTokenRequest, OrgIngestionTokenEnableRequest,
        OrgIngestionTokenListResponse, OrgIngestionTokenResponse, SplunkTokenAction,
    },
};

/// List all org-level ingestion tokens.
///
/// GET /{org_id}/ingestion-tokens
#[utoipa::path(
    get,
    path = "/{org_id}/ingestion-tokens",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "ListOrgIngestionTokens",
    summary = "List org-level ingestion tokens",
    description = "Returns all org-level ingestion tokens for the organization. Requires Admin or Root role.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(OrgIngestionTokenListResponse)),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Ingestion Token", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_ingestion_tokens(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
) -> Response {
    if let Err(resp) = super::require_credential_access(
        &org_id,
        user_email.user_id.as_str(),
        "list ingestion tokens",
    )
    .await
    {
        return resp;
    }

    match ingestion_tokens::list_tokens(&org_id).await {
        Ok(tokens) => MetaHttpResponse::json(OrgIngestionTokenListResponse { data: tokens }),
        Err(e) => MetaHttpResponse::internal_error(e),
    }
}

/// Create a new named org-level ingestion token.
///
/// POST /{org_id}/ingestion-tokens
#[utoipa::path(
    post,
    path = "/{org_id}/ingestion-tokens",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "CreateOrgIngestionToken",
    summary = "Create a new org-level ingestion token",
    description = "Creates a new named ingestion token at the org level. Requires Admin or Root role. The full token value is returned once.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
    ),
    request_body(content = inline(CreateOrgIngestionTokenRequest)),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(OrgIngestionTokenResponse)),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 400, description = "Bad Request", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Ingestion Token", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn create_ingestion_token(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Json(body): Json<CreateOrgIngestionTokenRequest>,
) -> Response {
    let user_id = user_email.user_id.as_str();

    if let Err(resp) =
        super::require_credential_access(&org_id, user_id, "create ingestion tokens").await
    {
        return resp;
    }

    // A writer token reaches the internal ingest RPC, so only the system may hold such a name.
    if is_writer_token_name(body.name.trim()) {
        return MetaHttpResponse::bad_request(RESERVED_NAME);
    }

    let description = body.description.unwrap_or_default();
    match ingestion_tokens::create_token(
        &org_id,
        &body.name,
        &description,
        user_id,
        body.splunk_token,
    )
    .await
    {
        Ok(token) => MetaHttpResponse::json(OrgIngestionTokenResponse { data: token }),
        Err(e) => MetaHttpResponse::bad_request(e),
    }
}

/// Enable or disable an org-level ingestion token.
///
/// PATCH /{org_id}/ingestion-tokens/{name}
#[utoipa::path(
    patch,
    path = "/{org_id}/ingestion-tokens/{name}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "EnableDisableOrgIngestionToken",
    summary = "Enable or disable an org-level ingestion token",
    description = "Enables or disables the specified named ingestion token. Disabled tokens cannot be used for ingestion. Requires Admin or Root role.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("name" = String, Path, description = "Token name"),
    ),
    request_body(content = inline(OrgIngestionTokenEnableRequest)),
    responses(
        (status = 200, description = "Success; `message` holds the JSON-encoded {message, splunk_token}", content_type = "application/json", body = MetaHttpResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "Not Found", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Ingestion Token", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn enable_disable_ingestion_token(
    Headers(user_email): Headers<UserEmail>,
    Path((org_id, name)): Path<(String, String)>,
    Json(body): Json<OrgIngestionTokenEnableRequest>,
) -> Response {
    let user_id = user_email.user_id.as_str();

    if let Err(resp) =
        super::require_credential_access(&org_id, user_id, "manage ingestion tokens").await
    {
        return resp;
    }

    if body.enabled.is_none() && body.splunk_token.is_none() {
        return MetaHttpResponse::bad_request(
            "At least one of 'enabled' or 'splunk_token' is required",
        );
    }

    // A GUID would open Splunk HEC ingest to a token kept for one stream.
    if body.splunk_token == Some(SplunkTokenAction::Generate) && is_writer_token_name(&name) {
        return MetaHttpResponse::bad_request(SPLUNK_FOR_WRITER);
    }

    let mut messages: Vec<String> = Vec::new();
    let mut splunk_token: Option<String> = None;

    if let Some(enabled) = body.enabled {
        if let Err(e) = ingestion_tokens::set_enabled_token(&org_id, &name, enabled).await {
            return token_patch_error(e);
        }
        let state = if enabled { "enabled" } else { "disabled" };
        messages.push(format!("Token {state} successfully"));
    }

    if let Some(action) = body.splunk_token {
        let generate = action == SplunkTokenAction::Generate;
        match ingestion_tokens::set_splunk_token(&org_id, &name, generate).await {
            Ok(value) => {
                splunk_token = value;
                let state = if generate { "generated" } else { "revoked" };
                messages.push(format!("Splunk token {state} successfully"));
            }
            Err(e) => return token_patch_error(e),
        }
    }

    MetaHttpResponse::ok(json!({
        "message": messages.join("; "),
        "splunk_token": splunk_token,
    }))
}

/// Delete an org-level ingestion token.
///
/// DELETE /{org_id}/ingestion-tokens/{name}
#[utoipa::path(
    delete,
    path = "/{org_id}/ingestion-tokens/{name}",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "DeleteOrgIngestionToken",
    summary = "Delete an org-level ingestion token",
    description = "Deletes the specified named ingestion token. Its value and its Splunk HEC token stop working at once. It can be restored for 30 days, and its name stays taken until it is removed for good. The default token and the tokens OpenObserve features write with cannot be deleted. Requires Admin or Root role.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("name" = String, Path, description = "Token name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Bad Request", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "Not Found", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Ingestion Token", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_ingestion_token(
    Headers(user_email): Headers<UserEmail>,
    Path((org_id, name)): Path<(String, String)>,
) -> Response {
    let user_id = user_email.user_id.as_str();

    if let Err(resp) =
        super::require_credential_access(&org_id, user_id, "manage ingestion tokens").await
    {
        return resp;
    }

    match ingestion_tokens::delete_token(&org_id, &name).await {
        Ok(()) => MetaHttpResponse::ok("Token deleted. It can be restored for 30 days."),
        Err(e) => token_patch_error(e),
    }
}

/// Restore a deleted org-level ingestion token.
///
/// POST /{org_id}/ingestion-tokens/{name}/restore
#[utoipa::path(
    post,
    path = "/{org_id}/ingestion-tokens/{name}/restore",
    context_path = "/api",
    tag = "Organizations",
    operation_id = "RestoreOrgIngestionToken",
    summary = "Restore a deleted org-level ingestion token",
    description = "Restores a token deleted in the last 30 days. It is enabled again with its old value and Splunk HEC token, so clients using it work again with no change. Requires Admin or Root role.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization identifier"),
        ("name" = String, Path, description = "Token name"),
    ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Bad Request", content_type = "application/json", body = ()),
        (status = 403, description = "Forbidden", content_type = "application/json", body = ()),
        (status = 404, description = "Not Found", content_type = "application/json", body = ()),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Ingestion Token", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn restore_ingestion_token(
    Headers(user_email): Headers<UserEmail>,
    Path((org_id, name)): Path<(String, String)>,
) -> Response {
    let user_id = user_email.user_id.as_str();

    if let Err(resp) =
        super::require_credential_access(&org_id, user_id, "manage ingestion tokens").await
    {
        return resp;
    }

    match ingestion_tokens::restore_token(&org_id, &name).await {
        Ok(()) => MetaHttpResponse::ok("Token restored"),
        Err(e) => token_patch_error(e),
    }
}

/// A missing token is a 404; everything else on these routes is a bad request.
fn token_patch_error(e: anyhow::Error) -> Response {
    if e.to_string().contains("not found") {
        MetaHttpResponse::not_found(e)
    } else {
        MetaHttpResponse::bad_request(e)
    }
}

#[cfg(test)]
mod tests {
    use axum::{body::to_bytes, http::StatusCode};
    use common::infra::config::{ORG_INGESTION_TOKENS, ORG_USERS, SPLUNK_HEC_TOKENS, USERS};
    use config::meta::user::{UserRole, UserType};
    use infra::table::{
        org_ingestion_tokens::{WRITER_TOKEN_CREATOR, find_enabled_token, get_by_name},
        org_users::OrgUserRecord,
        users::UserRecord,
    };

    use super::*;

    const ROOT: &str = "tokens-root@example.com";
    const EDITOR: &str = "tokens-editor@example.com";

    /// Makes `email` a member of `org` in the caches the permission check reads.
    fn join(org: &str, email: &str, role: UserRole) {
        USERS.insert(
            email.to_string(),
            UserRecord {
                email: email.to_string(),
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                is_root: role == UserRole::Root,
                password_ext: None,
                user_type: UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        let member = OrgUserRecord::new(org, email, role, "", None);
        ORG_USERS.insert(format!("{org}/{email}"), member);
    }

    /// A new org in the local meta store, with the root user the helpers below call as.
    async fn new_org(prefix: &str) -> String {
        std::fs::create_dir_all(&config::get_config().common.data_db_dir).unwrap();
        infra::db_init().await.unwrap();
        infra::table::migrate().await.unwrap();
        join(config::DEFAULT_ORG, ROOT, UserRole::Root);
        format!("{prefix}-{}", config::utils::time::now_micros())
    }

    fn user(email: &str) -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: email.to_string(),
        })
    }

    async fn read(resp: Response) -> (StatusCode, String) {
        let status = resp.status();
        let bytes = to_bytes(resp.into_body(), usize::MAX).await.unwrap();
        (status, String::from_utf8_lossy(&bytes).to_string())
    }

    async fn create(org: &str, name: &str) -> (StatusCode, String) {
        let body = CreateOrgIngestionTokenRequest {
            name: name.to_string(),
            description: None,
            splunk_token: false,
        };
        read(create_ingestion_token(user(ROOT), Path(org.to_string()), Json(body)).await).await
    }

    async fn delete(org: &str, name: &str) -> (StatusCode, String) {
        let path = Path((org.to_string(), name.to_string()));
        read(delete_ingestion_token(user(ROOT), path).await).await
    }

    async fn restore(org: &str, name: &str) -> (StatusCode, String) {
        let path = Path((org.to_string(), name.to_string()));
        read(restore_ingestion_token(user(ROOT), path).await).await
    }

    #[tokio::test]
    async fn a_user_cannot_create_an_o2_token_name() {
        let org = new_org("demo-org-reserved").await;
        for name in ["_o2_x", "_o2_alert_calibration", " _o2_autoobserve"] {
            let (status, body) = create(&org, name).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{name}: {body}");
            assert!(body.contains(RESERVED_NAME), "{name}: {body}");
        }
        let (status, body) = create(&org, "ci-collector").await;
        assert_eq!(status, StatusCode::OK, "{body}");
    }

    #[tokio::test]
    async fn a_deleted_token_stays_listed_and_reserved_until_restored() {
        let org = new_org("demo-org-delete").await;
        let made = ingestion_tokens::create_token(&org, "ci-collector", "", ROOT, true)
            .await
            .unwrap();
        assert_eq!(delete(&org, "ci-collector").await.0, StatusCode::OK);
        assert!(
            find_enabled_token(&org, &made.token)
                .await
                .unwrap()
                .is_none()
        );
        let listed = ingestion_tokens::list_tokens(&org).await.unwrap();
        assert!(
            listed
                .iter()
                .any(|t| t.name == "ci-collector" && t.deleted_at.is_some())
        );
        let (status, body) = create(&org, "ci-collector").await;
        assert!(
            status == StatusCode::BAD_REQUEST && body.contains("Restore"),
            "{body}"
        );
        let enable = ingestion_tokens::set_enabled_token(&org, "ci-collector", true).await;
        assert!(enable.is_err_and(|e| e.to_string().contains("Restore")));
        // A repeat announces the disable again, in case the first announcement was lost.
        assert_eq!(delete(&org, "ci-collector").await.0, StatusCode::OK);

        let (status, body) = restore(&org, "ci-collector").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let row = find_enabled_token(&org, &made.token)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.splunk_token, Some(made.splunk_token));
        assert_eq!(
            restore(&org, "ci-collector").await.0,
            StatusCode::BAD_REQUEST
        );
    }

    #[tokio::test]
    async fn the_purge_removes_only_a_token_deleted_before_the_cutoff() {
        let org = new_org("demo-org-purge").await;
        for name in ["gone", "restored"] {
            ingestion_tokens::create_token(&org, name, "", ROOT, true)
                .await
                .unwrap();
            assert_eq!(delete(&org, name).await.0, StatusCode::OK);
        }
        assert_eq!(restore(&org, "restored").await.0, StatusCode::OK);
        let gone = get_by_name(&org, "gone").await.unwrap().unwrap();
        let key = db::org_ingestion_tokens::cache_key(&org, &gone.token);
        ORG_INGESTION_TOKENS.insert(key.clone(), gone.name);
        let guid = gone.splunk_token.flatten().unwrap();
        let deleted_at = gone.deleted_at.flatten().unwrap();

        let listed = infra::table::org_ingestion_tokens::list_deleted_before(deleted_at + 1)
            .await
            .unwrap();
        assert!(listed.contains(&(org.clone(), "gone".to_string())));
        assert!(!listed.contains(&(org.clone(), "restored".to_string())));
        let purge = |name, cutoff| db::org_ingestion_tokens::purge_by_name(&org, name, cutoff);
        assert!(!purge("gone", deleted_at).await.unwrap());
        assert!(!purge("restored", i64::MAX).await.unwrap());
        assert!(purge("gone", deleted_at + 1).await.unwrap());
        assert!(get_by_name(&org, "gone").await.unwrap().is_none());
        assert!(!ORG_INGESTION_TOKENS.contains_key(&key));
        assert!(!SPLUNK_HEC_TOKENS.contains_key(&guid));
        assert!(get_by_name(&org, "restored").await.unwrap().is_some());
    }

    #[tokio::test]
    async fn default_and_system_writer_tokens_cannot_be_deleted() {
        let org = new_org("demo-org-protected").await;
        ingestion_tokens::create_default_token(&org, WRITER_TOKEN_CREATOR)
            .await
            .unwrap();
        for (name, creator) in [
            ("_o2_alert_calibration", WRITER_TOKEN_CREATOR),
            ("_o2_autoresolve", ROOT),
        ] {
            ingestion_tokens::create_token(&org, name, "", creator, false)
                .await
                .unwrap();
        }
        for name in ["default", "_o2_alert_calibration"] {
            let (status, body) = delete(&org, name).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{name}: {body}");
            let row = get_by_name(&org, name).await.unwrap().unwrap();
            assert!(
                row.enabled && row.deleted_at.flatten().is_none(),
                "{name} changed"
            );
        }
        // A user-made row under a writer's name never authenticates and keeps that feature from
        // writing, so it can be deleted like any other token.
        let (status, body) = delete(&org, "_o2_autoresolve").await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let row = get_by_name(&org, "_o2_autoresolve").await.unwrap().unwrap();
        assert!(row.deleted_at.flatten().is_some());
    }

    #[tokio::test]
    async fn an_editor_cannot_delete_or_restore_a_token() {
        let org = new_org("demo-org-editor").await;
        join(&org, EDITOR, UserRole::Editor);
        ingestion_tokens::create_token(&org, "ci-collector", "", ROOT, false)
            .await
            .unwrap();
        let path = || Path((org.clone(), "ci-collector".to_string()));
        for (status, body) in [
            read(delete_ingestion_token(user(EDITOR), path()).await).await,
            read(restore_ingestion_token(user(EDITOR), path()).await).await,
        ] {
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
        }
    }
}
