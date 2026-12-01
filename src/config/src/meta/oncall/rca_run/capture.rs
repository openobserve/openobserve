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

use std::{borrow::Cow, collections::HashSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlparser::{
    ast::{
        Expr, FunctionArg, FunctionArgExpr, FunctionArguments, GroupByExpr, Query, Select,
        SelectItem, SetExpr, Statement, Visit,
    },
    dialect::PostgreSqlDialect,
    parser::Parser,
};
use utoipa::ToSchema;

use super::{
    CallCoverage, EvidenceTarget, TimeWindow,
    coverage::Num,
    evidence::{decode_output, prometheus_time_us},
    evidence_time::{TimeExpression, number, timestamp},
};
use crate::meta::oncall::confidence::is_prometheus_tool;

const RUN_CAPTURE_BYTES: usize = 64 * 1024;
const MAX_SERIES: usize = 8;
const MAX_POINTS: usize = 120;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct EvidenceCapture {
    pub captured_at_us: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub match_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub series: Vec<CaptureSeries>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub series_truncated: Option<bool>,
}

impl EvidenceCapture {
    fn add(&mut self, label: Option<String>, point: CapturePoint) {
        if label
            .as_ref()
            .is_some_and(|label| label.len() > RUN_CAPTURE_BYTES)
        {
            self.series_truncated = Some(true);
            return;
        }
        if let Some(series) = self.series.iter_mut().find(|series| series.label == label) {
            if series.push(point) {
                self.series_truncated = Some(true);
            }
        } else if self.series.len() == MAX_SERIES {
            self.series_truncated = Some(true);
        } else {
            self.series.push(CaptureSeries {
                label,
                points: vec![point],
            });
        }
    }

    fn minimum_bytes(&self) -> Option<usize> {
        Self {
            captured_at_us: self.captured_at_us,
            match_count: self.match_count,
            series: Vec::new(),
            series_truncated: if self.series.is_empty() {
                self.series_truncated
            } else {
                Some(true)
            },
        }
        .bytes()
    }

    fn bytes(&self) -> Option<usize> {
        Some(serde_json::to_vec(self).ok()?.len() + r#""capture":"#.len() + 1)
    }

    fn fit(mut self, remaining: &mut usize) -> Option<Self> {
        loop {
            let bytes = self.bytes()?;
            if bytes <= *remaining {
                *remaining -= bytes;
                return Some(self);
            }
            self.series.pop()?;
            self.series_truncated = Some(true);
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CaptureSeries {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub points: Vec<CapturePoint>,
}

impl CaptureSeries {
    fn push(&mut self, point: CapturePoint) -> bool {
        let index = self.points.partition_point(|p| p.ts <= point.ts);
        if self.points.len() < MAX_POINTS {
            self.points.insert(index, point);
            return false;
        }
        if index > 0 {
            self.points.remove(0);
            self.points.insert(index - 1, point);
        }
        true
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
pub struct CapturePoint {
    pub ts: i64,
    #[schema(value_type = f64)]
    pub value: Num,
}

struct SqlProjection<'a> {
    time: Option<(usize, String, &'a Expr)>,
    measures: Vec<(String, &'a Expr)>,
    dimensions: Vec<(usize, String, &'a Expr)>,
}

impl<'a> SqlProjection<'a> {
    fn from_select(select: &'a Select) -> Self {
        let mut columns = Self {
            time: None,
            measures: Vec::new(),
            dimensions: Vec::new(),
        };
        for (i, item) in select.projection.iter().enumerate() {
            let (name, expr) = match item {
                SelectItem::ExprWithAlias { expr, alias } => (alias.value.clone(), expr),
                SelectItem::UnnamedExpr(expr) => (expr.to_string(), expr),
                _ => continue,
            };
            let mut kinds = TimeExpression::default();
            if expr.visit(&mut kinds).is_break() {
                continue;
            }
            if kinds.time && !kinds.non_temporal_aggregate {
                columns.time.get_or_insert((i, name, expr));
            } else if kinds.aggregate {
                columns.measures.push((name, expr));
            } else {
                columns.dimensions.push((i, name, expr));
            }
        }
        columns
    }
}

pub(super) fn budget_captures<'a>(
    captures: impl Iterator<Item = Option<&'a EvidenceCapture>> + Clone,
) -> impl Iterator<Item = Option<EvidenceCapture>> {
    let mut reserved: usize = captures
        .clone()
        .flatten()
        .filter_map(EvidenceCapture::minimum_bytes)
        .sum();
    let mut remaining = RUN_CAPTURE_BYTES;
    captures.map(move |capture| {
        let capture = capture?;
        // Reserve a truncation marker for later evidence before spending bytes on series.
        reserved -= capture.minimum_bytes()?;
        let available = remaining.saturating_sub(reserved);
        let mut unused = available;
        let fitted = capture.clone().fit(&mut unused);
        remaining -= available - unused;
        fitted
    })
}

pub fn capture_result(
    tool: &str,
    input: &Value,
    output: &Value,
    target: &EvidenceTarget,
    coverage: &CallCoverage,
    captured_at_us: i64,
) -> Option<EvidenceCapture> {
    let sql = tool == "SearchSQL";
    if !sql && !is_prometheus_tool(tool) {
        return None;
    }
    let body = decode_output(output);
    let mut capture = EvidenceCapture {
        captured_at_us,
        match_count: None,
        series: Vec::new(),
        series_truncated: None,
    };
    let window = coverage.effective_window.map(|window| TimeWindow {
        start: window.start,
        end: window.end.min(captured_at_us),
    });
    if sql {
        capture_sql(&mut capture, target, input, &body, coverage, window)?;
    } else {
        capture_promql(&mut capture, &body, window?);
    }
    if !capture.series.is_empty()
        && ["rows_cut", "series_cut"].iter().any(|key| {
            body.get("_o2_meta")
                .and_then(|meta| meta.get(key))
                .and_then(Value::as_bool)
                == Some(true)
        })
    {
        capture.series_truncated = Some(true);
    }
    (capture.match_count.is_some()
        || !capture.series.is_empty()
        || capture.series_truncated.is_some())
    .then_some(capture)
}

fn capture_sql(
    capture: &mut EvidenceCapture,
    target: &EvidenceTarget,
    input: &Value,
    body: &Value,
    coverage: &CallCoverage,
    window: Option<TimeWindow>,
) -> Option<()> {
    let request = input.pointer("/request_body/query")?;
    if request.get("track_total_hits").and_then(Value::as_bool) == Some(true) {
        if coverage.is_partial == Some(false)
            && coverage.insufficient != Some(true)
            && coverage.page_offset.unwrap_or(0) == 0
            && !is_sampled(request)
        {
            capture.match_count = body.get("total").and_then(Value::as_u64);
        }
        return Some(());
    }
    let rows = structured_rows(body)?;
    let parsed = Parser::parse_sql(&PostgreSqlDialect {}, target.sql.as_deref()?).ok()?;
    let [Statement::Query(query)] = parsed.as_slice() else {
        return None;
    };
    let SetExpr::Select(select) = query.body.as_ref() else {
        return None;
    };
    let columns = SqlProjection::from_select(select);
    capture.match_count = count_sql(query, select, &columns, request, body, &rows, coverage);
    if let (Some(window), Some((_, time, _))) = (window, &columns.time) {
        for row in rows.iter() {
            let Some(ts) = row
                .get(time)
                .and_then(timestamp)
                .filter(|&ts| includes(window, ts))
            else {
                continue;
            };
            for (name, _) in &columns.measures {
                if let Some(value) = row.get(name).and_then(number) {
                    let label = sql_label(name, &columns.dimensions, row);
                    capture.add(
                        Some(label),
                        CapturePoint {
                            ts,
                            value: Num(value),
                        },
                    );
                }
            }
        }
    }
    Some(())
}

fn structured_rows(body: &Value) -> Option<Cow<'_, [Value]>> {
    let hits = body.get("hits").and_then(Value::as_array);
    if let Some(hits) = hits.filter(|hits| !hits.is_empty()) {
        return Some(Cow::Borrowed(hits));
    }
    if let Some(rows) = body.get("data").and_then(Value::as_array) {
        return Some(Cow::Borrowed(rows));
    }
    if body.get("format").and_then(Value::as_str) == Some("ndjson") {
        return body
            .get("data")?
            .as_str()?
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(serde_json::from_str)
            .collect::<Result<Vec<_>, _>>()
            .ok()
            .map(Cow::Owned);
    }
    if body
        .get("data")
        .and_then(Value::as_str)
        .is_some_and(|data| !data.trim().is_empty())
    {
        return None;
    }
    hits.map(|hits| Cow::Borrowed(hits.as_slice()))
}

fn sql_label(measure: &str, dimensions: &[(usize, String, &Expr)], row: &Value) -> String {
    let mut label = measure.to_owned();
    for (_, dimension, _) in dimensions {
        if let Some(value) = row.get(dimension) {
            label.push_str(&format!(" {dimension}={value}"));
        }
    }
    label
}

fn count_sql(
    query: &Query,
    select: &Select,
    columns: &SqlProjection<'_>,
    request: &Value,
    body: &Value,
    rows: &[Value],
    coverage: &CallCoverage,
) -> Option<u64> {
    let [(count, expr)] = columns.measures.as_slice() else {
        return None;
    };
    if !count_star(expr)
        || !coverage.is_complete()
        || is_sampled(request)
        || query.limit_clause.is_some()
        || query.fetch.is_some()
        || select.top.is_some()
        || select.distinct.is_some()
        || select.having.is_some()
        || select.qualify.is_some()
    {
        return None;
    }
    match &columns.time {
        None if matches!(&select.group_by, GroupByExpr::Expressions(groups, extra)
            if groups.is_empty() && extra.is_empty()) =>
        {
            let [row] = rows else {
                return None;
            };
            row.get(count)?.as_u64()
        }
        Some((index, time, expr)) => {
            let dims = count_histogram_dims(select, (*index, time, expr), &columns.dimensions)?;
            histogram_count(request, body, rows, coverage, time, &dims, count)
        }
        _ => None,
    }
}

fn is_sampled(request: &Value) -> bool {
    ["sampling_config", "sampling_ratio"]
        .iter()
        .any(|key| request.get(key).is_some_and(|value| !value.is_null()))
}

fn count_star(expr: &Expr) -> bool {
    let Expr::Function(function) = expr else {
        return false;
    };
    function.name.to_string().eq_ignore_ascii_case("count")
        && function.filter.is_none()
        && function.over.is_none()
        && matches!(&function.args, FunctionArguments::List(list)
            if list.duplicate_treatment.is_none()
                && list.clauses.is_empty()
                && matches!(list.args.as_slice(), [FunctionArg::Unnamed(FunctionArgExpr::Wildcard)]))
}

fn count_histogram_dims<'a>(
    select: &Select,
    time: (usize, &str, &Expr),
    dimensions: &'a [(usize, String, &Expr)],
) -> Option<Vec<&'a str>> {
    let Expr::Function(function) = time.2 else {
        return None;
    };
    let GroupByExpr::Expressions(groups, modifiers) = &select.group_by else {
        return None;
    };
    if !function.name.to_string().eq_ignore_ascii_case("histogram") || !modifiers.is_empty() {
        return None;
    }
    let mut time_grouped = false;
    let mut keys = Vec::new();
    for group in groups {
        if matches_projection(group, time) {
            time_grouped = true;
        } else {
            let (_, name, _) = dimensions
                .iter()
                .find(|(index, name, expr)| matches_projection(group, (*index, name, expr)))?;
            keys.push(name.as_str());
        }
    }
    time_grouped.then_some(keys)
}

fn matches_projection(group: &Expr, (index, name, expr): (usize, &str, &Expr)) -> bool {
    group == expr || group.to_string() == name || group.to_string() == (index + 1).to_string()
}

fn histogram_count(
    request: &Value,
    body: &Value,
    rows: &[Value],
    coverage: &CallCoverage,
    time: &str,
    keys: &[&str],
    count: &str,
) -> Option<u64> {
    let size = request
        .get("size")
        .and_then(Value::as_i64)
        .or_else(|| body.get("size").and_then(Value::as_i64))
        .unwrap_or_else(|| crate::get_config().limit.query_default_limit);
    let exhausted =
        size == crate::QUERY_WITH_NO_LIMIT || i64::try_from(rows.len()).is_ok_and(|len| len < size);
    if (coverage.has_more != Some(false) && !exhausted)
        || body
            .get("total")
            .and_then(Value::as_u64)
            .is_some_and(|total| total > rows.len() as u64)
    {
        return None;
    }
    let mut seen = HashSet::new();
    rows.iter().try_fold(0u64, |sum, row| {
        let ts = timestamp(row.get(time)?)?;
        let group = keys
            .iter()
            .map(|key| row.get(*key))
            .collect::<Option<Vec<_>>>()?;
        if !seen.insert((ts, group)) {
            return None;
        }
        sum.checked_add(row.get(count)?.as_u64()?)
    })
}

fn capture_promql(capture: &mut EvidenceCapture, body: &Value, window: TimeWindow) {
    let data = body.get("data").unwrap_or(body);
    let Some(series) = data.get("result").and_then(Value::as_array) else {
        return;
    };
    if data.get("resultType").and_then(Value::as_str) == Some("scalar") {
        if let Some(point) = prom_point(series, window) {
            capture.add(None, point);
        }
        return;
    }
    for row in series {
        let label = row
            .get("metric")
            .and_then(Value::as_object)
            .filter(|labels| !labels.is_empty())
            .and_then(|labels| serde_json::to_string(labels).ok());
        let range = row
            .get("values")
            .and_then(Value::as_array)
            .into_iter()
            .flatten();
        for pair in range.chain(row.get("value")) {
            if let Some(point) = pair.as_array().and_then(|pair| prom_point(pair, window)) {
                capture.add(label.clone(), point);
            }
        }
    }
}

fn prom_point(pair: &[Value], window: TimeWindow) -> Option<CapturePoint> {
    let ts = prometheus_time_us(pair.first())?;
    let value = number(pair.get(1)?)?;
    includes(window, ts).then_some(CapturePoint {
        ts,
        value: Num(value),
    })
}

fn includes(window: TimeWindow, ts: i64) -> bool {
    (window.start..=window.end).contains(&ts)
}
