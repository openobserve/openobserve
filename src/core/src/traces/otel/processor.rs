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
    },
    utils::{json, time::parse_timestamp_micro_from_value},
};
use db::model_pricing::CachedModelPricing;

use super::{
    attributes::{
        GenAiAttributes, GenAiExtensions, LangfuseAttributes, O2Attributes, OtelAttributes,
    },
    extractors::{
        AgentExtractor, AgentIdentity, Evaluation, EvaluationExtractor, InputOutputExtractor,
        MetadataExtractor, ModelExtractor, ParametersExtractor, PromptExtractor, ProviderExtractor,
        ScopeInfo, ServiceNameExtractor, ToolExtractor, UsageExtractor, is_generation_or_embedding,
        map_to_gen_ai_operation_name,
    },
    pricing,
};
use crate::common::meta::traces::Event;

/// OTLP span fields the processor needs besides the attributes.
#[derive(Clone, Copy, Debug, Default)]
pub struct SpanContext<'a> {
    /// Span name; the Vercel AI SDK names spans by operation id.
    pub name: &'a str,
    /// `start_time_unix_nano`; zero means unknown.
    pub start_nanos: u64,
    /// The span status is ERROR.
    pub is_error: bool,
}

/// Results of extracting span enrichment data from raw attributes.
/// Captures all information needed before I/O attribute cleanup.
struct SpanExtractions {
    op_name: &'static str,
    /// Response model, else request model: pricing, tokenization, stored response model.
    model_name: Option<String>,
    /// Model named by response attributes only.
    response_model: Option<String>,
    provider_name: Option<String>,
    input: Option<json::Value>,
    output: Option<json::Value>,
    model_params: HashMap<String, String>,
    usage: HashMap<String, i64>,
    input_includes_cache: bool,
    cost: HashMap<String, f64>,
    user_id: Option<String>,
    session_id: Option<String>,
    prompt_name: Option<String>,
    prompt_version: Option<String>,
    prompt_label: Option<String>,
    completion_start_time: Option<i64>,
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
    usage_extractor: UsageExtractor,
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
            usage_extractor: UsageExtractor,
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

        let op_name =
            map_to_gen_ai_operation_name(span_attributes, resource_attributes, Some(&scope_info));
        let model_name = self.model_extractor.extract(span_attributes);
        let provider_name = self.provider_extractor.extract(span_attributes);
        let (input, output) =
            self.input_output_extractor
                .extract(events, span_attributes, scope_name_default);
        let model_params = self
            .parameters_extractor
            .extract(span_attributes, scope_name_default);
        let usage_details = self
            .usage_extractor
            .extract_usage_details(span_attributes, scope_name_default);
        let cost = self.usage_extractor.extract_cost(span_attributes);
        let user_id = self
            .metadata_extractor
            .extract_user_id(span_attributes, resource_attributes);
        let session_id = self
            .metadata_extractor
            .extract_session_id(span_attributes, resource_attributes);
        let prompt = self.prompt_extractor.extract(span_attributes);
        let completion_start_time = span_attributes
            .get(LangfuseAttributes::COMPLETION_START_TIME)
            .and_then(|v| parse_timestamp_micro_from_value(v).ok().map(|(ts, _)| ts));
        let tool_name = self.tool_extractor.extract_tool_name(span_attributes);
        let tool_call_id = self.tool_extractor.extract_tool_call_id(span_attributes);
        let tool_call_arguments = self
            .tool_extractor
            .extract_tool_call_arguments(span_attributes);
        let tool_call_result = self
            .tool_extractor
            .extract_tool_call_result(span_attributes);
        let agent = self.agent_extractor.extract(
            span_attributes,
            resource_attributes,
            agent_mapping_config,
        );
        let evaluation = self.evaluation_extractor.extract(span_attributes);
        let failed_without_usage =
            span.is_error && usage_details.usage.is_empty() && cost.is_empty();
        let response_model = failed_without_usage
            .then(|| self.model_extractor.extract_response_model(span_attributes))
            .flatten();

        SpanExtractions {
            op_name,
            model_name,
            response_model,
            provider_name,
            input,
            output,
            model_params,
            usage: usage_details.usage,
            input_includes_cache: usage_details.input_includes_cache,
            cost,
            user_id,
            session_id,
            prompt_name: prompt.name,
            prompt_version: prompt.version,
            prompt_label: prompt.label,
            completion_start_time,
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

    /// Returns token usage, cost components and, for a model not priced exactly at a non-zero
    /// cost, its [`CostStatus`]. An unpriced span gets no cost entries, not a zero total.
    /// `org_pricing_entries` is `None` when model pricing is disabled: nothing is priced and
    /// no span is marked.
    fn compute_usage_and_cost(
        &self,
        extracted: &SpanExtractions,
        span_attributes: &HashMap<String, json::Value>,
        resource_attributes: &HashMap<String, json::Value>,
        org_pricing_entries: Option<&[CachedModelPricing]>,
        span_start_nanos: u64,
    ) -> (
        HashMap<String, i64>,
        HashMap<String, f64>,
        Option<CostStatus>,
    ) {
        let mut usage = extracted.usage.clone();
        let mut cost = extracted.cost.clone();
        let mut input_includes_cache = extracted.input_includes_cache;
        let mut cost_status = None;
        let mut zero_priced = false;

        // Estimating tokens for a failed call with no usage would invent a cost.
        if is_generation_or_embedding(extracted.op_name) && !extracted.failed_without_usage {
            // Zero means the payload carried no start time; treat it as unknown rather
            // than as 1970-01-01, which would land every such span in a time-of-day tier.
            let span_ts_micros = (span_start_nanos != 0)
                .then(|| i64::try_from(span_start_nanos / 1_000).unwrap_or(i64::MAX));
            let tokenizer_key: &str = extracted.model_name.as_deref().unwrap_or("");

            if let Some(v) = &extracted.input
                && !usage.contains_key("input")
            {
                let prompt = message_text(v);
                let prompt_tokens = pricing::calculate_token_count(tokenizer_key, &prompt);
                usage.insert("input".to_string(), prompt_tokens);
                input_includes_cache = true;
            }
            // An embedding's output is a vector, not generated tokens.
            if extracted.op_name != "embeddings"
                && let Some(v) = &extracted.output
                && !usage.contains_key("output")
            {
                let output_text = message_text(v);
                let output_tokens = pricing::calculate_token_count(tokenizer_key, &output_text);
                usage.insert("output".to_string(), output_tokens);
            }

            if !usage.contains_key("input") {
                usage.insert("input".to_string(), 0);
            }
            if !usage.contains_key("output") {
                usage.insert("output".to_string(), 0);
            }

            let (billable_usage, tier_usage) = build_pricing_usage(&usage, input_includes_cache);

            // Resolve only for spans without a client-reported cost; the lookup runs regexes.
            // A span with tokens but no model name has nothing to price: it is unpriced, not
            // free. One without tokens stays unmarked. With pricing disabled nothing is priced
            // or marked: the span keeps only a reported cost.
            if cost.is_empty()
                && org_pricing_entries.is_some()
                && extracted.model_name.is_none()
                && usage.values().any(|&v| v > 0)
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
                if !priced && usage.values().any(|&tokens| tokens > 0) {
                    cost_status = Some(CostStatus::Unpriced);
                }
            }
        }

        // Ensure usage defaults (input, output, total).
        if !usage.contains_key("input") {
            usage.insert("input".to_string(), 0);
        }
        if !usage.contains_key("output") {
            usage.insert("output".to_string(), 0);
        }
        if !usage.contains_key("total") {
            let input = usage.get("input").copied().unwrap_or(0);
            let output = usage.get("output").copied().unwrap_or(0);
            let cache_input = if input_includes_cache {
                0
            } else {
                cache_input_tokens(&usage)
            };
            usage.insert("total".to_string(), input + cache_input + output);
        }

        // Ensure cost total (sum all components, not just input+output). An unpriced span keeps
        // no cost at all so readers can tell "no price" from "free".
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
        usage: &HashMap<String, i64>,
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

        // Token usage as individual scalar attributes.
        if let Some(&v) = usage.get("input") {
            insert_if_absent(
                span_attributes,
                GenAiAttributes::USAGE_INPUT_TOKENS,
                json::json!(v),
            );
        }
        if let Some(&v) = usage.get("output") {
            insert_if_absent(
                span_attributes,
                GenAiAttributes::USAGE_OUTPUT_TOKENS,
                json::json!(v),
            );
        }
        if let Some(&v) = usage.get("total") {
            insert_if_absent(
                span_attributes,
                GenAiAttributes::USAGE_TOTAL_TOKENS,
                json::json!(v),
            );
        }
        if let Some(&v) = usage.get("cache_read_input_tokens") {
            insert_if_absent(
                span_attributes,
                GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS,
                json::json!(v),
            );
        }
        if let Some(&v) = usage.get("cache_creation_input_tokens") {
            insert_if_absent(
                span_attributes,
                GenAiAttributes::USAGE_CACHE_CREATION_INPUT_TOKENS,
                json::json!(v),
            );
        }

        // Cost: per-direction breakdown + total.
        if let Some(&v) = cost.get("input") {
            insert_if_absent(
                span_attributes,
                GenAiExtensions::USAGE_COST_INPUT,
                json::json!(v),
            );
        }
        if let Some(&v) = cost.get("output") {
            insert_if_absent(
                span_attributes,
                GenAiExtensions::USAGE_COST_OUTPUT,
                json::json!(v),
            );
        }
        if let Some(&v) = cost.get("cache_read_input_tokens") {
            insert_if_absent(
                span_attributes,
                GenAiExtensions::USAGE_COST_CACHE_READ_INPUT,
                json::json!(v),
            );
        }
        if let Some(&v) = cost.get("cache_creation_input_tokens") {
            insert_if_absent(
                span_attributes,
                GenAiExtensions::USAGE_COST_CACHE_CREATION_INPUT,
                json::json!(v),
            );
        }
        if let Some(&v) = cost.get("estimated_without_cache") {
            insert_if_absent(
                span_attributes,
                GenAiExtensions::USAGE_COST_ESTIMATED_WITHOUT_CACHE,
                json::json!(v),
            );
        }
        if let Some(&v) = cost.get("cache_read_savings") {
            insert_if_absent(
                span_attributes,
                GenAiExtensions::USAGE_COST_CACHE_READ_SAVINGS,
                json::json!(v),
            );
        }
        if let Some(&v) = cost.get("net_cache_impact") {
            insert_if_absent(
                span_attributes,
                GenAiExtensions::USAGE_COST_NET_CACHE_IMPACT,
                json::json!(v),
            );
        }
        if let Some(&v) = cost.get("total") {
            insert_if_absent(span_attributes, GenAiAttributes::USAGE_COST, json::json!(v));
        }
        // Only ingest sets the marker; a client-sent value in either spelling (both flatten to
        // the same column) would fake one or collide with the ingest value.
        span_attributes.remove(GenAiExtensions::USAGE_COST_STATUS);
        span_attributes.remove(COST_STATUS_COLUMN);
        if let Some(status) = cost_status {
            if status == CostStatus::Unpriced {
                // A client-sent zero is not a price; leave the cost null.
                span_attributes.remove(GenAiAttributes::USAGE_COST);
            }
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

        // TTFT: convert microseconds → Float64 seconds.
        if let Some(ct) = extracted.completion_start_time {
            let ttfc_seconds = ct as f64 / 1_000_000.0;
            span_attributes.insert(
                GenAiAttributes::RESPONSE_TIME_TO_FIRST_CHUNK.to_string(),
                json::json!(ttfc_seconds),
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

fn build_pricing_usage(
    usage: &HashMap<String, i64>,
    input_includes_cache: bool,
) -> (HashMap<String, i64>, HashMap<String, i64>) {
    let cache_input = cache_input_tokens(usage);
    let input = usage.get("input").copied().unwrap_or_default();
    let output = usage.get("output").copied().unwrap_or_default();
    let context_input = if input_includes_cache {
        input
    } else {
        input.saturating_add(cache_input)
    };

    let mut billable_usage = usage.clone();
    let billable_input = if input_includes_cache {
        input.saturating_sub(cache_input)
    } else {
        input
    };
    billable_usage.insert("input".to_string(), billable_input);
    billable_usage
        .entry("total".to_string())
        .or_insert_with(|| billable_input.saturating_add(output));

    let mut tier_usage = usage.clone();
    tier_usage.insert("input".to_string(), context_input);
    let context_total = context_input.saturating_add(output);
    let tier_total = tier_usage.get("total").copied().unwrap_or_default();
    if context_total > tier_total {
        tier_usage.insert("total".to_string(), context_total);
    }

    (billable_usage, tier_usage)
}

fn cache_input_tokens(usage: &HashMap<String, i64>) -> i64 {
    let cache_read = usage
        .get("cache_read_input_tokens")
        .copied()
        .unwrap_or_default();
    let cache_creation = usage
        .get("cache_creation_input_tokens")
        .copied()
        .unwrap_or_default();
    cache_read.saturating_add(cache_creation)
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

fn insert_if_absent(
    span_attributes: &mut HashMap<String, json::Value>,
    key: &str,
    value: json::Value,
) {
    span_attributes.entry(key.to_string()).or_insert(value);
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
    cost.iter()
        .filter(|(key, _)| {
            !matches!(
                key.as_str(),
                "total" | "estimated_without_cache" | "cache_read_savings" | "net_cache_impact"
            )
        })
        .map(|(_, value)| *value)
        .sum()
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

        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_INPUT_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(300)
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

        assert_eq!(
            span_attrs
                .get(GenAiAttributes::USAGE_INPUT_TOKENS)
                .and_then(|v| v.as_i64()),
            Some(13_890)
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

        // Wrapper: an aggregate, keeps the real usage, is not priced.
        assert_eq!(
            get_str(&wrapper, GenAiAttributes::OPERATION_NAME),
            Some("invoke_workflow")
        );
        assert_eq!(
            get_i64(&wrapper, GenAiAttributes::USAGE_INPUT_TOKENS),
            Some(30)
        );
        assert_eq!(
            get_i64(&wrapper, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            Some(12)
        );
        assert_eq!(get_f64(&wrapper, GenAiAttributes::USAGE_COST), Some(0.0));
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
        // No estimation on an aggregate span.
        assert_eq!(
            get_i64(&wrapper, GenAiAttributes::USAGE_INPUT_TOKENS),
            Some(0)
        );
        assert_eq!(
            get_i64(&wrapper, GenAiAttributes::USAGE_OUTPUT_TOKENS),
            Some(0)
        );
        assert_eq!(get_f64(&wrapper, GenAiAttributes::USAGE_COST), Some(0.0));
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
    fn test_claude_code_llm_request_is_priced_from_plain_token_attributes() {
        let mut span = attrs(&[
            ("gen_ai.request.model", json::json!("claude-cache[1m]")),
            ("model", json::json!("claude-cache[1m]")),
            ("input_tokens", json::json!("200")),
            ("output_tokens", json::json!("100")),
            ("cache_read_tokens", json::json!("700")),
            ("cache_creation_tokens", json::json!("100")),
        ]);
        process_ctx(
            &mut span,
            None,
            SpanContext {
                name: "claude_code.llm_request",
                ..Default::default()
            },
            &cache_pricing(),
        );

        for (key, tokens) in [
            (GenAiAttributes::USAGE_INPUT_TOKENS, 200),
            (GenAiAttributes::USAGE_OUTPUT_TOKENS, 100),
            (GenAiAttributes::USAGE_CACHE_READ_INPUT_TOKENS, 700),
            (GenAiAttributes::USAGE_CACHE_CREATION_INPUT_TOKENS, 100),
            (GenAiAttributes::USAGE_TOTAL_TOKENS, 1100),
        ] {
            assert_eq!(get_i64(&span, key), Some(tokens), "{key}");
        }
        let cost = get_f64(&span, GenAiAttributes::USAGE_COST).unwrap();
        assert!((cost - READ_WRITE_COST).abs() < 1e-9, "{cost}");
        // `[1m]` is not part of the model id, so the price is not an approximate one.
        assert_eq!(get_str(&span, GenAiExtensions::USAGE_COST_STATUS), None);
    }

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
}
