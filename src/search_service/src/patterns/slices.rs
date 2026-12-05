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

use config::meta::search::Request;

use super::sample::{SliceSearch, run_slices, slice_request};

/// Time slices the query window is cut into for pattern-extraction sampling.
///
/// Each slice is fetched with its own `LIMIT`, so each contributes an equal share
/// of the sample and the clustering sees the whole window rather than only the
/// newest rows. Measured: 6 slices covered half as many populated time buckets as
/// 12, so 12 is the coverage/round-trip trade-off.
const EXTRACTION_TIME_SLICES: usize = 12;

/// Oversampling headroom over the requested size. The accumulator down-samples
/// uniformly to its own cap, so fetching a multiple keeps that down-sampling
/// meaningful while bounding memory; it also absorbs slices that hold less data
/// than their share and rows the accumulator discards (too-short text fields).
const EXTRACTION_OVERSAMPLE: i64 = 3;

/// Caps the extra count queries one dense slice costs.
const EXTRACTION_MAX_SUB_SLICES: usize = 8;

/// Caps the ranges one run counts and fetches, so a busy window costs a bounded number of queries.
const EXTRACTION_MAX_RANGES: usize = 24;

/// A LIMIT or a subquery/join/window changes meaning per slice, so such SQL runs once over the
/// window.
pub(super) fn can_slice_extraction(sql: &str) -> bool {
    config::utils::sql::is_time_splittable(sql).unwrap_or(false)
        && !config::utils::sql::has_limit_clause(sql)
}

/// Equal time slices covering `window`; a window too narrow to slice stays whole.
pub(super) fn extraction_slice_ranges((w_start, w_end): (i64, i64)) -> Vec<[i64; 2]> {
    let slices = if w_end - w_start > EXTRACTION_TIME_SLICES as i64 {
        EXTRACTION_TIME_SLICES
    } else {
        1
    };
    even_ranges([w_start, w_end], slices)
}

/// The ranges to fetch with their row counts, dense slices split, or the slices uncounted.
pub(super) async fn count_and_split(
    ctx: &SliceSearch<'_>,
    req: &Request,
    slices: Vec<[i64; 2]>,
    req_size: i64,
) -> (Vec<[i64; 2]>, Option<Vec<usize>>) {
    if !rows_countable(req) {
        return (slices, None);
    }
    let Some(rows) = count_slices(ctx, req, "c", &slices).await else {
        return (slices, None);
    };
    let split = split_dense_slices(&slices, &rows, fetch_share(req_size, None, slices.len()));
    let to_count: Vec<[i64; 2]> = split
        .iter()
        .filter(|(_, n)| n.is_none())
        .map(|(r, _)| *r)
        .collect();
    if to_count.is_empty() {
        return (slices, Some(rows));
    }
    let Some(sub_rows) = count_slices(ctx, req, "s", &to_count).await else {
        return (slices, None);
    };
    let rows = fill_counts(&split, sub_rows);
    (split.into_iter().map(|(r, _)| r).collect(), Some(rows))
}

/// Rows to fetch per range: the oversampled budget over the ranges holding rows [pure].
pub(super) fn fetch_share(req_size: i64, rows: Option<&[usize]>, ranges: usize) -> i64 {
    let non_empty = rows
        .map_or(ranges, |r| r.iter().filter(|&&n| n > 0).count())
        .max(1) as i64;
    // The 100-row floor is per slice; split ranges share it so small sizes don't read 8x more.
    let floor =
        (100 * EXTRACTION_TIME_SLICES as i64 / non_empty.max(EXTRACTION_TIME_SLICES as i64)).max(1);
    ((req_size * EXTRACTION_OVERSAMPLE) / non_empty).max(floor)
}

fn even_ranges([start, end]: [i64; 2], n: usize) -> Vec<[i64; 2]> {
    let step = (end - start) / n as i64;
    (0..n)
        .map(|i| {
            let s = start + (i as i64 * step);
            // Last range takes the remainder so integer division can't drop rows.
            let e = if i == n - 1 { end } else { s + step };
            [s, e]
        })
        .collect()
}

/// Whether a slice count matches what its fetch returns: a query function may drop rows [pure].
fn rows_countable(req: &Request) -> bool {
    req.query.query_fn.is_none()
}

/// Slices holding more than `limit` rows cut into equal sub-slices still to count [pure].
fn split_dense_slices(
    ranges: &[[i64; 2]],
    rows: &[usize],
    limit: i64,
) -> Vec<([i64; 2], Option<usize>)> {
    let pieces = allocate_pieces(rows, limit.max(1) as usize, EXTRACTION_MAX_RANGES);
    let mut out = Vec::with_capacity(ranges.len());
    for ((&range, &n), &pieces) in ranges.iter().zip(rows).zip(&pieces) {
        if pieces < 2 || range[1] - range[0] < pieces as i64 {
            out.push((range, Some(n)));
            continue;
        }
        out.extend(even_ranges(range, pieces).into_iter().map(|r| (r, None)));
    }
    out
}

/// Pieces per slice, densest slices first, `max_ranges` ranges in all [pure].
fn allocate_pieces(rows: &[usize], limit: usize, max_ranges: usize) -> Vec<usize> {
    let wanted: Vec<usize> = rows
        .iter()
        .map(|&n| n.div_ceil(limit).clamp(1, EXTRACTION_MAX_SUB_SLICES))
        .collect();
    let mut pieces = vec![1usize; rows.len()];
    for _ in rows.len()..max_ranges {
        let densest = (0..rows.len())
            .filter(|&i| pieces[i] < wanted[i])
            .max_by(|&a, &b| {
                (rows[a] * pieces[b])
                    .cmp(&(rows[b] * pieces[a]))
                    .then(b.cmp(&a))
            });
        let Some(i) = densest else {
            break;
        };
        pieces[i] += 1;
    }
    pieces
}

/// Counts in range order: known ones kept, the rest taken in turn from `sub_rows` [pure].
fn fill_counts(split: &[([i64; 2], Option<usize>)], sub_rows: Vec<usize>) -> Vec<usize> {
    let mut sub_rows = sub_rows.into_iter();
    split
        .iter()
        .map(|&(_, n)| n.or_else(|| sub_rows.next()).unwrap_or(0))
        .collect()
}

/// Row count of every slice, or `None` when any count fails.
async fn count_slices(
    ctx: &SliceSearch<'_>,
    req: &Request,
    label: &str,
    ranges: &[[i64; 2]],
) -> Option<Vec<usize>> {
    let reqs = ranges
        .iter()
        .map(|&range| {
            let mut count_req = slice_request(req, range, 1, None);
            count_req.query.track_total_hits = true;
            // A VRL function runs over the count row and could drop it, reading as zero rows.
            count_req.query.query_fn = None;
            count_req.query.uses_zo_fn = false;
            count_req
        })
        .collect();
    let mut rows = Vec::with_capacity(ranges.len());
    for result in run_slices(ctx, label, reqs).await {
        match result {
            Ok(res) if !res.is_partial => rows.push(res.total),
            Ok(res) => {
                log::warn!(
                    "[PATTERNS trace_id {}] Pattern extraction: slice count partial, using sample shares: {:?}",
                    ctx.trace_id,
                    res.function_error
                );
                return None;
            }
            Err(e) => {
                log::warn!(
                    "[PATTERNS trace_id {}] Pattern extraction: slice count failed, using sample shares: {e}",
                    ctx.trace_id
                );
                return None;
            }
        }
    }
    Some(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_can_slice_extraction() {
        assert!(can_slice_extraction("SELECT * FROM t WHERE a = 1"));
        assert!(!can_slice_extraction("SELECT * FROM t LIMIT 10"));
        assert!(!can_slice_extraction(
            "SELECT * FROM t WHERE k IN (SELECT k FROM t WHERE b = 1)"
        ));
    }

    #[test]
    fn test_rows_countable_only_without_a_query_function() {
        let mut req = config::meta::search::Request::default();
        assert!(rows_countable(&req));
        req.query.query_fn = Some("LmEgPSAx".to_string());
        assert!(!rows_countable(&req));
    }

    #[test]
    fn test_split_dense_slices() {
        // (slice, rows) -> pieces, for a limit of 10 rows; None marks a piece still to count
        type Piece = ([i64; 2], Option<usize>);
        let cases: Vec<([i64; 2], usize, Vec<Piece>)> = vec![
            ([0, 120], 10, vec![([0, 120], Some(10))]),
            (
                [0, 120],
                25,
                vec![([0, 40], None), ([40, 80], None), ([80, 120], None)],
            ),
            (
                [0, 800],
                1000,
                (0..8).map(|i| ([i * 100, i * 100 + 100], None)).collect(),
            ),
            ([0, 2], 30, vec![([0, 2], Some(30))]),
        ];
        for (range, rows, expected) in cases {
            assert_eq!(
                split_dense_slices(&[range], &[rows], 10),
                expected,
                "{range:?} {rows}"
            );
        }
    }

    #[test]
    fn test_allocate_pieces_caps_total_ranges() {
        // (rows per slice, limit, max ranges) -> pieces per slice, densest slices first
        let cases: Vec<(Vec<usize>, usize, usize, Vec<usize>)> = vec![
            (vec![1000; 12], 10, 24, vec![2; 12]),
            (
                [vec![1000], vec![5; 11]].concat(),
                10,
                24,
                [vec![8], vec![1; 11]].concat(),
            ),
            (vec![1000, 500], 10, 4, vec![3, 1]),
            (vec![15, 0], 10, 24, vec![2, 1]),
        ];
        for (rows, limit, max, expected) in cases {
            assert_eq!(allocate_pieces(&rows, limit, max), expected, "{rows:?}");
        }
    }

    #[test]
    fn test_fill_counts_takes_sub_counts_in_order() {
        let split = [
            ([0, 1], Some(5)),
            ([1, 2], None),
            ([2, 3], Some(0)),
            ([3, 4], None),
        ];
        assert_eq!(fill_counts(&split, vec![7, 9]), vec![5, 7, 0, 9]);
    }

    #[test]
    fn test_fetch_share_spreads_over_non_empty_ranges() {
        // (rows per range) -> share of 3 * 1200 rows
        let cases: [(Option<&[usize]>, usize, i64); 5] = [
            (None, 12, 300),
            (Some(&[5, 0, 0, 7]), 4, 1800),
            (Some(&[0, 0]), 2, 3600),
            (Some(&[1; 400]), 400, 9),
            (Some(&[1; 96]), 96, 37),
        ];
        for (rows, ranges, expected) in cases {
            assert_eq!(fetch_share(1200, rows, ranges), expected, "{rows:?}");
        }
    }
}
