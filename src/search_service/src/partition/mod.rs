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

use config::{
    get_config,
    meta::{
        cluster::RoleGroup,
        search::{RawStreams, Request, SearchEventType},
        stream::StreamType,
    },
};
use infra::errors::Error;

use self::{
    aggregate::{prepare_streaming_aggregate, run_agg_without_cache},
    by_time::{RowsPartition, time_ordered_partitions, time_step},
    cpu_cores::estimated_secs,
    sql_context::{PartitionMode, PartitionSqlContext},
    stream_files::collect_stream_files,
};
use crate::{cache::rows::RowsCacheKey, datafusion::physical_plan::streaming_aggs_exec};

/// What partition planning reads from a search.
pub(crate) struct PartitionQuery<'a> {
    pub(crate) sql: &'a str,
    pub(crate) start_time: i64,
    pub(crate) end_time: i64,
    pub(crate) histogram_interval: i64,
    pub(crate) timezone: Option<&'a str>,
    pub(crate) search_type: Option<SearchEventType>,
    pub(crate) raw_streams: Option<&'a RawStreams>,
    pub(crate) regions: &'a [String],
    pub(crate) clusters: &'a [String],
    /// Lets planning cut aggregation cache slices, which only the streaming engine runs.
    pub(crate) streaming_aggs: bool,
}

impl<'a> PartitionQuery<'a> {
    /// The window of `sql`, cut by time or not at all.
    pub(crate) fn window(sql: &'a str, start_time: i64, end_time: i64) -> Self {
        Self {
            sql,
            start_time,
            end_time,
            histogram_interval: 0,
            timezone: None,
            search_type: None,
            raw_streams: None,
            regions: &[],
            clusters: &[],
            streaming_aggs: false,
        }
    }

    /// The engine's search, which may also be cut into aggregation cache slices.
    pub(crate) fn of_search(req: &'a Request) -> Self {
        Self {
            sql: &req.query.sql,
            start_time: req.query.start_time,
            end_time: req.query.end_time,
            histogram_interval: req.query.histogram_interval,
            timezone: req.query.timezone.as_deref(),
            search_type: req.search_type,
            raw_streams: req.raw_streams.as_ref(),
            regions: &req.regions,
            clusters: &req.clusters,
            streaming_aggs: true,
        }
    }
}

/// Which caches a partition plan reads and writes.
#[derive(Clone, Copy, Debug)]
pub(crate) enum PartitionCache<'a> {
    Off,
    /// The aggregation cache, and the row cache keyed on this planned request.
    On(&'a Request),
}

impl<'a> PartitionCache<'a> {
    fn rows_request(self) -> Option<&'a Request> {
        match self {
            Self::On(planned) => Some(planned),
            Self::Off => None,
        }
    }
}

/// How a search's window is cut.
#[derive(Debug)]
pub(crate) enum PartitionPlan {
    /// The whole window as one partition.
    Whole,
    /// Time-ordered row windows in read order; `rows_cache` is set when the row cache cut them.
    ByTime {
        parts: Vec<RowsPartition>,
        rows_cache: Option<RowsCacheKey>,
    },
    /// Aggregation cache slices, merged under `streaming_id`.
    Aggregate {
        streaming_id: String,
        partitions: Vec<[i64; 2]>,
    },
}

/// Cuts a search's window into partitions.
#[tracing::instrument(name = "service:search_partition", skip(query, cache))]
pub(crate) async fn plan_partitions(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    query: &PartitionQuery<'_>,
    cache: PartitionCache<'_>,
) -> Result<PartitionPlan, Error> {
    let ctx = PartitionSqlContext::new(trace_id, query, org_id, stream_type).await?;
    let fields = match &ctx.mode {
        PartitionMode::Single => {
            log::info!("[trace_id {trace_id}] search_partition: return single partition");
            return Ok(PartitionPlan::Whole);
        }
        PartitionMode::ByTime => None,
        PartitionMode::AggCache(fields) => Some(fields),
    };

    let raw_streams = match query.raw_streams {
        Some(raw_streams) => raw_streams.clone(),
        None => crate::raw_streams::resolve(org_id, stream_type, query.sql, user_id).await,
    };
    let stream_files = collect_stream_files(trace_id, user_id, &ctx).await?;
    let role_group = query.search_type.map(RoleGroup::from);
    let total_secs = estimated_secs(
        trace_id,
        &ctx,
        role_group,
        stream_files.original_size as usize,
    )
    .await?;

    let Some(fields) = fields else {
        let step = time_step(trace_id, &ctx, total_secs, stream_files.max_query_range);
        let (parts, rows_cache) =
            time_ordered_partitions(trace_id, &ctx, cache.rows_request(), &raw_streams, step).await;
        return Ok(PartitionPlan::ByTime { parts, rows_cache });
    };

    let cfg = get_config();
    if run_agg_without_cache(
        query.start_time,
        query.end_time,
        total_secs,
        cfg.limit.aggs_min_num_partition_secs,
    ) {
        log::info!(
            "[trace_id {trace_id}] search_partition: return single partition because the aggregation is small: total_secs ({total_secs}) <= aggs_min_num_partition_secs ({}) and range <= 2 days",
            cfg.limit.aggs_min_num_partition_secs
        );
        return Ok(PartitionPlan::Whole);
    }

    let use_cache = !matches!(cache, PartitionCache::Off);
    let Some((streaming_id, strategy)) =
        prepare_streaming_aggregate(trace_id, query, &ctx, fields, &raw_streams, use_cache).await?
    else {
        log::info!(
            "[trace_id {trace_id}] search_partition: return single partition because the aggregation cache declined the query"
        );
        return Ok(PartitionPlan::Whole);
    };
    streaming_aggs_exec::registry::set_owner(&streaming_id, user_id.map(str::to_string));
    Ok(PartitionPlan::Aggregate {
        partitions: strategy.to_time_partitions(ctx.sql_order_by),
        streaming_id,
    })
}
