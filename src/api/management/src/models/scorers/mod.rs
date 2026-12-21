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

use config::utils::prompt_template::template_variables;
use infra::table::scorers::ScorerType;
use openobserve_core::llm_evaluations::scorers::schema_derivation::ExtraMetadataField;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::{
    PartialSchema, ToSchema,
    openapi::{
        RefOr,
        schema::{ObjectBuilder, OneOfBuilder, Schema, Type},
    },
};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ToSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct LlmJudgeScorerParams {
    pub provider_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "deserialize_optional_f64"
    )]
    pub temperature: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_parsing: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_metadata_fields: Option<Vec<ExtraMetadataField>>,
}

/// Deserializes an optional float through `serde_json::Number`.
///
/// The workspace enables `serde_json/arbitrary_precision`, under which a
/// non-integer number is handed to visitors as a private map. Inside an
/// internally tagged enum (`#[serde(tag = "type")]`) that map is buffered and
/// a plain `f64` field rejects it with `invalid type: map, expected f64`.
/// `Number` understands both the buffered map and a plain number.
fn deserialize_optional_f64<'de, D>(deserializer: D) -> Result<Option<f64>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Option::<serde_json::Number>::deserialize(deserializer)?
        .map(|n| {
            n.as_f64()
                .ok_or_else(|| serde::de::Error::custom(format!("{n} is not a valid f64")))
        })
        .transpose()
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ToSchema)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub struct RemoteScorerParams {
    pub endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_method: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth: Option<RemoteScorerAuth>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom_headers: Option<Vec<RemoteScorerHeader>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content_type: Option<String>,
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_retries: Option<u32>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum RemoteScorerAuth {
    None,
    Bearer { token: String },
    Basic { username: String, password: String },
    ApiKey { token: String, header_name: String },
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct RemoteScorerHeader {
    pub key: String,
    pub value: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ScorerCreateConfig {
    LlmJudge(LlmJudgeScorerRequest),
    Remote(RemoteScorerRequest),
    Code(CodeScorerRequest),
}

// Not derived: utoipa's allOf keeps additionalProperties:false and so forbids the tag.
impl PartialSchema for ScorerCreateConfig {
    fn schema() -> RefOr<Schema> {
        OneOfBuilder::new()
            .item(tagged_variant("llm_judge", LlmJudgeScorerRequest::schema()))
            .item(tagged_variant("remote", RemoteScorerRequest::schema()))
            .item(tagged_variant("code", CodeScorerRequest::schema()))
            .into()
    }
}

impl ToSchema for ScorerCreateConfig {
    fn schemas(schemas: &mut Vec<(String, RefOr<Schema>)>) {
        LlmJudgeScorerRequest::schemas(schemas);
        RemoteScorerRequest::schemas(schemas);
        CodeScorerRequest::schemas(schemas);
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LlmJudgeScorerRequest {
    #[serde(default)]
    pub produces_score_config_id: Option<String>,
    #[serde(default)]
    pub produces_score_config_version: Option<i32>,
    pub template: String,
    #[serde(default)]
    pub output_schema: Option<Value>,
    pub params: LlmJudgeScorerParams,
}

#[derive(Clone, Debug, Deserialize, PartialEq, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteScorerRequest {
    #[serde(default)]
    pub produces_score_config_id: Option<String>,
    #[serde(default)]
    pub produces_score_config_version: Option<i32>,
    pub template: String,
    pub params: RemoteScorerParams,
}

/// A Code scorer; its `function score(...)` parameter names are the scorer's variables.
#[derive(Clone, Debug, Deserialize, PartialEq, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CodeScorerRequest {
    #[serde(default)]
    pub produces_score_config_id: Option<String>,
    #[serde(default)]
    pub produces_score_config_version: Option<i32>,
    pub template: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum ScorerUpdateConfig {
    LlmJudge(LlmJudgeScorerUpdateRequest),
    Remote(RemoteScorerUpdateRequest),
    Code(CodeScorerRequest),
}

// Not derived for the same reason as `ScorerCreateConfig`.
impl PartialSchema for ScorerUpdateConfig {
    fn schema() -> RefOr<Schema> {
        OneOfBuilder::new()
            .item(tagged_variant(
                "llm_judge",
                LlmJudgeScorerUpdateRequest::schema(),
            ))
            .item(tagged_variant(
                "remote",
                RemoteScorerUpdateRequest::schema(),
            ))
            .item(tagged_variant("code", CodeScorerRequest::schema()))
            .into()
    }
}

impl ToSchema for ScorerUpdateConfig {
    fn schemas(schemas: &mut Vec<(String, RefOr<Schema>)>) {
        LlmJudgeScorerUpdateRequest::schemas(schemas);
        RemoteScorerUpdateRequest::schemas(schemas);
        CodeScorerRequest::schemas(schemas);
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LlmJudgeScorerUpdateRequest {
    #[serde(default)]
    pub produces_score_config_id: Option<String>,
    #[serde(default)]
    pub produces_score_config_version: Option<i32>,
    pub template: String,
    #[serde(default)]
    pub output_schema: Option<Value>,
    pub params: LlmJudgeScorerParams,
}

#[derive(Clone, Debug, Deserialize, PartialEq, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RemoteScorerUpdateRequest {
    #[serde(default)]
    pub produces_score_config_id: Option<String>,
    #[serde(default)]
    pub produces_score_config_version: Option<i32>,
    pub template: String,
    pub params: RemoteScorerParams,
}

fn params_to_value<T: Serialize>(params: T) -> Value {
    serde_json::to_value(params).unwrap_or_else(|_| serde_json::json!({}))
}

/// Adds the serde `type` tag to a variant's own object schema.
fn tagged_variant(tag: &str, variant: RefOr<Schema>) -> RefOr<Schema> {
    let RefOr::T(Schema::Object(mut object)) = variant else {
        return variant;
    };
    object.properties.insert(
        "type".to_string(),
        ObjectBuilder::new()
            .schema_type(Type::String)
            .enum_values(Some([tag]))
            .into(),
    );
    object.required.push("type".to_string());
    RefOr::T(Schema::Object(object))
}

type ScorerFields = (
    ScorerType,
    Option<String>,
    Option<i32>,
    String,
    Option<Value>,
    Value,
);

fn code_scorer_fields(scorer: CodeScorerRequest) -> ScorerFields {
    (
        ScorerType::Code,
        scorer.produces_score_config_id,
        scorer.produces_score_config_version,
        scorer.template,
        None,
        serde_json::json!({}),
    )
}

/// HTTP request body for creating a Scorer.
#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScorerRequestBody {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub scorer: ScorerCreateConfig,
}

/// HTTP request body for updating a Scorer (version bump).
/// `scorer_type` and `produces_score_config_id` are immutable.
/// If provided, `name` is updated by creating a new version.
#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScorerUpdateRequestBody {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    pub scorer: ScorerUpdateConfig,
}

/// HTTP response body for a Scorer.
#[derive(Clone, Debug, Default, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScorerResponseBody {
    pub id: String,
    pub entity_id: String,
    pub org_id: String,
    pub name: String,
    pub version: i32,
    #[schema(value_type = String)]
    pub scorer_type: ScorerType,
    pub description: Option<String>,
    pub produces_score_config_id: Option<String>,
    pub produces_score_config_version: Option<i32>,
    pub template: String,
    pub variables: Vec<String>,
    /// True when the scorer contract declares the `expected_output` variable.
    pub reference_based: bool,
    pub output_schema: Option<Value>,
    pub params: Value,
    pub is_active: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl ScorerResponseBody {
    /// Whether [`Self::redact_credentials`] has anything to blank, so a caller can skip the check.
    pub fn has_credentials(&self) -> bool {
        ["endpoint", "auth", "custom_headers"]
            .iter()
            .any(|key| self.params.get(key).is_some_and(|v| !v.is_null()))
    }

    /// The endpoint keeps its origin and the auth and header names stay; their values are blanked
    /// unless they hold only `{{secrets.NAME}}` refs, which name a secret but carry no value.
    pub fn redact_credentials(&mut self) {
        if let Some(endpoint) = self.params.get_mut("endpoint")
            && let Some(raw) = endpoint.as_str()
        {
            *endpoint = Value::String(config::utils::str::url_origin(raw));
        }
        if let Some(auth) = self.params.get_mut("auth").and_then(Value::as_object_mut) {
            for field in ["token", "password"] {
                if let Some(value) = auth.get_mut(field) {
                    blank_unless_ref(value);
                }
            }
        }
        let headers = self
            .params
            .get_mut("custom_headers")
            .and_then(Value::as_array_mut);
        for header in headers.into_iter().flatten() {
            if let Some(value) = header.get_mut("value") {
                blank_unless_ref(value);
            }
        }
    }
}

/// HTTP response body for listing Scorers.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListScorersResponseBody {
    pub list: Vec<ScorerResponseBody>,
}

/// HTTP response body for listing Scorer versions.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListScorerVersionsResponseBody {
    pub versions: Vec<ScorerResponseBody>,
}

/// Query string params for listing scorers.
#[derive(Clone, Debug, Deserialize, Default, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ListScorersQuery {
    #[serde(default)]
    #[schema(value_type = Option<String>)]
    pub scorer_type: Option<ScorerType>,
}

/// HTTP request body for testing a scorer.
#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ScorerTestRequestBody {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub scorer: ScorerCreateConfig,
    /// Values for the variables referenced by the template.
    #[serde(alias = "input_variables")]
    pub input_variables: Value,
    /// The saved scorer under edit, so its kept refs need no new use right.
    #[serde(default, alias = "entity_id")]
    pub entity_id: Option<String>,
}

/// Request body for previewing the derived LLM Judge output schema.
#[derive(Clone, Debug, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LlmJudgeOutputSchemaRequestBody {
    #[serde(default)]
    pub produces_score_config_id: Option<String>,
    #[serde(default)]
    pub produces_score_config_version: Option<i32>,
    #[serde(default)]
    pub include_reasoning: Option<bool>,
    #[serde(default)]
    pub extra_metadata_fields: Vec<ExtraMetadataField>,
}

/// Response body for a derived LLM Judge output schema preview.
#[derive(Clone, Debug, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct LlmJudgeOutputSchemaResponseBody {
    pub output_schema: Value,
}

/// HTTP response body for scorer test results.
#[derive(Clone, Debug, Default, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct ScorerTestResponseBody {
    pub success: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_numeric: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_categorical: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value_boolean: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_response: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_used: Option<String>,
    pub latency_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub completion_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<Value>,
}

impl From<ScorerRequestBody> for infra::table::scorers::Scorer {
    fn from(value: ScorerRequestBody) -> Self {
        let (
            scorer_type,
            produces_score_config_id,
            produces_score_config_version,
            template,
            output_schema,
            params,
        ) = match value.scorer {
            ScorerCreateConfig::LlmJudge(scorer) => (
                ScorerType::LlmJudge,
                scorer.produces_score_config_id,
                scorer.produces_score_config_version,
                scorer.template,
                None,
                params_to_value(scorer.params),
            ),
            ScorerCreateConfig::Remote(scorer) => (
                ScorerType::Remote,
                scorer.produces_score_config_id,
                scorer.produces_score_config_version,
                scorer.template,
                None,
                params_to_value(scorer.params),
            ),
            ScorerCreateConfig::Code(scorer) => code_scorer_fields(scorer),
        };

        Self {
            id: String::new(),
            entity_id: String::new(),
            org_id: String::new(),
            name: value.name,
            version: 0,
            scorer_type,
            description: value.description,
            produces_score_config_id,
            produces_score_config_version,
            template,
            output_schema,
            params,
            is_active: true,
            created_at: 0,
            updated_at: 0,
        }
    }
}

impl From<ScorerUpdateRequestBody> for infra::table::scorers::Scorer {
    fn from(value: ScorerUpdateRequestBody) -> Self {
        let (
            scorer_type,
            produces_score_config_id,
            produces_score_config_version,
            template,
            output_schema,
            params,
        ) = match value.scorer {
            ScorerUpdateConfig::LlmJudge(scorer) => (
                ScorerType::LlmJudge,
                scorer.produces_score_config_id,
                scorer.produces_score_config_version,
                scorer.template,
                None,
                params_to_value(scorer.params),
            ),
            ScorerUpdateConfig::Remote(scorer) => (
                ScorerType::Remote,
                scorer.produces_score_config_id,
                scorer.produces_score_config_version,
                scorer.template,
                None,
                params_to_value(scorer.params),
            ),
            ScorerUpdateConfig::Code(scorer) => code_scorer_fields(scorer),
        };

        Self {
            id: String::new(),
            entity_id: String::new(),
            org_id: String::new(),
            name: value.name.unwrap_or_default(),
            version: 0,
            scorer_type,
            description: value.description,
            produces_score_config_id,
            produces_score_config_version,
            template,
            output_schema,
            params,
            is_active: true,
            created_at: 0,
            updated_at: 0,
        }
    }
}

impl From<infra::table::scorers::Scorer> for ScorerResponseBody {
    fn from(value: infra::table::scorers::Scorer) -> Self {
        let reference_based = matches!(
            o2_enterprise::enterprise::llm_evaluations::scorers::reference_requirement(&value),
            o2_enterprise::enterprise::llm_evaluations::scorers::ScorerReferenceRequirement::ExpectedOutput
        );
        let variables = match value.scorer_type {
            ScorerType::Code => {
                o2_enterprise::enterprise::llm_evaluations::scorers::code::score_params(
                    &value.template,
                )
                .unwrap_or_default()
            }
            _ => template_variables(&value.template),
        };
        Self {
            id: value.id,
            entity_id: value.entity_id,
            org_id: value.org_id,
            name: value.name,
            version: value.version,
            scorer_type: value.scorer_type,
            description: value.description,
            produces_score_config_id: value.produces_score_config_id,
            produces_score_config_version: value.produces_score_config_version,
            template: value.template.clone(),
            variables,
            reference_based,
            output_schema: value.output_schema,
            params: value.params,
            is_active: value.is_active,
            created_at: value.created_at,
            updated_at: value.updated_at,
        }
    }
}

impl From<Vec<infra::table::scorers::Scorer>> for ListScorersResponseBody {
    fn from(value: Vec<infra::table::scorers::Scorer>) -> Self {
        Self {
            list: value.into_iter().map(ScorerResponseBody::from).collect(),
        }
    }
}

impl From<Vec<infra::table::scorers::Scorer>> for ListScorerVersionsResponseBody {
    fn from(value: Vec<infra::table::scorers::Scorer>) -> Self {
        Self {
            versions: value.into_iter().map(ScorerResponseBody::from).collect(),
        }
    }
}

fn blank_unless_ref(value: &mut Value) {
    let is_ref = value
        .as_str()
        .is_some_and(config::meta::secret_refs::holds_only_refs);
    if !is_ref {
        *value = Value::String(String::new());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Indexes of the `oneOf` variants a body satisfies on required keys, known keys and tag.
    fn matching_variants(schema: RefOr<Schema>, body: &Value) -> Vec<usize> {
        let schema = serde_json::to_value(schema).unwrap();
        let body = body.as_object().unwrap();
        let variants = schema["oneOf"].as_array().unwrap();
        (0..variants.len())
            .filter(|&i| {
                let variant = &variants[i];
                let properties = variant["properties"].as_object().unwrap();
                let closed = variant["additionalProperties"] == Value::Bool(false);
                let required = variant["required"].as_array().unwrap();
                let tag_ok = variant["properties"]["type"]["enum"]
                    .as_array()
                    .unwrap()
                    .contains(&body["type"]);
                tag_ok
                    && required
                        .iter()
                        .all(|k| body.contains_key(k.as_str().unwrap()))
                    && (!closed || body.keys().all(|k| properties.contains_key(k)))
            })
            .collect()
    }

    fn sample_scorer() -> infra::table::scorers::Scorer {
        infra::table::scorers::Scorer {
            id: "abc".to_string(),
            entity_id: "scorer-entity-1".to_string(),
            org_id: "org1".to_string(),
            name: "faithfulness_judge".to_string(),
            version: 1,
            scorer_type: ScorerType::LlmJudge,
            description: Some("Judge faithfulness".to_string()),
            produces_score_config_id: Some("scfg-entity-1".to_string()),
            produces_score_config_version: Some(1),
            template: "Judge {{input}} and {{output}}".to_string(),
            output_schema: None,
            params: serde_json::json!({"provider_id": "p1", "model": "gpt-4"}),
            is_active: true,
            created_at: 1000,
            updated_at: 2000,
        }
    }

    #[test]
    fn scorer_config_schemas_admit_exactly_the_bodies_serde_accepts() {
        let judge = serde_json::json!({
            "type": "llm_judge",
            "producesScoreConfigId": "scfg-entity-1",
            "template": "Judge {{input}}",
            "outputSchema": {"type": "object"},
            "params": {"provider_id": "p1"}
        });
        let remote = serde_json::json!({
            "type": "remote",
            "template": "{{output}}",
            "params": {"endpoint": "https://eval.example.com", "timeout_ms": null}
        });
        let code = serde_json::json!({
            "type": "code",
            "template": "function score(output) { return 1; }"
        });
        for (body, variant) in [(&judge, 0), (&remote, 1), (&code, 2)] {
            serde_json::from_value::<ScorerCreateConfig>(body.clone()).unwrap();
            serde_json::from_value::<ScorerUpdateConfig>(body.clone()).unwrap();
            assert_eq!(
                matching_variants(ScorerCreateConfig::schema(), body),
                [variant]
            );
            assert_eq!(
                matching_variants(ScorerUpdateConfig::schema(), body),
                [variant]
            );
        }

        let mut unknown = judge.clone();
        unknown["bogus"] = serde_json::json!(1);
        assert!(serde_json::from_value::<ScorerCreateConfig>(unknown.clone()).is_err());
        assert!(matching_variants(ScorerCreateConfig::schema(), &unknown).is_empty());

        let mut mistagged = judge.clone();
        mistagged["type"] = serde_json::json!("remote");
        assert!(serde_json::from_value::<ScorerCreateConfig>(mistagged.clone()).is_err());
        assert!(matching_variants(ScorerCreateConfig::schema(), &mistagged).is_empty());
    }

    #[test]
    fn test_scorer_response_body_from_entity() {
        let s = sample_scorer();
        let resp = ScorerResponseBody::from(s);
        assert_eq!(resp.entity_id, "scorer-entity-1");
        assert_eq!(resp.name, "faithfulness_judge");
        assert_eq!(resp.scorer_type, "llm_judge");
        assert_eq!(resp.version, 1);
        assert_eq!(resp.produces_score_config_version, Some(1));
        assert!(!resp.reference_based);
        assert_eq!(
            resp.variables,
            vec!["input".to_string(), "output".to_string()]
        );
        assert!(resp.is_active);
    }

    #[test]
    fn scorer_response_exposes_reference_requirement() {
        let mut scorer = sample_scorer();
        scorer.template = "Compare {{ output }} with {{ expected_output }}".to_string();

        let response = ScorerResponseBody::from(scorer);

        assert!(response.reference_based);
    }

    #[test]
    fn test_scorer_request_body_conversion() {
        let body = ScorerRequestBody {
            name: "acc_judge".to_string(),
            description: None,
            scorer: ScorerCreateConfig::LlmJudge(LlmJudgeScorerRequest {
                produces_score_config_id: Some("scfg-entity-1".to_string()),
                produces_score_config_version: Some(1),
                template: "Judge {{input}}".to_string(),
                output_schema: Some(serde_json::json!({"type": "object"})),
                params: LlmJudgeScorerParams {
                    provider_id: "p1".to_string(),
                    model: Some("gpt-4o".to_string()),
                    temperature: Some(0.0),
                    max_tokens: None,
                    timeout_ms: None,
                    output_parsing: None,
                    include_reasoning: Some(true),
                    extra_metadata_fields: None,
                },
            }),
        };
        let scorer = infra::table::scorers::Scorer::from(body);
        assert!(scorer.id.is_empty());
        assert_eq!(scorer.name, "acc_judge");
        assert_eq!(scorer.scorer_type, "llm_judge");
        assert_eq!(scorer.produces_score_config_version, Some(1));
        assert_eq!(scorer.template, "Judge {{input}}");
        assert_eq!(scorer.params["provider_id"], "p1");
    }

    #[test]
    fn test_scorer_test_request_body_matches_create_payload_plus_input_variables() {
        let body: ScorerTestRequestBody = serde_json::from_value(serde_json::json!({
            "name": "draft scorer",
            "description": "Draft test scorer",
            "scorer": {
                "type": "llm_judge",
                "producesScoreConfigId": "scfg-entity-1",
                "producesScoreConfigVersion": 2,
                "template": "Judge {{input}}",
                "params": {
                    "provider_id": "p1"
                }
            },
            "inputVariables": {
                "input": "hello"
            }
        }))
        .unwrap();

        assert_eq!(body.name, "draft scorer");
        assert_eq!(body.description.as_deref(), Some("Draft test scorer"));
        assert_eq!(body.input_variables["input"], "hello");
        match body.scorer {
            ScorerCreateConfig::LlmJudge(scorer) => {
                assert_eq!(
                    scorer.produces_score_config_id.as_deref(),
                    Some("scfg-entity-1")
                );
                assert_eq!(scorer.produces_score_config_version, Some(2));
                assert_eq!(scorer.params.provider_id, "p1");
            }
            _ => panic!("expected llm_judge scorer"),
        }
    }

    #[test]
    fn test_scorer_test_request_rejects_score_config_details() {
        let result: Result<ScorerTestRequestBody, _> = serde_json::from_value(serde_json::json!({
            "name": "draft scorer",
            "scorer": {
                "type": "llm_judge",
                "producesScoreConfigId": "scfg-entity-1",
                "template": "Judge {{input}}",
                "params": {
                    "provider_id": "p1"
                }
            },
            "scoreConfig": {"dataType": "numeric"},
            "inputVariables": {
                "input": "hello"
            }
        }));

        assert!(result.is_err());
    }

    #[test]
    fn test_llm_judge_request_deserialize_without_output_schema() {
        let body: ScorerRequestBody = serde_json::from_value(serde_json::json!({
            "name": "acc_judge",
            "scorer": {
                "type": "llm_judge",
                "producesScoreConfigId": "scfg-entity-1",
                "template": "Judge {{input}}",
                "params": {
                    "provider_id": "p1",
                    "include_reasoning": true,
                    "extra_metadata_fields": [
                        {
                            "name": "failure_mode",
                            "type": "string",
                            "description": "Reason the score is low"
                        }
                    ]
                }
            }
        }))
        .unwrap();

        let scorer = infra::table::scorers::Scorer::from(body);
        assert_eq!(scorer.scorer_type, "llm_judge");
        assert!(scorer.output_schema.is_none());
        assert_eq!(
            scorer.params["extra_metadata_fields"][0]["name"],
            "failure_mode"
        );
        assert_eq!(scorer.params["extra_metadata_fields"][0]["type"], "string");
        assert_eq!(
            scorer.params["extra_metadata_fields"][0]["description"],
            "Reason the score is low"
        );
    }

    /// Issue #3143: with `serde_json/arbitrary_precision`, a float inside the
    /// internally tagged scorer config used to fail with
    /// `invalid type: map, expected f64`. Parse from raw JSON, as the HTTP
    /// extractor does.
    #[test]
    fn test_llm_judge_scorer_accepts_float_temperature() {
        let scorer_json = r#"{
            "type": "llm_judge",
            "producesScoreConfigVersion": 2,
            "template": "Judge {{input}}",
            "params": {
                "provider_id": "p1",
                "temperature": 0.1,
                "max_tokens": 256,
                "timeout_ms": 30000
            }
        }"#;

        let create: ScorerRequestBody =
            serde_json::from_str(&format!(r#"{{"name": "judge", "scorer": {scorer_json}}}"#))
                .unwrap();
        let scorer = infra::table::scorers::Scorer::from(create);
        assert_eq!(scorer.params["temperature"].as_f64(), Some(0.1));
        assert_eq!(scorer.params["max_tokens"].as_u64(), Some(256));
        let stored: LlmJudgeScorerParams = serde_json::from_value(scorer.params).unwrap();
        assert_eq!(stored.temperature, Some(0.1));

        let update: ScorerUpdateRequestBody =
            serde_json::from_str(&format!(r#"{{"scorer": {scorer_json}}}"#)).unwrap();
        let ScorerUpdateConfig::LlmJudge(update) = update.scorer else {
            panic!("expected llm_judge");
        };
        assert_eq!(update.params.temperature, Some(0.1));

        let test: ScorerTestRequestBody = serde_json::from_str(&format!(
            r#"{{"name": "judge", "scorer": {scorer_json}, "inputVariables": {{}}}}"#
        ))
        .unwrap();
        let ScorerCreateConfig::LlmJudge(test) = test.scorer else {
            panic!("expected llm_judge");
        };
        assert_eq!(test.params.temperature, Some(0.1));

        let omitted: LlmJudgeScorerParams =
            serde_json::from_str(r#"{"provider_id": "p1"}"#).unwrap();
        assert_eq!(omitted.temperature, None);
    }

    #[test]
    fn test_remote_scorer_request_deserialize_rejects_response_paths() {
        let result: Result<ScorerRequestBody, _> = serde_json::from_value(serde_json::json!({
            "name": "remote",
            "scorer": {
                "type": "remote",
                "producesScoreConfigId": null,
                "template": "{\"input\": \"{{input}}\"}",
                "params": {
                    "endpoint": "http://localhost:8000/evaluate",
                    "http_method": "POST",
                    "auth": {"type": "bearer", "token": "token-1"},
                    "content_type": "application/json",
                    "response_value_path": "value",
                    "timeout_ms": 60000,
                    "max_retries": 1
                }
            }
        }));
        assert!(result.is_err());
    }

    #[test]
    fn test_remote_scorer_request_deserialize() {
        let body: ScorerRequestBody = serde_json::from_value(serde_json::json!({
            "name": "remote",
            "scorer": {
                "type": "remote",
                "producesScoreConfigId": null,
                "template": "{\"input\": \"{{input}}\"}",
                "params": {
                    "endpoint": "http://localhost:8000/evaluate",
                    "http_method": "POST",
                    "auth": {"type": "bearer", "token": "token-1"},
                    "content_type": "application/json",
                    "timeout_ms": 60000,
                    "max_retries": 1
                }
            }
        }))
        .unwrap();

        match body.scorer {
            ScorerCreateConfig::Remote(remote) => {
                assert_eq!(remote.params.endpoint, "http://localhost:8000/evaluate");
                assert_eq!(remote.params.http_method.as_deref(), Some("POST"));
            }
            _ => panic!("expected remote scorer"),
        }
    }

    #[test]
    fn test_scorer_update_request_body_omits_immutable_fields() {
        let body = ScorerUpdateRequestBody {
            description: Some("Updated".to_string()),
            name: None,
            scorer: ScorerUpdateConfig::LlmJudge(LlmJudgeScorerUpdateRequest {
                produces_score_config_id: Some("scfg-entity-1".to_string()),
                produces_score_config_version: Some(2),
                template: "Judge {{input}}".to_string(),
                output_schema: None,
                params: LlmJudgeScorerParams {
                    provider_id: "p1".to_string(),
                    model: Some("gpt-4o".to_string()),
                    temperature: None,
                    max_tokens: None,
                    timeout_ms: None,
                    output_parsing: None,
                    include_reasoning: None,
                    extra_metadata_fields: None,
                },
            }),
        };
        let scorer = infra::table::scorers::Scorer::from(body);
        assert!(scorer.name.is_empty());
        assert_eq!(
            scorer.produces_score_config_id,
            Some("scfg-entity-1".to_string())
        );
        assert_eq!(scorer.produces_score_config_version, Some(2));
    }

    #[test]
    fn test_code_scorer_request_round_trips_with_its_parameters_as_variables() {
        let source =
            "function score(output, expected_output) { return output === expected_output; }";
        let body: ScorerRequestBody = serde_json::from_value(serde_json::json!({
            "name": "exact_match",
            "scorer": {
                "type": "code",
                "producesScoreConfigId": "scfg-entity-1",
                "template": source
            }
        }))
        .unwrap();

        let scorer = infra::table::scorers::Scorer::from(body);
        assert_eq!(scorer.scorer_type, "code");
        assert_eq!(scorer.template, source);
        assert_eq!(scorer.params, serde_json::json!({}));

        let response = ScorerResponseBody::from(scorer);
        assert_eq!(response.variables, vec!["output", "expected_output"]);
        assert!(response.reference_based);

        let update: ScorerUpdateRequestBody = serde_json::from_value(serde_json::json!({
            "scorer": {"type": "code", "template": source}
        }))
        .unwrap();
        assert_eq!(
            infra::table::scorers::Scorer::from(update).scorer_type,
            ScorerType::Code
        );
    }

    #[test]
    fn test_list_scorers_response_body() {
        let s = sample_scorer();
        let list = ListScorersResponseBody::from(vec![s]);
        assert_eq!(list.list.len(), 1);
        assert_eq!(list.list[0].name, "faithfulness_judge");
    }

    #[test]
    fn redaction_keeps_the_endpoint_origin_and_blanks_auth_and_header_values() {
        let mut s = sample_scorer();
        s.params = serde_json::json!({
            "endpoint": "https://u:p@eval.example.com/score?api_key=k3y",
            "auth": {"type": "api_key", "token": "k3y", "header_name": "X-Api-Key"},
            "custom_headers": [{"key": "X-Tenant", "value": "t3n"}],
        });
        let mut body = ScorerResponseBody::from(s);
        assert!(body.has_credentials());
        body.redact_credentials();
        assert_eq!(
            body.params,
            serde_json::json!({
                "endpoint": "https://eval.example.com",
                "auth": {"type": "api_key", "token": "", "header_name": "X-Api-Key"},
                "custom_headers": [{"key": "X-Tenant", "value": ""}],
            })
        );

        let mut basic = ScorerResponseBody::from(sample_scorer());
        basic.params =
            serde_json::json!({"auth": {"type": "basic", "username": "u", "password": "p"}});
        basic.redact_credentials();
        assert_eq!(basic.params["auth"]["username"], "u");
        assert_eq!(basic.params["auth"]["password"], "");

        let mut judge = ScorerResponseBody::from(sample_scorer());
        judge.params = serde_json::json!({"prompt": "Is it faithful?"});
        assert!(!judge.has_credentials());
    }

    #[test]
    fn redaction_keeps_ref_text_which_names_a_secret_but_holds_no_value() {
        let mut s = sample_scorer();
        s.params = serde_json::json!({
            "endpoint": "https://eval.example.com/score",
            "auth": {"type": "bearer", "token": "{{secrets.SCORER_TOKEN}}"},
            "custom_headers": [
                {"key": "X-Key", "value": "Key {{secrets.SCORER_KEY}}"},
                {"key": "X-Tenant", "value": "t3n"},
                {"key": "X-Mixed", "value": "lit-9 {{secrets.SCORER_KEY}}"},
            ],
        });
        let mut body = ScorerResponseBody::from(s);
        body.redact_credentials();
        assert_eq!(body.params["auth"]["token"], "{{secrets.SCORER_TOKEN}}");
        assert_eq!(
            body.params["custom_headers"],
            serde_json::json!([
                {"key": "X-Key", "value": "Key {{secrets.SCORER_KEY}}"},
                {"key": "X-Tenant", "value": ""},
                {"key": "X-Mixed", "value": ""},
            ])
        );
    }
}
