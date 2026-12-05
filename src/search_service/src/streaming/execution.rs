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

use ::search::{
    CachedQueryResponse, QueryDelta, SearchResultType,
    datafusion::physical_plan::streaming_aggs_exec,
};
use common::utils::http::get_work_group;
use config::{
    cluster::LOCAL_NODE,
    meta::{
        search::{
            PARTIAL_ERROR_RESPONSE_MESSAGE, Request, Response, SearchPartitionRequest,
            SearchPartitionResponse, TimeOffset,
        },
        sql::OrderBy,
        stream::StreamType,
    },
    utils::time::hour_micros,
};
use log;
use tracing::Instrument;
use usage_reporting::http_report_metrics;

use super::{
    StreamCtx,
    cache::{deltas_before_cache, report_cache_hit_usage},
    page::{PageState, RangeBudget, partitions_newest_first},
    sorting::order_search_results,
    utils::{calculate_progress_percentage, search_role},
};
use crate::{
    self as SearchService,
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
};

/// One streaming page: the steps it runs in output order and the results it collects.
pub(crate) struct StreamRun<'a> {
    ctx: &'a StreamCtx,
    req: Request,
    page: PageState,
    steps: Vec<Step>,
    /// What the result cache stores and the summary counts, taken before each page's VRL.
    results: Vec<SearchResultType>,
    started_at: i64,
}

impl<'a> StreamRun<'a> {
    /// Searches the request window, cut to the stream's max query range, without the result cache.
    pub(crate) fn uncached(
        ctx: &'a StreamCtx,
        req: &Request,
        scan_order: OrderBy,
        max_query_range: i64, // hours
        started_at: i64,
    ) -> Self {
        let mut req = req.clone();
        let mut range_warning = None;
        if let Some(clamped) = config::utils::query_range::clamp_start_time(
            req.query.start_time,
            req.query.end_time,
            max_query_range,
        ) {
            req.query.start_time = clamped;
            log::info!(
                "[HTTP2_STREAM trace_id {}] Query duration is modified due to query range restriction of {max_query_range} hours, new start_time: {clamped}",
                ctx.trace_id
            );
            range_warning = Some(format!(
                "Query duration is modified due to query range restriction of {max_query_range} hours"
            ));
        }
        let mut page = PageState::new(&req, scan_order);
        page.range_warning = range_warning;
        let steps = vec![Step::Window(req.query.start_time, req.query.end_time)];
        Self::new(ctx, req, page, steps, started_at)
    }

    /// Streams the cached hits and searches the uncached deltas around them, in output order.
    /// Cached hours are free; the deltas share the max query range.
    pub(crate) fn around_cache(
        ctx: &'a StreamCtx,
        req: &Request,
        scan_order: OrderBy,
        cached: CachedQueryResponse,
        mut deltas: Vec<QueryDelta>,
        max_query_range: i64, // hours
        started_at: i64,
    ) -> Self {
        let mut page = PageState::new(req, scan_order);
        page.numbered = true;
        match page.order {
            OrderBy::Desc => deltas.sort_by_key(|k| std::cmp::Reverse(k.delta_start_time)),
            OrderBy::Asc => deltas.sort_by_key(|k| k.delta_start_time),
        }
        // An unlimited range (0) may scan the whole window.
        let (start_time, end_time) = (req.query.start_time, req.query.end_time);
        let hours = if max_query_range == 0 {
            (end_time - start_time) / hour_micros(1) + 1
        } else {
            max_query_range
        };
        let cache_duration = (cached.response_end_time - cached.response_start_time).abs();
        let searched =
            cache_duration.saturating_add(max_query_range.saturating_mul(hour_micros(1)));
        page.range_budget = Some(RangeBudget {
            hours: hours as f64,
            partial_window: (end_time - searched, end_time),
        });
        log::info!(
            "[HTTP2_STREAM trace_id {}] Searching around cache {} - {}, deltas: {deltas:?}, range budget: {hours} hours",
            ctx.trace_id,
            cached.response_start_time,
            cached.response_end_time,
        );

        let cached_at = deltas_before_cache(&deltas, &cached, &page.order);
        let window = |d: &QueryDelta| Step::Window(d.delta_start_time, d.delta_end_time);
        let mut steps: Vec<Step> = deltas[..cached_at].iter().map(window).collect();
        steps.push(Step::Cached(Box::new(cached)));
        steps.extend(deltas[cached_at..].iter().map(window));
        Self::new(ctx, req.clone(), page, steps, started_at)
    }

    /// Runs the steps until the page is full and returns the results collected.
    pub(crate) async fn run(mut self) -> Result<Vec<SearchResultType>, infra::errors::Error> {
        for step in std::mem::take(&mut self.steps) {
            match step {
                Step::Window(..) if self.page.budget_spent() => {}
                Step::Window(start_time, end_time) => {
                    self.search_window(start_time, end_time).await?
                }
                Step::Cached(cached) => self.send_cached(*cached).await,
            }
            if self.page.is_full() {
                log_reached_size(&self.ctx.trace_id, self.page.req_size);
                break;
            }
        }
        Ok(self.results)
    }

    fn new(
        ctx: &'a StreamCtx,
        req: Request,
        page: PageState,
        steps: Vec<Step>,
        started_at: i64,
    ) -> Self {
        Self {
            ctx,
            req,
            page,
            steps,
            results: Vec::new(),
            started_at,
        }
    }

    /// Searches one window partition by partition, streaming each result, until the page is full.
    #[tracing::instrument(name = "service:search:stream_execution:search_window", skip_all)]
    async fn search_window(
        &mut self,
        start_time: i64,
        end_time: i64,
    ) -> Result<(), infra::errors::Error> {
        let ctx = self.ctx;
        let mut req = self.req.clone();
        req.query.start_time = start_time;
        req.query.end_time = end_time;
        let partition_resp = get_partitions(
            &ctx.trace_id,
            &ctx.org_id,
            ctx.stream_type,
            &req,
            &ctx.user_id,
        )
        .await?;
        let streaming_aggs = partition_resp.streaming_aggs;
        if streaming_aggs {
            req.query.streaming_output = true;
            req.query.streaming_id = partition_resp.streaming_id.clone();
        }
        let mut partitions = partition_resp.partitions;
        if partitions_newest_first(&req) {
            partitions.sort_by(|a, b| b[0].cmp(&a[0]));
        }
        log::info!(
            "[HTTP2_STREAM trace_id {}] Found {} partitions: {partitions:?}, streaming aggs: {streaming_aggs}",
            ctx.trace_id,
            partitions.len(),
        );

        let partition_num = partitions.len();
        for (idx, &[start_time, end_time]) in partitions.iter().enumerate() {
            let last = idx + 1 == partition_num;
            let mut part_req = req.clone();
            part_req.query.start_time = start_time;
            part_req.query.end_time = end_time;
            part_req.query.streaming_slice_only &= streaming_aggs && !last;
            part_req.query.size = self.page.rows_to_fetch(req.query.size, streaming_aggs);
            part_req.query.from = 0;
            let trace_id = self.partition_trace_id(partition_num);

            let start_timer = Instant::now();
            let mut res = run_partition(ctx, &trace_id, &part_req).await?;
            self.page.skip(&mut res);
            if !streaming_aggs {
                let rows = res.total as i64;
                self.page.count(&mut res, rows);
            }
            res = order_search_results(res, ctx.fallback_order_by_col.clone());
            res.set_took(start_timer.elapsed().as_millis() as usize);
            if let Some(warning) = &self.page.range_warning {
                apply_range_warning(&mut res, warning, self.page.window.0, self.page.window.1);
            }
            if let Some(budget) = self.page.range_budget.as_mut() {
                budget.hours -= (end_time - start_time) as f64 / 3_600_000_000.0;
            }
            // Streaming aggs: only the last partition carries the merged result.
            if !streaming_aggs || last {
                self.results.push(SearchResultType::Search(res.clone()));
            }

            let notice = range_notice(&trace_id, &res);
            let time_offset = TimeOffset {
                start_time,
                end_time,
            };
            let streaming_id = partition_resp.streaming_id.clone();
            if !ctx
                .emit
                .page(res, streaming_aggs, streaming_id, time_offset)
                .await
            {
                return Ok(());
            }
            if let Some(budget) = self.page.range_budget.as_ref().filter(|b| b.hours <= 0.0) {
                log::info!(
                    "[HTTP2_STREAM trace_id {trace_id}] Remaining query range is less than 0, stopping search",
                );
                let (start_time, end_time) = budget.partial_window;
                let window = TimeOffset {
                    start_time,
                    end_time,
                };
                ctx.emit
                    .page(notice(start_time, end_time), streaming_aggs, None, window)
                    .await;
                break;
            }
            let (window_start, window_end) = self.page.window;
            let percent = calculate_progress_percentage(
                start_time,
                end_time,
                window_start,
                window_end,
                &self.page.order,
            );
            if !ctx.emit.progress(percent).await {
                return Ok(());
            }
            if self.page.is_full() {
                break;
            }
        }

        if streaming_aggs && let Some(streaming_id) = &partition_resp.streaming_id {
            streaming_aggs_exec::registry::remove_cache(streaming_id)
        }
        Ok(())
    }

    /// Streams the cached hits as one page and writes the cache hit's usage row.
    async fn send_cached(&mut self, mut cached: CachedQueryResponse) {
        let ctx = self.ctx;
        let start_timer = Instant::now();
        let res = &mut cached.cached_response;
        res.trace_id = ctx.trace_id.clone();
        if res.order_by.is_none() && ctx.fallback_order_by_col.is_none() {
            res.order_by = Some(self.page.order);
        }
        let rows = res.hits.len() as i64;
        self.page.count(res, rows);
        *res = order_search_results(std::mem::take(res), ctx.fallback_order_by_col.clone());
        self.results.push(SearchResultType::Cached(res.clone()));

        // A cache hit scans nothing, and its stored wait belongs to the query that filled it.
        res.result_cache_ratio = 100;
        res.scan_size = 0;
        res.set_took(start_timer.elapsed().as_millis() as usize);
        res.set_wait_in_queue(0);
        log::info!(
            "[HTTP2_STREAM trace_id {}] Sending cached search response, hits: {}",
            ctx.trace_id,
            res.hits.len(),
        );

        let time_offset = TimeOffset {
            start_time: cached.response_start_time,
            end_time: cached.response_end_time,
        };
        let page = cached.cached_response.clone();
        if !ctx.emit.page(page, false, None, time_offset).await {
            return;
        }
        let percent = calculate_progress_percentage(
            cached.response_start_time,
            cached.response_end_time,
            self.req.query.start_time,
            self.req.query.end_time,
            &self.page.order,
        );
        if !ctx.emit.progress(percent).await {
            return;
        }
        report_cache_hit_usage(ctx, &self.req, &cached.cached_response, self.started_at).await;
    }

    fn partition_trace_id(&mut self, partition_num: usize) -> String {
        let trace_id = &self.ctx.trace_id;
        let numbered = self.page.numbered || partition_num != 1;
        let id = if numbered {
            format!("{trace_id}-{}", self.page.partitions_run)
        } else {
            trace_id.to_string()
        };
        self.page.partitions_run += 1;
        id
    }
}

/// One step of a page, in output order.
enum Step {
    /// An uncached window, from start to end time.
    Window(i64, i64),
    Cached(Box<CachedQueryResponse>),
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
    req: &Request,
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

/// Runs one partition and writes its usage row; the run owns the result cache.
async fn run_partition(
    ctx: &StreamCtx,
    trace_id: &str,
    req: &Request,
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
    Ok(res)
}

/// The rowless page that tells the client the max query range stopped the search after `last`.
fn range_notice(trace_id: &str, last: &Response) -> impl Fn(i64, i64) -> Response + use<> {
    let (trace_id, order_by, order_by_metadata) = (
        trace_id.to_string(),
        last.order_by,
        last.order_by_metadata.clone(),
    );
    move |new_start_time, new_end_time| Response {
        is_partial: true,
        function_error: vec![format!(
            "{PARTIAL_ERROR_RESPONSE_MESSAGE} \n reached max query range limit"
        )],
        new_start_time: Some(new_start_time),
        new_end_time: Some(new_end_time),
        order_by,
        order_by_metadata: order_by_metadata.clone(),
        trace_id: trace_id.clone(),
        ..Default::default()
    }
}

fn log_reached_size(trace_id: &str, req_size: i64) {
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
                .search_role(search_role())
                .build()
        )
    );
}

#[cfg(test)]
mod tests {
    use config::meta::{search::Response, sql::OrderBy};

    use super::{PARTIAL_ERROR_RESPONSE_MESSAGE, apply_range_warning, range_notice};

    fn slice_with(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            ..Default::default()
        }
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

    #[test]
    fn range_notice_is_partial_with_no_rows_and_keeps_the_order() {
        let last = Response {
            order_by: Some(OrderBy::Desc),
            order_by_metadata: vec![("field".to_string(), OrderBy::Asc)],
            ..slice_with(2)
        };
        let notice = range_notice("t", &last)(1000, 2000);
        assert!(notice.is_partial && notice.hits.is_empty());
        let expected = format!("{PARTIAL_ERROR_RESPONSE_MESSAGE} \n reached max query range limit");
        assert_eq!(notice.function_error, vec![expected]);
        assert_eq!(
            (notice.new_start_time, notice.new_end_time),
            (Some(1000), Some(2000))
        );
        assert_eq!(notice.order_by, Some(OrderBy::Desc));
        assert_eq!(notice.order_by_metadata, last.order_by_metadata);
    }
}
