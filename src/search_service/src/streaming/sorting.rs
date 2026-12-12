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

use std::cmp::Ordering;

use config::{
    meta::{search::Response, sql::OrderBy},
    utils::json::Value,
};

/// Sorts a chunk the SQL leaves unordered: by the caller's fallback column, else newest first by
/// the histogram column, else by the first string column, else by the first numeric column.
pub(crate) fn sort_unordered_chunk(
    res: &mut Response,
    fallback_order_by_col: Option<&str>,
    histogram_col: Option<&str>,
) {
    if res.order_by.is_some() {
        return;
    }
    let Some(row) = res.hits.first().and_then(Value::as_object) else {
        return;
    };

    let column_named = |name: Option<&str>| {
        name.and_then(|name| row.keys().find(|k| k.eq_ignore_ascii_case(name)))
            .cloned()
    };
    let fallback = column_named(fallback_order_by_col);
    let histogram = column_named(histogram_col);
    if let Some(col) = fallback {
        let is_string = row.get(&col).is_none_or(|v| !v.is_number());
        sort_by_column(res, &col, is_string);
        res.order_by = Some(OrderBy::Desc);
        res.order_by_metadata.push((col, OrderBy::Desc));
        return;
    }
    if let Some(col) = histogram {
        let is_string = row.get(&col).is_none_or(|v| !v.is_number());
        res.hits.sort_by(|a, b| {
            let ord = if is_string {
                compare_string_values(a, b, &col)
            } else {
                compare_numeric_values(a, b, &col)
            };
            ord.reverse()
        });
        return;
    }

    let first_string = row.iter().find(|(_, v)| !v.is_number());
    let column = match first_string {
        Some((col, _)) => Some((col.clone(), true)),
        None => row.keys().next().map(|col| (col.clone(), false)),
    };
    if let Some((col, is_string)) = column {
        sort_by_column(res, &col, is_string);
    }
}

/// Orders two rows by `column`'s string, a row without one last.
pub fn compare_string_values(a: &Value, b: &Value, column: &str) -> Ordering {
    present_first(
        a.get(column).and_then(Value::as_str),
        b.get(column).and_then(Value::as_str),
    )
}

/// Orders two rows by `column`'s number, a row without one last; NaN compares equal.
pub fn compare_numeric_values(a: &Value, b: &Value, column: &str) -> Ordering {
    present_first(
        a.get(column).and_then(Value::as_f64),
        b.get(column).and_then(Value::as_f64),
    )
}

fn present_first<T: PartialOrd>(a: Option<T>, b: Option<T>) -> Ordering {
    match (a, b) {
        (Some(a), Some(b)) => a.partial_cmp(&b).unwrap_or(Ordering::Equal),
        (None, Some(_)) => Ordering::Greater,
        (Some(_), None) => Ordering::Less,
        (None, None) => Ordering::Equal,
    }
}

/// Strings sort A to Z; numbers sort largest first.
fn sort_by_column(res: &mut Response, column: &str, is_string: bool) {
    res.hits.sort_by(|a, b| {
        if is_string {
            compare_string_values(a, b, column)
        } else {
            compare_numeric_values(a, b, column).reverse()
        }
    });
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn create_test_response() -> Response {
        Response {
            hits: vec![
                json!({
                    "timestamp": 1000,
                    "level": "info",
                    "message": "test message 1",
                    "count": 5
                }),
                json!({
                    "timestamp": 2000,
                    "level": "error",
                    "message": "test message 2",
                    "count": 10
                }),
                json!({
                    "timestamp": 1500,
                    "level": "warn",
                    "message": "test message 3",
                    "count": 7
                }),
            ],
            trace_id: "test-123".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn test_order_search_results_empty_hits() {
        let response = Response {
            hits: vec![],
            trace_id: "test-123".to_string(),
            ..Default::default()
        };

        let mut result = response.clone();
        sort_unordered_chunk(&mut result, None, None);

        // Should return unchanged response for empty hits
        assert_eq!(result.hits.len(), 0);
    }

    #[test]
    fn test_order_search_results_with_sql_order_by() {
        let mut response = create_test_response();
        response.order_by = Some(OrderBy::Desc);

        let mut result = response.clone();
        sort_unordered_chunk(&mut result, Some("timestamp"), None);

        // Should respect SQL ORDER BY and ignore fallback
        assert_eq!(result.order_by, Some(OrderBy::Desc));
        assert_eq!(result.order_by_metadata.len(), 0);
    }

    #[test]
    fn test_order_search_results_with_fallback_column() {
        let mut response = create_test_response();
        response.order_by = None;

        let mut result = response.clone();
        sort_unordered_chunk(&mut result, Some("timestamp"), None);

        // Should use fallback column with descending order
        assert_eq!(result.order_by, Some(OrderBy::Desc));
        assert_eq!(result.order_by_metadata.len(), 1);
        assert_eq!(result.order_by_metadata[0].0, "timestamp");
        assert_eq!(result.order_by_metadata[0].1, OrderBy::Desc);
    }

    #[test]
    fn test_order_search_results_auto_determine() {
        let mut response = create_test_response();
        response.order_by = None;

        let mut result = response.clone();
        sort_unordered_chunk(&mut result, None, None);

        // Should auto-determine sort column (first non-numeric column)
        // In this case, "level" should be chosen as it's a string
        assert_eq!(result.order_by, None);
        assert_eq!(result.order_by_metadata.len(), 0);
    }

    #[test]
    fn test_order_search_results_sorts_by_fallback_then_auto_column() {
        let mut by_time = create_test_response();
        sort_unordered_chunk(&mut by_time, Some("timestamp"), None);
        let times: Vec<_> = by_time
            .hits
            .iter()
            .map(|h| h["timestamp"].clone())
            .collect();
        assert_eq!(times, vec![json!(2000), json!(1500), json!(1000)]);

        let mut auto = create_test_response();
        sort_unordered_chunk(&mut auto, None, None);
        let levels: Vec<_> = auto.hits.iter().map(|h| h["level"].clone()).collect();
        assert_eq!(levels, vec![json!("error"), json!("info"), json!("warn")]);
    }

    #[test]
    fn test_sort_by_column_string_ascending() {
        let mut response = create_test_response();

        sort_by_column(&mut response, "level", true);

        let levels: Vec<&str> = response
            .hits
            .iter()
            .map(|hit| hit["level"].as_str().unwrap())
            .collect();

        assert_eq!(levels, vec!["error", "info", "warn"]);
    }

    #[test]
    fn test_sort_by_column_numeric_largest_first() {
        let mut response = create_test_response();

        sort_by_column(&mut response, "count", false);

        let counts: Vec<i64> = response
            .hits
            .iter()
            .map(|hit| hit["count"].as_i64().unwrap())
            .collect();

        assert_eq!(counts, vec![10, 7, 5]);
    }

    #[test]
    fn test_compare_string_values_both_exist() {
        let a = json!({"field": "apple"});
        let b = json!({"field": "banana"});

        let result = compare_string_values(&a, &b, "field");
        assert_eq!(result, std::cmp::Ordering::Less);

        let result = compare_string_values(&b, &a, "field");
        assert_eq!(result, std::cmp::Ordering::Greater);
    }

    #[test]
    fn test_compare_string_values_with_nulls() {
        let a = json!({"field": "apple"});
        let b = json!({});

        // a has value, b is null -> a should come first
        let result = compare_string_values(&a, &b, "field");
        assert_eq!(result, std::cmp::Ordering::Less);

        // b is null, a has value -> b should come last
        let result = compare_string_values(&b, &a, "field");
        assert_eq!(result, std::cmp::Ordering::Greater);

        // Both null -> equal
        let result = compare_string_values(&b, &b, "field");
        assert_eq!(result, std::cmp::Ordering::Equal);
    }

    #[test]
    fn test_compare_numeric_values_both_exist() {
        let a = json!({"field": 5});
        let b = json!({"field": 10});

        let result = compare_numeric_values(&a, &b, "field");
        assert_eq!(result, std::cmp::Ordering::Less);

        let result = compare_numeric_values(&b, &a, "field");
        assert_eq!(result, std::cmp::Ordering::Greater);
    }

    #[test]
    fn test_compare_numeric_values_with_nulls() {
        let a = json!({"field": 5});
        let b = json!({});

        // a has value, b is null -> a should come first
        let result = compare_numeric_values(&a, &b, "field");
        assert_eq!(result, std::cmp::Ordering::Less);

        // b is null, a has value -> b should come last
        let result = compare_numeric_values(&b, &a, "field");
        assert_eq!(result, std::cmp::Ordering::Greater);

        // Both null -> equal
        let result = compare_numeric_values(&b, &b, "field");
        assert_eq!(result, std::cmp::Ordering::Equal);
    }

    #[test]
    fn test_compare_numeric_values_nan_handling() {
        let a = json!({"field": 5.0});
        let b = json!({"field": f64::NAN});

        // NaN should be treated as equal to avoid panics
        let result = compare_numeric_values(&a, &b, "field");
        // The function actually returns Less when comparing 5.0 with NaN
        // This is the actual behavior, not Equal
        assert_eq!(result, std::cmp::Ordering::Less);
    }

    #[test]
    fn test_sort_by_column_missing_field() {
        let mut response = create_test_response();

        sort_by_column(&mut response, "nonexistent", false);

        // Should not panic, should maintain original order
        assert_eq!(response.hits.len(), 3);
    }

    #[test]
    fn test_sort_by_column_mixed_types() {
        let mut response = Response {
            hits: vec![
                json!({"field": "string"}),
                json!({"field": 42}),
                json!({"field": "another"}),
            ],
            trace_id: "test-123".to_string(),
            ..Default::default()
        };

        sort_by_column(&mut response, "field", true);

        // Should handle mixed types gracefully
        assert_eq!(response.hits.len(), 3);
    }

    #[test]
    fn test_order_search_results_complex_scenario() {
        let response = Response {
            hits: vec![
                json!({
                    "timestamp": 3000,
                    "level": "debug",
                    "count": 1
                }),
                json!({
                    "timestamp": 1000,
                    "level": "info",
                    "count": 5
                }),
                json!({
                    "timestamp": 2000,
                    "level": "warn",
                    "count": 3
                }),
            ],
            order_by: None,
            trace_id: "test-123".to_string(),
            ..Default::default()
        };

        let mut result = response.clone();
        sort_unordered_chunk(&mut result, Some("timestamp"), None);

        // Should use fallback column and sort by timestamp descending
        assert_eq!(result.order_by, Some(OrderBy::Desc));
        assert_eq!(result.order_by_metadata.len(), 1);
        assert_eq!(result.order_by_metadata[0].0, "timestamp");
        assert_eq!(result.order_by_metadata[0].1, OrderBy::Desc);

        // Verify sorting
        let timestamps: Vec<i64> = result
            .hits
            .iter()
            .map(|hit| hit["timestamp"].as_i64().unwrap())
            .collect();

        assert_eq!(timestamps, vec![3000, 2000, 1000]);
    }

    #[test]
    fn a_fallback_column_matches_ignoring_case() {
        let mut res = create_test_response();
        sort_unordered_chunk(&mut res, Some("TIMESTAMP"), None);
        assert_eq!(
            res.order_by_metadata,
            vec![("timestamp".to_string(), OrderBy::Desc)]
        );
        assert_eq!(res.hits[0]["timestamp"], json!(2000));
    }

    #[test]
    fn a_missing_fallback_column_sorts_by_the_first_string_column() {
        let mut res = create_test_response();
        sort_unordered_chunk(&mut res, Some("nonexistent"), None);
        assert_eq!(res.order_by, None);
        let levels: Vec<_> = res.hits.iter().map(|h| h["level"].clone()).collect();
        assert_eq!(levels, vec![json!("error"), json!("info"), json!("warn")]);
    }

    #[test]
    fn numeric_rows_sort_by_their_first_column_largest_first() {
        let mut res = Response {
            hits: vec![
                json!({"count": 5}),
                json!({"count": 9}),
                json!({"count": 7}),
            ],
            ..Default::default()
        };
        sort_unordered_chunk(&mut res, None, None);
        let counts: Vec<_> = res.hits.iter().map(|h| h["count"].clone()).collect();
        assert_eq!(counts, vec![json!(9), json!(7), json!(5)]);
    }

    fn histogram_rows() -> Response {
        Response {
            hits: vec![
                json!({"c": 19, "ts": "2026-12-10T00:00:00", "zone": "b"}),
                json!({"c": 2, "ts": "2026-12-12T00:00:00", "zone": "c"}),
                json!({"c": 21, "ts": "2026-12-11T00:00:00", "zone": "a"}),
            ],
            ..Default::default()
        }
    }

    fn buckets(res: &Response) -> Vec<&str> {
        res.hits.iter().map(|h| h["ts"].as_str().unwrap()).collect()
    }

    #[test]
    fn a_histogram_column_sorts_its_buckets_newest_first() {
        let mut res = histogram_rows();
        sort_unordered_chunk(&mut res, None, Some("TS"));
        let newest_first = vec![
            "2026-12-12T00:00:00",
            "2026-12-11T00:00:00",
            "2026-12-10T00:00:00",
        ];
        assert_eq!(buckets(&res), newest_first);
        assert_eq!(res.order_by, None);
        assert!(res.order_by_metadata.is_empty());

        let mut numeric = Response {
            hits: vec![json!({"k": 1}), json!({"k": 3}), json!({"k": 2})],
            ..Default::default()
        };
        sort_unordered_chunk(&mut numeric, None, Some("k"));
        let keys: Vec<_> = numeric.hits.iter().map(|h| h["k"].clone()).collect();
        assert_eq!(keys, vec![json!(3), json!(2), json!(1)]);
    }

    #[test]
    fn the_sql_order_and_the_fallback_column_win_over_the_histogram_column() {
        let mut sql_ordered = histogram_rows();
        sql_ordered.order_by = Some(OrderBy::Asc);
        sort_unordered_chunk(&mut sql_ordered, None, Some("ts"));
        assert_eq!(buckets(&sql_ordered), buckets(&histogram_rows()));

        let mut fallback = histogram_rows();
        sort_unordered_chunk(&mut fallback, Some("zone"), Some("ts"));
        let zones: Vec<_> = fallback.hits.iter().map(|h| h["zone"].clone()).collect();
        assert_eq!(zones, vec![json!("a"), json!("b"), json!("c")]);

        let mut missing = histogram_rows();
        sort_unordered_chunk(&mut missing, None, Some("nonexistent"));
        let oldest_first = vec![
            "2026-12-10T00:00:00",
            "2026-12-11T00:00:00",
            "2026-12-12T00:00:00",
        ];
        assert_eq!(buckets(&missing), oldest_first);
    }
}
