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

use std::sync::{Arc, LazyLock as Lazy};

use arrow::array::{Array, ArrayRef, GenericStringBuilder, ListBuilder, OffsetSizeTrait};
use arrow_schema::Field;
use datafusion::{
    arrow::datatypes::DataType::{self, *},
    common::{ScalarValue, cast::as_generic_string_array, exec_err},
    error::{DataFusionError, Result},
    logical_expr::{
        ColumnarValue, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, TypeSignature,
        Volatility,
    },
};
use regex::Regex;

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
        let values_have_data = match &args.args[0] {
            ColumnarValue::Scalar(value) => !value.is_null(),
            ColumnarValue::Array(values) => values.null_count() < values.len(),
        };
        let mut arrays = Vec::with_capacity(args.args.len());
        for (index, arg) in args.args.into_iter().enumerate() {
            // All-null batches with multiple rows currently skip regex compilation.
            let length = if index == 1
                && inferred_length > 1
                && values_have_data
                && matches!(arg, ColumnarValue::Scalar(_))
            {
                1
            } else {
                inferred_length
            };
            arrays.push(arg.into_array(length)?);
        }

        let result = regexp_matches_func(&arrays)?;
        if is_scalar {
            let scaler = ScalarValue::try_from_array(&result, 0)?;
            Ok(ColumnarValue::Scalar(scaler))
        } else {
            Ok(ColumnarValue::Array(result))
        }
    }
}

fn regexp_matches_func(args: &[ArrayRef]) -> Result<ArrayRef> {
    match args[0].data_type() {
        Utf8 => regexp_matches::<i32>(args),
        LargeUtf8 => regexp_matches::<i64>(args),
        other => {
            exec_err!("unsupported data type {other:?} for function regexp_matches")
        }
    }
}

/// Extracts all matches of a regular expression from a string column.
/// The function supports both scalar and array inputs.
pub fn regexp_matches<T: OffsetSizeTrait>(args: &[ArrayRef]) -> Result<ArrayRef> {
    let values = as_generic_string_array::<T>(&args[0])?;
    let regex = as_generic_string_array::<T>(&args[1])?;

    // Scalar is a single regex pattern
    // Check if the regex pattern is a scalar
    let is_scalar_pattern = regex.len() == 1;

    // Precompile the regex if it's scalar
    let scalar_regex = if is_scalar_pattern && !regex.is_null(0) {
        Some(
            Regex::new(regex.value(0))
                .map_err(|e| DataFusionError::Execution(format!("Invalid regex pattern: {e}")))?,
        )
    } else {
        None
    };

    let mut list_builder = ListBuilder::new(GenericStringBuilder::<T>::new());

    for i in 0..values.len() {
        if values.is_null(i) || regex.is_null(if is_scalar_pattern { 0 } else { i }) {
            // Append NULL for this row
            list_builder.append(false);
            continue;
        }

        let value = values.value(i);

        let row_regex;
        let re = if let Some(re) = &scalar_regex {
            re
        } else {
            row_regex = Regex::new(regex.value(i))
                .map_err(|e| DataFusionError::Execution(format!("Invalid regex pattern: {e}")))?;
            &row_regex
        };

        let mut has_match = false;

        for cap in re.captures_iter(value) {
            // EXPLANATION OF REGEX CAPTURE GROUPS:
            // In a regex pattern like: '"value":(("([^"]+)")|(\d+))'
            // The groups are numbered from outside to inside:
            // Group 0: Always the entire match (e.g., "value":"hello")
            // Group 1: First explicit group (e.g., "hello")
            // Group 2+: Nested groups (e.g., hello - without quotes)
            //
            // Example:
            // Pattern: '"value":(("([^"]+)")|(\d+))'
            // Input:   '{"value":"hello"}'
            // Group 0: "value":"hello"    (full match)
            // Group 1: "hello"            (outer capture)
            // Group 2: "hello"            (middle capture)
            // Group 3: hello              (innermost capture - what we want!)

            // Try innermost capture group first, then work outwards
            let matched_value = (2..=cap.len()) // Start from 2 because: Group 0 is full match, Group 1 is first explicit group
                .rev() // Reverse the range to start from last group (innermost) to first group
                .find_map(|i| cap.get(i)) // Try to get each group, returns None if group didn't match
                .or_else(|| cap.get(1)) // If no inner groups matched, try the first explicit group
                .or_else(|| cap.get(0)) // If no groups matched at all, use the entire match
                .map(|m| m.as_str()); // Convert the match to a string slice

            if let Some(matched) = matched_value {
                // Clean up the matched value:
                // If the value is wrapped in quotes (like "hello"), remove them
                // If it's not (like 123), keep as is
                let cleaned =
                    if matched.len() >= 2 && matched.starts_with('"') && matched.ends_with('"') {
                        // Remove the surrounding quotes
                        &matched[1..matched.len() - 1]
                    } else {
                        matched
                    };
                list_builder.values().append_value(cleaned);
                has_match = true;
            }
        }

        list_builder.append(has_match);
    }

    Ok(Arc::new(list_builder.finish()))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::array::{ListArray, RecordBatch, StringArray};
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
        let result = regexp_matches::<i32>(&args).unwrap();
        let list = result.as_any().downcast_ref::<ListArray>().unwrap();
        assert!(!list.is_null(0));
    }

    #[test]
    fn test_regexp_matches_lone_quote_does_not_panic() {
        let values = StringArray::from(vec![r#"""#]);
        let pattern = StringArray::from(vec![r#"(")"#]);
        let args: Vec<ArrayRef> = vec![Arc::new(values), Arc::new(pattern)];
        let result = regexp_matches::<i32>(&args).unwrap();
        let list = result.as_any().downcast_ref::<ListArray>().unwrap();
        assert!(!list.is_null(0));
    }

    #[test]
    fn test_regexp_matches_direct_no_match_returns_null_row() {
        let values = StringArray::from(vec!["no digits here"]);
        let pattern = StringArray::from(vec!["(\\d+)"]);
        let args: Vec<ArrayRef> = vec![Arc::new(values), Arc::new(pattern)];
        let result = regexp_matches::<i32>(&args).unwrap();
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
}
