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

//! The streaming search engine: plan the request, split its window into partitions, search
//! them in order sending each one's page, then send Done.

pub mod collect;
mod emit;
mod multi;
mod page;
mod plan;
pub mod sorting;
pub(crate) mod utils;

use std::time::Instant;

use ::search::datafusion::physical_plan::streaming_aggs_exec;
use common::utils::http::get_work_group;
use config::{
    cluster::LOCAL_NODE,
    meta::search::{
        CAPPED_RESULTS_MSG, Request, Response, ScanStats, SearchPartitionRequest, StreamResponses,
        TimeOffset,
    },
};
use tokio::sync::mpsc;
use tracing::Instrument;
use usage_reporting::http_report_metrics;

pub use self::multi::{QueryError, process_search_stream_request_multi};
use self::{
    emit::Emitter,
    page::{PageState, partitions_newest_first},
    plan::SearchPlan,
    sorting::order_search_results,
    utils::{calculate_progress_percentage, search_role},
};
use crate::{
    self as SearchService,
    input::{SearchInput, SearchMode},
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
};

/// Events buffered between a search and whoever reads its events.
const EVENT_CHANNEL_SIZE: usize = 100;

/// What one streaming search carries from partition to partition.
struct StreamRun<'a> {
    input: &'a SearchInput,
    emit: &'a Emitter,
    page: PageState,
    range_warning: Option<String>,
    row_cap: Option<usize>,
    stats: ScanStats,
    records: usize,
}

impl<'a> StreamRun<'a> {
    fn new(input: &'a SearchInput, emit: &'a Emitter, plan: &SearchPlan) -> Self {
        Self {
            input,
            emit,
            page: PageState::new(&input.req, plan.scan_order),
            range_warning: plan.range_warning.clone(),
            row_cap: plan.row_cap,
            stats: ScanStats::default(),
            records: 0,
        }
    }

    /// Searches the whole window at once and sends the result as the search shaped it.
    async fn search_whole(&mut self) -> Result<(), infra::errors::Error> {
        let input = self.input;
        let start = Instant::now();
        let mut res = self.run_partition(&input.trace_id, &input.req).await?;
        res.set_took(start.elapsed().as_millis() as usize);
        self.warn_if_clamped(&mut res);
        self.record(&res);
        let time_offset = TimeOffset {
            start_time: input.req.query.start_time,
            end_time: input.req.query.end_time,
        };
        self.emit.page(res, false, None, time_offset).await;
        Ok(())
    }

    /// Splits the window into partitions and searches them in order until the page is full.
    #[tracing::instrument(name = "service:search:stream_execution:search_window", skip_all)]
    async fn search_partitions(&mut self) -> Result<(), infra::errors::Error> {
        let input = self.input;
        let trace_id = &input.trace_id;
        let mut req = input.req.clone();
        let partition_req = SearchPartitionRequest {
            // The partitions only depend on the SQL; the VRL runs on each partition's rows.
            query_fn: None,
            streaming_output: true,
            ..(&req).into()
        };
        let partition_resp = SearchService::search_partition(
            trace_id,
            &input.org_id,
            Some(&input.user_id),
            input.stream_type,
            &partition_req,
            false,
            req.use_cache,
        )
        .instrument(tracing::info_span!(
            "src::service::search::stream_execution::get_partitions"
        ))
        .await?;
        let streaming_aggs = partition_resp.streaming_aggs;
        let streaming_id = partition_resp.streaming_id;
        if streaming_aggs {
            req.query.streaming_output = true;
            req.query.streaming_id = streaming_id.clone();
        }
        let mut partitions = partition_resp.partitions;
        if partitions_newest_first(&req) {
            partitions.sort_by(|a, b| b[0].cmp(&a[0]));
        }
        log::info!(
            "[HTTP2_STREAM trace_id {trace_id}] Found {} partitions: {partitions:?}, streaming aggs: {streaming_aggs}",
            partitions.len(),
        );

        if partitions.is_empty() && self.range_warning.is_some() {
            // No page would carry the clamp, so an empty one reports it.
            let mut res = Response::default();
            self.warn_if_clamped(&mut res);
            let (start_time, end_time) = self.page.window;
            let time_offset = TimeOffset {
                start_time,
                end_time,
            };
            self.emit.page(res, false, None, time_offset).await;
        }

        let partition_num = partitions.len();
        let mut rows_sent = 0;
        for (idx, &[start_time, end_time]) in partitions.iter().enumerate() {
            let last = idx + 1 == partition_num;
            let mut part_req = req.clone();
            part_req.query.start_time = start_time;
            part_req.query.end_time = end_time;
            part_req.query.streaming_slice_only &= streaming_aggs && !last;
            part_req.query.size = self.page.rows_to_fetch(req.query.size, streaming_aggs);
            part_req.query.from = 0;
            let part_trace_id = if partition_num == 1 {
                trace_id.clone()
            } else {
                format!("{trace_id}-{idx}")
            };

            let start = Instant::now();
            let mut res = self.run_partition(&part_trace_id, &part_req).await?;
            self.page.skip(&mut res);
            if !streaming_aggs {
                let rows = res.total as i64;
                self.page.count(&mut res, rows);
            }
            res = order_search_results(res, input.fallback_order_by_col.clone());
            if let Some(cap) = self.row_cap {
                // Streaming aggs pages replace each other, so each holds every row so far.
                let before = if streaming_aggs { 0 } else { rows_sent };
                apply_row_cap(&mut res, cap, before);
                rows_sent += res.hits.len();
            }
            res.set_took(start.elapsed().as_millis() as usize);
            self.warn_if_clamped(&mut res);
            // Streaming aggs: only the last partition carries the merged result.
            if !streaming_aggs || last {
                self.record(&res);
            }

            let time_offset = TimeOffset {
                start_time,
                end_time,
            };
            let sent = self
                .emit
                .page(res, streaming_aggs, streaming_id.clone(), time_offset)
                .await;
            if !sent {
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
            if !self.emit.progress(percent).await {
                return Ok(());
            }
            if self.page.is_full() {
                let req_size = self.page.req_size;
                log::info!(
                    "{}",
                    search_inspector_fields(
                        format!(
                            "[HTTP2_STREAM trace_id {trace_id}] Reached requested result size: {req_size}, stopping search",
                        ),
                        SearchInspectorFieldsBuilder::new()
                            .trace_id(trace_id.to_string())
                            .node_name(LOCAL_NODE.name.clone())
                            .component("stream_reached_size".to_string())
                            .search_role(search_role())
                            .build()
                    )
                );
                break;
            }
        }

        if streaming_aggs && let Some(streaming_id) = &streaming_id {
            streaming_aggs_exec::registry::remove_cache(streaming_id)
        }
        Ok(())
    }

    /// Searches one partition and reports its HTTP metrics; the search writes its usage row.
    async fn run_partition(
        &self,
        trace_id: &str,
        req: &Request,
    ) -> Result<Response, infra::errors::Error> {
        let input = self.input;
        let start = Instant::now();
        let mut res = SearchService::search_with_usage(
            trace_id,
            &input.org_id,
            input.stream_type,
            (!input.user_id.is_empty()).then(|| input.user_id.clone()),
            req,
            SearchService::UsageReport::Always(input.dashboard_info.as_ref()),
        )
        .await?;
        let search_type = req.search_type.map(|t| t.to_string()).unwrap_or_default();
        let work_group = get_work_group(vec![res.work_group.clone()]).unwrap_or_default();
        http_report_metrics(
            start,
            &input.org_id,
            input.stream_type,
            "200",
            "_search",
            &search_type,
            &work_group,
        );
        res.set_trace_id(trace_id.to_string());
        crate::cache::add_partial_error_message(&mut res);
        Ok(res)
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
}

/// Runs one streaming search, sending its events on `sender`; the caller instruments the future.
/// On failure returns the error's HTTP status and message, for the caller's audit record.
#[tracing::instrument(name = "service::search::search_stream_h2", skip_all)]
pub async fn process_search_stream_request(
    mut input: SearchInput,
    sender: mpsc::Sender<Result<StreamResponses, infra::errors::Error>>,
) -> Result<(), (u16, String)> {
    let start = Instant::now();
    let trace_id = input.trace_id.clone();
    log::debug!(
        "[HTTP2_STREAM trace_id {trace_id}] Received stream request for org_id: {}",
        input.org_id
    );
    let emit = Emitter::new(trace_id.clone(), sender);
    // Progress 0 tells the client the search started.
    emit.progress(0).await;

    let mut plan = match SearchPlan::build(&mut input).await {
        Ok(plan) => plan,
        Err(e) => {
            log::error!("[HTTP2_STREAM trace_id {trace_id}] Error planning the search: {e:?}");
            return Err(emit.fail(e).await);
        }
    };
    let emit = emit.with_page_rules(
        input.org_id.clone(),
        plan.all_streams.clone(),
        plan.result_array_vrl.take(),
        plan.is_histogram_eligible,
    );

    let mut run = StreamRun::new(&input, &emit, &plan);
    let searched = match input.mode {
        SearchMode::WholeWindow => run.search_whole().await,
        SearchMode::Partitions | SearchMode::FoldedPartitions => run.search_partitions().await,
    };
    if let Err(e) = searched {
        return Err(emit.fail(e).await);
    }

    let took_time = start.elapsed().as_millis();
    let trace_id = &input.trace_id;
    let query = &input.req.query;
    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[HTTP2_STREAM trace_id {trace_id}] search stream is done, took: {took_time} ms"
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .org_id(input.org_id.clone())
                .node_name(LOCAL_NODE.name.clone())
                .component("stream_summary".to_string())
                .search_role(search_role())
                .sql(query.sql.clone())
                .time_range((query.start_time.to_string(), query.end_time.to_string()))
                .scan_size(run.stats.original_size as usize)
                .scan_records(run.stats.records as usize)
                .data_records(run.records)
                .duration(took_time as usize)
                .build()
        )
    );
    emit.done().await;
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

/// Cuts `res` to the rows `cap` leaves after `before` earlier rows, and reports the cut.
fn apply_row_cap(res: &mut Response, cap: usize, before: usize) {
    let room = cap.saturating_sub(before);
    if res.hits.len() > room {
        res.hits.truncate(room);
        res.total = res.hits.len();
        res.is_partial = true;
        if !res.function_error.iter().any(|e| e == CAPPED_RESULTS_MSG) {
            res.function_error.push(CAPPED_RESULTS_MSG.to_string());
        }
    }
    res.size = res.size.min(cap as i64);
}

#[cfg(test)]
mod tests {
    use config::meta::{
        search::{Request, Response, StreamResponses},
        stream::StreamType,
    };
    use tokio::sync::mpsc;
    use tracing::Instrument;
    use tracing_subscriber::Registry;

    use super::{
        CAPPED_RESULTS_MSG, SearchInput, apply_range_warning, apply_row_cap,
        process_search_stream_request,
    };

    #[test]
    fn test_apply_range_warning_marks_partial() {
        let mut r = Response::default();
        apply_range_warning(&mut r, "clamped", 5, 9);
        assert!(r.is_partial);
        assert_eq!(r.function_error, vec!["clamped".to_string()]);
        assert_eq!((r.new_start_time, r.new_end_time), (Some(5), Some(9)));
    }

    #[test]
    fn test_apply_range_warning_noop_without_range_error() {
        let mut r = Response::default();
        apply_range_warning(&mut r, "", 5, 9);
        assert!(!r.is_partial && r.function_error.is_empty() && r.new_start_time.is_none());
    }

    #[test]
    fn row_cap_cuts_only_the_rows_past_the_cap() {
        let rows = |n: usize| Response {
            hits: (0..n).map(|i| serde_json::json!({ "i": i })).collect(),
            total: n,
            size: 3,
            ..Default::default()
        };
        let mut under = rows(2);
        apply_row_cap(&mut under, 2, 0);
        assert_eq!(
            (under.hits.len(), under.size, under.is_partial),
            (2, 2, false)
        );
        assert!(under.function_error.is_empty());

        let mut over = rows(3);
        apply_row_cap(&mut over, 2, 0);
        assert_eq!((over.hits.len(), over.total, over.size), (2, 2, 2));
        assert!(over.is_partial);
        assert_eq!(over.function_error, vec![CAPPED_RESULTS_MSG]);

        let mut later = rows(3);
        apply_row_cap(&mut later, 4, 3);
        assert_eq!((later.hits.len(), later.total), (1, 1));
        assert!(later.is_partial);
    }

    #[tokio::test]
    async fn test_search_stream_leaves_no_span_entered_while_suspended() {
        let _subscriber = tracing::subscriber::set_default(Registry::default());
        let (tx, _rx) = mpsc::channel(1);
        tx.try_send(Ok(StreamResponses::Done)).unwrap();
        let input = SearchInput::new("trace", "org", "user", StreamType::Logs, Request::default());
        let mut fut = std::pin::pin!(
            process_search_stream_request(input, tx).instrument(tracing::info_span!("search"))
        );

        assert!(futures::poll!(fut.as_mut()).is_pending());
        assert!(tracing::Span::current().is_none());
    }
}
