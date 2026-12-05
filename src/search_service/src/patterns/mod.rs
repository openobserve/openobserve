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

// Pattern extraction samples its window and mines the rows; only enterprise runs the miner.
#![cfg_attr(not(feature = "enterprise"), allow(dead_code))]

mod mine;
mod sample;
mod slices;

#[cfg(feature = "enterprise")]
use config::{
    meta::{search::Request, stream::StreamType},
    utils::json,
};
#[cfg(feature = "enterprise")]
use infra::errors::Error;

#[cfg(feature = "enterprise")]
use crate::query_range::get_max_query_range;

/// Mines log patterns from a time-spread sample of `req`'s window; None when there is nothing
/// to report. Each slice runs through the one-shot search service.
#[cfg(feature = "enterprise")]
pub async fn extract(
    trace_id: &str,
    org_id: &str,
    user_id: &str,
    mut req: Request,
    stream_names: &[String],
) -> Result<Option<json::Value>, Error> {
    let config = mine::pattern_config(trace_id, org_id, stream_names, req.query.size).await;
    req.use_cache = false;
    // The miner reads the rows as searched; a result-array VRL would reshape every slice.
    if req.query.query_fn.as_deref().is_some_and(|v| {
        crate::cache::is_result_array_skip_vrl(
            &config::utils::base64::decode_url(v).unwrap_or_else(|_| v.to_string()),
        )
    }) {
        req.query.query_fn = None;
    }
    if req.query.histogram_interval == 0
        && let Ok(Some(interval)) = crate::streaming::full_range_histogram_interval(&req.query)
    {
        req.query.histogram_interval = interval;
    }
    crate::Sql::normalize_query(&mut req.query)?;
    crate::raw_streams::resolve_request(
        trace_id,
        org_id,
        StreamType::Logs,
        Some(user_id),
        &mut req,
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

    let search = sample::SliceSearch {
        trace_id,
        org_id,
        user_id,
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
#[cfg(feature = "enterprise")]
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

#[cfg(all(test, feature = "enterprise"))]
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
}
