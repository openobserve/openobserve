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

use arrow::compute::SortOptions;
use arrow_schema::Schema;
use datafusion::{
    common::{
        Result, ScalarValue,
        tree_node::{Transformed, TreeNode, TreeNodeRecursion},
    },
    config::ConfigOptions,
    logical_expr::{
        Operator,
        interval_arithmetic::Interval,
        sort_properties::{ExprProperties, SortProperties},
    },
    physical_expr::{
        LexOrdering, PhysicalExpr,
        expressions::{BinaryExpr, Column, Literal},
        utils::collect_columns,
    },
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{
        ChildrenPropertiesMode, ExecutionPlan, ReplaceChildrenOptions,
        aggregates::{AggregateExec, AggregateMode},
        projection::ProjectionExec,
        sorts::{sort::SortExec, sort_preserving_merge::SortPreservingMergeExec},
    },
};

use crate::datafusion::physical_plan::aggregate_topk_exec::AggregateTopkExec;

/// Cuts each node's groups to the top of the outer sort before they reach the leader.
#[derive(Debug)]
pub struct AggregateTopkRule {
    limit: i64,
}

impl AggregateTopkRule {
    pub fn new(limit: i64) -> Self {
        Self { limit }
    }
}

impl PhysicalOptimizerRule for AggregateTopkRule {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        _config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        if self.limit <= 0 || !config::get_config().search.aggregation_topk_enabled {
            return Ok(plan);
        }
        Ok(plan.transform_up(add_topk_below_sort)?.data)
    }

    fn name(&self) -> &str {
        "AggregateTopkRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

/// The cut a limited sort allows on the partial rows of the aggregate it orders by.
struct TopkCut {
    field: String,
    options: SortOptions,
    limit: u64,
}

/// Only the aggregate that feeds the sort may be cut: a subquery's aggregate has no limit.
fn add_topk_below_sort(
    node: Arc<dyn ExecutionPlan>,
) -> Result<Transformed<Arc<dyn ExecutionPlan>>> {
    let Some(cut) = topk_cut(&node) else {
        return Ok(Transformed::no(node));
    };
    Ok(match insert_topk(&node, &cut)? {
        Some(plan) => Transformed::new(plan, true, TreeNodeRecursion::Stop),
        None => Transformed::no(node),
    })
}

fn topk_cut(node: &Arc<dyn ExecutionPlan>) -> Option<TopkCut> {
    let ordering = if let Some(sort) = node.downcast_ref::<SortExec>() {
        sort.expr()
    } else {
        node.downcast_ref::<SortPreservingMergeExec>()?.expr()
    };
    // A sort without a fetch needs every group.
    let limit = node.fetch()? as u64;

    Some(TopkCut {
        field: sorted_aggregate(node, ordering)?,
        options: ordering.first().options,
        limit,
    })
}

/// Name of the aggregate that leads `ordering`, if a cut by it keeps every winner of `sort`.
fn sorted_aggregate(sort: &Arc<dyn ExecutionPlan>, ordering: &LexOrdering) -> Option<String> {
    let first = ordering.first();
    // Two sums can tie after `/ 1024`; a later sort key then picks a group the cut may drop.
    let allow_ties = ordering.len() == 1;
    let mut column = ordered_column(&first.expr, &sort.schema(), first.options, allow_ties)?;

    let mut node = sort;
    while let [child] = node.children().as_slice() {
        if let Some(agg) = child.downcast_ref::<AggregateExec>() {
            return eligible_aggregate(agg, column);
        }
        // An inner LIMIT may keep a group that this cut drops on some of the nodes.
        if child.fetch().is_some() {
            return None;
        }
        if let Some(projection) = child.downcast_ref::<ProjectionExec>() {
            let expr = &projection.expr().get(column)?.expr;
            let schema = projection.input().schema();
            column = ordered_column(expr, &schema, first.options, allow_ties)?;
        } else if !matches!(
            child.name(),
            // A filter or join here makes a pre-cut drop real winners.
            "CoalesceBatchesExec"
                | "CoalescePartitionsExec"
                | "RepartitionExec"
                | "SortExec"
                | "CooperativeExec"
        ) {
            return None;
        }
        node = child;
    }
    None
}

/// The only column `expr` reads, if rows sorted by that column are also sorted by `expr`.
fn ordered_column(
    expr: &Arc<dyn PhysicalExpr>,
    schema: &Schema,
    options: SortOptions,
    allow_ties: bool,
) -> Option<usize> {
    let columns: Vec<_> = collect_columns(expr).into_iter().collect();
    let [column] = columns.as_slice() else {
        return None;
    };
    let properties = properties_over_sorted_column(expr, schema, options).ok()?;

    let ordered = properties.sort_properties == SortProperties::Ordered(options);
    (ordered && (allow_ties || properties.strictly_order_preserving)).then(|| column.index())
}

/// DataFusion's ordering derivation, given that the column `expr` reads is sorted by `options`.
fn properties_over_sorted_column(
    expr: &Arc<dyn PhysicalExpr>,
    schema: &Schema,
    options: SortOptions,
) -> Result<ExprProperties> {
    if expr.downcast_ref::<Column>().is_some() {
        return Ok(ExprProperties {
            sort_properties: SortProperties::Ordered(options),
            range: Interval::make_unbounded(&expr.data_type(schema)?)?,
            preserves_lex_ordering: false,
            strictly_order_preserving: true,
        });
    }

    let children = expr
        .children()
        .into_iter()
        .map(|child| properties_over_sorted_column(child, schema, options))
        .collect::<Result<Vec<_>>>()?;

    // DataFusion derives no order for a division, the usual way to show bytes as MB.
    if is_division_by_positive_literal(expr) {
        return Ok(ExprProperties {
            sort_properties: children[0].sort_properties,
            range: Interval::make_unbounded(&expr.data_type(schema)?)?,
            preserves_lex_ordering: false,
            strictly_order_preserving: false,
        });
    }

    expr.get_properties(&children)
}

fn is_division_by_positive_literal(expr: &Arc<dyn PhysicalExpr>) -> bool {
    let Some(binary) = expr.downcast_ref::<BinaryExpr>() else {
        return false;
    };
    let Some(divisor) = binary.right().downcast_ref::<Literal>() else {
        return false;
    };

    *binary.op() == Operator::Divide
        && ScalarValue::new_zero(&divisor.value().data_type())
            .is_ok_and(|zero| *divisor.value() > zero)
}

fn eligible_aggregate(agg: &AggregateExec, column: usize) -> Option<String> {
    let is_final = matches!(
        agg.mode(),
        AggregateMode::Final | AggregateMode::FinalPartitioned
    );
    let ([_], [expr]) = (agg.group_expr().expr(), agg.aggr_expr()) else {
        return None;
    };
    // Column 0 is the group key, column 1 the aggregate.
    if !is_final || column != 1 {
        return None;
    }
    let eligible = match expr.fun().name() {
        "min" | "max" => true,
        // A DISTINCT count/sum partial state is a value list, not the final value.
        "count" | "sum" => !expr.is_distinct(),
        _ => false,
    };
    eligible.then(|| expr.name().to_string())
}

/// Puts AggregateTopkExec right above the follower's PartialReduce, where every group key on
/// the node is already merged, so dropping a row never drops part of a group.
fn insert_topk(
    node: &Arc<dyn ExecutionPlan>,
    cut: &TopkCut,
) -> Result<Option<Arc<dyn ExecutionPlan>>> {
    let children = node.children();
    let [child] = children.as_slice() else {
        return Ok(None);
    };
    let new_child = match child.downcast_ref::<AggregateExec>().map(|agg| agg.mode()) {
        Some(AggregateMode::PartialReduce) => {
            match AggregateTopkExec::try_new(Arc::clone(child), &cut.field, cut.options, cut.limit)
            {
                Ok(topk) => Some(Arc::new(topk) as Arc<dyn ExecutionPlan>),
                // The search is correct without the cut, only slower.
                Err(e) => {
                    log::warn!("AggregateTopkRule: skipped the per-node cut: {e}");
                    None
                }
            }
        }
        // A Partial's output can split one key across rows, and below it is another query level.
        Some(AggregateMode::Partial | AggregateMode::Single | AggregateMode::SinglePartitioned) => {
            None
        }
        Some(AggregateMode::Final | AggregateMode::FinalPartitioned) | None => {
            insert_topk(child, cut)?
        }
    };
    let Some(new_child) = new_child else {
        return Ok(None);
    };
    Ok(Some(Arc::clone(node).replace_children(
        vec![new_child],
        ReplaceChildrenOptions::new(ChildrenPropertiesMode::Recompute),
    )?))
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{Array, Int64Array, RecordBatch, StringArray},
        compute::cast,
    };
    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{
        datasource::MemTable,
        physical_plan::{collect, displayable},
        prelude::{SessionConfig, SessionContext},
    };

    use super::*;
    use crate::datafusion::{
        datasource::empty_table::NewEmptyTable,
        physical_optimizer::remote_scan::wrap_partial_reduce_for_aggregate,
    };

    /// Pins the flag on so a local env override cannot turn the rule off.
    fn enable_topk() {
        static ENABLE: std::sync::Once = std::sync::Once::new();
        ENABLE.call_once(|| {
            unsafe { std::env::set_var("ZO_AGGREGATION_TOPK_ENABLED", "true") };
            config::refresh_config().expect("config refresh");
        });
    }

    /// Adds the PartialReduce a follower runs above its Partial aggregate.
    fn with_partial_reduce(plan: Arc<dyn ExecutionPlan>) -> Arc<dyn ExecutionPlan> {
        plan.transform_up(|node| match node.downcast_ref::<AggregateExec>() {
            Some(agg) if agg.mode() == &AggregateMode::Partial => Ok(Transformed::yes(
                wrap_partial_reduce_for_aggregate(agg, Arc::clone(&node))?,
            )),
            _ => Ok(Transformed::no(node)),
        })
        .unwrap()
        .data
    }

    /// Whether the rule inserts `AggregateTopkExec` for `agg(v)` grouped by `name`, sorted
    /// on the aggregate and limited.
    async fn inserts_topk(agg: &str) -> bool {
        inserts_topk_for(&format!("{agg}(v)")).await
    }

    async fn inserts_topk_for(select_expr: &str) -> bool {
        topk_plan(select_expr, true)
            .await
            .contains("AggregateTopkExec")
    }

    async fn topk_plan(select_expr: &str, partial_reduce: bool) -> String {
        enable_topk();
        let plan = limited_plan(select_expr, partial_reduce).await;
        let plan = AggregateTopkRule::new(10)
            .optimize(plan, &ConfigOptions::default())
            .unwrap();
        displayable(plan.as_ref()).indent(true).to_string()
    }

    async fn limited_plan(select_expr: &str, partial_reduce: bool) -> Arc<dyn ExecutionPlan> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("v", DataType::Int64, false),
        ]));
        let ctx = SessionContext::new_with_config(SessionConfig::new().with_target_partitions(2));
        ctx.register_table("t", Arc::new(NewEmptyTable::new("t", schema)))
            .unwrap();
        let sql = format!(
            "SELECT name, {select_expr} AS x FROM t GROUP BY name ORDER BY x DESC LIMIT 10"
        );
        let plan = ctx
            .sql(&sql)
            .await
            .unwrap()
            .create_physical_plan()
            .await
            .unwrap();

        if partial_reduce {
            with_partial_reduce(plan)
        } else {
            plan
        }
    }

    #[tokio::test]
    async fn test_topk_keeps_the_supported_aggregates() {
        for agg in ["count", "min", "max", "sum"] {
            assert!(inserts_topk(agg).await, "{agg} must stay eligible");
        }
    }

    #[tokio::test]
    async fn test_topk_sits_only_above_partial_reduce() {
        let plan = topk_plan("count(v)", true).await;
        let lines: Vec<&str> = plan.lines().collect();
        let topk = lines
            .iter()
            .position(|line| line.contains("AggregateTopkExec"))
            .unwrap_or_else(|| panic!("{plan}"));
        assert!(lines[topk + 1].contains("mode=PartialReduce"), "{plan}");

        // Without PartialReduce one group may span rows, so cutting them would lose counts.
        let plan = topk_plan("count(v)", false).await;
        assert!(!plan.contains("AggregateTopkExec"), "{plan}");
    }

    #[tokio::test]
    async fn test_a_cut_on_a_missing_field_is_skipped() {
        let plan = limited_plan("count(v)", true).await;
        let cut = TopkCut {
            field: "missing".to_string(),
            options: SortOptions::default(),
            limit: 10,
        };
        assert!(insert_topk(&plan, &cut).unwrap().is_none());
    }

    #[tokio::test]
    async fn test_topk_matches_an_aggregate_name_with_brackets() {
        let filtered = "COUNT(*) FILTER (WHERE CAST(v AS VARCHAR) IN ('2','5'))";
        assert!(inserts_topk_for(filtered).await, "{filtered}");
    }

    #[tokio::test]
    async fn test_topk_skips_approx_distinct() {
        assert!(
            !inserts_topk("approx_distinct").await,
            "approx_distinct must stay on the regular aggregation path"
        );
    }

    #[tokio::test]
    async fn test_topk_skips_avg() {
        assert!(
            !inserts_topk("avg").await,
            "avg must stay on the regular aggregation path"
        );
    }

    #[tokio::test]
    async fn test_topk_skips_distinct_with_filter() {
        for expr in [
            "COUNT(DISTINCT v) FILTER (WHERE v > 0)",
            "SUM(DISTINCT v) FILTER (WHERE v > 0)",
        ] {
            assert!(
                !inserts_topk_for(expr).await,
                "{expr} must stay on the regular aggregation path"
            );
        }
    }

    #[tokio::test]
    async fn test_topk_keeps_min_max_distinct_with_filter() {
        for expr in [
            "MIN(DISTINCT v) FILTER (WHERE v > 0)",
            "MAX(DISTINCT v) FILTER (WHERE v > 0)",
        ] {
            assert!(inserts_topk_for(expr).await, "{expr} must stay eligible");
        }
    }

    #[tokio::test]
    async fn test_avg_top_group_with_few_rows_is_not_dropped() {
        enable_topk();
        // More groups than the heap keeps (1000), each outranking `top` by row count.
        let mut names = vec!["top".to_string()];
        let mut values = vec![100_i64];
        for i in 0..1000 {
            names.extend([format!("g{i}"), format!("g{i}")]);
            values.extend([1, 1]);
        }
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("v", DataType::Int64, false),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(names)),
                Arc::new(Int64Array::from(values)),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new_with_config(SessionConfig::new().with_target_partitions(2));
        ctx.register_table(
            "t",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();
        let plan = ctx
            .sql("SELECT name, avg(v) AS x FROM t GROUP BY name ORDER BY x DESC LIMIT 1")
            .await
            .unwrap()
            .create_physical_plan()
            .await
            .unwrap();
        let plan = with_partial_reduce(plan);
        let plan = AggregateTopkRule::new(1)
            .optimize(plan, &ConfigOptions::default())
            .unwrap();
        let batches = collect(plan, ctx.task_ctx()).await.unwrap();
        let names: Vec<String> = batches
            .iter()
            .flat_map(|b| {
                let col = cast(b.column(0), &DataType::Utf8).unwrap();
                let col = col.as_any().downcast_ref::<StringArray>().unwrap();
                col.iter().flatten().map(String::from).collect::<Vec<_>>()
            })
            .collect();
        assert_eq!(names, vec!["top".to_string()]);
    }

    #[tokio::test]
    async fn test_count_distinct_filter_top_group_is_not_dropped() {
        enable_topk();
        // Partial state is a value list: `[5]` outranks `[1, 2, 3]` despite a lower count.
        let mut names = vec!["top".to_string(); 3];
        let mut values = vec![1_i64, 2, 3];
        for i in 0..1000 {
            names.extend([format!("g{i}"), format!("g{i}")]);
            values.extend([5, 5]);
        }
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("v", DataType::Int64, false),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(names)),
                Arc::new(Int64Array::from(values)),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new_with_config(SessionConfig::new().with_target_partitions(2));
        ctx.register_table(
            "t",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();
        let sql = "SELECT name, COUNT(DISTINCT v) FILTER (WHERE v > 0) AS x FROM t \
                   GROUP BY name ORDER BY x DESC LIMIT 1";
        let plan = ctx
            .sql(sql)
            .await
            .unwrap()
            .create_physical_plan()
            .await
            .unwrap();
        let plan = with_partial_reduce(plan);
        let plan = AggregateTopkRule::new(1)
            .optimize(plan, &ConfigOptions::default())
            .unwrap();
        let batches = collect(plan, ctx.task_ctx()).await.unwrap();
        let names: Vec<String> = batches
            .iter()
            .flat_map(|b| {
                let col = cast(b.column(0), &DataType::Utf8).unwrap();
                let col = col.as_any().downcast_ref::<StringArray>().unwrap();
                col.iter().flatten().map(String::from).collect::<Vec<_>>()
            })
            .collect();
        assert_eq!(names, vec!["top".to_string()]);
    }

    /// Runs `sql` over `rows` with the rule on and off, returning each result and plan.
    async fn run_with_and_without_topk(
        rows: Vec<(String, Option<i64>)>,
        sql: &str,
    ) -> [(Vec<String>, String); 2] {
        enable_topk();
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, false),
            Field::new("v", DataType::Int64, true),
        ]));
        let (names, values): (Vec<_>, Vec<_>) = rows.into_iter().unzip();
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(names)),
                Arc::new(Int64Array::from(values)),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new_with_config(SessionConfig::new().with_target_partitions(2));
        ctx.register_table(
            "t",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();

        let mut out = Vec::new();
        for topk in [true, false] {
            // A plan holds RepartitionExec state, so each run needs its own.
            let plan = ctx
                .sql(sql)
                .await
                .unwrap()
                .create_physical_plan()
                .await
                .unwrap();
            let mut plan = with_partial_reduce(plan);
            if topk {
                plan = AggregateTopkRule::new(10)
                    .optimize(plan, &ConfigOptions::default())
                    .unwrap();
            }
            let text = displayable(plan.as_ref()).indent(true).to_string();
            let batches = collect(plan, ctx.task_ctx()).await.unwrap();
            let names = batches
                .iter()
                .flat_map(|b| {
                    let col = cast(b.column(0), &DataType::Utf8).unwrap();
                    let col = col.as_any().downcast_ref::<StringArray>().unwrap();
                    col.iter().flatten().map(String::from).collect::<Vec<_>>()
                })
                .collect();
            out.push((names, text));
        }
        out.try_into().unwrap()
    }

    #[tokio::test]
    async fn test_topk_skips_a_having_filter() {
        // Each partition's top 1000 are all count 5, which the HAVING filter drops.
        let mut rows = Vec::new();
        for i in 0..5000 {
            let n = if i < 10 { 2 } else { 5 };
            rows.extend((0..n).map(|_| (format!("k{i:05}"), Some(1))));
        }
        let sql = "SELECT name, count(v) AS x FROM t GROUP BY name \
                   HAVING count(v) < 3 ORDER BY x DESC, name LIMIT 10";

        let [(with_topk, plan), (without_topk, _)] = run_with_and_without_topk(rows, sql).await;
        assert!(!plan.contains("AggregateTopkExec"), "{plan}");
        assert_eq!(with_topk.len(), 10);
        assert_eq!(with_topk, without_topk);
    }

    #[tokio::test]
    async fn test_topk_skips_an_aggregate_that_is_not_the_leading_sort_key() {
        let mut rows = Vec::new();
        for i in 0..5000 {
            let (prefix, n) = if i < 10 { ("a", 1) } else { ("b", 2) };
            rows.extend((0..n).map(|_| (format!("{prefix}{i:05}"), Some(1))));
        }
        let sql = "SELECT name, count(v) AS x FROM t GROUP BY name \
                   ORDER BY substr(name, 1, 1), x DESC, name LIMIT 10";

        let [(with_topk, plan), (without_topk, _)] = run_with_and_without_topk(rows, sql).await;
        assert!(!plan.contains("AggregateTopkExec"), "{plan}");
        assert!(with_topk.iter().all(|name| name.starts_with('a')));
        assert_eq!(with_topk, without_topk);
    }

    #[tokio::test]
    async fn test_topk_keeps_the_query_null_order() {
        // ASC puts NULLs last, so the 3000 all-NULL groups must not crowd out sum 1.
        let mut rows = Vec::new();
        for i in 0..5000 {
            let v = match i {
                0..10 => Some(1),
                10..3010 => None,
                _ => Some(5),
            };
            rows.push((format!("k{i:05}"), v));
        }
        let sql = "SELECT name, sum(v) AS x FROM t GROUP BY name ORDER BY x, name LIMIT 10";

        let [(with_topk, plan), (without_topk, _)] = run_with_and_without_topk(rows, sql).await;
        assert!(plan.contains("AggregateTopkExec"), "{plan}");
        assert!(plan.contains("nulls_first=false"), "{plan}");
        assert_eq!(with_topk, without_topk);
        assert_eq!(with_topk[0], "k00000");
    }

    /// Every key has 2 rows and `v = 1`, so each query must count all 5000 keys.
    #[tokio::test]
    async fn test_topk_does_not_cut_an_aggregate_below_the_sorted_one() {
        let rows: Vec<_> = (0..5000)
            .flat_map(|i| [(format!("k{i:05}"), Some(1)), (format!("k{i:05}"), Some(1))])
            .collect();
        let keys = "SELECT name FROM t GROUP BY name HAVING count(*) >= 2";
        let count_by_v = |from: &str| {
            format!("SELECT count(*) AS x, v FROM {from} GROUP BY v ORDER BY x DESC LIMIT 10")
        };
        let per_key = "SELECT name, max(v) AS v FROM t";
        let cases = [
            (
                "in",
                count_by_v(&format!("({per_key} WHERE name IN ({keys}) GROUP BY name)")),
            ),
            ("in_rows", count_by_v(&format!("t WHERE name IN ({keys})"))),
            (
                "join",
                count_by_v(&format!("t JOIN ({keys}) k ON t.name = k.name")),
            ),
            (
                "cte",
                format!(
                    "WITH k AS ({keys}) {}",
                    count_by_v("t JOIN k ON t.name = k.name")
                ),
            ),
            (
                "exists",
                count_by_v(
                    "t WHERE EXISTS (SELECT 1 FROM t s WHERE s.name = t.name \
                     GROUP BY s.name HAVING count(*) >= 2)",
                ),
            ),
            (
                "not_in",
                count_by_v(&format!("t WHERE name NOT IN ({keys})")),
            ),
            (
                "count_of_counts",
                "SELECT count(*) AS n, x FROM (SELECT name, count(*) AS x FROM t GROUP BY name) \
                 GROUP BY x ORDER BY x DESC LIMIT 10"
                    .to_string(),
            ),
            (
                "unlimited_window_sort",
                "SELECT count(*) AS n, max(r) FROM (SELECT x, row_number() OVER (ORDER BY x) AS r \
                 FROM (SELECT name, count(*) AS x FROM t GROUP BY name))"
                    .to_string(),
            ),
        ];

        let mut wrong = Vec::new();
        for (case, sql) in cases {
            let [(with_topk, plan), (without_topk, _)] =
                run_with_and_without_topk(rows.clone(), &sql).await;
            if with_topk != without_topk {
                wrong.push(format!("{case}: {with_topk:?} != {without_topk:?}\n{plan}"));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    #[tokio::test]
    async fn test_topk_cuts_only_when_the_sort_reads_every_group() {
        let rows: Vec<_> = (0..10).map(|i| (format!("k{i}"), Some(i))).collect();
        let grouped = "SELECT name, count(v) AS x FROM t GROUP BY name";
        let cases = [
            (
                format!("SELECT name, x FROM ({grouped} LIMIT 5) ORDER BY x DESC LIMIT 2"),
                false,
            ),
            (
                format!("SELECT name, x FROM ({grouped}) ORDER BY x DESC LIMIT 2 OFFSET 3"),
                true,
            ),
            (
                "SELECT count(v) AS x, name FROM t GROUP BY name ORDER BY x DESC LIMIT 2"
                    .to_string(),
                true,
            ),
        ];
        for (sql, expected) in cases {
            let [(_, plan), _] = run_with_and_without_topk(rows.clone(), &sql).await;
            assert_eq!(
                plan.contains("AggregateTopkExec"),
                expected,
                "{sql}\n{plan}"
            );
        }
    }

    /// The sums are 1024 apart, so a cut in the wrong order loses the real top 10.
    #[tokio::test]
    async fn test_topk_follows_only_expressions_in_the_aggregate_order() {
        let rows: Vec<_> = (0..5000)
            .map(|i| (format!("k{i:05}"), Some(i * 1024)))
            .collect();
        let cases = [
            ("x / 1024", "y DESC", true),
            ("x / 1024 / 2.0", "y", true),
            ("round(x / 1024.0, 2)", "y DESC", true),
            ("x", "x / 1024 DESC", true),
            // Every group ties at 0, so only the name picks the winners.
            ("x / 10000000", "y DESC, name", false),
            ("x / -1024", "y DESC", false),
            ("x * -1", "y DESC", false),
            ("x % 5003", "y DESC", false),
            ("x / length(name)", "y DESC", false),
        ];

        for (expr, order, expected) in cases {
            let sql = format!(
                "SELECT name, {expr} AS y FROM (SELECT name, sum(v) AS x FROM t GROUP BY name) \
                 ORDER BY {order} LIMIT 10"
            );
            let [(with_topk, plan), (without_topk, _)] =
                run_with_and_without_topk(rows.clone(), &sql).await;
            assert_eq!(
                plan.contains("AggregateTopkExec"),
                expected,
                "{sql}\n{plan}"
            );
            assert_eq!(with_topk, without_topk, "{sql}\n{plan}");
        }
    }
}
