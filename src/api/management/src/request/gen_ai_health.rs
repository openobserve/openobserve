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

//! AI data health: checks that make LLM pages look empty or numbers look wrong (unpriced
//! models, spans without agent identity, zero-duration spans, spans without a session id),
//! plus the per-model unpriced / approximate listing behind Model Pricing's Unpriced tab.
//!
//! The checks run on request against the trace stream and are cached in memory for
//! [`CACHE_TTL_MICROS`] per (org, stream, scope, window after the caller's max query range,
//! rounded to the minute): Insights loads them on every visit, and a short cache keeps
//! refreshes cheap without a scheduled job or a results stream. A stream whose schema lacks a
//! column is handled per check, never an error.

use std::{
    collections::HashMap,
    sync::{LazyLock, Mutex},
};

use axum::{extract::Path, response::Response};
use config::{
    meta::{
        model_pricing::{COST_STATUS_COLUMN, CostStatus, MatchKind},
        search::{Query as SearchQuery, Request as SearchRequest, RequestEncoding},
        stream::StreamType,
    },
    utils::{json, sql::quote_sql_string, time::now_micros},
};
use db::model_pricing::DefinitionMatch;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

const CACHE_TTL_MICROS: i64 = 60 * 1_000_000;
const CACHE_MAX_ENTRIES: usize = 512;
const WINDOW_QUANTUM_MICROS: i64 = 60 * 1_000_000;
const MAX_SAMPLES: usize = 3;
/// Recent matching spans scanned for sample trace ids; deduped in Rust down to `MAX_SAMPLES`.
const SAMPLE_SCAN_ROWS: usize = 100;
const MAX_MODELS: usize = 20;
const MAX_UNPRICED_ROWS: usize = 100;
/// Agent names listed per unpriced model row; `agent_count` keeps the full distinct count.
pub const MAX_AGENT_NAMES: usize = 10;

const LLM_SPAN_COLUMN: &str = "gen_ai_operation_name";
const AGENT_NAME_COLUMN: &str = "gen_ai_agent_name";
const AGENT_ID_COLUMN: &str = "gen_ai_agent_id";
const ROOT_AGENT_COLUMN: &str = config::meta::traces::GEN_AI_ROOT_AGENT_NAME_COLUMN;
const ROOT_AGENT_ID_COLUMN: &str = config::meta::traces::GEN_AI_ROOT_AGENT_ID_COLUMN;
const AGENT_ENV_COLUMN: &str = "gen_ai_agent_env";
const AGENT_VERSION_COLUMN: &str = "gen_ai_agent_version";
const TOKENS_COLUMN: &str = "gen_ai_usage_total_tokens";
const COST_COLUMN: &str = "gen_ai_usage_cost";

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct DataHealthQuery {
    /// Trace stream to check.
    pub stream_name: String,
    /// Window start, microseconds.
    pub start_time: i64,
    /// Window end, microseconds.
    pub end_time: i64,
    /// Only spans of this agent name, subagents included when the stream stores a root agent;
    /// ignored when `agent_id` is set.
    #[serde(default)]
    pub agent: Option<String>,
    /// Only spans of this agent id (`gen_ai_agent_id`), subagents included when the stream
    /// stores a root agent id. Agents that emit only an id are listed with the id as their
    /// name, so the id is the filter that matches their spans.
    #[serde(default)]
    pub agent_id: Option<String>,
    /// Only spans of this environment (`gen_ai_agent_env`).
    #[serde(default)]
    pub env: Option<String>,
    /// Only spans of this agent version (`gen_ai_agent_version`).
    #[serde(default)]
    pub version: Option<String>,
    /// Skip the short server-side cache.
    #[serde(default)]
    pub refresh: bool,
    /// Also return up to three recent trace ids per failing check; off by default, one query each.
    #[serde(default)]
    pub include_samples: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CheckStatus {
    Pass,
    Warning,
    Error,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum CheckId {
    UnpricedModels,
    MissingAgentIdentity,
    ZeroDurationSpans,
    MissingSessionId,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct ModelUsage {
    /// Null for spans that carry no model name.
    pub model: Option<String>,
    pub spans: i64,
    pub tokens: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize, ToSchema)]
pub struct HealthCheck {
    pub id: CheckId,
    pub status: CheckStatus,
    /// LLM spans the problem touches.
    pub affected: i64,
    /// LLM spans checked.
    pub total: i64,
    /// Unpriced check only: the 20 models with the most unpriced tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<Vec<ModelUsage>>,
    /// Unpriced check only: every distinct model behind the unpriced spans (spans without a
    /// model name count as one), however many `models` lists.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub model_count: Option<i64>,
    /// Unpriced check only: tokens on every unpriced span.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unpriced_tokens: Option<i64>,
    /// Unpriced check only: `models` leaves some of the `model_count` models out.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub models_truncated: Option<bool>,
    /// Up to three recent trace ids with the problem; present only with `include_samples`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub samples: Option<Vec<String>>,
}

impl HealthCheck {
    /// A check with no breakdown yet: the unpriced one starts with an empty, complete one.
    fn new(id: CheckId, affected: i64, total: i64, include_samples: bool) -> Self {
        let unpriced = id == CheckId::UnpricedModels;
        Self {
            id,
            status: status_for(id, affected),
            affected,
            total,
            models: unpriced.then(Vec::new),
            model_count: unpriced.then_some(0),
            unpriced_tokens: unpriced.then_some(0),
            models_truncated: unpriced.then_some(false),
            samples: include_samples.then(Vec::new),
        }
    }
}

#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct DataHealthResponse {
    /// When the checks ran, microseconds.
    pub checked_at: i64,
    pub checks: Vec<HealthCheck>,
}

/// How a check selects affected spans on a given stream schema.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Pred {
    /// The column the check reads is absent, so no span can have the problem.
    Never,
    /// The column that would prove the span healthy is absent, so every span has it.
    Always,
    Sql(String),
}

/// Columns of the stream schema the checks read.
struct Columns(std::collections::HashSet<String>);

impl Columns {
    fn from_schema(schema: &arrow_schema::Schema) -> Self {
        Self(schema.fields().iter().map(|f| f.name().clone()).collect())
    }

    fn has(&self, name: &str) -> bool {
        self.0.contains(name)
    }

    fn model_column(&self) -> Option<&'static str> {
        ["gen_ai_response_model", "gen_ai_request_model"]
            .into_iter()
            .find(|c| self.has(c))
    }

    fn tokens_expr(&self) -> &'static str {
        if self.has(TOKENS_COLUMN) {
            "COALESCE(SUM(gen_ai_usage_total_tokens), 0)"
        } else {
            "0"
        }
    }
}

/// What the one window-wide search found.
struct HealthScan {
    /// LLM spans checked.
    total: i64,
    /// Affected spans per check, in [`CHECK_IDS`] order.
    affected: Vec<i64>,
    /// Models with unpriced spans, most unpriced tokens first, at most [`MAX_UNPRICED_ROWS`].
    models: Vec<ModelUsage>,
    /// Distinct models behind every unpriced span; spans without a model name count as one.
    model_count: i64,
    /// Tokens on every unpriced span.
    unpriced_tokens: i64,
}

const CHECK_IDS: [CheckId; 4] = [
    CheckId::UnpricedModels,
    CheckId::MissingAgentIdentity,
    CheckId::ZeroDurationSpans,
    CheckId::MissingSessionId,
];

fn quote_ident(value: &str) -> String {
    format!("\"{}\"", value.replace('"', "\"\""))
}

fn blank(column: &str) -> String {
    format!("({column} IS NULL OR {column} = '')")
}

/// The predicate of check `id`. With model pricing disabled nothing is priced, so no span is
/// unpriced: the check passes and does not point at the hidden Model Pricing page.
fn check_pred(id: CheckId, cols: &Columns, pricing_enabled: bool) -> Pred {
    match id {
        CheckId::UnpricedModels if pricing_enabled && cols.has(COST_STATUS_COLUMN) => {
            Pred::Sql(format!(
                "{COST_STATUS_COLUMN} = {}",
                quote_sql_string(CostStatus::Unpriced.as_str())
            ))
        }
        CheckId::UnpricedModels => Pred::Never,
        CheckId::MissingAgentIdentity => {
            // A span that rolls up to a root agent has an identity even with no agent of its own.
            let present: Vec<String> = [AGENT_NAME_COLUMN, AGENT_ID_COLUMN, ROOT_AGENT_COLUMN]
                .into_iter()
                .filter(|c| cols.has(c))
                .map(blank)
                .collect();
            if present.is_empty() {
                Pred::Always
            } else {
                Pred::Sql(present.join(" AND "))
            }
        }
        CheckId::ZeroDurationSpans if cols.has("duration") => Pred::Sql("duration = 0".into()),
        CheckId::ZeroDurationSpans => Pred::Never,
        CheckId::MissingSessionId => {
            // A span has a session when any of the stream's session columns is set.
            let present: Vec<String> = config::meta::traces::session::SESSION_ID_COLUMNS
                .iter()
                .filter(|c| cols.has(c))
                .map(|c| blank(&quote_ident(c)))
                .collect();
            if present.is_empty() {
                Pred::Always
            } else {
                Pred::Sql(present.join(" AND "))
            }
        }
    }
}

fn non_empty(value: &Option<String>) -> Option<&str> {
    value.as_deref().filter(|v| !v.is_empty())
}

/// The LLM-span and scope predicates every check query shares; `None` when the stream has no
/// LLM spans in scope at all (a scope column or the operation column is absent).
///
/// The agent is matched on its id when one is given, else on its name, with its subagents
/// either way, as the Insights panels do.
fn base_where(cols: &Columns, query: &DataHealthQuery) -> Option<String> {
    if !cols.has(LLM_SPAN_COLUMN) {
        return None;
    }
    let agent = match non_empty(&query.agent_id) {
        Some(id) => (AGENT_ID_COLUMN, Some(id)),
        None => (AGENT_NAME_COLUMN, non_empty(&query.agent)),
    };
    let mut preds = vec![format!("{LLM_SPAN_COLUMN} IS NOT NULL")];
    for (column, value) in [
        agent,
        (AGENT_ENV_COLUMN, non_empty(&query.env)),
        (AGENT_VERSION_COLUMN, non_empty(&query.version)),
    ] {
        let Some(value) = value else {
            continue;
        };
        // A destination may hold only spans whose root is known, so its owner column can be absent.
        let root = root_column(column).filter(|root| cols.has(root));
        if !cols.has(column) && root.is_none() {
            return None;
        }
        preds.push(scope_pred(cols, column, root, quote_sql_string(value)));
    }
    Some(preds.join(" AND "))
}

/// Mirrors `buildAgentTraceFilter`: an agent also selects spans that name it as their root
/// agent, and spans stored before the root column existed still match on their own column.
fn scope_pred(cols: &Columns, column: &str, root: Option<&str>, literal: String) -> String {
    let Some(root) = root else {
        return format!("{column} = {literal}");
    };
    if !cols.has(column) {
        return format!("{root} = {literal}");
    }
    format!("({root} = {literal} OR ({root} IS NULL AND {column} = {literal}))")
}

/// The column naming a span's root agent by the same identity (name or id) as `column`.
fn root_column(column: &str) -> Option<&'static str> {
    match column {
        AGENT_NAME_COLUMN => Some(ROOT_AGENT_COLUMN),
        AGENT_ID_COLUMN => Some(ROOT_AGENT_ID_COLUMN),
        _ => None,
    }
}

/// The one window-wide search behind the checks: per-model unpriced `spans`/`tokens` rows, each
/// repeating the window totals so the LIMIT cannot cut them; one row of counts if none is unpriced.
fn scan_sql(stream: &str, base: &str, preds: &[Pred], cols: &Columns) -> String {
    let from = format!("FROM {} WHERE {base}", quote_ident(stream));
    let count = |pred: &str| format!("SUM(CASE WHEN {pred} THEN 1 ELSE 0 END)");
    let Some(Pred::Sql(unpriced)) = preds.first() else {
        let mut selects = vec!["COUNT(*) AS total".to_string()];
        for (i, pred) in preds.iter().enumerate() {
            if let Pred::Sql(p) = pred {
                selects.push(format!("{} AS c{i}", count(p)));
            }
        }
        return format!("SELECT {} {from}", selects.join(", "));
    };

    let model = cols.model_column();
    // A stream with no model column is one group, whose row is already the totals.
    let sum = |expr: &str| match model {
        Some(_) => format!("SUM({expr}) OVER ()"),
        None => expr.to_string(),
    };
    let mut inner = Vec::new();
    let mut outer = Vec::new();
    if let Some(column) = model {
        inner.push(format!("{column} AS model"));
        outer.push("model".to_string());
    }
    inner.push("COUNT(*) AS n".to_string());
    outer.push("n0 AS spans".to_string());
    outer.push("tokens".to_string());
    outer.push(format!("{} AS total", sum("n")));
    for (i, pred) in preds.iter().enumerate() {
        if let Pred::Sql(p) = pred {
            inner.push(format!("{} AS n{i}", count(p)));
            outer.push(format!("{} AS c{i}", sum(&format!("n{i}"))));
        }
    }
    let tokens = if cols.has(TOKENS_COLUMN) {
        format!("COALESCE(SUM(CASE WHEN {unpriced} THEN {TOKENS_COLUMN} ELSE 0 END), 0)")
    } else {
        "0".to_string()
    };
    inner.push(format!("{tokens} AS tokens"));
    let (distinct, no_model) = match model {
        Some(_) => (
            sum("CASE WHEN n0 > 0 AND model IS NOT NULL THEN 1 ELSE 0 END"),
            sum("CASE WHEN model IS NULL THEN n0 ELSE 0 END"),
        ),
        None => ("0".to_string(), "n0".to_string()),
    };
    outer.push(format!("{distinct} AS distinct_models"));
    outer.push(format!("{no_model} AS no_model_spans"));
    outer.push(format!("{} AS unpriced_tokens", sum("tokens")));
    let group = model.map(|m| format!(" GROUP BY {m}")).unwrap_or_default();
    format!(
        "SELECT {} FROM (SELECT {} {from}{group}) \
         ORDER BY tokens DESC, spans DESC LIMIT {MAX_UNPRICED_ROWS}",
        outer.join(", "),
        inner.join(", ")
    )
}

fn samples_sql(stream: &str, base: &str, pred: &Pred) -> String {
    let filter = match pred {
        Pred::Sql(p) => format!(" AND {p}"),
        _ => String::new(),
    };
    format!(
        "SELECT trace_id FROM {} WHERE {base}{filter} \
         ORDER BY _timestamp DESC LIMIT {SAMPLE_SCAN_ROWS}",
        quote_ident(stream)
    )
}

/// The first `MAX_SAMPLES` distinct trace ids of rows ordered newest first.
fn distinct_trace_ids(hits: &[json::Value]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::with_capacity(MAX_SAMPLES);
    for id in hits
        .iter()
        .filter_map(|h| h.get("trace_id").and_then(|v| v.as_str()))
    {
        if ids.len() == MAX_SAMPLES {
            break;
        }
        if !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_string());
        }
    }
    ids
}

/// The `model` select item and grouping key. A stream with no model column holds only spans
/// without a model name: they form one group, read back with no `model` value.
fn model_grouping(cols: &Columns) -> (String, Option<&'static str>) {
    match cols.model_column() {
        Some(model) => (format!("{model} AS model, "), Some(model)),
        None => (String::new(), None),
    }
}

/// A model name from a result row; `None` when the spans carry none.
fn model_from(hit: &json::Value) -> Option<String> {
    hit.get("model")
        .and_then(|v| v.as_str())
        .filter(|m| !m.is_empty())
        .map(str::to_string)
}

/// A model's pricing gap is closed when today's definitions match its name exactly; a
/// family-pattern match only approximates it. Pricing gaps marks such rows "Priced for new
/// spans" by the same rule, so the check and the page agree.
pub(crate) fn priced_now(resolved: Option<&DefinitionMatch>) -> bool {
    resolved.is_some_and(|r| r.match_kind == MatchKind::Exact)
}

/// Whether every model behind the unpriced spans has a price now: the check then passes, while
/// its counts keep the spans recorded at $0, which the cost tile still reads as a lower bound.
/// Spans without a model name, or models past the listed rows, keep it failing.
fn every_model_priced_now(
    models: &[ModelUsage],
    model_count: i64,
    priced: impl Fn(&str) -> bool,
) -> bool {
    !models.is_empty()
        && model_count <= models.len() as i64
        && models
            .iter()
            .all(|usage| usage.model.as_deref().is_some_and(&priced))
}

/// The uncapped totals behind a capped per-model breakdown of the spans matching `filter`:
/// distinct model names, spans without one (the breakdown's null-model row), and tokens.
fn breakdown_totals_sql(stream: &str, filter: &str, cols: &Columns) -> String {
    let models = match cols.model_column() {
        Some(m) => format!(
            "COUNT(DISTINCT {m}) AS distinct_models, \
             SUM(CASE WHEN {m} IS NULL THEN 1 ELSE 0 END) AS no_model_spans"
        ),
        None => "0 AS distinct_models, COUNT(*) AS no_model_spans".to_string(),
    };
    format!(
        "SELECT {models}, {} AS tokens FROM {} WHERE {filter}",
        cols.tokens_expr(),
        quote_ident(stream)
    )
}

/// Rows the uncapped breakdown has and their tokens, from a [`breakdown_totals_sql`] row.
fn breakdown_totals(row: Option<&json::Value>) -> (i64, i64) {
    let int = |key: &str| row.and_then(|r| r.get(key)).map_or(0, json::get_int_value);
    let models = int("distinct_models") + i64::from(int("no_model_spans") > 0);
    (models, int("tokens"))
}

/// Reads a [`scan_sql`] result: totals from the first row (every row repeats them), models from
/// the rows with unpriced spans; no row is a window without LLM spans.
fn parse_scan(rows: &[json::Value], preds: &[Pred]) -> HealthScan {
    let int = |row: &json::Value, key: &str| row.get(key).map_or(0, json::get_int_value);
    let totals = |key: &str| rows.first().map_or(0, |row| int(row, key));
    let total = totals("total");
    HealthScan {
        total,
        affected: preds
            .iter()
            .enumerate()
            .map(|(i, pred)| match pred {
                Pred::Never => 0,
                Pred::Always => total,
                Pred::Sql(_) => totals(&format!("c{i}")),
            })
            .collect(),
        models: rows
            .iter()
            .filter_map(|row| {
                let spans = int(row, "spans");
                (spans > 0).then(|| ModelUsage {
                    model: model_from(row),
                    spans,
                    tokens: int(row, "tokens"),
                })
            })
            .collect(),
        model_count: totals("distinct_models") + i64::from(totals("no_model_spans") > 0),
        unpriced_tokens: totals("unpriced_tokens"),
    }
}

/// Fills the unpriced check: the [`MAX_MODELS`] models with the most unpriced tokens, and the
/// totals over every unpriced span, so the counts stay right when the list is cut.
fn set_unpriced_breakdown(check: &mut HealthCheck, scan: &HealthScan) {
    let listed = &scan.models[..scan.models.len().min(MAX_MODELS)];
    check.models_truncated = Some(scan.model_count > listed.len() as i64);
    check.model_count = Some(scan.model_count);
    check.unpriced_tokens = Some(scan.unpriced_tokens);
    check.models = Some(listed.to_vec());
}

fn status_for(id: CheckId, affected: i64) -> CheckStatus {
    match (id, affected) {
        (_, 0) => CheckStatus::Pass,
        (CheckId::UnpricedModels, _) => CheckStatus::Error,
        _ => CheckStatus::Warning,
    }
}

fn all_pass(total: i64, include_samples: bool) -> Vec<HealthCheck> {
    CHECK_IDS
        .iter()
        .map(|&id| HealthCheck::new(id, 0, total, include_samples))
        .collect()
}

/// The search window after the caller's max query range for the stream is applied.
#[derive(Debug)]
struct Window {
    start: i64,
    end: i64,
    /// The note the search attaches when the start was moved; empty when it was not.
    range_error: String,
}

impl Window {
    async fn for_stream(org_id: &str, user_id: &str, stream: &str, start: i64, end: i64) -> Self {
        let max_hours = search_service::query_range::get_max_query_range(
            &[stream.to_string()],
            org_id,
            user_id,
            StreamType::Traces,
        )
        .await;
        Self::clamped(start, end, max_hours)
    }

    fn clamped(start: i64, end: i64, max_hours: i64) -> Self {
        let max_micros = max_hours * 3600 * 1_000_000;
        if max_hours > 0 && end - start > max_micros {
            Self {
                start: end - max_micros,
                end,
                range_error: format!(
                    "Query duration is modified due to query range restriction of {max_hours} hours"
                ),
            }
        } else {
            Self {
                start,
                end,
                range_error: String::new(),
            }
        }
    }

    /// Whether a response is missing data. The search also flags a window clamped to the max
    /// query range as partial, with only the range note in `function_error`; its hits are
    /// complete for the clamped window, so that alone is not a failure.
    fn is_real_partial(&self, resp: &config::meta::search::Response) -> bool {
        resp.is_partial
            && (self.range_error.is_empty()
                || resp.function_error.iter().any(|e| *e != self.range_error))
    }
}

async fn run_sql(
    org_id: &str,
    user_id: &str,
    sql: String,
    window: &Window,
    size: usize,
) -> Result<Vec<json::Value>, anyhow::Error> {
    let req = SearchRequest {
        query: SearchQuery {
            sql,
            from: 0,
            size: size as i64,
            start_time: window.start,
            end_time: window.end,
            ..Default::default()
        },
        encoding: RequestEncoding::Empty,
        ..Default::default()
    };
    let trace_id = config::ider::generate_trace_id();
    let resp = search_service::cache::search(
        &trace_id,
        org_id,
        StreamType::Traces,
        Some(user_id.to_string()),
        &req,
        window.range_error.clone(),
        false,
        None,
        false,
    )
    .await?;
    if window.is_real_partial(&resp) {
        anyhow::bail!("partial search result: {}", resp.function_error.join("; "));
    }
    Ok(resp.hits)
}

async fn stream_columns(org_id: &str, stream: &str) -> Option<Columns> {
    infra::schema::get_stream_schema_from_cache(org_id, stream, StreamType::Traces)
        .await
        .map(|s| Columns::from_schema(&s))
}

/// Adds sample trace ids to computed or cached checks, without a window-wide aggregation.
async fn populate_samples(
    org_id: &str,
    user_id: &str,
    query: &DataHealthQuery,
    window: &Window,
    checks: &mut [HealthCheck],
) -> Result<(), anyhow::Error> {
    for check in checks.iter_mut() {
        check.samples = Some(Vec::new());
    }
    let Some(cols) = stream_columns(org_id, &query.stream_name).await else {
        return Ok(());
    };
    let Some(base) = base_where(&cols, query) else {
        return Ok(());
    };
    let pricing_enabled = config::get_config().common.model_pricing_enabled;
    let jobs = checks
        .iter()
        .enumerate()
        .filter(|(_, check)| check.status != CheckStatus::Pass)
        .map(|(i, check)| {
            let pred = check_pred(check.id, &cols, pricing_enabled);
            let sql = samples_sql(&query.stream_name, &base, &pred);
            async move {
                (
                    i,
                    run_sql(org_id, user_id, sql, window, SAMPLE_SCAN_ROWS).await,
                )
            }
        })
        .collect::<Vec<_>>();
    for (i, hits) in futures::future::join_all(jobs).await {
        checks[i].samples = Some(distinct_trace_ids(&hits?));
    }
    Ok(())
}

async fn compute_checks(
    org_id: &str,
    user_id: &str,
    query: &DataHealthQuery,
    window: &Window,
) -> Result<Vec<HealthCheck>, anyhow::Error> {
    let include_samples = query.include_samples;
    let Some(cols) = stream_columns(org_id, &query.stream_name).await else {
        return Ok(all_pass(0, include_samples));
    };
    let Some(base) = base_where(&cols, query) else {
        return Ok(all_pass(0, include_samples));
    };
    let stream = &query.stream_name;
    let pricing_enabled = config::get_config().common.model_pricing_enabled;
    let preds: Vec<Pred> = CHECK_IDS
        .iter()
        .map(|&id| check_pred(id, &cols, pricing_enabled))
        .collect();

    let rows = run_sql(
        org_id,
        user_id,
        scan_sql(stream, &base, &preds, &cols),
        window,
        MAX_UNPRICED_ROWS,
    )
    .await?;
    let scan = parse_scan(&rows, &preds);

    let mut checks: Vec<HealthCheck> = CHECK_IDS
        .iter()
        .zip(&scan.affected)
        .map(|(&id, &affected)| HealthCheck::new(id, affected, scan.total, include_samples))
        .collect();

    if !scan.models.is_empty() {
        set_unpriced_breakdown(&mut checks[0], &scan);
        let entries = db::model_pricing::get_org_pricing_entries(org_id);
        let now = now_micros();
        if every_model_priced_now(&scan.models, scan.model_count, |m| {
            priced_now(db::model_pricing::find_pricing_sync_at(&entries, m, Some(now)).as_ref())
        }) {
            checks[0].status = CheckStatus::Pass;
        }
    }
    // Samples are per failing check, as the cached path returns them.
    if include_samples {
        populate_samples(org_id, user_id, query, window, &mut checks).await?;
    }

    // Worst first, so the strip and the skill lead with what matters.
    checks.sort_by_key(|c| match c.status {
        CheckStatus::Error => 0,
        CheckStatus::Warning => 1,
        CheckStatus::Pass => 2,
    });
    Ok(checks)
}

/// A cached value and the time it was computed, for the [`CACHE_TTL_MICROS`] caches here.
trait CheckedAt {
    fn checked_at(&self) -> i64;
}

impl CheckedAt for DataHealthResponse {
    fn checked_at(&self) -> i64 {
        self.checked_at
    }
}

type TtlCache<V> = LazyLock<Mutex<HashMap<String, V>>>;

static CACHE: TtlCache<DataHealthResponse> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Keyed by the window after the caller's max query range, so callers with different range
/// limits never share an entry.
fn cache_key(org_id: &str, q: &DataHealthQuery, window: &Window) -> String {
    format!(
        "{org_id}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}\u{1f}{}",
        q.stream_name,
        q.agent.as_deref().unwrap_or(""),
        q.agent_id.as_deref().unwrap_or(""),
        q.env.as_deref().unwrap_or(""),
        q.version.as_deref().unwrap_or(""),
        window.start / WINDOW_QUANTUM_MICROS,
        window.end / WINDOW_QUANTUM_MICROS,
        q.include_samples,
    )
}

fn cache_get<V: CheckedAt + Clone>(
    cache: &Mutex<HashMap<String, V>>,
    key: &str,
    now: i64,
) -> Option<V> {
    let cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    cache
        .get(key)
        .filter(|r| now - r.checked_at() < CACHE_TTL_MICROS)
        .cloned()
}

/// Inserts `value`, first dropping expired entries and then, if the map is still full, only
/// the oldest entry, so one new scope never evicts every warm one.
fn insert_bounded<V: CheckedAt>(
    cache: &mut HashMap<String, V>,
    key: String,
    value: V,
    max_entries: usize,
) {
    let now = value.checked_at();
    cache.retain(|_, r| now - r.checked_at() < CACHE_TTL_MICROS);
    if cache.len() >= max_entries
        && !cache.contains_key(&key)
        && let Some(oldest) = cache
            .iter()
            .min_by_key(|(_, r)| r.checked_at())
            .map(|(k, _)| k.clone())
    {
        cache.remove(&oldest);
    }
    cache.insert(key, value);
}

fn cache_put<V: CheckedAt>(cache: &Mutex<HashMap<String, V>>, key: String, value: V) {
    let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
    insert_bounded(&mut cache, key, value, CACHE_MAX_ENTRIES);
}

fn validate_window(start_time: i64, end_time: i64) -> Result<(), &'static str> {
    if start_time <= 0 || end_time <= 0 || start_time >= end_time {
        return Err("start_time and end_time must be positive and start_time < end_time");
    }
    Ok(())
}

/// The gates the trace endpoints apply on enterprise: the license search allowance (429), then
/// read access to the trace stream (403).
async fn authorize_read(org_id: &str, user_id: &str, stream: &str) -> Result<(), Response> {
    #[cfg(feature = "enterprise")]
    {
        if let Err(e) =
            search_service::check_search_allowed(org_id, Some((stream, StreamType::Traces)))
        {
            return Err(MetaHttpResponse::too_many_requests(e.to_string()));
        }
        if let Some(denied) = openobserve_core::authz::check_stream_permissions(
            stream,
            org_id,
            user_id,
            &StreamType::Traces,
            openobserve_core::authz::StreamPermissionResourceType::Search,
        )
        .await
        {
            return Err(denied);
        }
    }
    #[cfg(not(feature = "enterprise"))]
    let _ = (org_id, user_id, stream);
    Ok(())
}

/// GetGenAiDataHealth
///
/// #{"ratelimit_module":"Traces", "ratelimit_module_operation":"list"}#
#[utoipa::path(
    get,
    path = "/{org_id}/gen_ai/data_health",
    context_path = "/api",
    tag = "GenAI Settings",
    operation_id = "GetGenAiDataHealth",
    summary = "AI data health checks",
    description = "Counts LLM spans with no model price, no agent identity, zero duration, or no session id in a trace stream and window. Pass include_samples=true for sample trace ids per failing check. Results are cached for about a minute; pass refresh=true to recompute.",
    params(("org_id" = String, Path, description = "Organization ID"), DataHealthQuery),
    responses(
        (status = 200, description = "Data health checks", body = DataHealthResponse),
        (status = 400, description = "Invalid query"),
        (status = 403, description = "Forbidden"),
        (status = 429, description = "Search not allowed for the organization"),
        (status = 500, description = "Internal server error")
    ),
    security(("Authorization" = [])),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true, "description": "AI data health: count LLM spans with no model price, no agent identity, zero duration or no session id in a trace stream; pass agent to scope to one app", "category": "traces"}))
    )
)]
pub async fn get_data_health(
    Path(org_id): Path<String>,
    openobserve_api_common::extractors::Headers(user_email): openobserve_api_common::extractors::Headers<
        openobserve_core::auth::UserEmail,
    >,
    axum::extract::Query(query): axum::extract::Query<DataHealthQuery>,
) -> Response {
    if let Err(e) = validate_window(query.start_time, query.end_time) {
        return MetaHttpResponse::bad_request(e);
    }
    let user_id = &user_email.user_id;
    if let Err(resp) = authorize_read(&org_id, user_id, &query.stream_name).await {
        return resp;
    }

    let window = Window::for_stream(
        &org_id,
        user_id,
        &query.stream_name,
        query.start_time,
        query.end_time,
    )
    .await;
    let key = cache_key(&org_id, &query, &window);
    let now = now_micros();
    if !query.refresh
        && let Some(cached) = cache_get(&CACHE, &key, now)
    {
        return MetaHttpResponse::json(cached);
    }
    let result = async {
        if query.include_samples && !query.refresh {
            let mut aggregate_query = query.clone();
            aggregate_query.include_samples = false;
            let aggregate_key = cache_key(&org_id, &aggregate_query, &window);
            if let Some(mut cached) = cache_get(&CACHE, &aggregate_key, now) {
                populate_samples(&org_id, user_id, &query, &window, &mut cached.checks).await?;
                return Ok::<_, anyhow::Error>(cached);
            }
        }
        let checks = compute_checks(&org_id, user_id, &query, &window).await?;
        Ok(DataHealthResponse {
            checked_at: now,
            checks,
        })
    }
    .await;
    match result {
        Ok(resp) => {
            cache_put(&CACHE, key, resp.clone());
            MetaHttpResponse::json(resp)
        }
        Err(e) => {
            log::error!(
                "[gen_ai_health] checks failed for {org_id}/{}: {e}",
                query.stream_name
            );
            MetaHttpResponse::internal_error("Failed to run data health checks")
        }
    }
}

#[derive(Debug, Clone, Deserialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct UnpricedModelsQuery {
    pub stream_name: String,
    pub start_time: i64,
    pub end_time: i64,
}

/// A model whose spans in the window were priced approximately or not at all.
#[derive(Debug, Clone, Serialize, ToSchema)]
pub struct UnpricedModelRow {
    /// Null for spans that carry no model name: they have tokens but nothing to price.
    pub model: Option<String>,
    pub status: CostStatus,
    pub spans: i64,
    pub tokens: i64,
    /// Cost recorded at ingest (0 for unpriced spans).
    pub cost: f64,
    /// Up to [`MAX_AGENT_NAMES`] agent names that sent the model.
    pub agents: Vec<String>,
    /// Distinct agent names behind the row, including those past the cap.
    pub agent_count: i64,
}

/// The spans the Unpriced tab lists: marked unpriced or approximate. `free` spans have a price.
fn listed_status_pred() -> String {
    format!(
        "{COST_STATUS_COLUMN} IN ({}, {})",
        quote_sql_string(CostStatus::Unpriced.as_str()),
        quote_sql_string(CostStatus::Approximate.as_str())
    )
}

fn unpriced_list_sql(stream: &str, cols: &Columns) -> Option<String> {
    if !cols.has(COST_STATUS_COLUMN) {
        return None;
    }
    let (select, model) = model_grouping(cols);
    let group = match model {
        Some(m) => format!("{m}, {COST_STATUS_COLUMN}"),
        None => COST_STATUS_COLUMN.to_string(),
    };
    let cost = if cols.has(COST_COLUMN) {
        "COALESCE(SUM(gen_ai_usage_cost), 0)"
    } else {
        "0"
    };
    let (agents, agent_count) = if cols.has(AGENT_NAME_COLUMN) {
        (
            format!(
                "array_slice(array_agg(DISTINCT gen_ai_agent_name) FILTER (WHERE \
                 gen_ai_agent_name IS NOT NULL AND gen_ai_agent_name != ''), 1, {MAX_AGENT_NAMES})"
            ),
            "COUNT(DISTINCT NULLIF(gen_ai_agent_name, ''))",
        )
    } else {
        ("NULL".to_string(), "0")
    };
    Some(format!(
        "SELECT {select}{COST_STATUS_COLUMN} AS status, COUNT(*) AS spans, {} AS tokens, \
         {cost} AS cost, {agents} AS agents, {agent_count} AS agent_count FROM {} WHERE {} \
         GROUP BY {group} ORDER BY tokens DESC LIMIT {MAX_UNPRICED_ROWS}",
        cols.tokens_expr(),
        quote_ident(stream),
        listed_status_pred(),
    ))
}

fn parse_unpriced_row(hit: &json::Value) -> Option<UnpricedModelRow> {
    let status = match hit.get("status")?.as_str()? {
        "unpriced" => CostStatus::Unpriced,
        "approximate" => CostStatus::Approximate,
        _ => return None,
    };
    let mut agents: Vec<String> = match hit.get("agents") {
        Some(json::Value::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect(),
        // Some engines return the aggregated array as a JSON string.
        Some(json::Value::String(s)) => json::from_str::<Vec<String>>(s).unwrap_or_default(),
        _ => vec![],
    };
    agents.truncate(MAX_AGENT_NAMES);
    let agent_count = hit
        .get("agent_count")
        .map_or(0, json::get_int_value)
        .max(agents.len() as i64);
    Some(UnpricedModelRow {
        model: model_from(hit),
        status,
        spans: hit.get("spans").map_or(0, json::get_int_value),
        tokens: hit.get("tokens").map_or(0, json::get_int_value),
        cost: hit.get("cost").map_or(0.0, json::get_float_value),
        agents,
        agent_count,
    })
}

/// The models ingest marked unpriced or approximate in a window: the [`MAX_UNPRICED_ROWS`]
/// (model, status) rows with the most tokens, and totals over every marked span.
#[derive(Debug, Default, Clone)]
pub struct UnpricedModels {
    pub rows: Vec<UnpricedModelRow>,
    /// Distinct models behind every marked span (spans without a model name count as one).
    pub model_count: i64,
    /// Tokens on every marked span.
    pub tokens: i64,
    /// `rows` leaves some of the `model_count` models out.
    pub truncated: bool,
}

fn unpriced_listing(hits: &[json::Value], totals: Option<&json::Value>) -> UnpricedModels {
    // The raw value, so a '' model and a missing one stay apart as they do in the totals.
    let listed = hits
        .iter()
        .map(|h| h.get("model").and_then(|v| v.as_str()))
        .collect::<std::collections::HashSet<_>>()
        .len() as i64;
    let (model_count, tokens) = breakdown_totals(totals);
    // Spans ingested between the two queries can only add models, never hide listed ones.
    let model_count = model_count.max(listed);
    UnpricedModels {
        rows: hits.iter().filter_map(parse_unpriced_row).collect(),
        model_count,
        tokens,
        truncated: model_count > listed,
    }
}

/// A cached [`UnpricedModels`] listing; today's prices are applied after the cache, so a
/// price added or muted shows on the next request.
#[derive(Clone)]
struct CachedUnpriced {
    checked_at: i64,
    listing: UnpricedModels,
}

impl CheckedAt for CachedUnpriced {
    fn checked_at(&self) -> i64 {
        self.checked_at
    }
}

static UNPRICED_CACHE: TtlCache<CachedUnpriced> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Keyed by org, stream and the window after the caller's max query range, to the minute.
fn unpriced_cache_key(org_id: &str, stream: &str, window: &Window) -> String {
    format!(
        "{org_id}\u{1f}{stream}\u{1f}{}\u{1f}{}",
        window.start / WINDOW_QUANTUM_MICROS,
        window.end / WINDOW_QUANTUM_MICROS,
    )
}

/// The cached listing under `key` when it is younger than [`CACHE_TTL_MICROS`], else the
/// result of `compute`, cached on success.
async fn cached_unpriced(
    key: String,
    now: i64,
    compute: impl Future<Output = Result<UnpricedModels, anyhow::Error>>,
) -> Result<UnpricedModels, anyhow::Error> {
    if let Some(cached) = cache_get(&UNPRICED_CACHE, &key, now) {
        return Ok(cached.listing);
    }
    let listing = compute.await?;
    cache_put(
        &UNPRICED_CACHE,
        key,
        CachedUnpriced {
            checked_at: now,
            listing: listing.clone(),
        },
    );
    Ok(listing)
}

/// Models in `stream` that ingest marked unpriced or approximate during the window, cached
/// for [`CACHE_TTL_MICROS`] per org, stream and window.
pub async fn unpriced_models(
    org_id: &str,
    user_id: &str,
    query: &UnpricedModelsQuery,
) -> Result<UnpricedModels, anyhow::Error> {
    let Some(cols) = stream_columns(org_id, &query.stream_name).await else {
        return Ok(UnpricedModels::default());
    };
    let Some(sql) = unpriced_list_sql(&query.stream_name, &cols) else {
        return Ok(UnpricedModels::default());
    };
    let totals_sql = breakdown_totals_sql(&query.stream_name, &listed_status_pred(), &cols);
    let window = Window::for_stream(
        org_id,
        user_id,
        &query.stream_name,
        query.start_time,
        query.end_time,
    )
    .await;
    let key = unpriced_cache_key(org_id, &query.stream_name, &window);
    cached_unpriced(key, now_micros(), async {
        let (hits, totals) = tokio::try_join!(
            run_sql(org_id, user_id, sql, &window, MAX_UNPRICED_ROWS),
            run_sql(org_id, user_id, totals_sql, &window, 1),
        )?;
        Ok(unpriced_listing(&hits, totals.first()))
    })
    .await
}

/// Validates the window and applies the trace endpoints' search allowance and stream access
/// gates.
pub async fn authorize_unpriced(
    org_id: &str,
    user_id: &str,
    query: &UnpricedModelsQuery,
) -> Result<(), Response> {
    validate_window(query.start_time, query.end_time).map_err(MetaHttpResponse::bad_request)?;
    authorize_read(org_id, user_id, &query.stream_name).await
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field, Schema};

    use super::*;

    fn cols(names: &[&str]) -> Columns {
        Columns::from_schema(&Schema::new(
            names
                .iter()
                .map(|n| Field::new(*n, DataType::Utf8, true))
                .collect::<Vec<_>>(),
        ))
    }

    fn query() -> DataHealthQuery {
        DataHealthQuery {
            stream_name: "default".into(),
            start_time: 1,
            end_time: 2,
            agent: None,
            agent_id: None,
            env: None,
            version: None,
            refresh: false,
            include_samples: false,
        }
    }

    const FULL: &[&str] = &[
        "gen_ai_operation_name",
        "gen_ai_agent_name",
        "gen_ai_agent_id",
        "gen_ai_agent_env",
        "gen_ai_agent_version",
        "gen_ai_conversation_id",
        "gen_ai_response_model",
        "gen_ai_usage_total_tokens",
        "gen_ai_usage_cost",
        "gen_ai_usage_cost_status",
        "duration",
    ];

    #[test]
    fn missing_columns_degrade_per_check() {
        // A stream written before the cost marker, with no agent or session columns.
        let c = cols(&["gen_ai_operation_name", "duration"]);
        assert_eq!(check_pred(CheckId::UnpricedModels, &c, true), Pred::Never);
        assert_eq!(
            check_pred(CheckId::MissingAgentIdentity, &c, true),
            Pred::Always
        );
        assert_eq!(
            check_pred(CheckId::MissingSessionId, &c, true),
            Pred::Always
        );
        assert_eq!(
            check_pred(CheckId::ZeroDurationSpans, &c, true),
            Pred::Sql("duration = 0".into())
        );
        // Only the present identity column is tested.
        let c = cols(&["gen_ai_operation_name", "gen_ai_agent_name"]);
        assert_eq!(
            check_pred(CheckId::MissingAgentIdentity, &c, true),
            Pred::Sql("(gen_ai_agent_name IS NULL OR gen_ai_agent_name = '')".into())
        );
    }

    #[test]
    fn missing_session_check_reads_every_session_column() {
        // A stream that keeps sessions in `session_id` alone must not flag every span.
        let c = cols(&["gen_ai_operation_name", "session_id"]);
        assert_eq!(
            check_pred(CheckId::MissingSessionId, &c, true),
            Pred::Sql("(\"session_id\" IS NULL OR \"session_id\" = '')".into())
        );
        // A span is missing a session only when every present session column is blank.
        let c = cols(&["gen_ai_operation_name", "session_id", "llm_session_id"]);
        assert_eq!(
            check_pred(CheckId::MissingSessionId, &c, true),
            Pred::Sql(
                "(\"session_id\" IS NULL OR \"session_id\" = '') AND (\"llm_session_id\" IS NULL \
                 OR \"llm_session_id\" = '')"
                    .into()
            )
        );
    }

    #[test]
    fn the_unpriced_check_passes_only_once_every_found_model_is_priced() {
        let models = |names: &[Option<&str>]| -> Vec<ModelUsage> {
            names.iter().map(|m| usage(*m, 1, 1)).collect()
        };
        let priced = |m: &str| m != "open";
        assert!(every_model_priced_now(
            &models(&[Some("a"), Some("b")]),
            2,
            priced
        ));
        assert!(!every_model_priced_now(
            &models(&[Some("a"), Some("open")]),
            2,
            priced
        ));
        // Spans without a model name can never be priced.
        assert!(!every_model_priced_now(
            &models(&[Some("a"), None]),
            2,
            priced
        ));
        // Models past the listed rows are unknown.
        assert!(!every_model_priced_now(&models(&[Some("a")]), 2, priced));
        assert!(!every_model_priced_now(&[], 0, priced));
        assert!(!priced_now(None));
    }

    #[test]
    fn unpriced_check_passes_when_pricing_is_disabled() {
        let c = cols(FULL);
        assert!(matches!(
            check_pred(CheckId::UnpricedModels, &c, true),
            Pred::Sql(_)
        ));
        // Spans marked unpriced before pricing was turned off do not count.
        let preds = check_preds(&c, false);
        assert_eq!(preds[0], Pred::Never);
        let scan = parse_scan(&[json::json!({ "total": 10, "c0": 7 })], &preds);
        assert_eq!(scan.affected[0], 0);
        // The search is one row of counts with no per-model rows, so there is no model to fix.
        let base = base_where(&c, &query()).unwrap();
        let sql = scan_sql("default", &base, &preds, &c);
        assert!(sql.starts_with("SELECT COUNT(*) AS total, SUM(CASE WHEN "));
        assert!(sql.ends_with("FROM \"default\" WHERE gen_ai_operation_name IS NOT NULL"));
        assert!(!sql.contains(" AS c0"));
        assert!(!sql.contains("GROUP BY"));
        assert!(!sql.contains("OVER"));
        assert!(scan.models.is_empty());
    }

    #[test]
    fn affected_counts_follow_predicate_semantics() {
        let preds = check_preds(&cols(&["gen_ai_operation_name", "duration"]), true);
        let scan = parse_scan(&[json::json!({"total": 10, "c2": 4})], &preds);
        assert_eq!(scan.total, 10);
        // Never, Always, counted, Always.
        assert_eq!(scan.affected, [0, 10, 4, 10]);
    }

    #[test]
    fn scope_filters_quote_values_and_require_columns() {
        let mut q = query();
        q.agent = Some("o'brien".into());
        q.version = Some("1.2".into());
        let base = base_where(&cols(FULL), &q).unwrap();
        assert_eq!(
            base,
            "gen_ai_operation_name IS NOT NULL AND gen_ai_agent_name = 'o''brien' \
             AND gen_ai_agent_version = '1.2'"
        );
        // Scoped to a version the stream has no column for: nothing is in scope.
        assert!(base_where(&cols(&["gen_ai_operation_name", "gen_ai_agent_name"]), &q).is_none());
        // No LLM spans at all.
        assert!(base_where(&cols(&["duration"]), &query()).is_none());
    }

    #[test]
    fn agent_id_scopes_on_the_id_column() {
        // An id-only agent is listed with its id as the name; the id is what its spans carry.
        let mut q = query();
        q.agent = Some("a23ca1dd38a1ff350".into());
        q.agent_id = Some("a23ca1dd38a1ff350".into());
        q.env = Some("prod".into());
        assert_eq!(
            base_where(&cols(FULL), &q).unwrap(),
            "gen_ai_operation_name IS NOT NULL AND gen_ai_agent_id = 'a23ca1dd38a1ff350' \
             AND gen_ai_agent_env = 'prod'"
        );
        // An empty id falls back to the name.
        q.agent_id = Some(String::new());
        assert!(
            base_where(&cols(FULL), &q)
                .unwrap()
                .contains("gen_ai_agent_name = 'a23ca1dd38a1ff350'")
        );
        // A stream without the id column has none of that agent's spans.
        q.agent_id = Some("a23ca1dd38a1ff350".into());
        assert!(base_where(&cols(&["gen_ai_operation_name", "gen_ai_agent_name"]), &q).is_none());
    }

    #[test]
    fn an_agent_name_scopes_on_its_rollup_when_the_stream_stores_a_root_agent() {
        let mut q = query();
        q.agent = Some("claude-code".into());
        let mut with_root = FULL.to_vec();
        with_root.push("gen_ai_root_agent_name");
        assert_eq!(
            base_where(&cols(&with_root), &q).unwrap(),
            "gen_ai_operation_name IS NOT NULL AND (gen_ai_root_agent_name = 'claude-code' OR \
             (gen_ai_root_agent_name IS NULL AND gen_ai_agent_name = 'claude-code'))"
        );
        // A stream stored before the column existed matches on the name alone.
        assert_eq!(
            base_where(&cols(FULL), &q).unwrap(),
            "gen_ai_operation_name IS NOT NULL AND gen_ai_agent_name = 'claude-code'"
        );
        // A destination with roots but no owner column scopes on the root alone.
        assert_eq!(
            base_where(
                &cols(&["gen_ai_operation_name", "gen_ai_root_agent_name"]),
                &q
            )
            .unwrap(),
            "gen_ai_operation_name IS NOT NULL AND gen_ai_root_agent_name = 'claude-code'"
        );
        // An id rolls up the same way, on the column holding the root agent's id.
        q.agent_id = Some("agent-1".into());
        assert_eq!(
            base_where(&cols(&with_root), &q).unwrap(),
            "gen_ai_operation_name IS NOT NULL AND gen_ai_agent_id = 'agent-1'"
        );
        with_root.push("gen_ai_root_agent_id");
        assert_eq!(
            base_where(&cols(&with_root), &q).unwrap(),
            "gen_ai_operation_name IS NOT NULL AND (gen_ai_root_agent_id = 'agent-1' OR \
             (gen_ai_root_agent_id IS NULL AND gen_ai_agent_id = 'agent-1'))"
        );
    }

    #[test]
    fn a_span_with_a_root_agent_has_an_agent_identity() {
        let with_root = cols(&[
            "gen_ai_operation_name",
            "gen_ai_agent_name",
            "gen_ai_agent_id",
            "gen_ai_root_agent_name",
        ]);
        let Pred::Sql(sql) = check_pred(CheckId::MissingAgentIdentity, &with_root, true) else {
            panic!("the check reads the identity columns");
        };
        assert!(
            sql.ends_with("AND (gen_ai_root_agent_name IS NULL OR gen_ai_root_agent_name = '')"),
            "{sql}"
        );
        // Without the column nothing changes: only the name and id decide.
        let without = cols(&["gen_ai_operation_name", "gen_ai_agent_name"]);
        assert_eq!(
            check_pred(CheckId::MissingAgentIdentity, &without, true),
            Pred::Sql("(gen_ai_agent_name IS NULL OR gen_ai_agent_name = '')".into())
        );
    }

    #[test]
    fn a_range_clamp_alone_is_not_a_partial_result() {
        const HOUR: i64 = 3600 * 1_000_000;
        let end = 1_000 * HOUR;
        // Seven days on a stream capped at 24 h: the start moves and the note is set.
        let w = Window::clamped(end - 7 * 24 * HOUR, end, 24);
        assert_eq!((w.start, w.end), (end - 24 * HOUR, end));
        let clamp_only = config::meta::search::Response {
            is_partial: true,
            function_error: vec![w.range_error.clone()],
            ..Default::default()
        };
        assert!(!w.is_real_partial(&clamp_only));
        // A real gap on top of the clamp still fails.
        let mut gap = clamp_only.clone();
        gap.function_error.insert(
            0,
            config::meta::search::PARTIAL_ERROR_RESPONSE_MESSAGE.into(),
        );
        assert!(w.is_real_partial(&gap));
        // Without a clamp every partial result fails.
        let w = Window::clamped(end - HOUR, end, 24);
        assert!(w.range_error.is_empty());
        assert_eq!(w.start, end - HOUR);
        assert!(w.is_real_partial(&clamp_only));
        // No cap configured.
        assert_eq!(Window::clamped(1, end, 0).start, 1);
    }

    #[test]
    fn unpriced_is_an_error_others_warn() {
        assert_eq!(status_for(CheckId::UnpricedModels, 1), CheckStatus::Error);
        assert_eq!(
            status_for(CheckId::MissingAgentIdentity, 5),
            CheckStatus::Warning
        );
        assert_eq!(status_for(CheckId::MissingSessionId, 0), CheckStatus::Pass);
    }

    #[test]
    fn unpriced_list_needs_the_marker_column() {
        assert!(unpriced_list_sql("default", &cols(&["gen_ai_response_model"])).is_none());
        let sql = unpriced_list_sql("default", &cols(FULL)).unwrap();
        assert!(sql.contains("GROUP BY gen_ai_response_model, gen_ai_usage_cost_status"));
        // Model-less spans are listed too, as one row per status.
        assert!(!sql.contains("gen_ai_response_model IS NOT NULL"));
        // Free (exact $0) spans have a price: they are not listed or counted.
        assert!(sql.contains("WHERE gen_ai_usage_cost_status IN ('unpriced', 'approximate')"));
        assert!(
            parse_unpriced_row(&json::json!({
                "model": "acme-internal-llm", "status": "free", "spans": 1, "tokens": 10
            }))
            .is_none()
        );
        let row = parse_unpriced_row(&json::json!({
            "model": "acme-internal-llm", "status": "unpriced", "spans": 3, "tokens": 900,
            "cost": null, "agents": ["research-agent"]
        }))
        .unwrap();
        assert_eq!(row.model.as_deref(), Some("acme-internal-llm"));
        assert_eq!(row.status, CostStatus::Unpriced);
        assert_eq!(row.agents, vec!["research-agent".to_string()]);
        assert_eq!(row.cost, 0.0);
    }

    #[test]
    fn spans_without_a_model_name_form_a_null_model_row() {
        let row = parse_unpriced_row(&json::json!({
            "model": null, "status": "unpriced", "spans": 2, "tokens": 300, "cost": null
        }))
        .unwrap();
        assert_eq!(row.model, None);
        assert_eq!(row.tokens, 300);
        // A stream that never saw a model column groups by status alone.
        let c = cols(&["gen_ai_operation_name", "gen_ai_usage_cost_status"]);
        let sql = unpriced_list_sql("default", &c).unwrap();
        assert!(sql.starts_with("SELECT gen_ai_usage_cost_status AS status,"));
        assert!(sql.contains("GROUP BY gen_ai_usage_cost_status ORDER BY"));
        // The checks then read one group: its row is the totals and the one null-model row.
        assert_eq!(
            scan_sql("default", "b", &check_preds(&c, true), &c),
            "SELECT n0 AS spans, tokens, n AS total, n0 AS c0, 0 AS distinct_models, \
             n0 AS no_model_spans, tokens AS unpriced_tokens FROM (SELECT COUNT(*) AS n, \
             SUM(CASE WHEN gen_ai_usage_cost_status = 'unpriced' THEN 1 ELSE 0 END) AS n0, \
             0 AS tokens FROM \"default\" WHERE b) ORDER BY tokens DESC, spans DESC LIMIT 100"
        );
        let row = json::json!({
            "spans": 4, "tokens": 0, "total": 9, "c0": 4, "distinct_models": 0,
            "no_model_spans": 4, "unpriced_tokens": 0
        });
        let scan = parse_scan(&[row], &check_preds(&c, true));
        assert_eq!(scan.models, [usage(None, 4, 0)]);
        assert_eq!(scan.model_count, 1);
        assert_eq!(model_from(&json::json!({"spans": 2})), None);
        assert_eq!(model_from(&json::json!({"model": ""})), None);
    }

    fn check_preds(cols: &Columns, pricing_enabled: bool) -> Vec<Pred> {
        CHECK_IDS
            .iter()
            .map(|&id| check_pred(id, cols, pricing_enabled))
            .collect()
    }

    fn usage(model: Option<&str>, spans: i64, tokens: i64) -> ModelUsage {
        ModelUsage {
            model: model.map(str::to_string),
            spans,
            tokens,
        }
    }

    /// The rows [`scan_sql`] returns for per-model groups of `(model, spans, unpriced spans,
    /// unpriced tokens)`: the totals on every row, most unpriced tokens first, cut at the limit.
    fn scan_rows(groups: &[(Option<&str>, i64, i64, i64)]) -> Vec<json::Value> {
        let (mut total, mut unpriced, mut tokens) = (0, 0, 0);
        let (mut distinct, mut no_model) = (0, 0);
        for &(model, spans, unpriced_spans, unpriced_tokens) in groups {
            total += spans;
            unpriced += unpriced_spans;
            tokens += unpriced_tokens;
            match model {
                Some(_) => distinct += i64::from(unpriced_spans > 0),
                None => no_model += unpriced_spans,
            }
        }
        let mut sorted = groups.to_vec();
        sorted.sort_by_key(|g| std::cmp::Reverse((g.3, g.2)));
        sorted
            .into_iter()
            .take(MAX_UNPRICED_ROWS)
            .map(|(model, _, spans, model_tokens)| {
                json::json!({
                    "model": model, "spans": spans, "tokens": model_tokens, "total": total,
                    "c0": unpriced, "distinct_models": distinct, "no_model_spans": no_model,
                    "unpriced_tokens": tokens
                })
            })
            .collect()
    }

    /// Per-model rows as the engine returns them: most tokens first, at most `limit`.
    fn top_rows(models: &[(Option<String>, i64)], limit: usize) -> Vec<json::Value> {
        let mut sorted = models.to_vec();
        sorted.sort_by_key(|(_, tokens)| std::cmp::Reverse(*tokens));
        sorted
            .into_iter()
            .take(limit)
            .map(|(model, tokens)| json::json!({ "model": model, "spans": 1, "tokens": tokens }))
            .collect()
    }

    #[test]
    fn one_search_yields_the_counts_and_the_unpriced_models() {
        let c = cols(FULL);
        let sql = scan_sql("default", "b", &check_preds(&c, true), &c);
        // One scan of the LLM spans, grouped by model, with every check counted per model.
        assert_eq!(sql.matches("FROM \"default\"").count(), 1);
        assert!(sql.contains(
            "FROM (SELECT gen_ai_response_model AS model, COUNT(*) AS n, SUM(CASE WHEN \
             gen_ai_usage_cost_status = 'unpriced' THEN 1 ELSE 0 END) AS n0, SUM(CASE WHEN "
        ));
        assert!(sql.contains(
            "COALESCE(SUM(CASE WHEN gen_ai_usage_cost_status = 'unpriced' THEN \
             gen_ai_usage_total_tokens ELSE 0 END), 0) AS tokens FROM \"default\" WHERE b \
             GROUP BY gen_ai_response_model) "
        ));
        // Each row is a model's unpriced usage plus the totals over every model.
        assert!(sql.starts_with(
            "SELECT model, n0 AS spans, tokens, SUM(n) OVER () AS total, SUM(n0) OVER () AS c0, \
             SUM(n1) OVER () AS c1, SUM(n2) OVER () AS c2, SUM(n3) OVER () AS c3, "
        ));
        assert!(sql.contains(
            "SUM(CASE WHEN n0 > 0 AND model IS NOT NULL THEN 1 ELSE 0 END) OVER () AS \
             distinct_models, SUM(CASE WHEN model IS NULL THEN n0 ELSE 0 END) OVER () AS \
             no_model_spans, SUM(tokens) OVER () AS unpriced_tokens FROM ("
        ));
        // Unpriced models first, also one with no tokens, which ties with every priced model.
        assert!(sql.ends_with(&format!(
            ") ORDER BY tokens DESC, spans DESC LIMIT {MAX_UNPRICED_ROWS}"
        )));
        // Checks that read no column are not counted, and a stream without tokens sums none.
        let c = cols(&[
            "gen_ai_operation_name",
            "gen_ai_request_model",
            "gen_ai_usage_cost_status",
            "duration",
        ]);
        let sql = scan_sql("default", "b", &check_preds(&c, true), &c);
        assert!(sql.contains(
            "SUM(CASE WHEN duration = 0 THEN 1 ELSE 0 END) AS n2, 0 AS tokens FROM \"default\" \
             WHERE b GROUP BY gen_ai_request_model) "
        ));
        assert!(sql.contains("SUM(n0) OVER () AS c0, SUM(n2) OVER () AS c2, SUM(CASE "));
    }

    #[test]
    fn only_models_with_unpriced_spans_are_listed() {
        let rows = scan_rows(&[
            (Some("gpt-4o"), 50, 0, 0),
            (Some("acme-internal-llm"), 7, 3, 900),
            (Some("claude-sonnet"), 20, 0, 0),
            (Some("no-usage-llm"), 2, 2, 0),
        ]);
        assert_eq!(rows.len(), 4);
        let scan = parse_scan(&rows, &check_preds(&cols(FULL), true));
        assert_eq!(scan.total, 79);
        assert_eq!(scan.affected, [5, 0, 0, 0]);
        let acme = usage(Some("acme-internal-llm"), 3, 900);
        let no_usage = usage(Some("no-usage-llm"), 2, 0);
        assert_eq!(scan.models, [acme, no_usage]);
        assert_eq!((scan.model_count, scan.unpriced_tokens), (2, 900));

        let mut check = HealthCheck::new(CheckId::UnpricedModels, 5, 79, false);
        set_unpriced_breakdown(&mut check, &scan);
        assert_eq!(check.models.as_deref(), Some(scan.models.as_slice()));
        assert_eq!(check.models_truncated, Some(false));
        // The priced models in the rows do not decide whether the gap is closed.
        let closed = every_model_priced_now(&scan.models, 2, |m| m.ends_with("-llm"));
        assert!(closed);
        // The wire form carries the totals on the unpriced check only.
        let wire = json::to_value(&check).unwrap();
        assert_eq!(wire["model_count"], 2);
        assert_eq!(wire["unpriced_tokens"], 900);
        assert_eq!(wire["models_truncated"], false);
        let other = json::to_value(HealthCheck::new(CheckId::ZeroDurationSpans, 1, 4, false));
        assert!(other.unwrap().get("model_count").is_none());
    }

    #[test]
    fn unpriced_spans_without_a_model_count_as_one_model() {
        let preds = check_preds(&cols(FULL), true);
        let rows = scan_rows(&[
            (Some("gpt-4o"), 10, 0, 0),
            (None, 4, 4, 300),
            (Some("acme-internal-llm"), 5, 2, 100),
        ]);
        let scan = parse_scan(&rows, &preds);
        let unnamed = usage(None, 4, 300);
        let acme = usage(Some("acme-internal-llm"), 2, 100);
        assert_eq!(scan.models, [unnamed, acme.clone()]);
        assert_eq!((scan.model_count, scan.unpriced_tokens), (2, 400));
        // Nothing can price them, so the check keeps failing.
        let closed = every_model_priced_now(&scan.models, scan.model_count, |_| true);
        assert!(!closed);
        // Priced spans without a model name are not a model to fix.
        let rows = scan_rows(&[(None, 4, 0, 0), (Some("acme-internal-llm"), 5, 2, 100)]);
        let scan = parse_scan(&rows, &preds);
        assert_eq!(scan.models, [acme]);
        assert_eq!(scan.model_count, 1);
    }

    #[test]
    fn unpriced_totals_cover_models_past_the_row_limit() {
        let preds = check_preds(&cols(FULL), true);
        // 120 unpriced models and a priced one: more than the search returns.
        let names: Vec<String> = (1..=120).map(|i| format!("model-{i:03}")).collect();
        let mut groups: Vec<(Option<&str>, i64, i64, i64)> = names
            .iter()
            .zip(1..)
            .map(|(name, i)| (Some(name.as_str()), 2, 1, i * 10))
            .collect();
        let all_tokens: i64 = groups.iter().map(|g| g.3).sum();
        groups.push((Some("gpt-4o"), 500, 0, 0));

        let rows = scan_rows(&groups);
        assert_eq!(rows.len(), MAX_UNPRICED_ROWS);
        let scan = parse_scan(&rows, &preds);
        assert_eq!((scan.total, scan.affected[0]), (740, 120));
        assert_eq!(scan.models.len(), MAX_UNPRICED_ROWS);
        assert_eq!(scan.model_count, 120);
        assert_eq!(scan.unpriced_tokens, all_tokens);
        let mut check = HealthCheck::new(CheckId::UnpricedModels, 120, 740, false);
        set_unpriced_breakdown(&mut check, &scan);
        let listed = check.models.as_ref().unwrap();
        assert_eq!(listed.len(), MAX_MODELS);
        assert_eq!(listed[0], usage(Some("model-120"), 1, 1200));
        assert_eq!(check.model_count, Some(120));
        assert_eq!(check.unpriced_tokens, Some(all_tokens));
        assert_eq!(check.models_truncated, Some(true));
        // Models past the rows are unknown, so the check keeps failing.
        let closed = every_model_priced_now(&scan.models, scan.model_count, |_| true);
        assert!(!closed);

        // 25 models fit the rows but not the list: it is cut, yet every model is known.
        let scan = parse_scan(&scan_rows(&groups[..25]), &preds);
        let mut check = HealthCheck::new(CheckId::UnpricedModels, 25, 50, false);
        set_unpriced_breakdown(&mut check, &scan);
        assert_eq!(check.models.as_ref().unwrap().len(), MAX_MODELS);
        assert_eq!(check.model_count, Some(25));
        assert_eq!(check.models_truncated, Some(true));
        let closed = every_model_priced_now(&scan.models, scan.model_count, |_| true);
        assert!(closed);
    }

    #[test]
    fn a_window_without_llm_spans_passes_every_check() {
        // Grouped by model there is no row at all, also for the checks that flag every span.
        let c = cols(&[
            "gen_ai_operation_name",
            "gen_ai_response_model",
            "gen_ai_usage_cost_status",
        ]);
        let preds = check_preds(&c, true);
        assert_eq!(preds[1], Pred::Always);
        let scan = parse_scan(&[], &preds);
        assert_eq!(scan.total, 0);
        assert_eq!(scan.affected, [0; 4]);
        assert!(scan.models.is_empty());
        assert_eq!((scan.model_count, scan.unpriced_tokens), (0, 0));
        // A stream without a model column is one group: its one row counts nothing.
        let row = json::json!({
            "spans": null, "tokens": 0, "total": 0, "c0": null, "distinct_models": 0,
            "no_model_spans": null, "unpriced_tokens": 0
        });
        let scan = parse_scan(&[row], &preds);
        assert_eq!(scan.total, 0);
        assert_eq!(scan.affected, [0; 4]);
        assert!(scan.models.is_empty());
        assert_eq!(scan.model_count, 0);
    }

    #[test]
    fn unpriced_list_totals_cover_rows_past_the_cap() {
        let models: Vec<(Option<String>, i64)> = (1..=120)
            .map(|i| (Some(format!("model-{i:03}")), i))
            .collect();
        let mut rows = top_rows(&models, MAX_UNPRICED_ROWS);
        for row in &mut rows {
            row["status"] = json::json!("unpriced");
        }
        let totals = json::json!({ "distinct_models": 120, "no_model_spans": 0, "tokens": 7260 });
        let listing = unpriced_listing(&rows, Some(&totals));
        assert_eq!(listing.rows.len(), MAX_UNPRICED_ROWS);
        assert_eq!((listing.model_count, listing.tokens), (120, 7260));
        assert!(listing.truncated);
        // One model seen both unpriced and approximate is two rows but one model.
        let rows = vec![
            json::json!({ "model": "m", "status": "unpriced", "spans": 1, "tokens": 5 }),
            json::json!({ "model": "m", "status": "approximate", "spans": 1, "tokens": 5 }),
        ];
        let totals = json::json!({ "distinct_models": 1, "no_model_spans": 0, "tokens": 10 });
        assert!(!unpriced_listing(&rows, Some(&totals)).truncated);
        // A stream without a model column: every marked span is the one null-model row.
        let sql = breakdown_totals_sql("default", "x", &cols(&["gen_ai_usage_cost_status"]));
        assert!(sql.starts_with("SELECT 0 AS distinct_models, COUNT(*) AS no_model_spans, 0 AS"));
    }

    #[test]
    fn samples_read_only_the_newest_spans_and_are_opt_in() {
        // Bounded to the newest spans, not an aggregate over every span in the window.
        let newest = format!("ORDER BY _timestamp DESC LIMIT {SAMPLE_SCAN_ROWS}");
        for pred in check_preds(&cols(FULL), true) {
            let sql = samples_sql("default", "b", &pred);
            assert!(sql.ends_with(&newest));
            assert!(!sql.contains("GROUP BY"));
        }
        // Without samples the field is left out of the response.
        let check = &all_pass(0, false)[0];
        assert!(json::to_value(check).unwrap().get("samples").is_none());
        let check = &all_pass(0, true)[0];
        assert_eq!(
            json::to_value(check).unwrap().get("samples"),
            Some(&json::json!([]))
        );
    }

    #[test]
    fn sample_trace_ids_are_distinct_and_capped() {
        let hits: Vec<json::Value> = ["t1", "t1", "t2", "t1", "t3", "t4"]
            .iter()
            .map(|id| json::json!({ "trace_id": id }))
            .collect();
        assert_eq!(distinct_trace_ids(&hits), ["t1", "t2", "t3"]);
        let hits = vec![
            json::json!({ "trace_id": "t1" }),
            json::json!({}),
            json::json!({ "trace_id": "t1" }),
        ];
        assert_eq!(distinct_trace_ids(&hits), ["t1"]);
    }

    #[test]
    fn cache_key_rounds_the_window_to_the_minute() {
        let mut a = query();
        a.start_time = 120_000_000;
        a.end_time = 180_000_001;
        let wa = Window::clamped(a.start_time, a.end_time, 0);
        let mut b = a.clone();
        b.start_time += 1_000_000;
        let wb = Window::clamped(b.start_time, b.end_time, 0);
        assert_eq!(cache_key("o", &a, &wa), cache_key("o", &b, &wb));
        b.agent = Some("x".into());
        assert_ne!(cache_key("o", &a, &wa), cache_key("o", &b, &wb));
        let mut c = a.clone();
        c.agent_id = Some("x".into());
        assert_ne!(cache_key("o", &a, &wa), cache_key("o", &c, &wa));
        let mut d = a.clone();
        d.include_samples = true;
        assert_ne!(cache_key("o", &a, &wa), cache_key("o", &d, &wa));
    }

    #[test]
    fn callers_with_different_range_limits_get_different_keys() {
        const HOUR: i64 = 3600 * 1_000_000;
        let mut q = query();
        q.end_time = 1_000 * HOUR;
        q.start_time = q.end_time - 7 * 24 * HOUR;
        let capped = Window::clamped(q.start_time, q.end_time, 1);
        let uncapped = Window::clamped(q.start_time, q.end_time, 0);
        assert_ne!(capped.start, uncapped.start);
        assert_ne!(cache_key("o", &q, &capped), cache_key("o", &q, &uncapped));
        // The same cap on the same request shares the entry.
        let capped_again = Window::clamped(q.start_time, q.end_time, 1);
        assert_eq!(
            cache_key("o", &q, &capped),
            cache_key("o", &q, &capped_again)
        );
    }

    fn resp(checked_at: i64) -> DataHealthResponse {
        DataHealthResponse {
            checked_at,
            checks: vec![],
        }
    }

    #[test]
    fn a_full_cache_evicts_expired_then_only_the_oldest() {
        let now = 10 * CACHE_TTL_MICROS;
        let mut cache = HashMap::new();
        insert_bounded(&mut cache, "old".into(), resp(now - 3), 3);
        insert_bounded(&mut cache, "mid".into(), resp(now - 2), 3);
        insert_bounded(&mut cache, "new".into(), resp(now - 1), 3);
        // Full: the oldest goes, the warm entries stay.
        insert_bounded(&mut cache, "next".into(), resp(now), 3);
        let mut keys: Vec<_> = cache.keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["mid", "new", "next"]);
        // Replacing a present key evicts nothing.
        insert_bounded(&mut cache, "mid".into(), resp(now), 3);
        assert_eq!(cache.len(), 3);
        // Expired entries are dropped before any live one.
        insert_bounded(
            &mut cache,
            "late".into(),
            resp(now - 1 + CACHE_TTL_MICROS),
            3,
        );
        let mut keys: Vec<_> = cache.keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["late", "mid", "next"]);
    }

    #[test]
    fn an_insert_drops_every_expired_entry_and_keeps_every_live_one() {
        let now = 10 * CACHE_TTL_MICROS;
        let mut cache = HashMap::new();
        insert_bounded(&mut cache, "live".into(), resp(now - 1), 4);
        insert_bounded(
            &mut cache,
            "staler".into(),
            resp(now - CACHE_TTL_MICROS - 5),
            4,
        );
        insert_bounded(
            &mut cache,
            "stale".into(),
            resp(now - CACHE_TTL_MICROS - 3),
            4,
        );
        assert_eq!(cache.len(), 3);
        // Not full, so only the TTL sweep can remove anything.
        insert_bounded(&mut cache, "next".into(), resp(now), 4);
        let mut keys: Vec<_> = cache.keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["live", "next"]);
    }

    #[tokio::test]
    async fn unpriced_listing_is_cached_per_org_stream_and_window() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let runs = AtomicUsize::new(0);
        let compute = |tokens: i64| {
            let runs = &runs;
            async move {
                runs.fetch_add(1, Ordering::SeqCst);
                Ok(UnpricedModels {
                    tokens,
                    ..Default::default()
                })
            }
        };
        let window = Window::clamped(120_000_000, 86_520_000_000, 0);
        let key = unpriced_cache_key("cache_hit_org", "default", &window);
        let now = 1_000 * CACHE_TTL_MICROS;

        let first = cached_unpriced(key.clone(), now, compute(7)).await.unwrap();
        assert_eq!(first.tokens, 7);
        // Within the TTL: served from the cache, the search does not run again.
        let hit = cached_unpriced(key.clone(), now + CACHE_TTL_MICROS - 1, compute(9))
            .await
            .unwrap();
        assert_eq!(hit.tokens, 7);
        assert_eq!(runs.load(Ordering::SeqCst), 1);
        // Another stream misses.
        let other = unpriced_cache_key("cache_hit_org", "other", &window);
        assert_eq!(
            cached_unpriced(other, now, compute(3))
                .await
                .unwrap()
                .tokens,
            3
        );
        assert_eq!(runs.load(Ordering::SeqCst), 2);
        // Expired: recomputed.
        let fresh = cached_unpriced(key, now + CACHE_TTL_MICROS, compute(9))
            .await
            .unwrap();
        assert_eq!(fresh.tokens, 9);
        assert_eq!(runs.load(Ordering::SeqCst), 3);
    }
}
