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

//! The one place that knows how each SDK reports LLM usage: it detects a span's emitter, and
//! that emitter's [`Profile`] names its usage, cost and agent keys, cache convention and role.

use std::collections::HashMap;

use config::{meta::traces::GenAiSpanRole, utils::json};

use super::extractors::usage::{
    CostField, CostKey, RawUsage, Usage, UsageField::*, UsageKey, read_cost, read_langfuse_cost,
    read_langfuse_usage, read_vercel_provider_metadata,
};

/// Instrumentation scope of VoltAgent's tracer (`@voltagent/core`).
pub const VOLTAGENT_SCOPE: &str = "@voltagent/core";

const ANTHROPIC: &[&str] = &["anthropic", "claude"];

/// OTel GenAI semconv keys, including the renamed and deprecated spellings emitters still send.
const SEMCONV_USAGE: &[UsageKey] = &[
    UsageKey("gen_ai.usage.input_tokens", Input),
    UsageKey("gen_ai.usage.prompt_tokens", Input),
    UsageKey("gen_ai.usage.output_tokens", Output),
    UsageKey("gen_ai.usage.completion_tokens", Output),
    UsageKey("gen_ai.usage.total_tokens", Total),
    UsageKey("llm.usage.total_tokens", Total),
    UsageKey("gen_ai.usage.cache_read.input_tokens", CacheRead),
    // OpenLLMetry <= 0.53.3 and Strands' legacy twin.
    UsageKey("gen_ai.usage.cache_read_input_tokens", CacheRead),
    UsageKey(
        "gen_ai.usage.prompt_tokens_details.cached_tokens",
        CacheRead,
    ),
    UsageKey("prompt_tokens_details.cached_tokens", CacheRead),
    // Semconv renamed `cache_creation` to `cache_write`.
    UsageKey("gen_ai.usage.cache_write.input_tokens", CacheWrite),
    UsageKey("gen_ai.usage.cache_creation.input_tokens", CacheWrite),
    UsageKey("gen_ai.usage.cache_creation_input_tokens", CacheWrite),
    UsageKey("gen_ai.usage.cache_write_input_tokens", CacheWrite),
    UsageKey("gen_ai.usage.reasoning.output_tokens", Reasoning),
    UsageKey("gen_ai.usage.reasoning_tokens", Reasoning),
    // Provider-native dialect (DeepSeek hit/miss, pre-semconv `cached_tokens`): cache outside
    // input.
    UsageKey("gen_ai.usage.prompt_cache_miss_tokens", UncachedInput),
    UsageKey("prompt_cache_miss_tokens", UncachedInput),
    UsageKey("gen_ai.usage.prompt_cache_hit_tokens", CacheReadAdded),
    UsageKey("prompt_cache_hit_tokens", CacheReadAdded),
    UsageKey("gen_ai.usage.cached_tokens", CacheReadAdded),
    UsageKey("gen_ai.usage.cache_read_tokens", CacheReadAdded),
    UsageKey("cached_tokens", CacheReadAdded),
    UsageKey("cache_read_input_tokens", CacheReadAdded),
    UsageKey("gen_ai.usage.cache_write_tokens", CacheWriteAdded),
    UsageKey("cache_creation_input_tokens", CacheWriteAdded),
];

const OPENINFERENCE_USAGE: &[UsageKey] = &[
    UsageKey("llm.token_count.prompt", Input),
    UsageKey("llm.token_count.completion", Output),
    UsageKey("llm.token_count.total", Total),
    UsageKey("llm.token_count.prompt_details.cache_read", CacheRead),
    UsageKey("llm.token_count.prompt_details.cache_write", CacheWrite),
    UsageKey("llm.token_count.completion_details.reasoning", Reasoning),
];

/// Legacy `ai.*` keys: ai@4 `promptTokens`, ai@5+ `inputTokens`, v7 Legacy `inputTokenDetails`;
/// ai@6 `doGenerate` still writes `promptTokens`. `ai.usage.tokens` is an embedding's input.
const VERCEL_USAGE: &[UsageKey] = &[
    UsageKey("ai.usage.inputTokens", Input),
    UsageKey("ai.usage.promptTokens", Input),
    UsageKey("ai.usage.tokens", Input),
    UsageKey("ai.usage.inputTokenDetails.noCacheTokens", UncachedInput),
    UsageKey("ai.usage.outputTokens", Output),
    UsageKey("ai.usage.completionTokens", Output),
    UsageKey("ai.usage.totalTokens", Total),
    UsageKey("ai.usage.inputTokenDetails.cacheReadTokens", CacheRead),
    UsageKey("ai.usage.cachedInputTokens", CacheRead),
    UsageKey("ai.usage.inputTokenDetails.cacheWriteTokens", CacheWrite),
    UsageKey("ai.usage.outputTokenDetails.reasoningTokens", Reasoning),
    UsageKey("ai.usage.reasoningTokens", Reasoning),
];

/// VoltAgent LLM span. The agent root's `usage.*` run totals are deliberately not read.
const VOLTAGENT_USAGE: &[UsageKey] = &[
    UsageKey("llm.usage.prompt_tokens", Input),
    UsageKey("llm.usage.completion_tokens", Output),
    UsageKey("llm.usage.total_tokens", Total),
    UsageKey("llm.usage.cached_tokens", CacheRead),
    UsageKey("llm.usage.reasoning_tokens", Reasoning),
];

/// Claude Code `claude_code.llm_request`: bare Anthropic counts.
const CLAUDE_CODE_USAGE: &[UsageKey] = &[
    UsageKey("input_tokens", Input),
    UsageKey("output_tokens", Output),
    UsageKey("cache_read_tokens", CacheRead),
    UsageKey("cache_creation_tokens", CacheWrite),
];

/// Our own convention; read for every emitter, before the profile's keys.
const COMMON_COST: &[CostKey] = &[CostKey("gen_ai.usage.cost", CostField::Total)];

/// LiteLLM proxy `otel` callback (`gen_ai.cost.*`) and Quarkus LangChain4j.
const SEMCONV_COST: &[CostKey] = &[
    CostKey("gen_ai.cost.total_cost", CostField::Total),
    CostKey("gen_ai.cost.input_cost", CostField::Input),
    CostKey("gen_ai.cost.output_cost", CostField::Output),
    CostKey("gen_ai.cost.cache_read_cost", CostField::CacheRead),
    CostKey("gen_ai.cost.cache_creation_cost", CostField::CacheWrite),
    CostKey("gen_ai.client.estimated_cost", CostField::Total),
];

/// LiteLLM and agno through OpenInference.
const OPENINFERENCE_COST: &[CostKey] = &[
    CostKey("llm.cost.total", CostField::Total),
    CostKey("llm.cost.prompt_details.input", CostField::Input),
    CostKey("llm.cost.completion", CostField::Output),
    CostKey("llm.cost.prompt_details.cache_read", CostField::CacheRead),
    CostKey("llm.cost.prompt_details.cache_write", CostField::CacheWrite),
];

/// `genai-prices` cost from pydantic-ai and Logfire.
const OPERATION_COST: &[CostKey] = &[CostKey("operation.cost", CostField::Total)];

/// OpenRouter's billed cost, which VoltAgent copies from provider metadata.
const VOLTAGENT_COST: &[CostKey] = &[CostKey("usage.cost", CostField::Total)];

/// OpenInference instrumentors that pass the provider's raw counts through.
const OPENINFERENCE_RAW_COUNTS: &[RawCountPath] = &[
    RawCountPath {
        scope: "openinference.instrumentation.agno",
        span_name: "",
        provider_or_model: ANTHROPIC,
    },
    RawCountPath {
        scope: "openinference.instrumentation.crewai",
        span_name: "",
        provider_or_model: ANTHROPIC,
    },
    RawCountPath {
        scope: "openinference.instrumentation.haystack",
        span_name: "",
        provider_or_model: ANTHROPIC,
    },
    RawCountPath {
        scope: "@arizeai/openinference-instrumentation-bedrock",
        span_name: "bedrock.invoke_model",
        provider_or_model: ANTHROPIC,
    },
    RawCountPath {
        scope: "openinference.instrumentation.bedrock",
        span_name: "bedrock.invoke_model",
        provider_or_model: &["nova"],
    },
];

/// AI SDK v4/v5 pass Anthropic's and Bedrock's raw input through; v6+ adds the cache. The
/// provider metadata's uncached count usually settles which one a span is.
const AI_SDK_V5_RAW_COUNTS: &[RawCountPath] = &[RawCountPath {
    scope: "",
    span_name: "",
    provider_or_model: &["anthropic", "bedrock"],
}];

const PIPECAT_RAW_COUNTS: &[RawCountPath] = &[RawCountPath {
    scope: "",
    span_name: "",
    provider_or_model: ANTHROPIC,
}];

static SEMCONV: Profile = Profile {
    emitter: Emitter::Semconv,
    usage: &[SEMCONV_USAGE],
    input_cache: InputCache::Included,
    cost: SEMCONV_COST,
    model_keys: &[],
    provider_keys: &[],
    session_keys: &[],
    tool_name_keys: &[],
};

static PIPECAT: Profile = Profile {
    emitter: Emitter::Pipecat,
    usage: &[SEMCONV_USAGE],
    input_cache: InputCache::ExcludedOn(PIPECAT_RAW_COUNTS),
    cost: &[],
    model_keys: &[],
    provider_keys: &[],
    session_keys: &[],
    tool_name_keys: &[],
};

static OPENLLMETRY: Profile = Profile {
    emitter: Emitter::OpenLlmetry,
    usage: &[SEMCONV_USAGE],
    input_cache: InputCache::Included,
    // LiteLLM's otel callback also writes `llm.request.type`, so its `gen_ai.cost.*` lands here.
    cost: SEMCONV_COST,
    model_keys: &[],
    provider_keys: &[],
    session_keys: &[],
    tool_name_keys: &[],
};

static OPENINFERENCE: Profile = Profile {
    emitter: Emitter::OpenInference,
    // Google ADK writes semconv keys onto the OpenInference span; only they carry its cache.
    usage: &[OPENINFERENCE_USAGE, SEMCONV_USAGE],
    input_cache: InputCache::ExcludedOn(OPENINFERENCE_RAW_COUNTS),
    cost: OPENINFERENCE_COST,
    model_keys: &[],
    provider_keys: &["llm.provider", "llm.system"],
    session_keys: &[],
    tool_name_keys: &[],
};

static VERCEL_AI: Profile = Profile {
    emitter: Emitter::VercelAi,
    usage: &[VERCEL_USAGE, SEMCONV_USAGE],
    input_cache: InputCache::ExcludedOn(AI_SDK_V5_RAW_COUNTS),
    cost: &[],
    model_keys: &[],
    provider_keys: &[],
    session_keys: &[],
    tool_name_keys: &[],
};

static VOLTAGENT: Profile = Profile {
    emitter: Emitter::VoltAgent,
    usage: &[VOLTAGENT_USAGE],
    input_cache: InputCache::ExcludedOn(AI_SDK_V5_RAW_COUNTS),
    cost: VOLTAGENT_COST,
    model_keys: &["llm.model", "llm.model_id"],
    provider_keys: &["llm.provider"],
    session_keys: &["conversation.id"],
    tool_name_keys: &[],
};

static LANGFUSE: Profile = Profile {
    emitter: Emitter::Langfuse,
    // `usage_details` is parsed separately; its key set decides the cache convention.
    usage: &[SEMCONV_USAGE],
    input_cache: InputCache::Included,
    cost: &[],
    model_keys: &[],
    provider_keys: &[],
    session_keys: &[],
    tool_name_keys: &[],
};

static CLAUDE_CODE: Profile = Profile {
    emitter: Emitter::ClaudeCode,
    usage: &[CLAUDE_CODE_USAGE],
    input_cache: InputCache::Excluded,
    cost: &[],
    model_keys: &[],
    provider_keys: &[],
    session_keys: &[],
    tool_name_keys: &["tool_name"],
};

static PYDANTIC_AI: Profile = Profile {
    emitter: Emitter::PydanticAi,
    usage: &[SEMCONV_USAGE],
    input_cache: InputCache::Included,
    cost: OPERATION_COST,
    model_keys: &[],
    provider_keys: &[],
    session_keys: &[],
    tool_name_keys: &[],
};

static LOGFIRE: Profile = Profile {
    emitter: Emitter::Logfire,
    usage: &[SEMCONV_USAGE],
    input_cache: InputCache::Included,
    cost: OPERATION_COST,
    model_keys: &[],
    provider_keys: &[],
    session_keys: &[],
    tool_name_keys: &[],
};

/// llama-index methods that wrap the inner `chat`/`complete` call, which alone carries the data.
const LLAMA_INDEX_WRAPPER_METHODS: &[&str] = &[
    "predict",
    "apredict",
    "stream",
    "astream",
    "structured_predict",
    "astructured_predict",
    "predict_and_call",
    "apredict_and_call",
];

/// Operations whose spans roll up their descendants' usage.
const AGGREGATE_OPERATIONS: &[&str] = &["invoke_agent", "invoke_workflow", "chain", "task"];

/// Vercel legacy roots: `generateText` and friends carry the last step's (or the summed) usage.
const VERCEL_ROOT_OPERATION_IDS: &[&str] = &[
    "ai.generateText",
    "ai.streamText",
    "ai.generateObject",
    "ai.streamObject",
    "ai.embed",
    "ai.embedMany",
];

/// Keys naming the provider or the model, in any emitter's spelling.
const PROVIDER_OR_MODEL_KEYS: &[&str] = &[
    "gen_ai.provider.name",
    "gen_ai.system",
    "llm.provider",
    "llm.system",
    "ai.model.provider",
    "gen_ai.request.model",
    "gen_ai.response.model",
    "llm.model_name",
    "ai.model.id",
    "model",
];

/// The span fields detection and profiles read.
#[derive(Clone, Copy)]
pub struct SpanView<'a> {
    pub attributes: &'a HashMap<String, json::Value>,
    pub scope: &'a str,
    pub name: &'a str,
}

impl SpanView<'_> {
    fn str(&self, key: &str) -> Option<&str> {
        self.attributes.get(key).and_then(|v| v.as_str())
    }

    fn has(&self, key: &str) -> bool {
        self.attributes.contains_key(key)
    }

    fn has_prefix(&self, prefix: &str) -> bool {
        self.attributes.keys().any(|k| k.starts_with(prefix))
    }
}

/// Who produced a span.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Emitter {
    ClaudeCode,
    VercelAi,
    Langfuse,
    OpenInference,
    OpenLlmetry,
    VoltAgent,
    Logfire,
    PydanticAi,
    Pipecat,
    /// Plain OTel GenAI semconv, and every emitter not listed above.
    Semconv,
}

impl Emitter {
    pub fn profile(self) -> &'static Profile {
        match self {
            Self::ClaudeCode => &CLAUDE_CODE,
            Self::VercelAi => &VERCEL_AI,
            Self::Langfuse => &LANGFUSE,
            Self::OpenInference => &OPENINFERENCE,
            Self::OpenLlmetry => &OPENLLMETRY,
            Self::VoltAgent => &VOLTAGENT,
            Self::Logfire => &LOGFIRE,
            Self::PydanticAi => &PYDANTIC_AI,
            Self::Pipecat => &PIPECAT,
            Self::Semconv => &SEMCONV,
        }
    }
}

/// How to read one emitter's spans.
pub struct Profile {
    pub emitter: Emitter,
    /// Usage keys; tables tried in order, the first positive value per field wins.
    pub usage: &'static [&'static [UsageKey]],
    pub input_cache: InputCache,
    /// Emitter-reported USD cost keys, after the common `gen_ai.usage.cost`.
    pub cost: &'static [CostKey],
    /// Tried before the generic model, provider, session and tool-name key lists.
    pub model_keys: &'static [&'static str],
    pub provider_keys: &'static [&'static str],
    pub session_keys: &'static [&'static str],
    pub tool_name_keys: &'static [&'static str],
}

impl Profile {
    /// Usage in the stored convention.
    pub fn usage(&self, span: &SpanView<'_>) -> Usage {
        // A Claude Code span with none of its own counts may carry the spec's, whose input
        // includes cache.
        let spec_counts = self.emitter == Emitter::ClaudeCode
            && !CLAUDE_CODE_USAGE
                .iter()
                .any(|UsageKey(key, _)| span.has(key));
        let native = if spec_counts {
            RawUsage::read(span.attributes, &[SEMCONV_USAGE])
        } else {
            self.native_raw(span)
        };
        // Langfuse details only fill what the emitter did not report; the convention is the
        // one of whichever report supplied the input.
        let raw = match span.attributes.get("langfuse.observation.usage_details") {
            Some(details) => native.filled_from(read_langfuse_usage(details)),
            None => native,
        };
        let native_input = native.has_input();
        Usage::normalize(raw, || {
            spec_counts || !native_input || self.input_includes_cache(span)
        })
    }

    /// Counts under the emitter's own keys, as it reported them.
    fn native_raw(&self, span: &SpanView<'_>) -> RawUsage {
        let mut raw = RawUsage::read(span.attributes, self.usage);
        if self.emitter == Emitter::VercelAi {
            // v7 Legacy writes `inputTokenDetails.*`, and its `inputTokens` is the total
            // including them; the era, not the provider, fixes the convention.
            if raw.uncached_input.unwrap_or(0) == 0
                && (span.has("ai.usage.inputTokenDetails.cacheReadTokens")
                    || span.has("ai.usage.inputTokenDetails.cacheWriteTokens"))
                && let Some(input) = raw.input.filter(|input| *input > 0)
            {
                let cache = raw
                    .cache_read
                    .unwrap_or(0)
                    .saturating_add(raw.cache_write.unwrap_or(0));
                raw.uncached_input = Some(input.saturating_sub(cache));
            }
            if let Some(metadata) = span.attributes.get("ai.response.providerMetadata") {
                read_vercel_provider_metadata(metadata, &mut raw);
            }
        }
        raw
    }

    fn input_includes_cache(&self, span: &SpanView<'_>) -> bool {
        match self.input_cache {
            InputCache::Included => true,
            InputCache::Excluded => false,
            InputCache::ExcludedOn(paths) => !paths.iter().any(|p| p.matches(span)),
        }
    }

    /// Emitter-reported cost in USD, keyed like pricing output; empty when none.
    pub fn cost(&self, span: &SpanView<'_>) -> HashMap<String, f64> {
        let mut cost = read_cost(span.attributes, &[COMMON_COST, self.cost]);
        if let Some(details) = span.attributes.get("langfuse.observation.cost_details") {
            read_langfuse_cost(details, &mut cost);
        }
        cost
    }

    /// The emitter's own agent rule; `None` for emitters that use the generic agent fields.
    pub fn agent(
        &self,
        span: &SpanView<'_>,
        resource: &HashMap<String, json::Value>,
    ) -> Option<EmitterAgent> {
        (self.emitter == Emitter::ClaudeCode).then(|| claude_code_agent(span, resource))
    }

    /// The profile's own keys for a field; the caller falls back to its generic list.
    pub fn first_str(&self, span: &SpanView<'_>, keys: &[&str]) -> Option<String> {
        keys.iter()
            .filter_map(|k| span.str(k))
            .find(|v| !v.is_empty())
            .map(str::to_string)
    }

    /// How the span's usage counts in totals.
    pub fn role(
        &self,
        span: &SpanView<'_>,
        operation: &str,
        usage: &Usage,
        has_cost: bool,
    ) -> GenAiSpanRole {
        let reported = !usage.is_empty() || has_cost;
        let is_call = super::extractors::is_generation_or_embedding(operation);
        match self.emitter {
            Emitter::VercelAi
                if span
                    .str("ai.operationId")
                    .or(Some(span.name))
                    .is_some_and(|id| VERCEL_ROOT_OPERATION_IDS.contains(&id)) =>
            {
                return GenAiSpanRole::Wrapper;
            }
            // llama-index `predict` & co. are LLM-kind spans around the inner `chat`/`complete`
            // span, which alone carries messages and usage.
            Emitter::OpenInference
                if is_call
                    && span.scope.ends_with("llama_index")
                    && span
                        .name
                        .rsplit('.')
                        .next()
                        .is_some_and(|method| LLAMA_INDEX_WRAPPER_METHODS.contains(&method))
                    && !reported
                    && !span.has_prefix("llm.input_messages.")
                    && !span.has_prefix("llm.prompts.") =>
            {
                return GenAiSpanRole::Wrapper;
            }
            // Streaming: the request span stays empty; a separate `streaming response …` log
            // span carries the usage of the same call.
            Emitter::Logfire if is_call && !reported => return GenAiSpanRole::Duplicate,
            _ => {}
        }
        if AGGREGATE_OPERATIONS.contains(&operation) {
            GenAiSpanRole::Aggregate
        } else if is_call {
            GenAiSpanRole::Call
        } else {
            GenAiSpanRole::Other
        }
    }
}

/// Whether an emitter's input count includes cache read and write tokens, when the counts on
/// the span do not settle it (see `Usage::normalize`).
pub enum InputCache {
    Included,
    Excluded,
    /// Included, except on the listed raw-count paths.
    ExcludedOn(&'static [RawCountPath]),
}

/// A path that passes the provider's raw input count, which excludes cache.
pub struct RawCountPath {
    /// Instrumentation scope; empty matches any.
    pub scope: &'static str,
    /// Span name; empty matches any.
    pub span_name: &'static str,
    /// Lowercase substrings of the provider or model.
    pub provider_or_model: &'static [&'static str],
}

impl RawCountPath {
    fn matches(&self, span: &SpanView<'_>) -> bool {
        (self.scope.is_empty() || span.scope == self.scope)
            && (self.span_name.is_empty() || span.name == self.span_name)
            && PROVIDER_OR_MODEL_KEYS
                .iter()
                .filter_map(|k| span.str(k))
                .map(str::to_ascii_lowercase)
                .any(|v| self.provider_or_model.iter().any(|n| v.contains(n)))
    }
}

/// Agent identity an emitter reports outside the `gen_ai.agent.*` attributes.
pub struct EmitterAgent {
    /// The innermost agent that made the span, when the span says which.
    pub name: Option<String>,
    /// The top-level agent of the run; the span's usage rolls up to it.
    pub root: String,
    /// An id that names one run of an agent, never an agent.
    pub run_id: Option<String>,
}

/// Claude Code names every span `claude_code.<kind>`; returns the kind (`llm_request`, `tool`, …).
pub fn claude_code_span_kind(span_name: &str) -> Option<&str> {
    span_name.strip_prefix("claude_code.")
}

/// Detects the emitter once per span; first match wins.
pub fn detect(span: &SpanView<'_>) -> Emitter {
    if claude_code_span_kind(span.name).is_some() {
        Emitter::ClaudeCode
    } else if span.has("ai.operationId") || (span.scope == "ai" && span.name.starts_with("ai.")) {
        // The legacy `ai.*` shape; `@ai-sdk/otel`'s semconv integration (also scope `ai`)
        // names spans `chat …` / `invoke_agent …` and falls to `Semconv`.
        Emitter::VercelAi
    } else if span.has("langfuse.observation.type") {
        Emitter::Langfuse
    } else if span.has("openinference.span.kind")
        || span.scope.starts_with("openinference.instrumentation")
        || span.scope.starts_with("@arizeai/openinference")
    {
        Emitter::OpenInference
    } else if span.has("llm.request.type") || span.has("traceloop.span.kind") {
        Emitter::OpenLlmetry
    } else if span.scope == VOLTAGENT_SCOPE {
        Emitter::VoltAgent
    } else if span.scope.starts_with("logfire.") {
        Emitter::Logfire
    } else if span.scope == "pydantic-ai" {
        Emitter::PydanticAi
    } else if span.scope == "pipecat" {
        Emitter::Pipecat
    } else {
        Emitter::Semconv
    }
}

/// The run's agent is the service. A subagent span carries a per-run `agent_id`, and a
/// subagent's model call names its type in `query_source_safe` (`agent.builtin.Explore`).
fn claude_code_agent(span: &SpanView<'_>, resource: &HashMap<String, json::Value>) -> EmitterAgent {
    let root = resource
        .get("service.name")
        .and_then(|v| v.as_str())
        .filter(|name| !name.is_empty())
        .unwrap_or("claude-code")
        .to_string();
    let run_id = span.str("agent_id").map(str::to_string);
    let name = match (claude_code_span_kind(span.name), &run_id) {
        // Only these spans carry `agent_id` when a subagent made them.
        (Some("llm_request" | "tool" | "interaction"), None) => Some(root.clone()),
        (Some("llm_request"), Some(_)) => span
            .str("query_source_safe")
            .and_then(|source| match source {
                "agent.custom" => Some("custom"),
                _ => source
                    .strip_prefix("agent.builtin.")
                    .filter(|kind| !kind.is_empty()),
            })
            .map(str::to_string),
        _ => None,
    };
    EmitterAgent { name, root, run_id }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn attrs(pairs: &[(&str, json::Value)]) -> HashMap<String, json::Value> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }

    fn view<'a>(
        attributes: &'a HashMap<String, json::Value>,
        scope: &'a str,
        name: &'a str,
    ) -> SpanView<'a> {
        SpanView {
            attributes,
            scope,
            name,
        }
    }

    #[test]
    fn detects_emitters_from_scope_name_and_markers() {
        assert_eq!(claude_code_span_kind("claude_code.tool"), Some("tool"));
        assert_eq!(claude_code_span_kind("tool"), None);
        let empty = HashMap::new();
        let cases: &[(&HashMap<String, json::Value>, &str, &str, Emitter)] = &[
            (&empty, "", "claude_code.llm_request", Emitter::ClaudeCode),
            (&empty, "ai", "ai.streamText.doStream", Emitter::VercelAi),
            (&empty, "ai", "chat claude-sonnet-4", Emitter::Semconv),
            (
                &empty,
                "openinference.instrumentation.litellm",
                "completion",
                Emitter::OpenInference,
            ),
            (
                &empty,
                VOLTAGENT_SCOPE,
                "llm:streamText",
                Emitter::VoltAgent,
            ),
            (
                &empty,
                "logfire.anthropic",
                "Message with 'claude'",
                Emitter::Logfire,
            ),
            (&empty, "pydantic-ai", "chat gpt-4o", Emitter::PydanticAi),
            (&empty, "pipecat", "llm", Emitter::Pipecat),
            (&empty, "strands.telemetry.tracer", "chat", Emitter::Semconv),
        ];
        for (a, scope, name, expected) in cases {
            assert_eq!(detect(&view(a, scope, name)), *expected, "{scope} {name}");
        }
        let openllmetry = attrs(&[("llm.request.type", json::json!("chat"))]);
        assert_eq!(
            detect(&view(&openllmetry, "", "anthropic.chat")),
            Emitter::OpenLlmetry
        );
    }

    #[test]
    fn openobserve_sdk_agent_identity_does_not_make_a_call_an_aggregate() {
        // openobserve-telemetry-sdk stamps `gen_ai.agent.*` on every span; the call stays a call.
        let span = attrs(&[
            ("gen_ai.agent.name", json::json!("support-bot")),
            ("gen_ai.agent.id", json::json!("agent-1")),
            ("llm.request.type", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o-mini")),
            ("gen_ai.usage.input_tokens", json::json!(40)),
            ("gen_ai.usage.output_tokens", json::json!(9)),
        ]);
        let v = view(
            &span,
            "opentelemetry.instrumentation.openai.v1",
            "openai.chat",
        );
        let profile = detect(&v).profile();
        let op = super::super::map_to_gen_ai_operation_name(&span, &HashMap::new(), None);
        let usage = profile.usage(&v);
        assert_eq!(op, "chat");
        assert_eq!(profile.role(&v, op, &usage, false), GenAiSpanRole::Call);
    }

    #[test]
    fn claude_code_agent_is_the_service_and_a_subagent_is_named_by_its_type() {
        let resource = attrs(&[("service.name", json::json!("support-cli"))]);
        let agent = |name: &str, pairs: &[(&str, json::Value)]| {
            let span = attrs(pairs);
            let own = Emitter::ClaudeCode
                .profile()
                .agent(&view(&span, "", name), &resource)
                .unwrap();
            (own.name, own.root, own.run_id)
        };
        let root = "support-cli".to_string();
        let run = Some("a3f2c1b4d5e6f7a80".to_string());
        let sub = ("agent_id", json::json!("a3f2c1b4d5e6f7a80"));

        // Main session: no `agent_id`, whatever subsystem issued the request.
        assert_eq!(
            agent(
                "claude_code.llm_request",
                &[("query_source_safe", json::json!("sdk"))]
            ),
            (Some(root.clone()), root.clone(), None)
        );
        for (source, expected) in [
            ("agent.builtin.general-purpose", Some("general-purpose")),
            ("agent.custom", Some("custom")),
            ("agent.teammate.reviewer", None),
            ("compact", None),
        ] {
            assert_eq!(
                agent(
                    "claude_code.llm_request",
                    &[sub.clone(), ("query_source_safe", json::json!(source))]
                ),
                (expected.map(str::to_string), root.clone(), run.clone()),
                "{source}"
            );
        }
        // A subagent's tool span does not say its type; its child spans carry no agent at all.
        assert_eq!(agent("claude_code.tool", &[sub]), (None, root.clone(), run));
        assert_eq!(
            agent("claude_code.tool.execution", &[]),
            (None, root.clone(), None)
        );
        assert_eq!(
            Emitter::ClaudeCode
                .profile()
                .agent(
                    &view(&HashMap::new(), "", "claude_code.interaction"),
                    &HashMap::new()
                )
                .unwrap()
                .root,
            "claude-code"
        );
        let other = Emitter::Semconv.profile();
        assert!(
            other
                .agent(&view(&HashMap::new(), "", "chat"), &resource)
                .is_none()
        );
    }
}
