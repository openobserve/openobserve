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

use proto::cluster_rpc;

use crate::tantivy::tokenizer::o2_token_length_limits;

pub const UNKNOWN_NAME: &str = "__o2__unknown__field__";

/// Maximum number of GROUP BY fields supported by [`IndexOptimizeMode::SimpleTopN`].
/// Four 32-bit term ordinals pack into one u128 key in the tantivy collector.
pub const MAX_SIMPLE_TOPN_FIELDS: usize = 4;

#[derive(Clone, Debug, Eq, PartialEq, Hash)]
pub enum IndexOptimizeMode {
    SimpleSelect(usize, bool),
    SimpleCount,
    /// (min_value, bucket_width, num_buckets, ts_offset)
    SimpleHistogram(i64, u64, usize, i64),
    /// (min_value, max_value, bucket_width, ts_offset, breakdown_field)
    SimpleMultiHistogram(i64, i64, u64, i64, String),
    SimpleTopN(Vec<String>, usize, bool),
    SimpleDistinct(String, usize, bool),
}

impl IndexOptimizeMode {
    /// Stream fields whose index data besides the fields of the index condition.
    pub fn referenced_fields(&self) -> Vec<String> {
        match self {
            IndexOptimizeMode::SimpleTopN(fields, ..) => fields.clone(),
            IndexOptimizeMode::SimpleDistinct(field, ..) => vec![field.clone()],
            IndexOptimizeMode::SimpleMultiHistogram(.., field) => vec![field.clone()],
            IndexOptimizeMode::SimpleSelect(..)
            | IndexOptimizeMode::SimpleCount
            | IndexOptimizeMode::SimpleHistogram(..) => vec![],
        }
    }

    /// Whether the index answers the whole aggregate instead of selecting rows.
    pub fn is_aggregate(&self) -> bool {
        !matches!(self, IndexOptimizeMode::SimpleSelect(..))
    }

    pub fn to_rule_string(&self) -> String {
        match self {
            IndexOptimizeMode::SimpleSelect(limit, ascend) => format!("s(l:{limit},a:{ascend})"),
            IndexOptimizeMode::SimpleCount => "c".to_string(),
            IndexOptimizeMode::SimpleHistogram(min_value, bucket_width, num_buckets, ts_offset) => {
                format!("h(m:{min_value},b:{bucket_width},n:{num_buckets},o:{ts_offset})")
            }
            IndexOptimizeMode::SimpleMultiHistogram(
                min_value,
                max_value,
                bucket_width,
                ts_offset,
                field,
            ) => {
                format!("mh(m:{min_value},x:{max_value},b:{bucket_width},o:{ts_offset},f:{field})")
            }
            IndexOptimizeMode::SimpleTopN(fields, limit, ascend) => {
                let fields_str = fields.join(",");
                format!("t(f:{fields_str},l:{limit},a:{ascend})")
            }
            IndexOptimizeMode::SimpleDistinct(field, limit, ascend) => {
                format!("d(f:{field},l:{limit},a:{ascend})")
            }
        }
    }
}

impl std::fmt::Display for IndexOptimizeMode {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            IndexOptimizeMode::SimpleSelect(limit, ascend) => {
                write!(f, "select(limit: {limit}, ascend: {ascend})")
            }
            IndexOptimizeMode::SimpleCount => write!(f, "count"),
            IndexOptimizeMode::SimpleHistogram(min_value, bucket_width, num_buckets, ts_offset) => {
                write!(
                    f,
                    "histogram(min_value: {min_value}, bucket_width: {bucket_width}, num_buckets: {num_buckets}, ts_offset: {ts_offset})"
                )
            }
            IndexOptimizeMode::SimpleMultiHistogram(
                min_value,
                max_value,
                bucket_width,
                ts_offset,
                field,
            ) => {
                write!(
                    f,
                    "multi_histogram(min_value: {min_value}, max_value: {max_value}, bucket_width: {bucket_width}, ts_offset: {ts_offset}, field: {field})"
                )
            }
            IndexOptimizeMode::SimpleTopN(fields, limit, ascend) => {
                let fields_str = fields.join(", ");
                write!(
                    f,
                    "topn(fields: [{fields_str}], limit: {limit}, ascend: {ascend})"
                )
            }
            IndexOptimizeMode::SimpleDistinct(field, limit, ascend) => {
                write!(
                    f,
                    "distinct(field: {field}, limit: {limit}, ascend: {ascend})"
                )
            }
        }
    }
}

impl From<cluster_rpc::IdxOptimizeMode> for IndexOptimizeMode {
    fn from(cluster_rpc_mode: cluster_rpc::IdxOptimizeMode) -> Self {
        match cluster_rpc_mode.mode {
            Some(cluster_rpc::idx_optimize_mode::Mode::SimpleTopn(select)) => {
                IndexOptimizeMode::SimpleTopN(select.fields, select.limit as usize, select.asc)
            }
            Some(cluster_rpc::idx_optimize_mode::Mode::SimpleDistinct(select)) => {
                IndexOptimizeMode::SimpleDistinct(select.field, select.limit as usize, select.asc)
            }
            None => panic!("Invalid IndexOptimizeMode"),
        }
    }
}

impl From<IndexOptimizeMode> for cluster_rpc::IdxOptimizeMode {
    fn from(mode: IndexOptimizeMode) -> Self {
        match mode {
            IndexOptimizeMode::SimpleTopN(fields, limit, asc) => cluster_rpc::IdxOptimizeMode {
                mode: Some(cluster_rpc::idx_optimize_mode::Mode::SimpleTopn(
                    cluster_rpc::SimpleTopN {
                        fields,
                        limit: limit as u32,
                        asc,
                    },
                )),
            },
            IndexOptimizeMode::SimpleDistinct(field, limit, asc) => cluster_rpc::IdxOptimizeMode {
                mode: Some(cluster_rpc::idx_optimize_mode::Mode::SimpleDistinct(
                    cluster_rpc::SimpleDistinct {
                        field,
                        limit: limit as u32,
                        asc,
                    },
                )),
            },
            other => panic!("Invalid IndexOptimizeMode: {other:?}"),
        }
    }
}

/// Returns `x` of a `%x%` LIKE pattern when `x` holds no LIKE wildcard or escape.
pub fn like_substring(pattern: &str) -> Option<&str> {
    let term = pattern.strip_prefix('%')?.strip_suffix('%')?;
    (!term.is_empty() && !term.contains(['%', '_', '\\'])).then_some(term)
}

/// Returns `x` of a `%x%` LIKE pattern when `x` is one alphanumeric token the tokenizer indexes.
pub fn like_contains_term(pattern: &str) -> Option<&str> {
    let term = like_substring(pattern)?;
    let (min_len, max_len) = o2_token_length_limits();
    (is_alphanumeric(term) && (min_len..max_len).contains(&term.len())).then_some(term)
}

pub fn is_alphanumeric(s: &str) -> bool {
    s.chars().all(|c| c.is_ascii_alphanumeric())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_alphanumeric() {
        assert!(is_alphanumeric("123"));
        assert!(is_alphanumeric("123abc"));
        assert!(!is_alphanumeric("123 abc"));
        assert!(!is_alphanumeric("123 abc 123"));
    }

    #[test]
    fn test_like_substring() {
        assert_eq!(like_substring("%auth-gw%"), Some("auth-gw"));
        assert_eq!(like_substring("%a%"), Some("a"));
        assert_eq!(like_substring("%a b/é%"), Some("a b/é"));
        assert_eq!(like_substring("%%"), None);
        assert_eq!(like_substring("%"), None);
        assert_eq!(like_substring("auth%"), None);
        assert_eq!(like_substring("%auth"), None);
        assert_eq!(like_substring("%au_th%"), None);
        assert_eq!(like_substring("%au%th%"), None);
        assert_eq!(like_substring(r"%au\%th%"), None);
    }

    #[test]
    fn test_like_contains_term() {
        assert_eq!(like_contains_term("%error%"), Some("error"));
        assert_eq!(like_contains_term("%Err42%"), Some("Err42"));
        assert_eq!(
            like_contains_term(&format!("%{}%", "a".repeat(63))).map(str::len),
            Some(63)
        );
        assert_eq!(like_contains_term(&format!("%{}%", "a".repeat(64))), None);
        assert_eq!(like_contains_term("%e%"), None);
        assert_eq!(like_contains_term("error"), None);
        assert_eq!(like_contains_term("%err or%"), None);
        assert_eq!(like_contains_term("%erré%"), None);
    }

    #[test]
    fn test_referenced_fields() {
        assert!(
            IndexOptimizeMode::SimpleCount
                .referenced_fields()
                .is_empty()
        );
        assert!(
            IndexOptimizeMode::SimpleHistogram(0, 10, 5, 0)
                .referenced_fields()
                .is_empty()
        );
        assert!(
            IndexOptimizeMode::SimpleSelect(10, true)
                .referenced_fields()
                .is_empty()
        );
        assert_eq!(
            IndexOptimizeMode::SimpleTopN(vec!["svc".to_string()], 10, true).referenced_fields(),
            vec!["svc".to_string()]
        );
        assert_eq!(
            IndexOptimizeMode::SimpleTopN(vec!["a".to_string(), "b".to_string()], 10, true)
                .referenced_fields(),
            vec!["a".to_string(), "b".to_string()]
        );
        assert_eq!(
            IndexOptimizeMode::SimpleMultiHistogram(0, 1000, 10, 0, "level".to_string())
                .referenced_fields(),
            vec!["level".to_string()]
        );
        assert_eq!(
            IndexOptimizeMode::SimpleDistinct("uid".to_string(), 10, true).referenced_fields(),
            vec!["uid".to_string()]
        );
    }

    #[test]
    fn test_to_rule_string_all_variants() {
        assert_eq!(
            IndexOptimizeMode::SimpleSelect(100, true).to_rule_string(),
            "s(l:100,a:true)"
        );
        assert_eq!(
            IndexOptimizeMode::SimpleSelect(50, false).to_rule_string(),
            "s(l:50,a:false)"
        );
        assert_eq!(IndexOptimizeMode::SimpleCount.to_rule_string(), "c");
        assert_eq!(
            IndexOptimizeMode::SimpleHistogram(0, 10, 5, 0).to_rule_string(),
            "h(m:0,b:10,n:5,o:0)"
        );
        assert_eq!(
            IndexOptimizeMode::SimpleHistogram(-100, 25, 20, 0).to_rule_string(),
            "h(m:-100,b:25,n:20,o:0)"
        );
        assert_eq!(
            IndexOptimizeMode::SimpleMultiHistogram(0, 1000, 10, 0, "level".to_string())
                .to_rule_string(),
            "mh(m:0,x:1000,b:10,o:0,f:level)"
        );
        assert_eq!(
            IndexOptimizeMode::SimpleTopN(vec!["cpu".to_string()], 10, true).to_rule_string(),
            "t(f:cpu,l:10,a:true)"
        );
        assert_eq!(
            IndexOptimizeMode::SimpleTopN(vec!["mem".to_string()], 5, false).to_rule_string(),
            "t(f:mem,l:5,a:false)"
        );
        assert_eq!(
            IndexOptimizeMode::SimpleDistinct("uid".to_string(), 100, true).to_rule_string(),
            "d(f:uid,l:100,a:true)"
        );
        assert_eq!(
            IndexOptimizeMode::SimpleDistinct("sid".to_string(), 25, false).to_rule_string(),
            "d(f:sid,l:25,a:false)"
        );
    }

    #[test]
    #[should_panic(expected = "Invalid IndexOptimizeMode")]
    fn test_to_rpc_simple_select_panics() {
        let _: cluster_rpc::IdxOptimizeMode = IndexOptimizeMode::SimpleSelect(10, true).into();
    }

    #[test]
    #[should_panic(expected = "Invalid IndexOptimizeMode")]
    fn test_to_rpc_simple_count_panics() {
        let _: cluster_rpc::IdxOptimizeMode = IndexOptimizeMode::SimpleCount.into();
    }

    #[test]
    #[should_panic(expected = "Invalid IndexOptimizeMode")]
    fn test_to_rpc_simple_histogram_panics() {
        let _: cluster_rpc::IdxOptimizeMode =
            IndexOptimizeMode::SimpleHistogram(0, 10, 5, 0).into();
    }

    #[test]
    fn test_index_optimize_mode_display_formatting() {
        // Test all Display implementations for each variant
        let test_cases = [
            (
                IndexOptimizeMode::SimpleSelect(100, true),
                "select(limit: 100, ascend: true)",
            ),
            (
                IndexOptimizeMode::SimpleSelect(50, false),
                "select(limit: 50, ascend: false)",
            ),
            (IndexOptimizeMode::SimpleCount, "count"),
            (
                IndexOptimizeMode::SimpleHistogram(0, 10, 5, 0),
                "histogram(min_value: 0, bucket_width: 10, num_buckets: 5, ts_offset: 0)",
            ),
            (
                IndexOptimizeMode::SimpleHistogram(-100, 25, 20, 0),
                "histogram(min_value: -100, bucket_width: 25, num_buckets: 20, ts_offset: 0)",
            ),
            (
                IndexOptimizeMode::SimpleMultiHistogram(0, 1000, 10, 0, "level".to_string()),
                "multi_histogram(min_value: 0, max_value: 1000, bucket_width: 10, ts_offset: 0, field: level)",
            ),
            (
                IndexOptimizeMode::SimpleTopN(vec!["cpu_usage".to_string()], 10, true),
                "topn(fields: [cpu_usage], limit: 10, ascend: true)",
            ),
            (
                IndexOptimizeMode::SimpleTopN(vec!["memory_usage".to_string()], 5, false),
                "topn(fields: [memory_usage], limit: 5, ascend: false)",
            ),
            (
                IndexOptimizeMode::SimpleDistinct("user_id".to_string(), 100, true),
                "distinct(field: user_id, limit: 100, ascend: true)",
            ),
            (
                IndexOptimizeMode::SimpleDistinct("session_id".to_string(), 25, false),
                "distinct(field: session_id, limit: 25, ascend: false)",
            ),
        ];

        for (mode, expected) in test_cases {
            assert_eq!(mode.to_string(), expected);
        }
    }

    #[test]
    fn test_from_cluster_rpc_to_index_optimize_mode() {
        // Test conversion from cluster_rpc::IdxOptimizeMode to IndexOptimizeMode
        use cluster_rpc::{IdxOptimizeMode, SimpleDistinct, SimpleTopN, idx_optimize_mode::Mode};

        let test_cases = [
            (
                IdxOptimizeMode {
                    mode: Some(Mode::SimpleTopn(SimpleTopN {
                        fields: vec!["cpu_usage".to_string()],
                        limit: 10,
                        asc: true,
                    })),
                },
                IndexOptimizeMode::SimpleTopN(vec!["cpu_usage".to_string()], 10, true),
            ),
            (
                IdxOptimizeMode {
                    mode: Some(Mode::SimpleTopn(SimpleTopN {
                        fields: vec!["memory_usage".to_string()],
                        limit: 5,
                        asc: false,
                    })),
                },
                IndexOptimizeMode::SimpleTopN(vec!["memory_usage".to_string()], 5, false),
            ),
            (
                IdxOptimizeMode {
                    mode: Some(Mode::SimpleDistinct(SimpleDistinct {
                        field: "user_id".to_string(),
                        limit: 100,
                        asc: true,
                    })),
                },
                IndexOptimizeMode::SimpleDistinct("user_id".to_string(), 100, true),
            ),
            (
                IdxOptimizeMode {
                    mode: Some(Mode::SimpleDistinct(SimpleDistinct {
                        field: "session_id".to_string(),
                        limit: 25,
                        asc: false,
                    })),
                },
                IndexOptimizeMode::SimpleDistinct("session_id".to_string(), 25, false),
            ),
        ];

        for (cluster_rpc_mode, expected) in test_cases {
            let result: IndexOptimizeMode = cluster_rpc_mode.into();
            assert_eq!(result, expected);
        }
    }

    #[test]
    fn test_from_index_optimize_mode_to_cluster_rpc() {
        // Test conversion from IndexOptimizeMode to cluster_rpc::IdxOptimizeMode
        use cluster_rpc::{IdxOptimizeMode, SimpleDistinct, SimpleTopN, idx_optimize_mode::Mode};

        let test_cases = [
            (
                IndexOptimizeMode::SimpleTopN(vec!["cpu_usage".to_string()], 10, true),
                IdxOptimizeMode {
                    mode: Some(Mode::SimpleTopn(SimpleTopN {
                        fields: vec!["cpu_usage".to_string()],
                        limit: 10,
                        asc: true,
                    })),
                },
            ),
            (
                IndexOptimizeMode::SimpleTopN(vec!["memory_usage".to_string()], 5, false),
                IdxOptimizeMode {
                    mode: Some(Mode::SimpleTopn(SimpleTopN {
                        fields: vec!["memory_usage".to_string()],
                        limit: 5,
                        asc: false,
                    })),
                },
            ),
            (
                IndexOptimizeMode::SimpleDistinct("user_id".to_string(), 100, true),
                IdxOptimizeMode {
                    mode: Some(Mode::SimpleDistinct(SimpleDistinct {
                        field: "user_id".to_string(),
                        limit: 100,
                        asc: true,
                    })),
                },
            ),
            (
                IndexOptimizeMode::SimpleDistinct("session_id".to_string(), 25, false),
                IdxOptimizeMode {
                    mode: Some(Mode::SimpleDistinct(SimpleDistinct {
                        field: "session_id".to_string(),
                        limit: 25,
                        asc: false,
                    })),
                },
            ),
        ];

        for (mode, expected) in test_cases {
            let result: IdxOptimizeMode = mode.into();
            assert_eq!(result, expected);
        }
    }

    #[test]
    fn test_round_trip_conversions() {
        // Test that converting from IndexOptimizeMode to cluster_rpc and back preserves the
        // original
        let test_modes = [
            IndexOptimizeMode::SimpleTopN(vec!["cpu_usage".to_string()], 10, true),
            IndexOptimizeMode::SimpleTopN(vec!["memory_usage".to_string()], 5, false),
            // multi-field round-trips through the repeated fields
            IndexOptimizeMode::SimpleTopN(
                vec!["cpu_usage".to_string(), "memory_usage".to_string()],
                10,
                false,
            ),
            IndexOptimizeMode::SimpleDistinct("user_id".to_string(), 100, true),
            IndexOptimizeMode::SimpleDistinct("session_id".to_string(), 25, false),
        ];

        for original_mode in test_modes {
            let cluster_rpc_mode: cluster_rpc::IdxOptimizeMode = original_mode.clone().into();
            let converted_back: IndexOptimizeMode = cluster_rpc_mode.into();
            assert_eq!(original_mode, converted_back);
        }
    }

    #[test]
    #[should_panic(expected = "Invalid IndexOptimizeMode")]
    fn test_invalid_cluster_rpc_mode_panics() {
        // Test that converting from an invalid cluster_rpc mode panics
        let invalid_mode = cluster_rpc::IdxOptimizeMode { mode: None };
        let _: IndexOptimizeMode = invalid_mode.into();
    }

    #[test]
    fn test_edge_cases_and_boundaries() {
        // Test edge cases and boundary values
        let edge_cases = [
            // Zero values
            IndexOptimizeMode::SimpleTopN(vec!["".to_string()], 0, false),
            IndexOptimizeMode::SimpleDistinct("".to_string(), 0, true),
            // Large values (using u32::MAX to avoid overflow in conversion)
            IndexOptimizeMode::SimpleTopN(
                vec!["very_long_field_name_that_might_exceed_normal_lengths".to_string()],
                u32::MAX as usize,
                true,
            ),
            IndexOptimizeMode::SimpleDistinct(
                "another_very_long_field_name".to_string(),
                u32::MAX as usize,
                false,
            ),
        ];

        for mode in edge_cases {
            // Test that Display doesn't panic
            let display_str = mode.to_string();
            assert!(!display_str.is_empty());

            // Test that conversion to cluster_rpc doesn't panic
            let cluster_rpc_mode: cluster_rpc::IdxOptimizeMode = mode.clone().into();
            assert!(cluster_rpc_mode.mode.is_some());

            // Test round-trip conversion
            let converted_back: IndexOptimizeMode = cluster_rpc_mode.into();
            assert_eq!(mode, converted_back);
        }
    }
}
