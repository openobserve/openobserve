// Copyright 2025 OpenObserve Inc.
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

use std::{cmp::Reverse, collections::BTreeMap};

use config::meta::search::Interval;
use infra::cache::file_data::disk;

use crate::datafusion::physical_plan::streaming_aggs_exec::files::STREAMING_AGGS_CACHE_DIR;

const MICROS_PER_MINUTE: i64 = 60 * 1_000_000;

/// Represents a single cache file entry with its metadata
#[derive(Debug, Clone, PartialEq)]
pub struct CacheEntry {
    pub file_path: String,
    pub start_time: i64,
    pub end_time: i64,
    pub interval: Interval,
}

impl CacheEntry {
    /// Whether this entry can serve the given range: its whole state merges into the result,
    /// so a file that extends past either edge would add rows outside the window.
    pub fn is_within(&self, start: i64, end: i64, interval: Interval) -> bool {
        self.start_time >= start && self.end_time <= end && self.interval <= interval
    }
}

/// The disjoint cache files inside the query range, sorted by start.
pub async fn discover_cache_files(
    cache_file_path: &str,
    query_start: i64,
    query_end: i64,
    query_interval: Interval,
) -> Vec<CacheEntry> {
    // The disk cache places keys under its bucket prefix and spreads them over its multi dirs.
    let prefix = format!("{STREAMING_AGGS_CACHE_DIR}/{cache_file_path}");
    let entries = disk::scan_keys(&prefix, "arrow")
        .await
        .into_iter()
        .filter_map(|key| {
            let name = key.rsplit('/').next()?;
            // A `_tmp` file belongs to one running query.
            if name.contains("_tmp") {
                return None;
            }
            parse_cache_file_name(cache_file_path, name)
        })
        .filter(|entry| entry.is_within(query_start, query_end, query_interval))
        .filter(|entry| is_readable(&entry.file_path))
        .collect();
    select_disjoint_cache_entries(entries)
}

/// Reads resolve a key to one multi dir by hash, so a file left in another dir after the dirs
/// changed is found by the scan but cannot be read.
fn is_readable(key: &str) -> bool {
    disk::get_file_path(key).is_some_and(|path| std::path::Path::new(&path).is_file())
}

fn select_disjoint_cache_entries(mut cache_entries: Vec<CacheEntry>) -> Vec<CacheEntry> {
    cache_entries.sort_unstable_by_key(|entry| {
        (
            Reverse(entry.interval.get_duration_minutes()),
            entry.start_time,
        )
    });

    let mut selected = BTreeMap::<i64, CacheEntry>::new();
    for entry in cache_entries {
        // With disjoint ranges, checking the last entry starting before this one's end suffices.
        if entry.start_time < entry.end_time
            && selected
                .range(..entry.end_time)
                .next_back()
                .is_none_or(|(_, existing)| existing.end_time <= entry.start_time)
        {
            selected.insert(entry.start_time, entry);
        }
    }
    selected.into_values().collect()
}

/// Parses a cache file name to extract cache entry metadata
fn parse_cache_file_name(cache_file_path: &str, file_name: &str) -> Option<CacheEntry> {
    // Remove file extension before parsing timestamps
    let name_without_ext = file_name
        .rsplit_once('.')
        .map(|(name, _)| name)
        .unwrap_or(file_name);

    let parts: Vec<&str> = name_without_ext.split('_').collect();
    if parts.len() < 2 {
        return None;
    }

    let start_time = parts[0].parse::<i64>().ok()?;
    let end_time = parts[1].parse::<i64>().ok()?;

    let interval = Interval::from((end_time - start_time) / MICROS_PER_MINUTE);

    // Build the full cache file path
    let full_cache_path = format!("{STREAMING_AGGS_CACHE_DIR}/{cache_file_path}/{file_name}",);

    Some(CacheEntry {
        file_path: full_cache_path,
        start_time,
        end_time,
        interval,
    })
}

#[cfg(test)]
mod tests {
    use config::meta::{
        search::{CardinalityLevel, generate_aggregation_search_interval},
        sql::OrderBy,
    };

    use super::*;
    use crate::datafusion::physical_plan::streaming_aggs_exec::{
        partition::partition_optimizer::plan_slices, state::SliceSource,
    };

    #[test]
    fn test_overlapping_cache_files_produce_disjoint_partitions() {
        let hour = 60 * MICROS_PER_MINUTE;
        for (start_minute, crossing_file) in [(60, None), (105, Some((105, 135)))] {
            let cache_entries = (120..1440)
                .step_by(120)
                .map(|start| (start, start + 120))
                .chain((1380..1500).step_by(30).map(|start| (start, start + 30)))
                .chain(crossing_file)
                .map(|(start, end)| {
                    let start = start * MICROS_PER_MINUTE;
                    let end = end * MICROS_PER_MINUTE;
                    parse_cache_file_name("test", &format!("{start}_{end}.arrow")).unwrap()
                })
                .collect();
            let query_start = start_minute * MICROS_PER_MINUTE;
            let query_end = 25 * hour;
            let entries = select_disjoint_cache_entries(cache_entries);
            let interval =
                generate_aggregation_search_interval(query_start, query_end, CardinalityLevel::Low);

            let ranges = plan_slices(
                entries,
                [query_start, query_end],
                interval,
                OrderBy::Asc,
                i64::MAX,
            )
            .into_iter()
            .map(|(range, _)| range)
            .collect::<Vec<_>>();
            assert_eq!(
                ranges,
                vec![
                    [query_start, 2 * hour],
                    [2 * hour, 24 * hour],
                    [24 * hour, query_end]
                ],
                "query starting at minute {start_minute}"
            );
        }
    }

    #[test]
    fn test_cache_entry_is_within() {
        let interval = Interval::OneHour;
        let entry = CacheEntry {
            file_path: "test.arrow".to_string(),
            start_time: 1000,
            end_time: 2000,
            interval,
        };

        assert!(entry.is_within(1000, 2000, interval)); // Same range
        assert!(entry.is_within(500, 2500, interval)); // Completely encompassed by the query

        // The file's rows outside the query window would be merged into the result
        assert!(!entry.is_within(500, 1500, interval)); // Query ends inside the file
        assert!(!entry.is_within(1500, 2500, interval)); // Query starts inside the file
        assert!(!entry.is_within(1200, 1800, interval)); // Query inside the file

        assert!(!entry.is_within(0, 1000, interval)); // Ends exactly at start
        assert!(!entry.is_within(2000, 3000, interval)); // Starts exactly at end
        assert!(!entry.is_within(500, 2500, Interval::ThirtyMinutes)); // Coarser than the query
    }

    #[test]
    fn test_two_day_cache_file_is_discovered() {
        let two_days = Interval::TwoDays.get_interval_microseconds();
        let query_start = 10 * two_days;
        let query_end = query_start + 50 * two_days + 7 * 60 * MICROS_PER_MINUTE;
        let entries: Vec<_> = (11..13)
            .map(|i| {
                let name = format!("{}_{}.arrow", i * two_days, (i + 1) * two_days);
                parse_cache_file_name("test", &name).unwrap()
            })
            .collect();
        assert!(entries.iter().all(|e| e.interval == Interval::TwoDays));
        assert!(entries[0].is_within(query_start, query_end, Interval::TwoDays));
        assert!(!entries[0].is_within(query_start, query_end, Interval::OneDay));

        let entries = select_disjoint_cache_entries(entries);
        let slices = plan_slices(
            entries,
            [query_start, query_end],
            Interval::TwoDays,
            OrderBy::Asc,
            i64::MAX,
        );
        assert_eq!(slices[0].0, [query_start, 11 * two_days]);
        assert_eq!(slices[1].0, [11 * two_days, 13 * two_days]);
        assert!(matches!(&slices[1].1, SliceSource::Cached(files) if files.len() == 2));
        assert_eq!(slices.last().unwrap().0[1], query_end);
    }

    #[test]
    fn test_interval_from_minutes() {
        assert_eq!(Interval::from(0), Interval::Zero);
        assert_eq!(Interval::from(5), Interval::FiveMinutes);
        assert_eq!(Interval::from(10), Interval::TenMinutes);
        assert_eq!(Interval::from(30), Interval::ThirtyMinutes);
        assert_eq!(Interval::from(60), Interval::OneHour);
        assert_eq!(Interval::from(120), Interval::TwoHours);
        assert_eq!(Interval::from(360), Interval::SixHours);
        assert_eq!(Interval::from(720), Interval::TwelveHours);
        assert_eq!(Interval::from(1440), Interval::OneDay);
        assert_eq!(Interval::from(2880), Interval::TwoDays);
        assert_eq!(Interval::from(999), Interval::Zero); // Unknown interval
    }

    #[tokio::test]
    async fn test_discover_finds_windows_where_the_disk_cache_writes_them() {
        let hour = 60 * MICROS_PER_MINUTE;
        let dir = "org_a/logs/s/discover_disk_paths";
        let names = [
            format!("0_{hour}.arrow"),
            format!("{hour}_{}_id_tmp.arrow", 2 * hour),
        ];
        let paths = names
            .iter()
            .map(|name| {
                let key = format!("{STREAMING_AGGS_CACHE_DIR}/{dir}/{name}");
                let path = disk::get_file_path(&key).unwrap();
                std::fs::create_dir_all(std::path::Path::new(&path).parent().unwrap()).unwrap();
                std::fs::write(&path, b"x").unwrap();
                path
            })
            .collect::<Vec<_>>();

        let found = discover_cache_files(dir, 0, 2 * hour, Interval::OneHour).await;

        paths.iter().for_each(|path| _ = std::fs::remove_file(path));
        let found = found
            .iter()
            .map(|e| e.file_path.as_str())
            .collect::<Vec<_>>();
        assert_eq!(
            found,
            [format!("{STREAMING_AGGS_CACHE_DIR}/{dir}/{}", names[0])]
        );
    }

    #[test]
    fn test_only_a_file_at_the_read_path_is_readable() {
        let key = format!("{STREAMING_AGGS_CACHE_DIR}/org_a/logs/s/readable/0_1.arrow");
        let path = disk::get_file_path(&key).unwrap();

        assert!(!is_readable(&key));
        std::fs::create_dir_all(std::path::Path::new(&path).parent().unwrap()).unwrap();
        std::fs::write(&path, b"x").unwrap();
        let readable = is_readable(&key);
        _ = std::fs::remove_file(&path);

        assert!(readable);
    }
}
