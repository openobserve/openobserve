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
pub mod partition;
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
pub mod work_group;

use std::sync::LazyLock as Lazy;

use ::search::{bloom_pruner, datafusion, index, inspector, sql, tantivy, utils};
use config::meta::{
    search::{Response, SearchEventType},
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
        PartitionCache, PartitionPlan, PartitionQuery, plan_partitions,
        sql_context::PartitionSqlContext, stream_files::collect_stream_files,
    },
    streaming::collect::{FailOn, collect_chunks, collect_multi},
};

// search manager
pub static SEARCH_SERVER: Lazy<Searcher> = Lazy::new(Searcher::new);

/// The one-shot search: the whole window as one search, returned as that search shaped it.
#[tracing::instrument(name = "service:search:search", skip_all)]
pub async fn search(mut input: SearchInput) -> Result<Response, Error> {
    input.mode = SearchMode::WholeWindow;
    collect_chunks(input).await
}

/// The window searched partition by partition and folded into one response.
#[tracing::instrument(name = "service:search:search_by_partitions", skip_all)]
pub async fn search_by_partitions(mut input: SearchInput) -> Result<Response, Error> {
    input.mode = SearchMode::FoldedPartitions;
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

/// The time windows `sql` is searched in over `window`, in read order.
#[tracing::instrument(name = "service:search:time_partitions", skip(sql))]
pub async fn time_partitions(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    sql: &str,
    (start_time, end_time): (i64, i64),
    search_type: Option<SearchEventType>,
) -> Result<Vec<[i64; 2]>, Error> {
    let query = PartitionQuery {
        search_type,
        ..PartitionQuery::window(sql, start_time, end_time)
    };
    let plan = plan_partitions(
        trace_id,
        org_id,
        user_id,
        stream_type,
        &query,
        PartitionCache::Off,
    )
    .await?;
    Ok(match plan {
        PartitionPlan::ByTime { parts, .. } => parts.into_iter().map(|part| part.range).collect(),
        PartitionPlan::Aggregate { partitions, .. } => partitions,
        PartitionPlan::Whole => vec![[start_time, end_time]],
    })
}

/// The original bytes a search of `sql` over `window` would scan, read from the file list without
/// planning it.
#[tracing::instrument(name = "service:search:estimate_scan_size", skip(sql))]
pub async fn estimate_scan_size(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    sql: &str,
    (start_time, end_time): (i64, i64),
) -> Result<usize, Error> {
    let query = PartitionQuery::window(sql, start_time, end_time);
    let ctx = PartitionSqlContext::new(trace_id, &query, org_id, stream_type).await?;
    let files = collect_stream_files(trace_id, user_id, &ctx).await?;
    Ok(files.original_size as usize)
}
