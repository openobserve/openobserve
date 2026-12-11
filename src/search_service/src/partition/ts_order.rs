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

use config::{TIMESTAMP_COL_NAME, meta::sql::OrderBy};

use crate::sql::Sql;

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

/// The time column the hits carry, and whether rows are ordered newest first.
pub fn get_ts_col_order_by(sql: &Sql) -> Option<(String, bool)> {
    let alias_of = |is_time: fn(&str) -> bool| {
        sql.aliases
            .iter()
            .rev()
            .find(|(original, _)| is_time(original))
            .map(|(_, alias)| alias.clone())
    };
    let ts_col = if sql.is_complex {
        alias_of(|e| e == TIMESTAMP_COL_NAME || is_histogram_call(e))?
    } else {
        // `Sql::new` adds `_timestamp` to a non-complex projection that never mentions it; one that
        // only wraps it (`f(_timestamp) AS t`) yields hits without it, a known gap.
        alias_of(|e| e == TIMESTAMP_COL_NAME).unwrap_or_else(|| TIMESTAMP_COL_NAME.to_string())
    };
    let is_descending = sql
        .order_by
        .iter()
        .find(|(field, _)| is_ts_order_field(field, &ts_col, &sql.aliases))
        .is_none_or(|(_, order)| *order == OrderBy::Desc);
    Some((ts_col, is_descending))
}

/// Only a `histogram(...)` call itself names a time bucket, not an expression containing one.
fn is_histogram_call(expr: &str) -> bool {
    expr.get(..10)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("histogram("))
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_schema::{Field, Schema};
    use config::meta::{search::Query, stream::StreamType};
    use datafusion::common::TableReference;
    use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};
    use proto::cluster_rpc::SearchQuery;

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

    #[test]
    fn test_get_ts_col_order_by() {
        let sql = Sql {
            sql: "SELECT _timestamp, field1 FROM logs ORDER BY _timestamp DESC".to_string(),
            is_complex: false,
            org_id: "test_org".to_string(),
            stream_type: StreamType::Logs,
            stream_names: vec![TableReference::from("logs")],
            has_match_all: false,
            equal_items: hashbrown::HashMap::new(),
            columns: {
                let mut cols = hashbrown::HashMap::new();
                let mut set = hashbrown::HashSet::new();
                set.insert("_timestamp".to_string());
                set.insert("field1".to_string());
                cols.insert(TableReference::from("logs"), set);
                cols
            },
            aliases: vec![("_timestamp".to_string(), "_timestamp".to_string())],
            schemas: {
                let mut schemas = hashbrown::HashMap::new();
                schemas.insert(
                    TableReference::from("logs"),
                    Arc::new(SchemaCache::new(Schema::empty())),
                );
                schemas
            },
            limit: 100,
            offset: 0,
            time_range: (0, 0),
            group_by: vec![],
            order_by: vec![("_timestamp".to_string(), OrderBy::Desc)],
            histogram_interval: None,
            timezone: None,
            histogram_offset: Some(0),
            sorted_by_time: true,
            raw_streams: Default::default(),
        };

        let result = get_ts_col_order_by(&sql);
        assert!(result.is_some());
        let (ts_col, is_descending) = result.unwrap();
        assert_eq!(ts_col, "_timestamp");
        assert!(is_descending);
    }

    // #16175: the hits carry only the alias, so the alias is the time column
    #[test]
    fn test_get_ts_col_order_by_prefers_timestamp_alias() {
        let sql = Sql {
            sql: "SELECT _timestamp AS ts, status FROM logs ORDER BY _timestamp ASC".to_string(),
            is_complex: false,
            org_id: "test_org".to_string(),
            stream_type: StreamType::Logs,
            stream_names: vec![TableReference::from("logs")],
            has_match_all: false,
            equal_items: hashbrown::HashMap::new(),
            columns: {
                let mut cols = hashbrown::HashMap::new();
                let mut set = hashbrown::HashSet::new();
                set.insert("_timestamp".to_string());
                set.insert("status".to_string());
                cols.insert(TableReference::from("logs"), set);
                cols
            },
            aliases: vec![("_timestamp".to_string(), "ts".to_string())],
            schemas: {
                let mut schemas = hashbrown::HashMap::new();
                schemas.insert(
                    TableReference::from("logs"),
                    Arc::new(SchemaCache::new(Schema::empty())),
                );
                schemas
            },
            limit: 100,
            offset: 0,
            time_range: (0, 0),
            group_by: vec![],
            order_by: vec![("_timestamp".to_string(), OrderBy::Asc)],
            histogram_interval: None,
            timezone: None,
            histogram_offset: Some(0),
            sorted_by_time: true,
            raw_streams: Default::default(),
        };

        let (ts_col, is_descending) = get_ts_col_order_by(&sql).unwrap();
        assert_eq!(ts_col, "ts");
        assert!(!is_descending);
    }

    #[tokio::test]
    async fn test_ts_col_is_the_column_the_hits_carry() {
        let schema = Schema::new(vec![
            Field::new("_timestamp", arrow_schema::DataType::Int64, false),
            Field::new("code", arrow_schema::DataType::Int64, true),
        ]);
        STREAM_SCHEMAS_LATEST
            .write()
            .await
            .insert("ts_col_org/logs/t".to_string(), SchemaCache::new(schema));
        let cases = [
            ("SELECT * FROM t", Some(("_timestamp", true))),
            ("SELECT code FROM t", Some(("_timestamp", true))),
            (
                "SELECT code FROM t ORDER BY _timestamp ASC",
                Some(("_timestamp", false)),
            ),
            (
                "SELECT _timestamp AS ts, code FROM t ORDER BY ts ASC",
                Some(("ts", false)),
            ),
            (
                "SELECT histogram(_timestamp) AS k, count(*) AS c FROM t GROUP BY k ORDER BY k ASC",
                Some(("k", false)),
            ),
            ("SELECT code, count(*) AS c FROM t GROUP BY code", None),
        ];
        for (sql, want) in cases {
            let query: SearchQuery = Query {
                sql: sql.to_string(),
                start_time: 1_640_995_200_000_000,
                end_time: 1_641_081_600_000_000,
                ..Default::default()
            }
            .try_into()
            .unwrap();
            let sql_ctx = Sql::new(&query, "ts_col_org", StreamType::Logs, None)
                .await
                .unwrap();
            let got = get_ts_col_order_by(&sql_ctx);
            let got = got.as_ref().map(|(col, desc)| (col.as_str(), *desc));
            assert_eq!(got, want, "{sql}");
        }
    }
}
