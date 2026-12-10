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

//! Cuts time-ordered row queries (`PartitionMode::ByTime`) into partitions, on the row cache grid.

use config::{
    get_config,
    meta::{
        search::{RawStreams, Request},
        sql::{OrderBy, TableReferenceExt},
    },
    utils::time::{now_micros, second_micros},
};

#[cfg(feature = "enterprise")]
use crate::datafusion::physical_optimizer::sdr_redact::redaction_digest;
use crate::{cache::rows::RowsCacheKey, partition::sql_context::PartitionSqlContext};

const MIN_STEP_MICROS: i64 = 1_000_000;
const MINUTE_MICROS: i64 = 60 * MIN_STEP_MICROS;
/// Every row partition boundary inside the window sits on this grid, so cached cells of any query
/// line up with the partitions of the next one.
const CELL_MICROS: i64 = 5 * MINUTE_MICROS;

/// Where a row partition's result comes from.
#[derive(Clone, Debug, PartialEq)]
pub enum RowsSource {
    /// Adjacent cells the row cache holds, oldest first, read as one partition.
    Cached(Vec<[i64; 2]>),
    /// Whole cells past the delay window: searched, then cached.
    Cell,
    /// Searched and never cached.
    Uncached,
}

#[derive(Clone, Debug, PartialEq)]
pub struct RowsPartition {
    pub range: [i64; 2],
    pub source: RowsSource,
}

/// The row cache's cut of a time-ordered row query: its key and its partitions in read order.
pub(crate) struct RowsCachePlan {
    pub(crate) key: RowsCacheKey,
    pub(crate) parts: Vec<RowsPartition>,
}

/// The partition length of a time-ordered row query, sized by its estimated scan seconds; a
/// positive `max_query_range` (microseconds) caps it.
pub fn time_step(
    trace_id: &str,
    ctx: &PartitionSqlContext,
    total_secs: usize,
    max_query_range: i64,
) -> i64 {
    let cfg = get_config();
    let (start_time, end_time) = ctx.sql.time_range;
    let part_num = total_secs
        .div_ceil(cfg.limit.query_partition_by_secs)
        .clamp(1, cfg.limit.query_partition_max_num.max(1));
    let mut step = ((end_time - start_time) / part_num as i64).max(MIN_STEP_MICROS);
    step -= step % MIN_STEP_MICROS;
    // The range limit is whole hours, so capping keeps the step a whole number of seconds.
    if max_query_range > 0 {
        step = step.min(max_query_range);
    }
    log::info!(
        "[trace_id {trace_id}] search_partition: total_secs: {total_secs}, part_num: {part_num}, step: {step}"
    );
    step
}

/// Cuts a time-ordered row query on the row cache grid when the request may use the cache, and
/// plainly by the step otherwise.
pub(crate) async fn time_ordered_partitions(
    trace_id: &str,
    ctx: &PartitionSqlContext,
    planned: Option<&Request>,
    raw_streams: &RawStreams,
    step: i64,
) -> (Vec<[i64; 2]>, Option<RowsCachePlan>) {
    let (window, order) = (ctx.sql.time_range, ctx.sql_order_by);
    let lookup = match planned {
        Some(planned) => rows_cache_lookup(ctx, planned, raw_streams, step).await,
        None => None,
    };
    let Some((key, cached)) = lookup else {
        let parts = row_partitions(window, step, order, None);
        return (parts.iter().map(|part| part.range).collect(), None);
    };

    // Ingestion takes rows this far in the past, and a cached cell must not miss them.
    let limit = &get_config().limit;
    let settle = second_micros(limit.cache_delay_secs).max(limit.ingest_allowed_upto_micro);
    let cacheable_before = now_micros() - settle;
    let parts = row_partitions(window, step, order, Some((&cached, cacheable_before)));
    let partitions = parts.iter().map(|part| part.range).collect();
    let hits = parts
        .iter()
        .filter(|part| matches!(part.source, RowsSource::Cached(_)))
        .count();
    log::info!(
        "[trace_id {trace_id}] search_partition: row cache serves {hits} of {} partitions",
        parts.len()
    );
    (partitions, Some(RowsCachePlan { key, parts }))
}

/// The row cache key of a request and the cells it already holds in the window, or `None` when
/// the request may not be cached.
async fn rows_cache_lookup(
    ctx: &PartitionSqlContext,
    planned: &Request,
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))] raw_streams: &RawStreams,
    step: i64,
) -> Option<(RowsCacheKey, Vec<[i64; 2]>)> {
    let sql = &ctx.sql;
    let stream = sql.stream_names.first()?;
    // A `"traces"."foo"` table names its own type, which can differ from the request's.
    let stream_type = stream.get_stream_type(sql.stream_type);
    #[cfg(feature = "enterprise")]
    let digest = redaction_digest(
        &sql.org_id,
        sql.stream_type,
        &sql.stream_names,
        Some(raw_streams),
    );
    #[cfg(not(feature = "enterprise"))]
    let digest: Option<String> = None;
    let key = RowsCacheKey::new(
        &sql.org_id,
        stream_type,
        stream.table(),
        planned,
        digest.as_deref(),
        ctx.sql_order_by == OrderBy::Desc,
        // The context parses the SQL with no request size, so a limit here is the SQL's own.
        sql.limit.max(0),
    )?;

    let (start, end) = sql.time_range;
    // A cleared cache still writes the cells it searches, so the next search reads them.
    let cached = if planned.clear_cache {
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

/// Cuts a time-ordered row query into partitions no longer than `step`, in read order; with a
/// `grid` of cached cells and the cacheable end, it cuts on the row cache grid around them.
fn row_partitions(
    window: (i64, i64),
    step: i64,
    order: OrderBy,
    grid: Option<(&[[i64; 2]], i64)>,
) -> Vec<RowsPartition> {
    let mut parts = grid
        .and_then(|(cached, cacheable_before)| {
            grid_partitions(window, step, cached, cacheable_before)
        })
        .unwrap_or_else(|| plain_partitions(window, step));
    if order == OrderBy::Desc {
        parts.reverse();
    }

    let mini = get_config().limit.search_mini_partition_duration_secs as i64 * MIN_STEP_MICROS;
    split_first_partition(&mut parts, order, mini);
    parts
}

/// Oldest first; `None` when `step` is under one cell or the window holds no whole cell.
fn grid_partitions(
    window: (i64, i64),
    step: i64,
    cached: &[[i64; 2]],
    cacheable_before: i64,
) -> Option<Vec<RowsPartition>> {
    let (start, end) = window;
    if step < CELL_MICROS {
        return None;
    }

    let cell = CELL_MICROS;
    let cells_start = start + (cell - start.rem_euclid(cell)) % cell;
    let cells_end = end.div_euclid(cell) * cell;
    if cells_start >= cells_end {
        return None;
    }

    // Whole cells per partition, so each one stays no longer than `step`.
    let chunk = step - step % cell;
    let mut parts = Vec::new();
    push_uncached(&mut parts, start, cells_start);
    let mut at = cells_start;
    for run in cached_runs(cached, (cells_start, cells_end), step) {
        let (s, e) = (run[0][0], run[run.len() - 1][1]);
        push_cells(&mut parts, (at, s), chunk, cacheable_before);
        parts.push(RowsPartition {
            range: [s, e],
            source: RowsSource::Cached(run),
        });
        at = e;
    }
    push_cells(&mut parts, (at, cells_end), chunk, cacheable_before);
    push_uncached(&mut parts, cells_end, end);
    Some(parts)
}

/// Groups the cached cells on the grid inside `[start, end)` into runs of adjacent cells no longer
/// than `step` together, so a dashboard's many small refresh cells stay few partitions.
fn cached_runs(cached: &[[i64; 2]], (start, end): (i64, i64), step: i64) -> Vec<Vec<[i64; 2]>> {
    let mut runs: Vec<Vec<[i64; 2]>> = Vec::new();
    let mut at = start;
    for &[s, e] in cached {
        let on_grid = s % CELL_MICROS == 0 && e % CELL_MICROS == 0;
        if !on_grid || s < at || e > end {
            continue;
        }
        at = e;

        let joins = runs
            .last()
            .is_some_and(|run| run[run.len() - 1][1] == s && e - run[0][0] <= step);
        match runs.last_mut() {
            Some(run) if joins => run.push([s, e]),
            _ => runs.push(vec![[s, e]]),
        }
    }
    runs
}

/// Oldest first, every partition `step` long but the newest.
fn plain_partitions((start, end): (i64, i64), step: i64) -> Vec<RowsPartition> {
    let mut parts = Vec::new();
    push_cells(&mut parts, (start, end), step.max(1), i64::MIN);
    if parts.is_empty() {
        parts.push(RowsPartition {
            range: [start, end],
            source: RowsSource::Uncached,
        });
    }
    parts
}

fn push_uncached(parts: &mut Vec<RowsPartition>, start: i64, end: i64) {
    if start < end {
        parts.push(RowsPartition {
            range: [start, end],
            source: RowsSource::Uncached,
        });
    }
}

/// Cuts `[start, end)` into `chunk`-long partitions; only ones ending before `cacheable_before`
/// are cached.
fn push_cells(
    parts: &mut Vec<RowsPartition>,
    (start, end): (i64, i64),
    chunk: i64,
    cacheable_before: i64,
) {
    let mut at = start;
    while at < end {
        let next = (at + chunk).min(end);
        let source = if next <= cacheable_before {
            RowsSource::Cell
        } else {
            RowsSource::Uncached
        };
        parts.push(RowsPartition {
            range: [at, next],
            source,
        });
        at = next;
    }
}

/// Splits a `mini`-long piece off the first partition, so the first page comes fast; a cell
/// partition gives up whole cells, so both pieces stay cacheable.
fn split_first_partition(parts: &mut Vec<RowsPartition>, order: OrderBy, mini: i64) {
    let Some(first) = parts.first() else {
        return;
    };
    let [start, end] = first.range;
    let source = first.source.clone();
    let mini = match source {
        RowsSource::Cached(_) => return,
        RowsSource::Cell => (mini + CELL_MICROS - 1).div_euclid(CELL_MICROS) * CELL_MICROS,
        RowsSource::Uncached => mini,
    };
    if mini <= 0 || end - start <= mini {
        return;
    }

    let (head, rest) = if order == OrderBy::Desc {
        ([end - mini, end], [start, end - mini])
    } else {
        ([start, start + mini], [start + mini, end])
    };
    parts[0].range = head;
    parts.insert(
        1,
        RowsPartition {
            range: rest,
            source,
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    const M: i64 = MINUTE_MICROS;

    fn ranges(parts: &[RowsPartition], source: RowsSource) -> Vec<[i64; 2]> {
        let kind = std::mem::discriminant(&source);
        parts
            .iter()
            .filter(|p| std::mem::discriminant(&p.source) == kind)
            .map(|p| p.range)
            .collect()
    }

    fn any_cached() -> RowsSource {
        RowsSource::Cached(Vec::new())
    }

    #[test]
    fn cells_snap_to_the_grid_and_fragments_stay_uncached() {
        // 07:07..10:07 with a 30 minute step, everything past the delay window.
        let parts = row_partitions(
            (427 * M, 607 * M),
            30 * M,
            OrderBy::Asc,
            Some((&[], i64::MAX)),
        );
        assert_eq!(parts.first().unwrap().range[0], 427 * M);
        assert_eq!(parts.last().unwrap().range[1], 607 * M);
        let cells = ranges(&parts, RowsSource::Cell);
        assert_eq!(cells.first().unwrap(), &[430 * M, 460 * M]);
        assert_eq!(cells.last().unwrap(), &[580 * M, 605 * M]);
        assert!(parts.windows(2).all(|w| w[0].range[1] == w[1].range[0]));
    }

    #[test]
    fn cached_cells_split_the_gaps_newest_first() {
        let cached = [[540 * M, 570 * M], [570 * M, 600 * M]];
        let parts = row_partitions(
            (427 * M, 607 * M),
            30 * M,
            OrderBy::Desc,
            Some((&cached, i64::MAX)),
        );
        assert_eq!(
            ranges(&parts, any_cached()),
            vec![[570 * M, 600 * M], [540 * M, 570 * M]]
        );
        assert!(parts.windows(2).all(|w| w[0].range[0] == w[1].range[1]));
        assert_eq!(parts[0].source, RowsSource::Uncached);
    }

    #[test]
    fn adjacent_cached_cells_merge_up_to_the_step() {
        let cached = [
            [540 * M, 560 * M],
            [560 * M, 580 * M],
            [580 * M, 600 * M],
            [600 * M, 620 * M],
        ];
        let parts = row_partitions(
            (427 * M, 707 * M),
            60 * M,
            OrderBy::Asc,
            Some((&cached, i64::MAX)),
        );
        let runs: Vec<_> = parts
            .iter()
            .filter_map(|p| match &p.source {
                RowsSource::Cached(cells) => Some((p.range, cells.len())),
                _ => None,
            })
            .collect();
        assert_eq!(runs, vec![([540 * M, 600 * M], 3), ([600 * M, 620 * M], 1)]);
        assert!(parts.windows(2).all(|w| w[0].range[1] == w[1].range[0]));
    }

    #[test]
    fn cells_inside_the_delay_window_are_not_cached() {
        let parts = row_partitions((0, 120 * M), 30 * M, OrderBy::Asc, Some((&[], 60 * M)));
        assert_eq!(
            ranges(&parts, RowsSource::Cell),
            vec![[0, 5 * M], [5 * M, 30 * M], [30 * M, 60 * M]]
        );
        assert_eq!(ranges(&parts, RowsSource::Uncached).len(), 2);
    }

    #[test]
    fn a_partition_never_grows_past_the_step() {
        let parts = row_partitions((0, 600 * M), 47 * M, OrderBy::Asc, Some((&[], i64::MAX)));
        assert!(parts.iter().all(|p| p.range[1] - p.range[0] <= 47 * M));
    }

    #[test]
    fn a_step_under_one_cell_or_a_window_without_one_is_cut_plainly() {
        let parts = row_partitions((0, 600 * M), 4 * M, OrderBy::Desc, Some((&[], i64::MAX)));
        assert!(parts.iter().all(|p| p.source == RowsSource::Uncached));
        assert!(parts.iter().all(|p| p.range[1] - p.range[0] <= 4 * M));
        assert_eq!(parts[0].range, [599 * M, 600 * M]);
        assert!(parts.windows(2).all(|w| w[0].range[0] == w[1].range[1]));
        assert_eq!(parts.last().unwrap().range[0], 0);

        let short = row_partitions((M, 4 * M), 30 * M, OrderBy::Asc, Some((&[], i64::MAX)));
        assert_eq!(
            short.iter().map(|p| p.range).collect::<Vec<_>>(),
            vec![[M, 2 * M], [2 * M, 4 * M]]
        );
    }

    #[test]
    fn without_the_cache_the_window_is_cut_plainly() {
        let window = (427 * M + M / 2, 437 * M + M / 2);
        let plain = row_partitions(window, 30 * M, OrderBy::Desc, None);
        assert_eq!(
            plain.iter().map(|p| p.range).collect::<Vec<_>>(),
            vec![[436 * M + M / 2, window.1], [window.0, 436 * M + M / 2]]
        );
        assert!(plain.iter().all(|p| p.source == RowsSource::Uncached));

        let grid = row_partitions(window, 30 * M, OrderBy::Desc, Some((&[], i64::MAX)));
        assert!(grid.len() > plain.len());
    }

    #[test]
    fn partitions_stay_close_to_the_step() {
        // 119 minutes is just under two hours, which must not halve the partitions.
        let parts = row_partitions((0, 1200 * M), 119 * M, OrderBy::Asc, Some((&[], i64::MAX)));
        assert_eq!(
            parts[..2].iter().map(|p| p.range).collect::<Vec<_>>(),
            vec![[0, 5 * M], [5 * M, 115 * M]]
        );
        assert!(
            parts[2..]
                .iter()
                .all(|p| p.range[1] - p.range[0] >= 115 * M || p.range[1] == 1200 * M)
        );
        assert_eq!(parts.len(), 12);
    }

    #[test]
    fn the_newest_fragment_gives_up_a_mini_partition() {
        let mut parts = vec![RowsPartition {
            range: [0, 10 * M],
            source: RowsSource::Uncached,
        }];
        split_first_partition(&mut parts, OrderBy::Desc, M);
        assert_eq!(parts[0].range, [9 * M, 10 * M]);
        assert_eq!(parts[1].range, [0, 9 * M]);
    }

    #[test]
    fn a_first_cell_partition_gives_up_whole_cells() {
        let cell = |range| RowsPartition {
            range,
            source: RowsSource::Cell,
        };
        let mut parts = vec![cell([0, 30 * M])];
        split_first_partition(&mut parts, OrderBy::Desc, M);
        assert_eq!(parts, vec![cell([25 * M, 30 * M]), cell([0, 25 * M])]);

        let mut one_cell = vec![cell([0, 5 * M])];
        split_first_partition(&mut one_cell, OrderBy::Asc, M);
        assert_eq!(one_cell, vec![cell([0, 5 * M])]);

        let mut cached = vec![RowsPartition {
            range: [0, 30 * M],
            source: RowsSource::Cached(vec![[0, 30 * M]]),
        }];
        split_first_partition(&mut cached, OrderBy::Desc, M);
        assert_eq!(cached.len(), 1);
    }
}
