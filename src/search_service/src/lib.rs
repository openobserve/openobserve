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
pub mod error;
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
pub mod query_control;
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
pub use partition::search_partition;
#[cfg(feature = "enterprise")]
pub use searcher::QueryPhase;
use searcher::Searcher;
pub use searcher::{LeaderInfo, QueryRegistration, QueryTracker};
pub use streaming::{
    collect::{search, search_by_partitions, search_multi},
    stream_multi_search, stream_search,
};

// search manager
pub static SEARCH_SERVER: Lazy<Searcher> = Lazy::new(Searcher::new);
