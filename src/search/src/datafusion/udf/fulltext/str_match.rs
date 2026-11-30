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
        compute::can_cast_types,
        datatypes::DataType,
    },
    common::{exec_err, plan_err},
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
            signature: Signature::user_defined(Volatility::Stable),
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

fn str_match_impl(args: &[ColumnarValue], case_insensitive: bool) -> Result<ColumnarValue> {
    if args.len() != 2 {
        return Err(DataFusionError::SQL(
            Box::new(ParserError::ParserError(
                "str_match UDF expects two string".to_string(),
            )),
            None,
        ));
    }

    // Parquet pushdown replaces constant or missing columns with scalars.
    let haystack = args[0].clone().into_array(1)?;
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
    let mut needle = needle.to_string();

    // pre-compute the needle
    if case_insensitive {
        needle.make_ascii_lowercase();
    };

    let finder = memchr::memmem::Finder::new(needle.as_bytes());
    let array = match haystack.data_type() {
        DataType::Utf8 => str_match_array(haystack.as_string::<i32>(), &finder, case_insensitive),
        DataType::LargeUtf8 => {
            str_match_array(haystack.as_string::<i64>(), &finder, case_insensitive)
        }
        DataType::Utf8View => str_match_array(haystack.as_string_view(), &finder, case_insensitive),
        other => return exec_err!("str_match expects a string haystack, got {other}"),
    };
    Ok(ColumnarValue::from(Arc::new(array) as ArrayRef))
}

fn str_match_array<'a, S: StringArrayType<'a>>(
    haystack: S,
    finder: &memchr::memmem::Finder<'_>,
    case_insensitive: bool,
) -> BooleanArray {
    haystack
        .iter()
        .map(|haystack| {
            haystack.map(|haystack| {
                if case_insensitive {
                    finder.find(haystack.to_lowercase().as_bytes()).is_some()
                } else {
                    finder.find(haystack.as_bytes()).is_some()
                }
            })
        })
        .collect()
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
        common::ScalarValue,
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
}
