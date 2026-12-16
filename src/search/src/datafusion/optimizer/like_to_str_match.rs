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

use std::{collections::HashMap, sync::Arc};

use datafusion::{
    common::{
        Column, Result, TableReference,
        tree_node::{Transformed, TreeNode, TreeNodeRecursion},
    },
    logical_expr::{BinaryExpr, Expr, Like, LogicalPlan, Operator, expr::ScalarFunction, lit},
    optimizer::{OptimizerConfig, OptimizerRule, optimizer::ApplyOrder},
};
use hashbrown::HashSet;

use crate::{
    datafusion::udf::fulltext::str_match::{STR_MATCH_IGNORE_CASE_UDF, STR_MATCH_UDF},
    index::like_substring,
};

/// Rewrites `LIKE '%x%'` (skipping FTS-only fields) and indexed `ILIKE '%x%'` to `str_match`.
#[derive(Debug)]
pub struct RewriteLikeToStrMatch {
    index_fields: HashMap<TableReference, HashSet<String>>,
    fts_only_fields: HashMap<TableReference, HashSet<String>>,
}

impl RewriteLikeToStrMatch {
    pub fn new(
        index_fields: HashMap<TableReference, HashSet<String>>,
        fts_fields: HashMap<TableReference, HashSet<String>>,
    ) -> Self {
        // Skip FTS-only columns so `index_optimizer::fts_like_condition` still sees `LikeExpr`.
        let fts_only_fields = fts_fields
            .into_iter()
            .map(|(table, fields)| {
                let indexed = index_fields.get(&table);
                let fts_only = fields
                    .into_iter()
                    .filter(|field| !indexed.is_some_and(|idx| idx.contains(field)))
                    .collect();
                (table, fts_only)
            })
            .collect();
        Self {
            index_fields,
            fts_only_fields,
        }
    }

    // stays out of NOT: `Not(StrMatch)` on the index also returns rows whose field is NULL
    fn rewrite_predicate(&self, expr: Expr) -> Result<Transformed<Expr>> {
        expr.transform_down(|expr| match &expr {
            Expr::BinaryExpr(BinaryExpr {
                op: Operator::And | Operator::Or,
                ..
            }) => Ok(Transformed::no(expr)),
            Expr::Like(like) => Ok(match self.str_match_for(like) {
                Some(str_match) => Transformed::yes(str_match),
                None => Transformed::no(expr),
            }),
            _ => Ok(Transformed::new(expr, false, TreeNodeRecursion::Jump)),
        })
    }

    fn is_indexed(&self, column: &Column) -> bool {
        column
            .relation
            .as_ref()
            .and_then(|relation| self.index_fields.get(relation))
            .is_some_and(|fields| fields.contains(&column.name))
    }

    fn is_fts_only(&self, column: &Column) -> bool {
        match column.relation.as_ref() {
            Some(relation) => self
                .fts_only_fields
                .get(relation)
                .is_some_and(|fields| fields.contains(&column.name)),
            None => self
                .fts_only_fields
                .values()
                .any(|fields| fields.contains(&column.name)),
        }
    }

    fn str_match_for(&self, like: &Like) -> Option<Expr> {
        if like.negated || like.escape_char.is_some() {
            return None;
        }
        let Expr::Column(column) = like.expr.as_ref() else {
            return None;
        };
        let Expr::Literal(pattern, _) = like.pattern.as_ref() else {
            return None;
        };
        let value = like_substring(pattern.try_as_str().flatten()?)?;
        if like.case_insensitive {
            // Keep non-indexed ILIKE on DataFusion so Unicode case folding matches native ILIKE.
            if !value.is_ascii() || !self.is_indexed(column) {
                return None;
            }
        } else if self.is_fts_only(column) {
            return None;
        }
        let udf = if like.case_insensitive {
            STR_MATCH_IGNORE_CASE_UDF.clone()
        } else {
            STR_MATCH_UDF.clone()
        };
        let args = vec![Expr::Column(column.clone()), lit(value)];
        Some(Expr::ScalarFunction(ScalarFunction::new_udf(
            Arc::new(udf),
            args,
        )))
    }
}

impl OptimizerRule for RewriteLikeToStrMatch {
    fn name(&self) -> &str {
        "rewrite_like_to_str_match"
    }

    fn apply_order(&self) -> Option<ApplyOrder> {
        Some(ApplyOrder::BottomUp)
    }

    fn rewrite(
        &self,
        plan: LogicalPlan,
        _config: &dyn OptimizerConfig,
    ) -> Result<Transformed<LogicalPlan>> {
        match plan {
            LogicalPlan::Filter(_) | LogicalPlan::TableScan(_) => {
                plan.map_expressions(|expr| self.rewrite_predicate(expr))
            }
            _ => Ok(Transformed::no(plan)),
        }
    }
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{ArrayRef, LargeStringArray, RecordBatch, StringArray, StringViewArray},
        util::pretty::pretty_format_batches,
    };
    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{
        datasource::MemTable,
        execution::SessionStateBuilder,
        optimizer::{push_down_filter::PushDownFilter, simplify_expressions::SimplifyExpressions},
        prelude::SessionContext,
    };

    use super::*;

    fn register_table(ctx: &SessionContext) {
        let schema = Arc::new(Schema::new(vec![
            Field::new("name", DataType::Utf8, true),
            Field::new("view", DataType::Utf8View, true),
            Field::new("large", DataType::LargeUtf8, true),
            Field::new("message", DataType::Utf8, true),
            Field::new("note", DataType::Utf8, true),
        ]));
        let rows = [
            Some("auth-gw"),
            Some("AUTH"),
            Some("Auth é"),
            Some("billing"),
            Some("a_b"),
            Some("ſervice"),
            Some("İstanbul"),
            Some(""),
            None,
        ];
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from_iter(rows)) as ArrayRef,
                Arc::new(StringViewArray::from_iter(rows)),
                Arc::new(LargeStringArray::from_iter(rows)),
                Arc::new(StringArray::from_iter(rows)),
                Arc::new(StringArray::from_iter(rows)),
            ],
        )
        .unwrap();
        let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(table)).unwrap();
    }

    fn context_with_rule() -> SessionContext {
        let index_fields = HashMap::from([(
            TableReference::from("t"),
            HashSet::from(["name".to_string(), "view".to_string(), "large".to_string()]),
        )]);
        let fts_fields = HashMap::from([(
            TableReference::from("t"),
            HashSet::from(["message".to_string(), "name".to_string()]),
        )]);
        let state = SessionStateBuilder::new()
            .with_default_features()
            .with_optimizer_rules(vec![
                Arc::new(SimplifyExpressions::new()),
                Arc::new(PushDownFilter::new()),
                Arc::new(RewriteLikeToStrMatch::new(index_fields, fts_fields)),
            ])
            .build();
        let ctx = SessionContext::new_with_state(state);
        register_table(&ctx);
        ctx
    }

    async fn optimized_plan(ctx: &SessionContext, sql: &str) -> String {
        let plan = ctx.state().create_logical_plan(sql).await.unwrap();
        ctx.state()
            .optimize(&plan)
            .unwrap()
            .display_indent()
            .to_string()
    }

    #[tokio::test]
    async fn test_rewrites_positive_like_on_indexed_and_non_indexed_fields() {
        let ctx = context_with_rule();
        for predicate in [
            "name LIKE '%auth%'",
            "name ILIKE '%AUTH%'",
            "name LIKE '%é%'",
            "name LIKE '%auth-gw%'",
            "view LIKE '%auth%'",
            "large ILIKE '%auth%'",
            "note LIKE '%auth%'",
            "name LIKE '%auth%' OR note LIKE '%bill%'",
            "name ILIKE '%auth%' AND note LIKE '%gw%'",
        ] {
            let sql = format!("SELECT * FROM t WHERE {predicate}");
            let plan = optimized_plan(&ctx, &sql).await;
            assert!(plan.contains("str_match"), "{predicate}\n{plan}");
            assert!(!plan.contains("LIKE"), "{predicate}\n{plan}");
            assert!(!plan.contains("CAST"), "{predicate}\n{plan}");
        }
        let plan = optimized_plan(&ctx, "SELECT * FROM t AS a WHERE a.name LIKE '%auth%'").await;
        assert!(plan.contains("str_match"), "{plan}");
    }

    #[tokio::test]
    async fn test_preserves_like_on_fts_only_column_while_rewriting_non_indexed() {
        let ctx = context_with_rule();
        for predicate in ["message LIKE '%error%'", "message ILIKE '%error%'"] {
            let sql = format!("SELECT * FROM t WHERE {predicate}");
            let plan = optimized_plan(&ctx, &sql).await;
            assert!(plan.contains("LIKE"), "{predicate}\n{plan}");
            assert!(!plan.contains("str_match"), "{predicate}\n{plan}");
        }

        let sql = "SELECT * FROM t WHERE message LIKE '%error%' AND note LIKE '%auth%'";
        let plan = optimized_plan(&ctx, sql).await;
        assert!(plan.contains("message LIKE"), "{plan}");
        assert!(plan.contains("str_match(t.note"), "{plan}");
    }

    #[tokio::test]
    async fn test_keeps_like_that_str_match_can_not_replace() {
        let ctx = context_with_rule();
        for predicate in [
            "message LIKE '%auth%'",
            "name NOT LIKE '%auth%'",
            "note ILIKE '%BILL%'",
            "note NOT ILIKE '%auth%'",
            "NOT (name LIKE '%auth%')",
            "name ILIKE '%é%'",
            "note ILIKE '%é%'",
            "name LIKE 'auth%'",
            "name LIKE '%auth'",
            "name LIKE '%a_b%'",
            "note LIKE '%a_b%'",
            "name LIKE '%a%b%'",
            r"name LIKE '%a\_b%'",
            r"note LIKE '%a\%b%'",
            "name LIKE '%a$_b%' ESCAPE '$'",
            "name LIKE note",
            "CASE WHEN name LIKE '%auth%' THEN true ELSE false END",
        ] {
            let sql = format!("SELECT * FROM t WHERE {predicate}");
            let plan = optimized_plan(&ctx, &sql).await;
            assert!(plan.contains("LIKE"), "{predicate}\n{plan}");
            assert!(!plan.contains("str_match"), "{predicate}\n{plan}");
        }
        // DataFusion folds `LIKE '%%'` before this rule; assert both the plan and direct rule skip
        // it.
        let plan = optimized_plan(&ctx, "SELECT * FROM t WHERE name LIKE '%%'").await;
        assert!(!plan.contains("str_match"), "{plan}");
        let empty_like = Like::new(
            false,
            Box::new(datafusion::prelude::col("name")),
            Box::new(lit("%%")),
            None,
            false,
        );
        let rule = RewriteLikeToStrMatch::new(HashMap::new(), HashMap::new());
        assert!(rule.str_match_for(&empty_like).is_none());

        let plan = optimized_plan(&ctx, "SELECT name LIKE '%auth%' FROM t").await;
        assert!(!plan.contains("str_match"), "{plan}");
    }

    #[tokio::test]
    async fn test_rewrites_only_pure_substring_branch_in_mixed_or() {
        let ctx = context_with_rule();
        let sql = "SELECT * FROM t WHERE name ILIKE '%auth%' OR note LIKE '%a_b%'";
        let plan = optimized_plan(&ctx, sql).await;
        assert!(plan.contains("str_match_ignore_case"), "{plan}");
        assert!(plan.contains("note LIKE"), "{plan}");
    }

    #[tokio::test]
    async fn test_non_indexed_ilike_preserves_unicode_semantics() {
        let rewritten = context_with_rule();
        let original = SessionContext::new();
        register_table(&original);
        for predicate in ["note ILIKE '%s%'", "note ILIKE '%i%'"] {
            let sql = format!("SELECT note FROM t WHERE {predicate} ORDER BY note");
            let plan = optimized_plan(&rewritten, &sql).await;
            assert!(plan.contains("ILIKE"), "{predicate}\n{plan}");
            assert!(!plan.contains("str_match"), "{predicate}\n{plan}");
            let expected = original.sql(&sql).await.unwrap().collect().await.unwrap();
            let actual = rewritten.sql(&sql).await.unwrap().collect().await.unwrap();
            assert_eq!(
                pretty_format_batches(&actual).unwrap().to_string(),
                pretty_format_batches(&expected).unwrap().to_string(),
                "{predicate}"
            );
        }
    }

    #[tokio::test]
    async fn test_rewrite_returns_the_same_rows_as_like() {
        let rewritten = context_with_rule();
        let original = SessionContext::new();
        register_table(&original);
        for column in ["name", "view", "large", "message", "note"] {
            for predicate in [
                format!("{column} LIKE '%Auth%'"),
                format!("{column} LIKE '%a_b%'"),
                format!("{column} LIKE '%é%'"),
                format!("{column} ILIKE '%AUTH%'"),
                format!("{column} ILIKE '%gw%' OR {column} LIKE '%bill%'"),
                format!("{column} LIKE '%Auth%' AND {column} ILIKE '%é%'"),
                format!("({column} LIKE '%Auth%') IS NULL"),
            ] {
                let sql = format!("SELECT message FROM t WHERE {predicate} ORDER BY message");
                let expected = original.sql(&sql).await.unwrap().collect().await.unwrap();
                let actual = rewritten.sql(&sql).await.unwrap().collect().await.unwrap();
                assert_eq!(
                    pretty_format_batches(&actual).unwrap().to_string(),
                    pretty_format_batches(&expected).unwrap().to_string(),
                    "{predicate}"
                );
            }
        }
    }
}
