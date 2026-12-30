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

use std::ops::Not;

use config::{
    TIMESTAMP_COL_NAME,
    meta::promql::{NAME_LABEL, VALUE_LABEL},
};
use datafusion::{
    arrow::datatypes::{DataType, Field, Schema},
    common::ScalarValue,
    functions::regex::regexp_like,
    logical_expr::expr_fn::cast,
    prelude::{Expr, col, lit},
};
use promql_parser::label::{MatchOp, Matcher, Matchers};
use regex_syntax::hir::{HirKind, Look};

pub fn matcher_residual_field<'a>(schema: &'a Schema, matcher: &Matcher) -> Option<&'a Field> {
    // The selected stream already accounts for __name__; its stored spelling may differ.
    if matcher.name == TIMESTAMP_COL_NAME
        || matcher.name == VALUE_LABEL
        || matcher.name == NAME_LABEL
    {
        return None;
    }
    schema.field_with_name(&matcher.name).ok()
}

pub fn matcher_predicates(schema: &Schema, matchers: &Matchers) -> Vec<Expr> {
    let mut predicates = Vec::new();
    for mat in &matchers.matchers {
        let Some(field) = matcher_residual_field(schema, mat) else {
            continue;
        };
        let field_type = field.data_type();
        let column = col(mat.name.as_str());
        let literal = |value: String| -> Expr {
            match field_type {
                DataType::Utf8View => lit(ScalarValue::Utf8View(Some(value))),
                DataType::LargeUtf8 => lit(ScalarValue::LargeUtf8(Some(value))),
                _ => lit(value),
            }
        };
        let predicate = match &mat.op {
            MatchOp::Equal => column.eq(literal(mat.value.clone())),
            MatchOp::NotEqual => column.not_eq(literal(mat.value.clone())),
            MatchOp::Re(regex) | MatchOp::NotRe(regex) => {
                let negated = matches!(mat.op, MatchOp::NotRe(_));
                // Comparing a numeric column such as `__hash__` would coerce "01" to 1.
                let is_string = field_type.is_string()
                    || matches!(field_type, DataType::Dictionary(_, value) if value.is_string());
                let values = is_string.then(|| regex_literals(regex.as_str())).flatten();
                match values {
                    Some(mut values) if values.len() == 1 => {
                        let value = literal(values.remove(0));
                        if negated {
                            column.not_eq(value)
                        } else {
                            column.eq(value)
                        }
                    }
                    Some(values) => {
                        column.in_list(values.into_iter().map(literal).collect(), negated)
                    }
                    None => {
                        let column = if matches!(field_type, DataType::Dictionary(_, _)) {
                            cast(column, DataType::Utf8View)
                        } else {
                            column
                        };
                        let predicate = regexp_like().call(vec![column, lit(regex.as_str())]);
                        if negated { predicate.not() } else { predicate }
                    }
                }
            }
        };
        // A NULL label is an absent label, which PromQL reads as "".
        let predicate = if mat.is_match("") {
            col(mat.name.as_str()).is_null().or(predicate)
        } else {
            predicate
        };
        predicates.push(predicate);
    }
    predicates
}

/// The values matched by a fully anchored regex that only lists literals, such as `^(?:a|b)$`.
/// `regexp_like` recompiles its pattern for every batch, which dominates a scan with a long list.
fn regex_literals(pattern: &str) -> Option<Vec<String>> {
    let hir = regex_syntax::parse(pattern).ok()?;
    let HirKind::Concat(parts) = hir.kind() else {
        return None;
    };
    let [start, body, end] = parts.as_slice() else {
        return None;
    };
    if *start.kind() != HirKind::Look(Look::Start) || *end.kind() != HirKind::Look(Look::End) {
        return None;
    }
    let body = match body.kind() {
        HirKind::Capture(group) => group.sub.as_ref(),
        _ => body,
    };
    let branches = match body.kind() {
        HirKind::Alternation(branches) => branches.as_slice(),
        _ => std::slice::from_ref(body),
    };
    branches
        .iter()
        .map(|branch| match branch.kind() {
            HirKind::Literal(literal) => String::from_utf8(literal.0.to_vec()).ok(),
            _ => None,
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use datafusion::{
        arrow::{
            array::{
                ArrayRef, AsArray, LargeStringArray, RecordBatch, StringArray, StringViewArray,
            },
            compute,
            util::display::array_value_to_string,
        },
        prelude::SessionContext,
    };
    use promql_parser::parser::{self, Expr as PromExpr};

    use super::*;

    #[tokio::test]
    async fn regex_residual_filters_preserve_parser_anchoring_and_normalization() {
        let values = vec![
            "first",
            "last",
            "first-extra",
            "prefix-last",
            "middle",
            "bc{abc}",
            "xbc{abc}",
            "bc{abc}x",
        ];
        let columns: Vec<ArrayRef> = vec![
            Arc::new(StringArray::from(values.clone())),
            Arc::new(LargeStringArray::from(values.clone())),
            Arc::new(StringViewArray::from(values)),
        ];
        for column in columns {
            let schema = Arc::new(Schema::new(vec![Field::new(
                "label",
                column.data_type().clone(),
                false,
            )]));
            let batch = RecordBatch::try_new(schema.clone(), vec![column]).unwrap();
            for (pattern, operator, expected) in [
                ("first|last", "=~", vec!["first", "last"]),
                (
                    "first|last",
                    "!~",
                    vec![
                        "first-extra",
                        "prefix-last",
                        "middle",
                        "bc{abc}",
                        "xbc{abc}",
                        "bc{abc}x",
                    ],
                ),
                ("^first$|last", "=~", vec!["first", "last"]),
                (
                    "(first|prefix)-.*",
                    "!~",
                    vec!["first", "last", "middle", "bc{abc}", "xbc{abc}", "bc{abc}x"],
                ),
                ("bc{abc}", "=~", vec!["bc{abc}"]),
                (
                    "bc{abc}",
                    "!~",
                    vec![
                        "first",
                        "last",
                        "first-extra",
                        "prefix-last",
                        "middle",
                        "xbc{abc}",
                        "bc{abc}x",
                    ],
                ),
            ] {
                let query = format!(r#"m{{label{operator}"{pattern}"}}"#);
                let PromExpr::VectorSelector(selector) = parser::parse(&query).unwrap() else {
                    panic!("expected vector selector");
                };
                let context = SessionContext::new();
                let filter = matcher_predicates(&schema, &selector.matchers).remove(0);
                let batches = context
                    .read_batch(batch.clone())
                    .unwrap()
                    .filter(filter)
                    .unwrap()
                    .collect()
                    .await
                    .unwrap();
                let actual = batches
                    .iter()
                    .flat_map(|batch| {
                        (0..batch.num_rows()).map(|row| {
                            array_value_to_string(batch.column(0).as_ref(), row).unwrap()
                        })
                    })
                    .collect::<Vec<_>>();
                assert_eq!(
                    actual,
                    expected,
                    "{pattern} {operator} {:?}",
                    schema.field(0).data_type()
                );
            }
        }
    }

    #[test]
    fn literal_regexes_become_equality_or_in_list() {
        let dictionary = DataType::Dictionary(Box::new(DataType::UInt8), Box::new(DataType::Utf8));
        for data_type in [
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::Utf8View,
            dictionary,
        ] {
            let value = |v: &str| match data_type {
                DataType::LargeUtf8 => lit(ScalarValue::LargeUtf8(Some(v.to_string()))),
                DataType::Utf8View => lit(ScalarValue::Utf8View(Some(v.to_string()))),
                _ => lit(v),
            };
            let label = || col("label");
            let values = |values: &[&str]| values.iter().map(|v| value(v)).collect::<Vec<_>>();
            for (matcher, expected) in [
                (
                    r#"label=~"aa|bb""#,
                    label().in_list(values(&["aa", "bb"]), false),
                ),
                (
                    r#"label!~"aa|bb""#,
                    label()
                        .is_null()
                        .or(label().in_list(values(&["aa", "bb"]), true)),
                ),
                (
                    r#"label=~"(pod-aa|pod-bb)""#,
                    label().in_list(values(&["pod-aa", "pod-bb"]), false),
                ),
                (
                    r#"label=~"a\\.b|c{d}""#,
                    label().in_list(values(&["a.b", "c{d}"]), false),
                ),
                (r#"label=~"aa""#, label().eq(value("aa"))),
                (
                    r#"label!~"aa""#,
                    label().is_null().or(label().not_eq(value("aa"))),
                ),
            ] {
                assert_eq!(
                    predicate(&data_type, matcher),
                    expected,
                    "{matcher} {data_type}"
                );
            }
        }
    }

    #[test]
    fn other_regexes_stay_regexes() {
        for pattern in [
            "",
            "a|b",
            "aa|",
            "aa|b.*",
            "aa|b[0-9]",
            "(?i)aa|bb",
            "^aa$|bb",
            "(aa|bb)-c",
            // closes the group of the anchors: starts with "aa", or ends with "bb"
            "aa)|(?:bb",
        ] {
            let actual = predicate(&DataType::Utf8, &format!(r#"label=~"{pattern}""#));
            let regex = regexp_like().call(vec![col("label"), lit(format!("^(?:{pattern})$"))]);
            assert!(actual.to_string().contains(&regex.to_string()), "{actual}");
        }
    }

    #[test]
    fn numeric_columns_keep_the_regex() {
        for pattern in ["01|02", "01", "0[12]"] {
            let actual = predicate(&DataType::UInt64, &format!(r#"label=~"{pattern}""#));
            let regex = regexp_like().call(vec![col("label"), lit(format!("^(?:{pattern})$"))]);
            assert_eq!(actual, regex, "{pattern}");
        }
    }

    #[tokio::test]
    async fn literal_list_selects_the_same_rows_as_the_regex() {
        let values: ArrayRef = Arc::new(StringArray::from(vec![
            Some("aa"),
            Some("bb"),
            Some("a.b"),
            Some("axb"),
            Some("aab"),
            Some("AA"),
            Some("aa\n"),
            Some(""),
            None,
        ]));
        for data_type in [
            DataType::Utf8,
            DataType::LargeUtf8,
            DataType::Utf8View,
            DataType::Dictionary(Box::new(DataType::UInt8), Box::new(DataType::Utf8)),
        ] {
            let schema = Arc::new(Schema::new(vec![Field::new(
                "label",
                data_type.clone(),
                true,
            )]));
            let column = compute::cast(&values, &data_type).unwrap();
            let batch = RecordBatch::try_new(schema, vec![column]).unwrap();
            for (pattern, matched) in [
                ("aa|bb", vec!["aa", "bb"]),
                ("aa|a\\.b|missing", vec!["aa", "a.b"]),
                ("bb", vec!["bb"]),
            ] {
                let regex = regexp_like().call(vec![
                    cast(col("label"), DataType::Utf8View),
                    lit(format!("^(?:{pattern})$")),
                ]);
                let pattern = pattern.replace('\\', r"\\");
                let list = predicate(&data_type, &format!(r#"label=~"{pattern}""#));
                let not_list = predicate(&data_type, &format!(r#"label!~"{pattern}""#));

                let actual = select(&batch, list).await;
                assert_eq!(actual, select(&batch, regex.clone()).await);
                let matched = matched.into_iter().map(|v| Some(v.to_string()));
                assert_eq!(actual, matched.collect::<Vec<_>>());

                let not_regex = col("label").is_null().or(regex.not());
                let rest = select(&batch, not_list).await;
                assert_eq!(rest, select(&batch, not_regex).await);
                assert_eq!(rest.len() + actual.len(), values.len());
                assert!(rest.contains(&None), "{pattern} {data_type}");
            }
        }
    }

    fn predicate(data_type: &DataType, matcher: &str) -> Expr {
        let schema = Schema::new(vec![Field::new("label", data_type.clone(), true)]);
        let query = format!("m{{{matcher}}}");
        let PromExpr::VectorSelector(selector) = parser::parse(&query).unwrap() else {
            panic!("expected vector selector");
        };
        matcher_predicates(&schema, &selector.matchers).remove(0)
    }

    async fn select(batch: &RecordBatch, filter: Expr) -> Vec<Option<String>> {
        let batches = SessionContext::new()
            .read_batch(batch.clone())
            .unwrap()
            .filter(filter)
            .unwrap()
            .collect()
            .await
            .unwrap();
        batches
            .iter()
            .flat_map(|batch| {
                let column = compute::cast(batch.column(0), &DataType::Utf8).unwrap();
                let values = column.as_string::<i32>().iter();
                values.map(|v| v.map(str::to_string)).collect::<Vec<_>>()
            })
            .collect()
    }
}
