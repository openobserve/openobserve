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
        files::{create_aggregation_cache_file_path, get_aggregation_cache_key_from_request},
        partition::{
            discovery::{CacheDiscoveryResult, discover_cache_for_query},
            partition_optimizer::{StreamingAggsPartitionStrategy, generate_optimal_partitions},
        },
        registry,
    },
};
use config::{
    TIMESTAMP_COL_NAME,
    datafusion::request::Request,
    ider,
    meta::{
        search::{
            CardinalityLevel, Interval, RawStreams, SearchPartitionRequest,
            generate_aggregation_search_interval,
        },
        sql::resolve_stream_names,
    },
    utils::sql::is_explain_query,
};
use datafusion::common::TableReference;
use infra::errors::Error;

#[cfg(feature = "enterprise")]
use crate::datafusion::physical_optimizer::sdr_redact::redaction_digest;
use crate::{
    partition::sql_context::PartitionSqlContext,
    sql::{
        Sql,
        histogram::{mentions_histogram, pin_histogram_timezone},
    },
};

/// GROUP BY fields of the query's cache point when the aggregation cache serves this request.
pub async fn agg_cache_group_by_fields(
    trace_id: &str,
    req: &SearchPartitionRequest,
    sql: &Sql,
) -> Option<Vec<String>> {
    // A query that is not complex has no aggregate, so planning it finds no cache point.
    if !req.streaming_output
        || !config::get_config().search.feature_query_streaming_aggs
        || !sql.is_complex
        || sql.histogram_offset.is_none()
        || !histogram_zone_is_pinned(req)
        || is_explain_query(&req.sql)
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

/// A streaming id reads and writes the cache its partition registered without checking the SQL,
/// so only the user who registered it may search with it.
pub fn check_streaming_owner(
    streaming_id: Option<&str>,
    user_id: Option<&str>,
) -> Result<(), Error> {
    let Some(Some(owner)) = streaming_id.and_then(registry::get_owner) else {
        return Ok(());
    };
    if user_id == Some(owner.as_str()) {
        return Ok(());
    }
    Err(Error::Message(
        "the streaming id belongs to another user".to_string(),
    ))
}

/// Fails a streaming search whose histogram offset differs from the one its streaming id was
/// cached with, since its buckets would land under the other offset's key; a retry re-partitions.
pub fn check_streaming_histogram_offset(
    streaming_id: Option<&str>,
    histogram_offset: Option<i64>,
) -> Result<(), Error> {
    let Some(recorded) = streaming_id.and_then(registry::get_histogram_offset) else {
        return Ok(());
    };
    if recorded != histogram_offset {
        return Err(Error::Message(
            "the histogram time zone offset changed while the query ran; run it again".to_string(),
        ));
    }
    Ok(())
}

/// Fails a streaming search whose redaction differs from the one its streaming id was cached
/// with, since its results would land under the other class's key; a retry re-partitions.
#[cfg(feature = "enterprise")]
pub fn check_streaming_redaction(
    org_id: &str,
    stream_type: config::meta::stream::StreamType,
    streaming_id: Option<&str>,
    streams: &[TableReference],
    raw_streams: &RawStreams,
) -> Result<(), Error> {
    let Some(recorded) = streaming_id.and_then(registry::get_redaction_digest) else {
        return Ok(());
    };
    let current = redaction_digest(org_id, stream_type, streams, Some(raw_streams));
    if recorded != current {
        return Err(Error::Message(
            "search-time redaction changed while the query ran; run it again".to_string(),
        ));
    }
    Ok(())
}

#[cfg(not(feature = "enterprise"))]
pub fn check_streaming_redaction(
    _org_id: &str,
    _stream_type: config::meta::stream::StreamType,
    _streaming_id: Option<&str>,
    _streams: &[TableReference],
    _raw_streams: &RawStreams,
) -> Result<(), Error> {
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

/// Prepare streaming aggregate execution: discover cache, generate partition strategy,
/// and initialize cache for the streaming aggregation pipeline.
///
/// Returns `(streaming_aggs, streaming_id, partition_strategy)`.
pub async fn prepare_streaming_aggregate(
    trace_id: &str,
    req: &SearchPartitionRequest,
    ctx: &PartitionSqlContext,
    #[cfg_attr(not(feature = "enterprise"), allow(unused_variables))] raw_streams: &RawStreams,
    use_cache: bool,
) -> Result<(bool, Option<String>, Option<StreamingAggsPartitionStrategy>), Error> {
    let org_id = &ctx.sql.org_id;
    let stream_type = ctx.sql.stream_type;
    let streaming_id = if ctx.agg_cache_fields.is_some() {
        let (stream_name, _all_streams) = match resolve_stream_names(&req.sql) {
            // TODO: cache don't not support multiple stream names
            Ok(v) => (v[0].clone(), v.join(",")),
            Err(e) => {
                return Err(Error::Message(e.to_string()));
            }
        };

        let group_by_fields = cardinality_fields(ctx);
        let cardinality_map = crate::cardinality::check_cardinality(
            org_id,
            stream_type,
            &stream_name,
            &group_by_fields,
            req.end_time,
        )
        .await?;

        let cardinality_value = cardinality_map.values().product::<f64>();
        let cardinality_level = CardinalityLevel::from(cardinality_value);
        let cache_interval =
            generate_aggregation_search_interval(req.start_time, req.end_time, cardinality_level);

        log::info!(
            "[trace_id {trace_id}] search_partition: using streaming_output, group by fields: {cardinality_map:?}, cardinality level: {cardinality_level:?}, interval: {cache_interval:?}"
        );

        let cache_interval_mins = cache_interval.get_duration_minutes();
        if cache_interval_mins > 0 {
            let streaming_id = ider::ksuid();
            #[cfg(feature = "enterprise")]
            let digest = redaction_digest(
                org_id,
                stream_type,
                &ctx.sql.stream_names,
                Some(raw_streams),
            );
            #[cfg(not(feature = "enterprise"))]
            let digest: Option<String> = None;
            let hashed_query = get_aggregation_cache_key_from_request(
                req,
                ctx.sql.histogram_interval,
                ctx.sql.histogram_offset.unwrap_or_default(),
                digest.as_deref(),
            );
            let cache_file_path = create_aggregation_cache_file_path(
                org_id,
                &stream_type.to_string(),
                &stream_name,
                hashed_query,
            );

            // Discover existing cache files for this query
            let cache_discovery_result = if !use_cache {
                CacheDiscoveryResult::empty(req.start_time, req.end_time)
            } else {
                match discover_cache_for_query(
                    &cache_file_path,
                    req.start_time,
                    req.end_time,
                    cache_interval,
                )
                .await
                {
                    Ok(result) => result,
                    Err(e) => {
                        log::warn!(
                            "[trace_id {trace_id}] [streaming_id: {streaming_id}] Failed to discover cache: {e}, proceeding without cache optimization"
                        );
                        // Create empty discovery result to proceed without cache
                        CacheDiscoveryResult::empty(req.start_time, req.end_time)
                    }
                }
            };

            log::info!(
                "[trace_id {trace_id}] [streaming_id: {streaming_id}] Cache discovery: coverage={:.2}%, cached_ranges={}, uncached_ranges={}",
                cache_discovery_result.cache_coverage_ratio * 100.0,
                cache_discovery_result.cached_ranges.len(),
                cache_discovery_result.uncached_ranges.len()
            );

            // Generate optimal partitions based on cache discovery
            let partition_strategy = generate_optimal_partitions(
                cache_discovery_result,
                req.start_time,
                req.end_time,
                cardinality_level,
            );

            log::info!(
                "[trace_id {trace_id}] [streaming_id: {streaming_id}] Partition strategy: {}, requires_execution={}, execution_partitions={}",
                partition_strategy.strategy_name(),
                partition_strategy.requires_execution(),
                partition_strategy.execution_partition_count()
            );

            registry::init_cache(
                &streaming_id,
                req.start_time,
                req.end_time,
                &cache_file_path,
                cache_interval_mins,
            );

            // Store partition strategy for use in do_partitioned_search
            registry::set_partition_strategy(&streaming_id, partition_strategy);
            registry::set_redaction_digest(&streaming_id, digest);
            registry::set_histogram_offset(&streaming_id, ctx.sql.histogram_offset);

            log::info!(
                "[trace_id {trace_id}] [streaming_id: {streaming_id}] init streaming_agg cache: cache_file_path: {cache_file_path}"
            );
            Some(streaming_id)
        } else {
            None
        }
    } else {
        None
    };

    // Get cache strategy for streaming aggregates
    let streaming_aggs_cache_strategy = if let Some(streaming_id_ref) = streaming_id.as_deref() {
        match registry::get_partition_strategy(streaming_id_ref) {
            Some(strategy) => {
                log::info!(
                    "[trace_id {trace_id}] [streaming_id: {streaming_id_ref}] Using cache-aware partition strategy"
                );
                Some(strategy)
            }
            None => {
                log::warn!(
                    "[trace_id {trace_id}] [streaming_id: {streaming_id_ref}] No partition strategy found, using default generation"
                );
                None
            }
        }
    } else {
        None
    };

    Ok((
        streaming_id.is_some(),
        streaming_id,
        streaming_aggs_cache_strategy,
    ))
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
fn histogram_zone_is_pinned(req: &SearchPartitionRequest) -> bool {
    if !mentions_histogram(&req.sql) {
        return true;
    }
    let (mut sql, mut timezone) = (req.sql.clone(), req.timezone.clone());
    pin_histogram_timezone(&mut sql, &mut timezone, req.end_time).is_ok()
        && sql == req.sql
        && timezone == req.timezone
}

/// GROUP BY fields whose distinct counts size the aggregation cache chunks.
pub(crate) fn cardinality_fields(ctx: &PartitionSqlContext) -> Vec<String> {
    let mut fields = ctx.agg_cache_fields.clone().unwrap_or_default();
    // A chunk holds a bounded number of histogram buckets, not one per distinct _timestamp.
    if ctx.sql.histogram_interval.is_some() {
        fields.retain(|field| field != TIMESTAMP_COL_NAME);
    }
    fields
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

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_streaming_search_must_match_its_partition_redaction() {
        let streams = [TableReference::from("app")];
        let raw = RawStreams::default();
        let check = |id| check_streaming_redaction("org", StreamType::Logs, id, &streams, &raw);
        assert!(check(None).is_ok());
        assert!(check(Some("never-registered")).is_ok());

        registry::init_cache("sdr-class-check", 0, 1, "sdr-class-check", 60);
        let current = crate::datafusion::physical_optimizer::sdr_redact::redaction_digest(
            "org",
            StreamType::Logs,
            &streams,
            Some(&raw),
        );
        registry::set_redaction_digest("sdr-class-check", current);
        assert!(check(Some("sdr-class-check")).is_ok());

        registry::set_redaction_digest("sdr-class-check", Some("sdr=logs/app=stale".to_string()));
        assert!(check(Some("sdr-class-check")).is_err());
        registry::remove_cache("sdr-class-check");
    }

    #[test]
    fn only_the_registering_user_may_search_with_a_streaming_id() {
        assert!(check_streaming_owner(None, Some("bob@x")).is_ok());
        assert!(check_streaming_owner(Some("sdr-owner-unknown"), Some("bob@x")).is_ok());

        registry::init_cache("sdr-owner-check", 0, 1, "sdr-owner-check", 60);
        registry::set_owner("sdr-owner-check", Some("alice@x".to_string()));
        assert!(check_streaming_owner(Some("sdr-owner-check"), Some("alice@x")).is_ok());
        assert!(check_streaming_owner(Some("sdr-owner-check"), Some("bob@x")).is_err());
        assert!(check_streaming_owner(Some("sdr-owner-check"), None).is_err());
        registry::remove_cache("sdr-owner-check");
    }

    #[test]
    fn a_streaming_search_must_match_its_partition_histogram_offset() {
        let edt = Some(-14_400_000_000);
        assert!(check_streaming_histogram_offset(None, edt).is_ok());
        assert!(check_streaming_histogram_offset(Some("offset-unknown"), edt).is_ok());

        registry::init_cache("offset-check", 0, 1, "offset-check", 60);
        registry::set_histogram_offset("offset-check", edt);
        assert!(check_streaming_histogram_offset(Some("offset-check"), edt).is_ok());
        let est = Some(-18_000_000_000);
        assert!(check_streaming_histogram_offset(Some("offset-check"), est).is_err());
        assert!(check_streaming_histogram_offset(Some("offset-check"), None).is_err());
        registry::remove_cache("offset-check");
    }

    #[test]
    fn an_unregistered_streaming_id_is_never_refused() {
        let streams = [TableReference::from("app")];
        let raw = RawStreams::default();
        let ok = check_streaming_redaction("org", StreamType::Logs, None, &streams, &raw);
        assert!(ok.is_ok());
    }
}
