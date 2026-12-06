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

use std::collections::HashMap;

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
use tokio::sync::mpsc;
use tracing::Instrument;
use usage_reporting::report_request_usage_stats;

use super::{EVENT_CHANNEL_SIZE, collect::fold_page, emit::Emitter, process_search_stream_request};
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
struct VrlUsage {
    org_id: String,
    stream_type: StreamType,
    sqls: Vec<String>,
    search_type: Option<SearchEventType>,
    search_event_context: Option<SearchEventContext>,
    started_at: i64,
    start: std::time::Instant,
}

/// Runs independent queries of one request concurrently, each in its own mode, and streams their
/// pages and errors tagged with their query index. Returns false when the client left early.
#[tracing::instrument(name = "service::search::search_multi_stream_h2", skip_all)]
pub async fn process_search_stream_request_multi(
    inputs: Vec<SearchInput>,
    sender: mpsc::Sender<Result<StreamResponses, QueryError>>,
    post_vrl: Option<String>,
) -> bool {
    let Some(first) = inputs.first() else {
        return true;
    };
    let (trace_id, org_id) = (first.trace_id.clone(), first.org_id.clone());
    let usage = VrlUsage {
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
        return false;
    }

    let buffer = post_vrl.is_some();
    let span = tracing::Span::current();
    let (progress_tx, progress_rx) = mpsc::channel(EVENT_CHANNEL_SIZE);
    let query_tasks: Vec<_> = inputs
        .into_iter()
        .enumerate()
        .map(|(query_index, mut input)| {
            input.trace_id = format!("{trace_id}-q{query_index}");
            let query = run_query(
                input,
                query_index,
                emit.clone(),
                progress_tx.clone(),
                buffer,
            );
            tokio::spawn(query.instrument(span.clone()))
        })
        .collect();
    // The progress channel closes once every query task drops its sender.
    drop(progress_tx);
    let progress = tokio::spawn(merge_progress(progress_rx, total_queries, emit.clone()));

    // Each query's last page in query order, kept only for the post-search VRL.
    let mut buffered = Vec::with_capacity(total_queries);
    for task in query_tasks {
        if emit.is_closed() {
            log::warn!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Sender closed, stopping early");
            return false;
        }
        let page = task.await.unwrap_or_else(|e| {
            log::error!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Task join error: {e}");
            None
        });
        if buffer {
            buffered.push(page);
        }
    }
    if let Err(e) = progress.await {
        log::error!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Progress task join error: {e}");
    }

    if let Some(input_fn) = &post_vrl {
        let pages = buffered.iter().flatten();
        let records = pages.clone().map(|p| p.total).max().unwrap_or_default();
        let scan_size: usize = pages.map(|p| p.scan_size).sum();
        apply_vrl_to_multi_results(&trace_id, &org_id, input_fn, buffered, &emit).await;
        report_vrl_usage(usage, records, scan_size).await;
    }

    log::info!("[HTTP2_STREAM_MULTI trace_id {trace_id}] All {total_queries} queries completed");
    emit.done().await;
    true
}

/// Runs one query of a multi search and forwards its events tagged with `query_index`. With
/// `buffer`, returns its last page for the post-search VRL instead and forwards no page.
async fn run_query(
    input: SearchInput,
    query_index: usize,
    emit: Emitter<QueryError>,
    progress: mpsc::Sender<(usize, usize)>,
    buffer: bool,
) -> Option<Response> {
    let trace_id = input.trace_id.clone();
    log::debug!(
        "[HTTP2_STREAM_MULTI trace_id {trace_id}] Starting query {query_index}: {}",
        input.req.query.sql
    );
    let (tx, mut rx) = mpsc::channel(EVENT_CHANNEL_SIZE);
    tokio::spawn(process_search_stream_request(input, tx).in_current_span());

    let mut buffered = None;
    while let Some(event) = rx.recv().await {
        let forwarded = match event {
            Ok(StreamResponses::SearchResponse {
                mut results,
                streaming_aggs,
                streaming_id,
                time_offset,
            }) => {
                if buffer {
                    fold_page(&mut buffered, results, streaming_aggs);
                    continue;
                }
                results.query_index = Some(query_index);
                let page = StreamResponses::SearchResponse {
                    results,
                    streaming_aggs,
                    streaming_id,
                    time_offset,
                };
                emit.forward(Ok(page)).await
            }
            Ok(StreamResponses::Progress { percent }) => {
                let _ = progress.send((query_index, percent)).await;
                continue;
            }
            Ok(StreamResponses::Done) => continue,
            Ok(other) => buffer || emit.forward(Ok(other)).await,
            Err(error) => {
                log::error!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Query error: {error}");
                emit.forward(Err(QueryError { query_index, error })).await;
                break;
            }
        };
        if !forwarded {
            break;
        }
    }
    log::debug!(
        "[HTTP2_STREAM_MULTI trace_id {trace_id}] Query {query_index} completed, buffered {} hits",
        buffered.as_ref().map_or(0, |res: &Response| res.hits.len())
    );
    buffered
}

/// Sends the average progress of a multi search's queries whenever it rises.
async fn merge_progress(
    mut progress: mpsc::Receiver<(usize, usize)>,
    total_queries: usize,
    emit: Emitter<QueryError>,
) {
    let mut by_query: HashMap<usize, usize> = HashMap::new();
    let mut last_sent = 0;
    while let Some((query_index, percent)) = progress.recv().await {
        by_query.insert(query_index, percent);
        let average = by_query.values().sum::<usize>() / total_queries;
        if average > last_sent {
            if !emit.progress(average).await {
                break;
            }
            last_sent = average;
        }
    }
}

/// Runs the post-search VRL over every query's last page, one response per query in query
/// order. Synchronous because `VRLRuntimeConfig` is `!Send` and cannot cross an `.await`.
fn compute_vrl_responses(
    trace_id: &str,
    org_id: &str,
    input_fn: &str,
    pages: Vec<Option<Response>>,
) -> Vec<Response> {
    let mut responses: Vec<Response> = pages
        .into_iter()
        .enumerate()
        .map(|(query_index, page)| {
            let mut res = page.unwrap_or_else(|| Response::new(0, 0));
            res.query_index = Some(query_index);
            res
        })
        .collect();

    let input_fn = input_fn.trim();
    let resolver = match super::vrl::compile(input_fn, org_id) {
        Ok(resolver) => resolver,
        Err(err) => {
            log::error!("[trace_id {trace_id}] search_multi_stream->vrl: compile err: {err:?}");
            for res in &mut responses {
                res.function_error = vec![err.clone()];
            }
            return responses;
        }
    };

    let hits = responses
        .iter_mut()
        .map(|res| std::mem::take(&mut res.hits))
        .collect();
    let (transformed, errors) = if RESULT_ARRAY.is_match(input_fn) {
        vrl_over_all_queries(org_id, &resolver, hits)
    } else {
        vrl_per_row(org_id, &resolver, hits)
    };
    for msg in errors.iter().flatten() {
        log::error!("[trace_id {trace_id}] Error applying vrl function in multi_stream: {msg}");
    }

    for ((res, rows), error) in responses.iter_mut().zip(transformed).zip(errors) {
        res.hits = rows;
        res.function_error.extend(error);
    }
    responses
}

/// A `#ResultArray#` VRL: one call over `[[query0 rows], [query1 rows], ...]`, which returns
/// the same shape. One call fails every query's rows together, so all share its message.
fn vrl_over_all_queries(
    org_id: &str,
    resolver: &VRLResultResolver,
    queries: Vec<Vec<json::Value>>,
) -> (Vec<Vec<json::Value>>, Vec<Option<String>>) {
    let query_num = queries.len();
    let rows = queries.iter().map(Vec::len).sum();
    let all = queries.into_iter().map(json::Value::Array).collect();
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

    let per_query = ret.as_array().map(Vec::as_slice).unwrap_or_default();
    let transformed = (0..query_num)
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
    (transformed, vec![errors.message(); query_num])
}

/// A row VRL: each query's rows one by one, keeping the rows that stay objects.
fn vrl_per_row(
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

/// Runs the post-search VRL and sends each query's transformed rows as one page.
async fn apply_vrl_to_multi_results(
    trace_id: &str,
    org_id: &str,
    input_fn: &str,
    pages: Vec<Option<Response>>,
    emit: &Emitter<QueryError>,
) {
    for res in compute_vrl_responses(trace_id, org_id, input_fn, pages) {
        let page = StreamResponses::SearchResponse {
            results: res,
            streaming_aggs: false,
            streaming_id: None,
            time_offset: TimeOffset {
                start_time: 0,
                end_time: 0,
            },
        };
        if !emit.forward(Ok(page)).await {
            break;
        }
    }
}

/// Writes the usage row of a post-search VRL, which runs once over every query's rows.
async fn report_vrl_usage(usage: VrlUsage, records: usize, scan_size: usize) {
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
        Emitter, QueryError, SearchInput, apply_vrl_to_multi_results,
        process_search_stream_request_multi,
    };

    type StreamItem = Result<StreamResponses, QueryError>;

    fn full_channel() -> (mpsc::Sender<StreamItem>, mpsc::Receiver<StreamItem>) {
        let (tx, rx) = mpsc::channel(1);
        tx.try_send(Ok(StreamResponses::Done)).unwrap();
        (tx, rx)
    }

    /// Helper: collect all StreamResponses::SearchResponse from the receiver channel.
    fn page(hits: Vec<json::Value>) -> Option<Response> {
        let mut res = Response::new(0, 10);
        res.hits = hits;
        Some(res)
    }

    async fn collect_responses(mut rx: mpsc::Receiver<StreamItem>) -> Vec<Response> {
        let mut responses = Vec::new();
        while let Some(Ok(StreamResponses::SearchResponse { results, .. })) = rx.recv().await {
            responses.push(results);
        }
        responses
    }

    /// Test that a valid #ResultArray# VRL function is applied to the combined 2D array
    /// and the transformed results are sent back with correct query_index values.
    ///
    /// VRL: Takes the 2D input array, builds a new 2D array where each inner array has
    /// a single summary object with a "total" field = length of that query's hits.
    #[tokio::test]
    async fn test_apply_vrl_result_array_transforms_and_splits() {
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

        let (tx, rx) = mpsc::channel(100);

        let buffered = vec![
            page(vec![
                json::json!({"msg": "a"}),
                json::json!({"msg": "b"}),
                json::json!({"msg": "c"}),
            ]),
            page(vec![json::json!({"msg": "x"})]),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            buffered,
            &Emitter::new(String::new(), tx),
        )
        .await;

        let responses = collect_responses(rx).await;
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
    #[tokio::test]
    async fn test_apply_vrl_compile_error_returns_original_hits() {
        let invalid_vrl = "#ResultArray# \nthis_is_not_valid_vrl!!!";

        let (tx, rx) = mpsc::channel(100);

        let buffered = vec![
            page(vec![json::json!({"msg": "a"})]),
            page(vec![json::json!({"msg": "b"})]),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            invalid_vrl,
            buffered,
            &Emitter::new(String::new(), tx),
        )
        .await;

        let responses = collect_responses(rx).await;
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

    #[tokio::test]
    async fn test_apply_vrl_runtime_error_sets_function_error_only_on_failing_query() {
        let vrl_fn = ".x = parse_json!(.m)";
        let (tx, rx) = mpsc::channel(100);
        let buffered = vec![
            page(vec![json::json!({"m": "{\"a\":1}"})]),
            page(vec![json::json!({"m": "not json"})]),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            buffered,
            &Emitter::new(String::new(), tx),
        )
        .await;

        let responses = collect_responses(rx).await;
        assert_eq!(responses.len(), 2);
        assert!(responses[0].function_error.is_empty());
        assert_eq!(responses[1].function_error.len(), 1);
        assert!(
            responses[1].function_error[0].starts_with("Query function failed on 1 of 1 rows: "),
            "{:?}",
            responses[1].function_error
        );
    }

    #[tokio::test]
    async fn test_apply_vrl_result_array_runtime_error_counts_all_rows() {
        let vrl_fn = "#ResultArray# \n. = parse_json!(\"not json\")";
        let (tx, rx) = mpsc::channel(100);
        let buffered = vec![
            page(vec![json::json!({"a": 1}), json::json!({"a": 2})]),
            page(vec![json::json!({"a": 3})]),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            buffered,
            &Emitter::new(String::new(), tx),
        )
        .await;

        let responses = collect_responses(rx).await;
        assert!(
            responses[0].function_error[0].starts_with("Query function failed on 3 of 3 rows: "),
            "{:?}",
            responses[0].function_error
        );
    }

    /// Test with empty hits for some queries — VRL should still process correctly
    /// and return empty arrays for those query slots.
    #[tokio::test]
    async fn test_apply_vrl_handles_empty_query_hits() {
        // VRL that returns the input as-is
        let vrl_fn = "#ResultArray# \n. = array!(.)\n.";

        let (tx, rx) = mpsc::channel(100);

        let buffered = vec![
            page(vec![json::json!({"msg": "data"})]),
            // A query that failed or returned nothing leaves no page.
            None,
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            buffered,
            &Emitter::new(String::new(), tx),
        )
        .await;

        let responses = collect_responses(rx).await;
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
    async fn test_search_multi_stream_leaves_no_span_entered_while_suspended() {
        let _subscriber = tracing::subscriber::set_default(Registry::default());
        let (tx, _rx) = full_channel();
        let mut fut = std::pin::pin!(
            process_search_stream_request_multi(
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
