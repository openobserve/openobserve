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

//! The row cache: one file per time cell of a time-ordered row query, holding the rows that
//! cell's search returned.

use std::cmp::Reverse;

use bytes::Bytes;
use config::{
    QUERY_WITH_NO_LIMIT, get_config,
    meta::{
        search::{Request, Response},
        stream::StreamType,
    },
    utils::hash::sum64,
};
use infra::cache::file_data::disk;
use serde::{Deserialize, Serialize};

/// Bump whenever a cached entry's layout or meaning changes, so older files stop matching.
const ROWS_CACHE_VERSION: &str = "rows-v3";

/// A full result bucket frees 10x the incoming file, so a cell stays a hundredth of the bucket.
const MAX_CELL_SHARE_OF_BUCKET: usize = 100;

/// Where one query's cached cells live in the disk cache.
#[derive(Clone, Debug, PartialEq)]
pub struct RowsCacheKey {
    dir: String,
    is_descending: bool,
    has_sql_limit: bool,
    has_row_vrl: bool,
}

impl RowsCacheKey {
    /// The key of a planned request, or `None` when its rows must not be cached.
    pub fn new(
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        req: &Request,
        redaction_digest: Option<&str>,
        is_descending: bool,
        has_sql_limit: bool,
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

        // Serialized as one JSON value so no field's text can shift into another's.
        let body = serde_json::json!([
            ROWS_CACHE_VERSION,
            query.sql,
            query.query_fn,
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
            has_sql_limit,
            has_row_vrl: query.query_fn.as_deref().is_some_and(|f| !f.is_empty()),
        })
    }

    /// The disjoint cached cells inside `[start, end)`, oldest first; longer cells win overlaps.
    /// Cells reaching before `retained_from` may hold rows retention has since deleted.
    pub async fn cached_ranges(
        &self,
        (start, end): (i64, i64),
        retained_from: i64,
        max_len: i64,
    ) -> Vec<[i64; 2]> {
        let keys = disk::scan_keys(&self.dir, "json").await;
        usable_ranges(&keys, (start.max(retained_from), end), max_len)
    }

    /// Removes every cached cell overlapping `[start, end)`, so a refresh leaves no stale cell.
    pub async fn clear(&self, start: i64, end: i64) {
        for key in disk::scan_keys(&self.dir, "json").await {
            if !parse_range(&key).is_some_and(|range| overlaps(range, start, end)) {
                continue;
            }
            if let Err(e) = disk::remove(&key).await {
                log::warn!("[rows cache] failed to clear {key}: {e}");
            }
        }
    }

    /// Adjacent cached cells, oldest first, read in the query's order and joined until they hold
    /// the `need` rows; `None` when a cell is missing or runs short before then.
    pub async fn read_cells(&self, cells: &[[i64; 2]], need: i64) -> Option<Response> {
        let mut ordered = cells.to_vec();
        if self.is_descending {
            ordered.reverse();
        }

        let mut joined: Option<Response> = None;
        let mut left = need;
        for range in ordered {
            if left == 0 && joined.is_some() {
                break;
            }
            let res = self.read(range, left).await?;
            if left > 0 {
                left -= res.hits.len() as i64;
            }
            match &mut joined {
                Some(acc) => {
                    acc.hits.extend(res.hits);
                    acc.total = acc.hits.len();
                }
                None => joined = Some(res),
            }
        }
        joined
    }

    /// The most rows a search asked for `size` rows returns, -1 when no size returns more; `None`
    /// for an unset size, which the engine caps with a warning the cache cannot replay.
    pub fn rows_returned(&self, size: i64) -> Option<i64> {
        if self.has_sql_limit || size <= QUERY_WITH_NO_LIMIT {
            Some(-1)
        } else if size > 0 {
            Some(size)
        } else {
            None
        }
    }

    /// Caches a cell's search result, which fetched `fetch` rows, in the background so the next
    /// partition does not wait; partial results are not cached.
    pub fn write(&self, range: [i64; 2], fetch: i64, res: &Response) {
        if res.is_partial
            || !res.function_error.is_empty()
            || res.new_start_time.is_some()
            || res.new_end_time.is_some()
        {
            return;
        }

        // A row VRL may drop rows, so a short result no longer proves the search read them all.
        let held = res.hits.len() as i64;
        let entry = RowsEntry {
            complete: fetch < 0 || (!self.has_row_vrl && held < fetch),
            response: res.clone(),
        };
        let file = self.file(range);
        tokio::spawn(async move { store(file, entry).await });
    }

    /// The cell's cached result when it holds the `need` rows a partition still asks for.
    async fn read(&self, range: [i64; 2], need: i64) -> Option<Response> {
        let file = self.file(range);
        let data = disk::get(&file, None).await?;
        let entry: RowsEntry = match serde_json::from_slice(&data) {
            Ok(entry) => entry,
            Err(e) => {
                log::warn!("[rows cache] dropping unreadable entry {file}: {e}");
                if let Err(e) = disk::remove(&file).await {
                    log::warn!("[rows cache] failed to remove {file}: {e}");
                }
                return None;
            }
        };
        entry.serve(need)
    }

    /// Named so the disk cache indexes it as a result file and the cache delete API removes it.
    fn file(&self, [start, end]: [i64; 2]) -> String {
        let dir = &self.dir;
        let desc = u8::from(self.is_descending);
        format!("{dir}/{start}_{end}_0_{desc}.json")
    }
}

/// One cached cell: its search result, and whether a larger size would return more rows.
#[derive(Serialize, Deserialize)]
struct RowsEntry {
    complete: bool,
    response: Response,
}

impl RowsEntry {
    fn serve(self, need: i64) -> Option<Response> {
        let held = self.response.hits.len() as i64;
        let enough = self.complete || (need >= 0 && held >= need);
        if !enough {
            return None;
        }

        let mut res = self.response;
        if need >= 0 {
            res.hits.truncate(need as usize);
        }
        res.total = res.hits.len();
        res.size = need;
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
}

/// The row count a cacheable cell fetches: `need` rounded up, so other pages can reuse it.
pub fn cell_fetch_size(need: i64) -> i64 {
    match need.checked_add(99) {
        Some(n) if need > 0 => n / 100 * 100,
        _ => need,
    }
}

async fn store(file: String, entry: RowsEntry) {
    let data = match serde_json::to_vec(&entry) {
        Ok(data) => data,
        Err(e) => {
            log::warn!("[rows cache] failed to serialize {file}: {e}");
            return;
        }
    };

    let max_bytes = get_config().disk_cache.result_max_size / MAX_CELL_SHARE_OF_BUCKET;
    if data.len() > max_bytes {
        log::info!(
            "[rows cache] skipping {file}: {} bytes exceed the {max_bytes} byte cell limit",
            data.len()
        );
        return;
    }

    // The disk cache keeps an existing file, so a refetched cell must replace it.
    if disk::exist(&file).await
        && let Err(e) = disk::remove(&file).await
    {
        log::warn!("[rows cache] failed to replace {file}: {e}");
        return;
    }
    if let Err(e) = disk::set(&file, Bytes::from(data)).await {
        log::warn!("[rows cache] failed to write {file}: {e}");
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

    fn entry(fetch: i64, rows: usize) -> RowsEntry {
        RowsEntry {
            complete: fetch < 0 || (rows as i64) < fetch,
            response: Response {
                hits: (0..rows).map(|i| json!({ "i": i })).collect(),
                total: rows,
                scan_size: 10,
                took_detail: ResponseTook {
                    total: 9,
                    ..Default::default()
                },
                ..Default::default()
            },
        }
    }

    #[test]
    fn a_complete_cell_serves_any_page() {
        let res = entry(100, 40).serve(70).unwrap();
        assert_eq!(res.hits.len(), 40);
        assert_eq!(res.total, 40);
        assert_eq!(res.scan_size, 0);
        assert_eq!(res.took_detail.total, 0);
        assert_eq!(res.result_cache_ratio, 100);
        assert_eq!(entry(100, 40).serve(-1).unwrap().hits.len(), 40);
    }

    #[test]
    fn a_cut_cell_serves_only_pages_it_holds() {
        assert_eq!(entry(100, 100).serve(30).unwrap().hits.len(), 30);
        assert_eq!(entry(100, 100).serve(100).unwrap().hits.len(), 100);
        assert!(entry(100, 100).serve(101).is_none());
        assert!(entry(100, 100).serve(-1).is_none());
        assert_eq!(entry(-1, 500).serve(-1).unwrap().hits.len(), 500);
    }

    #[test]
    fn cell_fetch_rounds_up_to_a_reusable_size() {
        assert_eq!(cell_fetch_size(30), 100);
        assert_eq!(cell_fetch_size(100), 100);
        assert_eq!(cell_fetch_size(101), 200);
        assert_eq!(cell_fetch_size(-1), -1);
        assert_eq!(cell_fetch_size(0), 0);
        assert_eq!(cell_fetch_size(i64::MAX), i64::MAX);
    }

    #[test]
    fn longer_cells_win_overlaps() {
        let ranges = vec![[0, 10], [10, 20], [0, 30], [30, 40], [35, 40]];
        assert_eq!(select_disjoint(ranges), vec![[0, 30], [30, 40]]);
    }

    #[test]
    fn cells_before_the_retained_data_are_not_used() {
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

    #[tokio::test]
    async fn adjacent_cells_join_newest_first_until_the_page_is_full() {
        let mut req = Request {
            use_cache: true,
            ..Default::default()
        };
        req.query.sql = format!("SELECT * FROM t -- {}", config::ider::ksuid());
        let key = RowsCacheKey::new(
            "rows_io_org",
            StreamType::Logs,
            "t",
            &req,
            None,
            true,
            false,
        )
        .unwrap();
        let five = 5 * 60_000_000;
        let (older, newer) = ([0, five], [five, 2 * five]);
        key.write(older, 100, &entry(100, 40).response);
        let mut newest = entry(100, 30).response;
        newest
            .hits
            .iter_mut()
            .for_each(|hit| hit["new"] = json!(true));
        key.write(newer, 100, &newest);
        wait_for(&key, &[older, newer]).await;

        let res = key.read_cells(&[older, newer], 50).await.unwrap();
        assert_eq!(res.hits.len(), 50);
        assert_eq!(res.total, 50);
        assert_eq!(res.hits[0]["new"], json!(true));
        assert!(res.hits[30].get("new").is_none());
        assert_eq!(
            key.read_cells(&[older, newer], -1)
                .await
                .unwrap()
                .hits
                .len(),
            70
        );

        key.clear(0, 2 * five).await;
        assert!(key.read_cells(&[older, newer], 50).await.is_none());
    }

    #[tokio::test]
    async fn a_full_page_stops_reading_the_older_cells() {
        let mut req = Request {
            use_cache: true,
            ..Default::default()
        };
        req.query.sql = format!("SELECT * FROM t LIMIT 500 -- {}", config::ider::ksuid());
        let key = RowsCacheKey::new("rows_io_org", StreamType::Logs, "t", &req, None, true, true)
            .unwrap();
        let five = 5 * 60_000_000;
        let (older, newer) = ([0, five], [five, 2 * five]);
        key.write(
            newer,
            key.rows_returned(500).unwrap(),
            &entry(500, 60).response,
        );
        wait_for(&key, &[newer]).await;

        // The older cell was never written, so only an early stop can serve the page.
        let res = key.read_cells(&[older, newer], 50).await.unwrap();
        assert_eq!(res.hits.len(), 50);
        assert!(key.read_cells(&[older, newer], 100).await.is_none());
    }

    async fn wait_for(key: &RowsCacheKey, cells: &[[i64; 2]]) {
        for _ in 0..100 {
            if key.read_cells(cells, -1).await.is_some() {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("cells {cells:?} were never written");
    }

    #[tokio::test]
    async fn a_written_cell_reads_back_until_cleared() {
        let mut req = Request {
            use_cache: true,
            ..Default::default()
        };
        req.query.sql = format!("SELECT * FROM t -- {}", config::ider::ksuid());
        let key = RowsCacheKey::new(
            "rows_io_org",
            StreamType::Logs,
            "t",
            &req,
            None,
            true,
            false,
        )
        .unwrap();
        let range = [0, 5 * 60_000_000];

        key.write(range, 100, &entry(100, 40).response);
        let mut read = None;
        for _ in 0..100 {
            read = key.read(range, 30).await;
            if read.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(read.unwrap().hits.len(), 30);
        assert_eq!(
            key.cached_ranges((0, range[1]), 0, range[1]).await,
            vec![range]
        );

        key.clear(0, range[1]).await;
        assert!(key.read(range, 30).await.is_none());
        assert!(
            key.cached_ranges((0, range[1]), 0, range[1])
                .await
                .is_empty()
        );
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
    fn a_sql_limit_cell_serves_every_page_it_can() {
        let req = Request {
            use_cache: true,
            ..Default::default()
        };
        let key = RowsCacheKey::new("o", StreamType::Logs, "t", &req, None, true, true).unwrap();
        // SQL LIMIT 1000 returned all 1000 rows although the page asked for 100.
        let fetch = key.rows_returned(cell_fetch_size(30)).unwrap();
        let cell = entry(fetch, 1000);
        assert_eq!(cell.serve(1500).unwrap().hits.len(), 1000);
    }

    #[test]
    fn an_unset_size_bypasses_the_cache() {
        let req = Request {
            use_cache: true,
            ..Default::default()
        };
        let key = RowsCacheKey::new("o", StreamType::Logs, "t", &req, None, true, false).unwrap();
        assert_eq!(key.rows_returned(-1), None);
        assert_eq!(key.rows_returned(0), None);
        assert_eq!(key.rows_returned(30), Some(30));
        assert_eq!(key.rows_returned(QUERY_WITH_NO_LIMIT), Some(-1));
    }

    #[tokio::test]
    async fn a_short_cell_after_a_row_vrl_is_not_complete() {
        let mut req = Request {
            use_cache: true,
            ..Default::default()
        };
        req.query.sql = format!("SELECT * FROM t -- {}", config::ider::ksuid());
        req.query.query_fn = Some("abort".to_string());
        let key = RowsCacheKey::new(
            "rows_io_org",
            StreamType::Logs,
            "t",
            &req,
            None,
            true,
            false,
        )
        .unwrap();
        let range = [0, 5 * 60_000_000];
        key.write(range, 100, &entry(100, 20).response);
        let mut read = None;
        for _ in 0..100 {
            read = key.read(range, 20).await;
            if read.is_some() {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        assert_eq!(read.unwrap().hits.len(), 20);
        assert!(key.read(range, 21).await.is_none());
    }

    #[test]
    fn the_key_skips_uncacheable_requests_and_tracks_the_vrl() {
        let mut req = Request {
            use_cache: true,
            ..Default::default()
        };
        req.query.sql = "SELECT * FROM t".to_string();
        let key = |req: &Request, t| RowsCacheKey::new("o", t, "t", req, None, true, false);

        let plain = key(&req, StreamType::Logs).unwrap();
        assert!(key(&req, StreamType::EnrichmentTables).is_none());

        req.query.query_fn = Some(".a = 1".to_string());
        assert_ne!(key(&req, StreamType::Logs).unwrap(), plain);
        let with_vrl = key(&req, StreamType::Logs).unwrap();
        req.local_mode = Some(true);
        assert_ne!(key(&req, StreamType::Logs).unwrap(), with_vrl);
        req.local_mode = None;
        req.query.uses_zo_fn = true;
        assert_ne!(key(&req, StreamType::Logs).unwrap(), with_vrl);
        req.query.uses_zo_fn = false;

        let (mut regions, mut clusters) = (req.clone(), req.clone());
        regions.regions = vec!["a".to_string()];
        clusters.clusters = vec!["a".to_string()];
        assert_ne!(
            key(&regions, StreamType::Logs).unwrap(),
            key(&clusters, StreamType::Logs).unwrap()
        );

        req.query.track_total_hits = true;
        assert!(key(&req, StreamType::Logs).is_none());
        req.query.track_total_hits = false;
        req.use_cache = false;
        assert!(key(&req, StreamType::Logs).is_none());
    }
}
