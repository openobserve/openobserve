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
//! cell's search returned for one page.

use std::cmp::Reverse;

use bytes::Bytes;
use config::{
    get_config,
    meta::{
        search::{RawStreams, RedactionDigests, Response},
        sql::TableReferenceExt,
        stream::StreamType,
    },
    utils::hash::sum64,
};
use infra::cache::file_data::disk;

use crate::{
    datafusion::physical_optimizer::sdr_redact::RedactionCheck,
    input::{CacheMode, SearchInput},
    sql::Sql,
};

/// Bump whenever a cached entry's layout or meaning changes, so older files stop matching.
const ROWS_CACHE_VERSION: &str = "rows-v1";

/// A full result bucket frees 10x the incoming file, so a cell stays a hundredth of the bucket.
const MAX_CELL_SHARE_OF_BUCKET: usize = 100;

/// Where one page's cached cells live in the disk cache, and how many rows each one holds.
#[derive(Clone, Debug, PartialEq)]
pub struct RowsCacheKey {
    dir: String,
    is_descending: bool,
    /// The page size, which no later partition of the page exceeds.
    cell_rows: i64,
    /// An explicit SQL LIMIT, which a search returns whatever size it asks for; 0 when unset.
    sql_limit: i64,
    /// The redaction state the key was built under; a write is skipped once it changed.
    redaction: Option<RedactionCheck>,
}

impl RowsCacheKey {
    /// The key of a planned request, or `None` when its rows must not be cached.
    pub fn new(
        org_id: &str,
        stream_type: StreamType,
        stream_name: &str,
        input: &SearchInput,
        redaction_digest: Option<&str>,
        is_descending: bool,
        sql_limit: i64,
    ) -> Option<Self> {
        let req = &input.req;
        let query = &req.query;
        // Startup turns the result cache off whenever the disk cache is off. A later page skips
        // `from` rows across partitions, so its partitions fetch more than a first-page cell holds.
        if input.cache == CacheMode::Skip
            || query.from != 0
            || !get_config().common.result_cache_enabled
            || query.track_total_hits
            || query.analyze_profile
            || !super::is_time_range_cacheable(stream_type)
        {
            return None;
        }

        // Serialized as one JSON value so no field's text can shift into another's. The engine runs
        // the VRL after reading the rows, so it shapes none of them.
        let body = serde_json::json!([
            ROWS_CACHE_VERSION,
            query.sql,
            query.quick_mode,
            query.timezone,
            query.size,
            req.regions,
            req.clusters,
            req.local_mode,
            redaction_digest,
        ]);
        let hash = sum64(&body.to_string());

        Some(Self {
            dir: format!("results/{org_id}/{stream_type}/{stream_name}/{hash}"),
            is_descending,
            cell_rows: query.size,
            sql_limit,
            redaction: None,
        })
    }

    /// The key of a planned request and the cells it already holds in the SQL's window, or `None`
    /// when the request may not be cached.
    pub(crate) async fn lookup(
        sql: &Sql,
        is_descending: bool,
        planned: &SearchInput,
        raw_streams: &RawStreams,
        step: i64,
    ) -> Option<(Self, Vec<[i64; 2]>)> {
        let stream = sql.stream_names.first()?;
        // A `"traces"."foo"` table names its own type, which can differ from the request's.
        let stream_type = stream.get_stream_type(sql.stream_type);
        let redaction =
            RedactionCheck::new(&sql.org_id, sql.stream_type, &sql.stream_names, raw_streams);
        let mut key = Self::new(
            &sql.org_id,
            stream_type,
            stream.table(),
            planned,
            redaction.cache_digest().as_deref(),
            is_descending,
            // The context parses the SQL with no request size, so a limit here is the SQL's own.
            sql.limit.max(0),
        )?;
        key.redaction = Some(redaction);

        let (start, end) = sql.time_range;
        // A cleared cache still writes the cells it searches, so the next search reads them.
        let cached = if planned.cache == CacheMode::Refresh {
            key.clear(start, end).await;
            Vec::new()
        } else {
            let retained_from =
                infra::cache::stats::get_stream_stats(&sql.org_id, stream.table(), stream_type)
                    .doc_time_min;
            key.cached_ranges((start, end), retained_from, step).await
        };
        Some((key, cached))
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

    /// The row count a cell search asks for, so the cell serves every partition of the page.
    pub fn cell_rows(&self) -> i64 {
        self.cell_rows
    }

    /// The digests a cell search sends its scan nodes, so they match the ones the key hashes.
    pub fn redaction_digests(&self) -> Option<&RedactionDigests> {
        self.redaction.as_ref().map(RedactionCheck::digests)
    }

    /// Adjacent cached cells, oldest first, joined in the query's order into what a search of
    /// them for `need` rows returns; `None` when a cell the page reaches is missing.
    pub async fn read_cells(&self, cells: &[[i64; 2]], need: i64) -> Option<Response> {
        let mut ordered = cells.to_vec();
        if self.is_descending {
            ordered.reverse();
        }

        let shown = self.rows_shown(need);
        let mut joined: Option<Response> = None;
        for range in ordered {
            let full = joined
                .as_ref()
                .is_some_and(|res| shown >= 0 && res.hits.len() as i64 >= shown);
            if full {
                break;
            }

            let res = self.read(range).await?;
            match &mut joined {
                Some(acc) => acc.hits.extend(res.hits),
                None => joined = Some(res),
            }
        }

        let mut res = joined?;
        self.fit(&mut res, need);
        res.took = 0;
        res.took_detail = Default::default();
        res.cached_ratio = 0;
        res.scan_files = 0;
        res.scan_size = 0;
        res.idx_scan_size = 0;
        res.scan_records = 0;
        res.result_cache_ratio = 100;
        res.peak_memory_usage = None;
        Some(res)
    }

    /// Cuts a cell search's rows to what a search for `need` rows returns.
    pub fn fit(&self, res: &mut Response, need: i64) {
        let shown = self.rows_shown(need);
        if shown >= 0 {
            res.hits.truncate(shown as usize);
        }
        res.total = res.hits.len();
        res.size = shown;
    }

    /// Caches a cell's search result in the background so the next partition does not wait;
    /// partial results and cells over the size limit are not cached.
    pub fn write(&self, range: [i64; 2], res: &Response) {
        if let Some((file, data)) = self.cell_to_write(range, res) {
            tokio::spawn(async move { store(file, data).await });
        }
    }

    /// The file and bytes [`Self::write`] stores for a cell, or `None` when it must not be cached.
    fn cell_to_write(&self, range: [i64; 2], res: &Response) -> Option<(String, Bytes)> {
        if res.is_partial
            || !res.function_error.is_empty()
            || res.new_start_time.is_some()
            || res.new_end_time.is_some()
        {
            return None;
        }
        if self.redaction.as_ref().is_some_and(RedactionCheck::changed) {
            log::warn!(
                "[rows cache] skipping {}: the redaction state changed during the search",
                self.dir
            );
            return None;
        }

        let file = self.file(range);
        let data = match serde_json::to_vec(res) {
            Ok(data) => data,
            Err(e) => {
                log::warn!("[rows cache] failed to serialize {file}: {e}");
                return None;
            }
        };

        let max_bytes = get_config().disk_cache.result_max_size / MAX_CELL_SHARE_OF_BUCKET;
        if data.len() > max_bytes {
            log::info!(
                "[rows cache] skipping {file}: {} bytes exceed the {max_bytes} byte cell limit",
                data.len()
            );
            return None;
        }
        Some((file, Bytes::from(data)))
    }

    /// An explicit SQL LIMIT wins over the size a search asks for.
    fn rows_shown(&self, need: i64) -> i64 {
        if self.sql_limit > 0 {
            self.sql_limit
        } else {
            need
        }
    }

    async fn read(&self, range: [i64; 2]) -> Option<Response> {
        let file = self.file(range);
        let data = disk::get(&file, None).await?;
        match serde_json::from_slice(&data) {
            Ok(res) => Some(res),
            Err(e) => {
                log::warn!("[rows cache] dropping unreadable entry {file}: {e}");
                if let Err(e) = disk::remove(&file).await {
                    log::warn!("[rows cache] failed to remove {file}: {e}");
                }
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

async fn store(file: String, data: Bytes) {
    // The disk cache keeps an existing file, so a refetched cell must replace it.
    if disk::exist(&file).await
        && let Err(e) = disk::remove(&file).await
    {
        log::warn!("[rows cache] failed to replace {file}: {e}");
        return;
    }
    if let Err(e) = disk::set(&file, data).await {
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

    fn page(sql: &str, size: i64, from: i64) -> SearchInput {
        let req = Request::new(sql, 0, 0).with_size(size).with_from(from);
        SearchInput::new("t", "o", StreamType::Logs, req).with_cache(CacheMode::Use)
    }

    fn disk_key(sql_limit: i64) -> RowsCacheKey {
        let req = page(
            &format!("SELECT * FROM t -- {}", config::ider::ksuid()),
            100,
            0,
        );
        RowsCacheKey::new(
            "rows_io_org",
            StreamType::Logs,
            "t",
            &req,
            None,
            true,
            sql_limit,
        )
        .unwrap()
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

    #[test]
    fn only_the_first_page_is_cached_and_keyed_by_its_size() {
        let key =
            |req: &SearchInput| RowsCacheKey::new("o", StreamType::Logs, "t", req, None, true, 0);
        let first = key(&page("SELECT * FROM t", 50, 0)).unwrap();

        assert_eq!(first.cell_rows(), 50);
        assert!(key(&page("SELECT * FROM t", 50, 50)).is_none());
        assert_ne!(key(&page("SELECT * FROM t", 100, 0)).unwrap(), first);
        assert_eq!(
            key(&page("SELECT * FROM t", -1, 0)).unwrap().cell_rows(),
            -1
        );
    }

    #[test]
    fn a_cell_is_fit_to_what_its_partition_asked_for() {
        let key = RowsCacheKey::new(
            "o",
            StreamType::Logs,
            "t",
            &page("x", 100, 0),
            None,
            true,
            0,
        )
        .unwrap();
        let mut res = rows(100);
        key.fit(&mut res, 30);
        assert_eq!((res.hits.len(), res.total, res.size), (30, 30, 30));

        let mut all = rows(40);
        key.fit(&mut all, -1);
        assert_eq!((all.hits.len(), all.size), (40, -1));
    }

    #[test]
    fn a_sql_limit_wins_over_the_partition_size() {
        let key = RowsCacheKey::new(
            "o",
            StreamType::Logs,
            "t",
            &page("x", 500, 0),
            None,
            true,
            500,
        )
        .unwrap();
        let mut res = rows(500);
        key.fit(&mut res, 30);
        assert_eq!((res.hits.len(), res.size), (500, 500));
    }

    #[tokio::test]
    async fn adjacent_cells_join_newest_first_until_the_page_is_full() {
        let key = disk_key(0);
        let (older, newer) = ([0, FIVE_MINUTES], [FIVE_MINUTES, 2 * FIVE_MINUTES]);
        key.write(older, &rows(40));
        let mut newest = rows(30);
        newest.cached_ratio = 40;
        newest
            .hits
            .iter_mut()
            .for_each(|hit| hit["new"] = json!(true));
        key.write(newer, &newest);
        wait_for(&key, &[older, newer]).await;

        let res = key.read_cells(&[older, newer], 50).await.unwrap();
        assert_eq!((res.hits.len(), res.total, res.size), (50, 50, 50));
        assert_eq!(res.hits[0]["new"], json!(true));
        assert!(res.hits[30].get("new").is_none());
        assert_eq!((res.scan_size, res.took_detail.total), (0, 0));
        assert_eq!((res.result_cache_ratio, res.cached_ratio), (100, 0));
        let all = key.read_cells(&[older, newer], -1).await.unwrap();
        assert_eq!(all.hits.len(), 70);

        key.clear(0, 2 * FIVE_MINUTES).await;
        assert!(key.read_cells(&[older, newer], 50).await.is_none());
    }

    #[tokio::test]
    async fn a_full_page_stops_reading_the_older_cells() {
        let key = disk_key(0);
        let (older, newer) = ([0, FIVE_MINUTES], [FIVE_MINUTES, 2 * FIVE_MINUTES]);
        key.write(newer, &rows(60));
        wait_for(&key, &[newer]).await;

        // The older cell was never written, so only an early stop can serve the page.
        assert_eq!(
            key.read_cells(&[older, newer], 50)
                .await
                .unwrap()
                .hits
                .len(),
            50
        );
        assert!(key.read_cells(&[older, newer], 100).await.is_none());
    }

    #[test]
    fn partial_results_are_not_written() {
        let key = disk_key(0);
        let range = [0, FIVE_MINUTES];
        let mut partial = rows(10);
        partial.is_partial = true;
        assert!(key.cell_to_write(range, &partial).is_none());
        let mut errored = rows(10);
        errored.function_error.push("capped".to_string());
        assert!(key.cell_to_write(range, &errored).is_none());
        assert!(key.cell_to_write(range, &rows(10)).is_some());
    }

    fn sql_of(org_id: &str, stream: &str) -> Sql {
        Sql {
            sql: format!("SELECT * FROM {stream}"),
            is_complex: false,
            org_id: org_id.to_string(),
            stream_type: StreamType::Logs,
            stream_names: vec![datafusion::common::TableReference::from(stream)],
            has_match_all: false,
            equal_items: Default::default(),
            columns: Default::default(),
            aliases: vec![],
            schemas: Default::default(),
            limit: 0,
            offset: 0,
            time_range: (0, FIVE_MINUTES),
            group_by: vec![],
            order_by: vec![],
            histogram_interval: None,
            timezone: None,
            histogram_offset: None,
            sorted_by_time: true,
            raw_streams: Default::default(),
        }
    }

    async fn looked_up(org_id: &str, stream: &str) -> RowsCacheKey {
        let sql = format!("SELECT * FROM {stream} -- {}", config::ider::ksuid());
        let planned = page(&sql, 100, 0);
        let raw = RawStreams::default();
        let sql = sql_of(org_id, stream);
        RowsCacheKey::lookup(&sql, true, &planned, &raw, FIVE_MINUTES)
            .await
            .unwrap()
            .0
    }

    #[tokio::test]
    async fn a_looked_up_key_writes_while_its_redaction_state_holds() {
        #[cfg(feature = "enterprise")]
        let _ = o2_enterprise::enterprise::re_patterns::PATTERN_MANAGER
            .set(o2_enterprise::enterprise::re_patterns::PatternManager::empty());
        let key = looked_up("rows_io_org", "t").await;
        assert!(key.redaction_digests().is_some());
        let range = [0, FIVE_MINUTES];
        assert!(key.cell_to_write(range, &rows(10)).is_some());
        key.write(range, &rows(10));
        wait_for(&key, &[range]).await;
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_write_is_skipped_once_the_redaction_state_changed() {
        use config::meta::stream::PatternAssociation;
        use o2_enterprise::enterprise::re_patterns::{PATTERN_MANAGER, PatternManager};

        const ORG: &str = "rows_sdr_org";
        if PATTERN_MANAGER.get().is_none() {
            let _ = PATTERN_MANAGER.set(PatternManager::empty());
        }
        let mgr = PATTERN_MANAGER.get().unwrap();
        mgr.insert_pattern(infra::table::re_pattern::PatternEntry {
            id: "rows_sdr_secret".to_string(),
            org: ORG.to_string(),
            name: "rows_sdr_secret".to_string(),
            description: String::new(),
            created_by: String::new(),
            created_at: 0,
            updated_at: 0,
            pattern: r"SECRETVAL\d+".to_string(),
        });
        mgr.update_associations(
            ORG,
            StreamType::Logs,
            "app",
            vec![],
            vec![PatternAssociation {
                field: "msg".to_string(),
                pattern_id: "rows_sdr_secret".to_string(),
                policy: "Redact".to_string(),
                apply_at: "AtSearch".to_string(),
                ..Default::default()
            }],
        )
        .unwrap();

        let key = looked_up(ORG, "app").await;
        let protection = mgr
            .search_protection(ORG, StreamType::Logs, "app")
            .unwrap()
            .unwrap();
        let sent = key.redaction_digests().unwrap();
        assert_eq!(
            sent.get(StreamType::Logs, "app"),
            Some(protection.digest.as_str())
        );
        let range = [0, FIVE_MINUTES];
        assert!(key.cell_to_write(range, &rows(10)).is_some());

        mgr.remove_stream_associations(ORG, StreamType::Logs, "app");
        assert!(key.cell_to_write(range, &rows(10)).is_none());
    }

    #[tokio::test]
    async fn a_written_cell_reads_back_until_cleared() {
        let key = disk_key(0);
        let range = [0, FIVE_MINUTES];
        key.write(range, &rows(40));
        wait_for(&key, &[range]).await;
        assert_eq!(
            key.cached_ranges((0, range[1]), 0, range[1]).await,
            vec![range]
        );

        key.clear(0, range[1]).await;
        assert!(key.read_cells(&[range], 30).await.is_none());
        assert!(
            key.cached_ranges((0, range[1]), 0, range[1])
                .await
                .is_empty()
        );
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

    #[test]
    fn ranges_parse_from_cache_keys() {
        assert_eq!(
            parse_range("results/o/logs/s/1/100_200_0_1.json"),
            Some([100, 200])
        );
        assert_eq!(parse_range("results/o/logs/s/1/bad.json"), None);
    }

    #[test]
    fn the_key_skips_uncacheable_requests_and_tracks_what_shapes_the_rows() {
        let mut input = page("SELECT * FROM t", 50, 0);
        let key = |input: &SearchInput, t| RowsCacheKey::new("o", t, "t", input, None, true, 0);

        let plain = key(&input, StreamType::Logs).unwrap();
        assert!(key(&input, StreamType::EnrichmentTables).is_none());

        input.req.query.query_fn = Some(".a = 1".to_string());
        assert_eq!(key(&input, StreamType::Logs).unwrap(), plain);
        input.req.local_mode = Some(true);
        assert_ne!(key(&input, StreamType::Logs).unwrap(), plain);
        input.req.local_mode = None;

        let (mut regions, mut clusters) = (
            page("SELECT * FROM t", 50, 0),
            page("SELECT * FROM t", 50, 0),
        );
        regions.req.regions = vec!["a".to_string()];
        clusters.req.clusters = vec!["a".to_string()];
        assert_ne!(
            key(&regions, StreamType::Logs).unwrap(),
            key(&clusters, StreamType::Logs).unwrap()
        );

        input.req.query.track_total_hits = true;
        assert!(key(&input, StreamType::Logs).is_none());
        input.req.query.track_total_hits = false;
        input.cache = CacheMode::Skip;
        assert!(key(&input, StreamType::Logs).is_none());
    }
}
