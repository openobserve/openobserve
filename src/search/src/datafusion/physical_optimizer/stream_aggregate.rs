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

use std::sync::Arc;

use config::{datafusion::request::Request, meta::search::Interval};
use datafusion::{
    common::{
        DataFusionError, Result,
        tree_node::{Transformed, TreeNode, TreeNodeRecursion, TreeNodeRewriter},
    },
    config::ConfigOptions,
    logical_expr::{Expr, LogicalPlan, ScalarUDF, Volatility, expr::ScalarFunction},
    physical_expr::utils::collect_columns,
    physical_optimizer::PhysicalOptimizerRule,
    physical_plan::{
        ExecutionPlan,
        aggregates::{AggregateExec, AggregateMode},
    },
    prelude::SessionContext,
};
use hashbrown::HashSet;
use infra::errors::Error;
use parking_lot::Mutex;

use crate::{
    datafusion::{
        context::{SearchContextBuilder, register_table},
        physical_plan::streaming_aggs_exec::{
            exec::StreamingAggsExec,
            partition::{
                discovery::CacheEntry, partition_optimizer::StreamingAggsPartitionStrategy,
            },
            registry::GLOBAL_CACHE,
        },
    },
    sql::Sql,
};

/// Stable builtins whose value depends on when the query runs, with their DataFusion aliases.
const TIME_DEPENDENT_FUNCTIONS: [&str; 5] = [
    "now",
    "current_timestamp",
    "current_date",
    "today",
    "current_time",
];
const SCAN_LEAVES: [&str; 2] = ["NewEmptyExec", "DataSourceExec"];
/// Single-input nodes that never combine rows, so a slice's state needs only its own rows.
const ROW_WISE_NODES: [&str; 7] = [
    "FilterExec",
    "ProjectionExec",
    "RepartitionExec",
    "CoalescePartitionsExec",
    "CoalesceBatchesExec",
    "CooperativeExec",
    "SortExec",
];
const PARTIAL_TO_FINAL_NODES: [&str; 4] = [
    "RepartitionExec",
    "CoalescePartitionsExec",
    "CoalesceBatchesExec",
    "RemoteScanExec",
];

/// Where the aggregation cache stores per-slice state: `node` yields the Partial state that
/// `final_aggregate` merges.
#[derive(Debug, Clone)]
pub struct CachePoint {
    pub node: Arc<dyn ExecutionPlan>,
    pub final_aggregate: Arc<AggregateExec>,
    pub group_by_fields: Vec<String>,
}

/// Scores a cache file based on its interval and usefulness for the partition
/// Returns 0 if file should be excluded (interval < target_interval or no overlap)
/// Higher score = better file
fn score_cache_file(
    streaming_id: &str,
    file: &CacheEntry,
    partition_start: i64,
    partition_end: i64,
    target_interval: Interval,
) -> i64 {
    // Filter out files with interval < target_interval
    if file.interval.get_interval_microseconds() < target_interval.get_interval_microseconds() {
        log::debug!(
            "[streaming_id: {}] Excluding cache file {} (interval: {:?}) - smaller than target interval: {:?}",
            streaming_id,
            file.file_path,
            file.interval,
            target_interval
        );
        return 0; // Exclude smaller interval files
    }

    // Calculate overlap with partition
    let overlap_start = file.start_time.max(partition_start);
    let overlap_end = file.end_time.min(partition_end);
    let overlap_duration = (overlap_end - overlap_start).max(0);

    if overlap_duration <= 0 {
        return 0; // No overlap
    }

    // Prefer longer intervals (weight by interval duration)
    let interval_weight = file.interval.get_interval_microseconds();

    // Calculate usefulness percentage (how much of the file is actually needed)
    // Similar to ResultCacheSelectionStrategy::Both
    let file_duration = file.end_time - file.start_time;
    let usefulness = if file_duration > 0 {
        (overlap_duration * 100) / file_duration
    } else {
        0
    };

    // Combined score: interval weight * usefulness percentage
    // This prioritizes files with longer intervals that have good overlap
    let score = (interval_weight / 1_000_000) * usefulness; // Normalize to prevent overflow

    log::debug!(
        "[streaming_id: {}] Scoring cache file {}: interval={:?}, overlap={}μs, usefulness={}%, score={}",
        streaming_id,
        file.file_path,
        file.interval,
        overlap_duration,
        usefulness,
        score
    );

    score
}

/// Checks if a time range [start, end] is fully covered by existing ranges
fn is_fully_covered(covered: &[(i64, i64)], start: i64, end: i64) -> bool {
    for (c_start, c_end) in covered {
        if *c_start <= start && *c_end >= end {
            return true; // Fully covered
        }
    }
    false
}

/// Merges overlapping time ranges to simplify coverage tracking
fn merge_ranges(ranges: &mut Vec<(i64, i64)>) {
    if ranges.len() <= 1 {
        return;
    }
    ranges.sort_by_key(|r| r.0);
    let mut merged = vec![ranges[0]];
    for &(start, end) in &ranges[1..] {
        let last_idx = merged.len() - 1;
        if start <= merged[last_idx].1 {
            // Overlapping, merge
            merged[last_idx].1 = merged[last_idx].1.max(end);
        } else {
            merged.push((start, end));
        }
    }
    *ranges = merged;
}

/// Checks if entire time range [start, end] is fully covered by existing ranges
fn is_range_fully_covered(covered: &[(i64, i64)], start: i64, end: i64) -> bool {
    // Merge ranges first to get consolidated coverage
    let mut ranges = covered.to_vec();
    merge_ranges(&mut ranges);

    // Check if any single merged range covers [start, end]
    ranges.iter().any(|(s, e)| *s <= start && *e >= end)
}

/// Helper function to select files from a list and track coverage
/// Returns selected file paths and updates covered_ranges
fn select_from_files(
    streaming_id: &str,
    files: Vec<CacheEntry>,
    partition_start: i64,
    partition_end: i64,
    min_interval: Interval,
    covered_ranges: &mut Vec<(i64, i64)>,
) -> Vec<String> {
    let mut selected_files = Vec::new();

    // Score and sort files
    let mut scored_files: Vec<(CacheEntry, i64)> = files
        .into_iter()
        .map(|f| {
            let score = if min_interval == Interval::Zero
                || f.interval.get_interval_microseconds()
                    >= min_interval.get_interval_microseconds()
            {
                score_cache_file(
                    streaming_id,
                    &f,
                    partition_start,
                    partition_end,
                    min_interval,
                )
            } else {
                0
            };
            (f, score)
        })
        .filter(|(_, score)| *score > 0)
        .collect();

    // Sort by score (descending) - best files first
    scored_files.sort_by_key(|k| std::cmp::Reverse(k.1));

    // Greedy selection: pick files that cover uncovered time ranges
    for (file, score) in scored_files {
        let file_start = file.start_time.max(partition_start);
        let file_end = file.end_time.min(partition_end);

        // Check if this file covers any uncovered time
        if !is_fully_covered(covered_ranges, file_start, file_end) {
            log::debug!(
                "[streaming_id: {}] Selected cache file {} (score={}, interval={:?}) covering [{}, {}]",
                streaming_id,
                file.file_path,
                score,
                file.interval,
                file_start,
                file_end
            );
            selected_files.push(file.file_path.clone());
            covered_ranges.push((file_start, file_end));
            // Merge overlapping ranges to simplify future checks
            merge_ranges(covered_ranges);
        } else {
            log::debug!(
                "[streaming_id: {}] Skipped cache file {} (score={}, interval={:?}) - time range [{}, {}] already covered",
                streaming_id,
                file.file_path,
                score,
                file.interval,
                file_start,
                file_end
            );
        }
    }

    selected_files
}

/// Selects optimal cache files eliminating overlaps and preferring longer intervals
/// Uses a TWO-PASS greedy algorithm:
/// Pass 1: Prefer files with target_interval or larger (eliminates overlaps with smaller intervals)
/// Pass 2: Fill remaining gaps with smaller interval files (maximizes cache usage)
fn select_optimal_cache_files(
    streaming_id: &str,
    cache_files: Vec<CacheEntry>,
    partition_start: i64,
    partition_end: i64,
    target_interval: Interval,
) -> Vec<String> {
    if cache_files.is_empty() {
        return vec![];
    }

    let total_files = cache_files.len();

    // Partition files into preferred (>= target interval) and smaller (< target interval)
    let (preferred_files, smaller_files): (Vec<_>, Vec<_>) =
        cache_files.into_iter().partition(|f| {
            f.interval.get_interval_microseconds() >= target_interval.get_interval_microseconds()
        });

    log::debug!(
        "[streaming_id: {}] Cache file distribution for partition [{}, {}]: target_interval={:?}, preferred={}, smaller={}",
        streaming_id,
        partition_start,
        partition_end,
        target_interval,
        preferred_files.len(),
        smaller_files.len()
    );

    let mut selected_files = Vec::new();
    let mut covered_ranges: Vec<(i64, i64)> = Vec::new();

    // PASS 1: Select from preferred files (target interval or larger)
    if !preferred_files.is_empty() {
        log::debug!(
            "[streaming_id: {}] Pass 1: Selecting from {} preferred files (interval >= {:?})",
            streaming_id,
            preferred_files.len(),
            target_interval
        );

        let pass1_result = select_from_files(
            streaming_id,
            preferred_files,
            partition_start,
            partition_end,
            target_interval,
            &mut covered_ranges,
        );

        selected_files.extend(pass1_result.iter().cloned());

        log::debug!(
            "[streaming_id: {}] Pass 1 complete: selected {} files, coverage: {:?}",
            streaming_id,
            pass1_result.len(),
            covered_ranges
        );
    }

    // PASS 2: Fill gaps with smaller interval files if needed
    if !smaller_files.is_empty() {
        // Check if entire range is covered
        if !is_range_fully_covered(&covered_ranges, partition_start, partition_end) {
            log::info!(
                "[streaming_id: {}] Pass 2: Gaps exist in coverage - attempting to fill with {} smaller interval files",
                streaming_id,
                smaller_files.len()
            );

            let pass2_result = select_from_files(
                streaming_id,
                smaller_files,
                partition_start,
                partition_end,
                Interval::Zero, // Accept any interval for gap filling
                &mut covered_ranges,
            );

            if !pass2_result.is_empty() {
                log::info!(
                    "[streaming_id: {}] Pass 2 complete: filled gaps with {} smaller interval files",
                    streaming_id,
                    pass2_result.len()
                );
                selected_files.extend(pass2_result);
            } else {
                log::debug!(
                    "[streaming_id: {streaming_id}] Pass 2: No additional files needed to fill gaps"
                );
            }
        } else {
            log::debug!(
                "[streaming_id: {streaming_id}] Pass 2 skipped: Entire range [{partition_start}, {partition_end}] already covered by preferred files"
            );
        }
    }

    let coverage_status = if is_range_fully_covered(&covered_ranges, partition_start, partition_end)
    {
        "FULLY COVERED"
    } else {
        "PARTIAL COVERAGE"
    };

    log::info!(
        "[streaming_id: {}] Selected {} optimal cache files from {} total (eliminated overlaps, {} coverage) for partition [{}, {}]",
        streaming_id,
        selected_files.len(),
        total_files,
        coverage_status,
        partition_start,
        partition_end
    );

    selected_files
}

/// Checks if a partition [start_time, end_time] is fully cached based on the partition strategy
fn check_partition_cached_from_strategy(
    strategy: &StreamingAggsPartitionStrategy,
    start_time: i64,
    end_time: i64,
) -> bool {
    match strategy {
        StreamingAggsPartitionStrategy::FullyCached { .. } => {
            // All partitions are cached
            true
        }
        StreamingAggsPartitionStrategy::Hybrid {
            cached_partitions, ..
        } => {
            // Check if this partition is within any cached partition
            // A partition is cached if it's fully contained within a cached range
            cached_partitions
                .iter()
                .any(|cp| cp.start_time <= start_time && cp.end_time >= end_time)
        }
        StreamingAggsPartitionStrategy::NoCacheAvailable { .. } => {
            // No cache available
            false
        }
    }
}

/// Loads cache file paths from the partition strategy into GLOBAL_CACHE
/// This ensures that cached_files will be available when StreamingAggsExec executes
/// Uses optimal selection to eliminate overlapping files and prefer longer intervals
fn load_cache_files_from_strategy(
    streaming_id: &str,
    strategy: &StreamingAggsPartitionStrategy,
    start_time: i64,
    end_time: i64,
) {
    let cache_files: Vec<String> = match strategy {
        StreamingAggsPartitionStrategy::FullyCached { cache_files } => {
            // For fully cached queries, determine target interval from the cache files
            // Use the maximum interval found in the cache files as the target
            let target_interval = cache_files
                .iter()
                .map(|cf| cf.interval)
                .max_by_key(|interval| interval.get_interval_microseconds())
                .unwrap_or(Interval::Zero);

            log::debug!(
                "[streaming_id: {streaming_id}] FullyCached query: using target_interval={target_interval:?}"
            );

            // Select optimal files eliminating overlaps
            select_optimal_cache_files(
                streaming_id,
                cache_files.clone(),
                start_time,
                end_time,
                target_interval,
            )
        }
        StreamingAggsPartitionStrategy::Hybrid {
            cached_partitions, ..
        } => {
            // Find the cached partition(s) that cover this time range
            let matching_partitions: Vec<_> = cached_partitions
                .iter()
                .filter(|cp| cp.start_time <= start_time && cp.end_time >= end_time)
                .collect();

            if matching_partitions.is_empty() {
                log::debug!(
                    "[streaming_id: {streaming_id}] No matching cached partitions for time_range=[{start_time}, {end_time}]"
                );
                vec![]
            } else {
                // Use the interval from the matching cached partition as target
                // If multiple partitions match, use the maximum interval
                let target_interval = matching_partitions
                    .iter()
                    .map(|cp| cp.interval)
                    .max_by_key(|interval| interval.get_interval_microseconds())
                    .unwrap_or(Interval::Zero);

                log::debug!(
                    "[streaming_id: {streaming_id}] Hybrid query: found {} matching partitions, target_interval={:?}",
                    matching_partitions.len(),
                    target_interval
                );

                // Collect all cache files from matching partitions
                let all_cache_files: Vec<CacheEntry> = matching_partitions
                    .iter()
                    .flat_map(|cp| cp.cache_files.iter().cloned())
                    .collect();

                // Select optimal files eliminating overlaps
                select_optimal_cache_files(
                    streaming_id,
                    all_cache_files,
                    start_time,
                    end_time,
                    target_interval,
                )
            }
        }
        StreamingAggsPartitionStrategy::NoCacheAvailable { .. } => {
            // No cache files to load
            vec![]
        }
    };

    // Load each cache file path into GLOBAL_CACHE
    let num_files = cache_files.len();

    // Log all selected cache files before loading
    if !cache_files.is_empty() {
        log::debug!(
            "[streaming_id: {streaming_id}] Selected {num_files} OPTIMAL cache files (overlaps eliminated) for time_range=[{start_time}, {end_time}]: {cache_files:?}"
        );
    } else {
        log::warn!(
            "[streaming_id: {streaming_id}] No cache files selected for time_range=[{start_time}, {end_time}] - may need to execute query"
        );
    }

    for file_path in cache_files {
        GLOBAL_CACHE.insert(streaming_id.to_string(), file_path.clone());
        log::debug!(
            "[streaming_id: {streaming_id}] Loaded cache file into GLOBAL_CACHE: {file_path}"
        );
    }

    log::info!(
        "[streaming_id: {streaming_id}] Loaded {num_files} cache files from partition strategy for time_range=[{start_time}, {end_time}]",
    );
}

#[derive(Debug)]
pub struct StreamingAggsRule {
    id: String,
    start_time: i64,
    end_time: i64,
    is_complete_cache_hit: Arc<Mutex<bool>>,
    overwrite_cache: bool,
}

impl StreamingAggsRule {
    pub fn new(
        id: String,
        start_time: i64,
        end_time: i64,
        is_complete_cache_hit: Arc<Mutex<bool>>,
        overwrite_cache: bool,
    ) -> Self {
        Self {
            id,
            start_time,
            end_time,
            is_complete_cache_hit,
            overwrite_cache,
        }
    }
}

impl PhysicalOptimizerRule for StreamingAggsRule {
    fn optimize(
        &self,
        plan: Arc<dyn ExecutionPlan>,
        config: &ConfigOptions,
    ) -> Result<Arc<dyn ExecutionPlan>> {
        // Unwrapped, each slice reports only its own rows and the client keeps just the last slice.
        let Some(cache_point) = find_cache_point(&plan) else {
            return Err(DataFusionError::Plan(format!(
                "[streaming_id {}] streaming aggregation has no cache point in the plan",
                self.id
            )));
        };

        let mut rewriter = StreamingAggsRewriter::new(
            self.id.clone(),
            self.start_time,
            self.end_time,
            config.execution.target_partitions,
            cache_point,
            Arc::clone(&self.is_complete_cache_hit),
            self.overwrite_cache,
        )?;
        let plan = plan.rewrite(&mut rewriter)?.data;

        Ok(plan)
    }

    fn name(&self) -> &str {
        "StreamAggregateRule"
    }

    fn schema_check(&self) -> bool {
        true
    }
}

pub(crate) struct StreamingAggsRewriter {
    id: String,
    start_time: i64,
    end_time: i64,
    target_partitions: usize,
    pub is_complete_cache_hit: Arc<Mutex<bool>>,
    cache_point: CachePoint,
    overwrite_cache: bool,
}

impl StreamingAggsRewriter {
    pub(crate) fn new(
        id: String,
        start_time: i64,
        end_time: i64,
        target_partitions: usize,
        cache_point: CachePoint,
        is_complete_cache_hit: Arc<Mutex<bool>>,
        overwrite_cache: bool,
    ) -> Result<Self> {
        let ret = Self {
            id: id.clone(),
            start_time,
            end_time,
            target_partitions,
            is_complete_cache_hit,
            cache_point,
            overwrite_cache,
        };

        // Check if this partition is fully cached using partition strategy
        let streaming_item = GLOBAL_CACHE.id_cache.get(&id);
        let Some(item) = streaming_item else {
            // didn't find cache for the streaming_id, skip loading cache
            return Err(DataFusionError::Plan(format!(
                "streaming aggregation cache not found with id: {id}"
            )));
        };

        // Use partition strategy to determine if this partition is fully cached
        let is_fully_cached = if let Some(strategy) = item.get_partition_strategy() {
            let is_cached = check_partition_cached_from_strategy(&strategy, start_time, end_time);

            // If cached, load the cache file paths into GLOBAL_CACHE for later retrieval
            if is_cached {
                load_cache_files_from_strategy(&id, &strategy, start_time, end_time);
            }

            is_cached
        } else {
            // No partition strategy available, assume not cached
            false
        };

        if is_fully_cached {
            // Get all cached files currently in GLOBAL_CACHE for this streaming_id
            let cached_files = GLOBAL_CACHE.get(&id).unwrap_or_default();
            log::info!(
                "[streaming_id {id}] StreamingAggsRewriter: partition fully cached, time_range=[{start_time}, {end_time}], cached_files_count={}",
                cached_files.len(),
            );
            *ret.is_complete_cache_hit.lock() = true;
        } else {
            log::info!(
                "[streaming_id {id}] StreamingAggsRewriter: partition NOT fully cached (will execute query), time_range=[{start_time}, {end_time}]"
            );
        }

        Ok(ret)
    }
}

impl TreeNodeRewriter for StreamingAggsRewriter {
    type Node = Arc<dyn ExecutionPlan>;

    fn f_up(&mut self, node: Arc<dyn ExecutionPlan>) -> Result<Transformed<Self::Node>> {
        if Arc::ptr_eq(&node, &self.cache_point.node) {
            // get all cached files for the streaming_id(first partition -> current partition)
            let cached_files = GLOBAL_CACHE.get(&self.id).unwrap_or_default();

            log::info!(
                "[streaming_id {}] StreamingAggsRewriter: cache_strategy={}, cached_batches={}",
                self.id,
                if *self.is_complete_cache_hit.lock() {
                    "complete_hit"
                } else {
                    "miss"
                },
                cached_files.len()
            );

            let plan = Arc::new(StreamingAggsExec::new(
                self.id.clone(),
                self.start_time,
                self.end_time,
                cached_files,
                node,
                self.target_partitions,
                *self.is_complete_cache_hit.lock(),
                Arc::clone(&self.cache_point.final_aggregate),
                self.overwrite_cache,
            )) as _;

            return Ok(Transformed::new(plan, true, TreeNodeRecursion::Stop));
        }
        Ok(Transformed::no(node))
    }
}

/// The bottom-most Partial aggregate's cache point, when its state per time slice merges into the
/// same result as one run over all slices.
pub fn find_cache_point(plan: &Arc<dyn ExecutionPlan>) -> Option<CachePoint> {
    let mut path = Vec::new();
    // A second scan above the Final would read only the current slice.
    if !has_one_scan(plan) || !push_scan_path(plan, &mut path) {
        return None;
    }
    let partial_idx = path
        .iter()
        .rposition(|node| node.downcast_ref::<AggregateExec>().is_some())?;
    if !path[partial_idx + 1..].iter().all(is_row_wise) {
        return None;
    }
    let partial = path[partial_idx].downcast_ref::<AggregateExec>()?;
    if partial.mode() != &AggregateMode::Partial {
        return None;
    }
    let mut chain_top = &path[partial_idx];
    let mut remote_scan = None;
    for node in path[..partial_idx].iter().rev() {
        match node
            .downcast_ref::<AggregateExec>()
            .map(AggregateExec::mode)
        {
            Some(AggregateMode::Final | AggregateMode::FinalPartitioned) => {
                let final_aggregate = node.downcast_ref::<AggregateExec>()?.clone();
                return Some(CachePoint {
                    node: Arc::clone(remote_scan.unwrap_or(chain_top)),
                    final_aggregate: Arc::new(final_aggregate),
                    group_by_fields: group_by_fields(partial),
                });
            }
            Some(AggregateMode::PartialReduce) => chain_top = node,
            Some(_) => return None,
            None if node.name() == "RemoteScanExec" => {
                remote_scan.get_or_insert(node);
            }
            None if PARTIAL_TO_FINAL_NODES.contains(&node.name()) => {}
            None => return None,
        }
    }
    None
}

/// The cache point of `sql` planned as a search plans it, or `None` when the aggregation cache
/// must not serve it.
pub async fn streaming_cache_point(sql: &Sql) -> Result<Option<CachePoint>, Error> {
    if sql.schemas.len() != 1 {
        return Ok(None);
    }
    let sql = Arc::new(sql.clone());
    let ctx = SearchContextBuilder::new()
        .build(&Request::default(), &sql)
        .await?;
    register_table(&ctx, &sql).await?;
    Ok(plan_cache_point(&ctx, &sql.sql).await?)
}

pub(crate) async fn plan_cache_point(
    ctx: &SessionContext,
    sql: &str,
) -> Result<Option<CachePoint>> {
    // Checked before planning, since the optimizer folds now() into a literal.
    let plan = ctx.state().create_logical_plan(sql).await?;
    if has_time_dependent_function(&plan) {
        return Ok(None);
    }
    let physical_plan = ctx.state().create_physical_plan(&plan).await?;
    Ok(find_cache_point(&physical_plan))
}

// A volatile or clock-reading call makes a cached slice differ from a fresh run of it.
fn has_time_dependent_function(plan: &LogicalPlan) -> bool {
    let mut found = false;
    let visited = plan.apply_with_subqueries(|node| {
        node.apply_expressions(|expr| {
            expr.apply(|expr| {
                if let Expr::ScalarFunction(ScalarFunction { func, .. }) = expr
                    && is_time_dependent(func.as_ref())
                {
                    found = true;
                    return Ok(TreeNodeRecursion::Stop);
                }
                Ok(TreeNodeRecursion::Continue)
            })
        })
    });
    visited.is_err() || found
}

fn is_time_dependent(func: &ScalarUDF) -> bool {
    func.signature().volatility == Volatility::Volatile
        || TIME_DEPENDENT_FUNCTIONS.contains(&func.name())
        || func
            .aliases()
            .iter()
            .any(|alias| TIME_DEPENDENT_FUNCTIONS.contains(&alias.as_str()))
}

fn is_scan(node: &Arc<dyn ExecutionPlan>) -> bool {
    SCAN_LEAVES.contains(&node.name()) && node.children().is_empty()
}

// The rule runs before SharedSubplanRule, which merges copies the rule saw as separate scans.
fn has_one_scan(plan: &Arc<dyn ExecutionPlan>) -> bool {
    let mut scans = 0;
    let mut shared = false;
    let _ = plan.apply(|node| {
        scans += usize::from(is_scan(node));
        shared |= node.name().starts_with("SharedSubplan");
        Ok(TreeNodeRecursion::Continue)
    });
    scans == 1 && !shared
}

fn push_scan_path(node: &Arc<dyn ExecutionPlan>, path: &mut Vec<Arc<dyn ExecutionPlan>>) -> bool {
    path.push(Arc::clone(node));
    if is_scan(node)
        || node
            .children()
            .into_iter()
            .any(|child| push_scan_path(child, path))
    {
        return true;
    }
    path.pop();
    false
}

fn is_row_wise(node: &Arc<dyn ExecutionPlan>) -> bool {
    node.fetch().is_none() && (is_scan(node) || ROW_WISE_NODES.contains(&node.name()))
}

fn group_by_fields(aggregate: &AggregateExec) -> Vec<String> {
    let mut fields = aggregate
        .group_expr()
        .expr()
        .iter()
        .flat_map(|(expr, _)| collect_columns(expr))
        .map(|column| column.name().to_string())
        .collect::<HashSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    fields.sort();
    fields
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{Int64Array, RecordBatch, StringArray},
        util::pretty::pretty_format_batches,
    };
    use arrow_schema::{DataType, Field, Schema};
    use config::meta::search::Interval;
    use datafusion::{
        datasource::{MemTable, memory::MemorySourceConfig},
        physical_plan::collect,
    };

    use super::*;
    use crate::datafusion::physical_plan::streaming_aggs_exec::partition::discovery::CacheEntry;

    #[test]
    fn test_score_cache_file_excludes_smaller_intervals() {
        let file = CacheEntry {
            file_path: "test_30min.arrow".to_string(),
            start_time: 1000,
            end_time: 2000,
            interval: Interval::ThirtyMinutes,
        };

        // Should exclude file with 30min interval when target is 60min
        let score = score_cache_file("test_streaming_id", &file, 1000, 2000, Interval::OneHour);
        assert_eq!(score, 0, "Should exclude files with smaller interval");
    }

    #[test]
    fn test_score_cache_file_accepts_matching_interval() {
        let file = CacheEntry {
            file_path: "test_60min.arrow".to_string(),
            start_time: 1000,
            end_time: 3_600_000_000 + 1000, // 1 hour later
            interval: Interval::OneHour,
        };

        let score = score_cache_file(
            "test_streaming_id",
            &file,
            1000,
            3_600_000_000 + 1000,
            Interval::OneHour,
        );
        assert!(score > 0, "Should accept files with matching interval");
    }

    #[test]
    fn test_score_cache_file_prefers_longer_intervals() {
        let file_30min = CacheEntry {
            file_path: "test_30min.arrow".to_string(),
            start_time: 1000,
            end_time: 1_800_000_000 + 1000,
            interval: Interval::ThirtyMinutes,
        };

        let file_60min = CacheEntry {
            file_path: "test_60min.arrow".to_string(),
            start_time: 1000,
            end_time: 3_600_000_000 + 1000,
            interval: Interval::OneHour,
        };

        let score_30 = score_cache_file(
            "test_streaming_id",
            &file_30min,
            1000,
            3_600_000_000 + 1000,
            Interval::ThirtyMinutes,
        );
        let score_60 = score_cache_file(
            "test_streaming_id",
            &file_60min,
            1000,
            3_600_000_000 + 1000,
            Interval::ThirtyMinutes,
        );

        assert!(score_60 > score_30, "Should prefer longer interval files");
    }

    #[test]
    fn test_is_fully_covered() {
        let covered = vec![(1000, 2000), (3000, 4000)];

        // Fully covered range
        assert!(is_fully_covered(&covered, 1200, 1800));

        // Not covered range
        assert!(!is_fully_covered(&covered, 2500, 2800));

        // Partially covered range
        assert!(!is_fully_covered(&covered, 1500, 2500));
    }

    #[test]
    fn test_merge_ranges() {
        let mut ranges = vec![(1000, 2000), (1500, 2500), (3000, 4000)];
        merge_ranges(&mut ranges);

        assert_eq!(ranges.len(), 2);
        assert_eq!(ranges[0], (1000, 2500));
        assert_eq!(ranges[1], (3000, 4000));
    }

    #[test]
    fn test_select_optimal_cache_files_eliminates_overlaps() {
        // Scenario: 30min and 60min files covering same time range
        let files = vec![
            CacheEntry {
                file_path: "1764153000000000_1764154800000000.arrow".to_string(), /* 10:30-11:00
                                                                                   * (30min) */
                start_time: 1764153000000000,
                end_time: 1764154800000000,
                interval: Interval::ThirtyMinutes,
            },
            CacheEntry {
                file_path: "1764154800000000_1764156600000000.arrow".to_string(), /* 11:00-11:30
                                                                                   * (30min) */
                start_time: 1764154800000000,
                end_time: 1764156600000000,
                interval: Interval::ThirtyMinutes,
            },
            CacheEntry {
                file_path: "1764154800000000_1764158400000000.arrow".to_string(), /* 11:00-12:00
                                                                                   * (60min) */
                start_time: 1764154800000000,
                end_time: 1764158400000000,
                interval: Interval::OneHour,
            },
        ];

        // Query for 10:30-12:00 with target interval 60min
        let selected = select_optimal_cache_files(
            "test_streaming_id",
            files,
            1764153000000000,
            1764158400000000,
            Interval::OneHour,
        );

        // Should select 2 files: 60min file (11:00-12:00) and 30min file for gap (10:30-11:00)
        // The 30min file 11:00-11:30 should NOT be selected because 60min file covers it
        assert_eq!(
            selected.len(),
            2,
            "Should select 60min file + 30min for gap"
        );
        assert!(
            selected
                .iter()
                .any(|f| f.contains("1764154800000000_1764158400000000")),
            "Should select the 60min interval file (11:00-12:00)"
        );
        assert!(
            selected
                .iter()
                .any(|f| f.contains("1764153000000000_1764154800000000")),
            "Should select the 30min file for gap (10:30-11:00)"
        );
        assert!(
            !selected
                .iter()
                .any(|f| f.contains("1764154800000000_1764156600000000")),
            "Should NOT select the 30min file (11:00-11:30) that overlaps with 60min file"
        );
    }

    #[test]
    fn test_select_optimal_cache_files_no_overlap_selection() {
        // Scenario: Multiple 60min files with no overlaps
        let files = vec![
            CacheEntry {
                file_path: "1764158400000000_1764162000000000.arrow".to_string(), // 12:00-13:00
                start_time: 1764158400000000,
                end_time: 1764162000000000,
                interval: Interval::OneHour,
            },
            CacheEntry {
                file_path: "1764162000000000_1764165600000000.arrow".to_string(), // 13:00-14:00
                start_time: 1764162000000000,
                end_time: 1764165600000000,
                interval: Interval::OneHour,
            },
            CacheEntry {
                file_path: "1764165600000000_1764169200000000.arrow".to_string(), // 14:00-15:00
                start_time: 1764165600000000,
                end_time: 1764169200000000,
                interval: Interval::OneHour,
            },
        ];

        // Query for 12:00-15:00 with target interval 60min
        let selected = select_optimal_cache_files(
            "test_streaming_id",
            files,
            1764158400000000,
            1764169200000000,
            Interval::OneHour,
        );

        // Should select all three files as they don't overlap
        assert_eq!(selected.len(), 3, "Should select all non-overlapping files");
    }

    #[test]
    fn test_select_optimal_cache_files_empty_input() {
        let files = vec![];
        let selected = select_optimal_cache_files(
            "test_streaming_id",
            files,
            1764153000000000,
            1764158400000000,
            Interval::OneHour,
        );

        assert_eq!(selected.len(), 0, "Should return empty for empty input");
    }

    #[test]
    fn test_two_pass_selection_fills_gaps_with_smaller_intervals() {
        // Scenario: Query needs 60min intervals, but has a gap that only 30min files can fill
        // This tests the two-pass algorithm
        let files = vec![
            // Gap: 10:30-11:00 - only covered by 30min file
            CacheEntry {
                file_path: "1764153000000000_1764154800000000.arrow".to_string(), /* 10:30-11:00
                                                                                   * (30min) */
                start_time: 1764153000000000,
                end_time: 1764154800000000,
                interval: Interval::ThirtyMinutes,
            },
            // Main coverage: 11:00-12:00 - covered by 60min file
            CacheEntry {
                file_path: "1764154800000000_1764158400000000.arrow".to_string(), /* 11:00-12:00
                                                                                   * (60min) */
                start_time: 1764154800000000,
                end_time: 1764158400000000,
                interval: Interval::OneHour,
            },
        ];

        // Query for 10:30-12:00 with target interval 60min
        let selected = select_optimal_cache_files(
            "test_streaming_id",
            files,
            1764153000000000,
            1764158400000000,
            Interval::OneHour,
        );

        // Should select BOTH files:
        // Pass 1: Select 60min file (11:00-12:00)
        // Pass 2: Fill gap with 30min file (10:30-11:00)
        assert_eq!(
            selected.len(),
            2,
            "Should select both files to cover full range"
        );
        assert!(
            selected
                .iter()
                .any(|f| f.contains("1764154800000000_1764158400000000")),
            "Should include 60min file"
        );
        assert!(
            selected
                .iter()
                .any(|f| f.contains("1764153000000000_1764154800000000")),
            "Should include 30min file to fill gap"
        );
    }

    #[test]
    fn test_two_pass_selection_prefers_longer_intervals_when_overlapping() {
        // Scenario: Both 30min and 60min files cover the same range
        // Should prefer 60min (Pass 1) and skip 30min files
        let files = vec![
            CacheEntry {
                file_path: "1764154800000000_1764156600000000.arrow".to_string(), /* 11:00-11:30
                                                                                   * (30min) */
                start_time: 1764154800000000,
                end_time: 1764156600000000,
                interval: Interval::ThirtyMinutes,
            },
            CacheEntry {
                file_path: "1764156600000000_1764158400000000.arrow".to_string(), /* 11:30-12:00
                                                                                   * (30min) */
                start_time: 1764156600000000,
                end_time: 1764158400000000,
                interval: Interval::ThirtyMinutes,
            },
            CacheEntry {
                file_path: "1764154800000000_1764158400000000.arrow".to_string(), /* 11:00-12:00
                                                                                   * (60min) */
                start_time: 1764154800000000,
                end_time: 1764158400000000,
                interval: Interval::OneHour,
            },
        ];

        // Query for 11:00-12:00 with target interval 60min
        let selected = select_optimal_cache_files(
            "test_streaming_id",
            files,
            1764154800000000,
            1764158400000000,
            Interval::OneHour,
        );

        // Should ONLY select the 60min file (Pass 1 covers everything, Pass 2 skipped)
        assert_eq!(selected.len(), 1, "Should only select the 60min file");
        assert!(
            selected[0].contains("1764154800000000_1764158400000000"),
            "Should select the 60min interval file"
        );
    }

    #[test]
    fn test_is_range_fully_covered() {
        let covered = vec![(1000, 2000), (2000, 3000)]; // Adjacent ranges

        // Should be fully covered after merging
        assert!(is_range_fully_covered(&covered, 1000, 3000));

        // Partial overlap - not fully covered
        assert!(!is_range_fully_covered(&covered, 500, 1500));

        // Gap in coverage
        let covered_with_gap = vec![(1000, 2000), (3000, 4000)];
        assert!(!is_range_fully_covered(&covered_with_gap, 1000, 4000));
    }

    // ── cache point ───────────────────────────────────────────────────────────

    const INT_COLUMNS: [&str; 24] = [
        "_timestamp",
        "val",
        "cpu_usage",
        "memory_usage",
        "sale_amount",
        "cost_amount",
        "sales_amount",
        "status_code",
        "x_coordinate",
        "y_coordinate",
        "volume",
        "angle_radians",
        "value",
        "value1",
        "value2",
        "request_count",
        "error_count",
        "amount",
        "price",
        "active",
        "created_at",
        "revenue",
        "conversions",
        "impressions",
    ];
    const STR_COLUMNS: [&str; 16] = [
        "k8s_namespace_name",
        "x",
        "edgeresponsebytes",
        "testhash",
        "source",
        "clientip",
        "clientuseragent",
        "event_type",
        "region",
        "user_id",
        "session_id",
        "category",
        "product_id",
        "event",
        "userid",
        "campaign",
    ];
    const TABLES: [&str; 17] = [
        "default",
        "t",
        "dummy",
        "marketing_events",
        "transactions",
        "access_logs",
        "coordinates",
        "measurements",
        "events",
        "metrics",
        "data",
        "orders",
        "products",
        "sales",
        "purchases",
        "segment",
        "t2",
    ];

    fn wide_schema() -> Arc<Schema> {
        let ints = INT_COLUMNS
            .iter()
            .map(|name| Field::new(*name, DataType::Int64, *name != "_timestamp"));
        let strs = STR_COLUMNS
            .iter()
            .map(|name| Field::new(*name, DataType::Utf8, true));
        Arc::new(Schema::new(ints.chain(strs).collect::<Vec<_>>()))
    }

    fn admission_sql() -> Arc<Sql> {
        Arc::new(Sql {
            sql: String::new(),
            is_complex: true,
            org_id: "default".to_string(),
            stream_type: config::meta::stream::StreamType::Logs,
            stream_names: vec![],
            has_match_all: false,
            equal_items: Default::default(),
            columns: Default::default(),
            aliases: vec![],
            schemas: Default::default(),
            limit: 0,
            offset: 0,
            time_range: (0, 86_400_000_000),
            group_by: vec![],
            order_by: vec![],
            histogram_interval: None,
            timezone: None,
            histogram_offset: Some(0),
            sorted_by_time: false,
            raw_streams: Default::default(),
        })
    }

    async fn admission_ctx() -> SessionContext {
        let ctx = SearchContextBuilder::new()
            .build(&Request::default(), &admission_sql())
            .await
            .unwrap();
        let partitions = ctx.state().config().target_partitions();
        for table in TABLES {
            let table_scan = crate::datafusion::datasource::empty_table::NewEmptyTable::new(
                table,
                wide_schema(),
            )
            .with_partitions(partitions);
            ctx.register_table(table, Arc::new(table_scan)).unwrap();
        }
        ctx
    }

    async fn admit(sql: &str) -> Option<CachePoint> {
        let ctx = admission_ctx().await;
        plan_cache_point(&ctx, sql)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"))
    }

    const CTE_HAVING: &str = "WITH selected AS (SELECT histogram(_timestamp, '1 day') AS day, userid, \
        COUNT(userid) AS c FROM segment WHERE event = 'x' GROUP BY day, userid HAVING c > 40) \
        SELECT day, count(userid) FROM selected GROUP BY day ORDER BY day DESC";

    async fn physical_plan(ctx: &SessionContext, sql: &str) -> Arc<dyn ExecutionPlan> {
        let plan = ctx.state().create_logical_plan(sql).await.unwrap();
        ctx.state().create_physical_plan(&plan).await.unwrap()
    }

    #[tokio::test]
    async fn test_cache_point_accepts_every_query_the_sql_gate_accepted() {
        let queries = [
            // is_simple_aggregate_query
            "SELECT COUNT(*) FROM events",
            "SELECT user_id, SUM(amount) FROM orders GROUP BY user_id",
            "SELECT COUNT(*), AVG(price), MAX(created_at) FROM products WHERE active = 1",
            "SELECT category, COUNT(*), AVG(price) FROM products GROUP BY category HAVING COUNT(*) > 5",
            "SELECT DISTINCT user_id, COUNT(*) FROM events GROUP BY user_id",
            "SELECT DISTINCT region, SUM(amount) as total FROM sales GROUP BY region",
            "SELECT DISTINCT user_id, product_id, COUNT(*) as purchase_count FROM purchases \
                GROUP BY user_id, product_id",
            "SELECT COUNT(DISTINCT user_id) as unique_users, SUM(amount) as total_amount FROM orders",
            "SELECT DISTINCT user_id FROM orders",
            "SELECT count(*) FROM t",
            "SELECT sum(val) FROM t GROUP BY x",
            // matches_streaming_aggregate_pattern
            r#"SELECT k8s_namespace_name, SUM(request_count) as total_requests FROM (
                SELECT k8s_namespace_name, count(_timestamp) as request_count FROM "default"
                WHERE k8s_namespace_name IS NOT NULL GROUP BY k8s_namespace_name)
                GROUP BY k8s_namespace_name ORDER BY total_requests DESC LIMIT 10"#,
            r#"SELECT SUM(a) as total FROM (
                SELECT SUM(CAST(edgeresponsebytes AS Int)) as a FROM "default")"#,
            r#"SELECT k8s_namespace_name, MAX(max_value) as highest_value FROM (
                SELECT k8s_namespace_name, MAX(cpu_usage) as max_value FROM "default"
                WHERE k8s_namespace_name IS NOT NULL GROUP BY k8s_namespace_name)
                GROUP BY k8s_namespace_name ORDER BY highest_value DESC LIMIT 10"#,
            r#"SELECT k8s_namespace_name, MIN(min_value) as lowest_value FROM (
                SELECT k8s_namespace_name, MIN(memory_usage) as min_value FROM "default"
                WHERE k8s_namespace_name IS NOT NULL GROUP BY k8s_namespace_name)
                GROUP BY k8s_namespace_name ORDER BY lowest_value ASC LIMIT 10"#,
            r#"SELECT item.value as ja3hash, item.count as request_count from (
                SELECT unnest(approx_topk(testhash, 10)) as item FROM "dummy"
                WHERE source = 'abcd') order by request_count desc"#,
            r#"SELECT item.value as clientuseragent, item.count as cnt from (
                SELECT unnest(approx_topk_distinct(clientuseragent, clientip, 10)) as item
                FROM "default") order by cnt desc"#,
            r#"SELECT approx_topk_distinct(clientuseragent, clientip, 10) FROM "default""#,
            r#"SELECT conversions / impressions as conversion_rate FROM (
                SELECT SUM(CASE WHEN event_type = 'conversion' THEN 1 ELSE 0 END) as conversions,
                SUM(CASE WHEN event_type = 'impression' THEN 1 ELSE 0 END) as impressions
                FROM "marketing_events")"#,
            r#"SELECT (revenue - costs) / revenue * 100 as profit_margin_percent FROM (
                SELECT SUM(sale_amount) as revenue, SUM(cost_amount) as costs
                FROM "transactions")"#,
            r#"SELECT region, errors / total_requests as error_rate FROM (
                SELECT region, SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END) as errors,
                COUNT(*) as total_requests FROM "access_logs" GROUP BY region) GROUP BY region"#,
            r#"SELECT SQRT(x_sum * x_sum + y_sum * y_sum) as magnitude FROM (
                SELECT SUM(x_coordinate) as x_sum, SUM(y_coordinate) as y_sum FROM "coordinates")"#,
            r#"SELECT LOG10(total_count) as log_count, CBRT(volume_sum) as cube_root_volume,
                DEGREES(angle_sum) as angle_degrees,
                GREATEST(max_val, min_val, avg_val) as highest_value FROM (
                SELECT COUNT(*) as total_count, SUM(volume) as volume_sum,
                SUM(angle_radians) as angle_sum, MAX(value) as max_val, MIN(value) as min_val,
                AVG(value) as avg_val FROM "measurements")"#,
            r#"SELECT total_count & 255 as masked_count, total_count | status_sum as combined_flags,
                MD5(CAST(user_count AS TEXT)) as user_hash, TO_HEX(session_count) as session_hex
                FROM (SELECT COUNT(*) as total_count, SUM(status_code) as status_sum,
                COUNT(DISTINCT user_id) as user_count, COUNT(DISTINCT session_id) as session_count
                FROM "events")"#,
            r#"SELECT CASE WHEN total_requests > 0 THEN errors / total_requests * 100 ELSE 0 END
                as error_percentage FROM (SELECT SUM(error_count) as errors,
                SUM(request_count) as total_requests FROM "metrics")"#,
            r#"SELECT a + b as sum_val, a - b as diff_val, a * b as product_val,
                CASE WHEN b > 0 THEN a / b ELSE 0 END as ratio_val
                FROM (SELECT SUM(value1) as a, SUM(value2) as b FROM "data")"#,
            r#"WITH namespace_totals AS (SELECT
                COUNT(CASE WHEN k8s_namespace_name = 'ingress-nginx' THEN 1 END) as nginx_count,
                COUNT(CASE WHEN k8s_namespace_name = 'ziox' THEN 1 END) as prod_count,
                COUNT(CASE WHEN k8s_namespace_name NOT IN ('ingress-nginx', 'ziox') THEN 1 END)
                as others_count FROM default)
                SELECT ROUND(nginx_count * 1.0 / prod_count, 4) as nginx_to_prod_ratio,
                ROUND(prod_count * 1.0 / others_count, 4) as prod_to_others_ratio,
                nginx_count, prod_count, others_count FROM namespace_totals"#,
            "SELECT region, max(amount) AS m FROM sales GROUP BY region ORDER BY m DESC LIMIT 10",
            "SELECT region FROM sales GROUP BY region ORDER BY region LIMIT 10",
            // only the plan above the cached Final reads the merged state
            CTE_HAVING,
            "SELECT max(c) FROM (SELECT userid, count(*) c FROM segment GROUP BY userid)",
            "SELECT region, count(*) AS c, rank() OVER (ORDER BY count(*) DESC) AS r FROM sales \
                GROUP BY region",
        ];
        for sql in queries {
            assert!(admit(sql).await.is_some(), "{sql}");
        }
    }

    #[tokio::test]
    async fn test_cache_point_rejects_queries_a_slice_cannot_cache() {
        let queries = [
            "SELECT * FROM events",
            "SELECT user_id FROM events WHERE amount > 1 ORDER BY _timestamp DESC",
            "SELECT count(*) FROM t JOIN t2 ON t.x = t2.x",
            "SELECT count(*) FROM (SELECT user_id FROM events UNION ALL SELECT user_id FROM orders)",
            "SELECT count(*) FROM (SELECT user_id FROM events LIMIT 10)",
            "SELECT count(*) FROM (SELECT user_id FROM events ORDER BY _timestamp LIMIT 10)",
            "SELECT max(rn) FROM (SELECT ROW_NUMBER() OVER (ORDER BY _timestamp) AS rn FROM events)",
            "WITH c AS (SELECT region, count(*) AS n FROM sales GROUP BY region) \
                SELECT a.region, b.n FROM c a JOIN c b ON a.region = b.region",
            "SELECT count(*) FROM events WHERE user_id IN (SELECT user_id FROM orders)",
        ];
        for sql in queries {
            assert!(admit(sql).await.is_none(), "{sql}");
        }
    }

    #[tokio::test]
    async fn test_cache_point_rejects_single_mode_aggregate() {
        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT region, count(*) FROM sales GROUP BY region").await;
        let partial_node = find_cache_point(&plan).unwrap().node;
        let partial = partial_node.downcast_ref::<AggregateExec>().unwrap();
        let single: Arc<dyn ExecutionPlan> = Arc::new(
            AggregateExec::try_new(
                AggregateMode::Single,
                partial.group_expr().clone(),
                partial.aggr_expr().to_vec(),
                partial.filter_expr().to_vec(),
                Arc::clone(partial.input()),
                partial.input_schema(),
            )
            .unwrap(),
        );
        // Keeps the Final above, so only the mode check can reject the plan.
        let plan = plan
            .transform_up(|node| {
                if Arc::ptr_eq(&node, &partial_node) {
                    Ok(Transformed::yes(Arc::clone(&single)))
                } else {
                    Ok(Transformed::no(node))
                }
            })
            .unwrap()
            .data;
        let mut modes = vec![];
        plan.apply(|node| {
            if let Some(aggregate) = node.downcast_ref::<AggregateExec>() {
                modes.push(*aggregate.mode());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert_eq!(
            modes,
            vec![AggregateMode::FinalPartitioned, AggregateMode::Single]
        );
        assert!(find_cache_point(&plan).is_none());
    }

    #[tokio::test]
    async fn test_cache_point_accepts_a_top_k_partial() {
        let sql = "SELECT region FROM sales GROUP BY region ORDER BY region LIMIT 10";
        let point = admit(sql).await.unwrap();
        let partial = point.node.downcast_ref::<AggregateExec>().unwrap();
        let limit = partial.limit_options().unwrap();
        assert!(limit.descending().is_some(), "{sql}");
    }

    #[tokio::test]
    async fn test_time_dependent_functions_reject_and_other_stable_functions_accept() {
        let cases = [
            (
                "SELECT region, count(*) FROM sales WHERE _timestamp > to_unixtime(now()) GROUP BY region",
                false,
            ),
            (
                "SELECT region, count(*) FROM sales WHERE _timestamp > to_unixtime(current_timestamp) GROUP BY region",
                false,
            ),
            (
                "SELECT region, count(*) * random() FROM sales GROUP BY region",
                false,
            ),
            (
                "SELECT region, count(*) FROM sales WHERE str_match(region, 'eu') GROUP BY region",
                true,
            ),
            (
                "SELECT region, count(*) FROM sales WHERE re_match(region, 'eu.*') GROUP BY region",
                true,
            ),
            (
                "SELECT region, count(*) FROM sales WHERE _timestamp > 0 GROUP BY region",
                true,
            ),
            ("SELECT region, count(*) FROM sales GROUP BY region", true),
        ];
        for (sql, admitted) in cases {
            assert_eq!(admit(sql).await.is_some(), admitted, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_cache_point_pairs_the_inner_final_and_reports_its_group_by() {
        let point = admit(CTE_HAVING).await.unwrap();
        assert_eq!(point.group_by_fields, vec!["_timestamp", "userid"]);
        assert_eq!(point.node.name(), "AggregateExec");
        assert!(matches!(
            point.final_aggregate.mode(),
            AggregateMode::Final | AggregateMode::FinalPartitioned
        ));
        let final_groups = point
            .final_aggregate
            .group_expr()
            .expr()
            .iter()
            .map(|(_, name)| name.as_str())
            .collect::<Vec<_>>();
        assert!(final_groups.contains(&"userid"), "{final_groups:?}");

        let point = admit("SELECT count(*) FROM events").await.unwrap();
        assert!(point.group_by_fields.is_empty());
    }

    #[tokio::test]
    async fn test_rule_fails_closed_without_a_cache_point() {
        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT * FROM events").await;
        let rule = StreamingAggsRule::new(
            "no_cache_point".to_string(),
            0,
            1,
            Arc::new(Mutex::new(false)),
            false,
        );
        let err = rule.optimize(plan, &ConfigOptions::default()).unwrap_err();
        assert!(err.to_string().contains("no cache point"), "{err}");
    }

    #[tokio::test]
    async fn test_rule_wraps_the_remote_scan_of_a_leader_plan() {
        use crate::datafusion::physical_optimizer::remote_scan::RemoteScanRule;

        let ctx = admission_ctx().await;
        let plan = physical_plan(&ctx, "SELECT x, count(*) FROM t GROUP BY x").await;
        let mut file_lists = hashbrown::HashMap::new();
        file_lists.insert(datafusion::common::TableReference::from("t"), vec![]);
        let config = ConfigOptions::default();
        let plan = RemoteScanRule::new_test(file_lists, false)
            .optimize(plan, &config)
            .unwrap();
        let point = find_cache_point(&plan).unwrap();
        assert_eq!(point.node.name(), "RemoteScanExec");

        crate::datafusion::physical_plan::streaming_aggs_exec::registry::init_cache(
            "wraps_remote_scan",
            0,
            1,
            "wraps_remote_scan",
            60,
        );
        let rule = StreamingAggsRule::new(
            "wraps_remote_scan".to_string(),
            0,
            1,
            Arc::new(Mutex::new(false)),
            false,
        );
        let plan = rule.optimize(plan, &config).unwrap();
        let mut wrapped = vec![];
        plan.apply(|node| {
            if node.name() == "StreamingAggsExec" {
                wrapped.push(node.children()[0].name().to_string());
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        assert_eq!(wrapped, vec!["RemoteScanExec"]);
    }

    fn segment_batch(rows: &[(i64, &str, &str)]) -> RecordBatch {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("userid", DataType::Utf8, true),
            Field::new("event", DataType::Utf8, true),
        ]));
        RecordBatch::try_new(
            schema,
            vec![
                Arc::new(Int64Array::from_iter_values(rows.iter().map(|r| r.0))),
                Arc::new(StringArray::from_iter_values(rows.iter().map(|r| r.1))),
                Arc::new(StringArray::from_iter_values(rows.iter().map(|r| r.2))),
            ],
        )
        .unwrap()
    }

    async fn segment_ctx(rows: &[(i64, &str, &str)]) -> SessionContext {
        let ctx = SearchContextBuilder::new()
            .build(&Request::default(), &admission_sql())
            .await
            .unwrap();
        let batch = segment_batch(rows);
        let half = batch.num_rows() / 2;
        let partitions = vec![
            vec![batch.slice(0, half)],
            vec![batch.slice(half, batch.num_rows() - half)],
        ];
        let table = MemTable::try_new(batch.schema(), partitions).unwrap();
        ctx.register_table("segment", Arc::new(table)).unwrap();
        ctx
    }

    fn sorted_rows(batches: &[RecordBatch]) -> Vec<String> {
        let mut rows = pretty_format_batches(batches)
            .unwrap()
            .to_string()
            .lines()
            .map(str::to_string)
            .collect::<Vec<_>>();
        rows.sort();
        rows
    }

    #[tokio::test]
    async fn test_merged_slice_states_match_the_unsplit_cte_having_query() {
        const DAY: i64 = 86_400_000_000;
        const HOUR: i64 = 3_600_000_000;
        let mut rows = vec![];
        // u1 has 30 + 15 events across the two slices of day 0: only the merged count passes
        // HAVING.
        rows.extend((0..30).map(|i| (HOUR + i, "u1", "x")));
        rows.extend((0..15).map(|i| (13 * HOUR + i, "u1", "x")));
        rows.extend((0..41).map(|i| (2 * HOUR + i, "u2", "x")));
        rows.extend((0..10).map(|i| (14 * HOUR + i, "u3", "x")));
        rows.extend((0..50).map(|i| (15 * HOUR + i, "u3", "y")));
        rows.extend((0..50).map(|i| (DAY + HOUR + i, "u4", "x")));
        let slices = [
            rows.iter()
                .filter(|r| r.0 < 12 * HOUR)
                .copied()
                .collect::<Vec<_>>(),
            rows.iter()
                .filter(|r| r.0 >= 12 * HOUR)
                .copied()
                .collect::<Vec<_>>(),
        ];

        let ctx = segment_ctx(&rows).await;
        let plan = physical_plan(&ctx, CTE_HAVING).await;
        let expected = collect(Arc::clone(&plan), ctx.task_ctx()).await.unwrap();
        let point = find_cache_point(&plan).unwrap();

        let mut states = vec![];
        for slice in &slices {
            let slice_ctx = segment_ctx(slice).await;
            let slice_plan = physical_plan(&slice_ctx, CTE_HAVING).await;
            let slice_point = find_cache_point(&slice_plan).unwrap();
            states.extend(
                collect(slice_point.node, slice_ctx.task_ctx())
                    .await
                    .unwrap(),
            );
        }
        let cached =
            MemorySourceConfig::try_new_exec(&[states], point.node.schema(), None).unwrap();
        let merged = Arc::clone(&plan)
            .transform_up(|node| {
                if Arc::ptr_eq(&node, &point.node) {
                    Ok(Transformed::yes(
                        Arc::clone(&cached) as Arc<dyn ExecutionPlan>
                    ))
                } else {
                    Ok(Transformed::no(node))
                }
            })
            .unwrap()
            .data;
        let actual = collect(merged, ctx.task_ctx()).await.unwrap();

        assert_eq!(sorted_rows(&actual), sorted_rows(&expected));
        let expected = sorted_rows(&expected);
        assert!(
            expected.iter().any(|row| row.contains("| 2 ")),
            "{expected:?}"
        );
    }
}
