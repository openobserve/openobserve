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

use ::search::{SearchResultType, datafusion::physical_plan::streaming_aggs_exec};
use common::utils::http::get_work_group;
use config::{
    meta::{
        search::{
            PARTIAL_ERROR_RESPONSE_MESSAGE, Response, SearchEventType, SearchPartitionRequest,
            SearchPartitionResponse, StreamResponses, TimeOffset,
        },
        sql::OrderBy,
        stream::StreamType,
    },
    utils::sql::is_explain_query,
};
use log;
use tracing::Instrument;
use usage_reporting::http_report_metrics;

use super::{
    StreamCtx,
    sorting::order_search_results,
    utils::{calculate_progress_percentage, get_top_k_values},
};
use crate as SearchService;

/// Size and range accounting shared by every window one streaming page searches.
pub(crate) struct PageState {
    /// Rows the page asks for; -1 is unlimited.
    pub(crate) req_size: i64,
    pub(crate) curr_res_size: i64,
    /// Pagination restarts at the first partition and skips `from` rows across partitions.
    hits_to_skip: i64,
    /// The page window and its scan order, for progress events.
    window: (i64, i64),
    pub(crate) order: OrderBy,
    /// Partition trace ids carry a number unless the page is one partition.
    pub(crate) numbered: bool,
    partitions_run: usize,
    pub(crate) range_budget: Option<RangeBudget>,
}

impl PageState {
    pub(crate) fn new(req: &config::meta::search::Request, req_order_by: OrderBy) -> Self {
        // EXPLAIN hits are plan rows, which the requested result size must not cap.
        let req_size = if is_explain_query(&req.query.sql) {
            -1
        } else {
            req.query.size
        };
        let order = if partitions_newest_first(req) {
            OrderBy::Desc
        } else {
            req_order_by
        };
        Self {
            req_size,
            curr_res_size: 0,
            hits_to_skip: req.query.from,
            window: (req.query.start_time, req.query.end_time),
            order,
            numbered: false,
            partitions_run: 0,
            range_budget: None,
        }
    }

    /// Rows a partition still has to fetch: the requested ones plus those still to skip.
    pub(crate) fn rows_to_fetch(&self, size: i64, streaming_aggs: bool) -> i64 {
        if size <= 0 {
            return size;
        }

        let left = if self.req_size != -1 && !streaming_aggs {
            size - self.curr_res_size
        } else {
            size
        };
        left + self.hits_to_skip
    }

    pub(crate) fn is_full(&self) -> bool {
        self.req_size > 0 && self.curr_res_size >= self.req_size
    }

    pub(crate) fn budget_spent(&self) -> bool {
        self.range_budget.as_ref().is_some_and(|b| b.hours <= 0.0)
    }
}

/// Hours of uncached data a page around a cached range may still scan.
pub(crate) struct RangeBudget {
    pub(crate) hours: f64,
    /// The window reported as searched once the budget runs out.
    pub(crate) partial_window: (i64, i64),
}

/// Searches the request window without the result cache, cut to the stream's max query range.
pub(crate) async fn search_uncached(
    ctx: &StreamCtx,
    req: &mut config::meta::search::Request,
    req_order_by: OrderBy,
    max_query_range: i64, // hours
    accumulated_results: &mut Vec<SearchResultType>,
) -> Result<(), infra::errors::Error> {
    let trace_id = ctx.trace_id.as_str();
    // Enrichment tables have no retention and must be searched in full.
    let mut range_error = String::new();
    if ctx.stream_type != StreamType::EnrichmentTables
        && let Some(clamped) = config::utils::query_range::clamp_start_time(
            req.query.start_time,
            req.query.end_time,
            max_query_range,
        )
    {
        req.query.start_time = clamped;
        log::info!(
            "[HTTP2_STREAM trace_id {trace_id}] Query duration is modified due to query range restriction of {max_query_range} hours, new start_time: {}",
            req.query.start_time
        );
        range_error = format!(
            "Query duration is modified due to query range restriction of {max_query_range} hours"
        );
    }

    let mut page = PageState::new(req, req_order_by);
    search_window(ctx, req, &mut page, &range_error, accumulated_results).await
}

/// Searches `req`'s window partition by partition, streaming each result, until the page is full.
#[tracing::instrument(name = "service:search:stream_execution:search_window", skip_all)]
pub(crate) async fn search_window(
    ctx: &StreamCtx,
    req: &config::meta::search::Request,
    page: &mut PageState,
    range_error: &str,
    accumulated_results: &mut Vec<SearchResultType>,
) -> Result<(), infra::errors::Error> {
    let trace_id = ctx.trace_id.as_str();
    let mut req = req.clone();
    let partition_resp =
        get_partitions(trace_id, &ctx.org_id, ctx.stream_type, &req, &ctx.user_id).await?;
    let mut partitions = partition_resp.partitions;
    let is_streaming_aggs = partition_resp.streaming_aggs;
    if is_streaming_aggs {
        req.query.streaming_output = true;
        req.query.streaming_id = partition_resp.streaming_id.clone();
        log::info!(
            "[HTTP2_STREAM trace_id {trace_id}] streaming aggs, streaming_id: {:?}",
            partition_resp.streaming_id
        );
    }
    if partitions_newest_first(&req) {
        partitions.sort_by(|a, b| b[0].cmp(&a[0]));
    }
    log::info!(
        "[HTTP2_STREAM trace_id {trace_id}] Found {} partitions: {partitions:?}",
        partitions.len(),
    );

    let partition_num = partitions.len();
    for (idx, &[start_time, end_time]) in partitions.iter().enumerate() {
        let mut req = req.clone();
        req.query.start_time = start_time;
        req.query.end_time = end_time;
        req.query.streaming_slice_only &= is_streaming_aggs && idx + 1 != partition_num;
        // fetch the rows still to skip plus the requested ones, from the partition start
        req.query.size = page.rows_to_fetch(req.query.size, is_streaming_aggs);
        req.query.from = 0;

        let trace_id = if !page.numbered && partition_num == 1 {
            trace_id.to_string()
        } else {
            format!("{trace_id}-{}", page.partitions_run)
        };
        page.partitions_run += 1;

        let start_timer = Instant::now();
        let mut search_res = run_partition(ctx, &trace_id, &req).await?;

        let mut total_hits = search_res.total as i64;
        let skip_hits = std::cmp::min(page.hits_to_skip, total_hits);
        if skip_hits > 0 {
            search_res.hits = search_res.hits[skip_hits as usize..].to_vec();
            search_res.total = search_res.hits.len();
            search_res.size = search_res.total as i64;
            total_hits = search_res.total as i64;
            page.hits_to_skip -= skip_hits;
        }

        if !is_streaming_aggs {
            page.curr_res_size += total_hits;
            if page.req_size > 0 && page.curr_res_size >= page.req_size {
                let allowed = (page.req_size - (page.curr_res_size - total_hits)) as usize;
                search_res.hits.truncate(allowed);
                search_res.total = search_res.hits.len();
            }
        }

        search_res = order_search_results(search_res, ctx.fallback_order_by_col.clone());
        search_res.set_took(start_timer.elapsed().as_millis() as usize);
        apply_range_warning(&mut search_res, range_error, page.window.0, page.window.1);
        if let Some(budget) = page.range_budget.as_mut() {
            budget.hours -= (end_time - start_time) as f64 / 3_600_000_000.0;
        }

        // Streaming aggs: only the last partition carries the merged result.
        if !is_streaming_aggs || idx + 1 == partition_num {
            accumulated_results.push(SearchResultType::Search(search_res.clone()));
        }

        let mut search_res = values_top_k(ctx, &req, search_res, idx).await?;
        ctx.apply_result_array_vrl(&mut search_res, &trace_id);
        let (order_by, order_by_metadata) =
            (search_res.order_by, search_res.order_by_metadata.clone());

        let response = StreamResponses::SearchResponse {
            results: search_res,
            streaming_aggs: is_streaming_aggs,
            streaming_id: partition_resp.streaming_id.clone(),
            time_offset: TimeOffset {
                start_time,
                end_time,
            },
        };
        if ctx.sender.send(Ok(response)).await.is_err() {
            log::warn!("[trace_id {trace_id}] Sender is closed, stop sending response");
            return Ok(());
        }

        if let Some(budget) = page.range_budget.as_ref().filter(|b| b.hours <= 0.0) {
            log::info!(
                "[HTTP2_STREAM trace_id {trace_id}] Remaining query range is less than 0, stopping search",
            );
            let (new_start_time, new_end_time) = budget.partial_window;
            let _ = send_partial_search_resp(
                ctx,
                &trace_id,
                "reached max query range limit",
                new_start_time,
                new_end_time,
                order_by,
                order_by_metadata,
                is_streaming_aggs,
            )
            .await;
            break;
        }

        let percent = calculate_progress_percentage(
            start_time,
            end_time,
            page.window.0,
            page.window.1,
            &page.order,
        );
        if ctx
            .sender
            .send(Ok(StreamResponses::Progress { percent }))
            .await
            .is_err()
        {
            log::warn!("[trace_id {trace_id}] Sender is closed, stop sending progress");
            return Ok(());
        }

        // Never true under streaming aggs, whose rows only count once the last partition merges.
        if page.is_full() {
            log::info!(
                "[HTTP2_STREAM trace_id {trace_id}] Reached requested result size ({}), stopping search",
                page.req_size
            );
            break;
        }
    }

    if is_streaming_aggs && let Some(streaming_id) = &partition_resp.streaming_id {
        streaming_aggs_exec::registry::remove_cache(streaming_id)
    }
    Ok(())
}

/// Marks `res` partial when the stream's max query range shortened the window.
pub(crate) fn apply_range_warning(
    res: &mut Response,
    range_error: &str,
    new_start: i64,
    new_end: i64,
) {
    if range_error.is_empty() {
        return;
    }
    res.is_partial = true;
    res.function_error.push(range_error.to_string());
    res.new_start_time = Some(new_start);
    res.new_end_time = Some(new_end);
}

/// Get partitions for search
pub async fn get_partitions(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    req: &config::meta::search::Request,
    user_id: &str,
) -> Result<SearchPartitionResponse, infra::errors::Error> {
    let search_partition_req = SearchPartitionRequest {
        sql: req.query.sql.clone(),
        start_time: req.query.start_time,
        end_time: req.query.end_time,
        encoding: req.encoding,
        regions: req.regions.clone(),
        clusters: req.clusters.clone(),
        // vrl is not required for _search_partition
        query_fn: Default::default(),
        streaming_output: true,
        histogram_interval: req.query.histogram_interval,
        search_type: req.search_type,
        timezone: req.query.timezone.clone(),
        raw_streams: req.raw_streams.clone(),
    };

    let res = SearchService::search_partition(
        trace_id,
        org_id,
        Some(user_id),
        stream_type,
        &search_partition_req,
        false,
        req.use_cache,
    )
    .instrument(tracing::info_span!(
        "src::service::search::stream_execution::get_partitions"
    ))
    .await?;

    Ok(res)
}

/// Dashboards and non-UI searches without a size limit stream the newest partition first.
pub(super) fn partitions_newest_first(req: &config::meta::search::Request) -> bool {
    let search_type = req.search_type.expect("populate search_type");
    search_type == SearchEventType::Dashboards
        || (req.query.size == -1 && search_type != SearchEventType::UI)
}

/// Runs one partition and writes its usage row; the pipeline owns the result cache.
async fn run_partition(
    ctx: &StreamCtx,
    trace_id: &str,
    req: &config::meta::search::Request,
) -> Result<Response, infra::errors::Error> {
    let start = Instant::now();
    let mut res = SearchService::search_with_usage(
        trace_id,
        &ctx.org_id,
        ctx.stream_type,
        Some(ctx.user_id.clone()),
        req,
        SearchService::UsageReport::Always,
    )
    .await?;
    let search_type = req.search_type.map(|t| t.to_string()).unwrap_or_default();
    let work_group = get_work_group(vec![res.work_group.clone()]).unwrap_or_default();
    http_report_metrics(
        start,
        &ctx.org_id,
        ctx.stream_type,
        "200",
        "_search",
        &search_type,
        &work_group,
    );
    res.set_trace_id(trace_id.to_string());
    crate::cache::add_partial_error_message(&mut res);
    res.is_histogram_eligible = ctx.is_histogram_eligible;
    Ok(res)
}

/// Send a partial search response
#[allow(clippy::too_many_arguments)]
async fn send_partial_search_resp(
    ctx: &StreamCtx,
    trace_id: &str,
    error: &str,
    new_start_time: i64,
    new_end_time: i64,
    order_by: Option<OrderBy>,
    order_by_metadata: Vec<(String, OrderBy)>,
    is_streaming_aggs: bool,
) -> Result<(), infra::errors::Error> {
    let error = if error.is_empty() {
        PARTIAL_ERROR_RESPONSE_MESSAGE.to_string()
    } else {
        format!("{PARTIAL_ERROR_RESPONSE_MESSAGE} \n {error}")
    };
    let mut s_resp = Response {
        is_partial: true,
        function_error: vec![error],
        new_start_time: Some(new_start_time),
        new_end_time: Some(new_end_time),
        order_by,
        order_by_metadata,
        trace_id: trace_id.to_string(),
        ..Default::default()
    };
    ctx.apply_result_array_vrl(&mut s_resp, trace_id);

    let response = StreamResponses::SearchResponse {
        results: s_resp,
        streaming_aggs: is_streaming_aggs,
        streaming_id: None,
        time_offset: TimeOffset {
            start_time: new_start_time,
            end_time: new_end_time,
        },
    };
    log::info!(
        "[HTTP2_STREAM]: trace_id: {trace_id} Sending partial search response for {} {}",
        ctx.all_streams,
        ctx.stream_type
    );

    if ctx.sender.send(Ok(response)).await.is_err() {
        log::warn!("[trace_id {trace_id}] Sender is closed, stop sending partial search response");
        return Ok(());
    }

    Ok(())
}

/// Reshapes a `_values` partition's GROUP BY rows into its top values; other searches pass through.
async fn values_top_k(
    ctx: &StreamCtx,
    req: &config::meta::search::Request,
    mut res: Response,
    idx: usize,
) -> Result<Response, infra::errors::Error> {
    let Some(values_ctx) = ctx
        .values_ctx
        .as_ref()
        .filter(|_| req.search_type == Some(SearchEventType::Values))
    else {
        return Ok(res);
    };
    let span = tracing::info_span!(
        "src::service::search::stream_execution::get_top_k_values",
        org_id = %ctx.org_id,
    );
    let instant = Instant::now();
    let field = values_ctx.field.clone();
    let top_k = values_ctx.top_k.unwrap_or(10);
    let no_count = values_ctx.no_count;
    let hits = std::mem::take(&mut res.hits);
    let (top_k_values, hit_count) =
        tokio::task::spawn_blocking(move || get_top_k_values(&hits, &field, top_k, no_count))
            .instrument(span)
            .await
            .unwrap()?;
    res.total = hit_count as usize;
    res.hits = top_k_values;
    log::debug!(
        "Top k values for partition {idx} took {:?}",
        instant.elapsed()
    );
    Ok(res)
}

#[cfg(test)]
mod tests {
    use config::meta::sql::OrderBy;
    use tokio::sync::mpsc;

    use super::*;

    fn slice_with(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            ..Default::default()
        }
    }

    fn page_state(size: i64, from: i64) -> PageState {
        let mut req = config::meta::search::Request::default();
        req.query.sql = "SELECT * FROM t".to_string();
        req.query.size = size;
        req.query.from = from;
        req.search_type = Some(SearchEventType::UI);
        PageState::new(&req, OrderBy::Desc)
    }

    #[test]
    fn unlimited_page_keeps_fetching_across_partitions() {
        let mut page = page_state(config::QUERY_WITH_NO_LIMIT, 3);
        assert_eq!(
            page.rows_to_fetch(config::QUERY_WITH_NO_LIMIT, false),
            config::QUERY_WITH_NO_LIMIT
        );
        assert_eq!(
            page.rows_to_fetch(config::QUERY_WITH_NO_LIMIT, true),
            config::QUERY_WITH_NO_LIMIT
        );

        page.curr_res_size = 50;
        assert!(!page.is_full());
        assert_eq!(
            page.rows_to_fetch(config::QUERY_WITH_NO_LIMIT, false),
            config::QUERY_WITH_NO_LIMIT
        );
    }

    #[test]
    fn default_limit_sizes_survive_offsets_and_partitions() {
        for size in [-998, -1, 0] {
            let mut page = page_state(size, 3);
            page.curr_res_size = 5;
            assert_eq!(page.rows_to_fetch(size, false), size);
            assert!(!page.is_full());
        }
    }

    #[test]
    fn positive_page_fetches_rest_plus_skip_and_fills() {
        let mut page = page_state(10, 3);
        assert_eq!(page.rows_to_fetch(10, false), 13);
        page.hits_to_skip = 0;
        page.curr_res_size = 4;
        assert_eq!(page.rows_to_fetch(10, false), 6);
        assert_eq!(page.rows_to_fetch(10, true), 10);
        page.curr_res_size = 10;
        assert!(page.is_full());
    }

    #[test]
    fn test_apply_range_warning_marks_partial() {
        let mut r = slice_with(1);
        apply_range_warning(&mut r, "clamped", 5, 9);
        assert!(r.is_partial);
        assert_eq!(r.function_error, vec!["clamped".to_string()]);
        assert_eq!((r.new_start_time, r.new_end_time), (Some(5), Some(9)));
    }

    #[test]
    fn test_apply_range_warning_noop_without_range_error() {
        let mut r = slice_with(1);
        apply_range_warning(&mut r, "", 5, 9);
        assert!(!r.is_partial && r.function_error.is_empty() && r.new_start_time.is_none());
    }

    fn test_ctx(sender: mpsc::Sender<Result<StreamResponses, infra::errors::Error>>) -> StreamCtx {
        StreamCtx {
            trace_id: "test-123".to_string(),
            org_id: "test-org".to_string(),
            user_id: "test-user".to_string(),
            stream_type: StreamType::Logs,
            all_streams: "test-stream".to_string(),
            sender,
            values_ctx: None,
            fallback_order_by_col: None,
            result_array_vrl: None,
            is_histogram_eligible: None,
        }
    }

    #[tokio::test]
    async fn test_send_partial_search_resp_success() {
        let (tx, mut rx) = mpsc::channel(10);

        let result = send_partial_search_resp(
            &test_ctx(tx),
            "test-123",
            "Test error",
            1000,
            2000,
            Some(OrderBy::Desc),
            vec![("field".to_string(), OrderBy::Asc)],
            false,
        )
        .await;

        assert!(result.is_ok());

        // Check that response was sent
        let response = rx.recv().await.unwrap().unwrap();
        match response {
            StreamResponses::SearchResponse { results, .. } => {
                assert!(results.is_partial);
                // The error message gets formatted with PARTIAL_ERROR_RESPONSE_MESSAGE
                let expected_error = format!("{PARTIAL_ERROR_RESPONSE_MESSAGE} \n Test error");
                assert!(results.function_error.contains(&expected_error));
                assert_eq!(results.new_start_time, Some(1000));
                assert_eq!(results.new_end_time, Some(2000));
            }
            _ => panic!("Expected SearchResponse"),
        }
    }

    #[tokio::test]
    async fn test_send_partial_search_resp_empty_error() {
        let (tx, mut rx) = mpsc::channel(10);

        let result = send_partial_search_resp(
            &test_ctx(tx),
            "test-123",
            "",
            1000,
            2000,
            Some(OrderBy::Desc),
            vec![],
            false,
        )
        .await;

        assert!(result.is_ok());

        let response = rx.recv().await.unwrap().unwrap();
        match response {
            StreamResponses::SearchResponse { results, .. } => {
                assert!(
                    results
                        .function_error
                        .iter()
                        .any(|i: &String| i == PARTIAL_ERROR_RESPONSE_MESSAGE)
                );
            }
            _ => panic!("Expected SearchResponse"),
        }
    }

    #[tokio::test]
    async fn test_send_partial_search_resp_sender_closed() {
        let (tx, _rx) = mpsc::channel(1);
        drop(_rx); // Close the receiver

        let result = send_partial_search_resp(
            &test_ctx(tx),
            "test-123",
            "Test error",
            1000,
            2000,
            None,
            vec![],
            false,
        )
        .await;

        // Should not panic, should return Ok
        assert!(result.is_ok());
    }
}
