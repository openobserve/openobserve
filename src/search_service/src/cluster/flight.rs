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

use std::{
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use async_recursion::async_recursion;
use config::{
    cluster::LOCAL_NODE,
    get_config,
    meta::{
        cluster::{IntoArcVec, Node, Role, RoleGroup},
        sql::TableReferenceExt,
        stream::{QueryPartitionStrategy, StreamType},
    },
    utils::{json, time::now_micros},
};
use datafusion::{
    common::TableReference,
    physical_plan::{collect, visit_execution_plan},
};
use hashbrown::HashMap;
use infra::{
    cluster,
    errors::{Error, ErrorCodes, Result},
    file_list::FileId,
    runtime::DATAFUSION_RUNTIME,
};
use itertools::Itertools;
use tracing::{Instrument, info_span};
use tracing_opentelemetry::OpenTelemetrySpanExt;
#[cfg(feature = "enterprise")]
use {crate::QueryPhase, config::meta::search::ScanStats};

use crate::{
    QueryTracker,
    admission::Admission,
    cluster::SearchResult,
    datafusion::{
        context::{SearchContextBuilder, register_table},
        memory_pool::get_peak_memory_from_ctx,
        optimizer::create_physical_plan,
        physical_optimizer::context::{PhysicalOptimizerContext, RemoteScanContext},
        request::PartitionRequest,
    },
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    sql::Sql,
    utils::ScanStatsVisitor,
};

#[async_recursion]
#[tracing::instrument(
    name = "service:search:flight:leader",
    skip_all,
    fields(org_id = req.org_id)
)]
pub async fn search(
    query_tracker: &QueryTracker,
    sql: Arc<Sql>,
    mut req: PartitionRequest,
) -> Result<SearchResult> {
    let trace_id = query_tracker.trace_id();
    let start = Instant::now();
    let timeout = req.timeout as u64;
    let deadline = start + Duration::from_secs(timeout);
    log::info!("[trace_id {trace_id}] flight->search: start {sql}");

    // 1. get file id list
    let file_id_list = get_file_id_lists(
        trace_id,
        &sql.org_id,
        sql.stream_type,
        &sql.stream_names,
        sql.time_range,
    )
    .await?;
    let file_id_list_vec = file_id_list.values().flatten().collect::<Vec<_>>();
    let file_id_list_num = file_id_list_vec.len();
    let file_id_list_records = file_id_list_vec.iter().map(|v| v.records).sum::<i64>();
    let file_id_list_took = start.elapsed().as_millis() as usize;
    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] flight->search: get file_list time_range: {:?}, files: {}, records: {}, took: {} ms",
                sql.time_range, file_id_list_num, file_id_list_records, file_id_list_took,
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:leader get file id".to_string())
                .search_role("leader".to_string())
                .duration(file_id_list_took)
                .desc(format!(
                    "get files {file_id_list_num} ids, records {file_id_list_records}"
                ))
                .build()
        )
    );

    #[cfg(feature = "enterprise")]
    let scan_stats = ScanStats {
        files: file_id_list_num as i64,
        original_size: file_id_list_vec.iter().map(|v| v.original_size).sum(),
        file_list_took: file_id_list_took as i64,
        ..Default::default()
    };

    // Compute stream_key once — used for both work group prediction and slot
    // node selection so both see the same node set.
    let stream_key = sql.get_first_stream_key();

    // 3. get nodes
    let nodes_start = Instant::now();
    let is_local_mode = req.local_mode.unwrap_or_default();
    let role_group = if is_local_mode {
        None
    } else {
        req.role_group()
    };
    let mut nodes =
        get_online_querier_nodes(trace_id, &sql.org_id, &stream_key, role_group).await?;

    // local mode, only use local node as querier node
    if is_local_mode {
        if LOCAL_NODE.is_querier() {
            nodes.retain(|n| n.name.eq(&LOCAL_NODE.name));
        } else {
            nodes = nodes
                .into_iter()
                .filter(|n| n.is_querier())
                .take(1)
                .collect();
        }
    }

    let querier_num = nodes.iter().filter(|node| node.is_querier()).count();
    if querier_num == 0 {
        log::error!("no querier node online");
        return Err(Error::Message("no querier node online".to_string()));
    }

    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] flight->search: get nodes num: {}, querier num: {}",
                nodes.len(),
                querier_num,
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:leader get nodes".to_string())
                .search_role("leader".to_string())
                .duration(nodes_start.elapsed().as_millis() as usize)
                .desc(format!(
                    "get nodes num: {}, querier num: {}",
                    nodes.len(),
                    querier_num
                ))
                .build()
        )
    );

    // 4. wait in the work group queue and for node slots
    let admission =
        Admission::leader(query_tracker, &mut req, deadline, &nodes, &file_id_list_vec).await?;

    // 5. partition file list
    let partitioned_file_lists = partition_file_lists(file_id_list, &nodes, role_group).await?;
    let mut need_ingesters = 0;
    let mut need_queriers = 0;
    for (i, node) in nodes.iter().enumerate() {
        if node.is_ingester() {
            need_ingesters += 1;
            continue;
        }
        if node.is_querier()
            && partitioned_file_lists
                .values()
                .any(|v| v.get(i).map(|v| !v.is_empty()).unwrap_or_default())
        {
            need_queriers += 1;
        }
    }
    log::info!(
        "[trace_id {trace_id}] flight->search: get files num: {file_id_list_num}, need ingester num: {need_ingesters}, need querier num: {need_queriers}",
    );

    #[cfg(feature = "enterprise")]
    query_tracker.add_file_stats(&scan_stats);

    #[cfg(feature = "enterprise")]
    let Ok(abort_receiver) = query_tracker.abort_receiver(QueryPhase::Running) else {
        log::info!(
            "[trace_id {trace_id}] flight->search: search canceled before call flight->search"
        );
        return Err(Error::ErrorCode(
            infra::errors::ErrorCodes::SearchCancelQuery(format!(
                "[trace_id {trace_id}] flight->search: search canceled before call flight->search"
            )),
        ));
    };

    let trace_stream_name = json::to_string(
        &sql.stream_names
            .iter()
            .map(|s| (s.get_stream_type(sql.stream_type), s.stream_name()))
            .collect_vec(),
    )
    .unwrap();
    let datafusion_span = info_span!(
        "service:search:flight:datafusion",
        org_id = sql.org_id,
        stream_name = trace_stream_name,
        stream_type = sql.stream_type.to_string(),
    );

    let trace_id_move = trace_id.to_string();
    let query_task = DATAFUSION_RUNTIME.spawn(async move {
        run_datafusion(trace_id_move, req, sql, nodes, partitioned_file_lists)
            .instrument(datafusion_span)
            .await
    });
    tokio::pin!(query_task);

    // 8. execute physical plan
    let task = tokio::select! {
        ret = &mut query_task => {
            match ret {
                Ok(ret) => Ok(ret),
                Err(err) => {
                    log::error!("[trace_id {trace_id}] flight->search: datafusion execute error: {err}");
                    Err(Error::Message(err.to_string()))
                }
            }
        },
        _ = tokio::time::sleep(Duration::from_secs(timeout)) => {
            query_task.abort();
            log::error!("[trace_id {trace_id}] flight->search: search timeout");
            Err(Error::ErrorCode(ErrorCodes::SearchTimeout("flight->search: search timeout".to_string())))
        },
        _ = async {
            #[cfg(feature = "enterprise")]
            let _ = abort_receiver.await;
            #[cfg(not(feature = "enterprise"))]
            futures::future::pending::<()>().await;
        } => {
            query_task.abort();
            log::info!("[trace_id {trace_id}] flight->search: search canceled");
            Err(Error::ErrorCode(ErrorCodes::SearchCancelQuery("flight->search: search canceled".to_string())))
        }
    };

    // 9. get data from datafusion
    let mut res = task??;

    log::info!(
        "[trace_id {trace_id}] flight->search: search finished, total: {} ms, file list: {file_id_list_took} ms, wait in queue: {} ms",
        start.elapsed().as_millis(),
        admission.waited,
    );

    res.scan_stats.file_list_took += file_id_list_took as i64;
    res.scan_stats.wait_in_queue = admission.waited as i64;
    #[cfg(feature = "enterprise")]
    {
        res.work_group = Some(admission.work_group);
    }
    Ok(res)
}

#[tracing::instrument(name = "service:search:cluster:flight:run_datafusion", skip_all)]
pub async fn run_datafusion(
    trace_id: String,
    req: PartitionRequest,
    sql: Arc<Sql>,
    nodes: Vec<Node>,
    partitioned_file_lists: HashMap<TableReference, Vec<Vec<FileId>>>,
) -> Result<SearchResult> {
    let cfg = get_config();

    let ctx = SearchContextBuilder::new()
        .target_partitions(cfg.limit.cpu_num)
        .add_context(PhysicalOptimizerContext::RemoteScan(RemoteScanContext {
            nodes: nodes.into_arc_vec(),
            partitioned_file_lists,
            context: tracing::Span::current().context(),
            is_leader: false,
        }))
        .add_context(PhysicalOptimizerContext::StreamingAggregation(
            req.streaming_aggs.clone(),
        ))
        .add_context(PhysicalOptimizerContext::AggregateTopk)
        .build(&req, &sql)
        .await?;

    log::info!(
        "[trace_id {trace_id}] flight->search: datafusion context created with target_partitions: {}",
        ctx.state().config().target_partitions(),
    );

    // register table
    register_table(&ctx, &sql).await?;

    // create physical plan
    let physical_plan = create_physical_plan(&ctx, &sql.sql, req.analyze_profile)
        .await
        .map_err(|e| {
            log::error!("[trace_id {trace_id}] flight->search: create physical plan error: {e}");
            e
        })?;

    if cfg.common.print_key_sql {
        log::info!("[trace_id {trace_id}] leader physical plan");
        log::info!(
            "{}",
            config::meta::plan::generate_plan_string(&trace_id, physical_plan.as_ref())
        );
    }

    // run datafusion
    let datafusion_start = Instant::now();
    let ret = collect(physical_plan.clone(), ctx.task_ctx()).await;
    let peak_memory = get_peak_memory_from_ctx(&ctx).load(Ordering::Relaxed);
    let mut visit = ScanStatsVisitor::new();
    let _ = visit_execution_plan(physical_plan.as_ref(), &mut visit);
    if let Err(e) = ret {
        log::error!("[trace_id {trace_id}] flight->search: datafusion collect error: {e}");
        Err(e.into())
    } else {
        log::info!(
            "{}",
            search_inspector_fields(
                format!("[trace_id {trace_id}] flight->search: datafusion collect done"),
                SearchInspectorFieldsBuilder::new()
                    .trace_id(trace_id.to_string())
                    .node_name(LOCAL_NODE.name.clone())
                    .component("flight:run_datafusion collect done".to_string())
                    .search_role("follower".to_string())
                    .duration(datafusion_start.elapsed().as_millis() as usize)
                    .build()
            )
        );
        visit.scan_stats.peak_memory_usage = peak_memory.max(visit.peak_memory) as i64;
        ret.map(|batches| SearchResult {
            batches,
            scan_stats: visit.scan_stats,
            partial_err: visit.partial_err,
            work_group: None,
        })
        .map_err(|e| e.into())
    }
}

pub async fn get_online_querier_nodes(
    trace_id: &str,
    _org_id: &str,
    _stream_key: &str,
    role_group: Option<RoleGroup>,
) -> Result<Vec<Node>> {
    // get nodes from cluster
    let cfg = get_config();
    let nodes = if cfg.common.feature_query_skip_wal {
        cluster::get_cached_online_querier_nodes(role_group).await
    } else {
        cluster::get_cached_online_query_nodes(role_group).await
    };
    let mut nodes = match nodes {
        Some(nodes) => nodes,
        None => {
            log::error!("[trace_id {trace_id}] flight->search: no querier node online");
            return Err(Error::Message("no querier node online".to_string()));
        }
    };
    // sort nodes by node_id this will improve hit cache ratio
    nodes.sort_by(|a, b| a.grpc_addr.cmp(&b.grpc_addr));
    nodes.dedup_by(|a, b| a.grpc_addr == b.grpc_addr);
    nodes.sort_by_key(|x| x.id);

    let querier_num = nodes.iter().filter(|node| node.is_querier()).count();
    if querier_num == 0 {
        log::error!("[trace_id {trace_id}] flight->search: no querier node online");
        return Err(Error::Message("no querier node online".to_string()));
    }

    // use enterprise scheduler to filter nodes
    #[cfg(feature = "enterprise")]
    {
        // filter nodes by cpu
        nodes = o2_enterprise::enterprise::search::scheduler::filter_nodes_by_cpu(nodes);
        // filter nodes by slot admission
        nodes = o2_enterprise::enterprise::search::admission::node_selection::select_nodes(
            _org_id,
            _stream_key,
            nodes,
            role_group,
        )
        .await;
        log::debug!(
            "[trace_id {trace_id}] flight->search: slot admission select_nodes for org: {_org_id}, nodes: {:?}",
            nodes.iter().map(|node| node.name.clone()).collect_vec()
        );
    }

    Ok(nodes)
}

#[tracing::instrument(name = "service:search:cluster:flight:partition_file_lists", skip_all)]
pub async fn partition_file_lists(
    file_id_lists: HashMap<TableReference, Vec<FileId>>,
    nodes: &[Node],
    group: Option<RoleGroup>,
) -> Result<HashMap<TableReference, Vec<Vec<FileId>>>> {
    let mut file_partitions = HashMap::with_capacity(file_id_lists.len());
    for (stream_name, file_id_list) in file_id_lists {
        let partitions = partition_file_list(file_id_list, nodes, group).await?;
        file_partitions.insert(stream_name, partitions);
    }
    Ok(file_partitions)
}

pub async fn partition_file_list(
    file_id_list: Vec<FileId>,
    nodes: &[Node],
    group: Option<RoleGroup>,
) -> Result<Vec<Vec<FileId>>> {
    let cfg = get_config();
    let querier_num = nodes.iter().filter(|node| node.is_querier()).count();
    let mut partition_strategy = cfg.common.feature_query_partition_strategy.clone();
    if cfg.cache_latest_files.enabled {
        partition_strategy = QueryPartitionStrategy::FileHash;
    }
    let partitions = match partition_strategy {
        QueryPartitionStrategy::FileNum => partition_file_by_nums(file_id_list, querier_num),
        QueryPartitionStrategy::FileSize => partition_file_by_bytes(file_id_list, querier_num),
        QueryPartitionStrategy::FileHash => {
            partition_file_by_hash(file_id_list, nodes, group).await
        }
    };
    let mut partition_file_list = Vec::with_capacity(nodes.len());
    let mut partitions = partitions.into_iter();
    // partition file list, push file list to querier node
    for node in nodes {
        if node.is_querier() {
            partition_file_list.push(partitions.next().unwrap());
        } else {
            partition_file_list.push(vec![]);
        }
    }
    Ok(partition_file_list)
}

pub fn partition_file_by_nums(file_id_list: Vec<FileId>, querier_num: usize) -> Vec<Vec<FileId>> {
    let file_distribute = distribute(file_id_list.len(), querier_num);

    let mut partitions = vec![Vec::new(); querier_num];

    for (i, num) in file_distribute.iter().enumerate() {
        if *num == 0 {
            break;
        }
        let start = file_distribute.iter().take(i).sum::<usize>();
        let end = start + num;
        partitions[i] = file_id_list[start..end].to_vec();
    }

    partitions
}

fn distribute(total: usize, n: usize) -> Vec<usize> {
    let base_value = total / n;
    let remainder = total % n;
    let mut buckets = vec![base_value; n];
    for item in buckets.iter_mut().take(remainder) {
        *item += 1;
    }
    buckets
}

pub fn partition_file_by_bytes(file_id_list: Vec<FileId>, querier_num: usize) -> Vec<Vec<FileId>> {
    let mut partitions = vec![Vec::new(); querier_num];
    let sum_original_size = file_id_list.iter().map(|fk| fk.original_size).sum::<i64>();
    let avg_size = sum_original_size / querier_num as i64;
    let mut node_size = 0;
    let mut node_k = 0;
    for fk in file_id_list {
        node_size += fk.original_size;
        if node_size >= avg_size && node_k != querier_num - 1 && !partitions[node_k].is_empty() {
            node_size = fk.original_size;
            node_k += 1;
            partitions[node_k].push(fk);
            continue;
        }
        partitions[node_k].push(fk);
    }
    partitions
}

pub async fn partition_file_by_hash(
    file_id_list: Vec<FileId>,
    nodes: &[Node],
    group: Option<RoleGroup>,
) -> Vec<Vec<FileId>> {
    let mut node_idx = HashMap::with_capacity(nodes.len());
    let mut idx = 0;
    for node in nodes {
        if !node.is_querier() {
            continue;
        }
        node_idx.insert(node.name.as_str(), idx);
        idx += 1;
    }
    let mut partitions = vec![Vec::new(); idx];
    if idx == 0 {
        return partitions;
    }

    // `node_idx` is also the allowed set of the ring walk.  When all online
    // queriers are selected this degrades to the normal global-ring behaviour.
    // When only a subset is selected (e.g. max_nodes_per_query=3, strategy=org)
    // the ring walk skips nodes outside the subset, so every file maps to one
    // of the selected nodes without any fallback-to-0 imbalance.
    let owners = cluster::get_file_owners_from_consistent_hash(
        &file_id_list,
        &Role::Querier,
        group,
        &node_idx,
    )
    .await;
    for (fk, owner) in file_id_list.into_iter().zip(owners) {
        if owner.is_none() {
            log::warn!(
                "partition_file_by_hash: {} can't get a node from consistent hashing",
                fk.id
            );
        }
        partitions[owner.unwrap_or(0)].push(fk);
    }
    partitions
}

#[tracing::instrument(name = "service:search:cluster:flight:get_file_id_lists", skip_all)]
pub async fn get_file_id_lists(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    stream_names: &[TableReference],
    time_range: (i64, i64),
) -> Result<HashMap<TableReference, Vec<FileId>>> {
    let mut file_lists = HashMap::with_capacity(stream_names.len());
    for stream in stream_names {
        let name = stream.stream_name();
        let stream_type = stream.get_stream_type(stream_type);

        // An enrichment table is read whole, so only its own stream gets the wider range.
        let stream_range = if let Some(schema) = stream.schema()
            && (schema == "enrich" || schema == "enrichment_tables")
        {
            let start = infra::table::enrichment_tables::get_start_time(org_id, &name).await;
            (start, now_micros())
        } else {
            time_range
        };

        let file_id_list =
            crate::file_list::query_ids(trace_id, org_id, stream_type, &name, stream_range).await?;
        file_lists.insert(stream.clone(), file_id_list);
    }
    Ok(file_lists)
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use config::utils::hash::{Sum64, gxhash};
    use hashbrown::HashSet;
    use infra::file_list::FileId;

    use super::*;

    fn querier(name: &str) -> Node {
        Node {
            name: name.to_string(),
            role: vec![Role::Querier],
            ..Default::default()
        }
    }

    /// The lookup without the shared helper: first allowed node at or after the hash, then wrap.
    fn expected_owner(ring: &BTreeMap<u64, String>, id: i64, nodes: &[Node]) -> Option<String> {
        let hash = gxhash::new().sum64(&id.to_string());
        let allowed = |name: &&String| nodes.iter().any(|n| n.is_querier() && n.name == **name);
        let after = ring.iter().filter(|(h, _)| **h >= hash).map(|(_, n)| n);
        after.chain(ring.values()).find(allowed).cloned()
    }

    fn make_file_id(id: i64, size: i64) -> FileId {
        FileId {
            id,
            records: 10,
            original_size: size,
            day: id as i32,
            ..Default::default()
        }
    }

    /// Every file keeps its own day, which `make_file_id` sets to the id.
    fn ids(files: &[FileId]) -> Vec<i64> {
        assert!(files.iter().all(|f| f.day as i64 == f.id));
        files.iter().map(|f| f.id).collect()
    }

    #[test]
    fn test_distribute_even() {
        let buckets = distribute(10, 5);
        assert_eq!(buckets, vec![2, 2, 2, 2, 2]);
    }

    #[test]
    fn test_distribute_with_remainder() {
        let buckets = distribute(10, 3);
        assert_eq!(buckets, vec![4, 3, 3]);
    }

    #[test]
    fn test_distribute_fewer_than_nodes() {
        let buckets = distribute(2, 5);
        assert_eq!(buckets, vec![1, 1, 0, 0, 0]);
    }

    #[test]
    fn test_distribute_single_node() {
        let buckets = distribute(7, 1);
        assert_eq!(buckets, vec![7]);
    }

    #[test]
    fn test_partition_file_by_nums_even() {
        let files: Vec<FileId> = (1..=6).map(|i| make_file_id(i, 100)).collect();
        let parts = partition_file_by_nums(files, 3);
        assert_eq!(parts.len(), 3);
        assert_eq!(ids(&parts[0]), vec![1, 2]);
        assert_eq!(ids(&parts[1]), vec![3, 4]);
        assert_eq!(ids(&parts[2]), vec![5, 6]);
    }

    #[test]
    fn test_partition_file_by_nums_more_nodes_than_files() {
        let files: Vec<FileId> = (1..=2).map(|i| make_file_id(i, 100)).collect();
        let parts = partition_file_by_nums(files, 5);
        assert_eq!(parts.len(), 5);
        assert_eq!(ids(&parts[0]), vec![1]);
        assert_eq!(ids(&parts[1]), vec![2]);
        // remaining partitions empty
        assert!(parts[2].is_empty());
        assert!(parts[3].is_empty());
        assert!(parts[4].is_empty());
    }

    #[test]
    fn test_partition_file_by_bytes_basic() {
        let files: Vec<FileId> = vec![
            make_file_id(1, 100),
            make_file_id(2, 100),
            make_file_id(3, 100),
            make_file_id(4, 100),
        ];
        let parts = partition_file_by_bytes(files, 2);
        assert_eq!(parts.len(), 2);
        // total = 400, avg = 200, so 2 files per partition
        let total_ids: Vec<i64> = parts.iter().flat_map(|files| ids(files)).collect();
        assert_eq!(total_ids.len(), 4);
    }

    // One test, because the rings are process-wide.
    #[tokio::test]
    async fn test_partition_file_by_hash_agrees_with_the_single_file_lookup() {
        let interactive = Some(RoleGroup::Interactive);
        let background = Some(RoleGroup::Background);
        let files: Vec<FileId> = (0..600)
            .map(|_| make_file_id(rand::random::<i32>() as i64, 100))
            .collect();
        let file_ids = ids(&files);

        cluster::reset_consistent_hash().await;
        let nodes = [querier("i-0"), querier("i-1")];
        for group in [interactive, background, None] {
            let parts = partition_file_by_hash(files.clone(), &nodes, group).await;
            let parts: Vec<_> = parts.iter().map(|files| ids(files)).collect();
            assert_eq!(
                parts,
                vec![file_ids.clone(), vec![]],
                "empty ring, {group:?}"
            );
        }

        for count in [1usize, 3, 10] {
            cluster::reset_consistent_hash().await;
            // the two groups share no node, so a lookup in the wrong ring cannot pass
            for i in 0..count {
                let (i_node, b_node) = (querier(&format!("i-{i}")), querier(&format!("b-{i}")));
                cluster::add_node_to_consistent_hash(&i_node, &Role::Querier, interactive).await;
                cluster::add_node_to_consistent_hash(&b_node, &Role::Querier, background).await;
            }
            for (group, prefix) in [(interactive, "i"), (background, "b"), (None, "i")] {
                let ring = match group {
                    Some(RoleGroup::Background) => &cluster::QUERIER_BACKGROUND_CONSISTENT_HASH,
                    _ => &cluster::QUERIER_INTERACTIVE_CONSISTENT_HASH,
                };
                let ring = ring.read().await.clone();
                // random ids seldom hash past the last entry, so add one that has to wrap around
                let last = *ring.last_key_value().unwrap().0;
                let wraps = (0..)
                    .find(|id: &i64| gxhash::new().sum64(&id.to_string()) > last)
                    .unwrap();
                let mut files = files.clone();
                files.push(make_file_id(wraps, 100));
                for selected in [count, count.div_ceil(3)] {
                    let mut nodes: Vec<Node> = (0..selected)
                        .rev()
                        .map(|i| querier(&format!("{prefix}-{i}")))
                        .collect();
                    // neither a node of another role nor one missing from the ring owns a file
                    let ingester = Node {
                        role: vec![Role::Ingester],
                        ..querier(&format!("{prefix}-0"))
                    };
                    nodes.insert(0, ingester);
                    nodes.push(querier("not-on-the-ring"));
                    let queriers: Vec<&Node> = nodes.iter().filter(|n| n.is_querier()).collect();
                    let allowed: HashSet<String> =
                        queriers.iter().map(|n| n.name.clone()).collect();

                    let mut expected = vec![Vec::new(); queriers.len()];
                    for id in files.iter().map(|f| f.id) {
                        let owner = expected_owner(&ring, id, &nodes);
                        let key = id.to_string();
                        let role = Role::Querier;
                        let within = cluster::get_node_from_consistent_hash_within(
                            &key, &role, group, &allowed,
                        )
                        .await;
                        assert_eq!(within, owner, "file {id}, {selected} of {count}, {group:?}");
                        if selected == count {
                            let single =
                                cluster::get_node_from_consistent_hash(&key, &role, group).await;
                            assert_eq!(single, owner, "file {id}, {count} nodes, {group:?}");
                        }
                        let bucket = queriers
                            .iter()
                            .position(|n| Some(&n.name) == owner.as_ref())
                            .unwrap();
                        expected[bucket].push(id);
                    }
                    let parts = partition_file_by_hash(files.clone(), &nodes, group).await;
                    let parts: Vec<_> = parts.iter().map(|files| ids(files)).collect();
                    assert_eq!(parts, expected, "{selected} of {count} nodes, {group:?}");
                }
            }
        }
        cluster::reset_consistent_hash().await;
    }
}
