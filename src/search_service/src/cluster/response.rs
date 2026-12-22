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
    meta::search::{CAPPED_RESULTS_MSG, Response},
    metrics::QUERY_PARQUET_CACHE_RATIO,
    utils::{arrow::record_batches_to_json_rows, json},
};
use infra::errors::{Error, ErrorCodes, Result};

use crate::{cluster::SearchResult, sql::Sql};

/// Shapes the leader result of a page's `offset` and `limit` into a response, cut to the default
/// limit when the page has none.
pub(super) fn build(
    trace_id: &str,
    result: SearchResult,
    sql: &Sql,
    (offset, limit): (i64, i64),
    start: Instant,
) -> Result<Response> {
    let SearchResult {
        batches,
        mut scan_stats,
        mut partial_err,
        work_group,
    } = result;
    scan_stats.format_to_mb();
    let wait_in_queue = scan_stats.wait_in_queue as usize;
    let mut res = Response::new(offset, limit);

    let batches = batches.iter().collect::<Vec<_>>();
    let mut rows = record_batches_to_json_rows(&batches)
        .map_err(|e| Error::ErrorCode(ErrorCodes::ServerInternalError(e.to_string())))?;
    let default_limit = get_config().limit.query_default_limit as usize;
    let takes_default = limit <= 0 && limit > QUERY_WITH_NO_LIMIT;
    if takes_default && rows.len() > default_limit {
        rows.truncate(default_limit);
        if !partial_err.is_empty() {
            partial_err.push('\n');
        }
        partial_err.push_str(CAPPED_RESULTS_MSG);
    }

    for row in rows.into_iter().filter(|v| !v.is_empty()) {
        res.add_hit(json::Value::Object(row));
    }

    let took = start.elapsed().as_millis() as usize;
    res.set_histogram_interval(sql.histogram_interval);
    res.set_partial(!partial_err.is_empty(), partial_err);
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
