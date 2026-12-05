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

use ::search::datafusion::physical_plan::streaming_aggs_exec;
use common::utils::http::get_work_group;
use config::{
    cluster::LOCAL_NODE,
    meta::{
        search::{
            Request, Response, ScanStats, SearchPartitionRequest, SearchPartitionResponse,
            TimeOffset,
        },
        stream::StreamType,
    },
};
use log;
use tracing::Instrument;
use usage_reporting::http_report_metrics;

use super::{
    StreamCtx,
    page::{PageState, partitions_newest_first},
    plan::SearchPlan,
    sorting::order_search_results,
    utils::{calculate_progress_percentage, search_role},
};
use crate::{
    self as SearchService,
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
};

/// One streaming page: the window it searches and the summary of what it found.
pub(crate) struct StreamRun<'a> {
    ctx: &'a StreamCtx,
    req: Request,
    page: PageState,
    range_warning: Option<String>,
    whole_window: bool,
    stats: ScanStats,
    records: usize,
}

impl<'a> StreamRun<'a> {
    pub(crate) fn new(ctx: &'a StreamCtx, req: &Request, plan: &SearchPlan) -> Self {
        Self {
            ctx,
            req: req.clone(),
            page: PageState::new(req, plan.scan_order),
            range_warning: plan.range_warning.clone(),
            whole_window: plan.whole_window,
            stats: ScanStats::default(),
            records: 0,
        }
    }

    /// Runs the window until the page is full and returns its scan stats and record count.
    pub(crate) async fn run(mut self) -> Result<(ScanStats, usize), infra::errors::Error> {
        if self.whole_window {
            self.search_whole().await?;
        } else {
            self.search_window().await?;
        }
        if self.page.is_full() {
            log_reached_size(&self.ctx.trace_id, self.page.req_size);
        }
        Ok((self.stats, self.records))
    }

    /// Searches the window as one partition and sends its result as the search shaped it.
    async fn search_whole(&mut self) -> Result<(), infra::errors::Error> {
        let start_timer = Instant::now();
        let mut res = run_partition(self.ctx, &self.ctx.trace_id, &self.req).await?;
        res.set_took(start_timer.elapsed().as_millis() as usize);
        self.warn_if_clamped(&mut res);
        self.record(&res);
        let time_offset = TimeOffset {
            start_time: self.req.query.start_time,
            end_time: self.req.query.end_time,
        };
        self.ctx.emit.page(res, false, None, time_offset).await;
        Ok(())
    }

    /// Searches the window partition by partition, streaming each result, until the page is full.
    #[tracing::instrument(name = "service:search:stream_execution:search_window", skip_all)]
    async fn search_window(&mut self) -> Result<(), infra::errors::Error> {
        let ctx = self.ctx;
        let mut req = self.req.clone();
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
            self.warn_if_clamped(&mut res);
            // Streaming aggs: only the last partition carries the merged result.
            if !streaming_aggs || last {
                self.record(&res);
            }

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

    fn record(&mut self, res: &Response) {
        self.stats.original_size += res.scan_size as i64;
        self.stats.idx_scan_size += res.idx_scan_size as i64;
        self.stats.records += res.scan_records as i64;
        self.records += res.hits.len();
    }

    /// Every page of a clamped window reports the cut.
    fn warn_if_clamped(&self, res: &mut Response) {
        if let Some(warning) = &self.range_warning {
            apply_range_warning(res, warning, self.page.window.0, self.page.window.1);
        }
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
async fn get_partitions(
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

/// Runs one partition and writes its usage row.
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
        (!ctx.user_id.is_empty()).then(|| ctx.user_id.clone()),
        req,
        SearchService::UsageReport::Always(ctx.dashboard_info.as_ref()),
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
    use config::meta::search::Response;

    use super::apply_range_warning;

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
}
