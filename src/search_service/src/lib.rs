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
    search::{Response, SearchPartitionRequest, SearchPartitionResponse, StreamResponses},
    stream::StreamType,
};
use infra::errors::Error;
#[cfg(feature = "enterprise")]
pub use searcher::QueryPhase;
use searcher::Searcher;
pub use searcher::{LeaderInfo, QueryRegistration, QueryTracker};
use tokio::sync::mpsc;

use crate::{
    input::{SearchInput, SearchMode},
    partition::{PartitionCache, plan_partitions},
    streaming::{
        QueryError,
        collect::{FailOn, collect_chunks, collect_multi},
        multi::run_multi_search,
        run_search,
    },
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

/// Runs one streaming search, sending its events on `sender`; the caller instruments the future.
/// On failure returns the error's HTTP status and message, for the caller's audit record.
#[tracing::instrument(name = "service:search:stream_search", skip_all)]
pub async fn stream_search(
    input: SearchInput,
    sender: mpsc::Sender<Result<StreamResponses, Error>>,
) -> Result<(), (u16, String)> {
    run_search(input, sender).await
}

/// Runs a request's queries concurrently and streams their chunks and errors by query index.
/// Returns None if the client left, else the failures it reported only in post-VRL pages.
#[tracing::instrument(name = "service:search:stream_multi_search", skip_all)]
pub async fn stream_multi_search(
    inputs: Vec<SearchInput>,
    sender: mpsc::Sender<Result<StreamResponses, QueryError>>,
    post_vrl: Option<String>,
) -> Option<Vec<QueryError>> {
    run_multi_search(inputs, sender, post_vrl).await
}

/// Cuts a search's window into partitions, reading the aggregation cache when `use_cache` is set.
pub async fn search_partition(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    req: &SearchPartitionRequest,
    use_cache: bool,
) -> Result<SearchPartitionResponse, Error> {
    let cache = if use_cache {
        PartitionCache::Aggs
    } else {
        PartitionCache::Off
    };
    let (resp, _) = plan_partitions(trace_id, org_id, user_id, stream_type, req, cache).await?;
    Ok(resp)
}
