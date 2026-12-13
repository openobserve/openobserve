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

use std::borrow::Cow;

use serde_json::value::{Map, Value};

const KEY_SEPARATOR: &str = "_";
pub const TOKEN_NUMBER: &str = "$serde_json::private::Number";

#[inline]
pub fn flatten(to_flatten: Value) -> Result<Value, anyhow::Error> {
    flatten_with_level(to_flatten, 0)
}

/// Flattens the provided JSON object (`current`).
///
/// It will return an error if flattening the object would make two keys to be
/// the same, overwriting a value. It will also return an error if the JSON
/// value passed it's not an object.
///
/// # Errors
/// Will return `Err` if `to_flatten` it's not an object, or if flattening the
/// object would result in two or more keys colliding.
pub fn flatten_with_level(to_flatten: Value, max_level: u32) -> Result<Value, anyhow::Error> {
    // quick check to see if we have an object`
    let to_flatten = match to_flatten {
        Value::Object(v) => {
            if v.is_empty() || !v.iter().any(|(_k, v)| v.is_object() || v.is_array()) {
                if v.iter().all(|(k, _v)| check_key(k)) {
                    return Ok(Value::Object(v));
                }
                let mut formatted_map = Map::<String, Value>::with_capacity(v.len());
                for (mut k, v) in v.into_iter() {
                    format_key(&mut k);
                    formatted_map.insert(k, v);
                }
                return Ok(Value::Object(formatted_map));
            }
            Value::Object(v)
        }
        _ => {
            return Err(anyhow::anyhow!("flatten value must be an object"));
        }
    };

    let mut flat = Map::<String, Value>::with_capacity(to_flatten.as_object().map_or(0, Map::len));
    flatten_value(to_flatten, "".to_owned(), max_level, 0, &mut flat).map(|_x| Value::Object(flat))
}

/// Calls `visit` on each value `flatten` keeps, objects included, with the key `flatten` gives it.
/// `visit` returns whether to enter an object; a value it sets to null is removed.
pub fn visit_flat_keys_mut<F>(map: &mut Map<String, Value>, visit: &mut F)
where
    F: FnMut(&str, &mut Value) -> bool,
{
    visit_flat_keys_at(map, "", 0, visit);
}

/// Flattens the passed JSON value (`current`), whose path is `parent_key` and
/// its 0-based depth is `depth`.  The result is stored in the JSON object
/// `flattened`.
fn flatten_value(
    current: Value,
    parent_key: String,
    max_level: u32,
    depth: u32,
    flattened: &mut Map<String, Value>,
) -> Result<(), anyhow::Error> {
    match current {
        Value::Object(map) => {
            flatten_object(map, &parent_key, max_level, depth, flattened)?;
        }
        Value::Array(arr) => {
            flatten_array(arr, &parent_key, max_level, depth, flattened)?;
        }
        Value::Null => {
            // we don't need to store null values
        }
        _ => {
            flattened.insert(parent_key, current);
        }
    }
    Ok(())
}

/// Flattens the passed object (`current`), whose path is `parent_key` and its
/// 0-based depth is `depth`.  The result is stored in the JSON object
/// `flattened`.
fn flatten_object(
    current: Map<String, Value>,
    parent_key: &str,
    max_level: u32,
    depth: u32,
    flattened: &mut Map<String, Value>,
) -> Result<(), anyhow::Error> {
    if current.is_empty() {
        return Ok(());
    }
    if max_level > 0 && depth >= max_level {
        let v = Value::String(Value::Object(current).to_string());
        flatten_value(v, parent_key.to_string(), max_level, depth, flattened)?;
        return Ok(());
    }
    for (mut k, mut v) in current.into_iter() {
        let parent_key = if k == TOKEN_NUMBER {
            v = if let Some(Some(n)) = v
                .as_str()
                .and_then(|v| v.parse::<f64>().ok().map(super::json::Number::from_f64))
            {
                Value::Number(n)
            } else {
                Value::Null
            };
            parent_key.to_string()
        } else {
            format_key(&mut k);
            if depth > 0 {
                [parent_key, KEY_SEPARATOR, k.as_str()].concat()
            } else {
                k
            }
        };
        flatten_value(v, parent_key, max_level, depth + 1, flattened)?;
    }
    Ok(())
}

/// Flattens the passed array (`current`), whose path is `parent_key` and its
/// 0-based depth is `depth`.  The result is stored in the JSON object
/// `flattened`.
fn flatten_array(
    current: Vec<Value>,
    parent_key: &str,
    max_level: u32,
    depth: u32,
    flattened: &mut Map<String, Value>,
) -> Result<(), anyhow::Error> {
    if current.is_empty() {
        return Ok(());
    }
    // for (i, obj) in current.iter().enumerate() {
    //     let parent_key = format!("{}{}{}", parent_key, KEY_SEPARATOR, i);
    //     flatten_value(obj, parent_key, depth + 1, flattened)?;
    // }
    let v = Value::String(Value::Array(current).to_string());
    flatten_value(v, parent_key.to_string(), max_level, depth, flattened)?;
    Ok(())
}

fn visit_flat_keys_at<F>(map: &mut Map<String, Value>, parent_key: &str, depth: u32, visit: &mut F)
where
    F: FnMut(&str, &mut Value) -> bool,
{
    map.retain(|key, value| {
        let stored = match value {
            Value::Null => false,
            Value::Object(child) => !child.is_empty(),
            Value::Array(items) => !items.is_empty(),
            _ => true,
        };
        if key == TOKEN_NUMBER || !stored {
            return true;
        }
        let mut flat_key = String::with_capacity(parent_key.len() + key.len() + 1);
        if depth > 0 {
            flat_key.push_str(parent_key);
            flat_key.push_str(KEY_SEPARATOR);
        }
        push_formatted_key(&mut flat_key, key);
        let enter = visit(&flat_key, value);
        if value.is_null() {
            return false;
        }
        if enter && let Value::Object(child) = value {
            visit_flat_keys_at(child, &flat_key, depth + 1, &mut *visit);
        }
        true
    });
}

/// We need every character in the key to be lowercase alphanumeric or
/// underscore
pub fn format_key(key: &mut String) {
    if check_key(key) {
        return;
    }

    let bytes = unsafe { key.as_bytes_mut() };
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i].is_ascii() {
            bytes[i] = format_key_byte(bytes[i]);
        } else {
            *key = key.chars().map(format_key_char).collect();
            return;
        }
        i += 1;
    }
}

/// Appends `key` to `out` as `format_key` would rewrite it, without an intermediate `String`.
pub fn push_formatted_key(out: &mut String, key: &str) {
    if check_key(key) {
        out.push_str(key);
    } else {
        out.extend(key.chars().map(format_key_char));
    }
}

/// True when `format_key` would rewrite `key` to exactly `flat`, without allocating.
pub fn formats_to(key: &str, flat: &str) -> bool {
    let (k, f) = (key.as_bytes(), flat.as_bytes());
    let (mut i, mut j) = (k.len(), f.len());
    // From the end, where keys sharing a prefix (`service_`) differ; ASCII maps byte for byte.
    while i > 0 && j > 0 && k[i - 1].is_ascii() {
        if format_key_byte(k[i - 1]) != f[j - 1] {
            return false;
        }
        i -= 1;
        j -= 1;
    }
    if i > 0 && !k[i - 1].is_ascii() {
        return key[..i].chars().map(format_key_char).eq(flat[..j].chars());
    }
    i == 0 && j == 0
}

pub fn format_label_name(label_name: &str) -> String {
    format_label_name_owned(label_name.to_string())
}

/// `format_label_name` for an owned name, so a name needing no rewrite costs no allocation.
pub fn format_label_name_owned(mut label_name: String) -> String {
    format_key(&mut label_name);
    label_name
}

/// `format_label_name` that borrows a name needing no rewrite instead of copying it.
pub fn format_label_name_cow(label_name: &str) -> Cow<'_, str> {
    if check_key(label_name) {
        Cow::Borrowed(label_name)
    } else {
        Cow::Owned(format_label_name(label_name))
    }
}

/// The byte `format_key` writes for an ASCII byte.
pub fn format_key_byte(b: u8) -> u8 {
    if b.is_ascii_lowercase() || b.is_ascii_digit() {
        b
    } else if b.is_ascii_uppercase() {
        b.to_ascii_lowercase()
    } else {
        b'_'
    }
}

fn format_key_char(c: char) -> char {
    if c.is_lowercase() || c.is_numeric() {
        c
    } else if c.is_uppercase() {
        c.to_lowercase().next().unwrap()
    } else {
        '_'
    }
}

fn check_key(key: &str) -> bool {
    if key
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
    {
        return true;
    }
    !key.is_ascii()
        && key
            .chars()
            .all(|c| c.is_lowercase() || c.is_numeric() || c == '_')
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn test_push_formatted_key_matches_format_key() {
        for key in [
            "plain_key",
            "Mixed.Case-Key",
            "kubectl.kubernetes.io/restartedAt",
            "NAÏVE",
            "a b",
            "",
        ] {
            let mut expected = key.to_string();
            format_key(&mut expected);
            let mut out = "prefix_".to_string();
            push_formatted_key(&mut out, key);
            assert_eq!(out, format!("prefix_{expected}"), "{key}");
        }
    }

    #[test]
    fn test_formats_to_agrees_with_format_key() {
        for key in [
            "plain_key",
            "Mixed.Case-Key",
            "service_k8s.cluster.name",
            "kubectl.kubernetes.io/restartedAt",
            "NAÏVE",
            "İstanbul.x",
            "a b",
            "",
        ] {
            let mut flat = key.to_string();
            format_key(&mut flat);
            assert!(formats_to(key, &flat), "{key}");
            assert!(!formats_to(key, &format!("{flat}_")), "{key}");
        }
        assert!(!formats_to("service_k8s.cluster", "service_k8s_clustex"));
    }

    #[test]
    fn test_check_key_lowercase() {
        assert!(check_key("hello"));
    }

    #[test]
    fn test_check_key_numeric() {
        assert!(check_key("123"));
    }

    #[test]
    fn test_check_key_underscore() {
        assert!(check_key("my_key"));
    }

    #[test]
    fn test_check_key_mixed_case() {
        assert!(!check_key("Hello_World"));
    }

    #[test]
    fn object_with_plain_values() {
        let obj = json!({"int": 1, "float": 2.0, "str": "a", "bool": true, "null": null});
        assert_eq!(obj, flatten(obj.clone()).unwrap());
    }

    #[test]
    fn object_with_plain_values_with_format_key() {
        let obj = json!({"int": 1, "float": 2.0, "str": "a", "bool": true, "null": null});
        let obj2 = json!({"int": 1, "Float": 2.0, "str": "a", "bool": true, "null": null});
        assert_eq!(obj, flatten(obj2).unwrap());
    }

    /// Ensures that when using `ArrayFormatting::Plain` both arrays and objects
    /// are formatted properly.
    #[test]
    fn array_formatting_plain() {
        let obj = json!({"s": {"a": [1, 2.0, "b", null, true]}});
        assert_eq!(
            flatten(obj).unwrap(),
            json!({
                format!("s{KEY_SEPARATOR}a"): "[1,2.0,\"b\",null,true]",
            })
        );
    }

    #[test]
    fn nested_single_key_value() {
        let obj = json!({"key": "value", "nested_key": {"key": "value"}});
        assert_eq!(
            flatten(obj).unwrap(),
            json!({"key": "value", "nested_key_key": "value"}),
        );
    }

    #[test]
    fn nested_multiple_key_value() {
        let obj = json!({"key": "value", "nested_key": {"key1": "value1", "key2": "value2"}});
        assert_eq!(
            flatten(obj).unwrap(),
            json!({"key": "value", "nested_key_key1": "value1", "nested_key_key2": "value2"}),
        );
    }

    #[test]
    fn complex_nested_struct() {
        let obj = json!({
            "simple_key": "simple_value",
            "key": [
                "value1",
                {"key": "value2"},
                {"nested_array": [
                    "nested1",
                    "nested2",
                    ["nested3", "nested4"]
                ]}
            ]
        });
        assert_eq!(
            flatten(obj).unwrap(),
            json!({"simple_key": "simple_value", "key": "[\"value1\",{\"key\":\"value2\"},{\"nested_array\":[\"nested1\",\"nested2\",[\"nested3\",\"nested4\"]]}]"}),
        );
    }

    // #[test]
    // fn overlapping_after_flattening_array() {
    //     let obj = json!({"key": ["value1", "value2"], "key_0": "Oopsy"});
    //     let res = flatten(&obj);
    //     assert!(res.is_err());
    //     match res {
    //         Err(err) => assert!(err.to_string().contains("key_0")),
    //         Ok(_) => panic!("This should have failed"),
    //     }
    // }

    /// Ensure that empty arrays are not present in the result
    #[test]
    fn empty_array() {
        let obj = json!({"key": []});
        assert_eq!(flatten(obj).unwrap(), json!({}));
    }

    /// Ensure that empty objects are not present in the result
    #[test]
    fn empty_object() {
        let obj = json!({"key": {}});
        assert_eq!(flatten(obj).unwrap(), json!({}));
    }

    #[test]
    fn empty_top_object() {
        let obj = json!({});
        assert_eq!(flatten(obj).unwrap(), json!({}));
    }

    /// Ensure that if all the end values of the JSON object are either `[]` or
    /// `{}` the flattened resulting object it's empty.
    #[test]
    fn empty_complex_object() {
        let obj = json!({"key": {"key2": {}, "key3": [[], {}, {"k": {}, "q": []}]}});
        assert_eq!(
            flatten(obj).unwrap(),
            json!({"key_key3": "[[],{},{\"k\":{},\"q\":[]}]"})
        );
    }

    #[test]
    fn nested_object_with_empty_array_and_string() {
        let obj = json!({"key": {"key2": [], "key3": "a"}});
        assert_eq!(flatten(obj).unwrap(), json!({"key_key3": "a"}));
    }

    #[test]
    fn nested_object_with_empty_object_and_string() {
        let obj = json!({"key": {"key2": {}, "key3": "a"}});
        assert_eq!(flatten(obj).unwrap(), json!({"key_key3": "a"}));
    }

    #[test]
    fn empty_string_as_key() {
        let obj = json!({"key": {"": "a"}});
        assert_eq!(flatten(obj).unwrap(), json!({"key_": "a"}));
    }

    #[test]
    fn empty_string_as_key_multiple_times() {
        let obj = json!({"key": {"": {"": {"": "a"}}}});
        assert_eq!(flatten(obj).unwrap(), json!({"key___": "a"}));
    }

    /// Flattening only makes sense for objects. Passing something else must
    /// return an informative error.
    #[test]
    fn first_level_must_be_an_object() {
        let integer = json!(3);
        let string = json!("");
        let boolean = json!(false);
        let null = json!(null);
        let array = json!([1, 2, 3]);

        for j in [integer, string, boolean, null, array].into_iter() {
            let res = flatten(j);
            match res {
                Err(_) => {} // Good
                Ok(_) => panic!("This should have failed"),
            }
        }
    }

    #[test]
    fn complex_array() {
        let obj = json!({"a": [1, [2, [3, 4], 5], 6]});
        assert_eq!(flatten(obj).unwrap(), json!({"a": "[1,[2,[3,4],5],6]"}));
    }

    #[test]
    fn complex_key_format() {
        let data = [
            (
                json!({"key": "value", "nested_key": {"key": "value", "foo": "bar"}}),
                json!({"key": "value", "nested_key_key": "value", "nested_key_foo": "bar"}),
            ),
            (
                json!({"key+bar": "value", "@nested_key": {"#key": "value", "&Foo": "Bar"}}),
                json!({"key_bar": "value", "_nested_key__key": "value", "_nested_key__foo": "Bar"}),
            ),
            (
                json!({"a": {"A.1": [1, [3, 4], 5], "A_2": 6}}),
                json!({"a_a_1": "[1,[3,4],5]", "a_a_2": 6}),
            ),
        ];
        for (input, expected) in data.into_iter() {
            assert_eq!(flatten(input).unwrap(), expected);
        }
    }

    #[test]
    fn test_flatten_json_complex() {
        let input = json!({
            "firstName": "John",
            "lastName": "Doe",
            "age": 25,
            "address": {
                "streetAddress": "123 Main St",
                "city": "Anytown",
                "state": "CA",
                "postalCode": "12345"
            },
            "phoneNumbers": [
                {
                    "type": "home",
                    "number": "555-555-1234"
                },
                {
                    "type": "work",
                    "number": "555-555-5678"
                }
            ]
        });

        let output = flatten(input).unwrap();

        // Check all fields except phonenumbers
        assert_eq!(output["firstname"], "John");
        assert_eq!(output["lastname"], "Doe");
        assert_eq!(output["age"], 25);
        assert_eq!(output["address_streetaddress"], "123 Main St");
        assert_eq!(output["address_city"], "Anytown");
        assert_eq!(output["address_state"], "CA");
        assert_eq!(output["address_postalcode"], "12345");

        // Parse and compare phonenumbers JSON to handle key ordering
        let phonenumbers_str = output["phonenumbers"].as_str().unwrap();
        let phonenumbers: serde_json::Value = serde_json::from_str(phonenumbers_str).unwrap();
        let expected_phonenumbers = json!([
            {"type": "home", "number": "555-555-1234"},
            {"type": "work", "number": "555-555-5678"}
        ]);
        assert_eq!(phonenumbers, expected_phonenumbers);
    }

    fn compare_flattened_json(actual: &serde_json::Value, expected: &serde_json::Value) {
        // Helper to compare JSON values, parsing embedded JSON strings
        let actual_obj = actual.as_object().unwrap();
        let expected_obj = expected.as_object().unwrap();

        assert_eq!(
            actual_obj.len(),
            expected_obj.len(),
            "Different number of fields"
        );

        for (key, expected_val) in expected_obj {
            let actual_val = actual_obj
                .get(key)
                .unwrap_or_else(|| panic!("Missing key: {}", key));

            if let (Some(actual_str), Some(expected_str)) =
                (actual_val.as_str(), expected_val.as_str())
            {
                // Both are strings, try to parse as JSON
                if let (Ok(actual_json), Ok(expected_json)) = (
                    serde_json::from_str::<serde_json::Value>(actual_str),
                    serde_json::from_str::<serde_json::Value>(expected_str),
                ) {
                    // Both strings contain valid JSON, compare them structurally
                    assert_eq!(actual_json, expected_json, "JSON mismatch for key: {}", key);
                } else {
                    // Not JSON or parse failed, compare as strings
                    assert_eq!(actual_str, expected_str, "String mismatch for key: {}", key);
                }
            } else {
                // Non-string values, compare directly
                assert_eq!(actual_val, expected_val, "Value mismatch for key: {}", key);
            }
        }
    }

    #[test]
    fn test_flatten_with_level() {
        let input = json!({
            "firstName": "John",
            "lastName": "Doe",
            "age": 25,
            "info": {
                "address": {
                    "streetAddress": "123 Main St",
                    "city": "Anytown",
                    "state": "CA",
                    "postalCode": "12345",
                    "phoneNumbers": {
                        "type": "home",
                        "number": "555-555-1234"
                    }
                },
                "phoneNumbers": [
                    {
                        "type": "home",
                        "number": "555-555-1234"
                    },
                    {
                        "type": "work",
                        "number": "555-555-5678"
                    }
                ]
            }
        });

        let expected_output_level0 = json!({
            "firstname": "John",
            "lastname": "Doe",
            "age": 25,
            "info_address_streetaddress": "123 Main St",
            "info_address_city": "Anytown",
            "info_address_state": "CA",
            "info_address_postalcode": "12345",
            "info_address_phonenumbers_number": "555-555-1234",
            "info_address_phonenumbers_type": "home",
            "info_phonenumbers": "[{\"number\":\"555-555-1234\",\"type\":\"home\"},{\"number\":\"555-555-5678\",\"type\":\"work\"}]"
        });
        let expected_output_level1 = json!({
            "firstname": "John",
            "lastname": "Doe",
            "age": 25,
            "info": "{\"address\":{\"city\":\"Anytown\",\"phoneNumbers\":{\"number\":\"555-555-1234\",\"type\":\"home\"},\"postalCode\":\"12345\",\"state\":\"CA\",\"streetAddress\":\"123 Main St\"},\"phoneNumbers\":[{\"number\":\"555-555-1234\",\"type\":\"home\"},{\"number\":\"555-555-5678\",\"type\":\"work\"}]}"
        });
        let expected_output_level2 = json!({
            "firstname": "John",
            "lastname": "Doe",
            "age": 25,
            "info_address": "{\"city\":\"Anytown\",\"phoneNumbers\":{\"number\":\"555-555-1234\",\"type\":\"home\"},\"postalCode\":\"12345\",\"state\":\"CA\",\"streetAddress\":\"123 Main St\"}",
            "info_phonenumbers": "[{\"number\":\"555-555-1234\",\"type\":\"home\"},{\"number\":\"555-555-5678\",\"type\":\"work\"}]"
        });
        let expected_output_level3 = json!({
            "firstname": "John",
            "lastname": "Doe",
            "age": 25,
            "info_address_streetaddress": "123 Main St",
            "info_address_city": "Anytown",
            "info_address_state": "CA",
            "info_address_postalcode": "12345",
            "info_address_phonenumbers": "{\"number\":\"555-555-1234\",\"type\":\"home\"}",
            "info_phonenumbers": "[{\"number\":\"555-555-1234\",\"type\":\"home\"},{\"number\":\"555-555-5678\",\"type\":\"work\"}]"
        });
        let expected_output_level4 = json!({
            "firstname": "John",
            "lastname": "Doe",
            "age": 25,
            "info_address_streetaddress": "123 Main St",
            "info_address_city": "Anytown",
            "info_address_state": "CA",
            "info_address_postalcode": "12345",
            "info_address_phonenumbers_number": "555-555-1234",
            "info_address_phonenumbers_type": "home",
            "info_phonenumbers": "[{\"number\":\"555-555-1234\",\"type\":\"home\"},{\"number\":\"555-555-5678\",\"type\":\"work\"}]"
        });

        let output = flatten_with_level(input.clone(), 0).unwrap();
        compare_flattened_json(&output, &expected_output_level0);
        let output = flatten_with_level(input.clone(), 1).unwrap();
        compare_flattened_json(&output, &expected_output_level1);
        let output = flatten_with_level(input.clone(), 2).unwrap();
        compare_flattened_json(&output, &expected_output_level2);
        let output = flatten_with_level(input.clone(), 3).unwrap();
        compare_flattened_json(&output, &expected_output_level3);
        let output = flatten_with_level(input.clone(), 4).unwrap();
        compare_flattened_json(&output, &expected_output_level4);
        let output = flatten_with_level(input, 5).unwrap();
        compare_flattened_json(&output, &expected_output_level4);
    }

    #[test]
    fn test_form_keys() {
        let test_cases = [
            "already_formatted_key_123",
            "simple",
            "HelloWorld",
            "UPPERCASE",
            "hello!world@123#",
            "test.key-here",
            "Mixed_Case_123!@#",
            "camelCaseTest",
            "hello世界",
            "café_là",
            "",
            "!@#$%^",
            "____",
            "Hello世界World",
            "test!!!test",
            "test123test456",
            "123test",
        ];
        let expected = [
            "already_formatted_key_123",
            "simple",
            "helloworld",
            "uppercase",
            "hello_world_123_",
            "test_key_here",
            "mixed_case_123___",
            "camelcasetest",
            "hello__",
            "café_là",
            "",
            "______",
            "____",
            "hello__world",
            "test___test",
            "test123test456",
            "123test",
        ];
        for (input, expected) in test_cases.iter().zip(expected) {
            let mut key = input.to_string();
            format_key(&mut key);
            assert_eq!(key, expected);
        }
    }

    #[test]
    fn test_visit_flat_keys_visits_exactly_what_flatten_keeps() {
        let shapes = [
            json!({"user": {"email": "a@corp.com", "name": "a"}, "level": "error"}),
            json!({"a.b": "x", "a": {"c": {"d": 1}}}),
            json!({"tags": ["a", "b"], "empty": [], "none": null, "obj": {}}),
            json!({"User-Email": "a@corp.com", "Nested": {"Card-No": "4111"}}),
            json!({"ünïcode": {"Ключ": "v"}, "n": 3, "ok": true}),
            json!({"deep": {"l1": {"l2": {"l3": {"l4": "v"}}}}}),
        ];
        for shape in shapes {
            let mut visited = vec![];
            let mut map = shape.as_object().unwrap().clone();
            visit_flat_keys_mut(&mut map, &mut |key: &str, value: &mut Value| {
                if !value.is_object() {
                    visited.push(key.to_string());
                }
                true
            });
            visited.sort();
            let flat = flatten_with_level(shape.clone(), 0).unwrap();
            let mut expected: Vec<String> = flat
                .as_object()
                .unwrap()
                .iter()
                .filter(|(_, value)| !value.is_null())
                .map(|(key, _)| key.clone())
                .collect();
            expected.sort();
            assert_eq!(visited, expected, "{shape}");
        }
    }

    #[test]
    fn test_format_label_name() {
        assert_eq!(format_label_name("HelloWorld"), "helloworld");
        assert_eq!(format_label_name("already_fine"), "already_fine");
        assert_eq!(format_label_name("test.key"), "test_key");
        assert_eq!(format_label_name("UPPER_CASE"), "upper_case");
        assert_eq!(format_label_name(""), "");
    }
}
