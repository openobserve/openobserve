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

//! The streaming search engine: resolve the request, split its window into partitions, search
//! them in order sending each one's chunk, then send Done.

pub mod collect;
mod emit;
mod multi;
mod page;
mod progress;
mod resolve;
pub mod sorting;

use std::{sync::Arc, time::Instant};

use config::{
    cluster::LOCAL_NODE,
    meta::{
        search::{
            CAPPED_RESULTS_MSG, PARTIAL_ERROR_RESPONSE_MESSAGE, Request, Response, StreamResponses,
        },
        self_reporting::usage::{RequestStats, UsageType},
    },
    utils::time::now_micros,
};
use tokio::sync::mpsc;
use usage_reporting::report_request_usage_stats;

pub use self::multi::{QueryError, stream_multi_search};
use self::{
    collect::merge_chunk,
    emit::Emitter,
    page::Pagination,
    progress::TimeProgress,
    resolve::{ChunkFinish, ResolvedSearch},
    sorting::sort_unordered_chunk,
};
pub use crate::vrl::is_result_array_skip_vrl;
use crate::{
    cluster::{self, search_role},
    datafusion::physical_plan::streaming_aggs_exec::state::StreamingAggsSlice,
    input::{SearchInput, SearchMode},
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    partition::{self, PartitionPlan, PartitionSource},
    sql::Sql,
    vrl::SearchVrl,
};

/// Events buffered between a search and whoever reads its events.
pub const EVENT_CHANNEL_SIZE: usize = 100;

/// What one streaming search carries from partition to partition.
struct PartitionedSearch<'a> {
    input: &'a SearchInput,
    sql: Arc<Sql>,
    emit: Emitter,
    finish: ChunkFinish,
    vrl: Option<SearchVrl>,
    pagination: Pagination,
    progress: TimeProgress,
    row_cap: Option<usize>,
    plan: PartitionPlan,
    /// What waits for the next chunk: the cost of a streaming aggs slice that sends nothing, or
    /// the page so far of an array VRL.
    pending: Option<Response>,
    scan_size: usize,
    scan_records: usize,
    /// Rows sent, for the summary log.
    records: usize,
}

impl<'a> PartitionedSearch<'a> {
    fn new(input: &'a SearchInput, emit: Emitter, resolved: ResolvedSearch) -> Self {
        Self {
            input,
            emit,
            sql: resolved.sql,
            finish: resolved.chunk_finish,
            vrl: resolved.vrl,
            pagination: Pagination::new(&input.req),
            progress: TimeProgress::new((input.req.query.start_time, input.req.query.end_time)),
            row_cap: resolved.row_cap,
            plan: PartitionPlan::Whole([input.req.query.start_time, input.req.query.end_time]),
            pending: None,
            scan_size: 0,
            scan_records: 0,
            records: 0,
        }
    }

    /// Searches the whole window at once and sends the result as the search shaped it.
    async fn run_whole_window(&mut self) -> Result<(), infra::errors::Error> {
        let input = self.input;
        let (trace_id, req) = (&input.trace_id, &input.req);

        let source = PartitionSource::Search(None);
        let res = self.fetch_partition(source, trace_id, req).await?;

        let window = (req.query.start_time, req.query.end_time);
        self.send_chunk(res, window).await?;
        Ok(())
    }

    /// Splits the window into partitions and searches them in order until the page is full.
    #[tracing::instrument(name = "service:search:stream_execution:search_window", skip_all)]
    async fn run_partitions(&mut self) -> Result<(), infra::errors::Error> {
        let input = self.input;
        let trace_id = &input.trace_id;
        let req = &input.req;

        self.plan = partition::plan_partitions(input, self.sql.clone()).await?;
        let streaming_aggs = self.plan.streaming_aggs().is_some();
        let ranges = self.plan.ranges();
        log::info!(
            "[SEARCH_STREAM trace_id {trace_id}] Found {} partitions: {ranges:?}, streaming aggs: {streaming_aggs}",
            ranges.len(),
        );

        let partition_num = ranges.len();
        for (idx, [start_time, end_time]) in ranges.into_iter().enumerate() {
            let last = idx + 1 == partition_num;
            let mut part_req = req.clone();
            part_req.query.start_time = start_time;
            part_req.query.end_time = end_time;
            part_req.query.size = self.pagination.rows_to_fetch(streaming_aggs);
            part_req.query.from = 0;
            let part_trace_id = if partition_num == 1 {
                trace_id.clone()
            } else {
                format!("{trace_id}-{idx}")
            };

            let source = self.plan.source(idx);
            let res = self
                .fetch_partition(source, &part_trace_id, &part_req)
                .await?;

            let window = (start_time, end_time);
            if let Some((chunk, window)) = self.build_chunk(res, idx, window, last)
                && !self.send_chunk(chunk, window).await?
            {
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
                            "[SEARCH_STREAM trace_id {trace_id}] Reached requested result size: {req_size}, stopping search",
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

        Ok(())
    }

    /// Searches a partition, or reads its cached cells and else caches it when it is whole cells;
    /// writes its usage row.
    async fn fetch_partition(
        &self,
        source: PartitionSource,
        trace_id: &str,
        req: &Request,
    ) -> Result<Response, infra::errors::Error> {
        let started_at = now_micros();
        let start = Instant::now();
        let cached = match &source {
            PartitionSource::CachedRows(key, cells) => key.read_cells(cells, req.query.size).await,
            PartitionSource::Search(_) | PartitionSource::RowsCell(_) => None,
        };

        let cache_hit = cached.is_some();
        let res = match (cached, source) {
            (Some(mut res), _) => {
                res.set_took(start.elapsed().as_millis() as usize);
                res.set_trace_id(trace_id.to_string());
                res
            }
            (None, PartitionSource::Search(slice)) => self.search(trace_id, req, slice).await?,
            // Cached cells that miss are searched again as one cell that supersedes them.
            (None, PartitionSource::CachedRows(key, _) | PartitionSource::RowsCell(key)) => {
                let mut cell_req = req.clone();
                cell_req.query.size = key.cell_rows();
                let mut res = self.search(trace_id, &cell_req, None).await?;
                key.write([req.query.start_time, req.query.end_time], &res);
                key.fit(&mut res, req.query.size);
                res
            }
        };

        self.report_usage(trace_id, req, &res, cache_hit, started_at)
            .await;
        Ok(res)
    }

    /// Searches one window of the request: the whole one, a partition, or a cache cell.
    async fn search(
        &self,
        trace_id: &str,
        req: &Request,
        streaming: Option<StreamingAggsSlice>,
    ) -> Result<Response, infra::errors::Error> {
        let mut res = cluster::search(self.input, &self.sql, trace_id, req, streaming).await?;

        res.set_trace_id(trace_id.to_string());
        add_partial_error_message(&mut res);
        Ok(res)
    }

    /// Writes the Search usage row of a result.
    async fn report_usage(
        &self,
        trace_id: &str,
        req: &Request,
        res: &Response,
        cache_hit: bool,
        started_at: i64,
    ) {
        let input = self.input;
        if !input.usage.should_report(req.search_type) {
            return;
        }

        let stats = request_stats(input, trace_id, req, res);
        let stats = if cache_hit {
            stats
        } else {
            RequestStats {
                size: res.scan_size as f64,
                scan_files: (res.scan_files > 0).then_some(res.scan_files as i64),
                cached_ratio: Some(res.cached_ratio),
                took_wait_in_queue: Some(res.took_detail.wait_in_queue),
                work_group: res.work_group.clone(),
                peak_memory_usage: res.peak_memory_usage,
                ..stats
            }
        };
        let num_fn = u16::from(stats.function.is_some());
        report_request_usage_stats(
            stats,
            &input.org_id,
            &self.finish.all_streams,
            input.stream_type,
            UsageType::Search,
            num_fn,
            started_at,
        )
        .await;
    }

    /// Adds partition `idx`'s share to the page and returns the chunk to send with its window: that
    /// share, or for an array VRL, which runs once, the whole page when it is complete.
    fn build_chunk(
        &mut self,
        mut res: Response,
        idx: usize,
        window: (i64, i64),
        last: bool,
    ) -> Option<(Response, (i64, i64))> {
        let returns_rows = self.plan.returns_rows(idx);
        if returns_rows {
            self.cut_to_page(&mut res, last);
        }
        merge_chunk(&mut self.pending, res, self.plan.streaming_aggs().is_some());

        let (due, window) = if self.vrl.as_ref().is_some_and(SearchVrl::is_result_array) {
            let query = &self.input.req.query;
            let whole = (query.start_time, query.end_time);
            (last || self.pagination.is_full(), whole)
        } else {
            (returns_rows, window)
        };
        let chunk = self.pending.take_if(|_| due)?;
        Some((chunk, window))
    }

    /// Cuts a partition result down to its share of the requested page, which counts rows before
    /// the VRL; rows the VRL drops are not refilled. `last` marks the window's final partition.
    fn cut_to_page(&mut self, res: &mut Response, last: bool) {
        let streaming_aggs = self.plan.streaming_aggs().is_some();

        // Sorted first, so the cut rows are the ones the chunk order puts last.
        sort_unordered_chunk(res, self.input.fallback_order_by_col.as_deref());

        self.pagination.skip(res, streaming_aggs);
        let before = self.pagination.curr_res_size as usize;
        if !streaming_aggs {
            self.pagination.take(res);
        }

        // A streaming aggs chunk is replaced by the next, so only the last one is capped, else it
        // reads partial.
        if let Some(cap) = self.row_cap.filter(|_| !streaming_aggs || last) {
            apply_row_cap(res, cap, before);
        }
    }

    /// Runs the VRL on a chunk over `window`, counts it for the summary log and sends it; false
    /// once the client has left.
    async fn send_chunk(
        &mut self,
        mut res: Response,
        window: (i64, i64),
    ) -> Result<bool, infra::errors::Error> {
        if let Some(vrl) = &self.vrl {
            vrl.apply(&mut res, &self.input.trace_id)?;
        }

        self.finish.apply(&mut res);
        // Partitions are searched from 0, so say which `from` the page was cut with.
        res.from = self.input.req.query.from;

        self.scan_size += res.scan_size;
        self.scan_records += res.scan_records;
        // A streaming aggs chunk holds every row so far, so it replaces the count.
        let streaming_aggs = self.plan.streaming_aggs();
        if streaming_aggs.is_some() {
            self.records = res.hits.len();
        } else {
            self.records += res.hits.len();
        }

        let streaming_id = streaming_aggs.map(|run| run.state.id.as_str());
        Ok(self.emit.chunk(res, streaming_id, window).await)
    }
}

/// Runs one streaming search, sending its events on `sender`; the caller instruments the future.
/// On failure returns the error's HTTP status and message, for the caller's audit record.
#[tracing::instrument(name = "service:search:stream_search", skip_all)]
pub async fn stream_search(
    mut input: SearchInput,
    sender: mpsc::Sender<Result<StreamResponses, infra::errors::Error>>,
) -> Result<(), (u16, String)> {
    let start = Instant::now();
    let trace_id = input.trace_id.clone();
    log::debug!(
        "[SEARCH_STREAM trace_id {trace_id}] Received stream request for org_id: {}",
        input.org_id
    );

    let emit = Emitter::new(trace_id.clone(), sender).start().await;

    let resolved = match ResolvedSearch::resolve(&mut input).await {
        Ok(resolved) => resolved,
        Err(e) => {
            log::error!("[SEARCH_STREAM trace_id {trace_id}] Error resolving the search: {e:?}");
            return Err(emit.fail(e).await);
        }
    };

    let mut run = PartitionedSearch::new(&input, emit, resolved);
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
                "[SEARCH_STREAM trace_id {trace_id}] search stream is done, took: {took_time} ms"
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

/// The usage row fields every search of `input` fills, from its request and response.
fn request_stats(
    input: &SearchInput,
    trace_id: &str,
    req: &Request,
    res: &Response,
) -> RequestStats {
    let query = &req.query;
    RequestStats {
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
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use config::meta::{
        search::{Request, Response, StreamResponses},
        stream::StreamType,
    };
    use tokio::sync::mpsc;
    use tracing::Instrument;
    use tracing_subscriber::Registry;

    use super::{
        CAPPED_RESULTS_MSG, ChunkFinish, Emitter, PARTIAL_ERROR_RESPONSE_MESSAGE, Pagination,
        PartitionPlan, PartitionedSearch, ResolvedSearch, SearchInput, SearchVrl, Sql,
        add_partial_error_message, apply_range_warning, apply_row_cap, stream_search,
    };
    use crate::{
        datafusion::physical_plan::streaming_aggs_exec::state::StreamingAggsState,
        partition::aggregate::StreamingAggsRun,
    };

    fn resolved(vrl: Option<SearchVrl>, row_cap: Option<usize>) -> ResolvedSearch {
        let sql = Sql {
            sql: "SELECT * FROM logs".to_string(),
            is_complex: false,
            org_id: "org".to_string(),
            stream_type: StreamType::Logs,
            stream_names: vec![],
            equal_items: Default::default(),
            columns: Default::default(),
            aliases: vec![],
            schemas: Default::default(),
            limit_clause: None,
            time_range: (0, 0),
            order_by: vec![],
            histogram_interval: None,
            timezone: None,
            histogram_offset: Some(0),
            sorted_by_time: true,
            raw_streams: Default::default(),
        };
        ResolvedSearch {
            sql: Arc::new(sql),
            chunk_finish: ChunkFinish {
                all_streams: "logs".to_string(),
                is_histogram_eligible: None,
                clamp: None,
            },
            vrl,
            row_cap,
        }
    }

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
    async fn the_page_is_cut_before_the_vrl() {
        let mut req = Request::default();
        req.query.from = 1;
        req.query.size = 2;
        let input = SearchInput::new("t", "org", StreamType::Logs, req);
        let send = async |vrl: &str, partitions: &[&[i64]]| {
            let vrl = SearchVrl::new(Some(vrl), "default", vec!["logs".to_string()]);
            let (tx, mut rx) = mpsc::channel(4);
            let emit = Emitter::new("t".to_string(), tx);
            let mut run = PartitionedSearch::new(&input, emit, resolved(vrl, None));
            for (idx, hits) in partitions.iter().enumerate() {
                let res = Response {
                    hits: hits.iter().map(|a| serde_json::json!({ "a": a })).collect(),
                    total: hits.len(),
                    ..Default::default()
                };
                let last = idx + 1 == partitions.len();
                if let Some((chunk, window)) = run.build_chunk(res, idx, (0, 0), last) {
                    assert!(run.send_chunk(chunk, window).await.unwrap());
                }
            }
            drop(run);

            let mut chunks = Vec::new();
            while let Some(Ok(StreamResponses::SearchResponse { results, .. })) = rx.recv().await {
                assert_eq!((results.total, results.from), (results.hits.len(), 1));
                let rows = results.hits.iter().map(|h| h["a"].as_i64().unwrap());
                chunks.push(rows.collect::<Vec<_>>());
            }
            chunks
        };

        let row = "if .a == 4 { abort }";
        assert_eq!(send(row, &[&[6, 4, 3, 2, 1]]).await, [[3]]);
        assert_eq!(send(row, &[&[6, 5], &[3, 2]]).await, [[5], [3]]);

        // An array VRL runs once, on the page of every partition.
        let array = "#ResultArray#\n. = append(array!(.), [{\"a\": 9}])";
        assert_eq!(send(array, &[&[6, 3], &[2, 1]]).await, [[3, 2, 9]]);
    }

    #[test]
    fn the_row_cap_spans_partitions_and_cuts_only_the_last_streaming_aggs_chunk() {
        let mut req = Request::default();
        req.query.size = 3;
        let input = SearchInput::new("t", "org", StreamType::Logs, req);
        let (tx, _rx) = mpsc::channel(1);
        let resolved = resolved(None, Some(2));
        let mut run = PartitionedSearch::new(&input, Emitter::new("t".to_string(), tx), resolved);
        let rows = |n: usize| Response {
            hits: (0..n).map(|a| serde_json::json!({ "a": a })).collect(),
            total: n,
            ..Default::default()
        };

        for (found, last, kept) in [(1, false, 1), (3, true, 1)] {
            let mut res = rows(found);
            run.cut_to_page(&mut res, last);
            assert_eq!((res.hits.len(), res.is_partial), (kept, last));
        }

        let state = StreamingAggsState::new("s".into(), String::new(), None, false);
        run.pagination = Pagination::new(&input.req);
        run.plan = PartitionPlan::Aggregate(StreamingAggsRun::new(state, Vec::new(), false));
        for (last, kept) in [(false, 3), (true, 2)] {
            let mut res = rows(3);
            run.cut_to_page(&mut res, last);
            assert_eq!((res.hits.len(), res.is_partial), (kept, last));
        }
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
