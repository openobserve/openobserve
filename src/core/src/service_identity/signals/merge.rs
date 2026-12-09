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

//! Ingest-counted rollup partials: staged by ingesters, read back and merged by the region's
//! owner, then handed to the mappers as the rows the window SQL would have returned.

mod pairs {
    use std::collections::BTreeMap;

    use serde::{Deserialize, Deserializer, Serialize, Serializer};

    pub fn serialize<S, K, V>(map: &BTreeMap<K, V>, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
        K: Serialize,
        V: Serialize,
    {
        serializer.collect_seq(map.iter())
    }

    pub fn deserialize<'de, D, K, V>(deserializer: D) -> Result<BTreeMap<K, V>, D::Error>
    where
        D: Deserializer<'de>,
        K: Deserialize<'de> + Ord,
        V: Deserialize<'de>,
    {
        Ok(Vec::<(K, V)>::deserialize(deserializer)?
            .into_iter()
            .collect())
    }
}

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    sync::{LazyLock, Mutex},
};

use config::{
    cluster::LOCAL_NODE,
    meta::{
        service_identity::{SERVICE_SIGNAL_PARTIALS_STREAM, SERVICE_SIGNAL_TAKES_STREAM},
        stream::StreamType,
    },
    utils::time::{SECOND_MICRO_SECS, now_micros},
};
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    service_identity::signals::{
        histogram::{Histogram, index_of},
        hll::Hll,
        series::Kind,
        sql::{CANDIDATE_LIMIT, OTHER_OPERATION, T2_TOP_N},
    },
};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::{Value, json};

use super::BTREE_SLACK;
use crate::traces::service_graph::v4::{
    MAX_BACKLOG_MICROS, MAX_WINDOWS_PER_TICK, schedule::align_down,
};

macro_rules! heap_tuple {
    ($($part:ident),+) => {
        impl<$($part: HeapBytes),+> HeapBytes for ($($part,)+) {
            #[allow(non_snake_case)]
            fn heap_bytes(&self) -> usize {
                let ($($part,)+) = self;
                0 $(+ $part.heap_bytes())+
            }
        }
    };
}

/// Map-capped cells, counted where they are dropped.
pub const KIND_STAGE_CAP: &str = "stage_cap";
/// Cells past the buffer cap or the backlog age, or staged rows that do not parse.
pub const KIND_STAGE_DROPPED: &str = "stage_dropped";
// Distinct K1 rows one stream window keeps, the K1 history's own image cap.
const MAX_K1_ROWS: usize = 25_000;
// Rows per staging read page, ordered by stamp and batch id.
const STAGE_PAGE_ROWS: usize = 10_000;
const STAGED_COLUMNS: &str =
    "_timestamp, org, window_start, node, batch_id, first_sent, source, source_stream, payload";

// The first staging-sourced window start; earlier windows keep the SQL path.
static CUTOVER: LazyLock<Mutex<Option<i64>>> = LazyLock::new(Default::default);
// What the region's written windows took, loaded from its records once per claim; it holds only
// takes whose org cursor named their attempt.
static TAKEN: LazyLock<Mutex<Option<Taken>>> = LazyLock::new(Default::default);
// Takes of windows not finished, and finished takes until a taken record holding them lands.
static PENDING: LazyLock<Mutex<Pending>> = LazyLock::new(Default::default);
// Per org, the window whose cursor this owner moved, or tried to, and has not finished.
static RESERVED: LazyLock<Mutex<HashMap<String, Reserved>>> = LazyLock::new(Default::default);
// Per org, the last applied staged window's end and the batch ids it applied.
static APPLIED: LazyLock<Mutex<HashMap<String, AppliedIds>>> = LazyLock::new(Default::default);
static COMMIT: LazyLock<tokio::sync::Mutex<()>> = LazyLock::new(Default::default);
// Per org, its newest moved window's cursor, from the store or this claim.
static CLOSED: LazyLock<Mutex<HashMap<String, Cursor>>> = LazyLock::new(Default::default);
// Orgs whose stored cursor's takes this claim has found in the taken records or added to them.
static HEADS: LazyLock<Mutex<HashSet<String>>> = LazyLock::new(Default::default);
// Per org, when its cold read first missed a taken row or takes record.
static COLD_WAITS: LazyLock<Mutex<HashMap<String, i64>>> = LazyLock::new(Default::default);
static COLD_WAITING: LazyLock<prometheus::IntGauge> = LazyLock::new(|| {
    prometheus::register_int_gauge!(
        "o2_service_signals_cold_read_waiting_orgs",
        "Orgs whose rollup waits for taken staging rows or takes records to become searchable"
    )
    .expect("service signals cold read waiting metric")
});
// This process's takes record attempts, `{node}-{start}-{seq}` like batch ids.
static ATTEMPTS: LazyLock<String> =
    LazyLock::new(|| format!("{}-{}", LOCAL_NODE.uuid, now_micros()));
static ATTEMPT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// A closed window end and the attempt of its takes record; an SQL window has none.
pub type Cursor = (i64, String);
/// A window end and the batch ids its series write applied.
type AppliedIds = (i64, HashSet<String>);
/// `org, source, stream, window_start`.
pub type WindowKey = (String, Source, String, i64);
/// `service, where_key, version, image, operation`; no operation keys the non-request spans.
pub type TraceKey = (String, String, String, Option<String>, Option<String>);
/// `service, where_key, version, k8s_namespace, k8s_pod, k8s_workload, k8s_container`.
pub type PodKey = (
    String,
    String,
    String,
    Option<String>,
    String,
    Option<String>,
    Option<String>,
);
/// `service, env, version` as R1 groups them, raw.
pub type RumKey = (String, Option<String>, Option<String>);
/// R1's key, then `error_type, error_message, error_handling`.
pub type ErrorKey = (
    String,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);
/// R1's key, then the normalised page.
pub type PageKey = (String, Option<String>, Option<String>, String);
/// `namespace, pod, container, image, image_id, k8s_cluster`.
pub type K1Key = (
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
    Option<String>,
);

/// `service, where_key, version, image` of a trace scope, borrowed.
type Scope<'a> = (&'a str, &'a str, &'a str, Option<&'a str>);

/// Bytes a buffered value holds on the heap, spare capacity included.
pub trait HeapBytes {
    fn heap_bytes(&self) -> usize;
}

impl HeapBytes for String {
    fn heap_bytes(&self) -> usize {
        self.capacity()
    }
}

impl<T: HeapBytes> HeapBytes for Option<T> {
    fn heap_bytes(&self) -> usize {
        self.as_ref().map_or(0, T::heap_bytes)
    }
}

impl HeapBytes for i64 {
    fn heap_bytes(&self) -> usize {
        0
    }
}

impl HeapBytes for Histogram {
    fn heap_bytes(&self) -> usize {
        self.counts.capacity() * std::mem::size_of::<u64>()
    }
}

impl HeapBytes for Hll {
    fn heap_bytes(&self) -> usize {
        match self {
            Hll::Sparse(hashes) => hashes.capacity() * std::mem::size_of::<u64>(),
            Hll::Dense(registers) => registers.len(),
        }
    }
}

heap_tuple!(A, B, C);
heap_tuple!(A, B, C, D);
heap_tuple!(A, B, C, D, E);
heap_tuple!(A, B, C, D, E, F);
heap_tuple!(A, B, C, D, E, F, G);
heap_tuple!(A, B, C, D, E, F, G, H, I);

/// Which window SQL a stream's partial replaces.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Traces,
    Rum,
    K1,
}

impl HeapBytes for Source {
    fn heap_bytes(&self) -> usize {
        0
    }
}

/// One span group: requests, errors and latency of its request spans, bounds and env of all.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct SpanCounts {
    pub requests: u64,
    pub errors: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency: Option<Histogram>,
    pub min_ts: i64,
    pub max_ts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
}

impl SpanCounts {
    pub fn new(ts: i64) -> Self {
        Self {
            requests: 0,
            errors: 0,
            latency: None,
            min_ts: ts,
            max_ts: ts,
            env: None,
        }
    }

    fn merge(&mut self, other: Self) {
        self.requests += other.requests;
        self.errors += other.errors;
        add_hist(&mut self.latency, other.latency);
        widen(
            &mut self.min_ts,
            &mut self.max_ts,
            other.min_ts,
            other.max_ts,
        );
        max_text(&mut self.env, other.env.as_deref());
    }
}

impl HeapBytes for SpanCounts {
    fn heap_bytes(&self) -> usize {
        self.latency.heap_bytes() + self.env.heap_bytes()
    }
}

/// T3: spans of one pod container, with the workload kind and env MAX picks.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct PodCounts {
    pub spans: u64,
    pub min_ts: i64,
    pub max_ts: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

impl PodCounts {
    pub fn new(ts: i64) -> Self {
        Self {
            spans: 0,
            min_ts: ts,
            max_ts: ts,
            env: None,
            kind: None,
        }
    }

    fn merge(&mut self, other: Self) {
        self.spans += other.spans;
        widen(
            &mut self.min_ts,
            &mut self.max_ts,
            other.min_ts,
            other.max_ts,
        );
        max_text(&mut self.env, other.env.as_deref());
        max_text(&mut self.kind, other.kind.as_deref());
    }
}

impl HeapBytes for PodCounts {
    fn heap_bytes(&self) -> usize {
        self.env.heap_bytes() + self.kind.heap_bytes()
    }
}

/// R1 or R3 measures: errors, distinct views and sessions, vitals in their writer units.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RumCounts {
    pub errors: u64,
    #[serde(default, skip_serializing_if = "Hll::is_empty")]
    pub views: Hll,
    #[serde(default, skip_serializing_if = "Hll::is_empty")]
    pub error_views: Hll,
    #[serde(default, skip_serializing_if = "Hll::is_empty")]
    pub sessions: Hll,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lcp: Option<Histogram>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub inp: Option<Histogram>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cls: Option<Histogram>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loading: Option<Histogram>,
    pub min_ts: i64,
    pub max_ts: i64,
}

impl RumCounts {
    pub fn new(ts: i64) -> Self {
        Self {
            errors: 0,
            views: Hll::default(),
            error_views: Hll::default(),
            sessions: Hll::default(),
            lcp: None,
            inp: None,
            cls: None,
            loading: None,
            min_ts: ts,
            max_ts: ts,
        }
    }

    fn merge(&mut self, other: Self) {
        self.errors += other.errors;
        self.views.merge(&other.views);
        self.error_views.merge(&other.error_views);
        self.sessions.merge(&other.sessions);
        add_hist(&mut self.lcp, other.lcp);
        add_hist(&mut self.inp, other.inp);
        add_hist(&mut self.cls, other.cls);
        add_hist(&mut self.loading, other.loading);
        widen(
            &mut self.min_ts,
            &mut self.max_ts,
            other.min_ts,
            other.max_ts,
        );
    }
}

impl HeapBytes for RumCounts {
    fn heap_bytes(&self) -> usize {
        [&self.views, &self.error_views, &self.sessions]
            .iter()
            .map(|hll| hll.heap_bytes())
            .chain(
                [&self.lcp, &self.inp, &self.cls, &self.loading]
                    .iter()
                    .map(|hist| hist.heap_bytes()),
            )
            .sum()
    }
}

/// R2: one error group's count, its MAX `ts|id|url` sample and MIN stack.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ErrorCounts {
    pub count: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
    pub min_ts: i64,
    pub max_ts: i64,
}

impl ErrorCounts {
    pub fn new(ts: i64) -> Self {
        Self {
            count: 0,
            sample: None,
            stack: None,
            min_ts: ts,
            max_ts: ts,
        }
    }

    fn merge(&mut self, other: Self) {
        self.count += other.count;
        max_text(&mut self.sample, other.sample.as_deref());
        min_text(&mut self.stack, other.stack.as_deref());
        widen(
            &mut self.min_ts,
            &mut self.max_ts,
            other.min_ts,
            other.max_ts,
        );
    }
}

impl HeapBytes for ErrorCounts {
    fn heap_bytes(&self) -> usize {
        self.sample.heap_bytes() + self.stack.heap_bytes()
    }
}

/// One stream window's partial rows; merging two equals counting both inputs at once.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct StreamPartial {
    #[serde(default, with = "pairs", skip_serializing_if = "BTreeMap::is_empty")]
    pub spans: BTreeMap<TraceKey, SpanCounts>,
    #[serde(default, with = "pairs", skip_serializing_if = "BTreeMap::is_empty")]
    pub pods: BTreeMap<PodKey, PodCounts>,
    #[serde(default, with = "pairs", skip_serializing_if = "BTreeMap::is_empty")]
    pub rum: BTreeMap<RumKey, RumCounts>,
    #[serde(default, with = "pairs", skip_serializing_if = "BTreeMap::is_empty")]
    pub errors: BTreeMap<ErrorKey, ErrorCounts>,
    #[serde(default, with = "pairs", skip_serializing_if = "BTreeMap::is_empty")]
    pub pages: BTreeMap<PageKey, RumCounts>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub k1: BTreeSet<K1Key>,
}

impl StreamPartial {
    pub fn cells(&self) -> usize {
        self.spans.len()
            + self.pods.len()
            + self.rum.len()
            + self.errors.len()
            + self.pages.len()
            + self.k1.len()
    }

    /// One partial per key, so a window too large for one staging row goes in pieces.
    pub fn into_cells(self) -> Vec<Self> {
        let mut cells = Vec::with_capacity(self.cells());
        cells.extend(self.spans.into_iter().map(|entry| Self {
            spans: BTreeMap::from([entry]),
            ..Default::default()
        }));
        cells.extend(self.pods.into_iter().map(|entry| Self {
            pods: BTreeMap::from([entry]),
            ..Default::default()
        }));
        cells.extend(self.rum.into_iter().map(|entry| Self {
            rum: BTreeMap::from([entry]),
            ..Default::default()
        }));
        cells.extend(self.errors.into_iter().map(|entry| Self {
            errors: BTreeMap::from([entry]),
            ..Default::default()
        }));
        cells.extend(self.pages.into_iter().map(|entry| Self {
            pages: BTreeMap::from([entry]),
            ..Default::default()
        }));
        cells.extend(self.k1.into_iter().map(|key| Self {
            k1: BTreeSet::from([key]),
            ..Default::default()
        }));
        cells
    }

    /// Merges `other` in; a new key past its map's cap or the shared `budget` of bytes is dropped.
    pub fn absorb(&mut self, other: Self, budget: &mut usize) -> Drops {
        let mut drops = absorb_map(
            &mut self.spans,
            other.spans,
            upper(Kind::Endpoint),
            budget,
            SpanCounts::merge,
        );
        drops.add(absorb_map(
            &mut self.pods,
            other.pods,
            upper(Kind::Pod),
            budget,
            PodCounts::merge,
        ));
        drops.add(absorb_map(
            &mut self.rum,
            other.rum,
            upper(Kind::Rum),
            budget,
            RumCounts::merge,
        ));
        drops.add(absorb_map(
            &mut self.errors,
            other.errors,
            upper(Kind::ErrorType),
            budget,
            ErrorCounts::merge,
        ));
        drops.add(absorb_map(
            &mut self.pages,
            other.pages,
            upper(Kind::Page),
            budget,
            RumCounts::merge,
        ));
        for key in other.k1 {
            if self.k1.contains(&key) {
                continue;
            }
            let cost = BTREE_SLACK * std::mem::size_of::<K1Key>() + key.heap_bytes();
            if self.k1.len() >= MAX_K1_ROWS {
                drops.capped += 1;
            } else if cost > *budget {
                drops.over_budget += 1;
            } else {
                *budget -= cost;
                self.k1.insert(key);
            }
        }
        drops
    }
}

impl HeapBytes for StreamPartial {
    fn heap_bytes(&self) -> usize {
        let set = |key: &K1Key| BTREE_SLACK * std::mem::size_of::<K1Key>() + key.heap_bytes();
        map_bytes(&self.spans)
            + map_bytes(&self.pods)
            + map_bytes(&self.rum)
            + map_bytes(&self.errors)
            + map_bytes(&self.pages)
            + self.k1.iter().map(set).sum::<usize>()
    }
}

/// Cells one merge dropped: past a map's cap, or past the buffer's total.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Drops {
    pub capped: u64,
    pub over_budget: u64,
}

impl Drops {
    fn add(&mut self, other: Self) {
        self.capped += other.capped;
        self.over_budget += other.over_budget;
    }
}

/// Partials by window: one merge's counts, or a node's counts waiting for a staging write.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Partials {
    #[serde(with = "pairs")]
    pub windows: BTreeMap<WindowKey, StreamPartial>,
}

impl Partials {
    pub fn cells(&self) -> usize {
        self.windows.values().map(StreamPartial::cells).sum()
    }

    pub fn is_empty(&self) -> bool {
        self.windows.is_empty()
    }

    /// Bytes the partials hold with their keys, spare capacity included.
    pub fn bytes(&self) -> usize {
        map_bytes(&self.windows)
    }

    /// Merges `other` in under the map caps and `quota` bytes in all; returns the drops per org.
    pub fn absorb(&mut self, other: Self, quota: usize) -> Dropped {
        let mut budget = match quota {
            usize::MAX => usize::MAX,
            quota => quota.saturating_sub(self.bytes()),
        };
        self.absorb_within(other, &mut budget)
    }

    /// Merges `other` in under the map caps, charging every new entry and every growth to
    /// `budget`; returns the drops per org.
    pub fn absorb_within(&mut self, other: Self, budget: &mut usize) -> Dropped {
        let mut dropped = Dropped::default();
        for (key, partial) in other.windows {
            let org = key.0.clone();
            let cost = if self.windows.contains_key(&key) {
                0
            } else {
                entry_bytes(&key, &StreamPartial::default())
            };
            if cost > *budget {
                let over_budget = partial.cells() as u64;
                dropped.note(
                    &org,
                    Drops {
                        capped: 0,
                        over_budget,
                    },
                );
                continue;
            }
            *budget -= cost;
            let slot = self.windows.entry(key.clone()).or_default();
            dropped.note(&org, slot.absorb(partial, budget));
            // A new window whose every cell was refused holds nothing, so its charge comes back.
            if slot.cells() == 0 {
                self.windows.remove(&key);
                *budget += cost;
            }
        }
        dropped
    }

    /// Takes the windows that have started by `now`; later ones wait, since a row the server
    /// stamps before its own window starts is outside that window's read.
    pub fn take_due(&mut self, now: i64) -> Self {
        let (due, later) = std::mem::take(&mut self.windows)
            .into_iter()
            .partition(|((_, _, _, start), _)| *start <= now);
        self.windows = later;
        Self { windows: due }
    }

    /// Removes the windows that start before `cutoff`; returns their cells per org.
    pub fn drop_before(&mut self, cutoff: i64) -> BTreeMap<String, u64> {
        let mut gone: BTreeMap<String, u64> = BTreeMap::new();
        self.windows.retain(|(org, _, _, start), partial| {
            let keep = *start >= cutoff;
            if !keep {
                *gone.entry(org.clone()).or_default() += partial.cells() as u64;
            }
            keep
        });
        gone
    }
}

/// Drops of a merge per org, counted as `stage_cap` (map caps) and `stage_dropped` (the rest).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Dropped {
    pub capped: BTreeMap<String, u64>,
    pub over_budget: BTreeMap<String, u64>,
}

impl Dropped {
    pub fn total(&self) -> u64 {
        self.capped.values().chain(self.over_budget.values()).sum()
    }

    pub fn count(&self) {
        for (org, n) in &self.capped {
            super::writer::count_dropped(org, KIND_STAGE_CAP, *n);
        }
        for (org, n) in &self.over_budget {
            super::writer::count_dropped(org, KIND_STAGE_DROPPED, *n);
        }
    }

    pub fn note(&mut self, org: &str, drops: Drops) {
        if drops.capped > 0 {
            *self.capped.entry(org.to_string()).or_default() += drops.capped;
        }
        if drops.over_budget > 0 {
            *self.over_budget.entry(org.to_string()).or_default() += drops.over_budget;
        }
    }

    pub fn add(&mut self, other: Self) {
        for (org, n) in other.capped {
            *self.capped.entry(org).or_default() += n;
        }
        for (org, n) in other.over_budget {
            *self.over_budget.entry(org).or_default() += n;
        }
    }
}

/// One row of the staging stream: a piece of one stream window's partial from one ingester.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct StagedRow {
    /// Set by the ingest server as it takes the row, so a copy that lands late is stamped late.
    #[serde(rename = "_timestamp", default, skip_serializing_if = "unstamped")]
    pub stamp: i64,
    pub org: String,
    pub window_start: i64,
    pub node: String,
    pub batch_id: String,
    /// When the node first sent the row; no copy of it can be stamped much earlier.
    pub first_sent: i64,
    pub source: Source,
    pub source_stream: String,
    /// The serialized [`StreamPartial`]; Rust parses it, SQL never looks inside.
    pub payload: String,
}

/// A staged window merged: every stream's rows folded into the window, late ones included, and
/// the same rows by their own event window, which detection takes.
#[derive(Debug, Default)]
pub struct StagedWindow {
    pub partials: BTreeMap<(Source, String), StreamPartial>,
    pub events: BTreeMap<i64, BTreeMap<(Source, String), StreamPartial>>,
    /// The batch ids taken, recorded once the window is written.
    pub ids: Vec<String>,
    /// The same ids by their event window start, for the window's takes record.
    pub event_ids: BTreeMap<i64, Vec<String>>,
    pub rows: usize,
    pub bytes: usize,
    pub duplicates: usize,
    pub scan_records: usize,
}

/// The batch ids written windows took, as sequence ranges per sending process with the end of the
/// window that took them; it grows with senders and holes, not with orgs.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Taken {
    /// `sender -> lo -> (hi, window end)`, disjoint ranges.
    senders: BTreeMap<String, BTreeMap<u64, (u64, i64)>>,
    /// The takes record attempts whose ids these records hold, `owner -> lo -> (hi, stamp)`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    attempts: BTreeMap<String, BTreeMap<u64, (u64, i64)>>,
}

impl Taken {
    /// The window end that first took `id`; an id that does not parse was never taken.
    pub fn end_of(&self, id: &str) -> Option<i64> {
        let (sender, seq) = parse_batch(id)?;
        let (_, (hi, end)) = self.senders.get(sender)?.range(..=seq).next_back()?;
        (seq <= *hi).then_some(*end)
    }

    /// Whether a window ending before `end` took `id`; a retried window's own takes never count.
    pub fn took_before(&self, id: &str, end: i64) -> bool {
        self.end_of(id).is_some_and(|at| at < end)
    }

    /// Records that the window ending `end` took `id`; the earliest end of an id stands.
    pub fn take(&mut self, id: &str, end: i64) {
        if let Some((sender, seq)) = parse_batch(id) {
            let ranges = self.senders.entry(sender.to_string()).or_default();
            take_range(ranges, (seq, seq), end);
        }
    }

    /// Records that these records hold the ids of the takes record `attempt`, stamped `at`.
    pub fn take_attempt(&mut self, attempt: &str, at: i64) {
        if let Some((owner, seq)) = parse_batch(attempt) {
            let ranges = self.attempts.entry(owner.to_string()).or_default();
            take_range(ranges, (seq, seq), at);
        }
    }

    /// Whether these records hold the ids of the takes record `attempt`.
    pub fn holds_attempt(&self, attempt: &str) -> bool {
        parse_batch(attempt).is_some_and(|(owner, seq)| {
            self.attempts
                .get(owner)
                .and_then(|ranges| ranges.range(..=seq).next_back())
                .is_some_and(|(_, (hi, _))| seq <= *hi)
        })
    }

    /// Adds every range of `other`.
    pub fn absorb(&mut self, other: &Self) {
        for (mine, theirs) in [
            (&mut self.senders, &other.senders),
            (&mut self.attempts, &other.attempts),
        ] {
            for (sender, ranges) in theirs {
                let held = mine.entry(sender.clone()).or_default();
                for (lo, (hi, end)) in ranges {
                    take_range(held, (*lo, *hi), *end);
                }
            }
        }
    }

    /// Forgets ranges taken by windows ending before `cutoff`.
    pub fn forget_before(&mut self, cutoff: i64) {
        for map in [&mut self.senders, &mut self.attempts] {
            for ranges in map.values_mut() {
                ranges.retain(|_, (_, end)| *end >= cutoff);
            }
            map.retain(|_, ranges| !ranges.is_empty());
        }
    }

    pub fn is_empty(&self) -> bool {
        self.senders.is_empty() && self.attempts.is_empty()
    }

    pub fn ranges(&self) -> usize {
        self.senders.values().map(BTreeMap::len).sum()
    }
}

/// This owner's takes of windows not finished, per org, so a retried or abandoned attempt's ids
/// never count as taken.
#[derive(Debug, Default)]
struct Pending {
    /// `org -> window end -> (attempt, ids)`, the newest attempt of each window.
    takes: HashMap<String, BTreeMap<i64, (String, Vec<String>)>>,
    /// Takes of finished windows, kept until a taken record holding them has landed.
    unwritten: Taken,
}

impl Pending {
    /// A retake of a window voids the takes of every later window of the org.
    fn took(&mut self, org: &str, end: i64, attempt: &str, ids: &[String]) {
        let takes = self.takes.entry(org.to_string()).or_default();
        takes.split_off(&end);
        takes.insert(end, (attempt.to_string(), ids.to_vec()));
    }

    /// The attempt of the org's window ending `end`; an SQL window has none.
    fn attempt(&self, org: &str, end: i64) -> String {
        self.takes
            .get(org)
            .and_then(|takes| takes.get(&end))
            .map(|(attempt, _)| attempt.clone())
            .unwrap_or_default()
    }

    /// The ids the org's windows ending before `end` took here.
    fn before(&self, org: &str, end: i64) -> HashSet<String> {
        self.takes
            .get(org)
            .into_iter()
            .flat_map(|takes| takes.range(..end))
            .flat_map(|(_, (_, ids))| ids.iter().cloned())
            .collect()
    }

    /// Takes out the org's takes up to the window ending `to`, whose cursor now names them.
    fn moved(&mut self, org: &str, to: i64, now: i64) -> Taken {
        let mut record = Taken::default();
        let Some(takes) = self.takes.get_mut(org) else {
            return record;
        };
        let later = takes.split_off(&(to + 1));
        for (end, (attempt, ids)) in std::mem::replace(takes, later) {
            record.take_attempt(&attempt, now);
            for id in &ids {
                record.take(id, end);
            }
        }
        if takes.is_empty() {
            self.takes.remove(org);
        }
        record
    }
}

/// The cursor this owner moved, or tried to move, to an org's window that has not finished.
#[derive(Clone, Debug)]
struct Reserved {
    /// The cursor the compare-and-set moves from; cursors never move back.
    from: Option<Cursor>,
    cursor: Cursor,
    /// The compare-and-set answered Ok.
    landed: bool,
    /// The window's series and pod images were sent.
    delivered: bool,
}

/// Where an org's plan starts, from its stored cursor and this owner's reservation.
#[derive(Debug, PartialEq, Eq)]
pub enum Resume {
    Next,
    /// This owner moved the cursor to the window ending here and runs it again to finish it.
    Replay(i64),
    /// Another owner moved the cursor, so this owner's fold of the window is void.
    Restart,
}

/// What one closed staged window took for its org, written before the take is noted; a cold
/// read checks the rows it needs against the chain of these back from the org's last close.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct Takes {
    /// The org's cursor before this window; `None` starts the chain.
    pub prev: Option<Cursor>,
    /// Event window start -> batch ids taken.
    pub ids: BTreeMap<i64, Vec<String>>,
    /// This write's id; only the record its org's cursor chain names counts.
    pub attempt: String,
}

/// One row of the takes stream; the payload is a serialized [`Takes`].
#[derive(Debug, Serialize, Deserialize)]
struct TakesRow {
    window_end: i64,
    payload: String,
}

/// What a cold read does with what it found.
#[derive(Debug, PartialEq)]
enum ColdRead {
    Complete,
    /// The org's first incomplete read of this stall.
    Stalled,
    Waiting,
}

/// A cold read that waits for taken rows or takes records; its org's cursor stays.
#[derive(Debug)]
pub struct ColdWait(String);

impl std::fmt::Display for ColdWait {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "cold read waits for {}", self.0)
    }
}

impl std::error::Error for ColdWait {}

/// SQL-shaped rows of one staged trace stream: T2 folded, or T1 without operations, and T3.
#[derive(Debug, Default)]
pub struct TraceHits {
    pub spans: Vec<Value>,
    pub pods: Vec<Value>,
}

/// SQL-shaped rows of one staged `_rumdata` window: R1, R2 and R3.
#[derive(Debug, Default)]
pub struct RumHits {
    pub r1: Vec<Value>,
    pub r2: Vec<Value>,
    pub r3: Vec<Value>,
}

/// The window length every grid check and flush uses, in µs.
pub fn window_us() -> i64 {
    get_o2_config().service_signals.window_secs as i64 * SECOND_MICRO_SECS
}

/// A staged window takes the rows stamped up to its end plus today's delay (`ZO_CACHE_DELAY_SECS`).
pub fn staging_delay() -> i64 {
    config::get_config().limit.cache_delay_secs * SECOND_MICRO_SECS
}

/// The stamps the window at `start` reads: from one window back, for rows stamped before their
/// window starts, to its end plus `delay`. Reads overlap; the record keeps each row once.
pub fn read_range(start: i64, interval: i64, delay: i64) -> (i64, i64) {
    (start - interval, start + interval + delay)
}

/// C when the window at `start` is staged; `None` keeps it on the SQL path.
pub fn staged_from(start: i64, cutover: Option<i64>) -> Option<i64> {
    cutover.filter(|cutover| start >= *cutover)
}

/// Merges the window at `start`: rows from C within the backlog that `take` accepts, once per
/// batch id. Late rows fold into this window and keep their event window.
pub fn merge_rows(
    rows: Vec<StagedRow>,
    start: i64,
    cutover: i64,
    take: impl Fn(&str) -> bool,
) -> StagedWindow {
    let from = cutover.max(start - MAX_BACKLOG_MICROS);
    let mut out = StagedWindow::default();
    let mut seen = HashSet::new();
    let mut dropped = Dropped::default();
    for row in rows {
        // Rows before C were counted by SQL; older ones are past every resend.
        if row.window_start < from || row.window_start > start {
            continue;
        }
        if !take(&row.batch_id) || !seen.insert(row.batch_id.clone()) {
            out.duplicates += 1;
            continue;
        }
        out.ids.push(row.batch_id.clone());
        out.event_ids
            .entry(row.window_start)
            .or_default()
            .push(row.batch_id.clone());
        out.bytes += row.payload.len();
        let partial: StreamPartial = match serde_json::from_str(&row.payload) {
            Ok(partial) => partial,
            Err(error) => {
                log::warn!(
                    "[ServiceSignals] org={} staged row {} does not parse: {error}",
                    row.org,
                    row.batch_id
                );
                dropped.note(
                    &row.org,
                    Drops {
                        capped: 0,
                        over_budget: 1,
                    },
                );
                continue;
            }
        };
        out.rows += 1;
        let key = (row.source, row.source_stream);
        let mut unbounded = usize::MAX;
        out.events
            .entry(row.window_start)
            .or_default()
            .entry(key.clone())
            .or_default()
            .absorb(partial.clone(), &mut unbounded);
        let slot = out.partials.entry(key).or_default();
        dropped.note(&row.org, slot.absorb(partial, &mut unbounded));
    }
    dropped.count();
    out
}

/// Reads and merges the staged window at `start`, from C on, from the staging stream only. A
/// `replay` of a window the series already holds takes exactly the ids it applied.
pub async fn read_window(
    org: &str,
    start: i64,
    cutover: i64,
    replay: Option<&HashSet<String>>,
) -> anyhow::Result<StagedWindow> {
    let (interval, delay) = (window_us(), staging_delay());
    let from = cutover.max(start - MAX_BACKLOG_MICROS);
    let stamps = read_range(start, interval, delay);
    let Some((rows, scan_records)) = staged_rows(org, (from, start), stamps).await? else {
        return Ok(StagedWindow::default());
    };
    let end = start + interval;
    let mut window = match replay {
        Some(applied) => {
            let window = merge_rows(rows, start, cutover, |id| applied.contains(id));
            anyhow::ensure!(
                window.ids.len() == applied.len(),
                "staged rows of the written window ending {end} are not all searchable again"
            );
            window
        }
        None => {
            add_unheld_head(org).await?;
            let mine = PENDING
                .lock()
                .expect("service signals pending takes")
                .before(org, end);
            let skip = taken_among(&rows, |taken, id| {
                taken.took_before(id, end) || mine.contains(id)
            })
            .await?;
            merge_rows(rows, start, cutover, |id| !skip.contains(id))
        }
    };
    window.scan_records = scan_records;
    Ok(window)
}

/// The rows of event windows `[from, last]` that windows ending before `before` took, for a cold
/// ring: late counts come back at their own event window.
pub async fn read_taken(
    org: &str,
    (from, last): (i64, i64),
    before: i64,
) -> anyhow::Result<StagedWindow> {
    let Some(cutover) = cutover() else {
        return Ok(StagedWindow::default());
    };
    let from = from.max(cutover);
    if last < from {
        return Ok(StagedWindow::default());
    }
    let interval = window_us();
    let stamps = (from - interval, before + interval + staging_delay());
    let (rows, scan_records) = staged_rows(org, (from, last), stamps)
        .await?
        .unwrap_or_default();
    let takes = takes_rows(org, (from + interval, before - interval)).await?;
    let chained = chained_ids(&takes, (from, last), prev_closed(org, before - interval));
    let seen: HashSet<&str> = rows.iter().map(|row| row.batch_id.as_str()).collect();
    let unseen: Result<Vec<String>, i64> = chained
        .as_ref()
        .map(|ids| {
            ids.iter()
                .filter(|id| !seen.contains(id.as_str()))
                .cloned()
                .collect()
        })
        .map_err(|end| *end);
    wait_for(org, &format!("cold read before {before}"), &unseen)?;
    let keep = chained.unwrap_or_default();
    let mut window = merge_rows(rows, last, from, |id| keep.contains(id));
    window.scan_records = scan_records;
    Ok(window)
}

/// Writes what the window at `start` took for `org` and returns its attempt; it lands before
/// the take is noted, and counts only once the org's cursor names it.
pub async fn write_takes(org: &str, start: i64, staged: &StagedWindow) -> anyhow::Result<String> {
    let seq = ATTEMPT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let takes = Takes {
        prev: prev_closed(org, start),
        ids: staged.event_ids.clone(),
        attempt: format!("{}-{seq}", *ATTEMPTS),
    };
    let row = TakesRow {
        window_end: start + window_us(),
        payload: serde_json::to_string(&takes)?,
    };
    super::writer::write_logs(
        org,
        SERVICE_SIGNAL_TAKES_STREAM,
        &[serde_json::to_value(row)?],
        super::ingest::STAGING_RETENTION_DAYS,
    )
    .await?;
    Ok(takes.attempt)
}

/// Seeds the org's newest moved window from its durable cursor, once per plan, and resolves a
/// reservation whose compare-and-set or finish was cut off.
pub fn note_cursor(org: &str, own: Option<Cursor>) -> Resume {
    {
        let mut closed = CLOSED.lock().expect("service signals closed windows");
        match &own {
            Some(end) => closed.insert(org.to_string(), end.clone()),
            None => closed.remove(org),
        };
    }
    let mut reserved = RESERVED.lock().expect("service signals reserved windows");
    let Some(held) = reserved.get_mut(org) else {
        return Resume::Next;
    };
    // An SQL window's cursor names no attempt, so only a move that answered Ok is known ours.
    if own.as_ref() == Some(&held.cursor) && (held.landed || !held.cursor.1.is_empty()) {
        held.landed = true;
        return Resume::Replay(held.cursor.0);
    }
    // The move did not land, so the fold is retried as any failed window is.
    if own == held.from {
        reserved.remove(org);
        return Resume::Next;
    }
    reserved.remove(org);
    PENDING
        .lock()
        .expect("service signals pending takes")
        .takes
        .remove(org);
    APPLIED.lock().expect("service signals applied").remove(org);
    HEADS.lock().expect("service signals heads").remove(org);
    Resume::Restart
}

/// The org's cursor when its window ending at `start` closed, as its takes chain's link back.
pub fn prev_closed(org: &str, start: i64) -> Option<Cursor> {
    CLOSED
        .lock()
        .expect("service signals closed windows")
        .get(org)
        .filter(|(end, _)| *end == start)
        .cloned()
}

/// The applied ids when the org's series already holds the window ending `end`.
pub fn applied(org: &str, end: i64) -> Option<HashSet<String>> {
    APPLIED
        .lock()
        .expect("service signals applied")
        .get(org)
        .filter(|(at, _)| *at == end)
        .map(|(_, ids)| ids.clone())
}

/// Notes that the org's series folded in the window ending `end` with `ids`.
pub fn applied_now(org: &str, end: i64, ids: &[String]) {
    APPLIED
        .lock()
        .expect("service signals applied")
        .insert(org.to_string(), (end, ids.iter().cloned().collect()));
}

/// Notes that the org's window ending `end` took `ids` with its takes record `attempt`; they
/// count as taken here at once, and for every owner once the org's cursor names `attempt`.
pub fn took(org: &str, end: i64, ids: &[String], attempt: &str) {
    PENDING
        .lock()
        .expect("service signals pending takes")
        .took(org, end, attempt, ids);
}

/// The org's cursor now and the one naming its window ending `end`, noted before the
/// compare-and-set so a move cut off mid-call is resolved against the store at the next plan.
pub fn reserve(org: &str, end: i64) -> (Option<Cursor>, Cursor) {
    let to = (
        end,
        PENDING
            .lock()
            .expect("service signals pending takes")
            .attempt(org, end),
    );
    let from = CLOSED
        .lock()
        .expect("service signals closed windows")
        .get(org)
        .cloned();
    RESERVED
        .lock()
        .expect("service signals reserved windows")
        .insert(
            org.to_string(),
            Reserved {
                from: from.clone(),
                cursor: to.clone(),
                landed: false,
                delivered: false,
            },
        );
    (from, to)
}

/// Notes that the org's cursor now names `cursor`, so only this owner writes that window.
pub fn reserved(org: &str, cursor: &Cursor) {
    if let Some(held) = RESERVED
        .lock()
        .expect("service signals reserved windows")
        .get_mut(org)
        .filter(|held| held.cursor == *cursor)
    {
        held.landed = true;
    }
    CLOSED
        .lock()
        .expect("service signals closed windows")
        .insert(org.to_string(), cursor.clone());
}

/// This owner's moved cursor naming the org's window ending `end`, and whether it was sent.
pub fn reservation(org: &str, end: i64) -> Option<(Cursor, bool)> {
    RESERVED
        .lock()
        .expect("service signals reserved windows")
        .get(org)
        .filter(|held| held.landed && held.cursor.0 == end)
        .map(|held| (held.cursor.clone(), held.delivered))
}

/// Notes that the outputs of the window `cursor` names were sent.
pub fn delivered(org: &str, cursor: &Cursor) {
    if let Some(held) = RESERVED
        .lock()
        .expect("service signals reserved windows")
        .get_mut(org)
        .filter(|held| held.cursor == *cursor)
    {
        held.delivered = true;
    }
}

/// Whether the org holds a window this owner moved and has not finished.
pub fn is_reserved(org: &str) -> bool {
    RESERVED
        .lock()
        .expect("service signals reserved windows")
        .contains_key(org)
}

/// Ends the org's reservation of the window ending `end`; its takes then wait in the next taken
/// record, and count as taken here at once.
pub fn finished(org: &str, end: i64) {
    {
        let mut reserved = RESERVED.lock().expect("service signals reserved windows");
        if reserved.get(org).is_some_and(|held| held.cursor.0 == end) {
            reserved.remove(org);
        }
    }
    let mut pending = PENDING.lock().expect("service signals pending takes");
    let takes = pending.moved(org, end, now_micros());
    if let Some(taken) = TAKEN.lock().expect("service signals taken").as_mut() {
        taken.absorb(&takes);
    }
    pending.unwritten.absorb(&takes);
}

/// Writes the finished windows' takes as one taken record; they stay pending until it lands.
pub async fn commit(now: i64) -> anyhow::Result<()> {
    commit_with(now, |record| {
        db::service_signals::put_taken(now, &LOCAL_NODE.uuid, record)
    })
    .await
}

/// [`commit`] through `put`; a write that fails or is cancelled leaves the record pending.
pub(super) async fn commit_with<F, Fut>(now: i64, put: F) -> anyhow::Result<()>
where
    F: FnOnce(bytes::Bytes) -> Fut,
    Fut: std::future::Future<Output = anyhow::Result<()>>,
{
    let _one = COMMIT.lock().await;
    let record = PENDING
        .lock()
        .expect("service signals pending takes")
        .unwritten
        .clone();
    if record.is_empty() {
        return Ok(());
    }
    put(serde_json::to_vec(&record)?.into()).await?;
    {
        let mut pending = PENDING.lock().expect("service signals pending takes");
        // Takes added meanwhile stay, and the next record holds this one's again.
        if pending.unwritten == record {
            pending.unwritten = Taken::default();
        }
    }
    let cutoff = now - MAX_BACKLOG_MICROS;
    if let Some(taken) = TAKEN.lock().expect("service signals taken").as_mut() {
        taken.forget_before(cutoff);
    }
    if let Err(error) = db::service_signals::delete_taken_before(cutoff).await {
        log::warn!("[ServiceSignals] taken records before {cutoff} not deleted: {error}");
    }
    Ok(())
}

/// Forgets the takes, pending commits, reservations and applied windows; a claim reloads the
/// takes from the store.
pub fn forget_taken() {
    *TAKEN.lock().expect("service signals taken") = None;
    *PENDING.lock().expect("service signals pending takes") = Default::default();
    RESERVED
        .lock()
        .expect("service signals reserved windows")
        .clear();
    APPLIED.lock().expect("service signals applied").clear();
    CLOSED
        .lock()
        .expect("service signals closed windows")
        .clear();
    HEADS.lock().expect("service signals heads").clear();
    COLD_WAITS
        .lock()
        .expect("service signals cold waits")
        .clear();
    COLD_WAITING.set(0);
}

/// Forgets the applied windows of orgs `keep` refuses, as their series are.
pub fn forget_applied(keep: impl Fn(&str) -> bool) {
    APPLIED
        .lock()
        .expect("service signals applied")
        .retain(|org, _| keep(org));
    let mut waits = COLD_WAITS.lock().expect("service signals cold waits");
    waits.retain(|org, _| keep(org));
    COLD_WAITING.set(waits.len() as i64);
}

pub fn cutover() -> Option<i64> {
    *CUTOVER.lock().expect("service signals cutover")
}

/// Reads C, or sets it once every online ingester counts; a failed read keeps the last C.
pub async fn refresh_cutover(interval: i64) -> Option<i64> {
    let read = async {
        let persisted = db::service_signals::get_cutover().await?;
        if persisted.is_some() {
            return Ok::<_, anyhow::Error>(persisted);
        }
        let mut online: Vec<String> = infra::cluster::get_cached_online_ingester_nodes()
            .await
            .unwrap_or_default()
            .into_iter()
            .map(|node| node.uuid)
            .collect();
        // A local-mode node keeps no node list; it is the only ingester.
        if online.is_empty() && config::get_config().common.local_mode {
            online.push(LOCAL_NODE.uuid.clone());
        }
        let since = db::service_signals::list_stage_since().await?;
        match next_cutover(None, &online, &since, interval) {
            Some(at) => Ok(Some(db::service_signals::put_cutover_once(at).await?)),
            None => Ok(None),
        }
    };
    match read.await {
        Ok(found) => {
            let mut current = CUTOVER.lock().expect("service signals cutover");
            if found.is_some() && *current != found {
                log::info!("[ServiceSignals] windows from {found:?} roll up staged ingest counts");
            }
            *current = found.or(*current);
            *current
        }
        Err(error) => {
            log::warn!(
                "[ServiceSignals] cutover unknown, keeping {:?}: {error}",
                cutover()
            );
            cutover()
        }
    }
}

/// A persisted C stands; otherwise C is the first window after the latest online ingester's start.
pub fn next_cutover(
    persisted: Option<i64>,
    online: &[String],
    since: &HashMap<String, i64>,
    interval: i64,
) -> Option<i64> {
    if persisted.is_some() {
        return persisted;
    }
    if online.is_empty() {
        return None;
    }
    let latest = online
        .iter()
        .map(|node| since.get(node).copied())
        .collect::<Option<Vec<i64>>>()?
        .into_iter()
        .max()?;
    Some(align_down(latest, interval) + interval)
}

/// T2 folded to the top operations per scope with `__other__`, or T1 per scope, and T3.
pub fn trace_hits(partial: &StreamPartial, folded: bool) -> TraceHits {
    let mut scopes: BTreeMap<Scope, Vec<(&str, &SpanCounts)>> = BTreeMap::new();
    let mut whole: BTreeMap<Scope, SpanCounts> = BTreeMap::new();
    for ((service, where_key, version, image, operation), counts) in &partial.spans {
        let scope = (
            service.as_str(),
            where_key.as_str(),
            version.as_str(),
            image.as_deref(),
        );
        match operation {
            Some(operation) if folded => scopes
                .entry(scope)
                .or_default()
                .push((operation.as_str(), counts)),
            _ if folded => {}
            _ => whole
                .entry(scope)
                .or_insert_with(|| SpanCounts::new(counts.min_ts))
                .merge(counts.clone()),
        }
    }
    let mut spans = Vec::new();
    for (scope, counts) in whole {
        spans.push(span_hit(scope, None, &counts, None));
    }
    for (scope, mut operations) in scopes {
        operations.sort_by(|a, b| b.1.requests.cmp(&a.1.requests).then(a.0.cmp(b.0)));
        let mut rows: BTreeMap<&str, (SpanCounts, u64)> = BTreeMap::new();
        for (rank, (operation, counts)) in operations.into_iter().enumerate() {
            let label = if rank < T2_TOP_N {
                operation
            } else {
                OTHER_OPERATION
            };
            let (row, members) = rows
                .entry(label)
                .or_insert_with(|| (SpanCounts::new(counts.min_ts), 0));
            row.merge(counts.clone());
            *members += 1;
        }
        for (operation, (counts, members)) in rows {
            spans.push(span_hit(scope, Some(operation), &counts, Some(members)));
        }
    }
    let pods = partial
        .pods
        .iter()
        .map(
            |((service, where_key, version, namespace, pod, workload, container), counts)| {
                json!({
                    "service": service,
                    "where_key": where_key,
                    "version": version,
                    "env": counts.env,
                    "k8s_namespace": namespace,
                    "k8s_pod": pod,
                    "k8s_workload": workload,
                    "k8s_workload_kind": counts.kind,
                    "k8s_container": container,
                    "spans": counts.spans,
                    "min_ts": counts.min_ts,
                    "max_ts": counts.max_ts,
                })
            },
        )
        .collect();
    TraceHits { spans, pods }
}

/// R1 per raw identity, R2 and R3 ordered and limited as their SQL does.
pub fn rum_hits(partial: &StreamPartial) -> RumHits {
    let r1 = partial
        .rum
        .iter()
        .map(|((service, env, version), counts)| {
            let mut hit = rum_hit(service, env, version, counts);
            hit["sessions"] = json!(counts.sessions.count());
            hit["loading_time_hist"] = json!(counts.loading);
            hit
        })
        .collect();
    let mut errors: Vec<_> = partial.errors.iter().collect();
    errors.sort_by(|a, b| b.1.count.cmp(&a.1.count).then_with(|| a.0.cmp(b.0)));
    errors.truncate(CANDIDATE_LIMIT);
    let r2 = errors
        .into_iter()
        .map(
            |((service, env, version, error_type, message, handling), counts)| {
                json!({
                    "service": service,
                    "env": env,
                    "version": version,
                    "error_type": error_type,
                    "error_message": message,
                    "error_handling": handling,
                    "count": counts.count,
                    "sample": counts.sample,
                    "sample_stack": counts.stack,
                    "min_ts": counts.min_ts,
                    "max_ts": counts.max_ts,
                })
            },
        )
        .collect();
    let mut pages: Vec<_> = partial
        .pages
        .iter()
        .map(|((service, env, version, page), counts)| {
            let mut hit = rum_hit(service, env, version, counts);
            hit["page"] = json!(page);
            (counts.views.count(), (service, env, version, page), hit)
        })
        .collect();
    pages.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    pages.truncate(CANDIDATE_LIMIT);
    let r3 = pages.into_iter().map(|(.., hit)| hit).collect();
    RumHits { r1, r2, r3 }
}

/// The distinct K1 rows of one staged metrics window.
pub fn k1_hits(partial: &StreamPartial) -> Vec<Value> {
    partial
        .k1
        .iter()
        .map(|(namespace, pod, container, image, image_id, cluster)| {
            json!({
                "namespace": namespace,
                "pod": pod,
                "container": container,
                "image": image,
                "image_id": image_id,
                "k8s_cluster": cluster,
            })
        })
        .collect()
}

/// Adds one observation, already in the writer's unit, to a histogram.
pub fn observe_hist(hist: &mut Option<Histogram>, value: f64) {
    let hist = hist.get_or_insert_with(Histogram::default);
    hist.counts[index_of(value)] += 1;
    hist.sum += value;
}

/// Keeps the larger text as SQL `MAX` does: a null never wins.
pub fn max_text(mine: &mut Option<String>, theirs: Option<&str>) {
    if theirs.is_some() && theirs > mine.as_deref() {
        *mine = theirs.map(str::to_string);
    }
}

/// Keeps the smaller text as SQL `MIN` does: a null never wins.
pub fn min_text(mine: &mut Option<String>, theirs: Option<&str>) {
    if let Some(theirs) = theirs
        && mine.as_deref().is_none_or(|current| theirs < current)
    {
        *mine = Some(theirs.to_string());
    }
}

/// The staged rows of event windows `[from, last]` stamped in `stamps`; `None` before the stream
/// exists.
async fn staged_rows(
    org: &str,
    (from, last): (i64, i64),
    stamps: (i64, i64),
) -> anyhow::Result<Option<(Vec<StagedRow>, usize)>> {
    let schema = infra::schema::get(org, SERVICE_SIGNAL_PARTIALS_STREAM, StreamType::Logs).await?;
    if schema.fields().is_empty() {
        return Ok(None);
    }
    let sql = format!(
        "SELECT {STAGED_COLUMNS} FROM \"{SERVICE_SIGNAL_PARTIALS_STREAM}\" WHERE window_start >= {from} AND window_start <= {last}"
    );
    let sql = format!("{sql} ORDER BY _timestamp, batch_id");
    Ok(Some(fetch_pages(org, &sql, stamps).await?))
}

/// The takes records of windows ending in `[first, last]`; a record lands after its window ends.
async fn takes_rows(org: &str, (first, last): (i64, i64)) -> anyhow::Result<Vec<(i64, Takes)>> {
    if last < first {
        return Ok(Vec::new());
    }
    let schema = infra::schema::get(org, SERVICE_SIGNAL_TAKES_STREAM, StreamType::Logs).await?;
    if schema.fields().is_empty() {
        return Ok(Vec::new());
    }
    let sql = format!(
        "SELECT window_end, payload FROM \"{SERVICE_SIGNAL_TAKES_STREAM}\" WHERE window_end >= {first} AND window_end <= {last} ORDER BY _timestamp, window_end"
    );
    let (rows, _) = fetch_pages::<TakesRow>(org, &sql, (first, now_micros() + 1)).await?;
    rows.into_iter()
        .map(|row| Ok((row.window_end, serde_json::from_str(&row.payload)?)))
        .collect()
}

/// The batch ids of `rows` that `pick` selects from the region's takes.
async fn taken_among(
    rows: &[StagedRow],
    pick: impl Fn(&Taken, &str) -> bool,
) -> anyhow::Result<HashSet<String>> {
    with_taken(|taken| {
        rows.iter()
            .filter(|row| pick(taken, &row.batch_id))
            .map(|row| row.batch_id.clone())
            .collect()
    })
    .await
}

/// Runs `read` on the region's takes, loaded once per claim.
async fn with_taken<R>(read: impl FnOnce(&Taken) -> R) -> anyhow::Result<R> {
    let loaded = TAKEN.lock().expect("service signals taken").is_some();
    if !loaded {
        let mut taken = Taken::default();
        for record in db::service_signals::list_taken(None).await? {
            taken.absorb(&serde_json::from_slice(&record)?);
        }
        taken.absorb(
            &PENDING
                .lock()
                .expect("service signals pending takes")
                .unwritten,
        );
        TAKEN
            .lock()
            .expect("service signals taken")
            .get_or_insert(taken);
    }
    let held = TAKEN.lock().expect("service signals taken");
    let taken = held
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("service signals takes forgotten mid-read"))?;
    Ok(read(taken))
}

/// Adds the takes of the org's stored cursor chain that no taken record holds, once per claim:
/// an owner can stop after moving a cursor and before writing its taken record.
async fn add_unheld_head(org: &str) -> anyhow::Result<()> {
    if HEADS.lock().expect("service signals heads").contains(org) {
        return Ok(());
    }
    let head = CLOSED
        .lock()
        .expect("service signals closed windows")
        .get(org)
        .cloned()
        .filter(|(_, attempt)| !attempt.is_empty());
    if let Some(head) = head
        && !with_taken(|taken| taken.holds_attempt(&head.1)).await?
    {
        // Each tick first lands a commit and moves an org at most MAX_WINDOWS_PER_TICK windows.
        let first = head.0 - MAX_WINDOWS_PER_TICK as i64 * window_us();
        let takes = takes_rows(org, (first, head.0)).await?;
        let unheld = with_taken(|taken| unheld_chain(&takes, head, taken, now_micros())).await?;
        let found = unheld.as_ref().map(|_| Vec::new()).map_err(|end| *end);
        wait_for(org, "cursor chain", &found)?;
        let record = unheld.unwrap_or_default();
        if let Some(taken) = TAKEN.lock().expect("service signals taken").as_mut() {
            taken.absorb(&record);
        }
        PENDING
            .lock()
            .expect("service signals pending takes")
            .unwritten
            .absorb(&record);
    }
    HEADS
        .lock()
        .expect("service signals heads")
        .insert(org.to_string());
    Ok(())
}

/// Pages one ordered read of a feature-owned stream; returns its rows and records scanned.
async fn fetch_pages<T: DeserializeOwned>(
    org: &str,
    sql: &str,
    (start, end): (i64, i64),
) -> anyhow::Result<(Vec<T>, usize)> {
    let (mut rows, mut scanned) = (Vec::new(), 0);
    loop {
        let request = config::meta::search::Request {
            query: config::meta::search::Query {
                sql: sql.to_string(),
                start_time: start,
                end_time: end,
                from: rows.len() as i64,
                size: STAGE_PAGE_ROWS as i64,
                ..Default::default()
            },
            use_cache: false,
            regions: vec!["local".to_string()],
            clusters: vec![config::get_cluster_name()],
            ..Default::default()
        };
        let response = crate::search::search(
            &config::ider::generate(),
            org,
            StreamType::Logs,
            None,
            &request,
        )
        .await?;
        anyhow::ensure!(!response.is_partial, "partial service signals staging read");
        scanned += response.scan_records;
        let page = response.hits.len();
        for hit in response.hits {
            rows.push(serde_json::from_value(hit)?);
        }
        if page < STAGE_PAGE_ROWS {
            return Ok((rows, scanned));
        }
    }
}

fn span_hit(
    (service, where_key, version, image): Scope,
    operation: Option<&str>,
    counts: &SpanCounts,
    members: Option<u64>,
) -> Value {
    let mut hit = json!({
        "service": service,
        "where_key": where_key,
        "version": version,
        "image": image,
        "env": counts.env,
        "requests": counts.requests,
        "errors": counts.errors,
        "latency_hist": counts.latency,
        "min_ts": counts.min_ts,
        "max_ts": counts.max_ts,
    });
    if let Some(operation) = operation {
        hit["operation"] = json!(operation);
        hit["operations"] = json!(members.unwrap_or(1));
    }
    hit
}

fn rum_hit(
    service: &str,
    env: &Option<String>,
    version: &Option<String>,
    counts: &RumCounts,
) -> Value {
    json!({
        "service": service,
        "env": env,
        "version": version,
        "views": counts.views.count(),
        "error_views": counts.error_views.count(),
        "errors": counts.errors,
        "lcp_hist": counts.lcp,
        "inp_hist": counts.inp,
        "cls_hist": counts.cls,
        "min_ts": counts.min_ts,
        "max_ts": counts.max_ts,
    })
}

fn absorb_map<K: Ord + HeapBytes, V: HeapBytes + Clone>(
    mine: &mut BTreeMap<K, V>,
    theirs: BTreeMap<K, V>,
    cap: usize,
    budget: &mut usize,
    merge: fn(&mut V, V),
) -> Drops {
    let mut drops = Drops::default();
    for (key, value) in theirs {
        if let Some(slot) = mine.get_mut(&key) {
            if !merge_within(slot, value, budget, merge) {
                drops.over_budget += 1;
            }
        } else if mine.len() >= cap {
            drops.capped += 1;
        } else if entry_bytes(&key, &value) > *budget {
            drops.over_budget += 1;
        } else {
            *budget -= entry_bytes(&key, &value);
            mine.insert(key, value);
        }
    }
    drops
}

/// Merges `value` into `slot` and charges its growth to `budget`; false, with `slot` unchanged,
/// when the growth does not fit.
fn merge_within<V: HeapBytes + Clone>(
    slot: &mut V,
    value: V,
    budget: &mut usize,
    merge: fn(&mut V, V),
) -> bool {
    let before = slot.heap_bytes();
    // A merge grows a value by at most both sides' heap, so only a tight budget needs a trial copy.
    if before.saturating_add(value.heap_bytes()) <= *budget {
        merge(slot, value);
        *budget = budget.saturating_sub(slot.heap_bytes().saturating_sub(before));
        return true;
    }
    let mut trial = slot.clone();
    merge(&mut trial, value);
    let growth = trial.heap_bytes().saturating_sub(before);
    if growth > *budget {
        return false;
    }
    *budget -= growth;
    *slot = trial;
    true
}

fn map_bytes<K: HeapBytes, V: HeapBytes>(map: &BTreeMap<K, V>) -> usize {
    map.iter().map(|(key, value)| entry_bytes(key, value)).sum()
}

fn entry_bytes<K: HeapBytes, V: HeapBytes>(key: &K, value: &V) -> usize {
    BTREE_SLACK * std::mem::size_of::<(K, V)>() + key.heap_bytes() + value.heap_bytes()
}

/// A kind's bound at any service count: its upper clamp.
fn upper(kind: Kind) -> usize {
    kind.bound(usize::MAX / 64, usize::MAX / 64)
}

fn add_hist(mine: &mut Option<Histogram>, theirs: Option<Histogram>) {
    match (mine.as_mut(), theirs) {
        (Some(acc), Some(other)) => acc.add(&other),
        (None, theirs) => *mine = theirs,
        (Some(_), None) => {}
    }
}

fn widen(min: &mut i64, max: &mut i64, other_min: i64, other_max: i64) {
    *min = (*min).min(other_min);
    *max = (*max).max(other_max);
}

/// The batch ids of event windows `[from, last]` that the org's cursor chain from `prev` took;
/// `Err(end)` when the takes record the chain names for the window ending `end` is not visible.
fn chained_ids(
    takes: &[(i64, Takes)],
    (from, last): (i64, i64),
    mut prev: Option<Cursor>,
) -> Result<BTreeSet<String>, i64> {
    let mut ids = BTreeSet::new();
    // Rows of event windows from `from` on were taken by windows ending after it.
    while let Some((end, attempt)) = prev.filter(|(end, _)| *end > from) {
        let Some((_, here)) = takes
            .iter()
            .find(|(at, takes)| *at == end && takes.attempt == attempt)
        else {
            return Err(end);
        };
        ids.extend(
            here.ids
                .range(from..=last)
                .flat_map(|(_, ids)| ids.iter().cloned()),
        );
        prev = here.prev.clone();
    }
    Ok(ids)
}

/// The takes of the chain from `head` back that `taken` does not hold, as one record; `Err(end)`
/// when the chain's takes record of the window ending `end` is not visible.
fn unheld_chain(
    takes: &[(i64, Takes)],
    head: Cursor,
    taken: &Taken,
    now: i64,
) -> Result<Taken, i64> {
    let mut record = Taken::default();
    let mut next = Some(head);
    while let Some((end, attempt)) =
        next.filter(|(_, attempt)| !attempt.is_empty() && !taken.holds_attempt(attempt))
    {
        let Some((_, here)) = takes
            .iter()
            .find(|(at, takes)| *at == end && takes.attempt == attempt)
        else {
            return Err(end);
        };
        record.take_attempt(&attempt, now);
        for id in here.ids.values().flatten() {
            record.take(id, end);
        }
        next = here.prev.clone();
    }
    Ok(record)
}

/// Fails with [`ColdWait`] while the org lacks `unseen`; the first miss of a stall logs a WARN.
fn wait_for(org: &str, what: &str, unseen: &Result<Vec<String>, i64>) -> anyhow::Result<()> {
    let read = {
        let mut waits = COLD_WAITS.lock().expect("service signals cold waits");
        let read = cold_read(&mut waits, org, unseen, now_micros());
        COLD_WAITING.set(waits.len() as i64);
        read
    };
    let lacking = match unseen {
        Ok(ids) => format!("{} taken rows", ids.len()),
        Err(end) => format!("the takes record of the window ending {end}"),
    };
    match read {
        ColdRead::Complete => Ok(()),
        ColdRead::Stalled => {
            log::warn!(
                "[ServiceSignals] org={org} {what} misses {lacking}; the org waits until they are searchable"
            );
            Err(ColdWait(lacking).into())
        }
        ColdRead::Waiting => Err(ColdWait(lacking).into()),
    }
}

/// Whether a cold read is complete, or its org starts or keeps waiting; the wait has no bound,
/// as the owner never rebuilds from partial data.
fn cold_read(
    waits: &mut HashMap<String, i64>,
    org: &str,
    unseen: &Result<Vec<String>, i64>,
    now: i64,
) -> ColdRead {
    if unseen.as_ref().is_ok_and(Vec::is_empty) {
        waits.remove(org);
        return ColdRead::Complete;
    }
    if waits.contains_key(org) {
        return ColdRead::Waiting;
    }
    waits.insert(org.to_string(), now);
    ColdRead::Stalled
}

/// `sender-seq`, the sender being the node and its process start.
fn parse_batch(id: &str) -> Option<(&str, u64)> {
    let (sender, seq) = id.rsplit_once('-')?;
    Some((sender, seq.parse().ok()?))
}

/// Adds `(lo, hi)` taken at `end` to disjoint ranges; the earliest end of a sequence stands.
fn take_range(ranges: &mut BTreeMap<u64, (u64, i64)>, (lo, hi): (u64, u64), end: i64) {
    let mut overlapping: Vec<(u64, u64, i64)> = ranges
        .range(..=hi)
        .rev()
        .take_while(|(_, (h, _))| *h >= lo)
        .map(|(l, (h, e))| (*l, *h, *e))
        .collect();
    overlapping.reverse();
    let (mut pieces, mut next) = (Vec::new(), lo);
    for (l, h, e) in overlapping {
        ranges.remove(&l);
        let (a, b) = (l.max(lo), h.min(hi));
        if l < lo {
            pieces.push((l, lo - 1, e));
        }
        if next < a {
            pieces.push((next, a - 1, end));
        }
        pieces.push((a, b, e.min(end)));
        if h > hi {
            pieces.push((hi + 1, h, e));
        }
        next = b + 1;
    }
    if next <= hi {
        pieces.push((next, hi, end));
    }
    for (l, h, e) in pieces {
        insert_merged(ranges, (l, h), e);
    }
}

/// Inserts a range no other overlaps, joined to a neighbour taken by the same window.
fn insert_merged(ranges: &mut BTreeMap<u64, (u64, i64)>, (mut lo, mut hi): (u64, u64), end: i64) {
    if let Some((left, (left_hi, at))) = ranges.range(..lo).next_back().map(|(l, r)| (*l, *r))
        && left_hi + 1 == lo
        && at == end
    {
        ranges.remove(&left);
        lo = left;
    }
    if let Some((right_hi, at)) = ranges.get(&(hi + 1)).copied()
        && at == end
    {
        ranges.remove(&(hi + 1));
        hi = right_hi;
    }
    ranges.insert(lo, (hi, end));
}

fn unstamped(stamp: &i64) -> bool {
    *stamp == 0
}

#[cfg(test)]
mod tests {
    use o2_enterprise::enterprise::service_identity::signals::{
        mappers::{self, WindowCtx},
        series::{CellState, M_REQUESTS, OrgSeries},
    };

    use super::*;

    const INTERVAL: i64 = 300 * SECOND_MICRO_SECS;
    const T0: i64 = 1_799_999_700_000_000;
    const DELAY: i64 = 300 * SECOND_MICRO_SECS;

    fn requests(org: &str, start: i64, n: u64) -> Partials {
        let mut counts = SpanCounts::new(start + 1);
        counts.requests = n;
        let partial = StreamPartial {
            spans: BTreeMap::from([(
                (
                    "checkout".to_string(),
                    "k8s:c1/ns1".to_string(),
                    "1.0".to_string(),
                    None,
                    Some("GET /cart".to_string()),
                ),
                counts,
            )]),
            ..Default::default()
        };
        Partials {
            windows: BTreeMap::from([(
                (
                    org.to_string(),
                    Source::Traces,
                    "default".to_string(),
                    start,
                ),
                partial,
            )]),
        }
    }

    /// One staged row of `n` requests for `window_start`, stamped at `stamp`.
    fn row(org: &str, window_start: i64, stamp: i64, n: u64) -> StagedRow {
        let (_, partial) = requests(org, window_start, n).windows.pop_first().unwrap();
        StagedRow {
            stamp,
            org: org.to_string(),
            window_start,
            node: "n".to_string(),
            batch_id: format!("{window_start}-{stamp}"),
            first_sent: stamp,
            source: Source::Traces,
            source_stream: "default".to_string(),
            payload: serde_json::to_string(&partial).unwrap(),
        }
    }

    /// The window at `start` read from the stored rows in its stamp range, then noted as taken.
    fn read(stored: &[StagedRow], start: i64, cutover: i64, taken: &mut Taken) -> StagedWindow {
        let (from, to) = read_range(start, INTERVAL, DELAY);
        let end = start + INTERVAL;
        let rows = stored
            .iter()
            .filter(|row| (from..to).contains(&row.stamp))
            .cloned()
            .collect();
        let window = merge_rows(rows, start, cutover, |id| !taken.took_before(id, end));
        for id in &window.ids {
            taken.take(id, end);
        }
        window
    }

    fn by_event(window: &StagedWindow) -> Vec<(i64, u64)> {
        window
            .events
            .iter()
            .map(|(at, partials)| (*at, total(partials.values())))
            .collect()
    }

    fn total<'a>(partials: impl IntoIterator<Item = &'a StreamPartial>) -> u64 {
        partials
            .into_iter()
            .flat_map(|partial| partial.spans.values())
            .map(|counts| counts.requests)
            .sum()
    }

    #[test]
    fn late_partial_lands_in_next_written_window() {
        let org = "late-partial-org";
        let took = T0 + INTERVAL + DELAY;
        let stored = [
            row(org, T0, T0 + 1, 5),
            // Stamped before T0 takes its rows, a count joins its own window.
            row(org, T0, took - 1, 4),
            // Stamped after, it joins the next window still to take rows, once.
            row(org, T0, took, 3),
            row(org, T0, took + INTERVAL, 6),
            row(org, T0 + INTERVAL, T0 + INTERVAL + 1, 2),
        ];
        let before = super::super::writer::dropped(org, KIND_STAGE_DROPPED);
        let mut series = OrgSeries::default();
        let (mut totals, mut own) = (Vec::new(), Vec::new());
        let (mut taken, mut takes) = (Taken::default(), Vec::new());
        for start in [T0, T0 + INTERVAL, T0 + 2 * INTERVAL] {
            // Reads overlap, so a row an earlier window took is read again and skipped.
            let staged = read(&stored, start, T0, &mut taken);
            let prev = (start > T0).then(|| (start, format!("new-{}", start - INTERVAL)));
            let (ids, attempt) = (staged.event_ids.clone(), format!("new-{start}"));
            takes.push((start + INTERVAL, Takes { prev, ids, attempt }));
            totals.push(total(staged.partials.values()));
            // Each count keeps its event window too, which detection's ring takes.
            own.push(by_event(&staged));
            let ctx = WindowCtx {
                org_id: org.to_string(),
                source_stream: "default".to_string(),
                window_start: start,
                window_secs: 300,
                written_at: start,
                cluster: "c".to_string(),
            };
            let hits = trace_hits(
                &staged.partials[&(Source::Traces, "default".to_string())],
                true,
            );
            let rows = mappers::fold_t1(&mappers::map_t2(&ctx, &hits.spans, &Default::default()));
            super::super::writer::apply_window(
                org,
                &mut series,
                start,
                start + INTERVAL,
                &[&rows],
                &[],
            );
        }
        assert_eq!(totals, [9, 5, 6]);
        assert_eq!(
            own,
            [
                vec![(T0, 9)],
                vec![(T0, 3), (T0 + INTERVAL, 2)],
                vec![(T0, 6)]
            ]
        );
        let written: u64 = series
            .groups
            .iter()
            .flat_map(|(_, state)| &state.cells)
            .filter(|(cell, _)| cell.metric == M_REQUESTS)
            .map(|(_, state)| match state {
                CellState::Count { value, .. } => *value,
                CellState::Hist { .. } => 0,
            })
            .sum();
        assert_eq!(written, 20);
        // A new owner retrying the third window reads cold what the chain from the org's cursor
        // took, each at its event window; the retried window's own rows stay out.
        let cursor = (T0 + 2 * INTERVAL, format!("new-{}", T0 + INTERVAL));
        let chain =
            |takes: &[(i64, Takes)]| chained_ids(takes, (T0, T0 + INTERVAL), Some(cursor.clone()));
        let keep = chain(&takes).unwrap();
        let cold = merge_rows(stored.to_vec(), T0 + INTERVAL, T0, |id| keep.contains(id));
        assert_eq!(by_event(&cold), [(T0, 12), (T0 + INTERVAL, 2)]);
        // A missing taken row or chained record keeps it waiting with no bound.
        let check = |rows: &[StagedRow], takes: &[(i64, Takes)]| {
            let seen: HashSet<&str> = rows.iter().map(|row| row.batch_id.as_str()).collect();
            chain(takes).map(|ids| {
                ids.into_iter()
                    .filter(|id| !seen.contains(id.as_str()))
                    .collect::<Vec<_>>()
            })
        };
        let missing_row = [&stored[..1], &stored[2..]].concat();
        let complete = check(&stored, &takes);
        assert_eq!(complete, Ok(vec![]));
        let lacking_row = check(&missing_row, &takes);
        assert_eq!(lacking_row, Ok(vec![stored[1].batch_id.clone()]));
        assert_eq!(check(&stored, &takes[1..]), Err(T0 + INTERVAL));
        // An old owner took the first window, but its cursor failed to move, so only the cursor
        // a new owner moved names a takes record, and the chain never reads the old one.
        let old = (
            T0 + INTERVAL,
            Takes {
                prev: None,
                ids: BTreeMap::from([(T0, vec![stored[0].batch_id.clone(), "old-only-1".into()])]),
                attempt: "old-7".to_string(),
            },
        );
        let old_only = check(&stored, &[std::slice::from_ref(&old), &takes[1..]].concat());
        assert_eq!(old_only, Err(T0 + INTERVAL));
        let with_old = [&[old], &takes[..]].concat();
        assert_eq!(check(&stored, &with_old), complete);
        assert_eq!(chain(&with_old), Ok(keep));
        // The new owner's retake misses a row; only moved takes land, so the next window takes
        // that row and every count lands once.
        let (mut new, mut durable, mut retaken) = (Pending::default(), Taken::default(), vec![]);
        for (start, rows) in [(T0, &missing_row), (T0 + INTERVAL, &stored.to_vec())] {
            let staged = read(rows, start, T0, &mut durable.clone());
            new.took(org, start + INTERVAL, &format!("new-{start}"), &staged.ids);
            durable.absorb(&new.moved(org, start + INTERVAL, start));
            retaken.push(total(staged.partials.values()));
        }
        assert_eq!(retaken, [5, 9]);
        assert!(durable.holds_attempt(&format!("new-{T0}")) && !durable.holds_attempt("old-7"));
        // Had it stopped after moving its cursor, the next owner adds exactly what the cursor's
        // record took, or waits while that record is not visible.
        let head = (T0 + INTERVAL, format!("new-{T0}"));
        let retake = (
            T0 + INTERVAL,
            Takes {
                prev: None,
                ids: BTreeMap::from([(T0, vec![stored[0].batch_id.clone()])]),
                attempt: head.1.clone(),
            },
        );
        let added = unheld_chain(
            &[with_old[0].clone(), retake],
            head.clone(),
            &Taken::default(),
            T0,
        );
        let added = added.unwrap();
        assert_eq!(
            (
                added.end_of(&stored[0].batch_id),
                added.end_of("old-only-1")
            ),
            (Some(T0 + INTERVAL), None)
        );
        assert_eq!(
            unheld_chain(&with_old[..1], head.clone(), &Taken::default(), T0).err(),
            Some(T0 + INTERVAL)
        );
        assert_eq!(
            unheld_chain(&[], head, &added, T0).map(|record| record.is_empty()),
            Ok(true)
        );
        // A retake of a window voids what this owner took after it.
        new.took(
            org,
            T0 + 3 * INTERVAL,
            "new-9",
            &[stored[3].batch_id.clone()],
        );
        new.took(org, T0 + 2 * INTERVAL, "new-10", &[]);
        assert!(new.before(org, T0 + 4 * INTERVAL).is_empty());
        let mut waits = HashMap::new();
        let reads = [
            (T0, &lacking_row),
            (T0 + 100 * INTERVAL, &lacking_row),
            (T0 + 101 * INTERVAL, &old_only),
            (T0 + 102 * INTERVAL, &complete),
        ]
        .map(|(now, unseen)| cold_read(&mut waits, org, unseen, now));
        use ColdRead::{Complete, Stalled, Waiting};
        assert_eq!(reads, [Stalled, Waiting, Waiting, Complete]);
        assert!(waits.is_empty());
        assert_eq!(
            super::super::writer::dropped(org, KIND_STAGE_DROPPED),
            before
        );
    }

    #[test]
    fn cut_over_picks_one_source_per_window() {
        let org = "cutover-org";
        let online = vec!["a".to_string(), "b".to_string()];
        let mut since = HashMap::from([("a".to_string(), T0 + 10)]);
        // b has not started counting, so every window stays on SQL.
        assert_eq!(next_cutover(None, &online, &since, INTERVAL), None);
        since.insert("b".to_string(), T0 + INTERVAL + 5);
        let cutover = next_cutover(None, &online, &since, INTERVAL);
        assert_eq!(cutover, Some(T0 + 2 * INTERVAL));
        // A late joiner, or a restarted ingester, never moves the persisted C.
        since.insert("c".to_string(), T0 + 9 * INTERVAL);
        since.insert("a".to_string(), T0 + 8 * INTERVAL);
        let joined = [online.clone(), vec!["c".to_string()]].concat();
        assert_eq!(next_cutover(cutover, &joined, &since, INTERVAL), cutover);
        let c = cutover.unwrap();
        let stored = [
            row(org, c - INTERVAL, c - INTERVAL + 1, 7),
            // SQL counted the window before C, so its late count is not added to C.
            row(org, c - INTERVAL, c + DELAY, 6),
            row(org, c, c + 1, 4),
            row(org, c + INTERVAL, c + INTERVAL + 1, 1),
        ];
        let mut taken = Taken::default();
        let sources: Vec<Option<u64>> = [c - INTERVAL, c, c + INTERVAL]
            .into_iter()
            .map(|start| {
                staged_from(start, cutover)
                    .map(|c| total(read(&stored, start, c, &mut taken).partials.values()))
            })
            .collect();
        assert_eq!(sources, vec![None, Some(4), Some(1)]);
        assert_eq!(staged_from(c, None), None);
    }
}
