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

use infra::table::providers::ProviderRateLimits;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// HTTP request body for creating/updating a Provider.
#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderRequestBody {
    pub name: String,
    #[serde(alias = "provider_type")]
    pub provider_type: String,
    #[serde(default)]
    pub endpoint: Option<String>,
    #[serde(default)]
    #[serde(alias = "default_model")]
    pub default_model: String,
    #[serde(default)]
    #[serde(alias = "available_models")]
    pub available_models: Vec<String>,
    #[serde(alias = "auth_config")]
    pub auth_config: serde_json::Value,
    #[serde(default)]
    #[serde(alias = "rate_limits")]
    #[schema(value_type = Option<Object>)]
    pub rate_limits: Option<ProviderRateLimits>,
    #[serde(default)]
    #[serde(alias = "is_default")]
    pub is_default: bool,
}

/// HTTP request body for testing a Provider without persisting changes.
#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderTestRequestBody {
    #[serde(flatten)]
    pub provider: ProviderRequestBody,
    #[serde(default)]
    pub provider_id: Option<String>,
}

/// HTTP response body for a Provider (auth_config masked).
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ProviderResponseBody {
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub provider_type: String,
    /// Null for a provider on the built-in default, so the form field stays empty.
    pub endpoint: Option<String>,
    /// The URL actually called, with the default filled in when `endpoint` is null.
    pub resolved_endpoint: String,
    pub default_model: String,
    pub available_models: Vec<String>,
    /// API key / auth config is masked in responses.
    pub auth_config_masked: bool,
    /// The API key's text when it holds a `{{secrets.NAME}}` ref; a literal key is never returned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_ref: Option<String>,
    #[schema(value_type = Option<Object>)]
    pub rate_limits: Option<ProviderRateLimits>,
    pub is_default: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

/// HTTP response body for listing Providers.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListProvidersResponseBody {
    pub list: Vec<ProviderResponseBody>,
}

impl From<ProviderRequestBody> for infra::table::providers::Provider {
    fn from(value: ProviderRequestBody) -> Self {
        Self {
            id: String::new(),
            org_id: String::new(),
            name: value.name,
            provider_type: value.provider_type,
            endpoint: value.endpoint,
            default_model: value.default_model,
            available_models: value.available_models,
            auth_config: value.auth_config,
            rate_limits: value.rate_limits,
            is_default: value.is_default,
            created_at: 0,
            updated_at: 0,
        }
    }
}

impl From<infra::table::providers::Provider> for ProviderResponseBody {
    fn from(value: infra::table::providers::Provider) -> Self {
        let resolved_endpoint = resolved_endpoint_of(&value);
        let api_key_ref = value
            .auth_config
            .get("api_key")
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|key| config::meta::secret_refs::holds_only_refs(key))
            .map(str::to_string);
        Self {
            id: value.id,
            org_id: value.org_id,
            name: value.name,
            provider_type: value.provider_type,
            endpoint: value.endpoint,
            resolved_endpoint,
            default_model: value.default_model,
            available_models: value.available_models,
            auth_config_masked: true,
            api_key_ref,
            rate_limits: value.rate_limits,
            is_default: value.is_default,
            created_at: value.created_at,
            updated_at: value.updated_at,
        }
    }
}

impl From<Vec<infra::table::providers::Provider>> for ListProvidersResponseBody {
    fn from(value: Vec<infra::table::providers::Provider>) -> Self {
        Self {
            list: value.into_iter().map(ProviderResponseBody::from).collect(),
        }
    }
}

/// Falls back to the stored value for an unresolvable type: a response must not fail on a bad row.
#[cfg(feature = "enterprise")]
fn resolved_endpoint_of(provider: &infra::table::providers::Provider) -> String {
    o2_enterprise::enterprise::llm_evaluations::providers::resolve_endpoint_for_type(
        &provider.provider_type,
        provider.endpoint.as_deref(),
    )
    .unwrap_or_else(|_| provider.endpoint.clone().unwrap_or_default())
}

#[cfg(not(feature = "enterprise"))]
fn resolved_endpoint_of(provider: &infra::table::providers::Provider) -> String {
    provider.endpoint.clone().unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_provider_response_masks_auth() {
        let provider = infra::table::providers::Provider {
            id: "abc".to_string(),
            org_id: "org1".to_string(),
            name: "OpenAI".to_string(),
            provider_type: "openai".to_string(),
            endpoint: None,
            default_model: "gpt-4".to_string(),
            available_models: vec!["gpt-4".to_string()],
            auth_config: serde_json::json!({"api_key": "secret"}),
            rate_limits: None,
            is_default: false,
            created_at: 1000,
            updated_at: 2000,
        };
        let resp = ProviderResponseBody::from(provider.clone());
        assert!(resp.auth_config_masked);
        assert_eq!(resp.name, "OpenAI");
        assert_eq!(resp.api_key_ref, None, "a literal key is never returned");
        assert!(!serde_json::to_string(&resp).unwrap().contains("secret"));

        let with_ref = infra::table::providers::Provider {
            auth_config: serde_json::json!({"api_key": " {{secrets.LLM_KEY}} "}),
            ..provider
        };
        let resp = ProviderResponseBody::from(with_ref.clone());
        assert_eq!(resp.api_key_ref.as_deref(), Some("{{secrets.LLM_KEY}}"));

        let mixed = infra::table::providers::Provider {
            auth_config: serde_json::json!({"api_key": "sk-literal {{secrets.LLM_KEY}}"}),
            ..with_ref
        };
        let resp = ProviderResponseBody::from(mixed);
        assert_eq!(resp.api_key_ref, None, "mixed text holds a literal part");
        assert!(!serde_json::to_string(&resp).unwrap().contains("sk-literal"));
    }

    #[test]
    fn test_provider_response_keeps_a_legacy_full_url() {
        let legacy = "https://api.openai.com/v1/chat/completions";
        let provider = infra::table::providers::Provider {
            id: "abc".to_string(),
            org_id: "org1".to_string(),
            name: "OpenAI".to_string(),
            provider_type: "openai".to_string(),
            endpoint: Some(legacy.to_string()),
            default_model: "gpt-4o".to_string(),
            available_models: vec!["gpt-4o".to_string()],
            auth_config: serde_json::json!({"api_key": "secret"}),
            rate_limits: None,
            is_default: false,
            created_at: 1000,
            updated_at: 2000,
        };
        let resp = ProviderResponseBody::from(provider);
        assert_eq!(resp.endpoint.as_deref(), Some(legacy));
        assert_eq!(resp.resolved_endpoint, legacy);
    }

    #[test]
    fn test_provider_response_fills_in_the_default_endpoint() {
        // `endpoint` stays null to track the default; the response still names the URL called.
        let provider = infra::table::providers::Provider {
            id: "abc".to_string(),
            org_id: "org1".to_string(),
            name: "OpenAI".to_string(),
            provider_type: "openai".to_string(),
            endpoint: None,
            default_model: "gpt-4o".to_string(),
            available_models: vec!["gpt-4o".to_string()],
            auth_config: serde_json::json!({"api_key": "secret"}),
            rate_limits: None,
            is_default: false,
            created_at: 1000,
            updated_at: 2000,
        };
        let resp = ProviderResponseBody::from(provider);
        assert!(resp.endpoint.is_none());
        #[cfg(feature = "enterprise")]
        assert_eq!(
            resp.resolved_endpoint,
            "https://api.openai.com/v1/chat/completions"
        );
    }

    #[test]
    fn test_provider_request_body_defaults() {
        let body = ProviderRequestBody {
            name: "Test".to_string(),
            provider_type: "openai".to_string(),
            endpoint: None,
            default_model: "gpt-4".to_string(),
            available_models: vec![],
            auth_config: serde_json::json!({"api_key": "k"}),
            rate_limits: None,
            is_default: false,
        };
        let provider = infra::table::providers::Provider::from(body);
        assert!(provider.id.is_empty());
        assert_eq!(provider.name, "Test");
    }

    #[test]
    fn test_provider_request_body_accepts_snake_case_json() {
        let body: ProviderRequestBody = serde_json::from_value(serde_json::json!({
            "name": "Test",
            "provider_type": "openai",
            "default_model": "gpt-4o",
            "available_models": ["gpt-4o", "gpt-4o-mini"],
            "auth_config": {"api_key": "k"},
            "is_default": true
        }))
        .unwrap();

        assert_eq!(body.provider_type, "openai");
        assert_eq!(body.default_model, "gpt-4o");
        assert_eq!(body.available_models, vec!["gpt-4o", "gpt-4o-mini"]);
        assert_eq!(body.auth_config, serde_json::json!({"api_key": "k"}));
        assert!(body.rate_limits.is_none());
        assert!(body.is_default);
    }

    #[test]
    fn test_provider_test_request_accepts_a_stored_provider_id() {
        let body: ProviderTestRequestBody = serde_json::from_value(serde_json::json!({
            "name": "Test",
            "providerType": "openai",
            "authConfig": {"api_key": ""},
            "providerId": "provider-1"
        }))
        .unwrap();

        assert_eq!(body.provider_id.as_deref(), Some("provider-1"));
        assert_eq!(
            body.provider.auth_config,
            serde_json::json!({"api_key": ""})
        );
    }

    #[test]
    fn test_provider_request_body_accepts_rate_limits() {
        let body: ProviderRequestBody = serde_json::from_value(serde_json::json!({
            "name": "Test",
            "provider_type": "openai",
            "auth_config": {"api_key": "k"},
            "rate_limits": {
                "max_concurrency": 4,
                "requests_per_minute": 120,
                "tokens_per_minute": 60_000
            }
        }))
        .unwrap();

        assert_eq!(
            body.rate_limits,
            Some(ProviderRateLimits {
                max_concurrency: Some(4),
                requests_per_minute: Some(120),
                tokens_per_minute: Some(60_000),
            })
        );
    }

    #[test]
    fn test_provider_request_body_defaults_default_model() {
        let body: ProviderRequestBody = serde_json::from_value(serde_json::json!({
            "name": "Test",
            "provider_type": "openai",
            "auth_config": {"api_key": "k"}
        }))
        .unwrap();

        assert!(body.default_model.is_empty());
    }
}
