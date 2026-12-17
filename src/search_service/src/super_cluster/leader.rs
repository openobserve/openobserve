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

use async_recursion::async_recursion;
use config::cluster::LOCAL_NODE;
use infra::errors::{Error, ErrorCodes, Result};
use o2_enterprise::enterprise::{search::WorkGroup, super_cluster::search::get_cluster_nodes};

use crate::{
    QueryPhase, QueryTracker,
    cluster::{
        SearchResult,
        execute::{
            RemoteScan, SUPER_CLUSTER_LEADER, execute, has_empty_schema, resolve_timeout,
            role_group,
        },
    },
    datafusion::request::Request,
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    sql::Sql,
    work_group::QueryGauge,
};

#[async_recursion]
#[tracing::instrument(
    name = "service:search:flight:super_cluster_leader",
    skip_all,
    fields(org_id = req.org_id)
)]
pub async fn search(
    query_tracker: &QueryTracker,
    sql: Arc<Sql>,
    mut req: Request,
    req_regions: Vec<String>,
    req_clusters: Vec<String>,
) -> Result<SearchResult> {
    let trace_id = query_tracker.trace_id();
    log::info!("[trace_id {trace_id}] super cluster leader: start {sql}");

    resolve_timeout(&mut req);
    if has_empty_schema(&sql) {
        return Ok(SearchResult::default());
    }

    let get_cluster_start = std::time::Instant::now();
    let clusters = get_cluster_nodes(trace_id, req_regions, req_clusters, role_group(&req)).await?;
    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] super get clusters: {}",
                clusters.len()
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("super get clusters".to_string())
                .search_role("super".to_string())
                .duration(get_cluster_start.elapsed().as_millis() as usize)
                .build()
        )
    );

    let gauge = QueryGauge::running(&sql.org_id);
    let Ok(abort_receiver) = query_tracker.abort_receiver(QueryPhase::Running) else {
        let msg = format!(
            "[trace_id {trace_id}] super cluster leader: search canceled before execution plan"
        );
        log::info!("{msg}");
        return Err(Error::ErrorCode(ErrorCodes::SearchCancelQuery(msg)));
    };

    let work_group = if sql.is_complex {
        WorkGroup::Long
    } else {
        WorkGroup::Short
    };
    req.add_work_group(Some(work_group.to_string()));
    let scan = RemoteScan {
        nodes: clusters,
        partitioned_file_lists: Default::default(),
        is_leader: true,
    };
    let abort = async {
        let _ = abort_receiver.await;
    };
    let res = execute(SUPER_CLUSTER_LEADER, req, sql, scan, abort).await;
    drop(gauge);

    let mut res = res?;
    log::info!("[trace_id {trace_id}] super cluster leader: search finished");
    res.wait_in_queue = res.scan_stats.wait_in_queue as usize;
    Ok(res)
}
