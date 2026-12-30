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
    meta::search::{
        CAPPED_RESULTS_MSG, PARTIAL_ERROR_RESPONSE_MESSAGE, Request, Response, StreamResponses,
    },
};
use tokio::sync::mpsc;

pub use self::multi::{QueryError, stream_multi_search};
use self::{
    collect::{merge_chunk, merge_function_errors},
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
    usage::SearchUsage,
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
    /// Why earlier slices of a streaming aggs search were partial, once one was: every later chunk
    /// holds their rows.
    partial_slices: Option<Vec<String>>,
    scan_size: usize,
    scan_records: usize,
    /// Rows sent, for the summary log.
    records: usize,
    usage: SearchUsage,
}

impl<'a> PartitionedSearch<'a> {
    fn new(
        input: &'a SearchInput,
        emit: Emitter,
        resolved: ResolvedSearch,
        start: Instant,
    ) -> Self {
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
            partial_slices: None,
            scan_size: 0,
            scan_records: 0,
            records: 0,
            usage: SearchUsage::new(input, resolved.streams, start),
        }
    }

    /// Searches the whole window at once and sends the result as the search shaped it.
    async fn run_whole_window(&mut self) -> Result<(), infra::errors::Error> {
        let input = self.input;
        let (trace_id, req) = (&input.trace_id, &input.req);

        let window = (req.query.start_time, req.query.end_time);
        let mut res = self.search(trace_id, req, None).await?;
        if let Some(cap) = self.row_cap {
            apply_row_cap(&mut res, cap, 0);
        }

        self.usage.add(window, &res);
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
            self.usage.add((start_time, end_time), &res);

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

    /// Searches a partition, or reads its cached cells and else caches it when it is whole cells.
    async fn fetch_partition(
        &self,
        source: PartitionSource,
        trace_id: &str,
        req: &Request,
    ) -> Result<Response, infra::errors::Error> {
        let key = match source {
            PartitionSource::Search(slice) => {
                return self.search(trace_id, req, slice).await;
            }
            PartitionSource::CachedRows(key, cells) => {
                let start = Instant::now();
                if let Some(mut res) = key.read_cells(&cells, req.query.size).await {
                    res.set_took(start.elapsed().as_millis() as usize);
                    res.set_trace_id(trace_id.to_string());
                    return Ok(res);
                }
                key
            }
            PartitionSource::RowsCell(key) => key,
        };

        // Cached cells that miss are searched again as one cell that supersedes them.
        let need = req.query.size;
        let mut cell_req = req.clone();
        cell_req.query.size = key.cell_rows();
        let mut res = self.search(trace_id, &cell_req, None).await?;
        key.write([req.query.start_time, req.query.end_time], &res);
        key.fit(&mut res, need);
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

    /// Adds partition `idx`'s share to the page and returns the chunk to send with its window: that
    /// share, or for an array VRL, which runs once, the whole page when it is complete.
    fn build_chunk(
        &mut self,
        mut res: Response,
        idx: usize,
        window: (i64, i64),
        last: bool,
    ) -> Option<(Response, (i64, i64))> {
        let streaming_aggs = self.plan.streaming_aggs().is_some();
        if streaming_aggs {
            self.carry_partial_slices(&mut res);
        }
        let returns_rows = self.plan.returns_rows(idx);
        if returns_rows {
            self.cut_to_page(&mut res, last);
        }
        merge_chunk(&mut self.pending, res, streaming_aggs);

        let (due, window) = if self.vrl.as_ref().is_some_and(SearchVrl::is_result_array) {
            // The page holds rows of every partition searched so far, so its window spans them all.
            let searched = self.plan.ranges().into_iter().take(idx + 1);
            let window = searched.fold(window, |(start, end), [s, e]| (start.min(s), end.max(e)));

            (last || self.pagination.is_full(), window)
        } else {
            (returns_rows, window)
        };
        let chunk = self.pending.take_if(|_| due)?;
        Some((chunk, window))
    }

    /// Marks a streaming aggs slice partial when it or an earlier one was, with their warnings.
    fn carry_partial_slices(&mut self, res: &mut Response) {
        if res.is_partial {
            let errors = self.partial_slices.get_or_insert_default();
            merge_function_errors(errors, res.function_error.clone());
        }
        if let Some(errors) = &self.partial_slices {
            res.is_partial = true;
            merge_function_errors(&mut res.function_error, errors.clone());
        }
    }

    /// Cuts a partition result down to its share of the requested page, which counts the rows the
    /// search returns; rows taken out later are not refilled.
    fn cut_to_page(&mut self, res: &mut Response, last: bool) {
        let streaming_aggs = self.plan.streaming_aggs().is_some();

        // Sorted first, so the cut rows are the ones the chunk order puts last.
        sort_unordered_chunk(res, self.input.fallback_order_by_col.as_deref());

        self.pagination.skip(res, streaming_aggs);
        let before = self.pagination.curr_res_size as usize;
        if !streaming_aggs {
            self.pagination.take(res);
        }

        match self.row_cap {
            // The next chunk replaces this one, so only the last one reports the cut.
            Some(cap) if streaming_aggs && !last => res.hits.truncate(cap),
            Some(cap) => apply_row_cap(res, cap, before),
            None => {}
        }
    }

    /// Counts the rows of a chunk over `window`, takes out its all-NULL rows, runs the VRL and
    /// sends it; false once the client has left.
    async fn send_chunk(
        &mut self,
        mut res: Response,
        window: (i64, i64),
    ) -> Result<bool, infra::errors::Error> {
        // Counted before any row is taken out, which is what tells whether the page is full.
        res.fetched_rows = res.hits.len();

        // An all-NULL row takes its slot of the page, so it goes only once the page is cut.
        res.hits
            .retain(|hit| hit.as_object().is_none_or(|row| !row.is_empty()));
        res.null_rows = res.fetched_rows - res.hits.len();

        if let Some(vrl) = &self.vrl {
            vrl.apply(&mut res, &self.input.trace_id)?;
        }
        res.total = res.hits.len();

        self.finish.apply(&mut res);
        // Each partition has its own `from` and size, so report those of the page.
        let query = &self.input.req.query;
        res.from = query.from;
        res.size = self.row_cap.map_or(query.size, |cap| cap as i64);

        self.scan_size += res.scan_size;
        self.scan_records += res.scan_records;

        // A streaming aggs chunk holds every row so far, so it replaces the count.
        let streaming_aggs = self.plan.streaming_aggs();
        if streaming_aggs.is_some() {
            self.records = 0;
        }
        self.records += res.hits.len();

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

    let mut run = PartitionedSearch::new(&input, emit, resolved, start);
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
    use std::{
        sync::Arc,
        time::{Duration, Instant},
    };

    use arrow_schema::{DataType, Field, Schema};
    use config::meta::{
        cluster::{Node, NodeStatus, Role},
        search::{MISSING_FILES_MSG, Request, Response, StreamResponses},
        sql::OrderBy,
        stream::StreamType,
    };
    use serde_json::json;
    use tokio::sync::mpsc;
    use tracing::Instrument;
    use tracing_subscriber::Registry;

    use super::{
        CAPPED_RESULTS_MSG, ChunkFinish, Emitter, PARTIAL_ERROR_RESPONSE_MESSAGE, Pagination,
        PartitionPlan, PartitionedSearch, ResolvedSearch, SearchInput, SearchVrl, Sql,
        add_partial_error_message, apply_range_warning, apply_row_cap, stream_search,
    };
    use crate::{
        cache::rows::RowsCacheKey,
        datafusion::physical_plan::streaming_aggs_exec::state::{
            SliceSource, StreamingAggsState, WindowFile,
        },
        input::CacheMode,
        partition::{
            aggregate::StreamingAggsRun,
            by_time::{RowsPartition, RowsSource},
        },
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
            streams: "logs".to_string(),
            chunk_finish: ChunkFinish {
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
            ..Default::default()
        };
        let mut under = rows(2);
        apply_row_cap(&mut under, 2, 0);
        assert_eq!((under.hits.len(), under.is_partial), (2, false));
        assert!(under.function_error.is_empty());

        let mut over = rows(3);
        apply_row_cap(&mut over, 2, 0);
        assert_eq!((over.hits.len(), over.total), (2, 2));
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
            let is_array = vrl.starts_with("#ResultArray#");
            let vrl = SearchVrl::new(Some(vrl), "default", vec!["logs".to_string()]);
            let (tx, mut rx) = mpsc::channel(4);
            let emit = Emitter::new("t".to_string(), tx);
            let mut run = PartitionedSearch::new(&input, emit, resolved(vrl, None), Instant::now());
            // Newest first, so partition `idx` ends where the one before it starts.
            let range = |idx: usize| [100 - 10 * (idx as i64 + 1), 100 - 10 * idx as i64];
            run.plan = PartitionPlan::ByTime {
                parts: (0..partitions.len())
                    .map(|idx| RowsPartition {
                        range: range(idx),
                        source: RowsSource::Uncached,
                    })
                    .collect(),
                rows_cache: None,
            };
            for (idx, hits) in partitions.iter().enumerate() {
                let res = Response {
                    // 0 stands for an all-NULL row.
                    hits: (hits.iter().map(|a| match a {
                        0 => serde_json::json!({}),
                        a => serde_json::json!({ "a": a }),
                    }))
                    .collect(),
                    total: hits.len(),
                    order_by: Some(OrderBy::Desc),
                    ..Default::default()
                };
                let last = idx + 1 == partitions.len();
                let [start, end] = range(idx);
                if let Some((chunk, window)) = run.build_chunk(res, idx, (start, end), last) {
                    let end = if is_array { 100 } else { end };
                    assert_eq!(window, (start, end));
                    assert!(run.send_chunk(chunk, window).await.unwrap());
                }
                if run.pagination.is_full() {
                    break;
                }
            }
            drop(run);

            let mut chunks = Vec::new();
            while let Some(Ok(StreamResponses::SearchResponse { results, .. })) = rx.recv().await {
                assert_eq!(results.total, results.hits.len());
                assert_eq!((results.from, results.size), (1, 2));
                let rows = results.hits.iter().map(|h| h["a"].as_i64().unwrap());
                chunks.push((
                    rows.collect::<Vec<_>>(),
                    results.fetched_rows,
                    results.null_rows,
                ));
            }
            chunks
        };

        let row = "if .a == 4 { abort }";
        // A row the VRL drops and an all-NULL row both keep their slot of the page.
        assert_eq!(send(row, &[&[6, 4, 3, 2, 1]]).await, [(vec![3], 2, 0)]);
        assert_eq!(send(row, &[&[6, 0, 3, 2, 1]]).await, [(vec![3], 2, 1)]);
        let split = send(row, &[&[6, 5], &[3, 2]]).await;
        assert_eq!(split, [(vec![5], 1, 0), (vec![3], 1, 0)]);
        // `from` skips the whole first partition.
        assert_eq!(
            send(row, &[&[6], &[5, 3]]).await,
            [(vec![], 0, 0), (vec![5, 3], 2, 0)]
        );
        assert_eq!(send(row, &[&[0, 5]]).await, [(vec![5], 1, 0)]);

        // An array VRL runs once, on the page of every partition.
        let array = "#ResultArray#\n. = append(array!(.), [{\"a\": 9}])";
        let page = send(array, &[&[6, 3], &[2, 1]]).await;
        assert_eq!(page, [(vec![3, 2, 9], 2, 0)]);
        // The page is full before the last partition, whose range its window leaves out.
        let page = send(array, &[&[6, 3], &[2, 1], &[0]]).await;
        assert_eq!(page, [(vec![3, 2, 9], 2, 0)]);
    }

    #[test]
    fn the_row_cap_spans_partitions_and_only_the_last_streaming_aggs_chunk_reports_it() {
        let mut req = Request::default();
        req.query.size = 3;
        let input = SearchInput::new("t", "org", StreamType::Logs, req);
        let (tx, _rx) = mpsc::channel(1);
        let resolved = resolved(None, Some(2));
        let mut run = PartitionedSearch::new(
            &input,
            Emitter::new("t".to_string(), tx),
            resolved,
            Instant::now(),
        );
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
        for last in [false, true] {
            let mut res = rows(3);
            run.cut_to_page(&mut res, last);
            assert_eq!((res.hits.len(), res.is_partial), (2, last));
        }
    }

    #[test]
    fn a_window_that_missed_files_marks_every_later_chunk_that_holds_its_rows() {
        let input = SearchInput::new("t", "org", StreamType::Logs, Request::default());
        let sent = |plan: PartitionPlan| {
            let (tx, _rx) = mpsc::channel(1);
            let emit = Emitter::new("t".to_string(), tx);
            let mut run =
                PartitionedSearch::new(&input, emit, resolved(None, None), Instant::now());
            run.plan = plan;
            // Four windows, of which only the second missed files.
            (0..4)
                .filter_map(|idx| {
                    let missed = idx == 1;
                    let res = Response {
                        is_partial: missed,
                        function_error: missed
                            .then(|| MISSING_FILES_MSG.to_string())
                            .into_iter()
                            .collect(),
                        ..Default::default()
                    };
                    run.build_chunk(res, idx, (0, 1), idx == 3)
                })
                .map(|(chunk, _)| (chunk.is_partial, chunk.function_error))
                .collect::<Vec<_>>()
        };
        let whole = || (false, Vec::new());
        let missed = || (true, vec![MISSING_FILES_MSG.to_string()]);

        let state = StreamingAggsState::new("s".into(), String::new(), None, false);
        let slices = vec![([0, 1], SliceSource::Run(WindowFile::QueryLocal)); 4];
        let cumulative = PartitionPlan::Aggregate(StreamingAggsRun::new(state, slices, false));
        assert_eq!(sent(cumulative), [whole(), missed(), missed(), missed()]);

        let part = || RowsPartition {
            range: [0, 1],
            source: RowsSource::Uncached,
        };
        let by_time = PartitionPlan::ByTime {
            parts: (0..4).map(|_| part()).collect(),
            rows_cache: None,
        };
        assert_eq!(sent(by_time), [whole(), missed(), whole(), whole()]);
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

    #[tokio::test]
    async fn an_out_of_range_timeout_emits_no_rows_and_keeps_the_cache() {
        const ORG: &str = "bad_timeout_org";
        const CELL: [i64; 2] = [1_700_000_100_000_000, 1_700_000_400_000_000];
        infra::db_init().await.unwrap();
        infra::cluster::add_node_to_cache(Node {
            role: vec![Role::Querier],
            status: NodeStatus::Online,
            cpu_num: 1,
            ..Default::default()
        })
        .await;
        let schema = Schema::new(vec![Field::new("_timestamp", DataType::Int64, false)]);
        infra::schema::merge(ORG, "logs", StreamType::Logs, &schema, Some(CELL[0]))
            .await
            .unwrap();
        let input = |cache, timeout| {
            let sql = "SELECT * FROM logs ORDER BY _timestamp DESC";
            let req = Request::new(sql, CELL[0], CELL[1])
                .with_size(1)
                .with_timeout(timeout);
            SearchInput::new("t", ORG, StreamType::Logs, req).with_cache(cache)
        };

        let mut cached = input(CacheMode::Use, 0);
        let sql = ResolvedSearch::resolve(&mut cached).await.unwrap().sql;
        let key = RowsCacheKey::lookup(&sql, true, &cached, CELL[1] - CELL[0]);
        let (key, _) = key.await.unwrap();
        let row = json!({ "_timestamp": CELL[0] });
        key.write(
            CELL,
            &Response {
                hits: vec![row],
                total: 1,
                ..Default::default()
            },
        );
        let written = async {
            while key.read_cells(&[CELL], 1).await.is_none() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), written)
            .await
            .unwrap();

        for (cache, timeout, served) in [
            (CacheMode::Use, 30, true),
            (CacheMode::Use, i64::MAX, false),
            (CacheMode::Refresh, i64::MAX, false),
        ] {
            let (tx, mut rx) = mpsc::channel(100);
            let result = stream_search(input(cache, timeout), tx).await;
            let mut rows = 0;
            while let Some(event) = rx.recv().await {
                rows += match event {
                    Ok(StreamResponses::SearchResponse { results, .. }) => results.hits.len(),
                    Ok(StreamResponses::SearchResponseHits { hits }) => hits.len(),
                    _ => 0,
                };
            }
            assert_eq!(rows, served as usize, "{cache:?} {timeout}: {result:?}");
            let refused = result.is_err_and(|(_, message)| message.contains("timeout is out"));
            assert_eq!(refused, !served, "{cache:?} {timeout}");
            assert!(
                key.read_cells(&[CELL], 1).await.is_some(),
                "{cache:?} {timeout}"
            );
        }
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
