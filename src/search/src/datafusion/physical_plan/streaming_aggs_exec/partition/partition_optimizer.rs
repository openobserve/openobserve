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

use super::discovery::CacheEntry;
use crate::datafusion::physical_plan::streaming_aggs_exec::state::{SliceSource, WindowFile};

/// The slices of `[start, end]` in `order_by` order with where each gets its window state.
/// `entries` are sorted and disjoint; a run slice is persistent only as a whole, settled interval.
pub fn plan_slices(
    entries: Vec<CacheEntry>,
    [start, end]: [i64; 2],
    interval: Interval,
    order_by: OrderBy,
    settled_before: i64,
) -> Vec<([i64; 2], SliceSource)> {
    let interval_micros = interval.get_interval_microseconds();
    let gaps = uncached_ranges(&entries, start, end);
    let runs = gaps
        .iter()
        .flat_map(|&[gap_start, gap_end]| split_range(gap_start, gap_end, interval_micros))
        .map(|range| {
            let whole = range[1] - range[0] == interval_micros;
            let window = if whole && range[1] < settled_before {
                WindowFile::Persistent {
                    read_by_later_slices: true,
                }
            } else {
                WindowFile::QueryLocal
            };
            (range, SliceSource::Run(window))
        });

    let mut slices = cached_slices(entries, gaps.is_empty());
    slices.extend(runs);
    slices.sort_by_key(|(range, _)| range[0]);
    if order_by == OrderBy::Desc {
        slices.reverse();
    }

    // No later slice reads the last slice's window.
    match slices.last_mut() {
        Some((_, SliceSource::Run(window @ WindowFile::QueryLocal))) => *window = WindowFile::Skip,
        Some((
            _,
            SliceSource::Run(WindowFile::Persistent {
                read_by_later_slices,
            }),
        )) => *read_by_later_slices = false,
        _ => {}
    }
    slices
}

/// Groups adjacent files of one interval into a slice; a fully cached query reads all in one.
fn cached_slices(entries: Vec<CacheEntry>, fully_cached: bool) -> Vec<([i64; 2], SliceSource)> {
    let mut groups: Vec<Vec<CacheEntry>> = Vec::new();
    for entry in entries {
        let joins = |group: &Vec<CacheEntry>| {
            group.last().is_some_and(|last| {
                fully_cached
                    || (last.interval == entry.interval && entry.start_time <= last.end_time)
            })
        };
        match groups.last_mut() {
            Some(group) if joins(group) => group.push(entry),
            _ => groups.push(vec![entry]),
        }
    }

    groups
        .into_iter()
        .map(|group| {
            let range = [group[0].start_time, group[group.len() - 1].end_time];
            let files = group.into_iter().map(|entry| entry.file_path).collect();
            (range, SliceSource::Cached(files))
        })
        .collect()
}

/// The parts of `[start, end]` no cache file covers.
fn uncached_ranges(entries: &[CacheEntry], start: i64, end: i64) -> Vec<[i64; 2]> {
    let mut ranges = Vec::new();
    let mut cursor = start;
    for entry in entries {
        if cursor < entry.start_time {
            ranges.push([cursor, entry.start_time.min(end)]);
        }
        cursor = cursor.max(entry.end_time);
        if cursor >= end {
            break;
        }
    }
    if cursor < end {
        ranges.push([cursor, end]);
    }
    ranges
}

/// Cuts `[start, end]` at every interval boundary, so all but the edge slices are whole.
fn split_range(start: i64, end: i64, interval_micros: i64) -> Vec<[i64; 2]> {
    let mut ranges = Vec::new();
    let mut cursor = start;
    while cursor < end {
        let next = (cursor - cursor.rem_euclid(interval_micros) + interval_micros).min(end);
        ranges.push([cursor, next]);
        cursor = next;
    }
    ranges
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(start_time: i64, end_time: i64, interval: Interval) -> CacheEntry {
        CacheEntry {
            file_path: format!("{start_time}_{end_time}.arrow"),
            start_time,
            end_time,
            interval,
        }
    }

    fn hour_entry(start_time: i64, end_time: i64) -> CacheEntry {
        entry(start_time, end_time, Interval::OneHour)
    }

    fn files(names: &[&str]) -> SliceSource {
        SliceSource::Cached(names.iter().map(|name| name.to_string()).collect())
    }

    fn persistent(read_by_later_slices: bool) -> SliceSource {
        SliceSource::Run(WindowFile::Persistent {
            read_by_later_slices,
        })
    }

    #[test]
    fn test_split_range_cuts_at_interval_boundaries() {
        let five_min = Interval::FiveMinutes.get_interval_microseconds();
        assert_eq!(
            split_range(0, five_min * 3, five_min),
            vec![
                [0, five_min],
                [five_min, five_min * 2],
                [five_min * 2, five_min * 3]
            ]
        );

        let (start, end) = (100_000, five_min * 2 + 100_000);
        assert_eq!(
            split_range(start, end, five_min),
            vec![
                [start, five_min],
                [five_min, five_min * 2],
                [five_min * 2, end]
            ]
        );
        assert!(split_range(five_min, five_min, five_min).is_empty());
    }

    #[test]
    fn test_split_range_two_day_interval() {
        let two_days = Interval::TwoDays.get_interval_microseconds();
        let start = 1_700_000_123_000_000;
        let end = start + 100 * 86_400_000_000;
        let ranges = split_range(start, end, two_days);

        assert_eq!(ranges.first().unwrap()[0], start);
        assert_eq!(ranges.last().unwrap()[1], end);
        for pair in ranges.windows(2) {
            assert_eq!(pair[0][1], pair[1][0]);
        }
        let inner = &ranges[1..ranges.len() - 1];
        assert_eq!(inner.len(), 49);
        assert!(
            inner
                .iter()
                .all(|[s, e]| s % two_days == 0 && e - s == two_days)
        );
        assert!(ranges[0][1] - ranges[0][0] < two_days);
    }

    #[test]
    fn test_uncached_ranges() {
        assert_eq!(uncached_ranges(&[], 0, 10000), vec![[0, 10000]]);
        let contiguous = [hour_entry(0, 5000), hour_entry(5000, 10000)];
        assert!(uncached_ranges(&contiguous, 0, 10000).is_empty());
        let gapped = [hour_entry(1000, 2000), hour_entry(5000, 7000)];
        assert_eq!(
            uncached_ranges(&gapped, 0, 10000),
            vec![[0, 1000], [2000, 5000], [7000, 10000]]
        );
    }

    #[test]
    fn test_cached_slices_split_at_gaps_and_interval_changes() {
        let same = vec![hour_entry(0, 1000), hour_entry(1000, 2000)];
        assert_eq!(
            cached_slices(same, false),
            vec![([0, 2000], files(&["0_1000.arrow", "1000_2000.arrow"]))]
        );

        let mixed = vec![
            hour_entry(0, 1000),
            entry(1000, 2000, Interval::FiveMinutes),
        ];
        let ranges = |slices: Vec<([i64; 2], SliceSource)>| {
            slices
                .into_iter()
                .map(|(range, _)| range)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            ranges(cached_slices(mixed.clone(), false)),
            vec![[0, 1000], [1000, 2000]]
        );
        assert_eq!(ranges(cached_slices(mixed, true)), vec![[0, 2000]]);

        let gapped = vec![hour_entry(0, 1000), hour_entry(2000, 3000)];
        assert_eq!(
            ranges(cached_slices(gapped, false)),
            vec![[0, 1000], [2000, 3000]]
        );
    }

    #[test]
    fn test_fully_cached_query_is_one_slice() {
        let hour = Interval::OneHour.get_interval_microseconds();
        let entries = vec![
            hour_entry(0, hour),
            entry(hour, hour * 2, Interval::ThirtyMinutes),
        ];
        assert_eq!(
            plan_slices(
                entries,
                [0, hour * 2],
                Interval::OneHour,
                OrderBy::Asc,
                i64::MAX
            ),
            vec![(
                [0, hour * 2],
                files(&[
                    &format!("0_{hour}.arrow"),
                    &format!("{hour}_{}.arrow", hour * 2)
                ])
            )]
        );
    }

    #[test]
    fn test_run_slices_keep_only_whole_settled_windows() {
        let hour = Interval::OneHour.get_interval_microseconds();
        assert_eq!(
            plan_slices(
                vec![],
                [hour / 2, hour * 4],
                Interval::OneHour,
                OrderBy::Desc,
                hour * 3 + 1
            ),
            vec![
                (
                    [hour * 3, hour * 4],
                    SliceSource::Run(WindowFile::QueryLocal)
                ),
                ([hour * 2, hour * 3], persistent(true)),
                ([hour, hour * 2], persistent(true)),
                ([hour / 2, hour], SliceSource::Run(WindowFile::Skip)),
            ]
        );

        assert_eq!(
            plan_slices(
                vec![],
                [hour, hour * 3],
                Interval::OneHour,
                OrderBy::Asc,
                i64::MAX
            ),
            vec![
                ([hour, hour * 2], persistent(true)),
                ([hour * 2, hour * 3], persistent(false))
            ]
        );
    }

    #[test]
    fn test_hybrid_slices_in_desc_order() {
        let hour = Interval::OneHour.get_interval_microseconds();
        assert_eq!(
            plan_slices(
                vec![hour_entry(0, hour)],
                [0, hour * 2],
                Interval::OneHour,
                OrderBy::Desc,
                i64::MAX
            ),
            vec![
                ([hour, hour * 2], persistent(true)),
                ([0, hour], files(&[&format!("0_{hour}.arrow")])),
            ]
        );
    }
}
