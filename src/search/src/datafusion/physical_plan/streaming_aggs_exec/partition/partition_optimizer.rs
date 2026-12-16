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

use config::meta::{search::Interval, sql::OrderBy};

use super::discovery::{CacheDiscoveryResult, CacheEntry, TimeRange};
use crate::datafusion::physical_plan::streaming_aggs_exec::state::{SliceSource, WindowFile};

/// The time slices of a streaming aggregation: slices read from cache files and slices to run.
#[derive(Debug, Clone, Default)]
pub struct StreamingAggsPartitionStrategy {
    pub cached: Vec<CachedPartition>,
    pub uncached: Vec<UncachedPartition>,
}

impl StreamingAggsPartitionStrategy {
    /// The slices in `order_by` order with where each gets its window state. A run slice keeps
    /// its window for later queries only when it is a whole interval that has settled.
    pub fn into_slices(
        self,
        order_by: OrderBy,
        interval: Interval,
        settled_before: i64,
    ) -> Vec<([i64; 2], SliceSource)> {
        let interval_micros = interval.get_interval_microseconds();
        let cached = self.cached.into_iter().map(|p| {
            let files = p.cache_files.into_iter().map(|f| f.file_path).collect();
            ([p.start_time, p.end_time], SliceSource::Cached(files))
        });
        let uncached = self.uncached.into_iter().map(|p| {
            let whole = p.end_time - p.start_time == interval_micros;
            let window = if whole && p.end_time < settled_before {
                WindowFile::Durable { read_later: true }
            } else {
                WindowFile::QueryLocal
            };
            ([p.start_time, p.end_time], SliceSource::Run(window))
        });
        let mut slices = cached.chain(uncached).collect::<Vec<_>>();
        slices.sort_by_key(|(range, _)| range[0]);
        if order_by == OrderBy::Desc {
            slices.reverse();
        }

        // No later slice reads the last slice's window.
        match slices.last_mut() {
            Some((_, SliceSource::Run(window @ WindowFile::QueryLocal))) => {
                *window = WindowFile::Skip
            }
            Some((_, SliceSource::Run(WindowFile::Durable { read_later }))) => *read_later = false,
            _ => {}
        }
        slices
    }
}

/// A slice served entirely by cache files, which discovery keeps disjoint.
#[derive(Debug, Clone)]
pub struct CachedPartition {
    pub cache_files: Vec<CacheEntry>,
    pub start_time: i64,
    pub end_time: i64,
}

impl CachedPartition {
    fn new(cache_files: Vec<CacheEntry>) -> Option<Self> {
        let start_time = cache_files.first()?.start_time;
        let end_time = cache_files.last()?.end_time;
        Some(Self {
            cache_files,
            start_time,
            end_time,
        })
    }
}

/// Represents a partition that needs to be executed (not in cache)
#[derive(Debug, Clone)]
pub struct UncachedPartition {
    pub start_time: i64,
    pub end_time: i64,
}

impl UncachedPartition {
    pub fn new(start_time: i64, end_time: i64) -> Self {
        Self {
            start_time,
            end_time,
        }
    }
}

/// Splits the query into cached slices and slices of `cache_interval` to run.
pub fn generate_optimal_partitions(
    discovery_result: CacheDiscoveryResult,
    cache_interval: Interval,
) -> StreamingAggsPartitionStrategy {
    // A fully cached query reads all its files in one slice.
    let cached = if discovery_result.uncached_ranges.is_empty() {
        CachedPartition::new(discovery_result.cached_ranges)
            .into_iter()
            .collect()
    } else {
        group_cache_entries_into_partitions(discovery_result.cached_ranges)
    };
    let uncached = generate_uncached_partitions(discovery_result.uncached_ranges, cache_interval);

    StreamingAggsPartitionStrategy { cached, uncached }
}

/// Discovery supplies sorted, disjoint ranges; a new slice starts at a gap or interval change.
fn group_cache_entries_into_partitions(cache_entries: Vec<CacheEntry>) -> Vec<CachedPartition> {
    let mut partitions = Vec::new();
    let mut group: Vec<CacheEntry> = Vec::new();
    for entry in cache_entries {
        if let Some(last) = group.last()
            && (entry.interval != last.interval || entry.start_time > last.end_time)
        {
            partitions.extend(CachedPartition::new(std::mem::take(&mut group)));
        }
        group.push(entry);
    }
    partitions.extend(CachedPartition::new(group));
    partitions
}

/// Generates uncached partitions from time ranges using the query's target interval
fn generate_uncached_partitions(
    uncached_ranges: Vec<TimeRange>,
    target_interval: Interval,
) -> Vec<UncachedPartition> {
    let mut partitions = Vec::new();

    for range in uncached_ranges {
        let range_partitions = generate_uncached_partitions_from_range(
            range.start_time,
            range.end_time,
            target_interval,
        );
        partitions.extend(range_partitions);
    }

    partitions
}

/// Generates uncached partitions for a single time range using the specified target interval
fn generate_uncached_partitions_from_range(
    start_time: i64,
    end_time: i64,
    target_interval: Interval,
) -> Vec<UncachedPartition> {
    let interval_micros = target_interval.get_interval_microseconds();
    let mut partitions = Vec::new();

    // Align start time to UTC boundary
    let aligned_start = align_time_to_interval(start_time, interval_micros, true);

    // If query starts before the first aligned boundary, create a non-aligned partition
    if start_time < aligned_start {
        partitions.push(UncachedPartition::new(
            start_time,
            aligned_start.min(end_time),
        ));
    }

    // Generate UTC-aligned partitions
    let mut current_time = aligned_start;
    while current_time < end_time {
        let partition_end = (current_time + interval_micros).min(end_time);

        partitions.push(UncachedPartition::new(current_time, partition_end));

        current_time = partition_end;
    }

    partitions
}

/// Aligns a timestamp to the nearest interval boundary
///
/// # Arguments
/// * `timestamp` - Timestamp in microseconds (assumed to be within reasonable bounds: year
///   1970-2200)
/// * `interval_micros` - Interval duration in microseconds (max: 2 days = 172,800,000,000)
/// * `round_up` - If true, rounds up to next boundary; if false, rounds down
///
/// # Safety
/// This function uses unchecked arithmetic. Integer overflow is not possible with realistic
/// timestamp values (years 1970-2200) and supported intervals (5min to 2 days). The maximum
/// result is bounded by `timestamp + interval_micros`, which is well within i64::MAX for
/// any reasonable query timestamp.
fn align_time_to_interval(timestamp: i64, interval_micros: i64, round_up: bool) -> i64 {
    let remainder = timestamp % interval_micros;
    if remainder == 0 {
        timestamp
    } else if round_up {
        timestamp + (interval_micros - remainder)
    } else {
        timestamp - remainder
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_align_time_to_interval() {
        let one_hour_micros = 3_600_000_000i64;

        // Already aligned
        assert_eq!(align_time_to_interval(0, one_hour_micros, true), 0);
        assert_eq!(align_time_to_interval(0, one_hour_micros, false), 0);
        assert_eq!(
            align_time_to_interval(one_hour_micros, one_hour_micros, true),
            one_hour_micros
        );

        // Not aligned - round up
        assert_eq!(
            align_time_to_interval(100, one_hour_micros, true),
            one_hour_micros
        );
        assert_eq!(
            align_time_to_interval(one_hour_micros + 100, one_hour_micros, true),
            one_hour_micros * 2
        );

        // Not aligned - round down
        assert_eq!(align_time_to_interval(100, one_hour_micros, false), 0);
        assert_eq!(
            align_time_to_interval(one_hour_micros + 100, one_hour_micros, false),
            one_hour_micros
        );
    }

    #[test]
    fn test_generate_uncached_partitions_from_range_aligned() {
        let five_min_micros = 300_000_000i64;

        // Query range that's perfectly aligned: 0 to 15 minutes (3 x 5-minute intervals)
        let partitions =
            generate_uncached_partitions_from_range(0, five_min_micros * 3, Interval::FiveMinutes);

        assert_eq!(partitions.len(), 3);

        for (i, partition) in partitions.iter().enumerate() {
            assert_eq!(partition.start_time, five_min_micros * i as i64);
            assert_eq!(partition.end_time, five_min_micros * (i as i64 + 1));
        }
    }

    #[test]
    fn test_generate_uncached_partitions_two_day_interval() {
        let two_days = Interval::TwoDays.get_interval_microseconds();
        let start = 1_700_000_123_000_000;
        let end = start + 100 * 86_400_000_000;
        let partitions = generate_uncached_partitions_from_range(start, end, Interval::TwoDays);

        assert_eq!(partitions.first().unwrap().start_time, start);
        assert_eq!(partitions.last().unwrap().end_time, end);
        for pair in partitions.windows(2) {
            assert_eq!(pair[0].end_time, pair[1].start_time);
        }
        let inner = &partitions[1..partitions.len() - 1];
        assert_eq!(inner.len(), 49);
        for p in inner {
            assert_eq!(p.start_time % two_days, 0);
            assert_eq!(p.end_time - p.start_time, two_days);
        }
        assert!(partitions[0].end_time - partitions[0].start_time < two_days);
    }

    #[test]
    fn test_generate_uncached_partitions_from_range_unaligned() {
        let five_min_micros = 300_000_000i64;

        // Query range that starts at a non-aligned time
        let start = 100_000; // 100ms offset
        let end = five_min_micros * 2 + 100_000; // 10min + 100ms

        let partitions = generate_uncached_partitions_from_range(start, end, Interval::FiveMinutes);

        // Should create: [100ms -> 5min], [5min -> 10min], [10min -> 10min+100ms]
        assert_eq!(partitions.len(), 3);

        // First partition: non-aligned start
        assert_eq!(partitions[0].start_time, start);
        assert_eq!(partitions[0].end_time, five_min_micros);

        // Middle partition: fully aligned
        assert_eq!(partitions[1].start_time, five_min_micros);
        assert_eq!(partitions[1].end_time, five_min_micros * 2);

        // Last partition: non-aligned end
        assert_eq!(partitions[2].start_time, five_min_micros * 2);
        assert_eq!(partitions[2].end_time, end);
    }

    #[test]
    fn test_group_cache_entries_same_interval() {
        let entries = vec![
            CacheEntry {
                file_path: "test1.arrow".to_string(),
                start_time: 0,
                end_time: 1000,
                interval: Interval::OneHour,
            },
            CacheEntry {
                file_path: "test2.arrow".to_string(),
                start_time: 1000,
                end_time: 2000,
                interval: Interval::OneHour,
            },
        ];

        let partitions = group_cache_entries_into_partitions(entries);

        assert_eq!(partitions.len(), 1);
        assert_eq!(partitions[0].start_time, 0);
        assert_eq!(partitions[0].end_time, 2000);
        assert_eq!(partitions[0].cache_files.len(), 2);
    }

    #[test]
    fn test_group_cache_entries_different_intervals() {
        let entries = vec![
            CacheEntry {
                file_path: "test1.arrow".to_string(),
                start_time: 0,
                end_time: 1000,
                interval: Interval::OneHour,
            },
            CacheEntry {
                file_path: "test2.arrow".to_string(),
                start_time: 1000,
                end_time: 2000,
                interval: Interval::FiveMinutes,
            },
        ];

        let partitions = group_cache_entries_into_partitions(entries);

        assert_eq!(partitions.len(), 2);
        assert_eq!(partitions[1].start_time, 1000);
    }

    #[test]
    fn test_group_cache_entries_with_gap() {
        let entries = vec![
            CacheEntry {
                file_path: "test1.arrow".to_string(),
                start_time: 0,
                end_time: 1000,
                interval: Interval::OneHour,
            },
            CacheEntry {
                file_path: "test2.arrow".to_string(),
                start_time: 2000, // Gap between 1000 and 2000
                end_time: 3000,
                interval: Interval::OneHour,
            },
        ];

        let partitions = group_cache_entries_into_partitions(entries);

        assert_eq!(partitions.len(), 2);
        assert_eq!(partitions[0].cache_files.len(), 1);
        assert_eq!(partitions[1].cache_files.len(), 1);
    }

    fn entry(start_time: i64, end_time: i64) -> CacheEntry {
        CacheEntry {
            file_path: format!("{start_time}_{end_time}.arrow"),
            start_time,
            end_time,
            interval: Interval::OneHour,
        }
    }

    fn discovery(cached: Vec<CacheEntry>, uncached: Vec<TimeRange>) -> CacheDiscoveryResult {
        CacheDiscoveryResult {
            cached_ranges: cached,
            uncached_ranges: uncached,
        }
    }

    fn files(names: &[&str]) -> SliceSource {
        SliceSource::Cached(names.iter().map(|name| name.to_string()).collect())
    }

    #[test]
    fn test_generate_optimal_partitions_fully_cached() {
        let strategy = generate_optimal_partitions(
            discovery(vec![entry(0, 5000), entry(6000, 10000)], vec![]),
            Interval::OneHour,
        );

        assert!(strategy.uncached.is_empty());
        assert_eq!(
            strategy.into_slices(OrderBy::Asc, Interval::OneHour, i64::MAX),
            vec![([0, 10000], files(&["0_5000.arrow", "6000_10000.arrow"]))]
        );
    }

    #[test]
    fn test_run_slices_keep_only_whole_settled_windows() {
        let hour = Interval::OneHour.get_interval_microseconds();
        let strategy = generate_optimal_partitions(
            discovery(vec![], vec![TimeRange::new(hour / 2, hour * 4)]),
            Interval::OneHour,
        );

        assert_eq!(
            strategy.into_slices(OrderBy::Desc, Interval::OneHour, hour * 3 + 1),
            vec![
                (
                    [hour * 3, hour * 4],
                    SliceSource::Run(WindowFile::QueryLocal)
                ),
                (
                    [hour * 2, hour * 3],
                    SliceSource::Run(WindowFile::Durable { read_later: true })
                ),
                (
                    [hour, hour * 2],
                    SliceSource::Run(WindowFile::Durable { read_later: true })
                ),
                ([hour / 2, hour], SliceSource::Run(WindowFile::Skip)),
            ]
        );

        let strategy = generate_optimal_partitions(
            discovery(vec![], vec![TimeRange::new(hour, hour * 3)]),
            Interval::OneHour,
        );
        let durable = |read_later| SliceSource::Run(WindowFile::Durable { read_later });
        assert_eq!(
            strategy.into_slices(OrderBy::Asc, Interval::OneHour, i64::MAX),
            vec![
                ([hour, hour * 2], durable(true)),
                ([hour * 2, hour * 3], durable(false))
            ]
        );
    }

    #[test]
    fn test_generate_optimal_partitions_hybrid() {
        let hour = Interval::OneHour.get_interval_microseconds();
        let strategy = generate_optimal_partitions(
            discovery(vec![entry(0, hour)], vec![TimeRange::new(hour, hour * 2)]),
            Interval::OneHour,
        );

        assert_eq!(
            strategy.into_slices(OrderBy::Desc, Interval::OneHour, i64::MAX),
            vec![
                (
                    [hour, hour * 2],
                    SliceSource::Run(WindowFile::Durable { read_later: true })
                ),
                ([0, hour], files(&[&format!("0_{hour}.arrow")])),
            ]
        );
    }
}
