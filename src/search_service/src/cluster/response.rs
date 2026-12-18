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

use std::time::Instant;

use config::{
    QUERY_WITH_NO_LIMIT, get_config,
    meta::search::{self, CAPPED_RESULTS_MSG, Response},
    metrics::QUERY_PARQUET_CACHE_RATIO,
    utils::{arrow::record_batches_to_json_rows, json},
};
use infra::errors::{Error, ErrorCodes, Result};

use crate::{cluster::SearchResult, sql::Sql};

/// Shapes a leader result into a response, cut to the default limit when it asked for no size.
pub(super) fn build(
    trace_id: &str,
    result: SearchResult,
    sql: &Sql,
    req: &search::Request,
    start: Instant,
) -> Result<Response> {
    let SearchResult {
        batches,
        mut scan_stats,
        partial_err,
        work_group,
    } = result;
    scan_stats.format_to_mb();
    let wait_in_queue = scan_stats.wait_in_queue as usize;
    let mut res = Response::new(req.query.from, req.query.size);

    let batches = batches.iter().collect::<Vec<_>>();
    let rows = record_batches_to_json_rows(&batches)
        .map_err(|e| Error::ErrorCode(ErrorCodes::ServerInternalError(e.to_string())))?;
    // The engine runs the request's VRL on each chunk, after the sort and before the page cut.
    for row in rows.into_iter().filter(|v| !v.is_empty()) {
        res.add_hit(json::Value::Object(row));
    }

    let took = start.elapsed().as_millis() as usize;
    res.set_histogram_interval(sql.histogram_interval);
    res.set_partial(!partial_err.is_empty(), partial_err);
    // Cut before the engine's VRL and the usage row, which must both see only the rows returned.
    if let Some(cap) = default_cap(req.query.size) {
        cap_rows(&mut res, cap);
    }
    res.set_total(res.hits.len());
    res.set_took(took);
    res.set_wait_in_queue(wait_in_queue);
    res.set_work_group(work_group);
    res.set_search_took(
        took.saturating_sub(wait_in_queue),
        scan_stats.file_list_took as usize,
        scan_stats.idx_took as usize,
    );
    res.set_scan_files(scan_stats.files as usize);
    res.set_scan_size(scan_stats.original_size as usize);
    res.set_scan_records(scan_stats.records as usize);
    res.set_idx_scan_size(scan_stats.idx_scan_size as usize);
    res.set_result_cache_ratio(scan_stats.aggs_cache_ratio as usize);
    res.set_peak_memory_usage(scan_stats.peak_memory_usage as f64);

    if scan_stats.querier_files > 0 {
        let cached_files =
            scan_stats.querier_memory_cached_files + scan_stats.querier_disk_cached_files;
        let cached_ratio = cached_files as f64 / scan_stats.querier_files as f64;
        res.set_cached_ratio((cached_ratio * 100.0) as usize);
        QUERY_PARQUET_CACHE_RATIO
            .with_label_values(&[&sql.org_id, &sql.stream_type.to_string()])
            .observe(cached_ratio);
    }

    if let Some(order_by) = sql.order_by.first() {
        res.set_order_by(Some(order_by.1));
    }
    res.set_order_by_metadata(sql.order_by.clone());

    log::info!(
        "[trace_id {trace_id}] search->result: total: {}, scan_size: {} mb, took: {} ms",
        res.total,
        res.scan_size,
        res.took,
    );
    Ok(res)
}

/// The default limit a search of `size` rows is cut to: one that asked for no size, unless it
/// asked for no limit at all.
fn default_cap(size: i64) -> Option<usize> {
    let default_limit = get_config().limit.query_default_limit;
    (size <= 0 && size > QUERY_WITH_NO_LIMIT && default_limit > 0).then_some(default_limit as usize)
}

/// Cuts the rows past `cap` and reports the cut; the plan fetches a few more to detect one.
fn cap_rows(res: &mut Response, cap: usize) {
    if res.hits.len() <= cap {
        return;
    }
    res.hits.truncate(cap);
    res.is_partial = true;
    res.function_error.push(CAPPED_RESULTS_MSG.to_string());
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| json::json!({ "i": i })).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn only_a_search_without_a_size_is_capped() {
        let default_limit = get_config().limit.query_default_limit as usize;
        assert_eq!(default_cap(0), Some(default_limit));
        assert_eq!(default_cap(-1), Some(default_limit));
        assert_eq!(default_cap(QUERY_WITH_NO_LIMIT), None);
        assert_eq!(default_cap(10), None);
    }

    #[test]
    fn cap_rows_cuts_only_the_rows_past_the_cap() {
        let mut under = rows(2);
        cap_rows(&mut under, 2);
        assert_eq!(under.hits.len(), 2);
        assert!(!under.is_partial && under.function_error.is_empty());

        let mut over = rows(3);
        cap_rows(&mut over, 2);
        assert_eq!(over.hits.len(), 2);
        assert!(over.is_partial);
        assert_eq!(over.function_error, vec![CAPPED_RESULTS_MSG]);
    }
}
