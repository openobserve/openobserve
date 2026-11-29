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

//! The transcript a coding-agent handoff summary is written from.

use config::utils::redact::redact_secrets;
use serde_json::Value;

use super::projection::{Audience, ReaderView, for_audience};

/// About 60k input tokens at four characters a token.
pub const HANDOFF_INPUT_CHARS: usize = 240_000;

// The arguments a query step names its text under, with the fence language each implies.
const QUERY_KEYS: [(&str, &str); 3] = [("sql", "sql"), ("promql", "promql"), ("query", "")];

/// The newest turns that fit the input budget, as plain text with secrets redacted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HandoffTranscript {
    pub text: String,
    pub turns_used: usize,
    pub turns_total: usize,
}

/// Each turn's question, step queries (never result rows) and answer, newest turns first to fit.
pub fn handoff_transcript(turns: &mut [Value], budget_chars: usize) -> HandoffTranscript {
    let view = ReaderView {
        hidden: None,
        hide_attachments: true,
    };
    for_audience(turns, Audience::Viewer, &view);
    let rendered: Vec<String> = turns
        .iter()
        .enumerate()
        .map(|(n, turn)| redact_secrets(&render_turn(n + 1, turn)))
        .collect();
    let mut kept: Vec<&str> = Vec::new();
    let mut used = 0;
    for turn in rendered.iter().rev() {
        if !kept.is_empty() && used + turn.len() > budget_chars {
            break;
        }
        used += turn.len();
        kept.push(turn);
    }
    kept.reverse();
    let mut text = String::new();
    if kept.len() < rendered.len() {
        text.push_str(&format!(
            "Only the newest {} of {} turns are included.\n\n",
            kept.len(),
            rendered.len()
        ));
    }
    text.push_str(&kept.join("\n"));
    if text.len() > budget_chars {
        let cut = text.floor_char_boundary(budget_chars);
        text.truncate(cut);
    }
    HandoffTranscript {
        text,
        turns_used: kept.len(),
        turns_total: rendered.len(),
    }
}

fn render_turn(n: usize, turn: &Value) -> String {
    let mut out = format!("## Turn {n}\n");
    let question = turn
        .pointer("/user/text")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim();
    out.push_str(&format!("User: {question}\n"));
    let frames = turn
        .get("frames")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    let mut answer = String::new();
    let mut step = 0;
    for frame in frames {
        match frame.get("type").and_then(Value::as_str) {
            Some("message_delta") => {
                answer.push_str(frame.get("content").and_then(Value::as_str).unwrap_or(""));
            }
            Some("tool_call") => {
                step += 1;
                out.push_str(&render_step(step, frame));
            }
            _ => {}
        }
    }
    let answer = answer.trim();
    if !answer.is_empty() {
        out.push_str(&format!("Assistant: {answer}\n"));
    } else if let Some(error) = turn.get("error").and_then(Value::as_str) {
        out.push_str(&format!("Assistant: (no answer: {error})\n"));
    }
    out
}

fn render_step(n: usize, frame: &Value) -> String {
    let tool = frame.get("tool").and_then(Value::as_str).unwrap_or("step");
    let mut out = format!("Step {n} ({tool})\n");
    let context = frame.get("context").and_then(Value::as_object);
    let query = QUERY_KEYS.iter().find_map(|(key, language)| {
        let text = context?.get(*key)?.as_str()?.trim();
        (!text.is_empty()).then_some((*language, text))
    });
    if let Some((language, text)) = query {
        let language = if language.is_empty() && tool.starts_with("Prometheus") {
            "promql"
        } else {
            language
        };
        out.push_str(&format!("```{language}\n{text}\n```\n"));
    }
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn turn(question: &str, frames: Value) -> Value {
        json!({"user": {"text": question, "images": []}, "frames": frames})
    }

    #[test]
    fn a_turn_keeps_its_queries_and_answer_but_never_result_rows() {
        let mut turns = vec![turn(
            "Why is checkout returning 502s?",
            json!([
                {"type": "tool_call", "tool": "SearchSQL", "call_id": "c1",
                 "context": {"sql": "SELECT count(*) FROM \"default\" WHERE http_status = 502"}},
                {"type": "tool_result", "tool": "SearchSQL", "call_id": "c1", "success": true,
                 "response": {"hits": [{"secret_row": "row-value-1"}]}},
                {"type": "tool_call", "tool": "PrometheusQuery", "call_id": "c2",
                 "context": {"query": "rate(http_requests_total[5m])"}},
                {"type": "message_delta", "content": "The 502s come "},
                {"type": "message_delta", "content": "from payments."},
                {"type": "complete"}
            ]),
        )];
        let out = handoff_transcript(&mut turns, HANDOFF_INPUT_CHARS);
        assert_eq!(
            out.text,
            "## Turn 1\nUser: Why is checkout returning 502s?\nStep 1 (SearchSQL)\n```sql\n\
             SELECT count(*) FROM \"default\" WHERE http_status = 502\n```\nStep 2 \
             (PrometheusQuery)\n```promql\nrate(http_requests_total[5m])\n```\nAssistant: The \
             502s come from payments.\n"
        );
        assert!(!out.text.contains("row-value-1"));
        assert_eq!((out.turns_used, out.turns_total), (1, 1));
    }

    #[test]
    fn secrets_and_model_names_never_reach_the_transcript() {
        let mut turns = vec![turn(
            "login failed password=hunter22 on gpt-4o",
            json!([
                {"type": "tool_call", "tool": "SearchSQL", "call_id": "c1",
                 "context": {"sql": "SELECT * FROM logs WHERE auth = 'Bearer abc.def.ghi-123'"}},
                {"type": "message_delta", "content": "Token AKIAIOSFODNN7EXAMPLE leaked."}
            ]),
        )];
        let out = handoff_transcript(&mut turns, HANDOFF_INPUT_CHARS);
        for secret in [
            "hunter22",
            "abc.def.ghi-123",
            "AKIAIOSFODNN7EXAMPLE",
            "gpt-4o",
        ] {
            assert!(!out.text.contains(secret), "{secret} in {}", out.text);
        }
        assert!(out.text.contains("password=[redacted]"), "{}", out.text);
    }

    #[test]
    fn a_long_chat_keeps_the_newest_turns_that_fit() {
        let mut turns: Vec<Value> = (1..=5)
            .map(|n| {
                turn(
                    &format!("question {n} {}", "x".repeat(80)),
                    json!([{"type": "message_delta", "content": "ok"}]),
                )
            })
            .collect();
        let one = render_turn(1, &turns[0]).len();
        let out = handoff_transcript(&mut turns, one * 2 + 1);
        assert_eq!((out.turns_used, out.turns_total), (2, 5));
        assert!(
            out.text
                .starts_with("Only the newest 2 of 5 turns are included.\n\n## Turn 4\n")
        );
        assert!(out.text.contains("question 5"));
        assert!(!out.text.contains("question 3"));
    }

    #[test]
    fn an_oversized_newest_turn_is_cut_to_the_budget() {
        let mut turns = vec![turn("é".repeat(500).as_str(), json!([]))];
        let out = handoff_transcript(&mut turns, 101);
        assert!(out.text.len() <= 101);
        assert_eq!((out.turns_used, out.turns_total), (1, 1));
    }

    #[test]
    fn a_failed_turn_says_it_had_no_answer() {
        let mut turns = vec![json!({"user": {"text": "q"}, "frames": [], "error": "timed out"})];
        let out = handoff_transcript(&mut turns, HANDOFF_INPUT_CHARS);
        assert!(out.text.ends_with("Assistant: (no answer: timed out)\n"));
    }
}
