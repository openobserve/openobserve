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

use config::{
    cluster::LOCAL_NODE,
    datafusion::request::{FlightSearchRequest, Request},
    meta::{
        cluster::{IntoArcVec, RoleGroup},
        search::{ScanStats, SearchEventType},
        sql::TableReferenceExt,
        stream::StreamType,
    },
};
use datafusion::{
    common::{TableReference, tree_node::TreeNode},
    physical_plan::{
        ChildrenPropertiesMode, ExecutionPlan, ReplaceChildrenOptions, aggregates::AggregateExec,
    },
    prelude::SessionContext,
};
use datafusion_proto::bytes::physical_plan_from_bytes_with_extension_codec;
use infra::{
    errors::{Error, Result},
    file_list::FileId,
};
use tracing_opentelemetry::OpenTelemetrySpanExt;

use crate::{
    QueryTracker,
    cluster::flight::{get_online_querier_nodes, partition_file_list},
    datafusion::{
        distributed::{
            codec::get_physical_extension_codec,
            remote_scan::{
                node::{RemoteScanNode, SearchInfos},
                remote_scan_exec::RemoteScanExec,
            },
        },
        exec::{DataFusionContextBuilder, register_udf},
        physical_optimizer::remote_scan::wrap_partial_reduce_for_aggregate,
        physical_plan::{aggregate_topk_exec::AggregateTopkExec, empty_exec::NewEmptyExecVisitor},
    },
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    work_group::DeferredLock,
};

/// in cluster search function only single stream take part in
// 1. get nodes
// 2. get file list
// 3. partition file list
// 4. get physical plan
// 5. add remote scan to physical plan
// 6. execute physical plan to get stream
#[tracing::instrument(name = "service:search:grpc:flight:follower:search", skip_all)]
pub async fn search(
    query_tracker: &QueryTracker,
    flight_request: &FlightSearchRequest,
) -> Result<(
    SessionContext,
    Arc<dyn ExecutionPlan>,
    DeferredLock,
    ScanStats,
)> {
    let mut took_watch = config::utils::took_watcher::TookWatcher::new();

    let cfg = config::get_config();
    let mut req: Request = (*flight_request).clone().into();
    let trace_id = query_tracker.trace_id().to_string();

    // create datafusion context, just used for decode plan, the params can use default
    let mut ctx = DataFusionContextBuilder::new()
        .trace_id(&trace_id)
        .work_group(req.work_group.clone())
        .build(cfg.limit.cpu_num)
        .await?;

    // register udf
    register_udf(&ctx, &req.org_id)?;
    datafusion_functions_json::register_all(&mut ctx)?;

    // Decode physical plan from bytes
    let proto = get_physical_extension_codec();
    let mut physical_plan = physical_plan_from_bytes_with_extension_codec(
        &flight_request.search_info.plan,
        &ctx.task_ctx(),
        &proto,
    )?;

    // replace empty table to real table
    let mut visitor = NewEmptyExecVisitor::default();
    if physical_plan.visit(&mut visitor).is_err() || !visitor.has_empty_exec() {
        return Err(Error::Message(
            "flight->follower_leader: physical plan visit error: there is no EmptyTable"
                .to_string(),
        ));
    }
    let empty_exec = visitor.plan();

    // get stream name
    let stream = TableReference::from(empty_exec.name());
    let stream_type = stream.get_stream_type(req.stream_type);
    let stream_key = format!("{}/{}", stream_type, stream.stream_name());

    // 1. get file id list
    let file_id_list = get_file_id_lists(
        &trace_id,
        &req.org_id,
        stream_type,
        &stream,
        req.time_range.unwrap_or_default(),
    )
    .await?;
    let file_id_list_vec = file_id_list.iter().collect::<Vec<_>>();
    let file_id_list_num = file_id_list_vec.len();

    let file_id_list_took = took_watch.record_split("get_file_list").as_millis() as usize;
    log::info!(
        "{}",
        search_inspector_fields(
            format!(
                "[trace_id {trace_id}] flight->follower_leader: get file_list time_range: {:?}, files: {}, took: {} ms",
                req.time_range, file_id_list_num, file_id_list_took,
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("super:leader get file id".to_string())
                .search_role("leader".to_string())
                .duration(file_id_list_took)
                .desc(format!("get files {file_id_list_num} ids"))
                .build()
        )
    );

    let scan_stats = ScanStats {
        files: file_id_list_num as i64,
        original_size: file_id_list_vec.iter().map(|v| v.original_size).sum(),
        file_list_took: file_id_list_took as i64,
        ..Default::default()
    };

    // get nodes
    let get_node_start = std::time::Instant::now();
    let role_group = req
        .search_event_type
        .as_ref()
        .map(|v| v.parse::<SearchEventType>().ok().map(RoleGroup::from))
        .unwrap_or(Some(RoleGroup::Interactive));
    let mut nodes =
        get_online_querier_nodes(&trace_id, &req.org_id, &stream_key, role_group).await?;

    // local mode, only use local node as querier node
    if req.local_mode.unwrap_or_default() {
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
                "[trace_id {trace_id}] flight->follower_leader: get nodes num: {}, querier num: {}",
                nodes.len(),
                querier_num,
            ),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("super:leader get nodes".to_string())
                .search_role("leader".to_string())
                .duration(get_node_start.elapsed().as_millis() as usize)
                .desc(format!(
                    "get nodes num: {}, querier num: {}",
                    nodes.len(),
                    querier_num
                ))
                .build()
        )
    );

    // check work group
    let _lock = crate::work_group::acquire_work_group_lock(
        query_tracker,
        &req,
        &mut took_watch,
        "super_cluster_follower",
        &nodes,
        &file_id_list_vec,
    )
    .await?;

    let took_wait = _lock.took_wait;
    let work_group_str = _lock.work_group_str.clone();

    // add work_group
    req.add_work_group(Some(work_group_str.clone()));
    log::info!(
        "[trace_id {trace_id}] flight->follower_leader: add work_group: {work_group_str}, took: {took_wait} ms"
    );

    // partition file list
    let partition_file_lists = partition_file_list(file_id_list, &nodes, role_group).await?;
    log::info!(
        "[trace_id {trace_id}] flight->follower_leader: get partition_file_lists num: {}",
        partition_file_lists.len()
    );
    let mut need_ingesters = 0;
    let mut need_queriers = 0;
    for (i, node) in nodes.iter().enumerate() {
        if node.is_ingester() {
            need_ingesters += 1;
            continue;
        }
        if node.is_querier()
            && partition_file_lists
                .get(i)
                .map(|v| !v.is_empty())
                .unwrap_or_default()
        {
            need_queriers += 1;
        }
    }
    log::info!(
        "[trace_id {trace_id}] flight->follower_leader: get files num: {}, need ingester num: {}, need querier num: {}",
        file_id_list_num,
        need_ingesters,
        need_queriers,
    );

    // update search session scan stats
    query_tracker.add_file_stats(&scan_stats);

    let search_infos = SearchInfos {
        plan: vec![],
        file_id_list: partition_file_lists.clone(),
        start_time: req.time_range.as_ref().map(|x| x.0).unwrap_or(0),
        end_time: req.time_range.as_ref().map(|x| x.1).unwrap_or(0),
        timeout: req.timeout as u64,
        use_cache: req.use_cache,
        histogram_interval: req.histogram_interval,
        is_analyze: flight_request.search_info.is_analyze,
        clear_cache: req.overwrite_cache,
    };

    let context = tracing::Span::current().context();
    let mut remote_scan_node = RemoteScanNode::from_flight_search_request(
        flight_request,
        search_infos,
        nodes.into_arc_vec(),
        context,
    );
    remote_scan_node.set_is_super_cluster(false);

    physical_plan = add_region_remote_scan_partial_reduce(physical_plan, remote_scan_node)?;

    log::info!("[trace_id {trace_id}] flight->follower_leader: generate physical plan finish");

    // we only want to get the scan stats from the remote scan exec
    let scan_stats = ScanStats {
        file_list_took: file_id_list_took as i64,
        wait_in_queue: took_wait as i64,
        ..Default::default()
    };

    Ok((ctx, physical_plan, _lock, scan_stats))
}

fn add_region_remote_scan_partial_reduce(
    physical_plan: Arc<dyn ExecutionPlan>,
    remote_scan_node: RemoteScanNode,
) -> Result<Arc<dyn ExecutionPlan>> {
    // Preserve the existing sort-preserving merge shape for ordered plans.
    if physical_plan.name() == "SortPreservingMergeExec" {
        let top_merge_node = physical_plan.clone();
        let remote_scan_exec = Arc::new(RemoteScanExec::new(physical_plan, remote_scan_node)?);
        return Ok(top_merge_node.replace_children(
            vec![remote_scan_exec],
            ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
        )?);
    }

    let source_plan = physical_plan.clone();
    let remote_scan_exec: Arc<dyn ExecutionPlan> =
        Arc::new(RemoteScanExec::new(physical_plan, remote_scan_node)?);

    // Each node's top-k sits above its PartialReduce; merge the region below that.
    let agg_plan = if source_plan.is::<AggregateTopkExec>() {
        Arc::clone(source_plan.children()[0])
    } else {
        source_plan
    };
    let Some(agg) = agg_plan.downcast_ref::<AggregateExec>() else {
        return Ok(remote_scan_exec);
    };

    Ok(wrap_partial_reduce_for_aggregate(agg, remote_scan_exec)?)
}

#[tracing::instrument(
    name = "service:search:super_cluster:follower:get_file_id_lists",
    skip_all
)]
pub async fn get_file_id_lists(
    trace_id: &str,
    org_id: &str,
    stream_type: StreamType,
    stream: &TableReference,
    mut time_range: (i64, i64),
) -> Result<Vec<FileId>> {
    let stream_name = stream.stream_name();
    let stream_type = stream.get_stream_type(stream_type);
    // if stream is enrich, rewrite the time_range
    if let Some(schema) = stream.schema()
        && (schema == "enrich" || schema == "enrichment_tables")
    {
        let start = infra::table::enrichment_tables::get_start_time(org_id, &stream_name).await;
        let end = config::utils::time::now_micros();
        time_range = (start, end);
    }
    let file_id_list =
        crate::file_list::query_ids(trace_id, org_id, stream_type, &stream_name, time_range)
            .await?;
    Ok(file_id_list)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::{
        compute::SortOptions,
        datatypes::{DataType, Field, Schema},
    };
    use datafusion::{
        error::DataFusionError,
        physical_plan::{
            aggregates::{AggregateExec, AggregateMode, PhysicalGroupBy},
            empty::EmptyExec,
            expressions::col,
            repartition::RepartitionExec,
        },
    };

    use super::*;

    #[derive(Debug)]
    struct TestNode;

    impl config::meta::cluster::NodeInfo for TestNode {
        fn get_grpc_addr(&self) -> String {
            "http://localhost:5081".to_string()
        }

        fn get_auth_token(&self) -> String {
            "token".to_string()
        }

        fn get_name(&self) -> String {
            "test-node".to_string()
        }

        fn is_local(&self) -> bool {
            false
        }
    }

    fn partial_aggregate() -> datafusion::common::Result<AggregateExec> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int64, false)]));
        let group_by = PhysicalGroupBy::new(
            vec![(col("a", &schema)?, "a".to_string())],
            vec![],
            vec![vec![false]],
            false,
        );
        AggregateExec::try_new(
            AggregateMode::Partial,
            group_by,
            vec![],
            vec![],
            Arc::new(EmptyExec::new(Arc::clone(&schema)).with_partitions(2)),
            Arc::clone(&schema),
        )
    }

    fn assert_region_partial_reduce(
        physical_plan: Arc<dyn ExecutionPlan>,
    ) -> datafusion::common::Result<()> {
        let remote_scan_node = RemoteScanNode {
            nodes: vec![Arc::new(TestNode)],
            ..Default::default()
        };

        let result = add_region_remote_scan_partial_reduce(physical_plan, remote_scan_node)
            .map_err(|e| DataFusionError::Internal(e.to_string()))?;
        let result_agg = result
            .downcast_ref::<AggregateExec>()
            .expect("region leader should add an outer PartialReduce aggregate");
        assert_eq!(*result_agg.mode(), AggregateMode::PartialReduce);

        let repartition = result.children()[0]
            .downcast_ref::<RepartitionExec>()
            .expect("GROUP BY region reduce should hash-partition remote output");
        assert_eq!(repartition.children()[0].name(), "RemoteScanExec");
        Ok(())
    }

    #[test]
    fn test_region_remote_scan_wraps_partial_aggregate() -> datafusion::common::Result<()> {
        assert_region_partial_reduce(Arc::new(partial_aggregate()?))
    }

    #[test]
    fn test_region_remote_scan_wraps_partial_reduce_under_topk() -> datafusion::common::Result<()> {
        let partial: Arc<dyn ExecutionPlan> = Arc::new(partial_aggregate()?);
        let agg = partial.downcast_ref::<AggregateExec>().unwrap();
        let node_reduce = wrap_partial_reduce_for_aggregate(agg, Arc::clone(&partial))?;
        let topk = AggregateTopkExec::try_new(node_reduce, "a", SortOptions::default().desc(), 10)?;

        assert_region_partial_reduce(Arc::new(topk))
    }
}
