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
    meta::{
        function::{RESULT_ARRAY_SKIP_VRL, terminate_vrl},
        search::{self, PARTIAL_ERROR_RESPONSE_MESSAGE},
        stream::StreamType,
    },
    utils::{base64, json},
};
use transform::{get_all_transform_keys, init_vrl_runtime};

pub mod cacher;
pub mod result_utils;

/// Sets the VRL a search runs, with the trailing `.` it needs, and flags SQL calling a transform.
pub(crate) async fn set_search_fn(
    org_id: &str,
    req: &mut search::Request,
    query_fn: Option<String>,
) {
    req.query.query_fn = query_fn.map(terminate_vrl);
    for fn_name in get_all_transform_keys(org_id).await {
        if req.query.sql.contains(&format!("{fn_name}(")) {
            req.query.uses_zo_fn = true;
            break;
        }
    }
}

/// Adds the partial-result notice, unless a missing stream already explains the gap.
pub(crate) fn add_partial_error_message(res: &mut search::Response) {
    if res.is_partial
        && !res
            .function_error
            .iter()
            .any(|err| err.starts_with("Stream not found"))
    {
        res.function_error
            .push(PARTIAL_ERROR_RESPONSE_MESSAGE.to_string());
    }
}

pub fn apply_vrl_to_response(
    query_fn: Option<String>,
    res: &mut config::meta::search::Response,
    org_id: &str,
    stream_name: &str,
    trace_id: &str,
) -> Vec<serde_json::Value> {
    let mut local_res = res.clone();

    local_res.hits = if let Some(query_fn) = query_fn
        && !local_res.hits.is_empty()
        && !local_res.is_partial
    {
        // compile vrl function & apply the same before returning the response
        let mut input_fn = query_fn.trim().to_string();

        let apply_over_hits = RESULT_ARRAY_SKIP_VRL.is_match(&input_fn);
        if apply_over_hits {
            input_fn = RESULT_ARRAY_SKIP_VRL.replace(&input_fn, "").to_string();
        }
        let mut runtime = init_vrl_runtime();
        let program = match transform::compile_vrl_function(&input_fn, org_id) {
            Ok(program) => {
                let registry = program
                    .config
                    .get_custom::<vector_enrichment::TableRegistry>()
                    .unwrap();
                registry.finish_load();
                Some(program)
            }
            Err(err) => {
                log::error!("[trace_id {trace_id}] search->vrl: compile err: {err:?}");
                res.function_error.push(err.to_string());
                None
            }
        };
        match program {
            Some(program) => {
                let mut vrl_errors = transform::VrlRunErrors::default();
                let out: Vec<serde_json::Value> = if apply_over_hits {
                    let row_count = local_res.hits.len();
                    let (ret_val, err) = transform::apply_vrl_fn_checked(
                        &mut runtime,
                        &config::meta::function::VRLResultResolver {
                            program: program.program.clone(),
                            fields: program.fields.clone(),
                        },
                        json::Value::Array(local_res.hits.clone()),
                        org_id,
                        &[stream_name.to_string()],
                    );
                    vrl_errors.record_rows(row_count, err);
                    match ret_val.as_array() {
                        Some(rows) => rows
                            .iter()
                            .filter_map(|v| super::flatten_vrl_result(v.clone()))
                            .collect(),
                        None => {
                            res.function_error
                                .push("the function must return an array".to_string());
                            local_res.hits.clone()
                        }
                    }
                } else {
                    local_res
                        .hits
                        .into_iter()
                        .filter_map(|hit| {
                            let (ret_val, err) = transform::apply_vrl_row_checked(
                                &mut runtime,
                                &config::meta::function::VRLResultResolver {
                                    program: program.program.clone(),
                                    fields: program.fields.clone(),
                                },
                                hit,
                                org_id,
                                &[stream_name.to_string()],
                            );
                            vrl_errors.record(err);
                            super::flatten_vrl_result(ret_val)
                        })
                        .collect()
                };
                if let Some(msg) = vrl_errors.message() {
                    log::error!("[trace_id {trace_id}] Error applying vrl function: {msg}");
                    res.function_error.push(msg);
                }
                out
            }
            None => local_res.hits,
        }
    } else {
        local_res.hits
    };
    local_res.hits
}

pub fn is_result_array_skip_vrl(vrl_fn: &str) -> bool {
    RESULT_ARRAY_SKIP_VRL.is_match(vrl_fn)
}

/// Decodes a request's `query_fn` into the per-row VRL a search runs, or else its
/// `#ResultArray#` VRL, which runs on each response's hits and stays out of the cache key.
pub fn split_query_fn(query_fn: Option<&str>) -> (Option<String>, Option<String>) {
    match query_fn.map(|v| base64::decode_url(v).unwrap_or_else(|_| v.to_string())) {
        Some(f) if is_result_array_skip_vrl(&f) => (None, Some(f)),
        row_fn => (row_fn, None),
    }
}

pub fn is_time_range_cacheable(stream_type: StreamType) -> bool {
    // Enrichment tables ignore the time range, so a cached result or aggregate plus its delta
    // repeats rows; neither the result cache nor the aggregation cache may read one.
    stream_type != StreamType::EnrichmentTables
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_time_range_caches_skip_enrichment_tables() {
        assert!(!is_time_range_cacheable(StreamType::EnrichmentTables));
        assert!(is_time_range_cacheable(StreamType::Logs));
    }

    #[test]
    fn test_apply_vrl_to_response_preserves_hits_on_compile_failure() {
        let mut response = config::meta::search::Response {
            hits: vec![json::json!({"nested": {"value": 42}})],
            ..Default::default()
        };
        let expected = response.hits.clone();
        let hits = apply_vrl_to_response(
            Some(". = [".to_string()),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert_eq!(hits, expected);
    }

    #[test]
    fn test_apply_vrl_to_response_filters_null_per_record() {
        let mut response = config::meta::search::Response {
            hits: vec![
                json::json!({"drop": true}),
                json::json!({"drop": false, "nested": {"value": 42}}),
            ],
            ..Default::default()
        };
        let hits = apply_vrl_to_response(
            Some("if .drop == true { . = null } else { del(.drop) }; .".to_string()),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert_eq!(hits, vec![json::json!({"nested_value": 42})]);
    }

    #[test]
    fn test_apply_vrl_to_response_reports_runtime_error_in_function_error() {
        let mut response = config::meta::search::Response {
            hits: vec![
                json::json!({"m": "{\"a\":1}"}),
                json::json!({"m": "not json"}),
            ],
            ..Default::default()
        };
        let hits = apply_vrl_to_response(
            Some(".x = parse_json!(.m)".to_string()),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert_eq!(hits.len(), 2);
        assert_eq!(response.function_error.len(), 1);
        assert!(
            response.function_error[0].starts_with("Query function failed on 1 of 2 rows: "),
            "{:?}",
            response.function_error
        );
    }

    #[test]
    fn test_apply_vrl_to_response_reports_compile_error_to_caller() {
        let mut response = config::meta::search::Response {
            hits: vec![json::json!({"m": "x"})],
            ..Default::default()
        };
        let hits = apply_vrl_to_response(
            Some(".x = not_a_function(.m)".to_string()),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert_eq!(hits, vec![json::json!({"m": "x"})]);
        assert_eq!(response.function_error.len(), 1);
        assert!(!response.function_error[0].is_empty());
        assert!(!response.is_partial);
    }

    #[test]
    fn test_apply_vrl_to_response_no_function_error_on_success() {
        let mut response = config::meta::search::Response {
            hits: vec![json::json!({"m": "{\"a\":1}"})],
            ..Default::default()
        };
        apply_vrl_to_response(
            Some(".x = parse_json!(.m)".to_string()),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert!(response.function_error.is_empty());
    }

    #[test]
    fn test_apply_vrl_to_response_result_array_runtime_error_fails_every_row() {
        let mut response = config::meta::search::Response {
            hits: vec![json::json!({"a": 1}), json::json!({"a": 2})],
            ..Default::default()
        };
        let hits = apply_vrl_to_response(
            Some("#ResultArray#SkipVRL#\n. = parse_json!(\"not json\")".to_string()),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert_eq!(hits, vec![json::json!({"a": 1}), json::json!({"a": 2})]);
        assert_eq!(response.function_error.len(), 1);
        assert!(
            response.function_error[0].starts_with("Query function failed on 2 of 2 rows: "),
            "{:?}",
            response.function_error
        );
    }

    #[test]
    fn test_apply_vrl_to_response_result_array_success_has_no_function_error() {
        let mut response = config::meta::search::Response {
            hits: vec![json::json!({"a": 1}), json::json!({"a": 2})],
            ..Default::default()
        };
        let hits = apply_vrl_to_response(
            Some("#ResultArray#SkipVRL#\n. = [{\"x\": 1}]".to_string()),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert_eq!(hits, vec![json::json!({"x": 1})]);
        assert!(response.function_error.is_empty());
    }

    #[test]
    fn test_apply_vrl_to_response_result_array_non_array_keeps_hits() {
        let mut response = config::meta::search::Response {
            hits: vec![json::json!({"a": 1}), json::json!({"a": 2})],
            ..Default::default()
        };
        let hits = apply_vrl_to_response(
            Some("#ResultArray#SkipVRL#\n.plain = 1".to_string()),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert_eq!(hits, vec![json::json!({"a": 1}), json::json!({"a": 2})]);
        assert_eq!(
            response.function_error,
            vec!["the function must return an array".to_string()]
        );
    }

    #[test]
    fn test_apply_vrl_to_response_filters_null_array_items() {
        let mut response = config::meta::search::Response {
            hits: vec![json::json!({"input": true})],
            ..Default::default()
        };
        let hits = apply_vrl_to_response(
            Some(
                "#ResultArray#SkipVRL#\n. = [null, {\"nested\": {\"value\": 42}}, null]"
                    .to_string(),
            ),
            &mut response,
            "default",
            "test",
            "test",
        );
        assert_eq!(hits, vec![json::json!({"nested_value": 42})]);
    }

    #[test]
    fn test_is_result_array_skip_vrl() {
        let query_fn = r#"#ResultArray#SkipVRL#
        arr1_final = []
        for_each(array!(.)) -> |index, value| {
            value.arr = {"a": 4}
            arr1_final = push(arr1_final,value)
        }
        . = arr1_final"#;
        assert!(is_result_array_skip_vrl(query_fn));
    }

    #[test]
    fn test_is_result_array_skip_vrl_no_marker() {
        let query_fn = "just a normal query";
        assert!(!is_result_array_skip_vrl(query_fn));
    }

    #[test]
    fn partial_notice_is_added_unless_a_missing_stream_explains_it() {
        let partial = |errors: &[&str]| search::Response {
            is_partial: true,
            function_error: errors.iter().map(|e| e.to_string()).collect(),
            ..Default::default()
        };
        let mut res = partial(&[]);
        add_partial_error_message(&mut res);
        assert_eq!(res.function_error, vec![PARTIAL_ERROR_RESPONSE_MESSAGE]);

        let mut res = partial(&["vrl failed"]);
        add_partial_error_message(&mut res);
        assert_eq!(
            res.function_error,
            vec!["vrl failed", PARTIAL_ERROR_RESPONSE_MESSAGE]
        );

        let mut res = partial(&["Stream not found: logs"]);
        add_partial_error_message(&mut res);
        assert_eq!(res.function_error, vec!["Stream not found: logs"]);

        let mut res = search::Response::default();
        add_partial_error_message(&mut res);
        assert!(res.function_error.is_empty());
    }
}
