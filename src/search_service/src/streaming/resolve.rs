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
    /// The row count a folded search is cut back to.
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
        let (mut sql, row_cap) = resolve_sql(input).await?;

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

/// Resolves the SQL, filling in the search type, size and histogram interval, and returns it with
/// a folded search's row cap.
async fn resolve_sql(
    input: &mut SearchInput,
) -> Result<(Sql, Option<usize>), infra::errors::Error> {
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

    let default_limit = get_config().limit.query_default_limit;
    let folded = input.mode == SearchMode::FoldedPartitions;
    let whole_window = input.mode == SearchMode::WholeWindow;
    // An explicit SQL LIMIT wins over the request size.
    let limit = sql.limit_clause.unwrap_or(req.query.size);
    // A folded search with no SQL LIMIT keeps the default limit, unless the caller asked for no
    // cap.
    let row_cap = (folded && limit <= 0 && limit > QUERY_WITH_NO_LIMIT && default_limit > 0)
        .then_some(default_limit as usize);
    match limit {
        n if n > 0 => req.query.size = n,
        _ if folded => {
            if let Some(cap) = row_cap {
                req.query.size = cap as i64 + 1;
            }
        }
        // A whole window keeps 0, so the leader still marks rows past the default limit capped.
        0 if !whole_window => req.query.size = default_limit,
        _ => {}
    }

    Ok((sql, row_cap))
}

#[cfg(test)]
mod tests {
    use config::meta::search::Response;

    use super::ChunkFinish;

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
}
