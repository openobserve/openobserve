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
    meta::{
        search::{CAPPED_RESULTS_MSG, PARTIAL_ERROR_RESPONSE_MESSAGE, Response, StreamResponses},
        self_reporting::usage::{RequestStats, UsageType},
        sql::resolve_stream_names,
    },
    utils::json,
};
use tokio::sync::mpsc;
use usage_reporting::report_request_usage_stats;

use super::{
    EVENT_CHANNEL_SIZE,
    emit::Emitter,
    multi::{BufferedQuery, compute_vrl_responses},
    plan::SearchPlan,
    run_planned,
};
use crate::{input::SearchInput, merge_function_errors};

/// The one-shot search: the whole window as one search, returned as that search shaped it.
#[tracing::instrument(name = "service:search:collect:search", skip_all)]
pub async fn search(mut input: SearchInput) -> Result<Response, infra::errors::Error> {
    let mut plan = SearchPlan::build(&mut input).await?;
    plan.whole_window = true;
    fold(input, plan).await
}

/// Entry point for `agent_options.mode = partition`: run the partitioned
/// streaming search and return the folded single response.
pub async fn search_partition_mode(
    mut input: SearchInput,
) -> Result<Response, infra::errors::Error> {
    // fold_page keeps only the last streaming aggs event, so earlier slices need not merge.
    input.req.query.streaming_slice_only = true;
    input.probe_truncation = true;
    // The search probes one row past the plan's row cap; the fold cuts it back.
    let plan = SearchPlan::build(&mut input).await?;
    fold(input, plan).await
}

/// The one-shot multi search: every query as one `search`, merged into one `Response` whose
/// hits keep one array per query with `per_query_response`. Fails only when the first query does.
#[tracing::instrument(name = "service:search:collect:search_multi", skip_all)]
pub async fn search_multi(
    inputs: Vec<SearchInput>,
    per_query_response: bool,
    post_vrl: Option<String>,
) -> Result<Response, infra::errors::Error> {
    let Some(first) = inputs.first() else {
        return Ok(Response::default());
    };
    let (trace_id, org_id, stream_type) = (
        first.trace_id.clone(),
        first.org_id.clone(),
        first.stream_type,
    );
    let (from, size) = (first.req.query.from, first.req.query.size);
    let (search_type, search_event_context) = (
        first.req.search_type,
        first.req.search_event_context.clone(),
    );
    let sqls: Vec<String> = inputs.iter().map(|i| i.req.query.sql.clone()).collect();
    let total_queries = inputs.len();
    let started_at = chrono::Utc::now().timestamp_micros();
    let start = std::time::Instant::now();

    let mut done: Vec<BufferedQuery> = Vec::with_capacity(total_queries);
    let mut failures = Vec::new();
    for (idx, mut input) in inputs.into_iter().enumerate() {
        input.trace_id = format!("{trace_id}-q{idx}");
        match search(input).await {
            Ok(mut res) => done.push((idx, std::mem::take(&mut res.hits), Some(res))),
            Err(e) if idx == 0 => return Err(e),
            Err(e) => {
                log::error!("[trace_id {trace_id}] search_multi: query {idx} failed: {e}");
                failures.push(e.to_string());
                done.push((idx, Vec::new(), None));
            }
        }
    }
    let responses = match &post_vrl {
        Some(vrl) => compute_vrl_responses(&trace_id, &org_id, vrl, &mut done, total_queries),
        None => done
            .into_iter()
            .filter_map(|(_, hits, res)| res.map(|res| Response { hits, ..res }))
            .collect(),
    };

    let mut multi = Response::new(from, size);
    for res in responses {
        merge_query(&mut multi, res, per_query_response);
    }
    multi.trace_id = trace_id;
    multi.cached_ratio /= total_queries;
    if !failures.is_empty() {
        multi.is_partial = true;
        merge_function_errors(&mut multi.function_error, failures);
    }
    multi.hits.sort_by(
        |a, b| match (a.get(TIMESTAMP_COL_NAME), b.get(TIMESTAMP_COL_NAME)) {
            (Some(a), Some(b)) => b.as_i64().cmp(&a.as_i64()),
            _ => std::cmp::Ordering::Equal,
        },
    );
    if post_vrl.is_some() {
        let req_stats = RequestStats {
            records: multi.total as i64,
            response_time: start.elapsed().as_secs_f64() * 1000.0,
            size: multi.scan_size as f64,
            request_body: json::to_string(&sqls).ok(),
            search_type,
            search_event_context,
            ..Default::default()
        };
        let streams = sqls
            .last()
            .and_then(|sql| resolve_stream_names(sql).ok())
            .unwrap_or_default();
        // The request stats already count the function, so the call names none.
        report_request_usage_stats(
            req_stats,
            &org_id,
            &streams.join(","),
            stream_type,
            UsageType::Functions,
            0,
            started_at,
        )
        .await;
    }
    Ok(multi)
}

async fn fold(input: SearchInput, plan: SearchPlan) -> Result<Response, infra::errors::Error> {
    let (row_cap, range_warning) = (plan.row_cap, plan.range_warning.clone());
    let window = (input.req.query.start_time, input.req.query.end_time);
    let trace_id = input.trace_id.clone();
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
    let emit = Emitter::new(trace_id, tx);
    let (_, folded) = futures::join!(run_planned(input, plan, emit), fold);
    let mut res = folded?;

    if let Some(cap) = row_cap {
        apply_row_cap(&mut res, cap);
    }

    // A clamped window stays partial even when no page carried the note.
    if let Some(warning) = range_warning {
        res.is_partial = true;
        (res.new_start_time, res.new_end_time) = (Some(window.0), Some(window.1));
        if !res.function_error.contains(&warning) {
            res.function_error.push(warning);
        }
    }
    Ok(res)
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

fn apply_row_cap(res: &mut Response, cap: usize) {
    if res.hits.len() > cap {
        res.hits.truncate(cap);
        res.total = cap;
        res.size = cap as i64;
        mark_partial(res, CAPPED_RESULTS_MSG);
    } else if res.size > cap as i64 {
        res.size = cap as i64;
    }
}

// Streaming-aggs events carry the merged state so they replace data; plain pages append in order.
fn fold_page(merged: &mut Option<Response>, mut results: Response, streaming_aggs: bool) {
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

fn mark_partial(res: &mut Response, reason: &str) {
    res.is_partial = true;
    if !res.function_error.iter().any(|e| e == reason) {
        res.function_error.push(reason.to_string());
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

    #[test]
    fn mark_partial_sets_flag_and_deduplicates_reason() {
        let mut res = Response::default();
        mark_partial(&mut res, "capped");
        mark_partial(&mut res, "capped");
        assert!(res.is_partial);
        assert_eq!(res.function_error, vec!["capped"]);
    }

    #[test]
    fn row_cap_truncates_and_marks_partial_only_when_default_limit_is_exceeded() {
        let mut uncapped = Response {
            hits: vec![json!({"i": 0}), json!({"i": 1})],
            total: 2,
            size: 3,
            ..Default::default()
        };
        apply_row_cap(&mut uncapped, 2);
        assert_eq!(uncapped.hits.len(), 2);
        assert_eq!(uncapped.total, 2);
        assert_eq!(uncapped.size, 2);
        assert!(!uncapped.is_partial);
        assert!(uncapped.function_error.is_empty());

        let mut capped = Response {
            hits: vec![json!({"i": 0}), json!({"i": 1}), json!({"i": 2})],
            total: 3,
            size: 3,
            ..Default::default()
        };
        apply_row_cap(&mut capped, 2);
        assert_eq!(capped.hits.len(), 2);
        assert_eq!(capped.total, 2);
        assert_eq!(capped.size, 2);
        assert!(capped.is_partial);
        assert_eq!(capped.function_error, vec![CAPPED_RESULTS_MSG]);
    }
}
