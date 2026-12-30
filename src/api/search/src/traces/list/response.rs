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

use config::{
    meta::search::{MISSING_FILES_MSG, Response as SearchResponse},
    utils::json,
};
use hashbrown::HashMap;
use search::utils::is_permissable_function_error;
use search_service::streaming::collect::merge_function_errors;
use serde::Serialize;

use super::plan::TraceSort;
use crate::traces::session::extract_first_user_message;

/// Characters of a trace's request the list returns; whole prompts stay on the detail endpoints.
const INPUT_PREVIEW_LEN: usize = 400;

#[derive(Debug, Serialize)]
pub struct TraceResponseItem {
    pub trace_id: String,
    pub start_time: i64,
    end_time: i64,
    pub duration: i64,
    spans: [u16; 2],
    service_name: Vec<TraceServiceNameItem>,
    first_event: serde_json::Value,
    gen_ai_usage_input_tokens: i64,
    gen_ai_usage_output_tokens: i64,
    gen_ai_usage_total_tokens: i64,
    gen_ai_usage_cost: f64,
    /// The request's text as a one-message prompt, cut to [`INPUT_PREVIEW_LEN`] characters.
    gen_ai_input_messages: Option<serde_json::Value>,
    /// Whether any span stored a prompt, even one whose preview is null.
    has_input_messages: bool,
    models: Vec<String>,
    /// Tokens of this trace's spans that no price matched; their cost is missing.
    gen_ai_unpriced_tokens: i64,
    /// Models of those unpriced spans.
    gen_ai_unpriced_models: Vec<String>,
}

#[derive(Debug, Default, Serialize)]
struct TraceServiceNameItem {
    service_name: String,
    count: u16,
    duration: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_type: Option<String>,
}

pub struct TraceBatch {
    pub traces: HashMap<String, TraceResponseItem>,
    pub multi_service_ids: Vec<String>,
    pub multi_service_total: i64,
    pub range: (i64, i64),
    pub is_partial: bool,
    /// Why the list is partial, and the notice of a cut range.
    pub message: String,
}

impl TraceBatch {
    pub fn from_hits(hits: &[json::Value], range: (i64, i64)) -> Self {
        let mut batch = Self {
            traces: HashMap::with_capacity(hits.len()),
            multi_service_ids: Vec::new(),
            multi_service_total: 0,
            range,
            is_partial: false,
            message: String::new(),
        };
        for item in hits {
            let trace_id = item
                .get("trace_id")
                .and_then(json::Value::as_str)
                .unwrap_or_default()
                .to_string();
            let trace_start_time =
                json::get_int_value(item.get("trace_start_time").unwrap_or_default());
            let trace_end_time =
                json::get_int_value(item.get("trace_end_time").unwrap_or_default());
            batch.expand_range(trace_start_time, trace_end_time);
            if trace_id.is_empty() {
                continue;
            }
            insert_summary(&mut batch, item, trace_id, trace_start_time, trace_end_time);
        }
        batch
    }

    pub fn fill_services(&mut self, hits: Vec<json::Value>) {
        for item in hits {
            let tid = item
                .get("trace_id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let svc_name = item
                .get("service_name")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let svc_count = json::get_int_value(item.get("svc_count").unwrap_or_default());
            let svc_duration = json::get_int_value(item.get("svc_duration").unwrap_or_default());
            let svc_type = item
                .get("service_type")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(String::from);
            if let Some(trace) = self.traces.get_mut(&tid) {
                trace.service_name.push(TraceServiceNameItem {
                    service_name: svc_name,
                    count: svc_count.try_into().unwrap_or_default(),
                    duration: svc_duration,
                    service_type: svc_type,
                });
            }
        }
    }

    pub fn into_sorted_items(self, sort: TraceSort) -> Vec<TraceResponseItem> {
        let mut traces = self.traces.into_values().collect::<Vec<_>>();
        sort.sort(&mut traces);
        traces
    }

    fn expand_range(&mut self, start: i64, end: i64) {
        if start > 0 && start / 1000 < self.range.0 {
            self.range.0 = start / 1000;
        }
        if end > 0 && end / 1000 + 1 > self.range.1 {
            self.range.1 = end / 1000 + 1;
        }
    }
}

/// The messages one list's searches answered with, each sent on a single page.
#[derive(Default)]
pub struct ListNotices {
    range_error: Option<String>,
    failures: Vec<String>,
    sent: usize,
}

impl ListNotices {
    pub(super) fn new(range_error: &str) -> Self {
        Self {
            range_error: (!range_error.is_empty()).then(|| range_error.to_string()),
            ..Default::default()
        }
    }

    /// Keeps what the plain span search would show for `response`.
    pub(super) fn collect(&mut self, response: &mut SearchResponse) {
        // One error can hold both the row cap and the missing files.
        let misses_files = |error: &String| error.contains(MISSING_FILES_MSG);
        if is_permissable_function_error(&response.function_error)
            && !response.function_error.iter().any(misses_files)
        {
            return;
        }
        merge_function_errors(
            &mut self.failures,
            std::mem::take(&mut response.function_error),
        );
    }

    pub(super) fn has_unsent_failure(&self) -> bool {
        self.failures.len() > self.sent
    }

    pub(super) fn attach(&mut self, page: &mut SearchResponse) {
        page.function_error.extend(self.range_error.take());
        if self.has_unsent_failure() {
            page.function_error
                .extend_from_slice(&self.failures[self.sent..]);
            self.sent = self.failures.len();
        }
    }

    /// Everything the list has to say, for an answer that is a single page.
    pub(super) fn into_message(self) -> String {
        let messages: Vec<String> = self.range_error.into_iter().chain(self.failures).collect();
        messages.join("; ")
    }
}

fn insert_summary(
    batch: &mut TraceBatch,
    item: &json::Value,
    trace_id: String,
    trace_start_time: i64,
    trace_end_time: i64,
) {
    let span_count = json::get_int_value(item.get("span_count").unwrap_or_default());
    let error_count = json::get_int_value(item.get("error_count").unwrap_or_default());
    let max_duration = json::get_int_value(item.get("max_duration").unwrap_or_default());
    let service_count = json::get_int_value(item.get("service_count").unwrap_or_default());
    let root_service_name = item
        .get("root_service_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let root_operation_name = item
        .get("root_operation_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let first_service_name = item
        .get("first_service_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();
    let first_operation_name = item
        .get("first_operation_name")
        .and_then(|v| v.as_str())
        .unwrap_or_default()
        .to_string();

    let text = |name: &str| {
        item.get(name)
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string()
    };
    // The version pairs with whichever span names the event's service.
    let event_service_version = if !root_service_name.is_empty() {
        text("root_service_version")
    } else {
        text("first_service_version")
    };
    let event_service_name = if !root_service_name.is_empty() {
        root_service_name
    } else {
        first_service_name
    };
    let event_operation_name = if !root_operation_name.is_empty() {
        root_operation_name
    } else {
        first_operation_name
    };

    let mut svc_list = Vec::new();
    if service_count <= 1 {
        if !event_service_name.is_empty() {
            svc_list.push(TraceServiceNameItem {
                service_name: event_service_name.clone(),
                count: span_count.try_into().unwrap_or_default(),
                duration: max_duration,
                service_type: None,
            });
        }
    } else {
        batch.multi_service_ids.push(trace_id.clone());
        batch.multi_service_total += service_count;
    }

    let mut first_event = serde_json::json!({
        "service_name": event_service_name,
        "operation_name": event_operation_name,
    });
    if !event_service_version.is_empty() {
        first_event["o2_service_version"] = event_service_version.into();
    }

    let computed_duration = if trace_end_time - trace_start_time > max_duration * 1000 {
        (trace_end_time - trace_start_time) / 1000
    } else {
        max_duration
    };

    let (gen_ai_unpriced_tokens, gen_ai_unpriced_models) =
        crate::traces::schema_compat::parse_unpriced(item);
    batch.traces.insert(
        trace_id.clone(),
        TraceResponseItem {
            trace_id,
            start_time: trace_start_time,
            end_time: trace_end_time,
            duration: computed_duration,
            spans: [
                span_count.try_into().unwrap_or_default(),
                error_count.try_into().unwrap_or_default(),
            ],
            service_name: svc_list,
            first_event,
            gen_ai_usage_input_tokens: json::get_int_value(
                item.get("gen_ai_usage_details_input").unwrap_or_default(),
            ),
            gen_ai_usage_output_tokens: json::get_int_value(
                item.get("gen_ai_usage_details_output").unwrap_or_default(),
            ),
            gen_ai_usage_total_tokens: json::get_int_value(
                item.get("gen_ai_usage_details_total").unwrap_or_default(),
            ),
            gen_ai_usage_cost: json::get_float_value(
                item.get("gen_ai_usage_cost_details").unwrap_or_default(),
            ),
            gen_ai_input_messages: item.get("gen_ai_input_messages").and_then(input_preview),
            has_input_messages: item
                .get("has_input_messages")
                .and_then(json::Value::as_bool)
                .unwrap_or_default(),
            models: item
                .get("gen_ai_response_models")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|v| v.as_str().map(String::from))
                        .collect()
                })
                .unwrap_or_default(),
            gen_ai_unpriced_tokens,
            gen_ai_unpriced_models,
        },
    );
}

fn input_preview(prompt: &json::Value) -> Option<json::Value> {
    let text = extract_first_user_message(prompt, INPUT_PREVIEW_LEN + 1)?;
    let mut chars = text.chars();
    let mut preview: String = chars.by_ref().take(INPUT_PREVIEW_LEN).collect();
    if chars.next().is_some() {
        preview.push('…');
    }
    let message = json::json!([{"role": "user", "content": preview}]);
    Some(json::Value::String(message.to_string()))
}

#[cfg(test)]
mod tests {
    use config::meta::search::{
        CAPPED_RESULTS_MSG, MISSING_FILES_MSG, PARTIAL_ERROR_RESPONSE_MESSAGE,
    };

    use super::*;

    fn answer(is_partial: bool, messages: &[&str]) -> SearchResponse {
        SearchResponse {
            is_partial,
            function_error: messages.iter().map(|m| m.to_string()).collect(),
            ..Default::default()
        }
    }

    fn page_with_hit() -> SearchResponse {
        let mut page = SearchResponse::default();
        page.add_hit(json::json!({"trace_id": "a"}));
        page
    }

    #[test]
    fn a_failure_repeated_by_every_partition_reaches_one_page_beside_the_range_notice() {
        let mut notices = ListNotices::new("range cut");
        for _ in 0..3 {
            notices.collect(&mut answer(
                true,
                &["cast failed", PARTIAL_ERROR_RESPONSE_MESSAGE],
            ));
        }
        assert!(notices.has_unsent_failure());

        let mut page = SearchResponse::default();
        notices.attach(&mut page);
        assert_eq!(
            page.function_error,
            ["range cut", "cast failed", PARTIAL_ERROR_RESPONSE_MESSAGE]
        );
        assert!(!notices.has_unsent_failure());
    }

    #[test]
    fn a_later_page_carries_only_the_failures_not_sent_yet() {
        let mut notices = ListNotices::new("");
        notices.collect(&mut answer(true, &["cast failed"]));
        notices.attach(&mut SearchResponse::default());

        notices.collect(&mut answer(true, &["cast failed", "shard timed out"]));
        let mut page = page_with_hit();
        notices.attach(&mut page);
        assert_eq!(page.function_error, ["shard timed out"]);
        assert_eq!(page.hits, page_with_hit().hits);
    }

    #[test]
    fn a_cut_answer_that_misses_files_still_says_so() {
        let both = format!("{MISSING_FILES_MSG}\n{CAPPED_RESULTS_MSG}");
        for error in [MISSING_FILES_MSG, &both] {
            let mut notices = ListNotices::new("");
            notices.collect(&mut answer(true, &[error]));
            let mut page = page_with_hit();
            notices.attach(&mut page);
            assert_eq!(page.function_error, [error]);
        }
    }

    #[test]
    fn a_complete_list_reports_the_range_notice_and_each_failure_once() {
        let message = |range_error: &str, answers: &mut [SearchResponse]| {
            let mut notices = ListNotices::new(range_error);
            for response in answers {
                notices.collect(response);
            }
            notices.into_message()
        };
        let missed = || answer(true, &[MISSING_FILES_MSG]);

        assert_eq!(
            message("range cut", &mut [missed(), missed()]),
            format!("range cut; {MISSING_FILES_MSG}")
        );
        assert_eq!(message("", &mut [missed()]), MISSING_FILES_MSG);
        assert_eq!(message("range cut", &mut [answer(false, &[])]), "range cut");
        assert_eq!(message("", &mut [answer(false, &[])]), "");
    }

    #[test]
    fn a_clean_run_leaves_its_pages_as_they_were() {
        let mut notices = ListNotices::new("");
        notices.collect(&mut answer(false, &[]));
        // A span search shows neither the row cap nor a bare partial notice as an error.
        notices.collect(&mut answer(
            true,
            &[CAPPED_RESULTS_MSG, PARTIAL_ERROR_RESPONSE_MESSAGE],
        ));
        assert!(!notices.has_unsent_failure());

        let mut page = page_with_hit();
        let before = json::to_string(&page).unwrap();
        notices.attach(&mut page);
        assert_eq!(json::to_string(&page).unwrap(), before);
    }

    #[test]
    fn a_cut_range_without_a_failure_adds_no_page_of_its_own() {
        let mut notices = ListNotices::new("range cut");
        assert!(!notices.has_unsent_failure());
        let mut page = page_with_hit();
        notices.attach(&mut page);
        assert_eq!(page.function_error, ["range cut"]);
        let mut next = page_with_hit();
        notices.attach(&mut next);
        assert!(next.function_error.is_empty());
    }

    #[test]
    fn test_trace_service_name_item_default() {
        let item = TraceServiceNameItem::default();
        assert_eq!(item.service_name, "");
        assert_eq!(item.count, 0);
        assert_eq!(item.duration, 0);
        assert_eq!(item.service_type, None);
    }

    #[test]
    fn test_trace_service_name_item_fields() {
        let item = TraceServiceNameItem {
            service_name: "my-service".to_string(),
            count: 42,
            duration: 1000,
            service_type: None,
        };
        assert_eq!(item.service_name, "my-service");
        assert_eq!(item.count, 42);
        assert_eq!(item.duration, 1000);
    }

    #[test]
    fn test_trace_service_name_item_inferred_serializes_service_type() {
        let instrumented = TraceServiceNameItem {
            service_name: "checkout".to_string(),
            count: 3,
            duration: 100,
            service_type: None,
        };
        let json = serde_json::to_value(&instrumented).unwrap();
        assert!(!json.as_object().unwrap().contains_key("service_type"));

        let inferred = TraceServiceNameItem {
            service_name: "redis-master.prod".to_string(),
            count: 5,
            duration: 200,
            service_type: Some("database".to_string()),
        };
        let json = serde_json::to_value(&inferred).unwrap();
        assert_eq!(
            json.get("service_type").and_then(|v| v.as_str()),
            Some("database")
        );
    }

    fn summary(trace_id: &str, services: i64) -> json::Value {
        json::json!({
            "trace_id": trace_id, "trace_start_time": 100_000, "trace_end_time": 150_000,
            "zo_sql_duration": 50_000, "span_count": 3, "error_count": 1,
            "max_duration": 40, "service_count": services,
            "root_service_name": "gateway", "root_operation_name": "",
            "first_service_name": "api", "first_operation_name": "request",
            "gen_ai_usage_details_input": 10, "gen_ai_usage_details_output": 20,
            "gen_ai_usage_details_total": 30, "gen_ai_usage_cost_details": 0.5,
            "gen_ai_input_messages": "hello", "has_input_messages": true,
            "gen_ai_response_models": ["model", null],
            "gen_ai_unpriced_tokens": 12, "gen_ai_unpriced_models": ["acme-internal-llm"]
        })
    }

    #[test]
    fn summary_conversion_preserves_labels_duration_and_llm_fields() {
        let batch = TraceBatch::from_hits(&[summary("a", 1)], (100, 150));
        let hit = json::to_value(&batch.traces["a"]).unwrap();
        assert_eq!(
            hit,
            json::json!({
                "trace_id": "a", "start_time": 100_000, "end_time": 150_000,
                "duration": 50, "spans": [3, 1],
                "service_name": [{"service_name": "gateway", "count": 3, "duration": 40}],
                "first_event": {"service_name": "gateway", "operation_name": "request"},
                "gen_ai_usage_input_tokens": 10, "gen_ai_usage_output_tokens": 20,
                "gen_ai_usage_total_tokens": 30, "gen_ai_usage_cost": 0.5,
                "gen_ai_input_messages": json::json!([{"role": "user", "content": "hello"}]).to_string(),
                "has_input_messages": true,
                "models": ["model"],
                "gen_ai_unpriced_tokens": 12, "gen_ai_unpriced_models": ["acme-internal-llm"]
            })
        );
    }

    #[test]
    fn input_messages_are_a_bounded_preview_of_the_request() {
        let request = format!("Fix the trace list {}", "é".repeat(200_000));
        let prompt =
            json::json!([{"role": "user", "parts": [{"type": "text", "content": request}]}]);
        let mut hit = summary("a", 1);
        hit["gen_ai_input_messages"] = prompt.to_string().into();
        let batch = TraceBatch::from_hits(&[hit], (100, 150));
        let item = json::to_value(&batch.traces["a"]).unwrap();
        let preview: json::Value =
            json::from_str(item["gen_ai_input_messages"].as_str().unwrap()).unwrap();
        let expected: String = request
            .chars()
            .take(INPUT_PREVIEW_LEN)
            .chain(['…'])
            .collect();
        assert_eq!(
            preview,
            json::json!([{"role": "user", "content": expected}])
        );
        assert!(json::to_string(&item).unwrap().len() < 2_048);

        for empty in [json::json!(""), json::Value::Null] {
            let mut hit = summary("b", 1);
            hit["gen_ai_input_messages"] = empty;
            let batch = TraceBatch::from_hits(&[hit], (100, 150));
            assert_eq!(batch.traces["b"].gen_ai_input_messages, None);
        }
        let mut hit = summary("d", 1);
        let responses = json::json!([{"role": "user", "content": [{"type": "input_text", "text": "Find LCEL docs"}]}]);
        hit["gen_ai_input_messages"] = responses.to_string().into();
        let batch = TraceBatch::from_hits(&[hit], (100, 150));
        let preview = batch.traces["d"].gen_ai_input_messages.as_ref().unwrap();
        assert_eq!(
            json::from_str::<json::Value>(preview.as_str().unwrap()).unwrap(),
            json::json!([{"role": "user", "content": "Find LCEL docs"}])
        );

        let mut hit = summary("c", 1);
        hit.as_object_mut().unwrap().remove("gen_ai_input_messages");
        let batch = TraceBatch::from_hits(&[hit], (100, 150));
        let item = json::to_value(&batch.traces["c"]).unwrap();
        assert_eq!(item["gen_ai_input_messages"], json::Value::Null);
    }

    #[test]
    fn multi_service_rows_are_filled_only_into_selected_traces() {
        let mut batch = TraceBatch::from_hits(&[summary("a", 2), summary("b", 1)], (100, 150));
        assert_eq!(batch.multi_service_ids, ["a"]);
        assert_eq!(batch.multi_service_total, 2);
        batch.fill_services(vec![
            json::json!({"trace_id": "a", "service_name": "db", "svc_count": 2, "svc_duration": 20, "service_type": "database"}),
            json::json!({"trace_id": "a", "service_name": "api", "svc_count": 1, "svc_duration": 40, "service_type": ""}),
            json::json!({"trace_id": "unselected", "service_name": "other"}),
        ]);
        let services = json::to_value(&batch.traces["a"].service_name).unwrap();
        assert_eq!(
            services,
            json::json!([
                {"service_name": "db", "count": 2, "duration": 20, "service_type": "database"},
                {"service_name": "api", "count": 1, "duration": 40}
            ])
        );
        assert_eq!(batch.traces["b"].service_name.len(), 1);
    }

    #[test]
    fn conversion_widens_range_and_zeroes_count_overflow() {
        let mut hit = summary("a", 1);
        hit["span_count"] = json::json!(65_536);
        let batch = TraceBatch::from_hits(&[hit], (100, 150));
        assert_eq!(batch.range, (100, 151));
        assert_eq!(batch.traces["a"].spans[0], 0);
    }

    #[test]
    fn rows_without_trace_id_are_skipped_after_widening_the_range() {
        let batch = TraceBatch::from_hits(
            &[json::json!({"trace_start_time": 50_000, "trace_end_time": 200_000})],
            (100, 150),
        );
        assert!(batch.traces.is_empty());
        assert_eq!(batch.range, (50, 201));
    }

    #[test]
    fn final_sort_uses_computed_duration_or_span_start_time() {
        let first = summary("a", 1);
        let mut second = summary("b", 1);
        second["trace_start_time"] = json::json!(110_000);
        second["max_duration"] = json::json!(100);
        for (by_duration, ascending, expected) in [
            (false, true, ["a", "b"]),
            (false, false, ["b", "a"]),
            (true, true, ["a", "b"]),
            (true, false, ["b", "a"]),
        ] {
            let batch = TraceBatch::from_hits(&[first.clone(), second.clone()], (100, 150));
            let hits = batch.into_sorted_items(TraceSort {
                by_duration,
                ascending,
            });
            assert_eq!(
                hits.iter()
                    .map(|hit| hit.trace_id.as_str())
                    .collect::<Vec<_>>(),
                expected
            );
        }
    }

    #[test]
    fn final_sort_orders_equal_keys_by_trace_id() {
        let hits: Vec<_> = ["d", "b", "e", "a", "c"]
            .into_iter()
            .map(|id| summary(id, 1))
            .collect();
        for by_duration in [false, true] {
            for ascending in [false, true] {
                let batch = TraceBatch::from_hits(&hits, (100, 150));
                let sorted = batch.into_sorted_items(TraceSort {
                    by_duration,
                    ascending,
                });
                let ids: Vec<_> = sorted.iter().map(|hit| hit.trace_id.as_str()).collect();
                assert_eq!(ids, ["a", "b", "c", "d", "e"]);
            }
        }
    }

    #[test]
    fn first_event_carries_the_version_of_the_span_that_names_its_service() {
        let mut root = summary("r", 1);
        root["root_service_version"] = json::json!("v2.1.0");
        root["first_service_version"] = json::json!("v1.0.0");
        let mut first = summary("f", 1);
        first["root_service_name"] = json::json!("");
        first["first_service_version"] = json::json!("v1.0.0");
        let batch = TraceBatch::from_hits(&[root, first, summary("n", 1)], (100, 150));
        let event = |id: &str| json::to_value(&batch.traces[id]).unwrap()["first_event"].clone();
        assert_eq!(event("r")["o2_service_version"], "v2.1.0");
        assert_eq!(event("f")["service_name"], "api");
        assert_eq!(event("f")["o2_service_version"], "v1.0.0");
        assert!(event("n").get("o2_service_version").is_none());
    }
}
