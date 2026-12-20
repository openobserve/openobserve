// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.

//! Shared session-to-trace query contract.

pub use config::meta::traces::session::{
    SESSION_ID_COLUMNS, escape_sql_string, quote_identifier, quote_sql_string, session_id_columns,
    span_rows_sql, trace_id_predicate, trace_ids_from_hits, trace_ids_sql,
};
use config::utils::json;

pub const MAX_JSON_DEPTH: usize = 16;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum UserMessagePick {
    First,
    Last,
}

pub fn extract_first_user_message(value: &json::Value, max_len: usize) -> Option<String> {
    extract_user_message_with_depth(value, max_len, UserMessagePick::First, MAX_JSON_DEPTH)
}

pub fn extract_last_user_message(value: &json::Value, max_len: usize) -> Option<String> {
    extract_user_message_with_depth(value, max_len, UserMessagePick::Last, MAX_JSON_DEPTH)
}

pub fn truncate_message(value: &str, max_len: usize) -> Option<String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return None;
    }
    Some(take_chars(trimmed, max_len))
}

fn take_chars(value: &str, max_len: usize) -> String {
    if value.len() <= max_len {
        value.to_string()
    } else {
        value.chars().take(max_len).collect()
    }
}

fn non_null_field<'a>(
    obj: &'a json::Map<String, json::Value>,
    key: &str,
) -> Option<&'a json::Value> {
    obj.get(key).filter(|value| !value.is_null())
}

fn message_body(obj: &json::Map<String, json::Value>) -> Option<&json::Value> {
    ["content", "text", "parts", "contents", "blocks"]
        .into_iter()
        .find_map(|key| non_null_field(obj, key))
}

fn is_user_role(role: &str) -> bool {
    role.eq_ignore_ascii_case("user") || role.eq_ignore_ascii_case("human")
}

fn is_known_message_role(role: &str) -> bool {
    [
        "system",
        "developer",
        "user",
        "human",
        "assistant",
        "model",
        "ai",
        "tool",
        "function",
    ]
    .iter()
    .any(|known| role.eq_ignore_ascii_case(known))
}

fn unwrap_message_object(value: &json::Value) -> Option<&json::Map<String, json::Value>> {
    let obj = value.as_object()?;
    if is_non_message_record(obj) {
        return None;
    }
    if non_null_field(obj, "role").is_none()
        && message_body(obj).is_none()
        && let Some(inner) = obj.get("message").and_then(json::Value::as_object)
    {
        return (!is_non_message_record(inner)).then_some(inner);
    }
    Some(obj)
}

fn normalize_message_object(
    value: &json::Value,
) -> Option<(Option<&str>, &json::Map<String, json::Value>)> {
    let obj = unwrap_message_object(value)?;
    if obj.get("type").and_then(json::Value::as_str) == Some("constructor")
        && obj.contains_key("lc")
        && let Some(kwargs) = obj.get("kwargs").and_then(json::Value::as_object)
    {
        let class_role = obj
            .get("id")
            .and_then(json::Value::as_array)
            .and_then(|id| id.last())
            .and_then(json::Value::as_str)
            .map(|name| {
                name.strip_suffix("MessageChunk")
                    .or_else(|| name.strip_suffix("Message"))
                    .unwrap_or(name)
            })
            .filter(|role| !role.is_empty());
        let role = non_null_field(kwargs, "role")
            .and_then(json::Value::as_str)
            .or_else(|| non_null_field(kwargs, "type").and_then(json::Value::as_str))
            .or(class_role);
        return Some((role, kwargs));
    }
    if non_null_field(obj, "role").is_none()
        && let Some(data) = obj.get("data").and_then(json::Value::as_object)
        && let Some(msg_type) = obj.get("type").and_then(json::Value::as_str)
        && is_known_message_role(msg_type)
    {
        let role = non_null_field(data, "role")
            .and_then(json::Value::as_str)
            .or(Some(msg_type));
        return Some((role, data));
    }
    let role = non_null_field(obj, "role").and_then(json::Value::as_str);
    Some((role, obj))
}

fn flatten_message_slice(values: &[json::Value]) -> Vec<&json::Value> {
    if !values.is_empty() && values.iter().all(json::Value::is_array) {
        values
            .iter()
            .filter_map(json::Value::as_array)
            .flat_map(|batch| batch.iter())
            .collect()
    } else {
        values.iter().collect()
    }
}

fn content_value_to_text_with_depth(
    value: &json::Value,
    max_len: usize,
    depth: usize,
) -> Option<String> {
    if depth == 0 {
        return None;
    }
    match value {
        json::Value::Null => None,
        json::Value::Bool(value) => Some(take_chars(&value.to_string(), max_len)),
        json::Value::Number(value) => Some(take_chars(&value.to_string(), max_len)),
        json::Value::String(value) => truncate_message(value, max_len),
        json::Value::Array(values) => {
            let mut out = String::new();
            let mut remaining = max_len;
            for item in values {
                if remaining == 0 || (!out.is_empty() && remaining == 1) {
                    break;
                }
                let limit = if out.is_empty() {
                    remaining
                } else {
                    remaining - 1
                };
                let Some(part) = content_value_to_text_with_depth(item, limit, depth - 1) else {
                    continue;
                };
                if !out.is_empty() {
                    out.push('\n');
                    remaining -= 1;
                }
                let taken = take_chars(&part, remaining);
                remaining = remaining.saturating_sub(taken.chars().count());
                out.push_str(&taken);
            }
            (!out.is_empty()).then_some(out)
        }
        json::Value::Object(value) => {
            if let Some(inner) = non_null_field(value, "message_content") {
                return content_value_to_text_with_depth(inner, max_len, depth - 1);
            }
            if let Some(part_type) = value.get("type").and_then(json::Value::as_str) {
                if matches!(part_type, "text" | "input_text" | "output_text") {
                    return non_null_field(value, "content")
                        .or_else(|| non_null_field(value, "text"))
                        .and_then(|v| content_value_to_text_with_depth(v, max_len, depth - 1));
                }
                return None;
            }
            message_body(value)
                .and_then(|v| content_value_to_text_with_depth(v, max_len, depth - 1))
        }
    }
}

fn within_json_depth(value: &json::Value, max_depth: usize) -> bool {
    match value {
        json::Value::Array(items) => {
            max_depth > 0
                && items
                    .iter()
                    .all(|item| within_json_depth(item, max_depth - 1))
        }
        json::Value::Object(map) => {
            max_depth > 0
                && map
                    .values()
                    .all(|item| within_json_depth(item, max_depth - 1))
        }
        _ => true,
    }
}

fn is_non_message_record(obj: &json::Map<String, json::Value>) -> bool {
    if let Some(record_type) = obj.get("type").and_then(json::Value::as_str)
        && (matches!(
            record_type,
            "function_call"
                | "function_call_output"
                | "tool_call"
                | "tool_result"
                | "tool_use"
                | "tool_call_response"
                | "server_tool_call"
                | "server_tool_call_response"
                | "redacted_thinking"
        ) || (record_type == "reasoning"
            && obj.get("summary").is_some_and(json::Value::is_array)))
    {
        return true;
    }
    message_body(obj).is_none()
        && (["tool_call", "functionCall", "function_call", "toolUse"]
            .into_iter()
            .any(|key| obj.get(key).is_some_and(json::Value::is_object))
            || obj.contains_key("tool_calls")
            || obj.get("toolName").is_some_and(json::Value::is_string))
}

fn any_value_to_text_with_depth(
    value: &json::Value,
    max_len: usize,
    depth: usize,
) -> Option<String> {
    if depth == 0 {
        return None;
    }
    if value.as_object().is_some_and(is_non_message_record) {
        return None;
    }
    content_value_to_text_with_depth(value, max_len, depth).or_else(|| match value {
        json::Value::Null | json::Value::String(_) => None,
        json::Value::Array(value) if value.is_empty() => None,
        json::Value::Object(value) if value.is_empty() => None,
        _ if !within_json_depth(value, depth) => None,
        _ => json::to_string(value)
            .ok()
            .and_then(|s| truncate_message(&s, max_len)),
    })
}

fn extract_message_text(message: &json::Value, max_len: usize, depth: usize) -> Option<String> {
    let (role, body_obj) = normalize_message_object(message)?;
    if !role.is_some_and(is_user_role) || is_non_message_record(body_obj) {
        return None;
    }
    message_body(body_obj)
        .and_then(|body| content_value_to_text_with_depth(body, max_len, depth))
        .and_then(|text| truncate_message(&text, max_len))
}

fn extract_roleless_item_text(item: &json::Value, max_len: usize, depth: usize) -> Option<String> {
    if depth == 0 {
        return None;
    }
    if item.is_object() {
        let (_, obj) = normalize_message_object(item)?;
        if is_non_message_record(obj) {
            return None;
        }
        if let Some(body) = message_body(obj) {
            return content_value_to_text_with_depth(body, max_len, depth - 1);
        }
    }
    any_value_to_text_with_depth(item, max_len, depth - 1)
}

fn extract_user_message_with_depth(
    value: &json::Value,
    max_len: usize,
    pick: UserMessagePick,
    depth: usize,
) -> Option<String> {
    if depth == 0 {
        return None;
    }
    match value {
        json::Value::Null => None,
        json::Value::String(value) => match json::from_str::<json::Value>(value) {
            Ok(json::Value::String(parsed)) => truncate_message(&parsed, max_len),
            Ok(parsed) => extract_user_message_with_depth(&parsed, max_len, pick, depth - 1),
            Err(_) => truncate_message(value, max_len),
        },
        json::Value::Array(values) => {
            let items = flatten_message_slice(values);
            let contains_messages = items
                .iter()
                .any(|item| normalize_message_object(item).is_some_and(|(role, _)| role.is_some()));
            let extract = |item: &json::Value| {
                if contains_messages {
                    extract_message_text(item, max_len, depth - 1)
                } else {
                    extract_roleless_item_text(item, max_len, depth - 1)
                }
            };
            match pick {
                UserMessagePick::First => items.into_iter().find_map(extract),
                UserMessagePick::Last => items.into_iter().rev().find_map(extract),
            }
        }
        json::Value::Object(_) => {
            let (role, obj) = normalize_message_object(value)?;
            if let Some(role) = role {
                if !is_user_role(role) || is_non_message_record(obj) {
                    return None;
                }
                return message_body(obj)
                    .and_then(|body| content_value_to_text_with_depth(body, max_len, depth - 1));
            }
            if is_non_message_record(obj) {
                return None;
            }
            if let Some(messages) =
                non_null_field(obj, "messages").or_else(|| non_null_field(obj, "contents"))
            {
                return extract_user_message_with_depth(messages, max_len, pick, depth - 1);
            }
            if let Some(body) = message_body(obj) {
                return content_value_to_text_with_depth(body, max_len, depth - 1);
            }
            any_value_to_text_with_depth(value, max_len, depth - 1)
        }
        json::Value::Bool(_) | json::Value::Number(_) => {
            any_value_to_text_with_depth(value, max_len, depth - 1)
        }
    }
}
