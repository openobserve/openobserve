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

//! What one call edge shows inside an evidence window: failed calls and silence. The silence
//! test is the remembered topology's own (§3.4); this adds only the window and the direction.

use std::{
    collections::{BTreeMap, HashMap},
    mem::take,
};

use config::meta::{
    alerts::incident_links::{LinkEvidence, SilentSide},
    service_graph::GraphState,
};

use super::rules::{Cause, EdgeVerdict};
use crate::traces::service_graph::v4::remembered::{
    EdgeSeries, Grid, RememberedRead, RememberedStates, SLICE_SECS, compute_service_states,
    reference_slice, same_type_windows, samples_wanted,
};

const MIN_FAILED_CALLS: f64 = 10.0;
/// Failed calls on the edge in the window, as a share of its calls, at least this.
const MIN_FAILURE_RATIO: f64 = 0.05;
/// And at least this many times its share in the same window on earlier days.
const MIN_RATIO_OVER_BASELINE: f64 = 3.0;
const SLICE_MICROS: i64 = SLICE_SECS * 1_000_000;
const MINUTES_PER_SLICE: u32 = (SLICE_SECS / 60) as u32;

/// One (environment, trace stream) of the fourteen-day read, the unit a link's evidence is
/// judged in.
#[derive(Clone, Debug)]
pub struct ScopeData {
    pub env: String,
    pub stream: String,
    pub read: RememberedRead,
    /// Failed calls per edge key; none for a key that never failed a call.
    pub failed: Vec<EdgeSeries>,
    /// Positions in `read.edges` by unordered service pair, without entry and self edges.
    pairs: HashMap<(String, String), Vec<usize>>,
}

impl ScopeData {
    /// The edges between `a` and `b`, either way, that carried calls up to slice `last`; entry
    /// edges are never links.
    pub fn edges_between(&self, a: &str, b: &str, last: usize) -> Vec<&EdgeSeries> {
        let carried = |e: &EdgeSeries| {
            let stream = &e.key.trace_stream;
            self.read.last_seen_slice(stream, &e.calls, last).is_some()
        };
        self.pairs
            .get(&unordered(a, b))
            .into_iter()
            .flatten()
            .map(|i| &self.read.edges[*i])
            .filter(|e| carried(e))
            .collect()
    }

    fn index_pairs(&mut self) {
        let edges = self.read.edges.iter().enumerate();
        for (i, e) in edges.filter(|(_, e)| !e.is_entry() && e.key.client != e.key.server) {
            self.pairs
                .entry(unordered(&e.key.client, &e.key.server))
                .or_default()
                .push(i);
        }
    }

    fn processed(&self) -> Option<&[bool]> {
        self.read.coverage.get(&self.stream).map(Vec::as_slice)
    }

    fn failed_of(&self, edge: &EdgeSeries) -> Option<&[f64]> {
        let found = self.failed.iter().find(|f| f.key == edge.key);
        found.map(|f| f.calls.as_slice())
    }

    /// Node series carry no environment, so an environment's states come from its edges.
    fn env_scoped(&self) -> bool {
        !self.env.is_empty()
    }

    /// Whether a service carried calls in slice `at`: its node series, else its outgoing edges.
    fn is_live(&self, name: &str, at: usize) -> bool {
        let carried = |calls: &[f64]| calls.get(at).is_some_and(|c| *c > 0.0);
        let mut nodes = self
            .read
            .nodes
            .iter()
            .filter(|n| n.server == name)
            .peekable();
        if !self.env_scoped() && nodes.peek().is_some() {
            return nodes.any(|n| carried(&n.calls));
        }
        self.read
            .edges
            .iter()
            .filter(|e| !e.is_entry() && e.key.client == name)
            .any(|e| carried(&e.calls))
    }
}

/// How a service stands at the end of an evidence window.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NodeView {
    pub silent: bool,
    pub expects_traffic: bool,
    pub live: bool,
}

/// What one edge showed: the evidence found on it and where it points.
#[derive(Clone, Debug, PartialEq)]
pub struct EdgeJudgement {
    pub evidence: Vec<LinkEvidence>,
    pub verdict: EdgeVerdict,
}

/// Splits the read by (environment, trace stream); a stream's node series go with its edges
/// that name no environment.
pub fn split_scopes(
    mut read: RememberedRead,
    failed: Vec<EdgeSeries>,
) -> BTreeMap<(String, String), ScopeData> {
    let mut scopes = BTreeMap::new();
    let (edges, nodes) = (take(&mut read.edges), take(&mut read.nodes));
    for edge in edges {
        let (env, stream) = (&edge.key.agent_env, &edge.key.trace_stream);
        open_scope(&mut scopes, &read, env, stream)
            .read
            .edges
            .push(edge);
    }
    for edge in failed {
        let key = (edge.key.agent_env.clone(), edge.key.trace_stream.clone());
        if let Some(scope) = scopes.get_mut(&key) {
            scope.failed.push(edge);
        }
    }
    for node in nodes {
        if let Some(scope) = scopes.get_mut(&(String::new(), node.trace_stream.clone())) {
            scope.read.nodes.push(node);
        }
    }
    scopes.values_mut().for_each(ScopeData::index_pairs);
    scopes
}

/// The scope's silent and idle states with `at` as the reference time.
pub fn scope_states(scope: &ScopeData, at: i64, flush_secs: i64) -> RememberedStates {
    compute_service_states(&scope.read, at, flush_secs, scope.env_scoped())
}

/// What `edge` shows between `window_start` and the reference time `at`, which the stream's
/// processed time can pull earlier. Errors set the direction when both are found.
pub fn judge_edge(
    scope: &ScopeData,
    edge: &EdgeSeries,
    states: &RememberedStates,
    (window_start, at): (i64, i64),
) -> EdgeJudgement {
    let none = EdgeJudgement {
        evidence: vec![],
        verdict: EdgeVerdict::NoEvidence,
    };
    let grid = &scope.read.grid;
    let Some(ref_idx) = reference_slice(&scope.read, &scope.stream, at) else {
        return none;
    };
    // A bucket that began before the window holds older calls, so the first whole one starts.
    let first_whole = window_start + SLICE_MICROS - 1;
    let Some(span) = grid.slices_between(first_whole, grid.slice_end(ref_idx)) else {
        return none;
    };
    let errors = scope
        .failed_of(edge)
        .and_then(|failed| errors_evidence(grid, scope.processed(), (&edge.calls, failed), span));
    let silence = silence_evidence(scope, edge, states, span);
    let verdict = match (&errors, &silence) {
        (Some(_), _) => EdgeVerdict::Directed(Cause::Server),
        (None, Some((_, Some(cause)))) => EdgeVerdict::Directed(*cause),
        (None, Some((_, None))) => EdgeVerdict::Undirected,
        (None, None) => EdgeVerdict::NoEvidence,
    };
    let evidence = errors
        .into_iter()
        .chain(silence.map(|(evidence, _)| evidence))
        .collect();
    EdgeJudgement { evidence, verdict }
}

/// Failed calls over the window's processed slices, held to the thresholds and to the same
/// window on earlier days of the day's type; the threshold on the ratio alone when none count.
pub fn errors_evidence(
    grid: &Grid,
    processed: Option<&[bool]>,
    (calls, failed): (&[f64], &[f64]),
    (lo, hi): (usize, usize),
) -> Option<LinkEvidence> {
    let counted = |i: &usize| processed.is_none_or(|p| p[*i]);
    let slices = || (lo..=hi).filter(counted);
    let failed_calls: f64 = slices().map(|i| failed[i]).sum();
    let total_calls: f64 = slices().map(|i| calls[i]).sum();
    if failed_calls < MIN_FAILED_CALLS || total_calls <= 0.0 {
        return None;
    }
    let ratio = failed_calls / total_calls;
    if ratio < MIN_FAILURE_RATIO {
        return None;
    }
    let usual = baseline_ratio(grid, processed, (calls, failed), (lo, hi));
    if usual.is_some_and(|usual| ratio < MIN_RATIO_OVER_BASELINE * usual) {
        return None;
    }
    // Baseline noise before the fault must not set `since`.
    let meets_rule = |i: &usize| {
        let share = failed[*i] / calls[*i];
        share >= MIN_FAILURE_RATIO
            && usual.is_none_or(|usual| share >= MIN_RATIO_OVER_BASELINE * usual)
    };
    let first = slices()
        .find(|i| calls[*i] > 0.0 && meets_rule(i))
        .or_else(|| slices().find(|i| failed[*i] > 0.0))?;
    Some(LinkEvidence::errors(
        failed_calls.round() as u64,
        total_calls.round() as u64,
        slice_start(grid, first),
    ))
}

/// The cause of a silent edge: the called service when it stopped answering while the caller
/// lives on, the caller when the called service is live; none with both silent or no expectation.
pub fn silence_side(client: NodeView, server: NodeView) -> (SilentSide, Option<Cause>) {
    if !(client.expects_traffic && server.expects_traffic) || (client.silent && server.silent) {
        return (SilentSide::Edge, None);
    }
    if server.silent && client.live {
        return (SilentSide::Server, Some(Cause::Server));
    }
    if server.live {
        return (SilentSide::Client, Some(Cause::Client));
    }
    (SilentSide::Edge, None)
}

/// The edge's failure ratio in the same window on earlier days of the day's type, over the days
/// that were fully processed and began after the edge first carried calls.
fn baseline_ratio(
    grid: &Grid,
    processed: Option<&[bool]>,
    (calls, failed): (&[f64], &[f64]),
    (lo, hi): (usize, usize),
) -> Option<f64> {
    let first_seen = calls.iter().position(|c| *c > 0.0)?;
    let minutes = (hi - lo + 1) as u32 * MINUTES_PER_SLICE;
    let (wanted, _) = samples_wanted(grid.slice_end(hi));
    let (mut failed_calls, mut total_calls) = (0.0, 0.0);
    let usable = same_type_windows(grid, hi, minutes)
        .filter(|(day_lo, day_hi)| {
            *day_hi >= first_seen
                && processed.is_none_or(|p| p[*day_lo..=*day_hi].iter().all(|x| *x))
        })
        .take(wanted);
    for (day_lo, day_hi) in usable {
        failed_calls += failed[day_lo..=day_hi].iter().sum::<f64>();
        total_calls += calls[day_lo..=day_hi].iter().sum::<f64>();
    }
    (total_calls > 0.0).then_some(failed_calls / total_calls)
}

/// The edge read silent at the window's end, with the side and the cause its nodes imply; not
/// for a stream that carries no calls at all (§3.4 "No trace data").
fn silence_evidence(
    scope: &ScopeData,
    edge: &EdgeSeries,
    states: &RememberedStates,
    (lo, hi): (usize, usize),
) -> Option<(LinkEvidence, Option<Cause>)> {
    let silent = states.edge_keys.get(&edge.key)?.state == Some(GraphState::Silent);
    if !silent || states.quiet_streams.contains(&scope.stream) {
        return None;
    }
    let view = |name: &str| node_view(scope, states, name, hi);
    let (side, cause) = silence_side(view(&edge.key.client), view(&edge.key.server));
    let processed = scope.processed();
    let quiet = |i: usize| edge.calls[i] == 0.0 && processed.is_none_or(|p| p[i]);
    let first = (lo..=hi)
        .rev()
        .take_while(|i| quiet(*i))
        .last()
        .unwrap_or(hi);
    Some((
        LinkEvidence::silence(side, slice_start(&scope.read.grid, first)),
        cause,
    ))
}

fn open_scope<'a>(
    scopes: &'a mut BTreeMap<(String, String), ScopeData>,
    read: &RememberedRead,
    env: &str,
    stream: &str,
) -> &'a mut ScopeData {
    scopes
        .entry((env.to_string(), stream.to_string()))
        .or_insert_with(|| ScopeData {
            env: env.to_string(),
            stream: stream.to_string(),
            read: RememberedRead {
                grid: read.grid,
                edges: vec![],
                nodes: vec![],
                v4_only: read.v4_only,
                coverage: read
                    .coverage
                    .get(stream)
                    .map(|flags| BTreeMap::from([(stream.to_string(), flags.clone())]))
                    .unwrap_or_default(),
                stream_totals: read
                    .stream_totals
                    .get(stream)
                    .map(|total| BTreeMap::from([(stream.to_string(), total.clone())]))
                    .unwrap_or_default(),
            },
            failed: vec![],
            pairs: HashMap::new(),
        })
}

fn unordered(a: &str, b: &str) -> (String, String) {
    let (low, high) = if a <= b { (a, b) } else { (b, a) };
    (low.to_string(), high.to_string())
}

fn node_view(scope: &ScopeData, states: &RememberedStates, name: &str, at: usize) -> NodeView {
    let memory = states.nodes.get(name);
    NodeView {
        silent: memory.is_some_and(|m| m.state == Some(GraphState::Silent)),
        expects_traffic: memory.is_some_and(|m| m.expected.is_some()),
        live: scope.is_live(name, at),
    }
}

fn slice_start(grid: &Grid, idx: usize) -> i64 {
    grid.slice_end(idx) - SLICE_MICROS
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};
    use config::meta::service_graph::{Expected, ItemMemory};

    use super::*;
    use crate::traces::service_graph::v4::remembered::{EdgeKey, NodeSeries};

    const STREAM: &str = "traces";
    const FLUSH: i64 = 60;

    /// A Wednesday; the ten days before it that are weekdays are d = 1, 2, 5..=9, 12..=14.
    fn wednesday() -> i64 {
        Utc.with_ymd_and_hms(2026, 12, 9, 12, 0, 0)
            .unwrap()
            .timestamp_micros()
    }

    fn grid() -> Grid {
        Grid::ending_at(wednesday())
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

    fn with_tail_zero(mut calls: Vec<f64>, slices: usize) -> Vec<f64> {
        let n = calls.len();
        calls[n - slices..].fill(0.0);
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
            client_type: String::new(),
            connection_type: String::new(),
            calls,
        }
    }

    fn scope(edges: Vec<EdgeSeries>, failed: Vec<EdgeSeries>, nodes: Vec<NodeSeries>) -> ScopeData {
        let read = RememberedRead {
            grid: grid(),
            edges,
            nodes,
            v4_only: true,
            coverage: BTreeMap::from([(STREAM.to_string(), vec![true; grid().len])]),
            stream_totals: BTreeMap::new(),
        }
        .with_edge_totals();
        split_scopes(read, failed)
            .remove(&(String::new(), STREAM.to_string()))
            .expect("the stream has edges")
    }

    /// Keeps the stream from reading quiet when the edge under test goes silent.
    fn busy_elsewhere() -> EdgeSeries {
        series("x", "y", steady(50.0))
    }

    fn node(name: &str, calls: Vec<f64>) -> NodeSeries {
        NodeSeries {
            trace_stream: STREAM.to_string(),
            server: name.to_string(),
            calls,
        }
    }

    /// The hour before the view's end, as slices.
    fn hour() -> (usize, usize) {
        (last() - 11, last())
    }

    fn judge(scope: &ScopeData, edge: usize) -> EdgeJudgement {
        let states = scope_states(scope, wednesday(), FLUSH);
        let start = grid().slice_end(hour().0 - 1);
        judge_edge(
            scope,
            &scope.read.edges[edge],
            &states,
            (start, wednesday()),
        )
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
                vec![],
            );
            let states = scope_states(&s, wednesday(), FLUSH);
            let start = g.slice_end(bucket) - 2 * 60_000_000;
            judge_edge(&s, &s.read.edges[0], &states, (start, wednesday()))
        };
        assert!(failing_in(bucket).evidence.is_empty());
        let inside = failing_in(bucket + 1);
        assert_eq!(inside.evidence.len(), 1);
        assert_eq!(
            inside.evidence[0].since,
            g.slice_end(bucket + 1) - SLICE_MICROS
        );
    }

    #[test]
    fn a_five_hour_window_is_held_to_all_ten_baseline_days() {
        // nine busy days at 1% failures and the oldest, day 14, at 50%; now 6% over five hours
        let window_start = wednesday() - 5 * 3600 * 1_000_000;
        let calls_per_slice = 100.0;
        let verdict = |grid: Grid| {
            let calls = vec![calls_per_slice; grid.len];
            let mut failed = vec![1.0; grid.len];
            let hi = grid.len - 1;
            let window = (hi - 59, hi);
            failed[window.0..].fill(6.0);
            let day = 14 * 288;
            if let Some(lo) = window.0.checked_sub(day) {
                failed[lo..=hi - day].fill(50.0);
            }
            errors_evidence(&grid, None, (&calls, &failed), window)
        };
        let reaching = Grid::reaching_back(wednesday(), Some(window_start));
        assert!(verdict(reaching).is_none());
        // the usual grid has no room for day 14, so the nine others let 6% through
        assert!(verdict(Grid::ending_at(wednesday())).is_some());
    }

    #[test]
    fn errors_need_ten_failed_calls_and_five_percent() {
        let g = grid();
        let calls = steady(100.0);
        let run =
            |per_slice: f64| errors_evidence(&g, None, (&calls, &tail(12, per_slice)), hour());
        // 12 slices x 100 calls; 1 failed a slice is 12 failed (1%): too few in share
        assert!(run(1.0).is_none());
        // 5 a slice is 60 of 1,200: 5% exactly
        let hit = run(5.0).expect("5% of 1,200 is 60 failed");
        assert_eq!((hit.failed, hit.total), (Some(60), Some(1200)));
        // 9 failed in all is under ten, whatever the share
        let few = tail(1, 9.0);
        assert!(errors_evidence(&g, None, (&steady(100.0), &few), hour()).is_none());
    }

    #[test]
    fn errors_evidence_starts_at_the_first_failing_slice() {
        let g = grid();
        let mut failed = vec![0.0; g.len];
        failed[last() - 3..].fill(30.0);
        let hit = errors_evidence(&g, None, (&steady(100.0), &failed), hour()).unwrap();
        assert_eq!(hit.since, g.slice_end(last() - 3) - SLICE_MICROS);
        assert_eq!(hit.ratio, Some(120.0 / 1200.0));
    }

    #[test]
    fn baseline_noise_before_the_fault_does_not_move_since() {
        let g = grid();
        let mut failed = vec![1.0; g.len];
        failed[last() - 3..].fill(30.0);
        let hit = errors_evidence(&g, None, (&steady(100.0), &failed), hour()).unwrap();
        assert_eq!(hit.since, g.slice_end(last() - 3) - SLICE_MICROS);
    }

    #[test]
    fn since_falls_back_to_the_first_failed_call_when_no_slice_meets_the_ratio() {
        let g = grid();
        let mut failed = vec![0.0; g.len];
        // failures in slices with no counted calls: only the window total meets the ratio
        let mut calls = vec![0.0; g.len];
        calls[last()] = 100.0;
        failed[last() - 4..last()].fill(5.0);
        let hit = errors_evidence(&g, None, (&calls, &failed), hour()).unwrap();
        assert_eq!(hit.since, g.slice_end(last() - 4) - SLICE_MICROS);
    }

    #[test]
    fn errors_must_be_three_times_the_share_on_earlier_days() {
        let g = grid();
        let calls = steady(100.0);
        // earlier days fail 10% in every slice; now it fails 25% in the window
        let usual = |share: f64| {
            let mut failed = steady(100.0 * share);
            let n = failed.len();
            failed[n - 12..].fill(25.0);
            failed
        };
        // 25% against 3 x 10% = 30%: not enough
        assert!(errors_evidence(&g, None, (&calls, &usual(0.10)), hour()).is_none());
        // 25% against 3 x 5% = 15%
        assert!(errors_evidence(&g, None, (&calls, &usual(0.05)), hour()).is_some());
    }

    #[test]
    fn with_no_earlier_day_the_five_percent_test_stands_alone() {
        let g = grid();
        // the edge first carries calls inside the window, so no earlier day counts
        let mut calls = vec![0.0; g.len];
        calls[last() - 11..].fill(100.0);
        let failed = tail(12, 10.0);
        assert!(errors_evidence(&g, None, (&calls, &failed), hour()).is_some());
    }

    #[test]
    fn an_unprocessed_slice_counts_neither_as_calls_nor_as_failures() {
        let g = grid();
        let mut processed = vec![true; g.len];
        processed[last() - 5..].fill(false);
        let mut failed = tail(6, 0.0);
        failed[last() - 5..].fill(1_000.0);
        // the only failures are in unprocessed slices
        assert!(errors_evidence(&g, Some(&processed), (&steady(100.0), &failed), hour()).is_none());
        let hit = errors_evidence(
            &g,
            Some(&processed),
            (&steady(100.0), &tail(12, 10.0)),
            hour(),
        )
        .unwrap();
        assert_eq!(hit.total, Some(600));
    }

    #[test]
    fn a_day_with_an_unprocessed_slice_gives_no_baseline() {
        let g = grid();
        let calls = steady(100.0);
        let mut failed = steady(10.0);
        let n = failed.len();
        failed[n - 12..].fill(25.0);
        assert!(errors_evidence(&g, None, (&calls, &failed), hour()).is_none());
        // every earlier day's window is unprocessed: the baseline is gone, 25% alone passes
        let mut processed = vec![true; g.len];
        for day in 1..=14 {
            if let Some(lo) = hour().0.checked_sub(day * 288) {
                processed[lo..=lo + 11].fill(false);
            }
        }
        assert!(errors_evidence(&g, Some(&processed), (&calls, &failed), hour()).is_some());
    }

    fn view(silent: bool, expects: bool, live: bool) -> NodeView {
        NodeView {
            silent,
            expects_traffic: expects,
            live,
        }
    }

    #[test]
    fn a_silent_edge_points_at_the_service_that_stopped() {
        use SilentSide::{Client, Edge, Server};
        let live = view(false, true, true);
        let silent = view(true, true, false);
        // the called service stopped answering, the caller lives on
        assert_eq!(silence_side(live, silent), (Server, Some(Cause::Server)));
        // the called service is live: the caller stopped sending
        assert_eq!(silence_side(silent, live), (Client, Some(Cause::Client)));
        assert_eq!(silence_side(live, live), (Client, Some(Cause::Client)));
        // both silent, either without an expectation, or the called one idle and the caller too
        assert_eq!(silence_side(silent, silent), (Edge, None));
        assert_eq!(silence_side(view(false, false, true), silent), (Edge, None));
        assert_eq!(silence_side(live, view(true, false, false)), (Edge, None));
        let idle = view(false, true, false);
        assert_eq!(silence_side(idle, silent), (Edge, None));
    }

    #[test]
    fn a_dead_service_is_the_cause_when_its_caller_is_live() {
        // checkout calls payments; payments' node series and the edge both went quiet; checkout
        // still serves (its node series carries calls)
        let s = scope(
            vec![
                series("checkout", "payments", with_tail_zero(steady(20.0), 1)),
                busy_elsewhere(),
            ],
            vec![],
            vec![
                node("payments", with_tail_zero(steady(20.0), 1)),
                node("checkout", steady(20.0)),
            ],
        );
        let found = judge(&s, 0);
        assert_eq!(found.verdict, EdgeVerdict::Directed(Cause::Server));
        let silence = &found.evidence[0];
        assert_eq!(silence.silent, Some(SilentSide::Server));
        assert_eq!(silence.since, slice_start(&grid(), last()));
    }

    #[test]
    fn a_caller_that_stopped_sending_is_the_cause_when_the_called_service_is_live() {
        let s = scope(
            vec![
                series("job", "payments", with_tail_zero(steady(20.0), 1)),
                busy_elsewhere(),
            ],
            vec![],
            vec![node("payments", steady(20.0))],
        );
        let found = judge(&s, 0);
        assert_eq!(found.verdict, EdgeVerdict::Directed(Cause::Client));
        assert_eq!(found.evidence[0].silent, Some(SilentSide::Client));
    }

    #[test]
    fn a_silent_edge_into_a_leaf_callee_gives_no_direction() {
        // `db` has no node series and no calls out, so it has no expectation of its own
        let s = scope(
            vec![
                series("p", "db", with_tail_zero(steady(20.0), 1)),
                busy_elsewhere(),
            ],
            vec![],
            vec![node("p", steady(20.0))],
        );
        let found = judge(&s, 0);
        assert_eq!(found.verdict, EdgeVerdict::Undirected);
        assert_eq!(found.evidence[0].silent, Some(SilentSide::Edge));
    }

    #[test]
    fn a_caller_only_service_is_silent_when_its_calls_out_stop_whoever_calls_it() {
        let s = scope(
            vec![
                series("a", "b", steady(20.0)),
                series("b", "c", with_tail_zero(steady(20.0), 1)),
            ],
            vec![],
            vec![],
        );
        let states = scope_states(&s, wednesday(), FLUSH);
        let view = node_view(&s, &states, "b", last());
        assert!(view.silent && view.expects_traffic);
    }

    #[test]
    fn an_edge_that_is_not_silent_shows_no_silence() {
        let s = scope(
            vec![series("a", "b", steady(20.0))],
            vec![],
            vec![node("b", steady(20.0))],
        );
        assert_eq!(judge(&s, 0).verdict, EdgeVerdict::NoEvidence);
    }

    #[test]
    fn errors_set_the_direction_when_the_edge_is_silent_too() {
        // the edge failed 40% in the window, then went quiet: errors name the called service
        let mut calls = steady(20.0);
        let n = calls.len();
        calls[n - 1] = 0.0;
        let mut failed = vec![0.0; n];
        failed[n - 6..n - 1].fill(8.0);
        let s = scope(
            vec![series("job", "db", calls), busy_elsewhere()],
            vec![series("job", "db", failed)],
            vec![node("db", steady(20.0))],
        );
        let found = judge(&s, 0);
        assert_eq!(found.verdict, EdgeVerdict::Directed(Cause::Server));
        assert_eq!(found.evidence.len(), 2);
        // silence alone would have blamed the caller
        assert_eq!(found.evidence[1].silent, Some(SilentSide::Client));
    }

    #[test]
    fn a_stream_without_failures_gives_silence_and_never_error_evidence() {
        let s = scope(
            vec![
                series("job", "db", with_tail_zero(steady(20.0), 1)),
                busy_elsewhere(),
            ],
            vec![],
            vec![node("db", steady(20.0))],
        );
        let found = judge(&s, 0);
        assert!(found.evidence.iter().all(|e| e.failed.is_none()));
        assert_eq!(found.evidence.len(), 1);
    }

    #[test]
    fn a_quiet_stream_gives_no_silence_evidence() {
        // every edge of the stream is silent: tracing stopped, or all services did
        let s = scope(
            vec![
                series("a", "b", with_tail_zero(steady(20.0), 1)),
                series("b", "c", with_tail_zero(steady(20.0), 1)),
            ],
            vec![],
            vec![],
        );
        let states = scope_states(&s, wednesday(), FLUSH);
        assert_eq!(states.quiet_streams, [STREAM]);
        assert_eq!(judge(&s, 0).verdict, EdgeVerdict::NoEvidence);
    }

    #[test]
    fn silence_is_judged_at_the_streams_processed_time() {
        // the stream was processed up to 20 slices before the window's end; the tail has no calls
        let mut s = scope(
            vec![series("job", "db", with_tail_zero(steady(20.0), 20))],
            vec![],
            vec![node("db", steady(20.0))],
        );
        s.read
            .coverage
            .get_mut(STREAM)
            .unwrap()
            .iter_mut()
            .rev()
            .take(20)
            .for_each(|p| *p = false);
        assert_eq!(judge(&s, 0).verdict, EdgeVerdict::NoEvidence);
    }

    #[test]
    fn a_service_is_live_by_its_node_series_or_else_its_outgoing_edges() {
        let s = scope(
            vec![
                series("job", "x", with_tail_zero(steady(20.0), 1)),
                series("job", "y", tail(1, 5.0)),
                series("w", "y", steady(20.0)),
            ],
            vec![],
            vec![node("w", with_tail_zero(steady(20.0), 1))],
        );
        // `job` has no node series: its edge to y carried calls in the last slice
        assert!(s.is_live("job", last()));
        // `w` has a node series, silent now, though its edge carries calls
        assert!(!s.is_live("w", last()));
        assert!(!s.is_live("nobody", last()));
    }

    #[test]
    fn edges_between_skip_entry_edges_and_edges_that_never_carried_calls() {
        let mut entry = series("user", "a", steady(5.0));
        entry.client_type = "user".to_string();
        let s = scope(
            vec![
                series("a", "b", steady(5.0)),
                series("b", "a", tail(1, 1.0)),
                series("a", "c", steady(5.0)),
                series("b", "d", vec![0.0; grid().len]),
                entry,
            ],
            vec![],
            vec![],
        );
        let pairs = |a: &str, b: &str, last_idx: usize| -> Vec<(String, String)> {
            s.edges_between(a, b, last_idx)
                .iter()
                .map(|e| (e.key.client.clone(), e.key.server.clone()))
                .collect()
        };
        assert_eq!(pairs("a", "b", last()).len(), 2);
        // up to a slice before the last, the edge b -> a had not carried calls
        assert_eq!(
            pairs("a", "b", last() - 1),
            [("a".to_string(), "b".to_string())]
        );
        assert!(pairs("b", "d", last()).is_empty());
        assert!(pairs("user", "a", last()).is_empty());
    }

    #[test]
    fn the_read_splits_by_environment_and_stream_and_nodes_follow_envless_edges() {
        let mut in_prod = series("a", "b", steady(5.0));
        in_prod.key.agent_env = "prod".to_string();
        let mut elsewhere = series("a", "b", steady(5.0));
        elsewhere.key.trace_stream = "other".to_string();
        let read = RememberedRead {
            grid: grid(),
            edges: vec![series("a", "b", steady(5.0)), in_prod, elsewhere],
            nodes: vec![node("b", steady(5.0))],
            v4_only: true,
            coverage: BTreeMap::from([(STREAM.to_string(), vec![true; grid().len])]),
            stream_totals: BTreeMap::new(),
        }
        .with_edge_totals();
        let scopes = split_scopes(read, vec![]);
        let keys: Vec<_> = scopes.keys().cloned().collect();
        assert_eq!(
            keys,
            [
                (String::new(), "other".to_string()),
                (String::new(), STREAM.to_string()),
                ("prod".to_string(), STREAM.to_string()),
            ]
        );
        let envless = &scopes[&(String::new(), STREAM.to_string())];
        assert_eq!((envless.read.edges.len(), envless.read.nodes.len()), (1, 1));
        assert!(
            scopes[&("prod".to_string(), STREAM.to_string())]
                .read
                .nodes
                .is_empty()
        );
        assert!(
            scopes[&(String::new(), "other".to_string())]
                .read
                .coverage
                .is_empty()
        );
    }

    #[test]
    fn an_environment_scope_judges_its_nodes_by_their_edges() {
        let mut edge = series("a", "svc", with_tail_zero(steady(20.0), 1));
        edge.key.agent_env = "prod".to_string();
        let s = scope_in_env(edge);
        let states = scope_states(&s, wednesday(), FLUSH);
        let memory: &ItemMemory = &states.nodes["a"];
        assert_eq!(memory.state, Some(GraphState::Silent));
        assert_eq!(memory.expected.map(|e: Expected| e.window_minutes), Some(5));
    }

    fn scope_in_env(edge: EdgeSeries) -> ScopeData {
        let read = RememberedRead {
            grid: grid(),
            edges: vec![edge],
            nodes: vec![],
            v4_only: true,
            coverage: BTreeMap::from([(STREAM.to_string(), vec![true; grid().len])]),
            stream_totals: BTreeMap::new(),
        }
        .with_edge_totals();
        split_scopes(read, vec![])
            .remove(&("prod".to_string(), STREAM.to_string()))
            .unwrap()
    }
}
