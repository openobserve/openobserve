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

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use arrow_schema::{DataType, Schema};
use config::tantivy::tokenizer::o2_collect_search_tokens;
use datafusion::{
    common::{
        Result,
        tree_node::{
            Transformed, TransformedResult, TreeNode, TreeNodeRecursion, TreeNodeRewriter,
        },
    },
    config::ConfigOptions,
    logical_expr::Operator,
    physical_expr::{ScalarFunctionExpr, conjunction, split_conjunction},
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{
        ExecutionPlan, PhysicalExpr,
        expressions::{BinaryExpr, CastExpr, Column, InListExpr, LikeExpr, NotExpr},
        filter::{FilterExec, FilterExecBuilder},
        limit::LocalLimitExec,
        projection::ProjectionExec,
    },
};
use hashbrown::HashSet;
use parking_lot::Mutex;

use crate::{
    datafusion::{
        physical_optimizer::utils::{extract_string_literal, get_column_name, is_value},
        udf::{
            MATCH_FIELD_IGNORE_CASE_UDF_NAME, MATCH_FIELD_UDF_NAME, STR_MATCH_UDF_IGNORE_CASE_NAME,
            STR_MATCH_UDF_NAME,
            fulltext::match_all::{FUZZY_MATCH_ALL_UDF_NAME, MATCH_ALL_UDF_NAME},
        },
    },
    index::{Condition, IndexCondition, like_contains_term},
};

#[derive(Default, Debug)]
pub struct IndexRule {
    index_fields: HashSet<String>,
    /// FTS fields whose terms `_all` holds for every file, so their LIKE can use the index.
    like_fts_fields: HashSet<String>,
    /// FTS fields `match_all` searches; the conditions this rule builds carry them.
    fts_fields: Vec<String>,
    index_condition: Arc<Mutex<Option<IndexCondition>>>,
    // this set to true when all filter can be extract to index condition
    pub can_optimize: Arc<AtomicBool>,
    match_all: bool,
}

impl IndexRule {
    pub fn new(
        index_fields: HashSet<String>,
        like_fts_fields: HashSet<String>,
        fts_fields: Vec<String>,
        index_condition: Arc<Mutex<Option<IndexCondition>>>,
    ) -> Self {
        Self {
            index_fields,
            like_fts_fields,
            fts_fields,
            index_condition,
            can_optimize: Arc::new(AtomicBool::new(false)),
            match_all: true,
        }
    }

    /// `match_all` reads the combined FTS terms, which hold raw values of redacted fields.
    pub fn without_match_all(mut self) -> Self {
        self.match_all = false;
        self
    }

    pub fn can_optimize(&self) -> bool {
        self.can_optimize.load(Ordering::Relaxed)
    }
}

impl PhysicalOptimizerRule for IndexRule {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        _config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        if !config::get_config().search.inverted_index_enabled {
            return Ok(plan);
        }

        let mut rewriter = IndexOptimizer::new(
            self.index_fields.clone(),
            self.like_fts_fields.clone(),
            self.fts_fields.clone(),
            self.index_condition.clone(),
        );
        rewriter.match_all = self.match_all;
        let plan = plan.rewrite(&mut rewriter).data()?;

        // If no filter was found at all (e.g., SELECT count(*) FROM table),
        // and optimizer is enabled, we can still optimize
        if !rewriter.has_filter && rewriter.optimizer_enabled {
            rewriter.can_optimize = true;
        }

        // if all filter can be used in index, we can
        // use index optimizer rule to optimize the query
        if self.index_condition.lock().is_none() && rewriter.can_optimize {
            *self.index_condition.lock() = Some(IndexCondition {
                conditions: vec![Condition::All()],
                fts_fields: self.fts_fields.clone(),
            });
        }

        // set can_optimize to the index_rule
        self.can_optimize
            .store(rewriter.can_optimize, Ordering::Relaxed);

        Ok(plan)
    }

    fn name(&self) -> &str {
        "IndexConditionRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

struct IndexOptimizer {
    index_fields: HashSet<String>,
    like_fts_fields: HashSet<String>,
    fts_fields: Vec<String>,
    index_condition: Arc<Mutex<Option<IndexCondition>>>,
    // set to true when all filter can be extract to index condition
    can_optimize: bool,
    // set to true when the plan contains a FilterExec
    has_filter: bool,
    is_remove_filter: bool,
    optimizer_enabled: bool,
    match_all: bool,
}

impl IndexOptimizer {
    pub fn new(
        index_fields: HashSet<String>,
        like_fts_fields: HashSet<String>,
        fts_fields: Vec<String>,
        index_condition: Arc<Mutex<Option<IndexCondition>>>,
    ) -> Self {
        Self {
            index_fields,
            like_fts_fields,
            fts_fields,
            index_condition,
            can_optimize: false,
            has_filter: false,
            is_remove_filter: config::get_config()
                .search
                .feature_query_remove_filter_with_index,
            optimizer_enabled: config::get_config()
                .search
                .inverted_index_count_optimizer_enabled,
            match_all: true,
        }
    }

    #[cfg(test)]
    fn new_with_config(
        index_fields: HashSet<String>,
        like_fts_fields: HashSet<String>,
        index_condition: Arc<Mutex<Option<IndexCondition>>>,
        is_remove_filter: bool,
        optimizer_enabled: bool,
    ) -> Self {
        Self {
            index_fields,
            like_fts_fields,
            fts_fields: Vec::new(),
            index_condition,
            can_optimize: false,
            has_filter: false,
            is_remove_filter,
            optimizer_enabled,
            match_all: true,
        }
    }
}

impl TreeNodeRewriter for IndexOptimizer {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_up(&mut self, node: Self::Node) -> Result<Transformed<Self::Node>> {
        if let Some(filter) = node.downcast_ref::<FilterExec>() {
            self.has_filter = true;
            let schema = filter.input().schema();
            let mut index_conditions = IndexCondition::new(self.fts_fields.clone());
            let mut other_conditions = Vec::new();
            for expr in split_conjunction(filter.predicate()) {
                if is_expr_valid_for_index(
                    expr,
                    schema.as_ref(),
                    &self.index_fields,
                    self.match_all,
                ) {
                    let condition = Condition::from_physical_expr(expr);
                    index_conditions.add_condition(condition);
                } else if let Some(condition) = fts_like_condition(expr, &self.like_fts_fields) {
                    // `_all` only narrows the candidates, so the LIKE has to stay in the plan
                    other_conditions.push(expr.clone());
                    index_conditions.add_condition(condition);
                } else {
                    other_conditions.push(expr.clone());
                }
            }

            // check if we can remove the filter
            let is_remove_filter = self.is_remove_filter || index_conditions.can_remove_filter();

            // set the index condition
            if !index_conditions.is_empty() {
                *self.index_condition.lock() = Some(index_conditions);
            }

            if is_remove_filter {
                // the scan applies the request range, so a filter left here came from the SQL
                if self.optimizer_enabled && other_conditions.is_empty() {
                    self.can_optimize = true;
                }
                let plan = construct_filter_exec(filter, other_conditions)?;
                return Ok(Transformed::new(plan, true, TreeNodeRecursion::Stop));
            } else {
                return Ok(Transformed::new(node, false, TreeNodeRecursion::Stop));
            }
        }
        Ok(Transformed::no(node))
    }
}

fn construct_filter_exec(
    filter: &FilterExec,
    exprs: Vec<Arc<dyn PhysicalExpr>>,
) -> Result<Arc<dyn ExecutionPlan>> {
    if exprs.is_empty() {
        let mut plan = match filter.projection() {
            Some(projection_indices) => {
                let filter_child_schema = filter.input().schema();
                let proj_exprs = projection_indices
                    .iter()
                    .map(|p| {
                        let field = filter_child_schema.field(*p).clone();
                        (
                            Arc::new(Column::new(field.name(), *p)) as Arc<dyn PhysicalExpr>,
                            field.name().to_string(),
                        )
                    })
                    .collect::<Vec<_>>();
                Arc::new(ProjectionExec::try_new(proj_exprs, filter.input().clone())?)
            }
            None => filter.input().clone(),
        };
        if let Some(fetch) = filter.fetch() {
            plan = Arc::new(LocalLimitExec::new(plan, fetch));
        }
        Ok(plan)
    } else {
        // TODO: remove the unused column after extract index condition
        let plan = FilterExecBuilder::new(conjunction(exprs), filter.input().clone())
            .apply_projection_by_ref(filter.projection().as_ref())?
            .with_fetch(filter.fetch())
            .build()?;
        Ok(Arc::new(plan))
    }
}

// Check if the expression is valid for the index.
fn is_expr_valid_for_index(
    expr: &Arc<dyn PhysicalExpr>,
    schema: &Schema,
    index_fields: &HashSet<String>,
    match_all: bool,
) -> bool {
    if let Some(expr) = expr.downcast_ref::<BinaryExpr>() {
        match expr.op() {
            Operator::Eq | Operator::NotEq => {
                let column = if is_value(expr.left()) && is_index_column(expr.right(), schema) {
                    get_column_name(expr.right())
                } else if is_value(expr.right()) && is_index_column(expr.left(), schema) {
                    get_column_name(expr.left())
                } else {
                    return false;
                };

                if !index_fields.contains(column) {
                    return false;
                }
            }
            Operator::And | Operator::Or => {
                return is_expr_valid_for_index(expr.left(), schema, index_fields, match_all)
                    && is_expr_valid_for_index(expr.right(), schema, index_fields, match_all);
            }
            _ => return false,
        }
    } else if let Some(expr) = expr.downcast_ref::<InListExpr>() {
        if !is_index_column(expr.expr(), schema)
            || !index_fields.contains(get_column_name(expr.expr()))
        {
            return false;
        }

        for value in expr.list() {
            if !is_value(value) {
                return false;
            }
        }
    } else if let Some(expr) = expr.downcast_ref::<ScalarFunctionExpr>() {
        let name = expr.name();
        return match name {
            MATCH_ALL_UDF_NAME => {
                match_all
                    && expr.args().len() == 1
                    && extract_string_literal(&expr.args()[0])
                        .map(|s| !o2_collect_search_tokens(&s).is_empty())
                        .unwrap_or(false)
            }
            FUZZY_MATCH_ALL_UDF_NAME => match_all && expr.args().len() == 2,
            STR_MATCH_UDF_NAME
            | STR_MATCH_UDF_IGNORE_CASE_NAME
            | MATCH_FIELD_UDF_NAME
            | MATCH_FIELD_IGNORE_CASE_UDF_NAME => {
                // building the index condition panics on a needle that is not a non-null string
                expr.args().len() == 2
                    && is_index_column(&expr.args()[0], schema)
                    && index_fields.contains(get_column_name(&expr.args()[0]))
                    && extract_string_literal(&expr.args()[1]).is_ok()
            }
            _ => false,
        };
    } else if let Some(expr) = expr.downcast_ref::<NotExpr>() {
        return is_expr_valid_for_index(expr.arg(), schema, index_fields, match_all);
    } else {
        return false;
    }
    true
}

fn is_index_column(expr: &Arc<dyn PhysicalExpr>, schema: &Schema) -> bool {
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

// only `col [I]LIKE '%x%'` on a plain column, since the index stores the uncast value
fn fts_like_condition(
    expr: &Arc<dyn PhysicalExpr>,
    fts_fields: &HashSet<String>,
) -> Option<Condition> {
    let like = expr.downcast_ref::<LikeExpr>()?;
    if like.negated()
        || !config::get_config()
            .search
            .inverted_index_like_optimizer_enabled
    {
        return None;
    }
    let field = like.expr().downcast_ref::<Column>()?.name();
    if !fts_fields.contains(field) {
        return None;
    }
    let pattern = extract_string_literal(like.pattern()).ok()?;
    let value = like_contains_term(&pattern)?.to_string();
    Some(Condition::Like {
        field: field.to_string(),
        value,
    })
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::array::{Int32Array, Int64Array, RecordBatch, StringArray};
    use arrow_schema::{DataType, Field, FieldRef, Schema};
    use datafusion::{
        catalog::MemTable,
        logical_expr::Operator,
        physical_expr::{
            PhysicalExpr,
            expressions::{BinaryExpr, Column, Literal},
        },
        physical_optimizer::PhysicalOptimizerRule,
        physical_plan::displayable,
        prelude::SessionContext,
        scalar::ScalarValue,
    };

    use super::{is_expr_valid_for_index, *};
    use crate::{
        datafusion::udf::fulltext::{
            match_all::{self, MATCH_ALL_UDF},
            str_match::{self, STR_MATCH_UDF},
        },
        index::Condition,
    };

    fn eq(left: Arc<dyn PhysicalExpr>, right: Arc<dyn PhysicalExpr>) -> Arc<dyn PhysicalExpr> {
        Arc::new(BinaryExpr::new(left, Operator::Eq, right))
    }

    fn ne(left: Arc<dyn PhysicalExpr>, right: Arc<dyn PhysicalExpr>) -> Arc<dyn PhysicalExpr> {
        Arc::new(BinaryExpr::new(left, Operator::NotEq, right))
    }

    fn gt(left: Arc<dyn PhysicalExpr>, right: Arc<dyn PhysicalExpr>) -> Arc<dyn PhysicalExpr> {
        Arc::new(BinaryExpr::new(left, Operator::Gt, right))
    }

    fn column(name: &str) -> Arc<dyn PhysicalExpr> {
        Arc::new(Column::new(name, 0))
    }

    fn literal(value: &str) -> Arc<dyn PhysicalExpr> {
        Arc::new(Literal::new(ScalarValue::Utf8(Some(value.to_string()))))
    }

    fn and(left: Arc<dyn PhysicalExpr>, right: Arc<dyn PhysicalExpr>) -> Arc<dyn PhysicalExpr> {
        Arc::new(BinaryExpr::new(left, Operator::And, right))
    }

    fn or(left: Arc<dyn PhysicalExpr>, right: Arc<dyn PhysicalExpr>) -> Arc<dyn PhysicalExpr> {
        Arc::new(BinaryExpr::new(left, Operator::Or, right))
    }

    fn not(expr: Arc<dyn PhysicalExpr>) -> Arc<dyn PhysicalExpr> {
        Arc::new(NotExpr::new(expr))
    }

    fn match_all(lit: &str) -> Arc<dyn PhysicalExpr> {
        Arc::new(ScalarFunctionExpr::new(
            MATCH_ALL_UDF_NAME,
            Arc::new(MATCH_ALL_UDF.clone()),
            vec![literal(lit)],
            FieldRef::new(Field::new("name", DataType::Utf8, true)),
            Arc::new(ConfigOptions::default()),
        ))
    }

    fn str_match(field: &str, lit: &str) -> Arc<dyn PhysicalExpr> {
        Arc::new(ScalarFunctionExpr::new(
            STR_MATCH_UDF_NAME,
            Arc::new(STR_MATCH_UDF.clone()),
            vec![column(field), literal(lit)],
            FieldRef::new(Field::new(field, DataType::Utf8, true)),
            Arc::new(ConfigOptions::default()),
        ))
    }

    fn like(field: &str, pattern: &str, negated: bool, ilike: bool) -> Arc<dyn PhysicalExpr> {
        Arc::new(LikeExpr::new(
            negated,
            ilike,
            column(field),
            literal(pattern),
        ))
    }

    fn in_list(field: &str, list: Vec<&str>) -> Arc<dyn PhysicalExpr> {
        Arc::new(
            InListExpr::try_new(
                column(field),
                list.iter().map(|lit| literal(lit)).collect(),
                false,
                &Schema::new(vec![Field::new(field, DataType::Utf8, true)]),
            )
            .unwrap(),
        )
    }

    #[test]
    fn test_is_expr_valid_for_index() {
        let index_fields = HashSet::from(["name".to_string(), "id".to_string()]);
        // PhysicalExpr, is_valid, Condition
        let case = vec![
            // name = 'test'
            (
                eq(column("name"), literal("test")),
                true,
                Some(Condition::Equal("name".to_string(), "test".to_string())),
            ),
            // name > 'test'
            (gt(column("name"), literal("test")), false, None),
            // name = 'bar' and match_all('error')
            (
                and(eq(column("name"), literal("bar")), match_all("error")),
                true,
                Some(Condition::And(vec![
                    Condition::Equal("name".to_string(), "bar".to_string()),
                    Condition::MatchAll("error".to_string()),
                ])),
            ),
            // name = 'bar' or match_all('error')
            (
                or(eq(column("name"), literal("bar")), match_all("error")),
                true,
                Some(Condition::Or(vec![
                    Condition::Equal("name".to_string(), "bar".to_string()),
                    Condition::MatchAll("error".to_string()),
                ])),
            ),
            // not(name = 'bar') and match_all('error') and str_match('name', 'test')
            (
                and(
                    not(eq(column("name"), literal("bar"))),
                    and(match_all("error"), str_match("name", "test")),
                ),
                true,
                Some(Condition::And(vec![
                    Condition::Not(Box::new(Condition::Equal(
                        "name".to_string(),
                        "bar".to_string(),
                    ))),
                    Condition::MatchAll("error".to_string()),
                    Condition::StrMatch("name".to_string(), "test".to_string(), true),
                ])),
            ),
            // name != 'bar' and match_all('error') and str_match('name', 'test')
            (
                and(
                    ne(column("name"), literal("bar")),
                    and(match_all("error"), str_match("name", "test")),
                ),
                true,
                Some(Condition::And(vec![
                    Condition::NotEqual("name".to_string(), "bar".to_string()),
                    Condition::MatchAll("error".to_string()),
                    Condition::StrMatch("name".to_string(), "test".to_string(), true),
                ])),
            ),
            // name in ('bar', 'test') and match_all('error')
            (
                and(in_list("name", vec!["bar", "test"]), match_all("error")),
                true,
                Some(Condition::And(vec![
                    Condition::In(
                        "name".to_string(),
                        vec!["bar".to_string(), "test".to_string()],
                        false,
                    ),
                    Condition::MatchAll("error".to_string()),
                ])),
            ),
            // match_all('c') should be invalid because tokens are empty
            (match_all("c"), false, None),
            // match_all('a') should be invalid because tokens are empty
            (match_all("a"), false, None),
            // status = 'test'
            (eq(column("status"), literal("test")), false, None),
        ];

        let schema = Schema::new(vec![
            Field::new("name", DataType::Utf8, true),
            Field::new("id", DataType::Utf8, true),
            Field::new("status", DataType::Utf8, true),
        ]);
        for (expr, is_valid, condition) in case {
            if is_valid {
                assert!(is_expr_valid_for_index(&expr, &schema, &index_fields, true));
            } else {
                assert!(!is_expr_valid_for_index(
                    &expr,
                    &schema,
                    &index_fields,
                    true
                ));
            }
            if let Some(condition) = condition {
                assert_eq!(Condition::from_physical_expr(&expr), condition);
            }
        }
    }

    #[test]
    fn test_fts_like_condition() {
        let index_fields = HashSet::from(["name".to_string()]);
        let fts_fields = HashSet::from(["message".to_string()]);
        let fts_like = |value: &str| Condition::Like {
            field: "message".to_string(),
            value: value.to_string(),
        };
        let long_term = format!("%{}%", "a".repeat(64));
        let max_term = format!("%{}%", "a".repeat(63));
        let column_pattern: Arc<dyn PhysicalExpr> = Arc::new(LikeExpr::new(
            false,
            false,
            column("message"),
            column("name"),
        ));
        let cases = vec![
            (
                like("message", "%Err42%", false, true),
                Some(fts_like("Err42")),
            ),
            (
                like("message", &max_term, false, false),
                Some(fts_like(&"a".repeat(63))),
            ),
            (like("name", "%open%", false, false), None),
            (like("message", &long_term, false, false), None),
            (like("message", "%e%", false, false), None),
            (like("message", "%auth-gw%", false, false), None),
            (like("message", "err%", false, false), None),
            (like("message", "%err%", true, false), None),
            (like("message", "%err%", true, true), None),
            (like("status", "%err%", false, false), None),
            (column_pattern, None),
            (not(like("message", "%err%", false, false)), None),
            (
                or(
                    eq(column("name"), literal("a")),
                    like("message", "%err%", false, false),
                ),
                None,
            ),
        ];

        let schema = Schema::new(vec![
            Field::new("name", DataType::Utf8, true),
            Field::new("message", DataType::Utf8, true),
            Field::new("status", DataType::Utf8, true),
        ]);
        for (expr, condition) in cases {
            assert_eq!(fts_like_condition(&expr, &fts_fields), condition, "{expr}");
            assert!(
                !is_expr_valid_for_index(&expr, &schema, &index_fields, true),
                "{expr}"
            );
        }
    }

    #[test]
    fn test_fts_like_condition_accepts_every_string_literal_type() {
        let fts_fields = HashSet::from(["message".to_string()]);
        let scalars: [fn(Option<String>) -> ScalarValue; 3] = [
            ScalarValue::Utf8,
            ScalarValue::LargeUtf8,
            ScalarValue::Utf8View,
        ];
        for scalar in scalars {
            for ilike in [false, true] {
                let expr: Arc<dyn PhysicalExpr> = Arc::new(LikeExpr::new(
                    false,
                    ilike,
                    column("message"),
                    Arc::new(Literal::new(scalar(Some("%Err42%".to_string())))),
                ));
                assert_eq!(
                    fts_like_condition(&expr, &fts_fields),
                    Some(Condition::Like {
                        field: "message".to_string(),
                        value: "Err42".to_string(),
                    })
                );
            }
        }
    }

    #[tokio::test]
    async fn test_index_optimizer_like_keeps_fts_filter() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
            Field::new("message", DataType::Utf8, false),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(StringArray::from(vec!["openobserve"])),
                Arc::new(StringArray::from(vec!["an error"])),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new();
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let message_like = Condition::Like {
            field: "message".to_string(),
            value: "error".to_string(),
        };
        // sql, expected conditions, LIKE left in the plan
        let cases = vec![
            (
                "SELECT count(*) FROM t WHERE message LIKE '%error%' AND _timestamp > 1",
                Some(vec![message_like.clone()]),
                "LIKE %error%",
            ),
            (
                "SELECT count(*) FROM t WHERE name ILIKE '%open%' AND _timestamp > 1",
                None,
                "ILIKE %open%",
            ),
            (
                "SELECT count(*) FROM t WHERE name ILIKE '%open%' AND message LIKE '%error%'",
                Some(vec![message_like]),
                "LIKE %error%",
            ),
            (
                "SELECT count(*) FROM t WHERE message NOT LIKE '%error%'",
                None,
                "NOT LIKE %error%",
            ),
            (
                "SELECT count(*) FROM t WHERE message LIKE '%error%' OR name = 'a'",
                None,
                "LIKE %error%",
            ),
            (
                "SELECT count(*) FROM t WHERE name LIKE '%open%' OR name LIKE '%obs%'",
                None,
                "LIKE %open%",
            ),
        ];

        for is_remove_filter in [true, false] {
            for (sql, conditions, kept_like) in cases.clone() {
                let plan = ctx.state().create_logical_plan(sql).await.unwrap();
                let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();
                let index_condition = Arc::new(Mutex::new(None));
                let mut rewriter = IndexOptimizer::new_with_config(
                    HashSet::from(["name".to_string()]),
                    HashSet::from(["message".to_string()]),
                    index_condition.clone(),
                    is_remove_filter,
                    true,
                );
                let plan = physical_plan.rewrite(&mut rewriter).unwrap().data;
                let plan = displayable(plan.as_ref()).indent(false).to_string();

                assert_eq!(
                    index_condition.lock().clone().map(|c| c.conditions),
                    conditions,
                    "{sql}"
                );
                assert!(!rewriter.can_optimize, "{sql}");
                assert!(plan.contains(kept_like), "{sql}\n{plan}");
            }
        }
    }

    #[test]
    fn test_index_rule_name_returns_expected() {
        let rule = IndexRule::new(
            HashSet::new(),
            HashSet::new(),
            Vec::new(),
            Arc::new(parking_lot::Mutex::new(None)),
        );
        assert_eq!(rule.name(), "IndexConditionRule");
    }

    #[test]
    fn test_index_rule_schema_check_returns_true() {
        let rule = IndexRule::new(
            HashSet::new(),
            HashSet::new(),
            Vec::new(),
            Arc::new(parking_lot::Mutex::new(None)),
        );
        assert!(rule.schema_check());
    }

    #[test]
    fn test_index_rule_can_optimize_initial_false() {
        let rule = IndexRule::new(
            HashSet::new(),
            HashSet::new(),
            Vec::new(),
            Arc::new(parking_lot::Mutex::new(None)),
        );
        assert!(!rule.can_optimize());
    }

    #[tokio::test]
    async fn test_index_optimizer_optimizer_enabled() {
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
        ctx.register_udf(match_all::MATCH_ALL_UDF.clone());
        ctx.register_udf(str_match::STR_MATCH_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        // sql, can_optimizer, except_condition
        let cases = vec![
            (
                "SELECT count(*) from t where name = 'openobserve'",
                true,
                Some(IndexCondition {
                    conditions: vec![Condition::Equal(
                        "name".to_string(),
                        "openobserve".to_string(),
                    )],
                    ..Default::default()
                }),
            ),
            (
                "SELECT count(*) from t where name = 'openobserve' or match_all('error')",
                true,
                Some(IndexCondition {
                    conditions: vec![Condition::Or(vec![
                        Condition::Equal("name".to_string(), "openobserve".to_string()),
                        Condition::MatchAll("error".to_string()),
                    ])],
                    ..Default::default()
                }),
            ),
            (
                "SELECT count(*) from t where status = 'openobserve' or match_all('error') and _timestamp > 1715395200000",
                false,
                None,
            ),
            // a _timestamp bound in the SQL stays in the plan, so the index can't answer alone
            (
                "SELECT count(*) from t where name = 'openobserve' and _timestamp > 1715395200000",
                false,
                Some(IndexCondition {
                    conditions: vec![Condition::Equal(
                        "name".to_string(),
                        "openobserve".to_string(),
                    )],
                    ..Default::default()
                }),
            ),
        ];

        for (sql, can_optimizer, except_condition) in cases {
            let plan = ctx.state().create_logical_plan(sql).await.unwrap();
            let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();
            let index_fields = HashSet::from(["name".to_string(), "id".to_string()]);
            let index_condition = Arc::new(Mutex::new(None));
            let is_remove_filter = true;
            let optimizer_enabled = true;
            let mut rewriter = IndexOptimizer::new_with_config(
                index_fields,
                HashSet::new(),
                index_condition.clone(),
                is_remove_filter,
                optimizer_enabled,
            );
            let _physical_plan = physical_plan.rewrite(&mut rewriter).unwrap().data;

            assert_eq!(index_condition.lock().clone(), except_condition);
            assert_eq!(rewriter.can_optimize, can_optimizer);
        }
    }

    #[tokio::test]
    async fn test_index_optimizer_remove_filter_disabled() {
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
        ctx.register_udf(match_all::MATCH_ALL_UDF.clone());
        ctx.register_udf(str_match::STR_MATCH_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        // sql, can_optimizer, except_condition
        let cases = vec![
            (
                "SELECT count(*) from t where name = 'openobserve'",
                true,
                Some(IndexCondition {
                    conditions: vec![Condition::Equal(
                        "name".to_string(),
                        "openobserve".to_string(),
                    )],
                    ..Default::default()
                }),
            ),
            (
                "SELECT count(*) from t where name = 'openobserve' or match_all('error')",
                true,
                Some(IndexCondition {
                    conditions: vec![Condition::Or(vec![
                        Condition::Equal("name".to_string(), "openobserve".to_string()),
                        Condition::MatchAll("error".to_string()),
                    ])],
                    ..Default::default()
                }),
            ),
            (
                "SELECT count(*) from t where _timestamp > 1715395200000",
                false,
                None,
            ),
            (
                "SELECT count(*) from t where match_all('response node') and _timestamp > 1715395200000",
                false,
                Some(IndexCondition {
                    conditions: vec![Condition::MatchAll("response node".to_string())],
                    ..Default::default()
                }),
            ),
        ];

        for (sql, can_optimizer, except_condition) in cases {
            let plan = ctx.state().create_logical_plan(sql).await.unwrap();
            let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();
            let index_fields = HashSet::from(["name".to_string(), "id".to_string()]);
            let index_condition = Arc::new(Mutex::new(None));
            let is_remove_filter = false;
            let optimizer_enabled = true;
            let mut rewriter = IndexOptimizer::new_with_config(
                index_fields,
                HashSet::new(),
                index_condition.clone(),
                is_remove_filter,
                optimizer_enabled,
            );
            let _physical_plan = physical_plan.rewrite(&mut rewriter).unwrap().data;

            assert_eq!(index_condition.lock().clone(), except_condition);
            assert_eq!(rewriter.can_optimize, can_optimizer);
        }
    }

    #[tokio::test]
    async fn test_index_optimizer_no_filter_count_star() {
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
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        // sql, optimizer_enabled, can_optimize, expected_condition
        let cases = vec![
            // SELECT count(*) with no filter should be optimizable
            (
                "SELECT count(*) from t",
                true,
                true,
                Some(IndexCondition {
                    conditions: vec![Condition::All()],
                    ..Default::default()
                }),
            ),
            // SELECT count(*) with no filter but optimizer disabled
            ("SELECT count(*) from t", false, false, None),
        ];

        for (sql, optimizer_enabled, expected_can_optimize, expected_condition) in cases {
            let plan = ctx.state().create_logical_plan(sql).await.unwrap();
            let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();
            let index_fields = HashSet::from(["name".to_string(), "id".to_string()]);
            let index_condition = Arc::new(Mutex::new(None));
            let mut rewriter = IndexOptimizer::new_with_config(
                index_fields,
                HashSet::new(),
                index_condition.clone(),
                false,
                optimizer_enabled,
            );
            let _physical_plan = physical_plan.rewrite(&mut rewriter).unwrap().data;

            // Apply the same post-rewrite logic as IndexRule::optimize
            if !rewriter.has_filter && rewriter.optimizer_enabled {
                rewriter.can_optimize = true;
            }
            if index_condition.lock().is_none() && rewriter.can_optimize {
                *index_condition.lock() = Some(IndexCondition {
                    conditions: vec![Condition::All()],
                    ..Default::default()
                });
            }

            assert_eq!(
                index_condition.lock().clone(),
                expected_condition,
                "Failed for sql: {}",
                sql
            );
            assert_eq!(
                rewriter.can_optimize, expected_can_optimize,
                "Failed for sql: {}",
                sql
            );
        }
    }

    #[tokio::test]
    async fn test_index_optimizer_skips_str_match_without_a_string_literal_needle() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("name", DataType::Utf8, true),
            Field::new("id", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(StringArray::from(vec!["openobserve"])),
                Arc::new(StringArray::from(vec!["open"])),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(str_match::STR_MATCH_UDF.clone());
        ctx.register_udf(str_match::STR_MATCH_IGNORE_CASE_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        for sql in [
            "SELECT count(*) FROM t WHERE str_match(name, NULL)",
            "SELECT count(*) FROM t WHERE str_match_ignore_case(name, NULL)",
            "SELECT count(*) FROM t WHERE str_match(name, id)",
        ] {
            let plan = ctx.state().create_logical_plan(sql).await.unwrap();
            let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();
            let index_condition = Arc::new(Mutex::new(None));
            let mut rewriter = IndexOptimizer::new_with_config(
                HashSet::from(["name".to_string(), "id".to_string()]),
                HashSet::new(),
                index_condition.clone(),
                true,
                true,
            );
            let _physical_plan = physical_plan.rewrite(&mut rewriter).unwrap().data;

            assert_eq!(index_condition.lock().clone(), None, "{sql}");
            assert!(!rewriter.can_optimize, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_index_optimizer_rejects_non_byte_preserving_casts_in_eq_in_and_cross_field_or() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("user_id", DataType::Utf8, true),
            Field::new("trace_id", DataType::Utf8, true),
            Field::new("code", DataType::Int32, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![1])),
                Arc::new(StringArray::from(vec!["007"])),
                Arc::new(StringArray::from(vec!["t-other"])),
                Arc::new(Int32Array::from(vec![7])),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(str_match::STR_MATCH_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let index_fields = HashSet::from([
            "user_id".to_string(),
            "trace_id".to_string(),
            "code".to_string(),
        ]);
        for sql in [
            "SELECT count(*) FROM t WHERE CAST(user_id AS BIGINT) = 7 OR trace_id = 'x'",
            "SELECT count(*) FROM t WHERE CAST(user_id AS BIGINT) IN (7, 8)",
            "SELECT count(*) FROM t WHERE CAST(code AS BIGINT) = 7",
            "SELECT count(*) FROM t WHERE str_match(CAST(code AS VARCHAR), '7')",
            "SELECT count(*) FROM t WHERE str_match(code, '7')",
        ] {
            let plan = ctx.state().create_logical_plan(sql).await.unwrap();
            let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();
            let index_condition = Arc::new(Mutex::new(None));
            let mut rewriter = IndexOptimizer::new_with_config(
                index_fields.clone(),
                HashSet::new(),
                index_condition.clone(),
                true,
                true,
            );
            let _ = physical_plan.rewrite(&mut rewriter).unwrap().data;
            assert_eq!(index_condition.lock().clone(), None, "{sql}");
            assert!(!rewriter.can_optimize, "{sql}");
        }

        let sql = "SELECT count(*) FROM t WHERE CAST(user_id AS VARCHAR) = '007' OR trace_id = 'x'";
        let plan = ctx.state().create_logical_plan(sql).await.unwrap();
        let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();
        let index_condition = Arc::new(Mutex::new(None));
        let mut rewriter = IndexOptimizer::new_with_config(
            index_fields.clone(),
            HashSet::new(),
            index_condition.clone(),
            false,
            true,
        );
        let _ = physical_plan.rewrite(&mut rewriter).unwrap().data;
        assert_eq!(
            index_condition.lock().clone(),
            Some(IndexCondition {
                conditions: vec![Condition::Or(vec![
                    Condition::Equal("user_id".to_string(), "007".to_string()),
                    Condition::Equal("trace_id".to_string(), "x".to_string()),
                ])],
                ..Default::default()
            })
        );

        let sql = "SELECT count(*) FROM t WHERE str_match(CAST(user_id AS VARCHAR), '007')";
        let plan = ctx.state().create_logical_plan(sql).await.unwrap();
        let physical_plan = ctx.state().create_physical_plan(&plan).await.unwrap();
        let index_condition = Arc::new(Mutex::new(None));
        let mut rewriter = IndexOptimizer::new_with_config(
            index_fields,
            HashSet::new(),
            index_condition.clone(),
            false,
            true,
        );
        let _ = physical_plan.rewrite(&mut rewriter).unwrap().data;
        assert_eq!(
            index_condition.lock().clone(),
            Some(IndexCondition {
                conditions: vec![Condition::StrMatch(
                    "user_id".to_string(),
                    "007".to_string(),
                    true
                )],
                ..Default::default()
            })
        );
    }
}
