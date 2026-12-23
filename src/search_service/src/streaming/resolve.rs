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

use super::apply_range_warning;
use crate::{
    input::{SearchInput, SearchMode},
    query_range::apply_range_limit,
    raw_streams::resolve_input,
    sql::Sql,
    vrl::SearchVrl,
};

/// Everything a streaming search decides before it runs, for all its partitions.
pub(crate) struct ResolvedSearch {
    /// Resolved once for the whole window; a partition only rebinds its window and size.
    pub(crate) sql: Arc<Sql>,
    pub(crate) chunk_finish: ChunkFinish,
    pub(crate) vrl: Option<SearchVrl>,
    /// The default limit, when the search fetches one row past it to report a cut.
    pub(crate) row_cap: Option<usize>,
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

        let stream_names = sql.stream_names.iter().map(|s| s.stream_name());
        let stream_names = stream_names.collect::<Vec<_>>();
        let all_streams = stream_names.join(",");
        let query_fn = input.req.query.query_fn.as_deref();
        let vrl = SearchVrl::new(query_fn, &input.org_id, stream_names);
        fold_for_array_vrl(input, vrl.as_ref());
        let row_cap = resolve_page(input, &sql);

        resolve_input(input).await;
        sql.raw_streams = input.raw_streams.clone().unwrap_or_default();

        Ok(Self {
            sql: Arc::new(sql),
            vrl,
            chunk_finish: ChunkFinish {
                all_streams,
                is_histogram_eligible,
                clamp: range_warning.map(|warning| (warning, window)),
            },
            row_cap,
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

/// Resolves the SQL, filling in the search type and histogram interval.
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

    Ok(sql)
}

/// Folds the partitions for an array VRL, which runs once, on the complete result.
fn fold_for_array_vrl(input: &mut SearchInput, vrl: Option<&SearchVrl>) {
    if input.mode == SearchMode::Partitions && vrl.is_some_and(SearchVrl::is_result_array) {
        input.mode = SearchMode::FoldedPartitions;
    }
}

/// Fills in the page the search returns, and returns its row cap.
fn resolve_page(input: &mut SearchInput, sql: &Sql) -> Option<usize> {
    let req: &mut Request = &mut input.req;

    // The SQL's own LIMIT or OFFSET pages the result, so the request's page is ignored.
    if let Some(limit) = sql.limit_clause {
        req.query.from = 0;
        req.query.size = limit;
    }

    let default_limit = get_config().limit.query_default_limit;
    let whole_window = input.mode == SearchMode::WholeWindow;
    let reports_cut = input.mode == SearchMode::FoldedPartitions || sql.limit_clause.is_some();
    let (size, row_cap) = match req.query.size {
        n if n > 0 || n <= QUERY_WITH_NO_LIMIT => (n, None),
        // The leader applies the default limit to a whole window and reports the cut itself.
        n if whole_window => (n, None),
        // One row past the default limit shows that it cut rows off.
        _ if reports_cut && default_limit > 0 => (default_limit + 1, Some(default_limit as usize)),
        0 if !reports_cut => (default_limit, None),
        n => (n, None),
    };
    req.query.size = size;

    row_cap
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

    use super::{ChunkFinish, fold_for_array_vrl, resolve_page, resolve_sql};
    use crate::{
        input::{SearchInput, SearchMode},
        vrl::SearchVrl,
    };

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

    #[tokio::test]
    async fn the_page_follows_the_sql_limit_and_the_vrl() {
        infra::db_init().await.unwrap();

        let schema = Schema::new(vec![Field::new("_timestamp", DataType::Int64, false)]);
        let at = Some(1_700_000_000_000_000);
        infra::schema::merge("resolve_test", "default", StreamType::Logs, &schema, at)
            .await
            .unwrap();

        let resolve = async |page: &str, mode: SearchMode| {
            let sql = format!(r#"SELECT * FROM "default" {page}"#);
            let req = Request::new(sql, 1_700_000_000_000_000, 1_700_086_400_000_000)
                .with_from(50)
                .with_size(10);

            let mut input = SearchInput::new("t", "resolve_test", StreamType::Logs, req);
            input.mode = mode;
            let sql = resolve_sql(&mut input).await.unwrap();
            let row_cap = resolve_page(&mut input, &sql);
            (input.req.query.from, input.req.query.size, row_cap)
        };

        let default = get_config().limit.query_default_limit;
        let capped = (0, default + 1, Some(default as usize));
        for mode in [SearchMode::Partitions, SearchMode::FoldedPartitions] {
            assert_eq!(resolve("", mode).await, (50, 10, None));
            assert_eq!(resolve("LIMIT 100 OFFSET 20", mode).await, (0, 100, None));
            assert_eq!(resolve("OFFSET 20", mode).await, capped);
        }

        // The leader caps a whole window that asks for no size.
        let whole = resolve("OFFSET 20", SearchMode::WholeWindow).await;
        assert_eq!(whole, (0, 0, None));

        // An array VRL caps a search with no size, but not one that asks for every row.
        let array_vrl = SearchVrl::new(Some("#ResultArray#\n."), "resolve_test", vec![]);
        let row_vrl = SearchVrl::new(Some(".a = 1"), "resolve_test", vec![]);
        for (vrl, size, expected) in [
            (&array_vrl, -1, (default + 1, Some(default as usize))),
            (&array_vrl, QUERY_WITH_NO_LIMIT, (QUERY_WITH_NO_LIMIT, None)),
            (&row_vrl, -1, (-1, None)),
        ] {
            let req = Request::new(r#"SELECT * FROM "default""#, 1, 2).with_size(size);
            let mut input = SearchInput::new("t", "resolve_test", StreamType::Logs, req);
            input.mode = SearchMode::Partitions;
            let sql = resolve_sql(&mut input).await.unwrap();
            fold_for_array_vrl(&mut input, vrl.as_ref());
            let row_cap = resolve_page(&mut input, &sql);
            assert_eq!((input.req.query.size, row_cap), expected);
        }
    }
}
