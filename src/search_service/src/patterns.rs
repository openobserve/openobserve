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

// Pattern extraction samples its window and mines the rows; only enterprise runs the miner.
#![cfg_attr(not(feature = "enterprise"), allow(dead_code))]

use ::search::sql::rewriter::add_ordering_term::check_or_add_order_by_timestamp;
use config::{
    TIMESTAMP_COL_NAME,
    meta::{
        search::{Request, Response},
        stream::StreamType,
    },
    utils::json,
};
use futures::StreamExt;
use infra::errors::Error;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::{
    common::config::get_config as get_o2_config,
    log_patterns::{PatternAccumulator, PatternExtractionConfig, extract_patterns_from_stream},
};

use crate::streaming::execution::apply_range_warning;
#[cfg(feature = "enterprise")]
use crate::{
    query_range::get_max_query_range,
    sql::visitor::histogram_interval::{
        convert_histogram_interval_to_seconds, generate_histogram_interval,
    },
};

/// Time slices the query window is cut into for pattern-extraction sampling.
///
/// Each slice is fetched with its own `LIMIT`, so each contributes an equal share
/// of the sample and the clustering sees the whole window rather than only the
/// newest rows. Measured: 6 slices covered half as many populated time buckets as
/// 12, so 12 is the coverage/round-trip trade-off.
const EXTRACTION_TIME_SLICES: usize = 12;

/// How many extraction slices to fetch at once. Extraction cost is dominated by
/// per-slice round trips (each slice's read is bounded by its own limit), so
/// concurrency turns wall time from the sum of the slices into the max.
const EXTRACTION_FETCH_CONCURRENCY: usize = 4;

/// Oversampling headroom over the requested size. The accumulator down-samples
/// uniformly to its own cap, so fetching a multiple keeps that down-sampling
/// meaningful while bounding memory; it also absorbs slices that hold less data
/// than their share and rows the accumulator discards (too-short text fields).
const EXTRACTION_OVERSAMPLE: i64 = 3;

/// Caps the extra count queries one dense slice costs.
const EXTRACTION_MAX_SUB_SLICES: usize = 8;

/// Caps the ranges one run counts and fetches, so a busy window costs a bounded number of queries.
const EXTRACTION_MAX_RANGES: usize = 24;

/// How one time slice is read for the extraction sample.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SliceFetch {
    Skip,
    Newest(i64),
    BothEnds { newest: i64, oldest: i64 },
}

/// The caller every slice search runs as.
struct SliceSearch<'a> {
    trace_id: &'a str,
    org_id: &'a str,
    user_id: &'a str,
}

/// Mines log patterns from a time-spread sample of `req`'s window; None when there is nothing
/// to report. Each slice runs through the one-shot search service.
#[cfg(feature = "enterprise")]
pub async fn extract(
    trace_id: &str,
    org_id: &str,
    user_id: &str,
    mut req: Request,
    stream_names: &[String],
) -> Result<Option<json::Value>, Error> {
    let config = pattern_config(trace_id, org_id, stream_names, req.query.size).await;
    req.use_cache = false;
    // The miner reads the rows as searched; a result-array VRL would reshape every slice.
    if req.query.query_fn.as_deref().is_some_and(|v| {
        crate::cache::is_result_array_skip_vrl(
            &config::utils::base64::decode_url(v).unwrap_or_else(|_| v.to_string()),
        )
    }) {
        req.query.query_fn = None;
    }
    if req.query.histogram_interval == 0
        && let Ok(Some(interval)) = crate::streaming::full_range_histogram_interval(&req.query)
    {
        req.query.histogram_interval = interval;
    }
    crate::Sql::normalize_query(&mut req.query)?;
    crate::raw_streams::resolve_request(
        trace_id,
        org_id,
        StreamType::Logs,
        Some(user_id),
        &mut req,
    )
    .await;

    let requested = (req.query.start_time, req.query.end_time);
    let max_query_range =
        get_max_query_range(stream_names, org_id, user_id, StreamType::Logs).await;
    let mut range_error = String::new();
    if let Some(clamped) =
        config::utils::query_range::clamp_start_time(requested.0, requested.1, max_query_range)
    {
        req.query.start_time = clamped;
        log::info!(
            "[PATTERNS trace_id {trace_id}] Query duration is modified due to query range restriction of {max_query_range} hours, new start_time: {clamped}"
        );
        range_error = format!(
            "Query duration is modified due to query range restriction of {max_query_range} hours"
        );
    }

    let search = SliceSearch {
        trace_id,
        org_id,
        user_id,
    };
    let window = (req.query.start_time, req.query.end_time);
    let sample =
        fetch_extraction_sample(&search, &req, req.query.size, window, &range_error).await?;
    Ok(mine_patterns(
        trace_id,
        config,
        &sample,
        stream_names.join(","),
        req.query.histogram_interval,
        requested,
    )
    .await)
}

/// Logs to mine: the caller's size capped at `max_logs` (0 = query default). [pure]
#[cfg(feature = "enterprise")]
pub fn extraction_size(requested: i64, max_logs: usize, query_default_limit: i64) -> i64 {
    let max = if max_logs > 0 {
        max_logs as i64
    } else {
        query_default_limit
    };
    if requested <= 0 {
        max
    } else {
        requested.min(max)
    }
}

/// The miner settings: the streams' FTS fields in priority order and the sample cap.
#[cfg(feature = "enterprise")]
async fn pattern_config(
    trace_id: &str,
    org_id: &str,
    stream_names: &[String],
    size: i64,
) -> PatternExtractionConfig {
    let mut all_fts_fields = Vec::new();
    for stream_name in stream_names {
        if let Ok(schema) = infra::schema::get(org_id, stream_name, StreamType::Logs).await {
            let stream_settings = infra::schema::unwrap_stream_settings(&schema);
            let fts_fields = infra::schema::get_stream_setting_fts_fields(&stream_settings);
            let configured = stream_settings
                .as_ref()
                .map(|s| s.full_text_search_keys.as_slice())
                .unwrap_or_default();
            all_fts_fields.extend(order_fts_fields_for_patterns(configured, fts_fields));
        }
    }
    // The miner takes the first usable field, so keep priority order.
    let mut seen = std::collections::HashSet::new();
    all_fts_fields.retain(|f| seen.insert(f.clone()));
    log::info!(
        "[PATTERNS trace_id {trace_id}] Using FTS fields for pattern extraction: {all_fts_fields:?}",
    );

    let o2_config = get_o2_config();
    let max_logs = extraction_size(
        size,
        o2_config.log_patterns.max_logs_for_extraction,
        config::get_config().limit.query_default_limit,
    ) as usize;
    log::info!(
        "[PATTERNS trace_id {trace_id}] Pattern extraction config: max_logs={max_logs}, min_cluster={}, threshold={}, min_field_len={}",
        o2_config.log_patterns.min_cluster_size,
        o2_config.log_patterns.similarity_threshold,
        o2_config.log_patterns.min_field_length
    );
    PatternExtractionConfig::default()
        .with_fts_fields(all_fts_fields)
        .with_max_logs(max_logs)
}

/// Clusters the sampled rows; None when the miner fails or nothing partial needs reporting.
#[cfg(feature = "enterprise")]
async fn mine_patterns(
    trace_id: &str,
    config: PatternExtractionConfig,
    sample: &[Response],
    all_streams: String,
    histogram_interval: i64,
    (start_time, end_time): (i64, i64),
) -> Option<json::Value> {
    let mut accumulator = PatternAccumulator::new(config.clone());
    let mut total_scan_records = 0;
    for response in sample {
        accumulator.add_slice(&response.hits, response.total);
        total_scan_records += response.scan_records;
    }
    let stats = accumulator.stats();
    log::info!(
        "[PATTERNS trace_id {trace_id}] Pattern accumulator stats: {} logs accumulated from {} seen by accumulator, {total_scan_records} total scanned with sampling (sampled: {})",
        stats.accumulated_logs,
        stats.total_logs_seen,
        stats.was_sampled
    );
    if stats.accumulated_logs == 0 {
        log::info!("[PATTERNS trace_id {trace_id}] No logs accumulated for pattern extraction");
        return empty_partial_patterns(sample);
    }

    // Pattern queries carry no histogram() call, so the sparkline interval usually comes from the
    // window.
    let pattern_histogram_interval = if histogram_interval > 0 {
        histogram_interval
    } else {
        convert_histogram_interval_to_seconds(generate_histogram_interval((start_time, end_time)))
            .unwrap_or(0)
    };
    let patterns = match extract_patterns_from_stream(
        trace_id,
        accumulator,
        all_streams,
        config,
        stats.total_logs_seen,
        start_time,
        end_time,
        pattern_histogram_interval,
    )
    .await
    {
        Ok(patterns) => patterns,
        Err(e) => {
            log::error!("[PATTERNS trace_id {trace_id}] Pattern extraction failed: {e}");
            return None;
        }
    };
    let mut patterns_json = match json::to_value(&patterns) {
        Ok(v) => v,
        Err(e) => {
            log::error!("[PATTERNS trace_id {trace_id}] Failed to serialize patterns: {e}");
            return None;
        }
    };
    tag_partial_extraction(&mut patterns_json, sample);
    log::info!(
        "[PATTERNS trace_id {trace_id}] Extracted {} patterns",
        patterns.patterns.len()
    );
    Some(patterns_json)
}

/// Orders FTS fields for pattern mining: configured keys first, then `message`/`log`,
/// then the rest. The miner takes the first field long enough, so order picks the text.
fn order_fts_fields_for_patterns(configured: &[String], all: Vec<String>) -> Vec<String> {
    let mut ordered: Vec<String> = Vec::with_capacity(all.len() + configured.len());
    let preferred = configured
        .iter()
        .map(String::as_str)
        .chain(["message", "log"]);
    for name in preferred {
        if (all.iter().any(|f| f == name) || configured.iter().any(|f| f == name))
            && !ordered.iter().any(|f| f == name)
        {
            ordered.push(name.to_string());
        }
    }
    for name in all {
        if !ordered.contains(&name) {
            ordered.push(name);
        }
    }
    ordered
}

/// Fetch the log-pattern sample: one response per time slice, `total` holding its row count.
async fn fetch_extraction_sample(
    ctx: &SliceSearch<'_>,
    req: &Request,
    req_size: i64,
    window: (i64, i64),
    range_error: &str,
) -> Result<Vec<Response>, Error> {
    let trace_id = ctx.trace_id;
    let slices = extraction_slice_ranges(window);

    let (ranges, rows) = if can_slice_extraction(&req.query.sql) {
        count_and_split(ctx, req, slices, req_size).await
    } else {
        (vec![[window.0, window.1]], None)
    };
    let slice_size = fetch_share(req_size, rows.as_deref(), ranges.len());
    let oldest_sql = oldest_first_sql(&req.query.sql);

    let mut slots = Vec::new();
    let mut reqs = Vec::new();
    for (i, &range) in ranges.iter().enumerate() {
        let rows_i = rows.as_ref().map(|r| r[i]);
        let (newest, oldest) = match plan_slice_fetch(rows_i, slice_size, oldest_sql.is_some()) {
            SliceFetch::Skip => continue,
            SliceFetch::Newest(n) => (n, 0),
            SliceFetch::BothEnds { newest, oldest } => (newest, oldest),
        };
        slots.push(i);
        reqs.push(slice_request(req, range, newest, None));
        if let Some(sql) = oldest_sql.as_deref().filter(|_| oldest > 0) {
            slots.push(i);
            reqs.push(slice_request(req, range, oldest, Some(sql)));
        }
    }

    let mut slices: Vec<Option<Response>> = vec![None; ranges.len()];
    let mut failed = vec![false; ranges.len()];
    let mut last_error = None;
    // A slice's newest-first result always precedes its oldest-first one.
    for (i, result) in slots.into_iter().zip(run_slices(ctx, "f", reqs).await) {
        match result {
            Ok(res) => {
                slices[i] = Some(match slices[i].take() {
                    None => res,
                    Some(newest) => merge_both_ends(newest, res),
                });
            }
            // One slice failing shouldn't sink the whole extraction.
            Err(e) => {
                log::warn!(
                    "[PATTERNS trace_id {trace_id}] Pattern extraction: slice failed, continuing: {e}"
                );
                failed[i] = true;
                last_error = Some(e);
            }
        }
    }

    // A slice that ran but carries `function_error` (e.g. a failed CAST) is a
    // failure, not an empty window.
    let slice_errors = drop_failed_slices(&mut slices, &mut failed);
    let mut responses = build_sample(&ranges, slices, &failed, rows.as_deref(), req_size as usize);
    if responses.is_empty() && last_error.is_none() && !slice_errors.is_empty() {
        last_error = Some(infra::errors::Error::Message(slice_errors.join("; ")));
    }
    // Every fetched slice failed: surface the error rather than report an empty window.
    if responses.is_empty()
        && let Some(e) = last_error
    {
        return Err(e);
    }

    if let Some(first) = responses.first_mut() {
        first.function_error.extend(slice_errors);
    }

    let fetched: usize = responses.iter().map(|r| r.hits.len()).sum();
    for res in &mut responses {
        apply_range_warning(res, range_error, window.0, window.1);
    }

    log::info!(
        "[PATTERNS trace_id {trace_id}] Pattern extraction: fetched {fetched} rows from {} time slices",
        ranges.len()
    );
    Ok(responses)
}

/// Runs `reqs` with a few in flight at once and returns their results in input order.
async fn run_slices(
    ctx: &SliceSearch<'_>,
    label: &str,
    reqs: Vec<Request>,
) -> Vec<Result<Response, Error>> {
    let searches = reqs.into_iter().enumerate().map(|(i, req)| async move {
        // Streaming mode: a slice belongs to one extraction and is never cached on its own.
        crate::cache::search(
            &format!("{}-{label}{i}", ctx.trace_id),
            ctx.org_id,
            StreamType::Logs,
            Some(ctx.user_id.to_string()),
            &req,
            String::new(),
            true,
            None,
            false,
        )
        .await
    });
    futures::stream::iter(searches)
        .buffered(EXTRACTION_FETCH_CONCURRENCY)
        .collect()
        .await
}

/// A LIMIT or a subquery/join/window changes meaning per slice, so such SQL runs once over the
/// window.
fn can_slice_extraction(sql: &str) -> bool {
    config::utils::sql::is_time_splittable(sql).unwrap_or(false)
        && !config::utils::sql::has_limit_clause(sql)
}

/// Empties slices that returned no rows and carry `function_error`, marks them failed and
/// returns the distinct messages. A partial slice that still has rows is kept.
fn drop_failed_slices(slices: &mut [Option<Response>], failed: &mut [bool]) -> Vec<String> {
    let mut errors: Vec<String> = Vec::new();
    for (slot, failed) in slices.iter_mut().zip(failed.iter_mut()) {
        if !slot
            .as_ref()
            .is_some_and(|r| !r.function_error.is_empty() && r.hits.is_empty())
        {
            continue;
        }
        *failed = true;
        for e in slot.take().into_iter().flat_map(|r| r.function_error) {
            if !errors.contains(&e) {
                errors.push(e);
            }
        }
    }
    errors
}

/// Equal time slices covering `window`; a window too narrow to slice stays whole.
fn extraction_slice_ranges((w_start, w_end): (i64, i64)) -> Vec<[i64; 2]> {
    let slices = if w_end - w_start > EXTRACTION_TIME_SLICES as i64 {
        EXTRACTION_TIME_SLICES
    } else {
        1
    };
    even_ranges([w_start, w_end], slices)
}

fn even_ranges([start, end]: [i64; 2], n: usize) -> Vec<[i64; 2]> {
    let step = (end - start) / n as i64;
    (0..n)
        .map(|i| {
            let s = start + (i as i64 * step);
            // Last range takes the remainder so integer division can't drop rows.
            let e = if i == n - 1 { end } else { s + step };
            [s, e]
        })
        .collect()
}

/// The ranges to fetch with their row counts, dense slices split, or the slices uncounted.
async fn count_and_split(
    ctx: &SliceSearch<'_>,
    req: &Request,
    slices: Vec<[i64; 2]>,
    req_size: i64,
) -> (Vec<[i64; 2]>, Option<Vec<usize>>) {
    if !rows_countable(req) {
        return (slices, None);
    }
    let Some(rows) = count_slices(ctx, req, "c", &slices).await else {
        return (slices, None);
    };
    let split = split_dense_slices(&slices, &rows, fetch_share(req_size, None, slices.len()));
    let to_count: Vec<[i64; 2]> = split
        .iter()
        .filter(|(_, n)| n.is_none())
        .map(|(r, _)| *r)
        .collect();
    if to_count.is_empty() {
        return (slices, Some(rows));
    }
    let Some(sub_rows) = count_slices(ctx, req, "s", &to_count).await else {
        return (slices, None);
    };
    let rows = fill_counts(&split, sub_rows);
    (split.into_iter().map(|(r, _)| r).collect(), Some(rows))
}

/// Whether a slice count matches what its fetch returns: a query function may drop rows [pure].
fn rows_countable(req: &Request) -> bool {
    req.query.query_fn.is_none()
}

/// Slices holding more than `limit` rows cut into equal sub-slices still to count [pure].
fn split_dense_slices(
    ranges: &[[i64; 2]],
    rows: &[usize],
    limit: i64,
) -> Vec<([i64; 2], Option<usize>)> {
    let pieces = allocate_pieces(rows, limit.max(1) as usize, EXTRACTION_MAX_RANGES);
    let mut out = Vec::with_capacity(ranges.len());
    for ((&range, &n), &pieces) in ranges.iter().zip(rows).zip(&pieces) {
        if pieces < 2 || range[1] - range[0] < pieces as i64 {
            out.push((range, Some(n)));
            continue;
        }
        out.extend(even_ranges(range, pieces).into_iter().map(|r| (r, None)));
    }
    out
}

/// Pieces per slice, densest slices first, `max_ranges` ranges in all [pure].
fn allocate_pieces(rows: &[usize], limit: usize, max_ranges: usize) -> Vec<usize> {
    let wanted: Vec<usize> = rows
        .iter()
        .map(|&n| n.div_ceil(limit).clamp(1, EXTRACTION_MAX_SUB_SLICES))
        .collect();
    let mut pieces = vec![1usize; rows.len()];
    for _ in rows.len()..max_ranges {
        let densest = (0..rows.len())
            .filter(|&i| pieces[i] < wanted[i])
            .max_by(|&a, &b| {
                (rows[a] * pieces[b])
                    .cmp(&(rows[b] * pieces[a]))
                    .then(b.cmp(&a))
            });
        let Some(i) = densest else {
            break;
        };
        pieces[i] += 1;
    }
    pieces
}

/// Counts in range order: known ones kept, the rest taken in turn from `sub_rows` [pure].
fn fill_counts(split: &[([i64; 2], Option<usize>)], sub_rows: Vec<usize>) -> Vec<usize> {
    let mut sub_rows = sub_rows.into_iter();
    split
        .iter()
        .map(|&(_, n)| n.or_else(|| sub_rows.next()).unwrap_or(0))
        .collect()
}

/// Rows to fetch per range: the oversampled budget over the ranges holding rows [pure].
fn fetch_share(req_size: i64, rows: Option<&[usize]>, ranges: usize) -> i64 {
    let non_empty = rows
        .map_or(ranges, |r| r.iter().filter(|&&n| n > 0).count())
        .max(1) as i64;
    // The 100-row floor is per slice; split ranges share it so small sizes don't read 8x more.
    let floor =
        (100 * EXTRACTION_TIME_SLICES as i64 / non_empty.max(EXTRACTION_TIME_SLICES as i64)).max(1);
    ((req_size * EXTRACTION_OVERSAMPLE) / non_empty).max(floor)
}

/// Row count of every slice, or `None` when any count fails.
async fn count_slices(
    ctx: &SliceSearch<'_>,
    req: &Request,
    label: &str,
    ranges: &[[i64; 2]],
) -> Option<Vec<usize>> {
    let reqs = ranges
        .iter()
        .map(|&range| {
            let mut count_req = slice_request(req, range, 1, None);
            count_req.query.track_total_hits = true;
            // A VRL function runs over the count row and could drop it, reading as zero rows.
            count_req.query.query_fn = None;
            count_req.query.uses_zo_fn = false;
            count_req
        })
        .collect();
    let mut rows = Vec::with_capacity(ranges.len());
    for result in run_slices(ctx, label, reqs).await {
        match result {
            Ok(res) if !res.is_partial => rows.push(res.total),
            Ok(res) => {
                log::warn!(
                    "[PATTERNS trace_id {}] Pattern extraction: slice count partial, using sample shares: {:?}",
                    ctx.trace_id,
                    res.function_error
                );
                return None;
            }
            Err(e) => {
                log::warn!(
                    "[PATTERNS trace_id {}] Pattern extraction: slice count failed, using sample shares: {e}",
                    ctx.trace_id
                );
                return None;
            }
        }
    }
    Some(rows)
}

/// How to read a slice of `rows` rows within `limit` [pure].
fn plan_slice_fetch(rows: Option<usize>, limit: i64, can_read_oldest: bool) -> SliceFetch {
    match rows {
        Some(0) => SliceFetch::Skip,
        Some(n) if can_read_oldest && n as i64 > limit => SliceFetch::BothEnds {
            newest: limit / 2,
            oldest: limit - limit / 2,
        },
        _ => SliceFetch::Newest(limit),
    }
}

/// `sql` reading its oldest rows first, or `None` when the SQL already picks its own order [pure].
fn oldest_first_sql(sql: &str) -> Option<String> {
    let asc = check_or_add_order_by_timestamp(sql, true).ok()?;
    let desc = check_or_add_order_by_timestamp(sql, false).ok()?;
    (asc != desc).then_some(asc)
}

/// `req` narrowed to one slice and `size` rows, optionally with replacement SQL [pure].
fn slice_request(req: &Request, [start, end]: [i64; 2], size: i64, sql: Option<&str>) -> Request {
    let mut slice_req = req.clone();
    slice_req.query.start_time = start;
    slice_req.query.end_time = end;
    slice_req.query.size = size;
    slice_req.query.from = 0;
    if let Some(sql) = sql {
        slice_req.query.sql = sql.to_string();
    }
    slice_req
}

/// Slice responses trimmed to `budget`, tagged with why the sample is partial [pure].
fn build_sample(
    ranges: &[[i64; 2]],
    slices: Vec<Option<Response>>,
    failed: &[bool],
    rows: Option<&[usize]>,
    budget: usize,
) -> Vec<Response> {
    let mut kept_ranges = Vec::new();
    let mut fetched = Vec::new();
    let mut responses = Vec::new();
    for (i, slice) in slices.into_iter().enumerate() {
        let Some(mut res) = slice.filter(|_| !failed[i]) else {
            continue;
        };
        if let Some(rows) = rows {
            res.total = rows[i];
        }
        kept_ranges.push(ranges[i]);
        fetched.push(res.hits.len());
        responses.push(res);
    }

    // The accumulator overwrites its earliest rows once over its cap, so trim to it here.
    trim_slices_to_budget(&mut responses, budget);

    let mut reasons = Vec::new();
    if rows.is_none() {
        // Without counts every kept row stands for itself, so shares stay the sample's own.
        for res in &mut responses {
            res.total = res.hits.len();
        }
        if ranges.len() > 1 {
            let reason = "Pattern percentages reflect the sample only: rows per time slice could not be counted";
            reasons.push(reason.to_string());
        }
    }
    let failed_slices = failed.iter().filter(|f| **f).count();
    if failed_slices > 0 {
        reasons.push(format!(
            "Patterns built from {} of {} time ranges",
            ranges.len() - failed_slices,
            ranges.len()
        ));
    }
    let bursts = (0..responses.len())
        .filter(|&i| is_thin_burst(fetched[i], &responses[i], kept_ranges[i]))
        .count();
    if bursts > 0 {
        reasons.push(format!(
            "Patterns sampled only part of a dense burst in {bursts} time slices; patterns from the rest of a burst may be missing"
        ));
    }
    mark_partial(&mut responses, reasons);
    responses
}

/// One slice response from its newest-first then oldest-first reads, no row twice [pure].
fn merge_both_ends(mut newest: Response, oldest: Response) -> Response {
    // Rows tied on the boundary timestamp can come back from both reads.
    let newest_from = newest.hits.iter().filter_map(hit_ts).min();
    let oldest_hits: Vec<json::Value> = oldest
        .hits
        .into_iter()
        .filter(|h| match (newest_from, hit_ts(h)) {
            (Some(from), Some(t)) => t < from,
            _ => true,
        })
        .collect();
    newest.hits.extend(oldest_hits);
    newest.scan_records += oldest.scan_records;
    newest.scan_size += oldest.scan_size;
    newest.is_partial |= oldest.is_partial;
    newest.function_error.extend(oldest.function_error);
    newest
}

/// Whether a slice whose fetch fell short of its rows kept rows spanning under half of it [pure].
fn is_thin_burst(fetched: usize, res: &Response, [start, end]: [i64; 2]) -> bool {
    if res.total <= fetched {
        return false;
    }
    let (lo, hi) = res
        .hits
        .iter()
        .filter_map(hit_ts)
        .fold((i64::MAX, i64::MIN), |(lo, hi), t| (lo.min(t), hi.max(t)));
    lo <= hi && (hi - lo) * 2 < end - start
}

fn hit_ts(hit: &json::Value) -> Option<i64> {
    hit.get(TIMESTAMP_COL_NAME).and_then(|v| v.as_i64())
}

/// Trim slices to `budget` max-min fairly, keeping evenly spaced rows and each slice's `total`.
fn trim_slices_to_budget(responses: &mut [Response], budget: usize) {
    let total: usize = responses.iter().map(|r| r.hits.len()).sum();
    if total <= budget || responses.is_empty() {
        return;
    }

    // Allocate ascending by size: each step hands out an even share of what's
    // left, so any slack from a small slice rolls into the larger ones.
    let mut order: Vec<usize> = (0..responses.len()).collect();
    order.sort_by_key(|&i| responses[i].hits.len());

    let mut allowance = vec![0usize; responses.len()];
    let mut remaining = budget;
    let mut slices_left = responses.len();
    for &i in &order {
        let share = remaining / slices_left.max(1);
        let take = responses[i].hits.len().min(share);
        allowance[i] = take;
        remaining -= take;
        slices_left -= 1;
    }

    for (i, res) in responses.iter_mut().enumerate() {
        res.hits = spread(std::mem::take(&mut res.hits), allowance[i]);
        res.size = res.hits.len() as i64;
    }
}

/// `keep` rows evenly spaced across `hits`, so a slice stays covered end to end [pure].
fn spread(hits: Vec<json::Value>, keep: usize) -> Vec<json::Value> {
    let len = hits.len();
    if keep >= len {
        return hits;
    }
    let mut k = 0;
    hits.into_iter()
        .enumerate()
        .filter(|&(i, _)| {
            let take = k < keep && i == k * len / keep;
            k += usize::from(take);
            take
        })
        .map(|(_, h)| h)
        .collect()
}

fn mark_partial(responses: &mut [Response], reasons: Vec<String>) {
    let Some(first) = responses.first_mut() else {
        return;
    };
    for reason in reasons {
        first.set_partial(true, reason);
    }
}

fn tag_partial_extraction(patterns: &mut json::Value, results: &[Response]) {
    let mut reasons: Vec<String> = Vec::new();
    let mut partial = false;
    for r in results {
        partial |= r.is_partial;
        for reason in &r.function_error {
            if !reasons.contains(reason) {
                reasons.push(reason.clone());
            }
        }
    }
    if !partial {
        return;
    }
    if let Some(obj) = patterns.as_object_mut() {
        obj.insert("is_partial".to_string(), true.into());
        obj.insert("function_error".to_string(), reasons.into());
    }
}

/// An empty Patterns body carrying the partial reasons, so a window cut or failed slice is
/// not lost when the surviving slices returned no rows. None when nothing was partial.
fn empty_partial_patterns(results: &[Response]) -> Option<json::Value> {
    let mut body = serde_json::json!({
        "patterns": [],
        "statistics": {
            "total_logs_analyzed": 0,
            "total_patterns_found": 0,
            "coverage_percentage": 0.0,
            "extraction_time_ms": 0
        }
    });
    tag_partial_extraction(&mut body, results);
    body.get("is_partial").is_some().then_some(body)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn slice_with(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            ..Default::default()
        }
    }

    fn names(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn fts_order_prefers_message_over_alphabetical_error() {
        let all = names(&["content", "error", "log", "message"]);
        assert_eq!(
            order_fts_fields_for_patterns(&[], all),
            names(&["message", "log", "content", "error"])
        );
    }

    #[test]
    fn fts_order_puts_configured_keys_first_in_order() {
        let all = names(&["error", "message", "yy_text", "zz_text"]);
        let configured = names(&["zz_text", "yy_text"]);
        assert_eq!(
            order_fts_fields_for_patterns(&configured, all),
            names(&["zz_text", "yy_text", "message", "error"])
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_extraction_size_caps_caller_size() {
        // (requested, max_logs, query_default_limit, expected)
        let cases = [
            (-1, 10_000, 1_000, 10_000),
            (0, 10_000, 1_000, 10_000),
            (500, 10_000, 1_000, 500),
            (9_999_999, 10_000, 1_000, 10_000),
            (-1, 0, 1_000, 1_000),
            (9_999_999, 0, 1_000, 1_000),
        ];
        for (requested, max_logs, default_limit, expected) in cases {
            assert_eq!(
                extraction_size(requested, max_logs, default_limit),
                expected,
                "requested={requested} max_logs={max_logs}"
            );
        }
    }

    #[test]
    fn test_can_slice_extraction() {
        assert!(can_slice_extraction("SELECT * FROM t WHERE a = 1"));
        assert!(!can_slice_extraction("SELECT * FROM t LIMIT 10"));
        assert!(!can_slice_extraction(
            "SELECT * FROM t WHERE k IN (SELECT k FROM t WHERE b = 1)"
        ));
    }

    #[test]
    fn test_drop_failed_slices_removes_errored_and_dedupes() {
        let mut bad = slice_with(0);
        bad.function_error = vec!["cast error".into()];
        let mut bad2 = slice_with(0);
        bad2.function_error = vec!["cast error".into()];
        let mut slices = vec![Some(slice_with(3)), Some(bad), Some(bad2), None];
        let mut failed = vec![false; 4];
        let errors = drop_failed_slices(&mut slices, &mut failed);
        assert_eq!(slices.iter().filter(|s| s.is_some()).count(), 1);
        assert_eq!(failed, vec![false, true, true, false]);
        assert_eq!(errors, vec!["cast error".to_string()]);
    }

    #[test]
    fn test_drop_failed_slices_keeps_partial_slice_with_rows() {
        let mut partial = slice_with(3);
        partial.function_error = vec!["partial".into()];
        let mut slices = vec![Some(partial)];
        let mut failed = vec![false];
        assert!(drop_failed_slices(&mut slices, &mut failed).is_empty());
        assert!(slices[0].is_some() && !failed[0]);
    }

    #[test]
    fn test_drop_failed_slices_keeps_clean_slices() {
        let mut slices = vec![Some(slice_with(0)), Some(slice_with(2))];
        let mut failed = vec![false; 2];
        assert!(drop_failed_slices(&mut slices, &mut failed).is_empty());
        assert_eq!(failed, vec![false; 2]);
        assert!(slices.iter().all(Option::is_some));
    }

    #[test]
    fn test_empty_partial_patterns_keeps_warning_without_rows() {
        let mut r = slice_with(0);
        apply_range_warning(&mut r, "clamped", 5, 9);
        let body = empty_partial_patterns(&[r]).unwrap();
        assert_eq!(body["is_partial"], true);
        assert_eq!(body["function_error"][0], "clamped");
        assert_eq!(body["patterns"].as_array().unwrap().len(), 0);
        assert!(empty_partial_patterns(&[slice_with(0)]).is_none());
    }

    #[test]
    fn test_trim_slices_under_budget_is_untouched() {
        let mut slices = vec![slice_with(10), slice_with(20)];
        trim_slices_to_budget(&mut slices, 100);
        assert_eq!(slices[0].hits.len(), 10);
        assert_eq!(slices[1].hits.len(), 20);
    }

    #[test]
    fn test_trim_slices_keeps_every_slice_represented() {
        // The bug this guards: handing the accumulator more than its cap makes
        // it overwrite the earliest slices, so they vanish from the sample.
        // Every slice must survive the trim with a share of the budget.
        let mut slices = vec![
            slice_with(2500),
            slice_with(2500),
            slice_with(2500),
            slice_with(2500),
            slice_with(2500),
            slice_with(2500),
        ];
        trim_slices_to_budget(&mut slices, 10_000);

        let total: usize = slices.iter().map(|s| s.hits.len()).sum();
        assert_eq!(total, 10_000, "must fill the budget exactly");
        for (i, s) in slices.iter().enumerate() {
            assert!(!s.hits.is_empty(), "slice {i} was dropped entirely");
        }
    }

    #[test]
    fn test_trim_slices_redistributes_slack_from_small_slices() {
        // A sparse slice keeps everything it has; its unused share goes to the
        // fuller slices rather than being wasted.
        let mut slices = vec![slice_with(10), slice_with(5000), slice_with(5000)];
        trim_slices_to_budget(&mut slices, 3000);

        let total: usize = slices.iter().map(|s| s.hits.len()).sum();
        assert_eq!(total, 3000);
        assert_eq!(slices[0].hits.len(), 10, "small slice keeps all its rows");
        assert!(slices[1].hits.len() > 1000 && slices[2].hits.len() > 1000);
    }

    #[test]
    fn test_trim_slices_keeps_each_slice_row_count() {
        let mut slices = vec![slice_with(5000), slice_with(5000)];
        slices[0].total = 80_000;
        trim_slices_to_budget(&mut slices, 1000);
        assert_eq!((slices[0].total, slices[1].total), (80_000, 5000));
        for s in &slices {
            assert_eq!(s.size, s.hits.len() as i64);
        }
    }

    #[test]
    fn test_trim_keeps_rows_spread_across_each_slice() {
        // A slice read newest-first in full must not keep only its newest rows.
        let mut slices = vec![slice_with(10)];
        trim_slices_to_budget(&mut slices, 5);
        let kept: Vec<u64> = slices[0]
            .hits
            .iter()
            .filter_map(|h| h["i"].as_u64())
            .collect();
        assert_eq!(kept, vec![0, 2, 4, 6, 8]);
    }

    #[test]
    fn test_rows_countable_only_without_a_query_function() {
        let mut req = config::meta::search::Request::default();
        assert!(rows_countable(&req));
        req.query.query_fn = Some("LmEgPSAx".to_string());
        assert!(!rows_countable(&req));
    }

    #[test]
    fn test_split_dense_slices() {
        // (slice, rows) -> pieces, for a limit of 10 rows; None marks a piece still to count
        type Piece = ([i64; 2], Option<usize>);
        let cases: Vec<([i64; 2], usize, Vec<Piece>)> = vec![
            ([0, 120], 10, vec![([0, 120], Some(10))]),
            (
                [0, 120],
                25,
                vec![([0, 40], None), ([40, 80], None), ([80, 120], None)],
            ),
            (
                [0, 800],
                1000,
                (0..8).map(|i| ([i * 100, i * 100 + 100], None)).collect(),
            ),
            ([0, 2], 30, vec![([0, 2], Some(30))]),
        ];
        for (range, rows, expected) in cases {
            assert_eq!(
                split_dense_slices(&[range], &[rows], 10),
                expected,
                "{range:?} {rows}"
            );
        }
    }

    #[test]
    fn test_allocate_pieces_caps_total_ranges() {
        // (rows per slice, limit, max ranges) -> pieces per slice, densest slices first
        let cases: Vec<(Vec<usize>, usize, usize, Vec<usize>)> = vec![
            (vec![1000; 12], 10, 24, vec![2; 12]),
            (
                [vec![1000], vec![5; 11]].concat(),
                10,
                24,
                [vec![8], vec![1; 11]].concat(),
            ),
            (vec![1000, 500], 10, 4, vec![3, 1]),
            (vec![15, 0], 10, 24, vec![2, 1]),
        ];
        for (rows, limit, max, expected) in cases {
            assert_eq!(allocate_pieces(&rows, limit, max), expected, "{rows:?}");
        }
    }

    #[test]
    fn test_fill_counts_takes_sub_counts_in_order() {
        let split = [
            ([0, 1], Some(5)),
            ([1, 2], None),
            ([2, 3], Some(0)),
            ([3, 4], None),
        ];
        assert_eq!(fill_counts(&split, vec![7, 9]), vec![5, 7, 0, 9]);
    }

    #[test]
    fn test_fetch_share_spreads_over_non_empty_ranges() {
        // (rows per range) -> share of 3 * 1200 rows
        let cases: [(Option<&[usize]>, usize, i64); 5] = [
            (None, 12, 300),
            (Some(&[5, 0, 0, 7]), 4, 1800),
            (Some(&[0, 0]), 2, 3600),
            (Some(&[1; 400]), 400, 9),
            (Some(&[1; 96]), 96, 37),
        ];
        for (rows, ranges, expected) in cases {
            assert_eq!(fetch_share(1200, rows, ranges), expected, "{rows:?}");
        }
    }

    #[test]
    fn test_plan_slice_fetch() {
        // (rows, can read oldest first) -> plan, for a limit of 100
        let both = SliceFetch::BothEnds {
            newest: 50,
            oldest: 50,
        };
        let cases = [
            (Some(0), true, SliceFetch::Skip),
            (Some(100), true, SliceFetch::Newest(100)),
            (Some(101), true, both),
            (Some(101), false, SliceFetch::Newest(100)),
            (None, true, SliceFetch::Newest(100)),
        ];
        for (rows, can_read_oldest, expected) in cases {
            assert_eq!(
                plan_slice_fetch(rows, 100, can_read_oldest),
                expected,
                "{rows:?}"
            );
        }
    }

    #[test]
    fn test_oldest_first_sql_only_when_sql_has_no_order() {
        let cases = [
            (
                "SELECT * FROM \"s\" WHERE a = 1",
                Some("SELECT * FROM \"s\" WHERE a = 1 ORDER BY _timestamp ASC"),
            ),
            ("SELECT * FROM \"s\" ORDER BY code DESC", None),
            ("not sql", None),
        ];
        for (sql, expected) in cases {
            assert_eq!(oldest_first_sql(sql).as_deref(), expected, "{sql}");
        }
    }

    #[test]
    fn test_merge_both_ends_appends_the_oldest_read() {
        let newest = Response {
            hits: vec![json::json!("n0"), json::json!("n1"), json::json!("n2")],
            scan_records: 3,
            ..Default::default()
        };
        let oldest = Response {
            hits: vec![json::json!("o0")],
            scan_records: 1,
            ..Default::default()
        };
        let merged = merge_both_ends(newest, oldest);
        assert_eq!(
            merged.hits,
            vec![
                json::json!("n0"),
                json::json!("n1"),
                json::json!("n2"),
                json::json!("o0")
            ]
        );
        assert_eq!(merged.scan_records, 4);
    }

    #[test]
    fn test_merge_both_ends_drops_rows_both_reads_returned() {
        let at = |ts: &[i64]| Response {
            hits: ts
                .iter()
                .map(|t| json::json!({ "_timestamp": t }))
                .collect(),
            ..Default::default()
        };
        let merged = merge_both_ends(at(&[9, 7, 7]), at(&[1, 7, 7]));
        let ts: Vec<i64> = merged.hits.iter().filter_map(hit_ts).collect();
        assert_eq!(ts, vec![9, 7, 7, 1]);
    }

    #[test]
    fn test_build_sample() {
        let at = |ts: &[i64]| Response {
            hits: ts
                .iter()
                .map(|t| json::json!({ "_timestamp": t }))
                .collect(),
            ..Default::default()
        };
        let ranges = [[0, 100], [100, 200], [200, 300]];
        let slices = || vec![Some(at(&[40, 60])), Some(at(&[100, 199])), Some(at(&[250]))];
        let reasons = |r: &[Response]| r[0].function_error.join(" | ");

        // Counted: slice rows as totals, a narrow truncated slice is a burst, failed drops.
        let counted = build_sample(
            &ranges,
            slices(),
            &[false, false, true],
            Some(&[50, 90, 7]),
            100,
        );
        assert_eq!(
            counted.iter().map(|r| r.total).collect::<Vec<_>>(),
            vec![50, 90]
        );
        assert!(counted[0].is_partial);
        assert!(reasons(&counted).contains("Patterns built from 2 of 3 time ranges"));
        assert!(reasons(&counted).contains("dense burst in 1 time slices"));

        // Not counted: totals are the rows the trim kept.
        let uncounted = build_sample(&ranges, slices(), &[false; 3], None, 3);
        assert_eq!(
            uncounted
                .iter()
                .map(|r| (r.total, r.hits.len()))
                .collect::<Vec<_>>(),
            vec![(1, 1), (1, 1), (1, 1)]
        );
        assert!(reasons(&uncounted).contains("rows per time slice could not be counted"));
        assert!(!reasons(&uncounted).contains("dense burst"));

        let clean = build_sample(&ranges, slices(), &[false; 3], Some(&[2, 2, 1]), 100);
        assert!(!clean[0].is_partial);

        // One uncounted range: its sample shares are already the window's.
        let whole = build_sample(&[[0, 300]], vec![Some(at(&[40]))], &[false], None, 100);
        assert!(!whole[0].is_partial);
    }

    #[test]
    fn test_is_thin_burst() {
        let at = |ts: &[i64], total: usize| Response {
            hits: ts
                .iter()
                .map(|t| json::json!({ "_timestamp": t }))
                .collect(),
            total,
            ..Default::default()
        };
        // (kept timestamps, slice rows, rows fetched) -> thin burst, for a slice [0, 100)
        let cases: [(&[i64], usize, usize, bool); 6] = [
            (&[40, 60], 10, 2, true),
            (&[0, 99], 10, 2, false),
            (&[40, 60], 2, 2, false),
            (&[], 10, 2, false),
            (&[0, 50], 10, 2, false),
            // Read in full, only the budget trim cut it: the whole burst was sampled.
            (&[40, 60], 10, 10, false),
        ];
        for (ts, rows, fetched, expected) in cases {
            assert_eq!(
                is_thin_burst(fetched, &at(ts, rows), [0, 100]),
                expected,
                "{ts:?} {rows}"
            );
        }
    }
}
