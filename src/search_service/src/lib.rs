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

#![recursion_limit = "256"]

pub mod cache;
pub mod cardinality;
pub mod cluster;
pub mod file_list;
pub mod file_list_dump;
pub mod file_match;
pub mod gate;
pub mod grpc;
pub mod grpc_search;
pub mod grpc_server;
pub mod input;
mod partition;
#[cfg(feature = "enterprise")]
pub mod patterns;
pub mod query_manager;
pub mod query_range;
pub mod raw_streams;
#[cfg(feature = "enterprise")]
pub mod search_jobs;
pub mod searcher;
pub mod streaming;
#[cfg(feature = "enterprise")]
pub mod super_cluster;
mod vrl;
pub mod work_group;

use std::sync::LazyLock as Lazy;

use ::search::{bloom_pruner, datafusion, index, inspector, sql, tantivy, utils};
use config::meta::{
    cluster::RoleGroup,
    search::{Request, Response},
    sql::{OrderBy, TableReferenceExt, resolve_stream_names_with_type},
    stream::StreamType,
};
use infra::errors::Error;
#[cfg(feature = "enterprise")]
pub use searcher::QueryPhase;
use searcher::Searcher;
pub use searcher::{LeaderInfo, QueryRegistration, QueryTracker};

use crate::{
    input::{SearchInput, SearchMode},
    partition::{
        by_time::{row_partitions, time_step},
        cpu_cores::estimated_secs,
        stream_files::{ScannedStream, approx_stream_file, collect_stream_files},
    },
    streaming::collect::{FailOn, collect_chunks, collect_multi},
    vrl::is_result_array,
};

// search manager
pub static SEARCH_SERVER: Lazy<Searcher> = Lazy::new(Searcher::new);

/// The one-shot search: the whole window as one search, returned as that search shaped it.
#[tracing::instrument(name = "service:search:search", skip_all)]
pub async fn search(mut input: SearchInput) -> Result<Response, Error> {
    input.mode = SearchMode::WholeWindow;
    collect_chunks(input).await
}

/// The window searched partition by partition and folded into one response, unless the search
/// needs its whole result at once.
#[tracing::instrument(name = "service:search:search_by_partitions", skip_all)]
pub async fn search_by_partitions(mut input: SearchInput) -> Result<Response, Error> {
    input.mode = if needs_whole_result(&input.req) {
        log::info!(
            "[trace_id {}] search by partitions runs the whole window: track_total_hits or a result array VRL",
            input.trace_id
        );
        SearchMode::WholeWindow
    } else {
        SearchMode::FoldedPartitions
    };
    collect_chunks(input).await
}

/// The one-shot multi search: every query over its whole window, folded into one response.
#[tracing::instrument(name = "service:search:search_multi", skip_all)]
pub async fn search_multi(
    mut inputs: Vec<SearchInput>,
    per_query_response: bool,
    post_vrl: Option<String>,
    fail_on: FailOn,
) -> Result<Response, Error> {
    for input in &mut inputs {
        input.mode = SearchMode::WholeWindow;
    }
    collect_multi(inputs, per_query_response, post_vrl, fail_on).await
}

/// Cuts `window` of one stream into newest-first windows sized by the data it holds there, as a
/// time-ordered row search would be cut.
#[tracing::instrument(name = "service:search:time_windows", skip_all)]
pub async fn time_windows(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    (stream_type, stream_name): (StreamType, &str),
    window: (i64, i64),
    role_group: RoleGroup,
) -> Result<Vec<[i64; 2]>, Error> {
    let settings = infra::schema::get_settings(org_id, stream_name, stream_type).await;
    let stream = ScannedStream {
        name: stream_name.to_string(),
        stream_type,
        settings: settings.map(|s| (*s).clone()).unwrap_or_default(),
    };
    let files = collect_stream_files(trace_id, org_id, user_id, &[stream], window).await?;

    let stream_key = format!("{stream_type}/{stream_name}");
    let size = files.original_size as usize;
    let total_secs = estimated_secs(trace_id, org_id, &stream_key, Some(role_group), size).await?;
    let step = time_step(trace_id, window, total_secs, files.max_query_range);
    let parts = row_partitions(window, step, OrderBy::Desc, None);
    Ok(parts.into_iter().map(|part| part.range).collect())
}

/// The original bytes a search of `sql` over `window` would scan, prorated from its streams' stats
/// without reading the file list or planning the query.
#[tracing::instrument(name = "service:search:estimate_scan_size", skip(sql))]
pub async fn estimate_scan_size(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    sql: &str,
    window: (i64, i64),
) -> Result<usize, Error> {
    let tables = resolve_stream_names_with_type(sql).map_err(|e| Error::Message(e.to_string()))?;

    let mut size = 0;
    for table in tables {
        let (name, stream_type) = (table.stream_name(), table.get_stream_type(stream_type));
        let settings = infra::schema::get_settings(org_id, &name, stream_type).await;
        let stream = ScannedStream {
            name,
            stream_type,
            settings: settings.map(|s| (*s).clone()).unwrap_or_default(),
        };
        size += approx_stream_file(trace_id, org_id, &stream, window)
            .await
            .original_size;
    }
    Ok(size as usize)
}

/// Partitions stop early and run the VRL one partition at a time, so neither a total over the
/// window nor a VRL over the whole result array survives them.
fn needs_whole_result(req: &Request) -> bool {
    req.query.track_total_hits || is_result_array(req.query.query_fn.as_deref())
}

#[cfg(test)]
mod tests {
    use config::{meta::search::Request, utils::base64};

    use super::needs_whole_result;

    #[test]
    fn a_total_or_a_result_array_vrl_needs_the_whole_result() {
        let mut req = Request::default();
        assert!(!needs_whole_result(&req));

        req.query.query_fn = Some(base64::encode_url(".a = 1"));
        assert!(!needs_whole_result(&req));

        req.query.query_fn = Some(base64::encode_url("#ResultArray#\n. = []"));
        assert!(needs_whole_result(&req));

        req.query.query_fn = Some("#ResultArray#\n. = []".to_string());
        assert!(needs_whole_result(&req));

        req.query.query_fn = None;
        req.query.track_total_hits = true;
        assert!(needs_whole_result(&req));
    }
}
