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

//! What one call edge shows inside an evidence window: failed calls well above their share in
//! the day before the pair's earlier onset.

use std::collections::{BTreeMap, HashMap};

use config::meta::alerts::incident_links::LinkEvidence;

use super::rules::DAY;
use crate::traces::service_graph::v4::slices::{EdgeSeries, EdgeSlices, Grid, SLICE_MICROS};

const MIN_FAILED_CALLS: f64 = 10.0;
/// Failed calls on the edge in the window, as a share of its calls, at least this.
const MIN_FAILURE_RATIO: f64 = 0.05;
/// And at least this many times its share in the day the pair's errors are held to.
const MIN_RATIO_OVER_BASELINE: f64 = 3.0;

/// One (environment, trace stream) of the read, the unit a link's evidence is judged in.
#[derive(Clone, Debug)]
pub struct ScopeData {
    pub env: String,
    pub stream: String,
    pub grid: Grid,
    pub calls: Vec<EdgeSeries>,
    /// Failed calls per edge key; none for a key that never failed a call.
    pub failed: Vec<EdgeSeries>,
    /// Requests entering the system at each service: where it runs, never a dependency.
    pub entries: Vec<EdgeSeries>,
    /// Positions in `calls` by unordered service pair, without self edges.
    pairs: HashMap<(String, String), Vec<usize>>,
    calls_carried: Vec<Carried>,
    entries_carried: Vec<Carried>,
}

impl ScopeData {
    fn new(env: &str, stream: &str, grid: Grid) -> Self {
        Self {
            env: env.to_string(),
            stream: stream.to_string(),
            grid,
            calls: vec![],
            failed: vec![],
            entries: vec![],
            pairs: HashMap::new(),
            calls_carried: vec![],
            entries_carried: vec![],
        }
    }

    /// The edges between `a` and `b`, either way, that carried calls in the day up to `at`.
    pub fn edges_between(&self, a: &str, b: &str, at: i64) -> Vec<&EdgeSeries> {
        let Some(day) = self.grid.slices_between(at - DAY, at) else {
            return vec![];
        };
        self.pairs
            .get(&unordered(a, b))
            .into_iter()
            .flatten()
            .filter(|i| self.calls_carried[**i].any(day))
            .map(|i| &self.calls[*i])
            .collect()
    }

    /// The edges and entry traffic that carried calls in the day up to `at`, each with whether
    /// it is entry traffic.
    pub fn carried_in_day(&self, at: i64) -> impl Iterator<Item = (&EdgeSeries, bool)> {
        let day = self.grid.slices_between(at - DAY, at);
        let edges = self
            .calls
            .iter()
            .zip(&self.calls_carried)
            .map(|(e, c)| (e, c, false));
        let entries = self.entries.iter().zip(&self.entries_carried);
        edges
            .chain(entries.map(|(e, c)| (e, c, true)))
            .filter(move |(_, carried, _)| day.is_some_and(|day| carried.any(day)))
            .map(|(e, _, entry)| (e, entry))
    }

    fn index(&mut self) {
        let edges = self.calls.iter().enumerate();
        for (i, e) in edges.filter(|(_, e)| e.key.client != e.key.server) {
            self.pairs
                .entry(unordered(&e.key.client, &e.key.server))
                .or_default()
                .push(i);
        }
        self.calls_carried = self.calls.iter().map(|e| Carried::new(&e.calls)).collect();
        self.entries_carried = self
            .entries
            .iter()
            .map(|e| Carried::new(&e.calls))
            .collect();
    }

    fn failed_of(&self, edge: &EdgeSeries) -> Option<&[f64]> {
        let found = self.failed.iter().find(|f| f.key == edge.key);
        found.map(|f| f.calls.as_slice())
    }
}

/// How many slices carried calls before each index, so a span's answer is one subtraction.
#[derive(Clone, Debug)]
struct Carried(Vec<u32>);

impl Carried {
    fn new(calls: &[f64]) -> Self {
        let counts = calls.iter().scan(0, |n, c| {
            *n += u32::from(*c > 0.0);
            Some(*n)
        });
        Self(std::iter::once(0).chain(counts).collect())
    }

    /// Whether any slice in `lo..=hi` carried calls.
    fn any(&self, (lo, hi): (usize, usize)) -> bool {
        self.0[hi + 1] > self.0[lo]
    }
}

/// Splits the read by (environment, trace stream).
pub fn split_scopes(slices: EdgeSlices) -> BTreeMap<(String, String), ScopeData> {
    let EdgeSlices {
        grid,
        calls,
        failed,
        entries,
    } = slices;
    let mut scopes = BTreeMap::new();
    let entries = entries.into_iter().map(|e| (true, e));
    for (entry, edge) in calls.into_iter().map(|e| (false, e)).chain(entries) {
        let key = (edge.key.agent_env.clone(), edge.key.trace_stream.clone());
        let scope = scopes
            .entry(key)
            .or_insert_with_key(|(env, stream)| ScopeData::new(env, stream, grid));
        if entry {
            scope.entries.push(edge);
        } else {
            scope.calls.push(edge);
        }
    }
    for edge in failed {
        let key = (edge.key.agent_env.clone(), edge.key.trace_stream.clone());
        if let Some(scope) = scopes.get_mut(&key) {
            scope.failed.push(edge);
        }
    }
    scopes.values_mut().for_each(ScopeData::index);
    scopes
}

/// The errors `edge` shows between `window_start` and `at`, held to its share in the day up to
/// `baseline_end`; they name its called service as the cause.
pub fn judge_edge(
    scope: &ScopeData,
    edge: &EdgeSeries,
    (window_start, at): (i64, i64),
    baseline_end: i64,
) -> Option<LinkEvidence> {
    let failed = scope.failed_of(edge)?;
    // A bucket that began before the window holds older calls, so the first whole one starts.
    let first_whole = window_start + SLICE_MICROS - 1;
    let span = scope.grid.slices_between(first_whole, at)?;
    errors_evidence(&scope.grid, baseline_end, (&edge.calls, failed), span)
}

/// Failed calls over the window's slices, held to the thresholds and to the edge's share in the
/// day up to `baseline_end`.
fn errors_evidence(
    grid: &Grid,
    baseline_end: i64,
    (calls, failed): (&[f64], &[f64]),
    (lo, hi): (usize, usize),
) -> Option<LinkEvidence> {
    let failed_calls: f64 = failed[lo..=hi].iter().sum();
    let total_calls: f64 = calls[lo..=hi].iter().sum();
    if failed_calls < MIN_FAILED_CALLS || total_calls <= 0.0 {
        return None;
    }
    let ratio = failed_calls / total_calls;
    if ratio < MIN_FAILURE_RATIO {
        return None;
    }
    let usual = baseline(grid, baseline_end, (calls, failed))?;
    if ratio < MIN_RATIO_OVER_BASELINE * usual {
        return None;
    }
    // Baseline noise before the fault must not set `since`.
    let meets_rule = |i: &usize| {
        let share = failed[*i] / calls[*i];
        share >= MIN_FAILURE_RATIO && share >= MIN_RATIO_OVER_BASELINE * usual
    };
    let first = (lo..=hi)
        .find(|i| calls[*i] > 0.0 && meets_rule(i))
        .or_else(|| (lo..=hi).find(|i| failed[*i] > 0.0))?;
    Some(LinkEvidence::errors(
        failed_calls.round() as u64,
        total_calls.round() as u64,
        slice_start(grid, first),
    ))
}

/// The edge's failure share in the day up to `end`; none when the read does not hold that day
/// whole, where a steady failure could pass for a new one, or the edge carried no calls in it.
fn baseline(grid: &Grid, end: i64, (calls, failed): (&[f64], &[f64])) -> Option<f64> {
    let (lo, hi) = grid
        .slices_between(end - DAY, end)
        .filter(|_| end - DAY >= grid.start)?;
    let total_calls: f64 = calls[lo..=hi].iter().sum();
    let failed_calls: f64 = failed[lo..=hi].iter().sum();
    (total_calls > 0.0).then_some(failed_calls / total_calls)
}

fn unordered(a: &str, b: &str) -> (String, String) {
    let (low, high) = if a <= b { (a, b) } else { (b, a) };
    (low.to_string(), high.to_string())
}

fn slice_start(grid: &Grid, idx: usize) -> i64 {
    grid.slice_end(idx) - SLICE_MICROS
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};

    use super::*;
    use crate::traces::service_graph::v4::slices::EdgeKey;

    const STREAM: &str = "traces";
    const HOUR: i64 = 3_600_000_000;

    fn wednesday() -> i64 {
        Utc.with_ymd_and_hms(2026, 12, 9, 12, 0, 0)
            .unwrap()
            .timestamp_micros()
    }

    /// The hour ending at the view's end, the day before it, and an hour before that.
    fn grid() -> Grid {
        Grid::spanning(wednesday() - 26 * HOUR, wednesday())
    }

    fn last() -> usize {
        grid().len - 1
    }

    fn steady(per_slice: f64) -> Vec<f64> {
        vec![per_slice; grid().len]
    }

    /// Zeros, with `value` in the last `slices` slices.
    fn tail(slices: usize, value: f64) -> Vec<f64> {
        let mut calls = vec![0.0; grid().len];
        let n = calls.len();
        calls[n - slices..].fill(value);
        calls
    }

    fn series(client: &str, server: &str, calls: Vec<f64>) -> EdgeSeries {
        EdgeSeries {
            key: EdgeKey {
                trace_stream: STREAM.to_string(),
                agent_env: String::new(),
                client: client.to_string(),
                server: server.to_string(),
            },
            calls,
        }
    }

    fn scope(calls: Vec<EdgeSeries>, failed: Vec<EdgeSeries>) -> ScopeData {
        let slices = EdgeSlices {
            grid: grid(),
            calls,
            failed,
            entries: vec![],
        };
        split_scopes(slices)
            .remove(&(String::new(), STREAM.to_string()))
            .expect("the stream has edges")
    }

    /// The hour before the view's end, as slices.
    fn hour() -> (usize, usize) {
        (last() - 11, last())
    }

    fn hour_start() -> i64 {
        grid().slice_end(hour().0 - 1)
    }

    fn errors(calls: &[f64], failed: &[f64]) -> Option<LinkEvidence> {
        errors_evidence(&grid(), hour_start(), (calls, failed), hour())
    }

    #[test]
    fn failures_in_the_bucket_that_began_before_the_window_are_not_evidence() {
        let g = grid();
        let bucket = last() - 6;
        let failing_in = |i: usize| {
            let mut failed = vec![0.0; g.len];
            failed[i] = 40.0;
            let s = scope(
                vec![series("a", "b", steady(100.0))],
                vec![series("a", "b", failed)],
            );
            let start = g.slice_end(bucket) - 2 * 60_000_000;
            judge_edge(&s, &s.calls[0], (start, wednesday()), start)
        };
        assert!(failing_in(bucket).is_none());
        let inside = failing_in(bucket + 1).expect("a whole slice of the window failed");
        assert_eq!(inside.since, g.slice_end(bucket + 1) - SLICE_MICROS);
    }

    #[test]
    fn an_edge_without_failed_calls_shows_no_evidence() {
        let s = scope(vec![series("a", "b", steady(100.0))], vec![]);
        let window = (hour_start(), wednesday());
        assert!(judge_edge(&s, &s.calls[0], window, hour_start()).is_none());
    }

    #[test]
    fn errors_need_ten_failed_calls_and_five_percent() {
        let calls = steady(100.0);
        // 12 slices x 100 calls; 1 failed a slice is 12 failed (1%): too few in share
        assert!(errors(&calls, &tail(12, 1.0)).is_none());
        // 5 a slice is 60 of 1,200: 5% exactly
        let hit = errors(&calls, &tail(12, 5.0)).expect("5% of 1,200 is 60 failed");
        assert_eq!((hit.failed, hit.total), (60, 1200));
        // 9 failed is under ten, whatever the share
        assert!(errors(&steady(10.0), &tail(1, 9.0)).is_none());
        assert!(errors(&steady(10.0), &tail(1, 10.0)).is_some());
    }

    #[test]
    fn errors_evidence_starts_at_the_first_failing_slice() {
        let g = grid();
        let mut failed = vec![0.0; g.len];
        failed[last() - 3..].fill(30.0);
        let hit = errors(&steady(100.0), &failed).unwrap();
        assert_eq!(hit.since, g.slice_end(last() - 3) - SLICE_MICROS);
        assert_eq!(hit.ratio, 120.0 / 1200.0);
    }

    #[test]
    fn baseline_noise_before_the_fault_does_not_move_since() {
        let g = grid();
        let mut failed = vec![1.0; g.len];
        failed[last() - 3..].fill(30.0);
        let hit = errors(&steady(100.0), &failed).unwrap();
        assert_eq!(hit.since, g.slice_end(last() - 3) - SLICE_MICROS);
    }

    #[test]
    fn since_falls_back_to_the_first_failed_call_when_no_slice_meets_the_ratio() {
        let g = grid();
        let mut failed = vec![0.0; g.len];
        // failures in slices with no calls: only the window total meets the ratio
        let mut calls = steady(100.0);
        calls[hour().0..last()].fill(0.0);
        failed[last() - 4..last()].fill(5.0);
        let hit = errors(&calls, &failed).unwrap();
        assert_eq!(hit.since, g.slice_end(last() - 4) - SLICE_MICROS);
    }

    #[test]
    fn errors_must_be_three_times_the_share_of_the_day_before() {
        let calls = steady(100.0);
        // the day before fails a steady share in every slice; now it fails 25% in the window
        let usual = |share: f64| {
            let mut failed = steady(100.0 * share);
            let n = failed.len();
            failed[n - 12..].fill(25.0);
            failed
        };
        // 25% against 3 x 10% = 30%: not enough
        assert!(errors(&calls, &usual(0.10)).is_none());
        // 25% against 3 x 5% = 15%
        assert!(errors(&calls, &usual(0.05)).is_some());
    }

    #[test]
    fn only_the_day_before_the_window_is_the_baseline() {
        let (lo, hi) = grid()
            .slices_between(hour_start() - DAY, hour_start())
            .unwrap();
        assert_eq!((lo, hi), (13, hour().0 - 1));
        // before the day, every call failed; in it, none did
        let (calls, mut failed) = (steady(100.0), tail(12, 25.0));
        failed[..lo].fill(100.0);
        assert!(errors(&calls, &failed).is_some());
    }

    #[test]
    fn a_day_the_read_does_not_hold_whole_gives_no_evidence() {
        let (calls, failed) = (steady(100.0), tail(12, 25.0));
        let held_to = |end: i64| errors_evidence(&grid(), end, (&calls, &failed), hour());
        assert!(held_to(grid().start + DAY).is_some());
        assert!(held_to(grid().start + DAY - SLICE_MICROS).is_none());
    }

    #[test]
    fn a_day_without_calls_gives_no_evidence() {
        // the edge first carries calls inside the window
        assert!(errors(&tail(12, 100.0), &tail(12, 25.0)).is_none());
        let mut calls = tail(12, 100.0);
        calls[hour().0 - 1] = 1.0;
        assert!(errors(&calls, &tail(12, 25.0)).is_some());
    }

    #[test]
    fn carried_tells_whether_a_span_had_calls() {
        let carried = Carried::new(&[0.0, 3.0, 0.0, 0.0, 1.0]);
        assert!(!carried.any((0, 0)));
        assert!(carried.any((0, 1)));
        assert!(carried.any((1, 1)));
        assert!(!carried.any((2, 3)));
        assert!(carried.any((3, 4)));
        assert!(carried.any((4, 4)));
    }

    #[test]
    fn edges_between_skip_edges_without_calls_in_the_day() {
        let mut long_ago = vec![0.0; grid().len];
        long_ago[..6].fill(5.0);
        let s = scope(
            vec![
                series("a", "b", steady(5.0)),
                series("b", "a", tail(1, 1.0)),
                series("a", "c", steady(5.0)),
                series("b", "d", vec![0.0; grid().len]),
                series("c", "d", long_ago),
            ],
            vec![],
        );
        let pairs = |a: &str, b: &str, at: i64| -> Vec<(String, String)> {
            s.edges_between(a, b, at)
                .iter()
                .map(|e| (e.key.client.clone(), e.key.server.clone()))
                .collect()
        };
        assert_eq!(pairs("a", "b", wednesday()).len(), 2);
        // up to a slice before the last, the edge b -> a had not carried calls
        assert_eq!(
            pairs("a", "b", wednesday() - SLICE_MICROS),
            [("a".to_string(), "b".to_string())]
        );
        assert!(pairs("b", "d", wednesday()).is_empty());
        // calls more than a day before the evidence's end do not make a dependency
        assert!(pairs("c", "d", wednesday()).is_empty());
        assert_eq!(pairs("c", "d", wednesday() - 24 * HOUR).len(), 1);
    }

    #[test]
    fn the_read_splits_by_environment_and_stream() {
        let mut in_prod = series("a", "b", steady(5.0));
        in_prod.key.agent_env = "prod".to_string();
        let mut elsewhere = series("a", "b", steady(5.0));
        elsewhere.key.trace_stream = "other".to_string();
        let mut failed_in_prod = series("a", "b", tail(1, 1.0));
        failed_in_prod.key.agent_env = "prod".to_string();
        let slices = EdgeSlices {
            grid: grid(),
            calls: vec![series("a", "b", steady(5.0)), in_prod, elsewhere],
            failed: vec![failed_in_prod, series("x", "y", tail(1, 1.0))],
            entries: vec![],
        };
        let scopes = split_scopes(slices);
        let keys: Vec<_> = scopes.keys().cloned().collect();
        assert_eq!(
            keys,
            [
                (String::new(), "other".to_string()),
                (String::new(), STREAM.to_string()),
                ("prod".to_string(), STREAM.to_string()),
            ]
        );
        let prod = &scopes[&("prod".to_string(), STREAM.to_string())];
        assert_eq!((prod.calls.len(), prod.failed.len()), (1, 1));
        let envless = &scopes[&(String::new(), STREAM.to_string())];
        assert_eq!((envless.calls.len(), envless.failed.len()), (1, 1));
    }
}
