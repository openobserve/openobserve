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

//! The VRL a search runs on its result rows: per row, or once over all of a chunk's rows.

use config::{
    meta::{
        function::{RESULT_ARRAY, RESULT_ARRAY_SKIP_VRL, VRLResultResolver, terminate_vrl},
        search::Response,
    },
    utils::{base64, json},
};
use infra::errors::Error;
use vector_enrichment::TableRegistry;

/// A request's VRL, which the engine runs on each chunk after the sort and before the page cut.
pub(crate) struct SearchVrl {
    vrl: String,
    result_array: bool,
    org_id: String,
    stream_names: Vec<String>,
}

impl SearchVrl {
    /// Reads a request's VRL, base64 or plain; none when it is empty.
    pub(crate) fn new(
        query_fn: Option<&str>,
        org_id: &str,
        stream_names: Vec<String>,
    ) -> Option<Self> {
        let vrl = query_fn.map(decode)?;
        if vrl.trim().is_empty() {
            return None;
        }

        // A SkipVRL script returns its last expression, so a trailing `.` would replace its result.
        let vrl = if RESULT_ARRAY_SKIP_VRL.is_match(&vrl) {
            vrl
        } else {
            terminate_vrl(vrl)
        };
        Some(Self {
            result_array: RESULT_ARRAY.is_match(vrl.trim()),
            vrl,
            org_id: org_id.to_string(),
            stream_names,
        })
    }

    /// Fails when an array VRL returns no array, so no caller takes the rows it left as its output.
    pub(crate) fn apply(&self, res: &mut Response, trace_id: &str) -> Result<(), Error> {
        if !self.result_array {
            self.apply_rows(res, trace_id);
            return Ok(());
        }

        // Runs on a chunk cut short too: its caller keeps partial rows, so they must be in its
        // shape. A row VRL also sees only the first stream as `%stream_name`.
        let stream = self.stream_names.first().map_or("", String::as_str);
        apply_result_array_vrl(res, &self.vrl, &self.org_id, stream, trace_id)
    }

    fn apply_rows(&self, res: &mut Response, trace_id: &str) {
        if res.hits.is_empty() {
            return;
        }

        let resolver = match compile(&self.vrl, &self.org_id) {
            Ok(resolver) => resolver,
            Err(err) => {
                log::error!("[trace_id {trace_id}] search->vrl: compile err: {err}");
                res.function_error.push(err);
                return;
            }
        };

        let hits = std::mem::take(&mut res.hits);
        let (rows, error) = apply_rows(&resolver, hits, &self.org_id, &self.stream_names);
        if let Some(msg) = error {
            log::error!("[trace_id {trace_id}] Error applying vrl function: {msg}");
            res.function_error.push(msg);
        }
        res.hits = rows;
    }
}

/// Compiles a post-search VRL and loads the enrichment tables it reads.
pub(crate) fn compile(vrl: &str, org_id: &str) -> Result<VRLResultResolver, String> {
    let program = transform::compile_vrl_function(vrl, org_id).map_err(|e| e.to_string())?;
    let registry = program.config.get_custom::<TableRegistry>().unwrap();
    registry.finish_load();
    Ok(VRLResultResolver {
        program: program.program,
        fields: program.fields,
    })
}

/// Whether a request's VRL, base64 or plain, runs once over the whole result as one array.
pub(crate) fn is_result_array(query_fn: Option<&str>) -> bool {
    query_fn.is_some_and(|v| RESULT_ARRAY.is_match(decode(v).trim()))
}

/// Whether the VRL is marked `#ResultArray#SkipVRL#`, so it runs on the whole result, not per row.
pub fn is_result_array_skip_vrl(vrl_fn: &str) -> bool {
    RESULT_ARRAY_SKIP_VRL.is_match(vrl_fn)
}

/// Runs a `#ResultArray#` VRL over a chunk's hits as one array; a compile or runtime failure keeps
/// the hits and is reported in the chunk's function errors.
pub(crate) fn apply_result_array_vrl(
    res: &mut Response,
    vrl: &str,
    org_id: &str,
    stream_name: &str,
    trace_id: &str,
) -> Result<(), Error> {
    if res.hits.is_empty() {
        return Ok(());
    }

    let vrl = RESULT_ARRAY_SKIP_VRL.replace(vrl.trim(), "");
    let resolver = match compile(&vrl, org_id) {
        Ok(resolver) => resolver,
        Err(err) => {
            log::error!("[trace_id {trace_id}] search->vrl: compile err: {err}");
            res.function_error.push(err);
            return Ok(());
        }
    };

    let input = json::Value::Array(res.hits.clone());
    let (ret_val, error) = apply_array(&resolver, input, res.hits.len(), org_id, stream_name);
    if let Some(msg) = error {
        log::error!("[trace_id {trace_id}] Error applying vrl function: {msg}");
        res.function_error.push(msg);
    }

    let json::Value::Array(rows) = ret_val else {
        return Err(Error::Message(
            "the function must return an array".to_string(),
        ));
    };
    res.hits = rows.into_iter().filter_map(flatten_vrl_result).collect();
    Ok(())
}

/// Runs a VRL once over `input`, which holds `rows` rows; a failure fails all of them.
pub(crate) fn apply_array(
    resolver: &VRLResultResolver,
    input: json::Value,
    rows: usize,
    org_id: &str,
    stream_name: &str,
) -> (json::Value, Option<String>) {
    let mut runtime = transform::init_vrl_runtime();
    let (ret, err) = transform::apply_vrl_fn_checked(
        &mut runtime,
        resolver,
        input,
        org_id,
        &[stream_name.to_string()],
    );
    let mut errors = transform::VrlRunErrors::default();
    errors.record_rows(rows, err);
    (ret, errors.message())
}

/// Runs a VRL on each row, keeping the rows that stay objects, flattened.
pub(crate) fn apply_rows(
    resolver: &VRLResultResolver,
    rows: impl IntoIterator<Item = json::Value>,
    org_id: &str,
    stream_names: &[String],
) -> (Vec<json::Value>, Option<String>) {
    let mut runtime = transform::init_vrl_runtime();
    let mut errors = transform::VrlRunErrors::default();
    let rows = rows
        .into_iter()
        .filter_map(|row| {
            let (ret, err) =
                transform::apply_vrl_row_checked(&mut runtime, resolver, row, org_id, stream_names);
            errors.record(err);
            flatten_vrl_result(ret)
        })
        .collect();
    (rows, errors.message())
}

/// Keeps only the objects a VRL returned; a scalar or a nested array is no row.
pub(crate) fn flatten_vrl_result(value: json::Value) -> Option<json::Value> {
    value
        .is_object()
        .then(|| config::utils::flatten::flatten(value).ok())
        .flatten()
}

fn decode(query_fn: &str) -> String {
    base64::decode_url(query_fn).unwrap_or_else(|_| query_fn.to_string())
}

#[cfg(test)]
mod tests {
    use config::{meta::search::Response, utils::json};

    use super::{
        SearchVrl, apply_result_array_vrl, apply_rows, compile, flatten_vrl_result,
        is_result_array, is_result_array_skip_vrl,
    };

    fn run(vrl: &str, hits: Vec<json::Value>) -> Response {
        let mut res = Response {
            hits,
            ..Default::default()
        };
        apply_result_array_vrl(&mut res, vrl, "default", "test", "t").unwrap();
        res
    }

    #[test]
    fn a_non_object_item_is_dropped_instead_of_panicking() {
        let res = run(
            "#ResultArray#SkipVRL#\n. = [1, \"a\", {\"b\": 2}]",
            vec![json::json!({"a": 1})],
        );
        assert_eq!(res.hits, vec![json::json!({"b": 2})]);
    }

    #[test]
    fn a_compile_failure_keeps_the_hits_and_reports_the_error() {
        let res = run("#ResultArray#SkipVRL#\n. = [", vec![json::json!({"a": 1})]);
        assert_eq!(res.hits, vec![json::json!({"a": 1})]);
        assert_eq!(res.function_error.len(), 1);
        assert!(!res.is_partial);
    }

    #[test]
    fn a_runtime_error_fails_every_row() {
        let hits = vec![json::json!({"a": 1}), json::json!({"a": 2})];
        let res = run(
            "#ResultArray#SkipVRL#\n. = parse_json!(\"not json\")",
            hits.clone(),
        );
        assert_eq!(res.hits, hits);
        assert!(
            res.function_error[0].starts_with("Query function failed on 2 of 2 rows: "),
            "{:?}",
            res.function_error
        );
    }

    #[test]
    fn a_returned_array_replaces_the_hits_without_its_nulls() {
        let res = run(
            "#ResultArray#SkipVRL#\n. = [null, {\"nested\": {\"value\": 42}}, null]",
            vec![json::json!({"input": true})],
        );
        assert_eq!(res.hits, vec![json::json!({"nested_value": 42})]);
        assert!(res.function_error.is_empty());
    }

    #[test]
    fn a_non_array_result_fails_the_search() {
        let mut res = Response {
            hits: vec![json::json!({"a": 1})],
            ..Default::default()
        };
        let vrl = "#ResultArray#\n.plain = 1\n.";
        let err = apply_result_array_vrl(&mut res, vrl, "default", "test", "t").unwrap_err();
        assert!(
            err.to_string()
                .contains("the function must return an array")
        );
    }

    #[test]
    fn a_row_vrl_drops_the_rows_it_aborts_or_turns_into_non_objects() {
        let vrl = "if .a == 2 { abort }\nif .a == 3 { . = 1 }\n.";
        let resolver = compile(vrl, "default").unwrap();
        let rows = (1..=4).map(|a| json::json!({"a": a, "n": {"v": a}}));
        let (rows, error) = apply_rows(&resolver, rows, "default", &["test".to_string()]);
        assert_eq!(
            rows,
            vec![
                json::json!({"a": 1, "n_v": 1}),
                json::json!({"a": 4, "n_v": 4}),
            ]
        );
        assert_eq!(error, None);
    }

    #[test]
    fn test_flatten_vrl_result_filters_null_and_preserves_nested_records() {
        assert_eq!(flatten_vrl_result(json::Value::Null), None);
        assert_eq!(flatten_vrl_result(json::json!(1)), None);
        assert_eq!(flatten_vrl_result(json::json!(["a"])), None);
        assert_eq!(
            flatten_vrl_result(json::json!({"nested": {"value": 42}})),
            Some(json::json!({"nested_value": 42}))
        );
        let values = vec![
            json::Value::Null,
            json::json!({"nested": {"value": 42}}),
            json::Value::Null,
        ];
        assert_eq!(
            values
                .into_iter()
                .filter_map(flatten_vrl_result)
                .collect::<Vec<_>>(),
            vec![json::json!({"nested_value": 42})]
        );
    }

    #[test]
    fn a_search_vrl_reads_base64_or_plain_and_runs_an_array_vrl_on_a_cut_short_chunk() {
        assert!(SearchVrl::new(Some("  "), "default", vec![]).is_none());
        assert!(SearchVrl::new(None, "default", vec![]).is_none());

        let row = SearchVrl::new(Some(".b = 1"), "default", vec!["s".to_string()]).unwrap();
        let mut res = Response {
            hits: vec![json::json!({"a": 1})],
            ..Default::default()
        };
        row.apply(&mut res, "t").unwrap();
        assert_eq!(res.hits, vec![json::json!({"a": 1, "b": 1})]);

        let encoded = config::utils::base64::encode_url("#ResultArray#\n. = []");
        let array = SearchVrl::new(Some(&encoded), "default", vec!["s".to_string()]).unwrap();
        let mut cut_short = Response {
            hits: vec![json::json!({"a": 1})],
            is_partial: true,
            ..Default::default()
        };
        array.apply(&mut cut_short, "t").unwrap();
        assert!(cut_short.hits.is_empty());
    }

    #[test]
    fn an_array_vrl_returns_its_last_expression_and_sees_the_first_stream() {
        let streams = vec!["a".to_string(), "b".to_string()];
        let skip = SearchVrl::new(
            Some("#ResultArray#SkipVRL#\n[{\"x\": 1}]"),
            "o",
            streams.clone(),
        );
        let mut res = Response {
            hits: vec![json::json!({"a": 1})],
            ..Default::default()
        };
        skip.unwrap().apply(&mut res, "t").unwrap();
        assert_eq!(res.hits, vec![json::json!({"x": 1})]);

        let named = SearchVrl::new(
            Some("#ResultArray#\n. = [{\"s\": %stream_name}]"),
            "o",
            streams,
        );
        named.unwrap().apply(&mut res, "t").unwrap();
        assert_eq!(res.hits, vec![json::json!({"s": "a"})]);
    }

    #[test]
    fn test_is_result_array_skip_vrl() {
        assert!(is_result_array_skip_vrl(
            "#ResultArray#SkipVRL#\n. = array!(.)"
        ));
        assert!(!is_result_array_skip_vrl("just a normal query"));
    }

    #[test]
    fn is_result_array_reads_base64_or_plain() {
        let array = "#ResultArray#\n. = []";
        assert!(is_result_array(Some(array)));
        assert!(is_result_array(Some(&config::utils::base64::encode_url(
            array
        ))));
        assert!(!is_result_array(Some(".a = 1")));
        assert!(!is_result_array(None));
    }
}
