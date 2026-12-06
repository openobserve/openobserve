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
        function::terminate_vrl,
        search::{Request, SearchEventType},
        sql::TableReferenceExt,
    },
    utils::{base64, sql::is_eligible_for_histogram},
};
use transform::get_all_transform_keys;

use super::emit::PageFinish;
use crate::{
    cache::is_result_array_skip_vrl,
    input::{SearchInput, SearchMode},
    query_range::apply_range_limit,
};

/// Everything a streaming search decides before it runs, for all its partitions.
pub(crate) struct SearchPlan {
    pub(crate) page_finish: PageFinish,
    /// The row count a folded search is cut back to.
    pub(crate) row_cap: Option<usize>,
}

impl SearchPlan {
    /// Plans `input` and rewrites its request into the form every partition runs.
    pub(crate) async fn build(input: &mut SearchInput) -> Result<Self, infra::errors::Error> {
        let (stream_names, row_cap) = parse_sql(input).await?;

        // A fold keeps only the last streaming aggs page, so earlier slices need not merge.
        if input.mode == SearchMode::FoldedPartitions {
            input.req.query.streaming_slice_only = true;
        }

        // A `#ResultArray#` VRL runs on each page's hits, so the search itself runs none.
        let query_fn = input.req.query.query_fn.as_deref();
        let query_fn = query_fn.map(|v| base64::decode_url(v).unwrap_or_else(|_| v.to_string()));
        let (row_fn, result_array_vrl) = match query_fn {
            Some(f) if is_result_array_skip_vrl(&f) => (None, Some(f)),
            row_fn => (row_fn, None),
        };
        input.req.query.query_fn = row_fn.map(terminate_vrl);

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

        let range_warning = apply_range_limit(input, &stream_names).await;
        let window = (input.req.query.start_time, input.req.query.end_time);

        let is_histogram_eligible = is_eligible_for_histogram(&input.req.query.sql).ok();
        crate::sql::Sql::normalize_query(&mut input.req.query)?;

        Ok(Self {
            page_finish: PageFinish {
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

/// Parses the SQL once: fills in the search type, size and histogram interval, and returns the
/// stream names and a folded search's row cap.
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
        0 => req.query.size = default_limit,
        _ => {}
    }

    let stream_names = sql.stream_names.iter().map(|s| s.stream_name()).collect();
    Ok((stream_names, row_cap))
}
