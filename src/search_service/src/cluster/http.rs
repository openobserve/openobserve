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

use std::sync::Arc;

use ::datafusion::arrow::record_batch::RecordBatch;
use config::{
    datafusion::request::Request,
    meta::search,
    metrics::QUERY_PARQUET_CACHE_RATIO,
    utils::{
        arrow::record_batches_to_json_rows,
        flatten,
        json::{self, get_int_value},
    },
};
use infra::errors::{Error, ErrorCodes, Result};
use proto::cluster_rpc::SearchQuery;

use crate::{
    QueryTracker,
    cluster::{SearchResult, flight},
    sql::Sql,
    utils::is_default_query_limit_exceeded,
};

#[tracing::instrument(name = "service:search:cluster", skip_all)]
pub async fn search(
    req: Request,
    query_tracker: &QueryTracker,
    query: SearchQuery,
    _req_regions: Vec<String>,
    _req_clusters: Vec<String>,
    _need_super_cluster: bool,
) -> Result<search::Response> {
    let start = std::time::Instant::now();
    let trace_id = req.trace_id.clone();
    let track_total_hits = query.track_total_hits;

    // handle request time range
    let meta = Sql::new_from_req(&req, &query).await?;
    let sql = Arc::new(meta);

    let use_query_fn = query.uses_zo_fn;
    let ret = search_inner(
        req,
        query_tracker,
        query,
        _req_regions,
        _req_clusters,
        _need_super_cluster,
        Some(sql.clone()),
    )
    .await;

    let (merge_batches, scan_stats, took_wait, is_partial, partial_err) = match ret {
        Ok(v) => v,
        Err(e) => {
            log::error!("[trace_id {trace_id}] http->search: err: {e}");
            return Err(e);
        }
    };

    // final result
    let mut result = search::Response::new(sql.offset, sql.limit);

    // hits
    if !merge_batches.is_empty() {
        let batches_query_ref: Vec<&RecordBatch> = merge_batches.iter().collect();
        let mut json_rows = record_batches_to_json_rows(&batches_query_ref)
            .map_err(|e| Error::ErrorCode(ErrorCodes::ServerInternalError(e.to_string())))?;

        // Check if query limit exceeded, if so truncate and do not truncate if query is a limit
        // query
        let default_query_limit = config::get_config().limit.query_default_limit as usize;
        if is_default_query_limit_exceeded(json_rows.len(), &sql) {
            json_rows.truncate(default_query_limit);
        }

        // The engine runs the request's VRL on each chunk, after the sort and before the page cut.
        let rows = json_rows.into_iter().filter(|v| !v.is_empty());
        for row in rows.map(json::Value::Object) {
            let row = if use_query_fn {
                flatten::flatten(row).map_err(|e| Error::Message(e.to_string()))?
            } else {
                row
            };
            result.add_hit(row);
        }
    }

    let total = if !track_total_hits {
        result.hits.len()
    } else {
        result
            .hits
            .first()
            .map(|v| {
                v.get("zo_sql_num")
                    .map(|v| get_int_value(v) as usize)
                    .unwrap_or_default()
            })
            .unwrap_or_default()
    };

    let took_time = start.elapsed().as_millis() as usize;

    result.set_total(total);
    result.set_histogram_interval(sql.histogram_interval);
    result.set_partial(is_partial, partial_err);
    result.set_took(took_time);
    result.set_wait_in_queue(took_wait);
    result.set_search_took(
        took_time - took_wait,
        scan_stats.file_list_took as usize,
        scan_stats.idx_took as usize,
    );
    result.set_scan_files(scan_stats.files as usize);
    result.set_scan_size(scan_stats.original_size as usize);
    result.set_scan_records(scan_stats.records as usize);
    result.set_idx_scan_size(scan_stats.idx_scan_size as usize);
    result.set_result_cache_ratio(scan_stats.aggs_cache_ratio as usize);
    result.set_peak_memory_usage(scan_stats.peak_memory_usage as f64);

    if scan_stats.querier_files > 0 {
        let cached_ratio = (scan_stats.querier_memory_cached_files
            + scan_stats.querier_disk_cached_files) as f64
            / scan_stats.querier_files as f64;
        result.set_cached_ratio((cached_ratio * 100.0) as usize);
        QUERY_PARQUET_CACHE_RATIO
            .with_label_values(&[&sql.org_id, &sql.stream_type.to_string()])
            .observe(cached_ratio);
    }

    // set order by
    if let Some(order_by) = sql.order_by.first() {
        result.set_order_by(Some(order_by.1));
    }

    // set order by metadata
    let order_by_metadata = sql.order_by.clone();
    result.set_order_by_metadata(order_by_metadata);

    log::info!(
        "[trace_id {trace_id}] search->result: total: {}, scan_size: {} mb, took: {} ms",
        result.total,
        result.scan_size,
        result.took,
    );

    Ok(result)
}

// internal search function that return record batches
// NOTE: careful use it, before enter it, should register the query in the query_manager
pub async fn search_inner(
    req: Request,
    query_tracker: &QueryTracker,
    query: SearchQuery,
    _req_regions: Vec<String>,
    _req_clusters: Vec<String>,
    _need_super_cluster: bool,
    sql: Option<Arc<Sql>>,
) -> Result<SearchResult> {
    let sql = match sql {
        Some(s) => s,
        None => {
            let meta = Sql::new_from_req(&req, &query).await?;
            Arc::new(meta)
        }
    };

    #[cfg(feature = "enterprise")]
    let local_cluster_search = _req_regions == vec!["local"]
        && !_req_clusters.is_empty()
        && (_req_clusters == vec!["local"] || _req_clusters == vec![config::get_cluster_name()]);

    // handle query function
    #[cfg(feature = "enterprise")]
    let ret = if _need_super_cluster
        && o2_enterprise::enterprise::common::config::get_config()
            .super_cluster
            .enabled
        && !local_cluster_search
    {
        super::super::super_cluster::leader::search(
            query_tracker,
            sql.clone(),
            req,
            query,
            _req_regions,
            _req_clusters,
        )
        .await
    } else {
        flight::search(query_tracker, sql.clone(), req).await
    };
    #[cfg(not(feature = "enterprise"))]
    let ret = flight::search(query_tracker, sql.clone(), req).await;

    ret
}
