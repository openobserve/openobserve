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

use config::TIMESTAMP_COL_NAME;
use datafusion::{
    common::tree_node::TreeNode,
    logical_expr::Operator,
    physical_expr::{
        PhysicalExpr, expressions::Literal, split_conjunction, utils::collect_columns,
    },
    physical_plan::{
        ExecutionPlan,
        aggregates::{AggregateExec, AggregateInputMode},
        expressions::BinaryExpr,
        filter::FilterExec,
        limit::GlobalLimitExec,
    },
    scalar::ScalarValue,
};

use crate::datafusion::physical_optimizer::utils::{
    get_column_name, is_column, is_count_rows_aggregate, is_value,
};

/// Inclusive lower or exclusive upper `_timestamp` bound.
enum TimeBound {
    Lower(i64),
    Upper(i64),
}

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

/// Whether the aggregate's only expression is a row count without a `FILTER` clause.
pub fn is_unfiltered_count_rows(aggregate: &AggregateExec) -> bool {
    aggregate.aggr_expr().len() == 1
        && is_count_rows_aggregate(&aggregate.aggr_expr()[0])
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

/// Whether the plan filters `_timestamp` tighter than the request range the index counts over.
pub fn narrows_time_range(plan: &Arc<dyn ExecutionPlan>, time_range: (i64, i64)) -> bool {
    plan.exists(|node| {
        Ok(node
            .downcast_ref::<FilterExec>()
            .is_some_and(|filter| predicate_narrows(filter.predicate(), time_range)))
    })
    .unwrap_or(true)
}

fn limits_rows(node: &Arc<dyn ExecutionPlan>) -> bool {
    node.fetch().is_some() || node.downcast_ref::<GlobalLimitExec>().is_some()
}

/// A conjunct on `_timestamp` that is not a plain comparison cannot be bounded, so it narrows.
fn predicate_narrows(predicate: &Arc<dyn PhysicalExpr>, time_range: (i64, i64)) -> bool {
    split_conjunction(predicate).into_iter().any(|conjunct| {
        if !collect_columns(conjunct)
            .iter()
            .any(|column| column.name() == TIMESTAMP_COL_NAME)
        {
            return false;
        }
        match timestamp_bound(conjunct) {
            Some(TimeBound::Lower(lower)) => lower > time_range.0,
            Some(TimeBound::Upper(upper)) => upper < time_range.1,
            None => true,
        }
    })
}

fn timestamp_bound(expr: &Arc<dyn PhysicalExpr>) -> Option<TimeBound> {
    let binary = expr.downcast_ref::<BinaryExpr>()?;
    let (column, op, value) = if is_value(binary.right()) {
        (binary.left(), *binary.op(), binary.right())
    } else {
        (binary.right(), binary.op().swap()?, binary.left())
    };
    if !is_column(column) || get_column_name(column) != TIMESTAMP_COL_NAME || !is_value(value) {
        return None;
    }
    let value = literal_i64(value)?;
    match op {
        Operator::GtEq => Some(TimeBound::Lower(value)),
        Operator::Gt => Some(TimeBound::Lower(value.saturating_add(1))),
        Operator::Lt => Some(TimeBound::Upper(value)),
        Operator::LtEq => Some(TimeBound::Upper(value.saturating_add(1))),
        _ => None,
    }
}

fn literal_i64(expr: &Arc<dyn PhysicalExpr>) -> Option<i64> {
    match expr.downcast_ref::<Literal>()?.value() {
        ScalarValue::Int64(Some(value)) => Some(*value),
        _ => None,
    }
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
        physical_plan::{
            ExecutionPlan,
            aggregates::{AggregateExec, AggregateMode},
            empty::EmptyExec,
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

    #[tokio::test]
    async fn test_narrows_time_range_bounds() {
        use datafusion::prelude::SessionContext;

        use crate::datafusion::datasource::empty_table::NewEmptyTable;

        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
        ]));
        let ctx = SessionContext::new();
        ctx.register_table("t", Arc::new(NewEmptyTable::new("t", schema)))
            .unwrap();
        let range = (1_000_000, 2_000_000);

        for (filter, narrows) in [
            ("name = 'a'", false),
            ("_timestamp >= 1000000 AND _timestamp < 2000000", false),
            ("_timestamp > 999999 AND _timestamp <= 1999999", false),
            ("1000000 <= _timestamp AND 2000000 > _timestamp", false),
            ("_timestamp >= 1000001", true),
            ("_timestamp > 1000000", true),
            ("_timestamp < 1999999", true),
            ("_timestamp <= 1999998", true),
            ("1500000 <= _timestamp", true),
            ("_timestamp != 1500000", true),
            ("_timestamp BETWEEN 1200000 AND 1800000", true),
            (
                "_timestamp >= 1000000 AND name = 'a' AND _timestamp < 1500000",
                true,
            ),
            ("_timestamp + 1 > 1500000", true),
        ] {
            let sql = format!("SELECT * FROM t WHERE {filter}");
            let logical = ctx.state().create_logical_plan(&sql).await.unwrap();
            let plan = ctx.state().create_physical_plan(&logical).await.unwrap();
            assert_eq!(narrows_time_range(&plan, range), narrows, "{sql}");
        }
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
