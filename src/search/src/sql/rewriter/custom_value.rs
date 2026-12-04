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

use std::ops::ControlFlow;

use sqlparser::{
    ast::{
        BinaryOperator, Expr, Function, FunctionArg, FunctionArgExpr, FunctionArgumentList,
        FunctionArguments, Ident, ObjectName, ObjectNamePart, Value, ValueWithSpan, VisitorMut,
    },
    tokenizer::Span,
};

use crate::datafusion::udf::STR_MATCH_UDF_NAME;

/// The suffix the dashboard UI appends to a variable value typed in instead of picked.
const CUSTOM_VALUE_SUFFIX: &str = "::_o2_custom";

/// Turns `field = 'v::_o2_custom'` and `field IN ('v::_o2_custom')` into `str_match(field, 'v')`.
pub struct CustomValueVisitor {}

impl Default for CustomValueVisitor {
    fn default() -> Self {
        Self::new()
    }
}

impl CustomValueVisitor {
    pub fn new() -> Self {
        Self {}
    }
}

impl VisitorMut for CustomValueVisitor {
    type Break = ();

    fn pre_visit_expr(&mut self, expr: &mut Expr) -> ControlFlow<Self::Break> {
        if let Some((field, value)) = custom_value_comparison(expr) {
            *expr = str_match(field, value);
        }
        ControlFlow::Continue(())
    }
}

/// The compared field and the typed-in value, when `expr` compares a field with a custom value.
fn custom_value_comparison(expr: &Expr) -> Option<(Expr, String)> {
    match expr {
        Expr::BinaryOp {
            left,
            op: BinaryOperator::Eq,
            right,
        } => custom_value(right)
            .map(|value| (left.as_ref().clone(), value))
            .or_else(|| custom_value(left).map(|value| (right.as_ref().clone(), value))),
        Expr::InList {
            expr: field,
            list,
            negated: false,
        } => match list.as_slice() {
            [item] => custom_value(item).map(|value| (field.as_ref().clone(), value)),
            _ => None,
        },
        _ => None,
    }
}

fn custom_value(expr: &Expr) -> Option<String> {
    match expr {
        Expr::Value(ValueWithSpan {
            value: Value::SingleQuotedString(text),
            ..
        }) => text.strip_suffix(CUSTOM_VALUE_SUFFIX).map(str::to_string),
        _ => None,
    }
}

fn str_match(field: Expr, value: String) -> Expr {
    let value = Expr::Value(ValueWithSpan {
        value: Value::SingleQuotedString(value),
        span: Span::empty(),
    });
    Expr::Function(Function {
        name: ObjectName(vec![ObjectNamePart::Identifier(Ident::new(
            STR_MATCH_UDF_NAME,
        ))]),
        uses_odbc_syntax: false,
        parameters: FunctionArguments::None,
        args: FunctionArguments::List(FunctionArgumentList {
            duplicate_treatment: None,
            args: [field, value]
                .map(|arg| FunctionArg::Unnamed(FunctionArgExpr::Expr(arg)))
                .into(),
            clauses: vec![],
        }),
        filter: None,
        null_treatment: None,
        over: None,
        within_group: vec![],
    })
}

#[cfg(test)]
mod tests {
    use sqlparser::{ast::VisitMut, dialect::PostgreSqlDialect, parser::Parser};

    use super::*;

    fn rewrite(sql: &str) -> String {
        let mut statement = Parser::parse_sql(&PostgreSqlDialect {}, sql)
            .unwrap()
            .pop()
            .unwrap();
        let _ = statement.visit(&mut CustomValueVisitor::new());
        statement.to_string()
    }

    #[test]
    fn single_value_in_and_equality_become_str_match() {
        for (sql, expected) in [
            (
                "SELECT * FROM users WHERE username IN ('admin::_o2_custom')",
                "SELECT * FROM users WHERE str_match(username, 'admin')",
            ),
            (
                "SELECT * FROM users WHERE username = 'admin::_o2_custom'",
                "SELECT * FROM users WHERE str_match(username, 'admin')",
            ),
            (
                "SELECT * FROM users WHERE 'admin::_o2_custom' = username",
                "SELECT * FROM users WHERE str_match(username, 'admin')",
            ),
            (
                "SELECT * FROM users WHERE LOWER(username) = 'admin::_o2_custom' AND t.f IN ('v::_o2_custom')",
                "SELECT * FROM users WHERE str_match(LOWER(username), 'admin') AND str_match(t.f, 'v')",
            ),
        ] {
            assert_eq!(rewrite(sql), expected, "{sql}");
        }
    }

    #[test]
    fn custom_values_are_found_in_every_part_of_the_query() {
        for (sql, expected) in [
            (
                "SELECT * FROM (SELECT name FROM users WHERE dept IN ('eng::_o2_custom')) AS sub WHERE sub.name = 'john::_o2_custom'",
                "SELECT * FROM (SELECT name FROM users WHERE str_match(dept, 'eng')) AS sub WHERE str_match(sub.name, 'john')",
            ),
            (
                "WITH f AS (SELECT * FROM users WHERE status = 'active::_o2_custom') SELECT * FROM f",
                "WITH f AS (SELECT * FROM users WHERE str_match(status, 'active')) SELECT * FROM f",
            ),
            (
                "SELECT u.name FROM users AS u JOIN p ON u.id = p.uid WHERE p.category IN ('internal::_o2_custom')",
                "SELECT u.name FROM users AS u JOIN p ON u.id = p.uid WHERE str_match(p.category, 'internal')",
            ),
            (
                "SELECT a FROM t WHERE a = 'x::_o2_custom' UNION ALL SELECT a FROM u WHERE a = 'y::_o2_custom'",
                "SELECT a FROM t WHERE str_match(a, 'x') UNION ALL SELECT a FROM u WHERE str_match(a, 'y')",
            ),
            (
                "SELECT count(*) FROM t GROUP BY a HAVING a = 'x::_o2_custom'",
                "SELECT count(*) FROM t GROUP BY a HAVING str_match(a, 'x')",
            ),
        ] {
            assert_eq!(rewrite(sql), expected, "{sql}");
        }
    }

    #[test]
    fn comparisons_nested_in_other_expressions_are_rewritten() {
        for (sql, expected) in [
            (
                "SELECT * FROM t WHERE NOT (a = 'x::_o2_custom')",
                "SELECT * FROM t WHERE NOT (str_match(a, 'x'))",
            ),
            (
                "SELECT * FROM t WHERE (a = 'x::_o2_custom') BETWEEN false AND true",
                "SELECT * FROM t WHERE (str_match(a, 'x')) BETWEEN false AND true",
            ),
            (
                "SELECT * FROM t WHERE CASE WHEN a = 'x::_o2_custom' THEN true ELSE false END",
                "SELECT * FROM t WHERE CASE WHEN str_match(a, 'x') THEN true ELSE false END",
            ),
            (
                "SELECT * FROM t WHERE coalesce(a IN ('x::_o2_custom'), false)",
                "SELECT * FROM t WHERE coalesce(str_match(a, 'x'), false)",
            ),
            (
                "SELECT * FROM t WHERE CAST(a = 'x::_o2_custom' AS BOOLEAN)",
                "SELECT * FROM t WHERE CAST(str_match(a, 'x') AS BOOLEAN)",
            ),
            (
                "SELECT * FROM t WHERE (a = 'x::_o2_custom') IS NOT NULL",
                "SELECT * FROM t WHERE (str_match(a, 'x')) IS NOT NULL",
            ),
        ] {
            assert_eq!(rewrite(sql), expected, "{sql}");
        }
    }

    #[test]
    fn extracted_where_shows_custom_values_as_str_match() {
        use config::meta::sql::extract_where_with;

        use crate::sql::rewriter::rewrite_custom_values;

        let single = "SELECT count(*) FROM logs WHERE service = 'api::_o2_custom' AND level = 'e'";
        assert_eq!(
            extract_where_with(single, rewrite_custom_values).where_clause,
            "str_match(service, 'api') AND level = 'e'"
        );
        let join = "SELECT a.x FROM a JOIN b ON a.id = b.id \
                    WHERE a.service = 'api::_o2_custom' AND b.level = 'e'";
        let info = extract_where_with(join, rewrite_custom_values);
        assert_eq!(
            info.where_by_stream.get("a").map(String::as_str),
            Some("str_match(service, 'api')")
        );
        assert_eq!(
            info.where_by_stream.get("b").map(String::as_str),
            Some("level = 'e'")
        );
    }

    #[test]
    fn other_comparisons_keep_the_literal() {
        for sql in [
            "SELECT * FROM users WHERE username IN ('admin::_o2_custom', 'user::_o2_custom')",
            "SELECT * FROM users WHERE username NOT IN ('admin::_o2_custom')",
            "SELECT * FROM users WHERE username <> 'admin::_o2_custom'",
            "SELECT * FROM users WHERE username IN ('admin')",
            "SELECT * FROM users WHERE username = 'admin'",
        ] {
            assert_eq!(rewrite(sql), sql);
        }
    }
}
