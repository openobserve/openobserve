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

use arrow::record_batch::RecordBatch;
use config::{
    TIMESTAMP_COL_NAME, get_config,
    meta::{cluster::IntoArcVec, search::ScanStats, stream::StreamType},
};
use datafusion::{
    arrow::datatypes::Schema,
    common::TableReference,
    datasource::MemTable,
    error::{DataFusionError, Result},
    physical_plan::{collect, visit_execution_plan},
    prelude::{SessionContext, col, lit},
};
use hashbrown::HashSet;
use infra::cluster::get_cached_online_ingester_nodes;
use promql::{
    ScanContext,
    utils::{apply_label_selector, apply_matchers},
};
use promql_parser::label::Matchers;
use proto::cluster_rpc::{self, IndexInfo, QueryIdentifier};
use search::{
    datafusion::{
        datasource::empty_table::NewEmptyTable,
        distributed::remote_scan::{
            node::{RemoteScanNode, SearchInfos},
            remote_scan_exec::RemoteScanExec,
        },
        exec::DataFusionContextBuilder,
    },
    utils::ScanStatsVisitor,
};
use tracing_opentelemetry::OpenTelemetrySpanExt;

/// The WAL rows as a table context, `None` when the WAL holds none, plus the nodes' warnings.
#[tracing::instrument(name = "promql:search:grpc:wal:create_context", skip(trace_id))]
pub(crate) async fn create_context(
    trace_id: &str,
    org_id: &str,
    stream_name: &str,
    time_range: (i64, i64),
    matchers: Matchers,
    label_selector: HashSet<String>,
) -> Result<(Option<ScanContext>, Vec<String>)> {
    // fetch all schema versions, get latest schema
    let schema = Arc::new(
        infra::schema::get(org_id, stream_name, StreamType::Metrics)
            .await
            .map_err(|err| {
                log::error!("[trace_id {trace_id}] get schema error: {err}");
                DataFusionError::Execution(err.to_string())
            })?,
    );
    if schema.fields().is_empty() {
        // stream not found
        return Ok((None, vec![]));
    }

    // get wal record batches
    let (stats, mut batches, schema, partial_err) = get_wal_batches(
        trace_id,
        org_id,
        stream_name,
        Arc::clone(&schema),
        time_range,
        matchers,
        label_selector,
    )
    .await?;
    let warnings = if partial_err.is_empty() {
        vec![]
    } else {
        log::warn!("[trace_id {trace_id}] promql->wal->search: partial result: {partial_err}");
        vec![partial_err]
    };

    batches.retain(|batch| batch.num_rows() > 0);
    if batches.is_empty() {
        return Ok((None, warnings));
    }

    log::info!(
        "[trace_id {trace_id}] promql->wal->search: load wal files: batches {}, scan_size {}",
        stats.files,
        stats.original_size,
    );

    let ctx = DataFusionContextBuilder::new()
        .trace_id(trace_id)
        .build(0)
        .await?;
    let mem_table = Arc::new(MemTable::try_new(schema.clone(), vec![batches])?);
    log::info!("[trace_id {trace_id}] promql->wal->search: register mem table done");
    ctx.register_table(stream_name, mem_table)?;
    Ok((Some(ScanContext::table(ctx, schema, stats, true)), warnings))
}

/// Register a placeholder metrics table for a distributed WAL search.
///
/// The table name embedded in the physical plan must be a quoted SQL reference;
/// otherwise DataFusion lowercases mixed-case metric names when the receiving
/// search node parses the plan.
fn register_remote_metric_table(
    ctx: &SessionContext,
    stream_name: &str,
    schema: Arc<Schema>,
) -> Result<TableReference> {
    let table_ref = TableReference::bare(stream_name);
    let plan_table_name = table_ref.to_quoted_string();
    let table = Arc::new(
        NewEmptyTable::new(&plan_table_name, schema)
            .with_partitions(ctx.state().config().target_partitions()),
    );
    ctx.register_table(table_ref.clone(), table)?;
    Ok(table_ref)
}

// PromQL includes the last microsecond, but WAL scans use a half-open interval.
fn wal_scan_end(end: i64) -> Result<i64> {
    end.checked_add(1).ok_or_else(|| {
        DataFusionError::Plan(format!("PromQL end time {end} has no exclusive WAL bound"))
    })
}

/// get file list from local cache, no need match_source, each file will be
/// searched
#[allow(clippy::too_many_arguments)]
#[tracing::instrument(name = "promql:search:grpc:wal:get_file_list", skip(trace_id, schema))]
async fn get_wal_batches(
    trace_id: &str,
    org_id: &str,
    stream_name: &str,
    schema: Arc<Schema>,
    time_range: (i64, i64),
    matchers: Matchers,
    label_selector: HashSet<String>,
) -> Result<(ScanStats, Vec<RecordBatch>, Arc<Schema>, String)> {
    let cfg = get_config();
    let Some(nodes) = get_cached_online_ingester_nodes()
        .await
        .filter(|nodes| !nodes.is_empty())
    else {
        return Ok((
            ScanStats::new(),
            vec![],
            Arc::new(Schema::empty()),
            String::new(),
        ));
    };

    let ctx = DataFusionContextBuilder::new()
        .trace_id(trace_id)
        .build(cfg.limit.cpu_num)
        .await?;
    let table_ref = register_remote_metric_table(&ctx, stream_name, Arc::clone(&schema))?;

    // create physical plan
    let (start, end) = time_range;
    let mut df = match ctx.table(table_ref).await {
        Ok(df) => df.filter(
            col(TIMESTAMP_COL_NAME)
                .gt_eq(lit(start))
                .and(col(TIMESTAMP_COL_NAME).lt_eq(lit(end))),
        )?,
        Err(_) => {
            return Ok((
                ScanStats::new(),
                vec![],
                Arc::new(Schema::empty()),
                String::new(),
            ));
        }
    };

    df = apply_matchers(df, &matchers)?;

    match apply_label_selector(df, &schema, &label_selector) {
        Some(dataframe) => df = dataframe,
        None => {
            return Ok((
                ScanStats::new(),
                vec![],
                Arc::new(Schema::empty()),
                String::new(),
            ));
        }
    }

    let plan = df.logical_plan();
    let mut physical_plan = ctx.state().create_physical_plan(plan).await?;

    let remote_scan_node = RemoteScanNode {
        nodes: nodes.into_arc_vec(),
        opentelemetry_context: tracing::Span::current().context(),
        query_identifier: QueryIdentifier {
            trace_id: trace_id.to_string(),
            org_id: org_id.to_string(),
            stream_type: StreamType::Metrics.to_string(),
            partition: 0,           // set in FlightSearchRequest
            job_id: "".to_string(), // set in FlightSearchRequest
            enrich_mode: false,
        },
        search_infos: SearchInfos {
            plan: vec![],         // set in RemoteScanNode
            file_id_list: vec![], // not needed for wal
            start_time: start,
            end_time: wal_scan_end(end)?,
            timeout: cfg.limit.query_timeout,
            use_cache: false,
            histogram_interval: 0, // not needed for wal
            is_analyze: false,     // not needed for wal
            clear_cache: false,    // not needed for wal
        },
        index_info: IndexInfo::default(), // not needed for wal
        super_cluster_info: cluster_rpc::SuperClusterInfo::default(), // current not needed for wal
        raw_streams: Vec::new(),
    };

    physical_plan = Arc::new(RemoteScanExec::new(physical_plan, remote_scan_node)?);

    // run datafusion
    let ret = collect(physical_plan.clone(), ctx.task_ctx()).await;
    let mut visit = ScanStatsVisitor::new();
    let _ = visit_execution_plan(physical_plan.as_ref(), &mut visit);
    let (batches, stats, partial_err) = if let Err(e) = ret {
        log::error!("[trace_id {trace_id}] promql->wal->search: datafusion collect error: {e}");
        Err(e)
    } else {
        log::info!("[trace_id {trace_id}] promql->wal->search: datafusion collect done");
        ret.map(|data| (data, visit.scan_stats, visit.partial_err))
    }?;

    if batches.is_empty() {
        return Ok((
            ScanStats::new(),
            vec![],
            Arc::new(Schema::empty()),
            partial_err,
        ));
    }

    // remove the metadata
    let schema = Arc::new(
        batches[0]
            .schema()
            .as_ref()
            .clone()
            .with_metadata(std::collections::HashMap::new()),
    );
    let mut new_batches = Vec::with_capacity(batches.len());
    for batch in batches {
        new_batches.push(RecordBatch::try_new(
            schema.clone(),
            batch.columns().to_vec(),
        )?);
    }
    Ok((stats, new_batches, schema, partial_err))
}

#[cfg(test)]
mod tests {
    use arrow::array::Int64Array;
    use datafusion::{
        arrow::datatypes::{DataType, Field},
        common::tree_node::TreeNode,
    };
    use search::datafusion::{
        datasource::memtable::NewMemTable, physical_plan::empty_exec::NewEmptyExecVisitor,
        sort_order::FileSortOrder,
    };

    use super::*;

    #[tokio::test]
    async fn wal_scan_includes_the_last_evaluation_tick() -> Result<()> {
        let ctx = SessionContext::new();
        let schema = Arc::new(Schema::new(vec![Field::new(
            TIMESTAMP_COL_NAME,
            DataType::Int64,
            false,
        )]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int64Array::from(vec![9, 10, 19, 20, 21]))],
        )?;
        let table = NewMemTable::try_new(
            schema,
            vec![vec![batch]],
            Default::default(),
            FileSortOrder::None,
            None,
            (10, wal_scan_end(20)?),
        )?;
        ctx.register_table("metric", Arc::new(table))?;
        let batches = ctx
            .table("metric")
            .await?
            .filter(col(TIMESTAMP_COL_NAME).lt_eq(lit(20_i64)))?
            .collect()
            .await?;
        let times = arrow::compute::concat_batches(&batches[0].schema(), &batches)?;
        let times = times
            .column(0)
            .as_any()
            .downcast_ref::<Int64Array>()
            .unwrap();
        assert_eq!(times.values().as_ref(), &[10, 19, 20]);
        Ok(())
    }

    #[test]
    fn wal_scan_end_checks_for_overflow() {
        assert_eq!(wal_scan_end(i64::MAX - 1).unwrap(), i64::MAX);
        assert!(wal_scan_end(i64::MAX).is_err());
    }

    #[tokio::test]
    async fn test_remote_metric_table_preserves_stream_name_in_physical_plan() -> Result<()> {
        for stream_name in [
            "node_cpu_seconds_total",
            "node_memory_MemTotal_bytes",
            "namespace:MixedMetric",
        ] {
            let ctx = SessionContext::new();
            let schema = Arc::new(Schema::new(vec![Field::new(
                "value",
                DataType::Float64,
                false,
            )]));
            let table_ref = register_remote_metric_table(&ctx, stream_name, schema)?;
            let df = ctx.table(table_ref).await?;
            let physical_plan = ctx.state().create_physical_plan(df.logical_plan()).await?;

            let mut visitor = NewEmptyExecVisitor::default();
            physical_plan.visit(&mut visitor)?;
            assert!(visitor.has_empty_exec());

            let plan_table_name = visitor.plan().name();
            let decoded_table_ref = TableReference::from(plan_table_name);
            assert_eq!(decoded_table_ref, TableReference::bare(stream_name));
        }
        Ok(())
    }
}
