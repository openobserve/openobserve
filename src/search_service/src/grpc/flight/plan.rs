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

use ::datafusion::{
    common::tree_node::{Transformed, TransformedResult, TreeNode},
    datasource::TableProvider,
    physical_plan::ExecutionPlan,
    prelude::SessionContext,
};
use arrow_schema::{DataType, Field, FieldRef, Schema, SchemaRef};
use config::{
    ALL_VALUES_COL_NAME,
    cluster::LOCAL_NODE,
    datafusion::request::FlightSearchRequest,
    get_config,
    meta::{search::ScanStats, sql::TableReferenceExt, stream::StreamType},
};
use datafusion::{
    common::TableReference,
    physical_optimizer::{
        PhysicalOptimizerRule, filter_pushdown::FilterPushdown, limit_pushdown::LimitPushdown,
        projection_pushdown::ProjectionPushdown,
    },
};
use datafusion_proto::bytes::physical_plan_from_bytes_with_extension_codec;
use infra::errors::{Error, ErrorCodes};

use super::{
    redaction::ScanRedaction,
    scan::{PrecomputedAggregates, collect_stats},
};
use crate::{
    datafusion::{
        datasource::{enrich_table::EnrichTable, uniontable::NewUnionTable},
        distributed::codec::get_physical_extension_codec,
        exec::{DataFusionContextBuilder, register_udf},
        physical_optimizer::{
            index_optimizer::index_aggregate_rewrite::aggregate_optimize_rewrite,
            sdr_redact::{LiftRedaction, scan_filters, wrap_with_redaction},
        },
        physical_plan::empty_exec::{NewEmptyExec, NewEmptyExecVisitor, ReplaceTableScanExec},
        sort_order::FileSortOrder,
    },
    grpc::QueryParams,
    inspector::{SearchInspectorFieldsBuilder, search_inspector_fields},
};

/// The stream the leader plan reads, taken from its empty exec before any rewrite.
pub(super) struct StreamSource {
    pub(super) stream: TableReference,
    pub(super) stream_type: StreamType,
    pub(super) schema: SchemaRef,
    pub(super) sort_order: FileSortOrder,
}

pub(super) async fn decode_plan(
    trace_id: &str,
    req: &FlightSearchRequest,
) -> Result<(SessionContext, Arc<dyn ExecutionPlan>, StreamSource), Error> {
    let cfg = get_config();
    let org_id = req.query_identifier.org_id.as_str();
    let stream_type = StreamType::from(req.query_identifier.stream_type.as_str());

    // create datafusion context, just used for decode plan, the params can use default
    let mut ctx = DataFusionContextBuilder::new()
        .trace_id(trace_id)
        .work_group(req.super_cluster_info.work_group.clone())
        .build(cfg.limit.cpu_num)
        .await?;

    // register udf
    register_udf(&ctx, org_id)?;
    datafusion_functions_json::register_all(&mut ctx)?;

    // Decode physical plan from bytes
    let proto = get_physical_extension_codec();
    let mut physical_plan = physical_plan_from_bytes_with_extension_codec(
        &req.search_info.plan,
        &ctx.task_ctx(),
        &proto,
    )?;

    // replace empty table to real table
    let visitor = find_empty_exec(&physical_plan)?;
    let empty_exec = visitor.plan();

    // here need reset the option because when init ctx we don't know this information
    if empty_exec.sort_order().is_sorted() {
        ctx.state_ref().write().config_mut().options_mut().set(
            "datafusion.execution.split_file_groups_by_statistics",
            "true",
        )?;
    }

    // get stream name
    let stream = TableReference::from(empty_exec.name());
    let stream_name = stream.stream_name().to_string();
    let stream_type = stream.get_stream_type(stream_type);

    // check if we are allowed to search
    if infra::cache::deleting_streams::contains(org_id, stream_type, &stream_name, None) {
        return Err(Error::ErrorCode(ErrorCodes::SearchStreamNotFound(format!(
            "stream [{stream_name}] is being deleted"
        ))));
    }

    log::info!(
        "[trace_id {trace_id}] flight->search: part_id: {}, stream: {org_id}/{stream_type}/{stream_name}",
        req.query_identifier.partition
    );

    let mut full_schema = empty_exec.full_schema();
    if let Some(field) = all_values_field(org_id, stream_type, &stream_name, &full_schema).await {
        full_schema = Arc::new(Schema::new_with_metadata(
            [full_schema.fields().to_vec(), vec![field]].concat(),
            full_schema.metadata().clone(),
        ));
        physical_plan = replace_full_schema(physical_plan, &full_schema)?;
    }

    let source = StreamSource {
        stream,
        stream_type,
        schema: full_schema,
        sort_order: empty_exec.sort_order(),
    };
    Ok((ctx, physical_plan, source))
}

pub(super) async fn replace_table_scan(
    query: &QueryParams,
    req: &FlightSearchRequest,
    ctx: &SessionContext,
    physical_plan: Arc<dyn ExecutionPlan>,
    mut tables: Vec<Arc<dyn TableProvider>>,
    redaction: &ScanRedaction,
) -> Result<Arc<dyn ExecutionPlan>, Error> {
    let trace_id = query.trace_id.as_str();

    // due to we rewrite empty exec in rewrite match_all
    let visitor = find_empty_exec(&physical_plan)?;
    let empty_exec = visitor.plan();

    // if the stream type is enrichment tables and the enrich mode is true, we need to load
    // enrichment data from db to datafusion tables
    if query.stream_type == StreamType::EnrichmentTables && req.query_identifier.enrich_mode {
        // get the enrichment table from db
        let enrichment_table = EnrichTable::new(
            &query.org_id,
            &query.stream,
            empty_exec.full_schema().clone(),
            query.time_range,
        );
        // add the enrichment table to the tables
        tables.push(Arc::new(enrichment_table) as _);
    }

    // Scan projections refer to the full schema, not the placeholder's projected output.
    let start = std::time::Instant::now();
    let union_table = NewUnionTable::new(empty_exec.full_schema(), tables);
    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] flight->search: created union table"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:do_get::search union table creation".to_string())
                .search_role("follower".to_string())
                .duration(start.elapsed().as_millis() as usize)
                .build()
        )
    );

    let scan_start = std::time::Instant::now();
    let filters = scan_filters(empty_exec.filters(), &redaction.redacted_columns());
    let union_exec = union_table
        .scan(
            &ctx.state(),
            empty_exec.projection(),
            &filters,
            empty_exec.limit(),
        )
        .await?;
    // Every operator above, query functions on the leader included, sees only redacted values.
    let union_exec = if redaction.is_protected() {
        let options = Arc::new(ctx.state().config_options().as_ref().clone());
        wrap_with_redaction(union_exec, redaction.udfs(), options)?
    } else {
        union_exec
    };
    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] flight->search: union table scan"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:do_get::search union table scan".to_string())
                .search_role("follower".to_string())
                .duration(scan_start.elapsed().as_millis() as usize)
                .build()
        )
    );

    let rewrite_start = std::time::Instant::now();
    let mut rewriter = ReplaceTableScanExec::new(union_exec);
    let physical_plan = physical_plan.rewrite(&mut rewriter)?.data;
    log::info!(
        "{}",
        search_inspector_fields(
            format!("[trace_id {trace_id}] flight->search: physical plan rewrite"),
            SearchInspectorFieldsBuilder::new()
                .trace_id(trace_id.to_string())
                .node_name(LOCAL_NODE.name.clone())
                .component("flight:do_get::search physical plan rewrite".to_string())
                .search_role("follower".to_string())
                .duration(rewrite_start.elapsed().as_millis() as usize)
                .build()
        )
    );

    Ok(physical_plan)
}

pub(super) fn apply_pushdown_rules(
    trace_id: &str,
    ctx: &SessionContext,
    mut physical_plan: Arc<dyn ExecutionPlan>,
    redaction: &ScanRedaction,
    aggregates: PrecomputedAggregates,
    scan_stats: &mut ScanStats,
) -> Result<Arc<dyn ExecutionPlan>, Error> {
    let PrecomputedAggregates {
        metadata_count_files: metadata_count_file_list,
        index_aggregate,
    } = aggregates;
    let cfg = get_config();

    // Before the other pushdown rules: ProjectionPushdown folds the projection into the scan.
    if redaction.is_protected() {
        physical_plan = LiftRedaction.optimize(physical_plan, ctx.state().config_options())?;
    }

    let pushdown_filter = FilterPushdown::new();
    physical_plan = pushdown_filter
        .optimize(physical_plan, ctx.state().config_options())
        .map_err(|e| {
            log::error!("[trace_id {trace_id}] flight->search: pushdown filter error: {e}");
            e
        })?;
    let limit_pushdown = LimitPushdown::new();
    physical_plan = limit_pushdown
        .optimize(physical_plan, ctx.state().config_options())
        .map_err(|e| {
            log::error!("[trace_id {trace_id}] flight->search: limit pushdown error: {e}");
            e
        })?;
    let projection_pushdown = ProjectionPushdown::new();
    physical_plan = projection_pushdown
        .optimize(physical_plan, ctx.state().config_options())
        .map_err(|e| {
            log::error!("[trace_id {trace_id}] flight->search: projection pushdown error: {e}");
            e
        })?;

    if cfg.search.feature_dynamic_pushdown_filter_enabled {
        let pushdown_filter = FilterPushdown::new_post_optimization();
        physical_plan = pushdown_filter.optimize(physical_plan, ctx.state().config_options()).map_err(|e| {
            log::error!("[trace_id {trace_id}] flight->search: pushdown filter post optimization error: {e}");
            e
        })?;
    }

    if !metadata_count_file_list.is_empty() || index_aggregate.is_some() {
        let index_optimize_start = std::time::Instant::now();
        scan_stats.add(&collect_stats(&metadata_count_file_list));
        if let Some(aggregate) = &index_aggregate {
            scan_stats.add(&collect_stats(&aggregate.files));
        }
        physical_plan =
            aggregate_optimize_rewrite(metadata_count_file_list, index_aggregate, physical_plan)?;
        log::info!(
            "{}",
            search_inspector_fields(
                format!("[trace_id {trace_id}] flight->search: index optimize rewrite"),
                SearchInspectorFieldsBuilder::new()
                    .trace_id(trace_id.to_string())
                    .node_name(LOCAL_NODE.name.clone())
                    .component("flight:do_get::search index optimize rewrite".to_string())
                    .search_role("follower".to_string())
                    .duration(index_optimize_start.elapsed().as_millis() as usize)
                    .build()
            )
        );
    }

    Ok(physical_plan)
}

fn find_empty_exec(plan: &Arc<dyn ExecutionPlan>) -> Result<NewEmptyExecVisitor, Error> {
    let mut visitor = NewEmptyExecVisitor::default();
    if plan.visit(&mut visitor).is_err() || !visitor.has_empty_exec() {
        return Err(Error::Message(
            "flight->search: physical plan visit error: there is no EmptyTable".to_string(),
        ));
    }
    Ok(visitor)
}

/// The leader never plans `_all_values`; followers append it so match_all can read it, and an
/// unprojected scan stays pinned to the leader's columns.
async fn all_values_field(
    org_id: &str,
    stream_type: StreamType,
    stream_name: &str,
    full_schema: &SchemaRef,
) -> Option<FieldRef> {
    if full_schema.index_of(ALL_VALUES_COL_NAME).is_ok() {
        return None;
    }

    let latest = infra::schema::get(org_id, stream_name, stream_type)
        .await
        .ok()?;
    let field = latest.field_with_name(ALL_VALUES_COL_NAME).ok()?;
    let data_type = if get_config().common.utf8_view_enabled {
        DataType::Utf8View
    } else {
        field.data_type().clone()
    };
    Some(Arc::new(Field::new(
        ALL_VALUES_COL_NAME,
        data_type,
        field.is_nullable(),
    )))
}

fn replace_full_schema(
    plan: Arc<dyn ExecutionPlan>,
    full_schema: &SchemaRef,
) -> Result<Arc<dyn ExecutionPlan>, Error> {
    let plan = plan
        .transform_up(|node| match node.downcast_ref::<NewEmptyExec>() {
            Some(exec) => {
                let exec = exec.with_full_schema(Arc::clone(full_schema));
                Ok(Transformed::yes(Arc::new(exec) as Arc<dyn ExecutionPlan>))
            }
            None => Ok(Transformed::no(node)),
        })
        .data()?;
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::{
        array::{ArrayRef, Int64Array, RecordBatch, StringArray},
        compute::cast,
    };
    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{
        catalog::MemTable,
        datasource::empty::EmptyTable,
        physical_plan::{collect, displayable},
    };
    use proto::cluster_rpc::IndexInfo;

    use super::*;
    use crate::{
        datafusion::{
            datasource::empty_table::NewEmptyTable, physical_plan::empty_exec::NewEmptyExec,
            udf::fulltext::match_all::MATCH_ALL_UDF,
        },
        grpc::flight::{index::apply_index_rules, scan::StreamSearchSettings},
    };

    #[tokio::test]
    async fn test_union_table_scan_uses_full_schema() -> datafusion::common::Result<()> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("log", DataType::Utf8View, true),
            Field::new("latency_ms", DataType::Float64, true),
        ]));
        let ctx = SessionContext::new();
        let placeholder = NewEmptyTable::new("logs", schema.clone());
        for projection in [None, Some(vec![2]), Some(vec![2, 0]), Some(vec![])] {
            let plan = placeholder
                .scan(&ctx.state(), projection.as_deref(), &[], None)
                .await?;
            let empty_exec = plan.downcast_ref::<NewEmptyExec>().unwrap();
            for table_count in [0, 1, 2] {
                let tables = (0..table_count)
                    .map(|_| Arc::new(EmptyTable::new(schema.clone())) as Arc<dyn TableProvider>)
                    .collect();
                let union_table = NewUnionTable::new(empty_exec.full_schema(), tables);
                let scan = union_table
                    .scan(
                        &ctx.state(),
                        empty_exec.projection(),
                        empty_exec.filters(),
                        empty_exec.limit(),
                    )
                    .await?;
                assert_eq!(scan.schema(), empty_exec.schema());
                let batches = collect(scan, ctx.task_ctx()).await?;
                assert!(batches.iter().all(|batch| batch.num_rows() == 0));
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn match_all_uses_all_values_only_for_covered_scans() -> datafusion::common::Result<()> {
        use crate::sql::schema::{generate_schema_fields, without_all_values};

        let stored = config::meta::stream::StreamSettings {
            index_all_values: true,
            full_text_search_keys: vec!["message".into()],
            index_fields_updated_at: [(ALL_VALUES_COL_NAME.to_string(), 100)]
                .into_iter()
                .collect(),
            ..Default::default()
        };
        let original = Schema::new_with_metadata(
            vec![
                Field::new("_timestamp", DataType::Int64, false),
                Field::new("message", DataType::Utf8, true),
                Field::new(ALL_VALUES_COL_NAME, DataType::Utf8, true),
            ],
            [(
                "settings".to_string(),
                config::utils::json::to_string(&stored).unwrap(),
            )],
        );
        let schema = infra::schema::SchemaCache::new(without_all_values(original));
        let leader = Arc::new(Schema::new(generate_schema_fields(
            Default::default(),
            &schema,
            true,
        )));
        assert!(leader.index_of("message").is_ok());
        let mut fields = leader.fields().to_vec();
        fields.push(Arc::new(Field::new(
            ALL_VALUES_COL_NAME,
            DataType::Utf8,
            true,
        )));
        let full = Arc::new(Schema::new(fields));
        let ctx = SessionContext::new();
        ctx.register_udf(MATCH_ALL_UDF.clone());
        ctx.register_table("logs", Arc::new(NewEmptyTable::new("logs", leader)))?;
        let plan = ctx
            .sql("SELECT count(*) FROM logs WHERE match_all('timeout')")
            .await?
            .create_physical_plan()
            .await?;
        let plan = replace_full_schema(plan, &full).unwrap();
        let mut settings = StreamSearchSettings {
            settings: Some(stored),
            fts_fields: vec!["message".into(), ALL_VALUES_COL_NAME.into()],
            ..Default::default()
        };
        let apply = |settings: &StreamSearchSettings, range, use_index| {
            apply_index_rules(
                plan.clone(),
                &ctx,
                &full,
                StreamType::Logs,
                range,
                settings,
                &IndexInfo {
                    use_index,
                    ..Default::default()
                },
            )
            .unwrap()
        };
        for (range, covered) in [((0, 99), false), ((99, 101), false), ((100, 101), true)] {
            let (rewritten, _) = apply(&settings, range, false);
            let scan = find_empty_exec(&rewritten).unwrap().plan().schema();
            assert!(scan.index_of(ALL_VALUES_COL_NAME).is_ok());
            assert_eq!(scan.index_of("message").is_ok(), !covered);
            let (indexed, index) = apply(&settings, range, true);
            let scan = find_empty_exec(&indexed).unwrap().plan().schema();
            assert_eq!(scan.index_of("message").is_ok(), !covered);
            assert_eq!(
                index.condition.as_ref().and_then(|c| c.fts_indexed_since),
                covered.then_some(100)
            );
            assert_eq!(
                index.condition.map(|c| c.fts_fields),
                covered.then(|| vec![ALL_VALUES_COL_NAME.to_string()])
            );
        }
        settings.fts_index_disabled = true;
        let (redacted, index) = apply(&settings, (100, 101), true);
        assert!(index.condition.is_none());
        assert!(
            find_empty_exec(&redacted)
                .unwrap()
                .plan()
                .schema()
                .index_of("message")
                .is_ok()
        );

        settings.fts_index_disabled = false;
        settings
            .settings
            .as_mut()
            .unwrap()
            .index_fields_updated_at
            .clear();
        let (_, legacy) = apply(&settings, (99, 101), true);
        assert_eq!(legacy.condition.unwrap().fts_fields, settings.fts_fields);
        settings.fts_fields = vec!["message".into()];
        settings.settings = Some(config::meta::stream::StreamSettings {
            index_fields_updated_at: [(config::INDEX_FIELD_NAME_FOR_ALL.to_string(), 200)]
                .into_iter()
                .collect(),
            ..Default::default()
        });
        assert!(apply(&settings, (199, 201), true).1.condition.is_none());
        let (_, index) = apply(&settings, (200, 201), true);
        assert_eq!(index.condition.unwrap().fts_fields, ["message"]);
        Ok(())
    }

    #[tokio::test]
    async fn test_all_values_is_read_only_by_the_match_all_filter() -> datafusion::common::Result<()>
    {
        let text = if get_config().common.utf8_view_enabled {
            DataType::Utf8View
        } else {
            DataType::Utf8
        };
        let leader = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("message", text.clone(), true),
        ]));
        let mut fields = leader.fields().to_vec();
        fields.push(Arc::new(Field::new(
            ALL_VALUES_COL_NAME,
            text.clone(),
            true,
        )));
        let full: SchemaRef = Arc::new(Schema::new(fields));
        let strings = |values: Vec<&str>| -> datafusion::common::Result<ArrayRef> {
            Ok(cast(&StringArray::from(values), &text)?)
        };
        let batch = RecordBatch::try_new(
            full.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                strings(vec!["ok", "ok"])?,
                strings(vec!["ok timeout", "ok"])?,
            ],
        )?;
        let ctx = SessionContext::new();
        ctx.register_udf(MATCH_ALL_UDF.clone());
        let placeholder = NewEmptyTable::new("logs", leader.clone());
        ctx.register_table("logs", Arc::new(placeholder))?;
        let settings = StreamSearchSettings {
            fts_fields: vec!["message".to_string(), ALL_VALUES_COL_NAME.to_string()],
            ..Default::default()
        };

        // Without tantivy the filter becomes a LIKE; with it, the scan filters each file.
        for use_index in [false, true] {
            let plan = ctx
                .sql("SELECT * FROM logs WHERE match_all('timeout')")
                .await?
                .create_physical_plan()
                .await?;
            let plan = replace_full_schema(plan, &full).unwrap();
            let index_info = IndexInfo {
                use_index,
                ..Default::default()
            };
            let (plan, index) = apply_index_rules(
                plan,
                &ctx,
                &full,
                StreamType::Logs,
                (0, i64::MAX),
                &settings,
                &index_info,
            )
            .unwrap();
            let text = displayable(plan.as_ref()).indent(false).to_string();
            assert_eq!(text.contains("_all_values@"), !use_index, "{text}");
            assert_eq!(index.condition.is_some(), use_index);

            let table = MemTable::try_new(full.clone(), vec![vec![batch.clone()]])?;
            let visitor = find_empty_exec(&plan).unwrap();
            let empty_exec = visitor.plan();
            let scan = NewUnionTable::new(empty_exec.full_schema(), vec![Arc::new(table)])
                .scan(
                    &ctx.state(),
                    empty_exec.projection(),
                    empty_exec.filters(),
                    empty_exec.limit(),
                )
                .await?;
            let plan = plan.rewrite(&mut ReplaceTableScanExec::new(scan))?.data;
            assert_eq!(
                plan.schema().fields(),
                leader.fields(),
                "use_index={use_index}"
            );
            let batches = collect(plan, ctx.task_ctx()).await?;
            for batch in &batches {
                assert_eq!(batch.schema().fields(), leader.fields());
            }
            if !use_index {
                assert_eq!(batches.iter().map(RecordBatch::num_rows).sum::<usize>(), 1);
            }
        }
        Ok(())
    }
}
