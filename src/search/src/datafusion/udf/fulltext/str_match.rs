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

use datafusion::{
    arrow::{
        array::{ArrayRef, AsArray, BooleanArray, StringArrayType},
        buffer::BooleanBuffer,
        compute::can_cast_types,
        datatypes::DataType,
    },
    common::{ScalarValue, exec_err, plan_err},
    error::{DataFusionError, Result},
    logical_expr::{
        ColumnarValue, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, Volatility,
    },
    sql::sqlparser::parser::ParserError,
};

use crate::datafusion::udf::{
    MATCH_FIELD_IGNORE_CASE_UDF_NAME, MATCH_FIELD_UDF_NAME, STR_MATCH_UDF_IGNORE_CASE_NAME,
    STR_MATCH_UDF_NAME,
};

const ASCII_LINEAR_THRESHOLD: usize = 16;

/// Implementation of str_match
pub static STR_MATCH_UDF: Lazy<ScalarUDF> = Lazy::new(|| ScalarUDF::from(StrMatchUdf::new(false)));

/// Implementation of str_match_ignore_case
pub static STR_MATCH_IGNORE_CASE_UDF: Lazy<ScalarUDF> =
    Lazy::new(|| ScalarUDF::from(StrMatchUdf::new(true)));

#[derive(Debug, Clone, Hash, Eq, PartialEq)]
struct StrMatchUdf {
    signature: Signature,
    case_insensitive: bool,
}

impl StrMatchUdf {
    fn new(case_insensitive: bool) -> Self {
        Self {
            signature: Signature::user_defined(Volatility::Immutable),
            case_insensitive,
        }
    }
}

impl ScalarUDFImpl for StrMatchUdf {
    fn name(&self) -> &str {
        if self.case_insensitive {
            STR_MATCH_UDF_IGNORE_CASE_NAME
        } else {
            STR_MATCH_UDF_NAME
        }
    }

    fn aliases(&self) -> &[String] {
        static ALIASES: Lazy<Vec<String>> = Lazy::new(|| vec![MATCH_FIELD_UDF_NAME.to_string()]);
        static IGNORE_CASE_ALIASES: Lazy<Vec<String>> =
            Lazy::new(|| vec![MATCH_FIELD_IGNORE_CASE_UDF_NAME.to_string()]);
        if self.case_insensitive {
            &IGNORE_CASE_ALIASES
        } else {
            &ALIASES
        }
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    // Keeps each string type so no column is cast; the needle is always a scalar.
    fn coerce_types(&self, arg_types: &[DataType]) -> Result<Vec<DataType>> {
        let coerced = (arg_types.len() == 2)
            .then(|| {
                arg_types
                    .iter()
                    .map(|data_type| match data_type {
                        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View => {
                            Some(data_type.clone())
                        }
                        _ if can_cast_types(data_type, &DataType::Utf8) => Some(DataType::Utf8),
                        _ => None,
                    })
                    .collect::<Option<Vec<_>>>()
            })
            .flatten();
        match coerced {
            Some(types) => Ok(types),
            // The UI's function-argument hint matches this text.
            None => plan_err!(
                "Failed to coerce arguments to satisfy a call to '{}' function: got {arg_types:?}",
                self.name()
            ),
        }
    }

    fn return_type(&self, _arg_types: &[DataType]) -> Result<DataType> {
        Ok(DataType::Boolean)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        str_match_impl(&args.args, self.case_insensitive)
    }
}

enum StrMatcher {
    Empty,
    Exact(memchr::memmem::Finder<'static>),
    AsciiIgnoreCase {
        needle_lower: Vec<u8>,
        first_upper: u8,
        finder: memchr::memmem::Finder<'static>,
    },
    UnicodeIgnoreCase {
        finder: memchr::memmem::Finder<'static>,
        needle_is_non_ascii: bool,
    },
}

impl StrMatcher {
    fn new(needle: &str, case_insensitive: bool) -> Self {
        if needle.is_empty() {
            return Self::Empty;
        }
        if !case_insensitive {
            return Self::Exact(memchr::memmem::Finder::new(needle.as_bytes()).into_owned());
        }
        if needle.is_ascii() {
            let needle_lower = needle.to_ascii_lowercase().into_bytes();
            let first_upper = needle_lower[0].to_ascii_uppercase();
            let finder = memchr::memmem::Finder::new(&needle_lower).into_owned();
            Self::AsciiIgnoreCase {
                needle_lower,
                first_upper,
                finder,
            }
        } else {
            let lower = needle.to_lowercase();
            let needle_is_non_ascii = !lower.is_ascii();
            Self::UnicodeIgnoreCase {
                finder: memchr::memmem::Finder::new(lower.as_bytes()).into_owned(),
                needle_is_non_ascii,
            }
        }
    }

    fn is_match(&self, haystack: &str) -> bool {
        match self {
            Self::Empty => true,
            Self::Exact(finder) => finder.find(haystack.as_bytes()).is_some(),
            Self::AsciiIgnoreCase {
                needle_lower,
                first_upper,
                finder,
            } => {
                // Non-ASCII haystacks (e.g. 'K' -> 'k') need full Unicode case folding.
                if !haystack.is_ascii() {
                    return finder.find(haystack.to_lowercase().as_bytes()).is_some();
                }
                if needle_lower.len() >= ASCII_LINEAR_THRESHOLD {
                    if needle_lower.len() > haystack.len() {
                        return false;
                    }
                    return finder
                        .find(haystack.to_ascii_lowercase().as_bytes())
                        .is_some();
                }
                contains_ascii_ignore_case(haystack.as_bytes(), needle_lower, *first_upper)
            }
            Self::UnicodeIgnoreCase {
                finder,
                needle_is_non_ascii,
            } => {
                if *needle_is_non_ascii && haystack.is_ascii() {
                    return false;
                }
                finder.find(haystack.to_lowercase().as_bytes()).is_some()
            }
        }
    }

    fn match_array<'a, S: StringArrayType<'a>>(&self, haystack: S) -> BooleanArray {
        match self {
            Self::Empty => BooleanArray::new(
                BooleanBuffer::new_set(haystack.len()),
                haystack.nulls().cloned(),
            ),
            Self::Exact(finder) => {
                collect_bool_array(haystack, |s| finder.find(s.as_bytes()).is_some())
            }
            Self::AsciiIgnoreCase {
                needle_lower,
                first_upper,
                finder,
            } => {
                let mut scratch = Vec::new();
                collect_bool_array(haystack, |s| {
                    // Non-ASCII haystacks (e.g. 'K' -> 'k') need full Unicode case folding.
                    if !s.is_ascii() {
                        return finder.find(s.to_lowercase().as_bytes()).is_some();
                    }
                    if needle_lower.len() >= ASCII_LINEAR_THRESHOLD {
                        if needle_lower.len() > s.len() {
                            return false;
                        }
                        scratch.clear();
                        scratch.extend(s.bytes().map(|b| b.to_ascii_lowercase()));
                        return finder.find(&scratch).is_some();
                    }
                    contains_ascii_ignore_case(s.as_bytes(), needle_lower, *first_upper)
                })
            }
            Self::UnicodeIgnoreCase {
                finder,
                needle_is_non_ascii,
            } => collect_bool_array(haystack, |s| {
                if *needle_is_non_ascii && s.is_ascii() {
                    return false;
                }
                finder.find(s.to_lowercase().as_bytes()).is_some()
            }),
        }
    }
}

fn str_match_impl(args: &[ColumnarValue], case_insensitive: bool) -> Result<ColumnarValue> {
    if args.len() != 2 {
        return Err(DataFusionError::SQL(
            Box::new(ParserError::ParserError(
                "str_match UDF expects two string".to_string(),
            )),
            None,
        ));
    }

    let needle = match &args[1] {
        ColumnarValue::Scalar(needle) => needle.try_as_str().flatten(),
        ColumnarValue::Array(_) => None,
    };
    let Some(needle) = needle else {
        return Err(DataFusionError::SQL(
            Box::new(ParserError::ParserError(
                "Invalid argument types[needle] to str_match function".to_string(),
            )),
            None,
        ));
    };

    let matcher = StrMatcher::new(needle, case_insensitive);
    match &args[0] {
        // Parquet pushdown replaces constant or missing columns with scalars.
        ColumnarValue::Scalar(sv) => {
            let haystack = match sv {
                ScalarValue::Utf8(s) | ScalarValue::LargeUtf8(s) | ScalarValue::Utf8View(s) => {
                    s.as_deref()
                }
                ScalarValue::Null => None,
                other => {
                    return exec_err!(
                        "str_match expects a string haystack, got {}",
                        other.data_type()
                    );
                }
            };
            Ok(ColumnarValue::Scalar(ScalarValue::Boolean(
                haystack.map(|h| matcher.is_match(h)),
            )))
        }
        ColumnarValue::Array(haystack) => {
            let array = match haystack.data_type() {
                DataType::Utf8 => matcher.match_array(haystack.as_string::<i32>()),
                DataType::LargeUtf8 => matcher.match_array(haystack.as_string::<i64>()),
                DataType::Utf8View => matcher.match_array(haystack.as_string_view()),
                other => return exec_err!("str_match expects a string haystack, got {other}"),
            };
            Ok(ColumnarValue::from(Arc::new(array) as ArrayRef))
        }
    }
}

fn collect_bool_array<'a, S: StringArrayType<'a>>(
    haystack: S,
    mut predicate: impl FnMut(&str) -> bool,
) -> BooleanArray {
    let values = if haystack.null_count() == 0 {
        BooleanBuffer::collect_bool(haystack.len(), |i| predicate(haystack.value(i)))
    } else {
        BooleanBuffer::collect_bool(haystack.len(), |i| {
            haystack.is_valid(i) && predicate(haystack.value(i))
        })
    };
    BooleanArray::new(values, haystack.nulls().cloned())
}

fn contains_ascii_ignore_case(haystack: &[u8], needle_lower: &[u8], first_upper: u8) -> bool {
    let needle_len = needle_lower.len();
    if needle_len > haystack.len() {
        return false;
    }
    let first_lower = needle_lower[0];
    let search_end = haystack.len() - needle_len + 1;
    let search_slice = &haystack[..search_end];
    if needle_len == 1 {
        return if first_lower == first_upper {
            memchr::memchr(first_lower, search_slice).is_some()
        } else {
            memchr::memchr2(first_lower, first_upper, search_slice).is_some()
        };
    }

    let tail = &needle_lower[1..];
    let mut offset = 0;
    while offset < search_end {
        let found = if first_lower == first_upper {
            memchr::memchr(first_lower, &search_slice[offset..])
        } else {
            memchr::memchr2(first_lower, first_upper, &search_slice[offset..])
        };
        let Some(pos) = found else {
            return false;
        };
        let start = offset + pos;
        if haystack[start + 1..start + needle_len].eq_ignore_ascii_case(tail) {
            return true;
        }
        offset = start + 1;
    }
    false
}

#[cfg(test)]
mod tests {
    use std::fs::File;

    use arrow::array::{Array, LargeStringArray, StringArray, StringViewArray};
    use datafusion::{
        arrow::{
            array::Int64Array,
            datatypes::{Field, Schema},
            record_batch::RecordBatch,
        },
        datasource::MemTable,
        prelude::{ParquetReadOptions, SessionConfig, SessionContext},
    };
    use parquet::arrow::ArrowWriter;

    use super::*;
    use crate::datafusion::exec::register_builtin_udfs;

    #[test]
    fn test_str_match_udf_name() {
        let udf = StrMatchUdf::new(false);
        assert_eq!(udf.name(), STR_MATCH_UDF_NAME);
    }

    #[test]
    fn test_str_match_udf_return_type_is_boolean() {
        let udf = StrMatchUdf::new(false);
        let rt = udf.return_type(&[]).unwrap();
        assert_eq!(rt, DataType::Boolean);
    }

    #[test]
    fn test_str_match_ignore_case_udf_name() {
        let udf = StrMatchUdf::new(true);
        assert_eq!(udf.name(), STR_MATCH_UDF_IGNORE_CASE_NAME);
    }

    #[test]
    fn test_str_match_ignore_case_return_type_is_boolean() {
        let udf = StrMatchUdf::new(true);
        let rt = udf.return_type(&[]).unwrap();
        assert_eq!(rt, DataType::Boolean);
    }

    #[test]
    fn test_str_match_udf_aliases_include_match_field() {
        let udf = StrMatchUdf::new(false);
        let aliases = udf.aliases();
        assert!(aliases.iter().any(|a| a == MATCH_FIELD_UDF_NAME));
    }

    #[tokio::test]
    async fn test_str_match_udf() {
        let sql = vec![
            "select * from t where str_match(log, 'es') and str_match_ignore_case(city, 'be')",
            "select * from t where str_match(log, 'es') and str_match_ignore_case(city, 'BE')",
            "select * from t where str_match(log, 'es') and str_match_ignore_case(city, '')",
            "select * from t where match_field(log, 'es') and match_field_ignore_case(city, 'be')",
            "select * from t where match_field(log, 'es') and match_field_ignore_case(city, 'BE')",
            "select * from t where match_field(log, 'es') and match_field_ignore_case(city, '')",
        ];

        // define a schema.
        let schema = Arc::new(Schema::new(vec![
            Field::new("log", DataType::Utf8, false),
            Field::new("id", DataType::Int64, false),
            Field::new("city", DataType::Utf8, false),
        ]));

        // define data.
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["this", "is", "a", "test"])),
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
                Arc::new(StringArray::from(vec![
                    "New York",
                    "Pune",
                    "San Francisco",
                    "Beijing",
                ])),
            ],
        )
        .unwrap();

        // declare a new context. In spark API, this corresponds to a new spark
        // SQLsession
        let ctx = SessionContext::new();
        ctx.register_udf(STR_MATCH_UDF.clone());
        ctx.register_udf(STR_MATCH_IGNORE_CASE_UDF.clone());

        // declare a table in memory. In spark API, this corresponds to
        // createDataFrame(...).
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        for sql in sql {
            let df = ctx.sql(sql).await.unwrap();
            let result = df.collect().await.unwrap();
            let count = result.iter().map(|batch| batch.num_rows()).sum::<usize>();
            assert!(count > 0);
        }
    }

    #[tokio::test]
    async fn test_str_match_reads_every_string_type_without_a_cast() {
        let rows = [Some("Hello world 42"), Some(""), None];
        let schema = Arc::new(Schema::new(vec![
            Field::new("s", DataType::Utf8, true),
            Field::new("v", DataType::Utf8View, true),
            Field::new("l", DataType::LargeUtf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from_iter(rows)),
                Arc::new(StringViewArray::from_iter(rows)),
                Arc::new(LargeStringArray::from_iter(rows)),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new();
        register_builtin_udfs(&ctx);
        let table = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(table)).unwrap();
        let expected = BooleanArray::from(vec![Some(true), Some(false), None]);
        for expr in [
            "str_match({c}, 'world')",
            "str_match({c}, arrow_cast('world', 'Utf8View'))",
            "str_match_ignore_case({c}, 'HELLO')",
            "match_field({c}, 'world')",
        ] {
            for column in ["s", "v", "l"] {
                let sql = format!("SELECT {} AS r FROM t", expr.replace("{c}", column));
                let df = ctx.sql(&sql).await.unwrap();
                let plan = df.clone().into_optimized_plan().unwrap();
                let plan = plan.display_indent().to_string();
                assert!(!plan.contains("CAST"), "{expr} on {column}\n{plan}");
                let batches = df.collect().await.unwrap();
                assert_eq!(batches.len(), 1, "{expr} on {column}");
                assert_eq!(
                    batches[0].column(0).as_boolean(),
                    &expected,
                    "{expr} on {column}"
                );
            }
        }
    }

    #[test]
    fn test_str_match_coerce_types_keeps_each_string_type() {
        use DataType::*;
        let udf = StrMatchUdf::new(false);
        assert_eq!(
            udf.coerce_types(&[Utf8, Utf8View]).unwrap(),
            [Utf8, Utf8View]
        );
        assert_eq!(
            udf.coerce_types(&[LargeUtf8, Null]).unwrap(),
            [LargeUtf8, Utf8]
        );
        assert_eq!(
            udf.coerce_types(&[Int64, Utf8View]).unwrap(),
            [Utf8, Utf8View]
        );
    }

    #[tokio::test]
    async fn test_str_match_wrong_arguments_keep_the_ui_hint_text() {
        let ctx = SessionContext::new();
        register_builtin_udfs(&ctx);
        for sql in [
            "SELECT str_match('a')",
            "SELECT str_match_ignore_case('a', 'b', 'c')",
        ] {
            let err = ctx.sql(sql).await.unwrap_err().to_string();
            assert!(
                err.contains("Failed to coerce arguments to satisfy a call to 'str_match"),
                "{sql}: {err}"
            );
        }
    }

    #[test]
    fn test_str_match_impl_wrong_arg_count_errors() {
        let result = str_match_impl(&[], false);
        assert!(result.is_err());
    }

    #[test]
    fn test_str_match_impl_direct_match() {
        let haystack = Arc::new(StringArray::from(vec!["hello world", "foo bar"]));
        let args = [
            ColumnarValue::Array(haystack),
            ColumnarValue::Scalar(ScalarValue::Utf8(Some("world".to_string()))),
        ];
        let result = str_match_impl(&args, false).unwrap();
        if let ColumnarValue::Array(out) = result {
            let out = out.as_any().downcast_ref::<BooleanArray>().unwrap();
            assert!(out.value(0));
            assert!(!out.value(1));
        } else {
            panic!("expected array result");
        }
    }

    #[test]
    fn test_str_match_impl_case_insensitive() {
        let haystack = Arc::new(StringArray::from(vec!["Hello World"]));
        let args = [
            ColumnarValue::Array(haystack),
            ColumnarValue::Scalar(ScalarValue::Utf8(Some("world".to_string()))),
        ];
        let result = str_match_impl(&args, true).unwrap();
        if let ColumnarValue::Array(out) = result {
            let out = out.as_any().downcast_ref::<BooleanArray>().unwrap();
            assert!(out.value(0));
        } else {
            panic!("expected array result");
        }
    }

    fn context(pushdown: bool) -> SessionContext {
        let config = SessionConfig::new()
            .set_bool("datafusion.execution.parquet.pushdown_filters", pushdown);
        let ctx = SessionContext::new_with_config(config);
        register_builtin_udfs(&ctx);
        ctx
    }

    async fn booleans(ctx: &SessionContext, sql: &str) -> Vec<Option<bool>> {
        ctx.sql(sql)
            .await
            .unwrap()
            .collect()
            .await
            .unwrap()
            .iter()
            .flat_map(|batch| {
                batch
                    .column(0)
                    .as_any()
                    .downcast_ref::<BooleanArray>()
                    .unwrap()
                    .iter()
            })
            .collect()
    }

    #[tokio::test]
    async fn test_str_match_scalar_haystack() {
        let ctx = context(true);
        for name in [
            "str_match",
            "str_match_ignore_case",
            "match_field",
            "match_field_ignore_case",
        ] {
            for (haystack, needle, expected) in [
                ("'gateway'", "'gate'", Some(true)),
                ("'other'", "'gate'", Some(false)),
                ("'gateway'", "''", Some(true)),
                ("''", "'gateway'", Some(false)),
                ("CAST(NULL AS VARCHAR)", "'gateway'", None),
            ] {
                let sql = format!("SELECT {name}({haystack}, {needle})");
                assert_eq!(booleans(&ctx, &sql).await, vec![expected], "{sql}");
            }
            let expected = name.contains("ignore_case");
            let sql = format!("SELECT {name}('Gateway', 'GATEWAY')");
            assert_eq!(booleans(&ctx, &sql).await, vec![Some(expected)], "{sql}");
        }
    }

    #[tokio::test]
    async fn test_parquet_pushdown_constant_null_and_missing_columns() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("level", DataType::Utf8, true),
            Field::new("job", DataType::Utf8, true),
        ]));
        for (case, jobs, expected) in [
            ("constant", Some(vec![Some("gateway"), Some("gateway")]), 2),
            ("mixed", Some(vec![Some("gateway"), Some("other")]), 1),
            ("nullable", Some(vec![Some("gateway"), None]), 1),
            ("null", Some(vec![None, None]), 0),
            ("missing", None, 0),
        ] {
            let dir = tempfile::tempdir().unwrap();
            let path = dir.path().join("data.parquet");
            let mut columns: Vec<ArrayRef> =
                vec![Arc::new(StringArray::from(vec!["info", "error"]))];
            let file_schema = if let Some(jobs) = jobs {
                columns.push(Arc::new(StringArray::from(jobs)));
                schema.clone()
            } else {
                Arc::new(Schema::new(vec![schema.field(0).clone()]))
            };
            let batch = RecordBatch::try_new(file_schema.clone(), columns).unwrap();
            let mut writer =
                ArrowWriter::try_new(File::create(&path).unwrap(), file_schema, None).unwrap();
            writer.write(&batch).unwrap();
            writer.close().unwrap();
            for pushdown in [false, true] {
                let ctx = context(pushdown);
                ctx.register_parquet(
                    "gateway",
                    path.to_str().unwrap(),
                    ParquetReadOptions::default().schema(&schema),
                )
                .await
                .unwrap();
                for predicate in [
                    "str_match(job, 'gateway')",
                    "str_match_ignore_case(job, 'GATEWAY')",
                    "match_field(job, 'gateway')",
                    "match_field_ignore_case(job, 'GATEWAY')",
                    "re_match(job, '^gateway$')",
                    "re_not_match(job, '^other$')",
                    "array_length(re_matches(job, '(gateway)')) > 0",
                ] {
                    let sql = format!("SELECT level FROM gateway WHERE {predicate} GROUP BY level");
                    let batches = ctx
                        .sql(&sql)
                        .await
                        .unwrap()
                        .collect()
                        .await
                        .unwrap_or_else(|err| panic!("{case}, pushdown={pushdown}, {sql}: {err}"));
                    let count: usize = batches.iter().map(|batch| batch.num_rows()).sum();
                    assert_eq!(count, expected, "{case}, pushdown={pushdown}, {sql}");
                }
            }
        }
    }

    #[test]
    fn test_str_match_ignore_case_table_driven_across_string_types() {
        type StrMatchCase<'a> = (
            &'a str,
            &'a str,
            bool,
            &'a [Option<&'a str>],
            &'a [Option<bool>],
        );
        let cases: &[StrMatchCase<'_>] = &[
            (
                "ascii_case_fold",
                "ErRoR",
                true,
                &[
                    Some("fatal error occurred"),
                    Some("ERROR"),
                    Some("eRrOr!"),
                    Some("ok"),
                    Some("err"),
                    Some(""),
                    None,
                ],
                &[
                    Some(true),
                    Some(true),
                    Some(true),
                    Some(false),
                    Some(false),
                    Some(false),
                    None,
                ],
            ),
            (
                "ascii_repeated_prefix",
                "AaB",
                true,
                &[Some("aaaaab"), Some("AAAB"), Some("aaac"), Some("ab")],
                &[Some(true), Some(true), Some(false), Some(false)],
            ),
            (
                "ascii_single_char_letter_and_digit",
                "X",
                true,
                &[Some("x"), Some("X"), Some("abcXdef"), Some("abc"), None],
                &[Some(true), Some(true), Some(true), Some(false), None],
            ),
            (
                "ascii_non_letter_first_byte",
                "/Api/V1",
                true,
                &[
                    Some("GET /api/v1/logs"),
                    Some("GET /API/V1"),
                    Some("/api/v2"),
                    Some("/api/"),
                ],
                &[Some(true), Some(true), Some(false), Some(false)],
            ),
            (
                "ascii_needle_longer_than_haystack",
                "long_needle",
                true,
                &[Some("short"), Some(""), Some("LONG_NEEDLE"), None],
                &[Some(false), Some(false), Some(true), None],
            ),
            (
                "empty_needle_preserves_nulls",
                "",
                true,
                &[Some("abc"), Some(""), None],
                &[Some(true), Some(true), None],
            ),
            (
                "unicode_non_ascii_needle_ignore_case",
                "CAFÉ",
                true,
                &[
                    Some("welcome to café"),
                    Some("CAFÉ"),
                    Some("cafe"),
                    Some("ascii only"),
                    None,
                ],
                &[Some(true), Some(true), Some(false), Some(false), None],
            ),
            (
                "unicode_kelvin_sign_folds_to_ascii_k",
                "k",
                true,
                &[Some("K"), Some("temp 300K"), Some("abc"), None],
                &[Some(true), Some(true), Some(false), None],
            ),
            (
                "long_ascii_needle_uses_linear_finder",
                "AAAAAAAAAAAAAAAAAB",
                true,
                &[
                    Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab"),
                    Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaac"),
                    Some("short"),
                    None,
                ],
                &[Some(true), Some(false), Some(false), None],
            ),
            (
                "case_sensitive_with_utf8_and_nulls",
                "Error",
                false,
                &[
                    Some("Error 500"),
                    Some("error 500"),
                    Some("café Error"),
                    None,
                ],
                &[Some(true), Some(false), Some(true), None],
            ),
        ];

        for &(name, needle, case_insensitive, rows, expected) in cases {
            let expected_arr = BooleanArray::from(expected.to_vec());
            let arrays: [(&str, ArrayRef); 3] = [
                (
                    "Utf8",
                    Arc::new(StringArray::from_iter(rows.iter().copied())),
                ),
                (
                    "LargeUtf8",
                    Arc::new(LargeStringArray::from_iter(rows.iter().copied())),
                ),
                (
                    "Utf8View",
                    Arc::new(StringViewArray::from_iter(rows.iter().copied())),
                ),
            ];
            for (kind, array) in arrays {
                let args = [
                    ColumnarValue::Array(array),
                    ColumnarValue::Scalar(ScalarValue::Utf8(Some(needle.to_string()))),
                ];
                let ColumnarValue::Array(out) = str_match_impl(&args, case_insensitive).unwrap()
                else {
                    panic!("{name}/{kind}: expected array output");
                };
                assert_eq!(out.as_boolean(), &expected_arr, "{name}/{kind}");
            }
        }
    }

    #[test]
    fn test_str_match_volatility_is_immutable() {
        assert_eq!(
            StrMatchUdf::new(false).signature().volatility,
            Volatility::Immutable
        );
        assert_eq!(
            StrMatchUdf::new(true).signature().volatility,
            Volatility::Immutable
        );
    }

    #[test]
    fn test_str_match_ignore_case_scalar_unicode_kelvin_sign() {
        let args = [
            ColumnarValue::Scalar(ScalarValue::Utf8(Some("K".to_string()))),
            ColumnarValue::Scalar(ScalarValue::Utf8(Some("k".to_string()))),
        ];
        let result = str_match_impl(&args, true).unwrap();
        assert_eq!(
            result.into_array(1).unwrap().as_boolean(),
            &BooleanArray::from(vec![Some(true)])
        );
    }
}
