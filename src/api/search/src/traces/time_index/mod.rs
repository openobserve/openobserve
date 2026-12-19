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

mod scan;

use std::{
    collections::HashSet,
    ops::Range,
    sync::{
        LazyLock as Lazy,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use axum::{
    Json,
    extract::Path,
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use config::{
    RwHashMap, get_config,
    meta::{
        search::{Request, SearchEventType},
        stream::StreamType,
        traces::session::{key_in_predicate, quote_identifier, quote_sql_string},
    },
    utils::{json, time::now_micros, util::get_trace_time_index_stream_name},
};
#[cfg(any(feature = "enterprise", test))]
use futures::stream::FuturesUnordered;
use futures::{StreamExt, TryStreamExt};
use hashbrown::HashMap;
use infra::errors::{Error, Result};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::UserEmail,
    authz::unavailable::{AuthzUnavailable, SITE_STREAM_CHECK, unavailable_response},
};
use search_service::input::{CacheMode, RangeLimit, SearchInput};
use serde::Serialize;
use tokio::time::Instant;
use utoipa::ToSchema;

use crate::{
    common::{meta::http::HttpResponse as MetaHttpResponse, utils::http::get_or_create_trace_id},
    traces::time_index::scan::{
        BatchScanner, ScanBounds, ScanOutcome, margin_span, session_uuid_floor,
    },
};

const DAY_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
const EXPAND_WINDOW: i64 = DAY_MICROS;
const SESSION_EXPAND_WINDOW: i64 = 7 * DAY_MICROS;
const MAX_LOOKUP_KEYS: usize = 100;
const LOOKUP_CONCURRENCY: usize = 8;
#[cfg(any(feature = "enterprise", test))]
const LOCATE_PARALLEL_WINDOWS: usize = 4;
const AFFINITY_STREAMS: usize = 2;
const LIST_MARGIN: i64 = 60 * 60 * 1_000_000;

static STREAM_AFFINITY: Lazy<RwHashMap<String, Vec<String>>> = Lazy::new(Default::default);

/// What the lookup key identifies. The timer algorithm is shared; the kind
/// selects the index column and the completeness assumption (expand window):
/// gaps inside a trace are bounded by 24h, gaps inside an LLM session by 7d.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TimeIndexKind {
    Trace,
    Session,
}

impl TimeIndexKind {
    fn column(self) -> &'static str {
        match self {
            Self::Trace => "trace_id",
            Self::Session => "session_id",
        }
    }

    fn expand_window(self) -> i64 {
        match self {
            Self::Trace => EXPAND_WINDOW,
            Self::Session => SESSION_EXPAND_WINDOW,
        }
    }

    fn label(self) -> &'static str {
        match self {
            Self::Trace => "trace",
            Self::Session => "session",
        }
    }

    fn operation(self) -> &'static str {
        match self {
            Self::Trace => "query",
            Self::Session => "query_session",
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, ToSchema)]
pub struct TraceTimeRange {
    pub start_time: i64,
    pub end_time: i64,
}

impl TraceTimeRange {
    fn merge(self, other: Self) -> Self {
        Self {
            start_time: self.start_time.min(other.start_time),
            end_time: self.end_time.max(other.end_time),
        }
    }
}

/// A resolved session range plus the member traces the lookup discovered,
/// each with its own real range. The map can only be missing traces (timeout,
/// gap wider than the expand window, pre-coverage data) — it never contains a
/// wrong claim.
#[derive(Debug)]
pub struct SessionTimeIndexResult {
    pub range: TraceTimeRange,
    pub traces: HashMap<String, TraceTimeRange>,
}

/// Per-key lookup verdict. `NotFound` means the searched bounds were fully
/// scanned without a hit; `Timeout` means the scan gave up, so the key may
/// still exist.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum TimeRangeStatus {
    Found,
    NotFound,
    Timeout,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct TimeRangeResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<String>,
    pub status: TimeRangeStatus,
    /// True when the scan timed out while expanding this found range, so the
    /// range is a lower bound of the real one; retry may extend it.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub partial: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<TraceTimeRange>,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct TraceTimeRangeResponse {
    pub stream: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Legacy single-id field; always null for multi-id requests.
    pub range: Option<TraceTimeRange>,
    pub results: Vec<TimeRangeResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub searched_range: Option<TraceTimeRange>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub partial_coverage: bool,
}

#[derive(Debug, Serialize, ToSchema)]
pub struct OrgTraceTimeRangeResponse {
    pub results: Vec<TimeRangeResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub searched_range: Option<TraceTimeRange>,
    /// True when some trace streams could not be searched (no index, no
    /// permission, or indexing disabled), so `not_found` is not org-wide proof.
    pub partial_coverage: bool,
}

#[derive(Clone, Copy, Debug)]
struct CoveredRange {
    start: i64,
    end: i64,
}

#[derive(Default)]
struct TimerStats {
    locate_rounds: u64,
    expand_rounds: u64,
    timed_out: bool,
}

/// Locate honors the scan bounds (tightened by a caller range); expand honors
/// the hard bounds so a found range is never truncated by the caller range.
struct TimerContext<'a> {
    org_id: &'a str,
    index_stream: &'a str,
    kind: TimeIndexKind,
    key: &'a str,
    key_uuid_ts: Option<i64>,
    bounds: ScanBounds,
    doc_time_min: Option<i64>,
    deadline: Instant,
}

struct LookupParams<'a> {
    org_id: &'a str,
    stream_name: &'a str,
    kind: TimeIndexKind,
    key: &'a str,
    hint_ts: Option<i64>,
    bounds: Option<TraceTimeRange>,
    deadline: Instant,
}

/// The parsed query parameters shared by both time-range handlers.
struct LookupRequest {
    kind: TimeIndexKind,
    keys: Vec<String>,
    hint_ts: Option<i64>,
    bounds: Option<TraceTimeRange>,
}

/// One (key, stream) fan-out result. For a found key `timed_out` means the
/// scan gave up while completing its margins (a partial range).
struct LookupOutcome {
    key_index: usize,
    stream_index: usize,
    range: Option<TraceTimeRange>,
    timed_out: bool,
}

struct ScanParams<'a> {
    run: &'a LookupRun<'a>,
    stream_index: usize,
}

impl ScanParams<'_> {
    fn stream_name(&self) -> &str {
        &self.run.streams[self.stream_index]
    }
}

/// `resolved` carries the cross-stream pruning across stages.
struct LookupRun<'a> {
    org_id: &'a str,
    streams: &'a [String],
    kind: TimeIndexKind,
    keys: &'a [String],
    key_indexes: HashMap<&'a str, usize>,
    key_uuid_ts: Vec<Option<i64>>,
    hint_ts: Option<i64>,
    bounds: Option<TraceTimeRange>,
    deadline: Instant,
    resolved: Vec<AtomicBool>,
}

impl<'a> LookupRun<'a> {
    fn new(
        org_id: &'a str,
        streams: &'a [String],
        kind: TimeIndexKind,
        keys: &'a [String],
        hint_ts: Option<i64>,
        bounds: Option<TraceTimeRange>,
    ) -> Self {
        Self {
            org_id,
            streams,
            kind,
            keys,
            key_indexes: keys
                .iter()
                .enumerate()
                .map(|(index, key)| (key.as_str(), index))
                .collect(),
            key_uuid_ts: keys
                .iter()
                .map(|key| config::ider::get_start_time_from_trace_id(key))
                .collect(),
            hint_ts,
            bounds,
            deadline: default_deadline(),
            resolved: (0..keys.len()).map(|_| AtomicBool::new(false)).collect(),
        }
    }

    fn all_resolved(&self) -> bool {
        self.resolved
            .iter()
            .all(|flag| flag.load(Ordering::Relaxed))
    }

    /// The bool reports whether any scanned stream lacked index coverage.
    async fn scan(&self, stage: Range<usize>) -> Result<(Vec<LookupOutcome>, bool)> {
        let scans = futures::stream::iter(stage.map(move |stream_index| async move {
            scan_stream(&ScanParams {
                run: self,
                stream_index,
            })
            .await
        }))
        .buffer_unordered(LOOKUP_CONCURRENCY)
        .try_collect::<Vec<Option<Vec<LookupOutcome>>>>()
        .await?;
        let mut coverage_missing = false;
        let mut outcomes = Vec::new();
        for scan in scans {
            match scan {
                Some(scan) => outcomes.extend(scan),
                None => coverage_missing = true,
            }
        }
        Ok((outcomes, coverage_missing))
    }
}

/// One window's worth of index rows: the merged overall range drives the
/// locate/expand state machine, the per-trace rows accumulate into the
/// session result. A trace lookup returns exactly one row.
struct WindowHit {
    range: TraceTimeRange,
    traces: Vec<(String, TraceTimeRange)>,
}

struct IndexSearchHits {
    hits: Vec<json::Value>,
    is_partial: bool,
}

#[derive(Clone, Copy)]
struct WalkState {
    clean_end: i64,
    saw_partial: bool,
}

enum WindowResult {
    Hit(WindowHit),
    Miss,
    PartialMiss,
    TimedOut,
}

#[cfg(any(feature = "enterprise", test))]
enum BatchOutcome {
    Pending,
    Hit {
        range: TraceTimeRange,
        covered: CoveredRange,
        traces: Vec<(String, TraceTimeRange)>,
    },
    AllMiss,
    TimedOut,
    Error(Error),
}

/// Cancels an in-flight backend search when its probe future is dropped early or times out.
struct AbortQueryGuard {
    org_id: String,
    trace_id: String,
    armed: bool,
}

impl AbortQueryGuard {
    fn new(org_id: &str, trace_id: &str) -> Self {
        Self {
            org_id: org_id.to_string(),
            trace_id: trace_id.to_string(),
            armed: true,
        }
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for AbortQueryGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        cancel_index_search(
            std::mem::take(&mut self.org_id),
            std::mem::take(&mut self.trace_id),
        );
    }
}

struct StripScan {
    outcomes: Vec<Option<ScanOutcome>>,
    windows: u64,
    timed_out: bool,
}

impl StripScan {
    fn found(self, keys: &[String]) -> Vec<(String, TraceTimeRange)> {
        self.outcomes
            .into_iter()
            .enumerate()
            .filter_map(|(index, outcome)| match outcome {
                Some(ScanOutcome::Found { range, .. }) => Some((keys[index].clone(), range)),
                _ => None,
            })
            .collect()
    }
}

fn locate_batch_sizes() -> impl Iterator<Item = i64> {
    [1, 2, 7, 14, 28]
        .into_iter()
        .chain(std::iter::successors(Some(56_i64), |days| {
            Some(days.saturating_mul(2))
        }))
        .map(|days| days.saturating_mul(DAY_MICROS))
}

fn locate_windows(scan_start: i64, scan_end: i64) -> Vec<(i64, i64)> {
    let mut windows = Vec::new();
    let mut cursor = scan_end;
    for batch_size in locate_batch_sizes() {
        if cursor <= scan_start {
            break;
        }
        let start = cursor.saturating_sub(batch_size).max(scan_start);
        if start >= cursor {
            break;
        }
        windows.push((start, cursor));
        cursor = start;
    }
    windows
}

fn clamp_hard_start(hard_start: i64, doc_time_min: Option<i64>) -> i64 {
    match doc_time_min {
        Some(min_ts) if min_ts > 0 => hard_start.max(min_ts),
        _ => hard_start,
    }
}

fn index_stream_doc_time_min(org_id: &str, index_stream: &str) -> Option<i64> {
    // Partial stats before initial load could hide older files behind a newly flushed one.
    if !infra::cache::stats::is_loaded() {
        return None;
    }
    let stats = infra::cache::stats::get_stream_stats(org_id, index_stream, StreamType::Metadata);
    (stats.doc_time_min > 0).then_some(stats.doc_time_min)
}

fn cancel_index_search(org_id: String, trace_id: String) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    handle.spawn(async move {
        #[cfg(feature = "enterprise")]
        let _ = search_service::query_manager::cancel_query(&org_id, &trace_id).await;
        #[cfg(not(feature = "enterprise"))]
        search_service::query_manager::abort_trace_family(&org_id, &trace_id).await;
    });
}

/// Resolves the newest-first prefix of a parallel batch once the earliest hit is certain.
#[cfg(any(feature = "enterprise", test))]
fn resolve_batch_outcome(
    chunk: &[(i64, i64)],
    slots: &mut [Option<Result<WindowResult>>],
    walk: &mut WalkState,
) -> BatchOutcome {
    let mut clean_end = walk.clean_end;
    let mut saw_partial = walk.saw_partial;
    for (idx, &(start, _)) in chunk.iter().enumerate() {
        if slots[idx].is_none() {
            return BatchOutcome::Pending;
        }
        match slots[idx].as_ref() {
            Some(Ok(WindowResult::Miss)) => continue,
            // A partial-empty window cannot prove absence, so stop right coverage before it.
            Some(Ok(WindowResult::PartialMiss)) => {
                saw_partial = true;
                clean_end = start;
                continue;
            }
            _ => {}
        }
        walk.clean_end = clean_end;
        walk.saw_partial = saw_partial;
        return match slots[idx].take() {
            Some(Err(err)) => BatchOutcome::Error(err),
            Some(Ok(WindowResult::TimedOut)) => BatchOutcome::TimedOut,
            // Return only the newest hit so `expand()` determines completeness deterministically.
            Some(Ok(WindowResult::Hit(hit))) => BatchOutcome::Hit {
                range: hit.range,
                covered: CoveredRange {
                    start,
                    end: clean_end,
                },
                traces: hit.traces,
            },
            _ => unreachable!("None, Miss, and PartialMiss are handled above"),
        };
    }
    walk.clean_end = clean_end;
    walk.saw_partial = saw_partial;
    BatchOutcome::AllMiss
}

#[cfg(any(not(feature = "enterprise"), test))]
async fn probe_locate_windows_sequential<F, Fut>(
    windows: &[(i64, i64)],
    walk: &mut WalkState,
    stats: &mut TimerStats,
    collector: &mut HashMap<String, TraceTimeRange>,
    probe: &F,
) -> Result<Option<(TraceTimeRange, CoveredRange)>>
where
    F: Fn(i64, i64) -> Fut,
    Fut: Future<Output = Result<WindowResult>>,
{
    for &(start, end) in windows {
        stats.locate_rounds += 1;
        match probe(start, end).await? {
            WindowResult::Hit(hit) => {
                collect_traces(collector, hit.traces);
                return Ok(Some((
                    hit.range,
                    CoveredRange {
                        start,
                        end: walk.clean_end,
                    },
                )));
            }
            WindowResult::Miss => {}
            WindowResult::PartialMiss => {
                walk.saw_partial = true;
                walk.clean_end = start;
            }
            WindowResult::TimedOut => {
                stats.timed_out = true;
                return Ok(None);
            }
        }
    }
    Ok(None)
}

/// Probes the newest window alone to avoid fan-out on recent hits, then parallelizes older misses.
#[cfg(any(feature = "enterprise", test))]
async fn probe_locate_windows_leading_first<F, Fut>(
    windows: &[(i64, i64)],
    walk: &mut WalkState,
    stats: &mut TimerStats,
    collector: &mut HashMap<String, TraceTimeRange>,
    probe: &F,
) -> Result<Option<(TraceTimeRange, CoveredRange)>>
where
    F: Fn(i64, i64) -> Fut,
    Fut: Future<Output = Result<WindowResult>>,
{
    let Some((&(first_start, first_end), rest)) = windows.split_first() else {
        return Ok(None);
    };
    stats.locate_rounds += 1;
    match probe(first_start, first_end).await? {
        WindowResult::Hit(hit) => {
            collect_traces(collector, hit.traces);
            return Ok(Some((
                hit.range,
                CoveredRange {
                    start: first_start,
                    end: walk.clean_end,
                },
            )));
        }
        WindowResult::TimedOut => {
            stats.timed_out = true;
            return Ok(None);
        }
        WindowResult::PartialMiss => {
            walk.saw_partial = true;
            walk.clean_end = first_start;
        }
        WindowResult::Miss => {}
    }
    probe_locate_windows_parallel(rest, walk, stats, collector, probe).await
}

#[cfg(any(feature = "enterprise", test))]
async fn probe_locate_windows_parallel<F, Fut>(
    windows: &[(i64, i64)],
    walk: &mut WalkState,
    stats: &mut TimerStats,
    collector: &mut HashMap<String, TraceTimeRange>,
    probe: &F,
) -> Result<Option<(TraceTimeRange, CoveredRange)>>
where
    F: Fn(i64, i64) -> Fut,
    Fut: Future<Output = Result<WindowResult>>,
{
    for chunk in windows.chunks(LOCATE_PARALLEL_WINDOWS) {
        let mut slots: Vec<Option<Result<WindowResult>>> = (0..chunk.len()).map(|_| None).collect();
        let mut in_flight: FuturesUnordered<_> = chunk
            .iter()
            .enumerate()
            .map(|(idx, &(start, end))| {
                let fut = probe(start, end);
                async move { (idx, fut.await) }
            })
            .collect();
        while let Some((idx, outcome)) = in_flight.next().await {
            stats.locate_rounds += 1;
            slots[idx] = Some(outcome);
            match resolve_batch_outcome(chunk, &mut slots, walk) {
                BatchOutcome::Pending => {}
                BatchOutcome::Hit {
                    range,
                    covered,
                    traces,
                } => {
                    collect_traces(collector, traces);
                    return Ok(Some((range, covered)));
                }
                BatchOutcome::AllMiss => break,
                BatchOutcome::TimedOut => {
                    stats.timed_out = true;
                    return Ok(None);
                }
                BatchOutcome::Error(err) => return Err(err),
            }
        }
    }
    Ok(None)
}

#[cfg(feature = "enterprise")]
async fn probe_walk_pass<F, Fut>(
    windows: &[(i64, i64)],
    leading_first: bool,
    walk: &mut WalkState,
    stats: &mut TimerStats,
    collector: &mut HashMap<String, TraceTimeRange>,
    probe: &F,
) -> Result<Option<(TraceTimeRange, CoveredRange)>>
where
    F: Fn(i64, i64) -> Fut,
    Fut: Future<Output = Result<WindowResult>>,
{
    if leading_first {
        probe_locate_windows_leading_first(windows, walk, stats, collector, probe).await
    } else {
        probe_locate_windows_parallel(windows, walk, stats, collector, probe).await
    }
}

// OSS `abort_trace_family` is a no-op, so fan-out would leak uncancelled queries.
#[cfg(not(feature = "enterprise"))]
async fn probe_walk_pass<F, Fut>(
    windows: &[(i64, i64)],
    leading_first: bool,
    walk: &mut WalkState,
    stats: &mut TimerStats,
    collector: &mut HashMap<String, TraceTimeRange>,
    probe: &F,
) -> Result<Option<(TraceTimeRange, CoveredRange)>>
where
    F: Fn(i64, i64) -> Fut,
    Fut: Future<Output = Result<WindowResult>>,
{
    let _ = leading_first;
    probe_locate_windows_sequential(windows, walk, stats, collector, probe).await
}

async fn locate_walk_back<F, Fut>(
    scan_start: i64,
    scan_end: i64,
    doc_time_min: Option<i64>,
    stats: &mut TimerStats,
    collector: &mut HashMap<String, TraceTimeRange>,
    probe: F,
) -> Result<Option<(TraceTimeRange, CoveredRange)>>
where
    F: Fn(i64, i64) -> Fut,
    Fut: Future<Output = Result<WindowResult>>,
{
    let fast_start = clamp_hard_start(scan_start, doc_time_min).min(scan_end);
    let fast_windows = locate_windows(fast_start, scan_end);
    let mut walk = WalkState {
        clean_end: scan_end,
        saw_partial: false,
    };
    if let Some(found) =
        probe_walk_pass(&fast_windows, true, &mut walk, stats, collector, &probe).await?
    {
        return Ok(Some(found));
    }
    if stats.timed_out || fast_start <= scan_start {
        stats.timed_out |= walk.saw_partial;
        return Ok(None);
    }
    // Cached `doc_time_min` can lag late spans; fall back to authoritative coverage on miss.
    let fallback_windows = locate_windows(scan_start, fast_start);
    let found = probe_walk_pass(
        &fallback_windows,
        fast_windows.is_empty(),
        &mut walk,
        stats,
        collector,
        &probe,
    )
    .await?;
    if found.is_none() {
        stats.timed_out |= walk.saw_partial;
    }
    Ok(found)
}

fn probe_range(candidate: i64, expand_window: i64, scan_start: i64, scan_end: i64) -> CoveredRange {
    CoveredRange {
        start: candidate.saturating_sub(expand_window).max(scan_start),
        end: candidate.saturating_add(expand_window).min(scan_end),
    }
}

/// Runs one index-window search; None means the deadline expired first.
async fn search_index_window(
    org_id: &str,
    sql: String,
    start_time: i64,
    end_time: i64,
    deadline: Instant,
) -> Result<Option<IndexSearchHits>> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return Ok(None);
    }
    // Timer windows use closed endpoints; search ranges are half-open.
    let request = Request::new(sql, start_time, end_time.saturating_add(1))
        .with_size(50_000)
        .with_timeout(remaining.as_secs().max(1) as i64)
        .with_search_type(SearchEventType::UI);
    let internal_trace_id = config::ider::generate_trace_id();
    let mut abort_guard = AbortQueryGuard::new(org_id, &internal_trace_id);
    let search = search_service::search(
        SearchInput::new(&internal_trace_id, org_id, StreamType::Metadata, request)
            .with_cache(CacheMode::Use)
            .with_range_limit(RangeLimit::Skip),
    );
    match tokio::time::timeout(remaining, search).await {
        Ok(response) => {
            abort_guard.disarm();
            response
                .map(|response| {
                    Some(IndexSearchHits {
                        hits: response.hits,
                        is_partial: response.is_partial,
                    })
                })
                .map_err(|e| Error::Message(format!("query trace time index: {e}")))
        }
        Err(_) => Ok(None),
    }
}

fn parse_hit_range(hit: &json::Value, key_column: &str) -> Option<(String, TraceTimeRange)> {
    let key = hit.get(key_column).and_then(json::Value::as_str)?;
    let min_ts = hit.get("min_ts").map(json::get_int_value)?;
    let max_ts = hit.get("max_ts").map(json::get_int_value)?;
    Some((
        key.to_string(),
        TraceTimeRange {
            start_time: min_ts,
            end_time: max_ts,
        },
    ))
}

async fn query_window(
    context: &TimerContext<'_>,
    start_time: i64,
    end_time: i64,
) -> Result<WindowResult> {
    if start_time >= end_time {
        return Ok(WindowResult::Miss);
    }
    // Grouping by trace_id serves both kinds: a trace lookup returns its
    // single row, a session lookup returns one row per member trace.
    let sql = format!(
        "SELECT trace_id, MIN(min_ts) AS min_ts, MAX(max_ts) AS max_ts FROM {} WHERE {} = {} GROUP BY trace_id",
        quote_identifier(context.index_stream),
        quote_identifier(context.kind.column()),
        quote_sql_string(context.key),
    );
    let Some(result) =
        search_index_window(context.org_id, sql, start_time, end_time, context.deadline).await?
    else {
        return Ok(WindowResult::TimedOut);
    };
    let mut range: Option<TraceTimeRange> = None;
    let mut traces = Vec::with_capacity(result.hits.len());
    for hit in &result.hits {
        let Some((trace_id, trace_range)) = parse_hit_range(hit, "trace_id") else {
            continue;
        };
        range = Some(range.map_or(trace_range, |r| r.merge(trace_range)));
        traces.push((trace_id, trace_range));
    }
    match range {
        Some(range) => Ok(WindowResult::Hit(WindowHit { range, traces })),
        None if result.is_partial => Ok(WindowResult::PartialMiss),
        None => Ok(WindowResult::Miss),
    }
}

/// One batch-scan window: all active keys in a single `IN` query, one row per
/// key (sessions group by session_id — the batch path needs no per-trace map).
/// None means the deadline expired first.
async fn query_batch_window(
    params: &ScanParams<'_>,
    index_stream: &str,
    active: &[usize],
    start_time: i64,
    end_time: i64,
) -> Result<Option<Vec<(usize, TraceTimeRange)>>> {
    if start_time >= end_time || active.is_empty() {
        return Ok(Some(Vec::new()));
    }
    let column = params.run.kind.column();
    let sql = ranges_sql(
        index_stream,
        column,
        active.iter().map(|&index| params.run.keys[index].as_str()),
    );
    let Some(result) = search_index_window(
        params.run.org_id,
        sql,
        start_time,
        end_time,
        params.run.deadline,
    )
    .await?
    else {
        return Ok(None);
    };
    if result.is_partial && result.hits.is_empty() {
        return Ok(None);
    }
    let mut rows = Vec::with_capacity(result.hits.len());
    for hit in &result.hits {
        let Some((key, range)) = parse_hit_range(hit, column) else {
            continue;
        };
        if let Some(&index) = params.run.key_indexes.get(key.as_str()) {
            rows.push((index, range));
        }
    }
    Ok(Some(rows))
}

/// One row per key: the merged index range over every row in the searched window.
fn ranges_sql<'a>(
    index_stream: &str,
    column: &str,
    keys: impl IntoIterator<Item = &'a str>,
) -> String {
    format!(
        "SELECT {}, MIN(min_ts) AS min_ts, MAX(max_ts) AS max_ts FROM {} WHERE {} GROUP BY {}",
        quote_identifier(column),
        quote_identifier(index_stream),
        key_in_predicate(column, keys),
        quote_identifier(column),
    )
}

fn collect_traces(
    collector: &mut HashMap<String, TraceTimeRange>,
    traces: Vec<(String, TraceTimeRange)>,
) {
    for (trace_id, range) in traces {
        collector
            .entry(trace_id)
            .and_modify(|existing| *existing = existing.merge(range))
            .or_insert(range);
    }
}

async fn locate(
    context: &TimerContext<'_>,
    hint_ts: Option<i64>,
    collector: &mut HashMap<String, TraceTimeRange>,
    stats: &mut TimerStats,
) -> Result<Option<(TraceTimeRange, CoveredRange)>> {
    let mut candidates = Vec::with_capacity(2);
    if let Some(hint) = hint_ts {
        candidates.push(hint);
    }
    if let Some(uuid_time) = context.key_uuid_ts {
        candidates.push(uuid_time);
    }
    let expand_window = context.kind.expand_window();
    let mut seen = HashSet::new();
    let mut saw_partial = false;
    for candidate in candidates {
        if !seen.insert(candidate) {
            continue;
        }
        let CoveredRange { start, end } = probe_range(
            candidate,
            expand_window,
            context.bounds.scan_start,
            context.bounds.scan_end,
        );
        stats.locate_rounds += 1;
        match query_window(context, start, end).await? {
            WindowResult::Hit(hit) => {
                collect_traces(collector, hit.traces);
                return Ok(Some((hit.range, CoveredRange { start, end })));
            }
            WindowResult::Miss => {}
            WindowResult::PartialMiss => saw_partial = true,
            WindowResult::TimedOut => {
                stats.timed_out = true;
                return Ok(None);
            }
        }
    }

    let found = locate_walk_back(
        context.bounds.scan_start,
        context.bounds.scan_end,
        context.doc_time_min,
        stats,
        collector,
        |start, end| query_window(context, start, end),
    )
    .await?;
    if found.is_none() && saw_partial {
        stats.timed_out = true;
    }
    Ok(found)
}

async fn expand(
    context: &TimerContext<'_>,
    mut range: TraceTimeRange,
    mut covered: CoveredRange,
    collector: &mut HashMap<String, TraceTimeRange>,
    stats: &mut TimerStats,
) -> Result<TraceTimeRange> {
    let expand_window = context.kind.expand_window();
    // expand left
    loop {
        let (target, _) = margin_span(range, expand_window, context.bounds);
        if target >= covered.start {
            break;
        }
        stats.expand_rounds += 1;
        match query_window(context, target, covered.start).await? {
            WindowResult::Hit(hit) => {
                range = range.merge(hit.range);
                collect_traces(collector, hit.traces);
            }
            WindowResult::Miss => {}
            WindowResult::PartialMiss => {
                // Stop left expansion without aborting right expansion when time remains.
                stats.timed_out = true;
                break;
            }
            WindowResult::TimedOut => {
                stats.timed_out = true;
                return Ok(range);
            }
        }
        covered.start = target;
    }

    // expand right
    loop {
        let (_, target) = margin_span(range, expand_window, context.bounds);
        if target <= covered.end {
            break;
        }
        stats.expand_rounds += 1;
        match query_window(context, covered.end, target).await? {
            WindowResult::Hit(hit) => {
                range = range.merge(hit.range);
                collect_traces(collector, hit.traces);
            }
            WindowResult::Miss => {}
            WindowResult::PartialMiss | WindowResult::TimedOut => {
                stats.timed_out = true;
                return Ok(range);
            }
        }
        covered.end = target;
    }
    Ok(range)
}

pub async fn query(
    org_id: &str,
    stream_name: &str,
    trace_id: &str,
    hint_ts: Option<i64>,
) -> Result<Option<TraceTimeRange>> {
    query_instrumented(&LookupParams {
        org_id,
        stream_name,
        kind: TimeIndexKind::Trace,
        key: trace_id,
        hint_ts,
        bounds: None,
        deadline: default_deadline(),
    })
    .await
    .map(|result| result.map(|result| result.range))
}

pub async fn query_session(
    org_id: &str,
    stream_name: &str,
    session_id: &str,
    hint_ts: Option<i64>,
) -> Result<Option<SessionTimeIndexResult>> {
    query_instrumented(&LookupParams {
        org_id,
        stream_name,
        kind: TimeIndexKind::Session,
        key: session_id,
        hint_ts,
        bounds: None,
        deadline: default_deadline(),
    })
    .await
}

/// Ranges of traces with rows within LIST_MARGIN of an edge of `around`; None if the index is mute.
pub(crate) async fn lookup_trace_ranges(
    org_id: &str,
    stream_name: &str,
    trace_ids: &[String],
    around: TraceTimeRange,
    deadline: Instant,
) -> Result<Option<HashMap<String, TraceTimeRange>>> {
    if trace_ids.is_empty() {
        return Ok(Some(HashMap::new()));
    }
    let started = std::time::Instant::now();
    let Some(padded) = resolve_scan_bounds(
        org_id,
        stream_name,
        TimeIndexKind::Trace,
        Some(around),
        None,
    )
    .await?
    else {
        return Ok(None);
    };
    let strips = list_scan_bounds(padded, around);
    if strips.is_empty() {
        return Ok(None);
    }
    let streams = [stream_name.to_string()];
    let mut run = LookupRun::new(
        org_id,
        &streams,
        TimeIndexKind::Trace,
        trace_ids,
        None,
        Some(around),
    );
    run.deadline = deadline;
    let params = ScanParams {
        run: &run,
        stream_index: 0,
    };
    let index_stream = get_trace_time_index_stream_name(stream_name);
    let edges: Vec<_> = strips
        .iter()
        .map(|bounds| (bounds.scan_start, bounds.scan_end))
        .collect();
    let scans = futures::future::join_all(
        strips
            .into_iter()
            .map(|bounds| scan_strip(&params, &index_stream, bounds)),
    )
    .await;
    let mut ranges = HashMap::new();
    let mut windows = 0u64;
    let mut timed_out = false;
    let mut failed = false;
    // One strip failing must not throw away what the other one found.
    for (scan, edges) in scans.into_iter().zip(&edges) {
        match scan {
            Ok(scan) => {
                windows += scan.windows;
                timed_out |= scan.timed_out;
                collect_traces(&mut ranges, scan.found(trace_ids));
            }
            Err(error) => {
                failed = true;
                log::warn!(
                    "[trace_time_index] lookup_ranges strip {edges:?} failed for {org_id}/{stream_name}: {error}"
                );
            }
        }
    }
    let status = match (failed, timed_out, ranges.is_empty()) {
        (true, ..) => "error",
        (false, true, _) => "timeout",
        (false, false, false) => "hit",
        (false, false, true) => "miss",
    };
    config::metrics::TRACE_TIME_INDEX_OPERATIONS
        .with_label_values(&[org_id, "lookup_ranges", status])
        .inc();
    log::debug!(
        "[trace_time_index] lookup_ranges org_id={org_id:?} stream={stream_name:?} keys={} found={} strips={} windows={windows} status={status} took={} ms",
        trace_ids.len(),
        ranges.len(),
        edges.len(),
        started.elapsed().as_millis(),
    );
    Ok(Some(ranges))
}

fn default_deadline() -> Instant {
    Instant::now() + Duration::from_secs(get_config().limit.query_timeout)
}

async fn query_instrumented(params: &LookupParams<'_>) -> Result<Option<SessionTimeIndexResult>> {
    let started = std::time::Instant::now();
    let mut stats = TimerStats::default();
    let result = query_inner(params, &mut stats).await;
    let status = match &result {
        Ok(Some(_)) => "hit",
        Ok(None) => "miss",
        Err(_) => "error",
    };
    let org_id = params.org_id;
    let kind = params.kind;
    let kind_label = kind.label();
    config::metrics::TRACE_TIME_INDEX_OPERATIONS
        .with_label_values(&[org_id, kind.operation(), status])
        .inc();
    if stats.timed_out {
        config::metrics::TRACE_TIME_INDEX_OPERATIONS
            .with_label_values(&[org_id, kind.operation(), "timeout"])
            .inc();
    }
    let elapsed = started.elapsed();
    config::metrics::TRACE_TIME_INDEX_QUERY_DURATION
        .with_label_values(&[org_id, kind_label, status])
        .observe(elapsed.as_secs_f64());
    config::metrics::TRACE_TIME_INDEX_QUERY_ROUNDS
        .with_label_values(&[org_id, kind_label, "locate"])
        .observe(stats.locate_rounds as f64);
    config::metrics::TRACE_TIME_INDEX_QUERY_ROUNDS
        .with_label_values(&[org_id, kind_label, "expand"])
        .observe(stats.expand_rounds as f64);
    log::info!(
        "[trace_time_index] query org_id={org_id:?} stream={:?} kind={kind_label} key={:?} hint_ts={:?} status={status} timed_out={} locate_rounds={} expand_rounds={} took={} ms",
        params.stream_name,
        params.key,
        params.hint_ts,
        stats.timed_out,
        stats.locate_rounds,
        stats.expand_rounds,
        elapsed.as_millis(),
    );
    result
}

async fn query_inner(
    params: &LookupParams<'_>,
    stats: &mut TimerStats,
) -> Result<Option<SessionTimeIndexResult>> {
    let kind = params.kind;
    let key_uuid_ts = config::ider::get_start_time_from_trace_id(params.key);
    let floor = session_uuid_floor(kind, &[key_uuid_ts]);
    let Some(bounds) = resolve_scan_bounds(
        params.org_id,
        params.stream_name,
        kind,
        params.bounds,
        floor,
    )
    .await?
    else {
        return Ok(None);
    };
    let index_stream = get_trace_time_index_stream_name(params.stream_name);
    let context = TimerContext {
        org_id: params.org_id,
        index_stream: &index_stream,
        kind,
        key: params.key,
        key_uuid_ts,
        bounds,
        doc_time_min: index_stream_doc_time_min(params.org_id, &index_stream),
        deadline: params.deadline,
    };
    let mut traces = HashMap::new();
    let Some((range, covered)) = locate(&context, params.hint_ts, &mut traces, stats).await? else {
        return Ok(None);
    };
    let range = expand(&context, range, covered, &mut traces, stats).await?;
    Ok(Some(SessionTimeIndexResult { range, traces }))
}

/// Skipping the second stage is safe: it only happens when every key was found.
async fn run_staged_lookups(
    run: &LookupRun<'_>,
    stage_one: usize,
) -> Result<(Vec<LookupOutcome>, bool)> {
    let (mut outcomes, mut coverage_missing) = run.scan(0..stage_one).await?;
    if !run.all_resolved() {
        let (rest, missing) = run.scan(stage_one..run.streams.len()).await?;
        outcomes.extend(rest);
        coverage_missing |= missing;
    }
    Ok((outcomes, coverage_missing))
}

/// Step order matters: the affinity must not learn a stream the caller was denied.
async fn run_org_lookups(
    org_id: &str,
    user_id: &str,
    streams: &mut [String],
    request: &LookupRequest,
) -> Result<std::result::Result<(Vec<TimeRangeResult>, bool), AuthzUnavailable>> {
    let stage_one = order_by_affinity(org_id, request.kind, streams);
    let run = LookupRun::new(
        org_id,
        streams,
        request.kind,
        &request.keys,
        request.hint_ts,
        request.bounds,
    );
    let (outcomes, coverage_missing) = run_staged_lookups(&run, stage_one).await?;
    let readable: &[String] = streams;
    let permitted =
        move |index: usize| crate::traces::try_stream_permitted(org_id, &readable[index], user_id);
    let (outcomes, denied) = match drop_unpermitted(outcomes, permitted).await {
        Ok(kept) => kept,
        Err(outage) => return Ok(Err(outage)),
    };
    remember_streams(org_id, request.kind, streams, &outcomes);
    Ok(Ok((
        aggregate_outcomes(streams, request.kind, &request.keys, outcomes),
        coverage_missing || denied,
    )))
}

fn answering_streams(outcomes: &[LookupOutcome]) -> Vec<usize> {
    let mut answered = Vec::new();
    for outcome in outcomes {
        if outcome.range.is_some() && !answered.contains(&outcome.stream_index) {
            answered.push(outcome.stream_index);
        }
    }
    answered
}

/// Returns how many of the reordered prefix the first stage should scan.
fn order_by_affinity(org_id: &str, kind: TimeIndexKind, streams: &mut [String]) -> usize {
    let Some(remembered) = STREAM_AFFINITY.get(&affinity_key(org_id, kind)) else {
        return 0;
    };
    let mut front = 0;
    for name in remembered.iter() {
        if let Some(offset) = streams[front..].iter().position(|stream| stream == name) {
            streams.swap(front, front + offset);
            front += 1;
        }
    }
    front
}

fn remember_streams(
    org_id: &str,
    kind: TimeIndexKind,
    streams: &[String],
    outcomes: &[LookupOutcome],
) {
    let hits = answering_streams(outcomes);
    if hits.is_empty() {
        return;
    }
    let mut remembered = STREAM_AFFINITY
        .entry(affinity_key(org_id, kind))
        .or_default();
    let names: Vec<String> = hits
        .into_iter()
        .map(|index| streams[index].clone())
        .collect();
    remembered.retain(|stream| !names.contains(stream));
    remembered.splice(..0, names);
    remembered.truncate(AFFINITY_STREAMS);
}

fn affinity_key(org_id: &str, kind: TimeIndexKind) -> String {
    format!("{org_id}/{}", kind.label())
}

/// A denied stream is reported as missing coverage, never named or ranged; an outage fails it all.
async fn drop_unpermitted<F, Fut>(
    outcomes: Vec<LookupOutcome>,
    permitted: F,
) -> std::result::Result<(Vec<LookupOutcome>, bool), AuthzUnavailable>
where
    F: Fn(usize) -> Fut,
    Fut: std::future::Future<Output = std::result::Result<bool, AuthzUnavailable>>,
{
    let answers: Vec<(usize, bool)> =
        futures::stream::iter(answering_streams(&outcomes).into_iter().map(|index| {
            let answer = permitted(index);
            async move { answer.await.map(|allowed| (index, allowed)) }
        }))
        .buffered(LOOKUP_CONCURRENCY)
        .try_collect()
        .await?;
    let denied: Vec<usize> = answers
        .into_iter()
        .filter_map(|(index, allowed)| (!allowed).then_some(index))
        .collect();
    if denied.is_empty() {
        return Ok((outcomes, false));
    }
    let kept = outcomes
        .into_iter()
        .filter(|outcome| !denied.contains(&outcome.stream_index))
        .collect();
    Ok((kept, true))
}

/// Drives one stream's [`BatchScanner`]: asks it for windows, runs them, and
/// feeds the rows back until the scan finishes or the deadline expires.
/// None means the stream has no consultable coverage, so its misses are not
/// proof.
async fn scan_stream(params: &ScanParams<'_>) -> Result<Option<Vec<LookupOutcome>>> {
    let result = scan_stream_inner(params).await;
    if result.is_err() {
        config::metrics::TRACE_TIME_INDEX_OPERATIONS
            .with_label_values(&[params.run.org_id, params.run.kind.operation(), "error"])
            .inc();
    }
    result
}

async fn scan_stream_inner(params: &ScanParams<'_>) -> Result<Option<Vec<LookupOutcome>>> {
    let started = std::time::Instant::now();
    let run = params.run;
    let kind = run.kind;
    let floor = session_uuid_floor(kind, &run.key_uuid_ts);
    let Some(bounds) =
        resolve_scan_bounds(run.org_id, params.stream_name(), kind, run.bounds, floor).await?
    else {
        return Ok(None);
    };
    let index_stream = get_trace_time_index_stream_name(params.stream_name());
    let mut scanner =
        BatchScanner::new(kind, run.keys.len(), bounds, run.hint_ts, &run.key_uuid_ts);
    let mut windows = 0u64;
    loop {
        if run
            .deadline
            .saturating_duration_since(Instant::now())
            .is_zero()
        {
            break;
        }
        for (key, flag) in run.resolved.iter().enumerate() {
            if flag.load(Ordering::Relaxed) {
                scanner.skip_key(key);
            }
        }
        let Some((start, end)) = scanner.next_window() else {
            break;
        };
        windows += 1;
        let active = scanner.active_keys();
        let Some(rows) = query_batch_window(params, &index_stream, &active, start, end).await?
        else {
            break;
        };
        for key in scanner.ingest(rows) {
            run.resolved[key].store(true, Ordering::Relaxed);
        }
    }
    let outcomes = collect_scan_outcomes(params.stream_index, scanner.finish());
    record_scan_metrics(params, windows, &outcomes, started.elapsed());
    Ok(Some(outcomes))
}

/// One list strip: keys absent from its first window end NotFound, found keys grow by LIST_MARGIN.
async fn scan_strip(
    params: &ScanParams<'_>,
    index_stream: &str,
    bounds: ScanBounds,
) -> Result<StripScan> {
    let deadline = params.run.deadline;
    let mut scanner =
        BatchScanner::with_margin(LIST_MARGIN, params.run.keys.len(), bounds, None, &[]);
    let mut windows = 0u64;
    let mut timed_out = false;
    loop {
        if deadline.saturating_duration_since(Instant::now()).is_zero() {
            timed_out = true;
            break;
        }
        let Some((start, end)) = scanner.next_window() else {
            break;
        };
        windows += 1;
        let active = scanner.active_keys();
        let Some(rows) = query_batch_window(params, index_stream, &active, start, end).await?
        else {
            timed_out = true;
            break;
        };
        scanner.ingest(rows);
    }
    Ok(StripScan {
        outcomes: scanner.finish(),
        windows,
        timed_out,
    })
}

/// The stream's scan bounds, shared by the per-key and batch paths, or None
/// when there is no consultable coverage (feature disabled, caller bounds
/// outside coverage, or no index stream). `hard_start_floor` carries the
/// session-UUID causality bound.
async fn resolve_scan_bounds(
    org_id: &str,
    stream_name: &str,
    kind: TimeIndexKind,
    bounds: Option<TraceTimeRange>,
    hard_start_floor: Option<i64>,
) -> Result<Option<ScanBounds>> {
    let cfg = get_config();
    if !cfg.common.trace_time_index_enabled {
        return Ok(None);
    }
    let coverage_start = infra::db::trace_time_index::get_or_create_coverage_start()
        .await
        .map_err(|e| Error::Message(format!("read trace time index coverage marker: {e}")))?;
    let mut hard_start = coverage_start;
    if let Some(floor) = hard_start_floor {
        hard_start = hard_start.max(floor);
    }
    let hard_end = now_micros().saturating_add(cfg.limit.ingest_allowed_in_future_micro);
    let mut scan_start = hard_start;
    let mut scan_end = hard_end;
    if let Some(padded) = padded_bounds(kind, bounds) {
        scan_start = scan_start.max(padded.start_time);
        scan_end = scan_end.min(padded.end_time);
    }
    if scan_start >= scan_end {
        return Ok(None);
    }
    if !index_stream_exists(org_id, stream_name).await {
        return Ok(None);
    }
    Ok(Some(ScanBounds {
        scan_start,
        scan_end,
        hard_start,
        hard_end,
    }))
}

/// One margin around each edge of `around`, within `padded`: where a crosser's rows are expected.
fn list_scan_bounds(padded: ScanBounds, around: TraceTimeRange) -> Vec<ScanBounds> {
    // Rows sit at a span's start and end hour, so a span longer than two margins can cross unseen.
    let clip = |start: i64, end: i64| {
        let bounds = ScanBounds {
            scan_start: padded.scan_start.max(start),
            scan_end: padded.scan_end.min(end),
            hard_start: padded.scan_start,
            hard_end: padded.scan_end,
        };
        (bounds.scan_start < bounds.scan_end).then_some(bounds)
    };
    let (start, end) = (around.start_time, around.end_time);
    let strips = if end.saturating_sub(start) <= 2 * LIST_MARGIN {
        [
            clip(
                start.saturating_sub(LIST_MARGIN),
                end.saturating_add(LIST_MARGIN),
            ),
            None,
        ]
    } else {
        [
            clip(
                start.saturating_sub(LIST_MARGIN),
                start.saturating_add(LIST_MARGIN),
            ),
            clip(
                end.saturating_sub(LIST_MARGIN),
                end.saturating_add(LIST_MARGIN),
            ),
        ]
    };
    strips.into_iter().flatten().collect()
}

fn collect_scan_outcomes(
    stream_index: usize,
    verdicts: Vec<Option<ScanOutcome>>,
) -> Vec<LookupOutcome> {
    verdicts
        .into_iter()
        .enumerate()
        .filter_map(|(key_index, verdict)| {
            let (range, timed_out) = match verdict? {
                ScanOutcome::Found { range, partial } => (Some(range), partial),
                ScanOutcome::NotFound => (None, false),
                ScanOutcome::Timeout => (None, true),
            };
            Some(LookupOutcome {
                key_index,
                stream_index,
                range,
                timed_out,
            })
        })
        .collect()
}

fn record_scan_metrics(
    params: &ScanParams<'_>,
    windows: u64,
    outcomes: &[LookupOutcome],
    elapsed: std::time::Duration,
) {
    let org_id = params.run.org_id;
    let kind = params.run.kind;
    // Same per-key accounting the per-key path emits: hit/miss verdicts, plus
    // a timeout marker whenever the scan gave up on that key. Scan duration
    // has no per-lookup status, so only the log line carries it.
    let (mut hits, mut timeouts) = (0u64, 0u64);
    for outcome in outcomes {
        let status = if outcome.range.is_some() {
            hits += 1;
            "hit"
        } else {
            "miss"
        };
        config::metrics::TRACE_TIME_INDEX_OPERATIONS
            .with_label_values(&[org_id, kind.operation(), status])
            .inc();
        if outcome.timed_out {
            config::metrics::TRACE_TIME_INDEX_OPERATIONS
                .with_label_values(&[org_id, kind.operation(), "timeout"])
                .inc();
            timeouts += 1;
        }
    }
    config::metrics::TRACE_TIME_INDEX_QUERY_ROUNDS
        .with_label_values(&[org_id, kind.label(), "batch_scan"])
        .observe(windows as f64);
    log::info!(
        "[trace_time_index] batch scan org_id={org_id:?} stream={:?} kind={} keys={} windows={windows} hits={hits} misses={} timeouts={timeouts} took={} ms",
        params.stream_name(),
        kind.label(),
        params.run.keys.len(),
        outcomes.len() as u64 - hits,
        elapsed.as_millis(),
    );
}

fn aggregate_outcomes(
    streams: &[String],
    kind: TimeIndexKind,
    keys: &[String],
    outcomes: impl IntoIterator<Item = LookupOutcome>,
) -> Vec<TimeRangeResult> {
    let mut found: Vec<Vec<(usize, TraceTimeRange, bool)>> = vec![Vec::new(); keys.len()];
    let mut timed_out = vec![false; keys.len()];
    for outcome in outcomes {
        match outcome.range {
            Some(range) => {
                found[outcome.key_index].push((outcome.stream_index, range, outcome.timed_out))
            }
            None if outcome.timed_out => timed_out[outcome.key_index] = true,
            None => {}
        }
    }
    let mut results = Vec::with_capacity(keys.len());
    for ((key, found), timed_out) in keys.iter().zip(found).zip(timed_out) {
        if found.is_empty() {
            let status = if timed_out {
                TimeRangeStatus::Timeout
            } else {
                TimeRangeStatus::NotFound
            };
            results.push(make_result(kind, key, None, status, false, None));
        } else {
            for (stream_index, range, partial) in found {
                results.push(make_result(
                    kind,
                    key,
                    Some(streams[stream_index].clone()),
                    TimeRangeStatus::Found,
                    partial,
                    Some(range),
                ));
            }
        }
    }
    results
}

fn make_result(
    kind: TimeIndexKind,
    key: &str,
    stream: Option<String>,
    status: TimeRangeStatus,
    partial: bool,
    range: Option<TraceTimeRange>,
) -> TimeRangeResult {
    TimeRangeResult {
        trace_id: matches!(kind, TimeIndexKind::Trace).then(|| key.to_string()),
        session_id: matches!(kind, TimeIndexKind::Session).then(|| key.to_string()),
        stream,
        status,
        partial,
        range,
    }
}

pub(crate) async fn check_stream_permission(
    org_id: &str,
    stream_name: &str,
    user_id: &str,
) -> std::result::Result<(), Response> {
    #[cfg(feature = "enterprise")]
    if let Err(e) =
        search_service::gate::check_search_allowed(org_id, Some((stream_name, StreamType::Traces)))
    {
        return Err(MetaHttpResponse::too_many_requests(e.to_string()));
    }
    if let Some(response) = super::check_stream_permissions(org_id, stream_name, user_id).await {
        return Err(response);
    }
    Ok(())
}

pub(crate) fn parse_optional_time_range(
    params: &HashMap<String, String>,
) -> std::result::Result<Option<TraceTimeRange>, Response> {
    match (params.get("start_time"), params.get("end_time")) {
        (None, None) => Ok(None),
        (Some(start), Some(end)) => {
            let start_time = start
                .parse::<i64>()
                .map_err(|_| MetaHttpResponse::bad_request("Invalid start_time parameter"))?;
            let end_time = end
                .parse::<i64>()
                .map_err(|_| MetaHttpResponse::bad_request("Invalid end_time parameter"))?;
            if start_time == 0 && end_time == 0 {
                return Ok(None);
            }
            if start_time == 0 || end_time == 0 {
                return Err(MetaHttpResponse::bad_request(
                    "start_time and end_time must both be zero or non-zero",
                ));
            }
            if start_time > end_time {
                return Err(MetaHttpResponse::bad_request(
                    "start_time must not be greater than end_time",
                ));
            }
            Ok(Some(TraceTimeRange {
                start_time,
                end_time,
            }))
        }
        _ => Err(MetaHttpResponse::bad_request(
            "start_time and end_time must be provided together",
        )),
    }
}

pub(crate) fn union_ranges(
    caller_range: Option<TraceTimeRange>,
    index_range: Option<TraceTimeRange>,
) -> Option<TraceTimeRange> {
    match (caller_range, index_range) {
        (Some(caller), Some(index)) => Some(TraceTimeRange {
            start_time: caller.start_time.min(index.start_time),
            end_time: caller.end_time.max(index.end_time),
        }),
        (Some(range), None) | (None, Some(range)) => Some(range),
        (None, None) => None,
    }
}

fn parse_lookup_request(
    params: &HashMap<String, String>,
) -> std::result::Result<LookupRequest, Response> {
    let (kind, keys) = parse_lookup_keys(params)?;
    Ok(LookupRequest {
        kind,
        keys,
        hint_ts: parse_hint_ts(params)?,
        bounds: parse_optional_time_range(params)?,
    })
}

fn parse_lookup_keys(
    params: &HashMap<String, String>,
) -> std::result::Result<(TimeIndexKind, Vec<String>), Response> {
    let trace_ids = parse_id_list(params.get("trace_id"));
    let session_ids = parse_id_list(params.get("session_id"));
    let (kind, keys) = match (trace_ids.is_empty(), session_ids.is_empty()) {
        (false, true) => (TimeIndexKind::Trace, trace_ids),
        (true, false) => (TimeIndexKind::Session, session_ids),
        _ => {
            return Err(MetaHttpResponse::bad_request(
                "exactly one of trace_id and session_id is required",
            ));
        }
    };
    if keys.len() > MAX_LOOKUP_KEYS {
        return Err(MetaHttpResponse::bad_request(format!(
            "at most {MAX_LOOKUP_KEYS} ids are allowed per request"
        )));
    }
    Ok((kind, keys))
}

fn parse_id_list(value: Option<&String>) -> Vec<String> {
    let mut seen = HashSet::new();
    value
        .map_or("", String::as_str)
        .split(',')
        .map(str::trim)
        .filter(|id| !id.is_empty() && seen.insert(*id))
        .map(str::to_string)
        .collect()
}

fn parse_hint_ts(params: &HashMap<String, String>) -> std::result::Result<Option<i64>, Response> {
    match params.get("hint_ts") {
        Some(value) => value
            .parse::<i64>()
            .map(Some)
            .map_err(|_| MetaHttpResponse::bad_request("Invalid hint_ts parameter")),
        None => Ok(None),
    }
}

/// The caller range padded by the kind's completeness window: the bounds
/// locate honors, and the `searched_range` echoed to callers. Found ranges
/// may still extend past it via expand.
fn padded_bounds(kind: TimeIndexKind, bounds: Option<TraceTimeRange>) -> Option<TraceTimeRange> {
    bounds.map(|bounds| TraceTimeRange {
        start_time: bounds.start_time.saturating_sub(kind.expand_window()),
        end_time: bounds.end_time.saturating_add(kind.expand_window()),
    })
}

/// What `searched_range` echoes: the padded caller range intersected with
/// index coverage. None when no caller range was given, when indexing is
/// disabled, or when the intersection is empty — nothing was searched, and
/// the per-key lookups report that as missing coverage.
async fn effective_searched_range(
    kind: TimeIndexKind,
    bounds: Option<TraceTimeRange>,
) -> Option<TraceTimeRange> {
    let padded = padded_bounds(kind, bounds)?;
    // Reading through get_or_create while disabled would re-create the
    // coverage marker that initialize(false) deleted.
    if !get_config().common.trace_time_index_enabled {
        return None;
    }
    let Ok(coverage_start) = infra::db::trace_time_index::get_or_create_coverage_start().await
    else {
        return Some(padded);
    };
    let start_time = padded.start_time.max(coverage_start);
    let end_time = padded
        .end_time
        .min(now_micros().saturating_add(get_config().limit.ingest_allowed_in_future_micro));
    (start_time < end_time).then_some(TraceTimeRange {
        start_time,
        end_time,
    })
}

async fn index_stream_exists(org_id: &str, stream_name: &str) -> bool {
    infra::schema::exists(
        org_id,
        StreamType::Metadata,
        &get_trace_time_index_stream_name(stream_name),
    )
    .await
}

/// The bool reports whether any candidate was skipped for lacking an index.
async fn resolve_org_streams(org_id: &str, filter: &[String]) -> Result<(Vec<String>, bool)> {
    if !get_config().common.trace_time_index_enabled {
        return Ok((Vec::new(), true));
    }
    let stream_list = db::schema::list(org_id, Some(StreamType::Traces), false)
        .await
        .map_err(|e| Error::Message(format!("list trace streams: {e}")))?;
    let indexes: HashSet<String> =
        db::schema::list_streams_from_cache(org_id, StreamType::Metadata)
            .await
            .into_iter()
            .collect();
    let mut streams = Vec::new();
    let mut partial = false;
    for name in stream_list.into_iter().map(|stream| stream.stream_name) {
        if !filter.is_empty() && !filter.contains(&name) {
            continue;
        }
        if indexes.contains(&get_trace_time_index_stream_name(&name)) {
            streams.push(name);
        } else {
            partial = true;
        }
    }
    Ok((streams, partial))
}

/// GetTraceTimeRange
///
/// #{"ratelimit_module":"Traces", "ratelimit_module_operation":"list"}#
#[utoipa::path(
    get,
    path = "/{org_id}/{stream_name}/traces/time_range",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetTraceTimeRange",
    summary = "Get the indexed time range for traces or sessions",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("stream_name" = String, Path, description = "Traces stream name"),
        ("trace_id" = Option<String>, Query, description = "Comma-separated trace IDs; exactly one of trace_id and session_id is required"),
        ("session_id" = Option<String>, Query, description = "Comma-separated session IDs; exactly one of trace_id and session_id is required"),
        ("hint_ts" = Option<i64>, Query, description = "Optional time hint in microseconds"),
        ("start_time" = Option<i64>, Query, description = "Optional locate lower bound in microseconds; paired with end_time. Found ranges may extend past it"),
        ("end_time" = Option<i64>, Query, description = "Optional locate upper bound in microseconds; paired with start_time"),
    ),
    responses(
        (status = 200, description = "Success", body = TraceTimeRangeResponse),
        (status = 400, description = "Invalid parameters"),
        (status = 403, description = "Forbidden"),
        (status = 500, description = "Failure")
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": true, "readOnlyHint": true})),
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"}))
    )
)]
pub async fn get_trace_time_range(
    Path((org_id, stream_name)): Path<(String, String)>,
    axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    if let Err(response) = check_stream_permission(&org_id, &stream_name, &user_email.user_id).await
    {
        return response;
    }
    let request = match parse_lookup_request(&params) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let request_trace_id = get_or_create_trace_id(&headers, &tracing::Span::none());
    let streams = std::slice::from_ref(&stream_name);
    // Scoped so the run's borrow of `stream_name` ends before the response moves it.
    let lookup = {
        let run = LookupRun::new(
            &org_id,
            streams,
            request.kind,
            &request.keys,
            request.hint_ts,
            request.bounds,
        );
        run_staged_lookups(&run, streams.len()).await
    };
    let (outcomes, coverage_missing) = match lookup {
        Ok(outcome) => outcome,
        Err(e) => {
            log::error!(
                "[trace_id {request_trace_id}] trace time index query failed for {org_id}/{stream_name}: {e}"
            );
            return MetaHttpResponse::internal_error("Failed to query trace time index");
        }
    };
    let results = aggregate_outcomes(streams, request.kind, &request.keys, outcomes);
    let single = (request.keys.len() == 1).then(|| results.first()).flatten();
    let (trace_id, session_id, range) = match single {
        Some(single) => (
            single.trace_id.clone(),
            single.session_id.clone(),
            single.range,
        ),
        None => (None, None, None),
    };
    Json(TraceTimeRangeResponse {
        stream: stream_name,
        trace_id,
        session_id,
        range,
        results,
        searched_range: effective_searched_range(request.kind, request.bounds).await,
        partial_coverage: coverage_missing,
    })
    .into_response()
}

/// GetOrgTraceTimeRange
///
/// #{"ratelimit_module":"Traces", "ratelimit_module_operation":"list"}#
#[utoipa::path(
    get,
    path = "/{org_id}/traces/time_range",
    context_path = "/api",
    tag = "Traces",
    operation_id = "GetOrgTraceTimeRange",
    summary = "Get indexed time ranges for traces or sessions across all trace streams",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("trace_id" = Option<String>, Query, description = "Comma-separated trace IDs; exactly one of trace_id and session_id is required"),
        ("session_id" = Option<String>, Query, description = "Comma-separated session IDs; exactly one of trace_id and session_id is required"),
        ("hint_ts" = Option<i64>, Query, description = "Optional time hint in microseconds"),
        ("start_time" = Option<i64>, Query, description = "Optional locate lower bound in microseconds; paired with end_time. Found ranges may extend past it"),
        ("end_time" = Option<i64>, Query, description = "Optional locate upper bound in microseconds; paired with start_time"),
        ("streams" = Option<String>, Query, description = "Optional comma-separated trace stream names to narrow the search"),
    ),
    responses(
        (status = 200, description = "Success", body = OrgTraceTimeRangeResponse),
        (status = 400, description = "Invalid parameters"),
        (status = 403, description = "Forbidden"),
        (status = 500, description = "Failure")
    ),
    extensions(("x-o2-mcp" = json!({"enabled": false})),
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "list"}))
    )
)]
pub async fn get_org_trace_time_range(
    Path(org_id): Path<String>,
    axum::extract::Query(params): axum::extract::Query<HashMap<String, String>>,
    headers: HeaderMap,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    if let Err(e) = search_service::gate::check_search_allowed(&org_id, None) {
        return MetaHttpResponse::too_many_requests(e.to_string());
    }
    let request = match parse_lookup_request(&params) {
        Ok(request) => request,
        Err(response) => return response,
    };
    let request_trace_id = get_or_create_trace_id(&headers, &tracing::Span::none());
    let stream_filter = parse_id_list(params.get("streams"));
    let (mut streams, partial_streams) = match resolve_org_streams(&org_id, &stream_filter).await {
        Ok(resolved) => resolved,
        Err(e) => {
            log::error!(
                "[trace_id {request_trace_id}] trace time index stream listing failed for {org_id}: {e}"
            );
            return MetaHttpResponse::internal_error("Failed to query trace time index");
        }
    };
    let (results, coverage_missing) =
        match run_org_lookups(&org_id, &user_email.user_id, &mut streams, &request).await {
            Ok(Ok(outcome)) => outcome,
            Ok(Err(outage)) => return unavailable_response(SITE_STREAM_CHECK, outage),
            Err(e) => {
                log::error!(
                    "[trace_id {request_trace_id}] trace time index query failed for {org_id}: {e}"
                );
                return MetaHttpResponse::internal_error("Failed to query trace time index");
            }
        };
    Json(OrgTraceTimeRangeResponse {
        results,
        searched_range: effective_searched_range(request.kind, request.bounds).await,
        partial_coverage: partial_streams || coverage_missing,
    })
    .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranges_sql_groups_the_keyed_rows() {
        assert_eq!(
            ranges_sql("trace_time_index_default", "trace_id", ["a", "b"]),
            "SELECT \"trace_id\", MIN(min_ts) AS min_ts, MAX(max_ts) AS max_ts \
             FROM \"trace_time_index_default\" WHERE \"trace_id\" IN ('a', 'b') GROUP BY \"trace_id\""
        );
    }

    #[test]
    fn list_scan_bounds_cover_both_edges_and_clip_to_coverage() {
        let hour = LIST_MARGIN;
        let padded = ScanBounds {
            scan_start: 0,
            scan_end: 100 * hour,
            hard_start: 0,
            hard_end: 100 * hour,
        };
        let around = |start_time: i64, end_time: i64| TraceTimeRange {
            start_time,
            end_time,
        };
        let edges = |bounds: &ScanBounds| (bounds.scan_start, bounds.scan_end);
        // A partition no wider than two margins is one strip.
        let narrow = list_scan_bounds(padded, around(10 * hour, 12 * hour));
        assert_eq!(
            narrow.iter().map(edges).collect::<Vec<_>>(),
            [(9 * hour, 13 * hour)]
        );
        assert_eq!((narrow[0].hard_start, narrow[0].hard_end), (0, 100 * hour));
        // A wider range only scans one margin around each edge.
        let wide = list_scan_bounds(padded, around(10 * hour, 50 * hour));
        assert_eq!(
            wide.iter().map(edges).collect::<Vec<_>>(),
            [(9 * hour, 11 * hour), (49 * hour, 51 * hour)]
        );
        // Coverage clips a strip and drops the one it leaves empty.
        let clipped = ScanBounds {
            scan_start: 20 * hour,
            scan_end: 50 * hour + 30,
            hard_start: 20 * hour,
            hard_end: 50 * hour + 30,
        };
        let partial = list_scan_bounds(clipped, around(10 * hour, 50 * hour));
        assert_eq!(
            partial.iter().map(edges).collect::<Vec<_>>(),
            [(49 * hour, 50 * hour + 30)]
        );
        assert_eq!(
            (partial[0].hard_start, partial[0].hard_end),
            (20 * hour, 50 * hour + 30)
        );
        assert!(list_scan_bounds(clipped, around(0, 5 * hour)).is_empty());
    }

    #[test]
    fn edge_strips_see_a_crosser_only_through_a_row_within_the_margin() {
        let hour = LIST_MARGIN;
        let range = |start_time: i64, end_time: i64| TraceTimeRange {
            start_time,
            end_time,
        };
        let padded = ScanBounds {
            scan_start: 0,
            scan_end: 100 * hour,
            hard_start: 0,
            hard_end: 100 * hour,
        };
        let keys = ["short", "long"].map(String::from);
        // Rows as the writer lays them out: one at the span's start, one at its end hour.
        let rows = [
            (
                0usize,
                9 * hour + hour / 2,
                range(9 * hour + hour / 2, 11 * hour),
            ),
            (0, 10 * hour, range(9 * hour + hour / 2, 11 * hour)),
            (1, 8 * hour, range(8 * hour, 30 * hour)),
            (1, 29 * hour, range(8 * hour, 30 * hour)),
        ];
        let mut found = HashMap::new();
        for bounds in list_scan_bounds(padded, range(10 * hour, 50 * hour)) {
            let mut scanner = BatchScanner::with_margin(LIST_MARGIN, keys.len(), bounds, None, &[]);
            while let Some((start, end)) = scanner.next_window() {
                let active = scanner.active_keys();
                let hits = rows
                    .iter()
                    .filter(|(key, ts, _)| active.contains(key) && (start..=end).contains(ts))
                    .map(|&(key, _, range)| (key, range))
                    .collect();
                scanner.ingest(hits);
            }
            let scan = StripScan {
                outcomes: scanner.finish(),
                windows: 0,
                timed_out: false,
            };
            collect_traces(&mut found, scan.found(&keys));
        }
        assert_eq!(
            found.get("short"),
            Some(&range(9 * hour + hour / 2, 11 * hour))
        );
        // The long root crosses the start edge, but both of its rows lie outside the strips.
        assert!(!found.contains_key("long"));
    }

    #[test]
    fn locate_batches_are_monotonic() {
        let batches = locate_batch_sizes().take(8).collect::<Vec<_>>();
        assert_eq!(batches[0], DAY_MICROS);
        assert!(batches.windows(2).all(|pair| pair[1] > pair[0]));
    }

    #[test]
    fn time_ranges_merge_outward() {
        let range = TraceTimeRange {
            start_time: 10,
            end_time: 20,
        }
        .merge(TraceTimeRange {
            start_time: 5,
            end_time: 30,
        });
        assert_eq!(range.start_time, 5);
        assert_eq!(range.end_time, 30);
    }

    #[test]
    fn probe_uses_expand_window_and_clamps_to_query_bounds() {
        let range = probe_range(
            EXPAND_WINDOW,
            EXPAND_WINDOW,
            EXPAND_WINDOW / 2,
            EXPAND_WINDOW * 3 / 2,
        );
        assert_eq!(range.start, EXPAND_WINDOW / 2);
        assert_eq!(range.end, EXPAND_WINDOW * 3 / 2);
    }

    #[test]
    fn expand_windows_encode_the_completeness_assumptions() {
        assert_eq!(TimeIndexKind::Trace.expand_window(), DAY_MICROS);
        assert_eq!(TimeIndexKind::Session.expand_window(), 7 * DAY_MICROS);
    }

    #[test]
    fn session_probe_window_is_wider_than_trace_probe_window() {
        let anchor = SESSION_EXPAND_WINDOW * 2;
        let trace = probe_range(anchor, TimeIndexKind::Trace.expand_window(), 0, i64::MAX);
        let session = probe_range(anchor, TimeIndexKind::Session.expand_window(), 0, i64::MAX);
        assert_eq!(trace.end - trace.start, 2 * EXPAND_WINDOW);
        assert_eq!(session.end - session.start, 2 * SESSION_EXPAND_WINDOW);
    }

    #[test]
    fn collected_traces_merge_per_trace_ranges() {
        let mut collector = HashMap::new();
        collect_traces(
            &mut collector,
            vec![(
                "trace-a".to_string(),
                TraceTimeRange {
                    start_time: 10,
                    end_time: 20,
                },
            )],
        );
        collect_traces(
            &mut collector,
            vec![
                (
                    "trace-a".to_string(),
                    TraceTimeRange {
                        start_time: 5,
                        end_time: 15,
                    },
                ),
                (
                    "trace-b".to_string(),
                    TraceTimeRange {
                        start_time: 30,
                        end_time: 40,
                    },
                ),
            ],
        );
        assert_eq!(collector.len(), 2);
        assert_eq!(
            collector["trace-a"],
            TraceTimeRange {
                start_time: 5,
                end_time: 20,
            }
        );
    }

    #[tokio::test]
    async fn expansion_timeout_returns_the_partial_range() {
        let original = TraceTimeRange {
            start_time: EXPAND_WINDOW * 10,
            end_time: EXPAND_WINDOW * 10 + 1,
        };
        let context = TimerContext {
            org_id: "org",
            index_stream: "trace_time_index_stream",
            kind: TimeIndexKind::Trace,
            key: "trace",
            key_uuid_ts: None,
            bounds: ScanBounds {
                scan_start: 0,
                scan_end: EXPAND_WINDOW * 20,
                hard_start: 0,
                hard_end: EXPAND_WINDOW * 20,
            },
            doc_time_min: None,
            deadline: Instant::now(),
        };
        let mut stats = TimerStats::default();
        let mut collector = HashMap::new();

        let resolved = expand(
            &context,
            original,
            CoveredRange {
                start: original.start_time,
                end: original.end_time,
            },
            &mut collector,
            &mut stats,
        )
        .await
        .unwrap();

        assert_eq!(resolved, original);
        assert!(stats.timed_out);
        assert_eq!(stats.expand_rounds, 1);
    }

    #[test]
    fn parses_complete_optional_range() {
        let params = HashMap::from_iter([
            ("start_time".to_string(), "10".to_string()),
            ("end_time".to_string(), "20".to_string()),
        ]);
        assert_eq!(
            parse_optional_time_range(&params).unwrap(),
            Some(TraceTimeRange {
                start_time: 10,
                end_time: 20,
            })
        );
    }

    #[test]
    fn rejects_half_of_a_range() {
        let params = HashMap::from_iter([("start_time".to_string(), "10".to_string())]);
        assert!(parse_optional_time_range(&params).is_err());
    }

    #[test]
    fn zero_zero_range_counts_as_absent() {
        let params = HashMap::from_iter([
            ("start_time".to_string(), "0".to_string()),
            ("end_time".to_string(), "0".to_string()),
        ]);
        assert_eq!(parse_optional_time_range(&params).unwrap(), None);
    }

    #[test]
    fn id_lists_trim_dedup_and_drop_empties() {
        let value = " a ,b,,a,c ".to_string();
        assert_eq!(parse_id_list(Some(&value)), vec!["a", "b", "c"]);
        assert!(parse_id_list(None).is_empty());
    }

    #[test]
    fn lookup_keys_require_exactly_one_kind() {
        let both = HashMap::from_iter([
            ("trace_id".to_string(), "a".to_string()),
            ("session_id".to_string(), "b".to_string()),
        ]);
        assert!(parse_lookup_keys(&both).is_err());
        assert!(parse_lookup_keys(&HashMap::new()).is_err());

        let traces = HashMap::from_iter([("trace_id".to_string(), "a,b".to_string())]);
        let (kind, keys) = parse_lookup_keys(&traces).unwrap();
        assert_eq!(kind, TimeIndexKind::Trace);
        assert_eq!(keys, vec!["a", "b"]);
    }

    #[test]
    fn lookup_keys_are_capped() {
        let ids = (0..=MAX_LOOKUP_KEYS)
            .map(|i| i.to_string())
            .collect::<Vec<_>>()
            .join(",");
        let params = HashMap::from_iter([("trace_id".to_string(), ids)]);
        assert!(parse_lookup_keys(&params).is_err());
    }

    #[test]
    fn searched_range_pads_by_the_expand_window() {
        let bounds = TraceTimeRange {
            start_time: EXPAND_WINDOW * 2,
            end_time: EXPAND_WINDOW * 3,
        };
        let padded = padded_bounds(TimeIndexKind::Trace, Some(bounds)).unwrap();
        assert_eq!(padded.start_time, EXPAND_WINDOW);
        assert_eq!(padded.end_time, EXPAND_WINDOW * 4);
        assert!(padded_bounds(TimeIndexKind::Trace, None).is_none());
    }

    #[test]
    fn outcomes_aggregate_into_per_key_statuses() {
        let streams = vec!["a".to_string(), "b".to_string()];
        let keys = vec![
            "k1".to_string(),
            "k2".to_string(),
            "k3".to_string(),
            "k4".to_string(),
        ];
        let range = TraceTimeRange {
            start_time: 1,
            end_time: 2,
        };
        let outcome = |key_index, stream_index, range, timed_out| LookupOutcome {
            key_index,
            stream_index,
            range,
            timed_out,
        };
        let outcomes = vec![
            // k1 found in stream b (skipped in stream a, so no outcome there)
            outcome(0, 1, Some(range), false),
            // k2 missed everywhere, one stream timed out
            outcome(1, 0, None, true),
            outcome(1, 1, None, false),
            // k3 missed everywhere without timeouts
            outcome(2, 0, None, false),
            // k4 found but the scan gave up on its margins: partial
            outcome(3, 0, Some(range), true),
        ];
        let results = aggregate_outcomes(&streams, TimeIndexKind::Trace, &keys, outcomes);
        assert_eq!(results.len(), 4);
        assert_eq!(results[0].status, TimeRangeStatus::Found);
        assert_eq!(results[0].stream.as_deref(), Some("b"));
        assert_eq!(results[0].range, Some(range));
        assert!(!results[0].partial);
        assert_eq!(results[1].status, TimeRangeStatus::Timeout);
        assert_eq!(results[2].status, TimeRangeStatus::NotFound);
        assert!(results[2].trace_id.as_deref() == Some("k3"));
        assert_eq!(results[3].status, TimeRangeStatus::Found);
        assert!(results[3].partial);
        assert_eq!(results[3].range, Some(range));
    }

    #[test]
    fn union_never_narrows_the_caller_range() {
        let caller = TraceTimeRange {
            start_time: 10,
            end_time: 20,
        };
        assert_eq!(
            union_ranges(
                Some(caller),
                Some(TraceTimeRange {
                    start_time: 12,
                    end_time: 18,
                })
            ),
            Some(caller)
        );
        assert_eq!(union_ranges(Some(caller), None), Some(caller));
        assert_eq!(union_ranges(None, None), None);
    }

    #[test]
    fn union_takes_the_index_range_when_the_caller_sends_none() {
        let index = TraceTimeRange {
            start_time: 10,
            end_time: 20,
        };
        assert_eq!(union_ranges(None, Some(index)), Some(index));
    }

    fn outcome(stream_index: usize) -> LookupOutcome {
        LookupOutcome {
            key_index: 0,
            stream_index,
            range: Some(TraceTimeRange {
                start_time: 1,
                end_time: 2,
            }),
            timed_out: false,
        }
    }

    #[test]
    fn affinity_is_empty_until_a_stream_answers() {
        let mut streams = vec!["a".to_string(), "b".to_string()];
        assert_eq!(
            order_by_affinity("unseen-org", TimeIndexKind::Trace, &mut streams),
            0
        );
        assert_eq!(streams, vec!["a".to_string(), "b".to_string()]);
    }

    #[test]
    fn affinity_moves_the_answering_stream_to_the_front() {
        let org = "affinity-front-org";
        let streams = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        remember_streams(org, TimeIndexKind::Trace, &streams, &[outcome(2)]);
        let mut next = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        assert_eq!(order_by_affinity(org, TimeIndexKind::Trace, &mut next), 1);
        assert_eq!(next[0], "c");
    }

    #[test]
    fn affinity_is_capped_and_most_recent_first() {
        let org = "affinity-cap-org";
        let streams = vec!["a".to_string(), "b".to_string(), "c".to_string()];
        for index in 0..streams.len() {
            remember_streams(org, TimeIndexKind::Trace, &streams, &[outcome(index)]);
        }
        let mut next = streams.clone();
        assert_eq!(
            order_by_affinity(org, TimeIndexKind::Trace, &mut next),
            AFFINITY_STREAMS
        );
        assert_eq!(next[0], "c");
        assert_eq!(next[1], "b");
    }

    #[test]
    fn affinity_skips_streams_that_are_no_longer_candidates() {
        let org = "affinity-gone-org";
        let streams = vec!["a".to_string(), "gone".to_string()];
        remember_streams(org, TimeIndexKind::Trace, &streams, &[outcome(1)]);
        let mut next = vec!["a".to_string()];
        assert_eq!(order_by_affinity(org, TimeIndexKind::Trace, &mut next), 0);
        assert_eq!(next, vec!["a".to_string()]);
    }

    #[test]
    fn affinity_is_kept_per_kind() {
        let org = "affinity-kind-org";
        let streams = vec!["a".to_string(), "b".to_string()];
        remember_streams(org, TimeIndexKind::Trace, &streams, &[outcome(1)]);
        let mut next = streams.clone();
        assert_eq!(order_by_affinity(org, TimeIndexKind::Session, &mut next), 0);
        assert_eq!(order_by_affinity(org, TimeIndexKind::Trace, &mut next), 1);
        assert_eq!(next[0], "b");
    }

    #[test]
    fn a_missing_stream_is_not_remembered() {
        let org = "affinity-miss-org";
        let streams = vec!["a".to_string()];
        remember_streams(
            org,
            TimeIndexKind::Trace,
            &streams,
            &[LookupOutcome {
                key_index: 0,
                stream_index: 0,
                range: None,
                timed_out: false,
            }],
        );
        let mut next = streams.clone();
        assert_eq!(order_by_affinity(org, TimeIndexKind::Trace, &mut next), 0);
    }

    fn found_in(streams: &[usize]) -> Vec<LookupOutcome> {
        let range = TraceTimeRange {
            start_time: 1,
            end_time: 2,
        };
        streams
            .iter()
            .map(|&stream_index| LookupOutcome {
                key_index: 0,
                stream_index,
                range: Some(range),
                timed_out: false,
            })
            .collect()
    }

    #[tokio::test]
    async fn a_denied_stream_is_dropped_as_missing_coverage() {
        let (kept, denied) =
            drop_unpermitted(found_in(&[0, 1, 2]), |index| async move { Ok(index != 1) })
                .await
                .unwrap();
        assert!(denied);
        assert_eq!(
            kept.iter().map(|o| o.stream_index).collect::<Vec<_>>(),
            [0, 2]
        );
    }

    #[tokio::test]
    async fn an_authz_outage_fails_the_whole_lookup_instead_of_dropping_the_stream() {
        let outage = AuthzUnavailable {
            reason: openobserve_core::authz::unavailable::UnavailableReason::Timeout,
        };
        let answer = drop_unpermitted(found_in(&[0, 1, 2]), |index| async move {
            if index == 1 { Err(outage) } else { Ok(true) }
        })
        .await;
        assert_eq!(answer.err(), Some(outage));
    }

    #[tokio::test]
    async fn doc_time_min_bounds_fast_path_and_falls_back_on_stale_miss() {
        use std::sync::{Arc, Mutex};

        let coverage = 10 * DAY_MICROS;
        let end = 80 * DAY_MICROS;
        assert_eq!(clamp_hard_start(coverage, None), coverage);
        assert_eq!(clamp_hard_start(coverage, Some(0)), coverage);
        assert_eq!(clamp_hard_start(coverage, Some(-5)), coverage);
        assert_eq!(clamp_hard_start(coverage, Some(5 * DAY_MICROS)), coverage);

        let doc_min = 76 * DAY_MICROS;
        let clamped = clamp_hard_start(coverage, Some(doc_min));
        assert_eq!(clamped, doc_min);
        let windows = locate_windows(clamped, end);
        assert_eq!(
            windows,
            vec![
                (79 * DAY_MICROS, 80 * DAY_MICROS),
                (77 * DAY_MICROS, 79 * DAY_MICROS),
                (76 * DAY_MICROS, 77 * DAY_MICROS),
            ]
        );

        // Hit inside [doc_time_min, end] stops without scanning before doc_time_min.
        let probed = Arc::new(Mutex::new(Vec::new()));
        let hit_in_fast = TraceTimeRange {
            start_time: 76 * DAY_MICROS + 10,
            end_time: 76 * DAY_MICROS + 20,
        };
        let mut stats = TimerStats::default();
        let mut collector = HashMap::new();
        let found = locate_walk_back(
            coverage,
            end,
            Some(doc_min),
            &mut stats,
            &mut collector,
            |start, stop| {
                let probed = Arc::clone(&probed);
                async move {
                    probed.lock().unwrap().push((start, stop));
                    if (start..stop).contains(&hit_in_fast.start_time) {
                        Ok(WindowResult::Hit(WindowHit {
                            range: hit_in_fast,
                            traces: vec![("t-fast".to_string(), hit_in_fast)],
                        }))
                    } else {
                        Ok(WindowResult::Miss)
                    }
                }
            },
        )
        .await
        .unwrap();
        let (range, covered) = found.expect("fast-path hit");
        assert_eq!(range, hit_in_fast);
        assert_eq!((covered.start, covered.end), (76 * DAY_MICROS, end));
        assert!(
            probed
                .lock()
                .unwrap()
                .iter()
                .all(|&(start, _)| start >= doc_min)
        );

        // Stale doc_time_min missing a late older span falls back to authoritative coverage.
        let late_span = TraceTimeRange {
            start_time: 20 * DAY_MICROS,
            end_time: 20 * DAY_MICROS + 50,
        };
        let mut stats = TimerStats::default();
        let mut collector = HashMap::new();
        let found = locate_walk_back(
            coverage,
            end,
            Some(doc_min),
            &mut stats,
            &mut collector,
            |start, stop| async move {
                if (start..stop).contains(&late_span.start_time) {
                    Ok(WindowResult::Hit(WindowHit {
                        range: late_span,
                        traces: vec![("t-late".to_string(), late_span)],
                    }))
                } else {
                    Ok(WindowResult::Miss)
                }
            },
        )
        .await
        .unwrap();
        let (range, covered) = found.expect("authoritative fallback hit");
        assert_eq!(range, late_span);
        assert_eq!(covered.end, end);
        assert!(covered.start <= late_span.start_time);
        assert!(collector.contains_key("t-late"));
    }

    #[tokio::test]
    async fn locate_probes_first_window_sequentially_before_parallel_walk_back() {
        use std::sync::{Arc, atomic::AtomicUsize};

        let end = 200 * DAY_MICROS;
        let windows = locate_windows(0, end);
        assert!(windows.len() >= 6);
        let first_start = windows[0].0;

        // Recent hit in window 0 must launch only that single window with zero fan-out.
        let launched = Arc::new(AtomicUsize::new(0));
        let recent_hit = TraceTimeRange {
            start_time: first_start + 10,
            end_time: first_start + 20,
        };
        let mut walk = WalkState {
            clean_end: end,
            saw_partial: false,
        };
        let mut stats = TimerStats::default();
        let mut collector = HashMap::new();
        let found = probe_locate_windows_leading_first(
            &windows,
            &mut walk,
            &mut stats,
            &mut collector,
            &|start, _| {
                let launched = Arc::clone(&launched);
                async move {
                    launched.fetch_add(1, Ordering::SeqCst);
                    if start == first_start {
                        Ok(WindowResult::Hit(WindowHit {
                            range: recent_hit,
                            traces: vec![("t-recent".to_string(), recent_hit)],
                        }))
                    } else {
                        Ok(WindowResult::Miss)
                    }
                }
            },
        )
        .await
        .unwrap();
        let (range, covered) = found.expect("window 0 hit");
        assert_eq!(range, recent_hit);
        assert_eq!((covered.start, covered.end), (first_start, end));
        assert_eq!(launched.load(Ordering::SeqCst), 1);

        // After window 0 misses, older windows fan out 4-way and stop before chunk 1.
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let launched = Arc::new(AtomicUsize::new(0));
        let barrier = Arc::new(tokio::sync::Barrier::new(LOCATE_PARALLEL_WINDOWS));
        let mut walk = WalkState {
            clean_end: end,
            saw_partial: false,
        };
        let mut stats = TimerStats::default();
        let mut collector = HashMap::new();
        let hit_range = TraceTimeRange {
            start_time: windows[3].0 + 10,
            end_time: windows[3].0 + 20,
        };
        let target_start = windows[3].0;

        let found = probe_locate_windows_leading_first(
            &windows,
            &mut walk,
            &mut stats,
            &mut collector,
            &|start, _| {
                let active = Arc::clone(&active);
                let peak = Arc::clone(&peak);
                let launched = Arc::clone(&launched);
                let barrier = Arc::clone(&barrier);
                async move {
                    launched.fetch_add(1, Ordering::SeqCst);
                    if start == first_start {
                        return Ok(WindowResult::Miss);
                    }
                    let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                    peak.fetch_max(cur, Ordering::SeqCst);
                    barrier.wait().await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    if start == target_start {
                        Ok(WindowResult::Hit(WindowHit {
                            range: hit_range,
                            traces: vec![("t-old".to_string(), hit_range)],
                        }))
                    } else {
                        Ok(WindowResult::Miss)
                    }
                }
            },
        )
        .await
        .unwrap();

        let (range, covered) = found.expect("hit in parallel batch 0");
        assert_eq!(range, hit_range);
        assert_eq!((covered.start, covered.end), (target_start, end));
        assert_eq!(peak.load(Ordering::SeqCst), LOCATE_PARALLEL_WINDOWS);
        assert_eq!(launched.load(Ordering::SeqCst), 1 + LOCATE_PARALLEL_WINDOWS);
        assert!(collector.contains_key("t-old"));
    }

    #[tokio::test]
    async fn parallel_locate_returns_only_newest_hit_and_cancels_remaining_probes() {
        use std::sync::{Arc, atomic::AtomicUsize};

        struct CancelCounter {
            cancelled: Arc<AtomicUsize>,
            armed: bool,
        }

        impl Drop for CancelCounter {
            fn drop(&mut self) {
                if self.armed {
                    self.cancelled.fetch_add(1, Ordering::SeqCst);
                }
            }
        }

        let end = 200 * DAY_MICROS;
        let windows = locate_windows(0, end);
        let first_start = windows[0].0;
        let newer_start = windows[1].0;
        let older_start = windows[2].0;
        let newer_hit = TraceTimeRange {
            start_time: newer_start + 5,
            end_time: newer_start + 15,
        };
        let older_hit = TraceTimeRange {
            start_time: older_start + 5,
            end_time: older_start + 15,
        };

        let cancelled = Arc::new(AtomicUsize::new(0));
        let all_started = Arc::new(tokio::sync::Barrier::new(LOCATE_PARALLEL_WINDOWS));
        let older_done = Arc::new(tokio::sync::Notify::new());
        let mut walk = WalkState {
            clean_end: end,
            saw_partial: false,
        };
        let mut stats = TimerStats::default();
        let mut collector = HashMap::new();
        let found = probe_locate_windows_leading_first(
            &windows,
            &mut walk,
            &mut stats,
            &mut collector,
            &|start, _| {
                let cancelled = Arc::clone(&cancelled);
                let all_started = Arc::clone(&all_started);
                let older_done = Arc::clone(&older_done);
                async move {
                    let mut guard = CancelCounter {
                        cancelled,
                        armed: true,
                    };
                    if start == first_start {
                        guard.armed = false;
                        return Ok(WindowResult::Miss);
                    }
                    all_started.wait().await;
                    if start == newer_start {
                        // Finish after older_start so an older hit is already buffered in slots.
                        older_done.notified().await;
                        tokio::task::yield_now().await;
                        guard.armed = false;
                        Ok(WindowResult::Hit(WindowHit {
                            range: newer_hit,
                            traces: vec![("t-new".to_string(), newer_hit)],
                        }))
                    } else if start == older_start {
                        guard.armed = false;
                        older_done.notify_one();
                        Ok(WindowResult::Hit(WindowHit {
                            range: older_hit,
                            traces: vec![("t-old".to_string(), older_hit)],
                        }))
                    } else {
                        std::future::pending::<()>().await;
                        unreachable!()
                    }
                }
            },
        )
        .await
        .unwrap();

        let (range, covered) = found.expect("newer hit wins");
        // Must return only the newest hit without merging the completed older hit.
        assert_eq!(range, newer_hit);
        assert_eq!((covered.start, covered.end), (newer_start, end));
        assert!(collector.contains_key("t-new"));
        assert!(!collector.contains_key("t-old"));
        // Pending probes in the same chunk must be dropped immediately on early return.
        assert_eq!(cancelled.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn partial_empty_window_preserves_right_expansion_and_marks_timeout() {
        let end = 100 * DAY_MICROS;
        let windows = locate_windows(0, end);
        let w0_start = windows[0].0;
        let w1_start = windows[1].0;
        let w2_start = windows[2].0;
        let hit = TraceTimeRange {
            start_time: w2_start + 10,
            end_time: w2_start + 20,
        };

        // Window 0 partial-empty + window 1 clean miss + window 2 hit: covered.end stops at
        // w0_start.
        let probe = |start: i64, _| async move {
            if start == w0_start {
                Ok(WindowResult::PartialMiss)
            } else if start == w2_start {
                Ok(WindowResult::Hit(WindowHit {
                    range: hit,
                    traces: vec![("t-hit".to_string(), hit)],
                }))
            } else {
                Ok(WindowResult::Miss)
            }
        };

        let mut walk_par = WalkState {
            clean_end: end,
            saw_partial: false,
        };
        let mut stats_par = TimerStats::default();
        let mut col_par = HashMap::new();
        let (_, cov_par) = probe_locate_windows_leading_first(
            &windows,
            &mut walk_par,
            &mut stats_par,
            &mut col_par,
            &probe,
        )
        .await
        .unwrap()
        .expect("parallel hit");
        assert_eq!((cov_par.start, cov_par.end), (w2_start, w0_start));

        let mut walk_seq = WalkState {
            clean_end: end,
            saw_partial: false,
        };
        let mut stats_seq = TimerStats::default();
        let mut col_seq = HashMap::new();
        let (_, cov_seq) = probe_locate_windows_sequential(
            &windows,
            &mut walk_seq,
            &mut stats_seq,
            &mut col_seq,
            &probe,
        )
        .await
        .unwrap()
        .expect("sequential hit");
        assert_eq!((cov_seq.start, cov_seq.end), (w2_start, w0_start));

        // Partial-empty window with no hits anywhere must mark timed_out rather than NotFound.
        let mut stats_miss = TimerStats::default();
        let mut col_miss = HashMap::new();
        let none = locate_walk_back(
            0,
            end,
            None,
            &mut stats_miss,
            &mut col_miss,
            |start, _| async move {
                if start == w1_start {
                    Ok(WindowResult::PartialMiss)
                } else {
                    Ok(WindowResult::Miss)
                }
            },
        )
        .await
        .unwrap();
        assert!(none.is_none());
        assert!(stats_miss.timed_out);
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn oss_locate_walk_back_runs_sequentially() {
        use std::sync::{Arc, atomic::AtomicUsize};

        let end = 60 * DAY_MICROS;
        let active = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let mut stats = TimerStats::default();
        let mut collector = HashMap::new();
        let found = locate_walk_back(0, end, None, &mut stats, &mut collector, |_, _| {
            let active = Arc::clone(&active);
            let peak = Arc::clone(&peak);
            async move {
                let cur = active.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(cur, Ordering::SeqCst);
                tokio::task::yield_now().await;
                active.fetch_sub(1, Ordering::SeqCst);
                Ok(WindowResult::Miss)
            }
        })
        .await
        .unwrap();
        assert!(found.is_none());
        assert_eq!(peak.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn abort_query_guard_disarms_and_handles_missing_runtime() {
        let mut disarmed = AbortQueryGuard::new("org", "trace-1");
        disarmed.disarm();
        assert!(!disarmed.armed);
        drop(disarmed);

        let armed = AbortQueryGuard::new("org", "trace-2");
        assert!(armed.armed);
        drop(armed);
    }
}
