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

//! Multi search: several independent queries of one request, streamed with their query index.

use std::sync::{
    Arc,
    atomic::{AtomicUsize, Ordering},
};

use config::{
    meta::{
        function::{RESULT_ARRAY, VRLResultResolver},
        search::{Response, SearchEventContext, SearchEventType, StreamResponses, TimeOffset},
        self_reporting::usage::{RequestStats, UsageType},
        sql::resolve_stream_names,
        stream::StreamType,
    },
    utils::{flatten, json},
};
use tokio::{
    sync::mpsc,
    task::{AbortHandle, JoinHandle},
};
use tracing::Instrument;
use usage_reporting::report_request_usage_stats;

use super::{EVENT_CHANNEL_SIZE, collect::merge_chunk, emit::Emitter, stream_search};
use crate::input::SearchInput;

/// A failed query of a multi search, with its index so the client knows which query it ends.
#[derive(Debug)]
pub struct QueryError {
    pub query_index: usize,
    pub error: infra::errors::Error,
}

impl std::fmt::Display for QueryError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "query {}: {}", self.query_index, self.error)
    }
}

/// What the usage row of a multi search's post-search VRL records about the request.
struct PostVrlUsage {
    org_id: String,
    stream_type: StreamType,
    sqls: Vec<String>,
    search_type: Option<SearchEventType>,
    search_event_context: Option<SearchEventContext>,
    started_at: i64,
    start: std::time::Instant,
}

/// Each query's latest progress, and the highest average already sent.
struct QueryProgress {
    by_query: Vec<AtomicUsize>,
    // Held across the send, so the queries' tasks cannot reorder their averages on the way out.
    sent: tokio::sync::Mutex<usize>,
}

impl QueryProgress {
    fn new(total_queries: usize) -> Self {
        Self {
            by_query: (0..total_queries).map(|_| AtomicUsize::new(0)).collect(),
            sent: tokio::sync::Mutex::new(0),
        }
    }

    /// Records `percent` for `query_index` and sends the average when it rose past the sent one;
    /// false once the client has left.
    async fn report(&self, query_index: usize, percent: usize, emit: &Emitter<QueryError>) -> bool {
        let Some(slot) = self.by_query.get(query_index) else {
            return true;
        };
        slot.store(percent, Ordering::Relaxed);

        let mut sent = self.sent.lock().await;
        let sum: usize = self
            .by_query
            .iter()
            .map(|p| p.load(Ordering::Relaxed))
            .sum();
        let average = sum / self.by_query.len();
        if average <= *sent {
            return true;
        }

        *sent = average;
        emit.progress(average).await
    }
}

/// Aborts the spawned queries when the multi search ends or is dropped before they finish.
struct AbortQueries(Vec<AbortHandle>);

impl Drop for AbortQueries {
    fn drop(&mut self) {
        self.0.iter().for_each(AbortHandle::abort);
    }
}

/// Runs a request's queries concurrently and streams their chunks and errors by query index.
/// Returns None if the client left, else the failures it reported only in post-VRL pages.
#[tracing::instrument(name = "service::search::search_multi_stream_h2", skip_all)]
pub async fn stream_multi_search(
    inputs: Vec<SearchInput>,
    sender: mpsc::Sender<Result<StreamResponses, QueryError>>,
    post_vrl: Option<String>,
) -> Option<Vec<QueryError>> {
    let Some(first) = inputs.first() else {
        return Some(vec![]);
    };

    let (trace_id, org_id) = (first.trace_id.clone(), first.org_id.clone());
    let usage = PostVrlUsage {
        org_id: org_id.clone(),
        stream_type: first.stream_type,
        sqls: inputs.iter().map(|i| i.req.query.sql.clone()).collect(),
        search_type: first.req.search_type,
        search_event_context: first.req.search_event_context.clone(),
        started_at: chrono::Utc::now().timestamp_micros(),
        start: std::time::Instant::now(),
    };

    let total_queries = inputs.len();
    log::debug!(
        "[HTTP2_STREAM_MULTI trace_id {trace_id}] Processing {total_queries} queries for org_id: {org_id}, post VRL: {}",
        post_vrl.is_some()
    );

    let emit = Emitter::new(trace_id.clone(), sender).start().await;
    if emit.is_closed() {
        return None;
    }

    let buffer = post_vrl.is_some();
    let span = tracing::Span::current();
    let progress = Arc::new(QueryProgress::new(total_queries));
    let query_tasks = inputs
        .into_iter()
        .enumerate()
        .map(|(query_index, mut input)| {
            input.trace_id = format!("{trace_id}-q{query_index}");
            let query = run_query(input, query_index, emit.clone(), progress.clone(), buffer);
            tokio::spawn(query.instrument(span.clone()))
        })
        .collect::<Vec<_>>();
    let _abort = AbortQueries(query_tasks.iter().map(JoinHandle::abort_handle).collect());

    // Each query's last chunk in query order, kept only for the post-search VRL.
    let mut buffered = Vec::with_capacity(total_queries);
    let mut held = Vec::new();
    for (query_index, task) in query_tasks.into_iter().enumerate() {
        if emit.is_closed() {
            log::warn!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Sender closed, stopping early");
            return None;
        }

        // A panicked query sent no error of its own, so the client hears it here.
        let result = task.await.unwrap_or_else(|e| {
            log::error!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Task join error: {e}");
            Err(infra::errors::Error::Message(format!(
                "query task failed: {e}"
            )))
        });

        // An error event ends the client's whole stream, so a buffered query's waits for its page.
        let chunk = match result {
            Ok(chunk) => chunk,
            Err(error) if buffer => {
                held.push(QueryError { query_index, error });
                None
            }
            Err(error) => {
                emit.send(Err(QueryError { query_index, error })).await;
                None
            }
        };
        if buffer {
            buffered.push(chunk);
        }
    }

    if let Some(input_fn) = &post_vrl {
        let chunks = buffered.iter().flatten();
        let records = chunks.clone().map(|p| p.total).max().unwrap_or_default();
        let scan_size: usize = chunks.map(|p| p.scan_size).sum();
        let (pages, compiled) = run_post_vrl(&trace_id, &org_id, input_fn, buffered);
        send_post_vrl_pages(&emit, pages, &held).await;
        if compiled {
            report_post_vrl_usage(usage, records, scan_size).await;
        }
    }

    log::info!("[HTTP2_STREAM_MULTI trace_id {trace_id}] All {total_queries} queries completed");
    emit.done().await;
    Some(held)
}

/// Runs one query of a multi search and forwards its events tagged with `query_index`. With
/// `buffer`, returns its last chunk or its error for the post-search VRL instead of forwarding.
async fn run_query(
    input: SearchInput,
    query_index: usize,
    emit: Emitter<QueryError>,
    progress: Arc<QueryProgress>,
    buffer: bool,
) -> Result<Option<Response>, infra::errors::Error> {
    let trace_id = input.trace_id.clone();
    log::debug!(
        "[HTTP2_STREAM_MULTI trace_id {trace_id}] Starting query {query_index}: {}",
        input.req.query.sql
    );

    let (tx, rx) = mpsc::channel(EVENT_CHANNEL_SIZE);
    let relay = async {
        // Owned here, so leaving the relay closes the channel and the search stops sending.
        let mut rx = rx;

        let (mut buffered, mut failure) = (None, None);
        while let Some(event) = rx.recv().await {
            let forwarded = match event {
                Ok(StreamResponses::SearchResponse {
                    mut results,
                    streaming_aggs,
                    streaming_id,
                    time_offset,
                }) => {
                    if buffer {
                        merge_chunk(&mut buffered, results, streaming_aggs);
                        continue;
                    }
                    results.query_index = Some(query_index);
                    let chunk = StreamResponses::SearchResponse {
                        results,
                        streaming_aggs,
                        streaming_id,
                        time_offset,
                    };
                    emit.send(Ok(chunk)).await
                }
                Ok(StreamResponses::Progress { percent }) => {
                    progress.report(query_index, percent, &emit).await
                }
                Ok(StreamResponses::Done) => continue,
                Ok(other) => buffer || emit.send(Ok(other)).await,
                Err(error) => {
                    log::error!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Query error: {error}");
                    if buffer {
                        failure = Some(error);
                    } else {
                        emit.send(Err(QueryError { query_index, error })).await;
                    }
                    break;
                }
            };

            if !forwarded {
                break;
            }
        }
        failure.map_or(Ok(buffered), Err)
    };

    let (_, buffered) = futures::join!(stream_search(input, tx), relay);
    log::debug!(
        "[HTTP2_STREAM_MULTI trace_id {trace_id}] Query {query_index} completed, buffered {} hits",
        buffered
            .as_ref()
            .map_or(0, |res| res.as_ref().map_or(0, |r| r.hits.len()))
    );
    buffered
}

/// Sends the post-search VRL's pages, a held query failure marking its page partial.
async fn send_post_vrl_pages(
    emit: &Emitter<QueryError>,
    mut pages: Vec<Response>,
    held: &[QueryError],
) {
    for failure in held {
        if let Some(page) = pages.get_mut(failure.query_index) {
            page.is_partial = true;
            page.function_error.push(failure.to_string());
        }
    }

    for results in pages {
        let chunk = StreamResponses::SearchResponse {
            results,
            streaming_aggs: false,
            streaming_id: None,
            time_offset: TimeOffset {
                start_time: 0,
                end_time: 0,
            },
        };
        if !emit.send(Ok(chunk)).await {
            break;
        }
    }
}

/// Runs the post-search VRL over every query's last chunk, one response per query in query
/// order, and whether it compiled. Synchronous because `VRLRuntimeConfig` is `!Send`.
fn run_post_vrl(
    trace_id: &str,
    org_id: &str,
    input_fn: &str,
    chunks: Vec<Option<Response>>,
) -> (Vec<Response>, bool) {
    let mut responses: Vec<Response> = chunks
        .into_iter()
        .enumerate()
        .map(|(query_index, chunk)| {
            let mut res = chunk.unwrap_or_else(|| Response::new(0, 0));
            res.query_index = Some(query_index);
            res
        })
        .collect();

    let input_fn = input_fn.trim();
    let resolver = match super::vrl::compile(input_fn, org_id) {
        Ok(resolver) => resolver,
        Err(err) => {
            log::error!("[trace_id {trace_id}] search_multi_stream->vrl: compile err: {err:?}");
            // Partial, so an alert does not judge its threshold on the untransformed rows.
            for res in &mut responses {
                res.is_partial = true;
                res.function_error.push(err.clone());
            }
            return (responses, false);
        }
    };

    let hits: Vec<Vec<json::Value>> = responses
        .iter_mut()
        .map(|res| std::mem::take(&mut res.hits))
        .collect();
    let (transformed, errors) = if RESULT_ARRAY.is_match(input_fn) {
        let query_num = hits.len();
        match post_vrl_result_array(org_id, &resolver, &hits) {
            (Some(rows), error) => {
                let groups = rows.len();
                (rows, vec![error; groups])
            }
            (None, error) => {
                // Partial, so an alert does not judge rows the VRL never shaped.
                for res in &mut responses {
                    res.is_partial = true;
                }
                (hits, vec![error; query_num])
            }
        }
    } else {
        post_vrl_rows(org_id, &resolver, hits)
    };

    for msg in errors.iter().flatten() {
        log::error!("[trace_id {trace_id}] Error applying vrl function in multi_stream: {msg}");
    }

    // A VRL may return more groups than queries, and each extra group is a page of its own.
    for query_index in responses.len()..transformed.len() {
        let mut res = Response::new(0, 0);
        res.query_index = Some(query_index);
        responses.push(res);
    }

    for ((res, rows), error) in responses.iter_mut().zip(transformed).zip(errors) {
        res.hits = rows;
        res.function_error.extend(error);
    }
    (responses, true)
}

/// A `#ResultArray#` VRL: one call over `[[query0 rows], [query1 rows], ...]`, which must return
/// the same shape, else None. One call fails every query's rows together, so all share its message.
fn post_vrl_result_array(
    org_id: &str,
    resolver: &VRLResultResolver,
    queries: &[Vec<json::Value>],
) -> (Option<Vec<Vec<json::Value>>>, Option<String>) {
    let query_num = queries.len();
    let rows = queries.iter().map(Vec::len).sum();
    let all = queries.iter().cloned().map(json::Value::Array).collect();

    let mut runtime = transform::init_vrl_runtime();
    let (ret, err) = transform::apply_vrl_fn_checked(
        &mut runtime,
        resolver,
        json::Value::Array(all),
        org_id,
        &[String::new()],
    );
    let mut errors = transform::VrlRunErrors::default();
    errors.record_rows(rows, err);

    let Some(per_query) = ret
        .as_array()
        .filter(|q| q.iter().all(json::Value::is_array))
    else {
        let message = errors.message();
        return (
            None,
            message.or_else(|| Some("the function must return one array per query".to_string())),
        );
    };
    let transformed = (0..query_num.max(per_query.len()))
        .map(|qi| {
            let rows = per_query.get(qi).and_then(|v| v.as_array());
            rows.into_iter()
                .flatten()
                .filter_map(|v| match v {
                    json::Value::Object(_) => flatten::flatten(v.clone()).ok(),
                    json::Value::Array(_) => Some(v.clone()),
                    _ => None,
                })
                .collect()
        })
        .collect();
    (Some(transformed), errors.message())
}

/// A row VRL: each query's rows one by one, keeping the rows that stay objects.
fn post_vrl_rows(
    org_id: &str,
    resolver: &VRLResultResolver,
    queries: Vec<Vec<json::Value>>,
) -> (Vec<Vec<json::Value>>, Vec<Option<String>>) {
    let mut runtime = transform::init_vrl_runtime();
    let mut errors = Vec::with_capacity(queries.len());

    let transformed = queries
        .into_iter()
        .map(|hits| {
            let mut query_errors = transform::VrlRunErrors::default();
            let rows = hits
                .into_iter()
                .filter_map(|hit| {
                    let (ret, err) = transform::apply_vrl_row_checked(
                        &mut runtime,
                        resolver,
                        hit,
                        org_id,
                        &[String::new()],
                    );
                    query_errors.record(err);
                    ret.is_object()
                        .then(|| flatten::flatten(ret).ok())
                        .flatten()
                })
                .collect();
            errors.push(query_errors.message());
            rows
        })
        .collect();

    (transformed, errors)
}

/// Writes the usage row of a post-search VRL, which runs once over every query's rows.
async fn report_post_vrl_usage(usage: PostVrlUsage, records: usize, scan_size: usize) {
    let streams = usage
        .sqls
        .last()
        .and_then(|sql| resolve_stream_names(sql).ok())
        .unwrap_or_default();

    let req_stats = RequestStats {
        records: records as i64,
        response_time: usage.start.elapsed().as_secs_f64() * 1000.0,
        size: scan_size as f64,
        request_body: json::to_string(&usage.sqls).ok(),
        search_type: usage.search_type,
        search_event_context: usage.search_event_context,
        ..Default::default()
    };

    // The request stats already count the function, so the call names none.
    report_request_usage_stats(
        req_stats,
        &usage.org_id,
        &streams.join(","),
        usage.stream_type,
        UsageType::Functions,
        0,
        usage.started_at,
    )
    .await;
}

#[cfg(test)]
mod tests {
    use config::{
        meta::{
            search::{Request, Response, StreamResponses},
            stream::StreamType,
        },
        utils::json,
    };
    use tokio::sync::mpsc;
    use tracing::Instrument;
    use tracing_subscriber::Registry;

    use super::{
        AbortQueries, Emitter, QueryError, QueryProgress, SearchInput, run_post_vrl,
        send_post_vrl_pages, stream_multi_search,
    };

    type StreamItem = Result<StreamResponses, QueryError>;

    fn full_channel() -> (mpsc::Sender<StreamItem>, mpsc::Receiver<StreamItem>) {
        let (tx, rx) = mpsc::channel(1);
        tx.try_send(Ok(StreamResponses::Done)).unwrap();
        (tx, rx)
    }

    /// Helper: collect all StreamResponses::SearchResponse from the receiver channel.
    fn chunk(hits: Vec<json::Value>) -> Option<Response> {
        let mut res = Response::new(0, 10);
        res.hits = hits;
        Some(res)
    }

    #[test]
    fn a_post_vrl_compile_error_keeps_the_query_s_own_errors() {
        let mut first = chunk(vec![json::json!({"a": 1})]);
        first.as_mut().unwrap().function_error = vec!["clamped".to_string()];

        let (responses, compiled) = run_post_vrl("t", "", "#ResultArray#\n. = [", vec![first]);
        assert!(!compiled);
        assert!(responses[0].is_partial);
        assert_eq!(responses[0].function_error.len(), 2);
        assert_eq!(responses[0].function_error[0], "clamped");
    }

    /// Test that a valid #ResultArray# VRL function is applied to the combined 2D array
    /// and the transformed results are sent back with correct query_index values.
    ///
    /// VRL: Takes the 2D input array, builds a new 2D array where each inner array has
    /// a single summary object with a "total" field = length of that query's hits.
    #[test]
    fn test_apply_vrl_result_array_transforms_and_splits() {
        let vrl_fn = r#"#ResultArray#
result = array!(.)
output = []
for_each(result) -> |_idx, query_hits| {
    items = array!(query_hits)
    summary = { "total": length(items) }
    output = push(output, [summary])
}
. = output
."#;

        let buffered = vec![
            chunk(vec![
                json::json!({"msg": "a"}),
                json::json!({"msg": "b"}),
                json::json!({"msg": "c"}),
            ]),
            chunk(vec![json::json!({"msg": "x"})]),
        ];

        let (responses, _) = run_post_vrl("test-trace", "", vrl_fn, buffered);
        assert_eq!(responses.len(), 2, "Should send one response per query");

        // Query 0 had 3 hits → summary should have total=3
        assert_eq!(responses[0].query_index, Some(0));
        assert_eq!(responses[0].hits.len(), 1);
        assert_eq!(responses[0].hits[0]["total"], json::json!(3));

        // Query 1 had 1 hit → summary should have total=1
        assert_eq!(responses[1].query_index, Some(1));
        assert_eq!(responses[1].hits.len(), 1);
        assert_eq!(responses[1].hits[0]["total"], json::json!(1));
    }

    /// Test that when VRL compilation fails, the original un-transformed results are
    /// sent back with function_error populated on each response.
    #[test]
    fn test_apply_vrl_compile_error_returns_original_hits() {
        let invalid_vrl = "#ResultArray# \nthis_is_not_valid_vrl!!!";

        let buffered = vec![
            chunk(vec![json::json!({"msg": "a"})]),
            chunk(vec![json::json!({"msg": "b"})]),
        ];

        let (responses, _) = run_post_vrl("test-trace", "", invalid_vrl, buffered);
        assert_eq!(
            responses.len(),
            2,
            "Should still send responses on compile error"
        );

        // Original hits should be preserved
        assert_eq!(responses[0].hits, vec![json::json!({"msg": "a"})]);
        assert_eq!(responses[1].hits, vec![json::json!({"msg": "b"})]);

        // function_error should be set
        assert!(!responses[0].function_error.is_empty());
        assert!(!responses[1].function_error.is_empty());

        // query_index should be set correctly
        assert_eq!(responses[0].query_index, Some(0));
        assert_eq!(responses[1].query_index, Some(1));
    }

    #[test]
    fn test_apply_vrl_runtime_error_sets_function_error_only_on_failing_query() {
        let vrl_fn = ".x = parse_json!(.m)";
        let buffered = vec![
            chunk(vec![json::json!({"m": "{\"a\":1}"})]),
            chunk(vec![json::json!({"m": "not json"})]),
        ];

        let (responses, _) = run_post_vrl("test-trace", "", vrl_fn, buffered);
        assert_eq!(responses.len(), 2);
        assert!(responses[0].function_error.is_empty());
        assert_eq!(responses[1].function_error.len(), 1);
        assert!(
            responses[1].function_error[0].starts_with("Query function failed on 1 of 1 rows: "),
            "{:?}",
            responses[1].function_error
        );
    }

    #[test]
    fn test_apply_vrl_result_array_runtime_error_counts_all_rows() {
        let vrl_fn = "#ResultArray# \n. = parse_json!(\"not json\")";
        let buffered = vec![
            chunk(vec![json::json!({"a": 1}), json::json!({"a": 2})]),
            chunk(vec![json::json!({"a": 3})]),
        ];

        let (responses, _) = run_post_vrl("test-trace", "", vrl_fn, buffered);
        assert!(
            responses[0].function_error[0].starts_with("Query function failed on 3 of 3 rows: "),
            "{:?}",
            responses[0].function_error
        );
        assert_eq!(responses[1].hits, vec![json::json!({"a": 3})]);
    }

    #[test]
    fn a_result_array_vrl_group_past_the_last_query_is_its_own_page() {
        let buffered = vec![chunk(vec![json::json!({"a": 1})])];

        let vrl_fn = "#ResultArray# \n. = [[{\"a\": 1}], [{\"summary\": 2}]]";
        let (responses, _) = run_post_vrl("t", "", vrl_fn, buffered);
        assert_eq!(responses.len(), 2);
        assert_eq!(responses[1].query_index, Some(1));
        assert_eq!(responses[1].hits, vec![json::json!({"summary": 2})]);
    }

    #[test]
    fn a_result_array_vrl_returning_one_flat_array_keeps_the_rows() {
        let buffered = vec![
            chunk(vec![json::json!({"a": 1})]),
            chunk(vec![json::json!({"a": 2})]),
        ];

        let vrl_fn = "#ResultArray# \n. = [{\"flat\": 1}]";
        let (responses, compiled) = run_post_vrl("t", "", vrl_fn, buffered);
        assert!(compiled);
        for (res, a) in responses.iter().zip([1, 2]) {
            assert!(res.is_partial);
            assert_eq!(res.hits, vec![json::json!({"a": a})]);
            assert_eq!(
                res.function_error,
                vec!["the function must return one array per query"]
            );
        }
    }

    /// Test with empty hits for some queries — VRL should still process correctly
    /// and return empty arrays for those query slots.
    #[test]
    fn test_apply_vrl_handles_empty_query_hits() {
        // VRL that returns the input as-is
        let vrl_fn = "#ResultArray# \n. = array!(.)\n.";

        // The second query failed or returned nothing, so it leaves no chunk.
        let buffered = vec![chunk(vec![json::json!({"msg": "data"})]), None];

        let (responses, _) = run_post_vrl("test-trace", "", vrl_fn, buffered);
        assert_eq!(responses.len(), 2);

        assert_eq!(responses[0].query_index, Some(0));
        assert_eq!(responses[0].hits.len(), 1);

        assert_eq!(responses[1].query_index, Some(1));
        assert!(
            responses[1].hits.is_empty(),
            "Empty query should produce empty hits"
        );
    }

    #[tokio::test]
    async fn progress_sends_only_a_rising_average() {
        let (tx, mut rx) = mpsc::channel(8);
        let emit = Emitter::new("t".to_string(), tx);
        let progress = QueryProgress::new(2);

        assert!(progress.report(0, 40, &emit).await);
        assert!(progress.report(1, 60, &emit).await);
        assert!(progress.report(1, 60, &emit).await);
        assert!(progress.report(0, 30, &emit).await);
        drop(emit);

        let mut sent = vec![];
        while let Some(Ok(StreamResponses::Progress { percent })) = rx.recv().await {
            sent.push(percent);
        }
        assert_eq!(sent, vec![20, 50]);
    }

    #[tokio::test]
    async fn a_held_failure_marks_its_page_partial_instead_of_ending_the_stream() {
        let (tx, mut rx) = mpsc::channel(8);
        let emit = Emitter::new("t".to_string(), tx);
        let held = [QueryError {
            query_index: 1,
            error: infra::errors::Error::Message("query 1 broke".to_string()),
        }];

        send_post_vrl_pages(&emit, vec![Response::default(), Response::default()], &held).await;
        drop(emit);

        let mut pages = vec![];
        while let Some(event) = rx.recv().await {
            let Ok(StreamResponses::SearchResponse { results, .. }) = event else {
                panic!("expected only pages");
            };
            pages.push(results);
        }
        assert_eq!(pages.len(), 2);
        assert!(!pages[0].is_partial);
        assert!(pages[1].is_partial);
        assert!(pages[1].function_error[0].contains("query 1 broke"));
    }

    #[tokio::test]
    async fn dropping_the_multi_search_aborts_its_queries() {
        let task = tokio::spawn(std::future::pending::<()>());
        drop(AbortQueries(vec![task.abort_handle()]));
        assert!(task.await.unwrap_err().is_cancelled());
    }

    #[tokio::test]
    async fn test_search_multi_stream_leaves_no_span_entered_while_suspended() {
        let _subscriber = tracing::subscriber::set_default(Registry::default());
        let (tx, _rx) = full_channel();
        let mut fut = std::pin::pin!(
            stream_multi_search(
                vec![
                    SearchInput::new("trace", "org", StreamType::Logs, Request::default())
                        .with_user_id(Some("user"))
                ],
                tx,
                None,
            )
            .instrument(tracing::info_span!("search"))
        );

        assert!(futures::poll!(fut.as_mut()).is_pending());
        assert!(tracing::Span::current().is_none());
    }
}
