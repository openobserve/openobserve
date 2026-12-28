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

use axum::{extract::Path, response::Response};
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(feature = "enterprise")]
use {
    crate::request::{BulkDeleteRequest, BulkDeleteResponse},
    axum::{Json, http::StatusCode, response::IntoResponse},
    common::meta::authz::Authz,
    config::{
        meta::audit::{ChangeAction, ObjectType},
        utils::time::now_micros,
    },
    db::authz::{remove_ownership, set_ownership},
    infra::table::cipher::CipherEntry,
    o2_enterprise::enterprise::{
        cipher::{
            Cipher, CipherData, CipherError,
            http_repr::merge_updates,
            secret_refs::{self, holds_ref},
        },
        secret_store::SecretError,
    },
    openobserve_api_common::{extractors::Headers, request::bulk_change},
    openobserve_cipher::enterprise::{KeyAddRequest, KeyGetResponse, KeyInfo, KeyListResponse},
    openobserve_core::{
        auth::{UserEmail, try_check_permissions},
        authz::unavailable::require_permission,
    },
};

#[cfg(feature = "enterprise")]
/// Store a key credential in db
#[utoipa::path(
    post,
    path = "/{org_id}/cipher_keys",
    context_path = "/api",
    operation_id = "CreateCipherKey",
    summary = "Create encryption key",
    description = "Creates a new encryption key for data encryption and decryption operations. The key is securely stored \
                   and validated before being made available for use. Key names cannot contain ':' characters. Only \
                   available in enterprise deployments for enhanced data security and compliance requirements.",
    request_body(
        content = inline(KeyAddRequest),
        description = "Key data to add",
        content_type = "application/json",
    ),
    responses(
        (
            status = 200,
            description = "Success",
            body = MetaHttpResponse,
            content_type = "application/json",
        ),
        (status = 400, description = "Invalid request", content_type = "application/json")
    ),
    tag = "Keys",
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Cipher Keys", "operation": "create"}))
    )
)]
pub async fn save(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<KeyAddRequest>,
) -> Response {
    if let Some(denied) = disabled() {
        return denied;
    }
    let req = body;

    let user_id = user_email.user_id;

    if req.name.contains(":") {
        return MetaHttpResponse::bad_request("Key name cannot have ':' in it");
    }
    if is_reserved_key_name(&req.name) {
        return MetaHttpResponse::bad_request("Key names starting with '__' are reserved");
    }

    let cd: CipherData = match req.key.try_into() {
        Ok(v) => v,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };
    if let Err(refused) = test_build(&org_id, &user_id, &req.name, &cd).await {
        return refused;
    }

    let entry = CipherEntry {
        org: org_id.to_string(),
        created_at: now_micros(),
        created_by: user_id.to_string(),
        name: req.name.clone(),
        data: serde_json::to_string(&cd).unwrap(),
        kind: infra::table::cipher::EntryKind::CipherKey,
        is_system: false,
    };
    let saved = if holds_ref(&cd) {
        save_with_ref(&user_id, entry, false).await
    } else {
        db::keys::add(entry).await
    };
    match saved {
        Ok(_) => {
            set_ownership(&org_id, "cipher_keys", Authz::new(&req.name)).await;
            (
                StatusCode::OK,
                Json(MetaHttpResponse::message(
                    StatusCode::OK,
                    "Key created successfully",
                )),
            )
                .into_response()
        }
        Err(e) => refused_or_bad_request(e),
    }
}

#[cfg(not(feature = "enterprise"))]
/// Store a key credential in db
#[utoipa::path(
    post,
    path = "/{org_id}/cipher_keys",
    context_path = "/api",
    operation_id = "CreateCipherKey",
    summary = "Create encryption key",
    description = "Creates a new encryption key for data encryption and decryption operations. This feature is only \
                   available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    responses(
        (status = 403, description = "Feature not supported", content_type = "application/json")
    ),
    tag = "Keys",
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Cipher Keys", "operation": "create"}))
    )
)]
pub async fn save(Path(_org_id): Path<String>) -> Response {
    MetaHttpResponse::forbidden("not supported")
}

/// get key with given name if present
#[utoipa::path(
    get,
    path = "/{org_id}/cipher_keys/{key_name}",
    context_path = "/api",
    operation_id = "GetCipherKey",
    summary = "Get encryption key details",
    description = "Retrieves the configuration and metadata for a specific encryption key by name. Returns key \
                   information without exposing sensitive key material. Used for managing and auditing encryption \
                   keys within the organization. Only available in enterprise deployments for enhanced security \
                   management.",
    params(
        ("key_name" = String, Path, description = "Name of the key to retrieve", example = "test_key")
    ),
    responses(
        (
            status = 200,
            description = "Key info",
            body = Object,
            content_type = "application/json",
        ),
        (status = 404, description = "Key not found", content_type = "text/plain")
    ),
    tag = "Keys",
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Cipher Keys", "operation": "get"}))
    )
)]
pub async fn get(Path(path): Path<(String, String)>) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(denied) = disabled() {
            return denied;
        }
        let (org_id, key_name) = path;

        let kdata = match infra::table::cipher::get_data(
            &org_id,
            infra::table::cipher::EntryKind::CipherKey,
            &key_name,
        )
        .await
        {
            Ok(Some(k)) => k,
            Ok(None) => {
                return MetaHttpResponse::not_found(format!("Key {key_name} not found"));
            }
            Err(e) => return MetaHttpResponse::internal_error(e),
        };

        let cd: CipherData = match serde_json::from_str(&kdata) {
            Ok(v) => v,
            Err(e) => {
                return MetaHttpResponse::internal_error(format!(
                    "cipher key data is corrupt: {e}"
                ));
            }
        };

        let res = KeyGetResponse {
            name: key_name,
            key: cd.into(),
        };
        Json(res).into_response()
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop(path);
        MetaHttpResponse::forbidden("not supported")
    }
}

/// list all keys for given org
#[utoipa::path(
    get,
    path = "/{org_id}/cipher_keys",
    context_path = "/api",
    operation_id = "ListCipherKeys",
    summary = "List encryption keys",
    description = "Retrieves a list of all encryption keys available within the organization. Returns key names and \
                   metadata without exposing sensitive key material. Helps administrators manage encryption keys, \
                   audit key usage, and ensure proper key lifecycle management. Only available in enterprise \
                   deployments for enhanced security and compliance.",
    responses(
        (
            status = 200,
            description = "list all keys in the org",
            body = Object,
            content_type = "application/json",
        ),
    ),
    tag = "Keys",
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Cipher Keys", "operation": "list"}))
    )
)]
pub async fn list(Path(org_id): Path<String>) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(denied) = disabled() {
            return denied;
        }
        if org_id.is_empty() {
            return MetaHttpResponse::not_found("Organization not found");
        }
        let filter = infra::table::cipher::ListFilter {
            org: Some(org_id),
            kind: Some(infra::table::cipher::EntryKind::CipherKey),
            name: None,
            is_system: false,
        };

        let kdata = match infra::table::cipher::list_filtered(filter, None).await {
            Ok(list) => list,
            Err(e) => return MetaHttpResponse::internal_error(e),
        };

        let kdata = kdata
            .into_iter()
            .filter_map(|d| match serde_json::from_str::<CipherData>(&d.data) {
                Ok(cd) => Some(KeyInfo {
                    name: d.name,
                    key: cd.into(),
                }),
                Err(e) => {
                    log::warn!("cipher key '{}' has unreadable data, skipping: {e}", d.name);
                    None
                }
            })
            .collect::<Vec<_>>();

        let res = KeyListResponse { keys: kdata };
        Json(res).into_response()
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop(org_id);
        MetaHttpResponse::forbidden("not supported")
    }
}

/// delete key credentials for given key name
#[utoipa::path(
    delete,
    path = "/{org_id}/cipher_keys/{key_name}",
    context_path = "/api",
    operation_id = "DeleteCipherKey",
    summary = "Delete encryption key",
    description = "Permanently removes an encryption key from the organization. This action cannot be undone and will \
                   prevent any future data decryption operations that depend on this key. Ensure all data encrypted \
                   with this key is either migrated or no longer needed before deletion. Only available in enterprise \
                   deployments for enhanced security management.",
    params(
        ("key_name" = String, Path, description = "name of the key to delete", example = "test_key")
    ),
    responses(
        (
            status = 200,
            description = "Success",
            body = MetaHttpResponse,
            content_type = "application/json",
        ),
    ),
    tag = "Keys",
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Cipher Keys", "operation": "delete"}))
    )
)]
pub async fn delete(Path(path): Path<(String, String)>) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if let Some(denied) = disabled() {
            return denied;
        }
        let (org_id, key_name) = path;
        match db::keys::remove(
            &org_id,
            infra::table::cipher::EntryKind::CipherKey,
            &key_name,
        )
        .await
        {
            Ok(_) => {
                remove_ownership(&org_id, "cipher_keys", Authz::new(&key_name)).await;
                (
                    StatusCode::OK,
                    Json(MetaHttpResponse::message(
                        StatusCode::OK,
                        "cipher key removed successfully",
                    )),
                )
                    .into_response()
            }
            Err(e) => MetaHttpResponse::internal_error(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        drop(path);
        MetaHttpResponse::forbidden("not supported")
    }
}

/// delete multiple key credentials
#[cfg(feature = "enterprise")]
#[utoipa::path(
    delete,
    path = "/{org_id}/cipher_keys/bulk",
    context_path = "/api",
    operation_id = "DeleteCipherKeysBulk",
    summary = "Delete multiple encryption key",
    description = "Permanently removes multiple encryption key from the organization. This action cannot be undone and will \
                   prevent any future data decryption operations that depend on this key. Ensure all data encrypted \
                   with this key is either migrated or no longer needed before deletion. Only available in enterprise \
                   deployments for enhanced security management.",
    params(
        ("org_id" = String, Path, description = "name of the organization from which delete", example = "default")
    ),
    request_body(content = BulkDeleteRequest, description = "Key name list", content_type = "application/json"),
    security(("Authorization" = [])),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = BulkDeleteResponse),
    ),
    tag = "Keys",
    extensions(("x-o2-ratelimit" = json!({"module": "Cipher Keys", "operation": "delete"})), 
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn delete_bulk(
    Path(path): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    Json(body): Json<BulkDeleteRequest>,
) -> Response {
    if let Some(denied) = disabled() {
        return denied;
    }
    let org_id = path;
    let user_id = &user_email.user_id;
    for key in &body.ids {
        let answer = try_check_permissions(
            key,
            &org_id,
            user_id,
            "cipher_keys",
            "DELETE",
            None,
            false,
            false,
            true,
        )
        .await;
        if let Err(res) = require_permission(answer, "Unauthorized Access") {
            return res;
        }
    }
    let mut successful = Vec::with_capacity(body.ids.len());
    let mut unsuccessful = Vec::with_capacity(body.ids.len());
    let mut err = None;
    for key_name in &body.ids {
        match db::keys::remove(
            &org_id,
            infra::table::cipher::EntryKind::CipherKey,
            key_name,
        )
        .await
        {
            Ok(_) => {
                remove_ownership(&org_id, "cipher_keys", Authz::new(key_name)).await;
                successful.push(key_name.clone());
            }
            Err(e) => {
                log::error!("error in deleting key {key_name} : {e}");
                unsuccessful.push(key_name.clone());
                err = Some(e.to_string());
            }
        }
    }
    let deleted = successful.iter().map(|id| (ObjectType::CipherKey, id));
    bulk_change(&org_id, ChangeAction::Delete, deleted).attach(MetaHttpResponse::json(
        BulkDeleteResponse {
            successful,
            unsuccessful,
            err,
        },
    ))
}

#[cfg(feature = "enterprise")]
/// update the credentials for given key
#[utoipa::path(
    put,
    path = "/{org_id}/cipher_keys/{key_name}",
    context_path = "/api",
    operation_id = "UpdateCipherKey",
    summary = "Update encryption key",
    description = "Updates the configuration and parameters of an existing encryption key. The key is validated after \
                   updates to ensure it remains functional for encryption and decryption operations. Changes are \
                   applied atomically to maintain data security and consistency. Only available in enterprise \
                   deployments for enhanced security management.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("key_name" = String, Path, description = "name of the key to update", example = "test_key")
    ),
    request_body(
        content = inline(KeyAddRequest),
        description = "updated key data",
        content_type = "application/json",
    ),
    responses(
        (
            status = 200,
            description = "Success",
            body = MetaHttpResponse,
            content_type = "application/json",
        ),
        (status = 400, description = "Invalid request", content_type = "application/json")
    ),
    tag = "Keys",
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Cipher Keys", "operation": "update"}))
    )
)]
pub async fn update(
    Path(path): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    Json(req): Json<KeyAddRequest>,
) -> Response {
    if let Some(denied) = disabled() {
        return denied;
    }
    let (org_id, key_name) = path;

    if key_name != req.name {
        return MetaHttpResponse::bad_request("Key name from request does not match path");
    }

    let user_id = user_email.user_id;

    if req.name.contains(":") {
        return MetaHttpResponse::bad_request("Key name cannot have ':' in it");
    }

    let incoming: CipherData = match req.key.try_into() {
        Ok(v) => v,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };

    let kdata = match infra::table::cipher::get_data(
        &org_id,
        infra::table::cipher::EntryKind::CipherKey,
        &key_name,
    )
    .await
    {
        Ok(Some(k)) => k,
        Ok(None) => {
            return MetaHttpResponse::not_found(format!("Key {key_name} not found"));
        }
        Err(e) => return MetaHttpResponse::internal_error(e),
    };

    let existing: CipherData = match serde_json::from_str(&kdata) {
        Ok(v) => v,
        Err(e) => {
            return MetaHttpResponse::internal_error(format!("cipher key data is corrupt: {e}"));
        }
    };

    let cd = match merge_updates(existing, incoming) {
        Ok(v) => v,
        Err(e) => return MetaHttpResponse::bad_request(e),
    };

    if let Err(refused) = test_build(&org_id, &user_id, &req.name, &cd).await {
        return refused;
    }

    let entry = CipherEntry {
        org: org_id.to_string(),
        created_at: now_micros(),
        created_by: user_id.to_string(),
        name: req.name,
        data: serde_json::to_string(&cd).unwrap(),
        kind: infra::table::cipher::EntryKind::CipherKey,
        is_system: false,
    };
    let saved = if holds_ref(&cd) {
        save_with_ref(&user_id, entry, true).await
    } else {
        db::keys::update(entry).await.map_err(anyhow::Error::from)
    };
    match saved {
        Ok(_) => (
            StatusCode::OK,
            Json(MetaHttpResponse::message(
                StatusCode::OK,
                "key updated successfully",
            )),
        )
            .into_response(),
        Err(e) => refused_or_bad_request(e),
    }
}

#[cfg(not(feature = "enterprise"))]
/// update the credentials for given key
#[utoipa::path(
    put,
    path = "/{org_id}/cipher_keys/{key_name}",
    context_path = "/api",
    operation_id = "UpdateCipherKey",
    summary = "Update encryption key",
    description = "Updates the configuration and parameters of an existing encryption key. This feature is only \
                   available in enterprise deployments.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("key_name" = String, Path, description = "name of the key to update", example = "test_key")
    ),
    responses(
        (status = 403, description = "Feature not supported", content_type = "application/json")
    ),
    tag = "Keys",
    security(("Authorization" = [])),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Cipher Keys", "operation": "update"}))
    )
)]
pub async fn update(Path(_path): Path<(String, String)>) -> Response {
    MetaHttpResponse::forbidden("not supported")
}

#[cfg(feature = "enterprise")]
/// Builds the key once and encrypts with it; a login ref needs the caller's use right first.
async fn test_build(org: &str, user: &str, name: &str, cd: &CipherData) -> Result<(), Response> {
    if let Err(code) = secret_refs::validate_unsaved(org, user, name, cd).await {
        return Err(secret_ref_refused(code));
    }
    match cd.build_key(org, name).await {
        Ok(mut k) => match k.encrypt("hello world") {
            Ok(_) => Ok(()),
            Err(e) => Err(MetaHttpResponse::bad_request(e)),
        },
        Err(CipherError::SecretRef(code)) => Err(secret_ref_refused(code)),
        Err(e) => Err(MetaHttpResponse::bad_request(e)),
    }
}

#[cfg(feature = "enterprise")]
/// Writes a key whose login is a ref with its ref check in one transaction, then tells every
/// node; the store is off in a super cluster, so no other region holds such a key.
async fn save_with_ref(user: &str, entry: CipherEntry, update: bool) -> Result<(), anyhow::Error> {
    let event = format!(
        "{}{}/{}",
        db::keys::CIPHER_KEY_PREFIX,
        entry.org,
        entry.name
    );
    secret_refs::save(user, entry, update).await?;
    // The row is committed, so the save succeeded; other nodes pick it up within one rebuild.
    if let Err(e) = infra::coordinator::get_coordinator()
        .await
        .put(&event, bytes::Bytes::new(), true, None)
        .await
    {
        log::error!("announcing the saved cipher key {event} failed: {e}");
    }
    Ok(())
}

#[cfg(feature = "enterprise")]
fn refused_or_bad_request(e: anyhow::Error) -> Response {
    match e.downcast_ref::<SecretError>() {
        Some(code) => secret_ref_refused(*code),
        None => MetaHttpResponse::bad_request(e),
    }
}

#[cfg(feature = "enterprise")]
fn secret_ref_refused(code: SecretError) -> Response {
    openobserve_core::http::secret_ref_response(code.as_str(), &code.to_string())
}

/// Cipher key management answers 403 unless `O2_CIPHER_KEYS_ENABLED` turns it on.
#[cfg(feature = "enterprise")]
fn disabled() -> Option<Response> {
    let enabled = o2_enterprise::enterprise::common::config::get_config()
        .common
        .cipher_keys_enabled;
    (!enabled).then(|| MetaHttpResponse::forbidden("Cipher keys are not enabled"))
}

// Names starting with `__` belong to system rows such as the org DEK; updates still accept them.
#[cfg(any(feature = "enterprise", test))]
fn is_reserved_key_name(name: &str) -> bool {
    name.starts_with("__")
}

#[cfg(test)]
mod tests {
    #[test]
    fn only_double_underscore_names_are_reserved() {
        assert!(super::is_reserved_key_name("__default__"));
        assert!(super::is_reserved_key_name("__payments"));
        assert!(!super::is_reserved_key_name("_single"));
        assert!(!super::is_reserved_key_name("payments__"));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn management_is_forbidden_while_cipher_keys_are_off() {
        // CI workflows that run the cipher suites pin the flag on.
        if o2_enterprise::enterprise::common::config::get_config()
            .common
            .cipher_keys_enabled
        {
            return;
        }
        let resp = super::list(axum::extract::Path("default".to_string())).await;
        assert_eq!(resp.status(), axum::http::StatusCode::FORBIDDEN);
    }
}
