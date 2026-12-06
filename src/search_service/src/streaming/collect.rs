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

//! The engine's fold sink: a streaming search run inside the caller's future and folded into
//! one `Response`, so dropping that future stops the search.

use config::{
    TIMESTAMP_COL_NAME,
    meta::search::{PARTIAL_ERROR_RESPONSE_MESSAGE, Response, StreamResponses},
    utils::json,
};
use tokio::sync::mpsc;

use super::{
    EVENT_CHANNEL_SIZE,
    multi::{QueryError, process_search_stream_request_multi},
    process_search_stream_request,
};
use crate::{
    input::{SearchInput, SearchMode},
    merge_function_errors,
};

/// The one-shot search: the whole window as one search, returned as that search shaped it.
#[tracing::instrument(name = "service:search:collect:search", skip_all)]
pub async fn search(mut input: SearchInput) -> Result<Response, infra::errors::Error> {
    input.mode = SearchMode::WholeWindow;
    fold(input).await
}

/// Entry point for `agent_options.mode = partition`: run the partitioned
/// streaming search and return the folded single response.
pub async fn search_partition_mode(
    mut input: SearchInput,
) -> Result<Response, infra::errors::Error> {
    input.mode = SearchMode::FoldedPartitions;
    fold(input).await
}

/// The one-shot multi search: the streaming multi search with every query over its whole window,
/// folded into one `Response` whose hits keep one array per query with `per_query_response`.
/// Fails only when the first query does; a later failed query leaves the result partial.
#[tracing::instrument(name = "service:search:collect:search_multi", skip_all)]
pub async fn search_multi(
    mut inputs: Vec<SearchInput>,
    per_query_response: bool,
    post_vrl: Option<String>,
) -> Result<Response, infra::errors::Error> {
    let Some(first) = inputs.first() else {
        return Ok(Response::default());
    };
    let (trace_id, from, size) = (
        first.trace_id.clone(),
        first.req.query.from,
        first.req.query.size,
    );

    let total_queries = inputs.len();
    for input in &mut inputs {
        input.mode = SearchMode::WholeWindow;
    }

    let (tx, rx) = mpsc::channel(EVENT_CHANNEL_SIZE);
    let fold = fold_multi(rx, total_queries, &trace_id);
    let (_, folded) = futures::join!(
        process_search_stream_request_multi(inputs, tx, post_vrl),
        fold
    );
    let (responses, failures, cancelled) = folded?;

    let mut multi = Response::new(from, size);
    for res in responses {
        merge_query(&mut multi, res, per_query_response);
    }

    multi.trace_id = trace_id;
    multi.cached_ratio /= total_queries;
    if !failures.is_empty() || cancelled {
        multi.is_partial = true;
        merge_function_errors(&mut multi.function_error, failures);
    }

    multi.hits.sort_by(
        |a, b| match (a.get(TIMESTAMP_COL_NAME), b.get(TIMESTAMP_COL_NAME)) {
            (Some(a), Some(b)) => b.as_i64().cmp(&a.as_i64()),
            _ => std::cmp::Ordering::Equal,
        },
    );
    Ok(multi)
}

/// Folds one page into `merged`: streaming-aggs pages carry the merged state so they replace it,
/// plain pages append in order.
pub(super) fn fold_page(
    merged: &mut Option<Response>,
    mut results: Response,
    streaming_aggs: bool,
) {
    let Some(acc) = merged.as_mut() else {
        *merged = Some(results);
        return;
    };

    if streaming_aggs {
        results.scan_size += acc.scan_size;
        results.idx_scan_size += acc.idx_scan_size;
        results.scan_records += acc.scan_records;
        results.took += acc.took;
        results.took_detail.add(&acc.took_detail);
        results.is_partial |= acc.is_partial;
        for e in std::mem::take(&mut acc.function_error).into_iter().rev() {
            if !results.function_error.contains(&e) {
                results.function_error.insert(0, e);
            }
        }
        results.total = results.hits.len();
        *merged = Some(results);
        return;
    }

    acc.hits.append(&mut results.hits);
    acc.total = acc.hits.len();
    acc.scan_size += results.scan_size;
    acc.idx_scan_size += results.idx_scan_size;
    acc.scan_records += results.scan_records;
    acc.took += results.took;
    acc.took_detail.add(&results.took_detail);
    acc.cached_ratio = acc.cached_ratio.max(results.cached_ratio);
    acc.result_cache_ratio = acc.result_cache_ratio.max(results.result_cache_ratio);
    acc.is_partial |= results.is_partial;
    for e in results.function_error {
        if !acc.function_error.contains(&e) {
            acc.function_error.push(e);
        }
    }
    if results.new_start_time.is_some() {
        acc.new_start_time = results.new_start_time;
        acc.new_end_time = results.new_end_time;
    }
    if acc.order_by.is_none() {
        acc.order_by = results.order_by;
    }
    if acc.histogram_interval.is_none() {
        acc.histogram_interval = results.histogram_interval;
    }
}

/// Runs the search and folds the pages it sends into one response.
async fn fold(input: SearchInput) -> Result<Response, infra::errors::Error> {
    let (tx, mut rx) = mpsc::channel(EVENT_CHANNEL_SIZE);
    let fold = async move {
        let mut merged: Option<Response> = None;
        while let Some(event) = rx.recv().await {
            match event {
                Ok(StreamResponses::SearchResponse {
                    results,
                    streaming_aggs,
                    ..
                }) => fold_page(&mut merged, results, streaming_aggs),
                Ok(StreamResponses::Done) => break,
                Ok(StreamResponses::Cancelled) => {
                    if let Some(res) = merged.as_mut() {
                        res.is_partial = true;
                    }
                    break;
                }
                // Progress and the chunked/promql/pattern events this entry never sends.
                Ok(_) => {}
                Err(e) => return Err(e),
            }
        }
        Ok(merged.unwrap_or_default())
    };
    let (_, folded) = futures::join!(process_search_stream_request(input, tx), fold);
    folded
}

/// Folds a multi search's pages per query, in query order: the responses, the later queries'
/// errors, and whether the search was cancelled. The first query's error is returned instead.
async fn fold_multi(
    mut rx: mpsc::Receiver<Result<StreamResponses, QueryError>>,
    total_queries: usize,
    trace_id: &str,
) -> Result<(Vec<Response>, Vec<String>, bool), infra::errors::Error> {
    let mut per_query: Vec<Option<Response>> = vec![None; total_queries];
    let mut failed = vec![false; total_queries];
    let (mut failures, mut cancelled) = (Vec::new(), false);
    while let Some(event) = rx.recv().await {
        match event {
            Ok(StreamResponses::SearchResponse {
                results,
                streaming_aggs,
                ..
            }) => {
                let idx = results.query_index.unwrap_or_default();
                if let Some(slot) = per_query.get_mut(idx) {
                    fold_page(slot, results, streaming_aggs);
                }
            }
            Ok(StreamResponses::Done) => break,
            Ok(StreamResponses::Cancelled) => cancelled = true,
            Ok(_) => {}
            Err(QueryError {
                query_index: 0,
                error,
            }) => return Err(error),
            Err(QueryError { query_index, error }) => {
                log::error!(
                    "[trace_id {trace_id}] search_multi: query {query_index} failed: {error}"
                );
                failures.push(error.to_string());
                if let Some(f) = failed.get_mut(query_index) {
                    *f = true;
                }
            }
        }
    }
    // A failed query adds nothing, but one that succeeded with no page still holds its place.
    let responses = per_query
        .into_iter()
        .zip(failed)
        .filter_map(|(res, failed)| res.or((!failed).then(Response::default)))
        .collect();
    Ok((responses, failures, cancelled))
}

/// Adds one query's result to the multi response, its hits as one array with `per_query`.
fn merge_query(multi: &mut Response, res: Response, per_query: bool) {
    multi.took += res.took;
    multi.took_detail.add(&res.took_detail);
    multi.total = multi.total.max(res.total);
    multi.from = res.from;
    multi.size += res.size;
    multi.scan_files += res.scan_files;
    multi.scan_size += res.scan_size;
    multi.scan_records += res.scan_records;
    multi.columns.extend(res.columns);
    multi.cached_ratio += res.cached_ratio;
    if multi.new_start_time.is_none() {
        (multi.new_start_time, multi.new_end_time) = (res.new_start_time, res.new_end_time);
    }
    if per_query {
        multi.hits.push(json::Value::Array(res.hits));
    } else {
        multi.hits.extend(res.hits);
    }
    if res.is_partial {
        multi.is_partial = true;
        merge_function_errors(
            &mut multi.function_error,
            vec![PARTIAL_ERROR_RESPONSE_MESSAGE.to_string()],
        );
    }
    merge_function_errors(&mut multi.function_error, res.function_error);
    if multi.histogram_interval.is_none() {
        multi.histogram_interval = res.histogram_interval;
    }
}

#[cfg(test)]
mod tests {
    use config::utils::json::json;

    use super::*;

    fn page(hits: Vec<config::utils::json::Value>, scan_size: usize) -> Response {
        Response {
            hits,
            scan_size,
            took: 10,
            ..Default::default()
        }
    }

    fn query_page(
        query_index: usize,
        hits: Vec<json::Value>,
    ) -> Result<StreamResponses, QueryError> {
        Ok(StreamResponses::SearchResponse {
            results: Response {
                query_index: Some(query_index),
                ..page(hits, 1)
            },
            streaming_aggs: false,
            streaming_id: None,
            time_offset: config::meta::search::TimeOffset {
                start_time: 0,
                end_time: 0,
            },
        })
    }

    fn query_error(query_index: usize) -> Result<StreamResponses, QueryError> {
        Err(QueryError {
            query_index,
            error: infra::errors::Error::Message(format!("query {query_index} broke")),
        })
    }

    async fn fold_events(
        events: Vec<Result<StreamResponses, QueryError>>,
        total_queries: usize,
    ) -> Result<(Vec<Response>, Vec<String>, bool), infra::errors::Error> {
        let (tx, rx) = mpsc::channel(events.len() + 1);
        for event in events {
            tx.try_send(event).unwrap();
        }
        tx.try_send(Ok(StreamResponses::Done)).unwrap();
        fold_multi(rx, total_queries, "t").await
    }

    #[tokio::test]
    async fn fold_multi_groups_pages_by_query_in_query_order() {
        let events = vec![
            query_page(1, vec![json!({"q": 1})]),
            query_page(0, vec![json!({"q": 0, "p": 0})]),
            query_page(0, vec![json!({"q": 0, "p": 1})]),
        ];
        let (responses, failures, cancelled) = fold_events(events, 3).await.unwrap();
        assert!(failures.is_empty() && !cancelled);
        let hits: Vec<usize> = responses.iter().map(|r| r.hits.len()).collect();
        // The third query sent no page, yet keeps its place as an empty result.
        assert_eq!(hits, vec![2, 1, 0]);
    }

    #[tokio::test]
    async fn fold_multi_fails_only_when_the_first_query_does() {
        let first = fold_events(vec![query_page(1, vec![]), query_error(0)], 2).await;
        assert!(first.unwrap_err().to_string().contains("query 0 broke"));

        let events = vec![query_page(0, vec![json!({"q": 0})]), query_error(1)];
        let (responses, failures, _) = fold_events(events, 2).await.unwrap();
        assert_eq!(responses.len(), 1);
        assert_eq!(failures.len(), 1);
        assert!(failures[0].contains("query 1 broke"));
    }

    #[test]
    fn fold_page_merges_partitions_like_the_one_shot_response() {
        let mut merged = None;
        fold_page(&mut merged, page(vec![json!({"a": 1})], 100), false);
        let mut second = page(vec![json!({"a": 2}), json!({"a": 3})], 50);
        second.function_error = vec!["range clamped".to_string()];
        second.is_partial = true;
        fold_page(&mut merged, second.clone(), false);
        fold_page(&mut merged, second, false);
        let res = merged.unwrap();
        assert_eq!(
            (res.hits.len(), res.total, res.scan_size, res.took),
            (5, 5, 200, 30)
        );
        assert!(res.is_partial);
        assert_eq!(res.function_error, vec!["range clamped"]);

        let mut merged = None;
        let mut partial = page(vec![json!({"cnt": 10})], 100);
        partial.function_error = vec!["partition failed".to_string()];
        partial.is_partial = true;
        fold_page(&mut merged, partial, true);
        fold_page(&mut merged, page(vec![json!({"cnt": 25})], 60), true);
        let res = merged.unwrap();
        assert_eq!(res.hits, vec![json!({"cnt": 25})]);
        assert_eq!((res.scan_size, res.took), (160, 20));
        assert!(res.is_partial);
        assert_eq!(res.function_error, vec!["partition failed"]);
    }
}
