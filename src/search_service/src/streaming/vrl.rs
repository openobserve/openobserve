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

//! The VRL a streaming search runs on its results after the search, not inside it.

use config::{
    meta::{
        function::{RESULT_ARRAY_SKIP_VRL, VRLResultResolver},
        search::Response,
    },
    utils::json,
};
use vector_enrichment::TableRegistry;

/// Compiles a post-search VRL and loads the enrichment tables it reads.
pub(super) fn compile(vrl: &str, org_id: &str) -> Result<VRLResultResolver, String> {
    let program = transform::compile_vrl_function(vrl, org_id).map_err(|e| e.to_string())?;
    let registry = program.config.get_custom::<TableRegistry>().unwrap();
    registry.finish_load();
    Ok(VRLResultResolver {
        program: program.program,
        fields: program.fields,
    })
}

/// Runs a `#ResultArray#` VRL over a chunk's hits as one array; a failure keeps the hits and is
/// reported in the chunk's function errors.
pub(super) fn apply_result_array_vrl(
    res: &mut Response,
    vrl: &str,
    org_id: &str,
    stream_name: &str,
    trace_id: &str,
) {
    // A partial chunk is cut short, so a VRL over all its rows would see only some of them.
    if res.hits.is_empty() || res.is_partial {
        return;
    }

    let vrl = RESULT_ARRAY_SKIP_VRL.replace(vrl.trim(), "");
    let resolver = match compile(&vrl, org_id) {
        Ok(resolver) => resolver,
        Err(err) => {
            log::error!("[trace_id {trace_id}] search->vrl: compile err: {err}");
            res.function_error.push(err);
            return;
        }
    };

    let row_count = res.hits.len();
    let mut runtime = transform::init_vrl_runtime();
    let (ret_val, err) = transform::apply_vrl_fn_checked(
        &mut runtime,
        &resolver,
        json::Value::Array(res.hits.clone()),
        org_id,
        &[stream_name.to_string()],
    );
    let mut vrl_errors = transform::VrlRunErrors::default();
    vrl_errors.record_rows(row_count, err);
    if let Some(msg) = vrl_errors.message() {
        log::error!("[trace_id {trace_id}] Error applying vrl function: {msg}");
        res.function_error.push(msg);
    }

    match ret_val {
        json::Value::Array(rows) => {
            res.hits = rows
                .into_iter()
                .filter_map(crate::flatten_vrl_result)
                .collect();
        }
        _ => res
            .function_error
            .push("the function must return an array".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use config::{meta::search::Response, utils::json};

    use super::apply_result_array_vrl;

    fn run(vrl: &str, hits: Vec<json::Value>) -> Response {
        let mut res = Response {
            hits,
            ..Default::default()
        };
        apply_result_array_vrl(&mut res, vrl, "default", "test", "t");
        res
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
    fn a_non_array_result_keeps_the_hits() {
        let hits = vec![json::json!({"a": 1}), json::json!({"a": 2})];
        let res = run("#ResultArray#SkipVRL#\n.plain = 1", hits.clone());
        assert_eq!(res.hits, hits);
        assert_eq!(
            res.function_error,
            vec!["the function must return an array".to_string()]
        );
    }

    #[test]
    fn a_partial_chunk_is_left_alone() {
        let mut res = Response {
            hits: vec![json::json!({"a": 1})],
            is_partial: true,
            ..Default::default()
        };
        apply_result_array_vrl(
            &mut res,
            "#ResultArray#SkipVRL#\n. = []",
            "default",
            "s",
            "t",
        );
        assert_eq!(res.hits.len(), 1);
    }
}
