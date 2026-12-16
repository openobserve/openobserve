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

use config::utils::time;
use datafusion::{
    arrow::{
        array::{Array, ArrayRef, BooleanArray},
        buffer::BooleanBuffer,
        compute::can_cast_types,
        datatypes::{DataType, Field, FieldRef},
    },
    common::{
        ScalarValue,
        cast::{as_int64_array, as_string_array},
        exec_err, plan_err,
    },
    error::{DataFusionError, Result},
    logical_expr::{
        ColumnarValue, Expr, ReturnFieldArgs, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl,
        Signature, Volatility, lit,
        simplify::{ExprSimplifyResult, SimplifyContext},
        when,
    },
    sql::sqlparser::parser::ParserError,
};

/// The name of the time_range UDF given to DataFusion.
pub const TIME_RANGE_UDF_NAME: &str = "time_range";

/// Implementation of time_range
pub static TIME_RANGE_UDF: Lazy<ScalarUDF> = Lazy::new(|| ScalarUDF::from(TimeRangeUdf::new()));

#[derive(Debug, Clone, Hash, Eq, PartialEq)]
struct TimeRangeUdf {
    signature: Signature,
}

impl TimeRangeUdf {
    fn new() -> Self {
        Self {
            signature: Signature::user_defined(Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for TimeRangeUdf {
    fn name(&self) -> &str {
        TIME_RANGE_UDF_NAME
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    fn coerce_types(&self, arg_types: &[DataType]) -> Result<Vec<DataType>> {
        if arg_types.len() != 3 {
            return plan_err!("UDF params should be: time_range(field, start, end)");
        }
        let ts_type =
            if arg_types[0] == DataType::Int64 || can_cast_types(&arg_types[0], &DataType::Int64) {
                DataType::Int64
            } else {
                return plan_err!(
                    "time_range timestamp argument must be Int64, got {}",
                    arg_types[0]
                );
            };
        let min_type = coerce_bound_type(&arg_types[1])?;
        let max_type = coerce_bound_type(&arg_types[2])?;
        Ok(vec![ts_type, min_type, max_type])
    }

    fn return_type(&self, _arg_types: &[DataType]) -> Result<DataType> {
        Ok(DataType::Boolean)
    }

    fn return_field_from_args(&self, args: ReturnFieldArgs) -> Result<FieldRef> {
        // Match the nullability of the simplified predicate when both bounds are static constants.
        let nullable = match (
            args.scalar_arguments.get(1).copied().flatten(),
            args.scalar_arguments.get(2).copied().flatten(),
        ) {
            (Some(min_sv), Some(max_sv))
                if !is_dynamic_zero_bound(min_sv)
                    && !is_dynamic_zero_bound(max_sv)
                    && matches!(parse_bound_scalar(min_sv), ParsedBound::Micros(_))
                    && matches!(parse_bound_scalar(max_sv), ParsedBound::Micros(_)) =>
            {
                args.arg_fields[0].is_nullable()
            }
            _ => true,
        };
        Ok(Arc::new(Field::new(
            self.name(),
            DataType::Boolean,
            nullable,
        )))
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        time_range_expr_impl(&args.args)
    }

    fn simplify(&self, args: Vec<Expr>, info: &SimplifyContext) -> Result<ExprSimplifyResult> {
        if args.len() != 3 {
            return Ok(ExprSimplifyResult::Original(args));
        }
        // Only rewrite plain Int64 columns so volatile expressions and non-Int64 types stay intact.
        if !matches!(&args[0], Expr::Column(_)) || info.get_data_type(&args[0])? != DataType::Int64
        {
            return Ok(ExprSimplifyResult::Original(args));
        }
        let (Expr::Literal(min_sv, _), Expr::Literal(max_sv, _)) = (&args[1], &args[2]) else {
            return Ok(ExprSimplifyResult::Original(args));
        };
        // Bound "0" resolves to dynamic `Utc::now()` at eval time and must not be folded at plan
        // time.
        if is_dynamic_zero_bound(min_sv) || is_dynamic_zero_bound(max_sv) {
            return Ok(ExprSimplifyResult::Original(args));
        }
        let (min, max) = match (parse_bound_scalar(min_sv), parse_bound_scalar(max_sv)) {
            (ParsedBound::Micros(min), ParsedBound::Micros(max)) => (min, max),
            (ParsedBound::Unsupported, _) | (_, ParsedBound::Unsupported) => {
                return Ok(ExprSimplifyResult::Original(args));
            }
            (ParsedBound::Null, _) | (_, ParsedBound::Null) => {
                return Ok(ExprSimplifyResult::Simplified(Expr::Literal(
                    ScalarValue::Boolean(None),
                    None,
                )));
            }
        };

        let base = args.into_iter().next().unwrap();
        let simplified = if min > 0 && max > 0 {
            base.clone().gt_eq(lit(min)).and(base.lt(lit(max)))
        } else if min > 0 {
            base.gt_eq(lit(min))
        } else if max > 0 {
            base.lt(lit(max))
        } else if !info.nullable(&base)? {
            lit(true)
        } else {
            when(base.is_not_null(), lit(true)).end()?
        };
        Ok(ExprSimplifyResult::Simplified(simplified))
    }
}

#[derive(Clone, Copy)]
enum ParsedBound {
    Micros(i64),
    Null,
    Unsupported,
}

enum BoundSource<'a> {
    Constant(Option<i64>),
    Column(&'a ArrayRef),
}

impl<'a> BoundSource<'a> {
    fn from_arg(arg: &ColumnarValue, array: &'a ArrayRef, label: &str) -> Result<Self> {
        match arg {
            ColumnarValue::Scalar(sv) => match parse_bound_scalar(sv) {
                ParsedBound::Micros(v) => Ok(Self::Constant(Some(v))),
                ParsedBound::Null => Ok(Self::Constant(None)),
                ParsedBound::Unsupported => exec_err!("invalid time_range {label}: {sv}"),
            },
            ColumnarValue::Array(_) => Ok(Self::Column(array)),
        }
    }

    fn value_at(&self, i: usize) -> Result<Option<i64>> {
        match self {
            Self::Constant(v) => Ok(*v),
            Self::Column(array) => eval_bound_at(array, i),
        }
    }
}

/// time_range function for datafusion
pub fn time_range_expr_impl(args: &[ColumnarValue]) -> Result<ColumnarValue> {
    if args.len() != 3 {
        return Err(DataFusionError::SQL(
            Box::new(ParserError::ParserError(
                "UDF params should be: time_range(field, start, end)".to_string(),
            )),
            None,
        ));
    }

    if let (ColumnarValue::Scalar(min_sv), ColumnarValue::Scalar(max_sv)) = (&args[1], &args[2]) {
        return eval_scalar_bounds(&args[0], min_sv, max_sv);
    }

    eval_array_bounds(args)
}

fn coerce_bound_type(data_type: &DataType) -> Result<DataType> {
    match data_type {
        DataType::Int8
        | DataType::Int16
        | DataType::Int32
        | DataType::Int64
        | DataType::UInt8
        | DataType::UInt16
        | DataType::UInt32
        | DataType::UInt64 => Ok(DataType::Int64),
        DataType::Utf8 | DataType::LargeUtf8 | DataType::Utf8View | DataType::Null => {
            Ok(DataType::Utf8)
        }
        other if can_cast_types(other, &DataType::Utf8) => Ok(DataType::Utf8),
        other => plan_err!("time_range bound must be string or integer, got {other}"),
    }
}

fn is_dynamic_zero_bound(sv: &ScalarValue) -> bool {
    match sv {
        ScalarValue::Int64(Some(0)) => true,
        ScalarValue::Utf8(Some(s))
        | ScalarValue::LargeUtf8(Some(s))
        | ScalarValue::Utf8View(Some(s)) => {
            s.parse::<i64>().is_ok_and(|v| v == 0)
                || s.parse::<f64>()
                    .is_ok_and(|v| v.is_finite() && (v as i64) == 0)
        }
        _ => false,
    }
}

fn parse_bound_scalar(sv: &ScalarValue) -> ParsedBound {
    match sv {
        ScalarValue::Utf8(Some(s))
        | ScalarValue::LargeUtf8(Some(s))
        | ScalarValue::Utf8View(Some(s)) => match time::parse_str_to_timestamp_micros(s) {
            Ok(v) => ParsedBound::Micros(v),
            Err(_) => ParsedBound::Null,
        },
        ScalarValue::Utf8(None)
        | ScalarValue::LargeUtf8(None)
        | ScalarValue::Utf8View(None)
        | ScalarValue::Null
        | ScalarValue::Int64(None) => ParsedBound::Null,
        ScalarValue::Int64(Some(v)) => ParsedBound::Micros(time::parse_i64_to_timestamp_micros(*v)),
        _ => ParsedBound::Unsupported,
    }
}

#[inline]
fn eval_range(base: i64, min: i64, max: i64) -> bool {
    if min > 0 && max > 0 {
        base >= min && base < max
    } else if min > 0 {
        base >= min
    } else if max > 0 {
        base < max
    } else {
        true
    }
}

fn eval_scalar_bounds(
    base_arg: &ColumnarValue,
    min_sv: &ScalarValue,
    max_sv: &ScalarValue,
) -> Result<ColumnarValue> {
    let min_opt = match parse_bound_scalar(min_sv) {
        ParsedBound::Micros(v) => Some(v),
        ParsedBound::Null => None,
        ParsedBound::Unsupported => return exec_err!("invalid time_range min: {min_sv}"),
    };
    let max_opt = match parse_bound_scalar(max_sv) {
        ParsedBound::Micros(v) => Some(v),
        ParsedBound::Null => None,
        ParsedBound::Unsupported => return exec_err!("invalid time_range max: {max_sv}"),
    };

    match base_arg {
        ColumnarValue::Scalar(base_sv) => {
            let ScalarValue::Int64(base_opt) = base_sv else {
                return exec_err!(
                    "time_range expects Int64 timestamp, got {}",
                    base_sv.data_type()
                );
            };
            let out = match (*base_opt, min_opt, max_opt) {
                (Some(base), Some(min), Some(max)) => Some(eval_range(base, min, max)),
                _ => None,
            };
            Ok(ColumnarValue::Scalar(ScalarValue::Boolean(out)))
        }
        ColumnarValue::Array(base_arr) => {
            let base = as_int64_array(base_arr)?;
            let (Some(min), Some(max)) = (min_opt, max_opt) else {
                return Ok(ColumnarValue::from(
                    Arc::new(BooleanArray::new_null(base.len())) as ArrayRef,
                ));
            };
            let values = base.values();
            let bits = BooleanBuffer::collect_bool(base.len(), |i| eval_range(values[i], min, max));
            let array = BooleanArray::new(bits, base.nulls().cloned());
            Ok(ColumnarValue::from(Arc::new(array) as ArrayRef))
        }
    }
}

fn eval_array_bounds(args: &[ColumnarValue]) -> Result<ColumnarValue> {
    let arrays = ColumnarValue::values_to_arrays(args)?;
    let base = as_int64_array(&arrays[0])?;
    let min_src = BoundSource::from_arg(&args[1], &arrays[1], "min")?;
    let max_src = BoundSource::from_arg(&args[2], &arrays[2], "max")?;

    let mut out = Vec::with_capacity(base.len());
    for i in 0..base.len() {
        if base.is_null(i) {
            out.push(None);
            continue;
        }
        let min = min_src.value_at(i)?;
        let max = max_src.value_at(i)?;
        out.push(match (min, max) {
            (Some(min), Some(max)) => Some(eval_range(base.value(i), min, max)),
            _ => None,
        });
    }

    let array = BooleanArray::from(out);
    Ok(ColumnarValue::from(Arc::new(array) as ArrayRef))
}

fn eval_bound_at(array: &ArrayRef, i: usize) -> Result<Option<i64>> {
    if array.is_null(i) {
        return Ok(None);
    }
    match array.data_type() {
        DataType::Utf8 => {
            let arr = as_string_array(array)?;
            Ok(time::parse_str_to_timestamp_micros(arr.value(i)).ok())
        }
        DataType::Int64 => {
            let arr = as_int64_array(array)?;
            Ok(Some(time::parse_i64_to_timestamp_micros(arr.value(i))))
        }
        other => exec_err!("time_range bound must be Utf8 or Int64, got {other}"),
    }
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::{
            array::{Int64Array, StringArray},
            datatypes::Schema,
            record_batch::RecordBatch,
        },
        datasource::MemTable,
        prelude::SessionContext,
    };

    use super::*;

    #[test]
    fn test_time_range_impl_wrong_arg_count_errors() {
        assert!(time_range_expr_impl(&[]).is_err());
    }

    #[test]
    fn test_time_range_impl_direct_in_range() {
        let ts = time::parse_str_to_timestamp_micros("2021-06-15T12:00:00.000Z").unwrap();
        let base = Int64Array::from(vec![ts]);
        let min = StringArray::from(vec!["2021-01-01T00:00:00.000Z"]);
        let max = StringArray::from(vec!["2022-01-01T00:00:00.000Z"]);
        let args = [
            ColumnarValue::Array(Arc::new(base)),
            ColumnarValue::Array(Arc::new(min)),
            ColumnarValue::Array(Arc::new(max)),
        ];
        let result = time_range_expr_impl(&args).unwrap();
        if let ColumnarValue::Array(out) = result {
            let out = out.as_any().downcast_ref::<BooleanArray>().unwrap();
            assert!(out.value(0));
        } else {
            panic!("expected array result");
        }
    }

    #[test]
    fn test_time_range_impl_direct_out_of_range() {
        let ts = time::parse_str_to_timestamp_micros("2020-01-01T00:00:00.000Z").unwrap();
        let base = Int64Array::from(vec![ts]);
        let min = StringArray::from(vec!["2021-01-01T00:00:00.000Z"]);
        let max = StringArray::from(vec!["2022-01-01T00:00:00.000Z"]);
        let args = [
            ColumnarValue::Array(Arc::new(base)),
            ColumnarValue::Array(Arc::new(min)),
            ColumnarValue::Array(Arc::new(max)),
        ];
        let result = time_range_expr_impl(&args).unwrap();
        if let ColumnarValue::Array(out) = result {
            let out = out.as_any().downcast_ref::<BooleanArray>().unwrap();
            assert!(!out.value(0));
        } else {
            panic!("expected array result");
        }
    }

    #[tokio::test]
    async fn test_time_range() {
        let data_time = time::parse_str_to_timestamp_micros("2021-01-01T00:00:00.000Z").unwrap();
        let sql = "select * from t where time_range(time, '2021-01-01T00:00:00.000Z', '2021-01-02T00:00:00.000Z')";

        // define a schema.
        let schema = Arc::new(Schema::new(vec![
            Field::new("log", DataType::Utf8, false),
            Field::new("time", DataType::Int64, false),
        ]));

        // define data.
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(StringArray::from(vec!["a", "b", "c", "d"])),
                Arc::new(Int64Array::from(vec![
                    data_time - 1,
                    data_time,
                    data_time + 1,
                    data_time + 2,
                ])),
            ],
        )
        .unwrap();

        // declare a new context. In spark API, this corresponds to a new spark
        // SQLsession
        let ctx = SessionContext::new();
        ctx.register_udf(TIME_RANGE_UDF.clone());

        // declare a table in memory. In spark API, this corresponds to
        // createDataFrame(...).
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let df = ctx.sql(sql).await.unwrap();
        let result = df.collect().await.unwrap();
        let count = result.iter().map(|batch| batch.num_rows()).sum::<usize>();
        assert_eq!(count, 3);
    }

    #[tokio::test]
    async fn test_time_range_simplify_folds_into_range_predicate_and_preserves_bounds() {
        let start = time::parse_str_to_timestamp_micros("2021-01-01T00:00:00.000Z").unwrap();
        let end = time::parse_str_to_timestamp_micros("2021-01-02T00:00:00.000Z").unwrap();
        let schema = Arc::new(Schema::new(vec![Field::new("ts", DataType::Int64, true)]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(Int64Array::from(vec![
                Some(start - 1),
                Some(start),
                Some(start + 1),
                Some(end - 1),
                Some(end),
                None,
            ]))],
        )
        .unwrap();

        let ctx = SessionContext::new();
        ctx.register_udf(TIME_RANGE_UDF.clone());
        let provider = MemTable::try_new(schema, vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        let numeric_sql =
            format!("SELECT ts FROM t WHERE time_range(ts, {start}, {end}) ORDER BY ts");
        let cases = [
            (
                "rfc3339_both_bounds",
                "SELECT ts FROM t WHERE time_range(ts, '2021-01-01T00:00:00.000Z', '2021-01-02T00:00:00.000Z') ORDER BY ts",
                vec![start, start + 1, end - 1],
            ),
            (
                "numeric_micros_both_bounds",
                numeric_sql.as_str(),
                vec![start, start + 1, end - 1],
            ),
            (
                "lower_bound_only",
                "SELECT ts FROM t WHERE time_range(ts, '2021-01-01T00:00:00.000Z', '-1') ORDER BY ts",
                vec![start, start + 1, end - 1, end],
            ),
            (
                "upper_bound_only",
                "SELECT ts FROM t WHERE time_range(ts, '-1', '2021-01-02T00:00:00.000Z') ORDER BY ts",
                vec![start - 1, start, start + 1, end - 1],
            ),
            (
                "unbounded_preserves_null_rejection",
                "SELECT ts FROM t WHERE time_range(ts, '-1', '-1') ORDER BY ts",
                vec![start - 1, start, start + 1, end - 1, end],
            ),
            (
                "invalid_bound_returns_empty",
                "SELECT ts FROM t WHERE time_range(ts, 'not-a-time', '2021-01-02T00:00:00.000Z') ORDER BY ts",
                vec![],
            ),
        ];

        for (name, sql, expected) in cases {
            let df = ctx.sql(sql).await.unwrap();
            let plan = df.clone().into_optimized_plan().unwrap();
            let plan_str = plan.display_indent().to_string();
            assert!(
                !plan_str.contains("time_range("),
                "{name}: expected simplify() to eliminate time_range\n{plan_str}"
            );
            let batches = df.collect().await.unwrap();
            let got: Vec<i64> = batches
                .iter()
                .flat_map(|b| {
                    as_int64_array(b.column(0))
                        .unwrap()
                        .values()
                        .iter()
                        .copied()
                })
                .collect();
            assert_eq!(got, expected, "{name}");
        }
    }

    #[test]
    fn test_time_range_scalar_bounds_fast_path_in_invoke() {
        let start = time::parse_str_to_timestamp_micros("2021-01-01T00:00:00.000Z").unwrap();
        let end = time::parse_str_to_timestamp_micros("2021-01-02T00:00:00.000Z").unwrap();
        let base = Int64Array::from(vec![
            Some(start - 1),
            Some(start),
            Some(end - 1),
            Some(end),
            None,
        ]);
        let args = [
            ColumnarValue::Array(Arc::new(base)),
            ColumnarValue::Scalar(ScalarValue::Utf8(Some(
                "2021-01-01T00:00:00.000Z".to_string(),
            ))),
            ColumnarValue::Scalar(ScalarValue::Utf8(Some(
                "2021-01-02T00:00:00.000Z".to_string(),
            ))),
        ];
        let ColumnarValue::Array(out) = time_range_expr_impl(&args).unwrap() else {
            panic!("expected array result");
        };
        let out = out.as_any().downcast_ref::<BooleanArray>().unwrap();
        assert_eq!(
            out,
            &BooleanArray::from(vec![Some(false), Some(true), Some(true), Some(false), None])
        );
    }

    #[tokio::test]
    async fn test_time_range_simplify_guards_expression_type_and_dynamic_zero() {
        use datafusion::{
            arrow::{array::TimestampNanosecondArray, datatypes::TimeUnit},
            common::DFSchema,
            prelude::col,
        };

        let schema = Arc::new(Schema::new(vec![
            Field::new("ts", DataType::Int64, true),
            Field::new(
                "ts_ns",
                DataType::Timestamp(TimeUnit::Nanosecond, None),
                true,
            ),
        ]));
        let start = time::parse_str_to_timestamp_micros("2021-01-01T00:00:00.000Z").unwrap();
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from(vec![Some(start)])),
                Arc::new(TimestampNanosecondArray::from(vec![Some(start * 1000)])),
            ],
        )
        .unwrap();

        let ctx = SessionContext::new();
        ctx.register_udf(TIME_RANGE_UDF.clone());
        let provider = MemTable::try_new(schema.clone(), vec![vec![batch]]).unwrap();
        ctx.register_table("t", Arc::new(provider)).unwrap();

        // Guard (a): non-column / volatile expression must not be duplicated by simplify().
        let expr_plan = ctx
            .sql("SELECT ts FROM t WHERE time_range(ts + 1, '2021-01-01T00:00:00.000Z', '2021-01-02T00:00:00.000Z')")
            .await
            .unwrap()
            .into_optimized_plan()
            .unwrap()
            .display_indent()
            .to_string();
        assert!(expr_plan.contains("time_range("), "{expr_plan}");

        // Guard (b): Timestamp(ns) column must not be simplified as Int64 micros.
        let df_schema = Arc::new(DFSchema::try_from(schema).unwrap());
        let info = SimplifyContext::builder().with_schema(df_schema).build();
        let udf = TimeRangeUdf::new();
        let res = udf
            .simplify(
                vec![
                    col("ts_ns"),
                    lit("2021-01-01T00:00:00.000Z"),
                    lit("2021-01-02T00:00:00.000Z"),
                ],
                &info,
            )
            .unwrap();
        assert!(matches!(res, ExprSimplifyResult::Original(_)));

        // Guard (c): dynamic "0" or 0 bound (resolved to now()) must not be folded at plan time.
        for sql in [
            "SELECT ts FROM t WHERE time_range(ts, '2021-01-01T00:00:00.000Z', '0')",
            "SELECT ts FROM t WHERE time_range(ts, '0', '2021-01-02T00:00:00.000Z')",
            "SELECT ts FROM t WHERE time_range(ts, 0, '2021-01-02T00:00:00.000Z')",
        ] {
            let plan = ctx
                .sql(sql)
                .await
                .unwrap()
                .into_optimized_plan()
                .unwrap()
                .display_indent()
                .to_string();
            assert!(plan.contains("time_range("), "{sql}\n{plan}");
        }
    }
}
