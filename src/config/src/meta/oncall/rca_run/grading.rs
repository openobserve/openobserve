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

use std::ops::ControlFlow;

use promql_parser::{
    label::MatchOp,
    parser::{self, Expr as PromExpr},
    util::{ExprVisitor, walk_expr},
};
use sqlparser::{
    ast::{BinaryOperator, Expr, Value as SqlValue, visit_expressions},
    dialect::PostgreSqlDialect,
    parser::Parser,
};

use super::{
    ClaimScope, EvidenceItem, Hypothesis, Polarity, Strength, TimeWindow,
    eligibility::SERVICE_GRAPH_REQUESTS,
};
use crate::{
    meta::{
        oncall::confidence::{COMPARE_SERVICE_VERSIONS, SignalClass, ToolCallRecord},
        sql::single_stream,
    },
    utils::sql::quote_identifier,
};

/// Labels that carry a metric's service identity.
const SERVICE_LABELS: [&str; 2] = ["service", "service_name"];
/// PromQL that yields a series when its selector matched nothing.
const PROMQL_FILLERS: [&str; 5] = ["absent", "absent_over_time", "or", "unless", "vector"];
/// Wrappers that keep every series of a service-graph read.
const PROMQL_RATES: [&str; 3] = ["rate", "irate", "increase"];
const PROMQL_AGGREGATIONS: [&str; 2] = ["sum", "count"];
/// The shortest service-graph range that spans a normal scrape interval.
const MIN_GRAPH_RANGE_US: i64 = 60_000_000;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GradeTrust {
    pub super_cluster: bool,
    pub serving_region: Option<String>,
}

enum ServiceSelector {
    Covered,
    Unrelated,
    Unproven,
}

struct Selectors<'a> {
    metric: Option<&'a str>,
    service: Option<&'a str>,
    matched: bool,
    unrelated: bool,
}

impl ExprVisitor for Selectors<'_> {
    type Error = std::convert::Infallible;

    fn pre_visit(&mut self, expr: &PromExpr) -> Result<bool, Self::Error> {
        let selector = match expr {
            PromExpr::VectorSelector(v) => v,
            PromExpr::MatrixSelector(m) => &m.vs,
            _ => return Ok(true),
        };
        let pins = |labels: &[&str], value: &str| {
            selector.matchers.matchers.iter().any(|m| {
                m.op == MatchOp::Equal && labels.contains(&m.name.as_str()) && m.value == value
            })
        };
        let selected = selector.matchers.or_matchers.is_empty()
            && self.metric.is_none_or(|name| {
                selector.name.as_deref() == Some(name) || pins(&["__name__"], name)
            })
            && self.service.is_none_or(|name| pins(&SERVICE_LABELS, name));
        self.matched |= selected;
        self.unrelated |= !selected;
        Ok(true)
    }
}

pub(crate) fn cited_change(reference: &str, record: &ToolCallRecord) -> bool {
    if record.signal != SignalClass::Change {
        return false;
    }
    let native = record.tool == COMPARE_SERVICE_VERSIONS;
    match native_reference(reference.trim()) {
        Some(Ok((service, version))) => {
            native
                && record
                    .coverage
                    .as_ref()
                    .and_then(|c| c.comparison.as_ref())
                    .is_some_and(|c| c.names(service, version))
        }
        Some(Err(())) => false,
        None => !native && record.reads_change(reference),
    }
}

pub(crate) fn effective_strength(item: &EvidenceItem, record: &ToolCallRecord) -> Strength {
    let Some(coverage) = record.coverage.as_ref() else {
        return if record.tool == COMPARE_SERVICE_VERSIONS {
            Strength::Supporting
        } else {
            item.strength
        };
    };
    let lead = coverage.insufficient == Some(true)
        || (record.tool == COMPARE_SERVICE_VERSIONS
            && !coverage
                .comparison
                .as_ref()
                .is_some_and(|c| c.is_decisive()));
    if lead {
        Strength::Supporting
    } else {
        item.strength
    }
}

pub(crate) fn independent_classes(decisive: &[&ToolCallRecord]) -> usize {
    let is_native = |r: &&&ToolCallRecord| r.tool == COMPARE_SERVICE_VERSIONS;
    let native: Vec<&ToolCallRecord> = decisive.iter().filter(is_native).copied().collect();
    let read_diff = decisive
        .iter()
        .any(|r| r.signal == SignalClass::Change && !is_native(&r));
    let mut classes: Vec<SignalClass> = Vec::new();
    if native.is_empty() || read_diff {
        for r in decisive {
            if !classes.contains(&r.signal) {
                classes.push(r.signal);
            }
        }
        return classes.len();
    }
    let sources: Vec<Option<&str>> = native
        .iter()
        .filter_map(|r| r.coverage.as_ref()?.comparison.as_ref())
        .flat_map(|c| c.decisive_metrics().map(|m| m.source.as_deref()))
        .collect();
    let overlaps = |r: &ToolCallRecord| {
        sources.iter().any(|source| match source {
            None => true,
            Some(source) => r
                .target
                .streams
                .iter()
                .any(|s| *source == format!("{}/{s}", r.signal.as_str())),
        })
    };
    classes.push(SignalClass::Change);
    for r in decisive {
        let corroborates = match r.signal {
            SignalClass::Metrics | SignalClass::Infra => true,
            SignalClass::Logs => !overlaps(r),
            _ => false,
        };
        if corroborates && !classes.contains(&r.signal) {
            classes.push(r.signal);
        }
    }
    classes.len()
}

/// A claim scope rules out only where the cause could have begun: across its own onset inside
/// `window`, else across `symptom_at`, so a short read elsewhere in the incident proves nothing.
pub(crate) fn rules_out_at(
    h: &Hypothesis,
    records: &[Option<&ToolCallRecord>],
    trust: &GradeTrust,
    symptom_at: Option<i64>,
    window: Option<TimeWindow>,
) -> bool {
    let onset = h
        .onset_us
        .filter(|at| window.is_none_or(|w| w.contains(*at)))
        .or(symptom_at);
    let usable: Vec<(&EvidenceItem, &ToolCallRecord)> = h
        .evidence
        .iter()
        .zip(records)
        .filter_map(|(item, record)| {
            let record = (*record)?;
            let ok = matches!(item.polarity, Polarity::RulesOut | Polarity::Contradicts)
                && effective_strength(item, record) == Strength::Decisive
                && record.signal.counts()
                && record.coverage.as_ref().is_some_and(|c| c.is_complete())
                && !(trust.super_cluster && is_runtime_read(record));
            ok.then_some((item, record))
        })
        .collect();
    usable.iter().any(|(item, _)| {
        let Some(scope) = item
            .claim_scope
            .as_ref()
            .filter(|scope| spans_onset(scope, onset))
        else {
            return false;
        };
        let windows: Vec<TimeWindow> = usable
            .iter()
            .filter(|(other, record)| {
                other
                    .claim_scope
                    .as_ref()
                    .is_some_and(|s| s.selectors_eq(scope))
                    && scope_selects(scope, record, trust, false)
            })
            .filter_map(|(_, record)| {
                sql_window(record, record.coverage.as_ref()?.effective_window?)
            })
            .collect();
        covers(windows, scope.start_us, scope.end_us)
    })
}

/// A read pinned to the claim's service alone, and to its stream when the claim names one.
pub(crate) fn reads_claim_scope(
    scope: &ClaimScope,
    record: &ToolCallRecord,
    trust: &GradeTrust,
) -> bool {
    scope.service.as_deref().is_some_and(|s| !s.is_empty())
        && scope_selects(scope, record, trust, true)
}

/// The read's window cut by its own `_timestamp` bounds; `None` when a bound cannot be proven.
pub(crate) fn sql_window(record: &ToolCallRecord, window: TimeWindow) -> Option<TimeWindow> {
    let Some(sql) = record_sql(record) else {
        return Some(window);
    };
    let query = single_stream(&sql, None)?;
    match query.where_clause {
        Some(selection) => time_bounded(&parse_expr(&selection)?, window),
        // A WHERE the parser could not keep may hold a time bound.
        None if query.has_where => None,
        None => Some(window),
    }
}

pub(crate) fn is_runtime_read(record: &ToolCallRecord) -> bool {
    matches!(
        record.signal,
        SignalClass::Logs | SignalClass::Metrics | SignalClass::Traces
    )
}

/// Only a whole service-graph series, at most rated and summed, has an empty result that is the
/// whole metric's; any other operator, modifier or matcher can empty a populated graph.
pub(crate) fn promql_unfiltered(promql: &str) -> bool {
    let promql = promql.trim();
    let inner = aggregated(promql).unwrap_or(promql).trim();
    let selector = PROMQL_RATES
        .iter()
        .find_map(|f| {
            inner
                .strip_prefix(f)?
                .trim_start()
                .strip_prefix('(')?
                .strip_suffix(')')
        })
        .unwrap_or(inner);
    bare_graph_selector(selector)
}

fn native_reference(reference: &str) -> Option<Result<(&str, &str), ()>> {
    if !reference.contains('@') || reference.contains(char::is_whitespace) {
        return None;
    }
    Some(match reference.split_once('@') {
        Some((service, version))
            if !service.is_empty() && !version.is_empty() && !version.contains('@') =>
        {
            Ok((service, version))
        }
        _ => Err(()),
    })
}

/// `exact`: the read selects the service alone, so its rows are that service's.
fn scope_selects(
    scope: &ClaimScope,
    record: &ToolCallRecord,
    trust: &GradeTrust,
    exact: bool,
) -> bool {
    if (scope.service.is_none() && scope.stream.is_none()) || !region_served(scope, trust) {
        return false;
    }
    if let Some(promql) = record.target.promql.as_deref() {
        return promql_selects(
            promql,
            scope.stream.as_deref(),
            scope.service.as_deref(),
            exact,
        );
    }
    let stream = scope
        .stream
        .as_deref()
        .is_none_or(|s| record.target.streams.iter().any(|t| t == s));
    let service = scope
        .service
        .as_deref()
        .is_none_or(|service| service_selected(record, service, exact));
    stream && service
}

fn spans_onset(scope: &ClaimScope, onset: Option<i64>) -> bool {
    onset.is_some_and(|at| scope.start_us <= at && at <= scope.end_us)
}

fn region_served(scope: &ClaimScope, trust: &GradeTrust) -> bool {
    scope.region.as_deref().is_none_or(|r| {
        !trust.super_cluster && trust.serving_region.as_deref().is_none_or(|own| own == r)
    })
}

/// The body of `sum`/`count` with an optional `by`/`without` clause before or after it.
fn aggregated(promql: &str) -> Option<&str> {
    let rest = PROMQL_AGGREGATIONS
        .iter()
        .find_map(|op| promql.strip_prefix(op))?
        .trim_start();
    let (rest, grouped) = match grouping(rest) {
        Some(rest) => (rest, true),
        None => (rest, false),
    };
    let body = rest.strip_prefix('(')?;
    let mut depth = 1;
    let close = body.char_indices().find_map(|(at, c)| {
        match c {
            '(' => depth += 1,
            ')' => depth -= 1,
            _ => {}
        }
        (depth == 0).then_some(at)
    })?;
    let tail = body[close + 1..].trim();
    let tail_ok = tail.is_empty() || (!grouped && grouping(tail) == Some(""));
    tail_ok.then_some(&body[..close])
}

/// What follows a `by (...)` or `without (...)` clause of plain label names.
fn grouping(text: &str) -> Option<&str> {
    let rest = ["by", "without"]
        .iter()
        .find_map(|kw| text.strip_prefix(kw))?
        .trim_start()
        .strip_prefix('(')?;
    let (labels, after) = rest.split_once(')')?;
    labels
        .chars()
        .all(|c| is_promql_ident(c) || c == ',' || c.is_whitespace())
        .then_some(after.trim_start())
}

/// The request counter, optionally with `{}` and a `[range]` of at least a minute, and nothing
/// else; a shorter range can hold no scrape and read a populated graph as empty.
fn bare_graph_selector(text: &str) -> bool {
    let text = text.trim();
    let end = text
        .find(|c: char| !is_promql_ident(c))
        .unwrap_or(text.len());
    let (name, mut rest) = text.split_at(end);
    if name != SERVICE_GRAPH_REQUESTS {
        return false;
    }
    rest = rest.trim_start();
    if let Some(open) = rest.strip_prefix('{') {
        let Some(after) = open.trim_start().strip_prefix('}') else {
            return false;
        };
        rest = after.trim_start();
    }
    if let Some(open) = rest.strip_prefix('[') {
        let Some((range, after)) = open.split_once(']') else {
            return false;
        };
        if promql_range_us(range.trim()).is_none_or(|us| us < MIN_GRAPH_RANGE_US) {
            return false;
        }
        rest = after.trim_start();
    }
    rest.is_empty()
}

/// A PromQL duration such as `90s` or `1h30m`, in microseconds.
fn promql_range_us(text: &str) -> Option<i64> {
    let mut total: i64 = 0;
    let mut rest = text;
    while !rest.is_empty() {
        let digits = rest.find(|c: char| !c.is_ascii_digit())?;
        let n: i64 = rest[..digits].parse().ok()?;
        let tail = &rest[digits..];
        let unit = tail
            .find(|c: char| c.is_ascii_digit())
            .unwrap_or(tail.len());
        let unit_us: i64 = match &tail[..unit] {
            "ms" => 1_000,
            "s" => 1_000_000,
            "m" => 60_000_000,
            "h" => 3_600_000_000,
            "d" => 86_400_000_000,
            "w" => 604_800_000_000,
            "y" => 31_536_000_000_000,
            _ => return None,
        };
        total = total.checked_add(n.checked_mul(unit_us)?)?;
        rest = &tail[unit..];
    }
    (total > 0).then_some(total)
}

fn is_promql_ident(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == ':'
}

fn promql_selects(promql: &str, metric: Option<&str>, service: Option<&str>, exact: bool) -> bool {
    if promql
        .split(|c: char| !is_promql_ident(c))
        .any(|token| PROMQL_FILLERS.contains(&token))
    {
        return false;
    }
    let Ok(expr) = parser::parse(promql) else {
        return false;
    };
    let mut selectors = Selectors {
        metric,
        service,
        matched: false,
        unrelated: false,
    };
    walk_expr(&mut selectors, &expr).is_ok()
        && selectors.matched
        && (!exact || !selectors.unrelated)
}

fn service_selected(record: &ToolCallRecord, service: &str, exact: bool) -> bool {
    if service.is_empty() {
        return false;
    }
    if record.tool == COMPARE_SERVICE_VERSIONS {
        return record
            .coverage
            .as_ref()
            .and_then(|coverage| coverage.comparison.as_ref())
            .is_some_and(|comparison| comparison.service == service);
    }
    let Some(selection) = record_sql(record)
        .and_then(|sql| single_stream(&sql, None))
        .and_then(|query| query.where_clause)
    else {
        return false;
    };
    parse_expr(&selection).is_some_and(|expr| {
        matches!(
            service_selector(&expr, service, exact),
            ServiceSelector::Covered
        )
    })
}

fn record_sql(record: &ToolCallRecord) -> Option<String> {
    if let Some(sql) = &record.target.sql {
        Some(sql.clone())
    } else if let Some(filter) = &record.target.filter
        && let Some(stream) = record.target.streams.first()
    {
        Some(format!(
            "SELECT * FROM {} WHERE {filter}",
            quote_identifier(stream)
        ))
    } else {
        None
    }
}

fn parse_expr(sql: &str) -> Option<Expr> {
    Parser::new(&PostgreSqlDialect {})
        .try_with_sql(sql)
        .ok()?
        .parse_expr()
        .ok()
}

fn time_bounded(expr: &Expr, window: TimeWindow) -> Option<TimeWindow> {
    match expr {
        Expr::Nested(inner) => time_bounded(inner, window),
        Expr::BinaryOp {
            left,
            op: BinaryOperator::And,
            right,
        } => time_bounded(right, time_bounded(left, window)?),
        Expr::BinaryOp { left, op, right } if column_name(left) == Some("_timestamp") => {
            let Expr::Value(value) = right.as_ref() else {
                return None;
            };
            let SqlValue::Number(bound, _) = &value.value else {
                return None;
            };
            let bound: i64 = bound.parse().ok()?;
            let TimeWindow { mut start, mut end } = window;
            match op {
                BinaryOperator::GtEq => start = start.max(bound),
                BinaryOperator::Gt => start = start.max(bound.saturating_add(1)),
                BinaryOperator::LtEq => end = end.min(bound),
                BinaryOperator::Lt => end = end.min(bound.saturating_sub(1)),
                _ => return None,
            }
            (start <= end).then_some(TimeWindow { start, end })
        }
        _ => visit_expressions(expr, |part| {
            if column_name(part) == Some("_timestamp") {
                ControlFlow::Break(())
            } else {
                ControlFlow::Continue(())
            }
        })
        .is_continue()
        .then_some(window),
    }
}

/// `exact` rejects an IN list naming other services too, whose rows may all be theirs.
fn service_selector(expr: &Expr, service: &str, exact: bool) -> ServiceSelector {
    match expr {
        Expr::Nested(inner) => service_selector(inner, service, exact),
        Expr::BinaryOp {
            left,
            op: BinaryOperator::And,
            right,
        } => {
            match (
                service_selector(left, service, exact),
                service_selector(right, service, exact),
            ) {
                (ServiceSelector::Unproven, _) | (_, ServiceSelector::Unproven) => {
                    ServiceSelector::Unproven
                }
                (ServiceSelector::Covered, ServiceSelector::Covered)
                | (ServiceSelector::Covered, ServiceSelector::Unrelated)
                | (ServiceSelector::Unrelated, ServiceSelector::Covered) => {
                    ServiceSelector::Covered
                }
                (ServiceSelector::Unrelated, ServiceSelector::Unrelated) => {
                    ServiceSelector::Unrelated
                }
            }
        }
        Expr::BinaryOp {
            left,
            op: BinaryOperator::Or,
            right,
        } => {
            match (
                service_selector(left, service, exact),
                service_selector(right, service, exact),
            ) {
                (ServiceSelector::Covered, ServiceSelector::Covered) => ServiceSelector::Covered,
                (ServiceSelector::Unrelated, ServiceSelector::Unrelated) => {
                    ServiceSelector::Unrelated
                }
                (ServiceSelector::Unproven, _)
                | (_, ServiceSelector::Unproven)
                | (ServiceSelector::Covered, ServiceSelector::Unrelated)
                | (ServiceSelector::Unrelated, ServiceSelector::Covered) => {
                    ServiceSelector::Unproven
                }
            }
        }
        Expr::BinaryOp {
            left,
            op: BinaryOperator::Eq,
            right,
        } if (service_column(left) && sql_string(right) == Some(service))
            || (service_column(right) && sql_string(left) == Some(service)) =>
        {
            ServiceSelector::Covered
        }
        Expr::InList {
            expr,
            list,
            negated: false,
        } if service_column(expr)
            && (!exact || list.len() == 1)
            && list.iter().all(|value| sql_string(value).is_some())
            && list.iter().any(|value| sql_string(value) == Some(service)) =>
        {
            ServiceSelector::Covered
        }
        _ => {
            if visit_expressions(expr, |part| {
                if service_column(part) {
                    ControlFlow::Break(())
                } else {
                    ControlFlow::Continue(())
                }
            })
            .is_break()
            {
                ServiceSelector::Unproven
            } else {
                ServiceSelector::Unrelated
            }
        }
    }
}

fn service_column(expr: &Expr) -> bool {
    column_name(expr)
        .is_some_and(|name| matches!(name, "service" | "service_name" | "service.name"))
}

fn column_name(expr: &Expr) -> Option<&str> {
    match expr {
        Expr::Identifier(id) => Some(id.value.as_str()),
        Expr::CompoundIdentifier(ids) => ids.last().map(|id| id.value.as_str()),
        _ => None,
    }
}

fn sql_string(expr: &Expr) -> Option<&str> {
    match expr {
        Expr::Value(value) => match &value.value {
            SqlValue::SingleQuotedString(value) | SqlValue::DoubleQuotedString(value) => {
                Some(value)
            }
            _ => None,
        },
        _ => None,
    }
}

fn covers(mut windows: Vec<TimeWindow>, start: i64, end: i64) -> bool {
    if start > end {
        return false;
    }
    windows.sort_by_key(|w| w.start);
    let mut reached = start;
    for w in windows {
        if w.end < reached {
            continue;
        }
        if w.start > reached {
            return false;
        }
        if w.end >= end {
            return true;
        }
        reached = w.end.saturating_add(1);
    }
    false
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;
    use crate::meta::oncall::{
        confidence::call_ref,
        rca_run::{
            LedgerCall, call_coverage,
            fixtures::{SQL, hyp, hypothesis, ledger_of, prom, rec},
        },
    };

    const PROM_TOOL: &str = "PrometheusRangeQuery";

    /// A PromQL read whose stored result carries `meta`, covering 0..=100 s.
    fn read(meta: Value) -> ToolCallRecord {
        let input = json!({"query": "up"});
        let body = json!({"data": {"result": []}, "_o2_meta": meta,
            "_o2_request_bounds": {"effective_window": {"start_us": 0, "end_us": 100_000_000}}});
        let mut record = prom("c1", "up", 1);
        record.coverage = Some(call_coverage(PROM_TOOL, &input, &body, &record.target));
        record
    }

    /// The window the analysis searched.
    const INCIDENT: TimeWindow = TimeWindow {
        start: 0,
        end: 100_000_000,
    };
    /// The symptom's onset inside [INCIDENT].
    const SYMPTOM_AT: i64 = 50_000_000;

    /// h2 ruled out by item e1 citing c1 over `scope`.
    fn ruled_out_by(scope: Value, onset: Option<i64>) -> LedgerCall {
        let mut call = hyp(
            1,
            "h2",
            "ruled_out",
            vec![json!({"id": "e1", "tool": PROM_TOOL, "ref": call_ref("c1"),
                "polarity": "rules_out", "strength": "decisive", "observation": "flat",
                "claim_scope": scope})],
        );
        if let Some(onset) = onset {
            call.input["onset"] = json!(onset);
        }
        call
    }

    fn rules_out_with(
        record: &ToolCallRecord,
        scope: Value,
        onset: Option<i64>,
        symptom_at: Option<i64>,
    ) -> bool {
        let ledger = ledger_of(&[ruled_out_by(scope, onset)]).unwrap();
        rules_out_at(
            hypothesis(&ledger, "h2"),
            &[Some(record)],
            &GradeTrust::default(),
            symptom_at,
            None,
        )
    }

    fn rules_out_on(record: &ToolCallRecord) -> bool {
        let scope = json!({"stream": "up", "start_us": 10_000_000, "end_us": 90_000_000});
        rules_out_with(record, scope, None, Some(SYMPTOM_AT))
    }

    /// A SQL read the server marked complete over `0..=100 s`.
    fn sql_read(sql: &str) -> ToolCallRecord {
        let input = json!({"type": "logs", "request_body": {"query": {"sql": sql,
            "start_time": 0, "end_time": 100_000_000}}});
        let mut record = rec("c1", SQL, sql, input.clone(), 1, true);
        let body = json!({"hits": [], "is_partial": false, "_o2_meta": {}});
        record.coverage = Some(call_coverage(SQL, &input, &body, &record.target));
        record
    }

    #[test]
    fn only_a_result_that_shows_absence_can_rule_out() {
        assert!(rules_out_on(&read(json!({"is_partial": false}))));
        for meta in [
            json!({"is_partial": false, "downsample": {"function": "max", "effective_step": "60s"}}),
            json!({"is_partial": false, "downsample": {"function": "avg", "effective_step": "60s"}}),
            json!({"is_partial": false, "downsample": {"function": "sample", "lossy": true}}),
            json!({"is_partial": false, "series_omitted": ["pod=a"]}),
            json!({"is_partial": false, "rows_cut": true}),
            json!({"is_partial": true}),
        ] {
            assert!(!rules_out_on(&read(meta.clone())), "{meta}");
        }
    }

    #[test]
    fn a_rule_out_counts_only_over_a_selected_scope_at_the_incident() {
        let record = sql_read("SELECT count(*) AS n FROM app WHERE service_name = 'checkout'");
        let scope =
            |start: i64, end: i64| json!({"service": "checkout", "start_us": start, "end_us": end});
        assert!(rules_out_with(
            &record,
            scope(10_000_000, 90_000_000),
            None,
            Some(SYMPTOM_AT)
        ));
        assert!(
            !rules_out_with(&record, scope(10_000_000, 90_000_000), None, None),
            "no onset and no symptom onset to tie it to"
        );
        assert!(
            !rules_out_with(
                &record,
                scope(10_000_000, 90_000_000),
                None,
                Some(95_000_000)
            ),
            "the claim misses the symptom onset"
        );
        assert!(
            !rules_out_with(
                &record,
                scope(60_000_000, 61_000_000),
                None,
                Some(SYMPTOM_AT)
            ),
            "a minute elsewhere in the incident"
        );
        assert!(rules_out_with(
            &record,
            scope(40_000_000, 50_000_000),
            Some(45_000_000),
            None
        ));
        assert!(
            !rules_out_with(
                &record,
                scope(60_000_000, 61_000_000),
                Some(45_000_000),
                Some(SYMPTOM_AT)
            ),
            "a minute after the onset"
        );
        let unselected = json!({"start_us": 10_000_000, "end_us": 90_000_000});
        assert!(
            !rules_out_with(&record, unselected, None, Some(SYMPTOM_AT)),
            "a scope with neither service nor stream"
        );
    }

    #[test]
    fn an_unreadable_where_clause_bounds_no_window() {
        let subquery = "SELECT count(*) AS n FROM app WHERE _timestamp >= 90000000 \
                        AND host IN (SELECT host FROM hosts)";
        let record = sql_read(subquery);
        assert_eq!(sql_window(&record, INCIDENT), None);
        let scope = json!({"stream": "app", "start_us": 0, "end_us": 100_000_000});
        assert!(!rules_out_with(
            &record,
            scope.clone(),
            None,
            Some(SYMPTOM_AT)
        ));
        let plain = sql_read("SELECT count(*) AS n FROM app WHERE host = 'a'");
        assert_eq!(sql_window(&plain, INCIDENT), Some(INCIDENT));
        assert!(rules_out_with(&plain, scope, None, Some(SYMPTOM_AT)));
    }

    /// What the grader rules out when rival h2, with no onset of its own, is read over `scope`.
    fn graded_rule_out(scope: Value, context: Value, impact: Option<TimeWindow>) -> Vec<String> {
        graded_rule_out_with_onset(scope, context, impact, None)
    }

    fn graded_rule_out_with_onset(
        scope: Value,
        context: Value,
        impact: Option<TimeWindow>,
        onset: Option<i64>,
    ) -> Vec<String> {
        use std::collections::BTreeMap;

        use crate::meta::oncall::{
            agent::Confidence,
            confidence::grade_confidence_checked,
            rca_run::{CheckContext, Impact, eligibility::evaluate, fixtures::submitted},
        };

        let item = json!({"id": "e1", "tool": SQL, "ref": call_ref("c1"),
            "polarity": "rules_out", "strength": "decisive", "observation": "no errors",
            "claim_scope": scope});
        let mut call = hyp(1, "h2", "ruled_out", vec![item]);
        if let Some(onset) = onset {
            call.input["onset"] = json!(onset);
        }
        let ledger = ledger_of(&[call]).unwrap();
        let log = [sql_read(
            "SELECT count(*) AS n FROM app WHERE service_name = 'checkout'",
        )];
        let mut verdict = submitted("pool exhausted", Confidence::High);
        verdict.impact = impact.map(|window| Impact {
            summary: "errors".into(),
            peak: None,
            window: Some(window),
        });
        let trust = GradeTrust::default();
        let context = CheckContext::from_context_used(Some(&context));
        let eligibility = evaluate(&ledger, &log, &context, &trust);
        grade_confidence_checked(
            &verdict,
            Some(&ledger),
            &[],
            &log,
            &BTreeMap::new(),
            &trust,
            &eligibility,
        )
        .ruled_out
    }

    #[test]
    fn a_rival_is_ruled_out_across_the_first_alert_of_the_server_window() {
        let server = json!({"window_start_us": 0, "first_alert_at_us": 60_000_000_i64,
            "impact_start_at": 60_000_000_i64});
        let scope =
            |start: i64, end: i64| json!({"service": "checkout", "start_us": start, "end_us": end});
        assert_eq!(
            graded_rule_out(scope(10_000_000, 90_000_000), server.clone(), None),
            ["h2 statement"],
            "no impact window in the submit"
        );
        assert!(
            graded_rule_out(scope(20_000_000, 30_000_000), server, Some(INCIDENT)).is_empty(),
            "a short read elsewhere in the incident"
        );
    }

    #[test]
    fn only_a_whole_rated_and_summed_graph_read_is_unfiltered() {
        let metric = "traces_service_graph_request_total";
        for whole in [
            "sum by (client, server) (rate(traces_service_graph_request_total[5m]))".to_string(),
            metric.to_string(),
            format!("{metric}{{}}[5m]"),
            format!("irate({metric}[1m])"),
            format!("count(increase({metric}[60000ms])) without (pod)"),
            format!("sum without (pod) ({metric})"),
        ] {
            assert!(promql_unfiltered(&whole), "{whole}");
        }
        for narrowed in [
            format!("{metric} > 1e9"),
            format!("sum(rate({metric}[5m])) > 0"),
            format!("topk(0, {metric})"),
            format!("bottomk(0, rate({metric}[5m]))"),
            format!("sum(rate({metric}[5m] offset 1h))"),
            format!("rate({metric}[5m] @ 100)"),
            format!("{metric} @ 100"),
            format!("sum(rate({metric}[5m])) * 0"),
            format!("{metric} and on() up"),
            format!("{metric} or vector(0)"),
            format!("sum({metric}) unless sum({metric})"),
            format!("sum(rate({metric}{{server=\"app\"}}[5m]))"),
            format!("abs({metric})"),
            format!("sum(rate({metric}[5m:1m]))"),
            format!("sum by (client) (rate({metric}[5m])) by (server)"),
            "sum(rate(up[5m]))".to_string(),
        ] {
            assert!(!promql_unfiltered(&narrowed), "{narrowed}");
        }
    }

    #[test]
    fn a_whole_graph_read_is_the_request_counter_over_at_least_a_minute() {
        for whole in [
            "sum(rate(traces_service_graph_request_total[1m]))",
            "sum(increase(traces_service_graph_request_total[1h30m]))",
        ] {
            assert!(promql_unfiltered(whole), "{whole}");
        }
        for narrowed in [
            "sum(rate(traces_service_graph_request_failed_total[5m]))",
            "sum(rate(traces_service_graph_request_server_seconds_count[5m]))",
            "traces_service_graph_unpaired_spans_total",
            "rate(traces_service_graph_request_total[1s])",
            "rate(traces_service_graph_request_total[59s])",
            "rate(traces_service_graph_request_total[5x])",
            "rate(traces_service_graph_request_total[300])",
        ] {
            assert!(!promql_unfiltered(narrowed), "{narrowed}");
        }
    }

    #[test]
    fn a_rival_onset_outside_the_server_window_is_not_a_rule_out_point() {
        let server = json!({"window_start_us": 40_000_000_i64, "window_end_us": 100_000_000_i64,
            "first_alert_at_us": 60_000_000_i64});
        let scope =
            |start: i64, end: i64| json!({"service": "checkout", "start_us": start, "end_us": end});
        assert!(
            graded_rule_out_with_onset(
                scope(10_000_000, 30_000_000),
                server.clone(),
                None,
                Some(20_000_000)
            )
            .is_empty(),
            "an onset declared before the window"
        );
        assert_eq!(
            graded_rule_out_with_onset(
                scope(45_000_000, 55_000_000),
                server,
                None,
                Some(50_000_000)
            ),
            ["h2 statement"],
            "an onset inside the window"
        );
    }

    #[test]
    fn a_run_without_a_server_window_rules_out_across_the_impact_start() {
        let impact = TimeWindow {
            start: 40_000_000,
            end: 100_000_000,
        };
        let scope =
            |start: i64, end: i64| json!({"service": "checkout", "start_us": start, "end_us": end});
        assert_eq!(
            graded_rule_out(scope(30_000_000, 50_000_000), json!({}), Some(impact)),
            ["h2 statement"]
        );
        assert!(graded_rule_out(scope(60_000_000, 70_000_000), json!({}), Some(impact)).is_empty());
        assert!(graded_rule_out(scope(30_000_000, 50_000_000), json!({}), None).is_empty());
    }

    #[test]
    fn presence_needs_the_service_alone_while_a_rule_out_takes_a_superset() {
        let scope: ClaimScope = serde_json::from_value(
            json!({"service": "checkout", "start_us": 0, "end_us": 100_000_000}),
        )
        .unwrap();
        let trust = GradeTrust::default();
        let read = |selector: &str| {
            sql_read(&format!(
                "SELECT service_name, count(*) AS n FROM app WHERE {selector} GROUP BY service_name"
            ))
        };
        for (selector, presence, rule_out) in [
            ("service_name = 'checkout'", true, true),
            ("service_name IN ('checkout')", true, true),
            ("service_name IN ('checkout', 'payments')", false, true),
            ("service_name NOT IN ('payments')", false, false),
            (
                "service_name = 'checkout' OR service_name = 'payments'",
                false,
                false,
            ),
        ] {
            let record = read(selector);
            assert_eq!(
                reads_claim_scope(&scope, &record, &trust),
                presence,
                "{selector}"
            );
            assert_eq!(
                scope_selects(&scope, &record, &trust, false),
                rule_out,
                "{selector}"
            );
        }
    }

    #[test]
    fn metric_and_service_must_share_a_selector() {
        let query = r#"sum(errors_total{service="db"}) + sum(requests_total{service="api"})"#;
        assert!(!promql_selects(
            query,
            Some("errors_total"),
            Some("api"),
            false
        ));
        assert!(promql_selects(
            query,
            Some("errors_total"),
            Some("db"),
            false
        ));
        assert!(!promql_selects(
            query,
            Some("errors_total"),
            Some("db"),
            true
        ));
        assert!(promql_selects(
            r#"rate(errors_total{service="api"}[5m])"#,
            Some("errors_total"),
            Some("api"),
            true
        ));
    }

    #[test]
    fn promql_pins_the_service_label_and_never_a_filler() {
        for (query, pinned) in [
            ("up{service=\"checkout\"}", true),
            (
                "rate(http_requests_total{ service_name = 'checkout' }[5m])",
                true,
            ),
            ("up{client=\"checkout\"}", false),
            ("up{peer_service=\"checkout\"}", false),
            ("up{service!=\"checkout\"}", false),
            ("absent(up{service=\"checkout\"})", false),
            ("absent_over_time(up{service=\"checkout\"}[5m])", false),
            ("up{service=\"checkout\"} or vector(1)", false),
            (
                "up{service=\"checkout\"} unless up{service=\"other\"}",
                false,
            ),
        ] {
            assert_eq!(
                promql_selects(query, None, Some("checkout"), false),
                pinned,
                "{query}"
            );
        }
    }
}
