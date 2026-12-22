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

//! Picks from a JSON array of objects by a string field, at the scan: an aggregate then
//! holds the picked part instead of the array, and only that part travels between nodes.

use std::{
    borrow::Cow,
    ops::Range,
    sync::{Arc, LazyLock as Lazy},
};

use config::utils::json;
use datafusion::{
    arrow::{
        array::{ArrayRef, LargeStringArray, StringArray, StringViewArray},
        datatypes::DataType,
    },
    common::{
        cast::{as_large_string_array, as_string_array, as_string_view_array},
        plan_err,
    },
    error::{DataFusionError, Result},
    logical_expr::{
        ColumnarValue, ScalarFunctionArgs, ScalarUDF, ScalarUDFImpl, Signature, Volatility,
    },
    scalar::ScalarValue,
};

/// `json_array_first(json, key, value, ...)`: the first element of a JSON array whose `key` is
/// any `value` but for ASCII case, as JSON text. NULL on no match or a text that is no array.
pub const JSON_ARRAY_FIRST_UDF_NAME: &str = "json_array_first";

/// `json_array_from_last(json, key, value, ...)`: the array from its last element whose `key`
/// is any `value` but for ASCII case, to its end. NULL on no match or no whole array.
pub const JSON_ARRAY_FROM_LAST_UDF_NAME: &str = "json_array_from_last";

pub static JSON_ARRAY_FIRST_UDF: Lazy<ScalarUDF> =
    Lazy::new(|| ScalarUDF::from(JsonArrayUdf::new(Pick::First)));

pub static JSON_ARRAY_FROM_LAST_UDF: Lazy<ScalarUDF> =
    Lazy::new(|| ScalarUDF::from(JsonArrayUdf::new(Pick::FromLast)));

#[derive(Debug, Clone, Hash, Eq, PartialEq)]
struct JsonArrayUdf {
    pick: Pick,
    signature: Signature,
}

impl JsonArrayUdf {
    fn new(pick: Pick) -> Self {
        Self {
            pick,
            signature: Signature::user_defined(Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for JsonArrayUdf {
    fn name(&self) -> &str {
        self.pick.name()
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    // The JSON column keeps its own type: a common type would cast, and so copy, every array.
    fn coerce_types(&self, arg_types: &[DataType]) -> Result<Vec<DataType>> {
        let name = self.name();
        let Some((json, rest)) = arg_types.split_first().filter(|_| arg_types.len() >= 3) else {
            return plan_err!("{name} expects a JSON array, a key and at least one value");
        };
        if !matches!(
            json,
            DataType::Utf8 | DataType::Utf8View | DataType::LargeUtf8
        ) {
            return plan_err!("{name} expects a string JSON array, got {json}");
        }
        let literals = std::iter::repeat_n(DataType::Utf8, rest.len());
        Ok(std::iter::once(json.clone()).chain(literals).collect())
    }

    // The result keeps the input's string layout: a cast would copy every array, and a
    // view array has no 2 GB limit per batch.
    fn return_type(&self, arg_types: &[DataType]) -> Result<DataType> {
        Ok(arg_types[0].clone())
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let name = self.name();
        let [json, key, values @ ..] = args.args.as_slice() else {
            return Err(DataFusionError::Execution(format!(
                "{name} expects a JSON array, a key and values"
            )));
        };
        let values: Option<Vec<&str>> = values.iter().map(literal).collect();
        let (Some(key), Some(values)) = (literal(key), values.filter(|values| !values.is_empty()))
        else {
            return Err(DataFusionError::Execution(format!(
                "{name} expects the key and at least one value as string literals"
            )));
        };
        let (pick, values) = (self.pick, values.as_slice());
        match json {
            ColumnarValue::Scalar(json) => {
                let picked = pick.apply(scalar_text(json), key, values);
                let picked = picked.map(Cow::into_owned);
                Ok(ColumnarValue::Scalar(match json {
                    ScalarValue::Utf8View(_) => ScalarValue::Utf8View(picked),
                    ScalarValue::LargeUtf8(_) => ScalarValue::LargeUtf8(picked),
                    _ => ScalarValue::Utf8(picked),
                }))
            }
            ColumnarValue::Array(json) => {
                let picked: ArrayRef = match json.data_type() {
                    DataType::Utf8View => {
                        let json = as_string_view_array(json)?;
                        let picked = json.iter().map(|json| pick.apply(json, key, values));
                        Arc::new(picked.collect::<StringViewArray>())
                    }
                    DataType::LargeUtf8 => {
                        let json = as_large_string_array(json)?;
                        let picked = json.iter().map(|json| pick.apply(json, key, values));
                        Arc::new(picked.collect::<LargeStringArray>())
                    }
                    _ => {
                        let json = as_string_array(json)?;
                        let picked = json.iter().map(|json| pick.apply(json, key, values));
                        Arc::new(picked.collect::<StringArray>())
                    }
                };
                Ok(ColumnarValue::Array(picked))
            }
        }
    }
}

/// Which part of the array a function returns.
#[derive(Debug, Clone, Copy, Hash, Eq, PartialEq)]
enum Pick {
    First,
    FromLast,
}

impl Pick {
    fn name(self) -> &'static str {
        match self {
            Self::First => JSON_ARRAY_FIRST_UDF_NAME,
            Self::FromLast => JSON_ARRAY_FROM_LAST_UDF_NAME,
        }
    }

    fn apply<'a>(self, array: Option<&'a str>, key: &str, values: &[&str]) -> Option<Cow<'a, str>> {
        let array = array?;
        match self {
            Self::First => first_match(array, key, values).map(Cow::Borrowed),
            Self::FromLast => from_last_match(array, key, values),
        }
    }
}

/// Walks the elements of a JSON array text as byte ranges, without building them.
struct ArrayElements<'a> {
    bytes: &'a [u8],
    position: usize,
    /// The text ended inside the array.
    malformed: bool,
}

impl<'a> ArrayElements<'a> {
    /// `None` unless the text is a JSON array.
    fn new(text: &'a str) -> Option<Self> {
        let bytes = text.as_bytes();
        let open = bytes.iter().position(|byte| !byte.is_ascii_whitespace())?;
        (bytes[open] == b'[').then_some(Self {
            bytes,
            position: open + 1,
            malformed: false,
        })
    }
}

impl Iterator for ArrayElements<'_> {
    type Item = Range<usize>;

    // Structural characters are ASCII, which no multi-byte UTF-8 sequence contains, so the
    // ranges fall on character boundaries.
    fn next(&mut self) -> Option<Range<usize>> {
        let bytes = self.bytes;
        let mut at = self.position;
        while at < bytes.len() && (bytes[at].is_ascii_whitespace() || bytes[at] == b',') {
            at += 1;
        }
        if at >= bytes.len() {
            self.malformed = true;
            self.position = at;
            return None;
        }
        if bytes[at] == b']' {
            self.position = bytes.len();
            return None;
        }
        let start = at;
        let (mut depth, mut in_string, mut escaped) = (0usize, false, false);
        while at < bytes.len() {
            let byte = bytes[at];
            if in_string {
                if escaped {
                    escaped = false;
                } else if byte == b'\\' {
                    escaped = true;
                } else if byte == b'"' {
                    in_string = false;
                }
            } else {
                match byte {
                    b'"' => in_string = true,
                    b'[' | b'{' => depth += 1,
                    b']' | b'}' if depth == 0 => break,
                    b']' | b'}' => depth -= 1,
                    b',' if depth == 0 => break,
                    _ => {}
                }
            }
            at += 1;
        }
        // The text ran out, or a stray closer stood where an element should start.
        if at >= bytes.len() || at == start {
            self.position = bytes.len();
            self.malformed = true;
            return None;
        }
        self.position = at;
        Some(start..at)
    }
}

fn literal(arg: &ColumnarValue) -> Option<&str> {
    match arg {
        ColumnarValue::Scalar(value) => scalar_text(value),
        ColumnarValue::Array(_) => None,
    }
}

fn scalar_text(value: &ScalarValue) -> Option<&str> {
    match value {
        ScalarValue::Utf8(text) | ScalarValue::Utf8View(text) | ScalarValue::LargeUtf8(text) => {
            text.as_deref()
        }
        _ => None,
    }
}

/// The first element of a JSON array whose `key` is any of `values`.
fn first_match<'a>(array: &'a str, key: &str, values: &[&str]) -> Option<&'a str> {
    // Elements are read one at a time, so a match near the start costs only what precedes it.
    for element in ArrayElements::new(array)? {
        let element = &array[element];
        if field_is(element, key, values)? {
            return Some(element);
        }
    }
    None
}

/// The array from its last element whose `key` is any of `values` to its end.
fn from_last_match<'a>(array: &'a str, key: &str, values: &[&str]) -> Option<Cow<'a, str>> {
    let mut elements = ArrayElements::new(array)?;
    let ranges: Vec<Range<usize>> = elements.by_ref().collect();
    if elements.malformed {
        return None;
    }
    let end = ranges.last()?.end;
    // Read backwards: the match is near the end, and what precedes it is never parsed.
    for (index, range) in ranges.iter().enumerate().rev() {
        if field_is(&array[range.clone()], key, values)? {
            return Some(match index {
                0 => Cow::Borrowed(array),
                _ => Cow::Owned(format!("[{}]", &array[range.start..end])),
            });
        }
    }
    None
}

/// Whether the element's `key` is a string equal to any of `values` but for ASCII case;
/// `None` when the element is not JSON.
fn field_is(element: &str, key: &str, values: &[&str]) -> Option<bool> {
    let element: json::Value = json::from_str(element).ok()?;
    let field = element.get(key).and_then(json::Value::as_str);
    Some(field.is_some_and(|field| values.iter().any(|value| field.eq_ignore_ascii_case(value))))
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::{
            array::Array,
            compute::cast,
            datatypes::{Field, Schema},
            record_batch::RecordBatch,
        },
        datasource::MemTable,
        prelude::SessionContext,
    };
    use serde_json::json;

    use super::*;

    #[test]
    fn first_match_returns_the_first_element_with_the_field() {
        let array = json!([
            {"role": "system", "content": "s"},
            "not an object",
            {"role": "user", "content": "first ] and } and \" in it"},
            {"role": "user", "content": "second"},
        ])
        .to_string();
        let first = first_match(&array, "role", &["user"]).unwrap();
        let first: serde_json::Value = serde_json::from_str(first).unwrap();
        assert_eq!(first["content"], "first ] and } and \" in it");
        // No number is read as a string.
        for (key, value) in [("role", "tool"), ("kind", "user")] {
            assert_eq!(first_match(&array, key, &[value]), None, "{key}={value}");
        }
        assert_eq!(first_match(r#"[{"n":1}]"#, "n", &["1"]), None);
    }

    #[test]
    fn both_functions_take_the_match_of_any_value_in_array_order() {
        let roles = ["user", "human"];
        let content = |element: &str| -> serde_json::Value {
            serde_json::from_str::<serde_json::Value>(element).unwrap()["content"].clone()
        };
        let head = |tail: &str| -> serde_json::Value {
            serde_json::from_str::<serde_json::Value>(tail).unwrap()[0]["content"].clone()
        };
        for (first_role, second_role) in [
            ("human", "user"),
            ("user", "human"),
            ("USER", "user"),
            ("Human", "uSeR"),
        ] {
            let array = json!([
                {"role": "system", "content": "s"},
                {"role": first_role, "content": "first"},
                {"role": "assistant", "content": "a"},
                {"role": second_role, "content": "second"},
                {"role": "assistant", "content": "b"},
            ])
            .to_string();
            let case = format!("{first_role} then {second_role}");
            let first = first_match(&array, "role", &roles).unwrap();
            assert_eq!(content(first), "first", "{case}");
            let tail = from_last_match(&array, "role", &roles).unwrap();
            assert_eq!(head(&tail), "second", "{case}");
            assert_eq!(
                serde_json::from_str::<Vec<serde_json::Value>>(&tail)
                    .unwrap()
                    .len(),
                2,
                "{case}"
            );
        }
    }

    #[test]
    fn arguments_keep_the_json_type_and_need_a_key_and_a_value() {
        use datafusion::arrow::datatypes::DataType::{Int64, LargeUtf8, Utf8, Utf8View};

        for udf in [&*JSON_ARRAY_FIRST_UDF, &*JSON_ARRAY_FROM_LAST_UDF] {
            for json in [LargeUtf8, Utf8View, Utf8] {
                assert_eq!(
                    udf.coerce_types(&[json.clone(), Utf8View, Utf8, LargeUtf8])
                        .unwrap(),
                    [json.clone(), Utf8, Utf8, Utf8]
                );
            }
            assert!(udf.coerce_types(&[Utf8, Utf8]).is_err());
            assert!(udf.coerce_types(&[Int64, Utf8, Utf8]).is_err());
        }
    }

    #[tokio::test]
    async fn a_call_without_a_value_fails_at_plan_time() {
        let ctx = SessionContext::new();
        ctx.register_udf(JSON_ARRAY_FIRST_UDF.clone());
        // Planning alone, never execution, must reject it.
        let error = match ctx.sql("SELECT json_array_first('[]', 'role')").await {
            Err(error) => error,
            Ok(frame) => frame.into_optimized_plan().unwrap_err(),
        };
        assert!(
            error
                .to_string()
                .contains("expects a JSON array, a key and at least one value"),
            "{error}"
        );
    }

    #[test]
    fn first_match_reads_no_further_than_the_match() {
        // A text cut mid-element still starts with whole elements.
        let cut = r#"[{"role":"user","content":"kept"},{"role":"assistant","content":"cut of"#;
        assert_eq!(
            first_match(cut, "role", &["user"]),
            Some(r#"{"role":"user","content":"kept"}"#)
        );
        assert_eq!(first_match(cut, "role", &["assistant"]), None);
    }

    #[test]
    fn from_last_match_keeps_the_array_from_the_last_match() {
        let array = json!([
            {"role": "system", "content": "long system prompt"},
            {"role": "user", "content": "first question"},
            {"role": "assistant", "content": "an answer"},
            {"role": "user", "content": [{"type": "text", "text": "second question"}]},
            {"role": "assistant", "tool_calls": [{"id": "1"}]},
        ])
        .to_string();
        let tail = from_last_match(&array, "role", &["user"]).unwrap();
        let tail: Vec<serde_json::Value> = serde_json::from_str(&tail).unwrap();
        assert_eq!(tail.len(), 2);
        assert_eq!(tail[0]["content"][0]["text"], "second question");
        assert_eq!(tail[1]["role"], "assistant");
        // A match on the first element is the array itself.
        assert_eq!(
            from_last_match(&array, "role", &["system"]).unwrap(),
            array.as_str()
        );
        // A text that does not end as an array has no known last element.
        for broken in [
            r#"[{"role":"user","content":"cut of"#,
            r#"[{"role":"user","content":"stray closer"}}]"#,
        ] {
            assert_eq!(from_last_match(broken, "role", &["user"]), None, "{broken}");
        }
    }

    #[test]
    fn neither_function_answers_for_a_text_without_a_match() {
        let texts = [
            json!({"messages": [{"role": "user", "content": "in an envelope"}]}).to_string(),
            json!([[{"role": "user", "content": "a batch"}]]).to_string(),
            json!([{"role": "assistant", "content": "no user"}]).to_string(),
            "plain text".to_string(),
            "[]".to_string(),
            String::new(),
        ];
        for text in &texts {
            assert_eq!(first_match(text, "role", &["user"]), None, "{text}");
            assert_eq!(from_last_match(text, "role", &["user"]), None, "{text}");
        }
    }

    #[tokio::test]
    async fn functions_pick_in_sql_and_keep_the_string_layout() {
        let user = json!({"role": "User", "content": "what is the p99?"});
        let reply = json!({"role": "assistant", "content": "12 ms"});
        let array = json!([{"role": "system", "content": "s".repeat(10_000)}, user, reply]);
        let array = array.to_string();
        let rows = vec![Some(array.as_str()), Some("not json"), None];
        let columns: [ArrayRef; 2] = [
            Arc::new(StringArray::from(rows.clone())),
            Arc::new(StringViewArray::from(rows)),
        ];
        for column in columns {
            let layout = column.data_type().clone();
            let schema = Arc::new(Schema::new(vec![Field::new("c", layout.clone(), true)]));
            let batch = RecordBatch::try_new(schema.clone(), vec![column]).unwrap();
            let ctx = SessionContext::new();
            ctx.register_udf(JSON_ARRAY_FIRST_UDF.clone());
            ctx.register_udf(JSON_ARRAY_FROM_LAST_UDF.clone());
            ctx.register_table(
                "t",
                Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
            )
            .unwrap();
            let out = ctx
                .sql(
                    "SELECT json_array_first(c, 'role', 'user', 'human') AS first, \
                     json_array_from_last(c, 'role', 'human', 'user') AS tail, \
                     COALESCE('[' || json_array_first(c, 'role', 'user') || ']', c) AS wrapped \
                     FROM t",
                )
                .await
                .unwrap()
                .collect()
                .await
                .unwrap();
            let text = |index: usize| {
                let column = out[0].column(index);
                let column = cast(column, &DataType::Utf8).unwrap();
                column
                    .as_any()
                    .downcast_ref::<StringArray>()
                    .unwrap()
                    .clone()
            };
            let parsed = |index: usize| -> serde_json::Value {
                serde_json::from_str(text(index).value(0)).unwrap()
            };
            assert_eq!(out[0].column(0).data_type(), &layout);
            assert_eq!(out[0].column(1).data_type(), &layout);
            assert_eq!(parsed(0), user);
            assert_eq!(parsed(1), json!([user, reply]));
            assert_eq!(parsed(2), json!([user]));
            // No match leaves NULL, which a caller's COALESCE turns back into the whole text.
            assert!(text(0).is_null(1) && text(1).is_null(1));
            assert_eq!(text(2).value(1), "not json");
            assert!(text(0).is_null(2) && text(1).is_null(2) && text(2).is_null(2));
        }
    }
}
