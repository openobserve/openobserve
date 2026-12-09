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

use std::{
    collections::{HashMap, hash_map::Entry},
    sync::{Arc, LazyLock as Lazy},
};

use arrow::array::{
    Array, ArrayRef, AsArray, GenericStringBuilder, ListBuilder, OffsetSizeTrait, StringArrayType,
};
use arrow_schema::Field;
use datafusion::{
    arrow::datatypes::DataType::{self, *},
    common::{ScalarValue, exec_err},
    error::{DataFusionError, Result},
    logical_expr::{
        ColumnarValue, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, TypeSignature,
        Volatility,
    },
};
use regex::{CaptureLocations, Regex};

use crate::datafusion::udf::REGEX_MATCHES_UDF_NAME;

/// Implementation of regexp_matches
pub static REGEX_MATCHES_UDF: Lazy<ScalarUDF> =
    Lazy::new(|| ScalarUDF::from(RegexpMatchesFunc::default()));

/// # `re_matches` User-Defined Function (UDF)
///
/// This UDF extracts all substrings from a string column that match a given regular expression
/// pattern. It is designed to work with the DataFusion query engine and supports both scalar and
/// array inputs.
///
/// ## Purpose
///
/// The `re_matches` UDF allows users to extract all matches of a regular expression from a string
/// column.
///
/// ## Function Signature
///
/// The UDF supports the following signatures:
///
/// - `re_matches(string_column, regex_pattern)`
///
/// - `string_column`: The input column containing strings to search.
/// - `regex_pattern`: The regular expression pattern to match.
///
/// ## Return Type
///
/// - The function returns a `List` of strings for each input row. If no matches are found, an empty
///   list is returned.
/// - If the input string or pattern is null, the function returns null for that row.
#[derive(Debug, Hash, Eq, PartialEq)]
pub struct RegexpMatchesFunc {
    signature: Signature,
}

impl Default for RegexpMatchesFunc {
    fn default() -> Self {
        Self::new()
    }
}

impl RegexpMatchesFunc {
    pub fn new() -> Self {
        Self {
            signature: Signature::one_of(
                vec![
                    TypeSignature::Exact(vec![Utf8, Utf8]),
                    TypeSignature::Exact(vec![LargeUtf8, LargeUtf8]),
                    TypeSignature::Exact(vec![Utf8, Utf8, Utf8]),
                    TypeSignature::Exact(vec![LargeUtf8, LargeUtf8, LargeUtf8]),
                    TypeSignature::Exact(vec![Utf8View, Utf8]),
                    TypeSignature::Exact(vec![Utf8View, Utf8View]),
                    TypeSignature::Exact(vec![Utf8View, Utf8, Utf8]),
                    TypeSignature::Exact(vec![Utf8View, Utf8View, Utf8View]),
                ],
                Volatility::Immutable,
            ),
        }
    }
}

impl ScalarUDFImpl for RegexpMatchesFunc {
    fn name(&self) -> &str {
        REGEX_MATCHES_UDF_NAME
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, arg_types: &[DataType]) -> Result<DataType> {
        Ok(match &arg_types[0] {
            Null => Null,
            // Matches are copied out of the input, so a Utf8View column still yields Utf8 items.
            Utf8View => List(Arc::new(Field::new("item", Utf8, true))),
            other => List(Arc::new(Field::new("item", other.clone(), true))),
        })
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let len = args
            .args
            .iter()
            .fold(Option::<usize>::None, |acc, arg| match arg {
                ColumnarValue::Scalar(_) => acc,
                ColumnarValue::Array(a) => Some(a.len()),
            });

        let is_scalar = len.is_none();
        let inferred_length = len.unwrap_or(1);
        let args = args
            .args
            .into_iter()
            .enumerate()
            .map(|(index, arg)| match arg {
                // A scalar pattern stays one row so the batch compiles it once.
                ColumnarValue::Scalar(_) if index == 1 => arg.into_array(1),
                arg => arg.into_array(inferred_length),
            })
            .collect::<Result<Vec<_>>>()?;

        let result = regexp_matches_func(&args)?;
        if is_scalar {
            let scaler = ScalarValue::try_from_array(&result, 0)?;
            Ok(ColumnarValue::Scalar(scaler))
        } else {
            Ok(ColumnarValue::Array(result))
        }
    }
}

/// A compiled `re_matches` pattern whose capture slots are reused for every row.
struct CompiledPattern {
    regex: Regex,
    locations: CaptureLocations,
}

impl CompiledPattern {
    fn new(pattern: &str) -> Result<Self> {
        let regex = Regex::new(pattern)
            .map_err(|e| DataFusionError::Execution(format!("Invalid regex pattern: {e}")))?;
        let locations = regex.capture_locations();
        Ok(Self { regex, locations })
    }

    /// Appends one value per match in `value` and reports whether anything matched.
    fn append_matches<O: OffsetSizeTrait>(
        &mut self,
        value: &str,
        out: &mut GenericStringBuilder<O>,
    ) -> bool {
        let mut has_match = false;
        let mut start = 0;
        let mut last_end = None;
        while start <= value.len() {
            let Some(m) = self
                .regex
                .captures_read_at(&mut self.locations, value, start)
            else {
                break;
            };
            // Like `captures_iter`, skip an empty match where the previous match ended.
            if m.is_empty() && last_end == Some(m.end()) {
                start += 1;
                continue;
            }
            start = m.end();
            last_end = Some(m.end());
            out.append_value(strip_quotes(self.innermost_group(value)));
            has_match = true;
        }
        has_match
    }

    /// The innermost group that took part in the match, so `"v":(("(x)")|(\d+))` yields `x`.
    fn innermost_group<'h>(&self, value: &'h str) -> &'h str {
        let (start, end) = (2..self.locations.len())
            .rev()
            .chain([1, 0])
            .find_map(|group| self.locations.get(group))
            .unwrap_or_default();
        &value[start..end]
    }
}

fn regexp_matches_func(args: &[ArrayRef]) -> Result<ArrayRef> {
    let (values, patterns) = (&args[0], &args[1]);
    match (values.data_type(), patterns.data_type()) {
        (Utf8, Utf8) => {
            regexp_matches::<i32, _, _>(values.as_string::<i32>(), patterns.as_string::<i32>())
        }
        (LargeUtf8, LargeUtf8) => {
            regexp_matches::<i64, _, _>(values.as_string::<i64>(), patterns.as_string::<i64>())
        }
        (Utf8View, Utf8) => {
            regexp_matches::<i32, _, _>(values.as_string_view(), patterns.as_string::<i32>())
        }
        (Utf8View, Utf8View) => {
            regexp_matches::<i32, _, _>(values.as_string_view(), patterns.as_string_view())
        }
        (values, patterns) => exec_err!(
            "unsupported data types {values:?} and {patterns:?} for function regexp_matches"
        ),
    }
}

/// Extracts all matches of a regular expression from a string column.
/// `O` sets the offsets of the returned string list.
pub fn regexp_matches<'a, O, V, P>(values: V, regex: P) -> Result<ArrayRef>
where
    O: OffsetSizeTrait,
    V: StringArrayType<'a>,
    P: StringArrayType<'a>,
{
    let is_scalar_pattern = regex.len() == 1;
    // A pattern compiles on the first non-null row that needs it, so an all-null batch never
    // rejects it, and a pattern column compiles each distinct pattern once per batch.
    let mut scalar_pattern = None;
    let mut column_patterns: HashMap<&'a str, CompiledPattern> = HashMap::new();

    let mut list_builder = ListBuilder::new(GenericStringBuilder::<O>::new());
    for i in 0..values.len() {
        let pattern_row = if is_scalar_pattern { 0 } else { i };
        if values.is_null(i) || regex.is_null(pattern_row) {
            list_builder.append(false);
            continue;
        }
        let pattern = regex.value(pattern_row);
        let compiled = if is_scalar_pattern {
            match scalar_pattern {
                Some(ref mut compiled) => compiled,
                None => scalar_pattern.insert(CompiledPattern::new(pattern)?),
            }
        } else {
            match column_patterns.entry(pattern) {
                Entry::Occupied(entry) => entry.into_mut(),
                Entry::Vacant(entry) => entry.insert(CompiledPattern::new(pattern)?),
            }
        };
        let has_match = compiled.append_matches(values.value(i), list_builder.values());
        list_builder.append(has_match);
    }

    Ok(Arc::new(list_builder.finish()))
}

fn strip_quotes(matched: &str) -> &str {
    matched
        .strip_prefix('"')
        .and_then(|inner| inner.strip_suffix('"'))
        .unwrap_or(matched)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::array::{ListArray, RecordBatch, StringArray, StringViewArray};
    use arrow_schema::Schema;
    use datafusion::{
        assert_batches_eq, config::ConfigOptions, datasource::MemTable,
        logical_expr::ScalarUDFImpl, prelude::SessionContext,
    };

    use super::*;

    #[test]
    fn test_regexp_matches_func_name() {
        let func = RegexpMatchesFunc::new();
        assert_eq!(func.name(), REGEX_MATCHES_UDF_NAME);
    }

    #[test]
    fn test_regexp_matches_direct_finds_matches() {
        let values = StringArray::from(vec!["abc123def456"]);
        let pattern = StringArray::from(vec!["(\\d+)"]);
        let args: Vec<ArrayRef> = vec![Arc::new(values), Arc::new(pattern)];
        let result = regexp_matches_func(&args).unwrap();
        let list = result.as_any().downcast_ref::<ListArray>().unwrap();
        assert!(!list.is_null(0));
    }

    #[test]
    fn test_regexp_matches_lone_quote_does_not_panic() {
        let values = StringArray::from(vec![r#"""#]);
        let pattern = StringArray::from(vec![r#"(")"#]);
        let args: Vec<ArrayRef> = vec![Arc::new(values), Arc::new(pattern)];
        let result = regexp_matches_func(&args).unwrap();
        let list = result.as_any().downcast_ref::<ListArray>().unwrap();
        assert!(!list.is_null(0));
    }

    #[test]
    fn test_regexp_matches_direct_no_match_returns_null_row() {
        let values = StringArray::from(vec!["no digits here"]);
        let pattern = StringArray::from(vec!["(\\d+)"]);
        let args: Vec<ArrayRef> = vec![Arc::new(values), Arc::new(pattern)];
        let result = regexp_matches_func(&args).unwrap();
        let list = result.as_any().downcast_ref::<ListArray>().unwrap();
        assert!(list.is_null(0));
    }

    #[tokio::test]
    async fn test_re_matches_extract_all_numbers_as_scalar() {
        let sql = "SELECT re_matches(log, '(\\d+)') AS matches FROM t";

        // Define schema
        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));

        // Define data
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![
                "abc123def456",
                "no match here",
                "789ghi123",
            ]))],
        )
        .unwrap();

        // Create a session context
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCHES_UDF.clone());

        // Register the table
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        // Execute SQL
        let df = ctx.sql(sql).await.unwrap();
        let results = df.collect().await.unwrap();

        // Expected output
        let expected = [
            "+------------+",
            "| matches    |",
            "+------------+",
            "| [123, 456] |",
            "|            |",
            "| [789, 123] |",
            "+------------+",
        ];

        assert_batches_eq!(expected, &results);
    }

    #[tokio::test]
    async fn test_re_matches_regex_as_array() {
        let sql = "SELECT re_matches(log, regex) AS matches FROM t";

        // Define schema
        let schema = Arc::new(Schema::new(vec![
            Field::new("log", DataType::Utf8, true), // Allow NULLs in `log`
            Field::new("regex", DataType::Utf8, true), // Allow NULLs in `regex`
        ]));

        // Define data
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec![
                    Some("abc123def456"),  // Normal case: numbers in the string
                    Some("no match here"), // No match case
                    Some("789ghi123"),     // Multiple matches
                    None,                  // NULL log
                    Some(""),              // Empty string
                ])),
                Arc::new(StringArray::from(vec![
                    Some("\\d+"),     // Match any digits
                    Some("no match"), // Match literal "no match"
                    Some("ghi"),      // Match substring "ghi"
                    Some("\\w+"),     // Match any word (NULL log should return NULL)
                    None,             // NULL regex
                ])),
            ],
        )
        .unwrap();

        // Create a session context
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCHES_UDF.clone());

        // Register the table
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        // Execute SQL
        let df = ctx.sql(sql).await.unwrap();
        let results = df.collect().await.unwrap();

        // Expected output
        let expected = [
            "+------------+",
            "| matches    |",
            "+------------+",
            "| [123, 456] |", // Matches "\\d+" for "abc123def456"
            "| [no match] |", // Matches "no match" for "no match here"
            "| [ghi]      |", // Matches "ghi" for "789ghi123"
            "|            |", // NULL log should return NULL
            "|            |", // Empty string, no match
            "+------------+",
        ];

        assert_batches_eq!(expected, &results);
    }

    #[tokio::test]
    async fn test_re_matches_extract_json_values() {
        // Use a named capture group and reference it in the SQL
        let sql = "SELECT re_matches(json_data, '\"bt\":\"([^\"]+)\"') AS matches FROM t";

        // Define schema
        let schema = Arc::new(Schema::new(vec![Field::new(
            "json_data",
            DataType::Utf8,
            false,
        )]));

        // Define test data
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![
                r#"[{"bt":"login_benefit","cl":0},{"bt":"FDFS","cl":0},{"bt":"fdfsFirst","cl":0}]"#,
                r#"{"bt":"single_value"}"#,
                r#"{"other":"no_match"}"#,
                r#"[{"bt":"value1"},{"bt":"value2"}]"#,
            ]))],
        )
        .unwrap();

        // Create a session context
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCHES_UDF.clone());

        // Register the table
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        // Execute SQL
        let df = ctx.sql(sql).await.unwrap();
        let results = df.collect().await.unwrap();

        // Expected output
        let expected = [
            "+----------------------------------+",
            "| matches                          |",
            "+----------------------------------+",
            "| [login_benefit, FDFS, fdfsFirst] |",
            "| [single_value]                   |",
            "|                                  |",
            "| [value1, value2]                 |",
            "+----------------------------------+",
        ];

        assert_batches_eq!(expected, &results);
    }

    #[tokio::test]
    async fn test_re_matches_optional_capture_groups() {
        let sql = "SELECT re_matches(text, '\"value\":(\"([^\"]+)\"|\\d+)') AS matches FROM t";

        // Define schema
        let schema = Arc::new(Schema::new(vec![Field::new("text", DataType::Utf8, false)]));

        // Define test data with mixed formats
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![
                r#"{"value":"quoted"}"#,          // Value in quotes
                r#"{"value":123}"#,               // Numeric value without quotes
                r#"{"value":"abc","value":456}"#, // Mixed in same string
            ]))],
        )
        .unwrap();

        // Create a session context
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCHES_UDF.clone());

        // Register the table
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        // Execute SQL
        let df = ctx.sql(sql).await.unwrap();
        let results = df.collect().await.unwrap();

        // Expected output
        let expected = [
            "+------------+",
            "| matches    |",
            "+------------+",
            "| [quoted]   |", // Should capture the inner value
            "| [123]      |", // Should capture the number
            "| [abc, 456] |", // Should capture both values
            "+------------+",
        ];

        assert_batches_eq!(expected, &results);
    }

    #[tokio::test]
    async fn test_regexp_matches_null_scalar_pattern() {
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCHES_UDF.clone());
        let sql = "SELECT re_matches('gateway', CAST(NULL AS VARCHAR)) IS NULL AS missing";
        let expected = [
            "+---------+",
            "| missing |",
            "+---------+",
            "| true    |",
            "+---------+",
        ];
        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        assert_batches_eq!(expected, &result);
        for rows in [1, 2] {
            let schema = Arc::new(Schema::new(vec![Field::new("job", DataType::Utf8, true)]));
            let batch = RecordBatch::try_new(
                schema.clone(),
                vec![Arc::new(StringArray::from(vec!["gateway"; rows]))],
            )
            .unwrap();
            ctx.register_table(
                "t",
                Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
            )
            .unwrap();
            let sql = "SELECT re_matches(job, CAST(NULL AS VARCHAR)) IS NULL AS missing FROM t";
            let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
            let mut expected = vec!["+---------+", "| missing |", "+---------+"];
            expected.extend(std::iter::repeat_n("| true    |", rows));
            expected.push("+---------+");
            assert_batches_eq!(expected, &result);
            ctx.deregister_table("t").unwrap();
        }
    }

    #[test]
    fn invalid_scalar_pattern_preserves_null_batch_behavior() {
        let udf = RegexpMatchesFunc::new();
        let log = Arc::new(Field::new("log", Utf8, true));
        let pattern = Arc::new(Field::new("pattern", Utf8, true));
        let result = Arc::new(Field::new(
            "matches",
            udf.return_type(&[Utf8]).unwrap(),
            true,
        ));
        let evaluate = |values: Vec<Option<&str>>| {
            udf.invoke_with_args(ScalarFunctionArgs {
                number_rows: values.len(),
                args: vec![
                    ColumnarValue::Array(Arc::new(StringArray::from(values))),
                    ColumnarValue::Scalar(ScalarValue::Utf8(Some("[".to_owned()))),
                ],
                arg_fields: vec![Arc::clone(&log), Arc::clone(&pattern)],
                return_field: Arc::clone(&result),
                config_options: Arc::new(ConfigOptions::default()),
            })
        };
        let ColumnarValue::Array(all_null) = evaluate(vec![None, None]).unwrap() else {
            panic!("expected array");
        };
        assert_eq!(all_null.null_count(), 2);
        let err = evaluate(vec![None, Some("gateway")]).unwrap_err();
        assert!(err.to_string().contains("Invalid regex pattern"));
    }

    fn captures_iter_reference(re: &Regex, value: &str) -> Vec<String> {
        re.captures_iter(value)
            .map(|cap| {
                let matched = (2..cap.len())
                    .rev()
                    .find_map(|group| cap.get(group))
                    .or_else(|| cap.get(1))
                    .or_else(|| cap.get(0))
                    .unwrap();
                strip_quotes(matched.as_str()).to_owned()
            })
            .collect()
    }

    fn list_rows(result: &ArrayRef) -> Vec<Option<String>> {
        let list = result.as_any().downcast_ref::<ListArray>().unwrap();
        (0..list.len())
            .map(|row| {
                list.is_valid(row).then(|| {
                    let items = list.value(row);
                    let items = items.as_any().downcast_ref::<StringArray>().unwrap();
                    items
                        .iter()
                        .map(Option::unwrap)
                        .collect::<Vec<_>>()
                        .join(",")
                })
            })
            .collect()
    }

    #[test]
    fn append_matches_agrees_with_captures_iter() {
        let patterns = [
            "",
            "a*",
            "x*",
            r"\b",
            "é*",
            "^",
            "$",
            r"(\d+)",
            r"(a)|(b)",
            r"(\w)=(\w)",
            r#""value":(("([^"]+)")|(\d+))"#,
        ];
        let values = [
            "",
            "abc",
            "aaa bbb",
            "héllo wörld",
            "日本語",
            "a1b22c333",
            "k=v x=y",
            r#"{"value":"hello","value":42}"#,
        ];
        for pattern in patterns {
            let mut compiled = CompiledPattern::new(pattern).unwrap();
            for value in values {
                let mut out = GenericStringBuilder::<i32>::new();
                let has_match = compiled.append_matches(value, &mut out);
                let got: Vec<String> = out.finish().iter().map(|v| v.unwrap().to_owned()).collect();
                let expected = captures_iter_reference(&compiled.regex, value);
                assert_eq!(got, expected, "pattern {pattern:?} on {value:?}");
                assert_eq!(has_match, !expected.is_empty());
            }
        }
    }

    #[test]
    fn pattern_column_compiles_each_row_pattern() {
        let values = StringArray::from(vec![Some("a1"), Some("b2"), Some("c3"), Some("d4"), None]);
        let patterns = StringArray::from(vec![
            Some(r"(\d)"),
            Some(r"[a-z](\d)"),
            Some(r"(\d)"),
            None,
            Some("["),
        ]);
        let result = regexp_matches_func(&[Arc::new(values), Arc::new(patterns)]).unwrap();
        assert_eq!(
            list_rows(&result),
            [
                Some("1".into()),
                Some("2".into()),
                Some("3".into()),
                None,
                None
            ]
        );

        let values = StringArray::from(vec!["x", "y"]);
        let patterns = StringArray::from(vec!["(x)", "["]);
        let err = regexp_matches_func(&[Arc::new(values), Arc::new(patterns)]).unwrap_err();
        assert!(err.to_string().contains("Invalid regex pattern"));
    }
    #[tokio::test]
    async fn re_matches_reads_utf8view_without_cast() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("log", Utf8View, true),
            Field::new("pattern", Utf8View, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringViewArray::from(vec![
                    Some("status=200 status=404"),
                    None,
                    Some("no status"),
                ])),
                Arc::new(StringViewArray::from(vec![
                    Some(r"status=(\d+)"),
                    Some("x"),
                    None,
                ])),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCHES_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let sql = r"SELECT re_matches(log, 'status=(\d+)') AS by_literal, re_matches(log, pattern) AS by_column FROM t";
        let df = ctx.sql(sql).await.unwrap();
        let item = Arc::new(Field::new("item", Utf8, true));
        assert_eq!(df.schema().field(0).data_type(), &List(Arc::clone(&item)));
        assert_eq!(df.schema().field(1).data_type(), &List(item));
        let plan = df.clone().into_optimized_plan().unwrap();
        let plan = plan.display_indent().to_string();
        assert!(!plan.contains("CAST"), "{plan}");

        let result = df.collect().await.unwrap();
        let expected = [
            "+------------+------------+",
            "| by_literal | by_column  |",
            "+------------+------------+",
            "| [200, 404] | [200, 404] |",
            "|            |            |",
            "|            |            |",
            "+------------+------------+",
        ];
        assert_batches_eq!(expected, &result);
    }
}
