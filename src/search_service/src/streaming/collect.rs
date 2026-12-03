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

//! Run the partitioned streaming search pipeline and collect its event stream
//! into one `Response` (agent `mode: partition`). Same executor as the SSE endpoint —
//! per-partition early termination and streaming-aggs caching included — only
//! the transport differs: events are folded here instead of pushed to a
//! client. Dropping the receiver stops the partition loop, so a cancelled
//! request (client disconnect) does not keep scanning.

use config::meta::{
    search::{CAPPED_RESULTS_MSG, Request, Response, SearchEventType, StreamResponses},
    sql::OrderBy,
    stream::StreamType,
    stream_fold::{fold_page, mark_partial},
};
use tokio::sync::mpsc;

use super::process_search_stream_request;

/// Channel depth: the pipeline produces one `SearchResponse` + one `Progress`
/// event per partition; the consumer only folds, so a small buffer suffices.
const EVENT_CHANNEL_SIZE: usize = 100;

/// Entry point for `agent_options.mode = partition`: run the partitioned
/// streaming pipeline and return the folded single response.
#[allow(clippy::too_many_arguments)]
pub async fn search_partition_mode(
    trace_id: &str,
    org_id: &str,
    user_id: &str,
    req: &mut Request,
    stream_type: StreamType,
    stream_names: Vec<String>,
    fallback_order_by_col: Option<String>,
    range_error: String,
    http_span: tracing::Span,
    is_multi_stream_search: bool,
) -> Result<Response, infra::errors::Error> {
    // the partition loop requires a populated search_type
    if req.search_type.is_none() {
        req.search_type = Some(SearchEventType::Other);
    }

    // partition scan direction follows the query's ORDER BY
    let sql = crate::sql::Sql::new(
        &req.query.clone().try_into()?,
        org_id,
        stream_type,
        req.search_type,
    )
    .await?;
    let req_order_by = sql.order_by.first().map(|v| v.1).unwrap_or_default();

    let mut stream_req = req.clone();
    let default_limit = config::get_config().limit.query_default_limit;
    let row_cap = apply_partition_limit(&mut stream_req.query.size, sql.limit, default_limit);

    let mut res = search_stream_collect(
        org_id,
        user_id,
        trace_id,
        stream_req,
        stream_type,
        stream_names,
        req_order_by,
        fallback_order_by_col,
        http_span,
        is_multi_stream_search,
    )
    .await?;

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

#[allow(clippy::too_many_arguments)]
async fn search_stream_collect(
    org_id: &str,
    user_id: &str,
    trace_id: &str,
    req: Request,
    stream_type: StreamType,
    stream_names: Vec<String>,
    req_order_by: OrderBy,
    fallback_order_by_col: Option<String>,
    search_span: tracing::Span,
    is_multi_stream_search: bool,
) -> Result<Response, infra::errors::Error> {
    let (tx, mut rx) = mpsc::channel(EVENT_CHANNEL_SIZE);

    tokio::spawn(process_search_stream_request(
        trace_id.to_string(),
        org_id.to_string(),
        user_id.to_string(),
        req,
        stream_type,
        stream_names,
        req_order_by,
        search_span,
        tx,
        None, // values_ctx: only used by the _values endpoint
        fallback_order_by_col,
        None, // audit_ctx: the collecting caller audits at its own layer
        is_multi_stream_search,
        false, // extract_patterns
    ));

    let mut merged: Option<Response> = None;
    while let Some(event) = rx.recv().await {
        match event {
            Ok(StreamResponses::SearchResponse {
                results,
                streaming_aggs,
                ..
            }) => {
                fold_page(&mut merged, results, streaming_aggs);
            }
            Ok(StreamResponses::Progress { .. }) => {}
            Ok(StreamResponses::Done) => break,
            Ok(StreamResponses::Cancelled) => {
                if let Some(res) = merged.as_mut() {
                    res.is_partial = true;
                }
                break;
            }
            // Other variants (chunked/promql/pattern events) are never
            // produced by this pipeline configuration.
            Ok(_) => {}
            Err(e) => return Err(e),
        }
    }

    Ok(merged.unwrap_or_default())
}

// Fetch one extra row under the default limit so truncation matches `_search`'s partial marker.
fn apply_partition_limit(req_size: &mut i64, sql_limit: i64, default_limit: i64) -> Option<usize> {
    if sql_limit > 0 {
        *req_size = sql_limit;
        None
    } else if sql_limit > config::QUERY_WITH_NO_LIMIT && default_limit > 0 {
        *req_size = default_limit + 1;
        Some(default_limit as usize)
    } else {
        None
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

#[cfg(test)]
mod tests {
    use config::utils::json::json;

    use super::*;

    #[test]
    fn partition_limit_uses_default_cap_only_for_non_unlimited_non_positive_limits() {
        let mut size = 0;
        assert_eq!(apply_partition_limit(&mut size, 0, 100), Some(100));
        assert_eq!(size, 101);

        let mut size = -1;
        assert_eq!(apply_partition_limit(&mut size, -1, 100), Some(100));
        assert_eq!(size, 101);

        let mut size = config::QUERY_WITH_NO_LIMIT;
        assert_eq!(
            apply_partition_limit(&mut size, config::QUERY_WITH_NO_LIMIT, 100),
            None
        );
        assert_eq!(size, config::QUERY_WITH_NO_LIMIT);

        let mut size = 0;
        assert_eq!(apply_partition_limit(&mut size, 25, 100), None);
        assert_eq!(size, 25);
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
