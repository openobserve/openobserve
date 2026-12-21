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
pub mod by_time;
pub mod cpu_cores;
pub mod sql_context;
pub mod stream_files;
pub mod ts_order;

use config::{get_config, meta::cluster::RoleGroup};
use infra::errors::Error;

use self::{
    aggregate::{StreamingAggsRun, prepare_streaming_aggregate, run_agg_without_cache},
    by_time::{RowsPartition, RowsSource, time_ordered_partitions, time_step},
    cpu_cores::estimated_secs,
    sql_context::{PartitionMode, PartitionSqlContext},
    stream_files::collect_stream_files,
};
use crate::{
    cache::rows::RowsCacheKey,
    datafusion::physical_plan::streaming_aggs_exec::state::StreamingAggsSlice,
    input::{CacheMode, SearchInput},
};

/// How a search's window is cut.
#[derive(Debug)]
pub(crate) enum PartitionPlan {
    /// The whole window as one partition.
    Whole([i64; 2]),
    /// Time-ordered row windows in read order; `rows_cache` is set when the row cache cut them.
    ByTime {
        parts: Vec<RowsPartition>,
        rows_cache: Option<RowsCacheKey>,
    },
    /// Aggregation cache slices of one streaming aggregation search.
    Aggregate(StreamingAggsRun),
}

impl PartitionPlan {
    pub(crate) fn len(&self) -> usize {
        match self {
            Self::Whole(_) => 1,
            Self::ByTime { parts, .. } => parts.len(),
            Self::Aggregate(run) => run.slices.len(),
        }
    }

    pub(crate) fn ranges(&self) -> Vec<[i64; 2]> {
        match self {
            Self::Whole(range) => vec![*range],
            Self::ByTime { parts, .. } => parts.iter().map(|part| part.range).collect(),
            Self::Aggregate(run) => run.slices.iter().map(|(range, _)| *range).collect(),
        }
    }

    /// Partition `idx`. Call it in read order: a streaming aggs slice registers its cached
    /// windows, which it and every later slice read.
    pub(crate) fn partition(&self, idx: usize) -> Partition {
        match self {
            Self::Whole(range) => Partition::searched(*range, None, true),
            Self::ByTime { parts, rows_cache } => {
                let part = &parts[idx];
                let source = match (rows_cache, &part.source) {
                    (Some(key), RowsSource::Cached(cells)) => {
                        PartitionSource::CachedRows(key.clone(), cells.clone())
                    }
                    (Some(key), RowsSource::Cell) => PartitionSource::RowsCell(key.clone()),
                    _ => PartitionSource::Search(None),
                };
                Partition {
                    range: part.range,
                    source,
                    answers: true,
                }
            }
            Self::Aggregate(run) => {
                let (range, _) = run.slices[idx];
                Partition::searched(range, Some(run.slice(idx)), run.answers(idx))
            }
        }
    }

    /// The streaming aggregation this plan runs; each of its answers holds every row so far.
    pub(crate) fn streaming_aggs(&self) -> Option<&StreamingAggsRun> {
        match self {
            Self::Aggregate(run) => Some(run),
            Self::Whole(_) | Self::ByTime { .. } => None,
        }
    }
}

/// One partition of a plan.
pub(crate) struct Partition {
    pub(crate) range: [i64; 2],
    pub(crate) source: PartitionSource,
    /// Whether its result is sent; an unsent result's cost goes out with the next sent one.
    pub(crate) answers: bool,
}

impl Partition {
    fn searched(range: [i64; 2], slice: Option<StreamingAggsSlice>, answers: bool) -> Self {
        Self {
            range,
            source: PartitionSource::Search(slice),
            answers,
        }
    }
}

/// Where a partition's result comes from.
pub(crate) enum PartitionSource {
    /// A search; a streaming aggs slice also carries its window state.
    Search(Option<StreamingAggsSlice>),
    /// Cells the row cache holds, oldest first; a miss searches them again as one cell.
    CachedRows(RowsCacheKey, Vec<[i64; 2]>),
    /// Whole cells past the delay window: searched, then written to the row cache.
    RowsCell(RowsCacheKey),
}

/// Cuts a search's window into partitions around the cached aggregation and row results its
/// cache mode lets it read.
#[tracing::instrument(name = "service:search_partition", skip_all)]
pub(crate) async fn plan_partitions(input: &SearchInput) -> Result<PartitionPlan, Error> {
    let (trace_id, org_id, req) = (input.trace_id.as_str(), input.org_id.as_str(), &input.req);
    let user_id = input.user_id.as_deref();

    let ctx = PartitionSqlContext::new(trace_id, req, org_id, input.stream_type).await?;
    let fields = match &ctx.mode {
        PartitionMode::Single => {
            log::info!("[trace_id {trace_id}] search_partition: return single partition");
            return Ok(PartitionPlan::Whole([
                req.query.start_time,
                req.query.end_time,
            ]));
        }
        PartitionMode::ByTime => None,
        PartitionMode::AggCache(fields) => Some(fields),
    };

    let raw_streams = match &input.raw_streams {
        Some(raw_streams) => raw_streams.clone(),
        None => {
            crate::raw_streams::resolve(org_id, input.stream_type, &req.query.sql, user_id).await
        }
    };
    let streams = ctx.scanned_streams();
    let files =
        collect_stream_files(trace_id, org_id, user_id, &streams, ctx.sql.time_range).await?;
    let role_group = req.search_type.map(RoleGroup::from);
    let stream_key = ctx.sql.get_first_stream_key();
    let original_size = files.original_size as usize;
    let total_secs =
        estimated_secs(trace_id, org_id, &stream_key, role_group, original_size).await?;

    let Some(fields) = fields else {
        let step = time_step(
            trace_id,
            ctx.sql.time_range,
            total_secs,
            files.max_query_range,
        );
        let planned = (input.cache != CacheMode::Skip).then_some(input);
        let (parts, rows_cache) =
            time_ordered_partitions(trace_id, &ctx, planned, &raw_streams, step).await;
        return Ok(PartitionPlan::ByTime { parts, rows_cache });
    };

    let (start_time, end_time) = (req.query.start_time, req.query.end_time);
    let min_secs = get_config().limit.aggs_min_num_partition_secs;
    if run_agg_without_cache(start_time, end_time, total_secs, min_secs) {
        log::info!(
            "[trace_id {trace_id}] search_partition: return single partition because the aggregation is small: total_secs ({total_secs}) <= aggs_min_num_partition_secs ({min_secs}) and range <= 2 days",
        );
        return Ok(PartitionPlan::Whole([
            req.query.start_time,
            req.query.end_time,
        ]));
    }

    let Some(run) =
        prepare_streaming_aggregate(trace_id, input, &ctx, fields, &raw_streams).await?
    else {
        log::info!(
            "[trace_id {trace_id}] search_partition: return single partition because the aggregation cache declined the query"
        );
        return Ok(PartitionPlan::Whole([
            req.query.start_time,
            req.query.end_time,
        ]));
    };
    Ok(PartitionPlan::Aggregate(run))
}
