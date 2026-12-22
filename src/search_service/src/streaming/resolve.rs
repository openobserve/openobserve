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
    utils::sql::{is_eligible_for_histogram, is_explain_query},
};

use super::apply_range_warning;
use crate::{
    input::SearchInput, query_range::apply_range_limit, raw_streams::resolve_input, sql::Sql,
    vrl::SearchVrl,
};

/// Everything a streaming search decides before it runs, for all its partitions.
pub(crate) struct ResolvedSearch {
    /// Resolved once for the whole window; a partition only rebinds its window and size.
    pub(crate) sql: Arc<Sql>,
    pub(crate) chunk_finish: ChunkFinish,
    pub(crate) vrl: Option<SearchVrl>,
    /// The request asked for no size, so it fetches the default limit plus one look-ahead row.
    pub(crate) capped: bool,
}

impl ResolvedSearch {
    /// Resolves `input` and rewrites its request into the form every partition runs.
    pub(crate) async fn resolve(input: &mut SearchInput) -> Result<Self, infra::errors::Error> {
        // The histogram interval follows the window, so the max query range cuts it first; SQL
        // that does not parse skips the cut and fails in `resolve_sql`.
        let range_streams = resolve_stream_names(&input.req.query.sql).unwrap_or_default();
        let range_warning = apply_range_limit(input, &range_streams).await;
        let window = (input.req.query.start_time, input.req.query.end_time);

        let is_histogram_eligible = is_eligible_for_histogram(&input.req.query.sql).ok();
        Sql::prepare_query(&mut input.req.query)?;
        let mut sql = resolve_sql(input).await?;
        let capped = resolve_default_page(&mut input.req);

        resolve_input(input).await;
        sql.raw_streams = input.raw_streams.clone().unwrap_or_default();

        let stream_names = sql.stream_names.iter().map(|s| s.stream_name());
        let stream_names = stream_names.collect::<Vec<_>>();
        let query_fn = input.req.query.query_fn.as_deref();
        let all_streams = stream_names.join(",");
        Ok(Self {
            sql: Arc::new(sql),
            vrl: SearchVrl::new(query_fn, &input.org_id, stream_names),
            chunk_finish: ChunkFinish {
                all_streams,
                is_histogram_eligible,
                clamp: range_warning.map(|warning| (warning, window)),
            },
            capped,
        })
    }
}

/// What every chunk gets before it is sent, known once the search is planned.
pub(crate) struct ChunkFinish {
    /// Comma-joined stream names, for the usage rows of cached chunks.
    pub(crate) all_streams: String,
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

/// Resolves the SQL, filling in the search type, size and histogram interval.
async fn resolve_sql(input: &mut SearchInput) -> Result<Sql, infra::errors::Error> {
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

    // The SQL's own LIMIT wins and pages by its own OFFSET; every partition derives from this.
    if let Some(limit) = sql.limit_clause {
        req.query.size = limit;
        req.query.from = 0;
    }

    Ok(sql)
}

/// Turns a request that asked for no size into a page of the default limit plus one row, which
/// shows that more rows exist; true when it did.
fn resolve_default_page(req: &mut Request) -> bool {
    let size = req.query.size;
    let default_limit = get_config().limit.query_default_limit;
    // A size at or below `QUERY_WITH_NO_LIMIT` asks for no limit at all.
    let asked_none = size <= 0 && size > QUERY_WITH_NO_LIMIT;
    if !asked_none || default_limit <= 0 || is_explain_query(&req.query.sql) {
        return false;
    }

    req.query.size = default_limit + 1;
    true
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field, Schema};
    use config::{
        QUERY_WITH_NO_LIMIT, get_config,
        meta::{
            search::{Request, Response},
            stream::StreamType,
        },
    };

    use super::{ChunkFinish, resolve_default_page, resolve_sql};
    use crate::input::SearchInput;

    #[test]
    fn apply_sets_the_histogram_flag_and_the_clamp() {
        let finish = ChunkFinish {
            all_streams: String::new(),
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
    fn only_a_request_without_a_size_gets_the_default_page() {
        let default = get_config().limit.query_default_limit;
        let resolve = |sql: &str, size: i64| {
            let mut req = Request::default();
            req.query.sql = sql.to_string();
            req.query.size = size;
            let capped = resolve_default_page(&mut req);
            (capped, req.query.size)
        };

        assert_eq!(resolve("SELECT * FROM t", 0), (true, default + 1));
        assert_eq!(resolve("SELECT * FROM t", -1), (true, default + 1));
        assert_eq!(resolve("SELECT * FROM t", 5), (false, 5));
        let unlimited = (false, QUERY_WITH_NO_LIMIT);
        assert_eq!(resolve("SELECT * FROM t", QUERY_WITH_NO_LIMIT), unlimited);
        assert_eq!(resolve("EXPLAIN SELECT * FROM t", 0), (false, 0));
    }

    #[tokio::test]
    async fn a_sql_limit_owns_the_page_so_the_request_from_is_dropped() {
        infra::db_init().await.unwrap();

        let schema = Schema::new(vec![Field::new("_timestamp", DataType::Int64, false)]);
        let at = Some(1_700_000_000_000_000);
        infra::schema::merge("resolve_test", "default", StreamType::Logs, &schema, at)
            .await
            .unwrap();

        let resolve = async |sql: &str| {
            let mut req = Request::default();
            req.query.sql = sql.to_string();
            req.query.start_time = 1_700_000_000_000_000;
            req.query.end_time = 1_700_086_400_000_000;
            req.query.from = 50;
            req.query.size = 10;

            let mut input = SearchInput::new("t", "resolve_test", StreamType::Logs, req);
            resolve_sql(&mut input).await.unwrap();
            (input.req.query.from, input.req.query.size)
        };

        assert_eq!(resolve(r#"SELECT * FROM "default""#).await, (50, 10));

        let limited = r#"SELECT * FROM "default" LIMIT 100 OFFSET 50"#;
        assert_eq!(resolve(limited).await, (0, 100));
    }
}
