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
    utils::base64,
};
use transform::get_all_transform_keys;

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
