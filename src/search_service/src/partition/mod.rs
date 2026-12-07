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

pub mod aggregate;
pub mod cpu_cores;
pub mod regular_partition;
pub mod sql_context;
pub mod stream_files;

use config::get_config;

use crate::partition::{
    regular_partition::generate_partitions_with_mini_partition, sql_context::PartitionSqlContext,
};

const MIN_STEP_MICROS: i64 = 1_000_000;

/// Cuts a time-ordered row query into partitions sized by its estimated scan seconds; a
/// positive `max_query_range` (microseconds) caps each partition.
pub fn time_partitions(
    trace_id: &str,
    ctx: &PartitionSqlContext,
    total_secs: usize,
    max_query_range: i64,
) -> Vec<[i64; 2]> {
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
    generate_partitions_with_mini_partition(
        start_time,
        end_time,
        step,
        ctx.sql_order_by,
        cfg.limit.search_mini_partition_duration_secs,
    )
}
