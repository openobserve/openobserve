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

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use utoipa::ToSchema;

use super::{
    EvidenceTarget, TimeWindow,
    evidence::{decode_output, prometheus_time_us, sql_query, sql_rows},
};
use crate::meta::oncall::confidence::COMPARE_SERVICE_VERSIONS;

pub const VARIANCE_CI_KIND: &str = "variance";

pub const RUM_SOURCE: &str = "logs/_rumdata";

pub const TRACES_SOURCE: &str = "traces/*";

/// Takes its page offset as a top-level `from` argument.
const GET_LATEST_TRACES: &str = "GetLatestTraces";

const META_KEY: &str = "_o2_meta";
const BOUNDS_KEY: &str = "_o2_request_bounds";
/// The `downsample.function` of the proxy's sampled fallback.
const SAMPLED_FUNCTION: &str = "sample";
/// Bucket aggregates that keep a value for every bucket holding a point.
const BUCKET_AGGREGATES: [&str; 3] = ["max", "min", "avg"];
/// Code execution prints whatever it is given, so its output is not the server's.
const UNTRUSTED_FIRST_PARTY: [&str; 1] = ["ExecuteCode"];
const AGGREGATE_FUNCTIONS: [&str; 10] = [
    "count",
    "sum",
    "avg",
    "min",
    "max",
    "mean",
    "median",
    "stddev",
    "variance",
    "array_agg",
];

const TRACE_METRICS: [&str; 3] = ["error_rate", "p95", "p99"];
const ENDPOINT_METRICS: [&str; 2] = ["error_rate", "p95"];
const RUM_METRICS: [&str; 5] = [
    "error_view_rate",
    "loading_time_p75",
    "lcp_p75",
    "inp_p75",
    "cls_p75",
];

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct RequestedWindow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_us: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_us: Option<i64>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, ToSchema)]
#[serde(transparent)]
pub struct Num(pub f64);

impl PartialEq for Num {
    fn eq(&self, other: &Self) -> bool {
        self.0.to_bits() == other.0.to_bits()
    }
}

impl Eq for Num {}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct AdverseMetric {
    pub scope: String,
    pub metric: String,
    pub delta: Num,
    pub lo: Num,
    pub hi: Num,
    pub ci_kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct ComparisonCitation {
    pub service: String,
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window: Option<TimeWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub baseline_window: Option<TimeWindow>,
    #[serde(default)]
    pub arms_with_version: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub adverse: Vec<AdverseMetric>,
}

impl ComparisonCitation {
    pub fn decisive_metrics(&self) -> impl Iterator<Item = &AdverseMetric> {
        self.adverse
            .iter()
            .filter(|m| m.ci_kind == VARIANCE_CI_KIND)
    }

    pub fn is_decisive(&self) -> bool {
        self.arms_with_version == 1 && self.decisive_metrics().next().is_some()
    }

    pub fn names(&self, service: &str, version: &str) -> bool {
        self.service == service && self.version == version && self.is_decisive()
    }
}

/// How the proxy downsampled a PromQL range result (`_o2_meta.downsample`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct Downsample {
    /// `max`, `min`, `avg`, or `sample` for the unwrapped fallback.
    pub function: String,
    /// A point's time is its bucket's end, so onset is known only to within this width.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bucket_us: Option<i64>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lossy: bool,
}

impl Downsample {
    /// A bucket's one value can hide a spike or a dip inside it, so no function shows absence;
    /// `max`, `min` and `avg` still show that the bucket held data.
    pub fn shows_data(&self) -> bool {
        !self.lossy && BUCKET_AGGREGATES.contains(&self.function.as_str())
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CallCoverage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requested_window: Option<RequestedWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_window: Option<TimeWindow>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_partial: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub has_more: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<Object>)]
    pub next_after: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub insufficient: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page_offset: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub comparison: Option<ComparisonCitation>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub proxy_metadata: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub downsample: Option<Downsample>,
    /// Series the proxy left out of the result.
    #[serde(default, skip_serializing_if = "is_zero")]
    pub series_omitted: u32,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub rows_cut: bool,
    /// The transcript holds only a pointer to the spilled result, which the agent may not
    /// have read in full.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub spilled: bool,
    /// Whether the returned values hold data: rows of zero or null aggregates hold none. `None`
    /// when the cells were not readable, such as a text table.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_shown: Option<bool>,
}

impl CallCoverage {
    /// Server flags such as `is_partial` reach every result, even through an older o2-ai; only
    /// the proxy's own metadata shows a coverage-aware agent.
    pub fn has_grading_metadata(&self) -> bool {
        self.proxy_metadata
    }

    pub fn cursor_remains(&self) -> bool {
        self.next_after.as_ref().is_some_and(|v| match v {
            Value::Null => false,
            Value::String(s) => !s.is_empty(),
            Value::Array(a) => !a.is_empty(),
            Value::Object(o) => !o.is_empty(),
            _ => true,
        })
    }

    /// Whether a value missing from the result is missing from the data, not cut or bucketed away.
    pub fn shows_absence(&self) -> bool {
        self.uncut() && self.downsample.is_none()
    }

    /// The server or proxy said the result is cut short; unflagged results are not assumed so.
    pub fn known_incomplete(&self) -> bool {
        !self.shows_absence()
            || self.has_more == Some(true)
            || self.cursor_remains()
            || self.insufficient == Some(true)
    }

    pub fn bucket_us(&self) -> Option<i64> {
        self.downsample.as_ref()?.bucket_us
    }

    /// Every row of the window was read and nothing was bucketed away: enough to rule out.
    pub fn is_complete(&self) -> bool {
        self.fully_read() && self.downsample.is_none()
    }

    /// Every bucket of the window was read: enough to show the data was there.
    pub fn reads_presence(&self) -> bool {
        self.fully_read() && self.downsample.as_ref().is_none_or(Downsample::shows_data)
    }

    fn uncut(&self) -> bool {
        self.is_partial != Some(true) && !self.spilled && !self.rows_cut && self.series_omitted == 0
    }

    fn fully_read(&self) -> bool {
        let signalled = self.is_partial == Some(false) || self.has_more == Some(false);
        signalled
            && self.uncut()
            && self.has_more != Some(true)
            && !self.cursor_remains()
            && self.insufficient != Some(true)
            && self.page_offset.unwrap_or(0) == 0
            && self.effective_window.is_some()
    }
}

/// How a SQL query caps its rows.
enum SqlLimit {
    Unlimited,
    /// One trailing `LIMIT n`: fewer rows than `n` prove nothing was cut.
    Final(i64),
    /// A `FETCH`, a nested or second `LIMIT`, or an `OFFSET`: a cut cannot be ruled out.
    Unprovable,
}

pub fn call_coverage(
    tool: &str,
    input: &Value,
    body: &Value,
    target: &EvidenceTarget,
) -> CallCoverage {
    let trusted = first_party(tool);
    let server = body
        .as_object()
        .filter(|b| trusted && !b.contains_key("output"));
    let meta = trusted.then(|| meta_of(body)).flatten();
    let flag = |key: &str| {
        server
            .and_then(|b| b.get(key))
            .or_else(|| meta.as_ref().and_then(|m| m.get(key)))
    };
    let bool_flag = |key: &str| flag(key).and_then(Value::as_bool);
    let meta_flag = |key: &str| {
        meta.as_ref()
            .and_then(|m| m.get(key))
            .and_then(Value::as_bool)
            == Some(true)
    };
    let rows_cut = meta_flag("rows_cut")
        || limit_cut(target, input, body)
        || (tool == GET_LATEST_TRACES && trace_page_full(input, body));
    let series_omitted = meta.as_ref().map_or(0, omitted_series);
    let cut = rows_cut || meta_flag("series_cut") || series_omitted > 0;
    let mut next_after = flag("next_after").cloned();
    if meta
        .as_ref()
        .and_then(|m| m.get("next_after_truncated"))
        .and_then(Value::as_bool)
        == Some(true)
    {
        next_after = Some(Value::Bool(true));
    }
    let bounds = flag(BOUNDS_KEY);
    let requested_window =
        bounds
            .and_then(|b| b.get("requested_window"))
            .map(|w| RequestedWindow {
                start_us: as_i64(w.get("start_us")),
                end_us: as_i64(w.get("end_us")),
            });
    let server_bounds = server.and_then(|b| {
        let start = as_i64(b.get("new_start_time"))?;
        let end = as_i64(b.get("new_end_time"))?;
        (start <= end).then_some(TimeWindow { start, end })
    });
    let asked = match (target.start_us, target.end_us) {
        (Some(start), Some(end)) if start <= end && server.is_some() => {
            Some(TimeWindow { start, end })
        }
        _ => None,
    };
    let effective_window = match (
        bounds.and_then(|b| window_of(b.get("effective_window"))),
        server_bounds,
    ) {
        (Some(proxy), Some(server)) => overlap(proxy, server),
        (proxy, server) => proxy.or(server).or(asked),
    };
    let page_offset = sql_query(input)
        .and_then(|q| q.get("from"))
        .or_else(|| input.get("from").filter(|_| tool == GET_LATEST_TRACES))
        .and_then(Value::as_i64);
    let comparison = (tool == COMPARE_SERVICE_VERSIONS)
        .then(|| server.and_then(|b| comparison_of(input, b)))
        .flatten();
    let insufficient = bool_flag("insufficient").or_else(|| {
        server
            .filter(|_| tool == COMPARE_SERVICE_VERSIONS)
            .and_then(sections_insufficient)
    });
    let downsample = meta
        .as_ref()
        .and_then(|m| downsample_of(m.get("downsample")?));
    let evaluations = window_of(flag("evaluation_window")).or_else(|| {
        Some(TimeWindow {
            start: target.start_us?,
            end: target.end_us?,
        })
    });
    let data_shown = data_shown(target, body, evaluations, downsample.as_ref());
    CallCoverage {
        requested_window: requested_window.or(Some(RequestedWindow {
            start_us: target.start_us,
            end_us: target.end_us,
        })
        .filter(|w| w.start_us.is_some() || w.end_us.is_some())),
        effective_window,
        is_partial: if cut {
            Some(true)
        } else {
            bool_flag("is_partial")
        },
        has_more: bool_flag("has_more"),
        next_after,
        insufficient,
        page_offset,
        comparison,
        proxy_metadata: meta.is_some() || bounds.is_some(),
        downsample,
        series_omitted,
        rows_cut,
        spilled: meta.as_ref().is_some_and(|m| m.contains_key("spill")),
        data_shown,
    }
}

/// The ledger strips `o2_` from OpenObserve MCP tools and keeps every other origin's prefix or
/// lowercase built-in name, so only a bare PascalCase name is the server's own output.
fn first_party(tool: &str) -> bool {
    tool.starts_with(|c: char| c.is_ascii_uppercase())
        && tool.chars().all(|c| c.is_ascii_alphanumeric())
        && !UNTRUSTED_FIRST_PARTY.contains(&tool)
}

fn meta_of(body: &Value) -> Option<Map<String, Value>> {
    if let Some(meta) = body.get(META_KEY).and_then(Value::as_object) {
        return Some(meta.clone());
    }
    let text = body
        .as_str()
        .or_else(|| body.get("output").and_then(Value::as_str))?;
    text.lines().find_map(|line| {
        let value: Value = serde_json::from_str(line.trim()).ok()?;
        value.get(META_KEY)?.as_object().cloned()
    })
}

/// Samples hold data when one is a nonzero number. Rows of an aggregate query do when a numeric
/// cell is nonzero (a zero count or a null max is no data); any row of a raw read does.
fn data_shown(
    target: &EvidenceTarget,
    body: &Value,
    evaluations: Option<TimeWindow>,
    downsample: Option<&Downsample>,
) -> Option<bool> {
    let text = body
        .as_str()
        .or_else(|| body.get("output").and_then(Value::as_str));
    let parsed = text.and_then(|t| serde_json::from_str::<Value>(t).ok());
    let body = parsed.as_ref().unwrap_or(body);
    if let Some(result) = body
        .pointer("/data/result")
        .or_else(|| body.get("result"))
        .and_then(Value::as_array)
    {
        return samples_hold_data(result, evaluations, downsample);
    }
    if body.get("hits").is_none() && body.get("format").is_none() {
        return None;
    }
    // A CSV or markdown result empties `hits` and keeps its rows as text in `data`.
    let rows = sql_rows(body)?;
    let aggregate = target.sql.as_deref().is_some_and(is_aggregate_sql);
    Some(
        rows.iter()
            .filter(|cells| !cells.is_empty())
            .any(|cells| !aggregate || cells.values().any(|v| nonzero(v, false))),
    )
}

/// A `LIMIT` or request `size` may have cut rows unless fewer rows than the cap came back.
fn limit_cut(target: &EvidenceTarget, input: &Value, body: &Value) -> bool {
    let Some(sql) = target.sql.as_deref() else {
        return false;
    };
    let decoded = decode_output(body);
    let size = positive_size(sql_query(input).and_then(|q| q.get("size")))
        .or_else(|| positive_size(decoded.get("size")));
    let cap = match sql_limit(sql) {
        SqlLimit::Unlimited => size,
        SqlLimit::Final(n) => Some(size.map_or(n, |size| size.min(n))),
        SqlLimit::Unprovable => return true,
    };
    let rows = sql_rows(body).map(|rows| i64::try_from(rows.len()).unwrap_or(i64::MAX));
    // The VRL drops or adds rows after the page is cut, so the rows fetched tell if it was full.
    let fetched = decoded.get("fetched_rows").and_then(Value::as_i64);
    cap.is_some_and(|cap| fetched.or(rows).is_none_or(|rows| rows >= cap))
}

/// The trace list stops at `size` without saying more traces exist, so a full page may be cut.
fn trace_page_full(input: &Value, body: &Value) -> bool {
    let decoded = decode_output(body);
    let size = positive_size(decoded.get("size")).or_else(|| positive_size(input.get("size")));
    let rows = sql_rows(body).map(|rows| i64::try_from(rows.len()).unwrap_or(i64::MAX));
    match size {
        Some(cap) => rows.is_none_or(|rows| rows >= cap),
        // Without a known page cap, any returned or unreadable rows could have been truncated.
        None => rows.is_none_or(|rows| rows > 0),
    }
}

fn positive_size(v: Option<&Value>) -> Option<i64> {
    let n = match v? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse::<i64>().ok(),
        _ => None,
    }?;
    (n > 0).then_some(n)
}

fn sql_limit(sql: &str) -> SqlLimit {
    let text = without_literals(sql).to_ascii_lowercase();
    let limits = keyword_at(&text, "limit");
    let skips = keyword_at(&text, "offset")
        .into_iter()
        .any(|at| !zero_offset(&text[at + "offset".len()..]));
    if !keyword_at(&text, "fetch").is_empty() || limits.len() > 1 || skips {
        return SqlLimit::Unprovable;
    }
    match limits.first() {
        None => SqlLimit::Unlimited,
        Some(at) => {
            final_limit(&text[at + "limit".len()..]).map_or(SqlLimit::Unprovable, SqlLimit::Final)
        }
    }
}

/// `n`, at most `OFFSET 0`, then the end of the query; a `)` after it means a nested query.
fn final_limit(rest: &str) -> Option<i64> {
    let rest = rest.trim().trim_end_matches(';').trim_end();
    let mut parts = rest.split_whitespace();
    let n = parts.next()?.parse::<i64>().ok()?;
    match (parts.next(), parts.next(), parts.next()) {
        (None, ..) | (Some("offset"), Some("0"), None) => Some(n),
        _ => None,
    }
}

/// `OFFSET 0` ending the query skips no row.
fn zero_offset(rest: &str) -> bool {
    rest.trim().trim_end_matches(';').trim_end() == "0"
}

fn keyword_at(text: &str, word: &str) -> Vec<usize> {
    let ident = |c: char| c.is_ascii_alphanumeric() || c == '_';
    text.match_indices(word)
        .map(|(at, _)| at)
        .filter(|&at| {
            !text[..at].chars().next_back().is_some_and(ident)
                && !text[at + word.len()..].chars().next().is_some_and(ident)
        })
        .collect()
}

/// The SQL with each single-quoted literal blanked, so `'rate limit'` is no keyword; a
/// backslash-escaped quote stays inside its literal.
fn without_literals(sql: &str) -> String {
    let mut quoted = false;
    let mut escaped = false;
    sql.chars()
        .map(|c| {
            if escaped {
                escaped = false;
                ' '
            } else if quoted && c == '\\' {
                escaped = true;
                ' '
            } else if c == '\'' {
                quoted = !quoted;
                ' '
            } else if quoted {
                ' '
            } else {
                c
            }
        })
        .collect()
}

fn overlap(a: TimeWindow, b: TimeWindow) -> Option<TimeWindow> {
    let start = a.start.max(b.start);
    let end = a.end.min(b.end);
    (start <= end).then_some(TimeWindow { start, end })
}

fn samples_hold_data(
    result: &[Value],
    evaluations: Option<TimeWindow>,
    downsample: Option<&Downsample>,
) -> Option<bool> {
    // A nonzero sample outside the requested grid proves neither presence nor an empty graph.
    let mut outside = false;
    let mut sample = |pair: &[Value]| {
        if !pair.get(1).is_some_and(|v| nonzero(v, true)) {
            return false;
        }
        let inside = evaluations.is_none_or(|window| {
            prometheus_time_us(pair.first()).is_some_and(|end| {
                window.contains(end)
                    && downsample.is_none_or(|d| {
                        d.bucket_us
                            .is_some_and(|width| end.saturating_sub(width) >= window.start)
                    })
            })
        });
        outside |= !inside;
        inside
    };
    // A scalar or string result is one `[time, value]` pair.
    let found = if result.first().is_some_and(Value::is_number) {
        sample(result)
    } else {
        result.iter().any(|series| {
            series
                .get("value")
                .into_iter()
                .chain(
                    series
                        .get("values")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten(),
                )
                .filter_map(Value::as_array)
                .any(|pair| sample(pair))
        })
    };
    (found || !outside).then_some(found)
}

/// A finite nonzero number; a PromQL sample carries it as text.
fn nonzero(v: &Value, text: bool) -> bool {
    let n = match v {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if text => s.trim().parse::<f64>().ok(),
        _ => None,
    };
    n.is_some_and(|n| n.is_finite() && n != 0.0)
}

fn is_aggregate_sql(sql: &str) -> bool {
    let sql = sql.to_ascii_lowercase();
    if sql
        .split_whitespace()
        .collect::<Vec<_>>()
        .windows(2)
        .any(|w| w == ["group", "by"])
    {
        return true;
    }
    let mut rest = sql.as_str();
    while let Some(at) = rest.find('(') {
        let name = rest[..at]
            .trim_end()
            .rsplit(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .next()
            .unwrap_or_default();
        if AGGREGATE_FUNCTIONS.contains(&name) || name.starts_with("approx_") {
            return true;
        }
        rest = &rest[at + 1..];
    }
    false
}

fn is_zero(n: &u32) -> bool {
    *n == 0
}

/// A truncated omitted list still left out at least one series more than it names.
fn omitted_series(meta: &Map<String, Value>) -> u32 {
    let listed = meta
        .get("series_omitted")
        .and_then(Value::as_array)
        .map_or(0, Vec::len);
    let truncated = meta
        .get("series_omitted_truncated")
        .and_then(Value::as_bool)
        == Some(true);
    u32::try_from(listed + usize::from(truncated)).unwrap_or(u32::MAX)
}

fn downsample_of(v: &Value) -> Option<Downsample> {
    let function = v.get("function")?.as_str()?.to_string();
    let lossy =
        v.get("lossy").and_then(Value::as_bool) == Some(true) || function == SAMPLED_FUNCTION;
    let bucket_us = v
        .get("effective_step")
        .and_then(|step| match step {
            Value::Number(n) => n.as_f64().map(|secs| (secs * 1_000_000.0) as i64),
            Value::String(s) => step_us(s),
            _ => None,
        })
        .filter(|us| *us > 0);
    Some(Downsample {
        function,
        bucket_us,
        lossy,
    })
}

/// A Prometheus duration such as `480s`, `8m` or `1h30m`, in microseconds.
fn step_us(s: &str) -> Option<i64> {
    let mut total: i64 = 0;
    let mut rest = s.trim();
    if rest.is_empty() {
        return None;
    }
    while !rest.is_empty() {
        let digits = rest
            .find(|c: char| !c.is_ascii_digit())
            .unwrap_or(rest.len());
        let n: i64 = rest[..digits].parse().ok()?;
        rest = &rest[digits..];
        let unit_len = rest
            .find(|c: char| c.is_ascii_digit())
            .unwrap_or(rest.len());
        let unit_us: i64 = match &rest[..unit_len] {
            "ms" => 1_000,
            "s" | "" => 1_000_000,
            "m" => 60_000_000,
            "h" => 3_600_000_000,
            "d" => 86_400_000_000,
            "w" => 604_800_000_000,
            _ => return None,
        };
        rest = &rest[unit_len..];
        total = total.checked_add(n.checked_mul(unit_us)?)?;
    }
    Some(total)
}

fn as_i64(v: Option<&Value>) -> Option<i64> {
    v.and_then(Value::as_i64)
}

fn window_of(v: Option<&Value>) -> Option<TimeWindow> {
    let v = v?;
    let start = as_i64(v.get("start_us"))?;
    let end = as_i64(v.get("end_us"))?;
    (start <= end).then_some(TimeWindow { start, end })
}

fn sections_insufficient(body: &Map<String, Value>) -> Option<bool> {
    let flags: Vec<bool> = ["traces", "rum"]
        .iter()
        .filter_map(|k| body.get(*k)?.get("insufficient")?.as_bool())
        .collect();
    (!flags.is_empty()).then(|| flags.iter().all(|f| *f))
}

fn adverse(
    scope: &str,
    metric: &str,
    delta: &Value,
    source: Option<&str>,
) -> Option<AdverseMetric> {
    let num = |k: &str| delta.get(k).and_then(Value::as_f64);
    let flag = |k: &str| delta.get(k).and_then(Value::as_bool);
    let lo = num("lo")?;
    let worse =
        flag("insufficient") == Some(false) && flag("straddles_zero") == Some(false) && lo > 0.0;
    worse.then(|| AdverseMetric {
        scope: scope.to_string(),
        metric: metric.to_string(),
        delta: Num(num("delta").unwrap_or_default()),
        lo: Num(lo),
        hi: Num(num("hi").unwrap_or_default()),
        ci_kind: delta
            .get("ci_kind")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        source: source.map(str::to_string),
    })
}

fn arm_window(arm: &Value) -> Option<TimeWindow> {
    let start = as_i64(arm.get("start_time"))?;
    let end = as_i64(arm.get("end_time"))?;
    (start <= end).then_some(TimeWindow { start, end })
}

fn comparison_of(input: &Value, body: &Map<String, Value>) -> Option<ComparisonCitation> {
    let text = |v: Option<&Value>| {
        v.and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
    };
    let a = body.get("arms").and_then(|arms| arms.get("a"))?;
    let b = body.get("arms").and_then(|arms| arms.get("b"));
    let version = text(a.get("version"))?;
    let service =
        text(body.get("service")).or_else(|| text(input.pointer("/request_body/service")))?;
    let baseline_version = b.and_then(|b| text(b.get("version")));
    let arms_with_version = 1 + u32::from(baseline_version.as_deref() == Some(version.as_str()));

    let mut adverse_metrics = Vec::new();
    if let Some(traces) = body
        .get("traces")
        .filter(|t| t.get("insufficient") == Some(&Value::Bool(false)))
    {
        for metric in TRACE_METRICS {
            if let Some(m) = traces
                .get(metric)
                .and_then(|d| adverse("traces", metric, d, Some(TRACES_SOURCE)))
            {
                adverse_metrics.push(m);
            }
        }
        for endpoint in traces
            .get("endpoints")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let stream = text(endpoint.get("source_stream"));
            let operation = text(endpoint.get("operation")).unwrap_or_default();
            let scope = format!(
                "endpoint:{}/{operation}",
                stream.as_deref().unwrap_or_default()
            );
            let source = stream.map(|s| format!("traces/{s}"));
            for metric in ENDPOINT_METRICS {
                if let Some(m) = endpoint
                    .get(metric)
                    .and_then(|d| adverse(&scope, metric, d, source.as_deref()))
                {
                    adverse_metrics.push(m);
                }
            }
        }
    }
    if let Some(rum) = body
        .get("rum")
        .filter(|r| r.get("insufficient") == Some(&Value::Bool(false)))
    {
        for metric in RUM_METRICS {
            if let Some(m) = rum
                .get(metric)
                .and_then(|d| adverse("rum", metric, d, Some(RUM_SOURCE)))
            {
                adverse_metrics.push(m);
            }
        }
    }
    Some(ComparisonCitation {
        service,
        version,
        baseline_version,
        version_key: text(a.get("version_key")),
        image: text(a.get("image")),
        window: arm_window(a),
        baseline_window: b.and_then(arm_window),
        arms_with_version,
        adverse: adverse_metrics,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::meta::oncall::rca_run::evidence_target;

    const SQL: &str = "SearchSQL";

    fn sql_input(from: i64) -> Value {
        json!({"type": "logs", "request_body": {"query": {"sql": "SELECT 1", "start_time": 10, "end_time": 20, "from": from}}})
    }

    fn coverage(tool: &str, input: &Value, body: Value) -> CallCoverage {
        call_coverage(tool, input, &body, &evidence_target(tool, input))
    }

    fn delta(lo: f64, straddles: bool, insufficient: bool, ci_kind: &str) -> Value {
        json!({"a": 2.0, "b": 1.0, "delta": 1.0, "lo": lo, "hi": 1.5, "straddles_zero": straddles, "insufficient": insufficient, "ci_kind": ci_kind})
    }

    fn compare_body(traces: Value) -> Value {
        json!({
            "service": "payments",
            "arms": {
                "a": {"version": "v1.4.2", "version_key": "vk-a", "image": "img:a", "start_time": 100, "end_time": 200},
                "b": {"version": "v1.4.1", "start_time": 0, "end_time": 100},
            },
            "traces": traces,
            "notes": [],
        })
    }

    #[test]
    fn completeness_flags_and_cursor_types_are_read_from_the_raw_body() {
        let input = sql_input(0);
        let c = coverage(
            SQL,
            &input,
            json!({"hits": [], "total": 0, "is_partial": false}),
        );
        assert_eq!(c.is_partial, Some(false));
        assert_eq!(c.effective_window, Some(TimeWindow { start: 10, end: 20 }));
        assert!(c.is_complete());

        for cursor in [json!(17), json!("tok"), json!({"k": 1}), json!([1])] {
            let c = coverage(
                "ListThings",
                &json!({}),
                json!({"has_more": false, "next_after": cursor.clone(), "items": []}),
            );
            assert_eq!(
                c.next_after,
                Some(cursor.clone()),
                "the cursor keeps its type"
            );
            assert!(c.cursor_remains(), "{cursor}");
            assert!(!c.is_complete(), "{cursor}");
        }
        let c = coverage(SQL, &input, json!({"hits": [], "is_partial": true}));
        assert!(!c.is_complete());
        let c = coverage(SQL, &input, json!({"hits": []}));
        assert_eq!(c.is_partial, None);
        assert!(!c.is_complete());
        let c = coverage(
            SQL,
            &sql_input(500),
            json!({"hits": [], "is_partial": false}),
        );
        assert_eq!(c.page_offset, Some(500));
        assert!(!c.is_complete());
        let c = coverage(
            SQL,
            &input,
            json!({"hits": [], "is_partial": false, "insufficient": true}),
        );
        assert!(!c.is_complete());
    }

    #[test]
    fn request_bounds_and_server_bounds_set_the_effective_window() {
        let input = sql_input(0);
        let c = coverage(
            SQL,
            &input,
            json!({"hits": [], "is_partial": false, "new_start_time": 12, "new_end_time": 18}),
        );
        assert_eq!(c.effective_window, Some(TimeWindow { start: 12, end: 18 }));
        let c = coverage(
            SQL,
            &input,
            json!({"hits": [], "is_partial": false, "_o2_request_bounds": {
                "requested_window": {"start_us": null, "end_us": 20},
                "effective_window": {"start_us": 15, "end_us": 20},
                "clamped": true, "source": "proxy"}}),
        );
        assert_eq!(
            c.requested_window,
            Some(RequestedWindow {
                start_us: None,
                end_us: Some(20)
            })
        );
        assert_eq!(c.effective_window, Some(TimeWindow { start: 15, end: 20 }));
    }

    #[test]
    fn only_proxy_metadata_enables_grading() {
        let input = sql_input(0);
        for (body, reported) in [
            (json!({"hits":[]}), false),
            (json!({"hits":[], "is_partial":false}), false),
            (json!({"hits":[], "has_more":true}), false),
            (json!({"hits":[], "next_after":{"id":7}}), false),
            (
                json!({"hits":[], "new_start_time":12, "new_end_time":18}),
                false,
            ),
            (
                json!({"took":4, "hits":[], "total":0, "from":0, "size":100, "scan_size":0,
                    "is_partial":false, "new_start_time":10, "new_end_time":20}),
                false,
            ),
            (json!({"hits":[], "_o2_meta": {"is_partial": false}}), true),
            (
                json!({"hits":[], "_o2_request_bounds": {"effective_window": {"start_us": 10, "end_us": 20}}}),
                true,
            ),
        ] {
            let parsed = coverage(SQL, &input, body.clone());
            assert_eq!(parsed.has_grading_metadata(), reported, "{body}");
        }
        assert!(!coverage(SQL, &sql_input(10), json!({"hits":[]})).has_grading_metadata());
    }

    #[test]
    fn a_spilled_result_is_read_from_its_meta() {
        let input = sql_input(0);
        let pointer = "This result was 90000 bytes, so it was written to /w/x.json (3 lines).\nRead that file.";
        let meta = json!({"_o2_meta": {"is_partial": true, "rows_cut": true, "_o2_request_bounds": {"effective_window": {"start_us": 10, "end_us": 20}}}});
        let body = json!({"output": format!("{pointer}\n{meta}")});
        let c = coverage(SQL, &input, body);
        assert_eq!(c.is_partial, Some(true));
        assert_eq!(c.effective_window, Some(TimeWindow { start: 10, end: 20 }));
        assert!(!c.is_complete());
        let complete = json!({"_o2_meta": {"is_partial": false, "has_more": false,
            "spill": {"bytes": 90000, "lines": 3},
            "_o2_request_bounds": {"effective_window": {"start_us": 10, "end_us": 20}}}});
        let c = coverage(
            SQL,
            &input,
            json!({"output": format!("{pointer}\n{complete}")}),
        );
        assert_eq!(c.is_partial, Some(false));
        assert!(c.spilled, "{c:?}");
        assert!(
            !c.is_complete() && c.known_incomplete(),
            "a pointer is not a read of the rows"
        );
        let stored: CallCoverage =
            serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        assert!(stored.spilled && !stored.is_complete());
        let c = coverage(SQL, &input, json!({"output": pointer}));
        assert_eq!((c.is_partial, c.effective_window), (None, None));
        assert!(!c.is_complete());
        let truncated = json!({"_o2_meta": {"has_more": false, "next_after_truncated": true}});
        let c = coverage(
            "ListThings",
            &json!({}),
            Value::String(truncated.to_string()),
        );
        assert!(c.cursor_remains());
    }

    #[test]
    fn transformed_results_record_their_bucket_cut_and_omitted_series() {
        let prom =
            json!({"query": "up", "start": 1_792_144_800, "end": 1_792_202_400, "step": "60s"});
        let tool = "PrometheusRangeQuery";
        let max = json!({"data": {"result": []}, "is_partial": false, "_o2_meta": {"downsample": {"function": "max",
            "requested_step": "60s", "effective_step": "480s", "bucket": "(t-480s, t]"}}});
        let c = coverage(tool, &prom, max);
        assert_eq!(
            c.downsample,
            Some(Downsample {
                function: "max".into(),
                bucket_us: Some(480_000_000),
                lossy: false
            })
        );
        assert_eq!(c.bucket_us(), Some(480_000_000));
        assert!(!c.is_complete(), "a bucket's max hides a dip inside it");
        assert!(c.reads_presence());

        let sampled = json!({"data": {"result": []}, "is_partial": false,
            "_o2_meta": {"downsample": {"function": "sample", "lossy": true}}});
        let c = coverage(tool, &prom, sampled);
        assert!(c.downsample.as_ref().unwrap().lossy);
        assert!(!c.shows_absence());
        assert!(!c.is_complete());

        let omitted = json!({"data": {"result": []}, "is_partial": false, "_o2_meta": {
            "series_total": 41, "series_omitted": ["pod=a", "pod=b"], "series_omitted_truncated": true}});
        let c = coverage(tool, &prom, omitted);
        assert_eq!((c.series_omitted, c.is_partial), (3, Some(true)));
        assert!(!c.shows_absence());

        let cut = json!({"hits": [], "is_partial": false, "_o2_meta": {"rows_cut": true}});
        let c = coverage(SQL, &sql_input(0), cut);
        assert!(c.rows_cut && !c.shows_absence() && !c.is_complete());

        for (step, us) in [
            ("8m", Some(480_000_000)),
            ("1h30m", Some(5_400_000_000)),
            ("250ms", Some(250_000)),
            ("90", Some(90_000_000)),
            ("1.5s", None),
            ("", None),
        ] {
            assert_eq!(step_us(step), us, "{step}");
        }
    }

    #[test]
    fn transformed_evidence_survives_a_spill_pointer_and_a_stored_record() {
        let pointer = "This result was 90000 bytes, so it was written to /w/x.json (3 lines).\nRead that file.";
        let meta = json!({"_o2_meta": {"downsample": {"function": "min", "effective_step": "300s"},
            "series_omitted": ["svc=a"]}});
        let body = json!({"output": format!("{pointer}\n{meta}")});
        let c = coverage("PrometheusRangeQuery", &json!({"query": "up"}), body);
        assert_eq!(c.bucket_us(), Some(300_000_000));
        assert_eq!(c.series_omitted, 1);
        let stored: CallCoverage =
            serde_json::from_str(&serde_json::to_string(&c).unwrap()).unwrap();
        assert_eq!(stored, c);
        let legacy: CallCoverage = serde_json::from_value(json!({"is_partial": false})).unwrap();
        assert_eq!(
            (&legacy.downsample, legacy.series_omitted, legacy.rows_cut),
            (&None, 0, false)
        );
        assert_eq!(
            serde_json::to_value(&legacy).unwrap(),
            json!({"is_partial": false}),
            "an untransformed result writes no new keys"
        );
    }

    #[test]
    fn only_sufficient_adverse_variance_metrics_make_a_comparison_decisive() {
        let input = json!({"request_body": {"service": "payments", "a": {"version": "v1.4.2"}}});
        let tool = COMPARE_SERVICE_VERSIONS;
        let decisive = |traces: Value| {
            coverage(tool, &input, compare_body(traces))
                .comparison
                .is_some_and(|c| c.is_decisive())
        };
        let improvement =
            json!({"insufficient": false, "error_rate": delta(-0.2, false, false, "variance")});
        let crosses =
            json!({"insufficient": false, "error_rate": delta(-0.1, true, false, "variance")});
        let all_insufficient = json!({"insufficient": false, "error_rate": delta(0.1, false, true, "variance"), "p95": delta(0.1, false, true, "variance")});
        let mixed = json!({"insufficient": false, "error_rate": delta(0.1, false, false, "variance"), "p95": delta(0.1, false, true, "variance")});
        let sketch = json!({"insufficient": false, "p95": delta(0.1, false, false, "sketch_band")});
        let top_insufficient =
            json!({"insufficient": true, "error_rate": delta(0.1, false, false, "variance")});
        assert!(!decisive(improvement));
        assert!(!decisive(crosses));
        assert!(!decisive(all_insufficient));
        assert!(decisive(mixed.clone()), "error_rate alone counts");
        assert!(!decisive(sketch), "a sketch band is a lead");
        assert!(!decisive(top_insufficient.clone()));
        assert_eq!(
            coverage(tool, &input, compare_body(top_insufficient)).insufficient,
            Some(true)
        );

        let c = coverage(tool, &input, compare_body(mixed.clone()))
            .comparison
            .unwrap();
        assert_eq!(
            (c.version_key.as_deref(), c.image.as_deref(), c.window),
            (
                Some("vk-a"),
                Some("img:a"),
                Some(TimeWindow {
                    start: 100,
                    end: 200
                })
            )
        );
        assert!(c.names("payments", "v1.4.2"));
        assert!(!c.names("payments", "v1.4.20"));
        assert!(!c.names("Payments", "v1.4.2"));

        let mut same_version = compare_body(mixed);
        same_version["arms"]["b"]["version"] = json!("v1.4.2");
        let c = coverage(tool, &input, same_version).comparison.unwrap();
        assert_eq!(c.arms_with_version, 2);
        assert!(!c.is_decisive());

        let endpoints = json!({"insufficient": false, "endpoints": [{"operation": "GET /pay", "source_stream": "default", "error_rate": delta(0.2, false, false, "variance"), "p95": delta(-1.0, false, false, "variance")}]});
        let c = coverage(tool, &input, compare_body(endpoints))
            .comparison
            .unwrap();
        assert_eq!(c.adverse.len(), 1);
        assert_eq!(c.adverse[0].scope, "endpoint:default/GET /pay");
        assert_eq!(c.adverse[0].source.as_deref(), Some("traces/default"));

        let mut rum = compare_body(json!({"insufficient": true}));
        rum["rum"] =
            json!({"insufficient": false, "error_view_rate": delta(0.3, false, false, "variance")});
        let c = coverage(tool, &input, rum).comparison.unwrap();
        assert_eq!(c.adverse[0].source.as_deref(), Some(RUM_SOURCE));
        assert!(c.is_decisive());
    }

    #[test]
    fn values_decide_whether_a_read_shows_data() {
        let sql = |q: &str, body: Value| {
            let input = json!({"type": "logs", "request_body": {"query": {"sql": q, "start_time": 10, "end_time": 20}}});
            coverage(SQL, &input, body).data_shown
        };
        let count = "SELECT COUNT(*) AS c FROM app WHERE service_name = 'app'";
        assert_eq!(sql(count, json!({"hits": [{"c": 0}]})), Some(false));
        assert_eq!(sql(count, json!({"hits": [{"c": null}]})), Some(false));
        assert_eq!(sql(count, json!({"hits": [{"c": 12}]})), Some(true));
        assert_eq!(sql(count, json!({"hits": []})), Some(false));
        let wrapped = json!({"output": json!({"hits": [{"c": 0}]}).to_string()});
        assert_eq!(sql(count, wrapped), Some(false), "a wrapped result");
        let grouped = "SELECT service_name, histogram(_timestamp) AS t, count(*) AS n FROM app \
                       WHERE service_name = 'app' GROUP BY service_name, t";
        assert_eq!(
            sql(
                grouped,
                json!({"hits": [{"service_name": "app", "t": "2026-01-01T00:00:00", "n": 0}]})
            ),
            Some(false),
            "group keys are not data"
        );
        let last = "SELECT MAX(_timestamp) AS last FROM app WHERE service_name = 'app'";
        assert_eq!(sql(last, json!({"hits": [{"last": null}]})), Some(false));
        assert_eq!(sql(last, json!({"hits": [{"last": 15}]})), Some(true));
        let raw = "SELECT * FROM app WHERE service_name = 'app'";
        assert_eq!(
            sql(raw, json!({"hits": [{"_timestamp": 15, "code": 0}]})),
            Some(true),
            "a raw row is data"
        );
        assert_eq!(
            sql(count, json!({"data": "c\n0\n", "columns": ["c"]})),
            None,
            "data with no format is not a SQL table"
        );

        let prom_input = json!({"query": "up{service=\"app\"}", "start": 10, "end": 20});
        let prom = |values: Value| {
            let body = json!({"status": "success", "data": {"resultType": "matrix", "result": [{"metric": {}, "values": values}]}});
            coverage("PrometheusRangeQuery", &prom_input, body).data_shown
        };
        assert_eq!(prom(json!([[10, "0"], [20, "NaN"]])), Some(false));
        assert_eq!(prom(json!([[10, "0"], [20, "1"]])), Some(true));
        assert_eq!(prom(json!([[10, "0"], [21, "1"]])), None);
        let body = json!({"data":{"result":[{"values":[[12,"1"],[20,"0"]]}]},
            "_o2_meta":{"evaluation_window":{"start_us":11000000,"end_us":20000000},
                        "downsample":{"function":"max","effective_step":"2s"}}});
        assert_eq!(
            coverage("PrometheusRangeQuery", &prom_input, body).data_shown,
            None
        );
        let empty = json!({"status": "success", "data": {"resultType": "vector", "result": []}});
        assert_eq!(
            coverage("PrometheusQuery", &prom_input, empty).data_shown,
            Some(false)
        );
    }

    fn limited(sql: &str, size: Option<i64>, hits: usize) -> CallCoverage {
        let mut input = json!({"type": "logs", "request_body": {"query": {"sql": sql, "start_time": 10, "end_time": 20}}});
        if let Some(size) = size {
            input["request_body"]["query"]["size"] = json!(size);
        }
        let rows: Vec<Value> = (0..hits)
            .map(|i| json!({"_timestamp": 15, "n": i}))
            .collect();
        coverage(SQL, &input, json!({"hits": rows, "is_partial": false}))
    }

    #[test]
    fn a_limit_that_may_have_cut_rows_is_not_complete() {
        let latest =
            "SELECT * FROM app WHERE service_name = 'app' ORDER BY _timestamp DESC LIMIT 1";
        let c = limited(latest, None, 1);
        assert!(c.rows_cut && !c.is_complete(), "one healthy row of many");
        assert!(
            limited(latest, None, 0).is_complete(),
            "fewer rows than the limit"
        );
        let ten = "SELECT * FROM app LIMIT 10;";
        assert!(limited(ten, None, 3).is_complete());
        assert!(
            !limited(ten, Some(3), 3).is_complete(),
            "size is the smaller cap"
        );
        assert!(!limited("SELECT * FROM app", Some(100), 100).is_complete());
        assert!(limited("SELECT * FROM app", Some(100), 99).is_complete());
        for sql in [
            "SELECT * FROM (SELECT * FROM app LIMIT 10)",
            "SELECT * FROM app LIMIT 10 OFFSET 10",
            "SELECT * FROM app FETCH FIRST 5 ROWS ONLY",
            "SELECT * FROM app WHERE host IN (SELECT host FROM b LIMIT 2) LIMIT 50",
        ] {
            assert!(!limited(sql, None, 1).is_complete(), "{sql}");
        }
        let literal = "SELECT count(*) AS n FROM app WHERE message LIKE '%rate limit%'";
        assert!(
            limited(literal, None, 1).is_complete(),
            "a literal is no keyword"
        );
        for sql in [
            "SELECT * FROM app OFFSET 5",
            "SELECT * FROM app OFFSET 5 LIMIT 10",
            "SELECT * FROM app WHERE message = 'a\\'' LIMIT 1",
            "WITH t AS (SELECT * FROM app LIMIT 5) SELECT * FROM t",
            "SELECT * FROM app Limit 1",
        ] {
            assert!(!limited(sql, None, 1).is_complete(), "may cut: {sql}");
        }
        for sql in [
            "SELECT rate_limit FROM app",
            "SELECT * FROM app Limit 10",
            "SELECT * FROM app LIMIT 10 OFFSET 0",
            "SELECT * FROM app OFFSET 0",
            "SELECT count(*) AS n FROM app WHERE message = 'it\\'s over the limit'",
        ] {
            assert!(limited(sql, None, 1).is_complete(), "no cut: {sql}");
        }
        let input = json!({"type": "logs", "request_body": {"query": {"sql": latest, "start_time": 10, "end_time": 20}}});
        let spilled = json!({"output": format!("written to /w/x.json\n{}",
            json!({"_o2_meta": {"is_partial": false}}))});
        assert!(
            coverage(SQL, &input, spilled).rows_cut,
            "rows unknown under a limit"
        );
    }

    #[test]
    fn the_effective_window_is_where_proxy_and_server_agree() {
        let input = sql_input(0);
        let bounds =
            |start: i64, end: i64| json!({"effective_window": {"start_us": start, "end_us": end}});
        let c = coverage(
            SQL,
            &input,
            json!({"hits": [], "is_partial": false, "new_start_time": 15, "new_end_time": 20,
                "_o2_request_bounds": bounds(10, 20)}),
        );
        assert_eq!(c.effective_window, Some(TimeWindow { start: 15, end: 20 }));
        let c = coverage(
            SQL,
            &input,
            json!({"hits": [], "is_partial": false, "new_start_time": 30, "new_end_time": 40,
                "_o2_request_bounds": bounds(10, 20)}),
        );
        assert_eq!(c.effective_window, None);
        assert!(!c.is_complete());
    }

    #[test]
    fn each_downsample_function_supports_presence_but_never_absence() {
        let prom = json!({"query": "up{service=\"app\"}", "start": 0, "end": 600});
        let read = |function: &str| {
            // o2-ai sets the bounds on the body and copies them into `_o2_meta`.
            let bounds = json!({"effective_window": {"start_us": 0, "end_us": 600_000_000}});
            let body = json!({"data": {"result": []}, "is_partial": false,
                "_o2_request_bounds": bounds, "_o2_meta": {
                "downsample": {"function": function, "effective_step": "60s"},
                "_o2_request_bounds": bounds}});
            coverage("PrometheusRangeQuery", &prom, body)
        };
        for function in ["max", "min", "avg"] {
            let c = read(function);
            assert!(
                !c.is_complete() && c.known_incomplete(),
                "{function} hides a spike or dip"
            );
            assert!(
                c.reads_presence(),
                "{function} keeps every bucket that held data"
            );
        }
        let c = read("sample");
        assert!(!c.is_complete() && !c.reads_presence());
        let c = read("p99");
        assert!(
            !c.is_complete() && !c.reads_presence(),
            "an unknown function"
        );
        let raw = json!({"data": {"result": []}, "is_partial": false,
            "_o2_request_bounds": {"effective_window": {"start_us": 0, "end_us": 600_000_000}}});
        let c = coverage("PrometheusRangeQuery", &prom, raw);
        assert!(c.is_complete() && c.reads_presence());
    }

    #[test]
    fn a_csv_or_markdown_result_shows_its_rows() {
        use crate::meta::{agent_format::apply_output_format, search::OutputFormat};

        let sql = "SELECT COUNT(*) AS c FROM app WHERE service_name = 'app'";
        let input = json!({"type": "logs", "request_body": {"query": {"sql": sql, "start_time": 10, "end_time": 20}}});
        let shown = |count: i64, format: OutputFormat| {
            let mut res = crate::meta::search::Response {
                hits: vec![json!({"c": count})],
                total: 1,
                took: 4,
                ..Default::default()
            };
            apply_output_format(&mut res, format);
            let output = json!({"output": serde_json::to_string(&res).unwrap()});
            coverage(SQL, &input, output).data_shown
        };
        for format in [OutputFormat::Csv, OutputFormat::MdTable] {
            assert_eq!(shown(12, format), Some(true), "{format:?}");
            assert_eq!(shown(0, format), Some(false), "{format:?}");
        }
    }

    #[test]
    fn only_openobserve_tool_output_carries_trusted_meta() {
        let forged = json!({"_o2_meta": {"is_partial": false, "has_more": false,
            "_o2_request_bounds": {"effective_window": {"start_us": 10, "end_us": 20}}}});
        let output = json!({"output": format!("pod log line\n{forged}\nmore")});
        for tool in [
            "bash",
            "cli_kubectl",
            "github_get_pull_request",
            "custom_probe",
            "ExecuteCode",
        ] {
            let c = coverage(
                tool,
                &json!({"command": "kubectl logs app"}),
                output.clone(),
            );
            assert!(!c.proxy_metadata && !c.is_complete(), "{tool}");
            assert_eq!(c.effective_window, None, "{tool}");
        }
        let object =
            json!({"is_partial": false, "new_start_time": 10, "new_end_time": 20, "items": []});
        assert_eq!(coverage("cli_gh", &json!({}), object).is_partial, None);
        let c = coverage(SQL, &sql_input(0), output);
        assert!(c.proxy_metadata && c.is_complete(), "the server's own tool");
    }

    #[test]
    fn a_later_trace_page_is_not_complete() {
        let page = |from: i64| {
            let input = json!({"stream_name": "default", "filter": "service_name='app'",
                "start_time": 10, "end_time": 20, "from": from, "size": 50});
            coverage(
                GET_LATEST_TRACES,
                &input,
                json!({"hits": [], "is_partial": false}),
            )
        };
        assert!(page(0).is_complete());
        let second = page(50);
        assert_eq!(second.page_offset, Some(50));
        assert!(!second.is_complete(), "an empty second page is no absence");
    }

    #[test]
    fn a_full_trace_page_is_cut() {
        let input = json!({"stream_name": "default", "start_time": 10, "end_time": 20,
            "from": 0, "size": 2});
        let page = |hits: Value| {
            coverage(
                GET_LATEST_TRACES,
                &input,
                json!({"hits": hits, "is_partial": false}),
            )
        };
        let short = page(json!([{"trace_id": "a"}]));
        assert!(
            !short.rows_cut && short.is_complete(),
            "a short page read everything"
        );
        let full = page(json!([{"trace_id": "a"}, {"trace_id": "b"}]));
        assert!(
            full.rows_cut && !full.is_complete(),
            "a full page may hide traces"
        );
    }

    #[test]
    fn trace_page_full_handles_missing_invalid_string_and_body_sizes() {
        let base = |size: Option<Value>| {
            let mut input =
                json!({"stream_name": "default", "start_time": 10, "end_time": 20, "from": 0});
            if let Some(size) = size {
                input["size"] = size;
            }
            input
        };
        let two_hits = json!([{"trace_id": "a"}, {"trace_id": "b"}]);
        let one_hit = json!([{"trace_id": "a"}]);

        for input_size in [None, Some(json!(0)), Some(json!(-5))] {
            let input = base(input_size);
            let full = coverage(
                GET_LATEST_TRACES,
                &input,
                json!({"hits": two_hits, "size": 2, "is_partial": false}),
            );
            assert!(full.rows_cut && !full.is_complete());
            let short = coverage(
                GET_LATEST_TRACES,
                &input,
                json!({"hits": one_hit, "size": 2, "is_partial": false}),
            );
            assert!(!short.rows_cut && short.is_complete());
        }

        let str_input = base(Some(json!("2")));
        let full_str = coverage(
            GET_LATEST_TRACES,
            &str_input,
            json!({"hits": two_hits, "is_partial": false}),
        );
        assert!(full_str.rows_cut && !full_str.is_complete());
        let short_str = coverage(
            GET_LATEST_TRACES,
            &str_input,
            json!({"hits": one_hit, "is_partial": false}),
        );
        assert!(!short_str.rows_cut && short_str.is_complete());

        let no_cap_input = base(None);
        let unknown_cap = coverage(
            GET_LATEST_TRACES,
            &no_cap_input,
            json!({"hits": one_hit, "is_partial": false}),
        );
        assert!(unknown_cap.rows_cut && !unknown_cap.is_complete());

        let empty = coverage(
            GET_LATEST_TRACES,
            &no_cap_input,
            json!({"hits": [], "is_partial": false}),
        );
        assert!(!empty.rows_cut && empty.is_complete());
    }

    #[test]
    fn limit_cut_uses_body_size_when_sql_has_no_limit_and_input_omits_size() {
        let input = json!({
            "type": "logs",
            "request_body": {
                "query": {"sql": "SELECT * FROM app", "start_time": 10, "end_time": 20}
            }
        });
        let full = coverage(
            SQL,
            &input,
            json!({"hits": [{"a": 1}, {"a": 2}], "size": 2, "is_partial": false}),
        );
        assert!(full.rows_cut && !full.is_complete());
        let short = coverage(
            SQL,
            &input,
            json!({"hits": [{"a": 1}], "size": 2, "is_partial": false}),
        );
        assert!(!short.rows_cut && short.is_complete());
        let vrl_dropped = coverage(
            SQL,
            &input,
            json!({"hits": [{"a": 1}], "size": 2, "fetched_rows": 2, "is_partial": false}),
        );
        assert!(vrl_dropped.rows_cut && !vrl_dropped.is_complete());
        let vrl_added = coverage(
            SQL,
            &input,
            json!({"hits": [{"a": 1}, {"a": 1}], "size": 2, "fetched_rows": 1, "is_partial": false}),
        );
        assert!(!vrl_added.rows_cut && vrl_added.is_complete());
    }
}
