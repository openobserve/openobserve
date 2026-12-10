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

use config::TIMESTAMP_COL_NAME;

/// Checks if a field name matches the timestamp column, accounting for quoted names.
///
/// # Examples
/// - `is_timestamp_field("_timestamp", "_timestamp")` returns `true`
/// - `is_timestamp_field("\"_timestamp\"", "_timestamp")` returns `true`
/// - `is_timestamp_field("count", "_timestamp")` returns `false`
#[inline]
pub fn is_timestamp_field(field: &str, ts_column: &str) -> bool {
    field == ts_column || field.trim_matches('"') == ts_column
}

/// Like [`is_timestamp_field`], but a raw `_timestamp` also matches when the query
/// selects `_timestamp AS <ts_column>`: ORDER BY keeps the raw name, the hits carry the alias.
pub fn is_ts_order_field(field: &str, ts_column: &str, aliases: &[(String, String)]) -> bool {
    is_timestamp_field(field, ts_column)
        || (field.trim_matches('"') == TIMESTAMP_COL_NAME
            && aliases
                .iter()
                .any(|(original, alias)| original == TIMESTAMP_COL_NAME && alias == ts_column))
}

/// Renames ORDER BY `_timestamp` to `ts_column` when the query selects `_timestamp AS <ts_column>`.
pub fn normalize_ts_order_by(
    order_by: &[(String, config::meta::sql::OrderBy)],
    ts_column: &str,
    aliases: &[(String, String)],
) -> Vec<(String, config::meta::sql::OrderBy)> {
    order_by
        .iter()
        .map(|(field, order)| {
            if is_ts_order_field(field, ts_column, aliases) {
                (ts_column.to_string(), *order)
            } else {
                (field.clone(), *order)
            }
        })
        .collect()
}

/// Whether the leading ORDER BY key is not the timestamp, so hits are not grouped by time.
pub fn is_ranked_by_non_timestamp(
    order_by: &[(String, config::meta::sql::OrderBy)],
    ts_column: &str,
) -> bool {
    order_by
        .first()
        .is_some_and(|(field, _)| !is_timestamp_field(field, ts_column))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_is_timestamp_field_exact_match() {
        assert!(is_timestamp_field("_timestamp", "_timestamp"));
        assert!(!is_timestamp_field("other", "_timestamp"));
    }

    #[test]
    fn test_is_ts_order_field_needs_direct_alias() {
        let aliased = vec![("_timestamp".to_string(), "ts".to_string())];
        assert!(is_ts_order_field("_timestamp", "ts", &aliased));
        assert!(is_ts_order_field("ts", "ts", &aliased));
        // ORDER BY count(_timestamp) is stored as `_timestamp`; a histogram alias must not match it
        let histogram = vec![("histogram(_timestamp)".to_string(), "key".to_string())];
        assert!(!is_ts_order_field("_timestamp", "key", &histogram));
        assert!(!is_ts_order_field("_timestamp", "", &aliased));
    }

    #[test]
    fn test_is_timestamp_field_quoted_match() {
        assert!(is_timestamp_field("\"_timestamp\"", "_timestamp"));
        assert!(!is_timestamp_field("\"other\"", "_timestamp"));
    }

    #[test]
    fn test_is_ranked_by_non_timestamp() {
        use config::meta::sql::OrderBy::{Asc, Desc};
        let cases: [(&[(&str, config::meta::sql::OrderBy)], bool); 5] = [
            (&[], false),
            (&[("ts", Desc)], false),
            (&[("\"ts\"", Asc), ("count", Desc)], false),
            (&[("count", Desc)], true),
            (&[("count", Desc), ("ts", Asc)], true),
        ];
        for (fields, expected) in cases {
            let order_by: Vec<_> = fields.iter().map(|(f, o)| (f.to_string(), *o)).collect();
            assert_eq!(is_ranked_by_non_timestamp(&order_by, "ts"), expected);
        }
    }
}
