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

use config::meta::inverted_index::IndexOptimizeMode;
use datafusion::{
    common::{
        Result,
        tree_node::{TreeNode, TreeNodeRecursion, TreeNodeVisitor},
    },
    physical_plan::{ExecutionPlan, sorts::sort_preserving_merge::SortPreservingMergeExec},
};

use crate::datafusion::physical_optimizer::index_optimizer::utils::{
    is_complex_plan, is_timestamp_column,
};

#[rustfmt::skip]
/// SimpleSelect(usize, bool): select * from table where match_all() order by _timestamp desc limit 10; 
/// condition: order by _timestamp asc or desc, have limit
/// example plan:
/// SortPreservingMergeExec: [_timestamp@0 DESC NULLS LAST], fetch=100
///   CoalesceBatchesExec: target_batch_size=8192, fetch=100
///     FilterExec: _timestamp@0 >= 175256100000000 AND _timestamp@0 < 17525610000000000
///       CooperativeExec
///         NewEmptyExec: name="default",
pub fn is_simple_select(plan: Arc<dyn ExecutionPlan>) -> Option<IndexOptimizeMode> {
    let mut visitor = SimpleSelectVisitor::new();
    let _ = plan.visit(&mut visitor);
    if let Some((limit, ascend)) = visitor.is_simple_select {
        Some(IndexOptimizeMode::SimpleSelect(limit, ascend))
    } else {
        None
    }
}

struct SimpleSelectVisitor {
    pub is_simple_select: Option<(usize, bool)>,
}

impl SimpleSelectVisitor {
    pub fn new() -> Self {
        Self {
            is_simple_select: None,
        }
    }
}

impl<'n> TreeNodeVisitor<'n> for SimpleSelectVisitor {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_down(&mut self, node: &'n Self::Node) -> Result<TreeNodeRecursion> {
        if let Some(sort_merge) = node.downcast_ref::<SortPreservingMergeExec>() {
            if let Some(fetch) = sort_merge.fetch()
                && fetch > 0
                && sort_merge.expr().len() == 1
                && sort_merge.expr().iter().collect::<Vec<_>>().len() == 1
                && is_timestamp_column(&sort_merge.expr().first().expr, sort_merge.input())
            {
                self.is_simple_select =
                    Some((fetch, !sort_merge.expr().first().options.descending));
                return Ok(TreeNodeRecursion::Continue);
            }
            // if not simple select, stop visiting
            self.is_simple_select = None;
            return Ok(TreeNodeRecursion::Stop);
        } else if is_complex_plan(node) || node.name() == "AggregateExec" {
            // if encounter complex plan, stop visiting
            self.is_simple_select = None;
            return Ok(TreeNodeRecursion::Stop);
        }
        Ok(TreeNodeRecursion::Continue)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::array::{Int64Array, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{
        catalog::MemTable, common::Result, physical_plan::empty::EmptyExec, prelude::SessionContext,
    };

    use super::*;

    #[tokio::test]
    async fn test_is_simple_select() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
        ]));

        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(StringArray::from(vec!["openobserve"])),
            ],
        )
        .unwrap();

        let ctx = SessionContext::new();
        let provider = MemTable::try_new(schema, vec![vec![batch.clone()], vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let cases = vec![
            (
                "SELECT * from t order by _timestamp desc limit 10",
                Some(IndexOptimizeMode::SimpleSelect(10, false)),
            ),
            (
                "SELECT name from t order by _timestamp asc limit 10",
                Some(IndexOptimizeMode::SimpleSelect(10, true)),
            ),
            (
                "SELECT name, count(*) as cnt from t group by name order by cnt desc limit 10",
                None,
            ),
            // the index orders rows by the stored timestamp only
            (
                "SELECT * from (SELECT name, cast(name as bigint) as _timestamp from t) order by _timestamp desc limit 10",
                None,
            ),
            (
                "SELECT * from (SELECT name, -_timestamp as _timestamp from t) order by _timestamp desc limit 10",
                None,
            ),
        ];

        for (sql, expected) in cases {
            let plan = ctx.state().create_logical_plan(sql).await?;
            let physical_plan = ctx.state().create_physical_plan(&plan).await?;

            assert_eq!(expected, is_simple_select(physical_plan), "{sql}");
        }

        Ok(())
    }

    #[test]
    fn test_simple_select_visitor_initial_state() {
        let visitor = SimpleSelectVisitor::new();
        assert!(visitor.is_simple_select.is_none());
    }

    #[test]
    fn test_is_simple_select_returns_none_for_empty_exec() {
        let schema = Arc::new(arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            "a",
            arrow_schema::DataType::Int32,
            false,
        )]));
        let plan: Arc<dyn ExecutionPlan> = Arc::new(EmptyExec::new(schema));
        assert!(is_simple_select(plan).is_none());
    }
}
