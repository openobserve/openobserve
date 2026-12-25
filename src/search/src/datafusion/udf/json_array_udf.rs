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

//! Picks an element of a JSON array of objects by a string field, at the scan: an aggregate
//! then holds the element instead of the array, and only it travels between nodes.

use std::{
    borrow::Cow,
    ops::Range,
    sync::{Arc, LazyLock as Lazy},
};

use datafusion::{
    arrow::{
        array::{Array, ArrayRef, LargeStringArray, StringArray, StringViewArray},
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

/// `json_array_find(json, key, value | array[value, ...] [, index])`: the `index`-th element
/// (0 by default, negative from the end) whose `key` is any `value` but for ASCII case, or NULL.
pub const JSON_ARRAY_FIND_UDF_NAME: &str = "json_array_find";

pub static JSON_ARRAY_FIND_UDF: Lazy<ScalarUDF> =
    Lazy::new(|| ScalarUDF::from(JsonArrayFindUdf::new()));

#[derive(Debug, Clone, Hash, Eq, PartialEq)]
struct JsonArrayFindUdf {
    signature: Signature,
}

impl JsonArrayFindUdf {
    fn new() -> Self {
        Self {
            signature: Signature::user_defined(Volatility::Immutable),
        }
    }
}

impl ScalarUDFImpl for JsonArrayFindUdf {
    fn name(&self) -> &str {
        JSON_ARRAY_FIND_UDF_NAME
    }

    fn signature(&self) -> &Signature {
        &self.signature
    }

    // The JSON column keeps its own type: a common type would cast, and so copy, every array.
    fn coerce_types(&self, arg_types: &[DataType]) -> Result<Vec<DataType>> {
        let name = JSON_ARRAY_FIND_UDF_NAME;
        let (json, values, index) = match arg_types {
            [json, _, values] => (json, values, None),
            [json, _, values, index] => (json, values, Some(index)),
            _ => {
                return plan_err!(
                    "{name} expects a JSON array, a key, values and an optional index"
                );
            }
        };
        if !is_string(json) {
            return plan_err!("{name} expects a string JSON array, got {json}");
        }
        let values = match values {
            values if is_string(values) => DataType::Utf8,
            DataType::List(item) | DataType::LargeList(item) | DataType::FixedSizeList(item, _)
                if is_string(item.data_type()) =>
            {
                DataType::new_list(DataType::Utf8, true)
            }
            _ => return plan_err!("{name} expects a string or an array of strings, got {values}"),
        };
        let index = match index {
            None => None,
            Some(index) if index.is_integer() => Some(DataType::Int64),
            Some(index) => return plan_err!("{name} expects an integer index, got {index}"),
        };
        let coerced = [json.clone(), DataType::Utf8, values];
        Ok(coerced.into_iter().chain(index).collect())
    }

    // The result keeps the input's string layout: a cast would copy every array, and a
    // view array has no 2 GB limit per batch.
    fn return_type(&self, arg_types: &[DataType]) -> Result<DataType> {
        Ok(arg_types[0].clone())
    }

    fn invoke_with_args(&self, args: ScalarFunctionArgs) -> Result<ColumnarValue> {
        let name = JSON_ARRAY_FIND_UDF_NAME;
        let (json, key, values, index) = match args.args.as_slice() {
            [json, key, values] => (json, key, values, None),
            [json, key, values, index] => (json, key, values, Some(index)),
            _ => {
                return Err(DataFusionError::Execution(format!(
                    "{name} expects a JSON array, a key, values and an optional index"
                )));
            }
        };
        let list = match values {
            ColumnarValue::Scalar(ScalarValue::List(list)) if list.len() == 1 => {
                Some(list.value(0))
            }
            _ => None,
        };
        let values = match &list {
            Some(list) => as_string_array(list)?.iter().collect::<Option<Vec<_>>>(),
            None => literal(values).map(|value| vec![value]),
        };
        let index = match index {
            None => Some(0),
            Some(ColumnarValue::Scalar(ScalarValue::Int64(index))) => *index,
            Some(_) => None,
        };
        let (Some(key), Some(values), Some(index)) = (
            literal(key),
            values.filter(|values| !values.is_empty()),
            index,
        ) else {
            return Err(DataFusionError::Execution(format!(
                "{name} expects the key, the values and the index as literals"
            )));
        };
        let values = values.as_slice();
        match json {
            ColumnarValue::Scalar(json) => {
                let picked = scalar_text(json).and_then(|json| find(json, key, values, index));
                let picked = picked.map(String::from);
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
                        let picked = json
                            .iter()
                            .map(|json| json.and_then(|json| find(json, key, values, index)));
                        Arc::new(picked.collect::<StringViewArray>())
                    }
                    DataType::LargeUtf8 => {
                        let json = as_large_string_array(json)?;
                        let picked = json
                            .iter()
                            .map(|json| json.and_then(|json| find(json, key, values, index)));
                        Arc::new(picked.collect::<LargeStringArray>())
                    }
                    _ => {
                        let json = as_string_array(json)?;
                        let picked = json
                            .iter()
                            .map(|json| json.and_then(|json| find(json, key, values, index)));
                        Arc::new(picked.collect::<StringArray>())
                    }
                };
                Ok(ColumnarValue::Array(picked))
            }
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
        // The text ran out, or a stray closer stood where an element should start.
        match value_end(bytes, at) {
            Some(end) if end > at => {
                self.position = end;
                Some(at..end)
            }
            _ => {
                self.position = bytes.len();
                self.malformed = true;
                None
            }
        }
    }
}

fn is_string(data_type: &DataType) -> bool {
    matches!(
        data_type,
        DataType::Utf8 | DataType::Utf8View | DataType::LargeUtf8
    )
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

/// The `index`-th element of a JSON array whose `key` is any of `values`; a negative `index`
/// counts from the end.
fn find<'a>(array: &'a str, key: &str, values: &[&str], index: i64) -> Option<&'a str> {
    let mut elements = ArrayElements::new(array)?;
    let is_match = |range: &Range<usize>| field_is(&array[range.clone()], key, values);
    if index >= 0 {
        // Elements are read one at a time, so a match near the start costs only what precedes it.
        let nth = usize::try_from(index).ok()?;
        return elements
            .filter(is_match)
            .nth(nth)
            .map(|range| &array[range]);
    }
    let ranges: Vec<Range<usize>> = elements.by_ref().collect();
    // A text that does not end as an array has no known last element.
    if elements.malformed {
        return None;
    }
    // Read backwards: the match is near the end, and what precedes it is never parsed.
    let nth = usize::try_from(index.unsigned_abs() - 1).ok()?;
    let range = ranges.into_iter().rev().filter(is_match).nth(nth)?;
    Some(&array[range])
}

/// Whether the element is an object whose first `key` member is a string equal to any of
/// `values` but for ASCII case. Like `json_get_str`, the read stops at that member.
fn field_is(element: &str, key: &str, values: &[&str]) -> bool {
    let bytes = element.as_bytes();
    let mut at = skip_while(bytes, 0, |byte| byte.is_ascii_whitespace());
    if bytes.get(at) != Some(&b'{') {
        return false;
    }
    at += 1;
    loop {
        at = skip_while(bytes, at, |byte| byte.is_ascii_whitespace() || byte == b',');
        if bytes.get(at) != Some(&b'"') {
            return false;
        }
        let Some(name_end) = string_end(bytes, at + 1) else {
            return false;
        };
        let name = json_string(&element[at..name_end]);
        at = skip_while(bytes, name_end, |byte| byte.is_ascii_whitespace());
        if bytes.get(at) != Some(&b':') {
            return false;
        }
        at = skip_while(bytes, at + 1, |byte| byte.is_ascii_whitespace());
        let Some(value_end) = value_end(bytes, at) else {
            return false;
        };
        if name.is_some_and(|name| name == key) {
            let value = &element[at..value_end];
            let value = value.starts_with('"').then(|| json_string(value)).flatten();
            return value.is_some_and(|value| values.iter().any(|v| value.eq_ignore_ascii_case(v)));
        }
        at = value_end;
    }
}

/// The text of a JSON string token, quotes included; only a token with escapes is decoded.
fn json_string(token: &str) -> Option<Cow<'_, str>> {
    let text = token.get(1..token.len().checked_sub(1)?)?;
    if text.contains('\\') {
        serde_json::from_str(token).ok().map(Cow::Owned)
    } else {
        Some(Cow::Borrowed(text))
    }
}

fn skip_while(bytes: &[u8], at: usize, skip: impl Fn(u8) -> bool) -> usize {
    bytes
        .get(at..)
        .and_then(|rest| rest.iter().position(|&byte| !skip(byte)))
        .map_or(bytes.len(), |offset| at + offset)
}

/// The index after the JSON value that starts at `at`, by its quotes and brackets alone;
/// `None` when the text ends first.
fn value_end(bytes: &[u8], mut at: usize) -> Option<usize> {
    match *bytes.get(at)? {
        b'"' => string_end(bytes, at + 1),
        b'[' | b'{' => {
            let mut depth = 0usize;
            loop {
                match *bytes.get(at)? {
                    b'"' => {
                        at = string_end(bytes, at + 1)?;
                        continue;
                    }
                    b'[' | b'{' => depth += 1,
                    b']' | b'}' => {
                        depth -= 1;
                        if depth == 0 {
                            return Some(at + 1);
                        }
                    }
                    _ => {}
                }
                at += 1;
            }
        }
        _ => Some(skip_while(bytes, at, |byte| {
            !matches!(byte, b',' | b']' | b'}') && !byte.is_ascii_whitespace()
        })),
    }
}

/// The index after the quote that closes a string whose text starts at `at`; `None` when the
/// text ends first. Strings hold most of a prompt, so their bytes are skipped by `memchr`.
fn string_end(bytes: &[u8], mut at: usize) -> Option<usize> {
    loop {
        at += memchr::memchr2(b'"', b'\\', bytes.get(at..)?)?;
        if bytes[at] == b'"' {
            return Some(at + 1);
        }
        at += 2;
    }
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
    fn find_returns_the_first_element_with_the_field() {
        let array = json!([
            {"role": "system", "content": "ends in a backslash \\"},
            "not an object",
            {"role": "user", "content": "first ] and } and \" in it"},
            {"role": "user", "content": "second"},
        ])
        .to_string();
        let content = |index: i64| -> serde_json::Value {
            let element = find(&array, "role", &["user"], index).unwrap();
            serde_json::from_str::<serde_json::Value>(element).unwrap()["content"].clone()
        };
        assert_eq!(content(0), "first ] and } and \" in it");
        assert_eq!(content(1), "second");
        assert_eq!(find(&array, "role", &["user"], 2), None);
        // No number is read as a string.
        for (key, value) in [("role", "tool"), ("kind", "user")] {
            assert_eq!(find(&array, key, &[value], 0), None, "{key}={value}");
        }
        assert_eq!(find(r#"[{"n":1}]"#, "n", &["1"], 0), None);
    }

    #[test]
    fn find_takes_the_match_of_any_value_in_array_order() {
        let roles = ["user", "human"];
        let content = |element: &str| -> serde_json::Value {
            serde_json::from_str::<serde_json::Value>(element).unwrap()["content"].clone()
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
            for (index, expected) in [(0, "first"), (1, "second"), (-1, "second"), (-2, "first")] {
                let element = find(&array, "role", &roles, index).unwrap();
                assert_eq!(content(element), expected, "{case} at {index}");
            }
        }
    }

    #[test]
    fn arguments_keep_the_json_type_and_take_a_string_or_a_list_and_an_index() {
        use datafusion::arrow::datatypes::DataType::{
            Float64, Int8, Int64, LargeUtf8, Utf8, Utf8View,
        };

        let udf = &*JSON_ARRAY_FIND_UDF;
        let list = |item: DataType| DataType::new_list(item, true);
        for json in [LargeUtf8, Utf8View, Utf8] {
            assert_eq!(
                udf.coerce_types(&[json.clone(), Utf8View, LargeUtf8])
                    .unwrap(),
                [json.clone(), Utf8, Utf8]
            );
            assert_eq!(
                udf.coerce_types(&[json.clone(), Utf8, list(Utf8View), Int8])
                    .unwrap(),
                [json.clone(), Utf8, list(Utf8), Int64]
            );
        }
        for bad in [
            vec![Utf8, Utf8],
            vec![Int64, Utf8, Utf8],
            vec![Utf8, Utf8, list(Int64)],
            vec![Utf8, Utf8, Utf8, Float64],
            vec![Utf8, Utf8, Utf8, Int64, Int64],
        ] {
            assert!(udf.coerce_types(&bad).is_err(), "{bad:?}");
        }
    }

    #[tokio::test]
    async fn a_call_without_a_value_fails_at_plan_time() {
        let ctx = SessionContext::new();
        ctx.register_udf(JSON_ARRAY_FIND_UDF.clone());
        // Planning alone, never execution, must reject it.
        let error = match ctx.sql("SELECT json_array_find('[]', 'role')").await {
            Err(error) => error,
            Ok(frame) => frame.into_optimized_plan().unwrap_err(),
        };
        assert!(
            error
                .to_string()
                .contains("expects a JSON array, a key, values and an optional index"),
            "{error}"
        );
    }

    #[test]
    fn field_is_reads_the_first_top_level_key_and_stops() {
        let roles = ["user", "human"];
        let cases = [
            (r#"{"role":"us\u0065r"}"#, true),
            (r#" { "r\u006fle" : "HUMAN" } "#, true),
            (r#"{"role":"user","role":"assistant"}"#, true),
            (r#"{"role":"assistant","role":"user"}"#, false),
            (
                r#"{"content":{"role":"user","x":"}"},"role":"tool"}"#,
                false,
            ),
            (
                r#"{"content":[{"role":"user"}],"n":-1.5e3,"ok":true,"role":"Human"}"#,
                true,
            ),
            (r#"{"content":[{"role":"user"}]}"#, false),
            (r#"{"role":["user"]}"#, false),
            (r#"{"role":{"name":"user"}}"#, false),
            (r#"{"role":12345678901234567890123}"#, false),
            (r#"{"role":null}"#, false),
            (r#"{"role":"user\"}"#, false),
            (r#""user""#, false),
            (r#"{}"#, false),
            (r#"{"role" "user"}"#, false),
            // Nothing after the member is read.
            (r#"{"role":"user","content":"cut of"#, true),
        ];
        for (element, expected) in cases {
            assert_eq!(field_is(element, "role", &roles), expected, "{element}");
        }
    }

    #[test]
    fn find_reads_no_further_than_the_match() {
        // A text cut mid-element still starts with whole elements.
        let cut = r#"[{"role":"user","content":"kept"},{"role":"assistant","content":"cut of"#;
        assert_eq!(
            find(cut, "role", &["user"], 0),
            Some(r#"{"role":"user","content":"kept"}"#)
        );
        assert_eq!(find(cut, "role", &["assistant"], 0), None);
        assert_eq!(find(cut, "role", &["user"], 1), None);
    }

    #[test]
    fn a_negative_index_counts_from_the_end() {
        let array = json!([
            {"role": "system", "content": "long system prompt"},
            {"role": "user", "content": "first question"},
            {"role": "assistant", "content": "an answer"},
            {"role": "user", "content": [{"type": "text", "text": "second question"}]},
            {"role": "assistant", "tool_calls": [{"id": "1"}]},
        ])
        .to_string();
        let parsed = |index: i64| -> serde_json::Value {
            serde_json::from_str(find(&array, "role", &["user"], index).unwrap()).unwrap()
        };
        assert_eq!(parsed(-1)["content"][0]["text"], "second question");
        assert_eq!(parsed(-2)["content"], "first question");
        assert_eq!(find(&array, "role", &["user"], -3), None);
        assert_eq!(find(&array, "role", &["user"], i64::MIN), None);
        // A text that does not end as an array has no known last element.
        for broken in [
            r#"[{"role":"user","content":"cut of"#,
            r#"[{"role":"user","content":"stray closer"}}]"#,
        ] {
            assert_eq!(find(broken, "role", &["user"], -1), None, "{broken}");
        }
    }

    #[test]
    fn find_answers_nothing_for_a_text_without_a_match() {
        let texts = [
            json!({"messages": [{"role": "user", "content": "in an envelope"}]}).to_string(),
            json!([[{"role": "user", "content": "a batch"}]]).to_string(),
            json!([{"role": "assistant", "content": "no user"}]).to_string(),
            "plain text".to_string(),
            "[]".to_string(),
            String::new(),
        ];
        for text in &texts {
            for index in [0, -1] {
                assert_eq!(find(text, "role", &["user"], index), None, "{text}");
            }
        }
    }

    #[tokio::test]
    async fn find_picks_in_sql_and_keeps_the_string_layout() {
        let user = json!({"role": "User", "content": "what is the p99?"});
        let reply = json!({"role": "assistant", "content": "12 ms"});
        let human = json!({"role": "human", "content": "and the p50?"});
        let array = json!([{"role": "system", "content": "s".repeat(10_000)}, user, reply, human]);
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
            ctx.register_udf(JSON_ARRAY_FIND_UDF.clone());
            ctx.register_table(
                "t",
                Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
            )
            .unwrap();
            let out = ctx
                .sql(
                    "SELECT json_array_find(c, 'role', array['user', 'human']) AS first, \
                     json_array_find(c, 'role', array['human', 'user'], -1) AS last, \
                     COALESCE('[' || json_array_find(c, 'role', 'user') || ']', c) AS wrapped \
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
            assert_eq!(parsed(1), human);
            assert_eq!(parsed(2), json!([user]));
            // No match leaves NULL, which a caller's COALESCE turns back into the whole text.
            assert!(text(0).is_null(1) && text(1).is_null(1));
            assert_eq!(text(2).value(1), "not json");
            assert!(text(0).is_null(2) && text(1).is_null(2) && text(2).is_null(2));
        }
    }
}
