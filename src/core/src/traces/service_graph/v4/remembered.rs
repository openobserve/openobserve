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

//! Remembered topology: fourteen days of 5-minute call slices and the silent and idle states
//! they give. Pure functions over plain data; the reads live in `read.rs`.

use std::collections::{BTreeMap, BTreeSet, HashMap};

use chrono::{DateTime, Datelike};
use config::meta::service_graph::{Expected, GraphState, ItemMemory, MetricEdge, MetricNode};

use super::resolve::CLIENT_TYPE_USER;

pub const SLICE_SECS: i64 = 300;
const SLICE_MICROS: i64 = SLICE_SECS * 1_000_000;
const DAY_MICROS: i64 = 24 * 3600 * 1_000_000;
const SLICES_PER_DAY: usize = 288;
const MINUTES_PER_SLICE: u32 = 5;
const LOOKBACK_DAYS: usize = 14;
/// An hour more than the lookback, so the longest window ending fourteen days ago has its slices.
const EXTRA_SLICES: usize = 12;
const SILENCE_WINDOWS: [u32; 3] = [5, 15, 60];
const MIN_EXPECTED_CALLS: f64 = 10.0;
const WEEKDAY_SAMPLES: usize = 10;
const WEEKEND_SAMPLES: usize = 4;
const MIN_WEEKDAY_SAMPLES: usize = 3;
const MIN_WEEKEND_SAMPLES: usize = 2;

/// Slice `i` covers `(slice_end(i) - 5 min, slice_end(i)]`; every end is a multiple of 5 minutes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Grid {
    /// Microseconds; the end of slice 0.
    pub start: i64,
    pub len: usize,
}

impl Grid {
    /// The grid of the fourteen-day read whose last slice ends at `end`, aligned down.
    pub fn ending_at(end: i64) -> Self {
        Self::reaching_back(end, None)
    }

    /// `ending_at`, reaching back fourteen days before `baseline_from` when that is earlier than
    /// the usual grid's start, so every baseline day of an evidence window from then is in it.
    pub fn reaching_back(end: i64, baseline_from: Option<i64>) -> Self {
        let usual = LOOKBACK_DAYS * SLICES_PER_DAY + EXTRA_SLICES + 1;
        let last = end - end.rem_euclid(SLICE_MICROS);
        let wanted = baseline_from.map_or(0, |from| {
            let behind = last - (from - LOOKBACK_DAYS as i64 * DAY_MICROS);
            (behind.max(0) + SLICE_MICROS - 1) as usize / SLICE_MICROS as usize + 1
        });
        let len = usual.max(wanted);
        Self {
            start: last - (len as i64 - 1) * SLICE_MICROS,
            len,
        }
    }

    /// The last `n` slices, on the same slice ends.
    pub fn tail(&self, n: usize) -> Self {
        let len = n.min(self.len);
        Self {
            start: self.slice_end(self.len - len),
            len,
        }
    }

    pub fn end(&self) -> i64 {
        self.slice_end(self.len - 1)
    }

    pub fn slice_end(&self, i: usize) -> i64 {
        self.start + i as i64 * SLICE_MICROS
    }

    /// `None` for a timestamp off the grid.
    pub fn index_of(&self, ts: i64) -> Option<usize> {
        let offset = ts.checked_sub(self.start)?;
        let on_grid = offset >= 0 && offset % SLICE_MICROS == 0;
        on_grid
            .then_some((offset / SLICE_MICROS) as usize)
            .filter(|i| *i < self.len)
    }

    /// The slices whose end lies in `(from, to]`; none when no slice of the grid does.
    pub fn slices_between(&self, from: i64, to: i64) -> Option<(usize, usize)> {
        if to < self.start {
            return None;
        }
        let hi = (((to - self.start) / SLICE_MICROS) as usize).min(self.len - 1);
        let lo = if from < self.start {
            0
        } else {
            ((from - self.start) / SLICE_MICROS) as usize + 1
        };
        (lo <= hi).then_some((lo, hi))
    }

    /// The slice `ts` falls in, clamped to the grid.
    pub fn floor_index(&self, ts: i64) -> usize {
        let offset = (ts - self.start).max(0) / SLICE_MICROS;
        (offset as usize).min(self.len - 1)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub struct EdgeKey {
    pub trace_stream: String,
    pub agent_env: String,
    pub client: String,
    pub server: String,
}

/// Calls per slice of one edge key, with the types of its latest variant.
#[derive(Clone, Debug, PartialEq)]
pub struct EdgeSeries {
    pub key: EdgeKey,
    pub client_type: String,
    pub connection_type: String,
    pub calls: Vec<f64>,
}

impl EdgeSeries {
    pub fn is_entry(&self) -> bool {
        self.client_type == CLIENT_TYPE_USER
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct NodeSeries {
    pub trace_stream: String,
    pub server: String,
    pub calls: Vec<f64>,
}

/// What the fourteen-day read returned; slices hold rounded call counts, absent points as zero.
#[derive(Clone, Debug, PartialEq)]
pub struct RememberedRead {
    pub grid: Grid,
    pub edges: Vec<EdgeSeries>,
    pub nodes: Vec<NodeSeries>,
    /// False when the org had no v4 output and the collector series were read.
    pub v4_only: bool,
    /// Per trace stream, whether each slice was processed by the rollup.
    pub coverage: BTreeMap<String, Vec<bool>>,
    /// Per trace stream, the calls of every service and environment, whatever the read narrowed
    /// to; only for streams the last hour did not show busy, since a busy one cannot read quiet.
    pub stream_totals: BTreeMap<String, Vec<f64>>,
}

impl RememberedRead {
    /// The last slice up to `upto` that carried calls in a processed window, inside the fourteen
    /// days ending there; the grid's extra hour feeds baselines only.
    pub fn last_seen_slice(&self, stream: &str, calls: &[f64], upto: usize) -> Option<usize> {
        let lo = (upto + 1).saturating_sub(LOOKBACK_DAYS * SLICES_PER_DAY);
        let processed = self.coverage.get(stream);
        let upto = upto.min(calls.len().checked_sub(1)?);
        (lo..=upto)
            .rev()
            .find(|i| calls[*i] > 0.0 && processed.is_none_or(|flags| flags[*i]))
    }

    /// The stream totals a read of exactly these edges would have.
    #[cfg(test)]
    pub fn with_edge_totals(mut self) -> Self {
        for e in &self.edges {
            let total = self
                .stream_totals
                .entry(e.key.trace_stream.clone())
                .or_insert_with(|| vec![0.0; self.grid.len]);
            total.iter_mut().zip(&e.calls).for_each(|(t, c)| *t += c);
        }
        self
    }

    /// Whether the series was seen in the fourteen days ending at the read's end.
    pub fn is_seen(&self, stream: &str, calls: &[f64]) -> bool {
        self.last_seen_slice(stream, calls, self.grid.len - 1)
            .is_some()
    }
}

/// States by name, pair and key; keys carry the scope a link's evidence is picked from.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct RememberedStates {
    pub nodes: BTreeMap<String, ItemMemory>,
    /// By `(client, server)`; entry edges are never drawn, so they have no state.
    pub edges: BTreeMap<(String, String), ItemMemory>,
    pub edge_keys: BTreeMap<EdgeKey, ItemMemory>,
    pub quiet_streams: Vec<String>,
}

/// One series judged at its stream's reference time.
#[derive(Clone, Copy)]
struct Member<'a> {
    grid: &'a Grid,
    calls: &'a [f64],
    /// `None` for a stream with no coverage series (collector series), which never reads silent.
    processed: Option<&'a [bool]>,
    ref_idx: usize,
    first_seen: Option<usize>,
}

impl<'a> Member<'a> {
    /// `None` when a named stream has no processed slice or no coverage, so nothing can be said.
    fn new(
        read: &'a RememberedRead,
        stream: &str,
        calls: &'a [f64],
        cap_idx: usize,
    ) -> Option<Self> {
        let processed = read.coverage.get(stream).map(Vec::as_slice);
        let ref_idx = match processed {
            Some(flags) => flags.get(..=cap_idx)?.iter().rposition(|p| *p)?,
            None if stream.is_empty() => cap_idx,
            None => return None,
        };
        Some(Self {
            grid: &read.grid,
            calls,
            processed,
            ref_idx,
            first_seen: calls.iter().position(|c| *c > 0.0),
        })
    }

    fn all_processed(&self, lo: usize, hi: usize) -> bool {
        self.processed
            .is_none_or(|flags| flags[lo..=hi].iter().all(|p| *p))
    }

    /// The slices of a window of `minutes` ending at `end`; `None` when it reaches before the read.
    fn window_ending_at(end: usize, minutes: u32) -> Option<(usize, usize)> {
        let slices = (minutes / MINUTES_PER_SLICE) as usize;
        Some(((end + 1).checked_sub(slices)?, end))
    }

    fn calls_in_window(&self, minutes: u32) -> Option<f64> {
        let (lo, hi) = Self::window_ending_at(self.ref_idx, minutes)?;
        Some(self.calls[lo..=hi].iter().sum())
    }

    /// Lower median of the window's calls on earlier days of the reference time's type.
    fn expected_calls(&self, minutes: u32) -> Option<f64> {
        let first_seen = self.first_seen?;
        let (wanted, needed) = samples_wanted(self.grid.slice_end(self.ref_idx));
        let mut sums = Vec::with_capacity(wanted);
        for (lo, hi) in same_type_windows(self.grid, self.ref_idx, minutes) {
            if hi >= first_seen && self.all_processed(lo, hi) {
                sums.push(self.calls[lo..=hi].iter().sum::<f64>());
            }
            if sums.len() == wanted {
                break;
            }
        }
        lower_median(sums, needed)
    }

    /// The shortest window expected to carry enough calls; none without coverage.
    fn silence_window(&self) -> Option<Expected> {
        self.processed?;
        SILENCE_WINDOWS.into_iter().find_map(|minutes| {
            let calls = self.expected_calls(minutes)?;
            (calls >= MIN_EXPECTED_CALLS).then_some(Expected {
                window_minutes: minutes,
                calls,
            })
        })
    }

    /// No calls in a fully processed window; a window with an unprocessed slice is not silent.
    fn silent_in(&self, minutes: u32) -> bool {
        let Some((lo, hi)) = Self::window_ending_at(self.ref_idx, minutes) else {
            return false;
        };
        self.processed.is_some()
            && self.all_processed(lo, hi)
            && self.calls[lo..=hi].iter().all(|c| *c == 0.0)
    }

    fn last_slice_empty(&self) -> bool {
        self.all_processed(self.ref_idx, self.ref_idx) && self.calls[self.ref_idx] == 0.0
    }
}

/// The read's series judged at one time, each stream at its own reference time.
struct Judge<'a> {
    read: &'a RememberedRead,
    cap: usize,
    edges: Vec<Option<Member<'a>>>,
    nodes: Vec<Option<Member<'a>>>,
    flush_secs: i64,
}

impl<'a> Judge<'a> {
    fn new(read: &'a RememberedRead, at: i64, flush_secs: i64) -> Self {
        let cap = read.grid.floor_index(at);
        Self {
            read,
            cap,
            edges: read
                .edges
                .iter()
                .map(|e| Member::new(read, &e.key.trace_stream, &e.calls, cap))
                .collect(),
            nodes: read
                .nodes
                .iter()
                .map(|n| Member::new(read, &n.trace_stream, &n.calls, cap))
                .collect(),
            flush_secs,
        }
    }

    fn edge_memory(&self, idx: &[usize]) -> ItemMemory {
        self.memory(&Evidence {
            nodes: vec![],
            edges: idx.to_vec(),
        })
    }

    /// Per trace stream, the node series when it has one, else the calls out of the name, else
    /// with `with_inbound` the calls into it; an environment filter skips node series, which carry
    /// no environment.
    fn name_evidence(
        &self,
        groups: &Groups,
        name: &str,
        (env_scoped, with_inbound): (bool, bool),
    ) -> Evidence {
        let nodes: Vec<usize> = groups
            .node_series
            .get(name)
            .filter(|_| !env_scoped)
            .cloned()
            .unwrap_or_default();
        let served: BTreeSet<&str> = nodes
            .iter()
            .map(|i| self.read.nodes[*i].trace_stream.as_str())
            .collect();
        let stream_of = |i: &usize| self.read.edges[*i].key.trace_stream.as_str();
        let unserved = |m: &HashMap<&str, Vec<usize>>| -> Vec<usize> {
            let all = m.get(name).into_iter().flatten().copied();
            all.filter(|i| !served.contains(stream_of(i))).collect()
        };
        let outgoing = unserved(&groups.outgoing);
        let with_outgoing: BTreeSet<&str> = outgoing.iter().map(stream_of).collect();
        let inbound = unserved(&groups.inbound)
            .into_iter()
            .filter(|i| with_inbound && !with_outgoing.contains(stream_of(i)));
        let edges = outgoing.iter().copied().chain(inbound);
        Evidence {
            nodes,
            edges: edges.collect::<BTreeSet<usize>>().into_iter().collect(),
        }
    }

    fn memory(&self, evidence: &Evidence) -> ItemMemory {
        let read = self.read;
        let series = evidence
            .nodes
            .iter()
            .map(|i| (read.nodes[*i].trace_stream.as_str(), &read.nodes[*i].calls))
            .chain(evidence.edges.iter().map(|i| {
                (
                    read.edges[*i].key.trace_stream.as_str(),
                    &read.edges[*i].calls,
                )
            }));
        let last_seen = series
            .filter_map(|(stream, calls)| read.last_seen_slice(stream, calls, self.cap))
            .max()
            .map(|i| read.grid.slice_end(i));
        let members: Vec<Member> = evidence
            .nodes
            .iter()
            .filter_map(|i| self.nodes[*i])
            .chain(evidence.edges.iter().filter_map(|i| self.edges[*i]))
            .collect();
        let (state, expected) = merge(&members, self.flush_secs);
        ItemMemory {
            state,
            last_seen,
            expected,
            ..Default::default()
        }
    }
}

/// Indexes into the read's node and edge series that speak for one drawn item.
struct Evidence {
    nodes: Vec<usize>,
    edges: Vec<usize>,
}

/// Indexes into the read's edges and nodes, by drawn name and pair.
struct Groups<'a> {
    pairs: BTreeMap<(String, String), Vec<usize>>,
    inbound: HashMap<&'a str, Vec<usize>>,
    outgoing: HashMap<&'a str, Vec<usize>>,
    node_series: HashMap<&'a str, Vec<usize>>,
}

impl<'a> Groups<'a> {
    fn new(read: &'a RememberedRead) -> Self {
        let mut groups = Self {
            pairs: BTreeMap::new(),
            inbound: HashMap::new(),
            outgoing: HashMap::new(),
            node_series: HashMap::new(),
        };
        for (i, e) in read.edges.iter().enumerate() {
            groups.inbound.entry(&e.key.server).or_default().push(i);
            if e.is_entry() {
                continue;
            }
            groups.outgoing.entry(&e.key.client).or_default().push(i);
            groups
                .pairs
                .entry((e.key.client.clone(), e.key.server.clone()))
                .or_default()
                .push(i);
        }
        for (i, n) in read.nodes.iter().enumerate() {
            groups.node_series.entry(&n.server).or_default().push(i);
        }
        groups
    }

    fn names(&self) -> BTreeSet<&'a str> {
        [&self.inbound, &self.outgoing, &self.node_series]
            .into_iter()
            .flat_map(|m| m.keys().copied())
            .collect()
    }
}

/// Whether each slice holds all the window ends the rollup writes for flush interval `flush_secs`.
pub fn processed_slices(counts: &[f64], grid: &Grid, flush_secs: i64) -> Vec<bool> {
    let flush = flush_secs.max(1);
    (0..grid.len)
        .map(|i| {
            let t = grid.slice_end(i).div_euclid(1_000_000);
            let needed = t.div_euclid(flush) - (t - SLICE_SECS).div_euclid(flush);
            counts.get(i).copied().unwrap_or(0.0) >= needed as f64
        })
        .collect()
}

/// Silent and idle states at `at`, each stream judged at its own reference time. `env_scoped`
/// skips node series; on a narrowed read, a node outside `around` read through edges gets none.
/// A name with no node series and no outgoing edges takes its state from the edges into it.
pub fn compute_states(
    read: &RememberedRead,
    at: i64,
    flush_secs: i64,
    env_scoped: bool,
    around: Option<&[String]>,
) -> RememberedStates {
    states_of(read, at, flush_secs, (env_scoped, around), true)
}

/// The states of `compute_states` with a service judged only by its node series or outgoing
/// edges: a callee known from the calls into it has no expectation of its own. The merged state
/// per `(client, server)` pair is left out; it is only drawn.
pub fn compute_service_states(
    read: &RememberedRead,
    at: i64,
    flush_secs: i64,
    env_scoped: bool,
) -> RememberedStates {
    states_of(read, at, flush_secs, (env_scoped, None), false)
}

/// Edges that carried calls, one per series, as zero-traffic `MetricEdge`s.
pub fn seen_edges(read: &RememberedRead) -> Vec<MetricEdge> {
    read.edges
        .iter()
        .filter(|e| read.is_seen(&e.key.trace_stream, &e.calls))
        .map(|e| MetricEdge {
            client: e.key.client.clone(),
            client_type: e.client_type.clone(),
            server: e.key.server.clone(),
            connection_type: e.connection_type.clone(),
            streams: vec![(e.key.trace_stream.clone(), 0.0)],
            ..Default::default()
        })
        .collect()
}

/// Node series that carried calls, as zero-traffic `MetricNode`s.
pub fn seen_nodes(read: &RememberedRead) -> Vec<MetricNode> {
    read.nodes
        .iter()
        .filter(|n| read.is_seen(&n.trace_stream, &n.calls))
        .map(|n| MetricNode {
            server: n.server.clone(),
            streams: vec![(n.trace_stream.clone(), 0.0)],
            ..Default::default()
        })
        .collect()
}

/// Samples an expectation at `ref_end` takes, and the fewest it needs: of its day's type.
pub fn samples_wanted(ref_end: i64) -> (usize, usize) {
    if is_weekday(ref_end) {
        (WEEKDAY_SAMPLES, MIN_WEEKDAY_SAMPLES)
    } else {
        (WEEKEND_SAMPLES, MIN_WEEKEND_SAMPLES)
    }
}

/// The windows of `minutes` ending at slice `ref_idx`'s time of day on earlier days of its type,
/// newest first, while they lie inside the read.
pub fn same_type_windows(
    grid: &Grid,
    ref_idx: usize,
    minutes: u32,
) -> impl Iterator<Item = (usize, usize)> + '_ {
    let ref_end = grid.slice_end(ref_idx);
    let weekday = is_weekday(ref_end);
    (1..=LOOKBACK_DAYS)
        .map_while(move |day| {
            let end = ref_idx.checked_sub(day * SLICES_PER_DAY)?;
            let (lo, hi) = Member::window_ending_at(end, minutes)?;
            Some((day, lo, hi))
        })
        .filter(move |(day, ..)| is_weekday(ref_end - *day as i64 * DAY_MICROS) == weekday)
        .map(|(_, lo, hi)| (lo, hi))
}

/// The slice a stream is judged at when viewed at `at`: its last processed slice no later than
/// `at`; none when it has coverage but no processed slice.
pub fn reference_slice(read: &RememberedRead, stream: &str, at: i64) -> Option<usize> {
    let cap = read.grid.floor_index(at);
    Member::new(read, stream, &[], cap).map(|m| m.ref_idx)
}

/// `drawn` adds what only the drawn graph shows: the merged state of each `(client, server)`
/// pair, and a callee's state from the calls into it.
fn states_of(
    read: &RememberedRead,
    at: i64,
    flush_secs: i64,
    (env_scoped, around): (bool, Option<&[String]>),
    drawn: bool,
) -> RememberedStates {
    let judge = Judge::new(read, at, flush_secs);
    let groups = Groups::new(read);
    let mut states = RememberedStates::default();
    if counts_every_slice(flush_secs) {
        states.quiet_streams = quiet_streams(read, judge.cap);
    }
    for (i, e) in read.edges.iter().enumerate() {
        states
            .edge_keys
            .insert(e.key.clone(), judge.edge_memory(&[i]));
    }
    if drawn {
        for (pair, idx) in &groups.pairs {
            states.edges.insert(pair.clone(), judge.edge_memory(idx));
        }
    }
    for name in groups.names() {
        let evidence = judge.name_evidence(&groups, name, (env_scoped, drawn));
        let outside = around.is_some_and(|names| !names.iter().any(|n| n == name));
        if outside && !evidence.edges.is_empty() {
            continue;
        }
        states
            .nodes
            .insert(name.to_string(), judge.memory(&evidence));
    }
    states
}

/// Whether every slice holds two marks of the rollup's counters at least, which `increase` needs
/// to read a slice's calls; with fewer, a busy slice reads as no calls.
fn counts_every_slice(flush_secs: i64) -> bool {
    flush_secs.saturating_mul(2) <= SLICE_SECS
}

fn is_weekday(ts_micros: i64) -> bool {
    DateTime::from_timestamp_micros(ts_micros)
        .is_some_and(|t| t.weekday().num_days_from_monday() < 5)
}

/// The lower median, or `None` with fewer than `needed` samples.
fn lower_median(mut samples: Vec<f64>, needed: usize) -> Option<f64> {
    if samples.len() < needed {
        return None;
    }
    samples.sort_by(f64::total_cmp);
    Some(samples[(samples.len() - 1) / 2])
}

/// Merges the members of one drawn name or pair: silent only when every member that expects
/// traffic is silent and none carries calls in the widest silence window.
fn merge(members: &[Member], flush_secs: i64) -> (Option<GraphState>, Option<Expected>) {
    if !counts_every_slice(flush_secs) {
        return (None, None);
    }
    let own: Vec<Option<Expected>> = members.iter().map(Member::silence_window).collect();
    let widest = own.iter().flatten().map(|e| e.window_minutes).max();
    let expected = widest.map(|minutes| Expected {
        window_minutes: minutes,
        calls: members
            .iter()
            .filter_map(|m| m.expected_calls(minutes))
            .sum(),
    });
    let silent = widest.is_some_and(|minutes| {
        members.iter().zip(&own).all(|(m, own)| {
            own.is_none_or(|e| m.silent_in(e.window_minutes))
                && m.calls_in_window(minutes).is_none_or(|c| c == 0.0)
        })
    });
    let idle = !members.is_empty() && members.iter().all(Member::last_slice_empty);
    let state = if silent {
        Some(GraphState::Silent)
    } else {
        idle.then_some(GraphState::Idle)
    };
    (state, expected)
}

/// Streams with no calls in the 5 minutes before their reference time while expected to carry
/// at least the silence minimum, by the stream's total over every service and environment.
fn quiet_streams(read: &RememberedRead, cap: usize) -> Vec<String> {
    read.stream_totals
        .iter()
        .filter(|(stream, calls)| {
            Member::new(read, stream, calls, cap).is_some_and(|m| {
                m.processed.is_some()
                    && m.last_slice_empty()
                    && m.expected_calls(MINUTES_PER_SLICE)
                        .is_some_and(|c| c >= MIN_EXPECTED_CALLS)
            })
        })
        .map(|(stream, _)| stream.to_string())
        .collect()
}

#[cfg(test)]
mod tests {
    use chrono::{TimeZone, Utc};

    use super::*;

    const STREAM: &str = "traces";

    /// A Wednesday; the ten days before it that are weekdays are d = 1, 2, 5..=9, 12..=14.
    fn wednesday() -> i64 {
        Utc.with_ymd_and_hms(2026, 12, 9, 12, 0, 0)
            .unwrap()
            .timestamp_micros()
    }

    /// A Saturday; the four weekend days before it are d = 6, 7, 13, 14.
    fn saturday() -> i64 {
        Utc.with_ymd_and_hms(2026, 12, 5, 12, 0, 0)
            .unwrap()
            .timestamp_micros()
    }

    fn last(grid: &Grid) -> usize {
        grid.len - 1
    }

    fn steady(grid: &Grid, per_slice: f64) -> Vec<f64> {
        vec![per_slice; grid.len]
    }

    /// Zero everywhere except the same time of day on the given days back from the last slice.
    fn on_days(grid: &Grid, days: &[(usize, f64)]) -> Vec<f64> {
        let mut calls = vec![0.0; grid.len];
        for (day, v) in days {
            calls[last(grid) - day * SLICES_PER_DAY] = *v;
        }
        calls
    }

    fn edge_series(stream: &str, client: &str, server: &str, calls: Vec<f64>) -> EdgeSeries {
        EdgeSeries {
            key: EdgeKey {
                trace_stream: stream.to_string(),
                agent_env: String::new(),
                client: client.to_string(),
                server: server.to_string(),
            },
            client_type: String::new(),
            connection_type: String::new(),
            calls,
        }
    }

    fn node_series(stream: &str, server: &str, calls: Vec<f64>) -> NodeSeries {
        NodeSeries {
            trace_stream: stream.to_string(),
            server: server.to_string(),
            calls,
        }
    }

    fn read_of(end: i64, edges: Vec<EdgeSeries>, nodes: Vec<NodeSeries>) -> RememberedRead {
        read_on(Grid::ending_at(end), edges, nodes)
    }

    fn read_of_grid(grid: Grid, edges: Vec<EdgeSeries>) -> RememberedRead {
        read_on(grid, edges, vec![])
    }

    fn read_on(grid: Grid, edges: Vec<EdgeSeries>, nodes: Vec<NodeSeries>) -> RememberedRead {
        RememberedRead {
            grid,
            edges,
            nodes,
            v4_only: true,
            coverage: BTreeMap::from([(STREAM.to_string(), vec![true; grid.len])]),
            stream_totals: BTreeMap::new(),
        }
        .with_edge_totals()
    }

    fn states(read: &RememberedRead) -> RememberedStates {
        compute_states(read, read.grid.end(), 60, false, None)
    }

    fn zero_tail(mut calls: Vec<f64>, slices: usize) -> Vec<f64> {
        let n = calls.len();
        calls[n - slices..].fill(0.0);
        calls
    }

    fn pair_state(s: &RememberedStates, client: &str, server: &str) -> ItemMemory {
        s.edges[&(client.to_string(), server.to_string())].clone()
    }

    #[test]
    fn grid_is_aligned_and_spans_fourteen_days_and_an_hour() {
        let end = wednesday() + 123_456;
        let grid = Grid::ending_at(end);
        assert_eq!(grid.end(), wednesday());
        assert_eq!(grid.len, 14 * 288 + 12 + 1);
        assert_eq!(
            grid.end() - grid.start,
            (14 * 24 * 60 + 60) * 60 * 1_000_000
        );
        assert_eq!(grid.index_of(grid.end()), Some(grid.len - 1));
        assert_eq!(grid.index_of(grid.start), Some(0));
        assert_eq!(grid.index_of(grid.start + 1), None);
        assert_eq!(grid.index_of(grid.end() + SLICE_MICROS), None);
    }

    #[test]
    fn a_grid_reaches_back_fourteen_days_before_the_earliest_baseline_time() {
        let end = wednesday();
        let five_hours = 5 * 3600 * 1_000_000;
        let from = end - five_hours;
        let long = Grid::reaching_back(end, Some(from));
        assert_eq!(long.end(), end);
        assert!(long.start <= from - 14 * DAY_MICROS);
        assert!(long.start + SLICE_MICROS > from - 14 * DAY_MICROS);
        // a later start, or none, keeps the usual grid
        assert_eq!(Grid::reaching_back(end, None), Grid::ending_at(end));
        let later = Grid::reaching_back(end, Some(end - 1_000_000));
        assert_eq!(later, Grid::ending_at(end));
    }

    #[test]
    fn what_was_seen_stays_inside_fourteen_days_on_a_longer_grid() {
        let end = wednesday();
        let grid = Grid::reaching_back(end, Some(end - 5 * 3600 * 1_000_000));
        let old = on_days(&grid, &[(14, 20.0)]);
        let recent = on_days(&grid, &[(13, 20.0)]);
        let read = read_of_grid(grid, vec![edge_series(STREAM, "a", "b", old)]);
        assert!(!read.is_seen(STREAM, &read.edges[0].calls));
        let read = read_of_grid(grid, vec![edge_series(STREAM, "a", "b", recent)]);
        assert!(read.is_seen(STREAM, &read.edges[0].calls));
    }

    #[test]
    fn slices_between_takes_the_slice_ends_in_a_left_open_span() {
        let grid = Grid::ending_at(wednesday());
        let end = grid.end();
        let at = |slices_back: i64| end - slices_back * SLICE_MICROS;
        assert_eq!(
            grid.slices_between(at(3), at(0)),
            Some((grid.len - 3, grid.len - 1))
        );
        // an off-grid start keeps the slice that ends after it
        assert_eq!(
            grid.slices_between(at(3) + 1, at(0) - 1),
            Some((grid.len - 3, grid.len - 2))
        );
        assert_eq!(grid.slices_between(at(1), at(1)), None);
        assert_eq!(grid.slices_between(end, end + SLICE_MICROS), None);
        assert_eq!(
            grid.slices_between(grid.start - SLICE_MICROS, grid.start),
            Some((0, 0))
        );
        assert_eq!(grid.slices_between(0, grid.start - 1), None);
    }

    #[test]
    fn same_type_windows_walk_back_over_days_of_the_same_type() {
        let grid = Grid::ending_at(wednesday());
        let ref_idx = last(&grid);
        let days: Vec<usize> = same_type_windows(&grid, ref_idx, 15)
            .map(|(lo, hi)| {
                assert_eq!(hi - lo, 2);
                (ref_idx - hi) / SLICES_PER_DAY
            })
            .collect();
        assert_eq!(days, [1, 2, 5, 6, 7, 8, 9, 12, 13, 14]);
        let saturday = Grid::ending_at(saturday());
        let days: Vec<usize> = same_type_windows(&saturday, last(&saturday), 5)
            .map(|(_, hi)| (last(&saturday) - hi) / SLICES_PER_DAY)
            .collect();
        assert_eq!(days, [6, 7, 13, 14]);
    }

    #[test]
    fn the_reference_slice_is_the_last_processed_one_no_later_than_the_view() {
        let grid = Grid::ending_at(wednesday());
        let mut read = read_of(wednesday(), vec![], vec![]);
        assert_eq!(
            reference_slice(&read, STREAM, wednesday()),
            Some(last(&grid))
        );
        read.coverage.get_mut(STREAM).unwrap()[last(&grid) - 4..].fill(false);
        assert_eq!(
            reference_slice(&read, STREAM, wednesday()),
            Some(last(&grid) - 5)
        );
        assert_eq!(
            reference_slice(&read, STREAM, wednesday() - 10 * SLICE_MICROS),
            Some(last(&grid) - 10)
        );
        read.coverage.get_mut(STREAM).unwrap().fill(false);
        assert_eq!(reference_slice(&read, STREAM, wednesday()), None);
        assert_eq!(reference_slice(&read, "uncovered", wednesday()), None);
        assert_eq!(reference_slice(&read, "", wednesday()), Some(last(&grid)));
    }

    #[test]
    fn a_slice_is_processed_when_it_holds_every_window_end() {
        let grid = Grid::ending_at(600 * 1_000_000);
        let counts = |last: f64, prev: f64| {
            let mut c = vec![0.0; grid.len];
            c[grid.len - 1] = last;
            c[grid.len - 2] = prev;
            c
        };
        // 60 s windows: five ends per 300 s slice
        let flags = processed_slices(&counts(5.0, 4.0), &grid, 60);
        assert!(flags[grid.len - 1]);
        assert!(!flags[grid.len - 2]);
        // 120 s windows: slice ending at 600 s holds 3 ends, the one ending at 300 s holds 2
        let flags = processed_slices(&counts(3.0, 2.0), &grid, 120);
        assert!(flags[grid.len - 1] && flags[grid.len - 2]);
        let flags = processed_slices(&counts(2.0, 2.0), &grid, 120);
        assert!(!flags[grid.len - 1] && flags[grid.len - 2]);
    }

    #[test]
    fn expected_calls_is_the_fifth_lowest_of_ten_weekdays() {
        let grid = Grid::ending_at(wednesday());
        let days = [1, 2, 5, 6, 7, 8, 9, 12, 13, 14];
        let values = [100.0, 30.0, 70.0, 10.0, 90.0, 50.0, 20.0, 80.0, 40.0, 60.0];
        let calls = on_days(&grid, &days.into_iter().zip(values).collect::<Vec<_>>());
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let expected = states(&read).edge_keys.values().next().unwrap().expected;
        assert_eq!(
            expected,
            Some(Expected {
                window_minutes: 5,
                calls: 50.0
            })
        );
    }

    #[test]
    fn expected_calls_is_the_second_lowest_of_four_weekend_days() {
        let grid = Grid::ending_at(saturday());
        let days = [(6, 40.0), (7, 10.0), (13, 30.0), (14, 20.0)];
        let calls = on_days(&grid, &days);
        let read = read_of(
            saturday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let expected = states(&read).edge_keys.values().next().unwrap().expected;
        assert_eq!(expected.map(|e| e.calls), Some(20.0));
    }

    #[test]
    fn weekend_days_do_not_feed_a_weekday_expectation() {
        let grid = Grid::ending_at(wednesday());
        let weekend_only = [(3, 50.0), (4, 50.0), (10, 50.0), (11, 50.0)];
        let calls = on_days(&grid, &weekend_only);
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        assert_eq!(
            states(&read).edge_keys.values().next().unwrap().expected,
            None
        );
    }

    #[test]
    fn fewer_than_three_weekdays_or_two_weekend_days_give_no_expectation() {
        let weekday = on_days(&Grid::ending_at(wednesday()), &[(1, 50.0), (2, 50.0)]);
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", weekday)],
            vec![],
        );
        assert_eq!(
            states(&read).edge_keys.values().next().unwrap().expected,
            None
        );

        let weekend = on_days(&Grid::ending_at(saturday()), &[(6, 50.0)]);
        let read = read_of(
            saturday(),
            vec![edge_series(STREAM, "a", "b", weekend)],
            vec![],
        );
        assert_eq!(
            states(&read).edge_keys.values().next().unwrap().expected,
            None
        );
    }

    #[test]
    fn days_before_the_key_first_appears_do_not_count() {
        let grid = Grid::ending_at(wednesday());
        // first seen on d = 5; the zeros of d = 6..=14 must not drag the median to zero
        let calls = on_days(&grid, &[(1, 30.0), (2, 10.0), (5, 20.0)]);
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let expected = states(&read).edge_keys.values().next().unwrap().expected;
        assert_eq!(expected.map(|e| e.calls), Some(20.0));
    }

    #[test]
    fn a_day_with_an_unprocessed_slice_does_not_count() {
        let grid = Grid::ending_at(wednesday());
        let days = [1, 2, 5, 6, 7, 8, 9, 12, 13, 14];
        let calls = on_days(
            &grid,
            &days.into_iter().map(|d| (d, 20.0)).collect::<Vec<_>>(),
        );
        let mut read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let flags = read.coverage.get_mut(STREAM).unwrap();
        for day in [1, 2, 5, 6, 7, 8, 9, 12] {
            flags[last(&grid) - day * SLICES_PER_DAY] = false;
        }
        // two weekdays left of the three needed
        assert_eq!(
            states(&read).edge_keys.values().next().unwrap().expected,
            None
        );
    }

    #[test]
    fn silence_window_is_the_shortest_expected_to_carry_ten_calls() {
        let grid = Grid::ending_at(wednesday());
        let window = |per_slice: f64| {
            let read = read_of(
                wednesday(),
                vec![edge_series(STREAM, "a", "b", steady(&grid, per_slice))],
                vec![],
            );
            states(&read)
                .edge_keys
                .values()
                .next()
                .unwrap()
                .expected
                .map(|e| (e.window_minutes, e.calls))
        };
        assert_eq!(window(12.0), Some((5, 12.0)));
        assert_eq!(window(4.0), Some((15, 12.0)));
        assert_eq!(window(1.0), Some((60, 12.0)));
        assert_eq!(window(0.5), None);
    }

    #[test]
    fn an_expecting_key_with_no_calls_in_its_window_reads_silent() {
        let grid = Grid::ending_at(wednesday());
        let calls = zero_tail(steady(&grid, 20.0), 1);
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!(item.state, Some(GraphState::Silent));
        assert_eq!(item.last_seen, Some(read.grid.slice_end(last(&grid) - 1)));
    }

    #[test]
    fn a_key_with_calls_now_has_no_state() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", steady(&grid, 20.0))],
            vec![],
        );
        assert_eq!(pair_state(&states(&read), "a", "b").state, None);
    }

    #[test]
    fn the_silence_window_must_be_empty_not_just_the_last_slice() {
        let grid = Grid::ending_at(wednesday());
        // 15-minute window (4 calls a slice); calls two slices back keep it from reading silent
        let mut calls = steady(&grid, 4.0);
        calls[last(&grid)] = 0.0;
        calls[last(&grid) - 1] = 0.0;
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!(item.state, Some(GraphState::Idle));
        assert_eq!(item.expected.map(|e| e.window_minutes), Some(15));
    }

    #[test]
    fn a_key_expected_under_ten_calls_an_hour_is_idle_never_silent() {
        let grid = Grid::ending_at(wednesday());
        let calls = zero_tail(steady(&grid, 0.5), 3);
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!(item.state, Some(GraphState::Idle));
        assert_eq!(item.expected, None);
    }

    #[test]
    fn no_silence_when_a_slice_of_the_window_was_not_processed() {
        let grid = Grid::ending_at(wednesday());
        let calls = zero_tail(steady(&grid, 4.0), 3);
        let mut read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        read.coverage.get_mut(STREAM).unwrap()[last(&grid) - 1] = false;
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!(item.state, Some(GraphState::Idle));
    }

    #[test]
    fn an_unprocessed_last_slice_is_neither_silent_nor_idle() {
        let grid = Grid::ending_at(wednesday());
        // the stream's processed time stops one slice before the view's end
        let mut read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", steady(&grid, 20.0))],
            vec![],
        );
        let flags = read.coverage.get_mut(STREAM).unwrap();
        flags[last(&grid) - 1] = false;
        flags[last(&grid)] = true;
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!(item.state, None);
    }

    #[test]
    fn a_lagging_stream_is_judged_at_its_own_processed_time() {
        let grid = Grid::ending_at(wednesday());
        // processed 20 slices behind the view's end; the unprocessed tail has no calls
        let calls = zero_tail(steady(&grid, 20.0), 20);
        let mut read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        read.coverage.get_mut(STREAM).unwrap()[last(&grid) - 19..].fill(false);
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!(item.state, None);
        assert_eq!(item.last_seen, Some(read.grid.slice_end(last(&grid) - 20)));
    }

    #[test]
    fn a_stream_with_no_processed_slice_has_no_states() {
        let grid = Grid::ending_at(wednesday());
        let calls = zero_tail(steady(&grid, 20.0), 1);
        let mut read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        read.coverage.get_mut(STREAM).unwrap().fill(false);
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!((item.state, item.expected), (None, None));
    }

    #[test]
    fn a_flush_interval_that_can_leave_one_mark_in_a_slice_gives_no_verdicts() {
        let grid = Grid::ending_at(wednesday());
        let calls = zero_tail(steady(&grid, 20.0), 1);
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        for (flush, silent) in [
            (60, true),
            (150, true),
            (151, false),
            (240, false),
            (600, false),
        ] {
            let s = compute_states(&read, read.grid.end(), flush, false, None);
            let item = pair_state(&s, "a", "b");
            let want = silent.then_some(GraphState::Silent);
            assert_eq!(
                (item.state, item.expected.is_some()),
                (want, silent),
                "{flush}"
            );
            assert_eq!(s.nodes["b"].state, want, "{flush}");
            assert_eq!(s.quiet_streams.is_empty(), !silent, "{flush}");
        }
    }

    #[test]
    fn a_named_stream_without_coverage_marks_has_no_states() {
        let grid = Grid::ending_at(wednesday());
        let calls = zero_tail(steady(&grid, 20.0), 1);
        let mut read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        read.coverage.clear();
        let s = states(&read);
        let item = pair_state(&s, "a", "b");
        assert_eq!((item.state, item.expected), (None, None));
        assert!(s.quiet_streams.is_empty());
    }

    #[test]
    fn a_caller_only_service_goes_silent_though_a_caller_keeps_failing_into_it() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "a", "b", steady(&grid, 20.0)),
                edge_series(STREAM, "b", "c", zero_tail(steady(&grid, 20.0), 1)),
            ],
            vec![],
        );
        let s = states(&read);
        assert_eq!(s.nodes["b"].state, Some(GraphState::Silent));
    }

    #[test]
    fn a_leaf_callee_is_drawn_from_the_calls_into_it_and_has_no_service_state() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![edge_series(
                STREAM,
                "p",
                "s",
                zero_tail(steady(&grid, 20.0), 1),
            )],
            vec![],
        );
        assert_eq!(states(&read).nodes["s"].state, Some(GraphState::Silent));
        let service = compute_service_states(&read, read.grid.end(), 60, false);
        assert_eq!(
            (service.nodes["s"].state, service.nodes["s"].expected),
            (None, None)
        );
    }

    #[test]
    fn service_states_skip_the_merged_display_pairs_and_keep_every_edge_key() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "a", "b", zero_tail(steady(&grid, 20.0), 1)),
                edge_series(STREAM, "b", "c", steady(&grid, 20.0)),
            ],
            vec![],
        );
        let drawn = states(&read);
        assert_eq!(drawn.edges.len(), 2);
        let service = compute_service_states(&read, read.grid.end(), 60, false);
        assert!(service.edges.is_empty());
        assert_eq!(service.edge_keys, drawn.edge_keys);
        assert_eq!(
            service
                .edge_keys
                .values()
                .filter(|m| m.state.is_some())
                .count(),
            1
        );
    }

    #[test]
    fn collector_series_have_no_coverage_and_never_read_silent() {
        let grid = Grid::ending_at(wednesday());
        let calls = zero_tail(steady(&grid, 20.0), 1);
        let mut read = read_of(wednesday(), vec![edge_series("", "a", "b", calls)], vec![]);
        read.coverage.clear();
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!((item.state, item.expected), (Some(GraphState::Idle), None));
    }

    #[test]
    fn the_reference_day_type_picks_the_previous_days() {
        let grid = Grid::ending_at(saturday());
        let calls = zero_tail(steady(&grid, 20.0), 1);
        let read = read_of(
            saturday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let s = compute_states(&read, read.grid.end(), 60, false, None);
        // four weekend days, all 20 calls: expectation exists on a Saturday
        assert_eq!(pair_state(&s, "a", "b").state, Some(GraphState::Silent));
    }

    #[test]
    fn a_merged_pair_is_silent_only_when_every_expecting_stream_is_silent() {
        let grid = Grid::ending_at(wednesday());
        let silent = zero_tail(steady(&grid, 20.0), 1);
        let busy = steady(&grid, 20.0);
        let mut read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "a", "b", silent.clone()),
                edge_series("other", "a", "b", busy),
            ],
            vec![],
        );
        read.coverage
            .insert("other".to_string(), vec![true; grid.len]);
        assert_eq!(pair_state(&states(&read), "a", "b").state, None);

        read.edges[1].calls = silent;
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!(item.state, Some(GraphState::Silent));
        assert_eq!(item.expected.map(|e| e.calls), Some(40.0));
    }

    #[test]
    fn a_merged_pair_is_not_silent_while_a_non_expecting_stream_carries_calls() {
        let grid = Grid::ending_at(wednesday());
        let mut quiet = steady(&grid, 0.5);
        quiet[last(&grid)] = 1.0;
        let mut read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "a", "b", zero_tail(steady(&grid, 20.0), 1)),
                edge_series("other", "a", "b", quiet),
            ],
            vec![],
        );
        read.coverage
            .insert("other".to_string(), vec![true; grid.len]);
        assert_eq!(pair_state(&states(&read), "a", "b").state, None);
    }

    #[test]
    fn a_node_without_series_is_silent_when_all_its_outgoing_edges_are() {
        let grid = Grid::ending_at(wednesday());
        let silent = zero_tail(steady(&grid, 20.0), 1);
        let few = zero_tail(steady(&grid, 0.5), 1);
        let read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "job", "x", silent.clone()),
                edge_series(STREAM, "job", "y", few),
            ],
            vec![],
        );
        assert_eq!(states(&read).nodes["job"].state, Some(GraphState::Silent));

        let mut busy = read.clone();
        busy.edges[1].calls = steady(&grid, 20.0);
        busy.edges[0].calls = silent.clone();
        assert_eq!(states(&busy).nodes["job"].state, None);

        let mut carrying = read;
        carrying.edges[1].calls[last(&grid)] = 1.0;
        assert_eq!(states(&carrying).nodes["job"].state, None);
    }

    #[test]
    fn a_node_without_series_and_without_an_expecting_edge_is_not_silent() {
        let grid = Grid::ending_at(wednesday());
        let calls = zero_tail(steady(&grid, 0.5), 2);
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "job", "x", calls)],
            vec![],
        );
        assert_eq!(states(&read).nodes["job"].state, Some(GraphState::Idle));
    }

    #[test]
    fn a_dead_service_reads_silent_from_its_node_series_while_calls_into_it_continue() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "dead", steady(&grid, 20.0))],
            vec![node_series(
                STREAM,
                "dead",
                zero_tail(steady(&grid, 20.0), 1),
            )],
        );
        let s = states(&read);
        assert_eq!(s.nodes["dead"].state, Some(GraphState::Silent));
        assert_eq!(pair_state(&s, "a", "dead").state, None);
    }

    #[test]
    fn under_an_environment_filter_a_node_takes_its_state_from_its_edges() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![edge_series(
                STREAM,
                "a",
                "svc",
                zero_tail(steady(&grid, 20.0), 1),
            )],
            vec![node_series(STREAM, "svc", steady(&grid, 20.0))],
        );
        assert_eq!(states(&read).nodes["svc"].state, None);
        let scoped = compute_states(&read, read.grid.end(), 60, true, None);
        assert_eq!(scoped.nodes["svc"].state, Some(GraphState::Silent));
    }

    #[test]
    fn a_narrowed_read_leaves_a_partly_read_neighbour_without_a_state() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![edge_series(
                STREAM,
                "a",
                "db",
                zero_tail(steady(&grid, 20.0), 1),
            )],
            vec![],
        );
        let around = vec!["a".to_string()];
        let s = compute_states(&read, read.grid.end(), 60, false, Some(&around));
        assert!(!s.nodes.contains_key("db"));
        assert_eq!(s.nodes["a"].state, Some(GraphState::Silent));
        assert_eq!(pair_state(&s, "a", "db").state, Some(GraphState::Silent));
        let whole = compute_states(&read, read.grid.end(), 60, false, None);
        assert_eq!(whole.nodes["db"].state, Some(GraphState::Silent));

        let mut with_series = read;
        with_series
            .nodes
            .push(node_series(STREAM, "db", steady(&grid, 20.0)));
        let s = compute_states(
            &with_series,
            with_series.grid.end(),
            60,
            false,
            Some(&around),
        );
        assert!(s.nodes.contains_key("db"));
    }

    #[test]
    fn a_silent_node_series_does_not_mask_a_same_named_service_that_only_calls_out() {
        let grid = Grid::ending_at(wednesday());
        let mut read = read_of(
            wednesday(),
            vec![
                edge_series("west", "svc", "db", steady(&grid, 20.0)),
                edge_series("east", "x", "svc", zero_tail(steady(&grid, 20.0), 1)),
            ],
            vec![node_series(
                "east",
                "svc",
                zero_tail(steady(&grid, 20.0), 1),
            )],
        );
        for stream in ["west", "east"] {
            read.coverage
                .insert(stream.to_string(), vec![true; grid.len]);
        }
        let read = read.with_edge_totals();
        assert_eq!(states(&read).nodes["svc"].state, None);
        let mut stopped = read.clone();
        stopped.edges[0].calls = zero_tail(steady(&grid, 20.0), 1);
        assert_eq!(
            states(&stopped).nodes["svc"].state,
            Some(GraphState::Silent)
        );
    }

    #[test]
    fn under_an_environment_filter_an_idle_inbound_edge_does_not_mask_an_active_outgoing_one() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "a", "svc", zero_tail(steady(&grid, 20.0), 1)),
                edge_series(STREAM, "svc", "db", steady(&grid, 20.0)),
            ],
            vec![],
        );
        let scoped = compute_states(&read, read.grid.end(), 60, true, None);
        assert_eq!(scoped.nodes["svc"].state, None);
    }

    #[test]
    fn under_an_environment_filter_a_node_outside_the_narrowing_gets_no_state_from_its_series() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "db", steady(&grid, 20.0))],
            vec![node_series(STREAM, "db", steady(&grid, 20.0))],
        );
        let around = vec!["a".to_string()];
        let scoped = compute_states(&read, read.grid.end(), 60, true, Some(&around));
        assert!(!scoped.nodes.contains_key("db"));
        let unscoped = compute_states(&read, read.grid.end(), 60, false, Some(&around));
        assert!(unscoped.nodes.contains_key("db"));
    }

    #[test]
    fn a_stream_is_quiet_by_its_total_not_by_the_edges_a_narrowed_read_holds() {
        let grid = Grid::ending_at(wednesday());
        let mut read = read_of(
            wednesday(),
            vec![edge_series(
                STREAM,
                "a",
                "b",
                zero_tail(steady(&grid, 20.0), 1),
            )],
            vec![],
        );
        assert_eq!(states(&read).quiet_streams, vec![STREAM.to_string()]);
        read.stream_totals
            .insert(STREAM.to_string(), steady(&grid, 300.0));
        assert!(states(&read).quiet_streams.is_empty());
    }

    #[test]
    fn calls_in_the_baseline_hour_or_an_unprocessed_slice_do_not_keep_an_item_seen() {
        let grid = Grid::ending_at(wednesday());
        let at = |i: usize| {
            let mut calls = vec![0.0; grid.len];
            calls[i] = 9.0;
            calls
        };
        let mut read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "old", "gone", at(EXTRA_SLICES)),
                edge_series(STREAM, "a", "b", at(EXTRA_SLICES + 1)),
                edge_series(STREAM, "c", "d", at(last(&grid) - SLICES_PER_DAY)),
            ],
            vec![node_series(STREAM, "gone", at(EXTRA_SLICES))],
        );
        // slices at or before the one ending 14 days back are the baseline hour's padding
        let pairs: Vec<_> = seen_edges(&read).into_iter().map(|e| e.client).collect();
        assert_eq!(pairs, ["a", "c"]);
        assert!(seen_nodes(&read).is_empty());
        let s = states(&read);
        assert_eq!(pair_state(&s, "old", "gone").last_seen, None);
        assert_eq!(
            pair_state(&s, "a", "b").last_seen,
            Some(read.grid.slice_end(EXTRA_SLICES + 1))
        );
        read.coverage.get_mut(STREAM).unwrap()[last(&grid) - SLICES_PER_DAY] = false;
        assert_eq!(seen_edges(&read).len(), 1);
        assert_eq!(pair_state(&states(&read), "c", "d").last_seen, None);
    }

    #[test]
    fn the_reference_slice_ignores_processed_slices_after_the_view() {
        let grid = Grid::ending_at(wednesday());
        let mut read = read_of(wednesday(), vec![], vec![]);
        let flags = read.coverage.get_mut(STREAM).unwrap();
        flags.fill(false);
        flags[last(&grid) - 8] = true;
        flags[last(&grid)] = true;
        let view = wednesday() - 5 * SLICE_MICROS;
        assert_eq!(reference_slice(&read, STREAM, view), Some(last(&grid) - 8));
    }

    #[test]
    fn node_series_of_several_streams_merge_by_name() {
        let grid = Grid::ending_at(wednesday());
        let mut read = read_of(
            wednesday(),
            vec![],
            vec![
                node_series(STREAM, "svc", zero_tail(steady(&grid, 20.0), 1)),
                node_series("other", "svc", steady(&grid, 20.0)),
            ],
        );
        read.coverage
            .insert("other".to_string(), vec![true; grid.len]);
        let s = states(&read);
        assert_eq!(s.nodes["svc"].state, None);
        read.nodes.retain(|n| n.trace_stream == STREAM);
        assert_eq!(states(&read).nodes["svc"].state, Some(GraphState::Silent));
    }

    #[test]
    fn entry_edges_make_a_node_but_never_an_edge() {
        let grid = Grid::ending_at(wednesday());
        let mut entry = edge_series(STREAM, "user", "web", zero_tail(steady(&grid, 20.0), 1));
        entry.client_type = CLIENT_TYPE_USER.to_string();
        let read = read_of(wednesday(), vec![entry], vec![]);
        let s = compute_states(&read, read.grid.end(), 60, true, None);
        assert!(s.edges.is_empty());
        assert_eq!(s.nodes["web"].state, Some(GraphState::Silent));
        assert!(!s.nodes.contains_key("user"));
    }

    #[test]
    fn idle_needs_zero_calls_in_the_last_slice_only() {
        let grid = Grid::ending_at(wednesday());
        let mut calls = vec![0.0; grid.len];
        calls[100] = 5.0;
        let read = read_of(
            wednesday(),
            vec![edge_series(STREAM, "a", "b", calls)],
            vec![],
        );
        let item = pair_state(&states(&read), "a", "b");
        assert_eq!(item.state, Some(GraphState::Idle));
        assert_eq!(item.last_seen, Some(read.grid.slice_end(100)));
    }

    #[test]
    fn a_stream_expected_to_carry_calls_but_carrying_none_is_quiet() {
        let grid = Grid::ending_at(wednesday());
        let mut read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "a", "b", zero_tail(steady(&grid, 6.0), 1)),
                edge_series(STREAM, "b", "c", zero_tail(steady(&grid, 6.0), 1)),
                edge_series("busy", "x", "y", steady(&grid, 20.0)),
                edge_series("tiny", "x", "y", zero_tail(steady(&grid, 1.0), 1)),
            ],
            vec![],
        );
        for stream in ["busy", "tiny"] {
            read.coverage
                .insert(stream.to_string(), vec![true; grid.len]);
        }
        assert_eq!(states(&read).quiet_streams, vec![STREAM.to_string()]);
    }

    #[test]
    fn seen_edges_and_nodes_skip_series_that_never_carried_calls() {
        let grid = Grid::ending_at(wednesday());
        let read = read_of(
            wednesday(),
            vec![
                edge_series(STREAM, "a", "b", on_days(&grid, &[(1, 3.0)])),
                edge_series(STREAM, "c", "d", vec![0.0; grid.len]),
            ],
            vec![node_series(STREAM, "z", vec![0.0; grid.len])],
        );
        let edges = seen_edges(&read);
        assert_eq!(edges.len(), 1);
        assert_eq!((edges[0].client.as_str(), edges[0].requests), ("a", 0.0));
        assert!(seen_nodes(&read).is_empty());
    }
}
