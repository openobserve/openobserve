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

use config::{ALL_VALUES_COL_NAME, ORIGINAL_DATA_COL_NAME};
use datafusion::{
    common::{
        Result,
        tree_node::{Transformed, TreeNode, TreeNodeRewriter},
    },
    config::ConfigOptions,
    logical_expr::{Distinct, Expr, LogicalPlan, Projection},
    optimizer::AnalyzerRule,
};

/// Optimization rule that remove index fields from table scan
///
/// Note: should apply before push down filter rule
#[derive(Default, Debug)]
pub struct RemoveIndexFieldsRule {
    need_original_field: bool,
    need_all_values_field: bool,
}

impl RemoveIndexFieldsRule {
    #[allow(missing_docs)]
    pub fn new(need_original_field: bool, need_all_values_field: bool) -> Self {
        Self {
            need_original_field,
            need_all_values_field,
        }
    }
}

impl AnalyzerRule for RemoveIndexFieldsRule {
    fn name(&self) -> &str {
        "remove_index_fields"
    }

    fn analyze(&self, plan: LogicalPlan, _config: &ConfigOptions) -> Result<LogicalPlan> {
        let mut rewriter =
            RemoveIndexFields::new(self.need_original_field, self.need_all_values_field);
        let plan = plan.rewrite(&mut rewriter)?.data;
        if rewriter.deferred {
            return rewriter.strip_output(plan);
        }
        Ok(plan)
    }
}

struct RemoveIndexFields {
    need_original_field: bool,
    need_all_values_field: bool,
    // For each node on the path from the root, whether it names its input's columns.
    path: Vec<bool>,
    naming_ancestors: usize,
    deferred: bool,
}

impl RemoveIndexFields {
    pub fn new(need_original_field: bool, need_all_values_field: bool) -> Self {
        Self {
            need_original_field,
            need_all_values_field,
            path: Vec::new(),
            naming_ancestors: 0,
            deferred: false,
        }
    }

    fn is_removed(&self, name: &str) -> bool {
        (!self.need_original_field && name == ORIGINAL_DATA_COL_NAME)
            || (!self.need_all_values_field && name == ALL_VALUES_COL_NAME)
    }

    // Under a Distinct the fields go before it, so they never take part in the de-duplication.
    fn strip_output(&self, plan: LogicalPlan) -> Result<LogicalPlan> {
        match plan {
            LogicalPlan::Distinct(Distinct::All(input)) => Ok(LogicalPlan::Distinct(
                Distinct::All(Arc::new(self.strip_columns(Arc::unwrap_or_clone(input))?)),
            )),
            plan if passes_columns_through(&plan) => plan
                .map_children(|child| self.strip_output(child).map(Transformed::yes))
                .map(|transformed| transformed.data),
            plan => self.strip_columns(plan),
        }
    }

    fn strip_columns(&self, plan: LogicalPlan) -> Result<LogicalPlan> {
        let columns = plan.schema().columns();
        if !columns.iter().any(|column| self.is_removed(column.name())) {
            return Ok(plan);
        }
        let kept = columns
            .into_iter()
            .filter(|column| !self.is_removed(column.name()))
            .map(Expr::Column)
            .collect();
        Ok(LogicalPlan::Projection(Projection::try_new(
            kept,
            Arc::new(plan),
        )?))
    }
}

impl TreeNodeRewriter for RemoveIndexFields {
    type Node = LogicalPlan;

    fn f_down(&mut self, node: LogicalPlan) -> Result<Transformed<LogicalPlan>> {
        let names_columns = !passes_columns_through(&node)
            && !matches!(node, LogicalPlan::Distinct(Distinct::All(_)));
        self.path.push(names_columns);
        if names_columns {
            self.naming_ancestors += 1;
        }
        Ok(Transformed::no(node))
    }

    fn f_up(&mut self, node: LogicalPlan) -> Result<Transformed<LogicalPlan>> {
        if self.path.pop() == Some(true) {
            self.naming_ancestors = self.naming_ancestors.saturating_sub(1);
        }
        match node {
            LogicalPlan::Projection(ref projection) => {
                if matches!(&*projection.input, LogicalPlan::Filter(_)) {
                    let schema = projection.input.schema();

                    // check if the table has original_data & _all_values field
                    let has_original_data =
                        schema.index_of_column_by_name(None, ORIGINAL_DATA_COL_NAME);
                    let has_all_values = schema.index_of_column_by_name(None, ALL_VALUES_COL_NAME);
                    if (self.need_original_field || has_original_data.is_none())
                        && has_all_values.is_none()
                    {
                        return Ok(Transformed::no(node));
                    }

                    // An ancestor that names these columns (UNION BY NAME, a derived table, a join)
                    // would be left with a dangling reference, so the plan's output drops them instead.
                    if self.naming_ancestors > 0 {
                        self.deferred = true;
                        return Ok(Transformed::no(node));
                    }

                    let mut new_projection = projection.clone();
                    if !self.need_original_field && has_original_data.is_some() {
                        new_projection.expr.retain(|expr| {
                            if let Expr::Column(column) = expr {
                                column.name() != ORIGINAL_DATA_COL_NAME
                            } else {
                                true
                            }
                        });
                    }
                    if !self.need_all_values_field && has_all_values.is_some() {
                        new_projection.expr.retain(|expr| {
                            if let Expr::Column(column) = expr {
                                column.name() != ALL_VALUES_COL_NAME
                            } else {
                                true
                            }
                        });
                    }
                    let projection =
                        Projection::try_new(new_projection.expr, projection.input.clone())?;
                    Ok(Transformed::yes(LogicalPlan::Projection(projection)))
                } else {
                    Ok(Transformed::no(node))
                }
            }
            _ => Ok(Transformed::no(node)),
        }
    }
}

// Their output is their input's columns; a sort key that is an index field sets the need flags.
fn passes_columns_through(plan: &LogicalPlan) -> bool {
    matches!(
        plan,
        LogicalPlan::Limit(_)
            | LogicalPlan::Sort(_)
            | LogicalPlan::Explain(_)
            | LogicalPlan::Analyze(_)
    )
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{
        common::Result,
        logical_expr::{Distinct, LogicalPlan, LogicalPlanBuilder, lit, table_scan},
        optimizer::{
            Analyzer, Optimizer, OptimizerContext, OptimizerRule,
            optimize_projections::OptimizeProjections, optimize_unions::OptimizeUnions,
        },
        prelude::col,
    };

    use super::*;

    fn test_table() -> Result<LogicalPlan> {
        let schema = Schema::new(vec![
            Field::new("id", DataType::Int32, false),
            Field::new("name", DataType::Utf8, false),
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("_original_data", DataType::Utf8, false),
            Field::new("_all_values", DataType::Utf8, false),
        ]);
        let test = table_scan(Some("test"), &schema, None)?.build()?;
        Ok(test)
    }

    fn assert_analyzer_plan_equal(
        plan: LogicalPlan,
        expected: &str,
        need_original_field: bool,
        need_all_values_field: bool,
    ) -> Result<()> {
        assert_analyzer_plan_eq(
            Arc::new(RemoveIndexFieldsRule::new(
                need_original_field,
                need_all_values_field,
            )),
            plan,
            expected,
        )
    }

    // from datafusion
    pub fn assert_analyzer_plan_eq(
        rule: Arc<dyn AnalyzerRule + Send + Sync>,
        plan: LogicalPlan,
        expected: &str,
    ) -> Result<()> {
        // Apply the rule once
        let config = ConfigOptions::new();

        let analyzer = Analyzer::with_rules(vec![Arc::clone(&rule)]);
        let analyzer_plan = analyzer.execute_and_check(plan, &config, |_plan, _rule| {})?;
        let formatted_plan = format!("{analyzer_plan}");
        assert_eq!(formatted_plan, expected);

        Ok(())
    }

    #[test]
    fn test_remove_index_fields_table_scan() -> Result<()> {
        let table_scan = test_table()?;
        let plan = LogicalPlanBuilder::from(table_scan).build()?;

        let expected = "TableScan: test";
        assert_analyzer_plan_equal(plan, expected, false, false)
    }

    #[test]
    fn test_remove_index_fields_table_scan_with_projection() -> Result<()> {
        let table_scan = test_table()?;
        let plan = LogicalPlanBuilder::from(table_scan)
            .project(vec![col("id")])?
            .build()?;

        let expected = "Projection: test.id\n  TableScan: test";
        assert_analyzer_plan_equal(plan, expected, false, false)
    }

    #[test]
    fn test_remove_index_fields_table_scan_with_projection_all_values() -> Result<()> {
        let table_scan = test_table()?;
        let plan = LogicalPlanBuilder::from(table_scan)
            .project(vec![col("id"), col("_all_values")])?
            .build()?;

        let expected = "Projection: test.id, test._all_values\n  TableScan: test";
        assert_analyzer_plan_equal(plan, expected, false, true)
    }

    #[test]
    fn test_remove_index_fields_table_scan_with_filter() -> Result<()> {
        let table_scan = test_table()?;
        let plan = LogicalPlanBuilder::from(table_scan)
            .filter(col("id").gt(lit(1)))?
            .project(vec![col("id")])?
            .build()?;

        let expected = "Projection: test.id\n  Filter: test.id > Int32(1)\n    TableScan: test";
        assert_analyzer_plan_equal(plan, expected, false, false)
    }

    #[test]
    fn test_remove_index_fields_table_scan_with_need_original_field() -> Result<()> {
        let table_scan = test_table()?;
        let plan = LogicalPlanBuilder::from(table_scan)
            .filter(col("id").gt(lit(1)))?
            .project(vec![col("id"), col("_original_data")])?
            .build()?;

        let expected = "Projection: test.id, test._original_data\n  Filter: test.id > Int32(1)\n    TableScan: test";
        assert_analyzer_plan_equal(plan, expected, true, false)
    }

    #[test]
    fn test_remove_index_fields_table_scan_with_need_all_values_field() -> Result<()> {
        let table_scan = test_table()?;
        let plan = LogicalPlanBuilder::from(table_scan)
            .filter(col("id").gt(lit(1)))?
            .project(vec![col("id"), col("_all_values")])?
            .build()?;

        let expected = "Projection: test.id, test._all_values\n  Filter: test.id > Int32(1)\n    TableScan: test";
        assert_analyzer_plan_equal(plan, expected, false, true)
    }

    fn filtered_arm(table: &str, fields: &[&str]) -> Result<LogicalPlan> {
        let schema = Schema::new(
            fields
                .iter()
                .map(|name| Field::new(*name, DataType::Utf8, true))
                .collect::<Vec<_>>(),
        );
        LogicalPlanBuilder::from(table_scan(Some(table), &schema, None)?.build()?)
            .filter(col("level").eq(lit("error")))?
            .project(fields.iter().map(|name| col(*name)))?
            .build()
    }

    const INDEXED: [&str; 4] = [
        "_timestamp",
        "level",
        ORIGINAL_DATA_COL_NAME,
        ALL_VALUES_COL_NAME,
    ];

    // The two-stream search of the logs page: only foo stores the index fields.
    fn union_by_name_with_index_fields() -> Result<LogicalPlan> {
        let bar = filtered_arm("bar", &["_timestamp", "level"])?;
        LogicalPlanBuilder::from(filtered_arm("foo", &INDEXED)?)
            .union_by_name(bar)?
            .build()
    }

    fn field_names(plan: &LogicalPlan) -> Vec<String> {
        plan.schema()
            .fields()
            .iter()
            .map(|field| field.name().to_string())
            .collect()
    }

    fn analyze(
        plan: LogicalPlan,
        need_original_field: bool,
        need_all_values_field: bool,
    ) -> Result<LogicalPlan> {
        let rule = Arc::new(RemoveIndexFieldsRule::new(
            need_original_field,
            need_all_values_field,
        ));
        Analyzer::with_rules(vec![rule]).execute_and_check(
            plan,
            &ConfigOptions::new(),
            |_plan, _rule| {},
        )
    }

    // An optimizer rule rebuilds the plan, which fails on a column the analysis left dangling.
    fn optimize(
        plan: LogicalPlan,
        rule: Arc<dyn OptimizerRule + Send + Sync>,
    ) -> Result<LogicalPlan> {
        Optimizer::with_rules(vec![rule]).optimize(
            plan,
            &OptimizerContext::new(),
            |_plan, _rule| {},
        )
    }

    #[test]
    fn test_remove_index_fields_union_by_name() -> Result<()> {
        let plan = analyze(union_by_name_with_index_fields()?, false, false)?;
        let plan = optimize(plan, Arc::new(OptimizeUnions::new()))?;
        assert_eq!(field_names(&plan), ["_timestamp", "level"]);
        Ok(())
    }

    #[test]
    fn test_remove_index_fields_union_by_name_with_need_original_field() -> Result<()> {
        let plan = analyze(union_by_name_with_index_fields()?, true, false)?;
        let plan = optimize(plan, Arc::new(OptimizeUnions::new()))?;
        assert_eq!(
            field_names(&plan),
            ["_timestamp", "level", ORIGINAL_DATA_COL_NAME]
        );
        Ok(())
    }

    // UNION without ALL de-duplicates, so the index fields must be gone before the Distinct.
    #[test]
    fn test_remove_index_fields_union_distinct() -> Result<()> {
        let plan = LogicalPlanBuilder::from(filtered_arm("foo", &INDEXED)?)
            .union_distinct(filtered_arm("bar", &INDEXED)?)?
            .build()?;
        let plan = analyze(plan, false, false)?;
        let LogicalPlan::Distinct(Distinct::All(input)) = &plan else {
            panic!("expected the Distinct at the root, got {plan}");
        };
        assert_eq!(field_names(input), ["_timestamp", "level"]);
        optimize(plan, Arc::new(OptimizeUnions::new()))?;
        Ok(())
    }

    // An outer query names the derived table's columns, index fields included.
    #[test]
    fn test_remove_index_fields_derived_table() -> Result<()> {
        let plan = LogicalPlanBuilder::from(filtered_arm("foo", &INDEXED)?)
            .alias("t")?
            .project(INDEXED.iter().map(|name| col(format!("t.{name}"))))?
            .build()?;
        let plan = analyze(plan, false, false)?;
        let plan = optimize(plan, Arc::new(OptimizeProjections::new()))?;
        assert_eq!(field_names(&plan), ["_timestamp", "level"]);
        Ok(())
    }
}
