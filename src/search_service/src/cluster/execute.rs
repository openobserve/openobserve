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

//! What the cluster leader and the super cluster leader share: they differ only in the nodes
//! their plan calls.

use std::{
    future::Future,
    sync::{Arc, atomic::Ordering},
    time::{Duration, Instant},
};

use config::{
    cluster::LOCAL_NODE,
    datafusion::request::Request,
    get_config,
    meta::{
        cluster::{NodeInfo, RoleGroup},
        search::SearchEventType,
        sql::TableReferenceExt,
    },
    utils::json,
};
use datafusion::{
    common::TableReference,
    physical_plan::{collect, visit_execution_plan},
};
use hashbrown::HashMap;
use infra::{
    errors::{Error, ErrorCodes, Result},
    runtime::DATAFUSION_RUNTIME,
};
use itertools::Itertools;
use parking_lot::Mutex;
use tracing::{Instrument, info_span};
use tracing_opentelemetry::OpenTelemetrySpanExt;

use crate::{
    cluster::SearchResult,
    datafusion::{
        context::{SearchContextBuilder, register_table},
        memory_pool::get_peak_memory_from_ctx,
        optimizer::create_physical_plan,
        physical_optimizer::context::{
            PhysicalOptimizerContext, RemoteScanContext, StreamingAggregationContext,
        },
    },
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
    sql::Sql,
    utils::ScanStatsVisitor,
};

pub(crate) const CLUSTER_LEADER: Leader = Leader {
    log: "flight->search",
    component: "flight",
    search_role: "follower",
};

#[cfg(feature = "enterprise")]
pub(crate) const SUPER_CLUSTER_LEADER: Leader = Leader {
    log: "super cluster leader",
    component: "super:leader",
    search_role: "super",
};

/// Which leader runs a plan, as its logs name it.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Leader {
    pub(crate) log: &'static str,
    pub(crate) component: &'static str,
    pub(crate) search_role: &'static str,
}

/// The nodes a leader plan calls, and the file ids each querier reads when it calls queriers.
pub(crate) struct RemoteScan {
    pub(crate) nodes: Vec<Arc<dyn NodeInfo>>,
    pub(crate) partitioned_file_lists: HashMap<TableReference, Vec<Vec<i64>>>,
    /// The nodes are cluster leaders, which pick their own files.
    pub(crate) is_leader: bool,
}

/// The request's timeout in seconds, the configured one when it sets none; `req` keeps it.
pub(crate) fn resolve_timeout(req: &mut Request) -> u64 {
    if req.timeout <= 0 {
        req.timeout = get_config().limit.query_timeout as _;
    }
    req.timeout as u64
}

/// A stream with no fields has nothing to read, so the search returns no rows.
pub(crate) fn has_empty_schema(sql: &Sql) -> bool {
    sql.schemas
        .iter()
        .any(|(_, schema)| schema.schema().fields().is_empty())
}

/// The querier group a search event type runs on; interactive when it names none.
pub(crate) fn role_group(req: &Request) -> Option<RoleGroup> {
    req.search_event_type
        .as_ref()
        .map(|v| v.parse::<SearchEventType>().ok().map(RoleGroup::from))
        .unwrap_or(Some(RoleGroup::Interactive))
}

/// Runs the plan on the datafusion runtime until it ends, times out or `abort` fires.
pub(crate) async fn execute(
    leader: Leader,
    req: Request,
    sql: Arc<Sql>,
    scan: RemoteScan,
    abort: impl Future<Output = ()>,
) -> Result<SearchResult> {
    let trace_id = req.trace_id.clone();
    let timeout = Duration::from_secs(req.timeout as u64);
    let span = datafusion_span(&sql);

    let task_trace_id = trace_id.clone();
    let query_task = DATAFUSION_RUNTIME.spawn(
        async move { run_datafusion(leader, &task_trace_id, req, sql, scan).await }
            .instrument(span),
    );
    tokio::pin!(query_task);

    let log = leader.log;
    let res = tokio::select! {
        ret = &mut query_task => ret.map_err(|e| {
            log::error!("[trace_id {trace_id}] {log}: datafusion execute error: {e}");
            Error::Message(e.to_string())
        })?,
        _ = tokio::time::sleep(timeout) => {
            query_task.abort();
            log::error!("[trace_id {trace_id}] {log}: search timeout");
            Err(Error::ErrorCode(ErrorCodes::SearchTimeout(format!("{log}: search timeout"))))
        },
        _ = abort => {
            query_task.abort();
            log::info!("[trace_id {trace_id}] {log}: search canceled");
            Err(Error::ErrorCode(ErrorCodes::SearchCancelQuery(format!("{log}: search canceled"))))
        }
    };

    let mut res = res?;
    res.scan_stats.format_to_mb();
    Ok(res)
}

#[tracing::instrument(name = "service:search:cluster:run_datafusion", skip_all)]
async fn run_datafusion(
    leader: Leader,
    trace_id: &str,
    req: Request,
    sql: Arc<Sql>,
    scan: RemoteScan,
) -> Result<SearchResult> {
    let cfg = get_config();
    let log = leader.log;

    let is_complete_cache_hit = Arc::new(Mutex::new(false));
    let ctx = SearchContextBuilder::new()
        .target_partitions(cfg.limit.cpu_num)
        .add_context(PhysicalOptimizerContext::RemoteScan(RemoteScanContext {
            nodes: scan.nodes,
            partitioned_file_lists: scan.partitioned_file_lists,
            context: tracing::Span::current().context(),
            is_leader: scan.is_leader,
        }))
        .add_context(PhysicalOptimizerContext::StreamingAggregation(
            StreamingAggregationContext::new(&req, is_complete_cache_hit.clone()).await?,
        ))
        .add_context(PhysicalOptimizerContext::AggregateTopk)
        .build(&req, &sql)
        .await?;
    log::info!(
        "[trace_id {trace_id}] {log}: datafusion context created with target_partitions: {}",
        ctx.state().config().target_partitions(),
    );

    register_table(&ctx, &sql).await?;
    let physical_plan = create_physical_plan(&ctx, &sql.sql, req.analyze_profile)
        .await
        .inspect_err(|e| {
            log::error!("[trace_id {trace_id}] {log}: create physical plan error: {e}")
        })?;
    if cfg.common.print_key_sql {
        log::info!("[trace_id {trace_id}] {log}: physical plan");
        log::info!(
            "{}",
            config::meta::plan::generate_plan_string(trace_id, physical_plan.as_ref())
        );
    }
    let aggs_cache_ratio = if *is_complete_cache_hit.lock() {
        100
    } else {
        0
    };

    let start = Instant::now();
    let ret = collect(physical_plan.clone(), ctx.task_ctx()).await;
    let peak_memory = get_peak_memory_from_ctx(&ctx).load(Ordering::Relaxed);
    let mut visit = ScanStatsVisitor::new();
    let _ = visit_execution_plan(physical_plan.as_ref(), &mut visit);
    let batches = ret.inspect_err(|e| {
        log::error!("[trace_id {trace_id}] {log}: datafusion collect error: {e}");
    })?;

    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] {log}: datafusion collect done"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component(format!("{}:run_datafusion collect done", leader.component))
                .search_role(leader.search_role.to_string())
                .duration(start.elapsed().as_millis() as usize)
                .build()
        )
    );
    visit.scan_stats.aggs_cache_ratio = aggs_cache_ratio;
    visit.scan_stats.peak_memory_usage = peak_memory.max(visit.peak_memory) as i64;
    Ok(SearchResult {
        batches,
        scan_stats: visit.scan_stats,
        wait_in_queue: 0,
        partial_err: visit.partial_err,
    })
}

fn datafusion_span(sql: &Sql) -> tracing::Span {
    let streams = sql
        .stream_names
        .iter()
        .map(|s| (s.get_stream_type(sql.stream_type), s.stream_name()))
        .collect_vec();
    info_span!(
        "service:search:flight:datafusion",
        org_id = sql.org_id,
        stream_name = json::to_string(&streams).unwrap_or_default(),
        stream_type = sql.stream_type.to_string(),
    )
}
