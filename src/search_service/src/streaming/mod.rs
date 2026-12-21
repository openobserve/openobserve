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

use std::{ops::Range, time::Instant};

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
    cluster::{self, UsageReport, search_role},
    datafusion::physical_plan::streaming_aggs_exec::state::StreamingAggsSlice,
    input::{SearchInput, SearchMode, Usage},
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    partition::{self, PartitionPlan, StepSource},
    vrl::SearchVrl,
};

/// Events buffered between a search and whoever reads its events.
pub const EVENT_CHANNEL_SIZE: usize = 100;

/// What one streaming search carries from partition to partition.
struct PartitionedSearch<'a> {
    input: &'a SearchInput,
    emit: Emitter,
    finish: ChunkFinish,
    vrl: Option<SearchVrl>,
    pagination: Pagination,
    progress: TimeProgress,
    row_cap: Option<usize>,
    plan: PartitionPlan,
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
            finish: resolved.chunk_finish,
            vrl: resolved.vrl,
            pagination: Pagination::new(&input.req),
            progress: TimeProgress::new((input.req.query.start_time, input.req.query.end_time)),
            row_cap: resolved.row_cap,
            plan: PartitionPlan::Whole([input.req.query.start_time, input.req.query.end_time]),
            scan_size: 0,
            scan_records: 0,
            records: 0,
        }
    }

    /// Searches the whole window at once and sends the result as the search shaped it.
    async fn run_whole_window(&mut self) -> Result<(), infra::errors::Error> {
        let input = self.input;
        let mut res = self.search(&input.trace_id, &input.req, None).await?;
        self.run_vrl(&mut res)?;

        let window = (input.req.query.start_time, input.req.query.end_time);
        self.send_chunk(res, window, true).await;
        Ok(())
    }

    /// Splits the window into partitions and searches them in order until the page is full.
    #[tracing::instrument(name = "service:search:stream_execution:search_window", skip_all)]
    async fn run_partitions(&mut self) -> Result<(), infra::errors::Error> {
        let trace_id = &self.input.trace_id;
        self.plan = partition::plan_partitions(self.input).await?;
        let ranges = self.plan.ranges();
        let count = ranges.len();
        let partitions = self.plan.partitions();
        log::info!(
            "[SEARCH_STREAM trace_id {trace_id}] Found {count} steps in {} partitions: {ranges:?}, streaming aggs: {}",
            partitions.len(),
            self.plan.streaming_aggs().is_some(),
        );

        for steps in partitions {
            let idx = steps.end - 1;
            let Some((res, cache_hit_at)) = self.fetch_partition(steps, &ranges).await? else {
                break;
            };

            let (part_trace_id, part_req) = self.partition_request(idx, count, ranges[idx]);
            let req = (part_trace_id.as_str(), &part_req);
            if !self
                .answer(res, req, cache_hit_at, idx + 1 == count)
                .await?
                || !self.advance(ranges[idx]).await
                || self.page_is_full()
            {
                break;
            }
        }

        Ok(())
    }

    /// Searches a partition's steps in order and merges them into the chunk it sends; `None`
    /// once the client has left. A cell read from the row cache also returns when its read
    /// started, for its usage row.
    async fn fetch_partition(
        &mut self,
        steps: Range<usize>,
        ranges: &[[i64; 2]],
    ) -> Result<Option<(Response, Option<i64>)>, infra::errors::Error> {
        let streaming_aggs = self.plan.streaming_aggs().is_some();
        let mut merged = None;
        let mut cache_hit_at = None;
        for idx in steps.clone() {
            let (trace_id, req) = self.partition_request(idx, ranges.len(), ranges[idx]);
            let source = self.plan.step_source(idx);
            let (res, hit_at) = self.fetch_step(source, &trace_id, &req).await?;
            cache_hit_at = hit_at;
            merge_chunk(&mut merged, res, streaming_aggs);

            // The sent step's progress follows its chunk.
            if idx + 1 < steps.end && !self.advance(ranges[idx]).await {
                return Ok(None);
            }
        }
        Ok(merged.map(|res| (res, cache_hit_at)))
    }

    /// Counts `range` as searched and sends the progress; false once the client has left.
    async fn advance(&mut self, [start_time, end_time]: [i64; 2]) -> bool {
        let percent = self.progress.advance(start_time, end_time);
        self.emit.progress(percent).await
    }

    /// The trace id and request of step `idx` of `count` over `range`.
    fn partition_request(&self, idx: usize, count: usize, range: [i64; 2]) -> (String, Request) {
        let trace_id = &self.input.trace_id;
        let part_trace_id = if count == 1 {
            trace_id.clone()
        } else {
            format!("{trace_id}-{idx}")
        };

        let mut req = self.input.req.clone();
        [req.query.start_time, req.query.end_time] = range;
        req.query.size = self
            .pagination
            .rows_to_fetch(self.plan.streaming_aggs().is_some());
        req.query.from = 0;
        (part_trace_id, req)
    }

    /// Searches a step, or reads its cached cells and else caches it when it is whole cells; a
    /// cell read from the cache also returns when its read started, for its usage row.
    async fn fetch_step(
        &self,
        source: StepSource,
        trace_id: &str,
        req: &Request,
    ) -> Result<(Response, Option<i64>), infra::errors::Error> {
        let key = match source {
            StepSource::Search(slice) => {
                return Ok((self.search(trace_id, req, slice).await?, None));
            }
            StepSource::CachedRows(key, cells) => {
                let started_at = now_micros();
                let start = Instant::now();
                if let Some(mut res) = key.read_cells(&cells, req.query.size).await {
                    res.set_took(start.elapsed().as_millis() as usize);
                    res.set_trace_id(trace_id.to_string());
                    return Ok((res, Some(started_at)));
                }
                key
            }
            StepSource::RowsCell(key) => key,
        };

        // Cached cells that miss are searched again as one cell that supersedes them.
        let need = req.query.size;
        let mut cell_req = req.clone();
        cell_req.query.size = key.cell_rows();
        let mut res = self.search(trace_id, &cell_req, None).await?;
        key.write([req.query.start_time, req.query.end_time], &res);
        key.fit(&mut res, need);
        Ok((res, None))
    }

    /// Cuts `res` to the page, writes the usage row of a row cache hit and sends it; false once
    /// the client has left.
    async fn answer(
        &mut self,
        mut res: Response,
        (trace_id, req): (&str, &Request),
        cache_hit_at: Option<i64>,
        last: bool,
    ) -> Result<bool, infra::errors::Error> {
        self.cut_to_page(&mut res)?;

        if let Some(started_at) = cache_hit_at
            && self.usage_report().reports(req.search_type)
        {
            let streams = &self.finish.all_streams;
            report_cache_hit(self.input, streams, trace_id, req, &res, started_at).await;
        }

        let window = (req.query.start_time, req.query.end_time);
        Ok(self.send_chunk(res, window, last).await)
    }

    fn page_is_full(&self) -> bool {
        if !self.pagination.is_full() {
            return false;
        }

        let trace_id = &self.input.trace_id;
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
        true
    }

    /// Searches one partition; the search writes its usage row.
    async fn search(
        &self,
        trace_id: &str,
        req: &Request,
        streaming: Option<StreamingAggsSlice>,
    ) -> Result<Response, infra::errors::Error> {
        let input = self.input;
        let start = Instant::now();
        let mut res = cluster::search(input, trace_id, req, streaming, self.usage_report()).await?;

        res.set_took(start.elapsed().as_millis() as usize);
        res.set_trace_id(trace_id.to_string());
        add_partial_error_message(&mut res);
        Ok(res)
    }

    fn usage_report(&self) -> UsageReport<'a> {
        match self.input.usage {
            Usage::Always => UsageReport::Always(self.input.dashboard_info.as_ref()),
            Usage::ByType => UsageReport::ByType,
        }
    }

    /// Cuts a partition result down to its share of the requested page.
    fn cut_to_page(&mut self, res: &mut Response) -> Result<(), infra::errors::Error> {
        let streaming_aggs = self.plan.streaming_aggs().is_some();

        // Sorted first, so the cut rows are the ones the chunk order puts last. The VRL sees only
        // the rows this partition fetched, so the rows it drops are refilled by later partitions
        // alone.
        sort_unordered_chunk(res, self.input.fallback_order_by_col.as_deref());
        self.run_vrl(res)?;
        self.pagination.skip(res, streaming_aggs);
        if !streaming_aggs {
            self.pagination.take(res);
        }
        Ok(())
    }

    fn run_vrl(&self, res: &mut Response) -> Result<(), infra::errors::Error> {
        let Some(vrl) = &self.vrl else {
            return Ok(());
        };

        vrl.apply(res, &self.input.trace_id)?;
        res.total = res.hits.len();
        Ok(())
    }

    /// Finishes a chunk over `window`, counts it for the summary log and sends it; false once the
    /// client has left. `last` marks the window's final chunk.
    async fn send_chunk(&mut self, mut res: Response, window: (i64, i64), last: bool) -> bool {
        self.finish.apply(&mut res);

        // A streaming aggs chunk is replaced by the next, so only the last one is capped, else it
        // reads partial.
        let streaming_aggs = self.plan.streaming_aggs();
        if let Some(cap) = self.row_cap {
            if streaming_aggs.is_none() {
                apply_row_cap(&mut res, cap, self.records);
            } else if last {
                apply_row_cap(&mut res, cap, 0);
            }
        }

        self.scan_size += res.scan_size;
        self.scan_records += res.scan_records;
        // A streaming aggs chunk holds every row so far, so it replaces the count.
        if streaming_aggs.is_some() {
            self.records = res.hits.len();
        } else {
            self.records += res.hits.len();
        }

        self.emit
            .chunk(res, streaming_aggs.map(|run| run.state.id.as_str()), window)
            .await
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

/// Writes the Search usage row of a partition the row cache served, counting the rows it sent.
async fn report_cache_hit(
    input: &SearchInput,
    all_streams: &str,
    trace_id: &str,
    req: &Request,
    res: &Response,
    started_at: i64,
) {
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
        all_streams,
        input.stream_type,
        UsageType::Search,
        num_fn,
        started_at,
    )
    .await;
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
        CAPPED_RESULTS_MSG, ChunkFinish, Emitter, PARTIAL_ERROR_RESPONSE_MESSAGE, PartitionPlan,
        PartitionedSearch, ResolvedSearch, SearchInput, SearchVrl, add_partial_error_message,
        apply_range_warning, apply_row_cap, stream_search,
    };
    use crate::{
        datafusion::physical_plan::streaming_aggs_exec::state::StreamingAggsState,
        partition::aggregate::StreamingAggsRun,
    };

    fn resolved(vrl: Option<SearchVrl>, row_cap: Option<usize>) -> ResolvedSearch {
        ResolvedSearch {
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

    #[test]
    fn the_vrl_runs_on_the_fetched_rows_before_the_page_cut() {
        let mut req = Request::default();
        req.query.size = 2;
        let input = SearchInput::new("t", "org", StreamType::Logs, req);
        let (tx, _rx) = mpsc::channel(1);
        let page = |vrl: &str, hits: &[i64]| {
            let resolved = resolved(
                SearchVrl::new(Some(vrl), "default", vec!["logs".to_string()]),
                None,
            );
            let emit = Emitter::new("t".to_string(), tx.clone());
            let mut run = PartitionedSearch::new(&input, emit, resolved);
            let fetched = hits
                .iter()
                .take(run.pagination.rows_to_fetch(false) as usize);
            let mut res = Response {
                hits: fetched.map(|a| serde_json::json!({ "a": a })).collect(),
                ..Default::default()
            };
            run.cut_to_page(&mut res).unwrap();
            let rows = res
                .hits
                .iter()
                .map(|h| h["a"].as_i64().unwrap())
                .collect::<Vec<_>>();
            (rows, res.total)
        };

        assert_eq!(page("if .a == 4 { abort }", &[4, 3, 2, 1]), (vec![3], 1));
        let array = "#ResultArray#\n. = append(array!(.), [{\"a\": 9}])";
        assert_eq!(page(array, &[1]), (vec![1, 9], 2));
        assert_eq!(page(array, &[2, 1]), (vec![2, 1], 2));
    }

    #[tokio::test]
    async fn the_row_cap_cuts_only_the_last_streaming_aggs_chunk() {
        let input = SearchInput::new("t", "org", StreamType::Logs, Request::default());
        let (tx, mut rx) = mpsc::channel(2);
        let resolved = resolved(None, Some(2));
        let mut run = PartitionedSearch::new(&input, Emitter::new("t".to_string(), tx), resolved);
        let state = StreamingAggsState::new("s".into(), String::new(), None, false);
        run.plan = PartitionPlan::Aggregate(StreamingAggsRun::new(state, Vec::new(), false));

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
