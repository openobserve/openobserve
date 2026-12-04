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

use std::cmp::max;

use config::get_config;

use crate::partition::sql_context::PartitionSqlContext;

const MIN_STEP_MICROS: i64 = 1_000_000;

pub fn calculate_partition_step(
    trace_id: &str,
    total_secs: usize,
    ctx: &PartitionSqlContext,
    skip_max_query_range: bool,
    max_query_range: i64,
) -> i64 {
    let cfg = get_config();
    let query_partition_by_secs = cfg.limit.query_partition_by_secs;
    let query_partition_max_num = cfg.limit.query_partition_max_num;
    let (start_time, end_time) = ctx.sql.time_range;

    let mut part_num = max(1, total_secs / query_partition_by_secs);
    if part_num * query_partition_by_secs < total_secs {
        part_num += 1;
    }
    // if the partition number is too large, we limit it to ENV ZO_QUERY_PARTITION_MAX_NUM
    let max_partition_num = query_partition_max_num.max(1);
    if part_num > max_partition_num {
        part_num = max_partition_num;
    }

    let mut step = max((end_time - start_time) / part_num as i64, MIN_STEP_MICROS);
    step -= step % MIN_STEP_MICROS;
    // this is to ensure we create partitions less than max_query_range
    if !skip_max_query_range && max_query_range > 0 && step > max_query_range {
        step = if MIN_STEP_MICROS < max_query_range {
            max_query_range - max_query_range % MIN_STEP_MICROS
        } else {
            max_query_range
        };
    }

    log::info!(
        "[trace_id {trace_id}] search_partition: base_speed: {}, partition_secs: {}, total_secs: {total_secs}, part_num: {part_num}, step: {step}",
        cfg.limit.query_group_base_speed,
        cfg.limit.query_partition_by_secs,
    );

    step
}
