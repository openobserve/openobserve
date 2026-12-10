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
    meta::{cluster::RoleGroup, search, stream::StreamType},
    utils::sql::is_eligible_for_histogram,
};
use infra::errors::Error;

use self::{
    aggregate::{prepare_streaming_aggregate, run_agg_without_cache},
    by_time::{RowsCachePlan, time_ordered_partitions, time_step},
    cpu_cores::estimated_secs,
    sql_context::{PartitionMode, PartitionSqlContext},
    stream_files::collect_stream_files,
};
use crate::datafusion::physical_plan::streaming_aggs_exec;

/// Which caches a partition plan reads and writes.
#[derive(Clone, Copy, Debug)]
pub(crate) enum PartitionCache<'a> {
    Off,
    Aggs,
    /// The aggregation cache, and the row cache keyed on this planned request.
    AggsAndRows(&'a search::Request),
}

impl<'a> PartitionCache<'a> {
    fn rows_request(self) -> Option<&'a search::Request> {
        match self {
            Self::AggsAndRows(planned) => Some(planned),
            Self::Off | Self::Aggs => None,
        }
    }
}

pub async fn search_partition(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    req: &search::SearchPartitionRequest,
    use_cache: bool,
) -> Result<search::SearchPartitionResponse, Error> {
    let cache = if use_cache {
        PartitionCache::Aggs
    } else {
        PartitionCache::Off
    };
    let (resp, _) = plan_partitions(trace_id, org_id, user_id, stream_type, req, cache).await?;
    Ok(resp)
}

/// Cuts a search's window into partitions; the row cache plan is set when the row cache cut it.
#[tracing::instrument(name = "service:search_partition", skip(req, cache))]
pub(crate) async fn plan_partitions(
    trace_id: &str,
    org_id: &str,
    user_id: Option<&str>,
    stream_type: StreamType,
    req: &search::SearchPartitionRequest,
    cache: PartitionCache<'_>,
) -> Result<(search::SearchPartitionResponse, Option<RowsCachePlan>), Error> {
    let cfg = get_config();

    let role_group = req.search_type.map(RoleGroup::from);

    let ctx = PartitionSqlContext::new(trace_id, req, org_id, stream_type).await?;
    let raw_streams = match &req.raw_streams {
        Some(raw_streams) => raw_streams.clone(),
        None => crate::raw_streams::resolve(org_id, stream_type, &req.sql, user_id).await,
    };

    let stream_files = collect_stream_files(trace_id, user_id, &ctx).await?;

    let mut resp = search::SearchPartitionResponse {
        trace_id: trace_id.to_string(),
        file_num: stream_files.files.len(),
        records: stream_files.records as usize,
        original_size: stream_files.original_size as usize,
        compressed_size: 0, // there is no compressed size in file list
        max_query_range: stream_files.max_query_range_in_hour,
        histogram_interval: ctx.sql.histogram_interval,
        partitions: vec![[req.start_time, req.end_time]],
        order_by: ctx.sql_order_by,
        limit: ctx.sql.limit,
        streaming_output: false,
        streaming_aggs: false,
        streaming_id: None,
        is_histogram_eligible: is_eligible_for_histogram(&req.sql).unwrap_or(false),
    };

    let fields = match &ctx.mode {
        PartitionMode::Single => {
            log::info!("[trace_id {trace_id}] search_partition: return single partition");
            return Ok((resp, None));
        }
        PartitionMode::ByTime => None,
        PartitionMode::AggCache(fields) => Some(fields),
    };

    let total_secs = estimated_secs(trace_id, &ctx, role_group, resp.original_size).await?;
    let Some(fields) = fields else {
        let step = time_step(trace_id, &ctx, total_secs, stream_files.max_query_range);
        let (partitions, rows) =
            time_ordered_partitions(trace_id, &ctx, cache.rows_request(), &raw_streams, step).await;
        resp.partitions = partitions;
        return Ok((resp, rows));
    };

    if run_agg_without_cache(
        req.start_time,
        req.end_time,
        total_secs,
        cfg.limit.aggs_min_num_partition_secs,
    ) {
        log::info!(
            "[trace_id {trace_id}] search_partition: return single partition because the aggregation is small: total_secs ({total_secs}) <= aggs_min_num_partition_secs ({}) and range <= 2 days",
            cfg.limit.aggs_min_num_partition_secs
        );
        return Ok((resp, None));
    }

    let use_cache = !matches!(cache, PartitionCache::Off);
    let Some((streaming_id, strategy)) =
        prepare_streaming_aggregate(trace_id, req, &ctx, fields, &raw_streams, use_cache).await?
    else {
        log::info!(
            "[trace_id {trace_id}] search_partition: return single partition because the aggregation cache declined the query"
        );
        return Ok((resp, None));
    };
    streaming_aggs_exec::registry::set_owner(&streaming_id, user_id.map(str::to_string));
    resp.streaming_output = true;
    resp.streaming_aggs = true;
    resp.streaming_id = Some(streaming_id);
    resp.partitions = strategy.to_time_partitions(ctx.sql_order_by);
    Ok((resp, None))
}
#[tracing::instrument(name = "service:search_partition_multi", skip(req))]
pub async fn search_partition_multi(
    trace_id: &str,
    org_id: &str,
    user_id: &str,
    stream_type: StreamType,
    req: &search::MultiSearchPartitionRequest,
) -> Result<search::SearchPartitionResponse, Error> {
    let mut res = search::SearchPartitionResponse::default();
    let mut total_rec = 0;
    let mut is_histogram_eligible = true;
    for query in &req.sql {
        match search_partition(
            trace_id,
            org_id,
            Some(user_id),
            stream_type,
            &search::SearchPartitionRequest {
                start_time: req.start_time,
                end_time: req.end_time,
                sql: query.to_string(),
                encoding: req.encoding,
                regions: req.regions.clone(),
                clusters: req.clusters.clone(),
                query_fn: req.query_fn.clone(),
                streaming_output: req.streaming_output,
                histogram_interval: req.histogram_interval,
                search_type: None,
                timezone: None,
                raw_streams: None,
            },
            false, // disable aggs cache
        )
        .await
        {
            Ok(resp) => {
                if resp.partitions.len() > res.partitions.len() {
                    total_rec += resp.records;
                    if !resp.is_histogram_eligible {
                        is_histogram_eligible = false;
                    }
                    res = resp;
                }
            }
            Err(err) => {
                log::error!("search_partition_multi error: {err:?}");
            }
        };
    }
    res.records = total_rec;
    res.is_histogram_eligible = is_histogram_eligible;
    Ok(res)
}
