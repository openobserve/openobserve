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
        cluster::{NodeInfo, RoleGroup},
        search::SearchEventType,
        sql::TableReferenceExt,
    },
    utils::json,
};
use datafusion::physical_plan::{collect, visit_execution_plan};
use infra::{
    errors::{Error, ErrorCodes, Result},
    runtime::DATAFUSION_RUNTIME,
};
use itertools::Itertools;
use o2_enterprise::enterprise::{search::WorkGroup, super_cluster::search::get_cluster_nodes};
use tracing::{Instrument, info_span};
use tracing_opentelemetry::OpenTelemetrySpanExt;

use crate::{
    QueryPhase, QueryTracker,
    cluster::SearchResult,
    datafusion::{
        context::{SearchContextBuilder, register_table},
        memory_pool::get_peak_memory_from_ctx,
        optimizer::create_physical_plan,
        physical_optimizer::context::{PhysicalOptimizerContext, RemoteScanContext},
        request::Request,
    },
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    sql::Sql,
    utils::ScanStatsVisitor,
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

    if req.timeout <= 0 {
        req.timeout = get_config().limit.query_timeout as _;
    }
    let no_fields = sql.schemas.values().any(|s| s.schema().fields().is_empty());
    if no_fields {
        return Ok(SearchResult::default());
    }

    let get_cluster_start = Instant::now();
    let role_group = req
        .search_event_type
        .as_ref()
        .map(|v| v.parse::<SearchEventType>().ok().map(RoleGroup::from))
        .unwrap_or(Some(RoleGroup::Interactive));
    let clusters = get_cluster_nodes(trace_id, req_regions, req_clusters, role_group).await?;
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
    let abort = async {
        let _ = abort_receiver.await;
    };
    let res = execute(req, sql, clusters, abort).await;
    drop(gauge);

    let mut res = res?;
    log::info!("[trace_id {trace_id}] super cluster leader: search finished");
    res.wait_in_queue = res.scan_stats.wait_in_queue as usize;
    Ok(res)
}

/// Runs the plan on the datafusion runtime until it ends, times out or `abort` fires.
async fn execute(
    req: Request,
    sql: Arc<Sql>,
    clusters: Vec<Arc<dyn NodeInfo>>,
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
        "service:search:flight:super_cluster::datafusion",
        org_id = sql.org_id,
        stream_name = json::to_string(&streams).unwrap_or_default(),
    );

    let task_trace_id = trace_id.clone();
    let query_task = DATAFUSION_RUNTIME.spawn(
        async move { run_datafusion(&task_trace_id, req, sql, clusters).await }.instrument(span),
    );
    tokio::pin!(query_task);

    let res = tokio::select! {
        ret = &mut query_task => ret.map_err(|e| {
            log::error!("[trace_id {trace_id}] super cluster leader: datafusion execute error: {e}");
            Error::Message(e.to_string())
        })?,
        _ = tokio::time::sleep(timeout) => {
            query_task.abort();
            log::error!("[trace_id {trace_id}] super cluster leader: search timeout");
            Err(Error::ErrorCode(ErrorCodes::SearchTimeout("super cluster leader: search timeout".to_string())))
        },
        _ = abort => {
            query_task.abort();
            log::info!("[trace_id {trace_id}] super cluster leader: search canceled");
            Err(Error::ErrorCode(ErrorCodes::SearchCancelQuery("super cluster leader: search canceled".to_string())))
        }
    };

    let mut res = res?;
    res.scan_stats.format_to_mb();
    Ok(res)
}

async fn run_datafusion(
    trace_id: &str,
    req: Request,
    sql: Arc<Sql>,
    clusters: Vec<Arc<dyn NodeInfo>>,
) -> Result<SearchResult> {
    let cfg = get_config();
    let ctx = SearchContextBuilder::new()
        .target_partitions(cfg.limit.cpu_num)
        .add_context(PhysicalOptimizerContext::RemoteScan(RemoteScanContext {
            nodes: clusters,
            partitioned_file_lists: Default::default(),
            context: tracing::Span::current().context(),
            is_leader: true,
        }))
        .add_context(PhysicalOptimizerContext::StreamingAggregation(
            req.streaming_aggs.clone(),
        ))
        .add_context(PhysicalOptimizerContext::AggregateTopk)
        .build(&req, &sql)
        .await?;

    register_table(&ctx, &sql).await?;
    let physical_plan = create_physical_plan(&ctx, &sql.sql, req.analyze_profile).await?;
    if cfg.common.print_key_sql {
        log::info!("[trace_id {trace_id}] super cluster leader: physical plan");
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
        log::error!("[trace_id {trace_id}] super cluster leader: datafusion collect error: {e}");
    })?;

    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] super cluster leader: datafusion collect done"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("super:leader:run_datafusion collect done".to_string())
                .search_role("super".to_string())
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
