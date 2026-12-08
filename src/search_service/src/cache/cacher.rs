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

use ::search::{
    CacheQueryRequest, CachedQueryResponse, QueryDelta,
    datafusion::physical_plan::streaming_aggs_exec::files::STREAMING_AGGS_CACHE_DIR,
};
use bytes::Bytes;
use config::{
    TIMESTAMP_COL_NAME,
    meta::{search::Response, sql::OrderBy, stream::StreamType},
    utils::json,
};
use infra::cache::{
    file_data::disk::{self, QUERY_RESULT_CACHE},
    meta::ResultCacheMeta,
};

use crate::{
    cache::{
        MultiCachedQueryResponse,
        result_utils::{extract_timestamp_range, get_ts_value, is_ts_order_field},
    },
    sql::Sql,
};

/// Clips a cached response to the data the stream still retains; None once all of it expired.
pub fn clip_to_stream_min_ts(
    file_path: &str,
    mut resp: CachedQueryResponse,
) -> Option<CachedQueryResponse> {
    let mut components = file_path.split('/');
    let (Some(org_id), Some(stream_type), Some(stream_name)) =
        (components.next(), components.next(), components.next())
    else {
        log::error!("File path does not contain sufficient components: {file_path}");
        return Some(resp);
    };
    let stream_min_ts =
        infra::cache::stats::get_stream_stats(org_id, stream_name, StreamType::from(stream_type))
            .doc_time_min;
    if resp.response_end_time < stream_min_ts {
        return None;
    }
    resp.response_start_time = resp.response_start_time.max(stream_min_ts);
    Some(resp)
}

#[tracing::instrument(
    name = "service:search:cache:cacher:check_cache",
    skip_all,
    fields(org_id = org_id)
)]
#[allow(clippy::too_many_arguments)]
pub async fn check_cache(
    trace_id: &str,
    org_id: &str,
    req: &config::meta::search::Request,
    file_path: &str,
    sql: &Sql,
    result_ts_col: &str,
    is_descending: bool,
    should_exec_query: &mut bool,
) -> MultiCachedQueryResponse {
    let start = std::time::Instant::now();

    let order_by = &sql.order_by;

    let mut multi_resp = MultiCachedQueryResponse {
        trace_id: trace_id.to_string(),
        is_descending,
        ..Default::default()
    };
    log::info!(
        "[trace_id {trace_id}] check_cache: result_ts_col: {}, time range: {} - {}",
        result_ts_col,
        req.query.start_time,
        req.query.end_time
    );

    let cached = get_cached_results(
        trace_id,
        file_path,
        CacheQueryRequest {
            q_start_time: req.query.start_time,
            q_end_time: req.query.end_time,
            ts_column: result_ts_col.to_string(),
            is_descending,
        },
    )
    .await
    .and_then(|resp| clip_to_stream_min_ts(file_path, resp));

    if let Some(mut cached_resp) = cached {
        let mut deltas = vec![];
        calculate_deltas(
            &(ResultCacheMeta {
                start_time: cached_resp.response_start_time,
                end_time: cached_resp.response_end_time,
                is_descending,
            }),
            req.query.start_time,
            req.query.end_time,
            &mut deltas,
        );
        // older rows can only rank after a full page when the newest rows come first
        let full_newest_page = is_descending
            && cached_resp.cached_response.total == (sql.limit as usize)
            && cached_resp.response_end_time == req.query.end_time;
        if deltas.is_empty() || full_newest_page {
            log::debug!("cached response found");
            *should_exec_query = false;
            deltas.clear();
        }
        cached_resp.cached_response.took = start.elapsed().as_millis() as usize;
        multi_resp.has_cached_data = true;
        multi_resp.deltas = deltas;
        multi_resp.cached_response = Some(cached_resp);
    } else {
        log::debug!("cached response not found");
    }
    multi_resp.took = start.elapsed().as_millis() as usize;
    multi_resp.cache_query_response = true;
    multi_resp.limit = sql.limit;
    multi_resp.ts_column = result_ts_col.to_string();
    multi_resp.file_path = file_path.to_string();
    multi_resp.order_by = order_by.clone();
    multi_resp
}

pub async fn get_cached_results(
    trace_id: &str,
    file_path: &str,
    cache_req: CacheQueryRequest,
) -> Option<CachedQueryResponse> {
    let query_key = file_path.replace('/', "_");
    let cache_metas = QUERY_RESULT_CACHE.read().await.get(&query_key).cloned()?;

    // get the best matching cache meta
    let mut matching_meta = match cache_metas
        .iter()
        .filter(|m| {
            // to make sure there is overlap between cache time range and query time range
            log::info!(
                "[CACHE CANDIDATES {trace_id}] get_cached_results: cache_meta time_range: {} - {}",
                m.start_time,
                m.end_time
            );
            m.start_time <= cache_req.q_end_time && m.end_time >= cache_req.q_start_time
        })
        .max_by_key(|meta| overlap_with_query(meta, &cache_req))
    {
        Some(v) => v.clone(),
        None => {
            log::debug!("No matching cache found for query key: {query_key}");
            return None;
        }
    };

    // get the cache data from disk
    let file_name = format!(
        "{}_{}_0_{}.json",
        matching_meta.start_time,
        matching_meta.end_time,
        if cache_req.is_descending { 1 } else { 0 }
    );
    let data = match get_results(file_path, &file_name).await {
        Ok(v) => v,
        Err(e) => {
            log::error!(
                "[trace_id {trace_id}] Get results from disk failed: file: {file_path}/{file_name}, error: {e}"
            );
            // file gone: drop the stale meta; a matching flag proves the missed name is its own
            // file
            if matching_meta.is_descending == cache_req.is_descending {
                remove_stale_cache_meta(file_path, &file_name, &query_key, &matching_meta).await;
            }
            return None;
        }
    };
    let mut cached_response: Response = match json::from_str::<Response>(&data) {
        Ok(v) => v,
        Err(e) => {
            log::error!("[trace_id {trace_id}] Error parsing cached response: {e:?}");
            return None;
        }
    };

    let (data_start_time, data_end_time) =
        extract_timestamp_range(&cached_response.hits, &cache_req.ts_column);
    if data_start_time < cache_req.q_start_time || data_end_time >= cache_req.q_end_time {
        cached_response.hits.retain(|hit| {
            let hit_ts = get_ts_value(&cache_req.ts_column, hit);
            hit_ts >= cache_req.q_start_time && hit_ts < cache_req.q_end_time
        });
        if cached_response.hits.is_empty() {
            return None;
        }
        let (start_time, end_time) =
            extract_timestamp_range(&cached_response.hits, &cache_req.ts_column);
        matching_meta.start_time = start_time;
        matching_meta.end_time = end_time;
    }
    cached_response.total = cached_response.hits.len();

    log::info!(
        "[CACHE RESULT {trace_id}] Get results from disk success for query key: {query_key} with time range {} - {} ",
        matching_meta.start_time,
        matching_meta.end_time
    );

    Some(CachedQueryResponse {
        cached_response,
        response_start_time: matching_meta.start_time,
        response_end_time: matching_meta.end_time,
    })
}

pub fn calculate_deltas(
    result_meta: &ResultCacheMeta,
    query_start_time: i64,
    query_end_time: i64,
    deltas: &mut Vec<QueryDelta>,
) {
    if query_start_time == result_meta.start_time && query_end_time == result_meta.end_time {
        // If query start time and end time are the same as cache times, return results from cache
        return;
    }

    if query_end_time > result_meta.end_time {
        // q end time : 11:00, r end time : 10:45
        // for delta start time we need to add 1 microsecond to the end time
        // because we will include the start_time, if we don't add 1 microsecond
        // the start_time will be include in the next search, we will get duplicate data
        deltas.push(QueryDelta {
            delta_start_time: result_meta.end_time + 1,
            delta_end_time: query_end_time,
        });
    }

    if query_start_time < result_meta.start_time {
        // q start time : 10:00, r start time : 10:15
        deltas.push(QueryDelta {
            delta_start_time: query_start_time,
            delta_end_time: result_meta.start_time,
        });
    }
}

pub async fn cache_results_to_disk(
    trace_id: &str,
    file_path: &str,
    file_name: &str,
    data: String,
    clear_cache: bool,
    clean_start_ts: Option<i64>,
    clean_end_ts: Option<i64>,
) -> std::io::Result<bool> {
    let start = std::time::Instant::now();
    log::info!("[trace_id {trace_id}] Caching results to disk");

    if clear_cache {
        log::info!(
            "[trace_id {trace_id}] Clearing cache for file path as use_cache: false, clear_cache: {clear_cache}, start: {},  {file_path}",
            start.elapsed().as_millis(),
        );
        let _ = delete_cache(file_path, 0, clean_start_ts, clean_end_ts)
            .await
            .map_err(|e| {
                log::error!(
                    "[trace_id {trace_id}] Clearing cache for file path error: {}",
                    e
                );
                e
            });
        log::info!(
            "[trace_id {trace_id}] Clearing cache for file path completed. use_cache: false, clear_cache: {clear_cache}, took: {} ms, {file_path}",
            start.elapsed().as_millis(),
        );
    }

    let file = format!("results/{file_path}/{file_name}");
    if disk::exist(&file).await {
        return Ok(false);
    }
    match disk::set(&file, Bytes::from(data)).await {
        Ok(_) => {
            log::info!(
                "[trace_id {trace_id}] After clearing cache, Cached results to disk completed, took: {} ms",
                start.elapsed().as_millis()
            );
        }
        Err(e) => {
            log::error!("[trace_id {trace_id}] Error caching results to disk: {e}");
            return Err(std::io::Error::other("Error caching results to disk"));
        }
    }

    log::info!(
        "[trace_id {trace_id}] Cached results to disk completed, took: {} ms",
        start.elapsed().as_millis()
    );
    Ok(true)
}

pub async fn get_results(file_path: &str, file_name: &str) -> std::io::Result<String> {
    let file = format!("results/{file_path}/{file_name}");
    match disk::get(&file, None).await {
        Some(v) => Ok(String::from_utf8(v.to_vec()).unwrap()),
        None => Err(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "File not found",
        )),
    }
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

enum DeletionCriteria {
    TimeRange(i64, i64),
    ThresholdTimestamp(i64),
    DeleteAll,
}

/// Drops the stale meta unless a concurrent writer already recreated its file on disk.
pub(crate) async fn remove_stale_cache_meta(
    file_path: &str,
    file_name: &str,
    query_key: &str,
    meta: &ResultCacheMeta,
) {
    let Some(abs_path) = disk::get_file_path(&format!("results/{file_path}/{file_name}")) else {
        return;
    };
    let mut w = QUERY_RESULT_CACHE.write().await;
    // checked under the lock: a rewrite lands its file before its meta push can take this lock
    if std::path::Path::new(&abs_path).exists() {
        return;
    }
    if let Some(metas) = w.get_mut(query_key) {
        metas.retain(|m| !m.eq(meta));
        if metas.is_empty() {
            w.remove(query_key);
        }
    }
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

/// The time the cached range shares with the query; the entry with the most is reused.
fn overlap_with_query(meta: &ResultCacheMeta, req: &CacheQueryRequest) -> i64 {
    meta.end_time.min(req.q_end_time) - meta.start_time.max(req.q_start_time)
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
    use config::meta::{
        search::{Query, Request, RequestEncoding, Response, SearchEventType},
        sql::OrderBy,
    };
    use datafusion::common::TableReference;
    use infra::schema::{STREAM_SCHEMAS_LATEST, SchemaCache};
    use proto::cluster_rpc::SearchQuery;
    use search::CachedQueryResponse;

    use super::*;
    use crate::Sql;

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
            keeps_empty_rows: false,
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
            keeps_empty_rows: false,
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

    #[test]
    fn test_clip_to_stream_min_ts_keeps_response_without_stream_stats() {
        let resp = CachedQueryResponse {
            response_start_time: 1000,
            response_end_time: 2000,
            ..Default::default()
        };
        let kept = clip_to_stream_min_ts("clip_org/logs/clip_stream/hash", resp.clone()).unwrap();
        assert_eq!(
            (kept.response_start_time, kept.response_end_time),
            (1000, 2000)
        );
        assert!(clip_to_stream_min_ts("bad_path", resp).is_some());
    }

    #[tokio::test]
    async fn test_remove_stale_cache_meta_keeps_recreated_file() {
        let file_path = "heal2_org/logs/heal2_stream/heal2_hash";
        let query_key = file_path.replace('/', "_");
        let file_name = "1000_2000_0_0.json";
        let meta = ResultCacheMeta {
            start_time: 1000,
            end_time: 2000,
            is_descending: false,
        };
        QUERY_RESULT_CACHE
            .write()
            .await
            .insert(query_key.clone(), vec![meta.clone()]);

        // a concurrent writer recreated the file between the read miss and the prune: keep the meta
        let abs_path = disk::get_file_path(&format!("results/{file_path}/{file_name}")).unwrap();
        tokio::fs::create_dir_all(std::path::Path::new(&abs_path).parent().unwrap())
            .await
            .unwrap();
        tokio::fs::write(&abs_path, b"x").await.unwrap();
        remove_stale_cache_meta(file_path, file_name, &query_key, &meta).await;
        assert!(QUERY_RESULT_CACHE.read().await.contains_key(&query_key));

        // with the file truly gone the stale meta is removed
        tokio::fs::remove_file(&abs_path).await.unwrap();
        remove_stale_cache_meta(file_path, file_name, &query_key, &meta).await;
        assert!(!QUERY_RESULT_CACHE.read().await.contains_key(&query_key));
    }

    #[tokio::test]
    async fn test_get_cached_results_heals_stale_meta_on_disk_miss() {
        let file_path = "heal_org/logs/heal_stream/heal_hash";
        let query_key = file_path.replace('/', "_");
        let meta = ResultCacheMeta {
            start_time: 1000,
            end_time: 2000,
            is_descending: false,
        };
        QUERY_RESULT_CACHE
            .write()
            .await
            .insert(query_key.clone(), vec![meta]);

        let cache_req = CacheQueryRequest {
            q_start_time: 1000,
            q_end_time: 2000,
            ts_column: "_timestamp".to_string(),
            is_descending: false,
        };
        let res = get_cached_results("heal_trace", file_path, cache_req).await;
        assert!(res.is_none());
        // the meta pointing at the missing file was removed on the miss
        assert!(!QUERY_RESULT_CACHE.read().await.contains_key(&query_key));
    }

    #[tokio::test]
    async fn test_check_cache() {
        // Test case 1: Basic cache check with valid SQL
        let trace_id = "test_trace_123";
        let org_id = "test_org";
        let stream_type = StreamType::Logs;

        // Add the stream to the STREAM_SCHEMA_LATEST cache
        let schema = Schema::new(vec![
            Field::new("_timestamp", arrow_schema::DataType::Int64, false),
            Field::new("message", arrow_schema::DataType::Utf8, true),
        ]);
        {
            let mut w = STREAM_SCHEMAS_LATEST.write().await;
            w.insert(
                format!("{org_id}/{stream_type}/logs"),
                SchemaCache::new(schema),
            );
        } // Lock is dropped here before calling check_cache

        let req = Request {
            query: Query {
                sql: "SELECT _timestamp, message FROM logs WHERE _timestamp >= 1640995200000000 AND _timestamp <= 1641081600000000 ORDER BY _timestamp DESC LIMIT 100".to_string(),
                start_time: 1640995200000000,
                end_time: 1641081600000000,
                size: 100,
                ..Default::default()
            },
            encoding: RequestEncoding::Empty,
            regions: vec![],
            clusters: vec![],
            timeout: 30,
            search_type: Some(SearchEventType::UI),
            search_event_context: None,
            use_cache: true,
            use_index: true,
            clear_cache: false,
            local_mode: None,
            agent_options: None,
            raw_streams: None,
        };
        let file_path = "test_org/logs/test_stream".to_string();
        let mut should_exec_query = true;

        // Parse SQL to get metadata (new signature requires this)
        let query: SearchQuery = req.query.clone().try_into().unwrap();
        let sql = Sql::new(&query, org_id, stream_type, req.search_type)
            .await
            .unwrap();
        let (result_ts_col, is_descending) = get_ts_col_order_by(&sql).unwrap_or_default();

        let result = check_cache(
            trace_id,
            org_id,
            &req,
            &file_path,
            &sql,
            &result_ts_col,
            is_descending,
            &mut should_exec_query,
        )
        .await;

        assert!(result.cache_query_response);
        assert_eq!(result.ts_column, "_timestamp");
        assert!(result.is_descending);
        assert_eq!(result.limit, 100);
        assert_eq!(result.file_path, "test_org/logs/test_stream");
    }

    const CLIP_HOUR: i64 = 3_600_000_000;
    const CLIP_START: i64 = 1_793_491_200_000_000;

    async fn store_cache_fixture(file_path: &str, meta: &ResultCacheMeta, response: &Response) {
        let file = format!("results/{file_path}/{}", disk::result_cache_file_name(meta));
        let path = disk::get_file_path(&file).unwrap();
        tokio::fs::create_dir_all(std::path::Path::new(&path).parent().unwrap())
            .await
            .unwrap();
        tokio::fs::write(&path, json::to_vec(response).unwrap())
            .await
            .unwrap();
        QUERY_RESULT_CACHE
            .write()
            .await
            .insert(file_path.replace('/', "_"), vec![meta.clone()]);
    }

    #[tokio::test]
    async fn test_get_cached_results_drops_raw_hit_at_exclusive_end() {
        let file_path = "clip_org/logs/clip_stream/raw";
        let end = CLIP_START + CLIP_HOUR;
        let meta = ResultCacheMeta {
            start_time: CLIP_START,
            end_time: end,
            is_descending: false,
        };
        let response = Response {
            hits: [CLIP_START, CLIP_START + 1, end]
                .map(|ts| json::json!({"_timestamp": ts}))
                .to_vec(),
            total: 3,
            ..Default::default()
        };
        store_cache_fixture(file_path, &meta, &response).await;
        let cache_req = CacheQueryRequest {
            q_start_time: CLIP_START,
            q_end_time: end,
            ts_column: "_timestamp".to_string(),
            is_descending: false,
        };
        let cached = get_cached_results("clip_trace", file_path, cache_req)
            .await
            .unwrap();
        assert_eq!(cached.cached_response.hits, response.hits[..2]);
    }
}
