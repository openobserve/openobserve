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

mod mine;
mod sample;
mod slices;

use config::{
    meta::{
        search::{Query, RawStreams, Request, Response},
        stream::StreamType,
    },
    utils::json,
};
use futures::StreamExt;
use infra::errors::Error;

use crate::{
    input::{RangeLimit, SearchInput},
    query_range::get_max_query_range,
    raw_streams::resolve_and_audit,
    streaming,
};

/// Slices fetched at once: each read is bounded by its own limit, so round trips dominate and
/// concurrency turns wall time from their sum into their max.
const EXTRACTION_FETCH_CONCURRENCY: usize = 4;

/// The caller every slice search runs as.
struct SliceSearch<'a> {
    trace_id: &'a str,
    org_id: &'a str,
    user_id: &'a str,
    /// Resolved and audited once for the whole extraction.
    raw_streams: RawStreams,
}

/// Mines log patterns from a time-spread sample of `req`'s window; None when there is nothing
/// to report. Each slice runs through the one-shot search service.
pub async fn extract(
    trace_id: &str,
    org_id: &str,
    user_id: &str,
    mut req: Request,
    stream_names: &[String],
) -> Result<Option<json::Value>, Error> {
    let config = mine::pattern_config(trace_id, org_id, stream_names, req.query.size).await;
    // A slice belongs to one extraction, so neither it nor the extraction is cached.
    (req.use_cache, req.clear_cache) = (false, false);
    // The miner reads the rows as searched; a result-array VRL would reshape every slice.
    if req.query.query_fn.as_deref().is_some_and(|v| {
        streaming::is_result_array_skip_vrl(
            &config::utils::base64::decode_url(v).unwrap_or_else(|_| v.to_string()),
        )
    }) {
        req.query.query_fn = None;
    }
    if req.query.histogram_interval == 0
        && let Ok(Some(interval)) = full_range_histogram_interval(&req.query)
    {
        req.query.histogram_interval = interval;
    }
    crate::sql::Sql::normalize_query(&mut req.query)?;
    let raw_streams = resolve_and_audit(
        trace_id,
        org_id,
        StreamType::Logs,
        Some(user_id),
        &req.query.sql,
    )
    .await;

    let requested = (req.query.start_time, req.query.end_time);
    let max_query_range =
        get_max_query_range(stream_names, org_id, user_id, StreamType::Logs).await;
    let mut range_error = String::new();
    if let Some(clamped) =
        config::utils::query_range::clamp_start_time(requested.0, requested.1, max_query_range)
    {
        req.query.start_time = clamped;
        log::info!(
            "[PATTERNS trace_id {trace_id}] Query duration is modified due to query range restriction of {max_query_range} hours, new start_time: {clamped}"
        );
        range_error = format!(
            "Query duration is modified due to query range restriction of {max_query_range} hours"
        );
    }

    let search = SliceSearch {
        trace_id,
        org_id,
        user_id,
        raw_streams,
    };
    let window = (req.query.start_time, req.query.end_time);
    let sample =
        sample::fetch_extraction_sample(&search, &req, req.query.size, window, &range_error)
            .await?;
    Ok(mine::mine_patterns(
        trace_id,
        config,
        &sample,
        stream_names.join(","),
        req.query.histogram_interval,
        requested,
    )
    .await)
}

/// Logs to mine: the caller's size capped at `max_logs` (0 = query default). [pure]
pub fn extraction_size(requested: i64, max_logs: usize, query_default_limit: i64) -> i64 {
    let max = if max_logs > 0 {
        max_logs as i64
    } else {
        query_default_limit
    };
    if requested <= 0 {
        max
    } else {
        requested.min(max)
    }
}

/// Runs `reqs` with a few in flight at once and returns their results in input order.
async fn run_slices(
    ctx: &SliceSearch<'_>,
    label: &str,
    reqs: Vec<Request>,
) -> Vec<Result<Response, Error>> {
    // A spawned slice outlives a cancelled request, so its search still writes its usage row.
    let searches = reqs.into_iter().enumerate().map(|(i, req)| {
        let trace_id = format!("{}-{label}{i}", ctx.trace_id);
        let (org_id, user_id) = (ctx.org_id.to_string(), ctx.user_id.to_string());
        let raw_streams = ctx.raw_streams.clone();
        tokio::spawn(async move {
            crate::search(
                SearchInput::new(&trace_id, &org_id, StreamType::Logs, req)
                    .with_user_id(Some(user_id.as_str()))
                    .with_range_limit(RangeLimit::Skip)
                    .with_raw_streams(raw_streams),
            )
            .await
        })
    });
    futures::stream::iter(searches)
        .buffered(EXTRACTION_FETCH_CONCURRENCY)
        .map(|joined| {
            joined
                .unwrap_or_else(|e| Err(Error::Message(format!("pattern slice task failed: {e}"))))
        })
        .collect()
        .await
}

/// `req` narrowed to one slice and `size` rows, optionally with replacement SQL [pure].
fn slice_request(req: &Request, [start, end]: [i64; 2], size: i64, sql: Option<&str>) -> Request {
    let mut slice_req = req.clone();
    slice_req.query.start_time = start;
    slice_req.query.end_time = end;
    slice_req.query.size = size;
    slice_req.query.from = 0;
    if let Some(sql) = sql {
        slice_req.query.sql = sql.to_string();
    }
    slice_req
}

/// The adjusted interval of the first `histogram()`, read over the query's whole time range.
fn full_range_histogram_interval(
    query: &Query,
) -> Result<Option<i64>, sqlparser::parser::ParserError> {
    use sqlparser::{ast::VisitMut, dialect::PostgreSqlDialect, parser::Parser};

    use crate::sql::{
        histogram::mentions_histogram,
        visitor::histogram_interval::{
            HistogramIntervalVisitor, validate_and_adjust_histogram_interval,
        },
    };

    if !mentions_histogram(&query.sql) {
        return Ok(None);
    }
    let time_range = (query.start_time, query.end_time);
    let mut visitor = HistogramIntervalVisitor::new(time_range);
    for mut stmt in Parser::parse_sql(&PostgreSqlDialect {}, &query.sql)? {
        if stmt.visit(&mut visitor).is_break() {
            break;
        }
    }
    Ok(visitor
        .interval
        .map(|interval| validate_and_adjust_histogram_interval(interval, time_range)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_extraction_size_caps_caller_size() {
        // (requested, max_logs, query_default_limit, expected)
        let cases = [
            (-1, 10_000, 1_000, 10_000),
            (0, 10_000, 1_000, 10_000),
            (500, 10_000, 1_000, 500),
            (9_999_999, 10_000, 1_000, 10_000),
            (-1, 0, 1_000, 1_000),
            (9_999_999, 0, 1_000, 1_000),
        ];
        for (requested, max_logs, default_limit, expected) in cases {
            assert_eq!(
                extraction_size(requested, max_logs, default_limit),
                expected,
                "requested={requested} max_logs={max_logs}"
            );
        }
    }

    #[test]
    fn full_range_histogram_interval_reads_the_first_histogram() {
        let day = 24 * 3600 * 1_000_000;
        let query = |sql: &str| Query {
            sql: sql.to_string(),
            start_time: 0,
            end_time: day,
            ..Default::default()
        };
        let interval = |sql: &str| full_range_histogram_interval(&query(sql)).unwrap();
        assert_eq!(interval("SELECT count(*) FROM t"), None);
        assert_eq!(
            interval("SELECT histogram(_timestamp, '10 minute') AS ts FROM t GROUP BY ts"),
            Some(600)
        );
        assert!(full_range_histogram_interval(&query("SELECT histogram( FROM")).is_err());
    }
}
