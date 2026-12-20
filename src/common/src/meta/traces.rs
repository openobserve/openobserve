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

use std::collections::HashMap;

use config::utils::json;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Span {
    pub trace_id: String,
    pub span_id: String,
    pub flags: u8,
    pub span_status: String,
    pub span_kind: String,
    pub operation_name: String,
    pub start_time: u64,
    pub end_time: u64,
    pub duration: u64,
    #[serde(flatten)]
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub reference: HashMap<String, String>,
    pub service_name: String,
    #[serde(flatten)]
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub attributes: HashMap<String, json::Value>,
    #[serde(flatten)]
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub service: HashMap<String, json::Value>,
    pub events: String,
    pub links: String,
}

impl Span {
    pub fn into_json_record(self) -> json::Map<String, json::Value> {
        let Self {
            trace_id,
            span_id,
            flags,
            span_status,
            span_kind,
            operation_name,
            start_time,
            end_time,
            duration,
            reference,
            service_name,
            attributes,
            service,
            events,
            links,
        } = self;
        // Match serde's flatten order. On a collision the last value wins at the first key's
        // position.
        let mut record =
            json::Map::with_capacity(12 + reference.len() + attributes.len() + service.len());
        record.insert("trace_id".into(), trace_id.into());
        record.insert("span_id".into(), span_id.into());
        record.insert("flags".into(), flags.into());
        record.insert("span_status".into(), span_status.into());
        record.insert("span_kind".into(), span_kind.into());
        record.insert("operation_name".into(), operation_name.into());
        record.insert("start_time".into(), start_time.into());
        record.insert("end_time".into(), end_time.into());
        record.insert("duration".into(), duration.into());
        record.extend(
            reference
                .into_iter()
                .map(|(key, value)| (key, value.into())),
        );
        record.insert("service_name".into(), service_name.into());
        record.extend(attributes);
        record.extend(service);
        record.insert("events".into(), events.into());
        record.insert("links".into(), links.into());
        record
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub name: String,
    pub _timestamp: u64,
    #[serde(flatten)]
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub attributes: HashMap<String, json::Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpanLinkContext {
    pub trace_id: String,
    pub span_id: String,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_flags: Option<u32>,
    #[serde(default)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub trace_state: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpanLink {
    pub context: SpanLinkContext,
    #[serde(flatten)]
    #[serde(skip_serializing_if = "HashMap::is_empty")]
    pub attributes: HashMap<String, json::Value>,
    #[serde(default)]
    pub dropped_attributes_count: u32,
}

#[derive(Debug, Default, Serialize, Deserialize, ToSchema)]
pub struct ExportTraceServiceResponse {
    // The details of a partially successful export request.
    //
    // If the request is only partially accepted
    // (i.e. when the server accepts only parts of the data and rejects the rest)
    // the server MUST initialize the `partial_success` field and MUST
    // set the `rejected_<signal>` with the number of items it rejected.
    //
    // Servers MAY also make use of the `partial_success` field to convey
    // warnings/suggestions to senders even when the request was fully accepted.
    // In such cases, the `rejected_<signal>` MUST have a value of `0` and
    // the `error_message` MUST be non-empty.
    //
    // A `partial_success` message with an empty value (rejected_<signal> = 0 and
    // `error_message` = "") is equivalent to it not being set/present. Senders
    // SHOULD interpret it the same way as in the full success case.
    pub partial_success: Option<ExportTracePartialSuccess>,
}

#[derive(Debug, Default, Serialize, Deserialize, ToSchema)]
pub struct ExportTracePartialSuccess {
    // The number of rejected spans.
    //
    // A `rejected_<signal>` field holding a `0` value indicates that the
    // request was fully accepted.
    pub rejected_spans: i64,

    // A developer-facing human-readable message in English. It should be used
    // either to explain why the server rejected parts of the data during a partial
    // success or to convey warnings/suggestions during a full success. The message
    // should offer guidance on how users can address such issues.
    //
    // error_message is an optional field. An error_message with an empty value
    // is equivalent to it not being set.
    pub error_message: String,
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    #[test]
    fn test_span() {
        let mut attributes = HashMap::new();
        attributes.insert("key".to_string(), json::json!("value"));

        let mut service = HashMap::new();
        service.insert("version".to_string(), json::json!("1.0"));

        let mut reference = HashMap::new();
        reference.insert("parent".to_string(), "parent-id".to_string());

        let span = Span {
            trace_id: "trace-1".to_string(),
            span_id: "span-1".to_string(),
            flags: 1,
            span_status: "OK".to_string(),
            span_kind: "SERVER".to_string(),
            operation_name: "test-operation".to_string(),
            start_time: 1000,
            end_time: 2000,
            duration: 1000,
            reference,
            service_name: "test-service".to_string(),
            attributes,
            service,
            events: "[]".to_string(),
            links: "[]".to_string(),
        };

        assert_eq!(span.trace_id, "trace-1");
        assert_eq!(span.span_id, "span-1");
        assert_eq!(span.flags, 1);
        assert_eq!(span.span_status, "OK");
        assert_eq!(span.span_kind, "SERVER");
        assert_eq!(span.operation_name, "test-operation");
        assert_eq!(span.start_time, 1000);
        assert_eq!(span.end_time, 2000);
        assert_eq!(span.duration, 1000);
        assert_eq!(span.service_name, "test-service");
        assert_eq!(span.events, "[]");
        assert_eq!(span.links, "[]");
    }

    #[test]
    fn owned_span_record_matches_serde_flatten_order() {
        let mut span = Span {
            trace_id: "trace".into(),
            span_id: "span".into(),
            flags: u8::MAX,
            span_status: "OK".into(),
            span_kind: "2".into(),
            operation_name: "GET /api".into(),
            start_time: 0,
            end_time: u64::MAX,
            duration: 23,
            reference: HashMap::new(),
            service_name: "gateway".into(),
            attributes: HashMap::new(),
            service: HashMap::new(),
            events: "[]".into(),
            links: "[]".into(),
        };
        for key in [
            "trace_id",
            "service_name",
            "events",
            "links",
            "$serde_json::private::Number",
            "escaped\n\"🚀",
        ] {
            for mask in 0..8 {
                span.reference.clear();
                span.attributes.clear();
                span.service.clear();
                if mask & 1 != 0 {
                    span.reference.insert(key.into(), "reference".into());
                }
                if mask & 2 != 0 {
                    span.attributes
                        .insert(key.into(), json::json!({"nested": [null, true, 2.5]}));
                }
                if mask & 4 != 0 {
                    span.service.insert(key.into(), "resource".into());
                }
                let owned = span.clone();
                let original = owned.operation_name.as_ptr();
                let expected = json::to_value(&owned).unwrap();
                let actual = json::Value::Object(owned.into_json_record());
                assert_eq!(
                    json::to_vec(&actual).unwrap(),
                    json::to_vec(&expected).unwrap()
                );
                assert_eq!(
                    actual["operation_name"].as_str().unwrap().as_ptr(),
                    original
                );
            }
        }
    }

    #[test]
    fn test_event() {
        let mut attributes = HashMap::new();
        attributes.insert("key".to_string(), json::json!("value"));

        let event = Event {
            name: "test-event".to_string(),
            _timestamp: 1000,
            attributes,
        };

        assert_eq!(event.name, "test-event");
        assert_eq!(event._timestamp, 1000);
    }

    #[test]
    fn test_span_link_context() {
        let context = SpanLinkContext {
            trace_id: "trace-1".to_string(),
            span_id: "span-1".to_string(),
            trace_flags: Some(1),
            trace_state: Some("state".to_string()),
        };

        assert_eq!(context.trace_id, "trace-1");
        assert_eq!(context.span_id, "span-1");
        assert_eq!(context.trace_flags, Some(1));
        assert_eq!(context.trace_state, Some("state".to_string()));
    }

    #[test]
    fn test_span_link() {
        let mut attributes = HashMap::new();
        attributes.insert("key".to_string(), json::json!("value"));

        let link = SpanLink {
            context: SpanLinkContext {
                trace_id: "trace-1".to_string(),
                span_id: "span-1".to_string(),
                trace_flags: None,
                trace_state: None,
            },
            attributes,
            dropped_attributes_count: 0,
        };

        assert_eq!(link.context.trace_id, "trace-1");
        assert_eq!(link.context.span_id, "span-1");
        assert_eq!(link.dropped_attributes_count, 0);
    }

    #[test]
    fn test_export_trace_service_response() {
        let response = ExportTraceServiceResponse {
            partial_success: Some(ExportTracePartialSuccess {
                rejected_spans: 0,
                error_message: "".to_string(),
            }),
        };

        assert!(response.partial_success.is_some());
        let partial = response.partial_success.unwrap();
        assert_eq!(partial.rejected_spans, 0);
        assert_eq!(partial.error_message, "");
    }

    #[test]
    fn test_export_trace_partial_success() {
        let partial = ExportTracePartialSuccess {
            rejected_spans: 5,
            error_message: "test error".to_string(),
        };

        assert_eq!(partial.rejected_spans, 5);
        assert_eq!(partial.error_message, "test error");
    }

    #[test]
    fn test_span_link_context_optional_fields_absent_when_none() {
        let ctx = SpanLinkContext {
            trace_id: "tid".to_string(),
            span_id: "sid".to_string(),
            trace_flags: None,
            trace_state: None,
        };
        let json = serde_json::to_value(&ctx).unwrap();
        let obj = json.as_object().unwrap();
        assert!(!obj.contains_key("traceFlags"));
        assert!(!obj.contains_key("traceState"));
    }

    #[test]
    fn test_span_link_context_optional_fields_present_when_some() {
        let ctx = SpanLinkContext {
            trace_id: "tid".to_string(),
            span_id: "sid".to_string(),
            trace_flags: Some(1),
            trace_state: Some("s1".to_string()),
        };
        let json = serde_json::to_value(&ctx).unwrap();
        let obj = json.as_object().unwrap();
        assert!(obj.contains_key("traceFlags"));
        assert!(obj.contains_key("traceState"));
    }

    #[test]
    fn test_event_attributes_absent_when_empty() {
        let event = Event {
            name: "e".to_string(),
            _timestamp: 0,
            attributes: HashMap::new(),
        };
        let json = serde_json::to_value(&event).unwrap();
        assert!(!json.as_object().unwrap().contains_key("attr_key"));
    }

    #[test]
    fn test_event_attributes_present_when_non_empty() {
        let mut attrs = HashMap::new();
        attrs.insert("attr_key".to_string(), json::json!("val"));
        let event = Event {
            name: "e".to_string(),
            _timestamp: 0,
            attributes: attrs,
        };
        let json = serde_json::to_value(&event).unwrap();
        assert!(json.as_object().unwrap().contains_key("attr_key"));
    }

    #[test]
    fn test_span_link_attributes_absent_when_empty() {
        let link = SpanLink {
            context: SpanLinkContext {
                trace_id: "t".to_string(),
                span_id: "s".to_string(),
                trace_flags: None,
                trace_state: None,
            },
            attributes: HashMap::new(),
            dropped_attributes_count: 0,
        };
        let json = serde_json::to_value(&link).unwrap();
        assert!(!json.as_object().unwrap().contains_key("link_key"));
    }

    #[test]
    fn test_span_link_attributes_present_when_non_empty() {
        let mut attrs = HashMap::new();
        attrs.insert("link_key".to_string(), json::json!(42));
        let link = SpanLink {
            context: SpanLinkContext {
                trace_id: "t".to_string(),
                span_id: "s".to_string(),
                trace_flags: None,
                trace_state: None,
            },
            attributes: attrs,
            dropped_attributes_count: 0,
        };
        let json = serde_json::to_value(&link).unwrap();
        assert!(json.as_object().unwrap().contains_key("link_key"));
    }
}
