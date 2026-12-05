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

use config::{
    QUERY_WITH_NO_LIMIT, get_config,
    meta::{
        search::{Request, SearchEventType},
        sql::{OrderBy, TableReferenceExt},
    },
    utils::sql::is_eligible_for_histogram,
};

use super::StreamSearchInput;
use crate::{cache as search_cache, query_range::get_max_query_range};

/// Everything a streaming search decides before it runs, for all its partitions and cached steps.
pub(crate) struct SearchPlan {
    /// Comma-joined stream names in FROM order, recorded in usage rows.
    pub(crate) all_streams: String,
    pub(crate) scan_order: OrderBy,
    pub(crate) cache_mode: search_cache::CacheMode,
    /// Only the first page reads and writes the result cache.
    pub(crate) first_page: bool,
    /// Set when the stream's max query range cut the window; every page then reports it.
    pub(crate) range_warning: Option<String>,
    /// A `#ResultArray#` VRL, run on each page's hits instead of inside the search.
    pub(crate) result_array_vrl: Option<String>,
    pub(crate) is_histogram_eligible: Option<bool>,
    /// The row count a probing caller cuts its folded result back to.
    pub(crate) row_cap: Option<usize>,
}

impl SearchPlan {
    /// Plans `input` and rewrites its request into the form every partition runs.
    pub(crate) async fn build(input: &mut StreamSearchInput) -> Result<Self, infra::errors::Error> {
        let (stream_names, scan_order, row_cap) = parse_sql(input).await?;
        let StreamSearchInput {
            trace_id,
            org_id,
            user_id,
            stream_type,
            req,
            ..
        } = input;
        let cache_mode = search_cache::CacheMode::from_request(req);
        let (row_fn, result_array_vrl) =
            search_cache::split_query_fn(req.query.query_fn.as_deref());
        req.query.query_fn = row_fn;
        crate::raw_streams::resolve_request(trace_id, org_id, *stream_type, Some(user_id), req)
            .await;
        // 0 is unlimited: a background job reads its whole window, and an HTTP caller clamped it.
        let max_query_range = if input.skip_max_query_range {
            0
        } else {
            get_max_query_range(&stream_names, org_id, user_id, *stream_type).await
        };
        let range_warning = clamp_to_max_range(trace_id, req, max_query_range);
        let is_histogram_eligible =
            is_eligible_for_histogram(&req.query.sql, input.is_multi_stream_search).ok();
        crate::sql::Sql::normalize_query(&mut req.query)?;
        let first_page =
            req.query.from == 0 && !req.query.track_total_hits && req.query.streaming_id.is_none();
        Ok(Self {
            all_streams: stream_names.join(","),
            scan_order,
            cache_mode,
            first_page,
            range_warning,
            result_array_vrl,
            is_histogram_eligible,
            row_cap,
        })
    }
}

/// Parses the SQL once: fills in the search type, size and histogram interval, and returns the
/// stream names, the scan order and the probing caller's row cap.
async fn parse_sql(
    input: &mut StreamSearchInput,
) -> Result<(Vec<String>, OrderBy, Option<usize>), infra::errors::Error> {
    let req: &mut Request = &mut input.req;
    let search_type = *req.search_type.get_or_insert(SearchEventType::Other);
    let sql = crate::sql::Sql::new(
        &req.query.clone().try_into()?,
        &input.org_id,
        input.stream_type,
        Some(search_type),
    )
    .await?;
    // Read over the full range, so every partition clone buckets on the same interval.
    if let Some(interval) = sql.histogram_interval {
        req.query.histogram_interval = interval;
    }
    let default_limit = get_config().limit.query_default_limit;
    let row_cap = input
        .probe_truncation
        .then(|| truncation_cap(sql.limit, default_limit))
        .flatten();
    match sql.limit {
        n if n > 0 => req.query.size = n,
        _ if input.probe_truncation => {
            if let Some(cap) = row_cap {
                req.query.size = cap as i64 + 1;
            }
        }
        0 => req.query.size = default_limit,
        _ => {}
    }
    let stream_names = sql.stream_names.iter().map(|s| s.stream_name()).collect();
    let scan_order = sql.order_by.first().map(|v| v.1).unwrap_or_default();
    Ok((stream_names, scan_order, row_cap))
}

/// Cuts the window to the newest `max_query_range` hours, before the result cache is read, so a
/// search reads the same range with or without cache hits.
fn clamp_to_max_range(trace_id: &str, req: &mut Request, max_query_range: i64) -> Option<String> {
    let clamped = config::utils::query_range::clamp_start_time(
        req.query.start_time,
        req.query.end_time,
        max_query_range,
    )?;
    req.query.start_time = clamped;
    log::info!(
        "[HTTP2_STREAM trace_id {trace_id}] Query duration is modified due to query range restriction of {max_query_range} hours, new start_time: {clamped}"
    );
    Some(format!(
        "Query duration is modified due to query range restriction of {max_query_range} hours"
    ))
}

/// The default limit a query with no SQL LIMIT and a capped size is truncated to.
fn truncation_cap(sql_limit: i64, default_limit: i64) -> Option<usize> {
    (sql_limit <= 0 && sql_limit > QUERY_WITH_NO_LIMIT && default_limit > 0)
        .then_some(default_limit as usize)
}

#[cfg(test)]
mod tests {
    use config::meta::search::Request;

    use super::{clamp_to_max_range, truncation_cap};

    #[test]
    fn truncation_cap_applies_only_without_limit_and_without_unlimited_size() {
        assert_eq!(truncation_cap(0, 100), Some(100));
        assert_eq!(truncation_cap(-1, 100), Some(100));
        assert_eq!(truncation_cap(config::QUERY_WITH_NO_LIMIT, 100), None);
        assert_eq!(truncation_cap(25, 100), None);
        assert_eq!(truncation_cap(0, -1), None);
    }

    #[test]
    fn clamp_cuts_the_window_to_the_newest_hours() {
        const HOUR: i64 = 3_600_000_000;
        let mut req = Request::default();
        req.query.start_time = 0;
        req.query.end_time = 10 * HOUR;
        assert!(clamp_to_max_range("t", &mut req, 0).is_none());
        assert_eq!(req.query.start_time, 0);
        let warning = clamp_to_max_range("t", &mut req, 2).unwrap();
        assert_eq!(req.query.start_time, 8 * HOUR);
        assert!(warning.contains("restriction of 2 hours"));
    }
}
