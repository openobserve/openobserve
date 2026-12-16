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

use std::sync::Arc;

use ::search::datafusion::{
    context::{SearchContextBuilder, register_table},
    physical_optimizer::stream_aggregate::cache_point::{
        CachePoint, find_cache_point, has_time_dependent_function,
    },
    physical_plan::streaming_aggs_exec::{
        files::{create_aggregation_cache_file_path, get_aggregation_cache_key},
        partition::{
            discovery::{CacheDiscoveryResult, discover_cache_for_query},
            partition_optimizer::generate_optimal_partitions,
        },
    },
};
use config::{
    TIMESTAMP_COL_NAME, ider,
    meta::search::{
        self, CardinalityLevel, Interval, RawStreams, generate_aggregation_search_interval,
    },
    utils::{
        sql::is_explain_query,
        time::{now_micros, second_micros},
    },
};
use datafusion::common::TableReference;
use infra::errors::Error;

use crate::{
    datafusion::{
        physical_optimizer::sdr_redact::redaction_digest,
        physical_plan::streaming_aggs_exec::state::{
            SliceSource, StreamingAggsSlice, StreamingAggsState,
        },
        request::Request,
    },
    input::{CacheMode, SearchInput},
    partition::sql_context::PartitionSqlContext,
    sql::{Sql, histogram::mentions_histogram},
};

/// A streaming aggregation search's state and its slices in read order.
#[derive(Debug)]
pub(crate) struct StreamingAggsRun {
    pub(crate) state: Arc<StreamingAggsState>,
    pub(crate) slices: Vec<([i64; 2], SliceSource)>,
}

impl StreamingAggsRun {
    pub(crate) fn ranges(&self) -> impl Iterator<Item = [i64; 2]> + '_ {
        self.slices.iter().map(|(range, _)| *range)
    }

    /// The streaming aggregation part of slice `idx`'s request.
    pub(crate) fn slice(&self, idx: usize, slice_only: bool) -> StreamingAggsSlice {
        StreamingAggsSlice {
            state: Arc::clone(&self.state),
            source: self.slices[idx].1.clone(),
            slice_only,
        }
    }
}

/// GROUP BY fields of the query's cache point when the aggregation cache serves this request.
pub(crate) async fn agg_cache_group_by_fields(
    trace_id: &str,
    req: &search::Request,
    sql: &Sql,
) -> Option<Vec<String>> {
    // A query that is not complex has no aggregate, so planning it finds no cache point.
    if !config::get_config().search.feature_query_streaming_aggs
        || !sql.is_complex
        || sql.histogram_offset.is_none()
        || !histogram_zone_is_pinned(req)
        || is_explain_query(&req.query.sql)
    {
        return None;
    }
    match plan_cache_point(sql).await {
        Ok(point) => point.map(|point| point.group_by_fields),
        Err(e) => {
            log::warn!(
                "[trace_id {trace_id}] streaming aggregation admission could not plan the query: {e}"
            );
            None
        }
    }
}

/// Fails a streaming search whose redaction differs from the one its cache key was built with,
/// since its results would land under the other class's key; a retry re-partitions.
pub fn check_streaming_redaction(
    org_id: &str,
    stream_type: config::meta::stream::StreamType,
    streaming: Option<&StreamingAggsState>,
    streams: &[TableReference],
    raw_streams: &RawStreams,
) -> Result<(), Error> {
    let Some(state) = streaming else {
        return Ok(());
    };
    let current = redaction_digest(org_id, stream_type, streams, Some(raw_streams));
    if state.redaction_digest != current {
        return Err(Error::Message(
            "search-time redaction changed while the query ran; run it again".to_string(),
        ));
    }
    Ok(())
}

/// A cache-admitted aggregation runs as one uncached piece only when it is cheap and short;
/// a long range costs file_list lookups the byte estimate misses, so it goes to the cache.
pub fn run_agg_without_cache(
    start_time: i64,
    end_time: i64,
    total_secs: usize,
    min_partition_secs: usize,
) -> bool {
    total_secs <= min_partition_secs
        && end_time - start_time <= Interval::TwoDays.get_interval_microseconds()
}

/// Registers a streaming id with its cache-aware partition strategy, or returns `None` when the
/// cardinality leaves no cache interval.
pub(crate) async fn prepare_streaming_aggregate(
    trace_id: &str,
    input: &SearchInput,
    ctx: &PartitionSqlContext,
    agg_cache_fields: &[String],
    raw_streams: &RawStreams,
) -> Result<Option<StreamingAggsRun>, Error> {
    let req = &input.req;
    let org_id = &ctx.sql.org_id;
    let stream_type = ctx.sql.stream_type;
    // Admission plans only single-stream queries (`plan_cache_point`).
    let Some(stream_name) = ctx.sql.stream_names.first().map(|stream| stream.table()) else {
        return Ok(None);
    };
    // Admission requires one shared offset, which the cache key must carry.
    let Some(histogram_offset) = ctx.sql.histogram_offset else {
        return Ok(None);
    };

    let group_by_fields = cardinality_fields(agg_cache_fields, ctx.sql.histogram_interval);
    let cardinality_map = crate::cardinality::check_cardinality(
        org_id,
        stream_type,
        stream_name,
        &group_by_fields,
        req.query.end_time,
    )
    .await?;

    let cardinality_value = cardinality_map.values().product::<f64>();
    let cardinality_level = CardinalityLevel::from(cardinality_value);
    let cache_interval = generate_aggregation_search_interval(
        req.query.start_time,
        req.query.end_time,
        cardinality_level,
    );

    log::info!(
        "[trace_id {trace_id}] search_partition: using streaming_output, group by fields: {cardinality_map:?}, cardinality level: {cardinality_level:?}, interval: {cache_interval:?}"
    );

    let cache_interval_mins = cache_interval.get_duration_minutes();
    if cache_interval_mins <= 0 {
        return Ok(None);
    }

    let streaming_id = ider::ksuid();
    let digest = redaction_digest(
        org_id,
        stream_type,
        &ctx.sql.stream_names,
        Some(raw_streams),
    );
    let hashed_query = get_aggregation_cache_key(
        &req.query.sql,
        &req.regions,
        &req.clusters,
        ctx.sql.histogram_interval,
        histogram_offset,
        digest.as_deref(),
    );
    let cache_file_path = create_aggregation_cache_file_path(
        org_id,
        &stream_type.to_string(),
        stream_name,
        hashed_query,
    );

    let cache_discovery_result = if input.cache != CacheMode::Use
        || !crate::cache::is_time_range_cacheable(stream_type)
    {
        CacheDiscoveryResult::empty(req.query.start_time, req.query.end_time)
    } else {
        match discover_cache_for_query(
            &cache_file_path,
            req.query.start_time,
            req.query.end_time,
            cache_interval,
        )
        .await
        {
            Ok(result) => result,
            Err(e) => {
                log::warn!(
                    "[trace_id {trace_id}] [streaming_id: {streaming_id}] Failed to discover cache: {e}, proceeding without cache optimization"
                );
                CacheDiscoveryResult::empty(req.query.start_time, req.query.end_time)
            }
        }
    };

    log::info!(
        "[trace_id {trace_id}] [streaming_id: {streaming_id}] Cache discovery: cached_ranges={}, uncached_ranges={}",
        cache_discovery_result.cached_ranges.len(),
        cache_discovery_result.uncached_ranges.len()
    );

    let partition_strategy = generate_optimal_partitions(cache_discovery_result, cache_interval);
    log::info!(
        "[trace_id {trace_id}] [streaming_id: {streaming_id}] Partition strategy: cached_partitions={}, execution_partitions={}, cache_file_path: {cache_file_path}",
        partition_strategy.cached.len(),
        partition_strategy.uncached.len()
    );

    // A window still taking late data must not be cached for other queries.
    let settled_before = now_micros() - second_micros(config::get_config().limit.cache_delay_secs);
    let slices = partition_strategy.into_slices(ctx.sql_order_by, cache_interval, settled_before);
    let state = StreamingAggsState::new(streaming_id, cache_file_path, digest);
    Ok(Some(StreamingAggsRun {
        state: Arc::new(state),
        slices,
    }))
}

pub(crate) fn cardinality_fields(
    agg_cache_fields: &[String],
    histogram_interval: Option<i64>,
) -> Vec<String> {
    // A chunk holds a bounded number of histogram buckets, not one per distinct _timestamp.
    agg_cache_fields
        .iter()
        .filter(|field| histogram_interval.is_none() || *field != TIMESTAMP_COL_NAME)
        .cloned()
        .collect()
}

/// Plans `sql` as a search would, to find where the aggregation cache can store slice state.
async fn plan_cache_point(sql: &Sql) -> Result<Option<CachePoint>, Error> {
    if sql.schemas.len() != 1 {
        return Ok(None);
    }
    let sql = Arc::new(sql.clone());
    let ctx = SearchContextBuilder::new()
        .build(&Request::default(), &sql)
        .await?;
    register_table(&ctx, &sql).await?;
    let plan = ctx.state().create_logical_plan(&sql.sql).await?;
    if has_time_dependent_function(&plan) {
        return Ok(None);
    }
    let physical_plan = ctx.state().create_physical_plan(&plan).await?;
    Ok(find_cache_point(&physical_plan))
}

/// Each partition pins a named zone at its own end, so across DST its buckets would land under
/// the key of the offset at the request end.
fn histogram_zone_is_pinned(req: &search::Request) -> bool {
    if !mentions_histogram(&req.query.sql) {
        return true;
    }
    let mut query = search::Query {
        sql: req.query.sql.clone(),
        timezone: req.query.timezone.clone(),
        end_time: req.query.end_time,
        ..Default::default()
    };
    Sql::prepare_query(&mut query).is_ok()
        && query.sql == req.query.sql
        && query.timezone == req.query.timezone
}

#[cfg(test)]
mod tests {
    use config::meta::stream::StreamType;
    use datafusion::common::TableReference;

    use super::*;

    #[test]
    fn a_cheap_aggregation_skips_the_cache_only_within_two_days() {
        let two_days = Interval::TwoDays.get_interval_microseconds();
        let hour = Interval::OneHour.get_interval_microseconds();
        assert!(run_agg_without_cache(0, hour, 1, 3));
        assert!(run_agg_without_cache(0, two_days, 3, 3));
        assert!(!run_agg_without_cache(0, two_days + 1, 1, 3));
        assert!(!run_agg_without_cache(0, 60 * 24 * hour, 1, 3));
        assert!(!run_agg_without_cache(0, hour, 4, 3));
    }

    #[test]
    fn a_streaming_search_must_match_its_partition_redaction() {
        let streams = [TableReference::from("app")];
        let raw = RawStreams::default();
        let check = |state: Option<&StreamingAggsState>| {
            check_streaming_redaction("org", StreamType::Logs, state, &streams, &raw)
        };
        let with_digest = |digest| StreamingAggsState::new("sdr".into(), String::new(), digest);

        assert!(check(None).is_ok());
        let current = redaction_digest("org", StreamType::Logs, &streams, Some(&raw));
        assert!(check(Some(&with_digest(current))).is_ok());
        let stale = with_digest(Some("sdr=logs/app=stale".to_string()));
        assert!(check(Some(&stale)).is_err());
    }
}
