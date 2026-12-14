// Copyright 2025 OpenObserve Inc.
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

use config::ALL_VALUES_COL_NAME;
use datafusion::{
    common::{Result, ScalarValue},
    config::ConfigOptions,
    physical_expr::PhysicalExpr,
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{
        ExecutionPlan,
        expressions::{Column, Literal},
        projection::{ProjectionExec, ProjectionExpr},
    },
};

/// The match_all fallback filters on `_all_values`, but no search may return its values.
/// Run it after projection pushdown, which could otherwise move the NULL below the filter.
#[derive(Debug, Default)]
pub struct NullAllValuesRule {}

impl NullAllValuesRule {
    pub fn new() -> Self {
        Self {}
    }
}

impl PhysicalOptimizerRule for NullAllValuesRule {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        _config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let schema = plan.schema();
        if schema.index_of(ALL_VALUES_COL_NAME).is_err() {
            return Ok(plan);
        }
        let exprs = schema
            .fields()
            .iter()
            .enumerate()
            .map(|(index, field)| {
                let expr: Arc<dyn PhysicalExpr> = if field.name() == ALL_VALUES_COL_NAME {
                    Arc::new(Literal::new(ScalarValue::try_from(field.data_type())?))
                } else {
                    Arc::new(Column::new(field.name(), index))
                };
                Ok(ProjectionExpr {
                    expr,
                    alias: field.name().clone(),
                })
            })
            .collect::<Result<Vec<_>>>()?;
        Ok(Arc::new(ProjectionExec::try_new(exprs, plan)?))
    }

    fn name(&self) -> &str {
        "NullAllValuesRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{Int64Array, StringArray},
        record_batch::RecordBatch,
    };
    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{datasource::MemTable, physical_plan::collect, prelude::SessionContext};

    use super::*;

    #[tokio::test]
    async fn test_null_all_values_keeps_the_filter_and_hides_the_values() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new(ALL_VALUES_COL_NAME, DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1, 2])),
                Arc::new(StringArray::from(vec!["a timeout", "ok"])),
            ],
        )?;
        let ctx = SessionContext::new();
        ctx.register_table("t", Arc::new(MemTable::try_new(schema, vec![vec![batch]])?))?;
        let sql = "SELECT * FROM t WHERE _all_values LIKE '%timeout%'";
        let plan = ctx.sql(sql).await?.create_physical_plan().await?;
        let plan = NullAllValuesRule::new().optimize(plan, ctx.state().config_options())?;
        let batches = collect(plan, ctx.task_ctx()).await?;
        assert_eq!(batches.iter().map(|b| b.num_rows()).sum::<usize>(), 1);
        let column = batches[0].column_by_name(ALL_VALUES_COL_NAME).unwrap();
        assert_eq!(column.null_count(), column.len());
        Ok(())
    }
}
