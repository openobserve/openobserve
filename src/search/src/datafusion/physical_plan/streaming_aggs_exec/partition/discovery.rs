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

/// Represents a time range that is not covered by cache
#[derive(Debug, Clone, PartialEq)]
pub struct TimeRange {
    pub start_time: i64,
    pub end_time: i64,
}

impl TimeRange {
    pub fn new(start_time: i64, end_time: i64) -> Self {
        Self {
            start_time,
            end_time,
        }
    }
}

/// Disjoint cache files inside the query range, sorted by start, and the gaps between them.
#[derive(Debug, Clone)]
pub struct CacheDiscoveryResult {
    pub cached_ranges: Vec<CacheEntry>,
    pub uncached_ranges: Vec<TimeRange>,
}

impl CacheDiscoveryResult {
    /// Creates an empty discovery result (no cache available) for the given time range
    pub fn empty(start_time: i64, end_time: i64) -> Self {
        Self {
            cached_ranges: vec![],
            uncached_ranges: vec![TimeRange::new(start_time, end_time)],
        }
    }

    fn from_entries(cache_entries: Vec<CacheEntry>, query_start: i64, query_end: i64) -> Self {
        let cached_ranges = select_disjoint_cache_entries(cache_entries);
        let uncached_ranges = calculate_uncached_ranges(&cached_ranges, query_start, query_end);
        Self {
            cached_ranges,
            uncached_ranges,
        }
    }
}

/// Discovers existing cache files for a given query
///
/// # Arguments
/// * `cache_file_path` - The base cache file path (e.g., "org_id/stream_type/stream_name/hash")
/// * `query_start` - Query start time in microseconds
/// * `query_end` - Query end time in microseconds
/// * `query_interval` - The interval of the query
///
/// # Returns
/// * `Ok(CacheDiscoveryResult)` - Discovery result with cached and uncached ranges
/// * `Err(std::io::Error)` - If cache directory cannot be accessed
pub async fn discover_cache_for_query(
    cache_file_path: &str,
    query_start: i64,
    query_end: i64,
    query_interval: Interval,
) -> std::io::Result<CacheDiscoveryResult> {
    let cache_path = format!(
        "{}{}/{}",
        config::get_config().common.data_cache_dir,
        STREAMING_AGGS_CACHE_DIR,
        cache_file_path
    );

    // If cache directory doesn't exist, return empty result
    if !tokio::fs::try_exists(&cache_path).await.unwrap_or(false) {
        return Ok(CacheDiscoveryResult::empty(query_start, query_end));
    }

    // Read all cache files in the directory asynchronously
    let mut read_dir = tokio::fs::read_dir(&cache_path).await?;
    let mut files = Vec::new();

    // Collect all directory entries
    while let Some(entry) = read_dir.next_entry().await? {
        files.push(entry);
    }

    let mut cache_entries = Vec::new();

    // Parse each cache file to extract metadata
    for file in files {
        let file_name = file.file_name();
        let file_name_str = match file_name.to_str() {
            Some(name) => name,
            None => continue,
        };

        // Skip temporary files
        if file_name_str.contains("_tmp") {
            continue;
        }

        // Parse the cache entry
        if let Some(entry) = parse_cache_file_name(cache_file_path, file_name_str)
            && entry.is_within(query_start, query_end, query_interval)
        {
            cache_entries.push(entry);
        }
    }

    Ok(CacheDiscoveryResult::from_entries(
        cache_entries,
        query_start,
        query_end,
    ))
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

/// Calculates the uncached ranges (gaps) in the query time range
fn calculate_uncached_ranges(
    cache_entries: &[CacheEntry],
    query_start: i64,
    query_end: i64,
) -> Vec<TimeRange> {
    if cache_entries.is_empty() {
        return vec![TimeRange::new(query_start, query_end)];
    }

    let mut uncached_ranges = Vec::new();
    let mut current_time = query_start;

    for entry in cache_entries {
        // If there's a gap before this entry, add it as uncached
        if current_time < entry.start_time {
            uncached_ranges.push(TimeRange::new(
                current_time,
                entry.start_time.min(query_end),
            ));
        }

        // Move current time to the end of this cached entry
        current_time = current_time.max(entry.end_time);

        // If we've covered the entire query range, stop
        if current_time >= query_end {
            break;
        }
    }

    // If there's still time left after the last cache entry, add it as uncached
    if current_time < query_end {
        uncached_ranges.push(TimeRange::new(current_time, query_end));
    }

    uncached_ranges
}

#[cfg(test)]
mod tests {
    use config::meta::{
        search::{CardinalityLevel, generate_aggregation_search_interval},
        sql::OrderBy,
    };

    use super::*;
    use crate::datafusion::physical_plan::streaming_aggs_exec::partition::partition_optimizer::generate_optimal_partitions;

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
            let discovery =
                CacheDiscoveryResult::from_entries(cache_entries, query_start, query_end);
            let interval =
                generate_aggregation_search_interval(query_start, query_end, CardinalityLevel::Low);
            let strategy = generate_optimal_partitions(discovery, interval);

            let ranges = strategy
                .into_slices(OrderBy::Asc, interval, i64::MAX)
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

        let discovery = CacheDiscoveryResult::from_entries(entries, query_start, query_end);
        assert_eq!(discovery.cached_ranges.len(), 2);
        assert_eq!(
            discovery.uncached_ranges,
            vec![
                TimeRange::new(query_start, 11 * two_days),
                TimeRange::new(13 * two_days, query_end),
            ]
        );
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

    #[test]
    fn test_calculate_uncached_ranges_no_cache() {
        let cache_entries = vec![];
        let ranges = calculate_uncached_ranges(&cache_entries, 0, 10000);

        assert_eq!(ranges.len(), 1);
        assert_eq!(ranges[0].start_time, 0);
        assert_eq!(ranges[0].end_time, 10000);
    }

    #[test]
    fn test_calculate_uncached_ranges_fully_cached() {
        let cache_entries = vec![
            CacheEntry {
                file_path: "test1.arrow".to_string(),
                start_time: 0,
                end_time: 5000,
                interval: Interval::OneHour,
            },
            CacheEntry {
                file_path: "test2.arrow".to_string(),
                start_time: 5000,
                end_time: 10000,
                interval: Interval::OneHour,
            },
        ];

        let ranges = calculate_uncached_ranges(&cache_entries, 0, 10000);
        assert_eq!(ranges.len(), 0); // No gaps
    }

    #[test]
    fn test_calculate_uncached_ranges_with_gaps() {
        let cache_entries = vec![
            CacheEntry {
                file_path: "test1.arrow".to_string(),
                start_time: 1000,
                end_time: 2000,
                interval: Interval::OneHour,
            },
            CacheEntry {
                file_path: "test2.arrow".to_string(),
                start_time: 5000,
                end_time: 7000,
                interval: Interval::OneHour,
            },
        ];

        let ranges = calculate_uncached_ranges(&cache_entries, 0, 10000);

        assert_eq!(ranges.len(), 3);
        assert_eq!(ranges[0].start_time, 0);
        assert_eq!(ranges[0].end_time, 1000);
        assert_eq!(ranges[1].start_time, 2000);
        assert_eq!(ranges[1].end_time, 5000);
        assert_eq!(ranges[2].start_time, 7000);
        assert_eq!(ranges[2].end_time, 10000);
    }
}
