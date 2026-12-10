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

//! Database Monitoring rollup: the Phase-2 `_o2_db_stats` writer
//! (design: `db-monitoring/dbm-design-doc.md` §5).
//!
//! A dedicated windowed job — structurally the service-graph processor, but
//! with no enterprise cfg, since unlike parts of the read API in `api.rs` this
//! module is identical in both builds. Per `(org, trace stream)` and per
//! window it runs THREE aggregation queries over the
//! ingest-stamped `o2_db_*` columns and writes three record families into the
//! `_o2_db_stats` summary stream:
//!
//! 1. `query_stats` — per-fingerprint stats, bounded in SQL to the top-N fingerprints per
//!    `(db_system, db_instance)` by total time (rank stage live-verified on a production cluster,
//!    §5.2), keeping ALL constituent rows (per namespace × env × service) of each winning
//!    fingerprint, plus arithmetically derived `_other` remainder rows;
//! 2. `db_totals` — exact per-`(system, instance, namespace)` window totals with their own
//!    percentiles, plus per-`(system, instance, stmt_class)` class totals (one query via `UNION
//!    ALL`) — the reconciliation base for `_other` and FR-1's latency numbers;
//! 3. `error_class` — per-status-code error counts, restricted to the winning fingerprint set with
//!    the remainder folded into one "other-errors" row per `(system, instance, code)`.
//!
//! Offsets are PER-`(org, stream)` (`/db_monitoring/offsets/{org}/{stream}`):
//! a failing stream retries its window on a later tick WITHOUT advancing its
//! own offset and WITHOUT blocking any other stream (design D3).

use std::{
    collections::{HashMap, HashSet},
    sync::LazyLock,
};

use config::{
    cluster::LOCAL_NODE,
    get_config,
    meta::{cluster::RoleGroup, stream::StreamType},
    utils::time::now_micros,
};
use dashmap::DashMap;
use futures::StreamExt;
use infra::cluster::get_node_by_uuid;
use search_service::input::{RangeLimit, SearchInput};
use serde_json::{Value, json};

use crate::traces::service_graph::v4::{
    schedule::{align_down, window_ends},
    writer::{ReplyClass, chunk, classify, max_request_bytes},
};

/// The summary stream written by this job. Declared as
/// `StreamType::ServiceGraph` in the internal ingestion request (the stream
/// NAME separates the data), read back as Logs — the exact mechanics of
/// `_agent_signals` (design §5.3).
pub const O2_DB_STATS_STREAM: &str = "_o2_db_stats";

/// Request size for each rollup search. A query returning exactly this many
/// rows means the answer was truncated by the request cap — the window's
/// records are then flagged `truncated=true` (design §5.2 defense in depth).
/// Shared with the read API's live tail (design D4), which applies the same
/// exactly-the-cap rule to set `tail_truncated`.
pub const SEARCH_SIZE: usize = 100000;

/// Rollup window / job cadence in seconds, from
/// `ZO_DB_MONITORING_ROLLUP_INTERVAL_SECS` (default 900).
///
/// This is the FRESHNESS FLOOR of every rollup-backed page: rolled-up data is
/// up to one interval stale, and the read path covers the remainder with a live
/// delta query over the un-rolled-up spans. Lowering it shrinks that delta —
/// the delta is a full aggregation over its window, so its cost scales with the
/// interval — at the cost of a more frequent job and more `_o2_db_stats` rows.
///
/// Read through this accessor, never cached in a `static`: the job cadence, the
/// delta cap and the history backfill windows must all agree within a process,
/// and a value captured once at startup would disagree with a reloaded config.
///
/// Clamped to [60, 3600]. Below 60 s the job would spend more time starting
/// windows than aggregating them; above an hour the delta grows unbounded and
/// the read path degrades to a full-window scan on every miss.
pub fn rollup_interval_secs() -> u64 {
    config::get_config()
        .db_monitoring
        .rollup_interval_secs
        .clamp(60, 3600)
}

/// How many rollup intervals of raw spans one delta read may span.
///
/// The delta aggregates RAW SPANS, so its cost scales with the window it covers.
/// A healthy job keeps that under one interval and this bound never binds. A
/// STALLED job leaves `offset` arbitrarily far behind, and an unbounded delta
/// would aggregate every span since the stall on a user's page load — the one
/// shape a read path must never take, where the harder the system struggles the
/// more expensive every page becomes.
///
/// Capping it degrades a stalled job into STALENESS instead, which the response
/// already says: `tail_covers_from` later than `data_through` means "the gap
/// between these two is covered by neither source", and the UI draws its
/// staleness banner from it.
///
/// Four intervals (1 h at the 900 s default) matches the catch-up budget the
/// WRITER gives itself per tick (`MAX_CATCHUP_WINDOWS`), so a reader never asks
/// for a wider span of raw spans than the rollup would process in one go.
pub(crate) const MAX_DELTA_INTERVALS: i64 = 4;

/// Where the rollup stopped, clamped to the request and to at most `budget` before its end.
pub fn delta_start(offset: i64, q_start: i64, q_end: i64, budget: i64) -> i64 {
    offset
        .max(q_start)
        .max(q_end.saturating_sub(budget))
        .min(q_end)
}

/// The live tail's budget: [`MAX_DELTA_INTERVALS`] windows plus the settle delay the job waits.
pub fn delta_budget(window_micros: i64, cache_delay_micros: i64) -> i64 {
    MAX_DELTA_INTERVALS
        .saturating_mul(window_micros)
        .saturating_add(cache_delay_micros)
}

/// A fresh stream starts one grid window behind the settle horizon.
fn seed_offset(horizon: i64, window_micros: i64) -> i64 {
    align_down(horizon, window_micros) - window_micros
}

/// An off-grid offset gets one short window to realign; an on-grid one never gets an empty one.
fn rollup_windows(offset: i64, horizon: i64, window_micros: i64) -> Vec<(i64, i64)> {
    let first_end = align_down(offset, window_micros) + window_micros;
    if first_end > horizon {
        return Vec::new();
    }
    let mut ends = vec![first_end];
    ends.extend(window_ends(
        first_end,
        horizon,
        window_micros,
        MAX_CATCHUP_WINDOWS - 1,
    ));
    let mut start = offset;
    ends.into_iter()
        .map(|end| (std::mem::replace(&mut start, end), end))
        .collect()
}

#[derive(Debug, PartialEq, Eq)]
enum Backlog {
    Walk,
    /// The oldest pending window is already too old to ingest, and no later window is settled.
    WalkStale,
    Jump(i64),
}

/// The oldest window end still worth writing: older rows are rejected by `ingest_allowed_upto`.
fn keep_from(now: i64, horizon: i64, upto_micros: i64) -> i64 {
    const DAY: i64 = 24 * 3_600 * 1_000_000;
    now.saturating_sub(upto_micros)
        .max(horizon.saturating_sub(DAY))
}

/// Skips only windows whose end is older than `keep_from`, never past the last settled window.
fn backlog_jump(offset: i64, window_micros: i64, keep_from: i64, horizon: i64) -> Backlog {
    if align_down(offset, window_micros) + window_micros >= keep_from {
        return Backlog::Walk;
    }
    let target = align_down(keep_from - 1, window_micros)
        .min(align_down(horizon, window_micros) - window_micros);
    if target > offset {
        Backlog::Jump(target)
    } else {
        Backlog::WalkStale
    }
}

/// Sends every chunk in order and fails on the first one the offset must not advance past.
async fn send_chunks<F, Fut>(
    org_id: &str,
    trace_stream_name: &str,
    chunks: Vec<Vec<u8>>,
    mut send: F,
) -> Result<(), anyhow::Error>
where
    F: FnMut(Vec<u8>) -> Fut,
    Fut: std::future::Future<Output = Result<proto::cluster_rpc::IngestionResponse, anyhow::Error>>,
{
    let total = chunks.len();
    for (i, data) in chunks.into_iter().enumerate() {
        let resp = send(data).await?;
        match classify(resp.status_code) {
            ReplyClass::Ok => {}
            // Rejected rows would fail on every retry, and a retry re-appends the rows that landed.
            ReplyClass::Partial => log::warn!(
                "[DbMonitoring] {org_id}/{trace_stream_name} chunk {}/{total} partially written: {}",
                i + 1,
                resp.message
            ),
            ReplyClass::Rejected | ReplyClass::Retry => anyhow::bail!(
                "chunk {}/{total} replied {} {}",
                i + 1,
                resp.status_code,
                resp.message
            ),
        }
    }
    Ok(())
}

/// Floor `t` (µs) to the rollup grid, so live-tail rows carry the window ends rollup rows do.
pub fn floor_to_grid(t: i64) -> i64 {
    let w = rollup_interval_secs() as i64 * 1_000_000;
    if w <= 0 { t } else { t - t.rem_euclid(w) }
}

/// Query fingerprints kept per (db system, instance) per rollup window; the
/// rest folds into an 'other' bucket. Fixed, unlike the interval.
pub const ROLLUP_TOP_N: usize = 200;

/// Catch-up cap: never scan more than this many windows per (stream, tick).
const MAX_CATCHUP_WINDOWS: usize = 4;

/// How many streams roll up concurrently per tick. Streams are independent
/// (per-stream offsets and locks), so a modest fan-out shortens the tick
/// without stampeding the search path.
const STREAM_CONCURRENCY: usize = 4;

/// Per-(org, stream) search back-off, in memory: a restart retries at once.
static RETRY_BACKOFF: LazyLock<DashMap<(String, String), Backoff>> = LazyLock::new(DashMap::new);

/// The window whose search keeps failing, its failures in a row, and when it may run again.
#[derive(Clone, Copy)]
struct Backoff {
    window_end: i64,
    misses: u32,
    next_at: i64,
}

/// A failed window search, the only failure that backs off; it prints as the error it wraps.
#[derive(Debug, thiserror::Error)]
#[error("{error}")]
struct WindowSearchError {
    window_end: i64,
    error: anyhow::Error,
}

#[derive(serde::Deserialize)]
struct RecentIngestedTraceStream {
    org_id: String,
    stream_name: String,
}

// ─── SQL builders (pure — unit-tested against exact strings) ─────────────────
//
// **No builder here spells a `_timestamp` bound**, and none elsewhere in DBM
// does either (`build_stats_sql` in the api-management read layer included).
// The window travels in the request payload: every string here is executed
// through [`run_dbm_search`], which puts `(start_time, end_time)` on
// `config::meta::search::Query`, and the planner pushes that down as a physical
// `_timestamp >= start AND _timestamp < end` FilterExec attached to EACH scan
// (`search/src/datafusion/datasource/helpers.rs`) — per table alias, so even
// a self-join is bounded on both sides. An inline copy would be a second literal
// window to keep in sync by hand with nothing checking it: `Sql::time_range` is
// unconditionally `(query.start_time, query.end_time)` (`search/src/sql/mod.rs`)
// and nothing parses the window back out of the WHERE clause, so inline text can
// never narrow the scan.
//
// The stats family wants rows stamped at a window END `E ∈ (start, end]`,
// which is not the payload's interval; that shift is applied to the PAYLOAD, in
// `stats_read_range` (openobserve-api-management:
// request/db_monitoring/service/common.rs).

/// The shared §5.1 metric block: batch-aware statement count, call/error
/// counts, total/percentile/max latency (ns — `start_time`/`end_time` are
/// nanoseconds), distinct traces, and (schema-gated) row-count columns.
///
/// `db_response_returned_rows` is a user span attribute, so its column type is
/// whatever ingestion produced. OTLP stores every attribute value as a string,
/// so an integer `db.response.returned_rows` lands as Utf8, where a bare `SUM`
/// fails at plan time and holds the stream's offset back on every tick
/// (#14744). The row columns therefore `TRY_CAST` the value: a numeric column is
/// unchanged, a numeric string counts, and anything else is NULL and counts
/// toward neither column.
fn metric_block(has_rows_col: bool) -> String {
    let rows = if has_rows_col {
        ",\n    SUM(COALESCE(TRY_CAST(db_response_returned_rows AS BIGINT), 0)) AS rows_returned,\n    COUNT(TRY_CAST(db_response_returned_rows AS BIGINT)) AS rows_emitting_calls"
    } else {
        ""
    };
    format!(
        "SUM(COALESCE(o2_db_batch_multiplier, 1)) AS statements,\n    \
         COUNT(*) AS calls,\n    \
         COUNT(*) FILTER (WHERE span_status = 'ERROR') AS errors,\n    \
         SUM(end_time - start_time) AS total_time_ns,\n    \
         CAST(approx_median(end_time - start_time) AS BIGINT) AS p50_ns,\n    \
         CAST(approx_percentile_cont(end_time - start_time, 0.95) AS BIGINT) AS p95_ns,\n    \
         CAST(approx_percentile_cont(end_time - start_time, 0.99) AS BIGINT) AS p99_ns,\n    \
         MAX(end_time - start_time) AS max_ns,\n    \
         COUNT(DISTINCT trace_id) AS traces{rows}"
    )
}

/// Stage-1 rank query (design §5.2, live-verified shape): inner §5.1 aggregate
/// per (fingerprint, system, namespace, instance, env, service_name) → window
/// `SUM(total_time_ns)` per (system, instance, fingerprint) → `DENSE_RANK` per
/// (system, instance) ordered by that fingerprint total → keep `rnk <= top_n`,
/// retaining ALL constituent rows of each winning fingerprint.
pub fn build_rank_sql(
    stream_name: &str,
    top_n: usize,
    has_rows_col: bool,
    window_end: i64,
) -> String {
    let metrics = metric_block(has_rows_col);
    format!(
        r#"SELECT * FROM (
  SELECT *, DENSE_RANK() OVER (PARTITION BY db_system, db_instance ORDER BY fp_total DESC) AS rnk FROM (
    SELECT *, SUM(total_time_ns) OVER (PARTITION BY db_system, db_instance, fingerprint) AS fp_total FROM (
SELECT
    {window_end} AS _timestamp,
    o2_db_fingerprint AS fingerprint,
    max(o2_db_query_norm) AS query_norm,
    o2_db_system AS db_system,
    o2_db_namespace AS db_namespace,
    o2_db_instance AS db_instance,
    o2_db_env AS env,
    service_name,
    max(o2_db_operation) AS operation,
    max(o2_db_stmt_class) AS stmt_class,
    {metrics}
FROM "{stream_name}"
WHERE o2_db_fingerprint IS NOT NULL
GROUP BY o2_db_fingerprint, o2_db_system, o2_db_namespace, o2_db_instance, o2_db_env, service_name
    ) AS agg
  ) AS fp_totaled
) AS ranked WHERE rnk <= {top_n}"#
    )
}

/// `db_totals` query (design §5.2): exact per-(system, instance, namespace)
/// window totals with their own percentiles, UNION ALL'd with the
/// per-(system, instance, stmt_class) class totals. Namespace-grain rows carry
/// `stmt_class = NULL`; class-grain rows carry `db_namespace = NULL`.
///
/// TODO(perf): the UNION ALL scans the window twice differing only in GROUP
/// BY; DataFusion's GROUPING SETS could halve that. NOT converted yet: (a) the
/// search harness's SQL rewrite layer has not been verified against GROUPING
/// SETS on a live cluster (the UNION ALL shape is the live-verified one), and
/// (b) without `GROUPING()` discriminator columns a genuinely-NULL group value
/// would be ambiguous with the other grain's NULL marker.
pub fn build_totals_sql(stream_name: &str, has_rows_col: bool, window_end: i64) -> String {
    let metrics = metric_block(has_rows_col);
    format!(
        r#"SELECT
    {window_end} AS _timestamp,
    o2_db_system AS db_system,
    o2_db_instance AS db_instance,
    o2_db_namespace AS db_namespace,
    CAST(NULL AS STRING) AS stmt_class,
    {metrics}
FROM "{stream_name}"
WHERE o2_db_fingerprint IS NOT NULL
GROUP BY o2_db_system, o2_db_instance, o2_db_namespace
UNION ALL
SELECT
    {window_end} AS _timestamp,
    o2_db_system AS db_system,
    o2_db_instance AS db_instance,
    CAST(NULL AS STRING) AS db_namespace,
    o2_db_stmt_class AS stmt_class,
    {metrics}
FROM "{stream_name}"
WHERE o2_db_fingerprint IS NOT NULL
GROUP BY o2_db_system, o2_db_instance, o2_db_stmt_class"#
    )
}

/// `error_class` query (design §5.1 errors-by-code): error spans only, per
/// (fingerprint, system, instance, env, status code). Bounding to the winning
/// fingerprint set happens client-side ([`fold_error_class`]) — the IN-list is
/// already in hand from the rank stage and the search path is subquery-hostile.
fn build_error_class_sql(stream_name: &str) -> String {
    format!(
        r#"SELECT
    o2_db_fingerprint AS fingerprint,
    o2_db_system AS db_system,
    o2_db_instance AS db_instance,
    o2_db_env AS env,
    COALESCE(o2_db_status_code, 'unknown') AS status_code,
    COUNT(*) AS errors
FROM "{stream_name}"
WHERE o2_db_fingerprint IS NOT NULL
    AND span_status = 'ERROR'
GROUP BY o2_db_fingerprint, o2_db_system, o2_db_instance, o2_db_env, COALESCE(o2_db_status_code, 'unknown')"#
    )
}

// ─── Pure row transforms (unit-tested over synthetic rows) ───────────────────

pub fn get_str(row: &Value, key: &str) -> String {
    row.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string()
}

/// Borrowed variant of [`get_str`] for the hot client-side folds: at
/// `SEARCH_SIZE` rows the owned version costs ~10^6 short String allocations
/// per window. The rows outlive every map keyed by these slices, so the folds
/// borrow and convert to owned only for emitted `_other` rows.
pub fn get_str_ref<'a>(row: &'a Value, key: &str) -> &'a str {
    row.get(key).and_then(|v| v.as_str()).unwrap_or_default()
}

/// Numeric extraction tolerant of the search path's i64/u64/f64 JSON numbers.
pub fn get_i64(row: &Value, key: &str) -> i64 {
    match row.get(key) {
        Some(Value::Number(n)) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .unwrap_or(0),
        _ => 0,
    }
}

/// The winning fingerprint set of a window, keyed by
/// `(db_system, db_instance, fingerprint)` — rank is per (system, instance),
/// so the same fingerprint may win on one instance and lose on another.
fn winning_fingerprints(stage1_rows: &[Value]) -> HashSet<(&str, &str, &str)> {
    stage1_rows
        .iter()
        .map(|r| {
            (
                get_str_ref(r, "db_system"),
                get_str_ref(r, "db_instance"),
                get_str_ref(r, "fingerprint"),
            )
        })
        .collect()
}

/// Restrict error_class rows to the stage-1 winning fingerprint set; fold the
/// rest into ONE "other-errors" row per (system, instance, code) with
/// `fingerprint = "_other"` (env intentionally dropped on folded rows — they
/// merge across envs).
fn fold_error_class(error_rows: Vec<Value>, winning: &HashSet<(&str, &str, &str)>) -> Vec<Value> {
    // Pass 1 (borrowed): classify each row and fold loser sums keyed by
    // borrowed slices — owned Strings only materialize for emitted rows.
    let mut folded: HashMap<(&str, &str, &str), i64> = HashMap::new();
    let mut keep = Vec::with_capacity(error_rows.len());
    for row in &error_rows {
        let key = (
            get_str_ref(row, "db_system"),
            get_str_ref(row, "db_instance"),
            get_str_ref(row, "fingerprint"),
        );
        let is_winner = winning.contains(&key);
        keep.push(is_winner);
        if !is_winner {
            *folded
                .entry((key.0, key.1, get_str_ref(row, "status_code")))
                .or_insert(0) += get_i64(row, "errors");
        }
    }
    // Deterministic output order for the folded rows.
    let mut folded: Vec<_> = folded.into_iter().collect();
    folded.sort_by_key(|&(key, _)| key);
    let other: Vec<Value> = folded
        .into_iter()
        .map(|((db_system, db_instance, status_code), errors)| {
            json!({
                "fingerprint": "_other",
                "db_system": db_system,
                "db_instance": db_instance,
                "status_code": status_code,
                "errors": errors,
            })
        })
        .collect();
    let mut kept: Vec<Value> = error_rows
        .into_iter()
        .zip(keep)
        .filter_map(|(row, k)| k.then_some(row))
        .collect();
    kept.extend(other);
    kept
}

/// Additive metrics used by the `_other` arithmetic. `traces` is NOT additive
/// (§5.1 merge rule) — the derived value is an upper bound, clamped at 0 like
/// the rest; percentiles/max are omitted entirely (`_other` carries no
/// latency distribution by design).
const ADDITIVE_METRICS: [&str; 7] = [
    "statements",
    "calls",
    "errors",
    "total_time_ns",
    "traces",
    "rows_returned",
    "rows_emitting_calls",
];

/// Per-`(db_system, db_instance)` sums of the additive metrics, keyed by
/// slices borrowed from the input rows (the rows outlive the map at every
/// call site — owned copies only materialize for emitted `_other` rows).
type InstanceSums<'a> = HashMap<(&'a str, &'a str), HashMap<&'static str, i64>>;

/// Sum `ADDITIVE_METRICS` of `rows` grouped by `(db_system, db_instance)`,
/// tracking which metric keys were actually present in any input row (rows
/// columns are schema-gated, so absent keys must stay absent in `_other`).
fn accumulate<'a>(
    rows: impl Iterator<Item = &'a Value>,
) -> (InstanceSums<'a>, HashSet<&'static str>) {
    let mut sums: InstanceSums = HashMap::new();
    let mut present: HashSet<&'static str> = HashSet::new();
    for row in rows {
        let key = (
            get_str_ref(row, "db_system"),
            get_str_ref(row, "db_instance"),
        );
        let entry = sums.entry(key).or_default();
        for metric in ADDITIVE_METRICS {
            if row.get(metric).is_some_and(|v| !v.is_null()) {
                present.insert(metric);
                *entry.entry(metric).or_insert(0) += get_i64(row, metric);
            }
        }
    }
    (sums, present)
}

/// Derive the arithmetic `_other` remainder rows (design §5.2):
/// - at `(db_system, db_instance)` grain: namespace-grain `db_totals` sums minus the stage-1 top-N
///   sums;
/// - at `(db_system, db_instance, stmt_class='query')` grain: the class totals for `query` minus
///   the stage-1 rows classed `query`.
///
/// All differences clamp at 0; a remainder with `calls == 0` is not emitted.
pub fn derive_other_rows<'a>(stage1_rows: &'a [Value], totals_rows: &'a [Value]) -> Vec<Value> {
    // Split db_totals into its two grains by which discriminator is set.
    let namespace_grain: Vec<&Value> = totals_rows
        .iter()
        .filter(|r| r.get("stmt_class").is_none_or(|v| v.is_null()))
        .collect();
    let query_class_grain: Vec<&Value> = totals_rows
        .iter()
        .filter(|r| r.get("stmt_class").and_then(|v| v.as_str()) == Some("query"))
        .collect();

    let (instance_totals, present) = accumulate(namespace_grain.into_iter());
    let (topn_sums, _) = accumulate(stage1_rows.iter());
    let (class_totals, class_present) = accumulate(query_class_grain.into_iter());
    let (topn_class_sums, _) = accumulate(
        stage1_rows
            .iter()
            .filter(|r| r.get("stmt_class").and_then(|v| v.as_str()) == Some("query")),
    );

    let mut out = Vec::new();
    let mut emit = |totals: InstanceSums<'a>,
                    topn: &InstanceSums<'a>,
                    present: &HashSet<&'static str>,
                    stmt_class: Option<&str>| {
        let mut keys: Vec<_> = totals.keys().copied().collect();
        keys.sort();
        for key in keys {
            let total = &totals[&key];
            let top = topn.get(&key);
            let mut row = json!({
                "fingerprint": "_other",
                "db_system": key.0,
                "db_instance": key.1,
            });
            if let Some(class) = stmt_class {
                row["stmt_class"] = json!(class);
            }
            let mut calls = 0;
            for metric in ADDITIVE_METRICS {
                if !present.contains(metric) {
                    continue;
                }
                let diff = (total.get(metric).copied().unwrap_or(0)
                    - top.and_then(|t| t.get(metric)).copied().unwrap_or(0))
                .max(0);
                if metric == "calls" {
                    calls = diff;
                }
                row[metric] = json!(diff);
            }
            if calls > 0 {
                out.push(row);
            }
        }
    };
    emit(instance_totals, &topn_sums, &present, None);
    emit(
        class_totals,
        &topn_class_sums,
        &class_present,
        Some("query"),
    );
    out
}

/// Stamp one aggregated row into a final `_o2_db_stats` record:
/// `_timestamp` = window END (µs), org/stream identity, `record_type`,
/// `fp_version`, and `truncated` (only when true). Rank-stage artifacts
/// (`rnk`, `fp_total`) are stripped — they are not part of the record schema.
fn to_record(
    mut row: Value,
    record_type: &str,
    window_end: i64,
    window_start: i64,
    org_id: &str,
    trace_stream_name: &str,
    truncated: bool,
) -> Value {
    if let Some(obj) = row.as_object_mut() {
        obj.remove("rnk");
        obj.remove("fp_total");
        obj.insert("_timestamp".into(), json!(window_end));
        // Windows are not all one interval wide (realign, interval change), so reads need it.
        obj.insert("window_start".into(), json!(window_start));
        obj.insert("org_id".into(), json!(org_id));
        obj.insert("trace_stream_name".into(), json!(trace_stream_name));
        obj.insert("record_type".into(), json!(record_type));
        // fp_version: one scalar with the ingest-side `o2_db_fp_version` —
        // both stamp [`super::FP_VERSION`], reconciled by definition.
        obj.insert("fp_version".into(), json!(super::FP_VERSION));
        if truncated {
            obj.insert("truncated".into(), json!(true));
        }
    }
    row
}

/// Assemble the full record batch for one (stream, window).
#[allow(clippy::too_many_arguments)]
fn build_records(
    stage1_rows: Vec<Value>,
    other_rows: Vec<Value>,
    totals_rows: Vec<Value>,
    error_rows: Vec<Value>,
    window_start: i64,
    window_end: i64,
    org_id: &str,
    trace_stream_name: &str,
    truncated: bool,
) -> Vec<Value> {
    let mut records = Vec::with_capacity(
        stage1_rows.len() + other_rows.len() + totals_rows.len() + error_rows.len(),
    );
    for row in stage1_rows.into_iter().chain(other_rows) {
        records.push(to_record(
            row,
            "query_stats",
            window_end,
            window_start,
            org_id,
            trace_stream_name,
            truncated,
        ));
    }
    for row in totals_rows {
        records.push(to_record(
            row,
            "db_totals",
            window_end,
            window_start,
            org_id,
            trace_stream_name,
            truncated,
        ));
    }
    for row in error_rows {
        records.push(to_record(
            row,
            "error_class",
            window_end,
            window_start,
            org_id,
            trace_stream_name,
            truncated,
        ));
    }
    records
}

// ─── Processor ───────────────────────────────────────────────────────────────

/// Main entry point, called by the OSS `db_monitoring` job each tick.
///
/// Discovery = usage-active trace streams ∪ every trace stream in the schema
/// cache (the same union the service-graph processor uses). Each stream is
/// schema-gated on `o2_db_fingerprint` via the DB-BACKED lookup BEFORE any
/// search — a cold in-memory cache on this node must not silently disable the
/// rollup — then processed independently against its own offset.
pub async fn process_db_monitoring() -> Result<(), anyhow::Error> {
    let cfg = get_config();
    if !cfg.db_monitoring.enabled {
        return Ok(());
    }
    let now = now_micros();
    let window_micros = rollup_interval_secs() as i64 * 1_000_000;

    // Query the usage stream for recently-ingesting trace streams.
    let sql = r#"SELECT org_id, stream_name
        FROM "usage"
        WHERE event = 'Ingestion' AND stream_type = 'traces'
        GROUP BY org_id, stream_name"#
        .to_string();
    let usage_results = match crate::self_reporting::search::get_usage(
        sql,
        now - window_micros,
        now,
        false,
    )
    .await
    {
        Ok(v) => v
            .into_iter()
            .filter_map(
                |v| match serde_json::from_value::<RecentIngestedTraceStream>(v) {
                    Ok(usage) => Some(usage),
                    Err(e) => {
                        log::warn!("[DbMonitoring] Failed to deserialize usage row: {e}");
                        None
                    }
                },
            )
            .collect::<Vec<_>>(),
        Err(e) => {
            log::warn!(
                "[DbMonitoring] usage-stream discovery failed ({e}); using schema cache only"
            );
            Vec::new()
        }
    };

    // Union with every trace stream in the schema cache, deduped.
    let mut discovered = usage_results;
    let mut seen: HashSet<(String, String)> = discovered
        .iter()
        .map(|s| (s.org_id.clone(), s.stream_name.clone()))
        .collect();
    match crate::organization::list_all_orgs(None).await {
        Ok(orgs) => {
            let mut grouped = crate::db::schema::list_all_streams_grouped().await;
            for org in orgs {
                let Some(streams) = grouped
                    .get_mut(&org.identifier)
                    .and_then(|types| types.remove(&StreamType::Traces))
                else {
                    continue;
                };
                for stream_name in streams {
                    if seen.insert((org.identifier.clone(), stream_name.clone())) {
                        discovered.push(RecentIngestedTraceStream {
                            org_id: org.identifier.clone(),
                            stream_name,
                        });
                    }
                }
            }
        }
        Err(e) => log::warn!(
            "[DbMonitoring] org list failed; processing usage-discovered streams only: {e}"
        ),
    }

    log::debug!(
        "[DbMonitoring] Considering {} trace streams (usage ∪ schema cache)",
        discovered.len()
    );

    // How long a window stays writable before `process_stream` skips it; no wait may outlast that.
    let writable_span = now
        - keep_from(
            now,
            now - cfg.limit.cache_delay_secs * 1_000_000,
            cfg.limit.ingest_allowed_upto_micro,
        );

    // Streams are independent (per-stream offsets/locks) — process a few
    // concurrently, keeping per-stream error isolation.
    futures::stream::iter(discovered)
        .for_each_concurrent(
            STREAM_CONCURRENCY,
            |RecentIngestedTraceStream {
                 org_id,
                 stream_name,
             }| async move {
                let key = (org_id.clone(), stream_name.clone());
                let prev = RETRY_BACKOFF.get(&key).map(|b| *b);
                if let Some(backoff) = prev
                    && now < backoff.next_at
                {
                    log::debug!(
                        "[DbMonitoring] {org_id}/{stream_name} backing off after {} failed searches",
                        backoff.misses
                    );
                    return;
                }
                // Schema gate BEFORE any search: skip streams without the
                // fingerprint column. DB-backed lookup, deliberately not the
                // cache-only variant. Fetched ONCE per (stream, tick) — the
                // schema-gated rows columns are derived from the same fetch
                // and passed down to every catch-up window.
                let Ok(schema) = infra::schema::get(&org_id, &stream_name, StreamType::Traces)
                    .await
                else {
                    return;
                };
                // Fingerprint alone is NOT enough: an `o2_db_*`-only schema
                // (merge's CREATE branch, see `REQUIRED_SPAN_FIELDS`) has the
                // fingerprint column and none of the span columns the rollup
                // SQL spells, so every window would fail at plan time while
                // holding this stream's offset back forever.
                if !super::stream_supports_db_monitoring(&schema) {
                    return;
                }
                // Row-count columns are opportunistic (rare in the wild).
                let has_rows_col = schema.field_with_name("db_response_returned_rows").is_ok();

                // Per-stream isolation: a failing stream logs, keeps its
                // offset, and never blocks the others.
                if let Err(e) =
                    process_stream(&org_id, &stream_name, now, window_micros, has_rows_col).await
                {
                    match e.downcast_ref::<WindowSearchError>() {
                        Some(failed) => {
                            let backoff = next_backoff(
                                prev,
                                failed.window_end,
                                now,
                                window_micros,
                                writable_span,
                            );
                            log::error!(
                                "[DbMonitoring] stream {org_id}/{stream_name} failed (offset NOT advanced; {} in a row, next attempt in {}s): {e}",
                                backoff.misses,
                                (backoff.next_at - now) / 1_000_000
                            );
                            RETRY_BACKOFF.insert(key, backoff);
                        }
                        None => log::error!(
                            "[DbMonitoring] stream {org_id}/{stream_name} failed (offset NOT advanced, retried next tick): {e}"
                        ),
                    }
                }
            },
        )
        .await;

    Ok(())
}

/// Never waits past a window's last writable tick, or the 5 h skip drops the windows behind it.
fn next_backoff(
    prev: Option<Backoff>,
    window_end: i64,
    now: i64,
    window_micros: i64,
    writable_span: i64,
) -> Backoff {
    let misses = match prev {
        Some(b) if b.window_end == window_end => b.misses.saturating_add(1),
        _ => 1,
    };
    let wait = (window_micros << (misses - 1).min(16)).min(MAX_DELTA_INTERVALS * window_micros);
    Backoff {
        window_end,
        misses,
        next_at: (now + wait).min(window_end + writable_span).max(now),
    }
}

/// What the meta store must still hold for this node's offset advance to be
/// legitimate — the `expected` half of the compare-and-swap.
///
/// The first advance expects what was read this tick, so it also persists a seed or a backlog jump.
fn expected_stored_offset(start_time: i64, stored_before: i64, processed: usize) -> i64 {
    if processed == 0 {
        stored_before
    } else {
        start_time
    }
}

/// Process one stream's pending windows against its own offset.
///
/// First run (offset 0) starts one grid window behind the settle horizon. On each successful
/// window the offset advances and persists; on failure it does NOT advance —
/// the same window is retried on a later tick. At most [`MAX_CATCHUP_WINDOWS`]
/// windows are scanned per tick.
///
/// Both the lock claim and every advance are COMPARE-AND-SWAP against the value
/// this node read. The records are appended to a stream whose reads SUM the
/// constituent rows of a window, so a window written twice is double-counted
/// permanently — and an unguarded read-then-write is exactly how two nodes come
/// to process the same window.
async fn process_stream(
    org_id: &str,
    stream_name: &str,
    now: i64,
    window_micros: i64,
    has_rows_col: bool,
) -> Result<(), anyhow::Error> {
    // A meta-DB read failure is NOT a fresh stream: treating it as (0, "")
    // would restart one window back AND steal the coordination lock from
    // whichever node holds it. Skip this tick — offset and lock untouched.
    let (mut offset, node) = match crate::db::db_monitoring::get_offset(org_id, stream_name).await {
        Ok(v) => v,
        Err(e) => {
            log::warn!(
                "[DbMonitoring] {org_id}/{stream_name} offset read failed; skipping this tick (offset and lock untouched): {e}"
            );
            return Ok(());
        }
    };
    // Another live node holds this stream's lock — skip.
    if !node.is_empty() && LOCAL_NODE.uuid.ne(&node) && get_node_by_uuid(&node).await.is_some() {
        return Ok(());
    }
    // Claim the lock before processing — CONDITIONALLY on the value this node
    // just read. The check above and this write are two round trips, and a
    // second node running the same two against a dead holder's lock would have
    // both claim it and both roll up the same windows into an append-only
    // stream that SUMS them. Losing the race means another node owns the
    // stream now; its windows are not this node's to write.
    if node.is_empty() || LOCAL_NODE.uuid.ne(&node) {
        let won = crate::db::db_monitoring::compare_and_set_offset(
            org_id,
            stream_name,
            (offset, node.as_str()),
            offset,
            Some(&LOCAL_NODE.uuid),
        )
        .await?;
        if !won {
            log::debug!(
                "[DbMonitoring] {org_id}/{stream_name} lock claim lost to another node; skipping this tick"
            );
            return Ok(());
        }
    }

    // Late spans land after their window's end, so roll up only what has settled.
    let cfg = get_config();
    let cache_delay_micros = cfg.limit.cache_delay_secs * 1_000_000;
    let horizon = now - cache_delay_micros;
    let stored_before = offset;
    if offset == 0 {
        offset = seed_offset(horizon, window_micros);
    } else {
        let oldest_kept = keep_from(now, horizon, cfg.limit.ingest_allowed_upto_micro);
        match backlog_jump(offset, window_micros, oldest_kept, horizon) {
            Backlog::Walk => {}
            Backlog::WalkStale => log::warn!(
                "[DbMonitoring] {org_id}/{stream_name} is {}s behind but ZO_INGEST_ALLOWED_UPTO leaves no settled window to skip to; windows older than it roll up to nothing",
                (now - offset) / 1_000_000
            ),
            Backlog::Jump(target) => {
                log::warn!(
                    "[DbMonitoring] {org_id}/{stream_name} is too far behind to ingest; skipping [{offset},{target}), which will read as zero traffic"
                );
                offset = target;
            }
        }
    }

    for (processed, (start_time, end_time)) in rollup_windows(offset, horizon, window_micros)
        .into_iter()
        .enumerate()
    {
        let expected = expected_stored_offset(start_time, stored_before, processed);
        // Ingest then advance: a partial failure re-sends landed rows; a duplicate beats a loss.
        process_window(org_id, stream_name, start_time, end_time, has_rows_col).await?;
        // Advance ONLY IF the offset is still the one this node processed from
        // and this node still holds the lock. The window's records are already
        // in the stream; if another node has taken over in the meantime, it is
        // processing from its own offset and a blind write here would drag it
        // backwards — re-running windows it has already written, each re-run
        // appending a second copy that every later read sums.
        let won = crate::db::db_monitoring::compare_and_set_offset(
            org_id,
            stream_name,
            (expected, LOCAL_NODE.uuid.as_str()),
            end_time,
            Some(&LOCAL_NODE.uuid),
        )
        .await?;
        if !won {
            log::warn!(
                "[DbMonitoring] {org_id}/{stream_name} lost its offset while processing window [{start_time},{end_time}); stopping (another node owns this stream)"
            );
            return Ok(());
        }
    }
    Ok(())
}

/// Run the three window queries for one (stream, window), fold client-side,
/// and write the `_o2_db_stats` records.
async fn process_window(
    org_id: &str,
    stream_name: &str,
    start_time: i64,
    end_time: i64,
    has_rows_col: bool,
) -> Result<(), anyhow::Error> {
    let search_failed = |error| WindowSearchError {
        window_end: end_time,
        error,
    };
    // (1) stage-1 rank query: top-N fingerprints per (system, instance).
    // `end_time` IS this window's grid boundary (the job walks the grid), and
    // `to_record` re-stamps the same value — passing it keeps the row
    // self-consistent between the two.
    let rank_sql = build_rank_sql(stream_name, ROLLUP_TOP_N, has_rows_col, end_time);
    let stage1_rows = run_rollup_search(org_id, rank_sql, start_time, end_time)
        .await
        .map_err(search_failed)?;
    if stage1_rows.is_empty() {
        // Idle window — nothing to roll up, nothing to write.
        return Ok(());
    }

    // (2) db_totals + class totals (one UNION ALL query) and (3) error_class:
    // independent of each other — only the empty-window early exit above
    // depends on stage 1 — so they run concurrently.
    let totals_sql = build_totals_sql(stream_name, has_rows_col, end_time);
    let error_sql = build_error_class_sql(stream_name);
    let (totals_rows, error_rows) = tokio::join!(
        run_rollup_search(org_id, totals_sql, start_time, end_time),
        run_rollup_search(org_id, error_sql, start_time, end_time)
    );
    let (totals_rows, error_rows) = (
        totals_rows.map_err(search_failed)?,
        error_rows.map_err(search_failed)?,
    );

    // A query answering exactly the request size was truncated by the cap.
    let truncated = stage1_rows.len() == SEARCH_SIZE
        || totals_rows.len() == SEARCH_SIZE
        || error_rows.len() == SEARCH_SIZE;
    if truncated {
        log::warn!(
            "[DbMonitoring] {org_id}/{stream_name} window [{start_time},{end_time}) hit the {SEARCH_SIZE}-row request cap; records flagged truncated=true"
        );
    }

    let winning = winning_fingerprints(&stage1_rows);
    let error_rows = fold_error_class(error_rows, &winning);
    let other_rows = derive_other_rows(&stage1_rows, &totals_rows);

    let records = build_records(
        stage1_rows,
        other_rows,
        totals_rows,
        error_rows,
        start_time,
        end_time,
        org_id,
        stream_name,
        truncated,
    );
    write_db_stats(org_id, stream_name, records).await
}

/// The one `config::meta::search::Request` shape every DBM search issues. The
/// rollup job and the read API's `run_stats_search`/`run_events_search` all
/// build through here so the 30-field literal cannot drift between them; `size`
/// and `timeout` are the only knobs that legitimately differ.
pub fn dbm_search_request(
    sql: String,
    start_time: i64,
    end_time: i64,
    size: i64,
    timeout: i64,
    use_cache: bool,
) -> config::meta::search::Request {
    config::meta::search::Request {
        query: config::meta::search::Query {
            sql,
            size,
            start_time,
            end_time,
            ..Default::default()
        },
        encoding: config::meta::search::RequestEncoding::Empty,
        regions: vec![],
        clusters: vec![],
        timeout,
        search_type: None,
        search_event_context: None,
        use_cache,
        use_index: true,
        clear_cache: false,
        local_mode: Some(false),
        agent_options: None,
        raw_streams: None,
    }
}

/// Runs one DBM read-API query on this querier; the live tail runs the rollup's bounded
/// two-stage SQL over the un-rolled-up span tail (design D4).
pub async fn run_dbm_search(
    org_id: &str,
    user_id: Option<&str>,
    sql: String,
    start_time: i64,
    end_time: i64,
    use_cache: bool,
) -> Result<Vec<Value>, anyhow::Error> {
    // `user_id` does NOT authorize the read — the search layer performs no
    // permission check; that is the handler's job. It carries the role-derived
    // query-range limit and the attribution every search task, cancellation and
    // audit record is keyed on. `None` is for the two callers with no user to
    // name: the uncached live tail, and the shared/cached delta, whose one
    // computation answers every viewer of that window.

    let req = dbm_search_request(
        sql,
        start_time,
        end_time,
        SEARCH_SIZE as i64,
        300,
        use_cache,
    );

    let trace_id = config::ider::generate();
    let resp = if use_cache {
        search_service::streaming::collect::search(
            SearchInput::new(&trace_id, org_id, StreamType::Traces, req)
                .with_user_id(user_id)
                .with_range_limit(RangeLimit::Skip),
        )
        .await?
    } else {
        crate::search::search(
            &trace_id,
            org_id,
            StreamType::Traces,
            user_id.map(str::to_string),
            &req,
        )
        .await?
    };
    // A PARTIAL response is not an empty one — see `hits_or_partial_error`.
    super::hits_or_partial_error(resp, "db_monitoring rollup")
}

/// The rollup writer's search: it runs on a scheduler node, so a Background querier leads it.
async fn run_rollup_search(
    org_id: &str,
    sql: String,
    start_time: i64,
    end_time: i64,
) -> Result<Vec<Value>, anyhow::Error> {
    let req = dbm_search_request(sql, start_time, end_time, SEARCH_SIZE as i64, 300, false);
    let trace_id = config::ider::generate();
    let resp = search_service::grpc_search::grpc_search(
        &trace_id,
        org_id,
        StreamType::Traces,
        None,
        &req,
        Some(RoleGroup::Background),
    )
    .await?;

    // A torn read here would persist an under-counted aggregate that every later read trusts.
    super::hits_or_partial_error(resp, "db_monitoring rollup")
}

/// Written as `StreamType::ServiceGraph`, which passes the `_o2_` guard only as a `SystemJob` user.
async fn write_db_stats(
    org_id: &str,
    trace_stream_name: &str,
    records: Vec<Value>,
) -> Result<(), anyhow::Error> {
    use proto::cluster_rpc;
    write_chunked(
        org_id,
        trace_stream_name,
        records,
        max_request_bytes(),
        |data| {
            let req = cluster_rpc::IngestionRequest {
                org_id: org_id.to_string(),
                stream_type: StreamType::ServiceGraph.as_str().to_string(),
                stream_name: O2_DB_STATS_STREAM.to_string(),
                data: Some(cluster_rpc::IngestionData { data }),
                ingestion_type: Some(cluster_rpc::IngestionType::Json as i32),
                metadata: None,
            };
            async move {
                crate::ingestion::ingestion_service::ingest(req)
                    .await
                    .map_err(|e| anyhow::anyhow!("{e}"))
            }
        },
    )
    .await
}

async fn write_chunked<F, Fut>(
    org_id: &str,
    trace_stream_name: &str,
    records: Vec<Value>,
    max_bytes: usize,
    send: F,
) -> Result<(), anyhow::Error>
where
    F: FnMut(Vec<u8>) -> Fut,
    Fut: std::future::Future<Output = Result<proto::cluster_rpc::IngestionResponse, anyhow::Error>>,
{
    if records.is_empty() {
        return Ok(());
    }
    let record_count = records.len();
    send_chunks(
        org_id,
        trace_stream_name,
        chunk(&records, max_bytes),
        send,
    )
    .await
    .inspect_err(|e| {
        log::error!(
            "[DbMonitoring] Failed to write {record_count} records for {org_id}/{trace_stream_name}: {e}"
        );
    })?;

    log::info!(
        "[DbMonitoring] Wrote {record_count} _o2_db_stats records for {org_id}/{trace_stream_name}"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{Array, ArrayRef, Int64Array, StringArray, StringViewArray},
        record_batch::RecordBatch,
    };
    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{datasource::MemTable, prelude::SessionContext};
    use serde_json::json;

    use super::*;

    // ── Delta window bound ──────────────────────────────────────────────────

    /// The healthy case: the rollup is current, so the delta starts at the
    /// offset and the bound never binds.
    #[test]
    fn delta_start_follows_the_offset_when_the_rollup_is_healthy() {
        let w = rollup_interval_secs() as i64 * 1_000_000;
        let q_end = 100 * w;
        let q_start = q_end - 10 * w;
        // Offset within one interval of the request end — the normal state.
        let offset = q_end - w / 2;
        assert_eq!(delta_start(offset, q_start, q_end, 4 * w), offset);
    }

    /// Pins that a rollup stalled for days does not make the delta read days of
    /// raw spans: it reads at most the catch-up budget, and the uncovered span
    /// becomes staleness the response reports.
    #[test]
    fn delta_start_refuses_to_read_past_the_catch_up_budget() {
        let w = rollup_interval_secs() as i64 * 1_000_000;
        let q_end = 1_000 * w;
        let q_start = 0;
        let stalled_offset = q_end - 500 * w; // ~5 days behind at 900 s
        let budget = delta_budget(w, 300 * 1_000_000);
        let start = delta_start(stalled_offset, q_start, q_end, budget);
        assert_eq!(start, q_end - MAX_DELTA_INTERVALS * w - 300 * 1_000_000);
        assert!(
            start > stalled_offset,
            "a bound that does not bind is not a bound; the gap \
             (offset, start) is the staleness the response must report"
        );
        assert!((q_end - start) <= budget);
    }

    /// The caller's own window still wins when it is NARROWER than the budget:
    /// a request for the last 5 minutes never reads an hour.
    #[test]
    fn delta_start_never_reads_before_the_request() {
        let w = rollup_interval_secs() as i64 * 1_000_000;
        let q_end = 100 * w;
        let q_start = q_end - w / 10; // a narrow, recent window
        // Offset far behind AND budget wider than the request: q_start wins.
        assert_eq!(delta_start(q_end - 900 * w, q_start, q_end, 4 * w), q_start);
    }

    /// A window already fully rolled up leaves nothing to do, and the window
    /// can never invert.
    #[test]
    fn delta_start_never_inverts_the_window() {
        let w = rollup_interval_secs() as i64 * 1_000_000;
        let q_end = 100 * w;
        let q_start = q_end - 10 * w;
        // Rollup is AHEAD of the requested end — historical, fully covered.
        assert_eq!(delta_start(q_end + 50 * w, q_start, q_end, 4 * w), q_end);
        // Degenerate bounds must not panic or wrap.
        assert!(delta_start(i64::MIN, i64::MIN, q_end, i64::MAX) <= q_end);
        assert!(delta_start(0, 0, 0, 4 * w) == 0);
    }

    // ── Grid alignment (delta caching) ──────────────────────────────────────

    /// The delta and the rollup must stamp the SAME lattice. If they drift, a
    /// cached delta row and the rollup row for the same window stop being the
    /// same window and the merge (`merge_rows` sums additive metrics) counts
    /// both — the double-counting shape `stats_read_range` documents.
    #[test]
    fn floor_to_grid_lands_on_window_boundaries() {
        let w = rollup_interval_secs() as i64 * 1_000_000;
        assert!(w > 0);
        // Any instant inside a window floors to that window's start.
        for probe in [0_i64, 1, w - 1, w, w + 1, 5 * w + 7] {
            let f = floor_to_grid(probe);
            assert_eq!(f % w, 0, "{probe} floored to {f}, not on the grid");
            assert!(
                f <= probe && probe - f < w,
                "{probe} floored outside its own window"
            );
        }
    }

    /// Idempotence is what lets two requests in the same window share a cache
    /// entry: stamping raw `now` would give every execution its own boundary
    /// and the cache could never match two entries.
    #[test]
    fn floor_to_grid_is_idempotent_within_one_window() {
        let w = rollup_interval_secs() as i64 * 1_000_000;
        let base = 1_700_000_000_000_000_i64;
        let a = floor_to_grid(base);
        assert_eq!(a, floor_to_grid(a));
        // Two instants in the SAME window agree; the next window does not.
        assert_eq!(floor_to_grid(a + 1), floor_to_grid(a + w - 1));
        assert_ne!(floor_to_grid(a), floor_to_grid(a + w));
    }

    /// Negative/zero inputs must not panic or wrap: `rem_euclid` keeps the
    /// floor below the input on both sides of the epoch.
    #[test]
    fn floor_to_grid_handles_non_positive_inputs() {
        let w = rollup_interval_secs() as i64 * 1_000_000;
        assert_eq!(floor_to_grid(0), 0);
        let f = floor_to_grid(-1);
        assert!(f <= -1 && f % w == 0, "negative input floored to {f}");
    }

    /// The writer stamps `end_time` and `to_record` re-stamps the same value, so
    /// the row is self-consistent. Asserted on the builder, where an edit could
    /// silently diverge.
    #[test]
    fn rank_sql_stamp_is_the_window_end_the_writer_passes() {
        let end = 1_700_000_900_000_000_i64;
        let sql = build_rank_sql("s", 10, false, end);
        assert!(sql.contains(&format!("{end} AS _timestamp")));
    }

    // ── SQL builders: exact strings ─────────────────────────────────────────

    #[test]
    fn test_rank_sql_exact_with_rows_columns() {
        let sql = build_rank_sql("otel_demo", 200, true, 1_700_000_900_000_000);
        let expected = r#"SELECT * FROM (
  SELECT *, DENSE_RANK() OVER (PARTITION BY db_system, db_instance ORDER BY fp_total DESC) AS rnk FROM (
    SELECT *, SUM(total_time_ns) OVER (PARTITION BY db_system, db_instance, fingerprint) AS fp_total FROM (
SELECT
    1700000900000000 AS _timestamp,
    o2_db_fingerprint AS fingerprint,
    max(o2_db_query_norm) AS query_norm,
    o2_db_system AS db_system,
    o2_db_namespace AS db_namespace,
    o2_db_instance AS db_instance,
    o2_db_env AS env,
    service_name,
    max(o2_db_operation) AS operation,
    max(o2_db_stmt_class) AS stmt_class,
    SUM(COALESCE(o2_db_batch_multiplier, 1)) AS statements,
    COUNT(*) AS calls,
    COUNT(*) FILTER (WHERE span_status = 'ERROR') AS errors,
    SUM(end_time - start_time) AS total_time_ns,
    CAST(approx_median(end_time - start_time) AS BIGINT) AS p50_ns,
    CAST(approx_percentile_cont(end_time - start_time, 0.95) AS BIGINT) AS p95_ns,
    CAST(approx_percentile_cont(end_time - start_time, 0.99) AS BIGINT) AS p99_ns,
    MAX(end_time - start_time) AS max_ns,
    COUNT(DISTINCT trace_id) AS traces,
    SUM(COALESCE(TRY_CAST(db_response_returned_rows AS BIGINT), 0)) AS rows_returned,
    COUNT(TRY_CAST(db_response_returned_rows AS BIGINT)) AS rows_emitting_calls
FROM "otel_demo"
WHERE o2_db_fingerprint IS NOT NULL
GROUP BY o2_db_fingerprint, o2_db_system, o2_db_namespace, o2_db_instance, o2_db_env, service_name
    ) AS agg
  ) AS fp_totaled
) AS ranked WHERE rnk <= 200"#;
        assert_eq!(sql, expected);
    }

    // The row columns must not sum the raw column: OTLP stores every attribute
    // value as a string, so the column is usually Utf8, where a bare SUM fails at
    // plan time and pins the stream's offset forever (#14744). Both builders
    // share the metric block, so check each.
    #[test]
    fn test_rows_columns_cast_rather_than_sum_the_raw_column() {
        for sql in [
            build_rank_sql("s", 50, true, 0),
            build_totals_sql("s", true, 0),
        ] {
            assert!(
                sql.contains(
                    "SUM(COALESCE(TRY_CAST(db_response_returned_rows AS BIGINT), 0)) AS rows_returned"
                ),
                "{sql}"
            );
            assert!(
                sql.contains(
                    "COUNT(TRY_CAST(db_response_returned_rows AS BIGINT)) AS rows_emitting_calls"
                ),
                "{sql}"
            );
            assert!(
                !sql.contains("THEN db_response_returned_rows ELSE"),
                "the raw column must not be summed: {sql}"
            );
        }
    }

    /// Runs the real totals SQL through DataFusion over a row-count column of
    /// each type it meets. A numeric column must measure exactly as before; a
    /// string column (what OTLP produces) must measure the same, where the raw
    /// SUM refused to plan (#14744). Non-numeric strings and nulls count toward
    /// neither row column.
    #[tokio::test]
    async fn test_totals_sql_measures_numeric_and_string_row_columns_alike() {
        use std::sync::Arc;

        async fn measure(rows: ArrayRef) -> (i64, i64) {
            let n = rows.len();
            let text = |v: &str| Arc::new(StringArray::from(vec![v; n])) as ArrayRef;
            let int = |v: i64| Arc::new(Int64Array::from(vec![v; n])) as ArrayRef;
            let schema = Arc::new(Schema::new(vec![
                Field::new("o2_db_fingerprint", DataType::Utf8, true),
                Field::new("o2_db_system", DataType::Utf8, true),
                Field::new("o2_db_instance", DataType::Utf8, true),
                Field::new("o2_db_namespace", DataType::Utf8, true),
                Field::new("o2_db_stmt_class", DataType::Utf8, true),
                Field::new("o2_db_batch_multiplier", DataType::Int64, true),
                Field::new("span_status", DataType::Utf8, true),
                Field::new("start_time", DataType::Int64, true),
                Field::new("end_time", DataType::Int64, true),
                Field::new("trace_id", DataType::Utf8, true),
                Field::new("db_response_returned_rows", rows.data_type().clone(), true),
            ]));
            let trace_ids: ArrayRef = Arc::new(StringArray::from(
                (0..n).map(|i| format!("t{i}")).collect::<Vec<_>>(),
            ));
            let batch = RecordBatch::try_new(
                schema.clone(),
                vec![
                    text("fp"),
                    text("postgresql"),
                    text("db1"),
                    text("app"),
                    text("query"),
                    Arc::new(Int64Array::from(vec![None::<i64>; n])),
                    text("OK"),
                    int(0),
                    int(5),
                    trace_ids,
                    rows,
                ],
            )
            .unwrap();
            let ctx = SessionContext::new();
            let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
            ctx.register_table("s", Arc::new(table)).unwrap();
            let batches = ctx
                .sql(&build_totals_sql("s", true, 0))
                .await
                .expect("the totals SQL must plan")
                .collect()
                .await
                .unwrap();
            // Both UNION arms group the same rows, so any row carries the totals.
            let out = batches
                .iter()
                .find(|b| b.num_rows() > 0)
                .expect("a row per grain");
            let value = |name: &str| {
                out.column_by_name(name)
                    .unwrap()
                    .as_any()
                    .downcast_ref::<Int64Array>()
                    .unwrap()
                    .value(0)
            };
            (value("rows_returned"), value("rows_emitting_calls"))
        }

        let numeric: ArrayRef = Arc::new(Int64Array::from(vec![18, 18, 18]));
        assert_eq!(measure(numeric).await, (54, 3), "numeric column");

        let string: ArrayRef = Arc::new(StringViewArray::from(vec!["18", "18", "18"]));
        assert_eq!(measure(string).await, (54, 3), "string column");

        let mixed: ArrayRef = Arc::new(StringViewArray::from(vec![Some("18"), Some("abc"), None]));
        assert_eq!(
            measure(mixed).await,
            (18, 1),
            "non-numeric and null values count toward neither column"
        );
    }

    // Rows columns are schema-gated: streams without db_response_returned_rows
    // must never reference it (a missing column is a hard error, not NULL).
    #[test]
    fn test_rank_sql_omits_rows_columns_when_absent() {
        let sql = build_rank_sql("s", 50, false, 0);
        assert!(!sql.contains("db_response_returned_rows"));
        assert!(!sql.contains("rows_returned"));
        assert!(sql.contains("COUNT(DISTINCT trace_id) AS traces\nFROM \"s\""));
        assert!(sql.ends_with(") AS ranked WHERE rnk <= 50"));
    }

    // Property assertions rather than an exact golden — only the load-bearing
    // structure matters here: two grains via one UNION ALL, each with the NULL
    // marker for the OTHER grain's discriminator, the shared metric block, and
    // the fingerprint filter. (No time bound to assert: the window is the
    // request payload's.)
    #[test]
    fn test_totals_sql_shape() {
        let sql = build_totals_sql("s", false, 1_700_000_900_000_000);
        assert_eq!(sql.matches("UNION ALL").count(), 1);
        let (ns_arm, class_arm) = sql.split_once("UNION ALL").unwrap();
        // BOTH arms must carry the grid stamp: a UNION arm without it would
        // emit NULL `_timestamp` rows the result cache cannot place, and the
        // cache would silently decline the whole query.
        assert!(ns_arm.contains("1700000900000000 AS _timestamp"));
        assert!(class_arm.contains("1700000900000000 AS _timestamp"));
        // Namespace grain: stmt_class = NULL marker.
        assert!(ns_arm.contains("o2_db_namespace AS db_namespace"));
        assert!(ns_arm.contains("CAST(NULL AS STRING) AS stmt_class"));
        assert!(ns_arm.contains("GROUP BY o2_db_system, o2_db_instance, o2_db_namespace"));
        // Class grain: db_namespace = NULL marker.
        assert!(class_arm.contains("o2_db_stmt_class AS stmt_class"));
        assert!(class_arm.contains("CAST(NULL AS STRING) AS db_namespace"));
        assert!(class_arm.contains("GROUP BY o2_db_system, o2_db_instance, o2_db_stmt_class"));
        for arm in [ns_arm, class_arm] {
            assert!(arm.contains(r#"FROM "s""#));
            // Leading WHERE term: the time bound is the payload's.
            assert!(arm.contains("WHERE o2_db_fingerprint IS NOT NULL"));
            for agg in [
                "AS statements",
                "AS calls",
                "AS errors",
                "AS total_time_ns",
                "AS p50_ns",
                "AS p95_ns",
                "AS p99_ns",
                "AS max_ns",
                "AS traces",
            ] {
                assert!(arm.contains(agg), "missing aggregate {agg}");
            }
        }
        // Rows columns are schema-gated off in this call.
        assert!(!sql.contains("rows_returned"));
    }

    // Property assertions (see test_totals_sql_shape rationale): error spans
    // only, per (fingerprint, system, instance, env, code), with the
    // 'unknown' status-code coalesce in both SELECT and GROUP BY.
    #[test]
    fn test_error_class_sql_shape() {
        let sql = build_error_class_sql("s");
        assert!(sql.contains(r#"FROM "s""#));
        // Leading WHERE term: the time bound is the payload's.
        assert!(sql.contains("WHERE o2_db_fingerprint IS NOT NULL"));
        assert!(sql.contains("AND span_status = 'ERROR'"));
        assert!(sql.contains("COALESCE(o2_db_status_code, 'unknown') AS status_code"));
        assert!(sql.contains("COUNT(*) AS errors"));
        assert!(sql.contains(
            "GROUP BY o2_db_fingerprint, o2_db_system, o2_db_instance, o2_db_env, COALESCE(o2_db_status_code, 'unknown')"
        ));
    }

    // ── Winning-set extraction ──────────────────────────────────────────────

    // Rank is per (system, instance): the same fingerprint can win on one
    // instance and lose on another, so membership must be keyed by the triple.
    #[test]
    fn test_winning_fingerprints_keyed_per_instance() {
        let rows = vec![
            json!({"db_system": "postgresql", "db_instance": "db1", "fingerprint": "abc"}),
            // second constituent row of the same fingerprint — no duplicate entry
            json!({"db_system": "postgresql", "db_instance": "db1", "fingerprint": "abc"}),
            json!({"db_system": "redis", "db_instance": "c1", "fingerprint": "get"}),
        ];
        let winning = winning_fingerprints(&rows);
        assert_eq!(winning.len(), 2);
        assert!(winning.contains(&("postgresql", "db1", "abc")));
        // Same fingerprint, other instance: NOT winning.
        assert!(!winning.contains(&("postgresql", "db2", "abc")));
    }

    // ── error_class fold ────────────────────────────────────────────────────

    #[test]
    fn test_fold_error_class_keeps_winners_folds_rest() {
        let winning: HashSet<(&str, &str, &str)> = [("postgresql", "db1", "abc")].into();
        let rows = vec![
            // winner: kept verbatim (env preserved)
            json!({"fingerprint": "abc", "db_system": "postgresql", "db_instance": "db1",
                   "env": "prod", "status_code": "23505", "errors": 3}),
            // two losers with the SAME (system, instance, code) but different
            // env/fingerprint: folded into ONE row, errors summed, env dropped
            json!({"fingerprint": "zzz", "db_system": "postgresql", "db_instance": "db1",
                   "env": "prod", "status_code": "40001", "errors": 2}),
            json!({"fingerprint": "yyy", "db_system": "postgresql", "db_instance": "db1",
                   "env": "stage", "status_code": "40001", "errors": 5}),
            // the winning fingerprint on a DIFFERENT instance is a loser there
            json!({"fingerprint": "abc", "db_system": "postgresql", "db_instance": "db2",
                   "env": "prod", "status_code": "57014", "errors": 1}),
        ];
        let out = fold_error_class(rows, &winning);
        assert_eq!(out.len(), 3);
        // Winner row intact.
        assert_eq!(out[0]["fingerprint"], "abc");
        assert_eq!(out[0]["env"], "prod");
        assert_eq!(out[0]["errors"], 3);
        // Folded rows: fingerprint=_other, per (system, instance, code), no env.
        let folded: Vec<&Value> = out
            .iter()
            .filter(|r| r["fingerprint"] == "_other")
            .collect();
        assert_eq!(folded.len(), 2);
        let f40001 = folded.iter().find(|r| r["status_code"] == "40001").unwrap();
        assert_eq!(f40001["errors"], 7);
        assert_eq!(f40001["db_instance"], "db1");
        assert!(f40001.get("env").is_none());
        let f57014 = folded.iter().find(|r| r["status_code"] == "57014").unwrap();
        assert_eq!(f57014["errors"], 1);
        assert_eq!(f57014["db_instance"], "db2");
    }

    // ── "_other" arithmetic ─────────────────────────────────────────────────

    fn stage1_fixture() -> Vec<Value> {
        vec![
            // fingerprint abc, two constituent rows (per service), class query
            json!({"fingerprint": "abc", "db_system": "postgresql", "db_instance": "db1",
                   "stmt_class": "query", "calls": 6, "errors": 1, "total_time_ns": 60,
                   "statements": 7, "traces": 3}),
            json!({"fingerprint": "abc", "db_system": "postgresql", "db_instance": "db1",
                   "stmt_class": "query", "calls": 4, "errors": 0, "total_time_ns": 40,
                   "statements": 5, "traces": 2}),
            // fingerprint def, class update
            json!({"fingerprint": "def", "db_system": "postgresql", "db_instance": "db1",
                   "stmt_class": "update", "calls": 5, "errors": 0, "total_time_ns": 50,
                   "statements": 5, "traces": 2}),
        ]
    }

    fn totals_fixture() -> Vec<Value> {
        vec![
            // namespace-grain instance totals: two namespaces on (postgresql, db1)
            json!({"db_system": "postgresql", "db_instance": "db1", "db_namespace": "ns1",
                   "stmt_class": null, "calls": 20, "errors": 3, "total_time_ns": 200,
                   "statements": 25, "traces": 9}),
            json!({"db_system": "postgresql", "db_instance": "db1", "db_namespace": "ns2",
                   "stmt_class": null, "calls": 5, "errors": 0, "total_time_ns": 30,
                   "statements": 5, "traces": 2}),
            // class totals for the default FR-2 'query' view
            json!({"db_system": "postgresql", "db_instance": "db1", "db_namespace": null,
                   "stmt_class": "query", "calls": 18, "errors": 2, "total_time_ns": 180,
                   "statements": 20, "traces": 8}),
            // a non-query class total: never produces an _other row
            json!({"db_system": "postgresql", "db_instance": "db1", "db_namespace": null,
                   "stmt_class": "update", "calls": 7, "errors": 1, "total_time_ns": 50,
                   "statements": 10, "traces": 3}),
        ]
    }

    #[test]
    fn test_derive_other_instance_grain() {
        let out = derive_other_rows(&stage1_fixture(), &totals_fixture());
        // one instance-grain row + one query-class row
        assert_eq!(out.len(), 2);
        let inst = out
            .iter()
            .find(|r| r.get("stmt_class").is_none())
            .expect("instance-grain _other row");
        assert_eq!(inst["fingerprint"], "_other");
        assert_eq!(inst["db_system"], "postgresql");
        assert_eq!(inst["db_instance"], "db1");
        // totals (25 calls, 230ns, 30 stmts, 3 errors, 11 traces)
        // minus top-N (15 calls, 150ns, 17 stmts, 1 error, 7 traces)
        assert_eq!(inst["calls"], 10);
        assert_eq!(inst["total_time_ns"], 80);
        assert_eq!(inst["statements"], 13);
        assert_eq!(inst["errors"], 2);
        assert_eq!(inst["traces"], 4); // upper bound, not exact (§5.1 merge rule)
        // no latency distribution on _other
        assert!(inst.get("p95_ns").is_none());
        assert!(inst.get("max_ns").is_none());
    }

    #[test]
    fn test_derive_other_query_class_grain() {
        let out = derive_other_rows(&stage1_fixture(), &totals_fixture());
        let class = out
            .iter()
            .find(|r| r.get("stmt_class").is_some())
            .expect("query-class _other row");
        assert_eq!(class["stmt_class"], "query");
        assert_eq!(class["fingerprint"], "_other");
        // query-class totals (18, 180, 20, 2, 8) minus query-classed top-N
        // rows only (10, 100, 12, 1, 5) — the 'update' fingerprint is excluded
        assert_eq!(class["calls"], 8);
        assert_eq!(class["total_time_ns"], 80);
        assert_eq!(class["statements"], 8);
        assert_eq!(class["errors"], 1);
        assert_eq!(class["traces"], 3);
    }

    // Zero remainder (top-N covers everything) emits NO _other row; a negative
    // difference (approx skew) clamps to 0 and is likewise not emitted.
    #[test]
    fn test_derive_other_zero_and_negative_remainders_skipped() {
        let stage1 = vec![json!({"fingerprint": "abc", "db_system": "mysql",
            "db_instance": "m1", "stmt_class": "query", "calls": 10, "errors": 0,
            "total_time_ns": 100, "statements": 10, "traces": 4})];
        // exact totals == top-N sums → no remainder
        let totals = vec![json!({"db_system": "mysql", "db_instance": "m1",
            "db_namespace": "ns", "stmt_class": null, "calls": 10, "errors": 0,
            "total_time_ns": 100, "statements": 10, "traces": 4})];
        assert!(derive_other_rows(&stage1, &totals).is_empty());

        // totals BELOW top-N sums (pathological) → clamped, still nothing
        let totals_low = vec![json!({"db_system": "mysql", "db_instance": "m1",
            "db_namespace": "ns", "stmt_class": null, "calls": 8, "errors": 0,
            "total_time_ns": 90, "statements": 8, "traces": 3})];
        assert!(derive_other_rows(&stage1, &totals_low).is_empty());
    }

    // Rows columns are schema-gated: when absent from the inputs they must be
    // absent from _other too (0 would conflate "not emitted" with "0 rows").
    #[test]
    fn test_derive_other_rows_columns_presence_gated() {
        let out = derive_other_rows(&stage1_fixture(), &totals_fixture());
        for row in &out {
            assert!(row.get("rows_returned").is_none());
            assert!(row.get("rows_emitting_calls").is_none());
        }

        // With the columns present in totals, they flow into _other.
        let stage1 = vec![json!({"fingerprint": "abc", "db_system": "mysql",
            "db_instance": "m1", "calls": 1, "errors": 0, "total_time_ns": 10,
            "statements": 1, "traces": 1, "rows_returned": 5, "rows_emitting_calls": 1})];
        let totals = vec![json!({"db_system": "mysql", "db_instance": "m1",
            "db_namespace": "ns", "stmt_class": null, "calls": 3, "errors": 0,
            "total_time_ns": 30, "statements": 3, "traces": 2,
            "rows_returned": 20, "rows_emitting_calls": 3})];
        let out = derive_other_rows(&stage1, &totals);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0]["rows_returned"], 15);
        assert_eq!(out[0]["rows_emitting_calls"], 2);
    }

    // ── Record building ─────────────────────────────────────────────────────

    #[test]
    fn test_build_records_stamps_identity_and_strips_rank_artifacts() {
        let stage1 = vec![json!({"fingerprint": "abc", "db_system": "postgresql",
            "db_instance": "db1", "calls": 10, "rnk": 1, "fp_total": 100})];
        let other = vec![json!({"fingerprint": "_other", "db_system": "postgresql",
            "db_instance": "db1", "calls": 2})];
        let totals = vec![json!({"db_system": "postgresql", "db_instance": "db1",
            "db_namespace": "ns1", "calls": 12})];
        let errors = vec![json!({"fingerprint": "abc", "db_system": "postgresql",
            "db_instance": "db1", "status_code": "23505", "errors": 1})];

        let records = build_records(
            stage1,
            other,
            totals,
            errors,
            1_700_000_000_000_000,
            1_700_000_900_000_000,
            "org1",
            "traces_a",
            false,
        );
        assert_eq!(records.len(), 4);
        for r in &records {
            assert_eq!(r["_timestamp"], 1_700_000_900_000_000_i64); // window END
            assert_eq!(r["org_id"], "org1");
            assert_eq!(r["trace_stream_name"], "traces_a");
            assert_eq!(r["fp_version"], crate::db_monitoring::FP_VERSION);
            assert!(r.get("truncated").is_none()); // only stamped when true
            assert!(r.get("rnk").is_none());
            assert!(r.get("fp_total").is_none());
        }
        // record_type per family; _other rides as query_stats.
        assert_eq!(records[0]["record_type"], "query_stats");
        assert_eq!(records[1]["record_type"], "query_stats");
        assert_eq!(records[1]["fingerprint"], "_other");
        assert_eq!(records[2]["record_type"], "db_totals");
        assert_eq!(records[3]["record_type"], "error_class");
    }

    #[test]
    fn test_build_records_truncated_flag() {
        let records = build_records(
            vec![json!({"fingerprint": "a"})],
            vec![],
            vec![json!({"db_system": "s"})],
            vec![],
            0,
            10,
            "o",
            "s",
            true,
        );
        for r in &records {
            assert_eq!(r["truncated"], true);
        }
    }

    #[test]
    fn test_get_i64_tolerates_number_shapes() {
        let row = json!({"i": 5, "f": 7.9, "s": "8", "n": null});
        assert_eq!(get_i64(&row, "i"), 5);
        assert_eq!(get_i64(&row, "f"), 7);
        assert_eq!(get_i64(&row, "s"), 0); // strings are not silently parsed
        assert_eq!(get_i64(&row, "n"), 0);
        assert_eq!(get_i64(&row, "missing"), 0);
    }

    // ── Offset CAS: the guard against writing a window twice ────────────────

    /// The steady-state expectation: the store must still hold the offset this
    /// window started from. Anything else means another node moved it, and the
    /// advance must not clobber that — a window re-run appends a SECOND copy
    /// of records the read path sums.
    #[test]
    fn test_expected_stored_offset_is_the_window_start() {
        assert_eq!(expected_stored_offset(1_000, 1_000, 0), 1_000);
        // Later iterations: the store holds the previous end_time == this start.
        assert_eq!(expected_stored_offset(2_000, 1_000, 1), 2_000);
        assert_eq!(expected_stored_offset(3_000, 1_000, 2), 3_000);
    }

    /// Pins that the first advance of a FRESH stream expects 0: the seeded
    /// in-memory offset (`seed_offset`) is never written, so expecting the seed
    /// would fail the CAS every tick and the stream would never roll up.
    #[test]
    fn test_expected_stored_offset_first_window_of_a_fresh_stream_is_zero() {
        let seeded_start = 9_999_000;
        assert_eq!(expected_stored_offset(seeded_start, 0, 0), 0);
        // Only the FIRST advance of that fresh stream: once one has landed, the
        // store holds a real offset and the normal rule applies again.
        assert_eq!(
            expected_stored_offset(seeded_start + 1_000, 0, 1),
            seeded_start + 1_000
        );
    }

    // ── Settle horizon, grid windows, backlog, reply handling ───────────────

    const MIN: i64 = 60 * 1_000_000;
    const HOUR: i64 = 60 * MIN;

    /// Without the settle delay a short interval leaves a gap between rollup and tail.
    #[test]
    fn delta_budget_covers_the_settle_delay() {
        let w = MIN;
        let delay = 5 * MIN;
        let budget = delta_budget(w, delay);
        assert_eq!(budget, MAX_DELTA_INTERVALS * w + delay);
        // The job lags `now` by up to 2w + delay; the tail must still start at the offset.
        let q_end = 1_000 * w;
        let last_stamp = q_end - 2 * w - delay;
        assert_eq!(delta_start(last_stamp, 0, q_end, budget), last_stamp);
    }

    /// A window ending past the horizon would miss its late spans.
    #[test]
    fn rollup_windows_never_pass_the_horizon() {
        let w = 15 * MIN;
        let horizon = 1_000 * w + 7 * MIN;
        let windows = rollup_windows(horizon - 10 * w, horizon, w);
        assert!(!windows.is_empty());
        assert!(windows.iter().all(|(_, end)| *end <= horizon));
        // The grid window containing the horizon has not settled yet.
        assert!(rollup_windows(1_000 * w, horizon, w).is_empty());
    }

    /// A gap or overlap between windows would lose or double-count spans.
    #[test]
    fn unaligned_offset_realigns_with_one_short_window() {
        let w = 15 * MIN;
        let offset = 100 * w + 123_456;
        let windows = rollup_windows(offset, 200 * w, w);
        assert_eq!(windows.len(), MAX_CATCHUP_WINDOWS);
        assert_eq!(windows[0], (offset, 101 * w));
        for pair in windows.windows(2) {
            assert_eq!(
                pair[0].1, pair[1].0,
                "windows must tile: no gap, no overlap"
            );
        }
        for (start, end) in &windows[1..] {
            assert_eq!(start % w, 0);
            assert_eq!(end - start, w);
        }
    }

    #[test]
    fn aligned_offset_yields_a_full_window() {
        let w = 15 * MIN;
        let windows = rollup_windows(100 * w, 200 * w, w);
        assert_eq!(windows[0], (100 * w, 101 * w));
    }

    #[test]
    fn fresh_stream_seeds_on_the_grid() {
        let w = 15 * MIN;
        let horizon = 100 * w + 4 * MIN;
        let seed = seed_offset(horizon, w);
        assert_eq!(seed, 99 * w);
        assert_eq!(rollup_windows(seed, horizon, w), vec![(99 * w, 100 * w)]);
    }

    /// After a jump `start_time` was never stored, so the CAS must expect the value read.
    #[test]
    fn test_expected_stored_offset_after_a_jump_is_the_stored_value() {
        let stored = 1_000;
        let jumped_start = 50_000;
        assert_eq!(expected_stored_offset(jumped_start, stored, 0), stored);
        assert_eq!(
            expected_stored_offset(jumped_start + 900, stored, 1),
            jumped_start + 900
        );
    }

    #[test]
    fn keep_from_is_the_ingest_limit_bounded_by_a_day() {
        let now = 1_000 * HOUR;
        let horizon = now - 5 * MIN;
        assert_eq!(keep_from(now, horizon, 5 * HOUR), now - 5 * HOUR);
        assert_eq!(keep_from(now, horizon, 48 * HOUR), horizon - 24 * HOUR);
    }

    #[test]
    fn backlog_jump_never_lands_past_the_horizon() {
        let w = MIN;
        let delay = 2 * HOUR;
        let now = 100_000 * w + 17 * 1_000_000;
        let Backlog::Jump(target) = decide(now - 10 * HOUR, now, w, 1, delay) else {
            panic!("a 10h backlog over a 1h ingest limit must jump");
        };
        assert!(!rollup_windows(target, now - delay, w).is_empty());
        let caught_up = align_down(now - delay, w);
        assert_eq!(decide(caught_up, now, w, 0, delay), Backlog::WalkStale);
    }

    fn decide(offset: i64, now: i64, w: i64, upto_hours: i64, delay: i64) -> Backlog {
        let horizon = now - delay;
        backlog_jump(
            offset,
            w,
            keep_from(now, horizon, upto_hours * HOUR),
            horizon,
        )
    }

    #[test]
    fn caught_up_stream_with_a_tiny_cap_neither_warns_nor_jumps() {
        let w = HOUR;
        let now = 100 * HOUR + 20 * MIN;
        assert_eq!(decide(100 * HOUR, now, w, 1, 5 * MIN), Backlog::Walk);
    }

    #[test]
    fn slow_tick_never_jumps_over_an_ingestible_window() {
        let w = 15 * MIN;
        let offset = 1_000 * w;
        for late in [30 * MIN, 41 * MIN, 50 * MIN] {
            assert_eq!(
                decide(offset, offset + late, w, 1, 5 * MIN),
                Backlog::Walk,
                "{late}µs late: the window ending at {} is still ingestable",
                offset + w
            );
        }
    }

    #[test]
    fn genuine_backlog_jumps_to_the_oldest_ingestable_window() {
        for (w, upto_hours) in [(15 * MIN, 1), (HOUR, 1), (15 * MIN, 5)] {
            let offset = 1_000 * HOUR;
            let now = offset + 3 * upto_hours * HOUR + 7 * MIN;
            let oldest_ok = now - upto_hours * HOUR;
            let Backlog::Jump(target) = decide(offset, now, w, upto_hours, 5 * MIN) else {
                panic!("w={w} upto={upto_hours}h: a backlog of 3x upto must jump");
            };
            assert_eq!(target % w, 0);
            assert!(
                target < oldest_ok,
                "the skipped windows are already too old"
            );
            assert!(
                target + w >= oldest_ok,
                "w={w} upto={upto_hours}h: skipped the ingestable window ending at {}",
                target + w
            );
        }
    }

    /// A window that kills a querier must not be re-run every tick.
    #[test]
    fn a_failing_window_waits_one_two_then_four_intervals() {
        let (w, now) = (15 * MIN, 1_000 * HOUR);
        let (mut backoff, mut waits) = (None, Vec::new());
        for _ in 0..5 {
            let next = next_backoff(backoff, now - w, now, w, 5 * HOUR);
            waits.push((next.next_at - now) / w);
            backoff = Some(next);
        }
        assert_eq!(waits, [1, 2, 4, 4, 4]);
        let worn = Backoff {
            misses: u32::MAX,
            ..backoff.expect("the loop ran")
        };
        assert_eq!(
            next_backoff(Some(worn), now - w, now, w, 5 * HOUR).next_at,
            now + 4 * w
        );
        assert_eq!(
            next_backoff(backoff, now, now, w, 5 * HOUR).misses,
            1,
            "a later window failing starts the count again"
        );
    }

    /// Waiting past a window's last writable tick lets the 5 h skip drop the windows behind it.
    #[test]
    fn a_waiting_window_is_retried_before_it_ages_out() {
        let (w, writable, end) = (15 * MIN, 5 * HOUR, 1_000 * HOUR);
        let (mut now, mut backoff, mut attempts) = (end + 5 * MIN, None, 0);
        while now < end + writable {
            attempts += 1;
            let next = next_backoff(backoff, end, now, w, writable);
            now = next.next_at;
            backoff = Some(next);
        }
        assert_eq!((now, attempts), (end + writable, 7));
        // At the 5 h line every window still gets its one try by the next tick, as today.
        assert_eq!(
            next_backoff(None, now - writable + MIN, now, w, writable).next_at,
            now + MIN
        );
        // A window already past it (a tiny ZO_INGEST_ALLOWED_UPTO) keeps today's every-tick retry.
        let later = now + HOUR;
        assert_eq!(next_backoff(None, end, later, w, writable).next_at, later);
    }

    /// Tagging a search failure must not change what the error log prints.
    #[test]
    fn a_search_failure_prints_the_error_it_wraps() {
        let e = anyhow::Error::from(WindowSearchError {
            window_end: 42,
            error: anyhow::anyhow!("partial result"),
        });
        let tagged = e.downcast_ref::<WindowSearchError>().map(|s| s.window_end);
        assert_eq!(tagged, Some(42));
        assert_eq!(e.to_string(), "partial result");
    }

    fn reply(code: i32) -> Result<proto::cluster_rpc::IngestionResponse, anyhow::Error> {
        Ok(proto::cluster_rpc::IngestionResponse {
            status_code: code,
            message: String::new(),
        })
    }

    async fn run_send(
        chunks: usize,
        replies: Vec<Result<proto::cluster_rpc::IngestionResponse, anyhow::Error>>,
    ) -> (Result<(), anyhow::Error>, usize) {
        let replies = std::sync::Mutex::new(replies.into_iter());
        let sent = std::sync::atomic::AtomicUsize::new(0);
        let res = send_chunks("org", "traces", vec![b"[]".to_vec(); chunks], |_| {
            sent.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let next = replies.lock().unwrap().next().unwrap_or_else(|| reply(200));
            async move { next }
        })
        .await;
        (res, sent.load(std::sync::atomic::Ordering::SeqCst))
    }

    #[tokio::test]
    async fn write_advances_on_200_and_207() {
        assert!(run_send(2, vec![reply(200), reply(200)]).await.0.is_ok());
        assert!(run_send(2, vec![reply(207), reply(200)]).await.0.is_ok());
    }

    #[tokio::test]
    async fn write_holds_on_500_429_503_and_transport_errors() {
        for code in [500, 429, 503] {
            let (res, sent) = run_send(3, vec![reply(200), reply(code)]).await;
            assert!(res.is_err(), "{code} must hold the offset");
            assert_eq!(sent, 2, "{code}: later chunks must not be sent");
        }
        let (res, _) = run_send(1, vec![Err(anyhow::anyhow!("transport"))]).await;
        assert!(res.is_err(), "a transport error must hold the offset");
    }

    #[tokio::test]
    async fn oversized_window_is_split() {
        let records: Vec<Value> = (0..100)
            .map(|i| json!({"fingerprint": format!("fp{i}"), "query_norm": "x".repeat(1_000)}))
            .collect();
        let sent = std::sync::Mutex::new(Vec::new());
        let res = write_chunked("org", "traces", records.clone(), 10_000, |data| {
            sent.lock().unwrap().push(data);
            async { reply(200) }
        })
        .await;
        assert!(res.is_ok());
        let sent = sent.into_inner().unwrap();
        assert!(
            sent.len() > 1,
            "100 KB of records must not go as one 10 KB message"
        );
        assert!(sent.iter().all(|c| c.len() <= 10_000));
        let rows: usize = sent
            .iter()
            .map(|c| serde_json::from_slice::<Vec<Value>>(c).unwrap().len())
            .sum();
        assert_eq!(rows, records.len());
    }

    /// History backfill reads a short realign window's real width from this.
    #[test]
    fn records_carry_their_window_start() {
        let row = to_record(
            json!({"calls": 1}),
            "db_totals",
            2_000,
            1_500,
            "o",
            "s",
            false,
        );
        assert_eq!(row["window_start"], json!(1_500));
        assert_eq!(row["_timestamp"], json!(2_000));
    }
}
