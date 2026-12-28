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

//! Gen-AI agent identity extraction.

use std::collections::HashMap;

use config::{
    meta::gen_ai::{
        BUILTIN_AGENT_ID_FIELDS, BUILTIN_AGENT_NAME_FIELDS, BUILTIN_ENV_FIELDS,
        BUILTIN_VERSION_FIELDS, GenAiAgentMappingConfig,
    },
    utils::json,
};

use crate::traces::otel::{attributes::GenAiAttributes, emitter::EmitterAgent};

/// Standard (spec) environment attribute — current OTel semconv.
const STANDARD_ENV_FIELD: &str = "deployment.environment.name";

pub struct AgentExtractor;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgentIdentity {
    pub name: Option<String>,
    pub id: Option<String>,
    pub env: Option<String>,
    pub version: Option<String>,
    /// The top-level agent the span's usage rolls up to; a flat agent is its own root.
    pub root: Option<String>,
    /// The root agent's stable id: `gen_ai.main_agent.id`, else a flat agent's own id.
    pub root_id: Option<String>,
}

impl AgentIdentity {
    /// Applies the emitter's own agent rule; a span naming no main agent rolls up to its own.
    pub fn with_emitter_agent(mut self, own: Option<EmitterAgent>) -> Self {
        if let Some(own) = own {
            // A per-run id reaches `id` through the generic `agent_id` fallback field.
            if own.run_id.is_some() && self.id == own.run_id {
                self.id = None;
            }
            self.name = self.name.or(own.name);
            self.root = self.root.or(Some(own.root));
        }
        // No main agent named by the producer or its emitter: the span's agent is its own
        // root, id included. A named root has only the id its producer gave it.
        if self.root.is_none() && self.name.is_some() {
            self.root = self.name.clone();
            self.root_id = self.id.clone();
        }
        self
    }
}

impl AgentExtractor {
    pub fn extract(
        &self,
        attributes: &HashMap<String, json::Value>,
        resource_attributes: &HashMap<String, json::Value>,
        config: &GenAiAgentMappingConfig,
    ) -> AgentIdentity {
        // Built-in field lists come from the single source of truth in the OSS
        // config crate (config::meta::gen_ai::BUILTIN_*), shared with the agent
        // registry so both paths agree on the known fields.
        let resolve = |standard: &str, built_in: &[&str], configured: &[String]| {
            first_non_empty_string(attributes, standard, built_in, configured).or_else(|| {
                first_non_empty_resource_string(resource_attributes, standard, built_in, configured)
            })
        };
        let main_agent = |field: &str| {
            attribute_string(attributes, field)
                .or_else(|| resource_attribute_string(resource_attributes, field))
        };
        let root_id = main_agent(GenAiAttributes::MAIN_AGENT_ID);
        AgentIdentity {
            name: resolve(
                GenAiAttributes::AGENT_NAME,
                BUILTIN_AGENT_NAME_FIELDS,
                &config.agent_name_fields,
            ),
            id: resolve(
                GenAiAttributes::AGENT_ID,
                BUILTIN_AGENT_ID_FIELDS,
                &config.agent_id_fields,
            ),
            env: resolve(STANDARD_ENV_FIELD, BUILTIN_ENV_FIELDS, &config.env_fields),
            version: resolve(
                GenAiAttributes::AGENT_VERSION,
                BUILTIN_VERSION_FIELDS,
                &config.version_fields,
            ),
            // The entity's name is optional: a main agent sent without one is named by its id.
            root: main_agent(GenAiAttributes::MAIN_AGENT_NAME).or_else(|| root_id.clone()),
            root_id,
        }
    }
}

// Built-in field lists now live in config::meta::gen_ai::BUILTIN_* (single
// source of truth, shared with the agent registry). service.name is deliberately
// NOT among the name fields — it is the app tier, not agent identity (guarded by
// test_service_name_is_not_span_agent_fallback).

fn first_non_empty_string(
    attributes: &HashMap<String, json::Value>,
    standard_field: &str,
    built_in_fields: &[&str],
    configured_fields: &[String],
) -> Option<String> {
    attribute_string(attributes, standard_field)
        .or_else(|| first_from_static_fields(attributes, built_in_fields))
        .or_else(|| first_from_configured_fields(attributes, configured_fields))
}

fn first_non_empty_resource_string(
    attributes: &HashMap<String, json::Value>,
    standard_field: &str,
    built_in_fields: &[&str],
    configured_fields: &[String],
) -> Option<String> {
    resource_attribute_string(attributes, standard_field)
        .or_else(|| first_from_static_resource_fields(attributes, built_in_fields))
        .or_else(|| first_from_configured_resource_fields(attributes, configured_fields))
}

fn first_from_static_fields(
    attributes: &HashMap<String, json::Value>,
    fields: &[&str],
) -> Option<String> {
    fields
        .iter()
        .find_map(|field| attribute_string(attributes, field))
}

fn first_from_configured_fields(
    attributes: &HashMap<String, json::Value>,
    fields: &[String],
) -> Option<String> {
    fields
        .iter()
        .find_map(|field| attribute_string(attributes, field))
}

fn first_from_static_resource_fields(
    attributes: &HashMap<String, json::Value>,
    fields: &[&str],
) -> Option<String> {
    fields
        .iter()
        .find_map(|field| resource_attribute_string(attributes, field))
}

fn first_from_configured_resource_fields(
    attributes: &HashMap<String, json::Value>,
    fields: &[String],
) -> Option<String> {
    fields
        .iter()
        .find_map(|field| resource_attribute_string(attributes, field))
}

fn resource_attribute_string(
    attributes: &HashMap<String, json::Value>,
    field: &str,
) -> Option<String> {
    attribute_string(attributes, field).or_else(|| {
        let service_field = format!("service_{field}");
        attribute_string(attributes, &service_field)
    })
}

fn attribute_string(attributes: &HashMap<String, json::Value>, field: &str) -> Option<String> {
    let value = attributes.get(field)?.as_str()?.trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_attributes(pairs: Vec<(&str, json::Value)>) -> HashMap<String, json::Value> {
        pairs.into_iter().map(|(k, v)| (k.to_string(), v)).collect()
    }

    #[test]
    fn test_standard_agent_fields_win_over_fallbacks() {
        let extractor = AgentExtractor;
        let attrs = make_attributes(vec![
            ("gen_ai.agent.name", json::json!("standard-agent")),
            ("agent.name", json::json!("builtin-agent")),
            ("custom.agent", json::json!("custom-agent")),
        ]);
        let config = GenAiAgentMappingConfig {
            agent_name_fields: vec!["custom.agent".to_string()],
            agent_id_fields: vec![],
            ..Default::default()
        };

        assert_eq!(
            extractor.extract(&attrs, &HashMap::new(), &config).name,
            Some("standard-agent".to_string())
        );
    }

    #[test]
    fn test_whitespace_only_standard_field_falls_back() {
        let extractor = AgentExtractor;
        let attrs = make_attributes(vec![
            ("gen_ai.agent.name", json::json!("  \t")),
            ("agent.name", json::json!("builtin-agent")),
        ]);

        assert_eq!(
            extractor
                .extract(&attrs, &HashMap::new(), &GenAiAgentMappingConfig::default())
                .name,
            Some("builtin-agent".to_string())
        );
    }

    #[test]
    fn test_trims_non_empty_value() {
        let extractor = AgentExtractor;
        let attrs = make_attributes(vec![("agent.name", json::json!("  agent with spaces  "))]);

        assert_eq!(
            extractor
                .extract(&attrs, &HashMap::new(), &GenAiAgentMappingConfig::default())
                .name,
            Some("agent with spaces".to_string())
        );
    }

    #[test]
    fn test_service_name_is_not_span_agent_fallback() {
        let extractor = AgentExtractor;
        let attrs = make_attributes(vec![("service.name", json::json!("svc-a"))]);

        assert_eq!(
            extractor
                .extract(&attrs, &HashMap::new(), &GenAiAgentMappingConfig::default())
                .name,
            None
        );
    }

    #[test]
    fn test_name_and_id_resolve_independently() {
        let extractor = AgentExtractor;
        let attrs = make_attributes(vec![
            ("custom.agent_name", json::json!("agent-a")),
            ("custom.agent_id", json::json!("agent-1")),
        ]);
        let config = GenAiAgentMappingConfig {
            agent_name_fields: vec!["custom.agent_name".to_string()],
            agent_id_fields: vec!["custom.agent_id".to_string()],
            ..Default::default()
        };
        let identity = extractor.extract(&attrs, &HashMap::new(), &config);

        assert_eq!(identity.name, Some("agent-a".to_string()));
        assert_eq!(identity.id, Some("agent-1".to_string()));
    }

    #[test]
    fn test_extracts_env_and_version_from_resource() {
        let extractor = AgentExtractor;
        let attrs = make_attributes(vec![("gen_ai.agent.name", json::json!("a"))]);
        // env/version live on resource attributes (with the extractor's
        // service_-prefixed resource fallback for the flattened forms).
        let resource_attrs = make_attributes(vec![
            ("deployment.environment.name", json::json!("production")),
            ("gen_ai.agent.version", json::json!("1.2.0")),
        ]);
        let identity =
            extractor.extract(&attrs, &resource_attrs, &GenAiAgentMappingConfig::default());
        assert_eq!(identity.env.as_deref(), Some("production"));
        assert_eq!(identity.version.as_deref(), Some("1.2.0"));
    }

    #[test]
    fn test_version_falls_back_to_service_version() {
        let extractor = AgentExtractor;
        let attrs = make_attributes(vec![("gen_ai.agent.name", json::json!("a"))]);
        let resource_attrs = make_attributes(vec![("service.version", json::json!("0.1.0"))]);
        let identity =
            extractor.extract(&attrs, &resource_attrs, &GenAiAgentMappingConfig::default());
        assert_eq!(identity.version.as_deref(), Some("0.1.0"));
    }

    #[test]
    fn test_resource_agent_fields_are_fallback() {
        let extractor = AgentExtractor;
        let attrs = HashMap::new();
        let resource_attrs = make_attributes(vec![
            ("service_gen_ai.agent.name", json::json!("resource-agent")),
            ("service_gen_ai.agent.id", json::json!("resource-id")),
        ]);
        let identity =
            extractor.extract(&attrs, &resource_attrs, &GenAiAgentMappingConfig::default());

        assert_eq!(identity.name, Some("resource-agent".to_string()));
        assert_eq!(identity.id, Some("resource-id".to_string()));
    }

    #[test]
    fn test_span_agent_fields_win_over_resource_agent_fields() {
        let extractor = AgentExtractor;
        let attrs = make_attributes(vec![
            ("gen_ai.agent.name", json::json!("span-agent")),
            ("gen_ai.agent.id", json::json!("span-id")),
        ]);
        let resource_attrs = make_attributes(vec![
            ("service_gen_ai.agent.name", json::json!("resource-agent")),
            ("service_gen_ai.agent.id", json::json!("resource-id")),
        ]);
        let identity =
            extractor.extract(&attrs, &resource_attrs, &GenAiAgentMappingConfig::default());

        assert_eq!(identity.name, Some("span-agent".to_string()));
        assert_eq!(identity.id, Some("span-id".to_string()));
    }

    #[test]
    fn test_root_is_the_main_agent_else_the_span_own_agent() {
        let extractor = AgentExtractor;
        let config = GenAiAgentMappingConfig::default();
        let root = |attrs: &HashMap<String, json::Value>,
                    resource: &HashMap<String, json::Value>| {
            let identity = extractor
                .extract(attrs, resource, &config)
                .with_emitter_agent(None);
            (identity.name, identity.root)
        };
        let researcher = make_attributes(vec![("gen_ai.agent.name", json::json!("researcher"))]);
        let main_agent = make_attributes(vec![(
            "service_gen_ai.main_agent.name",
            json::json!("orchestrator"),
        )]);
        let named = |name: &str| Some(name.to_string());

        // A flat agent is its own root; a subagent rolls up to the process's main agent.
        assert_eq!(
            root(&researcher, &HashMap::new()),
            (named("researcher"), named("researcher"))
        );
        assert_eq!(
            root(&researcher, &main_agent),
            (named("researcher"), named("orchestrator"))
        );
        assert_eq!(root(&HashMap::new(), &HashMap::new()), (None, None));

        // An emitter's per-run id is dropped only when it is what the fallback picked up.
        let own = |run_id: &str| EmitterAgent {
            name: named("general-purpose"),
            root: "claude-code".to_string(),
            run_id: named(run_id),
        };
        let span = make_attributes(vec![("agent_id", json::json!("a3f2"))]);
        let identity = extractor
            .extract(&span, &HashMap::new(), &config)
            .with_emitter_agent(Some(own("a3f2")));
        assert_eq!(identity.id, None);
        assert_eq!(identity.name, named("general-purpose"));
        assert_eq!(identity.root, named("claude-code"));
        let stable = make_attributes(vec![
            ("agent_id", json::json!("a3f2")),
            ("gen_ai.agent.id", json::json!("asst_1")),
        ]);
        let identity = extractor
            .extract(&stable, &HashMap::new(), &config)
            .with_emitter_agent(Some(own("a3f2")));
        assert_eq!(identity.id, named("asst_1"));
        // A subagent's own stable id is not its main agent's.
        assert_eq!(identity.root_id, None);
    }

    #[test]
    fn test_root_id_is_the_main_agent_id_else_a_flat_agents_own_id() {
        let extractor = AgentExtractor;
        let config = GenAiAgentMappingConfig::default();
        let root = |attrs: &HashMap<String, json::Value>,
                    resource: &HashMap<String, json::Value>| {
            let identity = extractor
                .extract(attrs, resource, &config)
                .with_emitter_agent(None);
            (identity.id, identity.root, identity.root_id)
        };
        let named = |name: &str| Some(name.to_string());
        let researcher = make_attributes(vec![
            ("gen_ai.agent.name", json::json!("researcher")),
            ("gen_ai.agent.id", json::json!("asst_r")),
        ]);

        // A flat agent is its own root, so its id is the root's.
        assert_eq!(
            root(&researcher, &HashMap::new()),
            (named("asst_r"), named("researcher"), named("asst_r"))
        );
        // A subagent keeps its own id and takes the root's from the main agent entity.
        let main_agent = make_attributes(vec![
            (
                "service_gen_ai.main_agent.name",
                json::json!("orchestrator"),
            ),
            ("service_gen_ai.main_agent.id", json::json!("asst_main")),
        ]);
        assert_eq!(
            root(&researcher, &main_agent),
            (named("asst_r"), named("orchestrator"), named("asst_main"))
        );
        // A main agent named without an id has none: the span's own id is not the root's.
        let name_only = make_attributes(vec![(
            "service_gen_ai.main_agent.name",
            json::json!("orchestrator"),
        )]);
        assert_eq!(
            root(&researcher, &name_only),
            (named("asst_r"), named("orchestrator"), None)
        );
        // The entity's name is optional; its id then names the root.
        let id_only = make_attributes(vec![(
            "service_gen_ai.main_agent.id",
            json::json!("asst_main"),
        )]);
        assert_eq!(
            root(&researcher, &id_only),
            (named("asst_r"), named("asst_main"), named("asst_main"))
        );
        // An agent known by id alone has no root name to roll up to.
        let unnamed = make_attributes(vec![("gen_ai.agent.id", json::json!("asst_r"))]);
        assert_eq!(
            root(&unnamed, &HashMap::new()),
            (named("asst_r"), None, None)
        );
    }
}
