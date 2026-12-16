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

use arrow::{
    array::{
        Array, AsArray, BooleanArray, Float32Array, Float64Array, GenericStringArray, Int8Array,
        Int16Array, Int32Array, Int64Array, RecordBatch, StringViewArray, UInt8Array, UInt16Array,
        UInt32Array, UInt64Array,
    },
    buffer::NullBuffer,
    datatypes::{
        DataType, FieldRef, Float32Type, Float64Type, Int8Type, Int16Type, Int32Type, Int64Type,
        UInt8Type, UInt16Type, UInt32Type, UInt64Type,
    },
    error::ArrowError,
};
use arrow_json::writer::{EncoderOptions, NullableEncoder, make_encoder};

use super::json::{self, Map as JsonMap, Number, Value};

/// A result column, read directly when its JSON value needs no encoding.
struct JsonColumn<'a> {
    name: &'a str,
    nulls: Option<&'a NullBuffer>,
    kind: ColumnKind<'a>,
}

impl<'a> JsonColumn<'a> {
    fn try_new(
        field: &'a FieldRef,
        array: &'a dyn Array,
        options: &'a EncoderOptions,
    ) -> Result<Option<Self>, ArrowError> {
        let nulls = array.nulls().filter(|n| n.null_count() > 0);
        let kind = match array.data_type() {
            DataType::Null => return Ok(None),
            DataType::Utf8 => ColumnKind::Utf8(array.as_string::<i32>()),
            DataType::LargeUtf8 => ColumnKind::LargeUtf8(array.as_string::<i64>()),
            DataType::Utf8View => ColumnKind::Utf8View(array.as_string_view()),
            DataType::Boolean => ColumnKind::Boolean(array.as_boolean()),
            DataType::Int8 => ColumnKind::Int8(array.as_primitive::<Int8Type>()),
            DataType::Int16 => ColumnKind::Int16(array.as_primitive::<Int16Type>()),
            DataType::Int32 => ColumnKind::Int32(array.as_primitive::<Int32Type>()),
            DataType::Int64 => ColumnKind::Int64(array.as_primitive::<Int64Type>()),
            DataType::UInt8 => ColumnKind::UInt8(array.as_primitive::<UInt8Type>()),
            DataType::UInt16 => ColumnKind::UInt16(array.as_primitive::<UInt16Type>()),
            DataType::UInt32 => ColumnKind::UInt32(array.as_primitive::<UInt32Type>()),
            DataType::UInt64 => ColumnKind::UInt64(array.as_primitive::<UInt64Type>()),
            DataType::Float32 => ColumnKind::Float32(array.as_primitive::<Float32Type>()),
            DataType::Float64 => ColumnKind::Float64(array.as_primitive::<Float64Type>()),
            DataType::Float16 => ColumnKind::Float16(make_encoder(field, array, options)?),
            _ => ColumnKind::Encoded(make_encoder(field, array, options)?),
        };
        // Skip all-null columns after validating the encoder so unsupported types still error.
        if array.null_count() == array.len() {
            return Ok(None);
        }
        Ok(Some(Self {
            name: field.name(),
            nulls,
            kind,
        }))
    }

    #[inline]
    fn is_never_null(&self) -> bool {
        !matches!(self.kind, ColumnKind::Float16(_) | ColumnKind::Encoded(_))
            && self.nulls.is_none()
    }

    #[inline]
    fn is_null(&self, idx: usize) -> bool {
        match &self.kind {
            ColumnKind::Float16(encoder) | ColumnKind::Encoded(encoder) => encoder.is_null(idx),
            _ => self.nulls.is_some_and(|n| n.is_null(idx)),
        }
    }

    fn value(&mut self, idx: usize, buf: &mut Vec<u8>) -> Result<Value, anyhow::Error> {
        Ok(match &mut self.kind {
            ColumnKind::Utf8(array) => Value::String(array.value(idx).to_owned()),
            ColumnKind::LargeUtf8(array) => Value::String(array.value(idx).to_owned()),
            ColumnKind::Utf8View(array) => Value::String(array.value(idx).to_owned()),
            ColumnKind::Boolean(array) => Value::Bool(array.value(idx)),
            ColumnKind::Int8(array) => Value::Number(Number::from(array.value(idx))),
            ColumnKind::Int16(array) => Value::Number(Number::from(array.value(idx))),
            ColumnKind::Int32(array) => Value::Number(Number::from(array.value(idx))),
            ColumnKind::Int64(array) => Value::Number(Number::from(array.value(idx))),
            ColumnKind::UInt8(array) => Value::Number(Number::from(array.value(idx))),
            ColumnKind::UInt16(array) => Value::Number(Number::from(array.value(idx))),
            ColumnKind::UInt32(array) => Value::Number(Number::from(array.value(idx))),
            ColumnKind::UInt64(array) => Value::Number(Number::from(array.value(idx))),
            ColumnKind::Float32(array) => float32_to_value(array.value(idx))?,
            ColumnKind::Float64(array) => float64_to_value(array.value(idx))?,
            ColumnKind::Float16(encoder) => {
                buf.clear();
                encoder.encode(idx, buf);
                if buf == b"null" {
                    Value::Null
                } else {
                    Value::Number(std::str::from_utf8(buf)?.parse()?)
                }
            }
            ColumnKind::Encoded(encoder) => {
                buf.clear();
                encoder.encode(idx, buf);
                json::from_slice(buf)?
            }
        })
    }
}

enum ColumnKind<'a> {
    Utf8(&'a GenericStringArray<i32>),
    LargeUtf8(&'a GenericStringArray<i64>),
    Utf8View(&'a StringViewArray),
    Boolean(&'a BooleanArray),
    Int8(&'a Int8Array),
    Int16(&'a Int16Array),
    Int32(&'a Int32Array),
    Int64(&'a Int64Array),
    UInt8(&'a UInt8Array),
    UInt16(&'a UInt16Array),
    UInt32(&'a UInt32Array),
    UInt64(&'a UInt64Array),
    Float32(&'a Float32Array),
    Float64(&'a Float64Array),
    Float16(NullableEncoder<'a>),
    Encoded(NullableEncoder<'a>),
}

/// Converts arrow [`RecordBatch`]es into the JSON objects `arrow_json::ArrayWriter` writes.
pub fn record_batches_to_json_rows(
    batches: &[&RecordBatch],
) -> Result<Vec<JsonMap<String, Value>>, anyhow::Error> {
    record_batches_to_json_rows_with_limit(batches, None)
}

/// Converts up to `limit` rows from arrow [`RecordBatch`]es into JSON objects.
pub fn record_batches_to_json_rows_with_limit(
    batches: &[&RecordBatch],
    limit: Option<usize>,
) -> Result<Vec<JsonMap<String, Value>>, anyhow::Error> {
    if limit == Some(0) {
        return Ok(Vec::new());
    }
    let total_rows: usize = batches.iter().map(|b| b.num_rows()).sum();
    let target = limit.map_or(total_rows, |l| l.min(total_rows));
    let mut rows = Vec::with_capacity(target);
    for batch in batches {
        let remaining = target - rows.len();
        if limit.is_some() && remaining == 0 {
            break;
        }
        append_json_rows(batch, remaining, &mut rows)?;
    }
    Ok(rows)
}

#[inline]
fn float64_to_value(value: f64) -> Result<Value, anyhow::Error> {
    if !value.is_finite() {
        return Ok(Value::Null);
    }
    let abs = value.abs();
    // Inside [1e-5, 1e10) (and +/-0.0), zmij and lexical_core emit identical fixed-point decimals.
    if abs == 0.0 || (1e-5..1e10).contains(&abs) {
        return Ok(Number::from_f64(value).map_or(Value::Null, Value::Number));
    }
    format_scientific_to_number(ryu::Buffer::new().format_finite(value))
}

#[inline]
fn float32_to_value(value: f32) -> Result<Value, anyhow::Error> {
    if !value.is_finite() {
        return Ok(Value::Null);
    }
    let abs = value.abs();
    let mut ryu_buf = ryu::Buffer::new();
    let rendered = ryu_buf.format_finite(value);
    if abs == 0.0 || (1e-5..1e10).contains(&abs) {
        return Ok(Value::Number(rendered.parse()?));
    }
    format_scientific_to_number(rendered)
}

#[cold]
fn format_scientific_to_number(rendered: &str) -> Result<Value, anyhow::Error> {
    let (sign, unsigned) = match rendered.strip_prefix('-') {
        Some(rest) => ("-", rest),
        None => ("", rendered),
    };
    if let Some((mant, exp)) = unsigned.split_once('e') {
        if mant.contains('.') {
            return Ok(Value::Number(rendered.parse()?));
        }
        return Ok(Value::Number(format!("{sign}{mant}.0e{exp}").parse()?));
    }
    if let Some(frac) = unsigned.strip_prefix("0.") {
        let zeros = frac.bytes().take_while(|&b| b == b'0').count();
        let digits = &frac[zeros..];
        let exp = -(zeros as i32 + 1);
        return format_mantissa_exp(sign, digits, exp);
    }
    let (int_part, frac_part) = unsigned.split_once('.').unwrap_or((unsigned, ""));
    let exp = (int_part.len() - 1) as i32;
    let mut digits = String::with_capacity(unsigned.len());
    digits.push_str(int_part);
    if frac_part != "0" {
        digits.push_str(frac_part);
    }
    let trimmed = digits.trim_end_matches('0');
    format_mantissa_exp(sign, trimmed, exp)
}

fn format_mantissa_exp(sign: &str, digits: &str, exp: i32) -> Result<Value, anyhow::Error> {
    let formatted = if digits.len() == 1 {
        format!("{sign}{digits}.0e{exp}")
    } else {
        let (first, rest) = digits.split_at(1);
        format!("{sign}{first}.{rest}e{exp}")
    };
    Ok(Value::Number(formatted.parse()?))
}

fn append_json_rows(
    batch: &RecordBatch,
    max_rows: usize,
    rows: &mut Vec<JsonMap<String, Value>>,
) -> Result<(), anyhow::Error> {
    let options = EncoderOptions::default();
    let schema = batch.schema();
    let mut columns = Vec::with_capacity(schema.fields().len());
    for (field, array) in schema.fields().iter().zip(batch.columns()) {
        if let Some(column) = JsonColumn::try_new(field, array.as_ref(), &options)? {
            columns.push(column);
        }
    }
    let row_count = batch.num_rows().min(max_rows);
    let always_valid = columns.iter().filter(|c| c.is_never_null()).count();
    let mut cap_hint = always_valid;
    let mut buf = Vec::new();
    for idx in 0..row_count {
        let mut row = JsonMap::with_capacity(cap_hint);
        for column in &mut columns {
            // the writer leaves SQL NULL out of the object, it never writes an explicit null
            if column.is_null(idx) {
                continue;
            }
            row.insert(column.name.to_owned(), column.value(idx, &mut buf)?);
        }
        cap_hint = row.len().max(always_valid);
        rows.push(row);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::{
        array::{
            ArrayRef, BinaryArray, BinaryViewArray, Date64Array, Decimal128Array, Decimal256Array,
            DictionaryArray, DurationSecondArray, FixedSizeBinaryArray, FixedSizeListArray,
            Float16Array, Float32Array, Float64Array, Int32Array, Int64Builder,
            IntervalMonthDayNanoArray, LargeBinaryArray, LargeListArray, LargeStringArray,
            ListArray, MapBuilder, NullArray, RunArray, StringArray, StringBuilder, StructArray,
            Time64MicrosecondArray, TimestampMicrosecondArray, TimestampNanosecondArray,
            UnionArray, record_batch,
        },
        datatypes::{
            ArrowPrimitiveType, Field, Float16Type, Int32Type, IntervalMonthDayNano, Schema,
            UnionFields, i256,
        },
        record_batch::RecordBatch,
    };

    use super::*;

    fn create_test_batch() -> RecordBatch {
        record_batch!(
            ("id", Int32, [1, 2, 3]),
            ("name", Utf8, ["Alice", "Bob", "Charlie"]),
            ("value", UInt64, [100, 200, 300])
        )
        .unwrap()
    }

    #[test]
    fn test_record_batches_to_json_rows_empty() {
        let result = record_batches_to_json_rows(&[]).unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn test_record_batches_to_json_rows_single_batch() {
        let batch = create_test_batch();
        let result = record_batches_to_json_rows(&[&batch]).unwrap();

        assert_eq!(result.len(), 3);
        assert_eq!(result[0]["id"], 1);
        assert_eq!(result[0]["name"], "Alice");
        assert_eq!(result[0]["value"], 100);
        assert_eq!(result[1]["id"], 2);
        assert_eq!(result[1]["name"], "Bob");
        assert_eq!(result[1]["value"], 200);
        assert_eq!(result[2]["id"], 3);
        assert_eq!(result[2]["name"], "Charlie");
        assert_eq!(result[2]["value"], 300);
    }

    #[test]
    fn test_record_batches_to_json_rows_multiple_batches() {
        let batch1 = create_test_batch();
        let batch2 = create_test_batch();
        let result = record_batches_to_json_rows(&[&batch1, &batch2]).unwrap();

        assert_eq!(result.len(), 6);
        // First batch
        assert_eq!(result[0]["id"], 1);
        assert_eq!(result[0]["name"], "Alice");
        assert_eq!(result[0]["value"], 100);
        // Second batch
        assert_eq!(result[3]["id"], 1);
        assert_eq!(result[3]["name"], "Alice");
        assert_eq!(result[3]["value"], 100);
    }

    #[test]
    fn test_record_batches_to_json_rows_empty_batch() {
        let schema = Schema::new(vec![
            Field::new("id", DataType::Int32, false),
            Field::new("name", DataType::Utf8, false),
        ]);

        let id_array = Int32Array::from(Vec::<i32>::new());
        let name_array = StringArray::from(Vec::<String>::new());

        let batch = RecordBatch::try_new(
            schema.into(),
            vec![
                std::sync::Arc::new(id_array),
                std::sync::Arc::new(name_array),
            ],
        )
        .unwrap();

        let result = record_batches_to_json_rows(&[&batch]).unwrap();
        assert!(result.is_empty());
    }

    #[test]
    fn test_record_batches_to_json_rows_nullable_fields() {
        let schema = Schema::new(vec![
            Field::new("id", DataType::Int32, true),
            Field::new("name", DataType::Utf8, true),
        ]);

        let id_array = Int32Array::from(vec![Some(1), None, Some(3)]);
        let name_array = StringArray::from(vec![Some("Alice"), None, Some("Charlie")]);

        let batch = RecordBatch::try_new(
            schema.into(),
            vec![
                std::sync::Arc::new(id_array),
                std::sync::Arc::new(name_array),
            ],
        )
        .unwrap();

        let result = record_batches_to_json_rows(&[&batch]).unwrap();
        assert_eq!(result.len(), 3);
        assert_eq!(result[0]["id"], 1);
        assert_eq!(result[0]["name"], "Alice");
        assert!(result[1].is_empty());
        assert_eq!(result[2]["id"], 3);
        assert_eq!(result[2]["name"], "Charlie");
    }

    /// The rows `arrow_json::ArrayWriter` produces, parsed back with serde_json.
    fn array_writer_rows(batches: &[&RecordBatch]) -> Vec<JsonMap<String, Value>> {
        let mut writer = arrow_json::ArrayWriter::new(Vec::new());
        writer.write_batches(batches).unwrap();
        writer.finish().unwrap();
        let buf = writer.into_inner();
        if buf.is_empty() {
            return Vec::new();
        }
        json::from_slice(&buf).unwrap()
    }

    fn all_types_batch() -> RecordBatch {
        let strs = vec![
            Some(""),
            Some("quote\" back\\slash /"),
            Some("new\nline\ttab\r\u{0001}"),
            Some("中文 😀"),
            None,
            Some("plain"),
        ];
        let list = ListArray::from_iter_primitive::<Int64Type, _, _>(vec![
            Some(vec![Some(1), None, Some(3)]),
            Some(vec![]),
            None,
            Some(vec![Some(i64::MAX)]),
            None,
            Some(vec![None]),
        ]);
        let nested = StructArray::try_new(
            vec![
                Field::new("a", DataType::Int64, true),
                Field::new("b", DataType::Utf8, true),
            ]
            .into(),
            vec![
                Arc::new(Int64Array::from(vec![
                    Some(1),
                    None,
                    Some(3),
                    None,
                    None,
                    Some(6),
                ])),
                Arc::new(StringArray::from(vec![
                    Some("x"),
                    Some("y"),
                    None,
                    None,
                    None,
                    Some("\"z\""),
                ])),
            ],
            Some(vec![true, true, true, false, false, true].into()),
        )
        .unwrap();
        let dict: DictionaryArray<Int32Type> =
            vec![Some("d1"), Some("d2"), Some("d1"), None, None, Some("d3")]
                .into_iter()
                .collect();
        let columns: Vec<(&str, ArrayRef)> = vec![
            ("utf8", Arc::new(StringArray::from(strs.clone()))),
            ("large_utf8", Arc::new(LargeStringArray::from(strs.clone()))),
            ("utf8_view", Arc::new(StringViewArray::from(strs))),
            (
                "bool",
                Arc::new(BooleanArray::from(vec![
                    Some(true),
                    Some(false),
                    None,
                    Some(true),
                    None,
                    None,
                ])),
            ),
            (
                "i32",
                Arc::new(Int32Array::from(vec![
                    Some(i32::MIN),
                    Some(0),
                    Some(i32::MAX),
                    None,
                    None,
                    Some(-1),
                ])),
            ),
            (
                "i64",
                Arc::new(Int64Array::from(vec![
                    Some(i64::MIN),
                    Some(0),
                    Some(i64::MAX),
                    None,
                    None,
                    Some(-1),
                ])),
            ),
            (
                "u64",
                Arc::new(UInt64Array::from(vec![
                    Some(0),
                    Some(1),
                    Some(u64::MAX),
                    None,
                    None,
                    Some(7),
                ])),
            ),
            (
                "f32",
                Arc::new(Float32Array::from(vec![
                    Some(0.1),
                    Some(1e20),
                    Some(f32::NAN),
                    Some(f32::INFINITY),
                    None,
                    Some(-0.0),
                ])),
            ),
            (
                "f64",
                Arc::new(Float64Array::from(vec![
                    Some(0.1),
                    Some(1e20),
                    Some(1e-7),
                    Some(f64::NEG_INFINITY),
                    None,
                    Some(f64::NAN),
                ])),
            ),
            (
                "f64_edges",
                Arc::new(Float64Array::from(vec![
                    Some(-0.0),
                    Some(f64::MAX),
                    Some(f64::MIN_POSITIVE),
                    Some(1.0),
                    None,
                    Some(123_456_789.123),
                ])),
            ),
            (
                "ts_us",
                Arc::new(TimestampMicrosecondArray::from(vec![
                    Some(1_686_568_960_000_000),
                    Some(0),
                    Some(-1),
                    None,
                    None,
                    Some(1_700_000_000_123_456),
                ])),
            ),
            (
                "ts_ns_tz",
                Arc::new(
                    TimestampNanosecondArray::from(vec![
                        Some(1_686_568_960_000_000_001),
                        Some(0),
                        None,
                        None,
                        None,
                        Some(5),
                    ])
                    .with_timezone("+08:00"),
                ),
            ),
            (
                "decimal",
                Arc::new(
                    Decimal128Array::from(vec![
                        Some(12345),
                        Some(-1),
                        Some(0),
                        None,
                        None,
                        Some(7),
                    ])
                    .with_precision_and_scale(20, 2)
                    .unwrap(),
                ),
            ),
            ("list", Arc::new(list)),
            ("struct", Arc::new(nested)),
            ("dict", Arc::new(dict)),
            (
                "binary",
                Arc::new(BinaryArray::from(vec![
                    Some(&b"ab"[..]),
                    Some(&b""[..]),
                    None,
                    None,
                    None,
                    Some(&b"\x00\xff"[..]),
                ])),
            ),
            ("null", Arc::new(NullArray::new(6))),
            (
                "dup",
                Arc::new(Int64Array::from(vec![
                    Some(1),
                    None,
                    Some(3),
                    None,
                    None,
                    Some(6),
                ])),
            ),
            (
                "dup",
                Arc::new(StringArray::from(vec![
                    Some("second"),
                    Some("only-second"),
                    None,
                    None,
                    None,
                    None,
                ])),
            ),
        ];
        RecordBatch::try_from_iter(columns).unwrap()
    }

    fn more_types_batch() -> RecordBatch {
        type F16 = <Float16Type as ArrowPrimitiveType>::Native;
        let mut map = MapBuilder::new(None, StringBuilder::new(), Int64Builder::new());
        for i in 0..6 {
            if i % 3 == 2 {
                map.append(false).unwrap();
                continue;
            }
            map.keys().append_value(format!("k{i}\"q"));
            if i % 2 == 0 {
                map.values().append_value(i);
            } else {
                map.values().append_null();
            }
            map.keys().append_value("second");
            map.values().append_value(-1);
            map.append(true).unwrap();
        }
        let large_list = LargeListArray::from_iter_primitive::<Int64Type, _, _>(vec![
            Some(vec![Some(1), None]),
            None,
            Some(vec![]),
            Some(vec![Some(4)]),
            None,
            Some(vec![Some(6), Some(7)]),
        ]);
        let fixed_list = FixedSizeListArray::from_iter_primitive::<Int64Type, _, _>(
            vec![
                Some(vec![Some(1), Some(2)]),
                None,
                Some(vec![None, Some(3)]),
                Some(vec![Some(4), Some(5)]),
                None,
                Some(vec![Some(6), Some(7)]),
            ],
            2,
        );
        let run_end: RunArray<Int32Type> =
            vec![Some("a"), Some("a"), None, Some("b"), Some("b"), Some("c")]
                .into_iter()
                .collect();
        let columns: Vec<(&str, ArrayRef)> = vec![
            ("map", Arc::new(map.finish())),
            ("large_list", Arc::new(large_list)),
            ("fixed_size_list", Arc::new(fixed_list)),
            (
                "large_binary",
                Arc::new(LargeBinaryArray::from(vec![
                    Some(&b"ab"[..]),
                    None,
                    Some(&b""[..]),
                    Some(&b"\xff"[..]),
                    None,
                    Some(&b"z"[..]),
                ])),
            ),
            (
                "binary_view",
                Arc::new(BinaryViewArray::from(vec![
                    Some(&b"ab"[..]),
                    None,
                    Some(&b"a value longer than the inline view"[..]),
                    Some(&b"\x00"[..]),
                    None,
                    Some(&b"z"[..]),
                ])),
            ),
            (
                "fixed_size_binary",
                Arc::new(
                    FixedSizeBinaryArray::try_from_sparse_iter_with_size(
                        vec![
                            Some(vec![1u8, 2]),
                            None,
                            Some(vec![3, 4]),
                            Some(vec![5, 6]),
                            None,
                            Some(vec![7, 8]),
                        ]
                        .into_iter(),
                        2,
                    )
                    .unwrap(),
                ),
            ),
            (
                "f16",
                Arc::new(Float16Array::from(vec![
                    Some(F16::from_f32(0.1)),
                    Some(F16::INFINITY),
                    Some(F16::NAN),
                    None,
                    Some(F16::from_f32(-2.5)),
                    Some(F16::MAX),
                ])),
            ),
            (
                "date64",
                Arc::new(Date64Array::from(vec![
                    Some(0),
                    Some(1_686_568_960_000),
                    None,
                    Some(-86_400_000),
                    None,
                    Some(5),
                ])),
            ),
            (
                "time64_us",
                Arc::new(Time64MicrosecondArray::from(vec![
                    Some(0),
                    Some(3_600_000_001),
                    None,
                    Some(86_399_999_999),
                    None,
                    Some(1),
                ])),
            ),
            (
                "duration_s",
                Arc::new(DurationSecondArray::from(vec![
                    Some(0),
                    Some(3600),
                    None,
                    Some(-5),
                    None,
                    Some(86_401),
                ])),
            ),
            (
                "interval",
                Arc::new(IntervalMonthDayNanoArray::from(vec![
                    Some(IntervalMonthDayNano::new(1, 2, 3)),
                    None,
                    Some(IntervalMonthDayNano::new(0, 0, 0)),
                    Some(IntervalMonthDayNano::new(-1, 0, 1_000_000_000)),
                    None,
                    Some(IntervalMonthDayNano::new(12, 31, 5)),
                ])),
            ),
            (
                "decimal256",
                Arc::new(
                    Decimal256Array::from(vec![
                        Some(i256::from_i128(12345)),
                        None,
                        Some(i256::from_i128(-1)),
                        Some(i256::MAX),
                        None,
                        Some(i256::from_i128(0)),
                    ])
                    .with_precision_and_scale(76, 3)
                    .unwrap(),
                ),
            ),
            ("run_end", Arc::new(run_end)),
        ];
        RecordBatch::try_from_iter(columns).unwrap()
    }

    #[test]
    fn test_record_batches_to_json_rows_rejects_what_array_writer_rejects() {
        let fields = UnionFields::try_new(
            vec![0, 1],
            vec![
                Field::new("i", DataType::Int64, true),
                Field::new("s", DataType::Utf8, true),
            ],
        )
        .unwrap();
        let union = UnionArray::try_new(
            fields,
            vec![0i8, 1].into(),
            None,
            vec![
                Arc::new(Int64Array::from(vec![1, 2])) as ArrayRef,
                Arc::new(StringArray::from(vec!["a", "b"])),
            ],
        )
        .unwrap();
        let batch = RecordBatch::try_from_iter(vec![("u", Arc::new(union) as ArrayRef)]).unwrap();
        let mut writer = arrow_json::ArrayWriter::new(Vec::new());
        let expected = writer.write_batches(&[&batch]).unwrap_err().to_string();
        let got = record_batches_to_json_rows(&[&batch])
            .unwrap_err()
            .to_string();
        assert_eq!(got, expected);
    }

    #[test]
    fn test_record_batches_to_json_rows_matches_array_writer() {
        let batch = all_types_batch();
        let empty = batch.slice(0, 0);
        let tail = batch.slice(2, 4);
        let more = more_types_batch();
        let more_tail = more.slice(1, 4);
        for batches in [
            vec![&batch],
            vec![&batch, &empty, &tail],
            vec![&empty],
            vec![&more, &more_tail],
        ] {
            let expected = array_writer_rows(&batches);
            let got = record_batches_to_json_rows(&batches).unwrap();
            assert_eq!(got, expected);
            assert_eq!(
                json::to_string(&got).unwrap(),
                json::to_string(&expected).unwrap()
            );
        }
        let rows = record_batches_to_json_rows(&[&batch]).unwrap();
        assert!(rows[4].is_empty(), "{:?}", rows[4]);
        assert_eq!(rows[2].get("f32"), Some(&Value::Null));
        assert!(!rows[3].contains_key("i64"));
        assert_eq!(rows[0]["dup"], "second");
    }

    #[test]
    fn test_record_batches_to_json_rows_all_integer_widths_and_floats_match_array_writer() {
        use arrow::array::{Int8Array, Int16Array, UInt8Array, UInt16Array, UInt32Array};

        let columns: Vec<(&str, ArrayRef)> = vec![
            (
                "i8",
                Arc::new(Int8Array::from(vec![
                    Some(i8::MIN),
                    Some(0),
                    Some(i8::MAX),
                    None,
                ])),
            ),
            (
                "i16",
                Arc::new(Int16Array::from(vec![
                    Some(i16::MIN),
                    Some(0),
                    Some(i16::MAX),
                    None,
                ])),
            ),
            (
                "i32",
                Arc::new(Int32Array::from(vec![
                    Some(i32::MIN),
                    Some(0),
                    Some(i32::MAX),
                    None,
                ])),
            ),
            (
                "i64",
                Arc::new(Int64Array::from(vec![
                    Some(i64::MIN),
                    Some(0),
                    Some(i64::MAX),
                    None,
                ])),
            ),
            (
                "u8",
                Arc::new(UInt8Array::from(vec![
                    Some(0),
                    Some(1),
                    Some(u8::MAX),
                    None,
                ])),
            ),
            (
                "u16",
                Arc::new(UInt16Array::from(vec![
                    Some(0),
                    Some(1),
                    Some(u16::MAX),
                    None,
                ])),
            ),
            (
                "u32",
                Arc::new(UInt32Array::from(vec![
                    Some(0),
                    Some(1),
                    Some(u32::MAX),
                    None,
                ])),
            ),
            (
                "u64",
                Arc::new(UInt64Array::from(vec![
                    Some(0),
                    Some(1),
                    Some(u64::MAX),
                    None,
                ])),
            ),
            (
                "f32",
                Arc::new(Float32Array::from(vec![
                    Some(0.1),
                    Some(f32::NAN),
                    Some(f32::NEG_INFINITY),
                    None,
                ])),
            ),
            (
                "f32_edges",
                Arc::new(Float32Array::from(vec![
                    Some(1e-6),
                    Some(9.999999e-6),
                    Some(1e-5),
                    Some(1e10),
                ])),
            ),
            (
                "f64",
                Arc::new(Float64Array::from(vec![
                    Some(1e-7),
                    Some(f64::INFINITY),
                    Some(-0.0),
                    None,
                ])),
            ),
            (
                "f64_sci_edges",
                Arc::new(Float64Array::from(vec![
                    Some(-1e-7),
                    Some(1e-5),
                    Some(1e10),
                    Some(1.2345e10),
                ])),
            ),
            (
                "all_null_int",
                Arc::new(Int32Array::from(vec![None, None, None, None])),
            ),
        ];
        let batch = RecordBatch::try_from_iter(columns).unwrap();
        let expected = array_writer_rows(&[&batch]);
        let got = record_batches_to_json_rows(&[&batch]).unwrap();
        assert_eq!(got, expected);
        assert_eq!(
            json::to_string(&got).unwrap(),
            json::to_string(&expected).unwrap()
        );
    }

    #[test]
    fn test_record_batches_to_json_rows_with_limit() {
        let b1 = create_test_batch();
        let b2 = create_test_batch();
        let all = record_batches_to_json_rows(&[&b1, &b2]).unwrap();
        for limit in [0, 1, 3, 4, 6, 10] {
            let got = record_batches_to_json_rows_with_limit(&[&b1, &b2], Some(limit)).unwrap();
            assert_eq!(got, all[..limit.min(all.len())], "limit={limit}");
        }
    }
}
