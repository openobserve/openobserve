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

use std::sync::Arc;

use config::{
    QUERY_WITH_NO_LIMIT, get_config,
    meta::{
        search::{Request, Response, SearchEventType},
        sql::{TableReferenceExt, resolve_stream_names},
    },
    utils::sql::is_eligible_for_histogram,
};
use infra::errors::{Error, ErrorCodes};

use super::apply_range_warning;
use crate::{
    input::{SearchInput, SearchMode, check_window},
    query_range::apply_range_limit,
    raw_streams::resolve_input,
    sql::Sql,
    vrl::SearchVrl,
};

/// The longest timeout a request may ask for, which every clock and gRPC deadline can hold.
const MAX_TIMEOUT_SECS: i64 = u32::MAX as i64;

/// Everything a streaming search decides before it runs, for all its partitions.
pub(crate) struct ResolvedSearch {
    /// Resolved once for the whole window; a partition only rebinds its window and size.
    pub(crate) sql: Arc<Sql>,
    /// The stream names, comma separated, for the usage row.
    pub(crate) streams: String,
    pub(crate) chunk_finish: ChunkFinish,
    pub(crate) vrl: Option<SearchVrl>,
    /// The default limit, when the search fetches one row past it to report a cut.
    pub(crate) row_cap: Option<usize>,
}

impl ResolvedSearch {
    /// Resolves `input` and rewrites its request into the form every partition runs.
    pub(crate) async fn resolve(input: &mut SearchInput) -> Result<Self, Error> {
        check_window((input.req.query.start_time, input.req.query.end_time))?;
        // Refused here because the plan clears a refreshed cache and cached rows skip the leader.
        let default_timeout = get_config().limit.query_timeout as i64;
        input.req.timeout = leader_timeout(input.req.timeout, default_timeout)?;

        // The histogram interval follows the window, so the max query range cuts it first; SQL
        // that does not parse skips the cut and fails in `resolve_sql`.
        let range_streams = resolve_stream_names(&input.req.query.sql).unwrap_or_default();
        let range_warning = apply_range_limit(input, &range_streams).await;
        let window = (input.req.query.start_time, input.req.query.end_time);

        let is_histogram_eligible = is_eligible_for_histogram(&input.req.query.sql).ok();
        Sql::prepare_query(&mut input.req.query)?;
        let mut sql = resolve_sql(input).await?;

        let stream_names = sql.stream_names.iter().map(|s| s.stream_name());
        let stream_names = stream_names.collect::<Vec<_>>();
        let streams = stream_names.join(",");
        let query_fn = input.req.query.query_fn.as_deref();
        let vrl = SearchVrl::new(query_fn, &input.org_id, stream_names);

        // An array VRL runs once, on the complete result.
        if input.mode == SearchMode::Partitions
            && vrl.as_ref().is_some_and(SearchVrl::is_result_array)
        {
            input.mode = SearchMode::FoldedPartitions;
        }

        let row_cap = resolve_page(&mut input.req, sql.limit_clause);

        resolve_input(input).await;
        sql.raw_streams = input.raw_streams.clone().unwrap_or_default();

        Ok(Self {
            sql: Arc::new(sql),
            streams,
            vrl,
            chunk_finish: ChunkFinish {
                is_histogram_eligible,
                clamp: range_warning.map(|warning| (warning, window)),
            },
            row_cap,
        })
    }
}

/// What every chunk gets before it is sent, known once the search is planned.
pub(crate) struct ChunkFinish {
    pub(crate) is_histogram_eligible: Option<bool>,
    /// The max query range's warning and the window it cut the search to; every chunk reports it.
    pub(crate) clamp: Option<(String, (i64, i64))>,
}

impl ChunkFinish {
    pub(crate) fn apply(&self, res: &mut Response) {
        res.is_histogram_eligible = self.is_histogram_eligible;
        if let Some((warning, window)) = &self.clamp {
            apply_range_warning(res, warning, *window);
        }
    }
}

/// The seconds a leader search may run: the requested ones, or the default when none are.
fn leader_timeout(requested: i64, default: i64) -> Result<i64, Error> {
    match requested {
        ..=0 => Ok(default),
        1..=MAX_TIMEOUT_SECS => Ok(requested),
        _ => Err(Error::ErrorCode(ErrorCodes::InvalidParams(
            "timeout is out of range".to_string(),
        ))),
    }
}

/// Resolves the SQL, filling in the search type and histogram interval.
async fn resolve_sql(input: &mut SearchInput) -> Result<Sql, Error> {
    let req: &mut Request = &mut input.req;
    let search_type = *req.search_type.get_or_insert(SearchEventType::Other);
    let sql = Sql::new(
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

    Ok(sql)
}

/// Fills in the page the search returns, and returns its row cap.
fn resolve_page(req: &mut Request, sql_limit: Option<i64>) -> Option<usize> {
    // The SQL's own LIMIT or OFFSET pages the result, so the request's page is ignored.
    if let Some(limit) = sql_limit {
        req.query.from = 0;
        req.query.size = limit;
    }

    if req.query.size > 0 || req.query.size <= QUERY_WITH_NO_LIMIT {
        return None;
    }

    // One row past the default limit shows that it cut rows off.
    let default_limit = get_config().limit.query_default_limit;
    req.query.size = default_limit + 1;
    Some(default_limit as usize)
}

#[cfg(test)]
mod tests {
    use config::{
        QUERY_WITH_NO_LIMIT, get_config,
        meta::{
            search::{Request, Response},
            stream::StreamType,
        },
    };

    use super::{
        ChunkFinish, Error, ErrorCodes, MAX_TIMEOUT_SECS, ResolvedSearch, SearchInput,
        leader_timeout, resolve_page,
    };

    #[tokio::test]
    async fn a_window_near_the_i64_limits_is_refused() {
        infra::db_init().await.unwrap();
        for (start, end) in [
            (i64::MIN, i64::MAX),
            (i64::MIN, 1),
            (1, i64::MAX),
            (i64::MAX - 900_000_000, i64::MAX),
            // 2026-12-01 to 2026-12-02 sent in nanoseconds
            (1_796_083_200_000_000_000, 1_796_169_600_000_000_000),
        ] {
            let req = Request::new("SELECT * FROM logs", start, end);
            let mut input = SearchInput::new("t", "org", StreamType::Logs, req);
            let err = ResolvedSearch::resolve(&mut input).await.err();
            let err = err.unwrap_or_else(|| panic!("{start}..{end} is searched"));
            assert_eq!(err.http_status(), 400);
            assert!(err.to_string().contains("out of range"), "{err}");
        }
    }

    #[tokio::test]
    async fn a_timeout_out_of_range_is_refused_before_the_cache_is_used() {
        let req = Request::new("SELECT * FROM logs", 1, 2).with_timeout(1 << 32);
        let mut input = SearchInput::new("t", "org", StreamType::Logs, req);
        let err = ResolvedSearch::resolve(&mut input).await.err().unwrap();
        assert_eq!(err.http_status(), 400);
        assert!(err.to_string().contains("timeout"), "{err}");
    }

    #[test]
    fn a_timeout_is_defaulted_when_unset_and_refused_when_no_clock_holds_it() {
        for (requested, expected) in [(i64::MIN, 600), (-1, 600), (0, 600), (30, 30)] {
            assert_eq!(leader_timeout(requested, 600).unwrap(), expected);
        }
        for requested in [MAX_TIMEOUT_SECS + 1, i64::MAX] {
            let err = leader_timeout(requested, 600).unwrap_err();
            assert!(matches!(
                err,
                Error::ErrorCode(ErrorCodes::InvalidParams(_))
            ));
        }
        let longest = std::time::Duration::from_secs(MAX_TIMEOUT_SECS as u64);
        assert!(std::time::Instant::now().checked_add(longest).is_some());
    }

    #[test]
    fn apply_sets_the_histogram_flag_and_the_clamp() {
        let finish = ChunkFinish {
            is_histogram_eligible: Some(true),
            clamp: Some(("clamped".to_string(), (5, 9))),
        };
        let mut res = Response::default();
        finish.apply(&mut res);
        assert_eq!(res.is_histogram_eligible, Some(true));
        assert!(res.is_partial);
        assert_eq!(res.new_start_time, Some(5));
    }

    #[test]
    fn the_page_follows_the_sql_limit_and_else_the_request() {
        let resolve = |size: i64, sql_limit: Option<i64>| {
            let mut req = Request::new("SELECT * FROM logs", 1, 2)
                .with_from(50)
                .with_size(size);
            let row_cap = resolve_page(&mut req, sql_limit);
            (req.query.from, req.query.size, row_cap)
        };

        assert_eq!(resolve(10, None), (50, 10, None));
        assert_eq!(resolve(10, Some(100)), (0, 100, None));

        let default = get_config().limit.query_default_limit;
        let cap = Some(default as usize);
        assert_eq!(resolve(-1, None), (50, default + 1, cap));
        assert_eq!(resolve(0, None), (50, default + 1, cap));
        // An OFFSET alone has a limit of 0.
        assert_eq!(resolve(10, Some(0)), (0, default + 1, cap));

        let every_row = (50, QUERY_WITH_NO_LIMIT, None);
        assert_eq!(resolve(QUERY_WITH_NO_LIMIT, None), every_row);
    }
}
