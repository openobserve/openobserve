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

use arrow_schema::{Field, FieldRef, Fields};
use datafusion::{
    arrow::{
        array::{Array, ArrayRef, AsArray, GenericStringBuilder, OffsetSizeTrait, StructArray},
        compute::not,
        datatypes::DataType,
    },
    common::cast::as_generic_string_array,
    error::{DataFusionError, Result},
    logical_expr::{
        Expr, ReturnFieldArgs, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature,
        TypeSignature::Exact,
        Volatility,
        simplify::{ExprSimplifyResult, SimplifyContext},
    },
    physical_plan::ColumnarValue,
    scalar::ScalarValue,
};

use crate::datafusion::udf::{REGEX_MATCH_UDF_NAME, REGEX_NOT_MATCH_UDF_NAME};

/// `re_match(field, pattern)`: DataFusion's `regexp_like` under O2's name.
pub static REGEX_MATCH_UDF: Lazy<ScalarUDF> =
    Lazy::new(|| ScalarUDF::from(RegexpLikeAlias::new(REGEX_MATCH_UDF_NAME, false)));

/// `re_not_match(field, pattern)`: `NOT regexp_like(field, pattern)`.
pub static REGEX_NOT_MATCH_UDF: Lazy<ScalarUDF> =
    Lazy::new(|| ScalarUDF::from(RegexpLikeAlias::new(REGEX_NOT_MATCH_UDF_NAME, true)));

/// Implementation of regexp_match_to_fields
pub static REGEXP_MATCH_TO_FIELDS_UDF: Lazy<ScalarUDF> =
    Lazy::new(|| ScalarUDF::from(RegxpMatchToFields::new()));

/// DataFusion's `regexp_like` exposed under an O2 function name, negated for `re_not_match`.
#[derive(Debug, PartialEq, Eq, Hash)]
struct RegexpLikeAlias {
    name: &'static str,
    negate: bool,
    inner: Arc<ScalarUDF>,
}

impl RegexpLikeAlias {
    fn new(name: &'static str, negate: bool) -> Self {
        Self {
            name,
            negate,
            inner: datafusion::functions::regex::regexp_like(),
        }
    }
}

impl ScalarUDFImpl for RegexpLikeAlias {
    fn name(&self) -> &str {
        self.name
    }

    fn signature(&self) -> &Signature {
        self.inner.signature()
    }

    fn return_type(&self, arg_types: &[DataType]) -> Result<DataType> {
        self.inner.return_type(arg_types)
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let matched = self.inner.invoke_with_args(args)?;
        if !self.negate {
            return Ok(matched);
        }
        Ok(match matched {
            ColumnarValue::Array(array) => match array.as_boolean_opt() {
                Some(array) => ColumnarValue::Array(Arc::new(not(array)?)),
                None => ColumnarValue::Array(array),
            },
            ColumnarValue::Scalar(ScalarValue::Boolean(value)) => {
                ColumnarValue::Scalar(ScalarValue::Boolean(value.map(|value| !value)))
            }
            other => other,
        })
    }

    fn should_evaluate_const(&self, args: &[&ScalarValue]) -> bool {
        self.inner.should_evaluate_const(args)
    }

    fn simplify(&self, args: Vec<Expr>, info: &SimplifyContext) -> Result<ExprSimplifyResult> {
        Ok(match self.inner.simplify(args, info)? {
            ExprSimplifyResult::Simplified(expr) if self.negate => {
                ExprSimplifyResult::Simplified(!expr)
            }
            result => result,
        })
    }
}

/// A customized implementation of REGEXP_MATCH() that further process the results
/// from DataFusion regexp_match() function. Instead of returning all found matches
/// in a single column, this function unpack the found matches to match Named Capturing
/// Groups parsed from regex patterns from the second function arguments. If successful,
/// the function returns a key_value pair struct where keys are field names and values
/// are found field values.
///
/// The number of arguments and data types of arguments are implemented the same as
/// the native REGEXP_MATCH() function. They can be used the same way, but to get results
/// back in different formats.
#[derive(Debug, Clone, Hash, Eq, PartialEq)]
struct RegxpMatchToFields {
    signature: Signature,
    aliases: Vec<String>,
}

impl RegxpMatchToFields {
    fn new() -> Self {
        Self {
            signature: Signature::one_of(
                vec![
                    Exact(vec![DataType::Utf8, DataType::Utf8]),
                    Exact(vec![DataType::LargeUtf8, DataType::Utf8]),
                    Exact(vec![DataType::Utf8, DataType::Utf8, DataType::Utf8]),
                    Exact(vec![DataType::LargeUtf8, DataType::Utf8, DataType::Utf8]),
                ],
                Volatility::Immutable,
            ),
            aliases: vec!["regexp_match_to_fields".to_string()],
        }
    }
}

impl ScalarUDFImpl for RegxpMatchToFields {
    fn name(&self) -> &str {
        "regexp_match_to_fields"
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn return_type(&self, _arg_types: &[DataType]) -> Result<DataType> {
        unreachable!() // since return_type_from_args is implemented
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> Result<FieldRef> {
        if args.arg_fields.len() != 2 {
            return Err(DataFusionError::Execution(
                "regexp_match_to_fields function requires 2 arguments, haystack & pattern, of strings".to_string()
            ));
        }
        let regexp_pattern = match &args.scalar_arguments[1] {
            Some(ScalarValue::Utf8(Some(arg2))) => arg2.to_string().replace('"', ""),
            _ => {
                return Err(DataFusionError::Execution(format!(
                    "The second argument for regexp_match_to_fields needs to be a string, but got {}",
                    args.arg_fields[1]
                )));
            }
        };
        let ret_type = &args.arg_fields[0];
        let fields = regex_pattern_to_fields(&regexp_pattern, ret_type.data_type())?;
        Ok(Arc::new(Field::new(
            "regexp_match_to_fields",
            DataType::Struct(Fields::from_iter(fields)),
            false,
        )))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let len = args
            .args
            .iter()
            .fold(Option::<usize>::None, |acc, arg| match arg {
                ColumnarValue::Scalar(_) => acc,
                ColumnarValue::Array(arr) => Some(arr.len()),
            });

        // All-scalar input still carries one row to match.
        let inferred_length = len.unwrap_or(1);
        let haystack = args.args[0].clone().into_array(inferred_length)?;
        let haystack_type = haystack.data_type();
        if !matches!(haystack_type, DataType::Utf8 | DataType::LargeUtf8) {
            return Err(DataFusionError::Execution(format!(
                "Unsupported data type {haystack_type:?} for function regexp_match"
            )));
        }

        let raw_pattern = match &args.args[1] {
            ColumnarValue::Scalar(ScalarValue::Utf8(Some(pattern)))
            | ColumnarValue::Scalar(ScalarValue::LargeUtf8(Some(pattern))) => pattern.as_str(),
            _ => {
                return Err(DataFusionError::Execution("regexp_match_to_fields function requires 2 arguments, haystack & pattern, of strings".to_string()));
            }
        };
        let fields = regex_pattern_to_fields(&raw_pattern.replace('"', ""), haystack_type)?;
        let re = regex::Regex::new(raw_pattern).map_err(|e| {
            DataFusionError::Execution(format!("Regular expression did not compile: {e:?}"))
        })?;

        let struct_array: ArrayRef = match haystack_type {
            DataType::Utf8 => Arc::new(captures_to_struct::<i32>(&haystack, &re, fields)?),
            DataType::LargeUtf8 => Arc::new(captures_to_struct::<i64>(&haystack, &re, fields)?),
            _ => unreachable!(), // since checked above
        };

        if len.is_none() {
            return Ok(ColumnarValue::Scalar(ScalarValue::try_from_array(
                &struct_array,
                0,
            )?));
        }
        Ok(ColumnarValue::Array(struct_array))
    }

    fn aliases(&self) -> &[String] {
        &self.aliases
    }
}

/// Parsing field names from given regex pattern by using Named Capturing Groups
/// Error if Named Capturing Groups not used in regex pattern.
fn regex_pattern_to_fields(pattern: &str, ret_type: &DataType) -> Result<Vec<Field>> {
    let mut field_names = vec![];
    let re = regex::Regex::new(r"\?<([^>']+)>|\?P<([^>']+)").unwrap();
    for (_, [field_name]) in re.captures_iter(pattern).map(|cap| cap.extract()) {
        field_names.push(field_name);
    }

    if field_names.is_empty() {
        Err(DataFusionError::Execution("Named Capturing Groups must be used to assign field names for regexp_match_to_fields function".to_string()))
    } else {
        Ok(field_names
            .into_iter()
            .map(|field_name| Field::new(field_name, ret_type.to_owned(), true))
            .collect())
    }
}

/// Packs per-row regex captures into a struct array; unmatched rows and absent groups are null.
fn captures_to_struct<O: OffsetSizeTrait>(
    haystack: &ArrayRef,
    re: &regex::Regex,
    fields: Vec<Field>,
) -> Result<StructArray> {
    let haystack = as_generic_string_array::<O>(haystack)?;
    let mut builders: Vec<GenericStringBuilder<O>> = fields
        .iter()
        .map(|_| GenericStringBuilder::<O>::new())
        .collect();
    for value in haystack.iter() {
        let caps = value.and_then(|v| re.captures(v));
        for (builder, field) in builders.iter_mut().zip(&fields) {
            let capture = caps.as_ref().and_then(|c| c.name(field.name()));
            builder.append_option(capture.map(|m| m.as_str()));
        }
    }
    let columns = builders
        .into_iter()
        .map(|mut b| Arc::new(b.finish()) as ArrayRef)
        .collect();
    Ok(StructArray::try_new(Fields::from(fields), columns, None)?)
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::{
            array::{Int64Array, StringArray, StringViewArray},
            datatypes::Schema,
            record_batch::RecordBatch,
        },
        assert_batches_eq,
        datasource::MemTable,
        prelude::SessionContext,
    };

    use super::*;

    #[tokio::test]
    async fn test_regex_udf() {
        let sql = "select * from t where re_match(log, '(err|panic)') and re_not_match(data_center, '(SF|Beijing)')";
        // define a schema.
        let schema = Arc::new(Schema::new(vec![
            Field::new("log", DataType::Utf8, false),
            Field::new("id", DataType::Int64, false),
            Field::new("data_center", DataType::Utf8, false),
        ]));

        // define data.
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec![
                    "2010-03-14 - err",
                    "2014-10-14, panic",
                    "c",
                    "d",
                ])),
                Arc::new(Int64Array::from(vec![1, 2, 3, 4])),
                Arc::new(StringArray::from(vec!["NY", "Pune", "SF", "Beijing"])),
            ],
        )
        .unwrap();

        // declare a new context. In spark API, this corresponds to a new spark
        // SQLsession
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCH_UDF.clone());
        ctx.register_udf(REGEX_NOT_MATCH_UDF.clone());

        // declare a table in memory. In spark API, this corresponds to
        // createDataFrame(...).
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let df = ctx.sql(sql).await.unwrap();
        let result = df.collect().await.unwrap();
        let count = result.iter().map(|batch| batch.num_rows()).sum::<usize>();
        assert_eq!(count, 2);
    }

    fn regex_context(logs: Vec<Option<&str>>, patterns: Vec<Option<&str>>) -> SessionContext {
        let schema = Arc::new(Schema::new(vec![
            Field::new("log", DataType::Utf8View, true),
            Field::new("pattern", DataType::Utf8, true),
        ]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringViewArray::from(logs)),
                Arc::new(StringArray::from(patterns)),
            ],
        )
        .unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(REGEX_MATCH_UDF.clone());
        ctx.register_udf(REGEX_NOT_MATCH_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();
        ctx
    }

    #[tokio::test]
    async fn re_match_uses_regexp_like_syntax() {
        let logs = vec![Some("an ERROR here"), Some("bERRORb"), Some("a:b"), None];
        let ctx = regex_context(logs, vec![None; 4]);
        let sql = r"SELECT re_match(log, '\bERROR\b') AS word, re_not_match(log, '\bERROR\b') AS not_word, re_match(log, 'a\:b') AS colon FROM t";
        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        let expected = [
            "+-------+----------+-------+",
            "| word  | not_word | colon |",
            "+-------+----------+-------+",
            "| true  | false    | false |",
            "| false | true     | false |",
            "| false | true     | true  |",
            "|       |          |       |",
            "+-------+----------+-------+",
        ];
        assert_batches_eq!(expected, &result);
    }

    #[tokio::test]
    async fn re_match_accepts_pattern_column_and_null_pattern() {
        let logs = vec![Some("GET /api"), Some("POST /api"), Some("GET /")];
        let patterns = vec![Some("^GET"), Some("^GET"), None];
        let ctx = regex_context(logs, patterns);
        let sql = "SELECT re_match(log, pattern) AS by_row, re_not_match(log, pattern) AS not_by_row, re_match(log, NULL) AS null_pattern FROM t";
        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        let expected = [
            "+--------+------------+--------------+",
            "| by_row | not_by_row | null_pattern |",
            "+--------+------------+--------------+",
            "| true   | false      |              |",
            "| false  | true       |              |",
            "|        |            |              |",
            "+--------+------------+--------------+",
        ];
        assert_batches_eq!(expected, &result);
    }

    #[tokio::test]
    async fn test_regexp_match_to_fields_udf() {
        let log_line = r#"2024-02-29 00:15:30 15.128.22.213 GET /Administradores_Elina/service-worker.js - 443"#;

        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));

        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![log_line]))],
        )
        .unwrap();

        let ctx = SessionContext::new();
        let my_udf = ScalarUDF::from(RegxpMatchToFields::new());
        ctx.register_udf(my_udf);

        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let sqls = [
            (
                r#"select regexp_match_to_fields(log, '(?P<timestamp>[^\s]+ [^\s]+) (?P<client_ip>[^\s]+) (?P<http_method>[^\s]+) (?P<requested_path>[^\s]+) (?P<placeholder1>[^\s]+) (?P<server_port>[^\s]+)') as subquery from t"#,
                vec![
                    "+---------------------------------------------------------------------------------------------------------------------------------------------------------------------------+",
                    "| subquery                                                                                                                                                                  |",
                    "+---------------------------------------------------------------------------------------------------------------------------------------------------------------------------+",
                    "| {timestamp: 2024-02-29 00:15:30, client_ip: 15.128.22.213, http_method: GET, requested_path: /Administradores_Elina/service-worker.js, placeholder1: -, server_port: 443} |",
                    "+---------------------------------------------------------------------------------------------------------------------------------------------------------------------------+",
                ],
            ),
            (
                r#"select regexp_match_to_fields(log, '([^\s]+ [^\s]+) ([^\s]+) ([^\s]+)') as subquery from t"#,
                vec![],
            ),
        ];
        let test1 = ctx.sql(sqls[0].0).await.unwrap().collect().await.unwrap();
        assert_batches_eq!(sqls[0].1, &test1);

        let test2 = ctx.sql(sqls[1].0).await;
        assert!(test2.is_err());
    }

    #[test]
    fn test_regex_pattern_to_fields_with_named_groups() {
        let result =
            regex_pattern_to_fields(r"(?P<host>[^\s]+) (?P<method>[^\s]+)", &DataType::Utf8)
                .unwrap();
        assert_eq!(result.len(), 2);
        assert_eq!(result[0].name(), "host");
        assert_eq!(result[1].name(), "method");
    }

    #[test]
    fn test_regex_pattern_to_fields_no_named_groups_errors() {
        let result = regex_pattern_to_fields(r"([^\s]+) ([^\s]+)", &DataType::Utf8);
        assert!(result.is_err());
    }

    #[tokio::test]
    async fn test_regexp_match_to_fields_scalar_input() {
        let ctx = SessionContext::new();
        ctx.register_udf(REGEXP_MATCH_TO_FIELDS_UDF.clone());
        let sql =
            "select regexp_match_to_fields('gateway', '(?P<head>gate)(?P<tail>way)') as fields";
        let expected = [
            "+-------------------------+",
            "| fields                  |",
            "+-------------------------+",
            "| {head: gate, tail: way} |",
            "+-------------------------+",
        ];
        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        assert_batches_eq!(expected, &result);
    }

    #[tokio::test]
    async fn test_regexp_match_to_fields_empty_batch_returns_no_rows() {
        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));
        let batch = RecordBatch::new_empty(schema.clone());

        let ctx = SessionContext::new();
        ctx.register_udf(ScalarUDF::from(RegxpMatchToFields::new()));
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let sql = r#"select regexp_match_to_fields(log, '(?P<a>[^\s]+)') as subquery from t"#;
        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        assert_eq!(result.iter().map(|b| b.num_rows()).sum::<usize>(), 0);
    }

    #[tokio::test]
    async fn test_regexp_match_to_fields_builds_one_struct_per_row() {
        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![
                "no match here",
                "GET /a",
                "POST /b",
            ]))],
        )
        .unwrap();

        let ctx = SessionContext::new();
        ctx.register_udf(REGEXP_MATCH_TO_FIELDS_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let sql = r#"select regexp_match_to_fields(log, '^(?P<method>[A-Z]+) (?P<path>/[a-z]+)$') as fields from t"#;
        let expected = [
            "+--------------------------+",
            "| fields                   |",
            "+--------------------------+",
            "| {method: , path: }       |",
            "| {method: GET, path: /a}  |",
            "| {method: POST, path: /b} |",
            "+--------------------------+",
        ];
        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        assert_batches_eq!(expected, &result);
        let fields = result[0]
            .column(0)
            .as_any()
            .downcast_ref::<StructArray>()
            .unwrap();
        assert!(fields.is_valid(0));
        assert!(fields.column(0).is_null(0));
        assert!(fields.column(1).is_null(0));
        assert!(fields.column(0).is_valid(1));
    }

    #[tokio::test]
    async fn test_regexp_match_to_fields_optional_group_is_null() {
        let schema = Arc::new(Schema::new(vec![Field::new("log", DataType::Utf8, false)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec!["xy", "y"]))],
        )
        .unwrap();

        let ctx = SessionContext::new();
        ctx.register_udf(REGEXP_MATCH_TO_FIELDS_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let sql = r#"select regexp_match_to_fields(log, '(?P<a>x)?(?P<b>y)') as fields from t"#;
        let expected = [
            "+--------------+",
            "| fields       |",
            "+--------------+",
            "| {a: x, b: y} |",
            "| {a: , b: y}  |",
            "+--------------+",
        ];
        let result = ctx.sql(sql).await.unwrap().collect().await.unwrap();
        assert_batches_eq!(expected, &result);
        let fields = result[0]
            .column(0)
            .as_any()
            .downcast_ref::<StructArray>()
            .unwrap();
        assert!(fields.column(0).is_null(1));
        assert!(fields.column(1).is_valid(1));
    }
}
