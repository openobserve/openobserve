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

use config::meta::alerts::reviews::{AI_SECTION_NAMES, Review};
use serde_json::{Map, Value};

const LEADERSHIP_CHARS: usize = 1500;
const TEXT_CHARS: usize = 8000;
const LIST_ITEMS: usize = 20;
const ITEM_CHARS: usize = 1000;

pub(super) fn parse(reply: &str, requested: Option<&[String]>) -> Option<Map<String, Value>> {
    let mut rest = reply;
    while let Some(start) = rest.find(['{', '[']) {
        rest = &rest[start..];
        let mut stream = serde_json::Deserializer::from_str(rest).into_iter::<Value>();
        match stream.next() {
            Some(Ok(object)) => {
                if let Some(sections) = object.get("sections") {
                    return sections
                        .as_object()
                        .map(|sections| normalize(sections, requested));
                }
                rest = &rest[stream.byte_offset()..];
            }
            _ => rest = &rest[1..],
        }
    }
    None
}

pub(super) fn apply(review: &mut Review, sections: Map<String, Value>) -> bool {
    let mut changed = false;
    for (name, value) in sections {
        let generated = review.ai_sections.contains(&name);
        let wrote = match name.as_str() {
            "leadership_summary" => assign(&mut review.leadership_summary, value, generated),
            "trigger" => assign(&mut review.sections.trigger, value, generated),
            "contributing" => assign(&mut review.sections.contributing, value, generated),
            "ruled_out" => assign(&mut review.sections.ruled_out, value, generated),
            "went_well" => assign(&mut review.sections.went_well, value, generated),
            "hard" => assign(&mut review.sections.hard, value, generated),
            "open_questions" => assign(&mut review.sections.open_questions, value, generated),
            "customer_statement" => {
                let blank = review
                    .customer_statement
                    .as_deref()
                    .is_some_and(|text| text.trim().is_empty());
                assign(&mut review.customer_statement, value, generated || blank)
            }
            _ => false,
        };
        if wrote {
            if !generated {
                review.ai_sections.push(name);
            }
            changed = true;
        }
    }
    changed
}

fn normalize(sections: &Map<String, Value>, requested: Option<&[String]>) -> Map<String, Value> {
    let mut parsed = Map::new();
    for &name in AI_SECTION_NAMES.iter() {
        if requested.is_some_and(|names| !names.iter().any(|n| n == name)) {
            continue;
        }
        if let Some(value) = sections.get(name).and_then(|v| normalize_value(name, v)) {
            parsed.insert(name.to_string(), value);
        }
    }
    parsed
}

fn normalize_value(name: &str, value: &Value) -> Option<Value> {
    if matches!(name, "contributing" | "ruled_out") {
        let values: Vec<Value> = value
            .as_array()?
            .iter()
            .filter_map(|v| normalize_text(v, ITEM_CHARS))
            .take(LIST_ITEMS)
            .map(Value::String)
            .collect();
        return (!values.is_empty()).then_some(Value::Array(values));
    }
    let limit = if name == "leadership_summary" {
        LEADERSHIP_CHARS
    } else {
        TEXT_CHARS
    };
    normalize_text(value, limit).map(Value::String)
}

fn normalize_text(value: &Value, limit: usize) -> Option<String> {
    let text = value.as_str()?.trim();
    (!text.is_empty()).then(|| text.chars().take(limit).collect())
}

fn assign<T>(target: &mut T, value: Value, generated: bool) -> bool
where
    T: Default + serde::de::DeserializeOwned + PartialEq,
{
    if !generated && *target != T::default() {
        return false;
    }
    let Ok(value) = serde_json::from_value(value) else {
        return false;
    };
    if *target == value {
        return false;
    }
    *target = value;
    true
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn parses_first_object_with_sections_and_skips_unknown_and_unrequested_keys() {
        let requested = ["trigger".to_string()];
        let response = concat!(
            "text {invalid} ",
            r#"{"wrapped":{"sections":{"trigger":"nested"}}}"#,
            r#"[{"sections":{"trigger":"array"}}]"#,
            r#"{"sections":{"trigger":" first ","hard":"other","irrelevant":"skip"}}"#,
            r#"{"sections":{"trigger":"last"}}"#,
        );
        let parsed = parse(response, Some(&requested)).unwrap();
        assert_eq!(Value::Object(parsed), json!({"trigger":"first"}));
        assert!(parse(r#"{"nested":{"sections":{}}}"#, None).is_none());
        assert!(parse(r#"{"sections":null}"#, None).is_none());
    }

    #[test]
    fn trims_drops_empty_replies_and_caps_text_in_characters() {
        let mut list = vec![json!(" "), json!(13)];
        list.extend(vec![json!("é".repeat(1200)); 21]);
        let response = json!({"sections": {
            "leadership_summary": "é".repeat(1700),
            "hard": "a".repeat(9000),
            "went_well": " ",
            "contributing": list,
            "ruled_out": [" "]
        }});
        let parsed = parse(&response.to_string(), None).unwrap();
        assert_eq!(parsed.len(), 3);
        assert_eq!(
            parsed["leadership_summary"]
                .as_str()
                .unwrap()
                .chars()
                .count(),
            1500
        );
        assert_eq!(parsed["hard"].as_str().unwrap().len(), 8000);
        let list = parsed["contributing"].as_array().unwrap();
        assert_eq!(list.len(), 20);
        assert_eq!(list[0].as_str().unwrap().chars().count(), 1000);
    }

    #[test]
    fn section_writes_preserve_people_and_refresh_generated_text() {
        use infra::table::entity::incident_reviews::Model;

        let mut row = Model {
            state: "draft".into(),
            leadership_summary: "Written by a responder".into(),
            sections: r#"{"trigger":"Previous AI draft"}"#.into(),
            ai_sections: r#"["trigger"]"#.into(),
            timeline: "[]".into(),
            approvers: "[]".into(),
            recipients: "[]".into(),
            ..Default::default()
        };
        row.customer_statement = Some(" ".into());
        let mut review = super::super::super::review_from_row(&row).unwrap();
        let response = json!({"sections": {
            "leadership_summary": "Replace",
            "trigger": "Refresh",
            "hard": "Fill",
            "customer_statement": "New statement",
        }})
        .to_string();
        let patch = parse(&response, None).unwrap();
        assert!(apply(&mut review, patch.clone()));
        assert_eq!(review.leadership_summary, "Written by a responder");
        assert_eq!(review.sections.trigger, "Refresh");
        assert_eq!(review.sections.hard, "Fill");
        assert_eq!(review.customer_statement.as_deref(), Some("New statement"));
        for section in ["trigger", "hard", "customer_statement"] {
            assert!(review.ai_sections.iter().any(|name| name == section));
        }
        assert!(
            !review
                .ai_sections
                .iter()
                .any(|name| name == "leadership_summary")
        );
        assert!(!apply(&mut review, patch));
    }
}
