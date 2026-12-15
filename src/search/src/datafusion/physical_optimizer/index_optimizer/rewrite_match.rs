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

use arrow_schema::{DataType, Schema, SchemaRef};
use config::get_config;
use datafusion::{
    common::{
        Result, project_schema,
        tree_node::{
            Transformed, TransformedResult, TreeNode, TreeNodeRecursion, TreeNodeRewriter,
        },
    },
    config::ConfigOptions,
    error::DataFusionError,
    logical_expr::Operator,
    physical_expr::{
        PhysicalExpr, ScalarFunctionExpr,
        expressions::{Column, IsNotNullExpr, Literal},
    },
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{
        ExecutionPlan,
        expressions::{BinaryExpr, LikeExpr},
        filter::{FilterExec, FilterExecBuilder},
        projection::{ProjectionExec, ProjectionExpr},
    },
    scalar::ScalarValue,
};

use crate::datafusion::{
    physical_optimizer::utils::{
        disjunction, extract_column, extract_int64_literal, extract_string_literal,
    },
    physical_plan::empty_exec::NewEmptyExec,
    udf::fulltext::{
        fuzzy_match,
        match_all::{FUZZY_MATCH_ALL_UDF_NAME, MATCH_ALL_UDF_NAME},
        match_all_hash::MATCH_ALL_HASH_UDF_NAME,
    },
};

/// Physical optimization rule that rewrites match_all() to LIKE expressions
#[derive(Default, Debug)]
pub struct RewriteMatchPhysical {
    fields: Vec<(String, DataType)>,
}

impl RewriteMatchPhysical {
    pub fn new(fields: Vec<(String, DataType)>) -> Self {
        Self { fields }
    }
}

impl PhysicalOptimizerRule for RewriteMatchPhysical {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        _config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        let mut plan_rewriter = PlanRewriter::new(self.fields.clone());
        plan.rewrite(&mut plan_rewriter).data()
    }

    fn name(&self) -> &str {
        "RewriteMatchAllRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

// Plan rewriter that applies expression rewriting to FilterExec predicates
#[derive(Debug, Clone)]
struct PlanRewriter {
    fields: Vec<(String, DataType)>,
}

impl PlanRewriter {
    fn new(fields: Vec<(String, DataType)>) -> Self {
        Self { fields }
    }
}

impl TreeNodeRewriter for PlanRewriter {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_up(&mut self, plan: Self::Node) -> Result<Transformed<Self::Node>> {
        if let Some(filter) = plan.downcast_ref::<FilterExec>() {
            let predicate = filter.predicate();

            // 1. Check if the predicate contains any match_all functions
            if !has_match_all_function(predicate) {
                return Ok(Transformed::no(plan));
            }

            // 2. Rewrite the datasource projection to include FST fields
            let mut add_fst_fields_to_projection =
                AddFstFieldsToProjection::new(self.fields.iter().map(|f| f.0.clone()).collect());
            let input = filter
                .input()
                .clone()
                .rewrite(&mut add_fst_fields_to_projection)?
                .data;

            // 3. Update column indices in the predicate to match the new schema
            let new_schema = input.schema();
            let mut column_index_rewriter = ColumnIndexRewriter::new(new_schema.clone());
            let predicate_with_updated_indices = predicate
                .clone()
                .rewrite(&mut column_index_rewriter)
                .data()?;

            // 4. Rewrite match_all/fuzzy_match_all
            let mut expr_rewriter = MatchAllRewriter::new(new_schema.clone(), self.fields.clone());
            let rewritten_predicate = predicate_with_updated_indices
                .rewrite(&mut expr_rewriter)
                .data()?;

            // 5. Create new filter with rewritten predicate
            // Preserve the original filter output after adding helper FST fields. Mapping by
            // name is required because the datasource projection may have been reordered.
            let filter_projection = filter
                .schema()
                .fields()
                .iter()
                .map(|field| new_schema.index_of(field.name()))
                .collect::<std::result::Result<Vec<_>, _>>()?;
            let new_filter = FilterExecBuilder::new(rewritten_predicate, input)
                .apply_projection(Some(filter_projection))?
                .with_fetch(filter.fetch())
                .build()?;
            return Ok(Transformed::yes(Arc::new(new_filter)));
        }
        Ok(Transformed::no(plan))
    }
}

// Rewriter for updating column indices when schema changes
#[derive(Debug, Clone)]
struct ColumnIndexRewriter {
    new_schema: SchemaRef,
}

impl ColumnIndexRewriter {
    fn new(new_schema: SchemaRef) -> Self {
        Self { new_schema }
    }
}

impl TreeNodeRewriter for ColumnIndexRewriter {
    type Node = Arc<dyn PhysicalExpr>;

    fn f_up(&mut self, expr: Self::Node) -> Result<Transformed<Self::Node>> {
        // Check if this is a Column expression
        if let Some(column) = expr.downcast_ref::<Column>() {
            let field_name = column.name();
            // Find the new index in the new schema
            if let Ok(new_index) = self.new_schema.index_of(field_name) {
                // Only update if the index changed
                if new_index != column.index() {
                    let new_column = Arc::new(Column::new(field_name, new_index));
                    return Ok(Transformed::yes(new_column as Arc<dyn PhysicalExpr>));
                }
            }
        }
        Ok(Transformed::no(expr))
    }
}

// Rewriter for match_all() to LIKE expressions in physical plans
#[derive(Debug, Clone)]
pub struct MatchAllRewriter {
    schema: SchemaRef,
    fields: Vec<(String, DataType)>,
}

impl MatchAllRewriter {
    pub fn new(schema: SchemaRef, fields: Vec<(String, DataType)>) -> Self {
        Self { schema, fields }
    }
}

impl TreeNodeRewriter for MatchAllRewriter {
    type Node = Arc<dyn PhysicalExpr>;

    fn f_up(&mut self, expr: Self::Node) -> Result<Transformed<Self::Node>> {
        if is_match_all_physical(&expr) {
            match rewrite_match_all_physical(&expr, self.schema.clone(), &self.fields) {
                Ok(new_expr) => Ok(Transformed::yes(new_expr)),
                Err(e) => Err(DataFusionError::Internal(format!(
                    "Failed to rewrite match_all: {e}",
                ))),
            }
        } else {
            Ok(Transformed::no(expr))
        }
    }
}

/// The leader pushes filters down inexactly, so every match_all call stays in a `FilterExec`.
pub fn plan_has_match_all(plan: &Arc<dyn ExecutionPlan>) -> bool {
    let mut found = false;
    let _ = plan.apply(|node| {
        found = node
            .downcast_ref::<FilterExec>()
            .is_some_and(|filter| has_match_all_function(filter.predicate()));
        Ok(if found {
            TreeNodeRecursion::Stop
        } else {
            TreeNodeRecursion::Continue
        })
    });
    found
}

fn rewrite_match_all_physical(
    expr: &Arc<dyn PhysicalExpr>,
    schema: SchemaRef,
    fields: &[(String, DataType)],
) -> Result<Arc<dyn PhysicalExpr>> {
    let scalar_fn = expr.downcast_ref::<ScalarFunctionExpr>().ok_or_else(|| {
        DataFusionError::Internal("Expected ScalarFunctionExpr for match_all".to_string())
    })?;

    let name = scalar_fn.name();
    let args = scalar_fn.args();

    let cfg = get_config();

    if name == MATCH_ALL_UDF_NAME {
        if args.len() != 1 {
            return Err(DataFusionError::Internal(format!(
                "match_all() expects 1 argument, got {}",
                args.len()
            )));
        }

        let item_expr = &args[0];
        let item = extract_string_literal(item_expr)?;

        let mut expr_list = Vec::with_capacity(fields.len());
        let item = item
            .trim_start_matches("re:") // regex
            .trim_start_matches('*') // contains
            .trim_end_matches('*') // prefix or contains
            .to_string(); // remove prefix and suffix *
        let pattern = crate::index::like_contains_pattern(&item);

        for (field, data_type) in fields.iter() {
            let term = if cfg.common.utf8_view_enabled {
                Arc::new(Literal::new(ScalarValue::Utf8View(Some(pattern.clone()))))
            } else if data_type == &DataType::LargeUtf8 {
                Arc::new(Literal::new(ScalarValue::LargeUtf8(Some(pattern.clone()))))
            } else {
                Arc::new(Literal::new(ScalarValue::Utf8(Some(pattern.clone()))))
            };

            let new_expr = create_like_expr_with_not_null_physical(schema.as_ref(), field, term);
            expr_list.push(new_expr);
        }

        if expr_list.is_empty() {
            return Err(DataFusionError::Internal(
                infra::errors::ErrorCodes::FullTextSearchFieldNotFound.to_string(),
            ));
        }

        Ok(disjunction(expr_list))
    } else if name == FUZZY_MATCH_ALL_UDF_NAME {
        if args.len() != 2 {
            return Err(DataFusionError::Internal(format!(
                "fuzzy_match_all() expects 2 arguments, got {}",
                args.len()
            )));
        }

        let item_expr = &args[0];
        let item = extract_column(item_expr)?;
        let distance_expr = &args[1];
        let distance = extract_int64_literal(distance_expr)?;
        let fuzzy_expr = Arc::new(fuzzy_match::FUZZY_MATCH_UDF.clone());

        let mut expr_list = Vec::with_capacity(fields.len());
        for (field, data_type) in fields.iter() {
            let term = if cfg.common.utf8_view_enabled {
                Arc::new(Literal::new(ScalarValue::Utf8View(Some(format!(
                    "%{item}%"
                )))))
            } else if data_type == &DataType::LargeUtf8 {
                Arc::new(Literal::new(ScalarValue::LargeUtf8(Some(format!(
                    "%{item}%"
                )))))
            } else {
                Arc::new(Literal::new(ScalarValue::Utf8(Some(format!("%{item}%")))))
            };

            let new_expr = Arc::new(ScalarFunctionExpr::try_new(
                fuzzy_expr.clone(),
                vec![
                    Arc::new(Column::new(field, schema.index_of(field).unwrap())),
                    term,
                    Arc::new(Literal::new(ScalarValue::Int64(Some(distance)))),
                ],
                schema.as_ref(),
                Arc::new(ConfigOptions::default()),
            )?) as Arc<dyn PhysicalExpr>;
            expr_list.push(new_expr);
        }

        if expr_list.is_empty() {
            return Err(DataFusionError::Internal(
                infra::errors::ErrorCodes::FullTextSearchFieldNotFound.to_string(),
            ));
        }

        Ok(disjunction(expr_list))
    } else if name == MATCH_ALL_HASH_UDF_NAME {
        if args.len() != 1 {
            return Err(DataFusionError::Internal(format!(
                "match_all_hash() expects 1 argument, got {}",
                args.len()
            )));
        }

        let item_expr = &args[0];
        let item = extract_string_literal(item_expr)?;

        // Hash the input string using MD5 - search for just the hash value (no brackets)
        let digest = md5::compute(item.as_bytes());
        let hash_value = format!("{digest:x}");

        let mut expr_list = Vec::with_capacity(fields.len());

        for (field, data_type) in fields.iter() {
            let term = if cfg.common.utf8_view_enabled {
                Arc::new(Literal::new(ScalarValue::Utf8View(Some(format!(
                    "%{hash_value}%"
                )))))
            } else if data_type == &DataType::LargeUtf8 {
                Arc::new(Literal::new(ScalarValue::LargeUtf8(Some(format!(
                    "%{hash_value}%"
                )))))
            } else {
                Arc::new(Literal::new(ScalarValue::Utf8(Some(format!(
                    "%{hash_value}%"
                )))))
            };

            let new_expr = create_like_expr_with_not_null_physical(schema.as_ref(), field, term);
            expr_list.push(new_expr);
        }

        if expr_list.is_empty() {
            return Err(DataFusionError::Internal(
                infra::errors::ErrorCodes::FullTextSearchFieldNotFound.to_string(),
            ));
        }

        Ok(disjunction(expr_list))
    } else {
        Err(DataFusionError::Internal(format!(
            "Unexpected function name: {name}",
        )))
    }
}

// check if the expr is a plain reference to the given column
fn is_column_named(expr: &Arc<dyn PhysicalExpr>, field: &str) -> bool {
    expr.downcast_ref::<Column>()
        .is_some_and(|column| column.name() == field)
}

// create like expr with not null physical
fn create_like_expr_with_not_null_physical(
    schema: &Schema,
    field: &str,
    pattern: Arc<dyn PhysicalExpr>,
) -> Arc<dyn PhysicalExpr> {
    let column_expr = Arc::new(Column::new(field, schema.index_of(field).unwrap()));

    let is_not_null = Arc::new(IsNotNullExpr::new(column_expr.clone()));

    let like_expr = Arc::new(LikeExpr::new(
        false, // negated
        true,  // case_insensitive
        column_expr,
        pattern,
    ));

    Arc::new(BinaryExpr::new(is_not_null, Operator::And, like_expr))
}

// check if the expr contains match_all function
fn has_match_all_function(expr: &Arc<dyn PhysicalExpr>) -> bool {
    let mut found = false;
    let _ = expr.apply(&mut |expr| {
        if is_match_all_physical(expr) {
            found = true;
            Ok(TreeNodeRecursion::Stop)
        } else {
            Ok(TreeNodeRecursion::Continue)
        }
    });
    found
}

// check if the expr is match_all function
fn is_match_all_physical(expr: &Arc<dyn PhysicalExpr>) -> bool {
    if let Some(scalar_fn) = expr.downcast_ref::<ScalarFunctionExpr>() {
        let name = scalar_fn.name();
        name.to_lowercase() == MATCH_ALL_UDF_NAME
            || name == FUZZY_MATCH_ALL_UDF_NAME
            || name == MATCH_ALL_HASH_UDF_NAME
    } else {
        false
    }
}

struct AddFstFieldsToProjection {
    fst_fields: Vec<String>,
}

impl AddFstFieldsToProjection {
    pub fn new(fst_fields: Vec<String>) -> Self {
        Self { fst_fields }
    }
}

impl TreeNodeRewriter for AddFstFieldsToProjection {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_down(&mut self, plan: Self::Node) -> Result<Transformed<Self::Node>> {
        if let Some(projection) = plan.downcast_ref::<ProjectionExec>() {
            // Rewrite the input ourselves so we can update this projection's expressions
            // before DataFusion tries to rebuild it with the changed input schema.
            let input = projection.input().clone().rewrite(self)?.data;
            let input_schema = input.schema();
            let mut column_index_rewriter = ColumnIndexRewriter::new(input_schema.clone());
            let mut projection_exprs = projection
                .expr()
                .iter()
                .map(|projection_expr| {
                    Ok(ProjectionExpr {
                        expr: projection_expr
                            .expr
                            .clone()
                            .rewrite(&mut column_index_rewriter)
                            .data()?,
                        alias: projection_expr.alias.clone(),
                    })
                })
                .collect::<Result<Vec<_>>>()?;

            // CSE and other optimizer rules can insert projections between the filter and
            // datasource. Carry newly requested FST fields through those projections.
            for field in &self.fst_fields {
                let Ok(index) = input_schema.index_of(field) else {
                    continue;
                };
                match projection_exprs.iter().find(|expr| expr.alias == *field) {
                    Some(expr) if is_column_named(&expr.expr, field) => {}
                    Some(expr) => {
                        return Err(DataFusionError::Internal(format!(
                            "RewriteMatchAllRule: full text search field {field} is already used as an alias for {}",
                            expr.expr
                        )));
                    }
                    None => projection_exprs.push(ProjectionExpr {
                        expr: Arc::new(Column::new(field, index)),
                        alias: field.clone(),
                    }),
                }
            }

            let new_projection = ProjectionExec::try_new(projection_exprs, input)?;
            return Ok(Transformed::new(
                Arc::new(new_projection) as Self::Node,
                true,
                TreeNodeRecursion::Jump,
            ));
        }

        Ok(Transformed::no(plan))
    }

    fn f_up(&mut self, plan: Self::Node) -> Result<Transformed<Self::Node>> {
        if let Some(empty_exec) = plan.downcast_ref::<NewEmptyExec>() {
            let schema = empty_exec.full_schema();
            // used for read field from parquet file, because match_all function do not include
            // the field in argument, so when we rewrite match_all function, we need to add
            // the field to the projection
            let mut parquet_projection = self
                .fst_fields
                .iter()
                .map(|field| schema.index_of(field))
                .collect::<std::result::Result<Vec<_>, _>>()?;
            if let Some(projection) = empty_exec.projection() {
                parquet_projection.extend(projection.iter().copied());
            } else {
                parquet_projection.extend(0..schema.fields().len());
            }
            parquet_projection.sort_unstable();
            parquet_projection.dedup();

            // create new NewEmptyExec with new projection
            let projected_schema = project_schema(&schema, Some(&parquet_projection))?;
            let new_empty_exec = NewEmptyExec::new(
                empty_exec.name(),
                projected_schema,
                Some(&parquet_projection),
                empty_exec.filters(),
                empty_exec.limit(),
                empty_exec.sort_order(),
                empty_exec.full_schema(),
            );

            return Ok(Transformed::new(
                Arc::new(new_empty_exec) as Self::Node,
                true,
                TreeNodeRecursion::Stop,
            ));
        }
        Ok(Transformed::no(plan))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::array::{Array, Int64Array, StringArray, StringViewArray};
    use arrow_schema::DataType;
    use config::get_config;
    use datafusion::{
        arrow::{
            datatypes::{Field, Schema},
            record_batch::RecordBatch,
        },
        assert_batches_eq,
        catalog::MemTable,
        execution::{runtime_env::RuntimeEnvBuilder, session_state::SessionStateBuilder},
        prelude::{SessionConfig, SessionContext},
    };

    use super::*;
    use crate::datafusion::{
        datasource::empty_table::NewEmptyTable, sort_order::FileSortOrder, udf::fulltext::match_all,
    };

    #[test]
    fn test_rewrite_match_physical_new_name() {
        let rule = RewriteMatchPhysical::new(vec![]);
        assert_eq!(rule.name(), "RewriteMatchAllRule");
    }

    #[test]
    fn test_rewrite_match_physical_schema_check() {
        let rule = RewriteMatchPhysical::new(vec![]);
        assert!(rule.schema_check());
    }

    #[test]
    fn test_rewrite_match_physical_new_with_fields() {
        let fields = vec![("col1".to_string(), DataType::Utf8)];
        let rule = RewriteMatchPhysical::new(fields);
        assert_eq!(rule.name(), "RewriteMatchAllRule");
    }

    #[tokio::test]
    async fn test_rewrite_match_physical() {
        let sqls = [(
            "select * from t where match_all('open')",
            vec![
                "+------------+-------------+-------------+",
                "| _timestamp | name        | log         |",
                "+------------+-------------+-------------+",
                "| 1          | open        | o2          |",
                "| 3          | openobserve | openobserve |",
                "+------------+-------------+-------------+",
            ],
        )];

        let schema = if get_config().common.utf8_view_enabled {
            Arc::new(Schema::new(vec![
                Field::new("_timestamp", DataType::Int64, false),
                Field::new("name", DataType::Utf8View, false),
                Field::new("log", DataType::Utf8View, false),
            ]))
        } else {
            Arc::new(Schema::new(vec![
                Field::new("_timestamp", DataType::Int64, false),
                Field::new("name", DataType::Utf8, false),
                Field::new("log", DataType::Utf8, false),
            ]))
        };

        let name_array: Arc<dyn Array> = if get_config().common.utf8_view_enabled {
            Arc::new(StringViewArray::from(vec![
                "open",
                "observe",
                "openobserve",
                "OBserve",
                "oo",
            ]))
        } else {
            Arc::new(StringArray::from(vec![
                "open",
                "observe",
                "openobserve",
                "OBserve",
                "oo",
            ]))
        };

        let log_array: Arc<dyn Array> = if get_config().common.utf8_view_enabled {
            Arc::new(StringViewArray::from(vec![
                "o2",
                "obSERVE",
                "openobserve",
                "o2",
                "oo",
            ]))
        } else {
            Arc::new(StringArray::from(vec![
                "o2",
                "obSERVE",
                "openobserve",
                "o2",
                "oo",
            ]))
        };

        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1, 2, 3, 4, 5])),
                name_array,
                log_array,
            ],
        )
        .unwrap();

        let fields = vec![
            ("name".to_string(), DataType::Utf8),
            ("log".to_string(), DataType::Utf8),
        ];

        let state = SessionStateBuilder::new()
            .with_config(SessionConfig::new())
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_default_features()
            .with_physical_optimizer_rules(vec![Arc::new(RewriteMatchPhysical::new(
                fields.clone(),
            ))])
            .build();
        let ctx = SessionContext::new_with_state(state);
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();
        ctx.register_udf(match_all::MATCH_ALL_UDF.clone());
        ctx.register_udf(match_all::FUZZY_MATCH_ALL_UDF.clone());

        for item in sqls {
            let df = ctx.sql(item.0).await.unwrap();
            let data = df.collect().await.unwrap();
            assert_batches_eq!(item.1, &data);
        }
    }

    #[tokio::test]
    async fn test_column_index_update_with_match_all_and_str_match() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("msg", DataType::Utf8, false),
            Field::new("error", DataType::Utf8, false),
            Field::new("message", DataType::Utf8, false),
        ]));

        let fields = vec![
            ("error".to_string(), DataType::Utf8),
            ("msg".to_string(), DataType::Utf8),
            ("message".to_string(), DataType::Utf8),
        ];

        let state = SessionStateBuilder::new()
            .with_config(SessionConfig::new())
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_default_features()
            .with_physical_optimizer_rules(vec![Arc::new(RewriteMatchPhysical::new(
                fields.clone(),
            ))])
            .build();
        let ctx = SessionContext::new_with_state(state);
        let provider = NewEmptyTable::new("t", schema).with_partitions(8);
        ctx.register_table("t", Arc::new(provider)).unwrap();
        ctx.register_udf(match_all::MATCH_ALL_UDF.clone());
        ctx.register_udf(crate::datafusion::udf::fulltext::str_match::STR_MATCH_UDF.clone());

        let sql =
            "select count(*) from t where match_all('test') and str_match(message, 'success')";
        let plan = ctx.state().create_logical_plan(sql).await.unwrap();
        let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();

        // Verify that all column indices in FilterExec match the input schema
        let _ = physical_plan.apply(&mut |node: &Arc<dyn ExecutionPlan>| -> Result<TreeNodeRecursion> {
            if let Some(filter) = node.downcast_ref::<FilterExec>() {
                let input_schema = filter.input().schema();
                let predicate = filter.predicate();

                // Traverse the predicate expression tree to find all Column references
                let _ = predicate.apply(&mut |expr: &Arc<dyn PhysicalExpr>| -> Result<TreeNodeRecursion> {
                    if let Some(column) = expr.downcast_ref::<Column>() {
                        let column_name = column.name();
                        let column_index = column.index();

                        // Find the expected index in the input schema
                        match input_schema.index_of(column_name) {
                            Ok(expected_index) => {
                                if column_index != expected_index {
                                   panic!("Column '{column_name}' has index {column_index} in filter predicate but should be {expected_index} according to input schema");
                                }
                            }
                            Err(_) => panic!("Column '{column_name}' with index {column_index} not found in input schema"),
                        }
                    }
                    Ok(TreeNodeRecursion::Continue)
                });
            }
            Ok(TreeNodeRecursion::Continue)
        });
    }

    // Assert every column of every ProjectionExec still points at the field with the same name
    // in its input schema.
    fn assert_projection_indices(plan: &Arc<dyn ExecutionPlan>) {
        plan.apply(
            &mut |node: &Arc<dyn ExecutionPlan>| -> Result<TreeNodeRecursion> {
                if let Some(projection) = node.downcast_ref::<ProjectionExec>() {
                    let input_schema = projection.input().schema();
                    for projection_expr in projection.expr() {
                        projection_expr.expr.apply(
                            &mut |expr: &Arc<dyn PhysicalExpr>| -> Result<TreeNodeRecursion> {
                                if let Some(column) = expr.downcast_ref::<Column>() {
                                    assert_eq!(
                                        input_schema.index_of(column.name()).unwrap(),
                                        column.index(),
                                        "column '{}' has a stale index in ProjectionExec",
                                        column.name()
                                    );
                                }
                                Ok(TreeNodeRecursion::Continue)
                            },
                        )?;
                    }
                }
                Ok(TreeNodeRecursion::Continue)
            },
        )
        .unwrap();
    }

    // CSE and other optimizer rules can leave a ProjectionExec between the filter and the
    // datasource. Adding the FST field to the scan shifts the position of the columns the
    // projection reads, so the projection has to be rebuilt with the new indices.
    #[test]
    fn test_projection_between_filter_and_scan() {
        let full_schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("log", DataType::Utf8, false),
            Field::new("msg", DataType::Utf8, false),
            Field::new("source_path", DataType::Utf8, false),
        ]));

        // the scan does not read the FST field yet
        let scan_projection = vec![1usize, 3];
        let scan_schema = project_schema(&full_schema, Some(&scan_projection)).unwrap();
        let scan = Arc::new(NewEmptyExec::new(
            "t",
            scan_schema,
            Some(&scan_projection),
            &[],
            None,
            FileSortOrder::None,
            full_schema,
        )) as Arc<dyn ExecutionPlan>;

        let projection = Arc::new(
            ProjectionExec::try_new(
                vec![
                    ProjectionExpr {
                        expr: Arc::new(Column::new("source_path", 1)),
                        alias: "source_path".to_string(),
                    },
                    ProjectionExpr {
                        expr: Arc::new(Column::new("log", 0)),
                        alias: "__common_expr_1".to_string(),
                    },
                ],
                scan,
            )
            .unwrap(),
        ) as Arc<dyn ExecutionPlan>;

        let predicate = Arc::new(
            ScalarFunctionExpr::try_new(
                Arc::new(match_all::MATCH_ALL_UDF.clone()),
                vec![Arc::new(Literal::new(ScalarValue::Utf8(Some(
                    "test".to_string(),
                ))))],
                projection.schema().as_ref(),
                Arc::new(ConfigOptions::default()),
            )
            .unwrap(),
        ) as Arc<dyn PhysicalExpr>;
        let filter = Arc::new(
            FilterExecBuilder::new(predicate, projection)
                .build()
                .unwrap(),
        ) as Arc<dyn ExecutionPlan>;

        let rule = RewriteMatchPhysical::new(vec![("msg".to_string(), DataType::Utf8)]);
        let optimized = rule.optimize(filter, &ConfigOptions::default()).unwrap();

        // the filter output must not change, otherwise the operators above it read wrong columns
        assert_eq!(
            optimized
                .schema()
                .fields()
                .iter()
                .map(|field| field.name().as_str())
                .collect::<Vec<_>>(),
            vec!["source_path", "__common_expr_1"]
        );
        assert_projection_indices(&optimized);
    }

    // The FST field is added in the middle of the scan projection, which moves the columns the
    // filter reads. Its output schema still has to match the original one.
    #[tokio::test]
    async fn test_filter_output_schema_when_fst_field_reorders_scan() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("msg", DataType::Utf8, false),
            Field::new("source_path", DataType::Utf8, false),
        ]));

        let state = SessionStateBuilder::new()
            .with_config(SessionConfig::new())
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_default_features()
            .with_physical_optimizer_rules(vec![Arc::new(RewriteMatchPhysical::new(vec![(
                "msg".to_string(),
                DataType::Utf8,
            )]))])
            .build();
        let ctx = SessionContext::new_with_state(state);
        let provider = NewEmptyTable::new("t", schema).with_partitions(1);
        ctx.register_table("t", Arc::new(provider)).unwrap();
        ctx.register_udf(match_all::MATCH_ALL_UDF.clone());

        let plan = ctx
            .state()
            .create_logical_plan(
                "SELECT source_path FROM t \
                 WHERE source_path LIKE '%access_log%' AND match_all('test')",
            )
            .await
            .unwrap();
        let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();

        assert_eq!(
            physical_plan
                .schema()
                .fields()
                .iter()
                .map(|field| field.name().as_str())
                .collect::<Vec<_>>(),
            vec!["source_path"]
        );
        assert_projection_indices(&physical_plan);
    }

    #[tokio::test]
    async fn test_plan_has_match_all_only_for_match_all_filters() -> Result<()> {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("message", DataType::Utf8, true),
        ]));
        let ctx = SessionContext::new();
        ctx.register_udf(match_all::MATCH_ALL_UDF.clone());
        ctx.register_udf(match_all::FUZZY_MATCH_ALL_UDF.clone());
        ctx.register_table("logs", Arc::new(NewEmptyTable::new("logs", schema)))?;
        for (sql, expected) in [
            ("SELECT * FROM logs WHERE match_all('timeout')", true),
            (
                "SELECT * FROM logs WHERE fuzzy_match_all('timeout', 1)",
                true,
            ),
            ("SELECT * FROM logs WHERE message LIKE '%timeout%'", false),
            ("SELECT * FROM logs", false),
        ] {
            let plan = ctx.sql(sql).await?.create_physical_plan().await?;
            assert_eq!(plan_has_match_all(&plan), expected, "{sql}");
        }
        Ok(())
    }
}
