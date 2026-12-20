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

use std::collections::HashSet;

use sqlparser::{
    ast::{
        Expr, GroupByExpr, Ident, ObjectName, ObjectNamePart, Query, Select, SelectItem, SetExpr,
        Statement, TableFactor, Value,
    },
    dialect::PostgreSqlDialect,
    parser::Parser,
};

/// The histogram item of a custom projection: its position, alias and call.
struct CustomBucket<'a> {
    position: usize,
    alias: String,
    expr: &'a Expr,
}

/// A GROUP BY the save guard refuses: `GROUP BY ALL` names its bucket, any other its extra key.
enum GroupByOffender {
    All(String),
    Key(String),
}

/// The P1.11 error for a GROUP BY that is not the bucket alone, in any SELECT that can produce
/// the rows. Other SQL errors are left out.
pub(super) fn custom_group_by_error(sql: &str, stream_fields: &HashSet<String>) -> Option<String> {
    let statement = single_statement(sql).ok()?;
    let Statement::Query(query) = &statement else {
        return None;
    };
    let offender = row_selects(query)
        .into_iter()
        .find_map(|select| select_group_by_offender(select, stream_fields))?;
    Some(match offender {
        GroupByOffender::All(bucket) => super::GROUP_BY_ALL_ERROR.replace("{bucket}", &bucket),
        GroupByOffender::Key(expr) => super::SECOND_GROUP_KEY_ERROR.replace("{expr}", &expr),
    })
}

/// Each set-operation branch, then each CTE that builds the bucket; a helper CTE is not one.
fn row_selects(query: &Query) -> Vec<&Select> {
    let mut selects = Vec::new();
    set_branches(&query.body, &mut selects);
    for cte in query.with.iter().flat_map(|with| &with.cte_tables) {
        selects.extend(
            row_selects(&cte.query)
                .into_iter()
                .filter(|select| save_time_bucket(select).is_some()),
        );
    }
    selects
}

fn set_branches<'a>(body: &'a SetExpr, selects: &mut Vec<&'a Select>) {
    match body {
        SetExpr::Select(select) => selects.push(select),
        SetExpr::Query(query) => selects.extend(row_selects(query)),
        SetExpr::SetOperation { left, right, .. } => {
            set_branches(left, selects);
            set_branches(right, selects);
        }
        _ => {}
    }
}

/// A bucket from a FROM subquery is checked there; above it a GROUP BY may hold only one key.
fn select_group_by_offender(
    select: &Select,
    stream_fields: &HashSet<String>,
) -> Option<GroupByOffender> {
    let Some(bucket) = save_time_bucket(select) else {
        if let Some(offender) = single_key_offender(&select.group_by) {
            return Some(offender);
        }
        return derived_select(select)
            .and_then(|inner| select_group_by_offender(inner, stream_fields));
    };
    let (exprs, modifiers) = match &select.group_by {
        GroupByExpr::All(_) if bucket.alias.is_empty() => {
            return Some(GroupByOffender::All((bucket.position + 1).to_string()));
        }
        GroupByExpr::All(_) => return Some(GroupByOffender::All(bucket.alias.clone())),
        GroupByExpr::Expressions(exprs, modifiers) => (exprs, modifiers),
    };
    if let Some(modifier) = modifiers.first() {
        return Some(GroupByOffender::Key(modifier.to_string()));
    }
    exprs
        .iter()
        .find(|expr| !matches!(save_bucket_key(expr, &bucket, stream_fields), Ok(true)))
        .map(|expr| GroupByOffender::Key(expr.to_string()))
}

/// The engine folds unquoted names to lower case, so `TIME_BUCKET` names `time_bucket`.
fn save_bucket_key(
    expr: &Expr,
    bucket: &CustomBucket<'_>,
    stream_fields: &HashSet<String>,
) -> Result<bool, String> {
    match expr {
        Expr::Identifier(ident) if ident.quote_style.is_none() => is_bucket_key(
            &Expr::Identifier(Ident::new(ident.value.to_ascii_lowercase())),
            bucket,
            Some(stream_fields),
        ),
        other => is_bucket_key(other, bucket, Some(stream_fields)),
    }
}

/// With no bucket in this SELECT, its GROUP BY can be the bucket only when it has one key.
fn single_key_offender(group_by: &GroupByExpr) -> Option<GroupByOffender> {
    match group_by {
        GroupByExpr::All(_) => Some(GroupByOffender::All("<bucket alias>".to_string())),
        GroupByExpr::Expressions(_, modifiers) if !modifiers.is_empty() => {
            Some(GroupByOffender::Key(modifiers[0].to_string()))
        }
        // One ROLLUP, CUBE or GROUPING SETS item groups by several keys.
        GroupByExpr::Expressions(exprs, _) => exprs
            .iter()
            .find(|expr| {
                matches!(
                    unnested(expr),
                    Expr::Rollup(_) | Expr::Cube(_) | Expr::GroupingSets(_)
                )
            })
            .or_else(|| exprs.get(1))
            .map(|expr| GroupByOffender::Key(expr.to_string())),
    }
}

/// The SELECT of a lone `FROM (<subquery>)`.
fn derived_select(select: &Select) -> Option<&Select> {
    let [from] = select.from.as_slice() else {
        return None;
    };
    let TableFactor::Derived { subquery, .. } = &from.relation else {
        return None;
    };
    match subquery.body.as_ref() {
        SetExpr::Select(inner) => Some(inner),
        _ => None,
    }
}

/// The first histogram column whatever its arguments' spelling, such as `"_timestamp"`;
/// run time still holds the exact form.
fn save_time_bucket(select: &Select) -> Option<CustomBucket<'_>> {
    select
        .projection
        .iter()
        .enumerate()
        .find_map(|(position, item)| {
            let (expr, alias) = match item {
                SelectItem::ExprWithAlias { expr, alias } if alias.quote_style.is_none() => {
                    (expr, alias.value.to_ascii_lowercase())
                }
                SelectItem::ExprWithAlias { expr, alias } => (expr, alias.value.clone()),
                SelectItem::UnnamedExpr(expr) => (expr, String::new()),
                _ => return None,
            };
            let expr = unnested(expr);
            let Expr::Function(function) = expr else {
                return None;
            };
            function_name(&function.name).filter(|name| name == "histogram")?;
            Some(CustomBucket {
                position,
                alias,
                expr,
            })
        })
}

/// Whether one GROUP BY expression names the bucket; an alias that a stream field shadows errs.
fn is_bucket_key(
    expr: &Expr,
    bucket: &CustomBucket<'_>,
    stream_fields: Option<&HashSet<String>>,
) -> Result<bool, String> {
    let ordinal = (bucket.position + 1).to_string();
    Ok(match expr {
        Expr::Identifier(ident) if ident.value == bucket.alias => {
            alias_free_of_stream_fields(&bucket.alias, stream_fields)?;
            true
        }
        Expr::Identifier(_) => false,
        Expr::Value(v) => matches!(&v.value, Value::Number(n, false) if *n == ordinal),
        Expr::Nested(_) => is_bucket_key(unnested(expr), bucket, stream_fields)?,
        other => other.to_string() == unnested(bucket.expr).to_string(),
    })
}

/// The engine binds a GROUP BY name to a stream field before a projection alias of that name.
fn alias_free_of_stream_fields(
    alias: &str,
    stream_fields: Option<&HashSet<String>>,
) -> Result<(), String> {
    let hint = "use GROUP BY <ordinal> or the histogram call";
    if alias == "_timestamp" {
        return Err(format!(
            "GROUP BY _timestamp groups by the stream column, not the bucket: {hint}"
        ));
    }
    match stream_fields {
        None => Err(format!(
            "stream schema unavailable to prove that GROUP BY {alias} is the bucket: {hint}"
        )),
        Some(fields) if fields.contains(alias) => Err(format!(
            "GROUP BY {alias} groups by the stream field of that name, not the bucket: {hint}"
        )),
        Some(_) => Ok(()),
    }
}

/// The lowercased last part of a function name, so `pg_catalog.now` and `NOW` read the same.
fn function_name(name: &ObjectName) -> Option<String> {
    match name.0.last()? {
        ObjectNamePart::Identifier(ident) => Some(ident.value.to_ascii_lowercase()),
        _ => None,
    }
}

/// `(histogram(...))` is the call itself, so parentheses never hide a key from the guard.
fn unnested(mut expr: &Expr) -> &Expr {
    while let Expr::Nested(inner) = expr {
        expr = inner.as_ref();
    }
    expr
}

fn single_statement(query_sql: &str) -> Result<Statement, String> {
    let mut statements = Parser::parse_sql(&PostgreSqlDialect {}, query_sql)
        .map_err(|e| format!("SQL could not be parsed: {e}"))?;
    match (statements.pop(), statements.is_empty()) {
        (Some(statement), true) => Ok(statement),
        _ => Err("SQL is not exactly one statement".to_string()),
    }
}
