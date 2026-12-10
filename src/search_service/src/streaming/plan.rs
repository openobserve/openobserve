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
        function::{RESULT_ARRAY, terminate_vrl},
        search::{Request, Response, SearchEventType},
        sql::{TableReferenceExt, resolve_stream_names},
    },
    utils::{base64, sql::is_eligible_for_histogram},
};
use transform::get_all_transform_keys;

use super::apply_range_warning;
use crate::{
    input::{SearchInput, SearchMode},
    query_range::apply_range_limit,
    vrl::apply_result_array_vrl,
};

/// Everything a streaming search decides before it runs, for all its partitions.
pub(crate) struct SearchPlan {
    pub(crate) chunk_finish: ChunkFinish,
    /// The row count a folded search is cut back to.
    pub(crate) row_cap: Option<usize>,
}

impl SearchPlan {
    /// Plans `input` and rewrites its request into the form every partition runs.
    pub(crate) async fn build(input: &mut SearchInput) -> Result<Self, infra::errors::Error> {
        // The histogram interval follows the window, so the max query range cuts it first; SQL
        // that does not parse skips the cut and fails in `parse_sql`.
        let range_streams = resolve_stream_names(&input.req.query.sql).unwrap_or_default();
        let range_warning = apply_range_limit(input, &range_streams).await;
        let window = (input.req.query.start_time, input.req.query.end_time);

        let (stream_names, row_cap) = parse_sql(input).await?;

        // A fold keeps only the last streaming aggs chunk, so earlier slices need not merge.
        if input.mode == SearchMode::FoldedPartitions {
            input.req.query.streaming_slice_only = true;
        }

        let (row_fn, result_array_vrl) = split_query_fn(input.req.query.query_fn.as_deref());
        input.req.query.query_fn = row_fn;

        let transforms = get_all_transform_keys(&input.org_id).await;
        let sql = &input.req.query.sql;
        input.req.query.uses_zo_fn |= transforms.iter().any(|f| sql.contains(&format!("{f}(")));

        crate::raw_streams::resolve_request(
            &input.trace_id,
            &input.org_id,
            input.stream_type,
            input.user_id.as_deref(),
            &mut input.req,
        )
        .await;

        let is_histogram_eligible = is_eligible_for_histogram(&input.req.query.sql).ok();
        crate::sql::Sql::normalize_query(&mut input.req.query)?;

        Ok(Self {
            chunk_finish: ChunkFinish {
                org_id: input.org_id.clone(),
                all_streams: stream_names.join(","),
                result_array_vrl,
                is_histogram_eligible,
                clamp: range_warning.map(|warning| (warning, window)),
            },
            row_cap,
        })
    }
}

/// What every chunk gets before it is sent, known once the search is planned.
pub(crate) struct ChunkFinish {
    pub(crate) org_id: String,
    /// Comma-joined stream names, the VRL's stream context.
    pub(crate) all_streams: String,
    /// A `#ResultArray#` VRL, run on each chunk's hits instead of inside the search.
    pub(crate) result_array_vrl: Option<String>,
    pub(crate) is_histogram_eligible: Option<bool>,
    /// The max query range's warning and the window it cut the search to; every chunk reports it.
    pub(crate) clamp: Option<(String, (i64, i64))>,
}

impl ChunkFinish {
    pub(crate) fn apply(&self, res: &mut Response, trace_id: &str) {
        res.is_histogram_eligible = self.is_histogram_eligible;

        // A chunk the search cut short holds only some rows; the range cut leaves a whole window.
        if let Some(vrl) = &self.result_array_vrl
            && !res.is_partial
        {
            apply_result_array_vrl(res, vrl, &self.org_id, &self.all_streams, trace_id);
        }

        if let Some((warning, window)) = &self.clamp {
            apply_range_warning(res, warning, *window);
        }
    }
}

/// Parses the SQL once: fills in the search type, size and histogram interval, and returns the
/// stream names and a folded search's row cap.
/// Splits a request's VRL into the row VRL the search runs and the `#ResultArray#` VRL each
/// chunk runs on its hits, with or without `SkipVRL`.
fn split_query_fn(query_fn: Option<&str>) -> (Option<String>, Option<String>) {
    let query_fn = query_fn.map(|v| base64::decode_url(v).unwrap_or_else(|_| v.to_string()));
    match query_fn.filter(|f| !f.trim().is_empty()).map(terminate_vrl) {
        Some(f) if RESULT_ARRAY.is_match(f.trim()) => (None, Some(f)),
        row_fn => (row_fn, None),
    }
}

async fn parse_sql(
    input: &mut SearchInput,
) -> Result<(Vec<String>, Option<usize>), infra::errors::Error> {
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
    let folded = input.mode == SearchMode::FoldedPartitions;
    let whole_window = input.mode == SearchMode::WholeWindow;
    // A folded search with no SQL LIMIT keeps the default limit, unless the caller asked for no
    // cap.
    let row_cap =
        (folded && sql.limit <= 0 && sql.limit > QUERY_WITH_NO_LIMIT && default_limit > 0)
            .then_some(default_limit as usize);
    match sql.limit {
        n if n > 0 => req.query.size = n,
        _ if folded => {
            if let Some(cap) = row_cap {
                req.query.size = cap as i64 + 1;
            }
        }
        // A whole window keeps 0, so the engine still marks rows past the default limit capped.
        0 if !whole_window => req.query.size = default_limit,
        _ => {}
    }

    let stream_names = sql.stream_names.iter().map(|s| s.stream_name()).collect();
    Ok((stream_names, row_cap))
}

#[cfg(test)]
mod tests {
    use config::{meta::search::Response, utils::json};

    use super::{ChunkFinish, split_query_fn};

    #[test]
    fn every_result_array_vrl_runs_on_the_chunk_and_a_row_vrl_in_the_search() {
        let encoded = config::utils::base64::encode_url("#ResultArray#\n. = []");
        assert_eq!(
            split_query_fn(Some(&encoded)),
            (None, Some("#ResultArray#\n. = [] \n .".to_string()))
        );
        let skip = "#ResultArray#SkipVRL#\n. = [] \n .";
        assert_eq!(split_query_fn(Some(skip)), (None, Some(skip.to_string())));
        assert_eq!(
            split_query_fn(Some(".a = 1")),
            (Some(".a = 1 \n .".to_string()), None)
        );
        assert_eq!(split_query_fn(Some("  ")), (None, None));
        assert_eq!(split_query_fn(None), (None, None));
    }

    #[test]
    fn apply_sets_the_histogram_flag_and_the_clamp() {
        let finish = ChunkFinish {
            org_id: String::new(),
            all_streams: String::new(),
            result_array_vrl: None,
            is_histogram_eligible: Some(true),
            clamp: Some(("clamped".to_string(), (5, 9))),
        };
        let mut res = Response::default();
        finish.apply(&mut res, "t");
        assert_eq!(res.is_histogram_eligible, Some(true));
        assert!(res.is_partial);
        assert_eq!(res.new_start_time, Some(5));
    }

    #[test]
    fn the_range_cut_still_runs_the_result_array_vrl() {
        let finish = ChunkFinish {
            org_id: "default".to_string(),
            all_streams: "s".to_string(),
            result_array_vrl: Some("#ResultArray#SkipVRL#\n. = []".to_string()),
            is_histogram_eligible: None,
            clamp: Some(("clamped".to_string(), (5, 9))),
        };
        let mut res = Response {
            hits: vec![json::json!({"a": 1})],
            ..Default::default()
        };
        finish.apply(&mut res, "t");
        assert!(res.hits.is_empty());
        assert!(res.is_partial);

        let mut cut_short = Response {
            hits: vec![json::json!({"a": 1})],
            is_partial: true,
            ..Default::default()
        };
        finish.apply(&mut cut_short, "t");
        assert_eq!(cut_short.hits.len(), 1);
    }
}
