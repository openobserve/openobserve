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

use ::search::{CachedQueryResponse, MultiCachedQueryResponse, QueryDelta, SearchResultType};
use config::meta::{
    search::{Request, Response, ScanStats},
    self_reporting::usage::{RequestStats, UsageType},
    sql::OrderBy,
};
use log;
use usage_reporting::report_request_usage_stats;

use super::StreamCtx;
use crate::cache;

/// Write accumulated search results to cache
#[tracing::instrument(name = "service:search:stream_cache:write_results_to_cache", skip_all)]
pub(crate) async fn write_results_to_cache(
    c_resp: MultiCachedQueryResponse,
    start_time: i64,
    end_time: i64,
    accumulated_results: Vec<SearchResultType>,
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

    for result in accumulated_results {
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

pub(crate) fn summarize_results(results: &[SearchResultType]) -> (ScanStats, usize) {
    let mut stats = ScanStats::default();
    let mut records = 0;
    for result in results {
        let (result_stats, hits) = result.stats();
        stats.add(&result_stats);
        records += hits;
    }
    (stats, records)
}

/// Writes the usage row of a cache hit streamed as `cached`.
pub(crate) async fn report_cache_hit_usage(
    ctx: &StreamCtx,
    req: &Request,
    cached: &Response,
    started_at: i64,
) {
    let trace_id = ctx.trace_id.as_str();
    let num_fn = req.query.query_fn.is_some() as u16;
    let (response_time, took_wait_in_queue) = cache_hit_usage_timing(cached.took);
    let req_stats = RequestStats {
        records: cached.hits.len() as i64,
        response_time,
        size: cached.scan_size as f64,
        request_body: Some(req.query.sql.clone()),
        function: req.query.query_fn.clone(),
        user_email: Some(ctx.user_id.clone()),
        min_ts: Some(req.query.start_time),
        max_ts: Some(req.query.end_time),
        cached_ratio: Some(cached.cached_ratio),
        search_type: req.search_type,
        search_event_context: req.search_event_context.clone(),
        trace_id: Some(trace_id.to_string()),
        took_wait_in_queue,
        work_group: None, // TODO: add work group
        result_cache_ratio: Some(cached.result_cache_ratio),
        dashboard_info: ctx.dashboard_info.clone(),
        peak_memory_usage: cached.peak_memory_usage,
        ..Default::default()
    };
    report_request_usage_stats(
        req_stats,
        &ctx.org_id,
        &ctx.all_streams,
        ctx.stream_type,
        UsageType::Search,
        num_fn,
        started_at,
    )
    .await;
}

/// How many of the sorted deltas come before the cached range in output order.
pub(crate) fn deltas_before_cache(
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

/// Usage timing for a cache hit: `took_ms` in milliseconds, and 0 queue wait because the
/// cached `wait_in_queue` belongs to the query that filled the cache.
fn cache_hit_usage_timing(took_ms: usize) -> (f64, Option<usize>) {
    (took_ms as f64, Some(0))
}

#[cfg(test)]
mod tests {
    use config::meta::{search::Response, sql::OrderBy};
    use search::{CachedQueryResponse, QueryDelta};

    use super::deltas_before_cache;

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
