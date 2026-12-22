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

mod condition;
mod physical;

use std::{
    fmt::{self, Debug, Formatter},
    sync::Arc,
};

pub use condition::Condition;
use config::meta::inverted_index::IndexOptimizeMode;
pub(crate) use config::meta::inverted_index::{like_contains_term, like_substring};
use datafusion::{arrow::datatypes::SchemaRef, physical_plan::PhysicalExpr};
use hashbrown::HashSet;
use physical::conjunction;
pub(crate) use physical::like_contains_pattern;
use tantivy::{
    query::{BooleanQuery, Occur, Query},
    schema::{Field, Schema},
};

// note the condition in IndexCondition is connection by AND operator
#[derive(Default, Clone, Hash, Eq, PartialEq)]
pub struct IndexCondition {
    pub conditions: Vec<Condition>,
    /// The stream's full text search fields, which `match_all` searches when
    /// DataFusion evaluates the condition.
    pub fts_fields: Vec<String>,
}

impl IndexCondition {
    pub fn new(fts_fields: Vec<String>) -> Self {
        IndexCondition {
            conditions: Vec::new(),
            fts_fields,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.conditions.is_empty()
    }

    pub fn add_condition(&mut self, condition: Condition) {
        self.conditions.push(condition);
    }
}

impl Debug for IndexCondition {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.to_query())
    }
}

impl IndexCondition {
    // this only use for display the query
    pub fn to_query(&self) -> String {
        self.conditions
            .iter()
            .map(|condition| condition.to_query())
            .collect::<Vec<_>>()
            .join(" AND ")
    }

    // get the tantivy query for the index condition
    // Returns (query, has_skipped):
    //   has_skipped = true means some conditions were skipped because the field
    //   does not exist in this tantivy index (e.g., a newly added index field
    //   that has no historical data). The caller must keep the DataFusion filter
    //   so that the skipped predicates are still evaluated.
    pub fn to_tantivy_query(
        &self,
        trace_id: &str,
        schema: Schema,
        default_field: Option<Field>,
    ) -> anyhow::Result<(Box<dyn Query>, bool)> {
        let mut has_skipped = false;
        let mut queries: Vec<(Occur, Box<dyn Query>)> = Vec::with_capacity(self.conditions.len());
        for condition in &self.conditions {
            match condition.to_tantivy_query(&schema, default_field) {
                Ok(query) => {
                    queries.push((Occur::Must, query));
                }
                Err(e) => {
                    log::info!(
                        "[trace_id {trace_id}] to_tantivy_query: skipping condition due to error: {e}"
                    );
                    has_skipped = true;
                }
            }
        }
        if queries.is_empty() {
            Err(anyhow::anyhow!(
                "All AND conditions are failed to generate tantivy query"
            ))
        } else if queries.len() == 1 {
            Ok((queries.pop().unwrap().1, has_skipped))
        } else {
            Ok((Box::new(BooleanQuery::from(queries)), has_skipped))
        }
    }

    // get the fields use for search in datafusion(for add filter back logical)
    pub fn get_schema_fields(&self) -> HashSet<String> {
        self.conditions
            .iter()
            .fold(HashSet::new(), |mut acc, condition| {
                acc.extend(condition.get_schema_fields(&self.fts_fields));
                acc
            })
    }

    /// Fields whose own index terms the conditions read; a full text search reads `_all` instead.
    pub fn get_term_fields(&self) -> HashSet<String> {
        let fields = self.conditions.iter().map(Condition::get_term_fields);
        fields.flatten().collect()
    }

    /// Removes each condition that reads the terms of one of `fields`.
    pub fn remove_conditions_on(&mut self, fields: &HashSet<String>) {
        self.conditions
            .retain(|condition| condition.get_term_fields().is_disjoint(fields));
    }

    pub fn get_schema_projection(&self, schema: SchemaRef) -> Vec<usize> {
        let fields = self.get_schema_fields();
        let mut projection = Vec::with_capacity(fields.len());
        for field in fields.iter() {
            if let Ok(index) = schema.index_of(field) {
                projection.push(index);
            }
        }
        projection
    }

    pub fn need_all_term_fields(&self) -> Vec<String> {
        self.conditions
            .iter()
            .flat_map(|condition| condition.need_all_term_fields())
            .collect::<HashSet<_>>()
            .into_iter()
            .collect()
    }

    pub fn to_physical_expr(
        &self,
        schema: &arrow_schema::Schema,
    ) -> Result<Arc<dyn PhysicalExpr>, anyhow::Error> {
        Ok(conjunction(
            self.conditions
                .iter()
                // the plan's own filter still evaluates a LIKE
                .filter(|condition| !matches!(condition, Condition::Like { .. }))
                .map(|condition| condition.to_physical_expr(schema, &self.fts_fields))
                .collect::<Result<Vec<_>, _>>()?,
        ))
    }

    pub fn can_remove_filter(&self) -> bool {
        self.conditions
            .iter()
            .all(|condition| condition.can_remove_filter() && condition.is_exact())
    }

    /// Fields in which a NULL or `""` row makes the index answer for `mode` differ from SQL.
    /// `None` when checking fields can't settle it.
    pub fn null_sensitive_fields(
        &self,
        mode: Option<&IndexOptimizeMode>,
    ) -> Option<HashSet<String>> {
        let mut fields = HashSet::new();
        for condition in self.conditions.iter().filter(|c| !c.is_exact()) {
            if !condition.add_compared_fields(&mut fields) {
                return None;
            }
        }
        let grouped = mode.map(IndexOptimizeMode::referenced_fields);
        fields.extend(grouped.into_iter().flatten());
        fields.retain(|field| {
            let mut conditions = self.conditions.iter();
            !conditions.any(|condition| condition.requires_value(field))
        });
        Some(fields)
    }

    // use for simple distinct optimization
    pub fn get_str_match_condition(&self) -> Option<(String, bool)> {
        match &self.conditions[0] {
            Condition::StrMatch(_, value, case_sensitive) => {
                Some((value.to_string(), *case_sensitive))
            }
            Condition::All() => None, // for the condition that query without filter
            _ => unreachable!("get_str_match_condition only support one str_match condition"),
        }
    }

    // use for check if the index condition is only
    // for the condition that query without filter
    pub fn is_condition_all(&self) -> bool {
        self.conditions.len() == 1 && matches!(self.conditions[0], Condition::All())
    }

    // use for the simple histogram RANK fast path: the single `field = value` term
    pub fn single_equal_term(&self) -> Option<(String, String)> {
        if self.conditions.len() == 1
            && let Condition::Equal(field, value) = &self.conditions[0]
        {
            Some((field.clone(), value.clone()))
        } else {
            None
        }
    }
}

#[cfg(test)]
mod tests {
    use datafusion::{physical_plan::expressions::Literal, scalar::ScalarValue};

    use super::*;

    #[test]
    fn test_index_condition_new() {
        let condition = IndexCondition::new(Vec::new());
        assert!(condition.conditions.is_empty());
    }

    #[test]
    fn test_index_condition_add_condition() {
        let mut index_condition = IndexCondition::new(Vec::new());
        let condition = Condition::Equal("field1".to_string(), "value1".to_string());

        index_condition.add_condition(condition.clone());

        assert_eq!(index_condition.conditions.len(), 1);
        assert!(matches!(
            index_condition.conditions[0],
            Condition::Equal(ref field, ref value) if field == "field1" && value == "value1"
        ));
    }

    #[test]
    fn test_index_condition_to_query() {
        let mut index_condition = IndexCondition::new(Vec::new());
        index_condition.add_condition(Condition::Equal("field1".to_string(), "value1".to_string()));
        index_condition.add_condition(Condition::Equal("field2".to_string(), "value2".to_string()));

        let query_string = index_condition.to_query();
        assert_eq!(query_string, "field1=value1 AND field2=value2");
    }

    #[test]
    fn test_index_condition_to_query_empty() {
        let index_condition = IndexCondition::new(Vec::new());
        let query_string = index_condition.to_query();
        assert_eq!(query_string, "");
    }

    #[test]
    fn test_index_condition_is_empty() {
        let mut index_condition = IndexCondition::new(Vec::new());
        assert!(index_condition.is_empty());

        index_condition.add_condition(Condition::Equal("field1".to_string(), "value1".to_string()));
        assert!(!index_condition.is_empty());
    }

    #[test]
    fn test_index_condition_get_str_match_condition() {
        let mut index_condition = IndexCondition::new(Vec::new());
        index_condition.add_condition(Condition::StrMatch(
            "field1".to_string(),
            "value1".to_string(),
            true,
        ));

        let result = index_condition.get_str_match_condition();
        assert_eq!(result, Some(("value1".to_string(), true)));
    }

    #[test]
    fn test_index_condition_get_str_match_condition_all() {
        let mut index_condition = IndexCondition::new(Vec::new());
        index_condition.add_condition(Condition::All());

        let result = index_condition.get_str_match_condition();
        assert_eq!(result, None);
    }

    #[test]
    fn test_index_condition_is_condition_all() {
        let mut index_condition = IndexCondition::new(Vec::new());
        index_condition.add_condition(Condition::All());

        assert!(index_condition.is_condition_all());

        index_condition.add_condition(Condition::Equal("field1".to_string(), "value1".to_string()));
        assert!(!index_condition.is_condition_all());
    }

    #[test]
    fn test_remove_conditions_on() {
        let equal = |field: &str| Condition::Equal(field.into(), "x".into());
        let either = Condition::Or(vec![equal("b"), Condition::Not(Box::new(equal("a")))]);
        let like = Condition::Like {
            field: "a".into(),
            value: "x".into(),
        };
        let mut condition = IndexCondition {
            conditions: vec![
                equal("a"),
                equal("b"),
                either,
                like.clone(),
                Condition::All(),
            ],
            fts_fields: vec!["a".into()],
        };
        let field = |name: &str| HashSet::from([name.to_string()]);
        assert_eq!(condition.get_term_fields(), &field("a") | &field("b"));

        condition.remove_conditions_on(&HashSet::new());
        assert_eq!(condition.conditions.len(), 5);
        condition.remove_conditions_on(&field("a"));
        assert_eq!(
            condition.conditions,
            vec![equal("b"), like, Condition::All()]
        );
    }

    #[test]
    fn test_null_sensitive_fields() {
        let equal = |field: &str, value: &str| Condition::Equal(field.into(), value.into());
        let not_equal = Condition::NotEqual("a".into(), "x".into());
        let not_empty = Condition::NotEqual("a".into(), "".into());
        let not_in = |values: &[&str]| {
            let values = values.iter().map(|value| value.to_string()).collect();
            Condition::In("a".into(), values, true)
        };
        let str_match = |value: &str| Condition::StrMatch("a".into(), value.into(), true);
        let group = |fields: &[&str]| {
            let fields = fields.iter().map(|field| field.to_string()).collect();
            Some(IndexOptimizeMode::SimpleTopN(fields, 10, false))
        };
        let count = Some(IndexOptimizeMode::SimpleCount);
        let fuzzy = Condition::FuzzyMatchAll("err".into(), 1);
        // conditions, mode, sensitive fields
        let cases = [
            (vec![equal("a", "x")], count.clone(), Some(vec![])),
            (vec![equal("a", "")], count.clone(), Some(vec!["a"])),
            (vec![not_equal.clone()], None, Some(vec!["a"])),
            // SQL drops both NULL and `""` here, as the index does
            (vec![not_empty.clone()], count.clone(), Some(vec![])),
            (vec![not_empty.clone()], group(&["a", "b"]), Some(vec!["b"])),
            (vec![not_in(&["x", ""])], group(&["a"]), Some(vec![])),
            (vec![not_in(&["x", "y"])], count.clone(), Some(vec!["a"])),
            // every branch needs a value in `a`, and only one needs one in `b`
            (
                vec![Condition::Or(vec![
                    not_empty.clone(),
                    Condition::And(vec![equal("a", "x"), equal("b", "x")]),
                ])],
                group(&["a", "b"]),
                Some(vec!["b"]),
            ),
            // the planner splits a short NOT IN ('x', '')
            (
                vec![not_equal.clone(), not_empty.clone()],
                count.clone(),
                Some(vec![]),
            ),
            (
                vec![Condition::Not(Box::new(not_empty))],
                count.clone(),
                Some(vec!["a"]),
            ),
            (
                vec![equal("b", "x"), not_equal.clone()],
                count.clone(),
                Some(vec!["a"]),
            ),
            (
                vec![Condition::Not(Box::new(Condition::Or(vec![
                    equal("a", "x"),
                    equal("b", "x"),
                ])))],
                count.clone(),
                Some(vec!["a", "b"]),
            ),
            (vec![fuzzy.clone()], count.clone(), Some(vec![])),
            (vec![Condition::Not(Box::new(fuzzy))], count, None),
            (vec![Condition::All()], group(&["a"]), Some(vec!["a"])),
            // the filter already drops NULL and `""` from the group key
            (vec![equal("a", "x")], group(&["a", "b"]), Some(vec!["b"])),
            (vec![str_match("x")], group(&["a"]), Some(vec![])),
            (vec![str_match("")], group(&["a"]), Some(vec!["a"])),
            (
                vec![Condition::Or(vec![equal("a", "x"), equal("b", "x")])],
                group(&["a"]),
                Some(vec!["a"]),
            ),
        ];
        for (conditions, mode, expected) in cases {
            let condition = IndexCondition {
                conditions,
                ..Default::default()
            };
            let expected: Option<HashSet<String>> =
                expected.map(|fields| fields.into_iter().map(String::from).collect());
            assert_eq!(
                condition.null_sensitive_fields(mode.as_ref()),
                expected,
                "{condition:?} {mode:?}"
            );
        }
    }

    #[test]
    fn test_to_physical_expr_leaves_like_to_the_plan_filter() {
        let schema = arrow_schema::Schema::new(vec![arrow_schema::Field::new(
            "service",
            arrow_schema::DataType::Utf8,
            true,
        )]);
        let like = Condition::Like {
            field: "message".to_string(),
            value: "err".to_string(),
        };
        let equal = Condition::Equal("service".to_string(), "a".to_string());
        let physical_expr = |conditions: Vec<Condition>| {
            IndexCondition {
                conditions,
                ..Default::default()
            }
            .to_physical_expr(&schema)
            .unwrap()
        };

        assert_eq!(
            physical_expr(vec![like.clone()])
                .downcast_ref::<Literal>()
                .unwrap()
                .value(),
            &ScalarValue::Boolean(Some(true))
        );
        assert_eq!(
            physical_expr(vec![equal.clone(), like]).to_string(),
            physical_expr(vec![equal]).to_string()
        );
    }
}
