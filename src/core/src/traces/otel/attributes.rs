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

/// Evaluation attributes kept as legacy O2 keys for backward compatibility
/// with evaluation frameworks (o2-sre-agent, etc.) that emit per-metric
/// `llm.evaluation.*` / `llm.evaluator.*` span attributes.
pub struct O2Attributes;

impl O2Attributes {
    // ===== Evaluation Attributes =====

    /// Aggregate quality score from evaluation
    pub const EVALUATION_QUALITY: &'static str = "llm.evaluation.quality_score";

    /// Relevance evaluation score
    pub const EVALUATION_RELEVANCE: &'static str = "llm.evaluation.relevance";

    /// Completeness evaluation score
    pub const EVALUATION_COMPLETENESS: &'static str = "llm.evaluation.completeness";

    /// Tool effectiveness evaluation score
    pub const EVALUATION_TOOL_EFFECTIVENESS: &'static str = "llm.evaluation.tool_effectiveness";

    /// Groundedness/faithfulness evaluation score
    pub const EVALUATION_GROUNDEDNESS: &'static str = "llm.evaluation.groundedness";

    /// Safety evaluation score
    pub const EVALUATION_SAFETY: &'static str = "llm.evaluation.safety";

    /// Evaluation duration in milliseconds
    pub const EVALUATION_DURATION_MS: &'static str = "llm.evaluation.duration_ms";

    /// Per-evaluator reasoning/commentary
    pub const EVALUATION_COMMENTARY: &'static str = "llm.evaluation.commentary";

    /// Evaluator name
    pub const EVALUATOR_NAME: &'static str = "llm.evaluator.name";

    /// Evaluator version
    pub const EVALUATOR_VERSION: &'static str = "llm.evaluator.version";

    /// Evaluator type: "human", "model", or "deterministic"
    pub const EVALUATOR_TYPE: &'static str = "llm.evaluator.type";
}

/// Standard OpenTelemetry Gen-AI Semantic Conventions
pub struct GenAiAttributes;

impl GenAiAttributes {
    // Gen-AI Operation
    pub const OPERATION_NAME: &'static str = "gen_ai.operation.name";

    // Gen-AI Request
    pub const REQUEST_MODEL: &'static str = "gen_ai.request.model";
    pub const REQUEST_MAX_TOKENS: &'static str = "gen_ai.request.max_tokens";
    pub const REQUEST_TEMPERATURE: &'static str = "gen_ai.request.temperature";

    // Gen-AI Response
    pub const RESPONSE_MODEL: &'static str = "gen_ai.response.model";
    pub const RESPONSE_FINISH_REASONS: &'static str = "gen_ai.response.finish_reasons";
    /// Time to first chunk in a streaming response (seconds, Float64).
    /// Note: spec status is Development at the time of writing; subject to churn.
    pub const RESPONSE_TIME_TO_FIRST_CHUNK: &'static str = "gen_ai.response.time_to_first_chunk";

    // Gen-AI Prompt
    pub const PROMPT_NAME: &'static str = "gen_ai.prompt.name";
    pub const PROMPT_VERSION: &'static str = "gen_ai.prompt.version";
    pub const PROMPT_LABEL: &'static str = "gen_ai.prompt.label";

    // Gen-AI Input/Output
    pub const INPUT_MESSAGES: &'static str = "gen_ai.input.messages";
    pub const OUTPUT_MESSAGES: &'static str = "gen_ai.output.messages";

    // Gen-AI Tool
    pub const TOOL_NAME: &'static str = "gen_ai.tool.name";
    pub const TOOL_CALL_ID: &'static str = "gen_ai.tool.call.id";
    pub const TOOL_CALL_ARGUMENTS: &'static str = "gen_ai.tool.call.arguments";
    pub const TOOL_CALL_RESULT: &'static str = "gen_ai.tool.call.result";

    // Gen-AI Usage
    pub const USAGE_INPUT_TOKENS: &'static str = "gen_ai.usage.input_tokens";
    pub const USAGE_OUTPUT_TOKENS: &'static str = "gen_ai.usage.output_tokens";
    pub const USAGE_TOTAL_TOKENS: &'static str = "gen_ai.usage.total_tokens";
    pub const USAGE_PROMPT_TOKENS: &'static str = "gen_ai.usage.prompt_tokens";
    pub const USAGE_COMPLETION_TOKENS: &'static str = "gen_ai.usage.completion_tokens";
    pub const USAGE_CACHE_READ_INPUT_TOKENS: &'static str = "gen_ai.usage.cache_read.input_tokens";
    pub const USAGE_CACHE_CREATION_INPUT_TOKENS: &'static str =
        "gen_ai.usage.cache_creation.input_tokens";
    /// Current spec name for cache writes; `cache_creation` above is its older spelling.
    pub const USAGE_CACHE_WRITE_INPUT_TOKENS: &'static str =
        "gen_ai.usage.cache_write.input_tokens";
    pub const USAGE_CACHE_READ_TOKENS: &'static str = "gen_ai.usage.cache_read_tokens";
    pub const USAGE_CACHE_WRITE_TOKENS: &'static str = "gen_ai.usage.cache_write_tokens";
    pub const USAGE_CACHED_TOKENS: &'static str = "gen_ai.usage.cached_tokens";
    pub const USAGE_PROMPT_CACHE_HIT_TOKENS: &'static str = "gen_ai.usage.prompt_cache_hit_tokens";
    pub const USAGE_PROMPT_CACHE_MISS_TOKENS: &'static str =
        "gen_ai.usage.prompt_cache_miss_tokens";
    pub const USAGE_COST: &'static str = "gen_ai.usage.cost";

    // Gen-AI Conversation
    pub const CONVERSATION_ID: &'static str = "gen_ai.conversation.id";

    // Gen-AI System
    pub const SYSTEM: &'static str = "gen_ai.system";

    // Gen-AI System Instructions (separate from input.messages)
    pub const SYSTEM_INSTRUCTIONS: &'static str = "gen_ai.system_instructions";

    // Gen-AI Provider
    pub const PROVIDER_NAME: &'static str = "gen_ai.provider.name";

    // Gen-AI Agent
    pub const AGENT_NAME: &'static str = "gen_ai.agent.name";
    pub const AGENT_ID: &'static str = "gen_ai.agent.id";
    pub const AGENT_DESCRIPTION: &'static str = "gen_ai.agent.description";
    pub const AGENT_VERSION: &'static str = "gen_ai.agent.version";
}

/// OpenObserve extensions in the `gen_ai.*` namespace.
/// These attributes are NOT defined by the OTEL Gen-AI spec; OpenObserve emits
/// them so per-direction cost is queryable as first-class columns. They follow
/// the project rule of using the `gen_ai_` prefix for all LLM-stream columns,
/// spec-defined or not.
pub struct GenAiExtensions;

impl GenAiExtensions {
    /// Input-side cost (Float64). OO extension — spec only defines a single total
    /// `gen_ai.usage.cost`.
    pub const USAGE_COST_INPUT: &'static str = "gen_ai.usage.cost.input";
    /// Output-side cost (Float64). OO extension — spec only defines a single total
    /// `gen_ai.usage.cost`.
    pub const USAGE_COST_OUTPUT: &'static str = "gen_ai.usage.cost.output";
    /// Cache-read input cost (Float64). OO extension — spec does not define cost breakdowns.
    pub const USAGE_COST_CACHE_READ_INPUT: &'static str = "gen_ai.usage.cost.cache_read.input";
    /// Cache-creation input cost (Float64). OO extension — spec does not define cost breakdowns.
    pub const USAGE_COST_CACHE_CREATION_INPUT: &'static str =
        "gen_ai.usage.cost.cache_creation.input";
    /// Estimated cost if the same input had no cache hits (Float64). OO extension.
    pub const USAGE_COST_ESTIMATED_WITHOUT_CACHE: &'static str =
        "gen_ai.usage.cost.estimated_without_cache";
    /// Gross savings from cache-read tokens only (Float64). OO extension.
    pub const USAGE_COST_CACHE_READ_SAVINGS: &'static str = "gen_ai.usage.cost.cache_read_savings";
    /// Net cost impact after cache reads and writes (Float64). OO extension.
    pub const USAGE_COST_NET_CACHE_IMPACT: &'static str = "gen_ai.usage.cost.net_cache_impact";
    /// How ingest priced the span (`unpriced` / `approximate`); unset for exact prices and
    /// client-reported costs. Flattens to `config::meta::model_pricing::COST_STATUS_COLUMN`.
    pub const USAGE_COST_STATUS: &'static str = "gen_ai.usage.cost_status";
}

pub struct LLMAttributes;

impl LLMAttributes {
    pub const REQUEST_TYPE: &'static str = "llm.request.type";
    pub const USAGE_TOTAL_TOKENS: &'static str = "llm.usage.total_tokens";
}

/// Standard OpenTelemetry Attributes
pub struct OtelAttributes;

impl OtelAttributes {
    // User and Session
    pub const USER_ID: &'static str = "user.id";
    pub const SESSION_ID: &'static str = "session.id";
}

/// Vercel AI SDK Attributes
pub struct VercelAiSdkAttributes;

impl VercelAiSdkAttributes {
    // AI Model
    pub const MODEL_ID: &'static str = "ai.model.id";
    pub const MODEL_PROVIDER: &'static str = "ai.model.provider";

    // AI Prompt
    pub const PROMPT_MESSAGES: &'static str = "ai.prompt.messages";
    pub const PROMPT: &'static str = "ai.prompt";
    pub const PROMPT_TOOL_CHOICE: &'static str = "ai.prompt.toolChoice";

    // AI Tool Call
    pub const TOOL_CALL_ARGS: &'static str = "ai.toolCall.args";
    pub const TOOL_CALL_RESULT: &'static str = "ai.toolCall.result";

    // AI Response
    pub const RESPONSE_TEXT: &'static str = "ai.response.text";
    pub const RESPONSE_OBJECT: &'static str = "ai.response.object";
    pub const RESPONSE_TOOL_CALLS: &'static str = "ai.response.toolCalls";

    // AI Result (legacy)
    pub const RESULT_TEXT: &'static str = "ai.result.text";
    pub const RESULT_OBJECT: &'static str = "ai.result.object";
    pub const RESULT_TOOL_CALLS: &'static str = "ai.result.toolCalls";

    // AI Settings
    pub const SETTINGS_MAX_STEPS: &'static str = "ai.settings.maxSteps";
    pub const SETTINGS_MAX_RETRIES: &'static str = "ai.settings.maxRetries";
    pub const SETTINGS_MODE: &'static str = "ai.settings.mode";

    // AI Usage
    /// Embedding token count (`ai.embed` / `ai.embedMany`)
    pub const USAGE_TOKENS: &'static str = "ai.usage.tokens";
    /// ai@4 names
    pub const USAGE_PROMPT_TOKENS: &'static str = "ai.usage.promptTokens";
    pub const USAGE_COMPLETION_TOKENS: &'static str = "ai.usage.completionTokens";
    /// ai@5+ names; `inputTokens` is the provider's input count (ai@6+: total incl. cache)
    pub const USAGE_INPUT_TOKENS: &'static str = "ai.usage.inputTokens";
    pub const USAGE_OUTPUT_TOKENS: &'static str = "ai.usage.outputTokens";
    pub const USAGE_TOTAL_TOKENS: &'static str = "ai.usage.totalTokens";
    /// ai@5 cache-read count (subset of, or added to, `inputTokens` depending on provider)
    pub const USAGE_CACHED_INPUT_TOKENS: &'static str = "ai.usage.cachedInputTokens";
    /// ai@6+ breakdown of `inputTokens` (which includes both)
    pub const USAGE_INPUT_CACHE_READ_TOKENS: &'static str =
        "ai.usage.inputTokenDetails.cacheReadTokens";
    pub const USAGE_INPUT_CACHE_WRITE_TOKENS: &'static str =
        "ai.usage.inputTokenDetails.cacheWriteTokens";

    // AI Operation (`ai.generateText`, `ai.generateText.doGenerate`, …)
    pub const OPERATION_ID: &'static str = "ai.operationId";
    // AI Response model (provider call spans)
    pub const RESPONSE_MODEL: &'static str = "ai.response.model";

    // AI Telemetry Metadata
    pub const TELEMETRY_METADATA_USER_ID: &'static str = "ai.telemetry.metadata.userId";
    pub const TELEMETRY_METADATA_SESSION_ID: &'static str = "ai.telemetry.metadata.sessionId";
}

/// OpenInference Attributes
pub struct OpenInferenceAttributes;

impl OpenInferenceAttributes {
    pub const SPAN_KIND: &'static str = "openinference.span.kind";
    pub const LLM_MODEL_NAME: &'static str = "llm.model_name";
    pub const LLM_RESPONSE_MODEL: &'static str = "llm.response.model";
    pub const LLM_TOKEN_COUNT_PROMPT: &'static str = "llm.token_count.prompt";
    pub const LLM_TOKEN_COUNT_COMPLETION: &'static str = "llm.token_count.completion";
    /// Cache-read / cache-write prompt tokens; included in `llm.token_count.prompt`
    pub const LLM_TOKEN_COUNT_PROMPT_CACHE_READ: &'static str =
        "llm.token_count.prompt_details.cache_read";
    pub const LLM_TOKEN_COUNT_PROMPT_CACHE_WRITE: &'static str =
        "llm.token_count.prompt_details.cache_write";
    pub const LLM_INVOCATION_PARAMETERS: &'static str = "llm.invocation_parameters";
    // Tool name on a TOOL-kind span (Arize/Phoenix, OpenAI Agents, Google ADK).
    pub const TOOL_NAME: &'static str = "tool.name";
    pub const TOOL_CALL_FUNCTION_NAME: &'static str = "tool_call.function.name";
    // Agent name (OpenInference AGENT span).
    pub const AGENT_NAME: &'static str = "agent.name";
    // Graph-framework node identity (LangGraph via OpenInference).
    pub const GRAPH_NODE_ID: &'static str = "graph.node.id";
}

/// Langfuse Attributes
/// Note: LangFuse uses dots in attribute names (e.g., "langfuse.observation.input")
/// but OpenObserve may convert dots to underscores during ingestion.
/// We support both formats for compatibility.
pub struct LangfuseAttributes;

impl LangfuseAttributes {
    // Observation Type
    pub const TYPE: &'static str = "langfuse.observation.type";

    // Input/Output
    pub const INPUT: &'static str = "langfuse.observation.input";
    pub const OUTPUT: &'static str = "langfuse.observation.output";

    // Model
    pub const MODEL: &'static str = "langfuse.observation.model.name";

    // Model Parameters
    pub const MODEL_PARAMETERS: &'static str = "langfuse.observation.model.parameters";

    // Usage Details
    pub const USAGE_DETAILS: &'static str = "langfuse.observation.usage_details";

    // Cost Details
    pub const COST_DETAILS: &'static str = "langfuse.observation.cost_details";

    // Prompt Name
    pub const PROMPT_NAME: &'static str = "langfuse.observation.prompt.name";
    pub const PROMPT_VERSION: &'static str = "langfuse.observation.prompt.version";
    pub const PROMPT_LABEL: &'static str = "langfuse.observation.prompt.label";

    // Metadata (contains tool info and other metadata)
    pub const METADATA: &'static str = "langfuse.observation.metadata";

    // Custom tool metadata attributes (not in official spec but seen in user data)
    pub const METADATA_TOOL_NAME: &'static str = "langfuse.observation.metadata.tool.name";
    pub const METADATA_TOOL_ID: &'static str = "langfuse.observation.metadata.tool.id";

    // Session ID metadata attributes
    pub const METADATA_LANGFUSE_SESSION_ID: &'static str =
        "langfuse.observation.metadata.langfuse_session_id";
    pub const METADATA_SESSION_ID: &'static str = "langfuse.observation.metadata.session_id";

    // Source metadata attribute
    pub const METADATA_SOURCE: &'static str = "langfuse.observation.metadata.source";

    // Provider metadata attribute
    pub const METADATA_LS_PROVIDER: &'static str = "langfuse.observation.metadata.ls_provider";

    // Completion start time (ISO 8601 format)
    // Note: Uses underscore format since dots are converted to underscores during ingestion
    pub const COMPLETION_START_TIME: &'static str = "langfuse.observation.completion_start_time";
}

/// Other Framework Attributes
pub struct FrameworkAttributes;

impl FrameworkAttributes {
    // Google Vertex AI Agent
    pub const GCP_VERTEX_AGENT_NAME: &'static str = "gcp.vertex.agent.name";
    pub const GCP_VERTEX_AGENT_LLM_REQUEST: &'static str = "gcp.vertex.agent.llm_request";
    pub const GCP_VERTEX_AGENT_LLM_RESPONSE: &'static str = "gcp.vertex.agent.llm_response";
    pub const GCP_VERTEX_AGENT_TOOL_CALL_ARGS: &'static str = "gcp.vertex.agent.tool_call_args";
    pub const GCP_VERTEX_AGENT_TOOL_RESPONSE: &'static str = "gcp.vertex.agent.tool_response";

    // CrewAI (traceloop-based)
    pub const CREWAI_TASK_AGENT: &'static str = "crewai.task.agent";
    pub const CREWAI_TASK_TOOLS: &'static str = "crewai.task.tools";

    // LangChain / LangGraph
    pub const LANGCHAIN_TOOL_NAME: &'static str = "langchain.tool.name";

    // Logfire
    pub const LOGFIRE_PROMPT: &'static str = "prompt";
    pub const LOGFIRE_ALL_MESSAGES_EVENTS: &'static str = "all_messages_events";
    pub const LOGFIRE_EVENTS: &'static str = "events";

    // LiveKit
    pub const LIVEKIT_INPUT_TEXT: &'static str = "lk.input_text";
    pub const LIVEKIT_FUNCTION_TOOL_OUTPUT: &'static str = "lk.function_tool.output";
    pub const LIVEKIT_RESPONSE_TEXT: &'static str = "lk.response.text";

    // MLFlow
    pub const MLFLOW_SPAN_INPUTS: &'static str = "mlflow.spanInputs";
    pub const MLFLOW_SPAN_OUTPUTS: &'static str = "mlflow.spanOutputs";

    // TraceLoop
    pub const TRACELOOP_ENTITY_INPUT: &'static str = "traceloop.entity.input";
    pub const TRACELOOP_ENTITY_OUTPUT: &'static str = "traceloop.entity.output";
    pub const TRACELOOP_SPAN_KIND: &'static str = "traceloop.span.kind";
    /// OpenLLMetry association properties, where LangChain puts `RunnableConfig.metadata` ids.
    pub const TRACELOOP_ASSOCIATION_SESSION_ID: &'static str =
        "traceloop.association.properties.session_id";
    pub const TRACELOOP_ASSOCIATION_USER_ID: &'static str =
        "traceloop.association.properties.user_id";

    // SmolAgents
    pub const INPUT_VALUE: &'static str = "input.value";
    pub const OUTPUT_VALUE: &'static str = "output.value";

    // Pydantic and Pipecat
    pub const INPUT: &'static str = "input";
    pub const OUTPUT: &'static str = "output";

    // Pydantic-AI
    pub const TOOL_ARGUMENTS: &'static str = "tool_arguments";
    pub const TOOL_RESPONSE: &'static str = "tool_response";
    pub const MODEL_CONFIG: &'static str = "model_config";
}

/// Gen-AI Event Names
pub struct GenAiEventNames;

impl GenAiEventNames {
    pub const SYSTEM_MESSAGE: &'static str = "gen_ai.system.message";
    pub const USER_MESSAGE: &'static str = "gen_ai.user.message";
    pub const ASSISTANT_MESSAGE: &'static str = "gen_ai.assistant.message";
    pub const TOOL_MESSAGE: &'static str = "gen_ai.tool.message";
    pub const CHOICE: &'static str = "gen_ai.choice";
    pub const CONTENT_PROMPT: &'static str = "gen_ai.content.prompt";
    pub const CONTENT_COMPLETION: &'static str = "gen_ai.content.completion";
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_llm_otel_compliant_attributes() {
        // Evaluation attributes
        assert_eq!(
            O2Attributes::EVALUATION_QUALITY,
            "llm.evaluation.quality_score"
        );
        assert_eq!(
            O2Attributes::EVALUATION_RELEVANCE,
            "llm.evaluation.relevance"
        );
        assert_eq!(
            O2Attributes::EVALUATION_COMPLETENESS,
            "llm.evaluation.completeness"
        );
        assert_eq!(
            O2Attributes::EVALUATION_TOOL_EFFECTIVENESS,
            "llm.evaluation.tool_effectiveness"
        );
        assert_eq!(
            O2Attributes::EVALUATION_GROUNDEDNESS,
            "llm.evaluation.groundedness"
        );
        assert_eq!(O2Attributes::EVALUATION_SAFETY, "llm.evaluation.safety");
        assert_eq!(
            O2Attributes::EVALUATION_DURATION_MS,
            "llm.evaluation.duration_ms"
        );
        assert_eq!(
            O2Attributes::EVALUATION_COMMENTARY,
            "llm.evaluation.commentary"
        );
        assert_eq!(O2Attributes::EVALUATOR_NAME, "llm.evaluator.name");
        assert_eq!(O2Attributes::EVALUATOR_VERSION, "llm.evaluator.version");
        assert_eq!(O2Attributes::EVALUATOR_TYPE, "llm.evaluator.type");
    }

    #[test]
    fn test_gen_ai_attributes_constants() {
        assert_eq!(GenAiAttributes::OPERATION_NAME, "gen_ai.operation.name");
        assert_eq!(GenAiAttributes::REQUEST_MODEL, "gen_ai.request.model");
        assert_eq!(GenAiAttributes::RESPONSE_MODEL, "gen_ai.response.model");
        assert_eq!(
            GenAiAttributes::USAGE_INPUT_TOKENS,
            "gen_ai.usage.input_tokens"
        );
        assert_eq!(
            GenAiAttributes::USAGE_OUTPUT_TOKENS,
            "gen_ai.usage.output_tokens"
        );
        assert_eq!(
            GenAiAttributes::USAGE_TOTAL_TOKENS,
            "gen_ai.usage.total_tokens"
        );
        assert_eq!(GenAiAttributes::SYSTEM, "gen_ai.system");
        assert_eq!(GenAiAttributes::CONVERSATION_ID, "gen_ai.conversation.id");
    }

    #[test]
    fn test_langfuse_attributes_constants() {
        assert_eq!(LangfuseAttributes::TYPE, "langfuse.observation.type");
        assert_eq!(LangfuseAttributes::INPUT, "langfuse.observation.input");
        assert_eq!(LangfuseAttributes::OUTPUT, "langfuse.observation.output");
        assert_eq!(LangfuseAttributes::MODEL, "langfuse.observation.model.name");
        assert_eq!(
            LangfuseAttributes::USAGE_DETAILS,
            "langfuse.observation.usage_details"
        );
        assert_eq!(
            LangfuseAttributes::COST_DETAILS,
            "langfuse.observation.cost_details"
        );
        assert_eq!(
            LangfuseAttributes::PROMPT_NAME,
            "langfuse.observation.prompt.name"
        );
        assert_eq!(
            LangfuseAttributes::PROMPT_VERSION,
            "langfuse.observation.prompt.version"
        );
        assert_eq!(
            LangfuseAttributes::PROMPT_LABEL,
            "langfuse.observation.prompt.label"
        );
    }

    #[test]
    fn test_vercel_ai_sdk_attributes_constants() {
        assert_eq!(VercelAiSdkAttributes::MODEL_ID, "ai.model.id");
        assert_eq!(VercelAiSdkAttributes::MODEL_PROVIDER, "ai.model.provider");
        assert_eq!(VercelAiSdkAttributes::RESPONSE_TEXT, "ai.response.text");
        assert_eq!(VercelAiSdkAttributes::USAGE_TOKENS, "ai.usage.tokens");
        assert_eq!(
            VercelAiSdkAttributes::TELEMETRY_METADATA_USER_ID,
            "ai.telemetry.metadata.userId"
        );
    }

    #[test]
    fn test_open_inference_attributes_constants() {
        assert_eq!(
            OpenInferenceAttributes::SPAN_KIND,
            "openinference.span.kind"
        );
        assert_eq!(OpenInferenceAttributes::LLM_MODEL_NAME, "llm.model_name");
        assert_eq!(
            OpenInferenceAttributes::LLM_TOKEN_COUNT_PROMPT,
            "llm.token_count.prompt"
        );
        assert_eq!(
            OpenInferenceAttributes::LLM_TOKEN_COUNT_COMPLETION,
            "llm.token_count.completion"
        );
    }

    #[test]
    fn test_framework_attributes_constants() {
        assert_eq!(FrameworkAttributes::LOGFIRE_PROMPT, "prompt");
        assert_eq!(FrameworkAttributes::INPUT_VALUE, "input.value");
        assert_eq!(FrameworkAttributes::OUTPUT_VALUE, "output.value");
        assert_eq!(FrameworkAttributes::INPUT, "input");
        assert_eq!(FrameworkAttributes::OUTPUT, "output");
        assert_eq!(FrameworkAttributes::TOOL_ARGUMENTS, "tool_arguments");
        assert_eq!(FrameworkAttributes::TOOL_RESPONSE, "tool_response");
    }

    #[test]
    fn test_gen_ai_event_names_constants() {
        assert_eq!(GenAiEventNames::SYSTEM_MESSAGE, "gen_ai.system.message");
        assert_eq!(GenAiEventNames::USER_MESSAGE, "gen_ai.user.message");
        assert_eq!(
            GenAiEventNames::ASSISTANT_MESSAGE,
            "gen_ai.assistant.message"
        );
        assert_eq!(GenAiEventNames::TOOL_MESSAGE, "gen_ai.tool.message");
        assert_eq!(GenAiEventNames::CHOICE, "gen_ai.choice");
        assert_eq!(GenAiEventNames::CONTENT_PROMPT, "gen_ai.content.prompt");
        assert_eq!(
            GenAiEventNames::CONTENT_COMPLETION,
            "gen_ai.content.completion"
        );
    }

    #[test]
    fn test_llm_attributes_constants() {
        assert_eq!(LLMAttributes::REQUEST_TYPE, "llm.request.type");
        assert_eq!(LLMAttributes::USAGE_TOTAL_TOKENS, "llm.usage.total_tokens");
    }

    #[test]
    fn test_otel_attributes_constants() {
        assert_eq!(OtelAttributes::USER_ID, "user.id");
        assert_eq!(OtelAttributes::SESSION_ID, "session.id");
    }
}
