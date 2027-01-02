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

use arrow_schema::{DataType, Schema};
use config::TIMESTAMP_COL_NAME;
use datafusion::{
    common::tree_node::TreeNode,
    physical_expr::utils::collect_columns,
    physical_plan::{
        ExecutionPlan, PhysicalExpr,
        aggregates::{AggregateExec, AggregateInputMode},
        execution_plan::CardinalityEffect,
        expressions::{CastExpr, Column},
        filter::FilterExec,
        limit::GlobalLimitExec,
        projection::ProjectionExec,
    },
};
use hashbrown::HashSet;

use crate::datafusion::physical_optimizer::utils::{get_column_name, is_count_rows_aggregate};

// check if the plan contains join, union, interleave, unnest, partial sort(use for streaming
// table), bounded window agg, window agg
pub fn is_complex_plan(node: &Arc<dyn ExecutionPlan>) -> bool {
    node.exists(|plan| {
        Ok(plan.name() == "HashJoinExec"
            || plan.name() == "RecursiveQueryExec"
            || plan.name() == "UnionExec"
            || plan.name() == "InterleaveExec"
            || plan.name() == "UnnestExec"
            || plan.name() == "CrossJoinExec"
            || plan.name() == "NestedLoopJoinExec"
            || plan.name() == "SymmetricHashJoinExec"
            || plan.name() == "SortMergeJoinExec"
            || plan.name() == "PartialSortExec"
            || plan.name() == "BoundedWindowAggExec"
            || plan.name() == "WindowAggExec"
            || plan.children().len() > 1)
    })
    .unwrap_or(true)
}

/// Whether `plan` only passes scanned rows on, so a filter above it can move into the scan.
pub fn passes_every_row(plan: &Arc<dyn ExecutionPlan>) -> bool {
    // a window keeps the row count, but its values depend on the rows it sees
    !is_complex_plan(plan)
        && plan
            .exists(|node| {
                let is_scan = node.children().is_empty();
                Ok(node.fetch().is_some()
                    || !is_scan && !matches!(node.cardinality_effect(), CardinalityEffect::Equal))
            })
            .is_ok_and(|drops_rows| !drops_rows)
}

/// Whether every column of `expr`, evaluated over `input`, is the scan's column of that name.
pub fn reads_scan_columns(expr: &Arc<dyn PhysicalExpr>, input: &Arc<dyn ExecutionPlan>) -> bool {
    collect_columns(expr)
        .iter()
        .all(|column| is_scan_column(column, input))
}

/// Whether `expr`, evaluated over `input`, is the stored timestamp without a cast.
pub fn is_timestamp_column(expr: &Arc<dyn PhysicalExpr>, input: &Arc<dyn ExecutionPlan>) -> bool {
    expr.downcast_ref::<Column>()
        .is_some_and(|column| column.name() == TIMESTAMP_COL_NAME && is_scan_column(column, input))
}

/// The index field `aggregate` groups by as `expr`, when the index stores the group's exact text.
pub fn grouped_index_field<'a>(
    aggregate: &AggregateExec,
    expr: &'a Arc<dyn PhysicalExpr>,
    index_fields: &HashSet<String>,
) -> Option<&'a str> {
    let input = aggregate.input();
    // a final aggregate repeats the names of the partial one below it, which reads the rows
    let reads_rows = aggregate.mode().input_mode() == AggregateInputMode::Raw;
    let is_stored_text = if reads_rows {
        is_index_column(expr, &input.schema()) && reads_scan_columns(expr, input)
    } else {
        expr.downcast_ref::<Column>().is_some()
    };
    let field = get_column_name(expr);
    (is_stored_text && index_fields.contains(field)).then_some(field)
}

/// The aggregate below `input` and which of its output columns `expr` is, without a cast.
pub fn aggregate_output<'a>(
    expr: &Arc<dyn PhysicalExpr>,
    input: &'a Arc<dyn ExecutionPlan>,
) -> Option<(&'a AggregateExec, usize)> {
    let column = expr.downcast_ref::<Column>()?;
    let is_aggregate = |node: &Arc<dyn ExecutionPlan>| node.is::<AggregateExec>();
    let (node, index) = trace_column(input, column.index(), is_aggregate)?;
    Some((node.downcast_ref::<AggregateExec>()?, index))
}

/// Whether the aggregate's only expression is a row count without a `FILTER` clause.
pub fn is_unfiltered_count_rows(aggregate: &AggregateExec) -> bool {
    let [count] = aggregate.aggr_expr() else {
        return false;
    };
    // a computed column can take the timestamp's name and hold NULL
    let counts_rows = aggregate.mode().input_mode() != AggregateInputMode::Raw
        || count
            .expressions()
            .iter()
            .all(|arg| reads_scan_columns(arg, aggregate.input()));
    is_count_rows_aggregate(count)
        && counts_rows
        && aggregate.filter_expr().iter().all(Option::is_none)
}

/// Whether a limit or nested aggregate below this raw-input aggregate drops rows the index reads.
pub fn aggregate_input_drops_rows(aggregate: &AggregateExec) -> bool {
    aggregate.mode().input_mode() == AggregateInputMode::Raw
        && aggregate
            .input()
            .exists(|node| Ok(limits_rows(node) || node.downcast_ref::<AggregateExec>().is_some()))
            .unwrap_or(true)
}

fn is_scan_column(column: &Column, input: &Arc<dyn ExecutionPlan>) -> bool {
    let is_scan = |node: &Arc<dyn ExecutionPlan>| node.children().is_empty();
    trace_column(input, column.index(), is_scan).is_some_and(|(scan, index)| {
        let schema = scan.schema();
        let field = schema.fields().get(index);
        field.is_some_and(|field| field.name() == column.name())
    })
}

/// Follows output column `index` of `node` down to the first plan `is_source` accepts, or `None`
/// when a step on the way computes the column.
fn trace_column(
    mut node: &Arc<dyn ExecutionPlan>,
    mut index: usize,
    is_source: impl Fn(&Arc<dyn ExecutionPlan>) -> bool,
) -> Option<(&Arc<dyn ExecutionPlan>, usize)> {
    while !is_source(node) {
        let children = node.children();
        let [child] = children.as_slice() else {
            return None;
        };
        if let Some(projection) = node.downcast_ref::<ProjectionExec>() {
            let source = &projection.expr().get(index)?.expr;
            index = source.downcast_ref::<Column>()?.index();
        } else if let Some(filter) = node.downcast_ref::<FilterExec>() {
            if let Some(kept) = filter.projection() {
                index = *kept.get(index)?;
            }
        } else if node.is::<AggregateExec>()
            || node.schema().fields().len() != child.schema().fields().len()
        {
            return None;
        }
        node = *child;
    }
    Some((node, index))
}

fn limits_rows(node: &Arc<dyn ExecutionPlan>) -> bool {
    node.fetch().is_some() || node.downcast_ref::<GlobalLimitExec>().is_some()
}

/// Whether the index stores the value of `expr` as text, unchanged by a cast.
pub fn is_index_column(expr: &Arc<dyn PhysicalExpr>, schema: &Schema) -> bool {
    if expr.downcast_ref::<Column>().is_some() {
        expr.data_type(schema)
            .is_ok_and(|dt| is_tantivy_indexed_type(&dt))
    } else if let Some(cast) = expr.downcast_ref::<CastExpr>() {
        is_index_column(cast.expr(), schema)
            && cast
                .expr()
                .data_type(schema)
                .is_ok_and(|src| is_byte_preserving_cast(&src, cast.cast_type()))
    } else {
        false
    }
}

// Other Arrow types are indexed as empty strings in tantivy_utils::index_builder.
fn is_tantivy_indexed_type(dt: &DataType) -> bool {
    matches!(
        dt,
        DataType::Utf8
            | DataType::LargeUtf8
            | DataType::Utf8View
            | DataType::Int64
            | DataType::UInt64
            | DataType::Float64
            | DataType::Boolean
    )
}

// Only casts that preserve stored term bytes can safely query Tantivy or bloom.
fn is_byte_preserving_cast(from: &DataType, to: &DataType) -> bool {
    if !is_tantivy_indexed_type(from) {
        return false;
    }
    from == to
        || matches!(
            (from, to),
            (
                DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View,
                DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View,
            )
        )
}

#[cfg(test)]
pub mod tests {
    use std::sync::Arc;

    use datafusion::{
        arrow::datatypes::{DataType, Field, Schema},
        common::{
            Result,
            tree_node::{TreeNode, TreeNodeRecursion, TreeNodeVisitor},
        },
        physical_expr::{LexOrdering, PhysicalSortExpr},
        physical_plan::{
            ExecutionPlan, Partitioning,
            aggregates::{AggregateExec, AggregateMode, PhysicalGroupBy},
            coalesce_partitions::CoalescePartitionsExec,
            empty::EmptyExec,
            expressions::lit,
            filter::{FilterExec, FilterExecBuilder},
            joins::CrossJoinExec,
            limit::LocalLimitExec,
            repartition::RepartitionExec,
            sorts::sort::SortExec,
            union::UnionExec,
        },
    };

    use super::*;
    use crate::datafusion::distributed::remote_scan::remote_scan_exec::RemoteScanExec;

    fn empty_plan() -> Arc<dyn ExecutionPlan> {
        let schema = Arc::new(Schema::new(vec![Field::new("a", DataType::Int32, false)]));
        Arc::new(EmptyExec::new(schema))
    }

    #[test]
    fn test_is_complex_plan_single_child_no_join() {
        let plan = empty_plan();
        assert!(!is_complex_plan(&plan));
        assert_eq!(plan.children().len(), 0);
    }

    #[test]
    fn test_passes_every_row() {
        let scan = empty_plan;
        let sort = || {
            let key = PhysicalSortExpr::new_default(Arc::new(Column::new("a", 0)));
            SortExec::new(LexOrdering::new([key]).unwrap(), scan())
        };
        let aggregate = AggregateExec::try_new(
            AggregateMode::Single,
            PhysicalGroupBy::new_single(vec![(Arc::new(Column::new("a", 0)), "a".to_string())]),
            vec![],
            vec![],
            scan(),
            scan().schema(),
        )
        .unwrap();
        let round_robin = Partitioning::RoundRobinBatch(2);
        let kept: Vec<Arc<dyn ExecutionPlan>> = vec![
            scan(),
            Arc::new(CoalescePartitionsExec::new(scan())),
            Arc::new(RepartitionExec::try_new(scan(), round_robin).unwrap()),
            Arc::new(sort()),
        ];
        let dropped: Vec<Arc<dyn ExecutionPlan>> = vec![
            Arc::new(sort().with_fetch(Some(1))),
            Arc::new(LocalLimitExec::new(scan(), 1)),
            Arc::new(GlobalLimitExec::new(scan(), 1, None)),
            Arc::new(aggregate),
            Arc::new(FilterExec::try_new(lit(true), scan()).unwrap()),
            UnionExec::try_new(vec![scan(), scan()]).unwrap(),
            Arc::new(CrossJoinExec::new(scan(), scan())),
        ];
        for (plans, expected) in [(kept, true), (dropped, false)] {
            for plan in plans {
                assert_eq!(passes_every_row(&plan), expected, "{}", plan.name());
                let above: Arc<dyn ExecutionPlan> = Arc::new(CoalescePartitionsExec::new(plan));
                assert_eq!(passes_every_row(&above), expected, "{above:?}");
            }
        }
    }

    #[test]
    fn test_reads_scan_columns() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("a", DataType::Int32, false),
            Field::new("b", DataType::Int32, false),
        ]));
        let column =
            |name: &str, index| Arc::new(Column::new(name, index)) as Arc<dyn PhysicalExpr>;
        let project = |exprs: Vec<(Arc<dyn PhysicalExpr>, String)>, input| {
            Arc::new(ProjectionExec::try_new(exprs, input).unwrap()) as Arc<dyn ExecutionPlan>
        };
        let scan: Arc<dyn ExecutionPlan> = Arc::new(EmptyExec::new(schema));
        let swapped = project(
            vec![(column("b", 1), "b".into()), (column("a", 0), "a".into())],
            scan.clone(),
        );
        let renamed = project(
            vec![(column("b", 1), "a".into()), (lit(1), "b".into())],
            scan.clone(),
        );
        assert!(reads_scan_columns(&column("a", 0), &scan));
        assert!(reads_scan_columns(&column("a", 1), &swapped));
        assert!(!reads_scan_columns(&column("a", 0), &renamed));
        assert!(!reads_scan_columns(&column("b", 1), &renamed));
        assert!(reads_scan_columns(&lit(1), &renamed));

        let filtered = FilterExecBuilder::new(lit(true), scan)
            .apply_projection(Some(vec![1]))
            .unwrap();
        let filtered: Arc<dyn ExecutionPlan> = Arc::new(filtered.build().unwrap());
        assert!(reads_scan_columns(&column("b", 0), &filtered));
        assert!(!reads_scan_columns(&column("a", 0), &filtered));
    }

    // get the first final aggregate plan from bottom to top
    pub fn get_partial_aggregate_plan(plan: Arc<dyn ExecutionPlan>) -> Option<AggregateExec> {
        let mut visitor = AggregateVisitor::new();
        let _ = plan.visit(&mut visitor);
        let data = visitor.get_data();
        data.map(|v| v.downcast_ref::<AggregateExec>().unwrap().clone())
    }

    struct AggregateVisitor {
        data: Option<Arc<dyn ExecutionPlan>>,
    }

    impl AggregateVisitor {
        fn new() -> Self {
            Self { data: None }
        }

        fn get_data(&self) -> Option<&Arc<dyn ExecutionPlan>> {
            self.data.as_ref()
        }
    }

    impl Default for AggregateVisitor {
        fn default() -> Self {
            Self::new()
        }
    }

    impl<'n> TreeNodeVisitor<'n> for AggregateVisitor {
        type Node = Arc<dyn ExecutionPlan>;

        fn f_up(&mut self, node: &'n Self::Node) -> Result<TreeNodeRecursion> {
            if node.name() == "AggregateExec" {
                let agg = node.downcast_ref::<AggregateExec>().unwrap();
                if *agg.mode() == AggregateMode::Partial {
                    self.data = Some(node.clone());
                    Ok(TreeNodeRecursion::Stop)
                } else {
                    Ok(TreeNodeRecursion::Continue)
                }
            } else {
                Ok(TreeNodeRecursion::Continue)
            }
        }
    }

    pub fn get_remote_scan(plan: Arc<dyn ExecutionPlan>) -> Vec<Arc<RemoteScanExec>> {
        let mut visitor = RemoteScanVisitor::new();
        let _ = plan.visit(&mut visitor);
        visitor.get_data()
    }

    struct RemoteScanVisitor {
        data: Vec<Arc<RemoteScanExec>>,
    }

    impl RemoteScanVisitor {
        fn new() -> Self {
            Self { data: Vec::new() }
        }

        fn get_data(&self) -> Vec<Arc<RemoteScanExec>> {
            self.data.clone()
        }
    }

    impl Default for RemoteScanVisitor {
        fn default() -> Self {
            Self::new()
        }
    }

    impl<'n> TreeNodeVisitor<'n> for RemoteScanVisitor {
        type Node = Arc<dyn ExecutionPlan>;

        fn f_up(&mut self, node: &'n Self::Node) -> Result<TreeNodeRecursion> {
            if node.name() == "RemoteScanExec" {
                let remote_scan = node.downcast_ref::<RemoteScanExec>().unwrap();
                self.data.push(Arc::new(remote_scan.clone()));
            }
            Ok(TreeNodeRecursion::Continue)
        }
    }
}
