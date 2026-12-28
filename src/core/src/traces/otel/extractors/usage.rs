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

//! Reads the usage and cost keys an emitter profile names and normalises them to the stored
//! convention. What a key means is decided by the profile (`otel::emitter`), not here.

use std::collections::HashMap;

use config::utils::{flatten::push_formatted_key, json};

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
    /// Output tokens other than reasoning (audio, …).
    OutputParts,
    /// Output tokens excluding reasoning and the other parts, which are reported beside it.
    OutputBase,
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

/// Counts as an emitter reported them: `Some(0)` is a reported zero, `None` is absent.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct RawUsage {
    pub input: Option<i64>,
    pub uncached_input: Option<i64>,
    pub output: Option<i64>,
    pub output_base: Option<i64>,
    pub total: Option<i64>,
    pub cache_read: Option<i64>,
    pub cache_write: Option<i64>,
    pub cache_read_added: Option<i64>,
    pub cache_write_added: Option<i64>,
    pub reasoning: Option<i64>,
    pub output_parts: Option<i64>,
    /// Set by a merge: the cache counts sit outside the input, as the input's report counted.
    pub cache_outside_input: bool,
}

impl RawUsage {
    /// The first positive value per field, else a reported zero, trying `tables` in order. A
    /// key absent in its own spelling is tried flattened, as a client may send the stored column.
    pub fn read(attributes: &HashMap<String, json::Value>, tables: &[&[UsageKey]]) -> Self {
        let mut raw = Self::default();
        let mut flat = String::new();
        for UsageKey(key, field) in tables.iter().flat_map(|t| t.iter()) {
            let value = attributes.get(*key).or_else(|| {
                flat.clear();
                push_formatted_key(&mut flat, key);
                (flat != *key).then(|| attributes.get(&flat)).flatten()
            });
            if let Some(value) = value.and_then(extract_i64) {
                raw.set(*field, value);
            }
        }
        raw
    }

    /// Reports `value` for `field`; a later positive value replaces a zero, never another
    /// positive one. Negative values are not reports.
    pub fn set(&mut self, field: UsageField, value: i64) {
        if value < 0 {
            return;
        }
        let slot = match field {
            UsageField::Input => &mut self.input,
            UsageField::UncachedInput => &mut self.uncached_input,
            UsageField::Output => &mut self.output,
            UsageField::OutputBase => &mut self.output_base,
            UsageField::Total => &mut self.total,
            UsageField::CacheRead => &mut self.cache_read,
            UsageField::CacheWrite => &mut self.cache_write,
            UsageField::CacheReadAdded => &mut self.cache_read_added,
            UsageField::CacheWriteAdded => &mut self.cache_write_added,
            UsageField::Reasoning => &mut self.reasoning,
            UsageField::OutputParts => &mut self.output_parts,
        };
        if slot.is_none_or(|v| v == 0 && value > 0) {
            *slot = Some(value);
        }
    }

    /// Whether an input count, in either form, was reported; an explicit zero is one.
    pub fn has_input(&self) -> bool {
        self.input.is_some() || self.uncached_input.is_some()
    }

    /// Fills each field `self` lacks from `other`; a reported field of `self`, zero included,
    /// wins. Input and its cache dialect come from one report, so the convention is its own.
    pub fn filled_from(self, other: Self) -> Self {
        let source = if !self.has_input() && other.has_input() {
            &other
        } else {
            &self
        };
        Self {
            input: source.input,
            uncached_input: source.uncached_input,
            output: self.output.or(other.output),
            // A reported native output total already counts the parts.
            output_base: if self.output.is_some() {
                None
            } else {
                self.output_base.or(other.output_base)
            },
            total: self.total.or(other.total),
            cache_read: reported(self.cache_read, self.cache_read_added)
                .or(reported(other.cache_read, other.cache_read_added)),
            cache_write: reported(self.cache_write, self.cache_write_added)
                .or(reported(other.cache_write, other.cache_write_added)),
            cache_read_added: None,
            cache_write_added: None,
            reasoning: self.reasoning.or(other.reasoning),
            output_parts: self.output_parts.or(other.output_parts),
            cache_outside_input: source.cache_is_outside_input(),
        }
    }

    /// Whether the cache counts are outside the input count: set by a merge, or only the
    /// dialect's own cache keys were reported.
    fn cache_is_outside_input(&self) -> bool {
        let positive = |v: Option<i64>| v.filter(|v| *v > 0);
        self.cache_outside_input
            || (positive(self.cache_read).is_none() && positive(self.cache_read_added).is_some())
            || (positive(self.cache_write).is_none() && positive(self.cache_write_added).is_some())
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
    /// Output tokens other than reasoning (audio, …) reported without an output count.
    pub output_parts: Option<i64>,
}

impl Usage {
    /// Normalises `raw`. `input_includes_cache` is the profile's rule; it is asked only when the
    /// counts themselves do not settle the question.
    pub fn normalize(raw: RawUsage, input_includes_cache: impl FnOnce() -> bool) -> Self {
        // The reported counts are rebuilt first, with their explicit zeros: the convention
        // check below needs a zero uncached count and the rebuilt output. Zeros are dropped last.
        let hidden = raw
            .reasoning
            .unwrap_or(0)
            .saturating_add(raw.output_parts.unwrap_or(0));
        let reported_output = raw
            .output
            .or_else(|| raw.output_base.map(|base| base.saturating_add(hidden)));
        let added_only = raw.cache_is_outside_input();
        let cache_read = reported(raw.cache_read, raw.cache_read_added);
        let cache_write = reported(raw.cache_write, raw.cache_write_added);
        // Counts are summed saturating: stored counts are Int64 and a sum cannot wrap.
        let cache = cache_read
            .unwrap_or(0)
            .saturating_add(cache_write.unwrap_or(0));

        // A zero input total never overrides a positive uncached count of the same report.
        let input_total = raw
            .input
            .filter(|input| *input > 0 || raw.uncached_input.is_none_or(|u| u == 0));
        let input = match (input_total, raw.uncached_input) {
            (Some(input), uncached) => {
                let includes = if cache == 0 {
                    true
                } else if added_only || input < cache {
                    // A total that includes the cache cannot be smaller than the cache.
                    false
                } else if uncached == Some(input) {
                    false
                } else if uncached.is_some_and(|u| u.saturating_add(cache) == input) {
                    true
                } else if raw.total.is_some_and(|t| {
                    t == input
                        .saturating_add(reported_output.unwrap_or(0))
                        .saturating_add(cache)
                }) {
                    false
                } else {
                    input_includes_cache()
                };
                Some(if includes {
                    input
                } else {
                    input.saturating_add(cache)
                })
            }
            (None, Some(uncached)) => Some(uncached.saturating_add(cache)),
            (None, None) => None,
        };

        // A count of zero is not stored.
        let positive = |v: Option<i64>| v.filter(|v| *v > 0);
        let (input, output) = (positive(input), positive(reported_output));
        let computed_total = (input.is_some() || output.is_some())
            .then(|| input.unwrap_or(0).saturating_add(output.unwrap_or(0)));
        Self {
            input,
            output,
            total: positive(raw.total).max(computed_total),
            cache_read: positive(cache_read),
            cache_write: positive(cache_write),
            reasoning: positive(raw.reasoning),
            output_parts: positive(raw.output_parts),
        }
    }

    pub fn is_empty(&self) -> bool {
        *self == Self::default()
    }

    /// Cache read plus cache write, the part of `input` billed at cache rates.
    pub fn cache(&self) -> i64 {
        self.cache_read
            .unwrap_or(0)
            .saturating_add(self.cache_write.unwrap_or(0))
    }

    /// Output tokens no visible text accounts for: reasoning plus the other reported parts.
    pub fn hidden_output(&self) -> i64 {
        self.reasoning
            .unwrap_or(0)
            .saturating_add(self.output_parts.unwrap_or(0))
    }

    /// Cache and output parts are parts of input and output, so each bounds its total from
    /// below. Applied after estimation, so a part never stands in for a missing total.
    pub fn with_lower_bounds(mut self) -> Self {
        let cache = self.cache();
        if cache > 0 {
            self.input = Some(self.input.unwrap_or(0).max(cache));
        }
        let hidden = self.hidden_output();
        if hidden > 0 {
            self.output = Some(self.output.unwrap_or(0).max(hidden));
        }
        if self.input.is_some() || self.output.is_some() {
            let sum = self
                .input
                .unwrap_or(0)
                .saturating_add(self.output.unwrap_or(0));
            self.total = self.total.max(Some(sum));
        }
        self
    }
}

/// Langfuse `usage_details`: the key set reveals which producer wrote it, and with it whether
/// the input count includes cache (OpenAI wrappers) or not (LangChain handler, Anthropic).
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
                .fold(0, i64::saturating_add)
        };
        let cache_keys = ["input_cache_read", "input_cache_creation"];
        raw.set(
            UsageField::UncachedInput,
            input.saturating_add(detail_sum("input_", &cache_keys)),
        );
        // The base excludes its details; they stay separate so a merge can rebuild the total
        // from the merged parts without counting another report's reasoning twice.
        if let Some(output) = int("output") {
            raw.set(UsageField::OutputBase, output);
        }
        raw.set(
            UsageField::OutputParts,
            detail_sum("output_", &["output_reasoning"]),
        );
        for (field, key) in [
            (UsageField::CacheReadAdded, "input_cache_read"),
            (UsageField::CacheWriteAdded, "input_cache_creation"),
            (UsageField::Reasoning, "output_reasoning"),
            (UsageField::Total, "total"),
        ] {
            if let Some(v) = int(key) {
                raw.set(field, v);
            }
        }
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

/// The first positive USD value per cost field, trying `tables` in order.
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

/// One cache count from its two slots: a positive value, else a reported zero, else absent.
fn reported(plain: Option<i64>, added: Option<i64>) -> Option<i64> {
    let positive = |v: Option<i64>| v.filter(|v| *v > 0);
    positive(plain).or(positive(added)).or(plain).or(added)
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

    fn never_asked() -> bool {
        panic!("the counts settle it")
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
    fn a_native_field_wins_and_langfuse_fills_only_the_gaps() {
        let details = json::json!({
            "input": 200, "output": 100, "input_cache_read": 700, "input_cache_creation": 100
        });
        let langfuse = read_langfuse_usage(&details);
        // Native cache miss and write; Langfuse supplies the read: the counts settle it.
        let native = raw(|r| {
            r.input = Some(200);
            r.cache_write = Some(100);
        });
        let u = Usage::normalize(native.filled_from(langfuse), never_asked);
        assert_eq!(
            (u.input, u.cache_read, u.cache_write),
            (Some(1000), Some(700), Some(100))
        );
        // A native count that already includes its cache is not raised by Langfuse's.
        let native = raw(|r| {
            r.input = Some(1000);
            r.cache_read = Some(700);
        });
        let u = Usage::normalize(native.filled_from(langfuse), || true);
        assert_eq!((u.input, u.cache_write), (Some(1000), Some(100)));
        // Conflicting Langfuse counts never replace native ones.
        let native = raw(|r| {
            r.input = Some(200);
            r.output = Some(100);
            r.cache_read = Some(700);
            r.cache_write = Some(100);
        });
        let conflicting = read_langfuse_usage(&json::json!({
            "input": 400, "output": 160, "input_cache_read": 700, "input_cache_creation": 100
        }));
        let u = Usage::normalize(native.filled_from(conflicting), never_asked);
        assert_eq!((u.input, u.output), (Some(1000), Some(100)));
        // With nothing native, Langfuse's report is taken whole.
        assert_eq!(
            Usage::normalize(RawUsage::default().filled_from(langfuse), never_asked),
            Usage::normalize(langfuse, never_asked)
        );
    }

    #[test]
    fn reasoning_is_merged_once_and_added_to_the_other_output_parts() {
        let audio = read_langfuse_usage(&json::json!({
            "input": 10, "output_audio": 40, "output_reasoning": 5
        }));
        // Native reasoning wins over Langfuse's; audio is a separate part.
        let native = raw(|r| r.reasoning = Some(7));
        let u = Usage::normalize(native.filled_from(audio), || true);
        assert_eq!((u.reasoning, u.output_parts), (Some(7), Some(40)));
        assert_eq!(u.hidden_output(), 47);
        assert_eq!(u.with_lower_bounds().output, Some(47));
    }

    #[test]
    fn langfuse_output_details_alone_are_parts_not_an_output_count() {
        let details = json::json!({ "input": 10, "output_audio": 40, "output_reasoning": 7 });
        let u = Usage::normalize(read_langfuse_usage(&details), || true);
        assert_eq!(
            (u.output, u.output_parts, u.reasoning),
            (None, Some(40), Some(7))
        );
        assert_eq!(u.with_lower_bounds().output, Some(47));
        // Beside a base count they are added back into it.
        let details = json::json!({ "input": 10, "output": 5, "output_audio": 40 });
        let u = Usage::normalize(read_langfuse_usage(&details), || true);
        assert_eq!((u.output, u.output_parts), (Some(45), Some(40)));
    }

    #[test]
    fn an_explicit_zero_is_a_report_that_wins_but_stores_no_count() {
        let langfuse = read_langfuse_usage(&json::json!({
            "input": 400, "output": 160, "input_cache_read": 700, "input_cache_creation": 100
        }));
        // Native cache write 0 is not replaced by Langfuse's 100.
        let native = raw(|r| {
            r.set(UsageField::Input, 200);
            r.set(UsageField::Output, 100);
            r.set(UsageField::CacheRead, 700);
            r.set(UsageField::CacheWrite, 0);
        });
        let u = Usage::normalize(native.filled_from(langfuse), never_asked);
        assert_eq!(
            (u.input, u.cache_write, u.output),
            (Some(900), None, Some(100))
        );
        // A later positive value replaces a zero within one report, never the reverse.
        let mut r = RawUsage::default();
        r.set(UsageField::Input, 0);
        r.set(UsageField::Input, 5);
        r.set(UsageField::Input, 0);
        assert_eq!(r.input, Some(5));
        // Zero input with no cache is as unreported as before; beside a cache it is cached.
        let zero = raw(|r| r.set(UsageField::Input, 0));
        assert_eq!(Usage::normalize(zero, never_asked), Usage::default());
        let cached = raw(|r| {
            r.set(UsageField::Input, 0);
            r.set(UsageField::CacheRead, 1000);
        });
        assert_eq!(Usage::normalize(cached, never_asked).input, Some(1000));
        // A native zero input wins over Langfuse's count.
        assert!(zero.filled_from(langfuse).has_input());
        assert_eq!(
            Usage::normalize(zero.filled_from(langfuse), never_asked).input,
            Some(800)
        );
    }

    #[test]
    fn the_convention_is_decided_from_the_reported_counts_with_their_zeros() {
        // A fully cached prompt: a reported zero uncached count settles that input includes it.
        let cached = raw(|r| {
            r.set(UsageField::Input, 700);
            r.set(UsageField::UncachedInput, 0);
            r.set(UsageField::CacheRead, 700);
        });
        let u = Usage::normalize(cached, never_asked);
        assert_eq!((u.input, u.cache_read), (Some(700), Some(700)));
        // The output rebuilt from Langfuse's parts is the one the total is checked against.
        let native = raw(|r| {
            r.set(UsageField::Input, 300);
            r.set(UsageField::CacheWrite, 100);
            r.set(UsageField::Total, 450);
        });
        let langfuse = read_langfuse_usage(&json::json!({
            "input": 300, "input_cache_creation": 100, "output": 20, "output_audio": 30
        }));
        let u = Usage::normalize(native.filled_from(langfuse), never_asked);
        assert_eq!(
            (u.input, u.output, u.total),
            (Some(400), Some(50), Some(450))
        );
    }

    #[test]
    fn a_zero_input_total_does_not_mask_a_reported_cache_miss() {
        let miss = raw(|r| {
            r.set(UsageField::Input, 0);
            r.set(UsageField::UncachedInput, 300);
            r.set(UsageField::CacheReadAdded, 700);
        });
        assert_eq!(Usage::normalize(miss, never_asked).input, Some(1000));
        // Without an uncached count the zero still means a fully cached prompt.
        let cached = raw(|r| {
            r.set(UsageField::Input, 0);
            r.set(UsageField::CacheRead, 700);
        });
        assert_eq!(Usage::normalize(cached, never_asked).input, Some(700));
    }

    #[test]
    fn borrowed_input_keeps_the_convention_of_its_own_report() {
        // Native cache outside its (absent) input; Langfuse's OpenAI input includes cache.
        let native = raw(|r| r.set(UsageField::CacheReadAdded, 700));
        let langfuse = read_langfuse_usage(&json::json!({
            "prompt_tokens": 1000, "completion_tokens": 100
        }));
        let u = Usage::normalize(native.filled_from(langfuse), || true);
        assert_eq!((u.input, u.cache_read), (Some(1000), Some(700)));
        // The other way round, native input outside the cache keeps its own convention.
        let native = raw(|r| {
            r.set(UsageField::Input, 300);
            r.set(UsageField::CacheReadAdded, 700);
        });
        let u = Usage::normalize(native.filled_from(langfuse), || true);
        assert_eq!(u.input, Some(1000));
    }

    #[test]
    fn a_borrowed_output_base_is_rebuilt_from_the_merged_parts() {
        let langfuse = read_langfuse_usage(&json::json!({
            "input": 10, "output": 20, "output_audio": 40, "output_reasoning": 5
        }));
        let native = raw(|r| r.set(UsageField::Reasoning, 7));
        let u = Usage::normalize(native.filled_from(langfuse), || true);
        assert_eq!(
            (u.output, u.reasoning, u.output_parts),
            (Some(67), Some(7), Some(40))
        );
        // A native output total wins; the audio it lacks stays a lower bound.
        let native = raw(|r| r.set(UsageField::Output, 30));
        let u = Usage::normalize(native.filled_from(langfuse), || true).with_lower_bounds();
        assert_eq!(u.output, Some(45));
        // Alone, the report rebuilds as before: base plus every detail.
        assert_eq!(Usage::normalize(langfuse, || true).output, Some(65));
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
