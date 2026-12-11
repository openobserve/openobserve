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
    get_config,
    meta::cluster::{Node, RoleGroup},
};
use infra::{cluster::get_cached_online_querier_nodes, errors::Error};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::search::admission::node_selection::select_nodes;

/// Resolves the effective CPU core count for the querier nodes that will
/// actually handle this query, then estimates the total seconds required.
pub async fn estimated_secs(
    trace_id: &str,
    org_id: &str,
    stream_key: &str,
    role_group: Option<RoleGroup>,
    original_size: usize,
) -> Result<usize, Error> {
    let nodes = get_cached_online_querier_nodes(role_group)
        .await
        .unwrap_or_default();
    if nodes.is_empty() {
        log::error!("[trace_id {trace_id}] search_partition: no querier node online");
        return Err(Error::Message("no querier node online".to_string()));
    }

    let cpu_cores = selected_cpu_cores(org_id, stream_key, nodes, role_group).await;
    let cfg = get_config();
    let mut total_secs = original_size / cfg.limit.query_group_base_speed / cpu_cores;
    if total_secs * cfg.limit.query_group_base_speed * cpu_cores < original_size {
        total_secs += 1;
    }

    log::info!(
        "[trace_id {trace_id}] search_partition: selected {cpu_cores} CPU cores, estimated {total_secs}s"
    );

    Ok(total_secs)
}

/// The cores of the nodes the org's node selection strategy picks for the stream.
#[cfg(feature = "enterprise")]
async fn selected_cpu_cores(
    org_id: &str,
    stream_key: &str,
    nodes: Vec<Node>,
    role_group: Option<RoleGroup>,
) -> usize {
    let selected = select_nodes(org_id, stream_key, nodes, role_group).await;
    selected.iter().map(|n| n.cpu_num).sum::<u64>() as usize
}

/// Every online querier runs the query without node selection.
#[cfg(not(feature = "enterprise"))]
async fn selected_cpu_cores(
    _org_id: &str,
    _stream_key: &str,
    nodes: Vec<Node>,
    _role_group: Option<RoleGroup>,
) -> usize {
    nodes.iter().map(|n| n.cpu_num).sum::<u64>() as usize
}
