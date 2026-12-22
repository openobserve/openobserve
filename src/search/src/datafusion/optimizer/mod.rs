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

pub mod add_sort_and_limit;
pub mod analyzer;
#[cfg(feature = "enterprise")]
pub mod cipher;
pub mod like_to_str_match;
pub mod limit_join_right_side;
pub mod rewrite_histogram;
pub mod shared_subplan;
pub mod utils;

use std::{collections::HashMap, sync::Arc};

use datafusion::{
    common::{Result, TableReference},
    execution::context::SQLOptions,
    optimizer::{
        AnalyzerRule, OptimizerRule,
        common_subexpr_eliminate::CommonSubexprEliminate,
        decorrelate_lateral_join::DecorrelateLateralJoin,
        decorrelate_predicate_subquery::DecorrelatePredicateSubquery,
        eliminate_aggregate_distinct::EliminateAggregateDistinct,
        eliminate_cross_join::EliminateCrossJoin,
        eliminate_duplicated_expr::EliminateDuplicatedExpr,
        eliminate_filter::EliminateFilter,
        eliminate_group_by_constant::EliminateGroupByConstant,
        eliminate_join::EliminateJoin,
        eliminate_limit::EliminateLimit,
        eliminate_outer_join::EliminateOuterJoin,
        extract_equijoin_predicate::ExtractEquijoinPredicate,
        extract_leaf_expressions::{ExtractLeafExpressions, PushDownLeafProjections},
        filter_null_join_keys::FilterNullJoinKeys,
        optimize_projections::OptimizeProjections,
        optimize_unions::OptimizeUnions,
        propagate_empty_relation::PropagateEmptyRelation,
        push_down_filter::PushDownFilter,
        push_down_limit::PushDownLimit,
        replace_distinct_aggregate::ReplaceDistinctWithAggregate,
        rewrite_set_comparison::RewriteSetComparison,
        scalar_subquery_to_join::ScalarSubqueryToJoin,
        simplify_expressions::SimplifyExpressions,
        single_distinct_to_groupby::SingleDistinctToGroupBy,
        unions_to_filter::UnionsToFilter,
    },
    physical_optimizer::{
        PhysicalOptimizerRule, aggregate_statistics::AggregateStatistics,
        combine_partial_final_agg::CombinePartialFinalAggregate,
        eliminate_constant_join::EliminateConstantJoin, ensure_coop::EnsureCooperative,
        ensure_requirements::EnsureRequirements, filter_pushdown::FilterPushdown,
        hash_join_buffering::HashJoinBuffering, join_selection::JoinSelection,
        limit_pushdown::LimitPushdown, limit_pushdown_past_window::LimitPushPastWindows,
        limited_distinct_aggregation::LimitedDistinctAggregation,
        output_requirements::OutputRequirements, projection_pushdown::ProjectionPushdown,
        pushdown_sort::PushdownSort, topk_aggregation::TopKAggregation,
        topk_repartition::TopKRepartition, update_aggr_exprs::OptimizeAggregateOrder,
        window_topn::WindowTopN,
    },
    physical_plan::{
        ExecutionPlan, coalesce_partitions::CoalescePartitionsExec, limit::GlobalLimitExec,
    },
    prelude::SessionContext,
};
use hashbrown::HashSet;
use infra::schema::get_stream_setting_index_fields;

#[cfg(feature = "enterprise")]
use crate::datafusion::optimizer::cipher::{RewriteCipherCall, RewriteCipherKey};
use crate::{
    datafusion::{
        optimizer::{
            add_sort_and_limit::AddSortAndLimitRule,
            analyzer::shared_subplan::MarkSharedSubplanRule,
            like_to_str_match::RewriteLikeToStrMatch, limit_join_right_side::LimitJoinRightSide,
            rewrite_histogram::RewriteHistogram, shared_subplan::StripDivergedSharedSubplanRule,
        },
        physical_optimizer::{
            aggregate_topk::AggregateTopkRule,
            context::{PhysicalOptimizerContext, generate_streaming_agg_rules},
            distribute_analyze::optimize_distribute_analyze,
            index_optimizer::LeaderIndexOptimizerRule,
            join_reorder::JoinReorderRule,
            leader_scan_check::LeaderScanCheckRule,
            remote_scan::generate_remote_scan_rules,
            shared_subplan::SharedSubplanRule,
        },
        request::PartitionRequest,
    },
    sql::Sql,
};

pub fn generate_analyzer_rules() -> Vec<Arc<dyn AnalyzerRule + Send + Sync>> {
    let mut rules: Vec<Arc<dyn AnalyzerRule + Send + Sync>> = Vec::new();
    if config::get_config().search.feature_shared_cte_enabled {
        rules.push(Arc::new(MarkSharedSubplanRule::new()));
    }
    rules
}

pub fn generate_optimizer_rules(
    req: &PartitionRequest,
    sql: &Sql,
) -> Vec<Arc<dyn OptimizerRule + Send + Sync>> {
    let cfg = config::get_config();
    let limit = if req.limit > config::QUERY_WITH_NO_LIMIT {
        if req.limit > 0 {
            Some(req.limit as usize)
        } else {
            // Additional 5 rows to check if there is data more than the specified default limit
            Some(cfg.limit.query_default_limit as usize + 5)
        }
    } else {
        None
    };
    // `create_physical_plan` skips the offset at the root, so the plan returns those rows too.
    let limit = limit.map(|limit| limit + req.offset as usize);
    let (start_time, end_time) = sql.time_range;

    let mut rules: Vec<Arc<dyn OptimizerRule + Send + Sync>> = Vec::with_capacity(64);

    rules.push(Arc::new(RewriteSetComparison::new()));
    rules.push(Arc::new(OptimizeUnions::new()));
    rules.push(Arc::new(UnionsToFilter::new()));
    rules.push(Arc::new(SimplifyExpressions::new()));
    rules.push(Arc::new(ReplaceDistinctWithAggregate::new()));
    rules.push(Arc::new(EliminateJoin::new()));
    rules.push(Arc::new(DecorrelatePredicateSubquery::new()));
    rules.push(Arc::new(ScalarSubqueryToJoin::new()));
    rules.push(Arc::new(DecorrelateLateralJoin::new()));
    rules.push(Arc::new(ExtractEquijoinPredicate::new()));
    // simplify expressions does not simplify expressions in subqueries, so we
    // run it again after running the optimizations that potentially converted
    // subqueries to joins
    rules.push(Arc::new(SimplifyExpressions::new()));
    rules.push(Arc::new(EliminateDuplicatedExpr::new()));
    rules.push(Arc::new(EliminateFilter::new()));
    rules.push(Arc::new(EliminateCrossJoin::new()));
    rules.push(Arc::new(CommonSubexprEliminate::new()));
    rules.push(Arc::new(EliminateLimit::new()));
    rules.push(Arc::new(PropagateEmptyRelation::new()));
    // Must be after PropagateEmptyRelation
    rules.push(Arc::new(OptimizeUnions::new()));
    rules.push(Arc::new(FilterNullJoinKeys::default()));
    rules.push(Arc::new(EliminateOuterJoin::new()));

    // *********** custom rules ***********
    rules.push(Arc::new(RewriteHistogram::new(
        start_time,
        end_time,
        sql.histogram_interval.unwrap_or_default(),
        sql.timezone.clone(),
    )));
    if let Some(limit) = limit {
        rules.push(Arc::new(AddSortAndLimitRule::new(
            limit,
            0,
            sql.stream_type,
        )));
    };
    #[cfg(feature = "enterprise")]
    rules.push(Arc::new(RewriteCipherCall::new()));
    #[cfg(feature = "enterprise")]
    rules.push(Arc::new(RewriteCipherKey::new(&sql.org_id)));
    // ************************************

    // Filters can't be pushed down past Limits, we should do PushDownFilter after
    // PushDownLimit
    rules.push(Arc::new(PushDownLimit::new()));
    rules.push(Arc::new(PushDownFilter::new()));
    // Must be before SingleDistinctToGroupBy, or min(DISTINCT x) still gets an inner dedup group by
    rules.push(Arc::new(EliminateAggregateDistinct::new()));
    rules.push(Arc::new(SingleDistinctToGroupBy::new()));
    // The previous optimizations added expressions and projections,
    // that might benefit from the following rules
    rules.push(Arc::new(SimplifyExpressions::new()));
    rules.push(Arc::new(CommonSubexprEliminate::new()));
    rules.push(Arc::new(EliminateGroupByConstant::new()));
    rules.push(Arc::new(ExtractLeafExpressions::new()));
    rules.push(Arc::new(PushDownLeafProjections::new()));
    rules.push(Arc::new(OptimizeProjections::new()));

    // *********** custom rules ***********
    // should after PushDownFilter, which moves a filter below aliases so its columns name the table
    if req.use_index
        && cfg.search.inverted_index_enabled
        && cfg.search.inverted_index_like_optimizer_enabled
    {
        let index_fields = stream_index_fields(sql);
        rules.push(Arc::new(RewriteLikeToStrMatch::new(index_fields)));
    }

    // should after ExtractEquijoinPredicate and PushDownFilter, because LimitJoinRightSide will
    // require the join's on columns, and if filter have join keys, it should be pushed down
    if cfg.search.feature_join_match_one_enabled {
        let max_rows = cfg.search.feature_join_right_side_max_rows;
        if max_rows > 0 {
            rules.push(Arc::new(LimitJoinRightSide::new(max_rows, sql.stream_type)));
        }
    }

    // Must be last so it sees the copies after every pushdown of this pass.
    if cfg.search.feature_shared_cte_enabled {
        rules.push(Arc::new(StripDivergedSharedSubplanRule::new()));
    }
    // ************************************

    rules
}

pub fn generate_physical_optimizer_rules(
    req: &PartitionRequest,
    sql: &Sql,
    contexts: Vec<PhysicalOptimizerContext>,
) -> Vec<Arc<dyn PhysicalOptimizerRule + Send + Sync>> {
    let mut rules: Vec<Arc<dyn PhysicalOptimizerRule + Send + Sync>> = Vec::with_capacity(32);

    // DataFusion 56 defaults in PhysicalOptimizer::new() order; a test guards drift on upgrade.
    rules.push(Arc::new(OutputRequirements::new_add_mode()));
    rules.push(Arc::new(AggregateStatistics::new()));
    rules.push(Arc::new(EliminateConstantJoin::new()));
    // Must be before EnsureRequirements: the chosen join mode decides the required distribution
    rules.push(Arc::new(JoinSelection::new()));
    rules.push(Arc::new(LimitedDistinctAggregation::new()));
    rules.push(Arc::new(FilterPushdown::new()));
    rules.push(Arc::new(WindowTopN::new()));
    rules.push(Arc::new(EnsureRequirements::new()));
    rules.push(Arc::new(CombinePartialFinalAggregate::new()));
    rules.push(Arc::new(OptimizeAggregateOrder::new()));
    rules.push(Arc::new(ProjectionPushdown::new()));
    rules.push(Arc::new(OutputRequirements::new_remove_mode()));
    rules.push(Arc::new(TopKAggregation::new()));
    rules.push(Arc::new(LimitPushPastWindows::new()));
    rules.push(Arc::new(HashJoinBuffering::new()));
    rules.push(Arc::new(LimitPushdown::new()));
    // Must be after LimitPushdown, which creates the TopK it pushes below the repartition
    rules.push(Arc::new(TopKRepartition::new()));
    rules.push(Arc::new(ProjectionPushdown::new()));
    rules.push(Arc::new(PushdownSort::new()));
    rules.push(Arc::new(EnsureCooperative::new()));
    // Must be near the end: later plan changes break the dynamic filters' source references
    rules.push(Arc::new(FilterPushdown::new_post_optimization()));

    // *********** custom rules ***********
    rules.push(Arc::new(JoinReorderRule::new()));

    let mut has_remote_scan = false;
    for context in contexts.into_iter() {
        match context {
            PhysicalOptimizerContext::RemoteScan(context) => {
                has_remote_scan = true;
                rules.push(generate_remote_scan_rules(req, sql, context));
            }
            PhysicalOptimizerContext::AggregateTopk => {
                // Only the SQL's own LIMIT asks for the top rows; a page size does not.
                let limit = sql.limit_clause.unwrap_or(0);
                rules.push(Arc::new(AggregateTopkRule::new(limit)));
            }
            PhysicalOptimizerContext::StreamingAggregation(context) => {
                if let Some(context) = context {
                    rules.push(generate_streaming_agg_rules(context));
                }
            }
        }
    }

    // should after remote scan
    if req.use_index {
        let index_fields = stream_index_fields(sql);
        rules.push(Arc::new(LeaderIndexOptimizerRule::new(index_fields)));
    }

    rules.push(Arc::new(LimitPushdown::new()));

    // Must be the last rewrite: the shared markers are merged only after every copy is rewritten.
    if config::get_config().search.feature_shared_cte_enabled {
        rules.push(Arc::new(SharedSubplanRule::new()));
    }

    // Must be last: it checks the plan every rewrite above produced.
    if has_remote_scan {
        rules.push(Arc::new(LeaderScanCheckRule::new(req.trace_id.clone())));
    }
    // ************************************

    rules
}

/// Plans `sql` for a leader, skipping the first `offset` rows. Only `AnalyzeExec` is rewritten
/// here; any other rewrite belongs in an optimizer rule.
pub async fn create_physical_plan(
    ctx: &SessionContext,
    sql: &str,
    offset: i64,
    analyze_profile: bool,
) -> Result<Arc<dyn ExecutionPlan>> {
    let plan = ctx.state().create_logical_plan(sql).await?;
    // Defense in depth: reject DDL/DML/COPY plans so search SQL cannot write files on the node.
    SQLOptions::new()
        .with_allow_ddl(false)
        .with_allow_dml(false)
        .with_allow_statements(false)
        .verify_plan(&plan)?;
    let physical_plan = ctx.state().create_physical_plan(&plan).await?;
    let physical_plan = optimize_distribute_analyze(physical_plan, analyze_profile)?;
    if offset <= 0 {
        return Ok(physical_plan);
    }

    // At the root, so a subquery's own LIMIT cannot hide it as it would from an optimizer rule.
    let merged = Arc::new(CoalescePartitionsExec::new(physical_plan));
    Ok(Arc::new(GlobalLimitExec::new(
        merged,
        offset as usize,
        None,
    )))
}

fn stream_index_fields(sql: &Sql) -> HashMap<TableReference, HashSet<String>> {
    let mut index_fields = HashMap::new();
    for (stream_name, schema) in sql.schemas.iter() {
        let stream_settings = infra::schema::unwrap_stream_settings(schema.schema());
        let idx_fields = get_stream_setting_index_fields(&stream_settings, sql.stream_type)
            .into_iter()
            .filter(|index_field| schema.contains_field(index_field))
            .collect::<HashSet<_>>();
        index_fields.insert(stream_name.clone(), idx_fields);
    }
    index_fields
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{ArrayRef, Int64Array, RecordBatch, StringArray, StringViewArray, StructArray},
        util::pretty::pretty_format_batches,
    };
    use arrow_schema::{DataType, Field, Fields, Schema};
    use config::meta::stream::StreamType;
    use datafusion::{
        common::tree_node::{TreeNode, TreeNodeRecursion},
        datasource::MemTable,
        execution::{SessionStateBuilder, runtime_env::RuntimeEnvBuilder},
        optimizer::Optimizer,
        physical_optimizer::optimizer::PhysicalOptimizer,
        physical_plan::{collect, displayable},
        prelude::SessionConfig,
    };
    use datafusion_proto::bytes::physical_plan_from_bytes_with_extension_codec;

    use super::*;
    use crate::datafusion::{
        context::SearchContextBuilder,
        datasource::empty_table::NewEmptyTable,
        distributed::{
            codec::get_physical_extension_codec, remote_scan::remote_scan_exec::RemoteScanExec,
        },
        optimizer::rewrite_histogram::RewriteHistogram,
        physical_optimizer::{
            context::RemoteScanContext, remote_scan::RemoteScanRule,
            stream_aggregate::cache_point::tests::plan_cache_point,
        },
        physical_plan::streaming_aggs_exec::{
            exec::StreamingAggsExec,
            state::{SliceSource, StreamingAggsSlice, StreamingAggsState, WindowFile},
        },
        udf::time::histogram,
    };

    const MINUTE_MICROS: i64 = 60_000_000;

    // DataFusion 55.1 Optimizer::new() order, as last reviewed against generate_optimizer_rules.
    const DATAFUSION_LOGICAL_RULES: &[&str] = &[
        "rewrite_set_comparison",
        "optimize_unions",
        "unions_to_filter",
        "simplify_expressions",
        "replace_distinct_aggregate",
        "eliminate_join",
        "decorrelate_predicate_subquery",
        "scalar_subquery_to_join",
        "decorrelate_lateral_join",
        "extract_equijoin_predicate",
        "eliminate_duplicated_expr",
        "eliminate_filter",
        "eliminate_cross_join",
        "eliminate_limit",
        "propagate_empty_relation",
        "filter_null_join_keys",
        "eliminate_outer_join",
        "push_down_limit",
        "push_down_filter",
        "eliminate_aggregate_distinct",
        "single_distinct_aggregation_to_group_by",
        "eliminate_group_by_constant",
        "common_sub_expression_eliminate",
        "extract_leaf_expressions",
        "push_down_leaf_projections",
        "optimize_projections",
    ];

    // Upstream defaults generate_optimizer_rules does not install yet, in upstream order.
    const SKIPPED_DATAFUSION_LOGICAL_RULES: &[&str] = &[];

    fn test_sql() -> Sql {
        Sql {
            sql: "SELECT * FROM t".to_string(),
            is_complex: false,
            org_id: "default".to_string(),
            stream_type: StreamType::Logs,
            stream_names: vec![],
            equal_items: Default::default(),
            columns: Default::default(),
            aliases: vec![],
            schemas: Default::default(),
            limit_clause: None,
            time_range: (0, 0),
            order_by: vec![],
            histogram_interval: None,
            timezone: None,
            histogram_offset: Some(0),
            sorted_by_time: false,
            raw_streams: Default::default(),
        }
    }

    fn struct_fields() -> Fields {
        Fields::from(vec![
            Field::new("f", DataType::Int64, false),
            Field::new("g", DataType::Utf8, false),
        ])
    }

    fn t_schema() -> Arc<Schema> {
        Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("a", DataType::Int64, false),
            Field::new("s", DataType::Struct(struct_fields()), false),
        ]))
    }

    fn register_tables(ctx: &SessionContext) {
        let a = Int64Array::from(vec![1, 2, 3, 4, 5]);
        let ts = Int64Array::from_iter_values(a.values().iter().map(|a| a * MINUTE_MICROS));
        let s = StructArray::new(
            struct_fields(),
            vec![
                Arc::new(Int64Array::from_iter_values(
                    a.values().iter().map(|a| a * 10),
                )) as ArrayRef,
                Arc::new(StringArray::from_iter_values(
                    a.values().iter().map(|a| format!("x{a}")),
                )),
            ],
            None,
        );
        let t =
            RecordBatch::try_new(t_schema(), vec![Arc::new(ts), Arc::new(a), Arc::new(s)]).unwrap();
        let t2_schema = Arc::new(Schema::new(vec![Field::new("b", DataType::Int64, false)]));
        let t2 = RecordBatch::try_new(
            t2_schema.clone(),
            vec![Arc::new(Int64Array::from(vec![2, 3, 3, 9]))],
        )
        .unwrap();
        let t = MemTable::try_new(t_schema(), vec![vec![t]]).unwrap();
        let t2 = MemTable::try_new(t2_schema, vec![vec![t2]]).unwrap();
        ctx.register_table("t", Arc::new(t)).unwrap();
        ctx.register_table("t2", Arc::new(t2)).unwrap();
        ctx.register_udf(histogram::HISTOGRAM_UDF.clone());
    }

    fn histogram_rule(sql: &Sql) -> Arc<RewriteHistogram> {
        Arc::new(RewriteHistogram::new(
            sql.time_range.0,
            sql.time_range.1,
            sql.histogram_interval.unwrap_or_default(),
            sql.timezone.clone(),
        ))
    }

    async fn run(ctx: &SessionContext, query: &str) -> String {
        let batches = ctx.sql(query).await.unwrap().collect().await.expect(query);
        pretty_format_batches(&batches).unwrap().to_string()
    }

    // Each case is (query run with OO rules, query run with DataFusion defaults).
    async fn assert_same_rows_as_datafusion(sql: &Sql, limit: i64, cases: &[(&str, &str)]) {
        let req = PartitionRequest {
            limit,
            ..PartitionRequest::default()
        };
        let state = SessionStateBuilder::new()
            .with_default_features()
            .with_optimizer_rules(generate_optimizer_rules(&req, sql))
            .build();
        let oo = SessionContext::new_with_state(state);
        register_tables(&oo);
        let reference = SessionContext::new();
        reference.add_optimizer_rule(histogram_rule(sql));
        register_tables(&reference);
        for (oo_query, reference_query) in cases {
            let expected = run(&reference, reference_query).await;
            assert_eq!(run(&oo, oo_query).await, expected, "{oo_query}");
        }
    }

    async fn optimized_plan(sql: &Sql, query: &str) -> String {
        let state = SessionStateBuilder::new()
            .with_default_features()
            .with_optimizer_rules(generate_optimizer_rules(&PartitionRequest::default(), sql))
            .build();
        let ctx = SessionContext::new_with_state(state);
        register_tables(&ctx);
        let plan = ctx.state().create_logical_plan(query).await.unwrap();
        ctx.state()
            .optimize(&plan)
            .unwrap()
            .display_indent()
            .to_string()
    }

    #[test]
    fn test_datafusion_logical_rules_reviewed() {
        let upstream = Optimizer::new()
            .rules
            .iter()
            .map(|rule| rule.name().to_string())
            .collect::<Vec<_>>();
        assert_eq!(
            upstream, DATAFUSION_LOGICAL_RULES,
            "DataFusion's default logical rules changed; review generate_optimizer_rules, then update this list"
        );

        let ours = generate_optimizer_rules(&PartitionRequest::default(), &test_sql())
            .iter()
            .map(|rule| rule.name().to_string())
            .collect::<std::collections::HashSet<_>>();
        let missing = upstream
            .iter()
            .filter(|name| !ours.contains(name.as_str()))
            .map(String::as_str)
            .collect::<Vec<_>>();
        assert_eq!(
            missing, SKIPPED_DATAFUSION_LOGICAL_RULES,
            "generate_optimizer_rules is missing DataFusion default logical rules"
        );
    }

    #[tokio::test]
    async fn test_set_comparison_and_lateral_join_match_datafusion() {
        let sql = test_sql();
        let queries = [
            "SELECT a FROM t WHERE a > ANY (SELECT b FROM t2) ORDER BY a",
            "SELECT a FROM t WHERE a = ALL (SELECT b FROM t2 WHERE b = 3) ORDER BY a",
            "SELECT a FROM t WHERE a < ALL (SELECT b FROM t2) ORDER BY a",
            "SELECT a FROM t WHERE a <> ANY (SELECT b FROM t2 WHERE b > 2) ORDER BY a",
            "SELECT t.a, x.b FROM t, LATERAL (SELECT t2.b FROM t2 WHERE t2.b = t.a) x ORDER BY t.a, x.b",
            "SELECT t.a, x.c FROM t, LATERAL (SELECT count(*) AS c FROM t2 WHERE t2.b = t.a) x ORDER BY t.a",
            "SELECT t.a, x.b FROM t LEFT JOIN LATERAL (SELECT t2.b FROM t2 WHERE t2.b = t.a) x ON true ORDER BY t.a, x.b",
        ];
        let cases = queries.map(|query| (query, query));
        assert_same_rows_as_datafusion(&sql, config::QUERY_WITH_NO_LIMIT, &cases).await;
    }

    #[tokio::test]
    async fn test_create_physical_plan_rejects_non_select() {
        let ctx = SessionContext::new();
        register_tables(&ctx);
        for sql in [
            "COPY (SELECT * FROM t) TO 'file:///tmp/oo_verify_plan_test.parquet'",
            "CREATE TABLE t3 (a INT)",
            "INSERT INTO t2 VALUES (1)",
        ] {
            assert!(
                create_physical_plan(&ctx, sql, 0, false).await.is_err(),
                "should reject: {sql}"
            );
        }
    }

    #[tokio::test]
    async fn test_create_physical_plan_adds_profile_only_when_asked() {
        let sql = "EXPLAIN ANALYZE SELECT a FROM t";
        let ctx = SessionContext::new();
        register_tables(&ctx);
        let plan = create_physical_plan(&ctx, sql, 0, false).await.unwrap();
        assert_eq!(plan.schema().fields().len(), 4);

        let plan = create_physical_plan(&ctx, sql, 0, true).await.unwrap();
        assert_eq!(plan.schema().field(4).name(), "profile");
    }

    #[tokio::test]
    async fn test_create_physical_plan_skips_the_offset_once() {
        let req = PartitionRequest {
            limit: 2,
            offset: 1,
            ..Default::default()
        };
        let state = SessionStateBuilder::new()
            .with_default_features()
            .with_optimizer_rules(generate_optimizer_rules(&req, &test_sql()))
            .build();
        let ctx = SessionContext::new_with_state(state);
        register_tables(&ctx);

        let reference = run(&ctx, "SELECT a FROM t WHERE a IN (3, 4) ORDER BY a DESC").await;
        for sql in [
            "SELECT a FROM t",
            "SELECT a FROM (SELECT a FROM t ORDER BY a DESC LIMIT 3) x",
        ] {
            let plan = create_physical_plan(&ctx, sql, req.offset, false).await;
            let batches = collect(plan.unwrap(), ctx.task_ctx()).await.unwrap();
            let rows = pretty_format_batches(&batches).unwrap().to_string();
            assert_eq!(rows, reference, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_struct_field_access_matches_datafusion() {
        let sql = test_sql();
        let queries = [
            "SELECT a, s['g'] AS g FROM t WHERE s['f'] > 20 ORDER BY s['f'] DESC",
            "SELECT s['g'] AS g, count(*) AS c FROM t WHERE s['f'] > 10 GROUP BY s['g'] ORDER BY g",
            "SELECT item['v'] AS v FROM (SELECT named_struct('v', a, 'c', a % 2) AS item FROM t) WHERE item['c'] = 1 ORDER BY v",
            "SELECT item['f'] AS f FROM (SELECT unnest(make_array(s)) AS item FROM t) WHERE item['g'] <> 'x1' ORDER BY f",
            "SELECT t.a, t2.b FROM t JOIN t2 ON t.s['f'] = t2.b * 10 ORDER BY t.a, t2.b",
        ];
        let cases = queries.map(|query| (query, query));
        assert_same_rows_as_datafusion(&sql, config::QUERY_WITH_NO_LIMIT, &cases).await;

        let plan = optimized_plan(&sql, queries[0]).await;
        assert!(plan.contains("__datafusion_extracted"), "{plan}");
    }

    #[tokio::test]
    async fn test_search_rules_with_struct_field_access_match_datafusion() {
        let mut sql = test_sql();
        sql.time_range = (0, 10 * MINUTE_MICROS);
        sql.histogram_interval = Some(60);
        let cases = [
            (
                "SELECT _timestamp, s['f'] AS f FROM t WHERE s['f'] > 10",
                "SELECT _timestamp, s['f'] AS f FROM t WHERE s['f'] > 10 ORDER BY _timestamp DESC LIMIT 100",
            ),
            (
                "SELECT histogram(_timestamp) AS h, count(*) AS c FROM t WHERE s['f'] > 10 GROUP BY h ORDER BY h",
                "SELECT histogram(_timestamp) AS h, count(*) AS c FROM t WHERE s['f'] > 10 GROUP BY h ORDER BY h LIMIT 100",
            ),
            (
                "SELECT a FROM t WHERE a > ANY (SELECT b FROM t2) AND s['g'] <> 'x5' ORDER BY a",
                "SELECT a FROM t WHERE a > ANY (SELECT b FROM t2) AND s['g'] <> 'x5' ORDER BY a LIMIT 100",
            ),
        ];
        assert_same_rows_as_datafusion(&sql, 100, &cases).await;

        let plan = optimized_plan(&sql, cases[0].0).await;
        assert!(plan.contains("__datafusion_extracted"), "{plan}");
        assert!(plan.contains("fetch=100"), "{plan}");
    }

    #[tokio::test]
    async fn test_remote_scan_plan_with_extracted_struct_fields_decodes() {
        let sql = test_sql();
        let mut file_id_lists = hashbrown::HashMap::new();
        file_id_lists.insert(TableReference::from("t"), vec![]);
        let state = SessionStateBuilder::new()
            .with_config(SessionConfig::new().with_target_partitions(4))
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_optimizer_rules(generate_optimizer_rules(&PartitionRequest::default(), &sql))
            .with_physical_optimizer_rule(Arc::new(RemoteScanRule::new_test(file_id_lists, false)))
            .with_default_features()
            .build();
        let ctx = SessionContext::new_with_state(state);
        let table = NewEmptyTable::new("t", t_schema()).with_partitions(4);
        ctx.register_table("t", Arc::new(table)).unwrap();

        let codec = get_physical_extension_codec();
        for query in [
            "SELECT _timestamp, s['f'] AS f FROM t WHERE s['f'] > 10",
            "SELECT s['g'] AS g, count(*) AS c FROM t WHERE s['f'] > 10 GROUP BY s['g'] ORDER BY c DESC",
        ] {
            let logical = ctx.state().create_logical_plan(query).await.unwrap();
            let optimized = ctx.state().optimize(&logical).unwrap();
            assert!(
                optimized
                    .display_indent()
                    .to_string()
                    .contains("__datafusion_extracted"),
                "{query}"
            );
            let plan = ctx.state().create_physical_plan(&logical).await.unwrap();
            let mut sent = vec![];
            plan.apply(|node| {
                if let Some(scan) = node.downcast_ref::<RemoteScanExec>() {
                    sent.push((scan.schema(), scan.encoded_plan().to_vec()));
                }
                Ok(TreeNodeRecursion::Continue)
            })
            .unwrap();
            assert!(!sent.is_empty(), "{query}");
            for (schema, bytes) in &sent {
                let follower =
                    physical_plan_from_bytes_with_extension_codec(bytes, &ctx.task_ctx(), &codec)
                        .unwrap();
                assert_eq!(follower.schema().fields(), schema.fields(), "{query}");
            }
        }
    }

    #[test]
    fn test_datafusion_physical_rules_match_upstream_defaults() {
        let upstream = PhysicalOptimizer::new()
            .rules
            .iter()
            .map(|rule| format!("{rule:?}"))
            .collect::<Vec<_>>();
        let rules =
            generate_physical_optimizer_rules(&PartitionRequest::default(), &test_sql(), vec![]);
        // Debug, not name(): both OutputRequirements modes share one name.
        let ours = rules[..upstream.len()]
            .iter()
            .map(|rule| format!("{rule:?}"))
            .collect::<Vec<_>>();
        assert_eq!(
            ours, upstream,
            "DataFusion's default physical rules changed; review the order in generate_physical_optimizer_rules"
        );
        assert_eq!(rules[upstream.len()].name(), "JoinReorderRule");
    }

    #[tokio::test]
    async fn test_like_on_index_field_uses_str_match_only_with_use_index() {
        let schema = Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("name", DataType::Utf8View, true),
        ])
        .with_metadata(std::collections::HashMap::from([(
            "settings".to_string(),
            r#"{"index_fields":["name"]}"#.to_string(),
        )]));
        let mut sql = test_sql();
        sql.schemas.insert(
            TableReference::from("logs"),
            Arc::new(infra::schema::SchemaCache::new(schema.clone())),
        );
        let batch = RecordBatch::try_new(
            Arc::new(schema),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3])) as ArrayRef,
                Arc::new(StringViewArray::from_iter([
                    Some("auth-gw"),
                    Some("billing"),
                    None,
                ])),
            ],
        )
        .unwrap();
        let table = Arc::new(MemTable::try_new(batch.schema(), vec![vec![batch]]).unwrap());
        for (use_index, expected) in [(true, "str_match"), (false, "LIKE")] {
            let req = PartitionRequest {
                use_index,
                ..Default::default()
            };
            let state = SessionStateBuilder::new()
                .with_default_features()
                .with_optimizer_rules(generate_optimizer_rules(&req, &sql))
                .build();
            let ctx = SessionContext::new_with_state(state);
            ctx.register_table("logs", table.clone()).unwrap();
            let query = "SELECT name FROM logs WHERE name LIKE '%auth%'";
            let df = ctx.sql(query).await.unwrap();
            let plan = df.clone().into_optimized_plan().unwrap();
            assert!(
                plan.display_indent().to_string().contains(expected),
                "{plan}"
            );
            let rows: usize = df
                .collect()
                .await
                .unwrap()
                .iter()
                .map(|b| b.num_rows())
                .sum();
            assert_eq!(rows, 1, "use_index={use_index}");
        }
    }

    #[test]
    fn test_leader_index_rule_follows_use_index() {
        let has_leader_index_rule = |req: &PartitionRequest| {
            generate_physical_optimizer_rules(req, &test_sql(), vec![])
                .iter()
                .any(|rule| rule.name() == "LeaderIndexOptimizerRule")
        };
        let no_index_req = PartitionRequest {
            use_index: false,
            ..Default::default()
        };
        assert!(has_leader_index_rule(&PartitionRequest::default()));
        assert!(!has_leader_index_rule(&no_index_req));
    }

    #[tokio::test]
    async fn test_effective_physical_rule_order() {
        let req = PartitionRequest::default();
        let sql = Arc::new(test_sql());
        let ctx = SearchContextBuilder::new()
            .target_partitions(2)
            .add_context(PhysicalOptimizerContext::RemoteScan(RemoteScanContext {
                nodes: vec![],
                partitioned_file_lists: Default::default(),
                context: opentelemetry::Context::new(),
                is_leader: false,
            }))
            .add_context(PhysicalOptimizerContext::StreamingAggregation(None))
            .add_context(PhysicalOptimizerContext::AggregateTopk)
            .build(&req, &sql)
            .await
            .unwrap();

        let mut expected = vec![
            "OutputRequirements",
            "aggregate_statistics",
            "EliminateConstantJoin",
            "join_selection",
            "LimitedDistinctAggregation",
            "FilterPushdown",
            "WindowTopN",
            "EnsureRequirements",
            "CombinePartialFinalAggregate",
            "OptimizeAggregateOrder",
            "ProjectionPushdown",
            "OutputRequirements",
            "LimitAggregation",
            "LimitPushPastWindows",
            "HashJoinBuffering",
            "LimitPushdown",
            "TopKRepartition",
            "ProjectionPushdown",
            "PushdownSort",
            "EnsureCooperative",
            "FilterPushdown(Post)",
            "JoinReorderRule",
            "RemoteScanRule",
            "AggregateTopkRule",
            "LeaderIndexOptimizerRule",
            "LimitPushdown",
        ];
        if config::get_config().search.feature_shared_cte_enabled {
            expected.push("SharedSubplanRule");
        }
        expected.push("LeaderScanCheckRule");
        let actual = ctx
            .state()
            .physical_optimizers()
            .iter()
            .map(|rule| rule.name().to_string())
            .collect::<Vec<_>>();
        assert_eq!(actual, expected);
    }

    fn every_rule_schema() -> Arc<Schema> {
        Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("k8s_cluster", DataType::Utf8, true),
            Field::new("event_name", DataType::Utf8, true),
            Field::new("value", DataType::Int64, true),
        ]))
    }

    // Plans the query as the partition admission does, without the remote scan rules.
    async fn admits_streaming_aggregate(sql: &str) -> bool {
        let ctx = SearchContextBuilder::new()
            .build(&PartitionRequest::default(), &Arc::new(test_sql()))
            .await
            .unwrap();
        let partitions = ctx.state().config().target_partitions();
        let table = NewEmptyTable::new("t", every_rule_schema()).with_partitions(partitions);
        ctx.register_table("t", Arc::new(table)).unwrap();
        plan_cache_point(&ctx, sql).await.is_some()
    }

    async fn plan_with_every_rule(
        sql: &str,
        is_leader: bool,
        source: Option<SliceSource>,
        use_index: bool,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let schema = every_rule_schema();
        let nodes = (0..3)
            .map(|_| {
                Arc::new(config::meta::cluster::Node::default())
                    as Arc<dyn config::meta::cluster::NodeInfo>
            })
            .collect();
        let mut partitioned_file_lists = hashbrown::HashMap::new();
        partitioned_file_lists.insert(TableReference::from("t"), vec![]);
        let streaming_aggs = source.map(|source| {
            let id = "plan_with_every_rule".to_string();
            StreamingAggsSlice {
                state: Arc::new(StreamingAggsState::new(id, String::new(), None, false)),
                range: [0, 1],
                source,
                slice_only: false,
            }
        });
        let req = PartitionRequest {
            use_index,
            time_range: Some((0, 1)),
            streaming_aggs,
            limit: 21,
            ..PartitionRequest::default()
        };
        let streaming = req.streaming_aggs.clone();
        let sorted_by_time = !config::utils::sql::is_complex_query(sql).unwrap();
        let meta = Sql {
            sorted_by_time,
            ..test_sql()
        };
        let ctx = SearchContextBuilder::new()
            .target_partitions(4)
            .add_context(PhysicalOptimizerContext::RemoteScan(RemoteScanContext {
                nodes,
                partitioned_file_lists,
                context: opentelemetry::Context::new(),
                is_leader,
            }))
            .add_context(PhysicalOptimizerContext::StreamingAggregation(streaming))
            .add_context(PhysicalOptimizerContext::AggregateTopk)
            .build(&req, &Arc::new(meta))
            .await
            .unwrap();
        let table = NewEmptyTable::new("t", schema)
            .with_partitions(4)
            .with_sort_order(
                crate::datafusion::sort_order::FileSortOrder::from_sorted_by_time(sorted_by_time),
            );
        ctx.register_table("t", Arc::new(table))?;
        create_physical_plan(&ctx, sql, 0, false).await
    }

    #[tokio::test]
    async fn test_every_rule_keeps_query_plans_valid() {
        let queries = [
            // Values API query: the filter makes the group key constant and shortens the sort
            (
                "SELECT event_name AS zo_sql_key, COUNT(*) AS zo_sql_num FROM t \
                    WHERE event_name = '500' GROUP BY zo_sql_key \
                    ORDER BY zo_sql_num DESC, zo_sql_key ASC LIMIT 21",
                true,
            ),
            (
                "SELECT event_name, k8s_cluster, COUNT(*) AS c FROM t WHERE event_name = '500' \
                    GROUP BY event_name, k8s_cluster \
                    ORDER BY c DESC, event_name, k8s_cluster LIMIT 21",
                true,
            ),
            // Broadcast join: constant on the probe side
            (
                "SELECT a.k8s_cluster, a.value FROM t a WHERE a.k8s_cluster = 'x' \
                    AND a.k8s_cluster IN (SELECT k8s_cluster FROM t GROUP BY k8s_cluster \
                    ORDER BY count(*) DESC LIMIT 10) \
                    ORDER BY a.k8s_cluster, a.value DESC LIMIT 21",
                false,
            ),
            // Broadcast join: constant on the build side
            (
                "SELECT b.k, a.value FROM t a JOIN (SELECT k8s_cluster AS k, COUNT(*) AS c FROM t \
                    WHERE k8s_cluster = 'x' GROUP BY k8s_cluster ORDER BY c DESC LIMIT 10) b \
                    ON a.k8s_cluster = b.k ORDER BY b.k, a.value DESC LIMIT 21",
                false,
            ),
            (
                "SELECT _timestamp, event_name FROM t ORDER BY _timestamp DESC LIMIT 21",
                false,
            ),
            (
                "SELECT _timestamp, event_name FROM t ORDER BY _timestamp ASC, event_name LIMIT 21",
                false,
            ),
            (
                "SELECT _timestamp, event_name FROM t WHERE value > 1 \
                    UNION ALL SELECT _timestamp, event_name FROM t WHERE value < 1 \
                    ORDER BY _timestamp DESC LIMIT 21",
                false,
            ),
            (
                "SELECT event_name, value, 'a' AS origin FROM t WHERE value > 1 \
                    UNION ALL SELECT event_name, value, 'b' AS origin FROM t WHERE value < 0 \
                    ORDER BY origin, value DESC LIMIT 21",
                false,
            ),
            (
                "SELECT event_name, _timestamp FROM t WHERE event_name IN \
                    (SELECT event_name FROM t) ORDER BY _timestamp DESC LIMIT 21",
                false,
            ),
            (
                "SELECT a.event_name, a._timestamp FROM t a JOIN t b \
                    ON a.k8s_cluster = b.k8s_cluster ORDER BY a._timestamp DESC LIMIT 21",
                false,
            ),
            // Broadcast join ordered by the probe side
            (
                "SELECT a.event_name, _timestamp FROM t a WHERE a.k8s_cluster IN \
                    (SELECT k8s_cluster FROM t GROUP BY k8s_cluster ORDER BY count(*) DESC LIMIT 10) \
                    ORDER BY _timestamp DESC LIMIT 21",
                false,
            ),
            (
                "SELECT _timestamp, count(*) AS c FROM t GROUP BY _timestamp \
                    ORDER BY _timestamp DESC LIMIT 21",
                true,
            ),
            (
                "SELECT DISTINCT _timestamp, event_name FROM t ORDER BY _timestamp DESC LIMIT 21",
                true,
            ),
            (
                "SELECT _timestamp, count(*) AS c FROM t GROUP BY _timestamp HAVING count(*) > 1 \
                    ORDER BY _timestamp DESC LIMIT 21",
                true,
            ),
            (
                "WITH c AS (SELECT _timestamp, event_name FROM t) \
                    SELECT * FROM c ORDER BY _timestamp DESC LIMIT 21",
                false,
            ),
            (
                "SELECT * FROM (SELECT _timestamp, event_name FROM t) \
                    ORDER BY _timestamp DESC LIMIT 21",
                false,
            ),
            (
                "SELECT _timestamp, ROW_NUMBER() OVER (ORDER BY _timestamp DESC) AS rn FROM t \
                    ORDER BY _timestamp DESC LIMIT 21",
                false,
            ),
            (
                "SELECT event_name, count(*) AS c FROM t WHERE value > 1 GROUP BY event_name",
                true,
            ),
            (
                "WITH s AS (SELECT histogram(_timestamp, '1 day') AS day, k8s_cluster, \
                    count(*) AS c FROM t WHERE event_name = 'x' GROUP BY day, k8s_cluster \
                    HAVING count(*) > 40) \
                    SELECT day, count(k8s_cluster) FROM s GROUP BY day ORDER BY day DESC",
                true,
            ),
            // A CTE read twice goes through SharedSubplanRule
            (
                "WITH c AS (SELECT event_name FROM t WHERE value > 1) \
                    SELECT a.event_name FROM c a JOIN c b ON a.event_name = b.event_name \
                    ORDER BY a.event_name LIMIT 21",
                false,
            ),
            // AI budget spend: the constant key is the secondary sort and there is no LIMIT
            (
                "SELECT event_name, SUM(value) AS total FROM t WHERE event_name = '500' \
                    GROUP BY event_name ORDER BY total DESC, event_name",
                true,
            ),
        ];
        let miss = SliceSource::Run(WindowFile::Skip);
        let complete_hit = SliceSource::Cached(vec![]);
        let mut failures = vec![];
        for (sql, streamable) in queries {
            // Mirrors the partition admission, so a plan production never builds is not tested
            assert_eq!(admits_streaming_aggregate(sql).await, streamable, "{sql}");
            let sources = if streamable {
                vec![None, Some(miss.clone()), Some(complete_hit.clone())]
            } else {
                vec![None]
            };
            for is_leader in [false, true] {
                for source in &sources {
                    for use_index in [false, true] {
                        let plan =
                            plan_with_every_rule(sql, is_leader, source.clone(), use_index).await;
                        if let Err(e) = plan {
                            failures.push(format!(
                                "leader={is_leader} streaming={source:?} index={use_index}: {sql}\n{e}"
                            ));
                        }
                    }
                }
            }
        }
        assert!(failures.is_empty(), "{}", failures.join("\n\n"));
    }

    #[tokio::test]
    async fn test_single_node_caches_streaming_aggregate_above_the_remote_scan() {
        let sql = "SELECT event_name, count(*) AS c FROM t WHERE value > 1 GROUP BY event_name";
        let source = Some(SliceSource::Run(WindowFile::Skip));
        let plan = plan_with_every_rule(sql, false, source, false)
            .await
            .unwrap();

        let mut cache_point_on_leader = false;
        plan.apply(|node| {
            if node.downcast_ref::<RemoteScanExec>().is_some() {
                return Ok(TreeNodeRecursion::Jump);
            }
            cache_point_on_leader |= node.downcast_ref::<StreamingAggsExec>().is_some();
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert!(
            cache_point_on_leader,
            "{}",
            displayable(plan.as_ref()).indent(false)
        );
    }
}
