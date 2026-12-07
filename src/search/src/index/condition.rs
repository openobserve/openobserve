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

use config::{
    INDEX_FIELD_NAME_FOR_ALL, get_config,
    tantivy::{query::contains_query::ContainsQuery, tokenizer::o2_collect_search_tokens},
};
use datafusion::{
    arrow::datatypes::DataType,
    config::ConfigOptions,
    logical_expr::Operator,
    physical_expr::ScalarFunctionExpr,
    physical_plan::{
        PhysicalExpr,
        expressions::{BinaryExpr, Column, InListExpr, Literal, NotExpr},
    },
    scalar::ScalarValue,
};
use hashbrown::HashSet;
use tantivy::{
    Term,
    query::{
        AllQuery, BooleanQuery, FuzzyTermQuery, Occur, PhrasePrefixQuery, Query, RegexQuery,
        TermQuery,
    },
    schema::{Field, IndexRecordOption, Schema},
};

use super::physical::{
    conjunction, create_like_expr_with_not_null, create_str_match_expr, disjunction,
    get_physical_column_name, get_physical_value, get_scalar_value, is_alphanumeric,
    is_physical_column, is_physical_value, like_contains_pattern,
};
use crate::datafusion::udf::{
    MATCH_FIELD_IGNORE_CASE_UDF_NAME, MATCH_FIELD_UDF_NAME, STR_MATCH_UDF_IGNORE_CASE_NAME,
    STR_MATCH_UDF_NAME,
    fulltext::{
        fuzzy_match,
        match_all::{FUZZY_MATCH_ALL_UDF_NAME, MATCH_ALL_UDF_NAME},
    },
};

// single condition
#[derive(Debug, Clone, Hash, Eq, PartialEq)]
pub enum Condition {
    // field, value
    Equal(String, String),
    // field, value
    NotEqual(String, String),
    // field, value, case_sensitive
    StrMatch(String, String, bool),
    // field, values, negated
    In(String, Vec<String>, bool),
    // term
    MatchAll(String),
    // term, distance
    FuzzyMatchAll(String, u8),
    // `field LIKE '%value%'` on an FTS field, answered by `_all` as a superset
    Like { field: String, value: String },
    All(),
    // n-ary so a long OR/AND chain does not recurse one level per term
    Or(Vec<Condition>),
    And(Vec<Condition>),
    Not(Box<Condition>),
}

impl Condition {
    // this only use for display the query
    pub fn to_query(&self) -> String {
        match self {
            Condition::Equal(field, value) => format!("{field}={value}"),
            Condition::NotEqual(field, value) => format!("{field}!={value}"),
            Condition::StrMatch(field, value, case_sensitive) => {
                if *case_sensitive {
                    format!("str_match({field}, '{value}')")
                } else {
                    format!("str_match_ignore_case({field}, '{value}')")
                }
            }
            Condition::In(field, values, negated) => {
                if *negated {
                    format!("{} NOT IN ({})", field, values.join(","))
                } else {
                    format!("{} IN ({})", field, values.join(","))
                }
            }
            Condition::MatchAll(value) => {
                let tokens = o2_collect_search_tokens(value);
                format!("({INDEX_FIELD_NAME_FOR_ALL}:{value}):({tokens:?})")
            }
            Condition::FuzzyMatchAll(value, distance) => {
                format!("{INDEX_FIELD_NAME_FOR_ALL}:fuzzy({value}, {distance})")
            }
            Condition::Like { field, value } => {
                format!("{field} LIKE '%{value}%' ON {INDEX_FIELD_NAME_FOR_ALL}")
            }
            Condition::All() => "ALL".to_string(),
            Condition::Or(items) => format!("({})", Self::join_query(items, " OR ")),
            Condition::And(items) => format!("({})", Self::join_query(items, " AND ")),
            Condition::Not(condition) => format!("NOT({})", condition.to_query()),
        }
    }

    fn join_query(items: &[Condition], sep: &str) -> String {
        items
            .iter()
            .map(|c| c.to_query())
            .collect::<Vec<_>>()
            .join(sep)
    }

    // walks the same-operator chain iteratively so depth stays O(1) for `a OR b OR c ...`
    fn flatten_physical_chain(root: &BinaryExpr) -> Vec<Condition> {
        let op = *root.op();
        let mut items = Vec::new();
        let mut stack = vec![root.right(), root.left()];
        while let Some(expr) = stack.pop() {
            match expr.downcast_ref::<BinaryExpr>() {
                Some(bin) if *bin.op() == op => {
                    stack.push(bin.right());
                    stack.push(bin.left());
                }
                _ => items.push(Condition::from_physical_expr(expr)),
            }
        }
        items
    }

    pub fn from_physical_expr(expr: &Arc<dyn PhysicalExpr>) -> Self {
        if let Some(expr) = expr.downcast_ref::<BinaryExpr>() {
            match expr.op() {
                Operator::Eq | Operator::NotEq => {
                    let (field, value) = if is_physical_value(expr.left())
                        && is_physical_column(expr.right())
                    {
                        (
                            get_physical_column_name(expr.right()).to_string(),
                            get_physical_value(expr.left()),
                        )
                    } else if is_physical_value(expr.right()) && is_physical_column(expr.left()) {
                        (
                            get_physical_column_name(expr.left()).to_string(),
                            get_physical_value(expr.right()),
                        )
                    } else {
                        unreachable!()
                    };

                    if *expr.op() == Operator::Eq {
                        Condition::Equal(field, value)
                    } else {
                        Condition::NotEqual(field, value)
                    }
                }
                Operator::And => Condition::And(Self::flatten_physical_chain(expr)),
                Operator::Or => Condition::Or(Self::flatten_physical_chain(expr)),
                _ => unreachable!(),
            }
        } else if let Some(expr) = expr.downcast_ref::<InListExpr>() {
            let field = get_physical_column_name(expr.expr()).to_string();
            let values = expr.list().iter().map(get_physical_value).collect();
            Condition::In(field, values, expr.negated())
        } else if let Some(expr) = expr.downcast_ref::<ScalarFunctionExpr>() {
            let name = expr.name();
            match name {
                MATCH_ALL_UDF_NAME => Condition::MatchAll(get_physical_value(&expr.args()[0])),
                FUZZY_MATCH_ALL_UDF_NAME => {
                    let value = get_physical_value(&expr.args()[0]);
                    let distance = get_physical_value(&expr.args()[1]).parse().unwrap_or(1);
                    Condition::FuzzyMatchAll(value, distance)
                }
                STR_MATCH_UDF_NAME | MATCH_FIELD_UDF_NAME => {
                    let field = get_physical_column_name(&expr.args()[0]).to_string();
                    let value = get_physical_value(&expr.args()[1]);
                    Condition::StrMatch(field, value, true)
                }
                STR_MATCH_UDF_IGNORE_CASE_NAME | MATCH_FIELD_IGNORE_CASE_UDF_NAME => {
                    let field = get_physical_column_name(&expr.args()[0]).to_string();
                    let value = get_physical_value(&expr.args()[1]);
                    Condition::StrMatch(field, value, false)
                }
                _ => unreachable!(),
            }
        } else if let Some(expr) = expr.downcast_ref::<NotExpr>() {
            Condition::Not(Box::new(Condition::from_physical_expr(expr.arg())))
        } else {
            unreachable!()
        }
    }

    pub fn to_tantivy_query(
        &self,
        schema: &Schema,
        default_field: Option<Field>,
    ) -> anyhow::Result<Box<dyn Query>> {
        Ok(match self {
            Condition::Equal(field, value) => {
                let field = schema.get_field(field)?;
                let term = Term::from_field_text(field, value);
                Box::new(TermQuery::new(term, IndexRecordOption::Basic))
            }
            Condition::NotEqual(field, value) => {
                let field = schema.get_field(field)?;
                let term = Term::from_field_text(field, value);
                let query = Box::new(TermQuery::new(term, IndexRecordOption::Basic));
                Box::new(BooleanQuery::new(vec![
                    (Occur::MustNot, query),
                    (Occur::Must, Box::new(AllQuery {})),
                ]))
            }
            Condition::In(field, values, negated) => {
                let field = schema.get_field(field)?;
                let terms: Vec<Box<dyn Query>> = values
                    .iter()
                    .map(|value| {
                        let term = Term::from_field_text(field, value);
                        Box::new(TermQuery::new(term, IndexRecordOption::Basic)) as _
                    })
                    .collect();
                let query = Box::new(BooleanQuery::union(terms));
                if *negated {
                    Box::new(BooleanQuery::new(vec![
                        (Occur::MustNot, query),
                        (Occur::Must, Box::new(AllQuery {})),
                    ]))
                } else {
                    query
                }
            }
            Condition::StrMatch(field, value, case_sensitive) => {
                let field = schema.get_field(field)?;
                Box::new(ContainsQuery::new(value, field, *case_sensitive)?)
            }
            Condition::MatchAll(value) => {
                let default_field = default_field.ok_or_else(|| {
                    anyhow::anyhow!("There's no FullTextSearch field for match_all() function")
                })?;
                if value.is_empty() || value == "*" {
                    Box::new(AllQuery {})
                } else {
                    let mut tokens = o2_collect_search_tokens(value);
                    let contains_search =
                        tokens.len() == 1 && value.starts_with("*") && value.ends_with("*");
                    let first_prefix = if value.starts_with("*") && !tokens.is_empty() {
                        Some(tokens.remove(0))
                    } else {
                        None
                    };
                    let last_prefix = if value.ends_with("*") {
                        tokens.pop()
                    } else {
                        None
                    };
                    let mut terms: Vec<Box<dyn Query>> = tokens
                        .into_iter()
                        .map(|value| {
                            let term = Term::from_field_text(default_field, &value);
                            Box::new(TermQuery::new(term, IndexRecordOption::Basic)) as _
                        })
                        .collect();
                    if let Some(value) = first_prefix {
                        terms.push(if contains_search {
                            Box::new(ContainsQuery::new_case_insensitive(&value, default_field)?)
                        } else {
                            let value = format!(".*{value}");
                            Box::new(RegexQuery::from_pattern(&value, default_field)?)
                        });
                    }
                    if let Some(value) = last_prefix {
                        terms.push(Box::new(PhrasePrefixQuery::new_with_offset(vec![(
                            0,
                            Term::from_field_text(default_field, &value),
                        )])));
                    }
                    if !terms.is_empty() {
                        if terms.len() > 1 {
                            Box::new(BooleanQuery::intersection(terms))
                        } else {
                            terms.remove(0)
                        }
                    } else {
                        return Err(anyhow::anyhow!(
                            "The value of match_all() function can't be empty"
                        ));
                    }
                }
            }
            Condition::FuzzyMatchAll(value, distance) => {
                let default_field = default_field.ok_or_else(|| {
                    anyhow::anyhow!(
                        "There's no FullTextSearch field for fuzzy_match_all() function"
                    )
                })?;
                if value.is_empty() {
                    return Err(anyhow::anyhow!(
                        "The value of fuzzy_match_all() function can't be empty"
                    ));
                }
                let term = Term::from_field_text(default_field, value);
                Box::new(FuzzyTermQuery::new(term, *distance, false))
            }
            Condition::Like { field, value } => {
                let default_field = default_field.ok_or_else(|| {
                    anyhow::anyhow!("There's no FullTextSearch field for LIKE on {field}")
                })?;
                // `_all` terms are lowercased at ingest, so match them byte for byte
                Box::new(ContainsQuery::new(
                    &value.to_ascii_lowercase(),
                    default_field,
                    true,
                )?)
            }
            Condition::All() => Box::new(AllQuery {}),
            Condition::Or(items) => {
                let queries = items
                    .iter()
                    .map(|c| c.to_tantivy_query(schema, default_field))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                Box::new(BooleanQuery::union(queries))
            }
            Condition::And(items) => {
                let queries = items
                    .iter()
                    .map(|c| c.to_tantivy_query(schema, default_field))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                Box::new(BooleanQuery::intersection(queries))
            }
            Condition::Not(condition) => {
                let query = condition.to_tantivy_query(schema, default_field)?;
                Box::new(BooleanQuery::new(vec![
                    (Occur::MustNot, query),
                    (Occur::Must, Box::new(AllQuery {})),
                ]))
            }
        })
    }

    /// Fields whose queries enumerate terms and therefore require full postings.
    /// Exact positive and negative terms are exposed by `Query::query_terms`.
    pub fn need_all_term_fields(&self) -> HashSet<String> {
        let mut fields = HashSet::new();
        match self {
            Condition::StrMatch(field, ..) => {
                fields.insert(field.clone());
            }
            Condition::MatchAll(value) => {
                if value.len() > 1 && (value.starts_with("*") || value.ends_with("*")) {
                    fields.insert(INDEX_FIELD_NAME_FOR_ALL.to_string());
                }
            }
            Condition::FuzzyMatchAll(..) | Condition::Like { .. } => {
                fields.insert(INDEX_FIELD_NAME_FOR_ALL.to_string());
            }
            Condition::Or(items) | Condition::And(items) => {
                fields.extend(items.iter().flat_map(|c| c.need_all_term_fields()));
            }
            Condition::Not(condition) => {
                fields.extend(condition.need_all_term_fields());
            }
            Condition::All()
            | Condition::Equal(..)
            | Condition::NotEqual(..)
            | Condition::In(..) => {}
        }
        fields
    }

    // get the fields use for search in datafusion(for add filter back logical)
    pub fn get_schema_fields(&self, fts_fields: &[String]) -> HashSet<String> {
        let mut fields = HashSet::new();
        match self {
            Condition::Equal(field, _)
            | Condition::NotEqual(field, _)
            | Condition::StrMatch(field, ..)
            | Condition::In(field, ..)
            | Condition::Like { field, .. } => {
                fields.insert(field.clone());
            }
            Condition::MatchAll(_) | Condition::FuzzyMatchAll(..) => {
                fields.extend(fts_fields.iter().cloned());
            }
            Condition::All() => {}
            Condition::Or(items) | Condition::And(items) => {
                fields.extend(items.iter().flat_map(|c| c.get_schema_fields(fts_fields)));
            }
            Condition::Not(condition) => {
                fields.extend(condition.get_schema_fields(fts_fields));
            }
        }
        fields
    }

    pub fn to_physical_expr(
        &self,
        schema: &arrow_schema::Schema,
        fts_fields: &[String],
    ) -> Result<Arc<dyn PhysicalExpr>, anyhow::Error> {
        let cfg = get_config();
        match self {
            Condition::Equal(name, value) => {
                let index = schema.index_of(name).unwrap();
                let left = Arc::new(Column::new(name, index));
                let field = schema.field(index);
                let right = get_scalar_value(value, field.data_type())?;
                Ok(Arc::new(BinaryExpr::new(left, Operator::Eq, right)))
            }
            Condition::NotEqual(name, value) => {
                let index = schema.index_of(name).unwrap();
                let left = Arc::new(Column::new(name, index));
                let field = schema.field(index);
                let right = get_scalar_value(value, field.data_type())?;
                Ok(Arc::new(BinaryExpr::new(left, Operator::NotEq, right)))
            }
            Condition::StrMatch(name, value, case_sensitive) => {
                create_str_match_expr(schema, name, value, *case_sensitive)
            }
            Condition::In(name, values, negated) => {
                let index = schema.index_of(name).unwrap();
                let left = Arc::new(Column::new(name, index));
                let field = schema.field(index);
                let values: Vec<Arc<dyn PhysicalExpr>> = values
                    .iter()
                    .map(|value| get_scalar_value(value, field.data_type()).map(|v| v as _))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(Arc::new(InListExpr::try_new(
                    left, values, *negated, schema,
                )?))
            }
            Condition::MatchAll(value) => {
                let value = value
                    .trim_start_matches("re:") // regex
                    .trim_start_matches('*') // contains
                    .trim_end_matches('*') // prefix or contains
                    .to_string();
                let pattern = like_contains_pattern(&value);
                let term = if cfg.common.utf8_view_enabled {
                    Arc::new(Literal::new(ScalarValue::Utf8View(Some(pattern.clone()))))
                } else {
                    Arc::new(Literal::new(ScalarValue::Utf8(Some(pattern.clone()))))
                };
                let mut expr_list: Vec<Arc<dyn PhysicalExpr>> =
                    Vec::with_capacity(fts_fields.len());
                for field in fts_fields.iter() {
                    let term = if !cfg.common.utf8_view_enabled
                        && let Some((_idx, schema_field)) = schema.column_with_name(field)
                        && schema_field.data_type() == &DataType::LargeUtf8
                    {
                        Arc::new(Literal::new(ScalarValue::LargeUtf8(Some(pattern.clone()))))
                    } else {
                        term.clone()
                    };
                    expr_list.push(create_like_expr_with_not_null(field, term, schema));
                }
                if expr_list.is_empty() {
                    return Err(anyhow::anyhow!(
                        "Using match_all() function in a stream that don't have full text search field"
                    )); // already check this in sql.rs
                }
                Ok(disjunction(expr_list))
            }
            Condition::FuzzyMatchAll(value, distance) => {
                let fuzzy_expr = Arc::new(fuzzy_match::FUZZY_MATCH_UDF.clone());
                let term = if cfg.common.utf8_view_enabled {
                    Arc::new(Literal::new(ScalarValue::Utf8View(Some(value.to_string()))))
                } else {
                    Arc::new(Literal::new(ScalarValue::Utf8(Some(value.to_string()))))
                };
                let distance = Arc::new(Literal::new(ScalarValue::Int64(Some(*distance as i64))));
                let mut expr_list: Vec<Arc<dyn PhysicalExpr>> =
                    Vec::with_capacity(fts_fields.len());
                for field in fts_fields.iter() {
                    let term = if !cfg.common.utf8_view_enabled
                        && let Some((_idx, schema_field)) = schema.column_with_name(field)
                        && schema_field.data_type() == &DataType::LargeUtf8
                    {
                        Arc::new(Literal::new(ScalarValue::LargeUtf8(Some(
                            value.to_string(),
                        ))))
                    } else {
                        term.clone()
                    };
                    let new_expr = Arc::new(ScalarFunctionExpr::try_new(
                        fuzzy_expr.clone(),
                        vec![
                            Arc::new(Column::new(field, schema.index_of(field).unwrap())),
                            term,
                            distance.clone(),
                        ],
                        schema,
                        Arc::new(ConfigOptions::default()),
                    )?);
                    expr_list.push(new_expr);
                }
                if expr_list.is_empty() {
                    return Err(anyhow::anyhow!(
                        "Using fuzzy_match_all() function in a stream that don't have full text search field"
                    )); // already check this in sql.rs
                }
                Ok(disjunction(expr_list))
            }
            Condition::All() => Ok(Arc::new(Literal::new(ScalarValue::Boolean(Some(true))))),
            Condition::Like { field, .. } => Err(anyhow::anyhow!(
                "LIKE on {field} stays in the plan's filter and has no physical expression"
            )),
            Condition::Or(items) => {
                let exprs = items
                    .iter()
                    .map(|c| c.to_physical_expr(schema, fts_fields))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(disjunction(exprs))
            }
            Condition::And(items) => {
                let exprs = items
                    .iter()
                    .map(|c| c.to_physical_expr(schema, fts_fields))
                    .collect::<Result<Vec<_>, _>>()?;
                Ok(conjunction(exprs))
            }
            Condition::Not(condition) => {
                let expr = condition.to_physical_expr(schema, fts_fields)?;
                Ok(Arc::new(NotExpr::new(expr)))
            }
        }
    }

    pub fn can_remove_filter(&self) -> bool {
        match self {
            Condition::Equal(..) => true,
            Condition::NotEqual(..) => true,
            Condition::StrMatch(..) => true,
            Condition::In(..) => true,
            Condition::MatchAll(v) => is_alphanumeric(v),
            Condition::FuzzyMatchAll(..) | Condition::Like { .. } => false,
            Condition::All() => true,
            Condition::Or(items) | Condition::And(items) => {
                items.iter().all(|c| c.can_remove_filter())
            }
            Condition::Not(condition) => condition.can_remove_filter(),
        }
    }

    /// Whether the index matches exactly the rows SQL keeps. NULL is indexed as
    /// `""`, so negations and empty-string matches also return the NULL rows.
    pub fn is_exact(&self) -> bool {
        match self {
            Condition::NotEqual(..) | Condition::In(_, _, true) => false,
            // SQL drops a negated NULL, while the index keeps every row the inner query misses
            Condition::Not(condition) => condition.is_exact() && condition.is_never_null(),
            Condition::Equal(_, value) | Condition::StrMatch(_, value, _) => !value.is_empty(),
            Condition::In(_, values, false) => values.iter().all(|value| !value.is_empty()),
            // the plan keeps its own LIKE filter, so the index adds nothing back for it
            Condition::Like { .. } => true,
            Condition::MatchAll(_) | Condition::FuzzyMatchAll(..) | Condition::All() => true,
            Condition::Or(items) | Condition::And(items) => items.iter().all(Condition::is_exact),
        }
    }

    /// Whether the SQL filter never yields NULL; match_all guards each field with IS NOT NULL.
    fn is_never_null(&self) -> bool {
        match self {
            Condition::MatchAll(_) | Condition::All() => true,
            Condition::Or(items) | Condition::And(items) => {
                items.iter().all(Condition::is_never_null)
            }
            Condition::Not(condition) => condition.is_never_null(),
            Condition::Equal(..)
            | Condition::NotEqual(..)
            | Condition::StrMatch(..)
            | Condition::In(..)
            | Condition::FuzzyMatchAll(..)
            | Condition::Like { .. } => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::{super::IndexCondition, *};

    #[test]
    fn test_condition_to_query_equal() {
        let condition = Condition::Equal("field1".to_string(), "value1".to_string());
        assert_eq!(condition.to_query(), "field1=value1");
    }

    #[test]
    fn test_condition_to_query_not_equal() {
        let condition = Condition::NotEqual("field1".to_string(), "value1".to_string());
        assert_eq!(condition.to_query(), "field1!=value1");
    }

    #[test]
    fn test_condition_to_query_str_match() {
        let condition = Condition::StrMatch("field1".to_string(), "value1".to_string(), true);
        assert_eq!(condition.to_query(), "str_match(field1, 'value1')");

        let condition = Condition::StrMatch("field1".to_string(), "value1".to_string(), false);
        assert_eq!(
            condition.to_query(),
            "str_match_ignore_case(field1, 'value1')"
        );
    }

    #[test]
    fn test_condition_to_query_in() {
        let condition = Condition::In(
            "field1".to_string(),
            vec!["value1".to_string(), "value2".to_string()],
            false,
        );
        assert_eq!(condition.to_query(), "field1 IN (value1,value2)");

        let condition = Condition::In("field1".to_string(), vec!["value1".to_string()], true);
        assert_eq!(condition.to_query(), "field1 NOT IN (value1)");
    }

    #[test]
    fn test_condition_to_query_match_all() {
        let condition = Condition::MatchAll("search_term".to_string());
        assert_eq!(
            condition.to_query(),
            "(_all:search_term):([\"search\", \"term\"])"
        );
    }

    #[test]
    fn test_condition_to_query_fuzzy_match_all() {
        let condition = Condition::FuzzyMatchAll("search_term".to_string(), 2);
        assert_eq!(condition.to_query(), "_all:fuzzy(search_term, 2)");
    }

    #[test]
    fn test_condition_to_query_all() {
        let condition = Condition::All();
        assert_eq!(condition.to_query(), "ALL");
    }

    #[test]
    fn test_condition_to_query_or() {
        let left = Condition::Equal("field1".to_string(), "value1".to_string());
        let right = Condition::Equal("field2".to_string(), "value2".to_string());
        let condition = Condition::Or(vec![left, right]);
        assert_eq!(condition.to_query(), "(field1=value1 OR field2=value2)");
    }

    #[test]
    fn test_condition_to_query_and() {
        let left = Condition::Equal("field1".to_string(), "value1".to_string());
        let right = Condition::Equal("field2".to_string(), "value2".to_string());
        let condition = Condition::And(vec![left, right]);
        assert_eq!(condition.to_query(), "(field1=value1 AND field2=value2)");
    }

    #[test]
    fn test_condition_to_query_not() {
        let inner = Condition::Equal("field1".to_string(), "value1".to_string());
        let condition = Condition::Not(Box::new(inner));
        assert_eq!(condition.to_query(), "NOT(field1=value1)");
    }

    #[test]
    fn test_condition_need_all_term_fields_str_match() {
        let condition = Condition::StrMatch("field1".to_string(), "value".to_string(), true);
        let fields = condition.need_all_term_fields();
        assert_eq!(fields.len(), 1);
        assert!(fields.contains("field1"));
    }

    #[test]
    fn test_condition_need_all_term_fields_match_all_wildcard() {
        let condition = Condition::MatchAll("*test*".to_string());
        let fields = condition.need_all_term_fields();
        assert_eq!(fields.len(), 1);
        assert!(fields.contains(INDEX_FIELD_NAME_FOR_ALL));
    }

    #[test]
    fn test_condition_need_all_term_fields_match_all_simple() {
        let condition = Condition::MatchAll("test".to_string());
        let fields = condition.need_all_term_fields();
        assert_eq!(fields.len(), 0);
    }

    #[test]
    fn test_condition_need_all_term_fields_fuzzy_match_all() {
        let condition = Condition::FuzzyMatchAll("test".to_string(), 2);
        let fields = condition.need_all_term_fields();
        assert_eq!(fields.len(), 1);
        assert!(fields.contains(INDEX_FIELD_NAME_FOR_ALL));
    }

    #[test]
    fn test_condition_need_all_term_fields_not_equal() {
        let condition = Condition::NotEqual("field1".to_string(), "value".to_string());
        let fields = condition.need_all_term_fields();
        assert!(fields.is_empty());
    }

    #[test]
    fn test_condition_need_all_term_fields_in_negated() {
        let condition = Condition::In("field1".to_string(), vec!["value1".to_string()], true);
        let fields = condition.need_all_term_fields();
        assert!(fields.is_empty());
    }

    #[test]
    fn test_condition_need_all_term_fields_or() {
        let left = Condition::StrMatch("field1".to_string(), "value".to_string(), true);
        let right = Condition::NotEqual("field2".to_string(), "value".to_string());
        let condition = Condition::Or(vec![left, right]);
        let fields = condition.need_all_term_fields();
        assert_eq!(fields.len(), 1);
        assert!(fields.contains("field1"));
    }

    #[test]
    fn test_condition_need_all_term_fields_not_exact_and_expansion() {
        let exact = Condition::Not(Box::new(Condition::Equal(
            "field1".to_string(),
            "value".to_string(),
        )));
        assert!(exact.need_all_term_fields().is_empty());

        let expansion = Condition::Not(Box::new(Condition::StrMatch(
            "field1".to_string(),
            "value".to_string(),
            true,
        )));
        assert_eq!(
            expansion.need_all_term_fields(),
            HashSet::from(["field1".to_string()])
        );
    }

    #[test]
    fn test_condition_can_remove_filter_equal() {
        let condition = Condition::Equal("field1".to_string(), "value1".to_string());
        assert!(condition.can_remove_filter());
    }

    #[test]
    fn test_condition_can_remove_filter_match_all_alphanumeric() {
        let condition = Condition::MatchAll("test123".to_string());
        assert!(condition.can_remove_filter());
    }

    #[test]
    fn test_condition_can_remove_filter_match_all_non_alphanumeric() {
        let condition = Condition::MatchAll("test 123".to_string());
        assert!(!condition.can_remove_filter());
    }

    #[test]
    fn test_condition_can_remove_filter_fuzzy_match_all() {
        let condition = Condition::FuzzyMatchAll("test".to_string(), 2);
        assert!(!condition.can_remove_filter());
    }

    #[test]
    fn test_condition_can_remove_filter_or() {
        let left = Condition::Equal("field1".to_string(), "value1".to_string());
        let right = Condition::Equal("field2".to_string(), "value2".to_string());
        let condition = Condition::Or(vec![left, right]);
        assert!(condition.can_remove_filter());

        let left = Condition::Equal("field1".to_string(), "value1".to_string());
        let right = Condition::FuzzyMatchAll("pattern".to_string(), 1);
        let condition = Condition::Or(vec![left, right]);
        assert!(!condition.can_remove_filter());
    }

    /// Build a minimal tantivy schema containing only the given text field names.
    fn build_tantivy_schema(fields: &[&str]) -> Schema {
        let mut builder = Schema::builder();
        for name in fields {
            builder.add_text_field(name, tantivy::schema::TEXT);
        }
        builder.build()
    }

    /// Collect the distinct tantivy fields referenced by a query's terms.
    fn collect_query_fields(query: &dyn Query) -> HashSet<Field> {
        let mut fields = HashSet::new();
        query.query_terms(&mut |term, _| {
            fields.insert(term.field());
        });
        fields
    }

    #[test]
    fn test_to_tantivy_query_all_fields_present() {
        // Schema has both A and B.
        let schema = build_tantivy_schema(&["A", "B"]);
        let field_a = schema.get_field("A").unwrap();
        let field_b = schema.get_field("B").unwrap();

        let mut cond = IndexCondition::new(Vec::new());
        cond.add_condition(Condition::Equal("A".into(), "a".into()));
        cond.add_condition(Condition::Equal("B".into(), "b".into()));

        let (query, has_skipped) = cond
            .to_tantivy_query("test", schema, None)
            .expect("query build should succeed");
        assert!(!has_skipped, "no field is missing, should not skip");

        let referenced = collect_query_fields(query.as_ref());
        assert!(referenced.contains(&field_a));
        assert!(referenced.contains(&field_b));
    }

    #[test]
    fn test_to_tantivy_query_missing_field_is_skipped() {
        // Schema only has A; condition references B (newly added index field,
        // no historical data in this tantivy file).
        let schema = build_tantivy_schema(&["A"]);
        let field_a = schema.get_field("A").unwrap();

        let mut cond = IndexCondition::new(Vec::new());
        cond.add_condition(Condition::Equal("A".into(), "a".into()));
        cond.add_condition(Condition::Equal("B".into(), "b".into()));

        let (query, has_skipped) = cond
            .to_tantivy_query("test", schema, None)
            .expect("query build should succeed even when a field is missing");
        assert!(has_skipped, "missing field B should be reported as skipped");

        let referenced = collect_query_fields(query.as_ref());
        // Only A should be referenced; B was dropped.
        assert_eq!(referenced.len(), 1);
        assert!(referenced.contains(&field_a));
    }

    #[test]
    fn test_to_tantivy_query_all_fields_missing_returns_error() {
        // Schema has no matching fields for any condition.
        // Should return an error so the caller falls back to parquet scan.
        let schema = build_tantivy_schema(&["other_field"]);
        let mut cond = IndexCondition::new(Vec::new());
        cond.add_condition(Condition::Equal("A".into(), "a".into()));
        cond.add_condition(Condition::Equal("B".into(), "b".into()));

        let result = cond.to_tantivy_query("test", schema, None);
        assert!(
            result.is_err(),
            "should return error when all fields are missing"
        );
    }

    #[test]
    fn test_to_tantivy_query_single_condition_missing_field() {
        // Single condition whose field is missing — should return an error.
        let schema = build_tantivy_schema(&["A"]);
        let mut cond = IndexCondition::new(Vec::new());
        cond.add_condition(Condition::Equal("B".into(), "b".into()));

        let result = cond.to_tantivy_query("test", schema, None);
        assert!(
            result.is_err(),
            "should return error when the only field is missing"
        );
    }

    fn deep_or_chain(terms: usize) -> Arc<dyn PhysicalExpr> {
        let leaf = |i: usize| -> Arc<dyn PhysicalExpr> {
            Arc::new(BinaryExpr::new(
                Arc::new(Column::new("field1", 0)),
                Operator::Eq,
                Arc::new(Literal::new(ScalarValue::Utf8(Some(format!("v{i}"))))),
            ))
        };
        (1..terms).fold(leaf(0), |acc, i| {
            Arc::new(BinaryExpr::new(acc, Operator::Or, leaf(i)))
        })
    }

    #[test]
    fn test_from_physical_expr_flattens_or_chain() {
        let condition = Condition::from_physical_expr(&deep_or_chain(4));
        let Condition::Or(items) = &condition else {
            panic!("expected Or, got {condition:?}");
        };
        assert_eq!(items.len(), 4);
        assert_eq!(items[0], Condition::Equal("field1".into(), "v0".into()));
        assert_eq!(items[3], Condition::Equal("field1".into(), "v3".into()));
        assert_eq!(
            condition.to_query(),
            "(field1=v0 OR field1=v1 OR field1=v2 OR field1=v3)"
        );
    }

    #[test]
    fn test_from_physical_expr_keeps_mixed_operator_nesting() {
        let eq = |v: &str| -> Arc<dyn PhysicalExpr> {
            Arc::new(BinaryExpr::new(
                Arc::new(Column::new("field1", 0)),
                Operator::Eq,
                Arc::new(Literal::new(ScalarValue::Utf8(Some(v.to_string())))),
            ))
        };
        // (a OR b) AND c
        let expr: Arc<dyn PhysicalExpr> = Arc::new(BinaryExpr::new(
            Arc::new(BinaryExpr::new(eq("a"), Operator::Or, eq("b"))),
            Operator::And,
            eq("c"),
        ));
        let condition = Condition::from_physical_expr(&expr);
        assert_eq!(
            condition,
            Condition::And(vec![
                Condition::Or(vec![
                    Condition::Equal("field1".into(), "a".into()),
                    Condition::Equal("field1".into(), "b".into()),
                ]),
                Condition::Equal("field1".into(), "c".into()),
            ])
        );
    }

    #[test]
    fn test_deep_or_chain_does_not_recurse_per_term() {
        let expr = deep_or_chain(5_000);
        let condition = Condition::from_physical_expr(&expr);
        assert!(condition.can_remove_filter());
        let mut builder = tantivy::schema::SchemaBuilder::new();
        builder.add_text_field("field1", tantivy::schema::STRING);
        let schema = builder.build();
        assert!(condition.to_tantivy_query(&schema, None).is_ok());
        let arrow_schema = arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            "field1",
            arrow_schema::DataType::Utf8,
            true,
        )]);
        assert!(condition.to_physical_expr(&arrow_schema, &[]).is_ok());
    }

    fn like(field: &str, value: &str) -> Condition {
        Condition::Like {
            field: field.to_string(),
            value: value.to_string(),
        }
    }

    // `_all` holds the FTS field `message`
    fn build_like_index() -> (tantivy::Index, Option<Field>) {
        use config::tantivy::tokenizer::{CollectType, O2_TOKENIZER, o2_tokenizer_build};
        use tantivy::schema::{TextFieldIndexing, TextOptions};

        let mut builder = tantivy::schema::SchemaBuilder::new();
        let all = builder.add_text_field(
            INDEX_FIELD_NAME_FOR_ALL,
            TextOptions::default().set_indexing_options(
                TextFieldIndexing::default()
                    .set_index_option(IndexRecordOption::Basic)
                    .set_tokenizer(O2_TOKENIZER),
            ),
        );
        let service = builder.add_text_field("service", tantivy::schema::STRING);
        let index = tantivy::Index::create_in_ram(builder.build());
        index
            .tokenizers()
            .register(O2_TOKENIZER, o2_tokenizer_build(CollectType::Ingest));
        let mut writer: tantivy::IndexWriter = index.writer(15_000_000).unwrap();
        for (message, svc) in [
            ("GET /api ERROR timeout", "AuthService"),
            ("connection refused: upstreamErrorCode=7", "billing"),
            ("all good", "auth-gateway"),
        ] {
            writer
                .add_document(tantivy::doc!(all => message, service => svc))
                .unwrap();
        }
        writer.commit().unwrap();
        (index, Some(all))
    }

    fn count_like(condition: &Condition) -> usize {
        let (index, all) = build_like_index();
        let query = condition.to_tantivy_query(&index.schema(), all).unwrap();
        let searcher = index.reader().unwrap().searcher();
        searcher.search(&query, &tantivy::collector::Count).unwrap()
    }

    #[test]
    fn test_condition_like_to_query() {
        assert_eq!(
            like("message", "err").to_query(),
            "message LIKE '%err%' ON _all"
        );
    }

    #[test]
    fn test_condition_like_searches_all_field() {
        let condition = like("message", "Error");
        assert!(!condition.can_remove_filter());
        // `_all` is lowercased, so LIKE and ILIKE share one case-insensitive superset
        assert_eq!(count_like(&condition), 2);
        assert_eq!(count_like(&like("message", "refused")), 1);
        assert_eq!(count_like(&like("message", "missing")), 0);
        assert_eq!(
            condition.need_all_term_fields(),
            HashSet::from([INDEX_FIELD_NAME_FOR_ALL.to_string()])
        );
        assert_eq!(
            condition.get_schema_fields(&["message".to_string(), "log".to_string()]),
            HashSet::from(["message".to_string()])
        );
    }

    #[test]
    fn test_condition_like_without_all_field_is_skipped() {
        let (index, _) = build_like_index();
        let condition = like("message", "error");
        assert!(condition.to_tantivy_query(&index.schema(), None).is_err());

        let index_condition = IndexCondition {
            conditions: vec![
                condition,
                Condition::Equal("service".to_string(), "billing".to_string()),
            ],
            ..Default::default()
        };
        let (_, has_skipped) = index_condition
            .to_tantivy_query("trace", index.schema(), None)
            .unwrap();
        assert!(has_skipped);
    }

    #[test]
    fn test_condition_like_has_no_physical_expr() {
        let schema = arrow_schema::Schema::empty();
        let condition = like("message", "err");
        assert!(condition.to_physical_expr(&schema, &[]).is_err());
        let nested = Condition::Or(vec![condition]);
        assert!(nested.to_physical_expr(&schema, &[]).is_err());
    }

    fn eq(value: &str) -> Condition {
        Condition::Equal("service".to_string(), value.to_string())
    }

    fn not_eq(value: &str) -> Condition {
        Condition::NotEqual("service".to_string(), value.to_string())
    }

    fn in_list(values: &[&str], negated: bool) -> Condition {
        let values = values.iter().map(|v| v.to_string()).collect();
        Condition::In("service".to_string(), values, negated)
    }

    #[test]
    fn test_condition_is_exact() {
        let cases = [
            (eq("auth"), true),
            (eq(""), false),
            (not_eq("auth"), false),
            (in_list(&["auth", "api"], false), true),
            (in_list(&["auth", ""], false), false),
            (in_list(&["auth"], true), false),
            (Condition::Not(Box::new(eq("auth"))), false),
            (
                Condition::StrMatch("service".to_string(), "au".to_string(), true),
                true,
            ),
            (
                Condition::StrMatch("service".to_string(), String::new(), false),
                false,
            ),
            (Condition::MatchAll("error".to_string()), true),
            (
                Condition::Not(Box::new(Condition::MatchAll("error".to_string()))),
                true,
            ),
            (
                Condition::Not(Box::new(Condition::FuzzyMatchAll("error".to_string(), 1))),
                false,
            ),
            (
                Condition::Not(Box::new(Condition::Or(vec![
                    Condition::MatchAll("error".to_string()),
                    eq("auth"),
                ]))),
                false,
            ),
            (Condition::All(), true),
            (Condition::Or(vec![eq("auth"), eq("api")]), true),
            (Condition::Or(vec![eq("auth"), not_eq("api")]), false),
            (
                Condition::And(vec![eq("auth"), in_list(&["api"], true)]),
                false,
            ),
        ];
        for (condition, expected) in cases {
            assert_eq!(condition.is_exact(), expected, "{condition:?}");
        }

        let index_condition = IndexCondition {
            conditions: vec![eq("auth"), not_eq("api")],
            ..Default::default()
        };
        assert!(!index_condition.is_exact());
    }

    // the index writes NULL as "" like the index builder, and `message` is the FTS field
    fn index_and_sql_rows(condition: &Condition) -> (Vec<u32>, Vec<u32>) {
        use config::tantivy::tokenizer::{CollectType, O2_TOKENIZER, o2_tokenizer_build};
        use datafusion::arrow::{
            array::{ArrayRef, AsArray, RecordBatch, StringArray, StringViewArray},
            datatypes::Field as ArrowField,
        };
        use tantivy::schema::{TextFieldIndexing, TextOptions};

        let services = [Some("auth"), Some("api"), None, Some("")];
        let messages = [Some("disk error"), None, Some("all good"), Some("")];
        let mut builder = tantivy::schema::SchemaBuilder::new();
        let all = builder.add_text_field(
            INDEX_FIELD_NAME_FOR_ALL,
            TextOptions::default().set_indexing_options(
                TextFieldIndexing::default()
                    .set_index_option(IndexRecordOption::Basic)
                    .set_tokenizer(O2_TOKENIZER),
            ),
        );
        let service = builder.add_text_field("service", tantivy::schema::STRING);
        let index = tantivy::Index::create_in_ram(builder.build());
        index
            .tokenizers()
            .register(O2_TOKENIZER, o2_tokenizer_build(CollectType::Ingest));
        let mut writer: tantivy::IndexWriter =
            index.writer_with_num_threads(1, 15_000_000).unwrap();
        for (svc, message) in services.iter().zip(messages) {
            writer
                .add_document(
                    tantivy::doc!(service => svc.unwrap_or(""), all => message.unwrap_or("")),
                )
                .unwrap();
        }
        writer.commit().unwrap();

        let query = condition
            .to_tantivy_query(&index.schema(), Some(all))
            .unwrap();
        let searcher = index.reader().unwrap().searcher();
        let docs = searcher
            .search(&query, &tantivy::collector::DocSetCollector)
            .unwrap();
        let mut index_rows = docs.into_iter().map(|doc| doc.doc_id).collect::<Vec<_>>();
        index_rows.sort_unstable();

        // match_all builds its pattern in the configured string type
        let (message_type, message_array): (DataType, ArrayRef) =
            if get_config().common.utf8_view_enabled {
                (
                    DataType::Utf8View,
                    Arc::new(StringViewArray::from(messages.to_vec())),
                )
            } else {
                (
                    DataType::Utf8,
                    Arc::new(StringArray::from(messages.to_vec())),
                )
            };
        let schema = Arc::new(arrow_schema::Schema::new(vec![
            ArrowField::new("service", DataType::Utf8, true),
            ArrowField::new("message", message_type, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(services.to_vec())),
                message_array,
            ],
        )
        .unwrap();
        let expr = condition
            .to_physical_expr(&schema, &["message".to_string()])
            .unwrap();
        let result = expr
            .evaluate(&batch)
            .unwrap()
            .into_array(batch.num_rows())
            .unwrap();
        let sql_rows = result
            .as_boolean()
            .iter()
            .enumerate()
            .filter_map(|(i, keep)| (keep == Some(true)).then_some(i as u32))
            .collect();
        (index_rows, sql_rows)
    }

    #[test]
    fn test_exact_conditions_match_sql_on_null_rows() {
        let cases = [
            eq("auth"),
            eq(""),
            not_eq("auth"),
            in_list(&["auth", "api"], false),
            in_list(&["auth", ""], false),
            in_list(&["auth"], true),
            Condition::Not(Box::new(eq("auth"))),
            Condition::Or(vec![eq("auth"), not_eq("api")]),
            Condition::Not(Box::new(Condition::MatchAll("error".to_string()))),
            Condition::Not(Box::new(Condition::Or(vec![
                Condition::MatchAll("error".to_string()),
                eq("auth"),
            ]))),
        ];
        for condition in cases {
            let (index_rows, sql_rows) = index_and_sql_rows(&condition);
            assert!(
                sql_rows.iter().all(|row| index_rows.contains(row)),
                "{condition:?}: index {index_rows:?} misses SQL rows {sql_rows:?}"
            );
            assert_eq!(
                index_rows == sql_rows,
                condition.is_exact(),
                "{condition:?}: index {index_rows:?}, SQL {sql_rows:?}"
            );
        }
    }
}
