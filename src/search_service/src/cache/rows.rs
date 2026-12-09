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

//! The row cache: one file per time cell of a time-ordered row query that found no rows, so the
//! next search of the query skips the cell.

use std::cmp::Reverse;

use bytes::Bytes;
use config::{
    get_config,
    meta::{
        search::{Request, Response},
        stream::StreamType,
    },
    utils::hash::sum64,
};
use infra::cache::file_data::disk;

/// Bump whenever a cached entry's layout or meaning changes, so older files stop matching.
const ROWS_CACHE_VERSION: &str = "rows-v1";

/// Where a query's empty cells live in the disk cache.
#[derive(Clone, Debug, PartialEq)]
pub struct RowsCacheKey {
    dir: String,
    is_descending: bool,
}

impl RowsCacheKey {
    /// The key of a planned request, or `None` when its cells must not be cached.
    pub fn new(
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        req: &Request,
        redaction_digest: Option<&str>,
        is_descending: bool,
    ) -> Option<Self> {
        let query = &req.query;
        // Startup turns the result cache off whenever the disk cache is off.
        if !req.use_cache
            || !get_config().common.result_cache_enabled
            || query.track_total_hits
            || query.analyze_profile
            || !super::is_time_range_cacheable(stream_type)
        {
            return None;
        }

        // A cell with no rows has none at any page size or offset, or after any row VRL.
        let body = serde_json::json!([
            ROWS_CACHE_VERSION,
            query.sql,
            query.quick_mode,
            query.timezone,
            req.regions,
            req.clusters,
            req.local_mode,
            query.uses_zo_fn,
            redaction_digest,
        ]);
        let hash = sum64(&body.to_string());

        Some(Self {
            dir: format!("results/{org_id}/{stream_type}/{stream_name}/{hash}"),
            is_descending,
        })
    }

    /// The disjoint empty cells inside `[start, end)`, oldest first; longer cells win overlaps.
    pub async fn cached_ranges(&self, (start, end): (i64, i64), max_len: i64) -> Vec<[i64; 2]> {
        let keys = disk::scan_keys(&self.dir, "json").await;
        usable_ranges(&keys, (start, end), max_len)
    }

    /// Removes every cached cell overlapping `[start, end)`, so a refresh leaves no stale cell.
    pub async fn clear(&self, start: i64, end: i64) {
        for key in disk::scan_keys(&self.dir, "json").await {
            if parse_range(&key).is_some_and(|range| overlaps(range, start, end)) {
                remove(&key).await;
            }
        }
    }

    /// The empty result of adjacent cached cells, read from the first one still on disk.
    pub async fn read_empty(&self, cells: &[[i64; 2]], size: i64) -> Option<Response> {
        let mut found = None;
        for &range in cells {
            found = self.read(range).await;
            if found.is_some() {
                break;
            }
        }

        let mut res = found?;
        res.size = size;
        res.took = 0;
        res.took_detail = Default::default();
        res.scan_files = 0;
        res.scan_size = 0;
        res.idx_scan_size = 0;
        res.scan_records = 0;
        res.result_cache_ratio = 100;
        res.peak_memory_usage = None;
        Some(res)
    }

    /// Caches a cell in the background when its complete search found no rows. A row VRL may
    /// drop every row, so its empty result says nothing about the cell.
    pub fn write(&self, range: [i64; 2], req: &Request, res: &Response) {
        let has_vrl = req.query.query_fn.as_deref().is_some_and(|f| !f.is_empty());
        if !res.hits.is_empty()
            || has_vrl
            || res.is_partial
            || !res.function_error.is_empty()
            || res.new_start_time.is_some()
            || res.new_end_time.is_some()
        {
            return;
        }

        let file = self.file(range);
        let res = res.clone();
        tokio::spawn(async move { store(file, res).await });
    }

    async fn read(&self, range: [i64; 2]) -> Option<Response> {
        let file = self.file(range);
        let data = disk::get(&file, None).await?;
        match serde_json::from_slice::<Response>(&data) {
            Ok(res) if res.hits.is_empty() => Some(res),
            Ok(_) => {
                log::warn!("[rows cache] dropping {file}, which holds rows");
                remove(&file).await;
                None
            }
            Err(e) => {
                log::warn!("[rows cache] dropping unreadable entry {file}: {e}");
                remove(&file).await;
                None
            }
        }
    }

    /// Named so the disk cache indexes it as a result file and the cache delete API removes it.
    fn file(&self, [start, end]: [i64; 2]) -> String {
        let dir = &self.dir;
        let desc = u8::from(self.is_descending);
        format!("{dir}/{start}_{end}_0_{desc}.json")
    }
}

async fn store(file: String, res: Response) {
    let data = match serde_json::to_vec(&res) {
        Ok(data) => data,
        Err(e) => {
            log::warn!("[rows cache] failed to serialize {file}: {e}");
            return;
        }
    };

    if let Err(e) = disk::set(&file, Bytes::from(data)).await {
        log::warn!("[rows cache] failed to write {file}: {e}");
    }
}

async fn remove(file: &str) {
    if let Err(e) = disk::remove(file).await {
        log::warn!("[rows cache] failed to remove {file}: {e}");
    }
}

fn parse_range(key: &str) -> Option<[i64; 2]> {
    let name = key.rsplit('/').next()?;
    let mut parts = name.split('_');
    let start = parts.next()?.parse().ok()?;
    let end = parts.next()?.parse().ok()?;
    Some([start, end])
}

/// The disjoint ranges of `keys` inside `[start, end)`, oldest first; a range longer than
/// `max_len` is left out, since a miss would search it again as one oversized partition.
fn usable_ranges(keys: &[String], (start, end): (i64, i64), max_len: i64) -> Vec<[i64; 2]> {
    let ranges = keys
        .iter()
        .filter_map(|key| parse_range(key))
        .filter(|[s, e]| *s >= start && *e <= end && s < e && e - s <= max_len)
        .collect();
    select_disjoint(ranges)
}

fn overlaps([s, e]: [i64; 2], start: i64, end: i64) -> bool {
    s < end && start < e
}

/// Keeps the longest ranges that do not overlap a longer one, sorted by start.
fn select_disjoint(mut ranges: Vec<[i64; 2]>) -> Vec<[i64; 2]> {
    ranges.sort_unstable_by_key(|[s, e]| (Reverse(e - s), *s));
    let mut selected: Vec<[i64; 2]> = Vec::new();
    for range in ranges {
        if selected
            .iter()
            .all(|kept| kept[1] <= range[0] || range[1] <= kept[0])
        {
            selected.push(range);
        }
    }
    selected.sort_unstable_by_key(|[s, _]| *s);
    selected
}

#[cfg(test)]
mod tests {
    use config::meta::search::{Request, Response, ResponseTook};
    use serde_json::json;

    use super::*;

    const FIVE_MINUTES: i64 = 5 * 60_000_000;

    fn rows(n: usize) -> Response {
        Response {
            hits: (0..n).map(|i| json!({ "i": i })).collect(),
            total: n,
            scan_size: 10,
            took_detail: ResponseTook {
                total: 9,
                ..Default::default()
            },
            ..Default::default()
        }
    }

    fn page(sql: &str, size: i64, from: i64) -> Request {
        let mut req = Request {
            use_cache: true,
            ..Default::default()
        };
        req.query.sql = sql.to_string();
        req.query.size = size;
        req.query.from = from;
        req
    }

    fn disk_key() -> (RowsCacheKey, Request) {
        let req = page(
            &format!("SELECT * FROM t -- {}", config::ider::ksuid()),
            100,
            0,
        );
        let key = RowsCacheKey::new("rows_io_org", StreamType::Logs, "t", &req, None, true);
        (key.unwrap(), req)
    }

    async fn wait_for(key: &RowsCacheKey, cells: &[[i64; 2]]) {
        for _ in 0..100 {
            if key.read_empty(cells, 0).await.is_some() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("cells {cells:?} were never written");
    }

    async fn nothing_written(key: &RowsCacheKey, range: [i64; 2]) -> bool {
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        key.cached_ranges((0, range[1]), range[1]).await.is_empty()
    }

    #[test]
    fn every_page_of_a_query_shares_its_cells() {
        let key = |req: &Request| RowsCacheKey::new("o", StreamType::Logs, "t", req, None, true);
        let first = key(&page("SELECT * FROM t", 50, 0)).unwrap();

        assert_eq!(key(&page("SELECT * FROM t", 50, 50)).unwrap(), first);
        assert_eq!(key(&page("SELECT * FROM t", -1, 0)).unwrap(), first);
        let mut with_vrl = page("SELECT * FROM t", 50, 0);
        with_vrl.query.query_fn = Some(".a = 1".to_string());
        assert_eq!(key(&with_vrl).unwrap(), first);
        assert_ne!(key(&page("SELECT a FROM t", 50, 0)).unwrap(), first);
    }

    #[tokio::test]
    async fn an_empty_cell_reads_back_as_a_free_empty_result_until_cleared() {
        let (key, req) = disk_key();
        let range = [0, FIVE_MINUTES];
        let mut empty = rows(0);
        empty.columns = vec!["a".to_string()];
        key.write(range, &req, &empty);
        wait_for(&key, &[range]).await;
        assert_eq!(
            key.cached_ranges((0, range[1]), range[1]).await,
            vec![range]
        );

        let res = key.read_empty(&[range], 30).await.unwrap();
        assert!(res.hits.is_empty());
        assert_eq!((res.size, res.scan_size, res.took_detail.total), (30, 0, 0));
        assert_eq!(res.result_cache_ratio, 100);
        assert_eq!(res.columns, vec!["a".to_string()]);

        key.clear(0, range[1]).await;
        assert!(key.read_empty(&[range], 30).await.is_none());
        assert!(key.cached_ranges((0, range[1]), range[1]).await.is_empty());
    }

    #[tokio::test]
    async fn a_run_reads_from_any_of_its_cells_still_on_disk() {
        let (key, req) = disk_key();
        let (older, newer) = ([0, FIVE_MINUTES], [FIVE_MINUTES, 2 * FIVE_MINUTES]);
        key.write(newer, &req, &rows(0));
        wait_for(&key, &[newer]).await;

        assert!(key.read_empty(&[older, newer], 50).await.is_some());
        assert!(key.read_empty(&[older], 50).await.is_none());
    }

    #[tokio::test]
    async fn cells_with_rows_or_doubtful_results_are_not_written() {
        let (key, req) = disk_key();
        let range = [0, FIVE_MINUTES];
        key.write(range, &req, &rows(3));
        let mut partial = rows(0);
        partial.is_partial = true;
        key.write(range, &req, &partial);
        let mut errored = rows(0);
        errored.function_error.push("capped".to_string());
        key.write(range, &req, &errored);
        let mut with_vrl = req.clone();
        with_vrl.query.query_fn = Some("abort".to_string());
        key.write(range, &with_vrl, &rows(0));

        assert!(nothing_written(&key, range).await);
    }

    #[test]
    fn longer_cells_win_overlaps() {
        let ranges = vec![[0, 10], [10, 20], [0, 30], [30, 40], [35, 40]];
        assert_eq!(select_disjoint(ranges), vec![[0, 30], [30, 40]]);
    }

    #[test]
    fn only_cells_inside_the_window_are_used() {
        let keys: Vec<String> = ["0_10", "10_20", "20_30", "25_40"]
            .iter()
            .map(|r| format!("results/o/logs/s/1/{r}_0_1.json"))
            .collect();
        assert_eq!(usable_ranges(&keys, (5, 30), 100), vec![[10, 20], [20, 30]]);
    }

    #[test]
    fn cells_longer_than_a_partition_are_not_used() {
        let keys: Vec<String> = ["0_10", "10_20", "0_20"]
            .iter()
            .map(|r| format!("results/o/logs/s/1/{r}_0_1.json"))
            .collect();
        assert_eq!(usable_ranges(&keys, (0, 30), 20), vec![[0, 20]]);
        assert_eq!(usable_ranges(&keys, (0, 30), 10), vec![[0, 10], [10, 20]]);
    }

    #[test]
    fn only_cells_inside_the_window_overlap_it() {
        assert!(overlaps([0, 10], 5, 20));
        assert!(overlaps([0, 30], 5, 20));
        assert!(!overlaps([0, 5], 5, 20));
        assert!(!overlaps([20, 30], 5, 20));
    }

    #[test]
    fn ranges_parse_from_cache_keys() {
        assert_eq!(
            parse_range("results/o/logs/s/1/100_200_0_1.json"),
            Some([100, 200])
        );
        assert_eq!(parse_range("results/o/logs/s/1/bad.json"), None);
    }

    #[test]
    fn the_key_skips_uncacheable_requests_and_tracks_what_finds_the_rows() {
        let mut req = page("SELECT * FROM t", 50, 0);
        let key = |req: &Request, t| RowsCacheKey::new("o", t, "t", req, None, true);

        let plain = key(&req, StreamType::Logs).unwrap();
        assert!(key(&req, StreamType::EnrichmentTables).is_none());

        req.local_mode = Some(true);
        assert_ne!(key(&req, StreamType::Logs).unwrap(), plain);
        req.local_mode = None;
        let (mut regions, mut clusters) = (req.clone(), req.clone());
        regions.regions = vec!["a".to_string()];
        clusters.clusters = vec!["a".to_string()];
        assert_ne!(
            key(&regions, StreamType::Logs).unwrap(),
            key(&clusters, StreamType::Logs).unwrap()
        );
        assert_ne!(
            RowsCacheKey::new("o", StreamType::Logs, "t", &req, Some("d"), true).unwrap(),
            plain
        );

        req.query.track_total_hits = true;
        assert!(key(&req, StreamType::Logs).is_none());
        req.query.track_total_hits = false;
        req.use_cache = false;
        assert!(key(&req, StreamType::Logs).is_none());
    }
}
