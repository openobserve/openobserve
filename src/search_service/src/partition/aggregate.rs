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
        partition::{discovery::discover_cache_files, partition_optimizer::plan_slices},
    },
};
use config::{
    TIMESTAMP_COL_NAME, ider,
    meta::search::{self, CardinalityLevel, Interval, generate_aggregation_search_interval},
    utils::{sql::is_explain_query, time::now_micros},
};
use infra::errors::Error;

use crate::{
    datafusion::{
        physical_plan::streaming_aggs_exec::state::{
            SliceSource, StreamingAggsSlice, StreamingAggsState,
        },
        request::PartitionRequest,
    },
    input::{CacheMode, SearchInput, SearchMode},
    partition::sql_context::PartitionSqlContext,
    sql::{Sql, histogram::mentions_histogram},
};

/// A streaming aggregation search's state and its slices in read order.
#[derive(Debug)]
pub(crate) struct StreamingAggsRun {
    pub(crate) state: Arc<StreamingAggsState>,
    pub(crate) slices: Vec<([i64; 2], SliceSource)>,
    /// Per slice: it merges every earlier window and returns the rows so far. That re-reads all
    /// earlier windows, so a fold does it once, at the end, and a stream at Fibonacci slices.
    returns_rows: Vec<bool>,
}

impl StreamingAggsRun {
    pub(crate) fn new(
        state: StreamingAggsState,
        slices: Vec<([i64; 2], SliceSource)>,
        folded: bool,
    ) -> Self {
        let count = slices.len();
        let returns_rows = (1..=count)
            .map(|n| n == count || (!folded && is_fibonacci(n)))
            .collect();
        Self {
            state: Arc::new(state),
            slices,
            returns_rows,
        }
    }

    /// Whether slice `idx` returns the rows so far; the other slices only write their own window.
    pub(crate) fn returns_rows(&self, idx: usize) -> bool {
        self.returns_rows[idx]
    }

    /// The streaming aggregation part of slice `idx`'s request. Call it in slice order: it
    /// registers the slice's cached windows, which this slice and every later one read.
    pub(crate) fn slice(&self, idx: usize) -> StreamingAggsSlice {
        let (range, source) = &self.slices[idx];
        if let SliceSource::Cached(files) = source {
            for file in files {
                self.state.add_file(file, false);
            }
        }

        StreamingAggsSlice {
            state: Arc::clone(&self.state),
            range: *range,
            source: source.clone(),
            slice_only: !self.returns_rows[idx],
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
    sql: &Sql,
    streaming: Option<&StreamingAggsState>,
) -> Result<(), Error> {
    let Some(state) = streaming else {
        return Ok(());
    };
    if state.redaction_digest != sql.redaction_digest() {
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

/// Plans the slices of a streaming aggregation over the cached windows, or returns `None` when
/// the cardinality leaves no cache interval.
pub(crate) async fn prepare_streaming_aggregate(
    trace_id: &str,
    input: &SearchInput,
    ctx: &PartitionSqlContext,
    agg_cache_fields: &[String],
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
        "[trace_id {trace_id}] search_partition: streaming aggregation, group by fields: {cardinality_map:?}, cardinality level: {cardinality_level:?}, interval: {cache_interval:?}"
    );

    let cache_interval_mins = cache_interval.get_duration_minutes();
    if cache_interval_mins <= 0 {
        return Ok(None);
    }

    let streaming_id = ider::ksuid();
    let digest = ctx.sql.redaction_digest();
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

    let reads_cache =
        input.cache == CacheMode::Use && crate::cache::is_time_range_cacheable(stream_type);
    let cache_files = if reads_cache {
        let (start, end) = (req.query.start_time, req.query.end_time);
        discover_cache_files(&cache_file_path, start, end, cache_interval).await
    } else {
        Vec::new()
    };
    let cached_files = cache_files.len();

    // A window still taking late data must not be cached for other queries.
    let settled_before = now_micros() - crate::cache::settle_micros();
    let slices = plan_slices(
        cache_files,
        [req.query.start_time, req.query.end_time],
        cache_interval,
        ctx.sql_order_by,
        settled_before,
    );
    log::info!(
        "[trace_id {trace_id}] [streaming_id: {streaming_id}] cache_file_path: {cache_file_path}, cached_files={cached_files}, slices={}",
        slices.len()
    );
    // A search that reads no cached window recomputes each one, so an older file must not stand
    // in for it.
    let state = StreamingAggsState::new(streaming_id, cache_file_path, digest, !reads_cache);
    let folded = input.mode == SearchMode::FoldedPartitions;
    Ok(Some(StreamingAggsRun::new(state, slices, folded)))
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
        .build(&PartitionRequest::default(), &sql)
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

fn is_fibonacci(n: usize) -> bool {
    let (mut a, mut b) = (1, 2);
    while a < n {
        (a, b) = (b, a + b);
    }
    a == n
}

#[cfg(test)]
mod tests {
    use config::meta::{search::RawStreams, sql::OrderBy, stream::StreamType};
    use datafusion::common::TableReference;

    use super::*;
    use crate::{
        datafusion::physical_plan::streaming_aggs_exec::state::WindowFile,
        partition::{PartitionPlan, sql_context::PartitionMode},
    };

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
    fn a_slice_registers_its_cached_windows_for_itself_and_later_slices() {
        let state = || StreamingAggsState::new("run".into(), String::new(), None, false);
        let slices = vec![
            ([0, 1], SliceSource::Run(WindowFile::QueryLocal)),
            (
                [1, 2],
                SliceSource::Cached(vec!["a.arrow".into(), "b.arrow".into()]),
            ),
        ];
        let run = StreamingAggsRun::new(state(), slices, false);

        run.slice(0);
        assert!(run.state.files().is_empty());
        run.slice(1);
        run.slice(1);
        assert_eq!(run.state.files(), ["a.arrow", "b.arrow"]);

        let returning = |folded| {
            let slices = vec![([0, 1], SliceSource::Run(WindowFile::QueryLocal)); 120];
            let plan = PartitionPlan::Aggregate(StreamingAggsRun::new(state(), slices, folded));
            (0..120)
                .filter(|&idx| plan.returns_rows(idx))
                .map(|idx| idx + 1)
                .collect::<Vec<_>>()
        };
        assert_eq!(returning(false), [1, 2, 3, 5, 8, 13, 21, 34, 55, 89, 120]);
        assert_eq!(returning(true), [120]);
        assert!(!run.slice(0).slice_only);
    }

    fn count_sql() -> Sql {
        Sql {
            sql: "SELECT count(*) FROM app".to_string(),
            is_complex: false,
            org_id: "org".to_string(),
            stream_type: StreamType::Logs,
            stream_names: vec![TableReference::from("app")],
            equal_items: Default::default(),
            columns: Default::default(),
            aliases: vec![],
            schemas: Default::default(),
            limit_clause: None,
            time_range: (0, 0),
            order_by: vec![],
            histogram_interval: None,
            timezone: None,
            histogram_offset: None,
            sorted_by_time: true,
            raw_streams: RawStreams::default(),
        }
    }

    #[tokio::test]
    async fn a_window_ingestion_can_still_add_rows_to_is_not_cached() {
        let hour = Interval::OneHour.get_interval_microseconds();
        let now = now_micros();
        let mut req = search::Request::default();
        req.query.start_time = now - 7 * 24 * hour;
        req.query.end_time = now;
        let input = SearchInput::new("t", "org", StreamType::Logs, req);
        let fields = vec![TIMESTAMP_COL_NAME.to_string()];
        let ctx = PartitionSqlContext {
            sql: Arc::new(Sql {
                histogram_interval: Some(3600),
                histogram_offset: Some(0),
                ..count_sql()
            }),
            mode: PartitionMode::AggCache(fields.clone()),
            sql_order_by: OrderBy::Desc,
        };
        let run = prepare_streaming_aggregate("t", &input, &ctx, &fields)
            .await
            .unwrap()
            .unwrap();

        let newest_cached = run
            .slices
            .iter()
            .filter(|(_, source)| matches!(source, SliceSource::Run(WindowFile::Persistent { .. })))
            .map(|([_, end], _)| *end)
            .max()
            .unwrap();
        assert!(newest_cached <= now_micros() - crate::cache::settle_micros());
    }

    #[test]
    fn a_streaming_search_must_match_its_partition_redaction() {
        let sql = count_sql();
        let check = |state: Option<&StreamingAggsState>| check_streaming_redaction(&sql, state);
        let with_digest =
            |digest| StreamingAggsState::new("sdr".into(), String::new(), digest, false);

        assert!(check(None).is_ok());
        assert!(check(Some(&with_digest(sql.redaction_digest()))).is_ok());
        let stale = with_digest(Some("sdr=logs/app=stale".to_string()));
        assert!(check(Some(&stale)).is_err());
    }
}
