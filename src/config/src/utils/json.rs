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

use itertools::Itertools;
use serde::de::DeserializeOwned;
pub use serde_json::{
    Error, Map, Number, Value, from_slice, from_str, from_value, json, to_string, to_value, to_vec,
};

const OTLP_ANY_VALUE_FIELDS: [&str; 7] = [
    "stringValue",
    "boolValue",
    "intValue",
    "doubleValue",
    "arrayValue",
    "kvlistValue",
    "bytesValue",
];

/// Strict-decode errors from opentelemetry-proto 0.32 that a normalized retry can repair.
const OTLP_RECOVERABLE_ERRORS: [&str; 3] = [
    "invalid type: map, expected f64",
    "Invalid data for Value, no known keys found",
    "missing field `values`",
];

/// Bytes this value occupies in a JSON document, counted as `estimate_json_bytes` counts it.
pub trait JsonBytesExt {
    fn json_bytes(&self) -> usize;
}

impl JsonBytesExt for i64 {
    fn json_bytes(&self) -> usize {
        itoa::Buffer::new().format(*self).len()
    }
}

impl JsonBytesExt for u64 {
    fn json_bytes(&self) -> usize {
        itoa::Buffer::new().format(*self).len()
    }
}

impl JsonBytesExt for f64 {
    fn json_bytes(&self) -> usize {
        // serde_json has no non-finite float; it renders one as null
        if !self.is_finite() {
            return 4;
        }
        let mut buffer = ryu::Buffer::new();
        let rendered = buffer.format(*self);
        // serde_json writes a positive exponent with an explicit '+', ryu does not
        rendered.len() + usize::from(rendered.contains('e') && !rendered.contains("e-"))
    }
}

impl JsonBytesExt for bool {
    fn json_bytes(&self) -> usize {
        if *self { 4 } else { 5 }
    }
}

impl JsonBytesExt for str {
    fn json_bytes(&self) -> usize {
        json_string_bytes(self)
    }
}

pub fn get_float_value(val: &Value) -> f64 {
    match val {
        Value::String(v) => v.parse::<f64>().unwrap_or(0.0),
        // f64, i64, u64 both can be converted to f64
        Value::Number(v) => v.as_f64().unwrap_or(0.0),
        Value::Bool(v) if *v => 1.0,
        _ => 0.0,
    }
}

pub fn get_int_value(val: &Value) -> i64 {
    match val {
        Value::String(v) => v.parse::<i64>().unwrap_or(0),
        // i64, u64 both can be converted to i64, f64 needs to be converted to i64
        Value::Number(v) => match v.as_i64() {
            Some(v) => v,
            None => v.as_f64().unwrap_or(0.0) as i64,
        },
        Value::Bool(v) if *v => 1,
        _ => 0,
    }
}

pub fn get_uint_value(val: &Value) -> u64 {
    match val {
        Value::String(v) => v.parse::<u64>().unwrap_or(0),
        // i64 is negative, u64 is positive, f64 needs to be converted to u64
        Value::Number(v) => match v.as_u64() {
            Some(v) => v,
            None => v.as_f64().unwrap_or(0.0) as u64,
        },
        Value::Bool(v) if *v => 1,
        _ => 0,
    }
}

pub fn get_string_value(value: &Value) -> String {
    if value.is_string() {
        value.as_str().unwrap_or_default().to_string()
    } else if value.is_i64() {
        value.as_i64().unwrap_or_default().to_string()
    } else if value.is_u64() {
        value.as_u64().unwrap_or_default().to_string()
    } else if value.is_f64() {
        value.as_f64().unwrap_or_default().to_string()
    } else if value.is_boolean() {
        value.as_bool().unwrap_or_default().to_string()
    } else if value.is_null() {
        "".to_string()
    } else {
        value.to_string()
    }
}

pub fn pickup_string_value(val: Value) -> String {
    match val {
        Value::String(v) => v,
        Value::Number(v) => v.to_string(),
        Value::Bool(v) => v.to_string(),
        _ => val.to_string(),
    }
}

/// Columns `estimate_json_bytes` leaves out of the size it reports.
pub fn is_size_excluded_column(key: &str) -> bool {
    key == crate::ORIGINAL_DATA_COL_NAME || key == crate::ALL_VALUES_COL_NAME
}

/// Bytes `estimate_json_bytes` counts for one `"key":value,` entry of an object.
pub fn estimate_json_entry_bytes(key: &str, value_bytes: usize) -> usize {
    // "key":?, extra 4 bytes
    key.len() + value_bytes + 4
}

pub fn estimate_json_bytes(val: &Value) -> usize {
    let mut size = 0;
    match val {
        Value::Object(map) => {
            // {?} extra 2
            size += 2;
            for (k, v) in map {
                if is_size_excluded_column(k) {
                    continue;
                }
                size += estimate_json_entry_bytes(k, estimate_json_bytes(v));
            }
            // remove ',' for last item
            if !map.is_empty() {
                size -= 1;
            }
        }
        Value::Array(arr) => {
            // []=>2 [?]=>2 [?,?] extra 1+n
            size += std::cmp::max(arr.len(), 1) + 1;
            for v in arr {
                size += estimate_json_bytes(v);
            }
        }
        Value::String(s) => {
            size += json_string_bytes(s);
        }
        Value::Number(n) => {
            size += if let Some(i) = n.as_i64() {
                i.json_bytes()
            } else if let Some(u) = n.as_u64() {
                u.json_bytes()
            } else {
                n.as_f64().map_or(4, |f| f.json_bytes())
            };
        }
        Value::Bool(b) => {
            size += b.json_bytes();
        }
        Value::Null => {
            size += 4;
        }
    }
    size
}

/// NOTE: caller should check if the path == '.', because if so,
/// this will do an unnecessary to_owned call on the value, which
/// can be avoided.
pub fn get_value_from_path(value: &Value, path: &str) -> Option<Value> {
    if path == "." {
        return Some(value.to_owned());
    }
    let (first, rest) = match path.split_once('*') {
        Some((first, rest)) => (first, Some(rest)),
        None => (path, None),
    };

    let mut temp = value;
    for key in first.split('.') {
        if key.is_empty() {
            continue;
        }
        let map = temp.as_object()?;
        let val = map.get(key)?;
        temp = val;
    }
    match rest {
        None => Some(temp.to_owned()),
        Some(rest) => match temp.as_array() {
            None => None,
            Some(arr) => {
                let t = arr
                    .iter()
                    .flat_map(|f| {
                        get_value_from_path(f, rest).map(|v| match v {
                            Value::Array(arr) => arr,
                            _ => vec![v],
                        })
                    })
                    .flatten()
                    .collect_vec();
                Some(Value::Array(t))
            }
        },
    }
}

/// Respells every non-integer number canonically, the only float form serde can buffer as `f64`.
pub fn canonicalize_floats(value: &mut Value) {
    match value {
        Value::Number(n) => {
            if n.as_u64().is_none()
                && n.as_i64().is_none()
                && let Some(canonical) = n.as_f64().and_then(Number::from_f64)
            {
                *n = canonical;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(canonicalize_floats),
        Value::Object(map) => map.values_mut().for_each(canonicalize_floats),
        _ => {}
    }
}

/// Rewrites spec-valid empty OTLP `AnyValue` shapes that opentelemetry-proto 0.32 rejects.
pub fn normalize_otlp_empty_values(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(normalize_otlp_empty_values),
        Value::Object(map) => {
            for (key, field) in map.iter_mut() {
                match key.as_str() {
                    "attributes" | "filteredAttributes" | "metadata" => {
                        normalize_otlp_key_values(field)
                    }
                    "body" => {}
                    _ => normalize_otlp_empty_values(field),
                }
            }
            if map
                .get_mut("body")
                .is_some_and(|body| !normalize_otlp_any_value(body))
            {
                map.remove("body");
            }
        }
        _ => {}
    }
}

/// Decodes OTLP/JSON, retrying with normalized floats and empty values on a known 0.32 gap.
pub fn from_slice_lenient_otlp<T: DeserializeOwned>(body: &[u8]) -> Result<T, Error> {
    let err = match from_slice::<T>(body) {
        Ok(decoded) => return Ok(decoded),
        Err(err) => err,
    };
    // any other failure keeps the strict from_slice result, so e.g. duplicate fields stay rejected
    let message = err.to_string();
    if !OTLP_RECOVERABLE_ERRORS
        .iter()
        .any(|known| message.contains(known))
    {
        return Err(err);
    }
    let Ok(mut value) = from_slice::<Value>(body) else {
        return Err(err);
    };
    canonicalize_floats(&mut value);
    normalize_otlp_empty_values(&mut value);
    from_value(value).map_err(|_| err)
}

fn normalize_otlp_key_values(key_values: &mut Value) {
    let Value::Array(items) = key_values else {
        return;
    };
    for key_value in items.iter_mut() {
        if let Value::Object(key_value) = key_value
            && key_value
                .get_mut("value")
                .is_some_and(|value| !normalize_otlp_any_value(value))
        {
            key_value.remove("value");
        }
    }
}

/// Returns false when the `AnyValue` holds no value, so the caller must drop it.
fn normalize_otlp_any_value(any_value: &mut Value) -> bool {
    let Value::Object(map) = any_value else {
        return true;
    };
    if let Some(Value::Object(array)) = map.get_mut("arrayValue")
        && let Value::Array(items) = array
            .entry("values")
            .or_insert_with(|| Value::Array(vec![]))
    {
        // an empty slot stays and fails the decode, since dropping it would shift later indexes
        items.iter_mut().for_each(|item| {
            normalize_otlp_any_value(item);
        });
    }
    if let Some(Value::Object(kvlist)) = map.get_mut("kvlistValue") {
        normalize_otlp_key_values(
            kvlist
                .entry("values")
                .or_insert_with(|| Value::Array(vec![])),
        );
    }
    OTLP_ANY_VALUE_FIELDS
        .iter()
        .any(|field| map.contains_key(*field))
}

fn json_string_bytes(s: &str) -> usize {
    let mut extra = 0usize;
    let (chunks, remainder) = s.as_bytes().as_chunks::<64>();
    for chunk in chunks {
        let mut quotes_or_slashes = 0u8;
        for &b in chunk {
            quotes_or_slashes += u8::from(b == b'"' || b == b'\\');
        }
        extra += quotes_or_slashes as usize;
    }
    for &b in remainder {
        extra += usize::from(b == b'"' || b == b'\\');
    }
    // "?"=>2
    s.len() + 2 + extra
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_estimate_json_bytes_number_matches_display() {
        for v in [
            json!(0),
            json!(-1),
            json!(i64::MIN),
            json!(i64::MAX),
            json!(u64::MAX),
            json!(0.5),
            json!(-12.5),
            json!(1e16),
            json!(1e300),
            json!(1e-300),
        ] {
            assert_eq!(estimate_json_bytes(&v), v.to_string().len(), "{v}");
        }
    }

    #[test]
    fn test_json_bytes_agrees_with_estimate_json_bytes() {
        // the trait's whole contract is that it predicts what estimate_json_bytes would count
        for v in [0i64, -1, i64::MIN, i64::MAX, 1_700_000_000_000_000] {
            assert_eq!(v.json_bytes(), estimate_json_bytes(&json!(v)), "i64 {v}");
        }
        for v in [0u64, 1, u64::MAX, 14_023_729_877_748_445_519] {
            assert_eq!(v.json_bytes(), estimate_json_bytes(&json!(v)), "u64 {v}");
        }
        for v in [
            0.5f64,
            -12.5,
            1.0,
            1e15,
            1e16,
            1e300,
            -1e300,
            1e-300,
            f64::MAX,
            f64::MIN,
        ] {
            assert_eq!(v.json_bytes(), estimate_json_bytes(&json!(v)), "f64 {v}");
        }
        for v in [f64::INFINITY, f64::NEG_INFINITY, f64::NAN] {
            assert_eq!(
                v.json_bytes(),
                estimate_json_bytes(&json!(v)),
                "non-finite {v}"
            );
        }
        for s in [
            "",
            "plain",
            "with \"quote\"",
            "back\\slash",
            "\u{4e2d}\u{6587}",
        ] {
            assert_eq!(s.json_bytes(), estimate_json_bytes(&json!(s)), "str {s:?}");
        }
    }
    #[test]
    fn test_get_path_simple() {
        // simple extraction with .
        let json = r#""abcde""#;
        let val: Value = from_str(json).unwrap();
        assert_eq!(
            get_value_from_path(&val, "."),
            Some(Value::String("abcde".to_string()))
        );

        // non existing path and leading .
        let json = r#""abcde""#;
        let val: Value = from_str(json).unwrap();
        assert_eq!(get_value_from_path(&val, ".a.b"), None);
        // existing path and leading .
        let json = r#"{"a":{"b":5}}"#;
        let val: Value = from_str(json).unwrap();
        assert_eq!(
            get_value_from_path(&val, ".a.b"),
            Some(Value::Number(Number::from_u128(5).unwrap()))
        );

        // simple array
        let json = r#"["a","b","c"]"#;
        let val: Value = from_str(json).unwrap();
        assert_eq!(
            get_value_from_path(&val, "*."),
            Some(Value::Array(
                ["a", "b", "c"]
                    .into_iter()
                    .map(|v| Value::String(v.to_string()))
                    .collect_vec()
            ))
        );

        let json = r#"["a","b","c"]"#;
        let val: Value = from_str(json).unwrap();
        assert_eq!(
            get_value_from_path(&val, "."),
            Some(Value::Array(
                ["a", "b", "c"]
                    .into_iter()
                    .map(|v| Value::String(v.to_string()))
                    .collect_vec()
            ))
        );

        // complex array
        let json = r#"[{"a":true},{"a":false},{"a":true}]"#;
        let val: Value = from_str(json).unwrap();
        assert_eq!(
            get_value_from_path(&val, ".*.a"),
            Some(Value::Array(
                [true, false, true]
                    .into_iter()
                    .map(Value::Bool)
                    .collect_vec()
            ))
        );

        // array with non existing key elements
        let json = r#"[{"a":true},{"c":false},{"b":true}]"#;
        let val: Value = from_str(json).unwrap();
        assert_eq!(
            get_value_from_path(&val, ".*.a"),
            Some(Value::Array(
                [true,].into_iter().map(Value::Bool).collect_vec()
            ))
        );

        // complex nested array
        let json = r#"[{"a":[{"b":true}]},{"a":[{"b":false}]},{"a":[{"b":true}]}]"#;
        let val: Value = from_str(json).unwrap();
        assert_eq!(
            get_value_from_path(&val, "*.a.*.b"),
            Some(Value::Array(
                [true, false, true]
                    .into_iter()
                    .map(Value::Bool)
                    .collect_vec()
            ))
        );
    }

    // Additional comprehensive tests for better coverage
    #[test]
    fn test_value_conversion_functions() {
        // Test get_float_value
        assert_eq!(
            get_float_value(&Value::String("123.45".to_string())),
            123.45
        );
        assert_eq!(get_float_value(&Value::String("invalid".to_string())), 0.0);
        assert_eq!(get_float_value(&Value::Number(Number::from(42))), 42.0);
        assert_eq!(
            get_float_value(&Value::Number(Number::from_f64(3.25).unwrap())),
            3.25
        );
        assert_eq!(get_float_value(&Value::Bool(true)), 1.0);
        assert_eq!(get_float_value(&Value::Bool(false)), 0.0);
        assert_eq!(get_float_value(&Value::Null), 0.0);
        assert_eq!(get_float_value(&Value::Array(vec![])), 0.0);

        // Test get_int_value
        assert_eq!(get_int_value(&Value::String("123".to_string())), 123);
        assert_eq!(get_int_value(&Value::String("invalid".to_string())), 0);
        assert_eq!(get_int_value(&Value::Number(Number::from(42))), 42);
        assert_eq!(
            get_int_value(&Value::Number(Number::from_f64(3.25).unwrap())),
            3
        );
        assert_eq!(get_int_value(&Value::Bool(true)), 1);
        assert_eq!(get_int_value(&Value::Bool(false)), 0);
        assert_eq!(get_int_value(&Value::Null), 0);
        assert_eq!(get_int_value(&Value::Array(vec![])), 0);

        // Test get_uint_value
        assert_eq!(get_uint_value(&Value::String("123".to_string())), 123);
        assert_eq!(get_uint_value(&Value::String("invalid".to_string())), 0);
        assert_eq!(get_uint_value(&Value::Number(Number::from(42u64))), 42);
        assert_eq!(
            get_uint_value(&Value::Number(Number::from_f64(3.25).unwrap())),
            3
        );
        assert_eq!(get_uint_value(&Value::Bool(true)), 1);
        assert_eq!(get_uint_value(&Value::Bool(false)), 0);
        assert_eq!(get_uint_value(&Value::Null), 0);
        assert_eq!(get_uint_value(&Value::Array(vec![])), 0);

        // Test get_string_value
        assert_eq!(
            get_string_value(&Value::String("hello".to_string())),
            "hello"
        );
        assert_eq!(get_string_value(&Value::Number(Number::from(42))), "42");
        assert_eq!(
            get_string_value(&Value::Number(Number::from_f64(3.25).unwrap())),
            "3.25"
        );
        assert_eq!(get_string_value(&Value::Bool(true)), "true");
        assert_eq!(get_string_value(&Value::Bool(false)), "false");
        assert_eq!(get_string_value(&Value::Null), "");
        assert_eq!(
            get_string_value(&Value::Array(vec![Value::String("test".to_string())])),
            "[\"test\"]"
        );
    }

    #[test]
    fn test_pickup_string_value() {
        assert_eq!(
            pickup_string_value(Value::String("hello".to_string())),
            "hello"
        );
        assert_eq!(pickup_string_value(Value::Number(Number::from(42))), "42");
        assert_eq!(pickup_string_value(Value::Bool(true)), "true");
        assert_eq!(pickup_string_value(Value::Bool(false)), "false");
        assert_eq!(pickup_string_value(Value::Null), "null");
        assert_eq!(
            pickup_string_value(Value::Array(vec![Value::String("test".to_string())])),
            "[\"test\"]"
        );
    }

    #[test]
    fn test_estimate_json_bytes() {
        let test_values = vec![
            json!({"simple": "test"}),
            json!({"complex": {"nested": {"deep": "value"}}}),
            json!({"array": [1, 2, 3, 4, 5]}),
            json!({"large_string": "a".repeat(1000)}),
        ];

        for value in test_values {
            let estimated_size = estimate_json_bytes(&value);
            assert!(estimated_size > 0);

            // Rough validation: estimated size should be reasonable
            let json_string = to_string(&value).unwrap();
            let actual_size = json_string.len();

            // Estimated size should be in the same ballpark as actual size
            assert!(estimated_size > actual_size / 2);
            assert!(estimated_size < actual_size * 3);
        }
    }

    #[test]
    fn test_estimate_json_bytes_comprehensive() {
        // Test empty objects and arrays
        let empty_obj = json!({});
        assert_eq!(estimate_json_bytes(&empty_obj), 2); // {}

        let empty_arr = json!([]);
        assert_eq!(estimate_json_bytes(&empty_arr), 2); // []

        // Test simple values
        let null_val = json!(null);
        assert_eq!(estimate_json_bytes(&null_val), 4); // null

        let bool_val = json!(true);
        assert_eq!(estimate_json_bytes(&bool_val), 4); // true

        let num_val = json!(123);
        assert_eq!(estimate_json_bytes(&num_val), 3); // 123

        let str_val = json!("hello");
        assert_eq!(estimate_json_bytes(&str_val), 7); // "hello"

        // Test nested structures
        let nested = json!({
            "a": {
                "b": [1, 2, 3],
                "c": "test"
            },
            "d": null
        });
        let expected_size = estimate_json_bytes(&nested);
        assert!(expected_size > 0);
    }

    #[test]
    fn test_get_value_from_path_edge_cases() {
        // Test with empty path - the function returns the entire value
        let json1 = json!({"a": "b"});
        assert_eq!(get_value_from_path(&json1, ""), Some(json!({"a": "b"})));

        // Test with path containing only dots - the function returns the entire value
        let json2 = json!({"a": "b"});
        assert_eq!(get_value_from_path(&json2, "..."), Some(json!({"a": "b"})));

        // Test with wildcard on non-array - this should return None since "a" is not an array
        let json5 = json!({"a": "b"});
        assert_eq!(get_value_from_path(&json5, "*.a"), None);

        // Test with wildcard on array
        let json6 = json!([{"a": "b"}, {"a": "c"}]);
        let result = get_value_from_path(&json6, "*.a");
        assert!(result.is_some());
        if let Some(Value::Array(arr)) = result {
            assert_eq!(arr.len(), 2);
        }
    }

    #[test]
    fn test_get_value_from_path_deep_nesting() {
        let json = json!({
            "level1": {
                "level2": {
                    "level3": {
                        "level4": {
                            "level5": "deep_value"
                        }
                    }
                }
            }
        });

        let result = get_value_from_path(&json, "level1.level2.level3.level4.level5");
        assert_eq!(result, Some(json!("deep_value")));

        // Test non-existent deep path
        let result = get_value_from_path(&json, "level1.level2.level3.level4.level5.level6");
        assert_eq!(result, None);
    }

    #[test]
    fn test_get_value_from_path_array_operations() {
        let json = json!([
            {"id": 1, "name": "Alice"},
            {"id": 2, "name": "Bob"},
            {"id": 3, "name": "Charlie"}
        ]);

        // Test wildcard on array
        let names = get_value_from_path(&json, "*.name");
        assert!(names.is_some());
        if let Some(Value::Array(arr)) = names {
            assert_eq!(arr.len(), 3);
            assert_eq!(arr[0], json!("Alice"));
            assert_eq!(arr[1], json!("Bob"));
            assert_eq!(arr[2], json!("Charlie"));
        }

        // Test specific array index - this won't work with the current implementation
        // let first_item = get_value_from_path(&json, "0");
        // assert_eq!(first_item, Some(json!({"id": 1, "name": "Alice"})));

        // Test nested array access
        let json = json!([
            {"items": [{"value": "a"}, {"value": "b"}]},
            {"items": [{"value": "c"}]}
        ]);

        let values = get_value_from_path(&json, "*.items.*.value");
        assert!(values.is_some());
        if let Some(Value::Array(arr)) = values {
            assert_eq!(arr.len(), 3);
            assert_eq!(arr[0], json!("a"));
            assert_eq!(arr[1], json!("b"));
            assert_eq!(arr[2], json!("c"));
        }
    }

    #[test]
    fn test_get_value_from_path_special_characters() {
        let json = json!({
            "key.with.dots": "value1",
            "key-with-dashes": "value2",
            "key_with_underscores": "value3",
            "key with spaces": "value4"
        });

        // Test keys with dots - the function splits on dots, so this won't work
        // let result = get_value_from_path(&json, "key.with.dots");
        // assert_eq!(result, Some(json!("value1")));

        // Test keys with other special characters
        let result = get_value_from_path(&json, "key-with-dashes");
        assert_eq!(result, Some(json!("value2")));

        let result = get_value_from_path(&json, "key_with_underscores");
        assert_eq!(result, Some(json!("value3")));

        let result = get_value_from_path(&json, "key with spaces");
        assert_eq!(result, Some(json!("value4")));
    }

    #[test]
    fn test_estimate_json_bytes_with_escaped_characters() {
        // Test strings with quotes and backslashes
        let json = json!({
            "quoted": "He said \"Hello World!\"",
            "backslashed": "C:\\Users\\Name\\file.txt",
            "mixed": "Line 1\nLine 2\tTabbed"
        });

        let estimated_size = estimate_json_bytes(&json);
        let actual_size = to_string(&json).unwrap().len();

        // The estimate should be close to the actual size
        assert!(estimated_size > 0);
        assert!(estimated_size <= actual_size);
    }

    #[test]
    fn test_estimate_json_bytes_bool_false() {
        // Bool(false) is 5 bytes, Bool(true) is 4 bytes
        let true_val = json!(true);
        let false_val = json!(false);
        assert_eq!(estimate_json_bytes(&true_val), 4);
        assert_eq!(estimate_json_bytes(&false_val), 5);
    }

    #[test]
    fn test_estimate_json_bytes_skips_special_cols() {
        use crate::{ALL_VALUES_COL_NAME, ORIGINAL_DATA_COL_NAME};
        // Object fields named _original and _all_values should be skipped
        let with_special = json!({
            ORIGINAL_DATA_COL_NAME: "ignored_value",
            ALL_VALUES_COL_NAME: "also_ignored",
            "normal": "kept"
        });
        let without_special = json!({"normal": "kept"});
        assert_eq!(
            estimate_json_bytes(&with_special),
            estimate_json_bytes(&without_special)
        );
    }

    #[test]
    fn test_canonicalize_floats_rewrites_only_non_integers() {
        let mut value: Value = from_str(
            r#"{"f":1.50,"e":1e0,"big":18446744073709551616,"i":-7,"u":18446744073709551615,"n":[2.5e-3,{"x":-0.0}],"s":"1.50","huge":1e400}"#,
        )
        .unwrap();
        canonicalize_floats(&mut value);
        // the spelling is what matters: serde reads a buffered float back only in canonical form
        assert_eq!(value["f"].to_string(), "1.5");
        assert_eq!(value["e"].to_string(), "1.0");
        assert_eq!(value["n"][0].to_string(), "0.0025");
        assert_eq!(value["big"].as_f64(), Some(18446744073709551616.0));
        assert!(
            value["n"][1]["x"]
                .as_f64()
                .is_some_and(|x| x == 0.0 && x.is_sign_negative())
        );
        assert_eq!(value["i"].to_string(), "-7");
        assert_eq!(value["u"].to_string(), "18446744073709551615");
        assert_eq!(value["s"], "1.50");
        // a non-finite number has no canonical float form, so it is left for serde to reject
        assert!(value["huge"].as_f64().is_none());
        let once = value.clone();
        canonicalize_floats(&mut value);
        assert_eq!(value, once);
    }

    #[test]
    fn test_normalize_otlp_empty_values() {
        let mut value: Value = from_str(
            r#"{"resource":{"attributes":[{"key":"a","value":{}},{"key":"b","value":{"futureValue":1}},{"key":"c","value":{"stringValue":"x"}},{"key":"d"}]},"logRecords":[{"body":{"arrayValue":{"values":[{},{"intValue":"1"},{"kvlistValue":{}}]}},"attributes":[{"key":"e","value":{"kvlistValue":{"values":[{"key":"f","value":{}}]}}}]},{"body":{}}],"metadata":[{"key":"g","value":{}}],"name":"body","value":{}}"#,
        )
        .unwrap();
        normalize_otlp_empty_values(&mut value);
        let expected: Value = from_str(
            r#"{"resource":{"attributes":[{"key":"a"},{"key":"b"},{"key":"c","value":{"stringValue":"x"}},{"key":"d"}]},"logRecords":[{"body":{"arrayValue":{"values":[{},{"intValue":"1"},{"kvlistValue":{"values":[]}}]}},"attributes":[{"key":"e","value":{"kvlistValue":{"values":[{"key":"f"}]}}}]},{}],"metadata":[{"key":"g"}],"name":"body","value":{}}"#,
        )
        .unwrap();
        assert_eq!(value, expected);
        let once = value.clone();
        normalize_otlp_empty_values(&mut value);
        assert_eq!(value, once);
    }

    #[test]
    fn test_from_slice_lenient_otlp_keeps_other_errors() {
        for body in [&b"[1,2"[..], br#"{"a":"x"}"#, br#"{"a":1} trailing"#] {
            let strict = from_slice::<std::collections::BTreeMap<String, u64>>(body).map(|_| ());
            let lenient = from_slice_lenient_otlp::<std::collections::BTreeMap<String, u64>>(body)
                .map(|_| ());
            assert!(strict.is_err());
            assert_eq!(
                strict.map_err(|e| e.to_string()),
                lenient.map_err(|e| e.to_string())
            );
        }
    }

    #[test]
    fn test_json_string_bytes_matches_reference_across_escapes_and_lengths() {
        let reference = |s: &str| {
            let (quotes, slashes) = s.bytes().fold((0usize, 0usize), |(q, sl), b| {
                (q + usize::from(b == b'"'), sl + usize::from(b == b'\\'))
            });
            s.len() + 2 + quotes + slashes
        };
        let mut all_controls = String::new();
        for b in 0u8..0x20 {
            all_controls.push(b as char);
        }
        let samples = [
            "".to_string(),
            "plain ascii".to_string(),
            "\"quotes\" and \\backslashes\\".to_string(),
            "line1\nline2\tcol\r\n\x08\x0c".to_string(),
            all_controls.clone(),
            format!("{}{all_controls}{}", "a".repeat(64), "b".repeat(64)),
            "\"\\".repeat(70),
            "\u{007f}del-is-unescaped".to_string(),
            "\u{4e2d}\u{6587}\u{1f600}🚀".repeat(20),
            format!("{}é\"\\\x00\n{}", "x".repeat(63), "y".repeat(65)),
        ];
        for s in &samples {
            assert_eq!(json_string_bytes(s), reference(s), "mismatch for {s:?}");
        }
        for len in 0..=200 {
            let plain = "a".repeat(len);
            assert_eq!(json_string_bytes(&plain), reference(&plain), "plain {len}");
            let mut mixed = String::with_capacity(len);
            for i in 0..len {
                let ch = match i % 7 {
                    0 => '"',
                    1 => '\\',
                    2 => '\n',
                    3 => '\x00',
                    _ => 'z',
                };
                mixed.push(ch);
            }
            assert_eq!(json_string_bytes(&mixed), reference(&mixed), "mixed {len}");
        }
    }
}
