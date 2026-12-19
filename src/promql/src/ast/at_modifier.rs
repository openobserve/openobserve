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

use std::time::{Duration, SystemTime, UNIX_EPOCH};

use datafusion::error::{DataFusionError, Result};
use promql_parser::parser::{AtModifier, Expr, NumberLiteral, Offset};

use super::timestamp_selector::timestamp_selector;
use crate::{adjust_start_end, utils::offset_micros};

/// Functions whose value follows the evaluation timestamp, so a pinned argument does not pin them.
const TIME_DEPENDENT_FUNCS: [&str; 11] = [
    "day_of_month",
    "day_of_week",
    "day_of_year",
    "days_in_month",
    "hour",
    "minute",
    "month",
    "predict_linear",
    "time",
    "timestamp",
    "year",
];

/// Functions that read the query's window, which a worker never sees.
const WINDOW_FUNCS: [&str; 4] = ["start", "end", "range", "step"];

/// Whether an expression evaluates to the same value on every step.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Pin {
    /// Reads no series, so it follows whatever it is combined with.
    Neutral,
    /// Every selector is pinned; the latest of their instants, in microseconds.
    At(i64),
    Varies,
}

impl Pin {
    fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Pin::Neutral, pin) | (pin, Pin::Neutral) => pin,
            (Pin::At(a), Pin::At(b)) => Pin::At(a.max(b)),
            _ => Pin::Varies,
        }
    }
}

/// Pins `@ start()` / `@ end()` to the whole query's bounds, which a worker never sees.
pub fn resolve_at_modifiers(expr: &mut Expr, start: i64, end: i64) -> bool {
    let mut changed = false;
    for_each_at(expr, true, &mut |at, _| {
        let micros = match at {
            Some(AtModifier::Start) => start,
            Some(AtModifier::End) => end,
            _ => return,
        };
        *at = Some(AtModifier::At(system_time(to_millis(micros))));
        changed = true;
    });
    changed
}

/// The query text with `@` and `start()`-like calls resolved, `None` when it has neither.
pub fn resolve_query(
    query: &str,
    start: i64,
    end: i64,
    step: i64,
) -> Result<Option<String>, String> {
    resolve_query_on(query, start, end, step, false)
}

/// [`resolve_query`] on the grid the search evaluates: the requested one when `exact_grid`.
pub fn resolve_query_on(
    query: &str,
    start: i64,
    end: i64,
    step: i64,
    exact_grid: bool,
) -> Result<Option<String>, String> {
    if !query.contains('@') && !calls_window_func(query) {
        return Ok(None);
    }
    let mut expr = crate::parse(query)?;
    // the evaluated grid is the adjusted one, so `end()` is its last step
    let (start, end) = match step {
        0 => (start, end),
        _ if exact_grid => (start, end),
        step => adjust_start_end(start, end, step),
    };
    let pinned = resolve_at_modifiers(&mut expr, start, end);
    let replaced = resolve_window_funcs(&mut expr, start, end, step);
    Ok((pinned || replaced).then(|| expr.to_string()))
}

/// The latest instant (µs) a pinned selector reads, its `@` less its offset, as the engine
/// resolves it; `None` without a pin. `@ start()` / `@ end()` must be resolved first.
pub fn latest_pinned_read(query: &str) -> Result<Option<i64>, String> {
    if !query.contains('@') {
        return Ok(None);
    }
    let expr = crate::parse(query)?;
    Ok(latest_read(&expr, None))
}

/// The pinned instant in microseconds, `None` while it is still `start()` / `end()`.
pub(crate) fn at_micros(at: &AtModifier) -> Option<i64> {
    let AtModifier::At(time) = at else {
        return None;
    };
    let micros = match time.duration_since(UNIX_EPOCH) {
        Ok(since) => since.as_micros() as i64,
        Err(before) => -(before.duration().as_micros() as i64),
    };
    Some(to_millis(micros))
}

/// Whether any `@` is left in the expression; without one nothing can be pinned.
pub(crate) fn uses_at(expr: &Expr) -> bool {
    // the parser's `walk_expr` skips an aggregation's parameter, which can carry an `@` too
    match expr {
        Expr::VectorSelector(vs) => vs.at.is_some(),
        Expr::MatrixSelector(ms) => ms.vs.at.is_some(),
        Expr::Subquery(sq) => sq.at.is_some() || uses_at(&sq.expr),
        Expr::Unary(unary) => uses_at(&unary.expr),
        Expr::Paren(paren) => uses_at(&paren.expr),
        Expr::Binary(binary) => uses_at(&binary.lhs) || uses_at(&binary.rhs),
        Expr::Aggregate(agg) => uses_at(&agg.expr) || agg.param.as_deref().is_some_and(uses_at),
        Expr::Call(call) => call.args.args.iter().any(|arg| uses_at(arg)),
        Expr::NumberLiteral(_) | Expr::StringLiteral(_) | Expr::Extension(_) => false,
    }
}

pub(crate) fn pin(expr: &Expr) -> Result<Pin> {
    Ok(match expr {
        Expr::VectorSelector(vs) => selector_pin(&vs.at)?,
        Expr::MatrixSelector(ms) => selector_pin(&ms.vs.at)?,
        Expr::Subquery(sq) if sq.at.is_some() => selector_pin(&sq.at)?,
        // a subquery evaluates its inner expression on its own steps
        Expr::Subquery(_) | Expr::Extension(_) => Pin::Varies,
        Expr::NumberLiteral(_) | Expr::StringLiteral(_) => Pin::Neutral,
        Expr::Unary(unary) => pin(&unary.expr)?,
        Expr::Paren(paren) => pin(&paren.expr)?,
        Expr::Binary(binary) => pin(&binary.lhs)?.merge(pin(&binary.rhs)?),
        Expr::Aggregate(agg) => {
            let param = agg.param.as_deref().map_or(Ok(Pin::Neutral), pin)?;
            pin(&agg.expr)?.merge(param)
        }
        Expr::Call(call) => {
            if let Some(selector) = timestamp_selector(&call.func, &call.args) {
                return selector_pin(&selector.at);
            }
            if TIME_DEPENDENT_FUNCS.contains(&call.func.name) {
                return Ok(Pin::Varies);
            }
            let mut merged = Pin::Neutral;
            for arg in &call.args.args {
                merged = merged.merge(pin(arg)?);
            }
            merged
        }
    })
}

/// Turns every resolved `@` into the offset that reads the same samples from `reference`.
pub(crate) fn rebase_at(expr: &mut Expr, reference: i64) {
    // a subquery's body runs on the subquery's own steps, where its `@` stay absolute
    for_each_at(expr, false, &mut |at, offset| {
        let Some(pinned) = at.take().as_ref().and_then(at_micros) else {
            return;
        };
        let behind = reference - pinned + offset_micros(offset);
        *offset = match behind {
            0 => None,
            1.. => Some(Offset::Pos(Duration::from_micros(behind.unsigned_abs()))),
            _ => Some(Offset::Neg(Duration::from_micros(behind.unsigned_abs()))),
        };
    });
}

/// Replaces `start()`, `end()`, `range()` and `step()` with the window they read, in seconds.
/// A window function name followed by `(`; PromQL allows space before the paren.
fn calls_window_func(query: &str) -> bool {
    WINDOW_FUNCS.iter().any(|name| {
        query
            .match_indices(name)
            .any(|(at, _)| query[at + name.len()..].trim_start().starts_with('('))
    })
}

fn resolve_window_funcs(expr: &mut Expr, start: i64, end: i64, step: i64) -> bool {
    let (start, end) = (to_millis(start), to_millis(end));
    // an instant query has no step, whatever the request carries
    let step = if start == end { 0 } else { to_millis(step) };
    let seconds = |micros: i64| micros as f64 / 1e6;
    replace_window_calls(expr, &|name| match name {
        "start" => Some(seconds(start)),
        "end" => Some(seconds(end)),
        "range" => Some(seconds(end - start)),
        "step" => Some(seconds(step)),
        _ => None,
    })
}

fn replace_window_calls(expr: &mut Expr, value_of: &impl Fn(&str) -> Option<f64>) -> bool {
    if let Expr::Call(call) = expr
        && call.args.is_empty()
        && let Some(value) = value_of(call.func.name)
    {
        *expr = Expr::NumberLiteral(NumberLiteral::new(value));
        return true;
    }
    match expr {
        Expr::Subquery(sq) => replace_window_calls(&mut sq.expr, value_of),
        Expr::Unary(unary) => replace_window_calls(&mut unary.expr, value_of),
        Expr::Paren(paren) => replace_window_calls(&mut paren.expr, value_of),
        Expr::Binary(binary) => {
            let lhs = replace_window_calls(&mut binary.lhs, value_of);
            replace_window_calls(&mut binary.rhs, value_of) || lhs
        }
        Expr::Aggregate(agg) => {
            let param = agg
                .param
                .as_deref_mut()
                .is_some_and(|param| replace_window_calls(param, value_of));
            replace_window_calls(&mut agg.expr, value_of) || param
        }
        Expr::Call(call) => {
            let mut changed = false;
            for arg in &mut call.args.args {
                changed |= replace_window_calls(arg, value_of);
            }
            changed
        }
        Expr::VectorSelector(_)
        | Expr::MatrixSelector(_)
        | Expr::NumberLiteral(_)
        | Expr::StringLiteral(_)
        | Expr::Extension(_) => false,
    }
}

fn selector_pin(at: &Option<AtModifier>) -> Result<Pin> {
    match at {
        None => Ok(Pin::Varies),
        Some(at) => at_micros(at).map(Pin::At).ok_or_else(|| {
            DataFusionError::Plan(
                "@ start() / @ end() must be resolved before evaluation".to_string(),
            )
        }),
    }
}

fn for_each_at(
    expr: &mut Expr,
    into_subqueries: bool,
    f: &mut impl FnMut(&mut Option<AtModifier>, &mut Option<Offset>),
) {
    match expr {
        Expr::VectorSelector(vs) => f(&mut vs.at, &mut vs.offset),
        Expr::MatrixSelector(ms) => f(&mut ms.vs.at, &mut ms.vs.offset),
        Expr::Subquery(sq) => {
            f(&mut sq.at, &mut sq.offset);
            if into_subqueries {
                for_each_at(&mut sq.expr, into_subqueries, f);
            }
        }
        Expr::Unary(unary) => for_each_at(&mut unary.expr, into_subqueries, f),
        Expr::Paren(paren) => for_each_at(&mut paren.expr, into_subqueries, f),
        Expr::Binary(binary) => {
            for_each_at(&mut binary.lhs, into_subqueries, f);
            for_each_at(&mut binary.rhs, into_subqueries, f);
        }
        Expr::Aggregate(agg) => {
            for_each_at(&mut agg.expr, into_subqueries, f);
            if let Some(param) = agg.param.as_deref_mut() {
                for_each_at(param, into_subqueries, f);
            }
        }
        Expr::Call(call) => {
            for arg in &mut call.args.args {
                for_each_at(arg, into_subqueries, f);
            }
        }
        Expr::NumberLiteral(_) | Expr::StringLiteral(_) | Expr::Extension(_) => {}
    }
}

/// The latest read (µs) under `pin`, the last instant an enclosing pinned subquery evaluates;
/// a selector inside it reads that instant less its own offset, which may be negative.
fn latest_read(expr: &Expr, pin: Option<i64>) -> Option<i64> {
    let read = |at: &Option<AtModifier>, offset: &Option<Offset>| {
        let at = at.as_ref().and_then(at_micros).or(pin)?;
        Some(at - offset_micros(offset))
    };
    match expr {
        Expr::VectorSelector(vs) => read(&vs.at, &vs.offset),
        Expr::MatrixSelector(ms) => read(&ms.vs.at, &ms.vs.offset),
        Expr::Subquery(sq) => {
            let last = read(&sq.at, &sq.offset);
            last.max(latest_read(&sq.expr, last))
        }
        Expr::Unary(unary) => latest_read(&unary.expr, pin),
        Expr::Paren(paren) => latest_read(&paren.expr, pin),
        Expr::Binary(binary) => latest_read(&binary.lhs, pin).max(latest_read(&binary.rhs, pin)),
        Expr::Aggregate(agg) => {
            let param = agg.param.as_deref().and_then(|p| latest_read(p, pin));
            latest_read(&agg.expr, pin).max(param)
        }
        Expr::Call(call) => call
            .args
            .args
            .iter()
            .filter_map(|arg| latest_read(arg, pin))
            .max(),
        Expr::NumberLiteral(_) | Expr::StringLiteral(_) | Expr::Extension(_) => None,
    }
}

// the parser reads `@` as float seconds, which drifts by a microsecond; Prometheus keeps millis
fn to_millis(micros: i64) -> i64 {
    (micros + 500).div_euclid(1000) * 1000
}

fn system_time(micros: i64) -> SystemTime {
    match u64::try_from(micros) {
        Ok(after) => UNIX_EPOCH + Duration::from_micros(after),
        Err(_) => UNIX_EPOCH - Duration::from_micros(micros.unsigned_abs()),
    }
}

#[cfg(test)]
mod tests {
    use promql_parser::parser;

    use super::*;

    const T: i64 = 1_600_000_000_000_000;

    fn pin_of(query: &str) -> Result<Pin> {
        pin(&parser::parse(query).unwrap())
    }

    #[test]
    fn escaped_matchers_survive_pinned_query_transport() {
        let query = r#"m{path=~"api\\.v[0-9]+",note="a\"b\\c\n"} @ end()"#;
        let Expr::VectorSelector(mut original) = crate::parse(query).unwrap() else {
            panic!("expected vector selector");
        };
        let forwarded = resolve_query(query, T, T + 60_000_000, 0).unwrap().unwrap();
        let Expr::VectorSelector(mut reparsed) = crate::parse(&forwarded).unwrap() else {
            panic!("expected vector selector");
        };
        original
            .matchers
            .matchers
            .sort_by(|lhs, rhs| lhs.name.cmp(&rhs.name));
        reparsed
            .matchers
            .matchers
            .sort_by(|lhs, rhs| lhs.name.cmp(&rhs.name));
        assert_eq!(reparsed.matchers, original.matchers);
        assert_eq!(
            at_micros(reparsed.at.as_ref().unwrap()),
            Some(T + 60_000_000)
        );
        assert!(reparsed.matchers.matchers[1].is_match("api.v1"));
        assert!(!reparsed.matchers.matchers[1].is_match("apiXv1"));
        assert_eq!(reparsed.matchers.matchers[0].value, "a\"b\\c\n");
    }

    #[test]
    fn test_resolve_at_modifiers_round_trips_through_the_query_string() {
        let mut expr = parser::parse("rate(a[5m] @ end()) + b @ start() + c").unwrap();
        assert!(resolve_at_modifiers(
            &mut expr,
            T + 1_234_567,
            T + 9_999_499
        ));

        let reparsed = parser::parse(&expr.to_string()).unwrap();
        let mut pinned = Vec::new();
        let mut reparsed_mut = reparsed.clone();
        for_each_at(&mut reparsed_mut, true, &mut |at, _| {
            pinned.push(at.as_ref().and_then(at_micros))
        });
        assert_eq!(
            pinned,
            vec![Some(T + 9_999_000), Some(T + 1_235_000), None],
            "{reparsed}"
        );
    }

    #[test]
    fn test_resolve_query_pins_start_and_end_to_the_evaluated_grid() {
        let second = 1_000_000;
        let query = "a and topk(5, rate(a[1h] @ end())) or a @ start()";
        let resolved = resolve_query(query, 1_600_000_025 * second, T + 630 * second, 60 * second)
            .unwrap()
            .unwrap();
        assert_eq!(
            resolved,
            "a and topk(5, rate(a[1h] @ 1600000620.000)) or a @ 1600000020.000"
        );
        // a partition of the range re-resolves nothing, so every partition keeps the same pins
        assert_eq!(resolve_query(&resolved, 0, T, 60 * second).unwrap(), None);
    }

    #[test]
    fn test_resolve_query_rewrites_only_what_uses_start_or_end() {
        assert_eq!(
            resolve_query("a @ end()", T, T, 0).unwrap(),
            Some("a @ 1600000000.000".to_string())
        );
        assert_eq!(resolve_query("a  @ 1600000000", 0, T, 0).unwrap(), None);
        assert_eq!(resolve_query("sum  by (job) (a)", 0, T, 0).unwrap(), None);
        assert!(resolve_query("a @", 0, T, 0).is_err());
    }

    #[test]
    fn test_resolve_at_modifiers_leaves_other_queries_alone() {
        let mut expr = parser::parse("rate(a[5m] @ 1600000000) + b offset 5m").unwrap();
        assert!(!resolve_at_modifiers(&mut expr, 0, T));
    }

    #[test]
    fn test_pin_hoists_to_the_largest_step_invariant_subtree() {
        assert_eq!(pin_of("a @ 1600000000").unwrap(), Pin::At(T));
        assert_eq!(
            pin_of("topk(5, rate(a[1h] @ 1600000000 offset 5m))").unwrap(),
            Pin::At(T)
        );
        assert_eq!(
            pin_of("sum(a @ 1600000000) / 2 > bool 1").unwrap(),
            Pin::At(T)
        );
        assert_eq!(pin_of("a").unwrap(), Pin::Varies);
        assert_eq!(
            pin_of("a and topk(5, a @ 1600000000)").unwrap(),
            Pin::Varies
        );
        assert_eq!(
            pin_of("a @ 1600000000 + a @ 1600000060").unwrap(),
            Pin::At(T + 60_000_000)
        );
        assert_eq!(pin_of("vector(1)").unwrap(), Pin::Neutral);
    }

    #[test]
    fn test_pin_keeps_time_dependent_calls_on_the_steps() {
        assert_eq!(
            pin_of("predict_linear(a[1h] @ 1600000000, 60)").unwrap(),
            Pin::Varies
        );
        assert_eq!(pin_of("timestamp(-a @ 1600000000)").unwrap(), Pin::Varies);
        assert_eq!(
            pin_of("timestamp(timestamp(a @ 1600000000))").unwrap(),
            Pin::Varies
        );
        assert_eq!(pin_of("a @ 1600000000 + time()").unwrap(), Pin::Varies);
    }

    #[test]
    fn test_pin_follows_the_selector_under_timestamp() {
        assert_eq!(pin_of("timestamp(a @ 1600000000)").unwrap(), Pin::At(T));
        assert_eq!(pin_of("timestamp(((a @ 1600000000)))").unwrap(), Pin::At(T));
        assert_eq!(pin_of("timestamp(a)").unwrap(), Pin::Varies);
    }

    #[test]
    fn test_uses_at_finds_a_modifier_anywhere() {
        let uses = |query: &str| uses_at(&parser::parse(query).unwrap());
        assert!(!uses("sum(rate(a[5m] offset 1m)) / b"));
        assert!(uses("sum(rate(a[5m] @ 1600000000)) / b"));
        assert!(uses("a and topk(5, b @ end())"));
        assert!(uses("max_over_time(a[1h:1m] @ 1600000000)"));
        assert!(uses("topk(scalar(n @ 1600000000), a)"));
        assert!(uses("quantile(scalar(sum(n @ end())), a)"));
        assert!(uses("-(a @ 1600000000)"));
    }

    #[test]
    fn test_pin_rejects_what_it_cannot_evaluate() {
        for query in ["a @ end()", "max_over_time(a[1h:1m] @ end())"] {
            let err = pin_of(query).unwrap_err().to_string();
            assert!(err.contains("must be resolved"), "{query}: {err}");
        }
    }

    #[test]
    fn test_pin_of_a_subquery_follows_its_own_at() {
        assert_eq!(pin_of("a[1h:1m] @ 1600000000").unwrap(), Pin::At(T));
        assert_eq!(
            pin_of("max_over_time(rate(a[5m])[1h:1m] @ 1600000000)").unwrap(),
            Pin::At(T)
        );
        // the body's own steps do not make a pinned subquery vary
        assert_eq!(
            pin_of("max_over_time(vector(time())[1h:1m] @ 1600000000)").unwrap(),
            Pin::At(T)
        );
        assert_eq!(pin_of("max_over_time(a[1h:1m])").unwrap(), Pin::Varies);
    }

    #[test]
    fn test_resolve_query_pins_a_subquery_to_the_query_range() {
        let second = 1_000_000;
        let resolved = resolve_query(
            "max_over_time(rate(m[5m])[1h:1m] @ end()) + min_over_time((sum(m))[30m:] @ start())",
            1000 * second,
            2000 * second,
            0,
        )
        .unwrap()
        .unwrap();
        assert_eq!(
            resolved,
            "max_over_time(rate(m[5m])[1h:1m] @ 2000.000) + min_over_time((sum(m))[30m:] @ 1000.000)"
        );
    }

    #[test]
    fn test_at_micros_before_the_epoch() {
        let Expr::VectorSelector(vs) = parser::parse("a @ -1.5").unwrap() else {
            panic!("expected a vector selector");
        };
        assert_eq!(at_micros(vs.at.as_ref().unwrap()), Some(-1_500_000));
    }

    #[test]
    fn test_rebase_at_reads_the_same_samples_from_the_reference() {
        let rebased = |query: &str| {
            let mut expr = parser::parse(query).unwrap();
            rebase_at(&mut expr, T);
            expr.to_string()
        };
        assert_eq!(
            rebased("rate(a[5m] @ 1600000000 offset 1m)"),
            "rate(a[5m] offset 1m)"
        );
        assert_eq!(rebased("a @ 1599999900"), "a offset 1m40s");
        assert_eq!(rebased("a @ 1599999900 offset -1m40s"), "a");
        assert_eq!(rebased("a @ 1599999900 offset -5m"), "a offset -3m20s");
        assert_eq!(rebased("a offset 1m"), "a offset 1m");
        assert_eq!(
            rebased("max_over_time((a @ 1500000000)[1h:1m] @ 1599999900 offset 1m)"),
            "max_over_time((a @ 1500000000.000)[1h:1m] offset 2m40s)"
        );
    }

    #[test]
    fn test_resolve_query_replaces_the_window_functions_with_literals() {
        let second = 1_000_000;
        let (start, end) = adjust_start_end(1003 * second, 2000 * second, 10 * second);
        let seconds = |micros: i64| micros as f64 / 1e6;
        let query = "start() + end() + range() + step()";
        let resolved = resolve_query(query, 1003 * second, 2000 * second, 10 * second)
            .unwrap()
            .unwrap();
        assert_eq!(
            resolved,
            format!(
                "{} + {} + {} + 10",
                seconds(start),
                seconds(end),
                seconds(end - start)
            )
        );
        // `@ start()` resolves to the same instant
        let pinned = resolve_query("a @ start()", 1003 * second, 2000 * second, 10 * second)
            .unwrap()
            .unwrap();
        assert_eq!(pinned, format!("a @ {:.3}", seconds(start)));
        // every partition of the range keeps the request's window
        assert_eq!(resolve_query(&resolved, 0, T, 10 * second).unwrap(), None);
        // a shifted window resolves to a different query, which the result cache keys on
        let shifted = resolve_query(
            "vector(1) * start()",
            1503 * second,
            2500 * second,
            10 * second,
        )
        .unwrap()
        .unwrap();
        let unshifted = resolve_query(
            "vector(1) * start()",
            1003 * second,
            2000 * second,
            10 * second,
        )
        .unwrap()
        .unwrap();
        assert_ne!(shifted, unshifted);
    }

    #[test]
    fn test_resolve_query_window_functions_in_an_instant_query() {
        assert_eq!(
            resolve_query("start() - end() + range() + step()", T, T, 60_000_000).unwrap(),
            Some("1600000000 - 1600000000 + 0 + 0".to_string())
        );
    }

    #[test]
    fn test_resolve_query_keeps_start_and_end_as_names() {
        let second = 1_000_000;
        for query in ["start", "end", "sum by (start, end) (m)", "start - end"] {
            assert_eq!(resolve_query(query, 0, T, second).unwrap(), None, "{query}");
        }
        assert_eq!(
            resolve_query("start @ start() + step()", T, T, 0).unwrap(),
            Some("start @ 1600000000.000 + 0".to_string())
        );
    }

    #[test]
    fn test_resolve_query_parses_only_for_a_window_function_call() {
        assert_eq!(resolve_query("backend_up{", 0, T, 0).unwrap(), None);
        assert_eq!(
            resolve_query("a + step ()", T, T, 0).unwrap(),
            Some("a + 0".to_string())
        );
    }

    #[test]
    fn test_an_exact_grid_pins_end_to_the_requested_end() {
        let second = 1_000_000;
        let (start, end) = (1_600_000_025 * second, T + 630 * second);
        let query = "a @ end() + b @ start()";
        assert_eq!(
            resolve_query_on(query, start, end, 60 * second, true).unwrap(),
            Some("a @ 1600000630.000 + b @ 1600000025.000".to_string())
        );
        assert_eq!(
            resolve_query_on(query, start, end, 60 * second, false).unwrap(),
            resolve_query(query, start, end, 60 * second).unwrap(),
        );
    }

    #[test]
    fn test_latest_pinned_read_rounds_to_millis_and_follows_the_offset() {
        assert_eq!(latest_pinned_read("rate(a[5m])").unwrap(), None);
        assert_eq!(
            latest_pinned_read("a @ 1600000000.0006").unwrap(),
            Some(T + 1_000)
        );
        assert_eq!(latest_pinned_read("a @ 1600000000.0004").unwrap(), Some(T));
        assert_eq!(
            latest_pinned_read("a @ 1600000000 offset -5m + b @ 1600000010").unwrap(),
            Some(T + 300_000_000)
        );
        assert_eq!(
            latest_pinned_read("max_over_time((a @ 1600000020)[10m:1m]) + a").unwrap(),
            Some(T + 20_000_000)
        );
        // the inner selector runs at the subquery's last step, 1m before T, then 2m ahead
        assert_eq!(
            latest_pinned_read("max_over_time((a offset -2m)[1h:1m] @ 1600000000 offset 1m)")
                .unwrap(),
            Some(T + 60_000_000)
        );
    }
}
