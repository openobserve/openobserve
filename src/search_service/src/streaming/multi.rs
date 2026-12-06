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
use vector_enrichment::TableRegistry;

use super::{EVENT_CHANNEL_SIZE, collect::fold_page, emit::Emitter, process_search_stream_request};
use crate::input::SearchInput;

/// One query of a multi search held for the post-search VRL: its index, rows and last page.
type BufferedQuery = (usize, Vec<json::Value>, Option<Response>);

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
    let emit = Emitter::new(trace_id.clone(), sender);
    if !emit.progress(0).await {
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
            (query_index, tokio::spawn(query.instrument(span.clone())))
        })
        .collect();
    // The progress channel closes once every query task drops its sender.
    drop(progress_tx);
    let progress = tokio::spawn(merge_progress(progress_rx, total_queries, emit.clone()));

    let mut buffered_results: Vec<BufferedQuery> = Vec::with_capacity(total_queries);
    for (query_index, task) in query_tasks {
        if emit.is_closed() {
            log::warn!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Sender closed, stopping early");
            return false;
        }
        match task.await {
            Ok(result) if buffer => buffered_results.push(result),
            Ok(_) => {}
            Err(e) => {
                log::error!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Task join error: {e}");
                if buffer {
                    buffered_results.push((query_index, Vec::new(), None));
                }
            }
        }
    }
    if let Err(e) = progress.await {
        log::error!("[HTTP2_STREAM_MULTI trace_id {trace_id}] Progress task join error: {e}");
    }

    if let Some(input_fn) = &post_vrl {
        let metas = buffered_results
            .iter()
            .filter_map(|(_, _, meta)| meta.as_ref());
        let records = metas.clone().map(|m| m.total).max().unwrap_or_default();
        let scan_size: usize = metas.map(|m| m.scan_size).sum();
        apply_vrl_to_multi_results(
            &trace_id,
            &org_id,
            input_fn,
            &mut buffered_results,
            total_queries,
            &emit,
        )
        .await;
        report_vrl_usage(usage, records, scan_size).await;
    }
    log::info!("[HTTP2_STREAM_MULTI trace_id {trace_id}] All {total_queries} queries completed");
    emit.done().await;
    true
}

/// Runs one query of a multi search and forwards its events tagged with `query_index`. With
/// `buffer`, keeps its rows for the post-search VRL instead and forwards none of them.
async fn run_query(
    input: SearchInput,
    query_index: usize,
    emit: Emitter<QueryError>,
    progress: mpsc::Sender<(usize, usize)>,
    buffer: bool,
) -> BufferedQuery {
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
    let hits = buffered
        .as_mut()
        .map(|res: &mut Response| std::mem::take(&mut res.hits))
        .unwrap_or_default();
    log::debug!(
        "[HTTP2_STREAM_MULTI trace_id {trace_id}] Query {query_index} completed, buffered {} hits",
        hits.len()
    );
    (query_index, hits, buffered)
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

/// Synchronous VRL compilation and execution for multi-stream results.
///
/// This is extracted as a non-async function because `VRLRuntimeConfig` is `!Send` and
/// cannot exist across `.await` points in the async `apply_vrl_to_multi_results`.
fn compute_vrl_responses(
    trace_id: &str,
    org_id: &str,
    input_fn: &str,
    buffered_results: &mut Vec<BufferedQuery>,
    total_queries: usize,
) -> Vec<Response> {
    let input_fn = input_fn.trim().to_string();
    let apply_over_hits = RESULT_ARRAY.is_match(&input_fn);

    log::debug!(
        "[trace_id {trace_id}] compute_vrl_responses: apply_over_hits={apply_over_hits}, total_queries={total_queries}, vrl_fn_len={}",
        input_fn.len()
    );

    // Sort buffered results by query_index to build the 2D array in order
    buffered_results.sort_by_key(|(idx, ..)| *idx);

    // Build the 2D array: [[query0_hits...], [query1_hits...], ...]
    let multi_hits: Vec<json::Value> = buffered_results
        .iter()
        .map(|(_, hits, _)| json::Value::Array(hits.clone()))
        .collect();

    log::debug!(
        "[trace_id {trace_id}] Built 2D array with {} query arrays (sizes: [{}])",
        multi_hits.len(),
        multi_hits
            .iter()
            .map(|v| v.as_array().map_or(0, |a| a.len()).to_string())
            .collect::<Vec<_>>()
            .join(", ")
    );

    // Resolve stream name for VRL context
    let vrl_stream_name = buffered_results
        .first()
        .and_then(|(_, _, meta)| meta.as_ref())
        .map(|_| "".to_string())
        .unwrap_or_default();

    log::debug!("[trace_id {trace_id}] Compiling VRL function...");
    let mut runtime = transform::init_vrl_runtime();
    let program = match transform::compile_vrl_function(&input_fn, org_id) {
        Ok(program) => {
            let registry = program.config.get_custom::<TableRegistry>().unwrap();
            registry.finish_load();
            program
        }
        Err(err) => {
            log::error!("[trace_id {trace_id}] search_multi_stream->vrl: compile err: {err:?}");
            // Return un-transformed results with function_error
            return buffered_results
                .drain(..)
                .map(|(qi, hits, meta)| {
                    let mut resp = meta.unwrap_or_else(|| Response::new(0, 0));
                    resp.hits = hits;
                    resp.query_index = Some(qi);
                    resp.function_error = vec![err.to_string()];
                    resp
                })
                .collect();
        }
    };

    log::debug!("[trace_id {trace_id}] VRL compiled successfully, applying to results...");

    let mut query_errors: Vec<transform::VrlRunErrors> = (0..total_queries)
        .map(|_| transform::VrlRunErrors::default())
        .collect();
    let transformed_hits: Vec<json::Value> = if apply_over_hits {
        // Apply VRL on the entire 2D array at once
        let row_count: usize = multi_hits
            .iter()
            .map(|v| v.as_array().map_or(0, |a| a.len()))
            .sum();
        let (ret_val, err) = transform::apply_vrl_fn_checked(
            &mut runtime,
            &VRLResultResolver {
                program: program.program.clone(),
                fields: program.fields.clone(),
            },
            json::Value::Array(multi_hits),
            org_id,
            std::slice::from_ref(&vrl_stream_name),
        );
        // A whole-array call fails every query's rows together.
        let mut whole = transform::VrlRunErrors::default();
        whole.record_rows(row_count, err);
        query_errors = vec![whole];

        match ret_val.as_array() {
            None => {
                log::error!(
                    "[trace_id {trace_id}] VRL function did not return an array; returning empty hits"
                );
                vec![json::Value::Array(vec![]); total_queries]
            }
            Some(arr) => arr.clone(),
        }
    } else {
        // Apply VRL per-hit within each query's array
        multi_hits
            .into_iter()
            .enumerate()
            .map(|(qi, query_hits_val)| {
                let query_hits = match query_hits_val.as_array() {
                    Some(arr) => arr.clone(),
                    None => vec![],
                };
                let transformed: Vec<json::Value> = query_hits
                    .into_iter()
                    .filter_map(|hit| {
                        let (ret_val, err) = transform::apply_vrl_row_checked(
                            &mut runtime,
                            &VRLResultResolver {
                                program: program.program.clone(),
                                fields: program.fields.clone(),
                            },
                            hit,
                            org_id,
                            std::slice::from_ref(&vrl_stream_name),
                        );
                        if let Some(errors) = query_errors.get_mut(qi) {
                            errors.record(err);
                        }
                        if !ret_val.is_null() && ret_val.is_object() {
                            flatten::flatten(ret_val).ok()
                        } else {
                            None
                        }
                    })
                    .collect();
                json::Value::Array(transformed)
            })
            .collect()
    };

    let query_msgs: Vec<Option<String>> = query_errors.iter().map(|e| e.message()).collect();
    for msg in query_msgs.iter().flatten() {
        log::error!("[trace_id {trace_id}] Error applying vrl function in multi_stream: {msg}");
    }

    log::debug!(
        "[trace_id {trace_id}] VRL execution complete, output has {} arrays (sizes: [{}])",
        transformed_hits.len(),
        transformed_hits
            .iter()
            .map(|v| v
                .as_array()
                .map_or_else(|| "non-array".to_string(), |a| a.len().to_string()))
            .collect::<Vec<_>>()
            .join(", ")
    );

    // Build the response objects
    (0..total_queries)
        .map(|qi| {
            let hits_for_query = transformed_hits
                .get(qi)
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();

            // Flatten each hit if needed (for apply_over_hits path)
            let hits_for_query: Vec<json::Value> = if apply_over_hits {
                hits_for_query
                    .into_iter()
                    .filter_map(|v| {
                        if !v.is_null() && v.is_object() {
                            flatten::flatten(v).ok()
                        } else if v.is_array() {
                            Some(v)
                        } else {
                            None
                        }
                    })
                    .collect()
            } else {
                hits_for_query
            };

            let mut resp = buffered_results
                .get(qi)
                .and_then(|(_, _, meta)| meta.clone())
                .unwrap_or_else(|| Response::new(0, 0));

            resp.hits = hits_for_query;
            resp.query_index = Some(qi);
            // The whole-array path has one shared message at index 0.
            let msg = if apply_over_hits {
                query_msgs.first()
            } else {
                query_msgs.get(qi)
            };
            if let Some(Some(msg)) = msg {
                resp.function_error.push(msg.clone());
            }
            resp
        })
        .collect()
}

/// Apply a #ResultArray# VRL function to the combined 2D result array from all queries,
/// then send the transformed results back through the sender with appropriate query_index.
///
/// This is only called when per_query_response=true AND the VRL is a #ResultArray# type.
/// The VRL function receives the full 2D array `[[query0_hits...], [query1_hits...]]` and
/// is expected to return a 2D array of the same structure.
///
/// VRL compilation and execution are delegated to the synchronous `compute_vrl_responses`
/// because `VRLRuntimeConfig` is `!Send` and cannot be held across `.await` points.
async fn apply_vrl_to_multi_results(
    trace_id: &str,
    org_id: &str,
    input_fn: &str,
    buffered_results: &mut Vec<BufferedQuery>,
    total_queries: usize,
    emit: &Emitter<QueryError>,
) {
    let responses =
        compute_vrl_responses(trace_id, org_id, input_fn, buffered_results, total_queries);

    // Send the pre-built responses asynchronously (no !Send types in scope)
    for resp in responses {
        log::debug!(
            "[trace_id {trace_id}] Sending VRL-transformed results for query_index={:?}, hits={}",
            resp.query_index,
            resp.hits.len()
        );

        let page = StreamResponses::SearchResponse {
            results: resp,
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

        let mut buffered = vec![
            (
                0,
                vec![
                    json::json!({"msg": "a"}),
                    json::json!({"msg": "b"}),
                    json::json!({"msg": "c"}),
                ],
                Some(Response::new(0, 10)),
            ),
            (
                1,
                vec![json::json!({"msg": "x"})],
                Some(Response::new(0, 10)),
            ),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            &mut buffered,
            2,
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

        let mut buffered = vec![
            (
                0,
                vec![json::json!({"msg": "a"})],
                Some(Response::new(0, 10)),
            ),
            (
                1,
                vec![json::json!({"msg": "b"})],
                Some(Response::new(0, 10)),
            ),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            invalid_vrl,
            &mut buffered,
            2,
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
        let mut buffered = vec![
            (
                0,
                vec![json::json!({"m": "{\"a\":1}"})],
                Some(Response::new(0, 10)),
            ),
            (
                1,
                vec![json::json!({"m": "not json"})],
                Some(Response::new(0, 10)),
            ),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            &mut buffered,
            2,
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
        let mut buffered = vec![
            (
                0,
                vec![json::json!({"a": 1}), json::json!({"a": 2})],
                Some(Response::new(0, 10)),
            ),
            (1, vec![json::json!({"a": 3})], Some(Response::new(0, 10))),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            &mut buffered,
            2,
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

    /// Test that buffered results arriving out of order (e.g. query 1 finishes before
    /// query 0) are sorted correctly before VRL application and output.
    #[tokio::test]
    async fn test_apply_vrl_sorts_by_query_index() {
        // Simple identity VRL that returns the input as-is
        let vrl_fn = "#ResultArray# \n. = array!(.)\n.";

        let (tx, rx) = mpsc::channel(100);

        // Deliberately out of order: query 2 first, then 0, then 1
        let mut buffered = vec![
            (2, vec![json::json!({"q": 2})], Some(Response::new(0, 10))),
            (0, vec![json::json!({"q": 0})], Some(Response::new(0, 10))),
            (1, vec![json::json!({"q": 1})], Some(Response::new(0, 10))),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            &mut buffered,
            3,
            &Emitter::new(String::new(), tx),
        )
        .await;

        let responses = collect_responses(rx).await;
        assert_eq!(responses.len(), 3);

        // Results should be sent in query_index order 0, 1, 2
        assert_eq!(responses[0].query_index, Some(0));
        assert_eq!(responses[0].hits[0]["q"], json::json!(0));

        assert_eq!(responses[1].query_index, Some(1));
        assert_eq!(responses[1].hits[0]["q"], json::json!(1));

        assert_eq!(responses[2].query_index, Some(2));
        assert_eq!(responses[2].hits[0]["q"], json::json!(2));
    }

    /// Test with empty hits for some queries — VRL should still process correctly
    /// and return empty arrays for those query slots.
    #[tokio::test]
    async fn test_apply_vrl_handles_empty_query_hits() {
        // VRL that returns the input as-is
        let vrl_fn = "#ResultArray# \n. = array!(.)\n.";

        let (tx, rx) = mpsc::channel(100);

        let mut buffered = vec![
            (
                0,
                vec![json::json!({"msg": "data"})],
                Some(Response::new(0, 10)),
            ),
            (
                1,
                vec![], // empty — e.g. query failed or returned no results
                None,   // no metadata either
            ),
        ];

        apply_vrl_to_multi_results(
            "test-trace",
            "",
            vrl_fn,
            &mut buffered,
            2,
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
                vec![SearchInput::new(
                    "trace",
                    "org",
                    "user",
                    StreamType::Logs,
                    Request::default()
                )],
                tx,
                None,
            )
            .instrument(tracing::info_span!("search"))
        );

        assert!(futures::poll!(fut.as_mut()).is_pending());
        assert!(tracing::Span::current().is_none());
    }
}
