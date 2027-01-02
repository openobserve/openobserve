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
    body::Bytes,
    extract::{Path, Query},
    http::{StatusCode, header::CONTENT_TYPE},
    response::{IntoResponse, Response},
};
use hashbrown::HashMap;

use crate::{common::meta::http::HttpResponse as MetaHttpResponse, service::kv};

/// Every key of this API is stored under it, so no caller can reach a system row of `kv_store`.
/// `kv_store::list` puts it in a LIKE pattern unescaped, so it must not contain `_` or `%`.
pub const USER_KEY_PREFIX: &str = "user/";

/// What the prefix leaves a caller of the 256 characters of the `key` column.
const MAX_USER_KEY_CHARS: usize = 256 - USER_KEY_PREFIX.len();

/// GetValue

#[utoipa::path(
    get,
    path = "/{org_id}/kv/{key}",
    context_path = "/api",
    tag = "KV",
    operation_id = "GetKVValue",
    summary = "Get value from key-value store",
    description = "Retrieves the stored value for a specific key from the organization's key-value store. Returns the raw text \
                   value if the key exists, or a 404 error if the key is not found. Useful for storing and retrieving \
                   configuration settings, application state, or other simple data.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("key" = String, Path, description = "Key name"),
      ),
    responses(
        (status = 200, description = "Success",  content_type = "text/plain", body = String),
        (status = 404, description = "NotFound", content_type = "text/plain", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Key Values", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "Get value by key", "category": "kv-store"}))
    )
)]
pub async fn get(Path((org_id, key)): Path<(String, String)>) -> Response {
    match kv::get(&org_id, &stored_key(&key)).await {
        Ok(value) => (
            StatusCode::OK,
            [(CONTENT_TYPE, "text/plain; charset=utf-8")],
            value,
        )
            .into_response(),
        Err(_) => (
            StatusCode::NOT_FOUND,
            [(CONTENT_TYPE, "text/plain; charset=utf-8")],
            "Not Found",
        )
            .into_response(),
    }
}

/// SetValue

#[utoipa::path(
    post,
    path = "/{org_id}/kv/{key}",
    context_path = "/api",
    tag = "KV",
    operation_id = "SetKVValue",
    summary = "Store value in key-value store",
    description = "Stores a text value under the specified key in the organization's key-value store. Creates a new key if it \
                   doesn't exist, or updates the existing value. The key-value store is perfect for configuration settings, \
                   feature flags, application state, and other simple data that needs to persist across sessions.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("key" = String, Path, description = "Key name, at most 251 characters"),
      ),
    request_body(content = String, description = "Value of the key", content_type = "text/plain"),
    responses(
        (status = 200, description = "Success", content_type = "text/plain", body = String),
        (status = 400, description = "Key is too long", content_type = "application/json", body = Object),
        (status = 500, description = "Failure", content_type = "text/plain", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Key Values", "operation": "create"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Set key-value pair", "category": "kv-store"}))
    )
)]
pub async fn set(Path((org_id, key)): Path<(String, String)>, body: Bytes) -> Response {
    let key = key.trim();
    if key.chars().count() > MAX_USER_KEY_CHARS {
        return MetaHttpResponse::bad_request(format!(
            "The key is longer than {MAX_USER_KEY_CHARS} characters"
        ));
    }
    match kv::set(&org_id, &stored_key(key), body).await {
        Ok(_) => (
            StatusCode::OK,
            [(CONTENT_TYPE, "text/plain; charset=utf-8")],
            "OK",
        )
            .into_response(),
        Err(e) => {
            log::error!("Setting KV value: {key}, error: {e}");
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                [(CONTENT_TYPE, "text/plain; charset=utf-8")],
                "Error",
            )
                .into_response()
        }
    }
}

/// RemoveValue

#[utoipa::path(
    delete,
    path = "/{org_id}/kv/{key}",
    context_path = "/api",
    tag = "KV",
    operation_id = "RemoveKVValue",
    summary = "Delete key from key-value store",
    description = "Permanently removes a key and its associated value from the organization's key-value store. Returns a success \
                   response if the key was deleted, or a 404 error if the key doesn't exist. This operation cannot be undone, \
                   so use carefully when cleaning up unused configuration or application data.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("key" = String, Path, description = "Key name"),
      ),
    responses(
        (status = 200, description = "Success",  content_type = "text/plain", body = String),
        (status = 404, description = "NotFound", content_type = "text/plain", body = String),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Key Values", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": false, "description": "Delete key-value pair", "category": "kv-store", "requires_confirmation": true}))
    )
)]
pub async fn delete(Path((org_id, key)): Path<(String, String)>) -> Response {
    match kv::delete(&org_id, &stored_key(&key)).await {
        Ok(_) => (
            StatusCode::OK,
            [(CONTENT_TYPE, "text/plain; charset=utf-8")],
            "OK",
        )
            .into_response(),
        Err(_) => (
            StatusCode::NOT_FOUND,
            [(CONTENT_TYPE, "text/plain; charset=utf-8")],
            "Not Found",
        )
            .into_response(),
    }
}

/// ListKeys

#[utoipa::path(
    get,
    path = "/{org_id}/kv",
    context_path = "/api",
    tag = "KV",
    operation_id = "ListKVKeys",
    summary = "List keys from key-value store",
    description = "Retrieves a list of all keys stored in the organization's key-value store. You can optionally filter keys by \
                   providing a prefix to only return keys that start with specific characters. This is useful for organizing \
                   related configuration settings or browsing available stored data.",
    security(
        ("Authorization"= [])
    ),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("prefix" = Option<String>, Query, description = "Key prefix"),
      ),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = inline(Vec<String>)),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Key Values", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "List all keys", "category": "kv-store", "summary_fields": []}))
    )
)]
pub async fn list(
    Path(org_id): Path<String>,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let prefix = query.get("prefix").map(|s| s.as_str()).unwrap_or("");
    match kv::list(&org_id, &stored_key(prefix)).await {
        Ok(keys) => {
            // LIKE ignores case on SQLite, so a row outside the prefix can match too.
            let keys: Vec<&str> = keys
                .iter()
                .filter_map(|key| key.strip_prefix(USER_KEY_PREFIX))
                .collect();
            MetaHttpResponse::json(keys)
        }
        Err(err) => {
            log::error!("list KV keys: {prefix}, error: {err}");
            let keys: Vec<String> = Vec::new();
            MetaHttpResponse::json(keys)
        }
    }
}

fn stored_key(key: &str) -> String {
    format!("{USER_KEY_PREFIX}{key}")
}

#[cfg(test)]
mod tests {
    use axum::{Router, body::Body, http::Request, routing};
    use infra::table::kv_store;
    use tower::ServiceExt;

    use super::*;
    use crate::request::security::tests::meta_store;

    async fn setup() -> String {
        meta_store().await;
        format!("kvprefix{}", config::ider::uuid())
    }

    fn app() -> Router {
        Router::new()
            .route(
                "/{org_id}/kv/{key}",
                routing::get(get).post(set).delete(delete),
            )
            .route("/{org_id}/kv", routing::get(list))
    }

    async fn send(method: &str, uri: &str, body: &str) -> (StatusCode, String) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = app().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&bytes).into_owned())
    }

    async fn stored(org: &str, key: &str) -> Option<Vec<u8>> {
        kv_store::get(org, key).await.unwrap().map(|m| m.value)
    }

    async fn listed(org: &str, query: &str) -> Vec<String> {
        let (status, body) = send("GET", &format!("/{org}/kv{query}"), "").await;
        assert_eq!(status, StatusCode::OK, "{query}");
        let mut keys: Vec<String> = config::utils::json::from_str(&body).unwrap();
        keys.sort();
        keys
    }

    #[tokio::test]
    async fn a_user_key_is_stored_under_the_prefix_and_served_under_its_own_name() {
        let org = setup().await;
        for (uri_key, key) in [
            ("settings", "settings"),
            ("dash%2Flayout", "dash/layout"),
            ("starter_pack.kubernetes.1", "starter_pack.kubernetes.1"),
            ("user%2Fsettings", "user/settings"),
            ("sample_data", "sample_data"),
        ] {
            let uri = format!("/{org}/kv/{uri_key}");
            assert_eq!(send("POST", &uri, "v").await, (StatusCode::OK, "OK".into()));
            let row = format!("user/{key}");
            assert_eq!(kv_store::list(&org, "").await.unwrap(), [row.as_str()]);
            assert_eq!(stored(&org, &row).await.as_deref(), Some(&b"v"[..]));
            assert_eq!(send("GET", &uri, "").await, (StatusCode::OK, "v".into()));
            assert_eq!(listed(&org, "").await, [key]);
            assert_eq!(send("DELETE", &uri, "").await.0, StatusCode::OK, "{key}");
            assert_eq!(send("GET", &uri, "").await.0, StatusCode::NOT_FOUND);
            assert!(kv_store::list(&org, "").await.unwrap().is_empty(), "{key}");
        }
    }

    #[tokio::test]
    async fn a_system_row_cannot_be_read_listed_overwritten_or_deleted() {
        for (system_key, uri_keys) in [
            (
                "sample_data",
                &["sample_data", "SAMPLE_DATA", "%20sample_data%20"][..],
            ),
            (
                "_o2_ao/mark/x",
                &[
                    "_o2_ao%2Fmark%2Fx",
                    "%5Fo2%5Fao%2fmark%2fx",
                    "_O2_AO%2Fmark%2Fx",
                    "%2F_o2_ao%2Fmark%2Fx",
                    "%09_o2_ao%2Fmark%2Fx%20",
                    "_o2_ao%252Fmark%252Fx",
                    "..%2F_o2_ao%2Fmark%2Fx",
                ],
            ),
            (
                "ai_toolsets/shared_app/slack",
                &[
                    "ai_toolsets%2Fshared_app%2Fslack",
                    "AI_TOOLSETS%2fshared_app%2fslack",
                ],
            ),
        ] {
            for uri_key in uri_keys {
                let org = setup().await;
                // Written as system code writes it, so the node cache holds the row too.
                kv::set(&org, system_key, Bytes::from_static(b"system"))
                    .await
                    .unwrap();
                let uri = format!("/{org}/kv/{uri_key}");
                assert_eq!(
                    send("GET", &uri, "").await,
                    (StatusCode::NOT_FOUND, "Not Found".into()),
                    "{uri_key}"
                );
                assert!(listed(&org, "").await.is_empty(), "{uri_key}");
                for (method, body) in [("POST", "forged"), ("DELETE", "")] {
                    let status = send(method, &uri, body).await.0;
                    assert_eq!(status, StatusCode::OK, "{method} {uri_key}");
                    assert_eq!(
                        kv::get(&org, system_key).await.unwrap(),
                        "system",
                        "{method} {uri_key}"
                    );
                    assert_eq!(
                        stored(&org, system_key).await.as_deref(),
                        Some(&b"system"[..]),
                        "{method} {uri_key}"
                    );
                }
            }
        }
    }

    #[tokio::test]
    async fn listing_matches_the_callers_prefix_among_user_keys_only() {
        let org = setup().await;
        // SQLite's LIKE ignores case, so `USER/shout` matches the pattern of the user prefix.
        for system_key in ["dash/system", "sample_data", "USER/shout"] {
            kv_store::set(&org, system_key, b"system").await.unwrap();
        }
        for uri_key in ["dash%2Fa", "dash%2Fb", "settings"] {
            let uri = format!("/{org}/kv/{uri_key}");
            assert_eq!(send("POST", &uri, "v").await.0, StatusCode::OK);
        }
        let all = &["dash/a", "dash/b", "settings"][..];
        for (query, expected) in [
            ("", all),
            ("?prefix=", all),
            ("?prefix=*", all),
            ("?prefix=%25", all),
            ("?prefix=dash", &all[..2]),
            ("?prefix=dash%2F*", &all[..2]),
            ("?prefix=sample", &[]),
            ("?prefix=user%2F", &[]),
        ] {
            assert_eq!(listed(&org, query).await, expected, "{query}");
        }
    }

    #[tokio::test]
    async fn only_setting_a_key_trims_it() {
        let org = setup().await;
        let uri = format!("/{org}/kv/%20%09settings%20");
        assert_eq!(send("POST", &uri, "v").await.0, StatusCode::OK);
        assert_eq!(send("GET", &uri, "").await.0, StatusCode::NOT_FOUND);
        assert_eq!(send("DELETE", &uri, "").await.0, StatusCode::OK);
        assert_eq!(kv_store::list(&org, "").await.unwrap(), ["user/settings"]);
    }

    #[tokio::test]
    async fn a_key_that_does_not_fit_the_column_with_its_prefix_is_a_bad_request() {
        let org = setup().await;
        // Two bytes each, since the column counts characters.
        let uri = |chars: usize| format!("/{org}/kv/{}", "%C3%A9".repeat(chars));
        assert_eq!(
            send("POST", &uri(252), "v").await.0,
            StatusCode::BAD_REQUEST
        );
        assert!(kv_store::list(&org, "").await.unwrap().is_empty());
        assert_eq!(send("POST", &uri(251), "v").await.0, StatusCode::OK);
        assert_eq!(listed(&org, "").await, ["\u{e9}".repeat(251)]);
    }
}
