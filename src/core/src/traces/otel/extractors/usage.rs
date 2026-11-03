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

//! Usage and cost mechanics: read the keys an emitter profile names, normalise to the stored
//! convention. Which keys mean what, and whether an emitter's input includes cache, is decided
//! by the profile (`otel::emitter`), not here.

use std::collections::HashMap;

use config::utils::json;

use super::{
    parse_json_value,
    utils::{extract_f64, extract_i64},
};

/// What a usage attribute counts.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UsageField {
    /// Prompt tokens in the emitter's own cache convention.
    Input,
    /// Prompt tokens excluding cache read and write, whatever the emitter.
    UncachedInput,
    Output,
    Total,
    /// Cache-read prompt tokens, inside or outside `Input` per the profile.
    CacheRead,
    /// Cache-write prompt tokens, inside or outside `Input` per the profile.
    CacheWrite,
    /// Cache-read prompt tokens from a dialect that counts them outside `Input`.
    CacheReadAdded,
    /// Cache-write prompt tokens from a dialect that counts them outside `Input`.
    CacheWriteAdded,
    /// Reasoning tokens, a subset of `Output`.
    Reasoning,
}

/// An attribute key and the count it carries.
#[derive(Clone, Copy, Debug)]
pub struct UsageKey(pub &'static str, pub UsageField);

/// What a cost attribute prices.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CostField {
    Total,
    Input,
    Output,
    CacheRead,
    CacheWrite,
}

impl CostField {
    /// Key in the cost map, the same keys pricing produces.
    const fn map_key(self) -> &'static str {
        match self {
            Self::Total => "total",
            Self::Input => "input",
            Self::Output => "output",
            Self::CacheRead => "cache_read_input_tokens",
            Self::CacheWrite => "cache_creation_input_tokens",
        }
    }
}

/// An attribute key holding a USD cost and the part it prices.
#[derive(Clone, Copy, Debug)]
pub struct CostKey(pub &'static str, pub CostField);

/// Counts as the emitter reported them; zero means not reported.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RawUsage {
    pub input: Option<i64>,
    pub uncached_input: Option<i64>,
    pub output: Option<i64>,
    pub total: Option<i64>,
    pub cache_read: Option<i64>,
    pub cache_write: Option<i64>,
    pub cache_read_added: Option<i64>,
    pub cache_write_added: Option<i64>,
    pub reasoning: Option<i64>,
}

impl RawUsage {
    /// The first positive value per field, trying `tables` in order.
    pub fn read(attributes: &HashMap<String, json::Value>, tables: &[&[UsageKey]]) -> Self {
        let mut raw = Self::default();
        for UsageKey(key, field) in tables.iter().flat_map(|t| t.iter()) {
            if let Some(value) = attributes.get(*key).and_then(extract_i64) {
                raw.set(*field, value);
            }
        }
        raw
    }

    /// Sets `field` unless it already has a value; zero and negative values are not reports.
    pub fn set(&mut self, field: UsageField, value: i64) {
        if value <= 0 {
            return;
        }
        let slot = match field {
            UsageField::Input => &mut self.input,
            UsageField::UncachedInput => &mut self.uncached_input,
            UsageField::Output => &mut self.output,
            UsageField::Total => &mut self.total,
            UsageField::CacheRead => &mut self.cache_read,
            UsageField::CacheWrite => &mut self.cache_write,
            UsageField::CacheReadAdded => &mut self.cache_read_added,
            UsageField::CacheWriteAdded => &mut self.cache_write_added,
            UsageField::Reasoning => &mut self.reasoning,
        };
        slot.get_or_insert(value);
    }

    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }
}

/// Usage in the stored convention: `input` counts every prompt token, cache read and write
/// included; `output` counts every output token, reasoning included.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Usage {
    pub input: Option<i64>,
    pub output: Option<i64>,
    pub total: Option<i64>,
    pub cache_read: Option<i64>,
    pub cache_write: Option<i64>,
    pub reasoning: Option<i64>,
}

impl Usage {
    /// Normalises `raw`. `input_includes_cache` is the profile's rule; it is asked only when the
    /// counts themselves do not settle the question.
    pub fn normalize(raw: RawUsage, input_includes_cache: impl FnOnce() -> bool) -> Self {
        let cache_read = raw.cache_read.or(raw.cache_read_added);
        let cache_write = raw.cache_write.or(raw.cache_write_added);
        let cache = cache_read.unwrap_or(0) + cache_write.unwrap_or(0);
        let added_only = (raw.cache_read.is_none() && raw.cache_read_added.is_some())
            || (raw.cache_write.is_none() && raw.cache_write_added.is_some());

        let input = match (raw.input, raw.uncached_input) {
            (Some(input), uncached) => {
                let includes = if cache == 0 {
                    true
                } else if added_only || input < cache {
                    // A total that includes the cache cannot be smaller than the cache.
                    false
                } else if uncached == Some(input) {
                    false
                } else if uncached.is_some_and(|u| u + cache == input) {
                    true
                } else if raw
                    .total
                    .is_some_and(|t| t == input + raw.output.unwrap_or(0) + cache)
                {
                    false
                } else {
                    input_includes_cache()
                };
                Some(if includes { input } else { input + cache })
            }
            (None, Some(uncached)) => Some(uncached + cache),
            (None, None) => None,
        };

        let computed_total = (input.is_some() || raw.output.is_some())
            .then(|| input.unwrap_or(0) + raw.output.unwrap_or(0));
        Self {
            input,
            output: raw.output,
            total: raw.total.max(computed_total),
            cache_read,
            cache_write,
            reasoning: raw.reasoning,
        }
    }

    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// Cache read plus cache write, the part of `input` billed at cache rates.
    pub fn cache(&self) -> i64 {
        self.cache_read.unwrap_or(0) + self.cache_write.unwrap_or(0)
    }
}

/// Langfuse `usage_details`: the key set reveals which producer wrote it.
/// - LangChain handler: `input`/`output` with every `input_*`/`output_*` detail subtracted.
/// - OpenAI wrapper, chat: `prompt_tokens` + `prompt_tokens_details`, prompt includes cache.
/// - OpenAI wrapper, Responses: `input_tokens` + `input_tokens_details`, input includes cache.
/// - Anthropic usage: `input_tokens` + `cache_read_input_tokens`, input excludes cache.
pub fn read_langfuse_usage(value: &json::Value) -> RawUsage {
    let mut raw = RawUsage::default();
    let Some(details) = parse_json_value(value) else {
        return raw;
    };
    let int = |key: &str| details.get(key).and_then(extract_i64);
    let nested = |key: &str, sub: &str| {
        details
            .get(key)
            .and_then(|v| v.get(sub))
            .and_then(extract_i64)
    };

    if let Some(input) = int("input") {
        // LangChain handler: every detail was subtracted from its base count; add back the
        // non-cache ones (audio, …). Cache counts stay separate and are added by `normalize`.
        let detail_sum = |prefix: &str, skip: &[&str]| -> i64 {
            details
                .iter()
                .filter(|(k, _)| k.starts_with(prefix) && !skip.contains(&k.as_str()))
                .filter_map(|(_, v)| extract_i64(v))
                .sum()
        };
        let cache_keys = ["input_cache_read", "input_cache_creation"];
        raw.set(
            UsageField::UncachedInput,
            input + detail_sum("input_", &cache_keys),
        );
        raw.set(
            UsageField::Output,
            int("output").unwrap_or(0) + detail_sum("output_", &[]),
        );
        raw.set(
            UsageField::CacheReadAdded,
            int("input_cache_read").unwrap_or(0),
        );
        raw.set(
            UsageField::CacheWriteAdded,
            int("input_cache_creation").unwrap_or(0),
        );
        raw.set(UsageField::Reasoning, int("output_reasoning").unwrap_or(0));
        raw.set(UsageField::Total, int("total").unwrap_or(0));
        return raw;
    }

    let anthropic_shape = details.contains_key("cache_read_input_tokens")
        || details.contains_key("cache_creation_input_tokens");
    let input_field = if anthropic_shape {
        UsageField::UncachedInput
    } else {
        UsageField::Input
    };
    for key in ["prompt_tokens", "input_tokens"] {
        if let Some(v) = int(key) {
            raw.set(input_field, v);
        }
    }
    for key in ["completion_tokens", "output_tokens"] {
        if let Some(v) = int(key) {
            raw.set(UsageField::Output, v);
        }
    }
    if let Some(v) = int("total_tokens") {
        raw.set(UsageField::Total, v);
    }
    for (key, sub) in [
        ("prompt_tokens_details", "cached_tokens"),
        ("input_tokens_details", "cached_tokens"),
    ] {
        if let Some(v) = nested(key, sub) {
            raw.set(UsageField::CacheRead, v);
        }
    }
    if let Some(v) = int("cache_read_input_tokens") {
        raw.set(UsageField::CacheRead, v);
    }
    if let Some(v) = int("cache_creation_input_tokens") {
        raw.set(UsageField::CacheWrite, v);
    }
    for (key, sub) in [
        ("completion_tokens_details", "reasoning_tokens"),
        ("output_tokens_details", "reasoning_tokens"),
    ] {
        if let Some(v) = nested(key, sub) {
            raw.set(UsageField::Reasoning, v);
        }
    }
    raw
}

/// Vercel AI SDK `ai.response.providerMetadata` (JSON string): the provider's raw usage, the
/// only place an Anthropic cache write (and, in ai@6 `doGenerate`, any cache count) appears.
pub fn read_vercel_provider_metadata(value: &json::Value, raw: &mut RawUsage) {
    let Some(metadata) = parse_json_value(value) else {
        return;
    };
    let int = |path: &[&str]| {
        let mut node = metadata.get(path[0])?;
        for key in &path[1..] {
            node = node.get(*key)?;
        }
        extract_i64(node)
    };
    let fields: [(&[&str], UsageField); 9] = [
        (
            &["anthropic", "usage", "input_tokens"],
            UsageField::UncachedInput,
        ),
        (
            &["anthropic", "usage", "cache_read_input_tokens"],
            UsageField::CacheRead,
        ),
        (
            &["anthropic", "cacheReadInputTokens"],
            UsageField::CacheRead,
        ),
        (
            &["anthropic", "usage", "cache_creation_input_tokens"],
            UsageField::CacheWrite,
        ),
        (
            &["anthropic", "cacheCreationInputTokens"],
            UsageField::CacheWrite,
        ),
        (
            &["bedrock", "usage", "inputTokens"],
            UsageField::UncachedInput,
        ),
        (
            &["bedrock", "usage", "cacheReadInputTokens"],
            UsageField::CacheRead,
        ),
        (
            &["bedrock", "usage", "cacheWriteInputTokens"],
            UsageField::CacheWrite,
        ),
        (&["openai", "cachedPromptTokens"], UsageField::CacheRead),
    ];
    for (path, field) in fields {
        if let Some(v) = int(path) {
            raw.set(field, v);
        }
    }
}

/// The first positive USD value per cost field, trying `tables` in order. A partial report gets
/// its `total` from the parts.
pub fn read_cost(
    attributes: &HashMap<String, json::Value>,
    tables: &[&[CostKey]],
) -> HashMap<String, f64> {
    let mut cost = HashMap::new();
    for CostKey(key, field) in tables.iter().flat_map(|t| t.iter()) {
        if let Some(value) = attributes.get(*key).and_then(usd)
            && value > 0.0
        {
            cost.entry(field.map_key().to_string()).or_insert(value);
        }
    }
    cost
}

/// Langfuse `cost_details`: keys kept as given; a nested object becomes `key_subkey`.
pub fn read_langfuse_cost(value: &json::Value, cost: &mut HashMap<String, f64>) {
    let Some(parsed) = parse_json_value(value) else {
        return;
    };
    for (k, v) in parsed {
        if let Some(s) = v.as_f64() {
            if s > 0.0 {
                cost.entry(k).or_insert(s);
            }
        } else if let Some(obj) = v.as_object() {
            for (sk, sv) in obj {
                if let Some(s) = sv.as_f64()
                    && s > 0.0
                {
                    cost.entry(format!("{k}_{sk}")).or_insert(s);
                }
            }
        }
    }
}

/// A USD amount: a number, a numeric string, or a string with a `USD` suffix (Quarkus writes
/// `Cost.toString()`, e.g. `0.00123USD`). Other currencies are not converted.
fn usd(value: &json::Value) -> Option<f64> {
    extract_f64(value).or_else(|| {
        value
            .as_str()?
            .trim()
            .strip_suffix("USD")?
            .trim()
            .parse()
            .ok()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(f: impl FnOnce(&mut RawUsage)) -> RawUsage {
        let mut r = RawUsage::default();
        f(&mut r);
        r
    }

    #[test]
    fn counts_settle_cache_convention_before_the_profile_rule() {
        let never = || panic!("the counts settle it");
        // Input smaller than its cache cannot include it.
        let u = Usage::normalize(
            raw(|r| {
                r.input = Some(12);
                r.cache_read = Some(5000);
            }),
            never,
        );
        assert_eq!(u.input, Some(5012));
        // Provider's uncached count equal to input: input excludes cache.
        let u = Usage::normalize(
            raw(|r| {
                r.input = Some(200);
                r.uncached_input = Some(200);
                r.cache_read = Some(150);
            }),
            never,
        );
        assert_eq!(u.input, Some(350));
        // Uncached plus cache equal to input: input includes cache.
        let u = Usage::normalize(
            raw(|r| {
                r.input = Some(350);
                r.uncached_input = Some(200);
                r.cache_read = Some(150);
            }),
            never,
        );
        assert_eq!(u.input, Some(350));
        // An emitter total of input + output + cache: input excludes cache.
        let u = Usage::normalize(
            raw(|r| {
                r.input = Some(300);
                r.output = Some(50);
                r.total = Some(450);
                r.cache_write = Some(100);
            }),
            never,
        );
        assert_eq!((u.input, u.total), (Some(400), Some(450)));
    }

    #[test]
    fn profile_rule_decides_ambiguous_counts() {
        let counts = raw(|r| {
            r.input = Some(900);
            r.output = Some(100);
            r.cache_read = Some(700);
        });
        assert_eq!(Usage::normalize(counts, || true).input, Some(900));
        assert_eq!(Usage::normalize(counts, || false).input, Some(1600));
        assert_eq!(Usage::normalize(counts, || false).total, Some(1700));
    }

    #[test]
    fn added_cache_dialect_counts_cache_outside_input() {
        // DeepSeek hit/miss: miss is the uncached input.
        let u = Usage::normalize(
            raw(|r| {
                r.uncached_input = Some(300);
                r.cache_read_added = Some(700);
                r.output = Some(100);
            }),
            || true,
        );
        assert_eq!(
            (u.input, u.cache_read, u.total),
            (Some(1000), Some(700), Some(1100))
        );
        // Pre-semconv `cached_tokens` beside `input_tokens`.
        let u = Usage::normalize(
            raw(|r| {
                r.input = Some(13_890);
                r.cache_read_added = Some(49_920);
                r.output = Some(381);
            }),
            || true,
        );
        assert_eq!((u.input, u.total), (Some(63_810), Some(64_191)));
    }

    #[test]
    fn langfuse_langchain_handler_restores_subtracted_details() {
        let details = json::json!({
            "input": 120, "output": 40, "total": 1060,
            "input_cache_read": 800, "input_cache_creation": 100, "output_reasoning": 30
        });
        let r = read_langfuse_usage(&json::Value::String(details.to_string()));
        let u = Usage::normalize(r, || panic!("uncached input settles it"));
        assert_eq!(u.input, Some(1020));
        assert_eq!((u.cache_read, u.cache_write), (Some(800), Some(100)));
        assert_eq!((u.output, u.reasoning), (Some(70), Some(30)));
        assert_eq!(u.total, Some(1090));
    }

    #[test]
    fn langfuse_openai_responses_and_anthropic_shapes() {
        let responses = json::json!({
            "input_tokens": 900, "output_tokens": 100, "total_tokens": 1000,
            "input_tokens_details": {"cached_tokens": 700},
            "output_tokens_details": {"reasoning_tokens": 40}
        });
        let u = Usage::normalize(read_langfuse_usage(&responses), || true);
        assert_eq!(
            (u.input, u.output, u.cache_read, u.reasoning),
            (Some(900), Some(100), Some(700), Some(40))
        );

        let anthropic = json::json!({
            "input_tokens": 200, "output_tokens": 100,
            "cache_read_input_tokens": 700, "cache_creation_input_tokens": 100
        });
        let u = Usage::normalize(read_langfuse_usage(&anthropic), || panic!("settled"));
        assert_eq!(u.input, Some(1000));
    }

    #[test]
    fn cost_reads_usd_strings_and_skips_other_currencies() {
        let attrs: HashMap<String, json::Value> = [
            ("a".to_string(), json::json!("0.00123USD")),
            ("b".to_string(), json::json!("0.5EUR")),
        ]
        .into();
        let cost = read_cost(
            &attrs,
            &[&[
                CostKey("b", CostField::Total),
                CostKey("a", CostField::Total),
            ]],
        );
        assert_eq!(cost.get("total"), Some(&0.00123));
    }
}
