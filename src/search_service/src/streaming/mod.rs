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
//! them in order sending each one's chunk, then send Done.

pub mod collect;
mod emit;
mod multi;
mod page;
mod plan;
mod progress;
pub mod sorting;
mod vrl;

use std::time::Instant;

use ::search::datafusion::physical_plan::streaming_aggs_exec;
use common::utils::http::get_work_group;
use config::{
    cluster::LOCAL_NODE,
    meta::{
        search::{
            CAPPED_RESULTS_MSG, PARTIAL_ERROR_RESPONSE_MESSAGE, Request, Response,
            SearchPartitionRequest, StreamResponses,
        },
        self_reporting::usage::{RequestStats, UsageType},
    },
    utils::time::now_micros,
};
use tokio::sync::mpsc;
use tracing::Instrument;
use usage_reporting::{http_report_metrics, report_request_usage_stats};

use self::{
    emit::Emitter,
    page::Pagination,
    plan::{ChunkFinish, SearchPlan},
    progress::TimeProgress,
    sorting::sort_unordered_chunk,
};
pub use self::{
    multi::{QueryError, stream_multi_search},
    vrl::apply_result_array_vrl,
};
use crate::{
    self as SearchService, PartitionCache,
    cache::rows::{RowsCacheKey, cell_fetch_size},
    input::{SearchInput, SearchMode},
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    partition::by_time::{RowsPartition, RowsSource},
    search_role,
};

/// Events buffered between a search and whoever reads its events.
pub const EVENT_CHANNEL_SIZE: usize = 100;

/// What one streaming search carries from partition to partition.
struct PartitionedSearch<'a> {
    input: &'a SearchInput,
    emit: Emitter,
    finish: ChunkFinish,
    pagination: Pagination,
    progress: TimeProgress,
    row_cap: Option<usize>,
    /// Set once the partitions run as streaming aggs; every chunk then carries it.
    streaming_id: Option<String>,
    /// Set when the row cache cut the partitions.
    rows_cache: Option<RowsCacheKey>,
    scan_size: usize,
    scan_records: usize,
    /// Rows sent, for the summary log.
    records: usize,
}

impl<'a> PartitionedSearch<'a> {
    fn new(input: &'a SearchInput, emit: Emitter, plan: SearchPlan) -> Self {
        Self {
            input,
            emit,
            finish: plan.chunk_finish,
            pagination: Pagination::new(&input.req),
            progress: TimeProgress::new((input.req.query.start_time, input.req.query.end_time)),
            row_cap: plan.row_cap,
            streaming_id: None,
            rows_cache: None,
            scan_size: 0,
            scan_records: 0,
            records: 0,
        }
    }

    /// Searches the whole window at once and sends the result as the search shaped it.
    async fn run_whole_window(&mut self) -> Result<(), infra::errors::Error> {
        let input = self.input;
        let res = self.search_once(&input.trace_id, &input.req).await?;

        let window = (input.req.query.start_time, input.req.query.end_time);
        self.send_chunk(res, window, true).await;
        Ok(())
    }

    /// Splits the window into partitions and searches them in order until the page is full.
    #[tracing::instrument(name = "service:search:stream_execution:search_window", skip_all)]
    async fn run_partitions(&mut self) -> Result<(), infra::errors::Error> {
        let input = self.input;
        let trace_id = &input.trace_id;
        let mut req = input.req.clone();

        // The partitions only depend on the SQL; the VRL runs on each partition's rows.
        let partition_req = SearchPartitionRequest {
            query_fn: None,
            streaming_output: true,
            ..(&req).into()
        };
        let cache = if req.use_cache {
            PartitionCache::AggsAndRows(&req)
        } else {
            PartitionCache::Off
        };
        let (partition_resp, rows_plan) = SearchService::plan_partitions(
            trace_id,
            &input.org_id,
            input.user_id.as_deref(),
            input.stream_type,
            &partition_req,
            cache,
        )
        .instrument(tracing::info_span!(
            "src::service::search::stream_execution::get_partitions"
        ))
        .await?;

        self.streaming_id = partition_resp
            .streaming_id
            .filter(|_| partition_resp.streaming_aggs);
        let streaming_aggs = self.streaming_id.is_some();
        if streaming_aggs {
            req.query.streaming_output = true;
            req.query.streaming_id = self.streaming_id.clone();
        }

        let partitions = match rows_plan {
            Some(plan) => {
                self.rows_cache = Some(plan.key);
                plan.parts
            }
            None => partition_resp
                .partitions
                .into_iter()
                .map(|range| RowsPartition {
                    range,
                    source: RowsSource::Uncached,
                })
                .collect(),
        };
        log::info!(
            "[HTTP2_STREAM trace_id {trace_id}] Found {} partitions: {partitions:?}, streaming aggs: {streaming_aggs}",
            partitions.len(),
        );

        let partition_num = partitions.len();
        for (idx, part) in partitions.iter().enumerate() {
            let [start_time, end_time] = part.range;
            let last = idx + 1 == partition_num;
            let mut part_req = req.clone();
            part_req.query.start_time = start_time;
            part_req.query.end_time = end_time;
            part_req.query.streaming_slice_only &= streaming_aggs && !last;
            part_req.query.size = self.pagination.rows_to_fetch(streaming_aggs);
            part_req.query.from = 0;
            let part_trace_id = if partition_num == 1 {
                trace_id.clone()
            } else {
                format!("{trace_id}-{idx}")
            };

            let (mut res, cache_hit_at) = self
                .fetch_partition(part, &part_trace_id, &part_req)
                .await?;

            self.cut_to_page(&mut res);
            if let Some(started_at) = cache_hit_at {
                self.report_cache_hit(&part_trace_id, &part_req, &res, started_at)
                    .await;
            }
            if !self.send_chunk(res, (start_time, end_time), last).await {
                break;
            }

            let percent = self.progress.advance(start_time, end_time);
            if !self.emit.progress(percent).await {
                break;
            }

            if self.pagination.is_full() {
                let req_size = self.pagination.req_size;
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

        if let Some(streaming_id) = &self.streaming_id {
            streaming_aggs_exec::registry::remove_cache(streaming_id)
        }

        Ok(())
    }

    /// Reads a cached cell, else searches the partition and caches it when it is whole cells; a
    /// cell read from the cache also returns when its read started, for its usage row.
    async fn fetch_partition(
        &self,
        part: &RowsPartition,
        trace_id: &str,
        req: &Request,
    ) -> Result<(Response, Option<i64>), infra::errors::Error> {
        let Some(key) = &self.rows_cache else {
            return Ok((self.search_once(trace_id, req).await?, None));
        };

        let Some(need) = key.rows_returned(req.query.size) else {
            return Ok((self.search_once(trace_id, req).await?, None));
        };

        if let RowsSource::Cached(cells) = &part.source {
            let started_at = now_micros();
            let start = Instant::now();
            // A SQL LIMIT cell is complete, so reading stops once the page's own size is joined.
            let page = if req.query.size > 0 {
                req.query.size
            } else {
                need
            };
            if let Some(mut res) = key.read_cells(cells, page).await {
                res.set_took(start.elapsed().as_millis() as usize);
                res.set_trace_id(trace_id.to_string());
                return Ok((res, Some(started_at)));
            }
        }

        if part.source == RowsSource::Uncached {
            return Ok((self.search_once(trace_id, req).await?, None));
        }

        // Cached cells that miss or run short are searched again as one cell that supersedes them.
        let mut cell_req = req.clone();
        if need > 0 {
            cell_req.query.size = cell_fetch_size(need);
        }
        let mut res = self.search_once(trace_id, &cell_req).await?;
        if let Some(fetch) = key.rows_returned(cell_req.query.size) {
            key.write(part.range, fetch, &res);
        }

        // The fetch was rounded up only for the cache, so the page reports the size it asked for.
        if need > 0 {
            res.size = need;
        }
        Ok((res, None))
    }

    /// Writes the Search usage row of a partition the row cache served, counting the rows it sent.
    async fn report_cache_hit(
        &self,
        trace_id: &str,
        req: &Request,
        res: &Response,
        started_at: i64,
    ) {
        let input = self.input;
        let query = &req.query;
        let req_stats = RequestStats {
            records: res.hits.len() as i64,
            response_time: res.took as f64,
            request_body: Some(query.sql.clone()),
            function: query.query_fn.clone().filter(|f| !f.is_empty()),
            user_email: input.user_id.clone(),
            min_ts: Some(query.start_time),
            max_ts: Some(query.end_time),
            search_type: req.search_type,
            search_event_context: req.search_event_context.clone(),
            trace_id: Some(trace_id.to_string()),
            result_cache_ratio: Some(res.result_cache_ratio),
            dashboard_info: input.dashboard_info.clone(),
            ..Default::default()
        };
        let num_fn = u16::from(req_stats.function.is_some());
        report_request_usage_stats(
            req_stats,
            &input.org_id,
            &self.finish.all_streams,
            input.stream_type,
            UsageType::Search,
            num_fn,
            started_at,
        )
        .await;
    }

    /// Searches one partition and reports its HTTP metrics; the search writes its usage row.
    async fn search_once(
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
            input.user_id.clone(),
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

        res.set_took(start.elapsed().as_millis() as usize);
        res.set_trace_id(trace_id.to_string());
        add_partial_error_message(&mut res);
        Ok(res)
    }

    /// Cuts a partition result down to its share of the requested page.
    fn cut_to_page(&mut self, res: &mut Response) {
        let streaming_aggs = self.streaming_id.is_some();

        // Sorted first, so the skipped and cut rows are the ones the chunk order puts last.
        sort_unordered_chunk(res, self.input.fallback_order_by_col.as_deref());
        self.pagination.skip(res, streaming_aggs);
        if !streaming_aggs {
            self.pagination.take(res);
        }
    }

    /// Finishes a chunk over `window`, counts it for the summary log and sends it; false once the
    /// client has left. `last` marks the window's final chunk.
    async fn send_chunk(&mut self, mut res: Response, window: (i64, i64), last: bool) -> bool {
        self.finish.apply(&mut res, &self.input.trace_id);

        // After the finish, whose result array VRL may add rows the cap must still cut. A streaming
        // aggs chunk is replaced by the next, so only the last one is capped, else it reads
        // partial.
        if let Some(cap) = self.row_cap {
            if self.streaming_id.is_none() {
                apply_row_cap(&mut res, cap, self.records);
            } else if last {
                apply_row_cap(&mut res, cap, 0);
            }
        }

        self.scan_size += res.scan_size;
        self.scan_records += res.scan_records;
        // A streaming aggs chunk holds every row so far, so it replaces the count.
        if self.streaming_id.is_some() {
            self.records = res.hits.len();
        } else {
            self.records += res.hits.len();
        }

        self.emit
            .chunk(res, self.streaming_id.as_deref(), window)
            .await
    }
}

/// Runs one streaming search, sending its events on `sender`; the caller instruments the future.
/// On failure returns the error's HTTP status and message, for the caller's audit record.
#[tracing::instrument(name = "service::search::search_stream_h2", skip_all)]
pub async fn stream_search(
    mut input: SearchInput,
    sender: mpsc::Sender<Result<StreamResponses, infra::errors::Error>>,
) -> Result<(), (u16, String)> {
    let start = Instant::now();
    let trace_id = input.trace_id.clone();
    log::debug!(
        "[HTTP2_STREAM trace_id {trace_id}] Received stream request for org_id: {}",
        input.org_id
    );

    let emit = Emitter::new(trace_id.clone(), sender).start().await;

    let plan = match SearchPlan::build(&mut input).await {
        Ok(plan) => plan,
        Err(e) => {
            log::error!("[HTTP2_STREAM trace_id {trace_id}] Error planning the search: {e:?}");
            return Err(emit.fail(e).await);
        }
    };

    let mut run = PartitionedSearch::new(&input, emit, plan);
    let searched = match input.mode {
        SearchMode::WholeWindow => run.run_whole_window().await,
        SearchMode::Partitions | SearchMode::FoldedPartitions => run.run_partitions().await,
    };
    if let Err(e) = searched {
        return Err(run.emit.fail(e).await);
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
                .scan_size(run.scan_size)
                .scan_records(run.scan_records)
                .data_records(run.records)
                .duration(took_time as usize)
                .build()
        )
    );
    run.emit.done().await;
    Ok(())
}

/// Marks `res` partial when the stream's max query range shortened the window.
pub(crate) fn apply_range_warning(
    res: &mut Response,
    range_error: &str,
    (new_start, new_end): (i64, i64),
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

/// Adds the partial-result notice, unless a missing stream already explains the gap.
fn add_partial_error_message(res: &mut Response) {
    if res.is_partial
        && !res
            .function_error
            .iter()
            .any(|err| err.starts_with("Stream not found"))
    {
        res.function_error
            .push(PARTIAL_ERROR_RESPONSE_MESSAGE.to_string());
    }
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
        CAPPED_RESULTS_MSG, ChunkFinish, Emitter, PARTIAL_ERROR_RESPONSE_MESSAGE,
        PartitionedSearch, SearchInput, SearchPlan, add_partial_error_message, apply_range_warning,
        apply_row_cap, stream_search,
    };

    #[test]
    fn test_apply_range_warning_marks_partial() {
        let mut r = Response::default();
        apply_range_warning(&mut r, "clamped", (5, 9));
        assert!(r.is_partial);
        assert_eq!(r.function_error, vec!["clamped".to_string()]);
        assert_eq!((r.new_start_time, r.new_end_time), (Some(5), Some(9)));
    }

    #[test]
    fn test_apply_range_warning_noop_without_range_error() {
        let mut r = Response::default();
        apply_range_warning(&mut r, "", (5, 9));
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
    async fn the_row_cap_cuts_the_rows_a_result_array_vrl_adds() {
        let input = SearchInput::new("t", "org", StreamType::Logs, Request::default());
        let (tx, mut rx) = mpsc::channel(1);
        let plan = SearchPlan {
            chunk_finish: ChunkFinish {
                org_id: "org".to_string(),
                all_streams: "logs".to_string(),
                result_array_vrl: Some(
                    "#ResultArray#SkipVRL#\n. = append(array!(.), [{\"a\": 2}, {\"a\": 3}])"
                        .to_string(),
                ),
                is_histogram_eligible: None,
                clamp: None,
            },
            row_cap: Some(2),
        };
        let mut run = PartitionedSearch::new(&input, Emitter::new("t".to_string(), tx), plan);

        let res = Response {
            hits: vec![serde_json::json!({ "a": 1 })],
            total: 1,
            ..Default::default()
        };
        assert!(run.send_chunk(res, (0, 1), true).await);

        let Some(Ok(StreamResponses::SearchResponse { results, .. })) = rx.recv().await else {
            panic!("expected a search response");
        };
        assert_eq!(results.hits.len(), 2, "{:?}", results.function_error);
        assert!(results.is_partial);
        assert!(
            results
                .function_error
                .iter()
                .any(|e| e == CAPPED_RESULTS_MSG)
        );
    }

    #[tokio::test]
    async fn the_row_cap_cuts_only_the_last_streaming_aggs_chunk() {
        let input = SearchInput::new("t", "org", StreamType::Logs, Request::default());
        let (tx, mut rx) = mpsc::channel(2);
        let plan = SearchPlan {
            chunk_finish: ChunkFinish {
                org_id: "org".to_string(),
                all_streams: "logs".to_string(),
                result_array_vrl: None,
                is_histogram_eligible: None,
                clamp: None,
            },
            row_cap: Some(2),
        };
        let mut run = PartitionedSearch::new(&input, Emitter::new("t".to_string(), tx), plan);
        run.streaming_id = Some("s".to_string());

        let rows = |n: usize| Response {
            hits: (0..n).map(|a| serde_json::json!({ "a": a })).collect(),
            total: n,
            ..Default::default()
        };
        assert!(run.send_chunk(rows(3), (0, 1), false).await);
        assert!(run.send_chunk(rows(3), (1, 2), true).await);

        let mut chunks = Vec::new();
        for _ in 0..2 {
            let Some(Ok(StreamResponses::SearchResponse { results, .. })) = rx.recv().await else {
                panic!("expected a search response");
            };
            chunks.push(results);
        }
        assert_eq!(chunks[0].hits.len(), 3);
        assert!(!chunks[0].is_partial);
        assert_eq!(chunks[1].hits.len(), 2);
        assert!(chunks[1].is_partial);
    }

    #[tokio::test]
    async fn test_search_stream_leaves_no_span_entered_while_suspended() {
        let _subscriber = tracing::subscriber::set_default(Registry::default());
        let (tx, _rx) = mpsc::channel(1);
        tx.try_send(Ok(StreamResponses::Done)).unwrap();
        let input = SearchInput::new("trace", "org", StreamType::Logs, Request::default())
            .with_user_id(Some("user"));
        let mut fut =
            std::pin::pin!(stream_search(input, tx).instrument(tracing::info_span!("search")));

        assert!(futures::poll!(fut.as_mut()).is_pending());
        assert!(tracing::Span::current().is_none());
    }

    #[test]
    fn partial_notice_is_added_unless_a_missing_stream_explains_it() {
        let partial = |errors: &[&str]| Response {
            is_partial: true,
            function_error: errors.iter().map(|e| e.to_string()).collect(),
            ..Default::default()
        };
        let mut res = partial(&[]);
        add_partial_error_message(&mut res);
        assert_eq!(res.function_error, vec![PARTIAL_ERROR_RESPONSE_MESSAGE]);

        let mut res = partial(&["vrl failed"]);
        add_partial_error_message(&mut res);
        assert_eq!(
            res.function_error,
            vec!["vrl failed", PARTIAL_ERROR_RESPONSE_MESSAGE]
        );

        let mut res = partial(&["Stream not found: logs"]);
        add_partial_error_message(&mut res);
        assert_eq!(res.function_error, vec!["Stream not found: logs"]);

        let mut res = Response::default();
        add_partial_error_message(&mut res);
        assert!(res.function_error.is_empty());
    }
}
