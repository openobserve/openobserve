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

//! Cuts a Gen-AI prompt down to the user message a session view shows.
//!
//! A prompt (`gen_ai_input_messages`) carries the whole conversation and runs to megabytes.
//! A session query needs one message of it per trace, so it cuts the prompt here, at the
//! scan: its aggregate then holds a short text per group instead of the prompt, and only
//! that text travels between nodes.

use std::{
    borrow::Cow,
    ops::Range,
    sync::{Arc, LazyLock as Lazy},
};

use arrow::array::StringArray;
use config::utils::json;
use datafusion::{
    arrow::{array::ArrayRef, datatypes::DataType},
    common::cast::{as_int64_array, as_string_array},
    error::Result,
    logical_expr::{ColumnarValue, ScalarUDF, Volatility},
    prelude::create_udf,
};

/// `gen_ai_first_user_message(prompt, max_chars)`: the text of the prompt's first user
/// message, cut to `max_chars` characters; `max_chars <= 0` keeps all of it.
pub const GEN_AI_FIRST_USER_MESSAGE_UDF_NAME: &str = "gen_ai_first_user_message";

/// `gen_ai_turn_request(prompt)`: the prompt's messages from its last user message on, as
/// a JSON array. The last user message of a turn's first LLM call is the turn's request.
pub const GEN_AI_TURN_REQUEST_UDF_NAME: &str = "gen_ai_turn_request";

pub static GEN_AI_FIRST_USER_MESSAGE_UDF: Lazy<ScalarUDF> = Lazy::new(|| {
    create_udf(
        GEN_AI_FIRST_USER_MESSAGE_UDF_NAME,
        vec![DataType::Utf8, DataType::Int64],
        DataType::Utf8,
        Volatility::Immutable,
        Arc::new(first_user_message_impl),
    )
});

pub static GEN_AI_TURN_REQUEST_UDF: Lazy<ScalarUDF> = Lazy::new(|| {
    create_udf(
        GEN_AI_TURN_REQUEST_UDF_NAME,
        vec![DataType::Utf8],
        DataType::Utf8,
        Volatility::Immutable,
        Arc::new(turn_request_impl),
    )
});

fn first_user_message_impl(args: &[ColumnarValue]) -> Result<ColumnarValue> {
    let args = ColumnarValue::values_to_arrays(args)?;
    let prompts = as_string_array(&args[0])?;
    let limits = as_int64_array(&args[1])?;
    let texts: StringArray = prompts
        .iter()
        .zip(limits.iter())
        .map(|(prompt, limit)| {
            let max_chars = limit
                .and_then(|limit| usize::try_from(limit).ok())
                .filter(|limit| *limit > 0)
                .unwrap_or(usize::MAX);
            first_user_message(prompt?, max_chars)
        })
        .collect();
    Ok(ColumnarValue::from(Arc::new(texts) as ArrayRef))
}

fn turn_request_impl(args: &[ColumnarValue]) -> Result<ColumnarValue> {
    let args = ColumnarValue::values_to_arrays(args)?;
    let prompts = as_string_array(&args[0])?;
    let requests: StringArray = prompts
        .iter()
        .map(|prompt| prompt.map(turn_request))
        .collect();
    Ok(ColumnarValue::from(Arc::new(requests) as ArrayRef))
}

/// The first user message of a prompt, cut to `max_chars` characters.
pub fn first_user_message(prompt: &str, max_chars: usize) -> Option<String> {
    // A prompt is mostly history, so read its messages one at a time and stop at the first
    // one from the user rather than parse megabytes for a message near the start.
    if let Some(elements) = ArrayElements::new(prompt) {
        for element in elements {
            let Ok(element) = json::from_str::<json::Value>(&prompt[element]) else {
                break;
            };
            let text = element
                .as_object()
                .and_then(|message| user_message_text(message, max_chars));
            if text.is_some() {
                return text;
            }
        }
    }
    first_user_message_of_text(prompt, max_chars)
}

/// A prompt's messages from its last user message on, as a JSON array.
///
/// Readers pick the last user message that has text. A message counts here only when its
/// text is plain (a string, or a text part), which every reader shows, so they pick the
/// same message from the cut as from the whole prompt. A prompt in any other shape, or with
/// no such message, is returned whole.
pub fn turn_request(prompt: &str) -> Cow<'_, str> {
    let Some(mut elements) = ArrayElements::new(prompt) else {
        return Cow::Borrowed(prompt);
    };
    let messages: Vec<Range<usize>> = elements.by_ref().collect();
    let (Some(first), Some(last)) = (messages.first(), messages.last()) else {
        return Cow::Borrowed(prompt);
    };
    if elements.malformed {
        return Cow::Borrowed(prompt);
    }
    for message in messages.iter().rev() {
        match json::from_str::<json::Value>(&prompt[message.clone()]) {
            Ok(json::Value::Object(parsed)) if is_user(&parsed) && has_plain_text(&parsed) => {
                if message.start == first.start {
                    return Cow::Borrowed(prompt);
                }
                return Cow::Owned(format!("[{}]", &prompt[message.start..last.end]));
            }
            Ok(_) => {}
            Err(_) => break,
        }
    }
    Cow::Borrowed(prompt)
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

fn is_user(message: &json::Map<String, json::Value>) -> bool {
    message
        .get("role")
        .and_then(json::Value::as_str)
        .is_some_and(|role| role.eq_ignore_ascii_case("user") || role.eq_ignore_ascii_case("human"))
}

/// Whether the message body is plain text: a string, or a list or object holding a text part.
fn has_plain_text(message: &json::Map<String, json::Value>) -> bool {
    fn filled(value: Option<&json::Value>) -> bool {
        value
            .and_then(json::Value::as_str)
            .is_some_and(|text| !text.trim().is_empty())
    }
    fn text_part(part: &json::Value) -> bool {
        match part {
            json::Value::String(text) => !text.trim().is_empty(),
            json::Value::Object(part) => {
                let kind = part.get("type").and_then(json::Value::as_str);
                filled(part.get("text"))
                    || (kind.is_none_or(|kind| kind == "text") && filled(part.get("content")))
            }
            _ => false,
        }
    }
    let body = ["content", "text", "parts", "contents", "blocks"]
        .iter()
        .filter_map(|key| message.get(*key))
        .find(|value| !value.is_null());
    match body {
        Some(json::Value::Array(parts)) => parts.iter().any(text_part),
        Some(body) => text_part(body),
        None => false,
    }
}

/// The message's text when it is from the user and has any, cut to `max_len` characters.
fn user_message_text(message: &json::Map<String, json::Value>, max_len: usize) -> Option<String> {
    if !is_user(message) {
        return None;
    }
    message
        .get("content")
        .or_else(|| message.get("text"))
        .or_else(|| message.get("parts"))
        .and_then(content_value_to_text)
        .and_then(|value| truncate_message(value, max_len))
}

pub fn truncate_message(value: String, max_len: usize) -> Option<String> {
    if value.trim().is_empty() {
        return None;
    }
    Some(value.chars().take(max_len).collect())
}

fn content_value_to_text(value: &json::Value) -> Option<String> {
    match value {
        json::Value::Null => None,
        json::Value::Bool(value) => Some(value.to_string()),
        json::Value::Number(value) => Some(value.to_string()),
        json::Value::String(value) => (!value.trim().is_empty()).then(|| value.to_string()),
        json::Value::Array(values) => {
            let parts: Vec<String> = values.iter().filter_map(content_value_to_text).collect();
            (!parts.is_empty()).then(|| parts.join("\n"))
        }
        json::Value::Object(value) => {
            if let Some(part_type) = value.get("type").and_then(|value| value.as_str()) {
                if part_type == "text" {
                    return value
                        .get("content")
                        .or_else(|| value.get("text"))
                        .and_then(content_value_to_text);
                }
                return None;
            }

            value
                .get("text")
                .or_else(|| value.get("content"))
                .or_else(|| value.get("parts"))
                .and_then(content_value_to_text)
        }
    }
}

fn any_value_to_text(value: &json::Value) -> Option<String> {
    content_value_to_text(value).or_else(|| match value {
        json::Value::Null => None,
        json::Value::Array(value) if value.is_empty() => None,
        json::Value::Object(value) if value.is_empty() => None,
        _ => json::to_string(value).ok(),
    })
}

/// A prompt stored as text: JSON when it parses, else the text itself.
fn first_user_message_of_text(text: &str, max_len: usize) -> Option<String> {
    match json::from_str::<json::Value>(text) {
        Ok(json::Value::String(parsed)) => truncate_message(parsed, max_len),
        Ok(parsed) => extract_first_user_message(&parsed, max_len),
        Err(_) => truncate_message(text.to_string(), max_len),
    }
}

/// Extract the first user message from an OTEL `gen_ai_input_messages` AnyValue.
pub fn extract_first_user_message(value: &json::Value, max_len: usize) -> Option<String> {
    match value {
        json::Value::Null => None,
        json::Value::String(value) => first_user_message_of_text(value, max_len),
        json::Value::Array(values) => {
            let contains_messages = values.iter().any(|value| {
                value
                    .as_object()
                    .is_some_and(|value| value.contains_key("role"))
            });

            if contains_messages {
                return values
                    .iter()
                    .filter_map(json::Value::as_object)
                    .find_map(|message| user_message_text(message, max_len));
            }

            any_value_to_text(value).and_then(|value| truncate_message(value, max_len))
        }
        json::Value::Object(value) => {
            if let Some(messages) = value.get("messages").or_else(|| value.get("contents")) {
                return extract_first_user_message(messages, max_len);
            }

            if let Some(role) = value.get("role").and_then(|value| value.as_str())
                && !role.eq_ignore_ascii_case("user")
                && !role.eq_ignore_ascii_case("human")
            {
                return None;
            }

            any_value_to_text(&json::Value::Object(value.clone()))
                .and_then(|value| truncate_message(value, max_len))
        }
        json::Value::Bool(_) | json::Value::Number(_) => {
            any_value_to_text(value).and_then(|value| truncate_message(value, max_len))
        }
    }
}

#[cfg(test)]
mod tests {
    use datafusion::{
        arrow::{
            datatypes::{Field, Schema},
            record_batch::RecordBatch,
        },
        datasource::MemTable,
        prelude::SessionContext,
    };
    use serde_json::json;

    use super::*;

    fn prompt(messages: serde_json::Value) -> String {
        messages.to_string()
    }

    #[test]
    fn first_user_message_stops_at_the_first_user_message() {
        let text = prompt(json!([
            {"role": "system", "content": "You are helpful."},
            {"role": "USER", "content": "first question"},
            {"role": "assistant", "content": "an answer"},
            {"role": "user", "content": "second question"},
        ]));
        assert_eq!(
            first_user_message(&text, 400).as_deref(),
            Some("first question")
        );
        assert_eq!(first_user_message(&text, 5).as_deref(), Some("first"));
    }

    #[test]
    fn first_user_message_reads_a_message_that_follows_a_broken_tail() {
        // A prompt cut mid-message still starts with whole messages.
        let text = r#"[{"role":"user","content":"kept"},{"role":"assistant","content":"cut of"#;
        assert_eq!(first_user_message(text, 400).as_deref(), Some("kept"));
    }

    #[test]
    fn first_user_message_agrees_with_the_whole_prompt_parse() {
        let prompts = [
            prompt(
                json!([{"role": "system", "content": "s"}, {"role": "assistant", "content": "a"}]),
            ),
            prompt(
                json!([{"role": "user", "content": ""}, {"role": "human", "parts": [{"type": "text", "content": "from parts"}]}]),
            ),
            prompt(json!(["plain", "strings"])),
            prompt(json!({"messages": [{"role": "user", "content": "in an envelope"}]})),
            prompt(json!({"role": "assistant", "content": "not the user"})),
            prompt(json!("\"a json string\"")),
            prompt(json!([{"role": "user", "content": "braces } ] \" , in text"}])),
            "plain text, not JSON".to_string(),
            "[1, 2".to_string(),
            "  [ ]".to_string(),
            String::new(),
        ];
        for text in &prompts {
            assert_eq!(
                first_user_message(text, 400),
                extract_first_user_message(&json::Value::String(text.clone()), 400),
                "{text}"
            );
        }
    }

    #[test]
    fn turn_request_keeps_the_prompt_from_its_last_user_message() {
        let text = prompt(json!([
            {"role": "system", "content": "long system prompt"},
            {"role": "user", "content": "first question"},
            {"role": "assistant", "content": "an answer with ] and } and \" in it"},
            {"role": "user", "content": [{"type": "text", "text": "second question"}]},
            {"role": "assistant", "tool_calls": [{"id": "1"}]},
        ]));
        let cut = turn_request(&text);
        let messages: Vec<serde_json::Value> = serde_json::from_str(&cut).unwrap();
        assert_eq!(messages.len(), 2);
        assert_eq!(messages[0]["content"][0]["text"], "second question");
        assert_eq!(messages[1]["role"], "assistant");
    }

    #[test]
    fn turn_request_skips_user_messages_without_plain_text() {
        // A tool result sent as the user is not what the user asked.
        let text = prompt(json!([
            {"role": "user", "content": "the request"},
            {"role": "assistant", "content": "calling a tool"},
            {"role": "user", "content": [{"type": "tool_result", "content": "42"}]},
        ]));
        let cut = turn_request(&text);
        let messages: Vec<serde_json::Value> = serde_json::from_str(&cut).unwrap();
        assert_eq!(messages.len(), 3);
        assert_eq!(messages[0]["content"], "the request");
    }

    #[test]
    fn turn_request_returns_other_shapes_whole() {
        let prompts = [
            prompt(json!({"messages": [{"role": "user", "content": "in an envelope"}]})),
            prompt(json!([[{"role": "user", "content": "a batch"}]])),
            prompt(json!([{"role": "assistant", "content": "no user message"}])),
            prompt(json!([{"type": "human", "data": {"content": "langchain"}}])),
            r#"[{"role":"user","content":"cut of"#.to_string(),
            r#"[{"role":"user","content":"stray closer"}}]"#.to_string(),
            "plain text".to_string(),
            "[]".to_string(),
            String::new(),
        ];
        for text in &prompts {
            assert_eq!(turn_request(text), text.as_str(), "{text}");
        }
    }

    #[tokio::test]
    async fn udfs_cut_prompts_in_sql() {
        let long = prompt(json!([
            {"role": "system", "content": "s".repeat(10_000)},
            {"role": "user", "content": "what is the p99?"},
        ]));
        let schema = Arc::new(Schema::new(vec![Field::new(
            "prompt",
            DataType::Utf8,
            true,
        )]));
        let batch = RecordBatch::try_new(
            schema.clone(),
            vec![Arc::new(StringArray::from(vec![Some(long.as_str()), None]))],
        )
        .unwrap();
        let ctx = SessionContext::new();
        ctx.register_udf(GEN_AI_FIRST_USER_MESSAGE_UDF.clone());
        ctx.register_udf(GEN_AI_TURN_REQUEST_UDF.clone());
        ctx.register_table(
            "t",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();
        let rows = ctx
            .sql(
                "SELECT gen_ai_first_user_message(prompt, 7) AS first, \
                 gen_ai_first_user_message(prompt, 0) AS whole, \
                 gen_ai_turn_request(prompt) AS request FROM t",
            )
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        let column = |index: usize| {
            rows[0]
                .column(index)
                .as_any()
                .downcast_ref::<StringArray>()
                .unwrap()
                .clone()
        };
        assert_eq!(column(0).value(0), "what is");
        assert_eq!(column(1).value(0), "what is the p99?");
        let request: serde_json::Value = serde_json::from_str(column(2).value(0)).unwrap();
        assert_eq!(
            request,
            json!([{"role": "user", "content": "what is the p99?"}])
        );
        for index in 0..3 {
            assert!(arrow::array::Array::is_null(&column(index), 1));
        }
    }

    #[test]
    fn test_extract_first_user_message_basic() {
        let messages = json::json!([
            {"role": "system", "content": "You are helpful"},
            {"role": "user", "content": "Hello, how are you doing today?"},
            {"role": "assistant", "content": "I'm fine, thanks!"}
        ]);
        let result = extract_first_user_message(&messages, 30);
        assert_eq!(result, Some("Hello, how are you doing today".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_trim_to_length() {
        let messages = json::json!([
            {"role": "user", "content": "short"}
        ]);
        let result = extract_first_user_message(&messages, 30);
        assert_eq!(result, Some("short".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_empty() {
        assert_eq!(extract_first_user_message(&json::json!([]), 30), None);
        assert_eq!(
            extract_first_user_message(&json::json!([{"role": "assistant", "content": "hi"}]), 30),
            None
        );
    }

    #[test]
    fn test_extract_first_user_message_case_insensitive_role() {
        let messages = json::json!([
            {"role": "User", "content": "Hello"}
        ]);
        let result = extract_first_user_message(&messages, 30);
        assert_eq!(result, Some("Hello".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_plain_string_any_value() {
        let result = extract_first_user_message(&json::json!("plain input"), 30);
        assert_eq!(result, Some("plain input".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_scalar_any_values() {
        assert_eq!(
            extract_first_user_message(&json::json!(42), 30),
            Some("42".to_string())
        );
        assert_eq!(
            extract_first_user_message(&json::json!(false), 30),
            Some("false".to_string())
        );
    }

    #[test]
    fn test_extract_first_user_message_from_json_encoded_scalar() {
        let result = extract_first_user_message(&json::json!("\"encoded input\""), 30);
        assert_eq!(result, Some("encoded input".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_json_encoded_messages() {
        let input = json::json!(r#"[{"role":"user","content":"encoded message"}]"#);
        let result = extract_first_user_message(&input, 30);
        assert_eq!(result, Some("encoded message".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_otel_parts() {
        let messages = json::json!([
            {
                "role": "user",
                "parts": [
                    {"type": "text", "content": "Weather in Paris?"}
                ]
            }
        ]);
        let result = extract_first_user_message(&messages, 30);
        assert_eq!(result, Some("Weather in Paris?".to_string()));
    }

    #[test]
    fn test_extract_first_user_message_from_unstructured_object_any_value() {
        let input = json::json!({"prompt": "hello"});
        let result = extract_first_user_message(&input, 30);
        assert_eq!(result, Some("{\"prompt\":\"hello\"}".to_string()));
    }
}
