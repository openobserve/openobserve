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

use ::search::datafusion::physical_plan::streaming_aggs_exec::files::STREAMING_AGGS_CACHE_DIR;
use config::{TIMESTAMP_COL_NAME, meta::sql::OrderBy};
use infra::cache::file_data::disk;

use crate::{cache::result_utils::is_ts_order_field, sql::Sql};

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

enum DeletionCriteria {
    TimeRange(i64, i64),
    ThresholdTimestamp(i64),
    DeleteAll,
}

fn parse_cache_file_timestamps(file_path: &str) -> Option<(i64, i64)> {
    let file_name = file_path.split('/').next_back()?;
    // Remove file extension (e.g., .json, .arrow) before parsing
    let file_name_without_ext = file_name.split('.').next()?;

    let parts: Vec<&str> = file_name_without_ext.split('_').collect();
    if parts.len() >= 2
        && let (Ok(start_ts), Ok(end_ts)) = (parts[0].parse::<i64>(), parts[1].parse::<i64>())
    {
        return Some((start_ts, end_ts));
    }
    None
}

fn time_ranges_overlap(start1: i64, end1: i64, start2: i64, end2: i64) -> bool {
    // Check if file data range overlaps with clean range
    // File overlaps if: file_start < clean_end AND file_end > clean_start
    // NOTE: Partial overlap is considered an overlap
    start1 < end2 && end1 > start2
}

fn should_delete_cache_file(file_path: &str, criteria: &DeletionCriteria) -> bool {
    let Some((file_start_ts, file_end_ts)) = parse_cache_file_timestamps(file_path) else {
        return false;
    };

    match criteria {
        // First check for time range overlapping files
        DeletionCriteria::TimeRange(clean_start, clean_end) => {
            time_ranges_overlap(file_start_ts, file_end_ts, *clean_start, *clean_end)
        }
        // Second check for threshold timestamp
        // Only delete if start_time <= delete_ts (keep cache from delete_ts onwards)
        DeletionCriteria::ThresholdTimestamp(delete_ts) => file_start_ts <= *delete_ts,
        // Last check for delete all
        DeletionCriteria::DeleteAll => true,
    }
}

#[tracing::instrument]
pub async fn delete_cache(
    path: &str,
    delete_ts: i64,
    clean_start_ts: Option<i64>,
    clean_end_ts: Option<i64>,
) -> std::io::Result<bool> {
    // Part 1: delete the results cache
    let files = disk::scan_keys(&format!("results/{path}"), "json").await;
    let mut remove_files: Vec<String> = vec![];

    let criteria = match (clean_start_ts, clean_end_ts, delete_ts) {
        // First check for time range
        (Some(start), Some(end), _) => DeletionCriteria::TimeRange(start, end),
        // Second check for threshold timestamp
        (_, _, ts) if ts > 0 => DeletionCriteria::ThresholdTimestamp(ts),
        // Last check for delete all
        _ => DeletionCriteria::DeleteAll,
    };

    for file_key in files {
        if !should_delete_cache_file(&file_key, &criteria) {
            continue;
        }
        match disk::remove(&file_key).await {
            Ok(_) => remove_files.push(file_key),
            Err(e) => {
                log::error!("Error deleting cache: {:?}", e);
                return Err(std::io::Error::other("Error deleting cache"));
            }
        }
    }

    // Part 2: delete the aggregation cache
    let aggs_files = disk::scan_keys(&format!("{STREAMING_AGGS_CACHE_DIR}/{path}"), "arrow").await;

    for file_key in aggs_files {
        if !should_delete_cache_file(&file_key, &criteria) {
            continue;
        }
        if let Err(e) = disk::remove(&file_key).await {
            log::error!("Error deleting cache: {:?}", e);
            return Err(std::io::Error::other("Error deleting cache"));
        }
    }

    disk::remove_result_cache_metas(&remove_files).await;
    Ok(true)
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
    fn test_parse_cache_file_timestamps_valid() {
        let (start, end) = parse_cache_file_timestamps("cache/1000_2000.json").unwrap();
        assert_eq!(start, 1000);
        assert_eq!(end, 2000);
    }

    #[test]
    fn test_parse_cache_file_timestamps_no_extension() {
        let result = parse_cache_file_timestamps("cache/1000_2000");
        assert!(result.is_some());
        let (start, end) = result.unwrap();
        assert_eq!(start, 1000);
        assert_eq!(end, 2000);
    }

    #[test]
    fn test_parse_cache_file_timestamps_invalid_returns_none() {
        assert!(parse_cache_file_timestamps("cache/abc_def.json").is_none());
    }

    #[test]
    fn test_time_ranges_overlap_overlapping() {
        assert!(time_ranges_overlap(100, 300, 200, 400));
    }

    #[test]
    fn test_time_ranges_overlap_non_overlapping() {
        assert!(!time_ranges_overlap(100, 200, 300, 400));
    }

    #[test]
    fn test_time_ranges_overlap_adjacent_no_overlap() {
        assert!(!time_ranges_overlap(100, 200, 200, 300));
    }

    #[test]
    fn test_should_delete_cache_file_delete_all() {
        let criteria = DeletionCriteria::DeleteAll;
        assert!(should_delete_cache_file("path/1000_2000.json", &criteria));
    }

    #[test]
    fn test_should_delete_cache_file_invalid_path_returns_false() {
        let criteria = DeletionCriteria::DeleteAll;
        assert!(!should_delete_cache_file(
            "path/no_timestamps_here.json",
            &criteria
        ));
    }

    #[test]
    fn test_should_delete_cache_file_threshold() {
        let criteria = DeletionCriteria::ThresholdTimestamp(1500);
        // start_ts=1000 <= 1500 → delete
        assert!(should_delete_cache_file("path/1000_2000.json", &criteria));
        // start_ts=2000 > 1500 → keep
        assert!(!should_delete_cache_file("path/2000_3000.json", &criteria));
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
