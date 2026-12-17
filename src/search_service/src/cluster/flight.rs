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
    future::Future,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use async_recursion::async_recursion;
use config::{
    cluster::LOCAL_NODE,
    get_config,
    meta::{
        cluster::{IntoArcVec, Node, NodeInfo, Role, RoleGroup},
        search::ScanStats,
        sql::TableReferenceExt,
        stream::{QueryPartitionStrategy, StreamType},
    },
    utils::{json, time::now_micros},
};
use datafusion::{
    common::TableReference,
    physical_plan::{collect, visit_execution_plan},
};
use hashbrown::{HashMap, HashSet};
use infra::{
    cluster,
    errors::{Error, ErrorCodes, Result},
    file_list::FileId,
    runtime::DATAFUSION_RUNTIME,
};
use itertools::Itertools;
use tracing::{Instrument, info_span};
use tracing_opentelemetry::OpenTelemetrySpanExt;

use crate::{
    QueryTracker,
    cluster::SearchResult,
    datafusion::{
        context::{SearchContextBuilder, register_table},
        memory_pool::get_peak_memory_from_ctx,
        optimizer::create_physical_plan,
        physical_optimizer::context::{PhysicalOptimizerContext, RemoteScanContext},
        request::Request,
    },
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    searcher::{abort_signal, report_file_stats},
    sql::Sql,
    utils::ScanStatsVisitor,
    work_group::Admission,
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
    mut req: Request,
) -> Result<SearchResult> {
    let trace_id = query_tracker.trace_id();
    let start = Instant::now();
    let deadline = start + Duration::from_secs(req.timeout as u64);
    log::info!("[trace_id {trace_id}] flight->search: start {sql}");

    let (file_lists, file_stats) = load_file_lists(trace_id, &sql).await?;
    let (nodes, role_group) = leader_nodes(trace_id, &sql, &req).await?;

    let files = file_lists.values().flatten().collect::<Vec<_>>();
    let admission = Admission::acquire(query_tracker, &mut req, deadline, &nodes, &files).await?;

    let assigned = assign_files(trace_id, file_lists, &nodes, role_group).await?;
    report_file_stats(query_tracker, &file_stats);

    let Ok(abort) = abort_signal(query_tracker) else {
        let msg = format!(
            "[trace_id {trace_id}] flight->search: search canceled before call flight->search"
        );
        log::info!("{msg}");
        return Err(Error::ErrorCode(ErrorCodes::SearchCancelQuery(msg)));
    };
    let mut res = execute(req, sql, nodes.into_arc_vec(), assigned, abort).await?;

    log::info!(
        "[trace_id {trace_id}] flight->search: search finished, total: {} ms, file list: {} ms, wait in queue: {} ms",
        start.elapsed().as_millis(),
        file_stats.file_list_took,
        admission.waited,
    );
    res.scan_stats.file_list_took += file_stats.file_list_took;
    res.wait_in_queue = admission.waited;
    res.work_group = admission.work_group;
    Ok(res)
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
            nodes
                .iter()
                .map(|node| node.name.as_str())
                .collect::<Vec<_>>()
        );
    }

    Ok(nodes)
}

#[tracing::instrument(name = "service:search:cluster:flight:partition_file_lists", skip_all)]
pub async fn partition_file_lists(
    file_id_lists: HashMap<TableReference, Vec<FileId>>,
    nodes: &[Node],
    group: Option<RoleGroup>,
) -> Result<HashMap<TableReference, Vec<Vec<i64>>>> {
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
) -> Result<Vec<Vec<i64>>> {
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

pub fn partition_file_by_nums(file_id_list: Vec<FileId>, querier_num: usize) -> Vec<Vec<i64>> {
    let file_distribute = distribute(file_id_list.len(), querier_num);

    let mut partitions = vec![Vec::new(); querier_num];

    for (i, num) in file_distribute.iter().enumerate() {
        if *num == 0 {
            break;
        }
        let start = file_distribute.iter().take(i).sum::<usize>();
        let end = start + num;
        partitions[i] = file_id_list[start..end].iter().map(|f| f.id).collect();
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

pub fn partition_file_by_bytes(file_id_list: Vec<FileId>, querier_num: usize) -> Vec<Vec<i64>> {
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
            partitions[node_k].push(fk.id);
            continue;
        }
        partitions[node_k].push(fk.id);
    }
    partitions
}

pub async fn partition_file_by_hash(
    file_id_list: Vec<FileId>,
    nodes: &[Node],
    group: Option<RoleGroup>,
) -> Vec<Vec<i64>> {
    let mut node_idx = HashMap::with_capacity(nodes.len());
    let mut idx = 0;
    for node in nodes {
        if !node.is_querier() {
            continue;
        }
        node_idx.insert(&node.name, idx);
        idx += 1;
    }
    let mut partitions = vec![Vec::new(); idx];
    if idx == 0 {
        return partitions;
    }

    // Build the allowed set from the selected querier nodes.  When all online
    // queriers are selected this degrades to the normal global-ring behaviour.
    // When only a subset is selected (e.g. max_nodes_per_query=3, strategy=org)
    // the ring walk skips nodes outside the subset, so every file maps to one
    // of the selected nodes without any fallback-to-0 imbalance.
    let allowed: HashSet<String> = node_idx.keys().map(|s| s.to_string()).collect();

    for fk in file_id_list {
        let node_name = cluster::get_node_from_consistent_hash_within(
            &fk.id.to_string(),
            &Role::Querier,
            group,
            &allowed,
        )
        .await;
        let idx = match node_name {
            Some(node_name) => match node_idx.get(&node_name) {
                Some(idx) => *idx,
                None => {
                    log::warn!("partition_file_by_hash: {node_name} not found in node_idx");
                    0
                }
            },
            None => {
                log::warn!(
                    "partition_file_by_hash: {} can't get a node from consistent hashing",
                    fk.id
                );
                0
            }
        };
        partitions[idx].push(fk.id);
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

/// The file ids each stream reads, and the file stats the query reports.
async fn load_file_lists(
    trace_id: &str,
    sql: &Sql,
) -> Result<(HashMap<TableReference, Vec<FileId>>, ScanStats)> {
    let start = Instant::now();
    let file_lists = get_file_id_lists(
        trace_id,
        &sql.org_id,
        sql.stream_type,
        &sql.stream_names,
        sql.time_range,
    )
    .await?;
    let files = file_lists.values().flatten().collect::<Vec<_>>();
    let records = files.iter().map(|f| f.records).sum::<i64>();
    let took = start.elapsed().as_millis() as usize;
    let stats = ScanStats {
        files: files.len() as i64,
        original_size: files.iter().map(|f| f.original_size).sum(),
        file_list_took: took as i64,
        ..Default::default()
    };

    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] flight->search: get file_list time_range: {:?}, files: {}, records: {records}, took: {took} ms",
                sql.time_range,
                files.len(),
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:leader get file id".to_string())
                .search_role("leader".to_string())
                .duration(took)
                .desc(format!("get files {} ids, records {records}", files.len()))
                .build()
        )
    );
    Ok((file_lists, stats))
}

/// The nodes a leader search calls and the querier group they were picked from; local mode
/// calls one querier, this node when it is one, from any group.
async fn leader_nodes(
    trace_id: &str,
    sql: &Sql,
    req: &Request,
) -> Result<(Vec<Node>, Option<RoleGroup>)> {
    let start = Instant::now();
    let is_local_mode = req.local_mode.unwrap_or_default();
    let role_group = if is_local_mode {
        None
    } else {
        req.role_group()
    };
    let stream_key = sql.get_first_stream_key();
    let mut nodes =
        get_online_querier_nodes(trace_id, &sql.org_id, &stream_key, role_group).await?;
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
    if !nodes.iter().any(|node| node.is_querier()) {
        log::error!("[trace_id {trace_id}] flight->search: no querier node online");
        return Err(Error::Message("no querier node online".to_string()));
    }

    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] flight->search: get nodes num: {}",
                nodes.len()
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:leader get nodes".to_string())
                .search_role("leader".to_string())
                .duration(start.elapsed().as_millis() as usize)
                .desc(format!("get nodes num: {}", nodes.len()))
                .build()
        )
    );
    Ok((nodes, role_group))
}

/// Splits each stream's files between the queriers in `nodes`, by position.
async fn assign_files(
    trace_id: &str,
    file_lists: HashMap<TableReference, Vec<FileId>>,
    nodes: &[Node],
    role_group: Option<RoleGroup>,
) -> Result<HashMap<TableReference, Vec<Vec<i64>>>> {
    let files = file_lists.values().map(Vec::len).sum::<usize>();
    let assigned = partition_file_lists(file_lists, nodes, role_group).await?;

    let has_files = |i: usize| {
        assigned
            .values()
            .any(|v| v.get(i).is_some_and(|f| !f.is_empty()))
    };
    let ingesters = nodes.iter().filter(|n| n.is_ingester()).count();
    let queriers = nodes
        .iter()
        .enumerate()
        .filter(|(i, n)| !n.is_ingester() && n.is_querier() && has_files(*i))
        .count();
    log::info!(
        "[trace_id {trace_id}] flight->search: get files num: {files}, need ingester num: {ingesters}, need querier num: {queriers}",
    );
    Ok(assigned)
}

/// Runs the plan on the datafusion runtime until it ends, times out or `abort` fires.
async fn execute(
    req: Request,
    sql: Arc<Sql>,
    nodes: Vec<Arc<dyn NodeInfo>>,
    partitioned_file_lists: HashMap<TableReference, Vec<Vec<i64>>>,
    abort: impl Future<Output = ()>,
) -> Result<SearchResult> {
    let trace_id = req.trace_id.clone();
    let timeout = Duration::from_secs(req.timeout as u64);
    let streams = sql
        .stream_names
        .iter()
        .map(|s| (s.get_stream_type(sql.stream_type), s.stream_name()))
        .collect_vec();
    let span = info_span!(
        "service:search:flight:datafusion",
        org_id = sql.org_id,
        stream_name = json::to_string(&streams).unwrap_or_default(),
    );

    let task_trace_id = trace_id.clone();
    let query_task = DATAFUSION_RUNTIME.spawn(
        async move { run_datafusion(&task_trace_id, req, sql, nodes, partitioned_file_lists).await }
            .instrument(span),
    );
    tokio::pin!(query_task);

    let res = tokio::select! {
        ret = &mut query_task => ret.map_err(|e| {
            log::error!("[trace_id {trace_id}] flight->search: datafusion execute error: {e}");
            Error::Message(e.to_string())
        })?,
        _ = tokio::time::sleep(timeout) => {
            query_task.abort();
            log::error!("[trace_id {trace_id}] flight->search: search timeout");
            Err(Error::ErrorCode(ErrorCodes::SearchTimeout("flight->search: search timeout".to_string())))
        },
        _ = abort => {
            query_task.abort();
            log::info!("[trace_id {trace_id}] flight->search: search canceled");
            Err(Error::ErrorCode(ErrorCodes::SearchCancelQuery("flight->search: search canceled".to_string())))
        }
    };

    let mut res = res?;
    res.scan_stats.format_to_mb();
    Ok(res)
}

#[tracing::instrument(name = "service:search:cluster:flight:run_datafusion", skip_all)]
async fn run_datafusion(
    trace_id: &str,
    req: Request,
    sql: Arc<Sql>,
    nodes: Vec<Arc<dyn NodeInfo>>,
    partitioned_file_lists: HashMap<TableReference, Vec<Vec<i64>>>,
) -> Result<SearchResult> {
    let cfg = get_config();
    let ctx = SearchContextBuilder::new()
        .target_partitions(cfg.limit.cpu_num)
        .add_context(PhysicalOptimizerContext::RemoteScan(RemoteScanContext {
            nodes,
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

    register_table(&ctx, &sql).await?;
    let physical_plan = create_physical_plan(&ctx, &sql.sql, req.analyze_profile)
        .await
        .inspect_err(|e| {
            log::error!("[trace_id {trace_id}] flight->search: create physical plan error: {e}")
        })?;
    if cfg.common.print_key_sql {
        log::info!("[trace_id {trace_id}] flight->search: physical plan");
        log::info!(
            "{}",
            config::meta::plan::generate_plan_string(trace_id, physical_plan.as_ref())
        );
    }
    let complete_hit = req
        .streaming_aggs
        .as_ref()
        .is_some_and(|slice| slice.is_complete_hit());

    let start = Instant::now();
    let ret = collect(physical_plan.clone(), ctx.task_ctx()).await;
    let peak_memory = get_peak_memory_from_ctx(&ctx).load(Ordering::Relaxed);
    let mut visit = ScanStatsVisitor::new();
    let _ = visit_execution_plan(physical_plan.as_ref(), &mut visit);
    let batches = ret.inspect_err(|e| {
        log::error!("[trace_id {trace_id}] flight->search: datafusion collect error: {e}");
    })?;

    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] flight->search: datafusion collect done"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:run_datafusion collect done".to_string())
                .search_role("follower".to_string())
                .duration(start.elapsed().as_millis() as usize)
                .build()
        )
    );
    visit.scan_stats.aggs_cache_ratio = if complete_hit { 100 } else { 0 };
    visit.scan_stats.peak_memory_usage = peak_memory.max(visit.peak_memory) as i64;
    Ok(SearchResult {
        batches,
        scan_stats: visit.scan_stats,
        wait_in_queue: 0,
        partial_err: visit.partial_err,
        work_group: None,
    })
}

#[cfg(test)]
mod tests {
    use infra::file_list::FileId;

    use super::*;

    fn make_file_id(id: i64, size: i64) -> FileId {
        FileId {
            id,
            records: 10,
            original_size: size,
            deleted: false,
        }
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
        assert_eq!(parts[0], vec![1, 2]);
        assert_eq!(parts[1], vec![3, 4]);
        assert_eq!(parts[2], vec![5, 6]);
    }

    #[test]
    fn test_partition_file_by_nums_more_nodes_than_files() {
        let files: Vec<FileId> = (1..=2).map(|i| make_file_id(i, 100)).collect();
        let parts = partition_file_by_nums(files, 5);
        assert_eq!(parts.len(), 5);
        assert_eq!(parts[0], vec![1]);
        assert_eq!(parts[1], vec![2]);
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
        let total_ids: Vec<i64> = parts.iter().flatten().cloned().collect();
        assert_eq!(total_ids.len(), 4);
    }
}
