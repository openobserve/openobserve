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

//! OTEL Ingestion Processor
//!
//! Processes OpenTelemetry resource spans and enriches them with OpenObserve-specific
//! attributes following gen-ai semantic conventions.

use std::{borrow::Cow, collections::HashMap, fmt::Write as _};

use config::{
    meta::{
        gen_ai::GenAiAgentMappingConfig,
        model_pricing::{
            COST_STATUS_COLUMN, CostStatus, MatchKind, ModelPricingDefinition, PricingContext,
        },
        traces::GenAiSpanRole,
    },
    utils::{json, time::parse_str_to_time},
};
use db::model_pricing::CachedModelPricing;

use super::{
    attributes::{
        GenAiAttributes, GenAiExtensions, LangfuseAttributes, O2Attributes, OtelAttributes,
    },
    emitter::{self, SpanView},
    extractors::{
        AgentExtractor, AgentIdentity, Evaluation, EvaluationExtractor, InputOutputExtractor,
        MetadataExtractor, ModelExtractor, ParametersExtractor, PromptExtractor, ProviderExtractor,
        ScopeInfo, ServiceNameExtractor, ToolExtractor, map_to_gen_ai_operation_name, usage::Usage,
    },
    pricing,
};
use crate::common::meta::traces::Event;

/// Cost map keys and the span attribute each is stored under.
const COST_ATTRIBUTES: &[(&str, &str)] = &[
    ("input", GenAiExtensions::USAGE_COST_INPUT),
    ("output", GenAiExtensions::USAGE_COST_OUTPUT),
    (
        "cache_read_input_tokens",
        GenAiExtensions::USAGE_COST_CACHE_READ_INPUT,
    ),
    (
        "cache_creation_input_tokens",
        GenAiExtensions::USAGE_COST_CACHE_CREATION_INPUT,
    ),
    (
        "estimated_without_cache",
        GenAiExtensions::USAGE_COST_ESTIMATED_WITHOUT_CACHE,
    ),
    (
        "cache_read_savings",
        GenAiExtensions::USAGE_COST_CACHE_READ_SAVINGS,
    ),
    (
        "net_cache_impact",
        GenAiExtensions::USAGE_COST_NET_CACHE_IMPACT,
    ),
    ("total", GenAiAttributes::USAGE_COST),
];

/// Derived columns besides the cost components, by their dotted key.
const DERIVED_KEYS: &[&str] = &[
    GenAiAttributes::USAGE_INPUT_TOKENS,
    GenAiAttributes::USAGE_OUTPUT_TOKENS,
    GenAiAttributes::USAGE_TOTAL_TOKENS,
    GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS,
    GenAiAttributes::USAGE_CACHE_CREATION_INPUT_TOKENS,
    GenAiAttributes::USAGE_REASONING_OUTPUT_TOKENS,
    GenAiExtensions::SPAN_ROLE,
    GenAiExtensions::ROOT_AGENT_NAME,
    GenAiExtensions::ROOT_AGENT_ID,
    GenAiExtensions::USAGE_COST_STATUS,
    GenAiExtensions::COMPLETION_START_TIME,
];

const COMPLETION_START_TIME_SOURCE: &str = LangfuseAttributes::COMPLETION_START_TIME;

static COMPLETION_START_TIME_FLAT: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    config::utils::flatten::format_label_name_cow(COMPLETION_START_TIME_SOURCE).into_owned()
});

/// The stored columns of [`DERIVED_KEYS`] and [`COST_ATTRIBUTES`].
static DERIVED_COLUMNS: std::sync::LazyLock<std::collections::HashSet<String>> =
    std::sync::LazyLock::new(|| {
        DERIVED_KEYS
            .iter()
            .copied()
            .chain(COST_ATTRIBUTES.iter().map(|(_, attribute)| *attribute))
            .map(|key| config::utils::flatten::format_label_name_cow(key).into_owned())
            .collect()
    });

/// OTLP span fields the processor needs besides the attributes.
#[derive(Clone, Copy, Debug, Default)]
pub struct SpanContext<'a> {
    /// Span name; the Vercel AI SDK names spans by operation id.
    pub name: &'a str,
    /// `start_time_unix_nano`; zero means unknown.
    pub start_nanos: u64,
    /// `end_time_unix_nano`; zero means unknown.
    pub end_nanos: u64,
    /// The span status is ERROR.
    pub is_error: bool,
}

/// Results of extracting span enrichment data from raw attributes.
/// Captures all information needed before I/O attribute cleanup.
struct SpanExtractions {
    op_name: &'static str,
    /// How the span's usage counts in totals; only `call` spans are estimated and priced.
    role: GenAiSpanRole,
    /// Response model, else request model: pricing, tokenization, stored response model.
    model_name: Option<String>,
    /// Model named by response attributes only.
    response_model: Option<String>,
    provider_name: Option<String>,
    input: Option<json::Value>,
    output: Option<json::Value>,
    model_params: HashMap<String, String>,
    /// Reported usage, normalised to the stored convention.
    usage: Usage,
    /// Emitter-reported USD cost.
    cost: HashMap<String, f64>,
    user_id: Option<String>,
    session_id: Option<String>,
    prompt_name: Option<String>,
    prompt_version: Option<String>,
    prompt_label: Option<String>,
    completion_start_ttft: Option<(i64, f64)>,
    server_time_to_first_token: Option<f64>,
    tool_name: Option<String>,
    tool_call_id: Option<String>,
    tool_call_arguments: Option<json::Value>,
    tool_call_result: Option<json::Value>,
    agent: AgentIdentity,
    evaluation: Evaluation,
    /// Failed call with no usage or cost, so it gets no estimated tokens, cost or request model.
    failed_without_usage: bool,
}

pub struct OtelIngestionProcessor {
    model_extractor: ModelExtractor,
    provider_extractor: ProviderExtractor,
    input_output_extractor: InputOutputExtractor,
    parameters_extractor: ParametersExtractor,
    metadata_extractor: MetadataExtractor,
    prompt_extractor: PromptExtractor,
    tool_extractor: ToolExtractor,
    agent_extractor: AgentExtractor,
    service_name_extractor: ServiceNameExtractor,
    evaluation_extractor: EvaluationExtractor,
}

impl Default for OtelIngestionProcessor {
    fn default() -> Self {
        Self::new()
    }
}

/// Resource keys arrive as `service_<key>` (`resource_attribute_key`).
fn apply_attribution_fallbacks(
    span_attributes: &mut HashMap<String, json::Value>,
    resource_attributes: &HashMap<String, json::Value>,
    config: &GenAiAgentMappingConfig,
) {
    for (target, fallbacks) in config.attribution_fields.targets() {
        if fallbacks.is_empty() || span_attributes.contains_key(target) {
            continue;
        }
        let found = fallbacks.iter().find_map(|f| {
            span_attributes
                .get(f)
                .or_else(|| resource_attributes.get(&format!("service_{f}")))
                .or_else(|| resource_attributes.get(f))
                .filter(|v| !v.is_null() && v.as_str() != Some(""))
                .cloned()
        });
        if let Some(value) = found {
            span_attributes.insert(target.to_string(), value);
        }
    }
}

impl OtelIngestionProcessor {
    pub fn new() -> Self {
        Self {
            model_extractor: ModelExtractor,
            provider_extractor: ProviderExtractor,
            input_output_extractor: InputOutputExtractor,
            parameters_extractor: ParametersExtractor,
            metadata_extractor: MetadataExtractor,
            prompt_extractor: PromptExtractor,
            tool_extractor: ToolExtractor,
            agent_extractor: AgentExtractor,
            service_name_extractor: ServiceNameExtractor,
            evaluation_extractor: EvaluationExtractor,
        }
    }

    /// Extract service name from span attributes as a fallback
    /// Returns the extracted service name or None if no valid source is found
    pub fn extract_service_name_from_span(
        &self,
        span_attributes: &HashMap<String, json::Value>,
    ) -> Option<String> {
        self.service_name_extractor
            .extract_from_span_attributes(span_attributes)
    }

    /// Process span, pricing it from `org_pricing_entries` only (org, meta-org and built-in
    /// definitions). `span_start_nanos` is the span's `start_time_unix_nano` from the OTLP payload;
    /// it is used to select the most-recently-applicable pricing definition via `valid_from`
    /// and the time-of-day tier via `utc_windows`. Zero means unknown: no time restriction.
    /// In production always call `get_org_pricing_entries` to populate this slice.
    #[cfg(test)]
    pub fn process_span_with_pricing(
        &self,
        span_attributes: &mut HashMap<String, json::Value>,
        resource_attributes: &HashMap<String, json::Value>,
        scope_name: Option<&str>,
        events: &[Event],
        org_pricing_entries: &[CachedModelPricing],
        span_start_nanos: u64,
    ) {
        self.process_span_with_pricing_and_agent_mapping(
            span_attributes,
            resource_attributes,
            scope_name,
            events,
            Some(org_pricing_entries),
            SpanContext {
                start_nanos: span_start_nanos,
                ..Default::default()
            },
            &GenAiAgentMappingConfig::default(),
        );
    }

    /// Enriches an LLM span. `org_pricing_entries` is `None` when model pricing is disabled
    /// (`ZO_MODEL_PRICING_ENABLED=false`): no cost is computed and no cost status is written.
    #[allow(clippy::too_many_arguments)]
    pub fn process_span_with_pricing_and_agent_mapping(
        &self,
        span_attributes: &mut HashMap<String, json::Value>,
        resource_attributes: &HashMap<String, json::Value>,
        scope_name: Option<&str>,
        events: &[Event],
        org_pricing_entries: Option<&[CachedModelPricing]>,
        span: SpanContext<'_>,
        agent_mapping_config: &GenAiAgentMappingConfig,
    ) {
        apply_attribution_fallbacks(span_attributes, resource_attributes, agent_mapping_config);

        // Phase 1: Extract all raw data from span attributes.
        let extracted = self.extract_all(
            span_attributes,
            resource_attributes,
            scope_name,
            events,
            span,
            agent_mapping_config,
        );

        // Remove input/output attributes now that extraction is complete.
        span_attributes
            .retain(|key, _| !self.input_output_extractor.is_input_output_attribute(key));

        // Phase 2: Compute derived values — token counts, cost estimates, defaults.
        let (usage, cost, cost_status) = self.compute_usage_and_cost(
            &extracted,
            span_attributes,
            resource_attributes,
            org_pricing_entries,
            span.start_nanos,
        );

        // Phase 3: Write enriched attributes back to the span.
        self.emit_enriched_attributes(span_attributes, &extracted, &usage, &cost, cost_status);
    }

    // ── Phase 1: Extract raw data ──────────────────────────────────────────

    fn extract_all(
        &self,
        span_attributes: &HashMap<String, json::Value>,
        resource_attributes: &HashMap<String, json::Value>,
        scope_name: Option<&str>,
        events: &[Event],
        span: SpanContext<'_>,
        agent_mapping_config: &GenAiAgentMappingConfig,
    ) -> SpanExtractions {
        let scope_info = ScopeInfo {
            name: scope_name,
            span_name: (!span.name.is_empty()).then_some(span.name),
        };
        let scope_name_default = scope_name.unwrap_or("");
        let view = SpanView {
            attributes: span_attributes,
            scope: scope_name_default,
            name: span.name,
        };
        let profile = emitter::detect(&view).profile();

        let op_name =
            map_to_gen_ai_operation_name(span_attributes, resource_attributes, Some(&scope_info));
        let model_name = profile
            .first_str(&view, profile.model_keys)
            .or_else(|| self.model_extractor.extract(span_attributes));
        let provider_name = profile
            .first_str(&view, profile.provider_keys)
            .or_else(|| self.provider_extractor.extract(span_attributes));
        let (input, output) =
            self.input_output_extractor
                .extract(events, span_attributes, scope_name_default);
        let model_params = self
            .parameters_extractor
            .extract(span_attributes, scope_name_default);
        let usage = profile.usage(&view);
        let cost = profile.cost(&view);
        let role = profile.role(&view, op_name, &usage, !cost.is_empty());
        let user_id = self
            .metadata_extractor
            .extract_user_id(span_attributes, resource_attributes);
        let session_id = profile.first_str(&view, profile.session_keys).or_else(|| {
            self.metadata_extractor
                .extract_session_id(span_attributes, resource_attributes)
        });
        let prompt = self.prompt_extractor.extract(span_attributes);
        let completion_start_ttft = span_attributes
            .get(COMPLETION_START_TIME_SOURCE)
            .or_else(|| span_attributes.get(COMPLETION_START_TIME_FLAT.as_str()))
            .and_then(parse_positive_timestamp_nanos)
            .and_then(|ct_ns| {
                compute_ttft_from_completion_start(ct_ns, span.start_nanos, span.end_nanos)
            });
        let server_time_to_first_token = if completion_start_ttft.is_some() {
            None
        } else {
            span_attributes
                .get(GenAiAttributes::SERVER_TIME_TO_FIRST_TOKEN)
                .or_else(|| span_attributes.get("gen_ai_server_time_to_first_token"))
                .and_then(parse_finite_f64)
                .and_then(|secs| validate_ttft_seconds(secs, span.start_nanos, span.end_nanos))
        };
        let tool_name = profile
            .first_str(&view, profile.tool_name_keys)
            .or_else(|| self.tool_extractor.extract_tool_name(span_attributes));
        let tool_call_id = self.tool_extractor.extract_tool_call_id(span_attributes);
        let tool_call_arguments = self
            .tool_extractor
            .extract_tool_call_arguments(span_attributes);
        let tool_call_result = self
            .tool_extractor
            .extract_tool_call_result(span_attributes);
        let agent = self
            .agent_extractor
            .extract(span_attributes, resource_attributes, agent_mapping_config)
            .with_emitter_agent(profile.agent(&view, resource_attributes));
        let evaluation = self.evaluation_extractor.extract(span_attributes);
        let failed_without_usage = span.is_error && usage.is_empty() && cost.is_empty();
        let response_model = failed_without_usage
            .then(|| self.model_extractor.extract_response_model(span_attributes))
            .flatten();

        SpanExtractions {
            op_name,
            role,
            model_name,
            response_model,
            provider_name,
            input,
            output,
            model_params,
            usage,
            cost,
            user_id,
            session_id,
            prompt_name: prompt.name,
            prompt_version: prompt.version,
            prompt_label: prompt.label,
            completion_start_ttft,
            server_time_to_first_token,
            tool_name,
            tool_call_id,
            tool_call_arguments,
            tool_call_result,
            agent,
            evaluation,
            failed_without_usage,
        }
    }

    // ── Phase 2: Compute usage, cost, and defaults ─────────────────────────

    /// Usage, cost components and, unless priced exactly at a non-zero cost, a [`CostStatus`].
    /// Only `call` spans are estimated and priced; an unpriced span gets no cost entries.
    fn compute_usage_and_cost(
        &self,
        extracted: &SpanExtractions,
        span_attributes: &HashMap<String, json::Value>,
        resource_attributes: &HashMap<String, json::Value>,
        org_pricing_entries: Option<&[CachedModelPricing]>,
        span_start_nanos: u64,
    ) -> (Usage, HashMap<String, f64>, Option<CostStatus>) {
        let mut usage = extracted.usage;
        match extracted.role {
            GenAiSpanRole::Call => {}
            // A copy of a call's usage, often in an undecidable cache convention (a Vercel
            // root sums steps whose provider metadata only the steps carry): store none.
            GenAiSpanRole::Wrapper | GenAiSpanRole::Duplicate => {
                return (Usage::default(), HashMap::new(), None);
            }
            // Readers fall back to an agent span's own reported cost when a trace has no call.
            GenAiSpanRole::Aggregate | GenAiSpanRole::Other => {
                let mut cost = extracted.cost.clone();
                if !cost.is_empty() && !cost.contains_key("total") {
                    cost.insert("total".to_string(), actual_cost_total(&cost));
                }
                return (usage.with_lower_bounds(), cost, None);
            }
        }
        let mut cost = extracted.cost.clone();
        let mut cost_status = None;
        let mut zero_priced = false;

        // Estimating tokens for a failed call with no usage would invent a cost.
        if !extracted.failed_without_usage {
            // Zero means the payload carried no start time; treat it as unknown rather
            // than as 1970-01-01, which would land every such span in a time-of-day tier.
            let span_ts_micros = (span_start_nanos != 0)
                .then(|| i64::try_from(span_start_nanos / 1_000).unwrap_or(i64::MAX));
            let tokenizer_key: &str = extracted.model_name.as_deref().unwrap_or("");

            if usage.input.is_none()
                && let Some(v) = &extracted.input
            {
                let prompt = message_text(v);
                usage.input = Some(pricing::calculate_token_count(tokenizer_key, &prompt));
            }
            // An embedding's output is a vector, not generated tokens.
            if extracted.op_name != "embeddings"
                && usage.output.is_none()
                && let Some(v) = &extracted.output
            {
                let output_text = message_text(v);
                // Reasoning and audio tokens are not in the visible text.
                usage.output = Some(
                    pricing::calculate_token_count(tokenizer_key, &output_text)
                        .saturating_add(usage.hidden_output()),
                );
            }
            usage = usage.with_lower_bounds();
            fill_call_defaults(&mut usage);
            let has_tokens = usage.total.is_some_and(|tokens| tokens > 0);

            let (billable_usage, tier_usage) = build_pricing_usage(&usage);

            // Resolve only for spans without a client-reported cost; the lookup runs regexes.
            // A span with tokens but no model name has nothing to price: it is unpriced, not
            // free. One without tokens stays unmarked. With pricing disabled nothing is priced
            // or marked: the span keeps only a reported cost.
            if cost.is_empty()
                && org_pricing_entries.is_some()
                && extracted.model_name.is_none()
                && has_tokens
            {
                cost_status = Some(CostStatus::Unpriced);
            } else if cost.is_empty()
                && let Some(org_pricing_entries) = org_pricing_entries
                && let Some(model_name) = extracted.model_name.as_deref()
            {
                let resolved = crate::db::model_pricing::find_pricing_sync_at(
                    org_pricing_entries,
                    model_name,
                    span_ts_micros,
                );
                let mut priced = false;
                if let Some(resolved) = resolved {
                    let pricing_def = &resolved.definition;
                    let ctx = pricing_context(
                        pricing_def,
                        span_attributes,
                        resource_attributes,
                        &extracted.model_params,
                    );
                    let result =
                        crate::db::model_pricing::calculate_cost_from_definition_with_tier_usage(
                            pricing_def,
                            &billable_usage,
                            &tier_usage,
                            span_ts_micros,
                            &ctx,
                        );
                    // A selected tier prices the span even when its cost is zero (no tokens,
                    // or a free model); only "no definition / no tier" is unpriced.
                    priced = result.tier_index.is_some();
                    if priced && resolved.match_kind == MatchKind::Approximate {
                        cost_status = Some(CostStatus::Approximate);
                    }
                    // Free means the exact match's selected tier prices every unit at $0, not
                    // that this span happened to cost $0 (a priced model's zero-token span).
                    zero_priced = priced
                        && resolved.match_kind == MatchKind::Exact
                        && !result.prices.is_empty()
                        && result.prices.values().all(|&price| price == 0.0);
                    if !result.cost.is_empty() {
                        log::debug!(
                            "[model_pricing] model='{}' pattern='{}' match={:?} tier='{}' total_cost={:.8}",
                            model_name,
                            pricing_def.match_pattern,
                            resolved.match_kind,
                            result.tier_name,
                            result.cost.get("total").copied().unwrap_or(0.0),
                        );
                        cost = result.cost;
                        add_cache_derived_costs(&mut cost, &tier_usage, &result.prices);
                        cost.values_mut().for_each(|v| *v = round_cost(*v));
                    }
                }
                if !priced && has_tokens {
                    cost_status = Some(CostStatus::Unpriced);
                }
            }
        }
        fill_call_defaults(&mut usage);

        // The total sums every component. An unpriced span keeps no cost at all, so readers
        // can tell "no price" from "free".
        if cost_status != Some(CostStatus::Unpriced) && !cost.contains_key("total") {
            let total = actual_cost_total(&cost);
            cost.insert("total".to_string(), total);
        }
        // An exact all-zero price (a free or muted model) is still a price; mark it so readers
        // do not take the zero for a legacy unpriced span. A priced model's zero-token span
        // stays unmarked.
        if zero_priced && cost.get("total").copied() == Some(0.0) {
            cost_status = Some(CostStatus::Free);
        }

        (usage, cost, cost_status)
    }

    // ── Phase 3: Emit enriched attributes ──────────────────────────────────

    fn emit_enriched_attributes(
        &self,
        span_attributes: &mut HashMap<String, json::Value>,
        extracted: &SpanExtractions,
        usage: &Usage,
        cost: &HashMap<String, f64>,
        cost_status: Option<CostStatus>,
    ) {
        span_attributes.insert(
            GenAiAttributes::OPERATION_NAME.to_string(),
            json::json!(extracted.op_name),
        );

        // A failed call keeps only a response-named model; the request model proves nothing.
        let response_model = if extracted.failed_without_usage {
            extracted.response_model.as_ref()
        } else {
            extracted.model_name.as_ref()
        };
        if let Some(model) = response_model {
            span_attributes.insert(
                GenAiAttributes::RESPONSE_MODEL.to_string(),
                json::json!(model),
            );
        }

        if let Some(ref provider) = extracted.provider_name {
            span_attributes.insert(
                GenAiAttributes::PROVIDER_NAME.to_string(),
                json::json!(provider),
            );
        }

        if let Some(ref input_val) = extracted.input {
            span_attributes.insert(
                GenAiAttributes::INPUT_MESSAGES.to_string(),
                input_val.clone(),
            );
        }

        if let Some(ref output_val) = extracted.output {
            span_attributes.insert(
                GenAiAttributes::OUTPUT_MESSAGES.to_string(),
                output_val.clone(),
            );
        }

        // Model parameters as individual gen_ai.request.* scalars.
        for (key, value) in &extracted.model_params {
            if key == "model" {
                continue;
            }
            span_attributes.insert(format!("gen_ai.request.{key}"), json::json!(value));
        }

        // Any client attribute that flattens to a derived column would collide with the value
        // ingest writes, or leave a value where ingest derived none.
        span_attributes.retain(|key, _| {
            !DERIVED_COLUMNS.contains(config::utils::flatten::format_label_name_cow(key).as_ref())
        });
        // A nested attribute flattens to `<key>_<subkey>`, which can be a derived column too.
        for (key, value) in span_attributes.iter_mut() {
            if let json::Value::Object(map) = value {
                scrub_derived_objects(&config::utils::flatten::format_label_name_cow(key), map);
            }
        }

        span_attributes.insert(
            GenAiExtensions::SPAN_ROLE.to_string(),
            json::json!(extracted.role.as_str()),
        );

        // Stored usage is exactly the normalised usage: it overwrites the emitter's own value
        // under the same key, and a span with none of its own (wrapper, duplicate) keeps none.
        for (key, value) in [
            (GenAiAttributes::USAGE_INPUT_TOKENS, usage.input),
            (GenAiAttributes::USAGE_OUTPUT_TOKENS, usage.output),
            (GenAiAttributes::USAGE_TOTAL_TOKENS, usage.total),
            (
                GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS,
                usage.cache_read,
            ),
            (
                GenAiAttributes::USAGE_CACHE_CREATION_INPUT_TOKENS,
                usage.cache_write,
            ),
            (
                GenAiAttributes::USAGE_REASONING_OUTPUT_TOKENS,
                usage.reasoning,
            ),
        ] {
            match value {
                Some(v) => span_attributes.insert(key.to_string(), json::json!(v)),
                None => span_attributes.remove(key),
            };
        }
        // Spellings that flatten to the same stored column; left in place, flattening would
        // pick one of the two values at random.
        for alias in [
            "gen_ai.usage.cache_read_input_tokens",
            "gen_ai.usage.cache_creation_input_tokens",
        ] {
            span_attributes.remove(alias);
        }

        // Stored cost is what ingest priced or the emitter reported. Any other component is
        // removed, so a client-sent zero or a wrapper's copy is not stored as a price.
        for (key, attribute) in COST_ATTRIBUTES {
            match cost.get(*key) {
                Some(v) => span_attributes.insert(attribute.to_string(), json::json!(v)),
                None => span_attributes.remove(*attribute),
            };
        }
        // Only ingest sets the marker; a client-sent value in either spelling (both flatten to
        // the same column) would fake one or collide with the ingest value.
        span_attributes.remove(GenAiExtensions::USAGE_COST_STATUS);
        span_attributes.remove(COST_STATUS_COLUMN);
        if let Some(status) = cost_status {
            span_attributes.insert(
                GenAiExtensions::USAGE_COST_STATUS.to_string(),
                json::json!(status.as_str()),
            );
        }

        if let Some(uid) = &extracted.user_id {
            span_attributes.insert(OtelAttributes::USER_ID.to_string(), json::json!(uid));
        }

        if let Some(sid) = &extracted.session_id {
            span_attributes.insert(
                GenAiAttributes::CONVERSATION_ID.to_string(),
                json::json!(sid),
            );
        }

        // Replace raw prompt reference with normalised value, or drop if rejected by extractor.
        for (key, value) in [
            (
                GenAiAttributes::PROMPT_NAME,
                extracted.prompt_name.as_deref().map(|v| json::json!(v)),
            ),
            (
                GenAiAttributes::PROMPT_VERSION,
                extracted.prompt_version.as_deref().map(|v| json::json!(v)),
            ),
            (
                GenAiAttributes::PROMPT_LABEL,
                extracted.prompt_label.as_deref().map(|v| json::json!(v)),
            ),
        ] {
            match value {
                Some(value) => span_attributes.insert(key.to_string(), value),
                None => span_attributes.remove(key),
            };
        }

        if let Some((ct_us, ttfc_seconds)) = extracted.completion_start_ttft {
            span_attributes.insert(
                GenAiExtensions::COMPLETION_START_TIME.to_string(),
                json::json!(ct_us),
            );
            span_attributes.insert(
                GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK.to_string(),
                json::json!(ttfc_seconds),
            );
        } else if let Some(ttft_seconds) = extracted.server_time_to_first_token
            && !has_time_to_first_chunk(span_attributes)
        {
            span_attributes.insert(
                GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK.to_string(),
                json::json!(ttft_seconds),
            );
        }

        if let Some(ref tname) = extracted.tool_name {
            span_attributes.insert(GenAiAttributes::TOOL_NAME.to_string(), json::json!(tname));
        }

        if let Some(ref tcid) = extracted.tool_call_id {
            span_attributes.insert(GenAiAttributes::TOOL_CALL_ID.to_string(), json::json!(tcid));
        }

        if let Some(ref targs) = extracted.tool_call_arguments {
            span_attributes.insert(
                GenAiAttributes::TOOL_CALL_ARGUMENTS.to_string(),
                targs.clone(),
            );
        }

        if let Some(ref tresult) = extracted.tool_call_result {
            span_attributes.insert(
                GenAiAttributes::TOOL_CALL_RESULT.to_string(),
                tresult.clone(),
            );
        }

        if let Some(ref agent_name) = extracted.agent.name {
            span_attributes.insert(
                GenAiAttributes::AGENT_NAME.to_string(),
                json::json!(agent_name),
            );
        }

        if let Some(ref agent_id) = extracted.agent.id {
            span_attributes.insert(GenAiAttributes::AGENT_ID.to_string(), json::json!(agent_id));
        }

        if let Some(root) = &extracted.agent.root {
            span_attributes.insert(
                GenAiExtensions::ROOT_AGENT_NAME.to_string(),
                json::json!(root),
            );
        }

        if let Some(root_id) = &extracted.agent.root_id {
            span_attributes.insert(
                GenAiExtensions::ROOT_AGENT_ID.to_string(),
                json::json!(root_id),
            );
        }

        // Environment and version, normalized to their canonical span keys so
        // downstream consumers see one field regardless of source convention.
        if let Some(ref env) = extracted.agent.env {
            span_attributes.insert("deployment.environment.name".to_string(), json::json!(env));
        }

        if let Some(ref version) = extracted.agent.version {
            span_attributes.insert(
                GenAiAttributes::AGENT_VERSION.to_string(),
                json::json!(version),
            );
        }

        // Evaluation scores and metadata.
        let evaluation = &extracted.evaluation;
        if evaluation.has_any() {
            if let Some(q) = evaluation.scores.quality_score {
                span_attributes
                    .insert(O2Attributes::EVALUATION_QUALITY.to_string(), json::json!(q));
            }
            if let Some(r) = evaluation.scores.relevance {
                span_attributes.insert(
                    O2Attributes::EVALUATION_RELEVANCE.to_string(),
                    json::json!(r),
                );
            }
            if let Some(c) = evaluation.scores.completeness {
                span_attributes.insert(
                    O2Attributes::EVALUATION_COMPLETENESS.to_string(),
                    json::json!(c),
                );
            }
            if let Some(t) = evaluation.scores.tool_effectiveness {
                span_attributes.insert(
                    O2Attributes::EVALUATION_TOOL_EFFECTIVENESS.to_string(),
                    json::json!(t),
                );
            }
            if let Some(g) = evaluation.scores.groundedness {
                span_attributes.insert(
                    O2Attributes::EVALUATION_GROUNDEDNESS.to_string(),
                    json::json!(g),
                );
            }
            if let Some(s) = evaluation.scores.safety {
                span_attributes.insert(O2Attributes::EVALUATION_SAFETY.to_string(), json::json!(s));
            }
            if let Some(d) = evaluation.scores.duration_ms {
                span_attributes.insert(
                    O2Attributes::EVALUATION_DURATION_MS.to_string(),
                    json::json!(d),
                );
            }
            if let Some(ref commentary) = evaluation.commentary {
                span_attributes.insert(
                    O2Attributes::EVALUATION_COMMENTARY.to_string(),
                    json::json!(commentary),
                );
            }
            if let Some(ref name) = evaluation.evaluator.name {
                span_attributes.insert(O2Attributes::EVALUATOR_NAME.to_string(), json::json!(name));
            }
            if let Some(ref version) = evaluation.evaluator.version {
                span_attributes.insert(
                    O2Attributes::EVALUATOR_VERSION.to_string(),
                    json::json!(version),
                );
            }
            span_attributes.insert(
                O2Attributes::EVALUATOR_TYPE.to_string(),
                json::json!(evaluation.evaluator.evaluator_type.as_str()),
            );
        }
    }

    /// Test-only convenience wrapper: prices with the small built-in catalogue in `tests`.
    #[cfg(test)]
    pub fn process_span(
        &self,
        span_attributes: &mut HashMap<String, json::Value>,
        resource_attributes: &HashMap<String, json::Value>,
        scope_name: Option<&str>,
        events: &[Event],
    ) {
        self.process_span_at(span_attributes, resource_attributes, scope_name, events, 0);
    }

    /// `process_span` with an explicit span start time, for models whose rates
    /// depend on the UTC time of day (peak / off-peak pricing).
    #[cfg(test)]
    pub fn process_span_at(
        &self,
        span_attributes: &mut HashMap<String, json::Value>,
        resource_attributes: &HashMap<String, json::Value>,
        scope_name: Option<&str>,
        events: &[Event],
        span_start_nanos: u64,
    ) {
        self.process_span_with_pricing(
            span_attributes,
            resource_attributes,
            scope_name,
            events,
            tests::built_in_pricing(),
            span_start_nanos,
        );
    }
}

/// Context of the attributes rules read: raw, `resource.` resource, `param.` model parameters.
pub fn pricing_context(
    definition: &ModelPricingDefinition,
    span_attributes: &HashMap<String, json::Value>,
    resource_attributes: &HashMap<String, json::Value>,
    model_params: &HashMap<String, String>,
) -> PricingContext {
    let mut ctx = PricingContext::known();
    let keys = definition.rule_attribute_keys();
    if !keys.is_empty() {
        ctx.extend_json("", span_attributes, Some(&keys));
        ctx.extend_json_mapped(
            "resource.",
            resource_attributes,
            Some(&keys),
            original_resource_key,
        );
        ctx.extend_strings("param.", model_params, Some(&keys));
    }
    ctx
}

/// Test-endpoint context; with no scope it lacks Vercel AI SDK-only `param.*` keys.
pub fn pricing_context_for_test_endpoint(
    definition: &ModelPricingDefinition,
    attributes: &HashMap<String, json::Value>,
) -> PricingContext {
    let model_params = ParametersExtractor.extract(attributes, "");
    pricing_context(definition, attributes, &HashMap::new(), &model_params)
}

// Inverts `traces::resource_attribute_key`, which stores raw `name` and `attr_name` alike.
fn original_resource_key(key: &str) -> &str {
    let Some(raw) = key.strip_prefix("service_") else {
        return key;
    };
    match raw.strip_prefix("attr_") {
        Some(inner) if is_reserved_resource_key(inner) => inner,
        _ => raw,
    }
}

fn is_reserved_resource_key(raw: &str) -> bool {
    let stored = format!("{}_{raw}", crate::traces::SERVICE);
    crate::traces::RESERVED_SPAN_FIELDS
        .contains(&config::utils::flatten::format_label_name_cow(&stored).as_ref())
}

fn scrub_derived_objects(prefix: &str, map: &mut json::Map<String, json::Value>) {
    map.retain(|key, value| {
        let name = format!(
            "{prefix}_{}",
            config::utils::flatten::format_label_name_cow(key)
        );
        if DERIVED_COLUMNS.contains(&name) {
            return false;
        }
        if let json::Value::Object(inner) = value {
            scrub_derived_objects(&name, inner);
        }
        true
    });
}

fn scale_u64_to_nanos(v: u64) -> Option<u64> {
    const BASE_MILLIS: u64 = 365 * 24 * 3600 * 1_000;
    const BASE_MICROS: u64 = BASE_MILLIS * 1_000;
    const BASE_NANOS: u64 = BASE_MICROS * 1_000;
    if v == 0 {
        return None;
    }
    if v > BASE_NANOS {
        Some(v)
    } else if v > BASE_MICROS {
        v.checked_mul(1_000)
    } else if v > BASE_MILLIS {
        v.checked_mul(1_000_000)
    } else {
        v.checked_mul(1_000_000_000)
    }
}

fn scale_f64_to_nanos(v: f64) -> Option<u64> {
    if !v.is_finite() || v <= 0.0 {
        return None;
    }
    let whole = v.trunc();
    if whole >= u64::MAX as f64 {
        return None;
    }
    let whole_u64 = whole as u64;
    if whole_u64 == 0 {
        let nanos = (v * 1_000_000_000.0).round();
        return (1.0..u64::MAX as f64)
            .contains(&nanos)
            .then_some(nanos as u64);
    }
    let base_nanos = scale_u64_to_nanos(whole_u64)?;
    let unit = base_nanos / whole_u64;
    let frac_nanos = (v.fract() * unit as f64).round() as u64;
    base_nanos.checked_add(frac_nanos)
}

fn parse_decimal_timestamp_nanos(s: &str) -> Option<u64> {
    let unsigned = s.strip_prefix('+').unwrap_or(s);
    let (int_part, frac_part) = unsigned.split_once('.')?;
    if int_part.is_empty() && frac_part.is_empty() {
        return None;
    }
    if !int_part.bytes().all(|b| b.is_ascii_digit())
        || !frac_part.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let whole: u64 = if int_part.is_empty() {
        0
    } else {
        int_part.parse().ok()?
    };
    let (base_nanos, unit_digits): (u64, usize) = if whole == 0 {
        (0, 9)
    } else {
        let base = scale_u64_to_nanos(whole)?;
        let unit_digits = match base / whole {
            1_000_000_000 => 9,
            1_000_000 => 6,
            1_000 => 3,
            _ => 0,
        };
        (base, unit_digits)
    };
    let mut frac_nanos: u64 = 0;
    if unit_digits > 0 {
        let bytes = frac_part.as_bytes();
        for idx in 0..unit_digits {
            let digit = bytes.get(idx).map_or(0, |&b| u64::from(b - b'0'));
            frac_nanos = frac_nanos * 10 + digit;
        }
    }
    base_nanos.checked_add(frac_nanos).filter(|&ns| ns > 0)
}

/// Parses a strictly positive timestamp to Unix nanoseconds without mapping `0` to `Utc::now()`.
fn parse_positive_timestamp_nanos(value: &json::Value) -> Option<u64> {
    match value {
        json::Value::Number(n) => {
            if let Some(u) = n.as_u64() {
                scale_u64_to_nanos(u)
            } else if n.as_i64().is_some() {
                None
            } else {
                n.as_f64().and_then(scale_f64_to_nanos)
            }
        }
        json::Value::String(raw) => {
            let s = raw.trim().trim_matches('"').trim();
            if s.is_empty() {
                return None;
            }
            if let Ok(u) = s.parse::<u64>() {
                return scale_u64_to_nanos(u);
            }
            if s.parse::<i64>().is_ok() {
                return None;
            }
            if let Some(ns) = parse_decimal_timestamp_nanos(s) {
                return Some(ns);
            }
            if let Ok(f) = s.parse::<f64>() {
                return scale_f64_to_nanos(f);
            }
            let ns = parse_str_to_time(s).ok()?.timestamp_nanos_opt()?;
            u64::try_from(ns).ok().filter(|&v| v > 0)
        }
        _ => None,
    }
}

fn compute_ttft_from_completion_start(
    completion_start_nanos: u64,
    start_nanos: u64,
    end_nanos: u64,
) -> Option<(i64, f64)> {
    if completion_start_nanos == 0 || start_nanos == 0 || end_nanos < start_nanos {
        return None;
    }
    if !(start_nanos..=end_nanos).contains(&completion_start_nanos) {
        return None;
    }
    let completion_start_us = i64::try_from(completion_start_nanos / 1_000).ok()?;
    let ttft_seconds = (completion_start_nanos - start_nanos) as f64 / 1_000_000_000.0;
    Some((completion_start_us, ttft_seconds))
}

fn validate_ttft_seconds(ttft_seconds: f64, start_nanos: u64, end_nanos: u64) -> Option<f64> {
    if !ttft_seconds.is_finite() || ttft_seconds < 0.0 {
        return None;
    }
    if start_nanos == 0 || end_nanos < start_nanos {
        return None;
    }
    let duration_s = (end_nanos - start_nanos) as f64 / 1_000_000_000.0;
    (ttft_seconds <= duration_s).then_some(ttft_seconds)
}

fn parse_finite_f64(value: &json::Value) -> Option<f64> {
    let parsed = match value {
        json::Value::Number(n) => n.as_f64(),
        json::Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    parsed.is_finite().then_some(parsed)
}

fn has_time_to_first_chunk(span_attributes: &HashMap<String, json::Value>) -> bool {
    [
        GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK,
        "gen_ai_response_time_to_first_chunk",
    ]
    .into_iter()
    .any(|key| span_attributes.get(key).is_some_and(|v| !v.is_null()))
}

/// A call always stores input, output and total, estimated or zero.
fn fill_call_defaults(usage: &mut Usage) {
    let input = *usage.input.get_or_insert(0);
    let output = *usage.output.get_or_insert(0);
    usage.total = usage.total.max(Some(input.saturating_add(output)));
}

/// Usage keyed by price: billable input excludes the cache, priced at its own rates; the tier
/// (context-length) input is the whole prompt.
fn build_pricing_usage(usage: &Usage) -> (HashMap<String, i64>, HashMap<String, i64>) {
    let input = usage.input.unwrap_or_default();
    let output = usage.output.unwrap_or_default();
    let total = usage
        .total
        .unwrap_or_default()
        .max(input.saturating_add(output));
    let mut base = HashMap::from([("output".to_string(), output), ("total".to_string(), total)]);
    if let Some(v) = usage.cache_read {
        base.insert("cache_read_input_tokens".to_string(), v);
    }
    if let Some(v) = usage.cache_write {
        base.insert("cache_creation_input_tokens".to_string(), v);
    }

    let mut billable_usage = base.clone();
    billable_usage.insert(
        "input".to_string(),
        input.saturating_sub(usage.cache()).max(0),
    );
    let mut tier_usage = base;
    tier_usage.insert("input".to_string(), input);
    (billable_usage, tier_usage)
}

/// Text a tokenizer should count: message `content`/`text` parts and tool-call arguments only.
fn message_text(value: &json::Value) -> Cow<'_, str> {
    let parsed;
    let structured = match value {
        json::Value::String(s) => match json::from_str::<json::Value>(s) {
            Ok(v @ (json::Value::Array(_) | json::Value::Object(_))) => {
                parsed = v;
                &parsed
            }
            _ => return Cow::Borrowed(s),
        },
        other => other,
    };
    let mut out = String::new();
    collect_message_text(structured, &mut out);
    if out.is_empty() {
        collect_string_leaves(structured, &mut out);
    }
    Cow::Owned(out)
}

fn collect_message_text(value: &json::Value, out: &mut String) {
    match value {
        json::Value::String(s) => push_text(out, s),
        json::Value::Array(items) => items
            .iter()
            .for_each(|item| collect_message_text(item, out)),
        json::Value::Object(map) => {
            for key in [
                "content",
                "text",
                "parts",
                "messages",
                "tool_calls",
                "toolCalls",
                // OpenInference `message.content`, `contents.N.message_content.text`, tool calls.
                "message",
                "contents",
                "message_content",
                "tool_call",
            ] {
                if let Some(v) = map.get(key) {
                    collect_message_text(v, out);
                }
            }
            // Tool call: OpenAI `{function: {arguments}}`, `{arguments}`, or Vercel `{args}`.
            if let Some(function) = map.get("function") {
                collect_message_text(function, out);
            }
            for key in ["arguments", "args", "input"] {
                match map.get(key) {
                    Some(json::Value::String(s)) => push_text(out, s),
                    Some(v @ (json::Value::Object(_) | json::Value::Array(_))) => {
                        if !out.is_empty() {
                            out.push('\n');
                        }
                        // Writing into a String cannot fail.
                        let _ = write!(out, "{v}");
                    }
                    _ => {}
                }
            }
        }
        _ => {}
    }
}

fn collect_string_leaves(value: &json::Value, out: &mut String) {
    match value {
        json::Value::String(s) => push_text(out, s),
        json::Value::Array(items) => items
            .iter()
            .for_each(|item| collect_string_leaves(item, out)),
        json::Value::Object(map) => map.values().for_each(|v| collect_string_leaves(v, out)),
        _ => {}
    }
}

fn push_text(out: &mut String, text: &str) {
    if text.is_empty() {
        return;
    }
    if !out.is_empty() {
        out.push('\n');
    }
    out.push_str(text);
}

fn add_cache_derived_costs(
    cost: &mut HashMap<String, f64>,
    usage: &HashMap<String, i64>,
    prices: &HashMap<String, f64>,
) {
    let cache_read = usage
        .get("cache_read_input_tokens")
        .copied()
        .unwrap_or_default();
    let cache_creation = usage
        .get("cache_creation_input_tokens")
        .copied()
        .unwrap_or_default();
    if cache_read == 0 && cache_creation == 0 {
        return;
    }

    let Some(&input_price) = prices.get("input") else {
        return;
    };

    let total_input = usage.get("input").copied().unwrap_or_default();
    let output = usage.get("output").copied().unwrap_or_default();
    let output_price = prices.get("output").copied().unwrap_or_default();
    let estimated_without_cache = total_input as f64 * input_price + output as f64 * output_price;
    if estimated_without_cache > 0.0 {
        cost.insert(
            "estimated_without_cache".to_string(),
            estimated_without_cache,
        );
    }

    if let Some(&cache_read_price) = prices.get("cache_read_input_tokens") {
        let cache_read_savings = cache_read as f64 * (input_price - cache_read_price).max(0.0);
        if cache_read_savings > 0.0 {
            cost.insert("cache_read_savings".to_string(), cache_read_savings);
        }
    }

    let actual = cost
        .get("total")
        .copied()
        .unwrap_or_else(|| actual_cost_total(cost));
    let net_cache_impact = estimated_without_cache - actual;
    if net_cache_impact.is_finite() && net_cache_impact != 0.0 {
        cost.insert("net_cache_impact".to_string(), net_cache_impact);
    }
}

/// Rounds to 10 significant digits to drop float noise from `tokens * price` products.
fn round_cost(value: f64) -> f64 {
    if value == 0.0 || !value.is_finite() {
        return value;
    }
    format!("{value:.9e}").parse().unwrap_or(value)
}

fn actual_cost_total(cost: &HashMap<String, f64>) -> f64 {
    // `Iterator::sum` of f64 starts at -0.0, which an empty cost would store as its total.
    cost.iter()
        .filter(|(key, _)| {
            !matches!(
                key.as_str(),
                "total" | "estimated_without_cache" | "cache_read_savings" | "net_cache_impact"
            )
        })
        .fold(0.0, |total, (_, value)| total + value)
}

#[cfg(test)]
mod tests {
    use std::sync::LazyLock;

    use config::meta::model_pricing::PricingSource;

    use super::*;

    /// Built-in definitions, in `llm_pricing.json` form, for the models these tests price.
    pub(super) fn built_in_pricing() -> &'static [CachedModelPricing] {
        static ENTRIES: LazyLock<Vec<CachedModelPricing>> = LazyLock::new(|| {
            let definitions: Vec<ModelPricingDefinition> = json::from_str(
                r#"[
                {"name": "GPT-4o", "match_pattern": "(?i)gpt-4o(?:-\\d{4}[-\\d]*)?$",
                 "tiers": [{"name": "Default", "prices": {"input": 2.5e-06, "output": 1e-05}}]},
                {"name": "GPT-4o mini", "match_pattern": "(?i)gpt-4o-mini",
                 "tiers": [{"name": "Default", "prices": {"input": 1.5e-07, "output": 6e-07}}]},
                {"name": "Claude Sonnet 4.6", "match_pattern": "(?i)claude-sonnet-4-6",
                 "tiers": [
                    {"name": "Default", "prices": {"input": 3e-06, "output": 1.5e-05}},
                    {"name": "Extended Context (200k+)",
                     "condition": {"usage_key": "input", "operator": "gte", "value": 200000},
                     "prices": {"input": 6e-06, "output": 2.25e-05}}]},
                {"name": "DeepSeek V4 Pro", "match_pattern": "(?i)deepseek-v4-pro",
                 "tiers": [
                    {"name": "Off-Peak", "prices": {"input": 6.6e-07, "output": 1.98e-06}},
                    {"name": "Peak",
                     "utc_windows": [{"start_minute": 60, "end_minute": 240},
                                     {"start_minute": 360, "end_minute": 600}],
                     "prices": {"input": 1.32e-06, "output": 3.96e-06}}]}
            ]"#,
            )
            .unwrap();
            definitions
                .into_iter()
                .map(|mut definition| {
                    definition.enabled = true;
                    definition.source = PricingSource::BuiltIn;
                    CachedModelPricing {
                        compiled_regex: regex::Regex::new(&definition.match_pattern).unwrap(),
                        definition,
                    }
                })
                .collect()
        });
        &ENTRIES
    }

    #[test]
    fn test_process_span_removes_input_output_attrs() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.input.messages".to_string(),
            json::json!("[{\"role\":\"user\"}]"),
        );
        span_attrs.insert(
            "gen_ai.output.messages".to_string(),
            json::json!("[{\"role\":\"assistant\"}]"),
        );
        span_attrs.insert("user.id".to_string(), json::json!("user-123"));
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!("gpt-4"));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Enriched fields are emitted under canonical Gen-AI keys. The processor
        // re-inserts gen_ai.input.messages / gen_ai.output.messages with the
        // OO-condensed string form (overwriting the original structured value).
        assert!(span_attrs.contains_key(GenAiAttributes::INPUT_MESSAGES));
        assert!(span_attrs.contains_key(GenAiAttributes::OUTPUT_MESSAGES));
        assert!(span_attrs.contains_key(GenAiAttributes::OPERATION_NAME));
        assert!(span_attrs.contains_key(GenAiAttributes::RESPONSE_MODEL));

        // Other attributes should remain
        assert!(span_attrs.contains_key("user.id"));
        assert!(span_attrs.contains_key("gen_ai.request.model"));
    }

    #[test]
    fn test_process_span_extracts_provider_name() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!("gpt-4"));
        span_attrs.insert("gen_ai.provider.name".to_string(), json::json!("openai"));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Provider name should be extracted and added
        assert!(span_attrs.contains_key(GenAiAttributes::PROVIDER_NAME));
        assert_eq!(
            span_attrs.get(GenAiAttributes::PROVIDER_NAME).unwrap(),
            &json::json!("openai")
        );

        // Original provider attribute should remain
        assert!(span_attrs.contains_key("gen_ai.provider.name"));
    }

    #[test]
    fn test_process_span_emits_standard_agent_fields() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("gen_ai.agent.name".to_string(), json::json!("agent-a"));
        span_attrs.insert("gen_ai.agent.id".to_string(), json::json!("agent-1"));

        processor.process_span(&mut span_attrs, &HashMap::new(), None, &[]);

        assert_eq!(
            span_attrs.get(GenAiAttributes::AGENT_NAME),
            Some(&json::json!("agent-a"))
        );
        assert_eq!(
            span_attrs.get(GenAiAttributes::AGENT_ID),
            Some(&json::json!("agent-1"))
        );
    }

    #[test]
    fn attribution_fallbacks_fill_the_standard_keys_only_when_missing() {
        use config::meta::gen_ai::AttributionFields;
        let config = GenAiAgentMappingConfig {
            attribution_fields: AttributionFields {
                tenant: vec!["customer.org".to_string()],
                user: vec!["app.user".to_string()],
                feature: vec!["app.feature".to_string()],
            },
            ..Default::default()
        };
        let mut span = HashMap::from([
            ("app.user".to_string(), json::json!("u-1")),
            ("user.id".to_string(), json::json!("u-standard")),
            ("app.feature".to_string(), json::json!("")),
        ]);
        let resource = HashMap::from([("service_customer.org".to_string(), json::json!("acme"))]);
        apply_attribution_fallbacks(&mut span, &resource, &config);
        assert_eq!(span["tenant.id"], json::json!("acme"), "resource fallback");
        assert_eq!(
            span["user.id"],
            json::json!("u-standard"),
            "standard key wins"
        );
        assert!(
            !span.contains_key("feature.name"),
            "empty fallback is skipped"
        );
    }

    #[test]
    fn test_process_span_uses_configured_agent_mapping() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("custom.agent_name".to_string(), json::json!("agent-a"));
        span_attrs.insert("custom.agent_id".to_string(), json::json!("agent-1"));
        let config = GenAiAgentMappingConfig {
            agent_name_fields: vec!["custom.agent_name".to_string()],
            agent_id_fields: vec!["custom.agent_id".to_string()],
            ..Default::default()
        };

        processor.process_span_with_pricing_and_agent_mapping(
            &mut span_attrs,
            &HashMap::new(),
            None,
            &[],
            Some(&[]),
            SpanContext::default(),
            &config,
        );

        assert_eq!(
            span_attrs.get(GenAiAttributes::AGENT_NAME),
            Some(&json::json!("agent-a"))
        );
        assert_eq!(
            span_attrs.get(GenAiAttributes::AGENT_ID),
            Some(&json::json!("agent-1"))
        );
    }

    #[test]
    fn test_process_span_extracts_provider_from_system() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!("claude-3"));
        span_attrs.insert("gen_ai.system".to_string(), json::json!("anthropic"));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Provider name should be extracted from gen_ai.system
        assert!(span_attrs.contains_key(GenAiAttributes::SYSTEM));
        assert_eq!(
            span_attrs.get(GenAiAttributes::SYSTEM).unwrap(),
            &json::json!("anthropic")
        );
    }

    #[test]
    fn test_process_span_extracts_provider_from_vercel_ai() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("ai.model.id".to_string(), json::json!("gemini-pro"));
        span_attrs.insert("ai.model.provider".to_string(), json::json!("google"));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Provider name should be extracted from Vercel AI SDK attribute
        assert!(span_attrs.contains_key(GenAiAttributes::PROVIDER_NAME));
        assert_eq!(
            span_attrs.get(GenAiAttributes::PROVIDER_NAME).unwrap(),
            &json::json!("google")
        );
    }

    #[test]
    fn test_process_span_extracts_tool_fields() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("tool"));
        span_attrs.insert("gen_ai.tool.name".to_string(), json::json!("get_weather"));
        span_attrs.insert("gen_ai.tool.call.id".to_string(), json::json!("call_12345"));
        span_attrs.insert(
            "gen_ai.tool.call.arguments".to_string(),
            json::json!({"city": "San Francisco"}),
        );
        span_attrs.insert(
            "gen_ai.tool.call.result".to_string(),
            json::json!({"temperature": 72}),
        );

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Tool name should be extracted and added
        assert!(span_attrs.contains_key(GenAiAttributes::TOOL_NAME));
        assert_eq!(
            span_attrs.get(GenAiAttributes::TOOL_NAME).unwrap(),
            &json::json!("get_weather")
        );

        // Tool call ID should be extracted and added
        assert!(span_attrs.contains_key(GenAiAttributes::TOOL_CALL_ID));
        assert_eq!(
            span_attrs.get(GenAiAttributes::TOOL_CALL_ID).unwrap(),
            &json::json!("call_12345")
        );

        // Tool call arguments should be extracted and added
        assert!(span_attrs.contains_key(GenAiAttributes::TOOL_CALL_ARGUMENTS));
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::TOOL_CALL_ARGUMENTS)
                .unwrap(),
            &json::json!({"city": "San Francisco"})
        );

        // Tool call result should be extracted and added
        assert!(span_attrs.contains_key(GenAiAttributes::TOOL_CALL_RESULT));
        assert_eq!(
            span_attrs.get(GenAiAttributes::TOOL_CALL_RESULT).unwrap(),
            &json::json!({"temperature": 72})
        );

        // Original tool attributes should remain (except arguments and result which are
        // input/output)
        assert!(span_attrs.contains_key("gen_ai.tool.name"));
        assert!(span_attrs.contains_key("gen_ai.tool.call.id"));
    }

    #[test]
    fn test_process_span_extracts_langfuse_attributes() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("langfuse.observation.type".to_string(), json::json!("span"));
        span_attrs.insert(
            "langfuse.observation.input".to_string(),
            json::json!(r#"{"file_path": "/Users/test/file.md"}"#),
        );
        span_attrs.insert(
            "langfuse.observation.output".to_string(),
            json::json!("File content here..."),
        );
        span_attrs.insert(
            "langfuse.observation.metadata.tool.name".to_string(),
            json::json!("Read"),
        );
        span_attrs.insert(
            "langfuse.observation.metadata.tool.id".to_string(),
            json::json!("toolu_01T1Mfo98ePBYgoRXG3yPkWt"),
        );
        span_attrs.insert("operation_name".to_string(), json::json!("Tool: Read"));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Input/output should be extracted and added under Gen-AI keys
        assert!(span_attrs.contains_key(GenAiAttributes::INPUT_MESSAGES));
        assert_eq!(
            span_attrs.get(GenAiAttributes::INPUT_MESSAGES).unwrap(),
            &json::json!(r#"{"file_path": "/Users/test/file.md"}"#)
        );

        assert!(span_attrs.contains_key(GenAiAttributes::OUTPUT_MESSAGES));
        assert_eq!(
            span_attrs.get(GenAiAttributes::OUTPUT_MESSAGES).unwrap(),
            &json::json!("File content here...")
        );

        // Tool name and ID should be extracted
        assert!(span_attrs.contains_key(GenAiAttributes::TOOL_NAME));
        assert_eq!(
            span_attrs.get(GenAiAttributes::TOOL_NAME).unwrap(),
            &json::json!("Read")
        );

        assert!(span_attrs.contains_key(GenAiAttributes::TOOL_CALL_ID));
        assert_eq!(
            span_attrs.get(GenAiAttributes::TOOL_CALL_ID).unwrap(),
            &json::json!("toolu_01T1Mfo98ePBYgoRXG3yPkWt")
        );

        // Original input/output attributes should be removed
        assert!(!span_attrs.contains_key("langfuse.observation.input"));
        assert!(!span_attrs.contains_key("langfuse.observation.output"));

        // Tool metadata and other attributes should remain
        assert!(span_attrs.contains_key("langfuse.observation.metadata.tool.name"));
        assert!(span_attrs.contains_key("langfuse.observation.metadata.tool.id"));
        assert!(span_attrs.contains_key("langfuse.observation.type"));
        assert!(span_attrs.contains_key("operation_name"));
    }

    #[test]
    fn process_span_normalizes_structured_prompt_attribution() {
        let processor = OtelIngestionProcessor::new();
        let mut span_attrs = HashMap::from([
            (
                LangfuseAttributes::PROMPT_NAME.to_string(),
                json::json!("support-answer"),
            ),
            (
                LangfuseAttributes::PROMPT_VERSION.to_string(),
                json::json!("3"),
            ),
            (
                LangfuseAttributes::PROMPT_LABEL.to_string(),
                json::json!("production"),
            ),
            (
                "gen_ai.prompt.variable.customer".to_string(),
                json::json!("must-not-be-normalized"),
            ),
        ]);

        processor.process_span(&mut span_attrs, &HashMap::new(), None, &[]);

        assert_eq!(
            span_attrs.get(GenAiAttributes::PROMPT_NAME),
            Some(&json::json!("support-answer"))
        );
        assert_eq!(
            span_attrs.get(GenAiAttributes::PROMPT_VERSION),
            Some(&json::json!("3"))
        );
        assert_eq!(
            span_attrs.get(GenAiAttributes::PROMPT_LABEL),
            Some(&json::json!("production"))
        );
        assert_eq!(
            span_attrs.get("gen_ai.prompt.variable.customer"),
            Some(&json::json!("must-not-be-normalized"))
        );
        assert!(!span_attrs.contains_key("gen_ai_prompt_variable_customer"));
    }

    #[test]
    fn process_span_replaces_or_drops_raw_prompt_reference() {
        let processor = OtelIngestionProcessor::new();
        // Rejected by the extractor: a non-string name; the version is kept.
        let mut rejected = HashMap::from([
            (GenAiAttributes::PROMPT_NAME.to_string(), json::json!(42)),
            (
                GenAiAttributes::PROMPT_VERSION.to_string(),
                json::json!("latest"),
            ),
            (
                GenAiAttributes::PROMPT_LABEL.to_string(),
                json::json!("production"),
            ),
        ]);
        processor.process_span(&mut rejected, &HashMap::new(), None, &[]);
        assert!(!rejected.contains_key(GenAiAttributes::PROMPT_NAME));
        assert_eq!(
            rejected.get(GenAiAttributes::PROMPT_VERSION),
            Some(&json::json!("latest"))
        );
        assert_eq!(
            rejected.get(GenAiAttributes::PROMPT_LABEL),
            Some(&json::json!("production"))
        );

        // String versions are kept as strings, including numeric strings.
        let mut accepted = HashMap::from([
            (
                GenAiAttributes::PROMPT_NAME.to_string(),
                json::json!("support-answer"),
            ),
            (
                GenAiAttributes::PROMPT_VERSION.to_string(),
                json::json!("3"),
            ),
        ]);
        processor.process_span(&mut accepted, &HashMap::new(), None, &[]);
        assert_eq!(
            accepted.get(GenAiAttributes::PROMPT_VERSION),
            Some(&json::json!("3"))
        );
        assert_eq!(
            accepted.get(GenAiAttributes::PROMPT_NAME),
            Some(&json::json!("support-answer"))
        );
    }

    #[test]
    fn test_process_span_calculates_cost_from_tokens() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!("gpt-4o"));
        span_attrs.insert(
            "gen_ai.input.messages".to_string(),
            json::json!("[{\"role\":\"user\"}]"),
        );
        span_attrs.insert(
            "gen_ai.output.messages".to_string(),
            json::json!("[{\"role\":\"assistant\"}]"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(500));
        // No cost attributes provided

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Cost is emitted as individual scalar attributes per Gen-AI conventions.
        // gpt-4o: $2.50/1M input, $10.00/1M output
        // 1000 tokens input = 1000/1M * $2.50 = $0.0025
        // 500 tokens output = 500/1M * $10.00 = $0.005
        // Total = $0.0075
        assert_eq!(
            span_attrs
                .get(GenAiExtensions::USAGE_COST_INPUT)
                .and_then(|v| v.as_f64()),
            Some(0.0025)
        );
        assert_eq!(
            span_attrs
                .get(GenAiExtensions::USAGE_COST_OUTPUT)
                .and_then(|v| v.as_f64()),
            Some(0.005)
        );
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_COST)
                .and_then(|v| v.as_f64()),
            Some(0.0075)
        );
    }

    /// Nanoseconds since the epoch for a UTC clock time on 1970-01-01.
    fn nanos_at_utc(hour: u64, minute: u64) -> u64 {
        (hour * 3600 + minute * 60) * 1_000_000_000
    }

    fn deepseek_costs(span_start_nanos: u64) -> (f64, f64, f64) {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("deepseek-v4-pro"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(500));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span_at(
            &mut span_attrs,
            &resource_attrs,
            None,
            &events,
            span_start_nanos,
        );

        (
            span_attrs
                .get(GenAiExtensions::USAGE_COST_INPUT)
                .and_then(|v| v.as_f64())
                .unwrap(),
            span_attrs
                .get(GenAiExtensions::USAGE_COST_OUTPUT)
                .and_then(|v| v.as_f64())
                .unwrap(),
            span_attrs
                .get(GenAiAttributes::USAGE_COST)
                .and_then(|v| v.as_f64())
                .unwrap(),
        )
    }

    #[test]
    fn test_process_span_calculates_deepseek_cost_from_token_only_span() {
        // 12:00 UTC is outside DeepSeek's peak windows → off-peak: $0.66/$1.98 per 1M.
        let (input_cost, output_cost, total_cost) = deepseek_costs(nanos_at_utc(12, 0));

        assert!((input_cost - 0.00066).abs() < 1e-12);
        assert!((output_cost - 0.00099).abs() < 1e-12);
        assert!((total_cost - 0.00165).abs() < 1e-12);
    }

    #[test]
    fn test_process_span_uses_deepseek_peak_rate_during_peak_hours() {
        // 02:30 UTC falls in the 01:00-04:00 peak window → $1.32/$3.96 per 1M.
        let (input_cost, output_cost, total_cost) = deepseek_costs(nanos_at_utc(2, 30));

        assert!((input_cost - 0.00132).abs() < 1e-12);
        assert!((output_cost - 0.00198).abs() < 1e-12);
        assert!((total_cost - 0.0033).abs() < 1e-12);
    }

    #[test]
    fn test_process_span_deepseek_second_peak_window_and_gap() {
        // 07:00 UTC is inside the second peak window (06:00-10:00).
        let (peak_input, ..) = deepseek_costs(nanos_at_utc(7, 0));
        assert!((peak_input - 0.00132).abs() < 1e-12);

        // 05:00 UTC sits in the gap between the two peak windows → off-peak.
        let (gap_input, ..) = deepseek_costs(nanos_at_utc(5, 0));
        assert!((gap_input - 0.00066).abs() < 1e-12);

        // 04:00 UTC is the exclusive end of the first window → off-peak.
        let (edge_input, ..) = deepseek_costs(nanos_at_utc(4, 0));
        assert!((edge_input - 0.00066).abs() < 1e-12);

        // 01:00 UTC is the inclusive start of the first window → peak.
        let (start_input, ..) = deepseek_costs(nanos_at_utc(1, 0));
        assert!((start_input - 0.00132).abs() < 1e-12);
    }

    #[test]
    fn test_process_span_deepseek_missing_start_time_falls_back_to_unrestricted() {
        // A zero start_time_unix_nano means the payload carried no timestamp. It must not
        // be read as 1970-01-01 00:00 UTC, which would pin the span to whatever tier
        // covers UTC midnight; an unknown time falls back to the unrestricted tier.
        let (input_cost, output_cost, total_cost) = deepseek_costs(0);

        assert!((input_cost - 0.00066).abs() < 1e-12);
        assert!((output_cost - 0.00099).abs() < 1e-12);
        assert!((total_cost - 0.00165).abs() < 1e-12);
    }

    #[test]
    fn test_process_span_calculates_cost_for_claude_sonnet() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("claude-sonnet-4-6"),
        );
        span_attrs.insert(
            "gen_ai.input.messages".to_string(),
            json::json!("[{\"role\":\"user\"}]"),
        );
        span_attrs.insert(
            "gen_ai.output.messages".to_string(),
            json::json!("[{\"role\":\"assistant\"}]"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(50000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(10000));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Cost should be calculated with default tier (< 200k tokens)
        // claude-sonnet-4-6 default tier: $3.00/1M input, $15.00/1M output
        // 50000 tokens input = 50000/1M * $3.00 = $0.15
        // 10000 tokens output = 10000/1M * $15.00 = $0.15
        // Total = $0.30
        let input_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_INPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let output_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_OUTPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let total_cost = span_attrs
            .get(GenAiAttributes::USAGE_COST)
            .and_then(|v| v.as_f64())
            .unwrap();
        assert!((input_cost - 0.15).abs() < 1e-10);
        assert!((output_cost - 0.15).abs() < 1e-10);
        assert!((total_cost - 0.30).abs() < 1e-10);
    }

    #[test]
    fn test_process_span_calculates_cost_for_claude_sonnet_extended_context() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("claude-sonnet-4-6"),
        );
        span_attrs.insert(
            "gen_ai.input.messages".to_string(),
            json::json!("[{\"role\":\"user\"}]"),
        );
        span_attrs.insert(
            "gen_ai.output.messages".to_string(),
            json::json!("[{\"role\":\"assistant\"}]"),
        );
        // Extended context: > 200k tokens
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(250000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(10000));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Cost should be calculated with extended context tier
        // claude-sonnet-4-6 extended tier: $6.00/1M input, $22.50/1M output
        // 250000 tokens input = 250000/1M * $6.00 = $1.5
        // 10000 tokens output = 10000/1M * $22.50 = $0.225
        // Total = $1.725
        let input_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_INPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let output_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_OUTPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let total_cost = span_attrs
            .get(GenAiAttributes::USAGE_COST)
            .and_then(|v| v.as_f64())
            .unwrap();
        assert!((input_cost - 1.5).abs() < 1e-10);
        assert!((output_cost - 0.225).abs() < 1e-10);
        assert!((total_cost - 1.725).abs() < 1e-10);
    }

    #[test]
    fn test_process_span_preserves_existing_cost() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!("gpt-4o"));
        span_attrs.insert(
            "gen_ai.input.messages".to_string(),
            json::json!("[{\"role\":\"user\"}]"),
        );
        span_attrs.insert(
            "gen_ai.output.messages".to_string(),
            json::json!("[{\"role\":\"assistant\"}]"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(500));
        // Cost already provided
        span_attrs.insert("gen_ai.usage.cost".to_string(), json::json!(0.999));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Existing cost should be preserved (not recalculated)
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_COST)
                .and_then(|v| v.as_f64()),
            Some(0.999)
        );
    }

    fn chat_span(model: &str) -> HashMap<String, json::Value> {
        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!(model));
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(500));
        span_attrs
    }

    fn cost_status(span_attrs: &HashMap<String, json::Value>) -> Option<&str> {
        span_attrs
            .get(GenAiExtensions::USAGE_COST_STATUS)
            .and_then(|v| v.as_str())
    }

    #[test]
    fn test_unpriced_model_keeps_tokens_and_has_no_cost() {
        let processor = OtelIngestionProcessor::new();
        let mut span_attrs = chat_span("unknown-model-xyz-2024");
        // A client-sent zero is not a price either.
        span_attrs.insert("gen_ai.usage.cost".to_string(), json::json!(0));

        processor.process_span(&mut span_attrs, &HashMap::new(), None, &[]);

        assert_eq!(cost_status(&span_attrs), Some("unpriced"));
        assert!(!span_attrs.contains_key(GenAiAttributes::USAGE_COST));
        assert!(!span_attrs.contains_key(GenAiExtensions::USAGE_COST_INPUT));
        assert!(!span_attrs.contains_key(GenAiExtensions::USAGE_COST_OUTPUT));
        assert_eq!(
            span_attrs.get(GenAiAttributes::USAGE_TOTAL_TOKENS),
            Some(&json::json!(1500))
        );
    }

    #[test]
    fn test_approximate_match_keeps_cost_and_is_marked() {
        let processor = OtelIngestionProcessor::new();
        // `(?i)claude-sonnet-4-6` covers only the start of the dated name.
        let mut span_attrs = chat_span("claude-sonnet-4-6-20260101");

        processor.process_span(&mut span_attrs, &HashMap::new(), None, &[]);

        assert_eq!(cost_status(&span_attrs), Some("approximate"));
        let total = span_attrs
            .get(GenAiAttributes::USAGE_COST)
            .and_then(|v| v.as_f64())
            .unwrap();
        assert!((total - (1000.0 * 3e-06 + 500.0 * 1.5e-05)).abs() < 1e-12);
    }

    #[test]
    fn test_exact_match_and_client_cost_write_no_marker() {
        let processor = OtelIngestionProcessor::new();
        let mut exact = chat_span("gpt-4o");
        exact.insert(
            "gen_ai.usage.cost_status".to_string(),
            json::json!("unpriced"),
        );
        processor.process_span(&mut exact, &HashMap::new(), None, &[]);
        assert_eq!(cost_status(&exact), None);
        assert!(exact.contains_key(GenAiAttributes::USAGE_COST));

        let mut client_cost = chat_span("unknown-model-xyz-2024");
        client_cost.insert("gen_ai.usage.cost".to_string(), json::json!(0.25));
        processor.process_span(&mut client_cost, &HashMap::new(), None, &[]);
        assert_eq!(cost_status(&client_cost), None);
        assert_eq!(
            client_cost
                .get(GenAiAttributes::USAGE_COST)
                .and_then(|v| v.as_f64()),
            Some(0.25)
        );

        // The flattened spelling lands in the same column and must not survive either.
        let mut flattened = chat_span("gpt-4o");
        flattened.insert(COST_STATUS_COLUMN.to_string(), json::json!("unpriced"));
        processor.process_span(&mut flattened, &HashMap::new(), None, &[]);
        assert_eq!(cost_status(&flattened), None);
        assert!(!flattened.contains_key(COST_STATUS_COLUMN));
        assert!(flattened.contains_key(GenAiAttributes::USAGE_COST));

        // An ingest-set marker replaces a client-sent flattened one instead of colliding.
        let mut unpriced = chat_span("unknown-model-xyz-2024");
        unpriced.insert(COST_STATUS_COLUMN.to_string(), json::json!("approximate"));
        processor.process_span(&mut unpriced, &HashMap::new(), None, &[]);
        assert_eq!(cost_status(&unpriced), Some("unpriced"));
        assert!(!unpriced.contains_key(COST_STATUS_COLUMN));
    }

    #[test]
    fn test_process_span_rounds_computed_cost_float_noise() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("gpt-4o-mini"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(408));

        processor.process_span(&mut span_attrs, &HashMap::new(), None, &[]);

        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_COST)
                .and_then(|v| v.as_f64()),
            Some(0.00024495)
        );
    }

    #[test]
    fn test_process_span_keeps_client_reported_cost_unrounded() {
        let processor = OtelIngestionProcessor::new();
        let noisy = 0.000_244_949_999_999_999_96_f64;

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("gpt-4o-mini"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(408));
        span_attrs.insert(
            LangfuseAttributes::COST_DETAILS.to_string(),
            json::json!({ "input": noisy }),
        );

        processor.process_span(&mut span_attrs, &HashMap::new(), None, &[]);

        assert_eq!(
            span_attrs
                .get(GenAiExtensions::USAGE_COST_INPUT)
                .and_then(|v| v.as_f64()),
            Some(noisy)
        );
    }

    #[test]
    fn test_no_model_with_tokens_is_unpriced_without_tokens_unmarked() {
        let processor = OtelIngestionProcessor::new();
        let mut with_tokens = chat_span("x");
        with_tokens.remove("gen_ai.request.model");
        processor.process_span(&mut with_tokens, &HashMap::new(), None, &[]);
        assert_eq!(cost_status(&with_tokens), Some("unpriced"));
        assert!(!with_tokens.contains_key(GenAiAttributes::USAGE_COST));
        assert_eq!(
            with_tokens.get(GenAiAttributes::USAGE_TOTAL_TOKENS),
            Some(&json::json!(1500))
        );

        let mut no_tokens = HashMap::new();
        no_tokens.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        processor.process_span(&mut no_tokens, &HashMap::new(), None, &[]);
        assert_eq!(cost_status(&no_tokens), None);
        no_tokens.insert(
            "gen_ai.request.model".to_string(),
            json::json!("unknown-zero-usage"),
        );
        processor.process_span(&mut no_tokens, &HashMap::new(), None, &[]);
        assert_eq!(cost_status(&no_tokens), None);

        // A client-reported cost still wins over the missing model.
        let mut client_cost = chat_span("x");
        client_cost.remove("gen_ai.request.model");
        client_cost.insert("gen_ai.usage.cost".to_string(), json::json!(0.25));
        processor.process_span(&mut client_cost, &HashMap::new(), None, &[]);
        assert_eq!(cost_status(&client_cost), None);
    }

    fn zero_price_entry(model: &str) -> CachedModelPricing {
        use config::meta::model_pricing::PricingTierDefinition;

        let pattern = format!("^{model}$");
        CachedModelPricing {
            definition: ModelPricingDefinition {
                name: format!("{model} (muted)"),
                match_pattern: pattern.clone(),
                enabled: true,
                tiers: vec![PricingTierDefinition {
                    name: "Default".to_string(),
                    condition: None,
                    prices: HashMap::from([
                        ("input".to_string(), 0.0),
                        ("output".to_string(), 0.0),
                    ]),
                    utc_windows: Vec::new(),
                    rules: Vec::new(),
                    priority: 0,
                }],
                ..Default::default()
            },
            compiled_regex: regex::Regex::new(&pattern).unwrap(),
        }
    }

    #[test]
    fn test_exact_zero_price_with_tokens_is_marked_free() {
        let processor = OtelIngestionProcessor::new();
        let entries = vec![zero_price_entry("acme-internal-llm")];

        let mut muted = chat_span("acme-internal-llm");
        processor.process_span_with_pricing(&mut muted, &HashMap::new(), None, &[], &entries, 0);
        assert_eq!(cost_status(&muted), Some("free"));
        assert_eq!(
            muted
                .get(GenAiAttributes::USAGE_COST)
                .and_then(|v| v.as_f64()),
            Some(0.0)
        );

        // An exactly matched zero price is free even when no tokens were used.
        let mut no_tokens = HashMap::new();
        no_tokens.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        no_tokens.insert(
            "gen_ai.request.model".to_string(),
            json::json!("acme-internal-llm"),
        );
        processor.process_span_with_pricing(
            &mut no_tokens,
            &HashMap::new(),
            None,
            &[],
            &entries,
            0,
        );
        assert_eq!(cost_status(&no_tokens), Some("free"));
    }

    #[test]
    fn test_zero_token_span_of_priced_model_is_not_free() {
        let processor = OtelIngestionProcessor::new();
        let mut entry = zero_price_entry("acme-paid-llm");
        entry.definition.tiers[0].prices = HashMap::from([
            ("input".to_string(), 0.000001),
            ("output".to_string(), 0.000002),
        ]);
        let entries = vec![entry];

        let mut no_tokens = HashMap::new();
        no_tokens.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        no_tokens.insert(
            "gen_ai.request.model".to_string(),
            json::json!("acme-paid-llm"),
        );
        processor.process_span_with_pricing(
            &mut no_tokens,
            &HashMap::new(),
            None,
            &[],
            &entries,
            0,
        );
        assert_eq!(cost_status(&no_tokens), None);
        let total = get_f64(&no_tokens, GenAiAttributes::USAGE_COST).expect("cost stored");
        assert_eq!(total, 0.0);
        assert!(total.is_sign_positive(), "stored cost is -0.0");
    }

    #[test]
    fn test_pricing_disabled_writes_no_marker() {
        let processor = OtelIngestionProcessor::new();
        for model in [Some("unknown-model-xyz-2024"), Some("gpt-4o"), None] {
            let mut span_attrs = chat_span(model.unwrap_or("x"));
            if model.is_none() {
                span_attrs.remove("gen_ai.request.model");
            }
            processor.process_span_with_pricing_and_agent_mapping(
                &mut span_attrs,
                &HashMap::new(),
                None,
                &[],
                None,
                SpanContext::default(),
                &GenAiAgentMappingConfig::default(),
            );
            assert_eq!(cost_status(&span_attrs), None, "{model:?}");
            assert!(!span_attrs.contains_key(COST_STATUS_COLUMN), "{model:?}");
            // Tokens are still counted; nothing is priced.
            assert_eq!(
                span_attrs.get(GenAiAttributes::USAGE_TOTAL_TOKENS),
                Some(&json::json!(1500))
            );
            assert!(!span_attrs.contains_key(GenAiExtensions::USAGE_COST_INPUT));
        }
    }

    #[test]
    fn test_process_span_extracts_evaluation_scores() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!("gpt-4"));
        // Add evaluation attributes (OTEL format)
        span_attrs.insert(
            "llm.evaluation.quality_score".to_string(),
            json::json!(0.85),
        );
        span_attrs.insert("llm.evaluation.relevance".to_string(), json::json!(0.9));
        span_attrs.insert("llm.evaluation.completeness".to_string(), json::json!(0.8));
        span_attrs.insert(
            "llm.evaluation.tool_effectiveness".to_string(),
            json::json!(0.75),
        );
        span_attrs.insert("llm.evaluation.groundedness".to_string(), json::json!(0.88));
        span_attrs.insert("llm.evaluation.safety".to_string(), json::json!(0.95));
        span_attrs.insert("llm.evaluation.duration_ms".to_string(), json::json!(12.5));

        let resource_attrs = HashMap::new();
        let events = vec![];

        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Evaluation scores should be enriched with O2 prefix
        assert_eq!(
            span_attrs
                .get(O2Attributes::EVALUATION_QUALITY)
                .and_then(|v| v.as_f64()),
            Some(0.85)
        );
        assert_eq!(
            span_attrs
                .get(O2Attributes::EVALUATION_RELEVANCE)
                .and_then(|v| v.as_f64()),
            Some(0.9)
        );
        assert_eq!(
            span_attrs
                .get(O2Attributes::EVALUATION_COMPLETENESS)
                .and_then(|v| v.as_f64()),
            Some(0.8)
        );
        assert_eq!(
            span_attrs
                .get(O2Attributes::EVALUATION_TOOL_EFFECTIVENESS)
                .and_then(|v| v.as_f64()),
            Some(0.75)
        );
        assert_eq!(
            span_attrs
                .get(O2Attributes::EVALUATION_GROUNDEDNESS)
                .and_then(|v| v.as_f64()),
            Some(0.88)
        );
        assert_eq!(
            span_attrs
                .get(O2Attributes::EVALUATION_SAFETY)
                .and_then(|v| v.as_f64()),
            Some(0.95)
        );
        assert_eq!(
            span_attrs
                .get(O2Attributes::EVALUATION_DURATION_MS)
                .and_then(|v| v.as_f64()),
            Some(12.5)
        );
    }

    #[test]
    fn test_process_span_calculates_cost_with_zero_tokens() {
        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!("gpt-4o"));
        span_attrs.insert(
            "gen_ai.input.messages".to_string(),
            json::json!("[{\"role\":\"user\"}]"),
        );
        span_attrs.insert(
            "gen_ai.output.messages".to_string(),
            json::json!("[{\"role\":\"assistant\"}]"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(0));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(0));

        let resource_attrs = HashMap::new();
        let events = vec![];

        // we will recalculate the tokens first if it is zero, so the cost shouldn't be zero after
        // processing
        processor.process_span(&mut span_attrs, &resource_attrs, None, &events);

        // Cost should be calculated even with 0 tokens (tokens get re-estimated, result > 0)
        let input_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_INPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let output_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_OUTPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let total_cost = span_attrs
            .get(GenAiAttributes::USAGE_COST)
            .and_then(|v| v.as_f64())
            .unwrap();
        assert!(input_cost > 0.0);
        assert!(output_cost > 0.0);
        assert!(total_cost > 0.0);
    }

    #[test]
    fn test_process_span_with_user_defined_pricing() {
        use config::meta::model_pricing::{ModelPricingDefinition, PricingTierDefinition};

        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("my-custom-model-v1"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(500));
        span_attrs.insert(
            "gen_ai.input.messages".to_string(),
            json::json!("[{\"role\":\"user\",\"content\":\"hello\"}]"),
        );
        span_attrs.insert(
            "gen_ai.output.messages".to_string(),
            json::json!("[{\"role\":\"assistant\",\"content\":\"hi\"}]"),
        );

        let resource_attrs = HashMap::new();
        let events = vec![];

        // Create user-defined pricing entries with per-token prices
        // $5/1M input = 0.000005 per token, $20/1M output = 0.00002 per token
        let pricing_entries = vec![CachedModelPricing {
            definition: ModelPricingDefinition {
                name: "My Custom Model".to_string(),
                match_pattern: "(?i)^my-custom-model".to_string(),
                enabled: true,
                tiers: vec![PricingTierDefinition {
                    name: "Default".to_string(),
                    condition: None,
                    prices: std::collections::HashMap::from([
                        ("input".to_string(), 0.000005),
                        ("output".to_string(), 0.00002),
                    ]),
                    utc_windows: Vec::new(),
                    rules: Vec::new(),
                    priority: 0,
                }],
                ..Default::default()
            },
            compiled_regex: regex::Regex::new("(?i)^my-custom-model").unwrap(),
        }];

        processor.process_span_with_pricing(
            &mut span_attrs,
            &resource_attrs,
            None,
            &events,
            &pricing_entries,
            0,
        );

        // Cost should be calculated using user-defined pricing
        let input_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_INPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let output_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_OUTPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let total_cost = span_attrs
            .get(GenAiAttributes::USAGE_COST)
            .and_then(|v| v.as_f64())
            .unwrap();

        // 1000 tokens * $0.000005 = $0.005
        assert!((input_cost - 0.005).abs() < 1e-10);
        // 500 tokens * $0.00002 = $0.01
        assert!((output_cost - 0.01).abs() < 1e-10);
        assert!((total_cost - 0.015).abs() < 1e-10);
    }

    #[test]
    fn test_process_span_calculates_cache_cost_and_savings_without_double_counting() {
        use config::meta::model_pricing::{ModelPricingDefinition, PricingTierDefinition};

        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("cache-aware-model"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(100));
        span_attrs.insert(
            "gen_ai.usage.cache_read.input_tokens".to_string(),
            json::json!(700),
        );
        span_attrs.insert(
            "gen_ai.usage.cache_creation.input_tokens".to_string(),
            json::json!(100),
        );

        let pricing_entries = vec![CachedModelPricing {
            definition: ModelPricingDefinition {
                name: "Cache Aware".to_string(),
                match_pattern: "(?i)^cache-aware-model".to_string(),
                enabled: true,
                tiers: vec![PricingTierDefinition {
                    name: "Default".to_string(),
                    condition: None,
                    prices: std::collections::HashMap::from([
                        ("input".to_string(), 0.000001),
                        ("output".to_string(), 0.000002),
                        ("cache_read_input_tokens".to_string(), 0.0000001),
                        ("cache_creation_input_tokens".to_string(), 0.0000005),
                    ]),
                    utc_windows: Vec::new(),
                    rules: Vec::new(),
                    priority: 0,
                }],
                ..Default::default()
            },
            compiled_regex: regex::Regex::new("(?i)^cache-aware-model").unwrap(),
        }];

        processor.process_span_with_pricing(
            &mut span_attrs,
            &HashMap::new(),
            None,
            &[],
            &pricing_entries,
            0,
        );

        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_INPUT_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(1000)
        );
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_TOTAL_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(1100)
        );
        assert_eq!(
            span_attrs
                .get("gen_ai.usage.cache_read.input_tokens")
                .and_then(|v| v.as_i64()),
            Some(700)
        );
        assert_eq!(
            span_attrs
                .get("gen_ai.usage.cache_creation.input_tokens")
                .and_then(|v| v.as_i64()),
            Some(100)
        );
        let input_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_INPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let cache_read_cost = span_attrs
            .get("gen_ai.usage.cost.cache_read.input")
            .and_then(|v| v.as_f64())
            .unwrap();
        let cache_creation_cost = span_attrs
            .get("gen_ai.usage.cost.cache_creation.input")
            .and_then(|v| v.as_f64())
            .unwrap();
        let total_cost = span_attrs
            .get(GenAiAttributes::USAGE_COST)
            .and_then(|v| v.as_f64())
            .unwrap();
        assert!((input_cost - 0.0002).abs() < 1e-12);
        assert!((cache_read_cost - 0.00007).abs() < 1e-12);
        assert!((cache_creation_cost - 0.00005).abs() < 1e-12);
        assert!((total_cost - 0.00052).abs() < 1e-12);
        let estimated_without_cache = span_attrs
            .get("gen_ai.usage.cost.estimated_without_cache")
            .and_then(|v| v.as_f64())
            .unwrap();
        let cache_read_savings = span_attrs
            .get("gen_ai.usage.cost.cache_read_savings")
            .and_then(|v| v.as_f64())
            .unwrap();
        let net_cache_impact = span_attrs
            .get("gen_ai.usage.cost.net_cache_impact")
            .and_then(|v| v.as_f64())
            .unwrap();
        assert!((estimated_without_cache - 0.0012).abs() < 1e-12);
        assert!((cache_read_savings - 0.00063).abs() < 1e-12);
        assert!((net_cache_impact - 0.00068).abs() < 1e-12);
    }

    #[test]
    fn test_process_span_preserves_native_cache_miss_input_tokens() {
        use config::meta::model_pricing::{ModelPricingDefinition, PricingTierDefinition};

        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("native-cache-model"),
        );
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(100));
        span_attrs.insert(
            "gen_ai.usage.prompt_cache_hit_tokens".to_string(),
            json::json!(700),
        );
        span_attrs.insert(
            "gen_ai.usage.prompt_cache_miss_tokens".to_string(),
            json::json!(300),
        );

        let pricing_entries = vec![CachedModelPricing {
            definition: ModelPricingDefinition {
                name: "Native Cache".to_string(),
                match_pattern: "(?i)^native-cache-model".to_string(),
                enabled: true,
                tiers: vec![PricingTierDefinition {
                    name: "Default".to_string(),
                    condition: None,
                    prices: std::collections::HashMap::from([
                        ("input".to_string(), 0.000001),
                        ("output".to_string(), 0.000002),
                        ("cache_read_input_tokens".to_string(), 0.0000001),
                    ]),
                    utc_windows: Vec::new(),
                    rules: Vec::new(),
                    priority: 0,
                }],
                ..Default::default()
            },
            compiled_regex: regex::Regex::new("(?i)^native-cache-model").unwrap(),
        }];

        processor.process_span_with_pricing(
            &mut span_attrs,
            &HashMap::new(),
            None,
            &[],
            &pricing_entries,
            0,
        );

        // Stored input includes the cache: 300 misses + 700 hits.
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_INPUT_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(1000)
        );
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_TOTAL_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(1100)
        );
        assert_eq!(
            span_attrs
                .get("gen_ai.usage.cache_read.input_tokens")
                .and_then(|v| v.as_i64()),
            Some(700)
        );
        assert_eq!(
            span_attrs
                .get(GenAiExtensions::USAGE_COST_INPUT)
                .and_then(|v| v.as_f64()),
            Some(0.0003)
        );
    }

    #[test]
    fn test_process_span_prices_legacy_cached_tokens_as_additional_cache_read() {
        use config::meta::model_pricing::{ModelPricingDefinition, PricingTierDefinition};

        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("deepseek-v4-pro"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(13_890));
        span_attrs.insert(
            "gen_ai.usage.cached_tokens".to_string(),
            json::json!(49_920),
        );
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(381));

        let pricing_entries = vec![CachedModelPricing {
            definition: ModelPricingDefinition {
                name: "DeepSeek V4 Pro".to_string(),
                match_pattern: "(?i)^deepseek-v4-pro".to_string(),
                enabled: true,
                tiers: vec![PricingTierDefinition {
                    name: "Default".to_string(),
                    condition: None,
                    prices: std::collections::HashMap::from([
                        ("input".to_string(), 0.435 / 1_000_000.0),
                        ("output".to_string(), 0.87 / 1_000_000.0),
                        (
                            "cache_read_input_tokens".to_string(),
                            0.003625 / 1_000_000.0,
                        ),
                    ]),
                    utc_windows: Vec::new(),
                    rules: Vec::new(),
                    priority: 0,
                }],
                ..Default::default()
            },
            compiled_regex: regex::Regex::new("(?i)^deepseek-v4-pro").unwrap(),
        }];

        processor.process_span_with_pricing(
            &mut span_attrs,
            &HashMap::new(),
            None,
            &[],
            &pricing_entries,
            0,
        );

        let total_cost = span_attrs
            .get(GenAiAttributes::USAGE_COST)
            .and_then(|v| v.as_f64())
            .unwrap();
        let estimated_without_cache = span_attrs
            .get(GenAiExtensions::USAGE_COST_ESTIMATED_WITHOUT_CACHE)
            .and_then(|v| v.as_f64())
            .unwrap();
        let cache_read_savings = span_attrs
            .get(GenAiExtensions::USAGE_COST_CACHE_READ_SAVINGS)
            .and_then(|v| v.as_f64())
            .unwrap();

        // Stored input includes the cache: 13 890 uncached + 49 920 cached.
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_INPUT_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(63_810)
        );
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_TOTAL_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(64_191)
        );
        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(49_920)
        );
        assert!((total_cost - 0.00655458).abs() < 1e-8);
        assert!((estimated_without_cache - 0.02808882).abs() < 1e-8);
        assert!((cache_read_savings - 0.02153424).abs() < 1e-8);
    }

    #[test]
    fn test_process_span_user_pricing_takes_priority_over_builtin() {
        use config::meta::model_pricing::{ModelPricingDefinition, PricingTierDefinition};

        let processor = OtelIngestionProcessor::new();

        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        // gpt-4o has built-in pricing ($2.50/$10.00 per 1M)
        span_attrs.insert("gen_ai.request.model".to_string(), json::json!("gpt-4o"));
        span_attrs.insert(
            "gen_ai.usage.input_tokens".to_string(),
            json::json!(1_000_000),
        );
        span_attrs.insert(
            "gen_ai.usage.output_tokens".to_string(),
            json::json!(1_000_000),
        );
        span_attrs.insert(
            "gen_ai.input.messages".to_string(),
            json::json!("[{\"role\":\"user\",\"content\":\"hello\"}]"),
        );
        span_attrs.insert(
            "gen_ai.output.messages".to_string(),
            json::json!("[{\"role\":\"assistant\",\"content\":\"hi\"}]"),
        );

        let resource_attrs = HashMap::new();
        let events = vec![];

        // Override gpt-4o pricing with custom per-token prices: $1/1M input, $2/1M output
        let pricing_entries = vec![CachedModelPricing {
            definition: ModelPricingDefinition {
                name: "Custom GPT-4o".to_string(),
                match_pattern: "(?i)^gpt-4o".to_string(),
                enabled: true,
                tiers: vec![PricingTierDefinition {
                    name: "Default".to_string(),
                    condition: None,
                    prices: std::collections::HashMap::from([
                        ("input".to_string(), 0.000001),  // $1/1M
                        ("output".to_string(), 0.000002), // $2/1M
                    ]),
                    utc_windows: Vec::new(),
                    rules: Vec::new(),
                    priority: 0,
                }],
                ..Default::default()
            },
            compiled_regex: regex::Regex::new("(?i)^gpt-4o").unwrap(),
        }];

        processor.process_span_with_pricing(
            &mut span_attrs,
            &resource_attrs,
            None,
            &events,
            &pricing_entries,
            0,
        );

        let input_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_INPUT)
            .and_then(|v| v.as_f64())
            .unwrap();
        let output_cost = span_attrs
            .get(GenAiExtensions::USAGE_COST_OUTPUT)
            .and_then(|v| v.as_f64())
            .unwrap();

        // Should use custom pricing, not built-in
        // 1M * $0.000001 = $1.00 (not $2.50 from built-in)
        assert!((input_cost - 1.0).abs() < 1e-10);
        // 1M * $0.000002 = $2.00 (not $10.00 from built-in)
        assert!((output_cost - 2.0).abs() < 1e-10);
    }

    /// Input cost of a 1000-token "svc-tier-model" span under a Standard/Flex/EU definition.
    fn service_tier_input_cost(
        extra_attrs: &[(&str, &str)],
        resource_attrs: &[(&str, &str)],
    ) -> f64 {
        use config::meta::model_pricing::{PricingTierDefinition, RuleOp, TierRule};

        let processor = OtelIngestionProcessor::new();
        let mut span_attrs = HashMap::new();
        span_attrs.insert("gen_ai.operation.name".to_string(), json::json!("chat"));
        span_attrs.insert(
            "gen_ai.request.model".to_string(),
            json::json!("svc-tier-model"),
        );
        span_attrs.insert("gen_ai.usage.input_tokens".to_string(), json::json!(1000));
        span_attrs.insert("gen_ai.usage.output_tokens".to_string(), json::json!(0));
        for (k, v) in extra_attrs {
            span_attrs.insert(k.to_string(), json::json!(v));
        }
        let resource_attrs: HashMap<String, json::Value> = resource_attrs
            .iter()
            .map(|(k, v)| (k.to_string(), json::json!(v)))
            .collect();

        let tier =
            |name: &str, per_token: f64, keys: &[&str], values: &[&str]| PricingTierDefinition {
                name: name.to_string(),
                prices: HashMap::from([("input".to_string(), per_token)]),
                rules: if keys.is_empty() {
                    Vec::new()
                } else {
                    vec![TierRule::new(keys, RuleOp::In, values, None)]
                },
                ..Default::default()
            };
        let service_tier_keys = [
            "openai.response.service_tier",
            "openai.request.service_tier",
            "param.service_tier",
        ];
        let pricing_entries = vec![CachedModelPricing {
            definition: ModelPricingDefinition {
                name: "Svc Tier Model".to_string(),
                match_pattern: "(?i)^svc-tier-model".to_string(),
                enabled: true,
                tiers: vec![
                    tier("Standard", 0.000002, &[], &[]),
                    tier("Flex", 0.000001, &service_tier_keys, &["flex"]),
                    tier("EU", 0.000003, &["resource.cloud.region"], &["eu-west-1"]),
                ],
                ..Default::default()
            },
            compiled_regex: regex::Regex::new("(?i)^svc-tier-model").unwrap(),
        }];

        processor.process_span_with_pricing(
            &mut span_attrs,
            &resource_attrs,
            None,
            &[],
            &pricing_entries,
            0,
        );
        span_attrs
            .get(GenAiExtensions::USAGE_COST_INPUT)
            .and_then(|v| v.as_f64())
            .unwrap()
    }

    #[test]
    fn test_original_resource_key_inverts_ingestion_keys() {
        for raw in [
            "cloud.region",
            "attr_x",
            "attr_cloud.region",
            "name",
            "Name",
        ] {
            let stored = crate::traces::resource_attribute_key(raw.to_string());
            assert_eq!(original_resource_key(&stored), raw, "stored as {stored}");
        }
        assert_eq!(original_resource_key("service.name"), "service.name");
        assert_eq!(original_resource_key("service_attr_name"), "name");
    }

    #[test]
    fn test_pricing_context_reads_resource_attr_prefixed_key() {
        use config::meta::model_pricing::{PricingTierDefinition, RuleOp, TierRule};
        let definition = ModelPricingDefinition {
            tiers: vec![PricingTierDefinition {
                rules: vec![TierRule::new(
                    &["resource.attr_x"],
                    RuleOp::In,
                    &["v"],
                    None,
                )],
                ..Default::default()
            }],
            ..Default::default()
        };
        let resource = HashMap::from([("service_attr_x".to_string(), json::json!("v"))]);
        let ctx = pricing_context(&definition, &HashMap::new(), &resource, &HashMap::new());
        assert_eq!(ctx.get("resource.attr_x"), Some("v"));
        assert_eq!(ctx.get("resource.x"), None);
    }

    #[test]
    fn test_process_span_attribute_rule_pricing() {
        let close = |a: f64, b: f64| (a - b).abs() < 1e-12;
        assert!(close(service_tier_input_cost(&[], &[]), 0.002));
        assert!(close(
            service_tier_input_cost(&[("openai.request.service_tier", "flex")], &[]),
            0.001
        ));
        // gen_ai.request.* attributes also reach rules as extracted `param.*` entries.
        assert!(close(
            service_tier_input_cost(&[("gen_ai.request.service_tier", "flex")], &[]),
            0.001
        ));
        // The response tier is listed first in the rule keys, so it overrides the request.
        assert!(close(
            service_tier_input_cost(
                &[
                    ("openai.request.service_tier", "flex"),
                    ("openai.response.service_tier", "default"),
                ],
                &[]
            ),
            0.002
        ));
        // Ingestion keys resource attributes `service_<key>`; rules read `resource.<key>`.
        assert!(close(
            service_tier_input_cost(&[], &[("service_cloud.region", "eu-west-1")]),
            0.003
        ));
    }

    fn attrs(pairs: &[(&str, json::Value)]) -> HashMap<String, json::Value> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.clone()))
            .collect()
    }

    fn process_ctx(
        span_attrs: &mut HashMap<String, json::Value>,
        scope_name: Option<&str>,
        span: SpanContext<'_>,
        pricing: &[CachedModelPricing],
    ) {
        OtelIngestionProcessor::new().process_span_with_pricing_and_agent_mapping(
            span_attrs,
            &HashMap::new(),
            scope_name,
            &[],
            Some(pricing),
            span,
            &GenAiAgentMappingConfig::default(),
        );
    }

    fn get_i64(span_attrs: &HashMap<String, json::Value>, key: &str) -> Option<i64> {
        span_attrs.get(key).and_then(|v| v.as_i64())
    }

    fn get_f64(span_attrs: &HashMap<String, json::Value>, key: &str) -> Option<f64> {
        span_attrs.get(key).and_then(|v| v.as_f64())
    }

    fn get_str<'a>(span_attrs: &'a HashMap<String, json::Value>, key: &str) -> Option<&'a str> {
        span_attrs.get(key).and_then(|v| v.as_str())
    }

    #[test]
    fn test_vercel_ai5_generate_text_trace_prices_only_provider_call() {
        // ai@5 `generateText`: the wrapper span carries its single `doGenerate` child's usage.
        let mut wrapper = attrs(&[
            ("ai.operationId", json::json!("ai.generateText")),
            ("operation.name", json::json!("ai.generateText")),
            ("ai.model.id", json::json!("gpt-4o")),
            ("ai.model.provider", json::json!("openai.chat")),
            ("ai.prompt", json::json!(r#"{"prompt":"Say hello"}"#)),
            ("ai.response.text", json::json!("Hello!")),
            ("ai.usage.inputTokens", json::json!(30)),
            ("ai.usage.outputTokens", json::json!(12)),
            ("ai.usage.totalTokens", json::json!(42)),
        ]);
        let mut call = attrs(&[
            ("ai.operationId", json::json!("ai.generateText.doGenerate")),
            ("ai.model.id", json::json!("gpt-4o")),
            ("ai.model.provider", json::json!("openai.chat")),
            (
                "ai.prompt.messages",
                json::json!(r#"[{"role":"user","content":[{"type":"text","text":"Say hello"}]}]"#),
            ),
            ("ai.response.text", json::json!("Hello!")),
            ("ai.response.model", json::json!("gpt-4o-2024-08-06")),
            ("gen_ai.system", json::json!("openai.chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            ("gen_ai.response.model", json::json!("gpt-4o-2024-08-06")),
            ("gen_ai.usage.input_tokens", json::json!(30)),
            ("gen_ai.usage.output_tokens", json::json!(12)),
            ("ai.usage.inputTokens", json::json!(30)),
            ("ai.usage.outputTokens", json::json!(12)),
            ("ai.usage.totalTokens", json::json!(42)),
        ]);
        let pricing = built_in_pricing();
        process_ctx(
            &mut wrapper,
            Some("ai"),
            SpanContext {
                name: "ai.generateText",
                ..Default::default()
            },
            pricing,
        );
        process_ctx(
            &mut call,
            Some("ai"),
            SpanContext {
                name: "ai.generateText.doGenerate",
                ..Default::default()
            },
            pricing,
        );

        // Wrapper: a copy of the call's usage, so it stores none and is never counted or priced.
        assert_eq!(
            get_str(&wrapper, GenAiAttributes::OPERATION_NAME),
            Some("invoke_workflow")
        );
        assert_eq!(get_i64(&wrapper, GenAiAttributes::USAGE_INPUT_TOKENS), None);
        assert_eq!(
            get_i64(&wrapper, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            None
        );
        assert_eq!(
            get_str(&wrapper, GenAiExtensions::SPAN_ROLE),
            Some("wrapper")
        );
        assert_eq!(get_f64(&wrapper, GenAiAttributes::USAGE_COST), None);
        assert!(!wrapper.contains_key(GenAiExtensions::USAGE_COST_INPUT));

        // Provider call: priced from the provider usage (gpt-4o $2.50/$10.00 per 1M).
        assert_eq!(
            get_str(&call, GenAiAttributes::OPERATION_NAME),
            Some("chat")
        );
        assert_eq!(
            get_i64(&call, GenAiAttributes::USAGE_INPUT_TOKENS),
            Some(30)
        );
        assert_eq!(
            get_i64(&call, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            Some(12)
        );
        let cost = get_f64(&call, GenAiAttributes::USAGE_COST).unwrap();
        assert!(
            (cost - (30.0 * 2.5e-6 + 12.0 * 1e-5)).abs() < 1e-12,
            "{cost}"
        );
    }

    #[test]
    fn test_vercel_wrapper_identified_by_span_name_alone() {
        let mut wrapper = attrs(&[
            ("ai.model.id", json::json!("gpt-4o")),
            ("ai.prompt", json::json!(r#"{"prompt":"Say hello"}"#)),
            ("ai.response.text", json::json!("Hello!")),
        ]);
        process_ctx(
            &mut wrapper,
            Some("ai"),
            SpanContext {
                name: "ai.streamText",
                ..Default::default()
            },
            built_in_pricing(),
        );
        assert_eq!(
            get_str(&wrapper, GenAiAttributes::OPERATION_NAME),
            Some("invoke_workflow")
        );
        // A wrapper is never estimated: it reported no usage, so it stores none.
        assert_eq!(get_i64(&wrapper, GenAiAttributes::USAGE_INPUT_TOKENS), None);
        assert_eq!(
            get_i64(&wrapper, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            None
        );
        assert_eq!(get_f64(&wrapper, GenAiAttributes::USAGE_COST), None);
    }

    /// Anthropic-like per-1M prices: input $3, output $15, cache read $0.30, cache write $3.75.
    fn cache_pricing() -> Vec<CachedModelPricing> {
        use config::meta::model_pricing::PricingTierDefinition;
        vec![CachedModelPricing {
            definition: ModelPricingDefinition {
                name: "Claude Cache".to_string(),
                match_pattern: "(?i)^claude-cache".to_string(),
                enabled: true,
                tiers: vec![PricingTierDefinition {
                    name: "Default".to_string(),
                    condition: None,
                    prices: HashMap::from([
                        ("input".to_string(), 3e-6),
                        ("output".to_string(), 1.5e-5),
                        ("cache_read_input_tokens".to_string(), 3e-7),
                        ("cache_creation_input_tokens".to_string(), 3.75e-6),
                    ]),
                    utc_windows: Vec::new(),
                    rules: Vec::new(),
                    priority: 0,
                }],
                ..Default::default()
            },
            compiled_regex: regex::Regex::new("(?i)^claude-cache").unwrap(),
        }]
    }

    fn cached_cost(mut span_attrs: HashMap<String, json::Value>, scope: Option<&str>) -> f64 {
        let span_name = span_attrs
            .get("ai.operationId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        process_ctx(
            &mut span_attrs,
            scope,
            SpanContext {
                name: &span_name,
                ..Default::default()
            },
            &cache_pricing(),
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS),
            Some(700)
        );
        let cache_read_cost =
            get_f64(&span_attrs, GenAiExtensions::USAGE_COST_CACHE_READ_INPUT).unwrap();
        assert!((cache_read_cost - 700.0 * 3e-7).abs() < 1e-12);
        get_f64(&span_attrs, GenAiAttributes::USAGE_COST).unwrap()
    }

    // 200 uncached input + 100 output + 700 cache read (+ 100 cache write).
    const READ_ONLY_COST: f64 = 200.0 * 3e-6 + 100.0 * 1.5e-5 + 700.0 * 3e-7;
    const READ_WRITE_COST: f64 = READ_ONLY_COST + 100.0 * 3.75e-6;

    #[test]
    fn test_openinference_cache_tokens_priced_at_cache_rates() {
        // OpenInference's prompt count includes the cache details.
        let cost = cached_cost(
            attrs(&[
                ("openinference.span.kind", json::json!("LLM")),
                ("llm.model_name", json::json!("claude-cache")),
                ("llm.token_count.prompt", json::json!(1000)),
                ("llm.token_count.completion", json::json!(100)),
                (
                    "llm.token_count.prompt_details.cache_read",
                    json::json!(700),
                ),
                (
                    "llm.token_count.prompt_details.cache_write",
                    json::json!(100),
                ),
            ]),
            None,
        );
        assert!((cost - READ_WRITE_COST).abs() < 1e-12, "{cost}");
    }

    #[test]
    fn test_vercel_input_token_details_priced_at_cache_rates() {
        // ai@6+: inputTokens is the total including cache read and write.
        let cost = cached_cost(
            attrs(&[
                ("ai.operationId", json::json!("ai.generateText.doGenerate")),
                ("ai.model.id", json::json!("claude-cache")),
                ("ai.model.provider", json::json!("anthropic.messages")),
                ("ai.usage.inputTokens", json::json!(1000)),
                ("ai.usage.outputTokens", json::json!(100)),
                (
                    "ai.usage.inputTokenDetails.cacheReadTokens",
                    json::json!(700),
                ),
                (
                    "ai.usage.inputTokenDetails.cacheWriteTokens",
                    json::json!(100),
                ),
            ]),
            Some("ai"),
        );
        assert!((cost - READ_WRITE_COST).abs() < 1e-12, "{cost}");
    }

    #[test]
    fn test_vercel_cached_input_tokens_priced_per_provider_semantics() {
        // ai@5: Anthropic's inputTokens excludes cache reads, OpenAI's includes them.
        for (provider, input_tokens) in [("anthropic.messages", 200), ("openai.chat", 900)] {
            let cost = cached_cost(
                attrs(&[
                    ("ai.operationId", json::json!("ai.streamText.doStream")),
                    ("ai.model.id", json::json!("claude-cache")),
                    ("ai.model.provider", json::json!(provider)),
                    ("ai.usage.inputTokens", json::json!(input_tokens)),
                    ("ai.usage.outputTokens", json::json!(100)),
                    ("ai.usage.cachedInputTokens", json::json!(700)),
                ]),
                Some("ai"),
            );
            assert!((cost - READ_ONLY_COST).abs() < 1e-12, "{provider}: {cost}");
        }
    }

    #[test]
    fn test_langfuse_nested_cached_tokens_priced_at_cache_rates() {
        // langfuse.openai: OpenAI usage, prompt_tokens includes the nested cached_tokens.
        let usage = json::json!({
            "prompt_tokens": 900,
            "completion_tokens": 100,
            "total_tokens": 1000,
            "prompt_tokens_details": {"cached_tokens": 700}
        });
        let cost = cached_cost(
            attrs(&[
                ("langfuse.observation.type", json::json!("generation")),
                (
                    "langfuse.observation.model.name",
                    json::json!("claude-cache"),
                ),
                (
                    LangfuseAttributes::USAGE_DETAILS,
                    json::Value::String(usage.to_string()),
                ),
            ]),
            None,
        );
        assert!((cost - READ_ONLY_COST).abs() < 1e-12, "{cost}");
    }

    #[test]
    fn test_failed_call_without_usage_gets_no_tokens_cost_or_response_model() {
        let mut span_attrs = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            (
                "gen_ai.input.messages",
                json::json!(r#"[{"role":"user","content":"What is the capital of France?"}]"#),
            ),
        ]);
        process_ctx(
            &mut span_attrs,
            None,
            SpanContext {
                is_error: true,
                ..Default::default()
            },
            built_in_pricing(),
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_INPUT_TOKENS),
            Some(0)
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            Some(0)
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_TOTAL_TOKENS),
            Some(0)
        );
        assert_eq!(get_f64(&span_attrs, GenAiAttributes::USAGE_COST), Some(0.0));
        assert!(!span_attrs.contains_key(GenAiExtensions::USAGE_COST_INPUT));
        assert!(!span_attrs.contains_key(GenAiAttributes::RESPONSE_MODEL));
        assert_eq!(
            get_str(&span_attrs, GenAiAttributes::REQUEST_MODEL),
            Some("gpt-4o")
        );
    }

    #[test]
    fn test_failed_call_with_usage_is_still_priced() {
        let mut span_attrs = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            ("gen_ai.usage.input_tokens", json::json!(1000)),
            ("gen_ai.usage.output_tokens", json::json!(500)),
        ]);
        process_ctx(
            &mut span_attrs,
            None,
            SpanContext {
                is_error: true,
                ..Default::default()
            },
            built_in_pricing(),
        );
        assert_eq!(
            get_f64(&span_attrs, GenAiAttributes::USAGE_COST),
            Some(0.0075)
        );
        assert_eq!(
            get_str(&span_attrs, GenAiAttributes::RESPONSE_MODEL),
            Some("gpt-4o")
        );
    }

    #[test]
    fn test_successful_call_without_response_model_priced_from_request_model() {
        let mut span_attrs = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            ("gen_ai.usage.input_tokens", json::json!(1000)),
            ("gen_ai.usage.output_tokens", json::json!(500)),
        ]);
        process_ctx(
            &mut span_attrs,
            None,
            SpanContext::default(),
            built_in_pricing(),
        );
        assert_eq!(
            get_f64(&span_attrs, GenAiAttributes::USAGE_COST),
            Some(0.0075)
        );
        assert_eq!(
            get_str(&span_attrs, GenAiAttributes::RESPONSE_MODEL),
            Some("gpt-4o")
        );
    }

    #[test]
    fn test_embedding_without_usage_estimates_no_output_tokens() {
        let mut span_attrs = attrs(&[
            ("gen_ai.operation.name", json::json!("embeddings")),
            (
                "gen_ai.request.model",
                json::json!("text-embedding-3-small"),
            ),
            ("gen_ai.input.messages", json::json!("hello world")),
            (
                "gen_ai.output.messages",
                json::json!("[0.0123,-0.0456,0.0789,0.0101,-0.0112,0.0131]"),
            ),
        ]);
        process_ctx(
            &mut span_attrs,
            None,
            SpanContext::default(),
            built_in_pricing(),
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_INPUT_TOKENS),
            Some(pricing::calculate_token_count(
                "text-embedding-3-small",
                "hello world"
            ))
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            Some(0)
        );
    }

    #[test]
    fn test_chat_estimate_counts_message_text_only() {
        let question = "What is the capital of France?";
        let answer = "The capital of France is Paris.";
        let mut span_attrs = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            (
                "gen_ai.input.messages",
                json::json!(format!(
                    r#"[{{"role":"user","content":[{{"type":"text","text":"{question}"}}]}}]"#
                )),
            ),
            (
                "gen_ai.output.messages",
                json::json!(format!(
                    r#"[{{"role":"assistant","content":"{answer}","id":"msg_0123456789"}}]"#
                )),
            ),
        ]);
        process_ctx(
            &mut span_attrs,
            None,
            SpanContext::default(),
            built_in_pricing(),
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_INPUT_TOKENS),
            Some(pricing::calculate_token_count("gpt-4o", question))
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            Some(pricing::calculate_token_count("gpt-4o", answer))
        );
    }

    #[test]
    fn test_openinference_estimate_counts_message_text_only() {
        let question = "What is the capital of France?";
        let arguments = r#"{"city":"Paris"}"#;
        let mut span_attrs = attrs(&[
            ("openinference.span.kind", json::json!("LLM")),
            ("llm.model_name", json::json!("gpt-4o")),
            ("llm.input_messages.0.message.role", json::json!("user")),
            (
                "llm.input_messages.0.message.content",
                json::json!(question),
            ),
            (
                "llm.output_messages.0.message.role",
                json::json!("assistant"),
            ),
            (
                "llm.output_messages.0.message.tool_calls.0.tool_call.id",
                json::json!("call_0123456789"),
            ),
            (
                "llm.output_messages.0.message.tool_calls.0.tool_call.function.name",
                json::json!("get_weather"),
            ),
            (
                "llm.output_messages.0.message.tool_calls.0.tool_call.function.arguments",
                json::json!(arguments),
            ),
        ]);
        process_ctx(
            &mut span_attrs,
            None,
            SpanContext::default(),
            built_in_pricing(),
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_INPUT_TOKENS),
            Some(pricing::calculate_token_count("gpt-4o", question))
        );
        assert_eq!(
            get_i64(&span_attrs, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            Some(pricing::calculate_token_count("gpt-4o", arguments))
        );
    }

    /// One fixture per emitter bug fixed by the profiles; attributes as the cited SDK writes them.
    mod emitter_profiles {
        use super::*;

        fn run(
            pairs: &[(&str, json::Value)],
            scope: &str,
            name: &str,
            pricing: &[CachedModelPricing],
        ) -> HashMap<String, json::Value> {
            let mut span = attrs(pairs);
            process_ctx(
                &mut span,
                Some(scope),
                SpanContext {
                    name,
                    ..Default::default()
                },
                pricing,
            );
            span
        }

        /// Span attributes as a fixture lists them.
        type Pairs = Vec<(&'static str, json::Value)>;

        fn role(span: &HashMap<String, json::Value>) -> Option<&str> {
            get_str(span, GenAiExtensions::SPAN_ROLE)
        }

        fn cost(span: &HashMap<String, json::Value>) -> Option<f64> {
            get_f64(span, GenAiAttributes::USAGE_COST)
        }

        fn assert_close(actual: Option<f64>, expected: f64) {
            let actual = actual.expect("cost stored");
            assert!((actual - expected).abs() < 1e-12, "{actual} != {expected}");
        }

        /// Stored input includes cache; cache read 700 / write 100 priced at cache rates.
        fn assert_cache_split(span: &HashMap<String, json::Value>, input: i64) {
            assert_eq!(
                get_i64(span, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(input)
            );
            assert_eq!(
                get_i64(span, GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS),
                Some(700)
            );
            assert_eq!(
                get_i64(span, GenAiAttributes::USAGE_CACHE_CREATION_INPUT_TOKENS),
                Some(100)
            );
        }

        /// Price of `uncached` input + 100 output + 700 cache read + 100 cache write.
        fn cache_cost(uncached: f64) -> f64 {
            uncached * 3e-6 + 100.0 * 1.5e-5 + 700.0 * 3e-7 + 100.0 * 3.75e-6
        }

        /// A Claude Code span as its exporter writes it, under the default service name.
        fn claude_code(name: &str, pairs: &[(&str, json::Value)]) -> HashMap<String, json::Value> {
            claude_code_span(
                SpanContext {
                    name,
                    ..Default::default()
                },
                pairs,
            )
        }

        fn claude_code_span(
            context: SpanContext<'_>,
            pairs: &[(&str, json::Value)],
        ) -> HashMap<String, json::Value> {
            let mut span = attrs(pairs);
            OtelIngestionProcessor::new().process_span_with_pricing_and_agent_mapping(
                &mut span,
                &attrs(&[("service.name", json::json!("claude-code"))]),
                Some("com.anthropic.claude_code"),
                &[],
                Some(&cache_pricing()),
                context,
                &GenAiAgentMappingConfig::default(),
            );
            span
        }

        #[test]
        fn claude_code_model_call_is_priced_from_its_bare_string_counts() {
            // A v2.1 `claude_code.llm_request` span: counts are strings, input leaves cache out.
            let span = claude_code(
                "claude_code.llm_request",
                &[
                    ("span.type", json::json!("llm_request")),
                    ("model", json::json!("claude-cache[1m]")),
                    ("gen_ai.request.model", json::json!("claude-cache[1m]")),
                    ("query_source_safe", json::json!("sdk")),
                    ("input_tokens", json::json!("200")),
                    ("output_tokens", json::json!("100")),
                    ("cache_read_tokens", json::json!("700")),
                    ("cache_creation_tokens", json::json!("100")),
                    ("session.id", json::json!("sess-1")),
                ],
            );
            assert_eq!(
                get_str(&span, GenAiAttributes::OPERATION_NAME),
                Some("chat")
            );
            assert_eq!(role(&span), Some("call"));
            assert_cache_split(&span, 1000);
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_TOTAL_TOKENS),
                Some(1100)
            );
            assert_close(cost(&span), cache_cost(200.0));
            // `[1m]` is not part of the model id, so the price is not an approximate one.
            assert_eq!(get_str(&span, GenAiExtensions::USAGE_COST_STATUS), None);
            // The main session names no agent: it is the service.
            assert_eq!(
                get_str(&span, GenAiAttributes::AGENT_NAME),
                Some("claude-code")
            );
            assert_eq!(
                get_str(&span, GenAiExtensions::ROOT_AGENT_NAME),
                Some("claude-code")
            );
        }

        #[test]
        fn claude_code_subagent_spans_roll_up_to_the_main_agent() {
            let run_id = ("agent_id", json::json!("a3f2c1b4d5e6f7a80"));
            let call = claude_code(
                "claude_code.llm_request",
                &[
                    run_id.clone(),
                    ("model", json::json!("claude-cache")),
                    (
                        "query_source_safe",
                        json::json!("agent.builtin.general-purpose"),
                    ),
                    ("input_tokens", json::json!("5")),
                    ("output_tokens", json::json!("7")),
                ],
            );
            assert_eq!(
                get_str(&call, GenAiAttributes::AGENT_NAME),
                Some("general-purpose")
            );
            assert_eq!(
                get_str(&call, GenAiExtensions::ROOT_AGENT_NAME),
                Some("claude-code")
            );
            // The per-run id is not an agent id; it stays on the span under its own name.
            assert_eq!(get_str(&call, GenAiAttributes::AGENT_ID), None);
            assert_eq!(get_str(&call, GenAiExtensions::ROOT_AGENT_ID), None);
            assert_eq!(get_str(&call, "agent_id"), Some("a3f2c1b4d5e6f7a80"));

            let tool = claude_code(
                "claude_code.tool",
                &[
                    run_id,
                    ("tool_name", json::json!("Bash")),
                    ("gen_ai.tool.call.id", json::json!("toolu_01")),
                ],
            );
            assert_eq!(
                get_str(&tool, GenAiAttributes::OPERATION_NAME),
                Some("execute_tool")
            );
            assert_eq!(role(&tool), Some("other"));
            assert_eq!(get_str(&tool, GenAiAttributes::TOOL_NAME), Some("Bash"));
            // A subagent's tool span does not say which type of subagent ran it.
            assert_eq!(get_str(&tool, GenAiAttributes::AGENT_NAME), None);
            assert_eq!(get_str(&tool, GenAiAttributes::AGENT_ID), None);
            assert_eq!(
                get_str(&tool, GenAiExtensions::ROOT_AGENT_NAME),
                Some("claude-code")
            );
            assert_eq!(cost(&tool), None);

            let turn = claude_code("claude_code.interaction", &[]);
            assert_eq!(
                get_str(&turn, GenAiAttributes::OPERATION_NAME),
                Some("invoke_agent")
            );
            assert_eq!(role(&turn), Some("aggregate"));
            let wait = claude_code("claude_code.tool.blocked_on_user", &[]);
            assert_eq!(
                get_str(&wait, GenAiAttributes::OPERATION_NAME),
                Some("span")
            );
            assert_eq!(get_str(&wait, GenAiAttributes::AGENT_NAME), None);
        }

        #[test]
        fn claude_code_spec_counts_are_read_only_without_the_bare_counts() {
            // A span that reached us with the spec's counts only: their input includes cache.
            let mut pairs = vec![
                ("model", json::json!("claude-cache")),
                ("gen_ai.usage.input_tokens", json::json!(1000)),
                ("gen_ai.usage.output_tokens", json::json!(100)),
                ("gen_ai.usage.cache_read.input_tokens", json::json!(700)),
                ("gen_ai.usage.cache_write.input_tokens", json::json!(100)),
            ];
            let spec_only = claude_code("claude_code.llm_request", &pairs);
            assert_eq!(role(&spec_only), Some("call"));
            assert_cache_split(&spec_only, 1000);
            assert_close(cost(&spec_only), cache_cost(200.0));

            // v2.1.331+ sends both sets; the bare counts, Claude Code's own, give the same split.
            pairs.extend([
                ("input_tokens", json::json!("200")),
                ("output_tokens", json::json!("100")),
                ("cache_read_tokens", json::json!("700")),
                ("cache_creation_tokens", json::json!("100")),
            ]);
            let both = claude_code("claude_code.llm_request", &pairs);
            assert_cache_split(&both, 1000);
            assert_close(cost(&both), cache_cost(200.0));
        }

        #[test]
        fn claude_code_nested_custom_subagent_call_is_named_custom() {
            // v2.1.310+: a subagent spawned by another subagent also names its spawner's run.
            let call = claude_code(
                "claude_code.llm_request",
                &[
                    ("agent_id", json::json!("b7c1d2e3f4a5b6c70")),
                    ("parent_agent_id", json::json!("a3f2c1b4d5e6f7a80")),
                    ("model", json::json!("claude-cache")),
                    ("query_source_safe", json::json!("agent.custom")),
                    ("input_tokens", json::json!("5")),
                    ("output_tokens", json::json!("7")),
                ],
            );
            assert_eq!(role(&call), Some("call"));
            assert_eq!(get_str(&call, GenAiAttributes::AGENT_NAME), Some("custom"));
            assert_eq!(
                get_str(&call, GenAiExtensions::ROOT_AGENT_NAME),
                Some("claude-code")
            );
            assert_eq!(get_str(&call, GenAiAttributes::AGENT_ID), None);
            assert_eq!(get_str(&call, "agent_id"), Some("b7c1d2e3f4a5b6c70"));
            assert_eq!(get_str(&call, "parent_agent_id"), Some("a3f2c1b4d5e6f7a80"));
        }

        #[test]
        fn claude_code_hook_span_is_a_plain_span_under_the_root_agent() {
            let hook = claude_code(
                "claude_code.hook",
                &[
                    ("span.type", json::json!("hook")),
                    ("hook_event", json::json!("PreToolUse")),
                    ("hook_name", json::json!("PreToolUse:Write")),
                    ("num_hooks", json::json!("1")),
                ],
            );
            assert_eq!(
                get_str(&hook, GenAiAttributes::OPERATION_NAME),
                Some("span")
            );
            assert_eq!(role(&hook), Some("other"));
            assert_eq!(get_str(&hook, GenAiAttributes::AGENT_NAME), None);
            assert_eq!(get_str(&hook, GenAiAttributes::TOOL_NAME), None);
            assert_eq!(
                get_str(&hook, GenAiExtensions::ROOT_AGENT_NAME),
                Some("claude-code")
            );
            assert_eq!(get_i64(&hook, GenAiAttributes::USAGE_INPUT_TOKENS), None);
            assert_eq!(cost(&hook), None);
        }

        #[test]
        fn claude_code_agent_tool_span_belongs_to_the_agent_that_spawned() {
            // The Agent tool (legacy name Task) runs in the spawner; `subagent_type` names the
            // subagent it starts, not the span's owner.
            for tool_name in ["Agent", "Task"] {
                let pairs = [
                    ("tool_name", json::json!(tool_name)),
                    ("tool_use_id", json::json!("toolu_01")),
                    ("gen_ai.tool.call.id", json::json!("toolu_01")),
                    ("subagent_type", json::json!("Explore")),
                ];
                let tool = claude_code("claude_code.tool", &pairs);
                assert_eq!(
                    get_str(&tool, GenAiAttributes::OPERATION_NAME),
                    Some("execute_tool")
                );
                assert_eq!(role(&tool), Some("other"));
                assert_eq!(get_str(&tool, GenAiAttributes::TOOL_NAME), Some(tool_name));
                assert_eq!(
                    get_str(&tool, GenAiAttributes::AGENT_NAME),
                    Some("claude-code")
                );
                assert_eq!(
                    get_str(&tool, GenAiExtensions::ROOT_AGENT_NAME),
                    Some("claude-code")
                );
                assert_eq!(cost(&tool), None);

                // Spawned by a subagent: the span does not say which type of subagent.
                let mut nested = pairs.to_vec();
                nested.push(("agent_id", json::json!("a3f2c1b4d5e6f7a80")));
                let tool = claude_code("claude_code.tool", &nested);
                assert_eq!(get_str(&tool, GenAiAttributes::TOOL_NAME), Some(tool_name));
                assert_eq!(get_str(&tool, GenAiAttributes::AGENT_NAME), None);
                assert_eq!(get_str(&tool, GenAiAttributes::AGENT_ID), None);
            }
        }

        #[test]
        fn claude_code_failed_spans_store_no_invented_usage_or_price() {
            let failed = |name, pairs: &[(&str, json::Value)]| {
                claude_code_span(
                    SpanContext {
                        name,
                        is_error: true,
                        ..Default::default()
                    },
                    pairs,
                )
            };
            // The failure is on the tool's execution child, which carries no tool name.
            let execution = failed(
                "claude_code.tool.execution",
                &[
                    ("span.type", json::json!("tool.execution")),
                    ("tool_use_id", json::json!("toolu_01")),
                    ("gen_ai.tool.call.id", json::json!("toolu_01")),
                    ("success", json::json!("false")),
                    ("error", json::json!("ShellError")),
                    ("error_class", json::json!("ShellError")),
                ],
            );
            assert_eq!(
                get_str(&execution, GenAiAttributes::OPERATION_NAME),
                Some("span")
            );
            assert_eq!(role(&execution), Some("other"));
            assert_eq!(get_str(&execution, GenAiAttributes::TOOL_NAME), None);
            assert_eq!(get_str(&execution, GenAiAttributes::AGENT_NAME), None);
            assert_eq!(
                get_str(&execution, GenAiExtensions::ROOT_AGENT_NAME),
                Some("claude-code")
            );
            assert_eq!(
                get_i64(&execution, GenAiAttributes::USAGE_INPUT_TOKENS),
                None
            );
            assert_eq!(cost(&execution), None);
            assert_eq!(
                get_str(&execution, GenAiExtensions::USAGE_COST_STATUS),
                None
            );

            // A failed request reports no counts: a call with zero tokens and a zero cost.
            let request = failed(
                "claude_code.llm_request",
                &[
                    ("model", json::json!("claude-cache")),
                    ("gen_ai.request.model", json::json!("claude-cache")),
                    ("success", json::json!("false")),
                    ("error", json::json!("Overloaded")),
                    ("error_class", json::json!("server_overload")),
                    ("attempt", json::json!("3")),
                ],
            );
            assert_eq!(role(&request), Some("call"));
            assert_eq!(
                get_i64(&request, GenAiAttributes::USAGE_TOTAL_TOKENS),
                Some(0)
            );
            let total = cost(&request).expect("cost stored");
            assert_eq!(total, 0.0);
            assert!(total.is_sign_positive(), "stored cost is -0.0");
            assert_eq!(get_str(&request, GenAiExtensions::USAGE_COST_STATUS), None);
        }

        #[test]
        fn usage_is_a_lower_bound_of_its_cache_and_reasoning_and_never_overflows() {
            // A fully cached call: the explicit zero input is not a report, the cache is.
            let cached = claude_code(
                "claude_code.llm_request",
                &[
                    ("model", json::json!("claude-cache")),
                    ("input_tokens", json::json!("0")),
                    ("cache_read_tokens", json::json!("1000")),
                    ("output_tokens", json::json!("10")),
                ],
            );
            assert_eq!(
                get_i64(&cached, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(1000)
            );
            assert_eq!(
                get_i64(&cached, GenAiAttributes::USAGE_TOTAL_TOKENS),
                Some(1010)
            );
            // Output reported only as reasoning tokens.
            let reasoning = run(
                &[
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.usage.input_tokens", json::json!(5)),
                    ("gen_ai.usage.reasoning.output_tokens", json::json!(7)),
                ],
                "",
                "chat gpt-4o",
                built_in_pricing(),
            );
            assert_eq!(
                get_i64(&reasoning, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(7)
            );
            // Counts past the Int64 range saturate instead of wrapping or panicking.
            let huge = run(
                &[
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.usage.input_tokens", json::json!(i64::MAX)),
                    ("gen_ai.usage.output_tokens", json::json!(i64::MAX)),
                    (
                        "gen_ai.usage.cache_read.input_tokens",
                        json::json!(i64::MAX),
                    ),
                    ("gen_ai.usage.cache_creation.input_tokens", json::json!(5)),
                ],
                "",
                "chat gpt-4o",
                built_in_pricing(),
            );
            assert_eq!(
                get_i64(&huge, GenAiAttributes::USAGE_TOTAL_TOKENS),
                Some(i64::MAX)
            );
        }

        #[test]
        fn a_client_attribute_cannot_shadow_a_derived_column() {
            // Flattened spellings of derived keys collide with ingest's value in the stored column.
            let wrapper = run(
                &[
                    ("ai.operationId", json::json!("ai.generateText")),
                    ("gen_ai_usage_cost", json::json!(9.0)),
                    ("gen_ai_usage_input_tokens", json::json!(99)),
                    ("gen_ai_span_role", json::json!("call")),
                    ("gen_ai_root_agent_name", json::json!("spoofed")),
                    ("gen_ai_root_agent_id", json::json!("spoofed")),
                ],
                "ai",
                "ai.generateText",
                built_in_pricing(),
            );
            assert_eq!(role(&wrapper), Some("wrapper"));
            for column in [
                "gen_ai_usage_cost",
                "gen_ai_usage_input_tokens",
                "gen_ai_span_role",
                "gen_ai_root_agent_name",
                "gen_ai_root_agent_id",
            ] {
                assert!(!wrapper.contains_key(column), "{column}");
            }
            // A nested attribute that flattens to a derived column, checked on the stored record.
            let nested = run(
                &[
                    ("ai.operationId", json::json!("ai.generateText")),
                    (
                        "gen_ai.usage",
                        json::json!({ "cost": 9.0, "Input_Tokens": 99, "note": "kept" }),
                    ),
                ],
                "ai",
                "ai.generateText",
                built_in_pricing(),
            );
            let record =
                config::utils::flatten::flatten(json::Value::Object(nested.into_iter().collect()))
                    .unwrap();
            assert!(record.get("gen_ai_usage_cost").is_none());
            assert!(record.get("gen_ai_usage_input_tokens").is_none());
            assert_eq!(record.get("gen_ai_usage_note"), Some(&json::json!("kept")));
            // Other spellings of the same columns, and a root nobody derived.
            let plain = run(
                &[
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    ("gen_ai.root_agent.name", json::json!("spoofed")),
                    ("Gen_AI.Usage.Input_Tokens", json::json!(99)),
                ],
                "",
                "chat gpt-4o",
                built_in_pricing(),
            );
            assert!(!plain.contains_key("gen_ai.root_agent.name"));
            assert!(!plain.contains_key("Gen_AI.Usage.Input_Tokens"));
            assert_eq!(
                get_i64(&plain, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(0)
            );
        }

        #[test]
        fn a_span_stores_the_stable_id_of_its_root_agent() {
            let stored = |resource: &[(&str, json::Value)], agent_id: &str| {
                let mut span = attrs(&[
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    ("gen_ai.agent.name", json::json!("researcher")),
                    ("gen_ai.agent.id", json::json!(agent_id)),
                ]);
                OtelIngestionProcessor::new().process_span_with_pricing_and_agent_mapping(
                    &mut span,
                    &attrs(resource),
                    None,
                    &[],
                    Some(built_in_pricing()),
                    SpanContext::default(),
                    &GenAiAgentMappingConfig::default(),
                );
                let field = |key: &str| get_str(&span, key).map(str::to_string);
                (
                    field(GenAiAttributes::AGENT_ID),
                    field(GenAiExtensions::ROOT_AGENT_NAME),
                    field(GenAiExtensions::ROOT_AGENT_ID),
                )
            };
            let named = |value: &str| Some(value.to_string());

            // A flat agent is its own root: two agents sharing a name stay apart by id.
            assert_eq!(
                stored(&[], "asst_1"),
                (named("asst_1"), named("researcher"), named("asst_1"))
            );
            assert_eq!(
                stored(&[], "asst_2"),
                (named("asst_2"), named("researcher"), named("asst_2"))
            );
            // A subagent's span carries its main agent's id beside its own.
            let main_agent = [
                ("gen_ai.main_agent.name", json::json!("orchestrator")),
                ("gen_ai.main_agent.id", json::json!("asst_main")),
            ];
            assert_eq!(
                stored(&main_agent, "asst_1"),
                (named("asst_1"), named("orchestrator"), named("asst_main"))
            );
        }

        #[test]
        fn a_fully_cached_call_is_not_charged_for_an_estimated_prompt() {
            let prompt = "word ".repeat(3000);
            let span = claude_code(
                "claude_code.llm_request",
                &[
                    ("model", json::json!("claude-cache")),
                    ("gen_ai.input.messages", json::json!(prompt)),
                    ("input_tokens", json::json!("0")),
                    ("cache_read_tokens", json::json!("1000")),
                    ("output_tokens", json::json!("10")),
                ],
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(1000)
            );
            assert_close(cost(&span), 1000.0 * 3e-7 + 10.0 * 1.5e-5);
        }

        #[test]
        fn langfuse_details_supplement_native_counts_without_overwriting_them() {
            let span = run(
                &[
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    ("gen_ai.usage.total_tokens", json::json!(15)),
                    (
                        "langfuse.observation.usage_details",
                        json::json!({ "input": 10, "output": 5 }),
                    ),
                ],
                "",
                "chat gpt-4o",
                built_in_pricing(),
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(10)
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(5)
            );
            assert_close(cost(&span), 10.0 * 2.5e-6 + 5.0 * 1e-5);
        }

        #[test]
        fn native_and_langfuse_counts_merge_field_by_field_in_the_inputs_convention() {
            let details = json::json!({
                "input": 200, "output": 100, "input_cache_read": 700, "input_cache_creation": 100
            });
            // A native cache miss alone; a native count that includes its cache; a native
            // miss and write with Langfuse supplying only the read.
            let natives: [Pairs; 3] = [
                vec![("gen_ai.usage.input_tokens", json::json!(200))],
                vec![
                    ("gen_ai.usage.input_tokens", json::json!(1000)),
                    ("gen_ai.usage.cache_read.input_tokens", json::json!(700)),
                ],
                vec![
                    ("gen_ai.usage.input_tokens", json::json!(200)),
                    ("gen_ai.usage.cache_creation.input_tokens", json::json!(100)),
                ],
            ];
            for native in natives {
                let mut pairs = vec![
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("claude-cache-x")),
                    ("gen_ai.usage.output_tokens", json::json!(100)),
                    ("langfuse.observation.usage_details", details.clone()),
                ];
                pairs.extend(native);
                let span = run(&pairs, "", "chat claude-cache-x", &cache_pricing());
                assert_cache_split(&span, 1000);
                assert_close(cost(&span), cache_cost(200.0));
            }
        }

        #[test]
        fn claude_code_counts_are_authoritative_over_conflicting_langfuse_details() {
            let span = claude_code(
                "claude_code.llm_request",
                &[
                    ("model", json::json!("claude-cache")),
                    ("input_tokens", json::json!("200")),
                    ("cache_read_tokens", json::json!("700")),
                    ("cache_creation_tokens", json::json!("100")),
                    ("output_tokens", json::json!("100")),
                    (
                        "langfuse.observation.usage_details",
                        json::json!({
                            "input": 400, "output": 160,
                            "input_cache_read": 700, "input_cache_creation": 100
                        }),
                    ),
                ],
            );
            assert_cache_split(&span, 1000);
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(100)
            );
            assert_close(cost(&span), cache_cost(200.0));
        }

        #[test]
        fn a_zero_input_total_does_not_hide_the_reported_cache_miss() {
            for input_total in [None, Some(0)] {
                let mut pairs = vec![
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("claude-cache-x")),
                    ("gen_ai.usage.output_tokens", json::json!(100)),
                    ("gen_ai.usage.prompt_cache_hit_tokens", json::json!(700)),
                    ("gen_ai.usage.prompt_cache_miss_tokens", json::json!(300)),
                ];
                if let Some(total) = input_total {
                    pairs.push(("gen_ai.usage.input_tokens", json::json!(total)));
                }
                let span = run(&pairs, "", "chat claude-cache-x", &cache_pricing());
                assert_eq!(
                    get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                    Some(1000),
                    "{input_total:?}"
                );
                assert_close(cost(&span), 300.0 * 3e-6 + 100.0 * 1.5e-5 + 700.0 * 3e-7);
            }
        }

        #[test]
        fn a_total_that_needs_the_rebuilt_langfuse_output_settles_the_input_convention() {
            let span = run(
                &[
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("claude-cache-x")),
                    ("gen_ai.usage.input_tokens", json::json!(300)),
                    ("gen_ai.usage.cache_creation.input_tokens", json::json!(100)),
                    ("gen_ai.usage.total_tokens", json::json!(450)),
                    (
                        "langfuse.observation.usage_details",
                        json::json!({
                            "input": 300, "input_cache_creation": 100,
                            "output": 20, "output_audio": 30
                        }),
                    ),
                ],
                "",
                "chat claude-cache-x",
                &cache_pricing(),
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(400)
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(50)
            );
            assert_close(cost(&span), 300.0 * 3e-6 + 50.0 * 1.5e-5 + 100.0 * 3.75e-6);
        }

        #[test]
        fn a_fully_cached_call_is_all_cache_read_for_every_profile() {
            let langfuse = |details: json::Value| -> Pairs {
                vec![
                    ("langfuse.observation.type", json::json!("generation")),
                    (
                        "langfuse.observation.model.name",
                        json::json!("claude-cache-x"),
                    ),
                    (
                        "langfuse.observation.usage_details",
                        json::Value::String(details.to_string()),
                    ),
                ]
            };
            let cases: Vec<(&str, &str, &str, Pairs)> = vec![
                (
                    "semconv",
                    "",
                    "chat claude-cache-x",
                    vec![
                        ("gen_ai.operation.name", json::json!("chat")),
                        ("gen_ai.request.model", json::json!("claude-cache-x")),
                        ("gen_ai.usage.input_tokens", json::json!(700)),
                        ("gen_ai.usage.output_tokens", json::json!(100)),
                        ("gen_ai.usage.cache_read.input_tokens", json::json!(700)),
                    ],
                ),
                // Anthropic's raw input excludes the cache, so a fully cached prompt reports 0.
                (
                    "pipecat",
                    "pipecat",
                    "llm",
                    vec![
                        ("gen_ai.operation.name", json::json!("chat")),
                        ("gen_ai.provider.name", json::json!("anthropic")),
                        ("gen_ai.request.model", json::json!("claude-cache-sonnet")),
                        ("gen_ai.usage.input_tokens", json::json!(0)),
                        ("gen_ai.usage.output_tokens", json::json!(100)),
                        ("gen_ai.usage.cache_read.input_tokens", json::json!(700)),
                    ],
                ),
                (
                    "openinference raw counts",
                    "openinference.instrumentation.agno",
                    "Claude.invoke",
                    vec![
                        ("openinference.span.kind", json::json!("LLM")),
                        ("llm.provider", json::json!("anthropic")),
                        ("llm.model_name", json::json!("claude-cache-sonnet-4")),
                        ("llm.token_count.prompt", json::json!(0)),
                        ("llm.token_count.completion", json::json!(100)),
                        (
                            "llm.token_count.prompt_details.cache_read",
                            json::json!(700),
                        ),
                    ],
                ),
                (
                    "openinference",
                    "openinference.instrumentation.anthropic",
                    "Messages",
                    vec![
                        ("openinference.span.kind", json::json!("LLM")),
                        ("llm.provider", json::json!("anthropic")),
                        ("llm.model_name", json::json!("claude-cache-sonnet-4")),
                        ("llm.token_count.prompt", json::json!(700)),
                        ("llm.token_count.completion", json::json!(100)),
                        (
                            "llm.token_count.prompt_details.cache_read",
                            json::json!(700),
                        ),
                    ],
                ),
                (
                    "vercel v7 input details",
                    "ai",
                    "ai.generateText.doGenerate",
                    vec![
                        ("ai.operationId", json::json!("ai.generateText.doGenerate")),
                        ("ai.model.id", json::json!("claude-cache")),
                        ("ai.model.provider", json::json!("anthropic.messages")),
                        ("ai.usage.inputTokens", json::json!(700)),
                        ("ai.usage.outputTokens", json::json!(100)),
                        (
                            "ai.usage.inputTokenDetails.cacheReadTokens",
                            json::json!(700),
                        ),
                    ],
                ),
                (
                    "vercel v5 anthropic",
                    "ai",
                    "ai.streamText.doStream",
                    vec![
                        ("ai.operationId", json::json!("ai.streamText.doStream")),
                        ("ai.model.id", json::json!("claude-cache")),
                        ("ai.model.provider", json::json!("anthropic.messages")),
                        ("ai.usage.inputTokens", json::json!(0)),
                        ("ai.usage.outputTokens", json::json!(100)),
                        ("ai.usage.cachedInputTokens", json::json!(700)),
                    ],
                ),
                (
                    "vercel v5 openai",
                    "ai",
                    "ai.streamText.doStream",
                    vec![
                        ("ai.operationId", json::json!("ai.streamText.doStream")),
                        ("ai.model.id", json::json!("claude-cache")),
                        ("ai.model.provider", json::json!("openai.chat")),
                        ("ai.usage.inputTokens", json::json!(700)),
                        ("ai.usage.outputTokens", json::json!(100)),
                        ("ai.usage.cachedInputTokens", json::json!(700)),
                    ],
                ),
                (
                    "voltagent",
                    emitter::VOLTAGENT_SCOPE,
                    "llm:streamText",
                    vec![
                        ("span.type", json::json!("llm")),
                        ("entity.type", json::json!("agent")),
                        ("llm.operation", json::json!("streamText")),
                        ("llm.model", json::json!("claude-cache-x")),
                        ("llm.provider", json::json!("anthropic")),
                        ("llm.usage.prompt_tokens", json::json!(0)),
                        ("llm.usage.completion_tokens", json::json!(100)),
                        ("llm.usage.cached_tokens", json::json!(700)),
                    ],
                ),
                (
                    "langfuse openai shape",
                    "langfuse-sdk",
                    "generation",
                    langfuse(json::json!({
                        "prompt_tokens": 700, "completion_tokens": 100,
                        "prompt_tokens_details": {"cached_tokens": 700}
                    })),
                ),
                (
                    "langfuse langchain shape",
                    "langfuse-sdk",
                    "generation",
                    langfuse(json::json!({
                        "input": 0, "output": 100, "input_cache_read": 700
                    })),
                ),
                (
                    "langfuse anthropic shape",
                    "langfuse-sdk",
                    "generation",
                    langfuse(json::json!({
                        "input_tokens": 0, "output_tokens": 100, "cache_read_input_tokens": 700
                    })),
                ),
            ];
            for (label, scope, name, pairs) in cases {
                let span = run(&pairs, scope, name, &cache_pricing());
                assert_eq!(role(&span), Some("call"), "{label}");
                assert_eq!(
                    get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                    Some(700),
                    "{label}"
                );
                assert_eq!(
                    get_i64(&span, GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS),
                    Some(700),
                    "{label}"
                );
                assert_close(cost(&span), 100.0 * 1.5e-5 + 700.0 * 3e-7);
            }
        }

        #[test]
        fn a_native_zero_is_not_replaced_by_langfuse_details() {
            let span = claude_code(
                "claude_code.llm_request",
                &[
                    ("model", json::json!("claude-cache")),
                    ("input_tokens", json::json!("200")),
                    ("cache_read_tokens", json::json!("700")),
                    ("cache_creation_tokens", json::json!("0")),
                    ("output_tokens", json::json!("100")),
                    (
                        "langfuse.observation.usage_details",
                        json::json!({
                            "input": 400, "output": 160,
                            "input_cache_read": 700, "input_cache_creation": 100
                        }),
                    ),
                ],
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(900)
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_CACHE_CREATION_INPUT_TOKENS),
                None
            );
            assert_close(cost(&span), 200.0 * 3e-6 + 100.0 * 1.5e-5 + 700.0 * 3e-7);
        }

        #[test]
        fn input_borrowed_from_langfuse_keeps_its_own_cache_convention() {
            // The native cache count is outside an input it did not report; Langfuse's OpenAI
            // input includes the cache.
            let span = run(
                &[
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("claude-cache-x")),
                    ("gen_ai.usage.cached_tokens", json::json!(700)),
                    (
                        "langfuse.observation.usage_details",
                        json::json!({ "prompt_tokens": 1000, "completion_tokens": 100 }),
                    ),
                ],
                "",
                "chat claude-cache-x",
                &cache_pricing(),
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(1000)
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS),
                Some(700)
            );
            assert_close(cost(&span), 300.0 * 3e-6 + 100.0 * 1.5e-5 + 700.0 * 3e-7);
        }

        #[test]
        fn langfuse_output_parts_survive_the_merge_with_native_counts() {
            let details = json::json!({
                "input": 10, "output": 20, "output_audio": 40, "output_reasoning": 5
            });
            let span_with = |native: (&'static str, json::Value)| {
                run(
                    &[
                        ("gen_ai.operation.name", json::json!("chat")),
                        ("gen_ai.request.model", json::json!("gpt-4o")),
                        native,
                        ("langfuse.observation.usage_details", details.clone()),
                    ],
                    "",
                    "chat gpt-4o",
                    built_in_pricing(),
                )
            };
            // Native reasoning 7 replaces Langfuse's 5; base 20 and audio 40 are kept.
            let rebuilt = span_with(("gen_ai.usage.reasoning.output_tokens", json::json!(7)));
            assert_eq!(
                get_i64(&rebuilt, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(67)
            );
            assert_close(cost(&rebuilt), 10.0 * 2.5e-6 + 67.0 * 1e-5);
            // A native output total wins; the audio it lacks stays a lower bound.
            let bounded = span_with(("gen_ai.usage.output_tokens", json::json!(30)));
            assert_eq!(
                get_i64(&bounded, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(45)
            );
        }

        #[test]
        fn disjoint_reasoning_and_audio_counts_add_up_to_the_output() {
            let mut pairs = vec![
                ("gen_ai.operation.name", json::json!("chat")),
                ("gen_ai.request.model", json::json!("gpt-4o")),
                ("gen_ai.usage.reasoning.output_tokens", json::json!(7)),
                (
                    "langfuse.observation.usage_details",
                    json::json!({ "input": 10, "output_audio": 40 }),
                ),
            ];
            let silent = run(&pairs, "", "chat gpt-4o", built_in_pricing());
            assert_eq!(
                get_i64(&silent, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(47)
            );
            assert_close(cost(&silent), 10.0 * 2.5e-6 + 47.0 * 1e-5);
            // A visible answer is estimated, with both hidden parts on top.
            pairs.push((
                "gen_ai.input.messages",
                json::json!("What is the quick fox?"),
            ));
            pairs.push((
                "gen_ai.output.messages",
                json::json!("The quick brown fox jumps over the lazy dog again and again"),
            ));
            let spoken = run(&pairs, "", "chat gpt-4o", built_in_pricing());
            assert!(get_i64(&spoken, GenAiAttributes::USAGE_OUTPUT_TOKENS).unwrap() > 47 + 5);
        }

        #[test]
        fn langfuse_output_details_without_an_output_count_bound_the_output() {
            for typed in [false, true] {
                let mut pairs = vec![
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    (
                        "langfuse.observation.usage_details",
                        json::json!({ "input": 10, "output_audio": 40 }),
                    ),
                ];
                if typed {
                    pairs.push(("langfuse.observation.type", json::json!("generation")));
                }
                // No output text: the audio tokens are the whole output, and are priced.
                let silent = run(&pairs, "", "chat gpt-4o", built_in_pricing());
                assert_eq!(
                    get_i64(&silent, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                    Some(40),
                    "typed={typed}"
                );
                assert_close(cost(&silent), 10.0 * 2.5e-6 + 40.0 * 1e-5);
                // A visible answer is still estimated, on top of the audio.
                pairs.push((
                    "gen_ai.input.messages",
                    json::json!("What is the quick fox?"),
                ));
                pairs.push((
                    "gen_ai.output.messages",
                    json::json!("The quick brown fox jumps over the lazy dog again and again"),
                ));
                let spoken = run(&pairs, "", "chat gpt-4o", built_in_pricing());
                assert!(
                    get_i64(&spoken, GenAiAttributes::USAGE_OUTPUT_TOKENS).unwrap() > 40 + 5,
                    "typed={typed}"
                );
            }
        }

        #[test]
        fn langfuse_reasoning_details_are_not_an_output_total() {
            for typed in [false, true] {
                let mut pairs = vec![
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    (
                        "gen_ai.input.messages",
                        json::json!("What is the quick fox?"),
                    ),
                    (
                        "gen_ai.output.messages",
                        json::json!("The quick brown fox jumps over the lazy dog again and again"),
                    ),
                    (
                        "langfuse.observation.usage_details",
                        json::json!({ "input": 10, "output_reasoning": 7 }),
                    ),
                ];
                if typed {
                    pairs.push(("langfuse.observation.type", json::json!("generation")));
                }
                let span = run(&pairs, "", "chat gpt-4o", built_in_pricing());
                // The visible answer is estimated, then the reasoning added.
                assert!(
                    get_i64(&span, GenAiAttributes::USAGE_OUTPUT_TOKENS).unwrap() > 7 + 5,
                    "typed={typed}"
                );
            }
        }

        #[test]
        fn partial_counts_do_not_stand_in_for_missing_totals() {
            let span = run(
                &[
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    (
                        "gen_ai.input.messages",
                        json::json!("The quick brown fox jumps over the lazy dog again and again"),
                    ),
                    (
                        "gen_ai.output.messages",
                        json::json!("The quick brown fox jumps over the lazy dog again and again"),
                    ),
                    ("gen_ai.usage.reasoning.output_tokens", json::json!(7)),
                    ("gen_ai.usage.cache_read.input_tokens", json::json!(5)),
                ],
                "",
                "chat gpt-4o",
                built_in_pricing(),
            );
            // The visible answer is estimated and the reasoning added to it.
            assert!(get_i64(&span, GenAiAttributes::USAGE_OUTPUT_TOKENS).unwrap() > 7 + 5);
            // The prompt is estimated; the cache only bounds it from below.
            assert!(get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS).unwrap() > 5);
        }

        #[test]
        fn untyped_langfuse_details_do_not_replace_a_native_profile() {
            let span = run(
                &[
                    ("openinference.span.kind", json::json!("LLM")),
                    ("llm.model_name", json::json!("gpt-4o")),
                    ("llm.token_count.prompt", json::json!(10)),
                    ("llm.token_count.completion", json::json!(5)),
                    (
                        "langfuse.observation.cost_details",
                        json::json!({ "input": 0.001, "output": 0.002 }),
                    ),
                ],
                "openinference.instrumentation.openai",
                "ChatCompletion",
                built_in_pricing(),
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(10)
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(5)
            );
            assert_close(cost(&span), 0.003);
        }

        #[test]
        fn a_llama_index_chat_span_is_a_call_and_only_its_wrapper_methods_are_not() {
            let scalar = [
                ("openinference.span.kind", json::json!("LLM")),
                ("llm.model_name", json::json!("gpt-4o")),
                ("input.value", json::json!("What is the capital of France?")),
                ("output.value", json::json!("Paris.")),
            ];
            let chat = run(
                &scalar,
                "openinference.instrumentation.llama_index",
                "OpenAI.chat",
                built_in_pricing(),
            );
            assert_eq!(role(&chat), Some("call"));
            assert!(cost(&chat).is_some_and(|c| c > 0.0));
        }

        #[test]
        fn claude_code_span_name_wins_over_a_vercel_operation_id() {
            let request = claude_code(
                "claude_code.llm_request",
                &[("ai.operationId", json::json!("ai.generateText"))],
            );
            assert_eq!(
                get_str(&request, GenAiAttributes::OPERATION_NAME),
                Some("chat")
            );
            assert_eq!(role(&request), Some("call"));
        }

        #[test]
        fn a_standalone_openinference_llm_span_is_still_a_call() {
            let span = run(
                &[
                    ("openinference.span.kind", json::json!("LLM")),
                    ("llm.model_name", json::json!("gpt-4o")),
                    ("input.value", json::json!("What is the capital of France?")),
                    ("output.value", json::json!("Paris.")),
                ],
                "openinference.instrumentation.openai",
                "ChatCompletion",
                built_in_pricing(),
            );
            assert_eq!(role(&span), Some("call"));
            assert!(cost(&span).is_some_and(|c| c > 0.0));
        }

        #[test]
        fn a_conflicting_operation_attribute_does_not_override_a_claude_code_span_name() {
            let hook = claude_code(
                "claude_code.hook",
                &[("gen_ai.operation.name", json::json!("chat"))],
            );
            assert_eq!(role(&hook), Some("other"));
            assert_eq!(cost(&hook), None);
            let request = claude_code(
                "claude_code.llm_request",
                &[("gen_ai.operation.name", json::json!("execute_tool"))],
            );
            assert_eq!(role(&request), Some("call"));
        }

        #[test]
        fn aggregate_span_keeps_a_reported_cost_and_totals_its_parts() {
            let agent = |extra: &[(&'static str, json::Value)]| {
                let mut pairs = vec![("gen_ai.operation.name", json::json!("invoke_agent"))];
                pairs.extend_from_slice(extra);
                run(
                    &pairs,
                    "litellm",
                    "invoke_agent support",
                    built_in_pricing(),
                )
            };
            let parts = agent(&[
                ("gen_ai.cost.input_cost", json::json!(0.00007)),
                ("gen_ai.cost.output_cost", json::json!(0.0002)),
            ]);
            assert_eq!(role(&parts), Some("aggregate"));
            assert_close(cost(&parts), 0.00027);
            assert_eq!(
                get_f64(&parts, GenAiExtensions::USAGE_COST_INPUT),
                Some(0.00007)
            );
            assert_eq!(get_str(&parts, GenAiExtensions::USAGE_COST_STATUS), None);

            let total = agent(&[("gen_ai.cost.total_cost", json::json!(0.0004))]);
            assert_close(cost(&total), 0.0004);
            // No report, no cost: ingest prices call spans only.
            assert_eq!(cost(&agent(&[])), None);
        }

        #[test]
        fn openllmetry_pre_0_53_4_underscore_cache_keys_are_read() {
            // openllmetry v0.40-v0.53.3 anthropic/__init__.py: prompt normalised to include
            // cache, cache keys `gen_ai.usage.cache_{read,creation}_input_tokens`.
            let span = run(
                &[
                    ("llm.request.type", json::json!("chat")),
                    ("gen_ai.system", json::json!("Anthropic")),
                    (
                        "gen_ai.request.model",
                        json::json!("claude-cache-3-5-sonnet"),
                    ),
                    (
                        "gen_ai.response.model",
                        json::json!("claude-cache-3-5-sonnet"),
                    ),
                    ("gen_ai.usage.prompt_tokens", json::json!(1000)),
                    ("gen_ai.usage.completion_tokens", json::json!(100)),
                    ("llm.usage.total_tokens", json::json!(1100)),
                    ("gen_ai.usage.cache_read_input_tokens", json::json!(700)),
                    ("gen_ai.usage.cache_creation_input_tokens", json::json!(100)),
                ],
                "opentelemetry.instrumentation.anthropic",
                "anthropic.chat",
                &cache_pricing(),
            );
            assert_cache_split(&span, 1000);
            assert!(!span.contains_key("gen_ai.usage.cache_read_input_tokens"));
            assert_close(cost(&span), cache_cost(200.0));
        }

        #[test]
        fn flattened_semconv_usage_keys_are_read_and_dotted_ones_win() {
            // A client may send the stored column names; the derived-column scrub then drops
            // them, so they must be read first.
            let flattened = |input_key: &'static str, input: i64| -> Pairs {
                vec![
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.provider.name", json::json!("anthropic")),
                    ("gen_ai.request.model", json::json!("claude-cache-haiku")),
                    (input_key, json::json!(input)),
                    ("gen_ai_usage_output_tokens", json::json!(100)),
                    ("gen_ai_usage_total_tokens", json::json!(1100)),
                    ("gen_ai_usage_cache_read_input_tokens", json::json!(700)),
                    ("gen_ai_usage_cache_creation_input_tokens", json::json!(100)),
                ]
            };
            let span = run(
                &flattened("gen_ai_usage_input_tokens", 1000),
                "livekit-agents",
                "llm_request",
                &cache_pricing(),
            );
            assert_cache_split(&span, 1000);
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                Some(100)
            );
            assert_eq!(
                get_i64(&span, GenAiAttributes::USAGE_TOTAL_TOKENS),
                Some(1100)
            );
            assert_close(cost(&span), cache_cost(200.0));

            let mut both = flattened("gen_ai_usage_input_tokens", 5);
            both.push(("gen_ai.usage.input_tokens", json::json!(1000)));
            let span = run(&both, "livekit-agents", "llm_request", &cache_pricing());
            assert_cache_split(&span, 1000);
            assert_close(cost(&span), cache_cost(200.0));
        }

        #[test]
        fn semconv_cache_write_key_is_read() {
            // semantic-conventions-genai changelog.d/440: cache_creation renamed cache_write;
            // LiveKit and Codex already send the new key.
            let span = run(
                &[
                    ("gen_ai.operation.name", json::json!("chat")),
                    ("gen_ai.provider.name", json::json!("anthropic")),
                    ("gen_ai.request.model", json::json!("claude-cache-haiku")),
                    ("gen_ai.usage.input_tokens", json::json!(1000)),
                    ("gen_ai.usage.output_tokens", json::json!(100)),
                    ("gen_ai.usage.cache_read.input_tokens", json::json!(700)),
                    ("gen_ai.usage.cache_write.input_tokens", json::json!(100)),
                ],
                "livekit-agents",
                "llm_request",
                &cache_pricing(),
            );
            assert_cache_split(&span, 1000);
            assert_close(cost(&span), cache_cost(200.0));
        }

        #[test]
        fn raw_count_emitters_add_cache_instead_of_subtracting_it() {
            // Each passes Anthropic's raw `input_tokens` (900, excluding cache) as its input.
            let counts = |input_key: &'static str, rest: &[(&'static str, json::Value)]| {
                let mut pairs = vec![(input_key, json::json!(900))];
                pairs.extend_from_slice(rest);
                pairs
            };
            let cases: Vec<(&str, &str, Pairs)> = vec![
                // pipecat services/anthropic/llm.py: prompt_tokens = usage.input_tokens.
                (
                    "pipecat",
                    "llm",
                    counts(
                        "gen_ai.usage.input_tokens",
                        &[
                            ("gen_ai.operation.name", json::json!("chat")),
                            ("gen_ai.provider.name", json::json!("anthropic")),
                            ("gen_ai.request.model", json::json!("claude-cache-sonnet")),
                            ("gen_ai.usage.output_tokens", json::json!(100)),
                            ("gen_ai.usage.cache_read.input_tokens", json::json!(700)),
                            ("gen_ai.usage.cache_creation.input_tokens", json::json!(100)),
                        ],
                    ),
                ),
                // openinference JS bedrock invoke-model-response-attributes.ts:163-185.
                (
                    "@arizeai/openinference-instrumentation-bedrock",
                    "bedrock.invoke_model",
                    counts(
                        "llm.token_count.prompt",
                        &[
                            ("openinference.span.kind", json::json!("LLM")),
                            ("llm.provider", json::json!("aws")),
                            ("llm.system", json::json!("anthropic")),
                            ("llm.model_name", json::json!("claude-cache-3-sonnet")),
                            ("llm.token_count.completion", json::json!(100)),
                            (
                                "llm.token_count.prompt_details.cache_read",
                                json::json!(700),
                            ),
                            (
                                "llm.token_count.prompt_details.cache_write",
                                json::json!(100),
                            ),
                        ],
                    ),
                ),
                // agno models/anthropic/claude.py passes usage through.
                (
                    "openinference.instrumentation.agno",
                    "Claude.invoke",
                    counts(
                        "llm.token_count.prompt",
                        &[
                            ("openinference.span.kind", json::json!("LLM")),
                            ("llm.provider", json::json!("anthropic")),
                            ("llm.model_name", json::json!("claude-cache-sonnet-4")),
                            ("llm.token_count.completion", json::json!(100)),
                            (
                                "llm.token_count.prompt_details.cache_read",
                                json::json!(700),
                            ),
                            (
                                "llm.token_count.prompt_details.cache_write",
                                json::json!(100),
                            ),
                        ],
                    ),
                ),
            ];
            for (scope, name, pairs) in cases {
                let span = run(&pairs, scope, name, &cache_pricing());
                assert_cache_split(&span, 1700);
                assert_close(cost(&span), cache_cost(900.0));
            }

            // The normalising OpenInference anthropic instrumentor keeps its count.
            let span = run(
                &[
                    ("openinference.span.kind", json::json!("LLM")),
                    ("llm.provider", json::json!("anthropic")),
                    ("llm.model_name", json::json!("claude-cache-sonnet-4")),
                    ("llm.token_count.prompt", json::json!(1000)),
                    ("llm.token_count.completion", json::json!(100)),
                    (
                        "llm.token_count.prompt_details.cache_read",
                        json::json!(700),
                    ),
                    (
                        "llm.token_count.prompt_details.cache_write",
                        json::json!(100),
                    ),
                ],
                "openinference.instrumentation.anthropic",
                "Messages",
                &cache_pricing(),
            );
            assert_cache_split(&span, 1000);
        }

        fn anthropic_provider_metadata(input_tokens: i64) -> json::Value {
            json::json!(
                json::json!({"anthropic": {
                    "usage": {
                        "input_tokens": input_tokens, "output_tokens": 100,
                        "cache_creation_input_tokens": 100, "cache_read_input_tokens": 700
                    },
                    "cacheCreationInputTokens": 100,
                    "stopSequence": null
                }})
                .to_string()
            )
        }

        #[test]
        fn vercel_v6_anthropic_bills_cache_once_and_reads_cache_write() {
            // ai@6.0.99 stream-text.ts:1929-1947 (doStream) and generate-text.ts:812-849
            // (doGenerate); @ai-sdk/anthropic v3 folds cache into inputTokens.
            let common = [
                ("ai.model.provider", json::json!("anthropic.messages")),
                ("ai.model.id", json::json!("claude-cache-sonnet-4-5")),
                ("gen_ai.system", json::json!("anthropic.messages")),
                (
                    "gen_ai.request.model",
                    json::json!("claude-cache-sonnet-4-5"),
                ),
                (
                    "ai.response.providerMetadata",
                    anthropic_provider_metadata(200),
                ),
            ];
            let mut stream = common.to_vec();
            stream.extend([
                ("ai.operationId", json::json!("ai.streamText.doStream")),
                ("ai.usage.inputTokens", json::json!(1000)),
                ("ai.usage.outputTokens", json::json!(100)),
                ("ai.usage.totalTokens", json::json!(1100)),
                ("ai.usage.cachedInputTokens", json::json!(700)),
                ("gen_ai.usage.input_tokens", json::json!(1000)),
                ("gen_ai.usage.output_tokens", json::json!(100)),
            ]);
            let mut generate = common.to_vec();
            generate.extend([
                ("ai.operationId", json::json!("ai.generateText.doGenerate")),
                ("ai.usage.promptTokens", json::json!(1000)),
                ("ai.usage.completionTokens", json::json!(100)),
                ("gen_ai.usage.input_tokens", json::json!(1000)),
                ("gen_ai.usage.output_tokens", json::json!(100)),
            ]);
            for (pairs, name) in [
                (stream, "ai.streamText.doStream"),
                (generate, "ai.generateText.doGenerate"),
            ] {
                let span = run(&pairs, "ai", name, &cache_pricing());
                assert_eq!(role(&span), Some("call"), "{name}");
                assert_cache_split(&span, 1000);
                assert_close(cost(&span), cache_cost(200.0));
            }

            // ai@5: inputTokens is Anthropic's raw count; the provider metadata says so.
            let span = run(
                &[
                    ("ai.operationId", json::json!("ai.streamText.doStream")),
                    ("ai.model.provider", json::json!("anthropic.messages")),
                    ("ai.model.id", json::json!("claude-cache-sonnet-4")),
                    ("ai.usage.inputTokens", json::json!(200)),
                    ("ai.usage.outputTokens", json::json!(100)),
                    ("ai.usage.totalTokens", json::json!(300)),
                    ("ai.usage.cachedInputTokens", json::json!(700)),
                    (
                        "ai.response.providerMetadata",
                        anthropic_provider_metadata(200),
                    ),
                ],
                "ai",
                "ai.streamText.doStream",
                &cache_pricing(),
            );
            assert_cache_split(&span, 1000);
            assert_close(cost(&span), cache_cost(200.0));

            // The multi-step root carries the summed usage and is never counted or priced.
            let span = run(
                &[
                    ("ai.operationId", json::json!("ai.streamText")),
                    ("ai.model.provider", json::json!("anthropic.messages")),
                    ("ai.model.id", json::json!("claude-cache-sonnet-4-5")),
                    ("ai.usage.inputTokens", json::json!(2000)),
                    ("ai.usage.outputTokens", json::json!(200)),
                    ("ai.usage.cachedInputTokens", json::json!(1400)),
                ],
                "ai",
                "ai.streamText",
                &cache_pricing(),
            );
            assert_eq!(role(&span), Some("wrapper"));
            assert_eq!(cost(&span), None);
        }

        #[test]
        fn llama_index_outer_predict_span_is_not_estimated_or_priced() {
            // llama-index-core llms/llm.py: `predict` is a dispatcher span on the LLM instance
            // around the inner `chat` span, which alone gets messages and token counts.
            let outer = run(
                &[
                    ("openinference.span.kind", json::json!("LLM")),
                    ("llm.model_name", json::json!("gpt-4o")),
                    (
                        "input.value",
                        json::json!(r#"{"prompt": "What is the capital of France?"}"#),
                    ),
                    (
                        "output.value",
                        json::json!("Paris is the capital of France."),
                    ),
                ],
                "openinference.instrumentation.llama_index",
                "OpenAI.predict",
                built_in_pricing(),
            );
            assert_eq!(role(&outer), Some("wrapper"));
            assert_eq!(get_i64(&outer, GenAiAttributes::USAGE_INPUT_TOKENS), None);
            assert_eq!(cost(&outer), None);

            let inner = run(
                &[
                    ("openinference.span.kind", json::json!("LLM")),
                    ("llm.model_name", json::json!("gpt-4o")),
                    ("llm.input_messages.0.message.role", json::json!("user")),
                    (
                        "llm.input_messages.0.message.content",
                        json::json!("What is the capital of France?"),
                    ),
                    ("llm.token_count.prompt", json::json!(30)),
                    ("llm.token_count.completion", json::json!(12)),
                ],
                "openinference.instrumentation.llama_index",
                "OpenAI.chat",
                built_in_pricing(),
            );
            assert_eq!(role(&inner), Some("call"));
            assert_close(cost(&inner), 30.0 * 2.5e-6 + 12.0 * 1e-5);
        }

        #[test]
        fn emitter_reported_cost_replaces_our_price() {
            let gpt = [
                ("gen_ai.request.model", json::json!("gpt-4o")),
                ("gen_ai.usage.input_tokens", json::json!(30)),
                ("gen_ai.usage.output_tokens", json::json!(12)),
            ];
            let with = |extra: &[(&'static str, json::Value)]| {
                let mut pairs = gpt.to_vec();
                pairs.extend_from_slice(extra);
                pairs
            };
            let cases: Vec<(&str, &str, Pairs, f64)> = vec![
                // openinference litellm/__init__.py:866-888.
                (
                    "openinference.instrumentation.litellm",
                    "completion",
                    vec![
                        ("openinference.span.kind", json::json!("LLM")),
                        ("llm.model_name", json::json!("gpt-4o")),
                        ("llm.token_count.prompt", json::json!(30)),
                        ("llm.token_count.completion", json::json!(12)),
                        ("llm.cost.total", json::json!(0.00042)),
                    ],
                    0.00042,
                ),
                // pydantic-ai _instrumentation.py:815 (genai-prices).
                (
                    "pydantic-ai",
                    "chat gpt-4o",
                    with(&[
                        ("gen_ai.operation.name", json::json!("chat")),
                        ("operation.cost", json::json!(0.00031)),
                    ]),
                    0.00031,
                ),
                // litellm integrations/opentelemetry.py:2732-2757, 2938-2949: a proxy call.
                (
                    "litellm",
                    "litellm_request",
                    with(&[
                        ("gen_ai.operation.name", json::json!("acompletion")),
                        ("llm.request.type", json::json!("acompletion")),
                        ("gen_ai.cost.total_cost", json::json!(0.00027)),
                        ("gen_ai.cost.input_cost", json::json!(0.00007)),
                        ("gen_ai.cost.output_cost", json::json!(0.0002)),
                    ]),
                    0.00027,
                ),
                // quarkus-langchain4j SpanChatModelListener:91, Cost.toString().
                (
                    "io.quarkus.opentelemetry",
                    "completion gpt-4o",
                    with(&[
                        ("gen_ai.operation.name", json::json!("chat")),
                        ("gen_ai.client.estimated_cost", json::json!("0.00123USD")),
                    ]),
                    0.00123,
                ),
                // voltagent agent.ts:4663-4688, OpenRouter usage accounting.
                (
                    emitter::VOLTAGENT_SCOPE,
                    "llm:generateText",
                    vec![
                        ("span.type", json::json!("llm")),
                        ("entity.type", json::json!("agent")),
                        ("llm.model", json::json!("openai/gpt-4o")),
                        ("llm.provider", json::json!("openai")),
                        ("llm.usage.prompt_tokens", json::json!(30)),
                        ("llm.usage.completion_tokens", json::json!(12)),
                        ("usage.cost", json::json!(0.00019)),
                    ],
                    0.00019,
                ),
            ];
            for (scope, name, pairs, expected) in cases {
                let span = run(&pairs, scope, name, built_in_pricing());
                assert_eq!(role(&span), Some("call"), "{scope}");
                assert_close(cost(&span), expected);
            }
        }

        #[test]
        fn langfuse_usage_details_dialects_are_mapped() {
            // langfuse/openai.py:710-740, Responses API usage.
            let responses = json::json!({
                "input_tokens": 1000, "output_tokens": 100, "total_tokens": 1100,
                "input_tokens_details": {"cached_tokens": 700},
                "output_tokens_details": {"reasoning_tokens": 40}
            });
            // langfuse/langchain/CallbackHandler.py:1585-1700: details subtracted from base.
            let langchain = json::json!({
                "input": 200, "output": 60, "total": 1060,
                "input_cache_read": 700, "input_cache_creation": 100, "output_reasoning": 40
            });
            for (details, input, read, write) in [
                (responses, 1000, 700, None),
                (langchain, 1000, 700, Some(100)),
            ] {
                let span = run(
                    &[
                        ("langfuse.observation.type", json::json!("generation")),
                        (
                            "langfuse.observation.model.name",
                            json::json!("claude-cache-x"),
                        ),
                        (
                            LangfuseAttributes::USAGE_DETAILS,
                            json::Value::String(details.to_string()),
                        ),
                    ],
                    "langfuse-sdk",
                    "generation",
                    &cache_pricing(),
                );
                assert_eq!(
                    get_i64(&span, GenAiAttributes::USAGE_INPUT_TOKENS),
                    Some(input)
                );
                assert_eq!(
                    get_i64(&span, GenAiAttributes::USAGE_OUTPUT_TOKENS),
                    Some(100)
                );
                assert_eq!(
                    get_i64(&span, GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS),
                    Some(read)
                );
                assert_eq!(
                    get_i64(&span, GenAiAttributes::USAGE_CACHE_CREATION_INPUT_TOKENS),
                    write
                );
                assert_eq!(
                    get_i64(&span, GenAiAttributes::USAGE_REASONING_OUTPUT_TOKENS),
                    Some(40)
                );
            }
        }

        #[test]
        fn voltagent_prompt_completion_keys_are_read_and_root_is_aggregate() {
            // voltagent packages/core agent.ts:4551-4656 (llm span), trace-context.ts:351-364.
            let llm = run(
                &[
                    ("span.type", json::json!("llm")),
                    ("entity.type", json::json!("agent")),
                    ("llm.operation", json::json!("streamText")),
                    ("llm.model", json::json!("gpt-4o-mini")),
                    ("llm.usage.prompt_tokens", json::json!(1000)),
                    ("llm.usage.completion_tokens", json::json!(100)),
                    ("llm.usage.total_tokens", json::json!(1100)),
                    ("conversation.id", json::json!("conv-7")),
                ],
                emitter::VOLTAGENT_SCOPE,
                "llm:streamText",
                built_in_pricing(),
            );
            assert_eq!(get_str(&llm, GenAiAttributes::OPERATION_NAME), Some("chat"));
            assert_eq!(role(&llm), Some("call"));
            assert_eq!(
                get_i64(&llm, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(1000)
            );
            assert_eq!(
                get_str(&llm, GenAiAttributes::CONVERSATION_ID),
                Some("conv-7")
            );
            assert_close(cost(&llm), 1000.0 * 1.5e-7 + 100.0 * 6e-7);

            let root = run(
                &[
                    ("entity.type", json::json!("agent")),
                    ("ai.model.name", json::json!("gpt-4o-mini")),
                    ("usage.prompt_tokens", json::json!(1000)),
                    ("usage.completion_tokens", json::json!(100)),
                ],
                emitter::VOLTAGENT_SCOPE,
                "support-agent",
                built_in_pricing(),
            );
            assert_eq!(role(&root), Some("aggregate"));
            assert_eq!(cost(&root), None);
        }

        #[test]
        fn strands_orchestration_spans_are_aggregates() {
            // strands harness-sdk python/v1.59.0 telemetry/tracer.py:668-681, 902-908, 846-877.
            for (op, stored) in [
                ("execute_event_loop_cycle", "task"),
                ("invoke_swarm", "invoke_workflow"),
                ("invoke_graph", "invoke_workflow"),
            ] {
                let span = run(
                    &[
                        ("gen_ai.operation.name", json::json!(op)),
                        ("gen_ai.system", json::json!("strands-agents")),
                    ],
                    "strands.telemetry.tracer",
                    op,
                    built_in_pricing(),
                );
                assert_eq!(
                    get_str(&span, GenAiAttributes::OPERATION_NAME),
                    Some(stored)
                );
                assert_eq!(role(&span), Some("aggregate"));
            }

            // The agent span accumulates usage across turns: kept for display, never priced.
            let agent = run(
                &[
                    ("gen_ai.operation.name", json::json!("invoke_agent")),
                    ("gen_ai.system", json::json!("strands-agents")),
                    ("gen_ai.request.model", json::json!("gpt-4o")),
                    ("gen_ai.usage.input_tokens", json::json!(3000)),
                    ("gen_ai.usage.output_tokens", json::json!(300)),
                    ("gen_ai.usage.total_tokens", json::json!(3300)),
                ],
                "strands.telemetry.tracer",
                "invoke_agent weather",
                built_in_pricing(),
            );
            assert_eq!(role(&agent), Some("aggregate"));
            assert_eq!(
                get_i64(&agent, GenAiAttributes::USAGE_INPUT_TOKENS),
                Some(3000)
            );
            assert_eq!(cost(&agent), None);
        }
    }

    #[test]
    fn ttft_from_completion_start_time_writes_delta_and_timestamp() {
        let start_us: i64 = 1_700_000_000_000_000;
        let start_nanos = (start_us as u64) * 1_000;
        let end_nanos = start_nanos + 2_000_000_000;
        let completion_us = start_us + 450_000;

        for key in [
            COMPLETION_START_TIME_SOURCE,
            COMPLETION_START_TIME_FLAT.as_str(),
        ] {
            let mut span = attrs(&[
                ("gen_ai.operation.name", json::json!("chat")),
                ("gen_ai.request.model", json::json!("gpt-4o")),
                (key, json::json!(completion_us)),
            ]);
            process_ctx(
                &mut span,
                None,
                SpanContext {
                    start_nanos,
                    end_nanos,
                    ..Default::default()
                },
                built_in_pricing(),
            );

            let ttft = get_f64(&span, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK).unwrap();
            assert!((ttft - 0.45).abs() < 1e-9, "{key}: {ttft}");
            assert!(ttft < 10.0, "must be delta seconds, not epoch seconds");
            assert_eq!(
                get_i64(&span, GenAiExtensions::COMPLETION_START_TIME),
                Some(completion_us),
                "{key}"
            );
        }
    }

    #[test]
    fn ttft_preserves_nanosecond_precision_and_bounds() {
        let start_us: i64 = 1_704_067_200_000_000;
        let start_nanos = (start_us as u64) * 1_000 + 900;
        let end_nanos = start_nanos + 5_000_000_300;
        let expected_ct = start_us + 250_000;

        for (raw, expected_delta) in [
            (json::json!("2024-01-01T00:00:00.250000900Z"), 0.25_f64),
            (json::json!((expected_ct as u64) * 1_000 + 900), 0.25_f64),
            (
                json::json!(1_704_067_200.25_f64),
                (250_000_000_u64 - 900) as f64 / 1_000_000_000.0,
            ),
        ] {
            let mut span = attrs(&[
                ("gen_ai.operation.name", json::json!("chat")),
                ("gen_ai.request.model", json::json!("gpt-4o")),
                (COMPLETION_START_TIME_SOURCE, raw.clone()),
            ]);
            process_ctx(
                &mut span,
                None,
                SpanContext {
                    start_nanos,
                    end_nanos,
                    ..Default::default()
                },
                built_in_pricing(),
            );
            let ttft = get_f64(&span, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK).unwrap();
            assert!((ttft - expected_delta).abs() < 1e-9, "{raw}: {ttft}");
            assert_eq!(
                get_i64(&span, GenAiExtensions::COMPLETION_START_TIME),
                Some(expected_ct),
                "{raw}"
            );
        }

        let short_end = start_nanos + 300;
        let inside_ns = start_nanos + 100;
        let mut inside = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            (COMPLETION_START_TIME_SOURCE, json::json!(inside_ns)),
        ]);
        process_ctx(
            &mut inside,
            None,
            SpanContext {
                start_nanos,
                end_nanos: short_end,
                ..Default::default()
            },
            built_in_pricing(),
        );
        let ttft = get_f64(&inside, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK).unwrap();
        assert!((ttft - 1e-7).abs() < 1e-12, "{ttft}");
        assert_eq!(
            get_i64(&inside, GenAiExtensions::COMPLETION_START_TIME),
            Some((inside_ns / 1_000) as i64)
        );

        for outside_ns in [start_nanos - 1, short_end + 1] {
            let mut outside = attrs(&[
                ("gen_ai.operation.name", json::json!("chat")),
                ("gen_ai.request.model", json::json!("gpt-4o")),
                (COMPLETION_START_TIME_SOURCE, json::json!(outside_ns)),
            ]);
            process_ctx(
                &mut outside,
                None,
                SpanContext {
                    start_nanos,
                    end_nanos: short_end,
                    ..Default::default()
                },
                built_in_pricing(),
            );
            assert_eq!(
                get_f64(&outside, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK),
                None,
                "{outside_ns}"
            );
            assert_eq!(
                get_i64(&outside, GenAiExtensions::COMPLETION_START_TIME),
                None,
                "{outside_ns}"
            );
        }

        // Exact decimal string parsing preserves 1ns resolution that lossy f64 truncates.
        let exact_start = 1_704_067_200_000_000_000_u64;
        let mut decimal_span = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            (
                COMPLETION_START_TIME_SOURCE,
                json::json!("1704067200.000000001"),
            ),
        ]);
        process_ctx(
            &mut decimal_span,
            None,
            SpanContext {
                start_nanos: exact_start,
                end_nanos: exact_start + 10,
                ..Default::default()
            },
            built_in_pricing(),
        );
        let ttft = get_f64(&decimal_span, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK).unwrap();
        assert!((ttft - 1e-9).abs() < 1e-15, "{ttft}");
        assert_eq!(
            get_i64(&decimal_span, GenAiExtensions::COMPLETION_START_TIME),
            Some(1_704_067_200_000_000)
        );
    }

    #[test]
    fn ttft_rejects_zero_null_and_out_of_bounds_without_writing_timestamp() {
        let start_us: i64 = 1_700_000_000_000_000;
        let start_nanos = (start_us as u64) * 1_000;
        let end_nanos = start_nanos + 2_000_000_000;

        let cases = [
            (json::json!(0), start_nanos, end_nanos),
            (json::json!("0"), start_nanos, end_nanos),
            (json::json!("\"0\""), start_nanos, end_nanos),
            (json::json!(0.0), start_nanos, end_nanos),
            (json::json!(-500), start_nanos, end_nanos),
            (json::json!(null), start_nanos, end_nanos),
            (json::json!(""), start_nanos, end_nanos),
            (json::json!(start_us - 1), start_nanos, end_nanos),
            (json::json!(start_us + 2_000_001), start_nanos, end_nanos),
            (json::json!(start_us + 500_000), 0, end_nanos),
            (json::json!(start_us + 500_000), start_nanos, 0),
            (
                json::json!(start_us + 500_000),
                start_nanos,
                start_nanos - 1,
            ),
        ];

        for (raw, s_ns, e_ns) in cases {
            let mut span = attrs(&[
                ("gen_ai.operation.name", json::json!("chat")),
                ("gen_ai.request.model", json::json!("gpt-4o")),
                (COMPLETION_START_TIME_SOURCE, raw.clone()),
            ]);
            process_ctx(
                &mut span,
                None,
                SpanContext {
                    start_nanos: s_ns,
                    end_nanos: e_ns,
                    ..Default::default()
                },
                built_in_pricing(),
            );
            assert_eq!(
                get_f64(&span, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK),
                None,
                "case ({raw}, {s_ns}, {e_ns})"
            );
            assert_eq!(
                get_i64(&span, GenAiExtensions::COMPLETION_START_TIME),
                None,
                "case ({raw}, {s_ns}, {e_ns})"
            );
        }

        let mut spoofed = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            (COMPLETION_START_TIME_SOURCE, json::json!(0)),
            (GenAiExtensions::COMPLETION_START_TIME, json::json!(999)),
            ("gen_ai_completion_start_time", json::json!(888)),
            ("gen_ai", json::json!({"completion_start_time": 777})),
        ]);
        process_ctx(
            &mut spoofed,
            None,
            SpanContext {
                start_nanos,
                end_nanos,
                ..Default::default()
            },
            built_in_pricing(),
        );
        assert_eq!(
            get_i64(&spoofed, GenAiExtensions::COMPLETION_START_TIME),
            None
        );
        assert!(!spoofed.contains_key("gen_ai_completion_start_time"));
        assert!(
            spoofed
                .get("gen_ai")
                .and_then(|v| v.get("completion_start_time"))
                .is_none()
        );
    }

    #[test]
    fn ttft_populates_from_otel_server_time_to_first_token_when_unset() {
        let start_nanos: u64 = 1_700_000_000_000_000_000;
        let end_nanos = start_nanos + 2_000_000_500;

        for (key, value) in [
            (
                GenAiAttributes::SERVER_TIME_TO_FIRST_TOKEN,
                json::json!(0.35),
            ),
            ("gen_ai_server_time_to_first_token", json::json!("0.35")),
            (
                GenAiAttributes::SERVER_TIME_TO_FIRST_TOKEN,
                json::json!(2.0000005),
            ),
        ] {
            let mut span = attrs(&[
                ("gen_ai.operation.name", json::json!("chat")),
                ("gen_ai.request.model", json::json!("gpt-4o")),
                (key, value.clone()),
            ]);
            process_ctx(
                &mut span,
                None,
                SpanContext {
                    start_nanos,
                    end_nanos,
                    ..Default::default()
                },
                built_in_pricing(),
            );
            let ttft = get_f64(&span, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK).unwrap();
            let expected = parse_finite_f64(&value).unwrap();
            assert!((ttft - expected).abs() < 1e-9, "{key}: {ttft}");
        }

        for invalid in [
            json::json!(-0.1),
            json::json!(2.000001),
            json::json!(2.5),
            json::json!(1.7e9),
        ] {
            let mut span = attrs(&[
                ("gen_ai.operation.name", json::json!("chat")),
                ("gen_ai.request.model", json::json!("gpt-4o")),
                (GenAiAttributes::SERVER_TIME_TO_FIRST_TOKEN, invalid.clone()),
            ]);
            process_ctx(
                &mut span,
                None,
                SpanContext {
                    start_nanos,
                    end_nanos,
                    ..Default::default()
                },
                built_in_pricing(),
            );
            assert_eq!(
                get_f64(&span, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK),
                None,
                "{invalid}"
            );
        }

        let mut fallback = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            (COMPLETION_START_TIME_SOURCE, json::json!(0)),
            (
                GenAiAttributes::SERVER_TIME_TO_FIRST_TOKEN,
                json::json!(0.4),
            ),
        ]);
        process_ctx(
            &mut fallback,
            None,
            SpanContext {
                start_nanos,
                end_nanos,
                ..Default::default()
            },
            built_in_pricing(),
        );
        assert_eq!(
            get_f64(&fallback, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK),
            Some(0.4)
        );
        assert_eq!(
            get_i64(&fallback, GenAiExtensions::COMPLETION_START_TIME),
            None
        );

        let mut span = attrs(&[
            ("gen_ai.operation.name", json::json!("chat")),
            ("gen_ai.request.model", json::json!("gpt-4o")),
            (
                GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK,
                json::json!(0.2),
            ),
            (
                GenAiAttributes::SERVER_TIME_TO_FIRST_TOKEN,
                json::json!(0.9),
            ),
        ]);
        process_ctx(
            &mut span,
            None,
            SpanContext {
                start_nanos,
                end_nanos,
                ..Default::default()
            },
            built_in_pricing(),
        );
        assert_eq!(
            get_f64(&span, GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK),
            Some(0.2)
        );
    }
}
