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

use arrow_schema::DataType;
use config::meta::inverted_index::IndexOptimizeMode;
use datafusion::{
    common::{
        Result,
        tree_node::{TreeNode, TreeNodeRecursion, TreeNodeVisitor},
    },
    physical_expr::ScalarFunctionExpr,
    physical_plan::{
        ExecutionPlan, PhysicalExpr, aggregates::AggregateExec, filter::FilterExec,
        projection::ProjectionExec, sorts::sort_preserving_merge::SortPreservingMergeExec,
    },
};
use hashbrown::HashSet;

use crate::datafusion::physical_optimizer::{
    index_optimizer::utils::{
        aggregate_input_drops_rows, aggregate_output, grouped_index_field, is_complex_plan,
        reads_scan_columns,
    },
    utils::get_column_name,
};

#[rustfmt::skip]
/// SimpleDistinct(String, usize, bool):
/// the sql can like: select name from table where str_match(name, 'a') group by name order by name asc limit 10;
///                   or select name as key from table where str_match(name, 'a') group by key order by key desc limit 10;
/// condition：name is index field, group by name (or alias), order by name (or alias), have limit, and where only the str_match() on that field
/// example plan:
///   SortPreservingMergeExec: [kubernetes_namespace_name@0 ASC NULLS LAST], fetch=10
///     SortExec: TopK(fetch=10), expr=[kubernetes_namespace_name@0 ASC NULLS LAST], preserve_partitioning=[true]
///       AggregateExec: mode=FinalPartitioned, gby=[kubernetes_namespace_name@0 as kubernetes_namespace_name], aggr=[]
///         CoalesceBatchesExec: target_batch_size=8192
///           RepartitionExec: partitioning=Hash([kubernetes_namespace_name@0], 12), input_partitions=12
///             AggregateExec: mode=Partial, gby=[kubernetes_namespace_name@0 as kubernetes_namespace_name], aggr=[]
///               CoalesceBatchesExec: target_batch_size=8192
///                 FilterExec: str_match(kubernetes_namespace_name@0, a)
///                   CooperativeExec
///                     NewEmptyExec: name="default", projection=["kubernetes_namespace_name"]
pub fn is_simple_distinct(plan: Arc<dyn ExecutionPlan>, index_fields: HashSet<String>) -> Option<IndexOptimizeMode> {
    let mut visitor = SimpleDistinctVisitor::new(index_fields);
    let _ = plan.visit(&mut visitor);
    if let Some((field, fetch, ascend)) = visitor.simple_distinct {
            Some(IndexOptimizeMode::SimpleDistinct(
                    field,
                    fetch,
                    ascend,
                ))
    } else {
        None
    }
}

struct SimpleDistinctVisitor {
    pub simple_distinct: Option<(String, usize, bool)>,
    pub index_fields: HashSet<String>,
}

impl SimpleDistinctVisitor {
    pub fn new(index_fields: HashSet<String>) -> Self {
        Self {
            simple_distinct: None,
            index_fields,
        }
    }
}

impl<'n> TreeNodeVisitor<'n> for SimpleDistinctVisitor {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_down(&mut self, node: &'n Self::Node) -> Result<TreeNodeRecursion> {
        if let Some(sort_merge) = node.downcast_ref::<SortPreservingMergeExec>() {
            if let Some(fetch) = sort_merge.fetch()
                && fetch > 0
                && sort_merge.expr().len() == 1
                && sort_merge.expr().iter().collect::<Vec<_>>().len() == 1
                && aggregate_output(&sort_merge.expr().first().expr, sort_merge.input())
                    .is_some_and(|(_, output)| output == 0)
            {
                self.simple_distinct = Some((
                    "".to_string(), // Will be set when we find the group by field
                    fetch,
                    !sort_merge.expr().first().options.descending,
                ));
                return Ok(TreeNodeRecursion::Continue);
            }
            // if not simple distinct, stop visiting
            self.simple_distinct = None;
            return Ok(TreeNodeRecursion::Stop);
        } else if let Some(aggregate) = node.downcast_ref::<AggregateExec>() {
            // check if the group by is simple distinct,
            // only one group by field, no aggregate function
            if aggregate.group_expr().expr().len() == 1
                && aggregate.aggr_expr().is_empty()
                && !aggregate_input_drops_rows(aggregate)
                && let Some((group_expr, _)) = aggregate.group_expr().expr().first()
                && let Some(field) = grouped_index_field(aggregate, group_expr, &self.index_fields)
                && is_ordered_like_its_text(group_expr, aggregate)
            {
                // Update the simple_distinct with the correct field name
                if let Some(simple_distinct) = &mut self.simple_distinct {
                    simple_distinct.0 = field.to_string();
                }
                return Ok(TreeNodeRecursion::Continue);
            }
            // if not simple distinct, stop visiting
            self.simple_distinct = None;
            return Ok(TreeNodeRecursion::Stop);
        } else if let Some(projection) = node.downcast_ref::<ProjectionExec>() {
            // Check ProjectionExec for the structure: [index_field]
            let exprs = projection.expr();
            if exprs.len() == 1 {
                // First expression should be the index field
                // We'll validate this in the AggregateExec
                return Ok(TreeNodeRecursion::Continue);
            }
            // If projection doesn't have exactly 2 expressions, stop visiting
            self.simple_distinct = None;
            return Ok(TreeNodeRecursion::Stop);
        } else if let Some(filter) = node.downcast_ref::<FilterExec>() {
            // the needle is matched against the distinct field's own terms
            if is_simple_str_match(filter.predicate()).is_some_and(|column| {
                self.simple_distinct
                    .as_ref()
                    .is_some_and(|(field, ..)| *field == column)
            }) && reads_scan_columns(filter.predicate(), filter.input())
            {
                return Ok(TreeNodeRecursion::Continue);
            }
            // If projection doesn't have exactly 2 expressions, stop visiting
            self.simple_distinct = None;
            return Ok(TreeNodeRecursion::Stop);
        } else if is_complex_plan(node) {
            // if encounter complex plan, stop visiting
            self.simple_distinct = None;
            return Ok(TreeNodeRecursion::Stop);
        }
        Ok(TreeNodeRecursion::Continue)
    }
}

/// The index returns the first terms in text order, where 10 sorts before 2.
fn is_ordered_like_its_text(expr: &Arc<dyn PhysicalExpr>, aggregate: &AggregateExec) -> bool {
    expr.data_type(&aggregate.input().schema())
        .is_ok_and(|data_type| data_type.is_string() || data_type == DataType::Boolean)
}

fn is_simple_str_match(expr: &Arc<dyn PhysicalExpr>) -> Option<String> {
    if let Some(func) = expr.downcast_ref::<ScalarFunctionExpr>()
        && func.fun().name().to_lowercase() == "str_match"
        && func.args().len() == 2
    {
        Some(get_column_name(&func.args()[0]).to_string())
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::array::{Int64Array, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{
        catalog::MemTable,
        physical_plan::{empty::EmptyExec, get_plan_string},
        prelude::SessionContext,
    };

    use super::*;
    use crate::datafusion::udf::fulltext::str_match;

    #[tokio::test]
    async fn test_is_simple_distinct() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
            Field::new("id", DataType::Utf8, false),
            Field::new("status", DataType::Utf8, false),
        ]));

        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(StringArray::from(vec!["openobserve"])),
                Arc::new(StringArray::from(vec!["1"])),
                Arc::new(StringArray::from(vec!["success"])),
            ],
        )
        .unwrap();

        let ctx = SessionContext::new();
        let provider = MemTable::try_new(schema, vec![vec![batch.clone()], vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();
        ctx.register_udf(str_match::STR_MATCH_UDF.clone());

        // sql, can_optimizer, except_condition
        let cases = vec![
            (
                "select name from t where str_match(name, 'a') group by name order by name asc limit 10",
                Some(IndexOptimizeMode::SimpleDistinct(
                    "name".to_string(),
                    10,
                    true,
                )),
            ),
            (
                "select name from t where str_match(name, 'a') group by name order by name desc limit 10",
                Some(IndexOptimizeMode::SimpleDistinct(
                    "name".to_string(),
                    10,
                    false,
                )),
            ),
            (
                "select name as key from t where str_match(name, 'a') group by key order by key desc limit 10",
                Some(IndexOptimizeMode::SimpleDistinct(
                    "name".to_string(),
                    10,
                    false,
                )),
            ),
            // a subquery alias makes the group by field another column than the filter's
            (
                "select name from (select id as name from t where str_match(name, 'a')) s group by name order by name asc limit 10",
                None,
            ),
            (
                "select name from (select id as name from t) s group by name order by name asc limit 10",
                None,
            ),
            // a cast below the aggregate changes the values the query groups and orders by
            (
                "select name from (select cast(name as bigint) as name from t) s group by name order by name asc limit 10",
                None,
            ),
            // the index returns the first names, which need not have the first computed values
            (
                "select name from t group by name order by cast(name as bigint) asc limit 10",
                None,
            ),
            (
                "select upper(name) as upper_name from t group by name order by upper_name asc limit 10",
                None,
            ),
            // str_match on another index field filters rows, not the distinct field's terms
            (
                "select name from t where str_match(id, 'a') group by name order by name asc limit 10",
                None,
            ),
            (
                "select id from t group by id order by id asc limit 10",
                Some(IndexOptimizeMode::SimpleDistinct(
                    "id".to_string(),
                    10,
                    true,
                )),
            ),
            (
                "select name from t where str_match(name, 'a') and status = 'success' group by name order by name asc limit 10",
                None,
            ),
            (
                "select name from (select * from t limit 100) group by name order by name asc limit 10",
                None,
            ),
            (
                "select name from (select * from t order by _timestamp desc limit 100) group by name order by name asc limit 10",
                None,
            ),
            // a _timestamp bound in the SQL narrows rows the index would return
            (
                "select name from t where str_match(name, 'a') and _timestamp >= 175256100000000 group by name order by name asc limit 10",
                None,
            ),
            ("SELECT count(*) from t", None),
        ];

        for (sql, expected) in cases {
            let plan = ctx.state().create_logical_plan(sql).await.unwrap();
            let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();

            let index_fields = HashSet::from(["name".to_string(), "id".to_string()]);
            assert_eq!(
                expected,
                is_simple_distinct(physical_plan.clone(), index_fields),
                "{sql}: {:?}",
                get_plan_string(&physical_plan)
            );
        }
    }

    #[tokio::test]
    async fn test_is_simple_distinct_needs_a_type_ordered_like_its_text() {
        for (data_type, expected) in [
            (DataType::Utf8, true),
            (DataType::Utf8View, true),
            (DataType::LargeUtf8, true),
            (DataType::Boolean, true),
            (DataType::Int64, false),
            (DataType::UInt64, false),
            (DataType::Float64, false),
        ] {
            let schema = Arc::new(Schema::new(vec![Field::new(
                "name",
                data_type.clone(),
                true,
            )]));
            let batch = RecordBatch::new_empty(schema.clone());
            let table = MemTable::try_new(schema, vec![vec![batch.clone()], vec![batch]]).unwrap();
            let ctx = SessionContext::new();
            ctx.register_table("t", Arc::new(table)).unwrap();
            for order in ["asc", "desc"] {
                let sql = format!("select name from t group by name order by name {order} limit 2");
                let plan = ctx.sql(&sql).await.unwrap();
                let plan = plan.create_physical_plan().await.unwrap();
                let index_fields = HashSet::from(["name".to_string()]);
                assert_eq!(
                    is_simple_distinct(plan, index_fields).is_some(),
                    expected,
                    "{data_type} {order}"
                );
            }
        }
    }

    #[test]
    fn test_simple_distinct_visitor_initial_state() {
        let fields = HashSet::from(["col".to_string()]);
        let visitor = SimpleDistinctVisitor::new(fields.clone());
        assert!(visitor.simple_distinct.is_none());
        assert_eq!(visitor.index_fields, fields);
    }

    #[test]
    fn test_simple_distinct_visitor_empty_fields() {
        let fields: HashSet<String> = HashSet::new();
        let visitor = SimpleDistinctVisitor::new(fields);
        assert!(visitor.simple_distinct.is_none());
        assert!(visitor.index_fields.is_empty());
    }

    #[test]
    fn test_is_simple_distinct_returns_none_for_empty_exec() {
        let schema = Arc::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            "a",
            arrow_schema::DataType::Int32,
            false,
        )]));
        let plan: Arc<dyn ExecutionPlan> = Arc::new(EmptyExec::new(schema));
        let index_fields = HashSet::from(["a".to_string()]);
        assert!(is_simple_distinct(plan, index_fields).is_none());
    }
}
