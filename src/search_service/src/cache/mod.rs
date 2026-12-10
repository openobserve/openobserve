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

use config::meta::{function::RESULT_ARRAY_SKIP_VRL, stream::StreamType};

pub mod cacher;
pub mod result_utils;
pub mod rows;

/// Sets the VRL a search runs, with the trailing `.` it needs, and flags SQL calling a transform.
pub fn is_result_array_skip_vrl(vrl_fn: &str) -> bool {
    RESULT_ARRAY_SKIP_VRL.is_match(vrl_fn)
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
}
