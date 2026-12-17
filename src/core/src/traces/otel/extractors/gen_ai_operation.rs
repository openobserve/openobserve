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

//! Gen AI Operation Mapper
//!
//! Maps OTEL spans to OTEL Gen-AI semantic convention `gen_ai.operation.name` values.
//! Well-known spec values are used where they apply; custom values are used for
//! operations that have no OTEL equivalent (chain, task, evaluator, rerank, guardrail,
//! span, event).

use std::collections::HashMap;

use config::utils::json;

use crate::traces::otel::{
    attributes::{
        FrameworkAttributes, GenAiAttributes, LLMAttributes, LangfuseAttributes,
        OpenInferenceAttributes, VercelAiSdkAttributes,
    },
    emitter,
};

/// Scope and span identity used for mapping
pub struct ScopeInfo<'a> {
    /// Instrumentation scope name
    pub name: Option<&'a str>,
    /// Span name; the Vercel AI SDK names its spans by operation id
    pub span_name: Option<&'a str>,
}

const KNOWN_GEN_AI_OPERATION_NAME_VALUES: &[&str] = &[
    "chat",
    "text_completion",
    "generate_content",
    "embeddings",
    "invoke_agent",
    "create_agent",
    "execute_tool",
    "invoke_workflow",
    "retrieval",
];

/// Map span attributes to a `gen_ai.operation.name` value using a priority-based system.
///
/// Returns an OTEL Gen-AI semantic convention well-known value if one applies,
/// otherwise returns a custom lowercase value.
///
/// OTEL well-known values:
///   chat, text_completion, generate_content, embeddings,
///   invoke_agent, create_agent, execute_tool, invoke_workflow, retrieval
pub fn map_to_gen_ai_operation_name(
    attributes: &HashMap<String, json::Value>,
    _resource_attributes: &HashMap<String, json::Value>,
    scope: Option<&ScopeInfo<'_>>,
) -> &'static str {
    // Claude Code names the operation in the span name, which no attribute can override; a
    // tool's child spans are plain spans.
    if let Some(kind) = scope
        .and_then(|s| s.span_name)
        .and_then(emitter::claude_code_span_kind)
    {
        return match kind {
            "llm_request" => "chat",
            "tool" => "execute_tool",
            "interaction" => "invoke_agent",
            _ => "span",
        };
    }

    // Priority 0: Vercel AI SDK operation id, so a wrapper span is never classified as a call.
    if let Some(op) = vercel_operation_id(attributes, scope).and_then(map_vercel_operation_id) {
        return op;
    }

    // Priority 1: gen_ai.operation.name — pass through spec values directly
    let explicit_operation = attributes
        .get(GenAiAttributes::OPERATION_NAME)
        .and_then(|v| v.as_str());
    if let Some(operation) = explicit_operation {
        let lowered = operation.to_lowercase();
        if let Some(wk) = KNOWN_GEN_AI_OPERATION_NAME_VALUES
            .iter()
            .find(|&&v| v == lowered)
        {
            return wk;
        }
        match lowered.as_str() {
            // Strands multi-agent orchestration spans.
            "invoke_swarm" | "invoke_graph" => return "invoke_workflow",
            // A step of an agent loop: Strands cycle, Vercel `@ai-sdk/otel`, Mastra.
            "execute_event_loop_cycle" | "agent_step" => return "task",
            // Non-spec spellings of call operations (Langfuse treats them as generations).
            "completion" => return "text_completion",
            "generate" => return "generate_content",
            "embedding" => return "embeddings",
            // LiteLLM's otel callback names the operation by its `call_type`; Semantic Kernel
            // writes `text_completions`.
            "acompletion" | "responses" | "aresponses" | "anthropic_messages" => return "chat",
            "atext_completion" | "text_completions" => return "text_completion",
            "aembedding" => return "embeddings",
            "agenerate_content" => return "generate_content",
            _ => {}
        }
    }

    // VoltAgent: `span.type` names the span's role; the agent root has none of its own.
    if scope.and_then(|s| s.name) == Some(emitter::VOLTAGENT_SCOPE) {
        match attributes.get("span.type").and_then(|v| v.as_str()) {
            Some("llm") => return "chat",
            Some("tool") => return "execute_tool",
            Some("retriever") => return "retrieval",
            None | Some("agent")
                if attributes.get("entity.type").and_then(|v| v.as_str()) == Some("agent") =>
            {
                return "invoke_agent";
            }
            _ => {}
        }
    }

    // Priority 2: llm.request.type (OpenLLMetry)
    if let Some(request_type) = attributes
        .get(LLMAttributes::REQUEST_TYPE)
        .and_then(|v| v.as_str())
    {
        match request_type.to_lowercase().as_str() {
            "chat" => return "chat",
            "completion" => return "text_completion",
            "embedding" => return "embeddings",
            "rerank" => return "rerank",
            "unknown" => {} // Fall through
            _ => {}
        }
    }

    // Priority 3: traceloop.span.kind
    if let Some(span_kind) = attributes
        .get(FrameworkAttributes::TRACELOOP_SPAN_KIND)
        .and_then(|v| v.as_str())
    {
        match span_kind.to_lowercase().as_str() {
            "workflow" => return "invoke_workflow",
            "task" => return "task",
            "agent" => return "invoke_agent",
            "tool" => return "execute_tool",
            _ => {}
        }
    }

    // Priority 4: openinference.span.kind
    if let Some(span_kind) = attributes
        .get(OpenInferenceAttributes::SPAN_KIND)
        .and_then(|v| v.as_str())
    {
        match span_kind.to_uppercase().as_str() {
            "LLM" => return "chat",
            "CHAIN" => return "chain",
            "EMBEDDING" => return "embeddings",
            "AGENT" => return "invoke_agent",
            "TOOL" => return "execute_tool",
            "RETRIEVER" => return "retrieval",
            "EVALUATOR" => return "evaluator",
            "GUARDRAIL" => return "guardrail",
            _ => {}
        }
    }

    // Priority 5: langfuse.observation.type
    if let Some(span_kind) = attributes
        .get(LangfuseAttributes::TYPE)
        .and_then(|v| v.as_str())
    {
        match span_kind.to_uppercase().as_str() {
            "GENERATION" => return "chat",
            "CHAIN" => return "chain",
            "EMBEDDING" => return "embeddings",
            "AGENT" => return "invoke_agent",
            "TOOL" => return "execute_tool",
            "SPAN" => return "span",
            "RETRIEVER" => return "retrieval",
            _ => {}
        }
    }

    // An explicit operation that is not a call (`plan`, memory ops, …) is never one because
    // the span also names a model.
    let model_may_mean_call = explicit_operation.is_none();

    // Priority 6: Vercel AI SDK
    if let Some(scope_info) = scope
        && scope_info.name == Some("ai")
        && model_may_mean_call
        && (attributes.contains_key(VercelAiSdkAttributes::MODEL_ID)
            || attributes.contains_key(GenAiAttributes::REQUEST_MODEL)
            || attributes.contains_key(GenAiAttributes::RESPONSE_MODEL))
    {
        return "chat";
    }

    // "ai" scope with no model → span
    if let Some(scope_info) = scope
        && scope_info.name == Some("ai")
    {
        return "span";
    }

    // Priority 7: gen_ai.tool.name or gen_ai.tool.call.id
    if attributes.contains_key(GenAiAttributes::TOOL_NAME)
        || attributes.contains_key(GenAiAttributes::TOOL_CALL_ID)
    {
        return "execute_tool";
    }

    // Priority 8: model key fallback
    let model_keys = [
        GenAiAttributes::REQUEST_MODEL,
        GenAiAttributes::RESPONSE_MODEL,
        VercelAiSdkAttributes::MODEL_ID,
        OpenInferenceAttributes::LLM_MODEL_NAME,
        OpenInferenceAttributes::LLM_RESPONSE_MODEL,
        "model",
    ];

    if model_may_mean_call && model_keys.iter().any(|key| attributes.contains_key(*key)) {
        return "chat";
    }

    // Default
    "span"
}

/// Whether a span is an LLM span: a dotted marker key (raw OTLP attributes are never
/// flattened), or an emitter identified by its scope or span name alone.
pub fn is_llm_trace(
    attributes: &HashMap<String, json::Value>,
    scope_name: Option<&str>,
    span_name: &str,
) -> bool {
    config::meta::gen_ai::LLM_SPAN_MARKER_KEYS
        .iter()
        .any(|key| attributes.contains_key(*key))
        || matches!(scope_name, Some("ai" | emitter::VOLTAGENT_SCOPE))
        || emitter::claude_code_span_kind(span_name).is_some()
}

/// Check if a gen_ai.operation.name value represents a generation (chat/completion)
/// or embedding operation — used to decide whether to auto-count input/output tokens.
pub fn is_generation_or_embedding(op_name: &str) -> bool {
    config::meta::traces::GENERATION_GEN_AI_OPERATIONS.contains(&op_name)
}

/// Vercel AI SDK operation id, from `ai.operationId` or else the span name.
fn vercel_operation_id<'a>(
    attributes: &'a HashMap<String, json::Value>,
    scope: Option<&ScopeInfo<'a>>,
) -> Option<&'a str> {
    if let Some(id) = attributes
        .get(VercelAiSdkAttributes::OPERATION_ID)
        .and_then(|v| v.as_str())
    {
        return Some(id);
    }
    let scope = scope?;
    if scope.name != Some("ai") {
        return None;
    }
    scope.span_name.filter(|name| name.starts_with("ai."))
}

/// Wrapper operations (`ai.generateText`, …) carry the last step's or the summed usage of their
/// provider-call children, so they are never counted or priced.
fn map_vercel_operation_id(operation_id: &str) -> Option<&'static str> {
    match operation_id {
        "ai.generateText" | "ai.streamText" | "ai.generateObject" | "ai.streamObject"
        | "ai.embed" | "ai.embedMany" => Some("invoke_workflow"),
        "ai.embed.doEmbed" | "ai.embedMany.doEmbed" => Some("embeddings"),
        id if id.ends_with(".doGenerate") || id.ends_with(".doStream") => Some("chat"),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_attributes(pairs: Vec<(&str, &str)>) -> HashMap<String, json::Value> {
        pairs
            .into_iter()
            .map(|(k, v)| (k.to_string(), json::json!(v)))
            .collect()
    }

    // ---- gen_ai.operation.name pass-through ----

    #[test]
    fn test_gen_ai_operation_chat() {
        let attrs = make_attributes(vec![("gen_ai.operation.name", "chat")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "chat"
        );
    }

    // ---- llm.request.type ----

    #[test]
    fn test_llm_request_type_chat() {
        let attrs = make_attributes(vec![("llm.request.type", "chat")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "chat"
        );
    }

    #[test]
    fn test_llm_request_type_completion() {
        let attrs = make_attributes(vec![("llm.request.type", "completion")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "text_completion"
        );
    }

    #[test]
    fn test_llm_request_type_embedding() {
        let attrs = make_attributes(vec![("llm.request.type", "embedding")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "embeddings"
        );
    }

    #[test]
    fn test_llm_request_type_rerank() {
        let attrs = make_attributes(vec![("llm.request.type", "rerank")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "rerank"
        );
    }

    // ---- traceloop.span.kind ----

    #[test]
    fn test_traceloop_span_kind_workflow() {
        let attrs = make_attributes(vec![("traceloop.span.kind", "workflow")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "invoke_workflow");
    }

    #[test]
    fn test_traceloop_span_kind_task() {
        let attrs = make_attributes(vec![("traceloop.span.kind", "task")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "task");
    }

    #[test]
    fn test_traceloop_span_kind_agent() {
        let attrs = make_attributes(vec![("traceloop.span.kind", "agent")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "invoke_agent");
    }

    #[test]
    fn test_traceloop_span_kind_tool() {
        let attrs = make_attributes(vec![("traceloop.span.kind", "tool")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "execute_tool");
    }

    // ---- openinference.span.kind ----

    #[test]
    fn test_openinference_llm() {
        let attrs = make_attributes(vec![("openinference.span.kind", "LLM")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "chat"
        );
    }

    #[test]
    fn test_openinference_chain() {
        let attrs = make_attributes(vec![("openinference.span.kind", "CHAIN")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "chain"
        );
    }

    #[test]
    fn test_openinference_retriever() {
        let attrs = make_attributes(vec![("openinference.span.kind", "RETRIEVER")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "retrieval"
        );
    }

    #[test]
    fn test_openinference_evaluator() {
        let attrs = make_attributes(vec![("openinference.span.kind", "EVALUATOR")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "evaluator"
        );
    }

    #[test]
    fn test_openinference_guardrail() {
        let attrs = make_attributes(vec![("openinference.span.kind", "GUARDRAIL")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "guardrail"
        );
    }

    // ---- langfuse.observation.type ----

    #[test]
    fn test_langfuse_type_generation() {
        let attrs = make_attributes(vec![("langfuse.observation.type", "GENERATION")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "chat");
    }

    #[test]
    fn test_langfuse_type_span() {
        let attrs = make_attributes(vec![("langfuse.observation.type", "SPAN")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "span");
    }

    #[test]
    fn test_langfuse_type_chain() {
        let attrs = make_attributes(vec![("langfuse.observation.type", "CHAIN")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "chain");
    }

    #[test]
    fn test_langfuse_type_retriever() {
        let attrs = make_attributes(vec![("langfuse.observation.type", "RETRIEVER")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "retrieval");
    }

    #[test]
    fn test_langfuse_type_embedding() {
        let attrs = make_attributes(vec![("langfuse.observation.type", "EMBEDDING")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "embeddings");
    }

    #[test]
    fn test_langfuse_type_tool() {
        let attrs = make_attributes(vec![("langfuse.observation.type", "TOOL")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "execute_tool");
    }

    #[test]
    fn test_langfuse_type_agent() {
        let attrs = make_attributes(vec![("langfuse.observation.type", "AGENT")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "invoke_agent");
    }

    // ---- gen_ai.tool detection ----

    #[test]
    fn test_gen_ai_tool_detection() {
        let attrs = make_attributes(vec![("gen_ai.tool.name", "search_database")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "execute_tool"
        );
    }

    #[test]
    fn test_gen_ai_tool_call_id_detection() {
        let attrs = make_attributes(vec![("gen_ai.tool.call.id", "call_abc")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "execute_tool");
    }

    // ---- model-based fallback ----

    #[test]
    fn test_model_based_fallback() {
        let attrs = make_attributes(vec![("gen_ai.request.model", "gpt-4")]);
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "chat"
        );
    }

    #[test]
    fn test_model_key_fallback_response_model() {
        let attrs = make_attributes(vec![("gen_ai.response.model", "gpt-4")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "chat");
    }

    #[test]
    fn test_model_key_fallback_openinference_llm_model_name() {
        let attrs = make_attributes(vec![("llm.model_name", "llama3")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "chat");
    }

    #[test]
    fn test_model_key_fallback_openinference_llm_response_model() {
        let attrs = make_attributes(vec![("llm.response.model", "llama2")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "chat");
    }

    #[test]
    fn test_model_key_fallback_vercel_model_id_no_scope() {
        let attrs = make_attributes(vec![("ai.model.id", "claude-3")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "chat");
    }

    #[test]
    fn test_model_key_fallback_plain_model() {
        let attrs = make_attributes(vec![("model", "gpt-3.5")]);
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "chat");
    }

    // ---- Vercel AI SDK ----

    #[test]
    fn test_vercel_ai_sdk_with_model() {
        let attrs = make_attributes(vec![("ai.model.id", "gpt-4")]);
        let resource_attrs = HashMap::new();
        let scope = Some(ScopeInfo {
            name: Some("ai"),
            span_name: None,
        });
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, scope.as_ref()),
            "chat"
        );
    }

    #[test]
    fn test_vercel_scope_no_model_returns_span() {
        let attrs = HashMap::new();
        let scope = Some(ScopeInfo {
            name: Some("ai"),
            span_name: None,
        });
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), scope.as_ref());
        assert_eq!(result, "span");
    }

    fn vercel_op(attrs: &HashMap<String, json::Value>, span_name: &str) -> &'static str {
        let scope = ScopeInfo {
            name: Some("ai"),
            span_name: Some(span_name),
        };
        map_to_gen_ai_operation_name(attrs, &HashMap::new(), Some(&scope))
    }

    #[test]
    fn test_vercel_wrapper_spans_are_workflows() {
        let attrs = make_attributes(vec![
            ("ai.model.id", "gpt-4o"),
            ("gen_ai.request.model", "gpt-4o"),
        ]);
        for name in [
            "ai.generateText",
            "ai.streamText",
            "ai.generateObject",
            "ai.streamObject",
            "ai.embed",
            "ai.embedMany",
        ] {
            assert_eq!(vercel_op(&attrs, name), "invoke_workflow", "{name}");
        }
    }

    #[test]
    fn test_vercel_provider_call_spans() {
        let attrs = make_attributes(vec![("ai.model.id", "gpt-4o")]);
        assert_eq!(vercel_op(&attrs, "ai.generateText.doGenerate"), "chat");
        assert_eq!(vercel_op(&attrs, "ai.streamText.doStream"), "chat");
        assert_eq!(vercel_op(&attrs, "ai.streamObject.doStream"), "chat");
        assert_eq!(vercel_op(&attrs, "ai.embed.doEmbed"), "embeddings");
        assert_eq!(vercel_op(&attrs, "ai.embedMany.doEmbed"), "embeddings");
    }

    #[test]
    fn test_vercel_operation_id_attribute_wins_over_span_name() {
        let attrs = make_attributes(vec![
            ("ai.model.id", "gpt-4o"),
            ("ai.operationId", "ai.generateText"),
            ("gen_ai.operation.name", "chat"),
        ]);
        // Custom span name, wrapper operation id, and an explicit gen_ai op name.
        assert_eq!(vercel_op(&attrs, "my-call"), "invoke_workflow");
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None),
            "invoke_workflow"
        );
    }

    #[test]
    fn test_span_name_ignored_outside_ai_scope() {
        let attrs = make_attributes(vec![("gen_ai.request.model", "gpt-4o")]);
        let scope = ScopeInfo {
            name: Some("openai"),
            span_name: Some("ai.generateText"),
        };
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &HashMap::new(), Some(&scope)),
            "chat"
        );
    }

    // ---- default ----

    #[test]
    fn test_default_to_span() {
        let attrs = HashMap::new();
        let resource_attrs = HashMap::new();
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &resource_attrs, None),
            "span"
        );
    }

    // ---- fallthrough ----

    #[test]
    fn test_gen_ai_operation_unknown_falls_through() {
        let mut attrs = make_attributes(vec![("gen_ai.operation.name", "unknown_op")]);
        attrs.insert("gen_ai.tool.name".to_string(), json::json!("my_tool"));
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "execute_tool");
    }

    #[test]
    fn test_llm_request_type_unknown_falls_through() {
        let mut attrs = make_attributes(vec![("llm.request.type", "unknown")]);
        attrs.insert("gen_ai.tool.name".to_string(), json::json!("my_tool"));
        let result = map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None);
        assert_eq!(result, "execute_tool");
    }

    // ---- is_generation_or_embedding ----

    #[test]
    fn test_is_gen_embedding_chat() {
        assert!(is_generation_or_embedding("chat"));
    }

    #[test]
    fn test_is_gen_embedding_text_completion() {
        assert!(is_generation_or_embedding("text_completion"));
    }

    #[test]
    fn test_is_gen_embedding_generate_content() {
        assert!(is_generation_or_embedding("generate_content"));
    }

    #[test]
    fn test_is_gen_embedding_embeddings() {
        assert!(is_generation_or_embedding("embeddings"));
    }

    #[test]
    fn test_is_gen_embedding_not_tool() {
        assert!(!is_generation_or_embedding("execute_tool"));
    }

    // ---- is_llm_trace ----

    #[test]
    fn test_is_llm_trace_openinference_tool_and_agent_spans() {
        // Regression: OpenInference TOOL/AGENT spans carry no model attribute, so
        // without recognising openinference.span.kind they failed the LLM gate and
        // their tool/agent names were never extracted (OpenAI Agents / Google ADK
        // rendered model-only). All three OpenInference span kinds must pass.
        for kind in ["AGENT", "TOOL", "LLM"] {
            let attrs = make_attributes(vec![("openinference.span.kind", kind)]);
            assert!(
                is_llm_trace(&attrs, None, ""),
                "openinference.span.kind={kind} must be an LLM span"
            );
        }
    }

    #[test]
    fn test_is_llm_trace_emitters_known_by_scope_or_span_name() {
        let empty = HashMap::new();
        assert!(is_llm_trace(&empty, Some("ai"), ""));
        assert!(is_llm_trace(&empty, Some(emitter::VOLTAGENT_SCOPE), ""));
        // Claude Code's `span.type` is the bare kind (`tool`), so only the name identifies it.
        let tool = make_attributes(vec![("span.type", "tool")]);
        assert!(is_llm_trace(&tool, None, "claude_code.tool"));
        assert!(!is_llm_trace(&tool, None, "tool"));
    }

    #[test]
    fn test_is_llm_trace_non_llm() {
        // Generic keys (`input`, `prompt`) alone do not make a span an LLM span.
        let attrs = make_attributes(vec![
            ("http.method", "GET"),
            ("input", "x"),
            ("prompt", "y"),
        ]);
        assert!(!is_llm_trace(&attrs, None, "GET /"));
    }

    #[test]
    fn test_is_llm_trace_ignores_stored_forms_of_marker_keys() {
        // `tool.name` is stored as `tool_name`; on a raw span that key is any app's own.
        for key in ["tool_name", "agent_name", "input_value"] {
            let attrs = make_attributes(vec![(key, "x")]);
            assert!(!is_llm_trace(&attrs, None, "GET /"), "{key}");
        }
    }

    #[test]
    fn test_explicit_call_type_spellings_map_to_their_call() {
        for (operation, expected) in [
            ("acompletion", "chat"),
            ("aresponses", "chat"),
            ("anthropic_messages", "chat"),
            ("atext_completion", "text_completion"),
            ("text_completions", "text_completion"),
            ("aembedding", "embeddings"),
            ("agenerate_content", "generate_content"),
        ] {
            let attrs = make_attributes(vec![
                ("gen_ai.operation.name", operation),
                ("llm.request.type", operation),
                ("gen_ai.request.model", "gpt-4o"),
            ]);
            assert_eq!(
                map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None),
                expected,
                "{operation}"
            );
        }
    }

    #[test]
    fn test_explicit_non_call_operation_is_not_a_call_because_of_its_model() {
        let attrs = make_attributes(vec![
            ("gen_ai.operation.name", "plan"),
            ("gen_ai.request.model", "gpt-4o"),
        ]);
        assert_eq!(
            map_to_gen_ai_operation_name(&attrs, &HashMap::new(), None),
            "span"
        );
    }
}
