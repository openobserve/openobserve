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

//! Agent `mode: partition`: the SSE endpoint's streaming search entry, folded into one `Response`.
//! The entry runs inside the caller's future, so dropping that future stops the search.

use config::meta::{
    search::{CAPPED_RESULTS_MSG, Request, Response, StreamResponses},
    stream::StreamType,
};
use tokio::sync::mpsc;

use super::{StreamSearchInput, plan::truncation_cap, process_search_stream_request};

/// Channel depth: the entry produces one `SearchResponse` + one `Progress`
/// event per partition; the consumer only folds, so a small buffer suffices.
const EVENT_CHANNEL_SIZE: usize = 100;

/// Entry point for `agent_options.mode = partition`: run the partitioned
/// streaming search and return the folded single response.
#[allow(clippy::too_many_arguments)]
pub async fn search_partition_mode(
    trace_id: &str,
    org_id: &str,
    user_id: &str,
    req: &mut Request,
    stream_type: StreamType,
    fallback_order_by_col: Option<String>,
    range_error: String,
    is_multi_stream_search: bool,
) -> Result<Response, infra::errors::Error> {
    // The entry probes one row past this cap; the fold below needs the cap to cut it back.
    let sql = crate::sql::Sql::new(
        &req.query.clone().try_into()?,
        org_id,
        stream_type,
        req.search_type,
    )
    .await?;
    let row_cap = truncation_cap(sql.limit, config::get_config().limit.query_default_limit);

    let mut stream_req = req.clone();
    // fold_page keeps only the last streaming aggs event, so earlier slices need not merge.
    stream_req.query.streaming_slice_only = true;

    let input = StreamSearchInput {
        trace_id: trace_id.to_string(),
        org_id: org_id.to_string(),
        user_id: user_id.to_string(),
        stream_type,
        req: stream_req,
        fallback_order_by_col,
        is_multi_stream_search,
        // A background job keeps its whole window; the _search handler already clamped its own.
        skip_max_query_range: true,
        probe_truncation: true,
    };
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
    let mut res = folded?;

    if let Some(cap) = row_cap {
        apply_row_cap(&mut res, cap);
    }

    // attach the range-clamp note the same way the cache path does
    if !range_error.is_empty() {
        res.is_partial = true;
        res.new_start_time = Some(req.query.start_time);
        res.new_end_time = Some(req.query.end_time);
        if !res.function_error.contains(&range_error) {
            res.function_error.push(range_error);
        }
    }
    Ok(res)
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
        results.total = results.hits.len();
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
