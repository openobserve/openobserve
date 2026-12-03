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

use ::search::{CachedQueryResponse, MultiCachedQueryResponse, QueryDelta, SearchResultType};
use config::{
    cluster::LOCAL_NODE,
    meta::{
        search::{
            Request, ScanStats, SearchEventType, StreamResponses, TimeOffset, ValuesEventContext,
        },
        self_reporting::usage::{RequestStats, UsageType},
        sql::OrderBy,
        stream::StreamType,
    },
};
use log;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::config::get_config as get_o2_config;
use tokio::sync::mpsc;
use usage_reporting::report_request_usage_stats;

use super::sorting::order_search_results;
use crate::{
    cache,
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
};

/// Write accumulated search results to cache
#[tracing::instrument(name = "service:search:stream_cache:write_results_to_cache", skip_all)]
pub async fn write_results_to_cache(
    c_resp: MultiCachedQueryResponse,
    start_time: i64,
    end_time: i64,
    accumulated_results: &mut Vec<SearchResultType>,
    clear_cache: bool,
) -> Result<(), infra::errors::Error> {
    if accumulated_results.is_empty() || c_resp.file_path.is_empty() {
        return Ok(());
    }

    let start = std::time::Instant::now();
    log::info!(
        "[HTTP2_STREAM trace_id {}] Writing results to file: {}, accumulated_results len: {}",
        c_resp.trace_id,
        c_resp.file_path,
        accumulated_results.len()
    );

    let cfg = config::get_config();
    let mut cached_responses = Vec::new();
    let mut search_responses = Vec::new();

    for result in accumulated_results.drain(..) {
        match result {
            SearchResultType::Cached(resp) => cached_responses.push(resp),
            SearchResultType::Search(resp) => search_responses.push(resp),
        }
    }

    let merged_response = cache::merge_response(
        &c_resp.trace_id,
        cached_responses,
        search_responses,
        &c_resp.ts_column,
        c_resp.limit,
        c_resp.is_descending,
        c_resp.took,
        c_resp.order_by,
    );

    // Update: Don't cache any partial results
    let should_cache_results = merged_response.new_start_time.is_none()
        && merged_response.new_end_time.is_none()
        && merged_response.function_error.is_empty()
        && !merged_response.hits.is_empty();

    if cfg.common.result_cache_enabled && should_cache_results {
        cache::write_results(
            &c_resp.trace_id,
            &c_resp.ts_column,
            start_time,
            end_time,
            &merged_response,
            c_resp.file_path.clone(),
            c_resp.is_descending,
            clear_cache,
        )
        .await;
        log::info!(
            "[HTTP2_STREAM trace_id {}] Results written to file: {}, async cache task created, took: {} ms",
            c_resp.trace_id,
            c_resp.file_path,
            start.elapsed().as_millis()
        );
    }

    Ok(())
}

/// Caches the first page and returns its scan summary, taken before the write drains the results.
pub async fn write_first_page_to_cache(
    c_resp: MultiCachedQueryResponse,
    req: &Request,
    start_time: i64,
    end_time: i64,
    accumulated_results: &mut Vec<SearchResultType>,
    extract_patterns: bool,
) -> Result<(ScanStats, usize), infra::errors::Error> {
    let summary = summarize_results(accumulated_results);
    // Pattern extraction reads the results afterwards, and its time-spread sample is not a page.
    if req.query.from == 0 && !extract_patterns {
        write_results_to_cache(
            c_resp,
            start_time,
            end_time,
            accumulated_results,
            req.clear_cache,
        )
        .await?;
    }
    Ok(summary)
}

pub fn summarize_results(results: &[SearchResultType]) -> (ScanStats, usize) {
    let mut stats = ScanStats::default();
    let mut records = 0;
    for result in results {
        let (result_stats, hits) = result.stats();
        stats.add(&result_stats);
        records += hits;
    }
    (stats, records)
}

/// Handle the cached response and the deltas around it in sorted order
#[tracing::instrument(
    name = "service:search:stream_cache:handle_cache_responses_and_deltas",
    skip_all
)]
#[allow(clippy::too_many_arguments)]
pub async fn handle_cache_responses_and_deltas(
    req: &mut config::meta::search::Request,
    req_size: i64,
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    cached: CachedQueryResponse,
    mut deltas: Vec<QueryDelta>,
    accumulated_results: &mut Vec<SearchResultType>,
    user_id: &str,
    max_query_range: i64,
    remaining_query_range: i64,
    req_order_by: &OrderBy,
    fallback_order_by_col: Option<String>,
    sender: mpsc::Sender<Result<StreamResponses, infra::errors::Error>>,
    values_ctx: Option<ValuesEventContext>,
    all_streams: &str,
    started_at: i64,
    is_result_array_skip_vrl: bool,
    backup_query_fn: Option<String>,
    is_multi_stream_search: bool,
) -> Result<(), infra::errors::Error> {
    // Force set order_by to desc for dashboards & histogram
    // so that deltas are processed in the reverse order
    let search_type = req.search_type.expect("search_type is required");
    let cache_order_by = if search_type == SearchEventType::Dashboards
        || (req.query.size == -1 && search_type != SearchEventType::UI)
    {
        &OrderBy::Desc
    } else {
        req_order_by
    };
    match cache_order_by {
        OrderBy::Desc => deltas.sort_by_key(|k| std::cmp::Reverse(k.delta_start_time)),
        OrderBy::Asc => deltas.sort_by_key(|k| k.delta_start_time),
    }
    let cached_at = deltas_before_cache(&deltas, &cached, cache_order_by);

    let mut curr_res_size = 0; // number of records
    let mut remaining_query_range = remaining_query_range as f64; // hours
    let cache_duration = (cached.response_end_time - cached.response_start_time).abs(); // microseconds
    let cached_search_duration =
        cache_duration.saturating_add(max_query_range.saturating_mul(3600 * 1_000_000)); // microseconds

    log::info!(
        "[HTTP2_STREAM trace_id {trace_id}] Handling cache response and deltas, cached_search_duration: {cached_search_duration}, remaining_query_duration: {remaining_query_range}, deltas_len: {}, cache_start_time: {}, cache_end_time: {}",
        deltas.len(),
        cached.response_start_time,
        cached.response_end_time,
    );

    let steps = deltas[..cached_at]
        .iter()
        .map(Some)
        .chain(std::iter::once(None))
        .chain(deltas[cached_at..].iter().map(Some));
    for (i, step) in steps.enumerate() {
        let req_no = i + 1;
        if let Some(delta) = step {
            super::execution::process_delta(
                req,
                req_no,
                trace_id,
                org_id,
                stream_type,
                delta,
                req_size,
                accumulated_results,
                &mut curr_res_size,
                user_id,
                &mut remaining_query_range,
                cached_search_duration,
                cache_order_by,
                sender.clone(),
                values_ctx.clone(),
                is_result_array_skip_vrl,
                backup_query_fn.clone(),
                all_streams,
                is_multi_stream_search,
            )
            .await?;
        } else {
            send_cached_responses(
                req,
                trace_id,
                req_size,
                &cached,
                &mut curr_res_size,
                accumulated_results,
                fallback_order_by_col.clone(),
                cache_order_by,
                sender.clone(),
                user_id,
                org_id,
                all_streams,
                stream_type,
                started_at,
                is_result_array_skip_vrl,
                backup_query_fn.clone(),
            )
            .await?;
        }

        // Stop if reached the requested result size
        if req_size != -1 && req_size != 0 && curr_res_size >= req_size {
            log_reached_size(trace_id, req_size);
            break;
        }
    }

    Ok(())
}

/// Send cached responses to the client
#[allow(clippy::too_many_arguments)]
async fn send_cached_responses(
    req: &mut config::meta::search::Request,
    trace_id: &str,
    req_size: i64,
    cached: &CachedQueryResponse,
    curr_res_size: &mut i64,
    accumulated_results: &mut Vec<SearchResultType>,
    fallback_order_by_col: Option<String>,
    cache_order_by: &OrderBy,
    sender: mpsc::Sender<Result<StreamResponses, infra::errors::Error>>,
    user_id: &str,
    org_id: &str,
    all_streams: &str,
    stream_type: StreamType,
    started_at: i64,
    is_result_array_skip_vrl: bool,
    backup_query_fn: Option<String>,
) -> Result<(), infra::errors::Error> {
    let start_timer = Instant::now();
    log::info!(
        "[HTTP2_STREAM]: Processing cached response for trace_id: {trace_id}, cache_order_by: {cache_order_by:?}, fallback_order_by_col: {fallback_order_by_col:?}"
    );

    let mut cached = cached.clone();
    cached.cached_response.trace_id = trace_id.to_string();
    if cached.cached_response.order_by.is_none() && fallback_order_by_col.is_none() {
        cached.cached_response.order_by = Some(*cache_order_by);
    }

    // add cache hits to `curr_res_size`
    *curr_res_size += cached.cached_response.hits.len() as i64;

    // truncate hits if `curr_res_size` is greater than `req_size`
    if req_size != -1 && *curr_res_size >= req_size {
        let excess_hits = *curr_res_size - req_size;
        let total_hits = cached.cached_response.hits.len() as i64;
        if total_hits > excess_hits {
            let cache_hits: usize = (total_hits - excess_hits) as usize;
            cached.cached_response.hits.truncate(cache_hits);
            cached.cached_response.total = cache_hits;
        }
    }

    cached.cached_response = order_search_results(cached.cached_response, fallback_order_by_col);

    accumulated_results.push(SearchResultType::Cached(cached.cached_response.clone()));

    // `result_cache_ratio` for cached response is 100
    cached.cached_response.result_cache_ratio = 100;
    // `scan_size` is 0, as it is not used for cached responses
    cached.cached_response.scan_size = 0;

    // set took
    cached
        .cached_response
        .set_took(start_timer.elapsed().as_millis() as usize);
    // the stored wait belongs to the query that filled the cache
    cached.cached_response.set_wait_in_queue(0);

    log::info!(
        "[HTTP2_STREAM]: Sending cached search response for trace_id: {}, hits: {}, result_cache_ratio: {}",
        trace_id,
        cached.cached_response.hits.len(),
        cached.cached_response.result_cache_ratio,
    );

    if is_result_array_skip_vrl {
        cached.cached_response.hits = crate::cache::apply_vrl_to_response(
            backup_query_fn.clone(),
            &mut cached.cached_response,
            org_id,
            all_streams,
            trace_id,
        );
    }

    let response = StreamResponses::SearchResponse {
        results: cached.cached_response.clone(),
        streaming_aggs: false,
        streaming_id: None,
        time_offset: TimeOffset {
            start_time: cached.response_start_time,
            end_time: cached.response_end_time,
        },
    };

    if sender.send(Ok(response)).await.is_err() {
        log::warn!("[trace_id {trace_id}] Sender is closed, stop sending cached search response");
        return Ok(());
    }

    {
        let percent = super::utils::calculate_progress_percentage(
            cached.response_start_time,
            cached.response_end_time,
            req.query.start_time,
            req.query.end_time,
            cache_order_by,
        );
        if sender
            .send(Ok(StreamResponses::Progress { percent }))
            .await
            .is_err()
        {
            log::warn!("[trace_id {trace_id}] Sender is closed, stop sending progress");
            return Ok(());
        }
    }

    let num_fn = req.query.query_fn.is_some() as u16;
    let (response_time, took_wait_in_queue) = cache_hit_usage_timing(cached.cached_response.took);
    let req_stats = RequestStats {
        records: cached.cached_response.hits.len() as i64,
        response_time,
        size: cached.cached_response.scan_size as f64,
        request_body: Some(req.query.sql.clone()),
        function: req.query.query_fn.clone(),
        user_email: Some(user_id.to_string()),
        min_ts: Some(req.query.start_time),
        max_ts: Some(req.query.end_time),
        cached_ratio: Some(cached.cached_response.cached_ratio),
        search_type: req.search_type,
        search_event_context: req.search_event_context.clone(),
        trace_id: Some(trace_id.to_string()),
        took_wait_in_queue,
        work_group: None, // TODO: add work group
        result_cache_ratio: Some(cached.cached_response.result_cache_ratio),
        peak_memory_usage: cached.cached_response.peak_memory_usage,
        ..Default::default()
    };
    report_request_usage_stats(
        req_stats,
        org_id,
        all_streams,
        stream_type,
        UsageType::Search,
        num_fn,
        started_at,
    )
    .await;

    Ok(())
}

/// How many of the sorted deltas come before the cached range in output order.
fn deltas_before_cache(
    deltas: &[QueryDelta],
    cached: &CachedQueryResponse,
    order: &OrderBy,
) -> usize {
    deltas
        .iter()
        .take_while(|delta| match order {
            OrderBy::Asc => delta.delta_end_time <= cached.response_start_time,
            OrderBy::Desc => delta.delta_start_time >= cached.response_end_time,
        })
        .count()
}

fn log_reached_size(trace_id: &str, req_size: i64) {
    #[allow(unused_mut)]
    let mut search_role = "leader".to_string();
    #[cfg(feature = "enterprise")]
    if get_o2_config().super_cluster.enabled {
        search_role = "super".to_string();
    }
    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[HTTP2_STREAM trace_id {trace_id}] Reached requested result size: {req_size}, stopping search",
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("handle cache response and deltas".to_string())
                .desc(format!(
                    "Reached requested result size: {req_size}, stopping search"
                ))
                .search_role(search_role)
                .build()
        )
    );
}

/// Usage timing for a cache hit: `took_ms` in milliseconds, and 0 queue wait because the
/// cached `wait_in_queue` belongs to the query that filled the cache.
fn cache_hit_usage_timing(took_ms: usize) -> (f64, Option<usize>) {
    (took_ms as f64, Some(0))
}

#[cfg(test)]
mod tests {
    use config::{
        meta::{
            search::{Request, Response},
            sql::OrderBy,
        },
        utils::json,
    };
    use search::{CachedQueryResponse, MultiCachedQueryResponse, QueryDelta, SearchResultType};

    use super::{deltas_before_cache, write_first_page_to_cache};

    /// Test helper to create a mock CachedQueryResponse
    fn create_mock_cached_response(start_time: i64, end_time: i64) -> CachedQueryResponse {
        CachedQueryResponse {
            cached_response: Response::default(),
            response_start_time: start_time,
            response_end_time: end_time,
        }
    }

    #[test]
    fn test_deltas_before_cache_follow_output_order() {
        let cached = create_mock_cached_response(200, 300);
        let delta = |start, end| QueryDelta {
            delta_start_time: start,
            delta_end_time: end,
        };
        let asc = [delta(100, 200), delta(300, 400)];
        assert_eq!(deltas_before_cache(&asc, &cached, &OrderBy::Asc), 1);
        let desc = [delta(300, 400), delta(100, 200)];
        assert_eq!(deltas_before_cache(&desc, &cached, &OrderBy::Desc), 1);
        assert_eq!(
            deltas_before_cache(&[delta(300, 400)], &cached, &OrderBy::Asc),
            0
        );
        assert_eq!(deltas_before_cache(&[], &cached, &OrderBy::Desc), 0);
    }

    fn search_result(hits: usize, scan_records: usize) -> SearchResultType {
        SearchResultType::Search(Response {
            hits: (0..hits)
                .map(|i| json::json!({ "_timestamp": i, "log": "line" }))
                .collect(),
            scan_records,
            ..Default::default()
        })
    }

    #[tokio::test]
    async fn test_first_page_cache_write_keeps_results_for_pattern_extraction() {
        let mut results = vec![search_result(3, 30), search_result(2, 20)];
        let (_, hits) = write_first_page_to_cache(
            MultiCachedQueryResponse::default(),
            &Request::default(),
            0,
            1,
            &mut results,
            true,
        )
        .await
        .unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(hits, 5);
    }

    #[tokio::test]
    async fn test_first_page_cache_write_summarizes_results_it_consumes() {
        let mut results = vec![search_result(3, 30), search_result(2, 20)];
        let (stats, hits) = write_first_page_to_cache(
            MultiCachedQueryResponse::default(),
            &Request::default(),
            0,
            1,
            &mut results,
            false,
        )
        .await
        .unwrap();
        assert_eq!(hits, 5);
        assert_eq!(stats.records, 50);
    }

    #[tokio::test]
    async fn test_later_page_skips_cache_write() {
        let mut req = Request::default();
        req.query.from = 50;
        let mut results = vec![search_result(3, 30)];
        let (_, hits) = write_first_page_to_cache(
            MultiCachedQueryResponse::default(),
            &req,
            0,
            1,
            &mut results,
            false,
        )
        .await
        .unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(hits, 3);
    }

    #[test]
    fn test_cache_hit_usage_timing_reports_seconds_and_no_queue_wait() {
        use super::cache_hit_usage_timing;

        let (response_time, took_wait_in_queue) = cache_hit_usage_timing(40);
        assert!((response_time - 40.0).abs() < f64::EPSILON);
        assert_eq!(took_wait_in_queue, Some(0));

        let (response_time, _) = cache_hit_usage_timing(5185);
        assert!((response_time - 5185.0).abs() < 1e-9);

        assert_eq!(cache_hit_usage_timing(0), (0.0, Some(0)));
    }
}
