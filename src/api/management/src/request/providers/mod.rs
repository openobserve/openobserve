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
#[cfg(feature = "enterprise")]
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::auth::{ReadCheck, UserEmail, UserReads};

use crate::{
    common::meta::http::HttpResponse as MetaHttpResponse,
    models::providers::{
        ListProvidersResponseBody, ProviderRequestBody, ProviderResponseBody,
        ProviderTestRequestBody,
    },
    request::{OutboundOutcome, OutboundTarget, with_outbound_audit},
    service::providers::{self, ProviderError},
};

const PROVIDER_TEST_FAILURE_MESSAGE: &str = "Provider connection test failed";

/// ListProviders
#[utoipa::path(
    get,
    path = "/{org_id}/providers",
    context_path = "/api",
    tag = "Providers",
    operation_id = "ListProviders",
    summary = "List LLM providers",
    description = "Lists all configured LLM providers for the organization. Auth credentials are masked in responses.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Success", body = inline(ListProvidersResponseBody)),
        (status = 500, description = "Internal Server Error", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})), 
        ("x-o2-ratelimit" = json!({"module": "Providers", "operation": "list"})),
    ),
)]
pub async fn list_providers(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    let permitted_objects = {
        match openobserve_api_common::auth::validator::list_objects_for_user(
            &org_id,
            &user_email.user_id,
            "GET",
            "provider",
        )
        .await
        {
            Ok(list) => list,
            Err(e) => return openobserve_core::authz::unavailable::list_error_response(&e),
        }
    };
    #[cfg(not(feature = "enterprise"))]
    let permitted_objects = None;

    match providers::list_providers(&org_id, permitted_objects).await {
        Ok(list) => {
            let body: ListProvidersResponseBody = list.into();
            MetaHttpResponse::json(body)
        }
        Err(err) => err.into(),
    }
}

/// CreateProvider
#[utoipa::path(
    post,
    path = "/{org_id}/providers",
    context_path = "/api",
    tag = "Providers",
    operation_id = "CreateProvider",
    summary = "Create LLM provider",
    description = "Creates a new LLM provider configuration. The auth_config field is write-once and cannot be retrieved after creation.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(ProviderRequestBody), description = "Provider configuration"),
    responses(
        (status = 200, description = "Success", body = inline(ProviderResponseBody)),
        (status = 400, description = "Bad Request", body = ()),
        (status = 500, description = "Internal Server Error", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})), 
        ("x-o2-ratelimit" = json!({"module": "Providers", "operation": "create"})),
    ),
)]
pub async fn create_provider(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    axum::Json(body): axum::Json<ProviderRequestBody>,
) -> Response {
    let mut provider: infra::table::providers::Provider = body.into();
    provider.org_id = org_id.clone();
    let now = chrono::Utc::now().timestamp_millis();
    provider.created_at = now;
    provider.updated_at = now;

    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";
    match providers::save_provider(&org_id, user_id, provider).await {
        Ok(p) => {
            let resp: ProviderResponseBody = p.into();
            MetaHttpResponse::json(resp)
        }
        Err(err) => err.into(),
    }
}

/// GetProvider
#[utoipa::path(
    get,
    path = "/{org_id}/providers/{provider_id}",
    context_path = "/api",
    tag = "Providers",
    operation_id = "GetProvider",
    summary = "Get LLM provider by ID",
    description = "Retrieves a single LLM provider. The auth_config is masked.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("provider_id" = String, Path, description = "Provider ID"),
    ),
    responses(
        (status = 200, body = inline(ProviderResponseBody)),
        (status = 404, description = "Not Found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})), 
        ("x-o2-ratelimit" = json!({"module": "Providers", "operation": "get"})),
    ),
)]
pub async fn get_provider(Path((org_id, provider_id)): Path<(String, String)>) -> Response {
    match providers::get_provider(&org_id, &provider_id).await {
        Ok(p) => {
            let resp: ProviderResponseBody = p.into();
            MetaHttpResponse::json(resp)
        }
        Err(err) => err.into(),
    }
}

/// UpdateProvider
#[utoipa::path(
    put,
    path = "/{org_id}/providers/{provider_id}",
    context_path = "/api",
    tag = "Providers",
    operation_id = "UpdateProvider",
    summary = "Update LLM provider",
    description = "Updates an existing LLM provider configuration.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("provider_id" = String, Path, description = "Provider ID"),
    ),
    request_body(content = inline(ProviderRequestBody), description = "Updated provider configuration"),
    responses(
        (status = 200, description = "Updated", body = inline(ProviderResponseBody)),
        (status = 404, description = "Not Found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})), 
        ("x-o2-ratelimit" = json!({"module": "Providers", "operation": "update"})),
    ),
)]
pub async fn update_provider(
    Path((org_id, provider_id)): Path<(String, String)>,
    #[cfg(feature = "enterprise")] Headers(user_email): Headers<UserEmail>,
    axum::Json(body): axum::Json<ProviderRequestBody>,
) -> Response {
    let mut provider: infra::table::providers::Provider = body.into();
    provider.org_id = org_id.clone();
    provider.updated_at = chrono::Utc::now().timestamp_millis();

    #[cfg(feature = "enterprise")]
    let user_id = user_email.user_id.as_str();
    #[cfg(not(feature = "enterprise"))]
    let user_id = "";
    match providers::update_provider(&org_id, user_id, &provider_id, provider).await {
        Ok(p) => {
            let resp: ProviderResponseBody = p.into();
            MetaHttpResponse::json(resp)
        }
        Err(err) => err.into(),
    }
}

/// DeleteProvider
#[utoipa::path(
    delete,
    path = "/{org_id}/providers/{provider_id}",
    context_path = "/api",
    tag = "Providers",
    operation_id = "DeleteProvider",
    summary = "Delete LLM provider",
    description = "Permanently deletes the LLM provider configuration.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("provider_id" = String, Path, description = "Provider ID"),
    ),
    responses(
        (status = 200, description = "Deleted", content_type = "application/json", body = inline(MetaHttpResponse)),
        (status = 404, description = "Not Found", body = ()),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})), 
        ("x-o2-ratelimit" = json!({"module": "Providers", "operation": "delete"})),
    ),
)]
pub async fn delete_provider(Path((org_id, provider_id)): Path<(String, String)>) -> Response {
    match providers::delete_provider(&org_id, &provider_id).await {
        Ok(()) => MetaHttpResponse::ok("Provider deleted"),
        Err(err) => err.into(),
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/providers/test",
    context_path = "/api",
    tag = "Providers",
    operation_id = "TestProviderConfig",
    summary = "Test an inline LLM provider configuration",
    description = "Tests connectivity using the submitted provider configuration directly, without persisting it — useful for validating settings before creating or updating the provider.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = inline(ProviderTestRequestBody), description = "Provider configuration to test"),
    responses(
        (status = 200, description = "Connection succeeded", body = inline(MetaHttpResponse)),
        (status = 400, description = "Invalid configuration or connection failed", body = inline(MetaHttpResponse)),
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})), 
        ("x-o2-ratelimit" = json!({"module": "Providers", "operation": "create"})),
    ),
)]
pub async fn test_provider_config(
    Path(org_id): Path<String>,
    #[cfg(feature = "enterprise")] Headers(user): Headers<UserEmail>,
    axum::Json(body): axum::Json<ProviderTestRequestBody>,
) -> Response {
    let ProviderTestRequestBody {
        provider: body,
        provider_id,
    } = body;
    let provider_id = provider_id
        .as_deref()
        .map(str::trim)
        .filter(|id| !id.is_empty());

    #[cfg(feature = "enterprise")]
    if let Some(provider_id) = provider_id
        && let Err(response) =
            require_provider_visibility(&org_id, provider_id, &user.user_id).await
    {
        return response;
    }

    let mut provider: infra::table::providers::Provider = body.into();
    provider.org_id = org_id.clone();
    if let Some(provider_id) = provider_id {
        provider.id = provider_id.to_string();
    }
    if provider_auth_is_blank(&provider.auth_config)
        && let Some(provider_id) = provider_id
    {
        let stored = match providers::get_provider(&org_id, provider_id).await {
            Ok(stored) => stored,
            Err(error) => return provider_test_error_response(error),
        };
        if !providers::may_reuse_saved_key(&provider, &stored) {
            return MetaHttpResponse::bad_request(providers::SAVED_KEY_TARGET_CHANGED_MESSAGE);
        }
        provider.auth_config = stored.auth_config;
    }
    #[cfg(feature = "enterprise")]
    if let Err(e) =
        o2_enterprise::enterprise::llm_evaluations::providers::secret_refs::validate_unsaved(
            &org_id,
            &user.user_id,
            &(&provider).into(),
        )
        .await
    {
        return ProviderError::SecretRef(e.as_str()).into();
    }
    let (tested, target) = test_provider_connection_config(provider).await;
    let res = match tested {
        Ok(msg) => MetaHttpResponse::ok(msg),
        Err(error) => provider_test_error_response(error),
    };
    with_outbound_audit(res, target.as_slice())
}

#[cfg(feature = "enterprise")]
async fn require_provider_visibility(
    org_id: &str,
    provider_id: &str,
    user_id: &str,
) -> Result<(), Response> {
    let answer = (UserReads { org_id, user_id })
        .try_can_read("providers", provider_id)
        .await;
    openobserve_core::authz::unavailable::require_permission(
        answer,
        "Not allowed to use this provider",
    )
}

fn provider_auth_is_blank(auth_config: &serde_json::Value) -> bool {
    auth_config
        .get("api_key")
        .and_then(serde_json::Value::as_str)
        .is_none_or(|key| key.trim().is_empty())
}

fn provider_test_error_response(error: ProviderError) -> Response {
    #[cfg(feature = "enterprise")]
    if matches!(error, ProviderError::SecretRef(_)) {
        return error.into();
    }
    log::warn!("[Provider] connection test failed: {error}");
    MetaHttpResponse::bad_request(PROVIDER_TEST_FAILURE_MESSAGE)
}

/// The test's result and the URL it called; a config that does not parse is never sent.
async fn test_provider_connection_config(
    provider: infra::table::providers::Provider,
) -> (Result<String, ProviderError>, Option<OutboundTarget>) {
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::secret_store::SecretError;
        let prepared =
            match o2_enterprise::enterprise::llm_evaluations::providers::PreparedProvider::prepare(
                &provider.org_id,
                (&provider).into(),
            )
            .await
            {
                Ok(prepared) => prepared,
                Err(e) => {
                    let target = provider
                        .endpoint
                        .as_deref()
                        .map(|url| OutboundTarget::new(url, OutboundOutcome::NotSent));
                    let error = match e.downcast_ref::<SecretError>() {
                        Some(code) => ProviderError::SecretRef(code.as_str()),
                        None => ProviderError::InvalidConfig(e.to_string()),
                    };
                    return (Err(error), target);
                }
            };
        let tested = prepared
            .test_connection()
            .await
            .map_err(|e| ProviderError::InvalidConfig(e.to_string()));
        // test_connection reports the status only inside its message text.
        let outcome = if tested.is_ok() {
            OutboundOutcome::Succeeded
        } else {
            OutboundOutcome::Failed
        };
        (
            tested,
            Some(OutboundTarget::new(&prepared.endpoint, outcome)),
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = provider;
        (Err(ProviderError::NotFound), None)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_inline_provider_hides_missing_credentials_error() {
        let body: ProviderRequestBody = serde_json::from_value(serde_json::json!({
            "name": "Test provider",
            "providerType": "openai",
            "authConfig": {"api_key": ""},
        }))
        .unwrap();

        let provider: infra::table::providers::Provider = body.into();
        let (tested, target) = test_provider_connection_config(provider).await;
        let error = tested.unwrap_err();
        assert_eq!(target, None, "a config that does not parse calls nothing");
        let response = provider_test_error_response(error);

        assert_eq!(response.status().as_u16(), 400);
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            body["message"].as_str(),
            Some(PROVIDER_TEST_FAILURE_MESSAGE)
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_refused_store_key_keeps_its_secret_code() {
        let response =
            provider_test_error_response(ProviderError::SecretRef("fetch_failed:throttled"));
        assert_eq!(response.status().as_u16(), 502);
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["secret_error"], "fetch_failed:throttled");
    }

    #[test]
    fn test_provider_auth_blank_detection() {
        assert!(provider_auth_is_blank(
            &serde_json::json!({"api_key": "  "})
        ));
        assert!(provider_auth_is_blank(&serde_json::json!({})));
        assert!(!provider_auth_is_blank(
            &serde_json::json!({"api_key": "sk-test"})
        ));
    }

    #[test]
    fn test_provider_error_conversion() {
        let cases: Vec<(ProviderError, u16)> = vec![
            (ProviderError::MissingName, 400),
            (ProviderError::ProviderNameAlreadyExists, 400),
            (ProviderError::NotFound, 404),
            (
                ProviderError::InvalidConfig("bad endpoint".to_string()),
                400,
            ),
            (ProviderError::ProviderInUse("judge".to_string()), 409),
        ];
        for (err, expected) in cases {
            let resp: Response = err.into();
            assert_eq!(resp.status().as_u16(), expected);
        }
    }

    #[test]
    fn test_provider_error_infra_is_500() {
        let err = ProviderError::InfraError(infra::errors::Error::Message("db".to_string()));
        let resp: Response = err.into();
        assert_eq!(resp.status().as_u16(), 500);
    }
}
