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
    iter::zip,
    sync::{Arc, LazyLock as Lazy},
};

use config::utils::{str, time};
use datafusion::{
    arrow::{
        array::{ArrayRef, BooleanArray},
        datatypes::DataType,
    },
    common::cast::{as_int64_array, as_string_array},
    error::DataFusionError,
    logical_expr::{ColumnarValue, ScalarUDF, Volatility},
    prelude::create_udf,
    sql::sqlparser::parser::ParserError,
};
use itertools::Either;

/// The name of the time_range UDF given to DataFusion.
pub const TIME_RANGE_UDF_NAME: &str = "time_range";

/// Implementation of time_range
pub static TIME_RANGE_UDF: Lazy<ScalarUDF> = Lazy::new(|| {
    create_udf(
        TIME_RANGE_UDF_NAME,
        // expects three string
        vec![DataType::Int64, DataType::Utf8, DataType::Utf8],
        // returns boolean
        DataType::Boolean,
        Volatility::Immutable,
        Arc::new(time_range_expr_impl),
    )
});

/// time_range function for datafusion
pub fn time_range_expr_impl(args: &[ColumnarValue]) -> datafusion::error::Result<ColumnarValue> {
    if args.len() != 3 {
        return Err(DataFusionError::SQL(
            Box::new(ParserError::ParserError(
                "UDF params should be: time_range(field, start, end)".to_string(),
            )),
            None,
        ));
    }

    // Only the arrays go through the length check, so a constant bound is not expanded per row.
    let arrays = args
        .iter()
        .filter(|arg| matches!(arg, ColumnarValue::Array(_)))
        .cloned()
        .collect::<Vec<_>>();
    let arrays = ColumnarValue::values_to_arrays(&arrays)?;
    let len = arrays.first().map_or(1, |array| array.len());

    // 1. cast both arguments to be aligned with the signature
    let base = args[0].to_array(len)?;
    let base = as_int64_array(&base)?;
    let min = parse_bounds(&args[1], len)?;
    let max = parse_bounds(&args[2], len)?;

    // 2. perform the computation
    let array = zip(base.iter(), zip(min, max))
        .map(|(base, val)| {
            match (base, val) {
                // in arrow, any value can be null.
                // Here we decide to make our UDF to return null when either argument is null.
                (Some(base), (Some(min), Some(max))) => {
                    let result = if min > 0 && max > 0 {
                        base >= min && base < max
                    } else if min > 0 {
                        base >= min
                    } else if max > 0 {
                        base < max
                    } else {
                        true
                    };
                    Some(result)
                }
                _ => None,
            }
        })
        .collect::<BooleanArray>();

    // `Ok` because no error occurred during the calculation
    // `Arc` because arrays are immutable, thread-safe, trait objects.
    Ok(ColumnarValue::from(Arc::new(array) as ArrayRef))
}

/// Yields one bound per row, `None` if invalid or NULL. A constant is parsed once per batch, so
/// `0` (now) is the same instant for every row.
fn parse_bounds(
    arg: &ColumnarValue,
    len: usize,
) -> datafusion::error::Result<impl Iterator<Item = Option<i64>>> {
    let parse = |v: Option<&str>| v.and_then(|v| time::parse_str_to_timestamp_micros(v).ok());
    Ok(match arg {
        ColumnarValue::Scalar(v) => {
            Either::Left(std::iter::repeat_n(parse(v.try_as_str().flatten()), len))
        }
        ColumnarValue::Array(array) => Either::Right(as_string_array(array)?.iter().map(parse)),
    })
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::{
            array::{Int64Array, StringArray},
            datatypes::{Field, Schema},
            record_batch::RecordBatch,
        },
        common::ScalarValue,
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

    #[test]
    fn test_time_range_impl_constant_bounds_match_column_bounds() {
        let start = "2021-01-01T00:00:00.000Z";
        let end = "2021-01-02T00:00:00.000Z";
        let micros = |v| time::parse_str_to_timestamp_micros(v).unwrap();
        let base: ArrayRef = Arc::new(Int64Array::from(vec![
            Some(micros(start) - 1),
            Some(micros(start)),
            None,
            Some(micros(end) - 1),
            Some(micros(end)),
        ]));
        let (t, f, n) = (Some(true), Some(false), None);
        for (min, max, expected) in [
            (Some(start), Some(end), [f, t, n, t, f]),
            (Some(start), Some("-1"), [f, t, n, t, t]),
            (Some("-1"), Some(end), [t, t, n, t, f]),
            (Some("-1"), Some("-1"), [t, t, n, t, t]),
            (Some("not a time"), Some(end), [n; 5]),
            (Some(start), None, [n; 5]),
        ] {
            let scalars = [min, max].map(|v| ScalarValue::Utf8(v.map(str::to_string)));
            let arrays = scalars.clone().map(|v| v.to_array_of_size(5).unwrap());
            for bounds in [
                scalars.map(ColumnarValue::Scalar),
                arrays.map(ColumnarValue::Array),
            ] {
                let [min_arg, max_arg] = bounds;
                let args = [ColumnarValue::Array(base.clone()), min_arg, max_arg];
                let out = time_range_expr_impl(&args).unwrap().into_array(5).unwrap();
                assert_eq!(
                    out.as_any().downcast_ref::<BooleanArray>().unwrap(),
                    &BooleanArray::from_iter(expected),
                    "{min:?} {max:?}"
                );
            }
        }
    }

    #[test]
    fn test_time_range_impl_mixed_array_lengths_error() {
        let base = |len: i64| ColumnarValue::Array(Arc::new(Int64Array::from_iter_values(0..len)));
        let bounds = |len| ColumnarValue::Array(Arc::new(StringArray::from(vec!["-1"; len])));
        let scalar = || ColumnarValue::Scalar(ScalarValue::from("-1"));
        for args in [
            [base(2), bounds(1), scalar()],
            [base(2), scalar(), bounds(1)],
            [base(1), bounds(2), scalar()],
            [base(2), bounds(2), bounds(3)],
            [
                ColumnarValue::Scalar(ScalarValue::Int64(Some(1))),
                bounds(2),
                bounds(1),
            ],
        ] {
            let err = time_range_expr_impl(&args).unwrap_err().to_string();
            assert!(err.contains("mixed length"), "{err}");
        }
    }

    #[test]
    fn test_time_range_constant_zero_bound_is_one_now_per_batch() {
        let zero = ColumnarValue::Scalar(ScalarValue::from("0"));
        let before = time::now_micros();
        let bounds = parse_bounds(&zero, 100_000).unwrap().collect::<Vec<_>>();
        let after = time::now_micros();
        let now = bounds[0].unwrap();
        assert!((before..=after).contains(&now));
        assert_eq!(bounds, vec![Some(now); 100_000]);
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
}
