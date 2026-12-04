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

use config::{
    TIMESTAMP_COL_NAME,
    meta::{
        function::RESULT_ARRAY, search::SearchPartitionRequest, sql::OrderBy, stream::StreamType,
    },
    utils::{
        base64,
        sql::{is_eligible_for_histogram, is_explain_query, is_time_splittable},
    },
};
use infra::errors::Error;
use proto::cluster_rpc;

use crate::{
    cache::{
        cacher::get_ts_col_order_by,
        result_utils::{is_ranked_by_non_timestamp, is_ts_order_field, normalize_ts_order_by},
    },
    partition::aggregate::agg_cache_group_by_fields,
    sql::Sql,
};

/// SQL-derived context for a search partition request.
///
/// Parses the request SQL once and pre-computes all query-characteristic flags
/// needed by the partitioning logic.
pub struct PartitionSqlContext {
    pub sql: Sql,
    pub ts_column: Option<String>,
    /// `Some` when the plan admits the aggregation cache, holding its cache point's GROUP BY.
    /// Partitioning can still decline the cache, e.g. on huge cardinality.
    pub agg_cache_fields: Option<Vec<String>>,
    /// Whether the final output can be cut by time and the partitions' results concatenated.
    pub time_splittable_output: bool,
    pub use_single_partition: bool,
    pub is_histogram_eligible: bool,
    pub sql_order_by: OrderBy,
}

impl PartitionSqlContext {
    pub async fn new(
        trace_id: &str,
        req: &SearchPartitionRequest,
        org_id: &str,
        stream_type: StreamType,
    ) -> Result<Self, Error> {
        let query = cluster_rpc::SearchQuery {
            start_time: req.start_time,
            end_time: req.end_time,
            sql: req.sql.to_string(),
            histogram_interval: req.histogram_interval,
            timezone: req.timezone.clone(),
            ..Default::default()
        };
        let sql = Sql::new(&query, org_id, stream_type, None).await?;

        let is_explain = is_explain_query(&req.sql);
        let ts_column =
            get_ts_col_order_by(&sql, TIMESTAMP_COL_NAME, sql.is_complex).map(|(v, _)| v);
        let is_ranked_by_non_ts = is_ranked_by_non_ts_column(&sql, ts_column.as_deref());
        let time_splittable = is_time_splittable(&req.sql).unwrap_or(false);
        let agg_cache_fields = agg_cache_group_by_fields(trace_id, req, &sql).await;
        let apply_over_hits = req.query_fn.as_ref().is_some_and(|v| {
            !v.is_empty()
                && RESULT_ARRAY.is_match(&base64::decode_url(v).unwrap_or_else(|_| v.to_string()))
        });

        // Agg cache slices merge state; any other split concatenates final rows, which only
        // time-ordered rows and histograms cut on their bucket grid survive.
        let rows_or_aligned_buckets =
            !sql.is_complex || (sql.histogram_interval.is_some() && sql.histogram_offset.is_some());
        let time_splittable_output = rows_or_aligned_buckets
            && time_splittable
            && ts_column.is_some()
            && !apply_over_hits
            && !is_ranked_by_non_ts;
        let use_single_partition =
            is_explain || (agg_cache_fields.is_none() && !time_splittable_output);

        let is_histogram_eligible = is_eligible_for_histogram(&req.sql, false).unwrap_or(false);

        let sql_order_by = sql
            .order_by
            .first()
            .map(|(field, order_by)| {
                if ts_column
                    .as_deref()
                    .is_some_and(|ts| is_ts_order_field(field, ts, &sql.aliases))
                    && order_by == &OrderBy::Asc
                {
                    OrderBy::Asc
                } else {
                    OrderBy::Desc
                }
            })
            .unwrap_or(OrderBy::Desc);

        Ok(Self {
            sql,
            ts_column,
            agg_cache_fields,
            time_splittable_output,
            use_single_partition,
            is_histogram_eligible,
            sql_order_by,
        })
    }
}

/// Whether the leading ORDER BY is not the time column, so time slices cannot be concatenated.
fn is_ranked_by_non_ts_column(sql: &Sql, ts_column: Option<&str>) -> bool {
    ts_column.is_some_and(|ts| {
        is_ranked_by_non_timestamp(&normalize_ts_order_by(&sql.order_by, ts, &sql.aliases), ts)
    })
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field, Schema};
    use config::meta::stream::StreamType;

    use super::*;

    // ── streaming aggregation cache admission ─────────────────────────────────

    async fn ctx_for(sql: &str, timezone: Option<&str>) -> PartitionSqlContext {
        ctx_with_output(sql, timezone, true).await
    }

    async fn ctx_with_output(
        sql: &str,
        timezone: Option<&str>,
        streaming_output: bool,
    ) -> PartitionSqlContext {
        let schema = Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("service", DataType::Utf8, true),
            Field::new("duration", DataType::Int64, true),
        ]);
        infra::db_init().await.unwrap();
        infra::schema::merge(
            "ranked_hist_test",
            "default",
            StreamType::Logs,
            &schema,
            Some(1_700_000_000_000_000),
        )
        .await
        .unwrap();
        let req = SearchPartitionRequest {
            sql: sql.to_string(),
            start_time: 1_700_000_000_000_000,
            end_time: 1_700_086_400_000_000,
            encoding: Default::default(),
            regions: vec![],
            clusters: vec![],
            query_fn: None,
            streaming_output,
            histogram_interval: 0,
            search_type: None,
            timezone: timezone.map(str::to_string),
            raw_streams: None,
        };
        PartitionSqlContext::new(
            "ranked_hist_test",
            &req,
            "ranked_hist_test",
            StreamType::Logs,
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn test_histogram_uses_streaming_aggs() {
        for sql in [
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts DESC"#,
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts ASC, c DESC LIMIT 3"#,
            r#"SELECT histogram(_timestamp) AS "x_axis_1", count(*) AS "y_axis_1" FROM "default" GROUP BY "x_axis_1" ORDER BY "x_axis_1" ASC"#,
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts"#,
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY 1 DESC"#,
            r#"SELECT histogram(_timestamp, '1 hour') AS ts, service, count(*) AS c FROM "default" GROUP BY ts, service HAVING count(*) > 1 ORDER BY ts"#,
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY c DESC LIMIT 3"#,
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY c ASC LIMIT 3"#,
            r#"SELECT histogram(_timestamp, '1 hour') AS ts, service, count(*) AS c FROM "default" GROUP BY ts, service ORDER BY c DESC, ts DESC LIMIT 5"#,
            r#"SELECT histogram(_timestamp) AS "x_axis_1", count(*) AS "y_axis_1" FROM "default" GROUP BY "x_axis_1" ORDER BY "y_axis_1" DESC"#,
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY 2 DESC LIMIT 3"#,
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY count(*) DESC, 1 LIMIT 3"#,
        ] {
            let ctx = ctx_for(sql, None).await;
            assert!(ctx.ts_column.is_some(), "{sql}");
            assert!(ctx.agg_cache_fields.is_some(), "{sql}");
            assert!(!ctx.use_single_partition, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_non_ts_order_by_uses_single_partition() {
        for sql in [
            r#"SELECT * FROM "default" ORDER BY duration DESC"#,
            r#"SELECT * FROM "default" ORDER BY duration ASC, _timestamp DESC"#,
            r#"SELECT _timestamp, duration FROM "default" ORDER BY duration DESC"#,
            r#"SELECT _timestamp, duration FROM "default" ORDER BY 2 DESC"#,
            r#"SELECT _timestamp AS t, duration AS d FROM "default" ORDER BY d DESC, t DESC"#,
        ] {
            let ctx = ctx_for(sql, None).await;
            assert!(ctx.use_single_partition, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_cross_slice_query_uses_single_partition() {
        for sql in [
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" WHERE service IN (SELECT service FROM "default" WHERE duration > 10) GROUP BY ts ORDER BY ts"#,
            r#"SELECT histogram(a._timestamp, '1 day') AS ts, count(*) AS c FROM "default" a JOIN "default" b ON a.service = b.service GROUP BY ts ORDER BY ts"#,
            r#"SELECT * FROM "default" ORDER BY _timestamp DESC LIMIT 10 OFFSET 5"#,
        ] {
            for streaming_output in [true, false] {
                let ctx = ctx_with_output(sql, None, streaming_output).await;
                assert!(ctx.agg_cache_fields.is_none(), "{sql}");
                assert!(ctx.use_single_partition, "{sql}");
            }
        }
    }

    #[tokio::test]
    async fn test_cross_slice_query_above_cache_point_splits_with_streaming_aggs() {
        for sql in [
            r#"SELECT histogram(_timestamp, '1 day') AS ts, sum(count(*)) OVER (ORDER BY histogram(_timestamp, '1 day')) AS cum FROM "default" GROUP BY ts ORDER BY ts"#,
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) * 100 / sum(count(*)) OVER () AS pct FROM "default" GROUP BY ts ORDER BY ts"#,
            r#"WITH selected AS (SELECT histogram(_timestamp, '1 day') AS day, service, count(service) AS c FROM "default" WHERE duration > 1 GROUP BY day, service HAVING c > 40) SELECT day, count(service) FROM selected GROUP BY day ORDER BY day DESC"#,
            r#"SELECT max(c) FROM (SELECT service, count(*) AS c FROM "default" GROUP BY service)"#,
        ] {
            let ctx = ctx_with_output(sql, None, true).await;
            assert!(ctx.agg_cache_fields.is_some(), "{sql}");
            assert!(!ctx.use_single_partition, "{sql}");
            let ctx = ctx_with_output(sql, None, false).await;
            assert!(ctx.agg_cache_fields.is_none(), "{sql}");
            assert!(ctx.use_single_partition, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_time_dependent_query_skips_streaming_aggs() {
        for (sql, admitted) in [
            (
                r#"SELECT service, count(*) AS c FROM "default" WHERE _timestamp > to_unixtime(now()) GROUP BY service"#,
                false,
            ),
            (
                r#"SELECT service, count(*) AS c FROM "default" WHERE _timestamp > to_unixtime(current_timestamp) GROUP BY service"#,
                false,
            ),
            (
                r#"SELECT service, count(*) * random() AS c FROM "default" GROUP BY service"#,
                false,
            ),
            (
                r#"SELECT service, count(*) AS c FROM "default" WHERE str_match(service, 'api') GROUP BY service"#,
                true,
            ),
            (
                r#"SELECT service, count(*) AS c FROM "default" WHERE re_match(service, 'api.*') GROUP BY service"#,
                true,
            ),
            (
                r#"SELECT service, count(*) AS c FROM "default" GROUP BY service"#,
                true,
            ),
        ] {
            let ctx = ctx_for(sql, None).await;
            assert_eq!(ctx.agg_cache_fields.is_some(), admitted, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_time_dependent_query_runs_as_one_partition() {
        for sql in [
            r#"SELECT histogram(_timestamp, '5 minute') AS ts, count(*) AS c FROM "default" WHERE _timestamp > to_unixtime(now()) GROUP BY ts ORDER BY ts"#,
            r#"SELECT _timestamp, service FROM "default" WHERE _timestamp > to_unixtime(current_timestamp) ORDER BY _timestamp DESC"#,
        ] {
            let ctx = ctx_for(sql, None).await;
            assert!(!ctx.time_splittable_output, "{sql}");
            assert!(ctx.use_single_partition, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_histogram_off_streaming_aggs_splits_on_bucket_grid() {
        for (sql, splits) in [
            (
                r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts DESC"#,
                true,
            ),
            (
                r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY 1 ASC, 2 DESC LIMIT 3"#,
                true,
            ),
            (
                r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY c DESC LIMIT 3"#,
                false,
            ),
            (
                r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY 2 DESC LIMIT 3"#,
                false,
            ),
        ] {
            let ctx = ctx_with_output(sql, None, false).await;
            assert!(ctx.agg_cache_fields.is_none(), "{sql}");
            assert_eq!(ctx.time_splittable_output, splits, "{sql}");
            assert_eq!(ctx.use_single_partition, !splits, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_time_ordered_query_keeps_partitions() {
        for sql in [
            r#"SELECT * FROM "default" ORDER BY _timestamp DESC"#,
            r#"SELECT * FROM "default" ORDER BY _timestamp ASC, duration DESC"#,
            r#"SELECT _timestamp, duration FROM "default" ORDER BY 1 DESC"#,
            r#"SELECT _timestamp AS t, duration FROM "default" ORDER BY _timestamp DESC"#,
            r#"SELECT _timestamp AS t, duration FROM "default" ORDER BY t ASC"#,
        ] {
            for streaming_output in [true, false] {
                let ctx = ctx_with_output(sql, None, streaming_output).await;
                assert!(ctx.ts_column.is_some(), "{sql}");
                assert!(!ctx.use_single_partition, "{sql}");
                assert!(ctx.time_splittable_output, "{sql}");
                assert!(ctx.agg_cache_fields.is_none(), "{sql}");
            }
        }
    }

    #[tokio::test]
    async fn test_only_time_ordered_histograms_split_aggregates() {
        for (sql, splittable) in [
            (
                r#"SELECT _timestamp AS ts, service, count(*) AS c FROM "default" GROUP BY _timestamp, service ORDER BY ts"#,
                false,
            ),
            (
                r#"SELECT histogram(_timestamp, '1 hour') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts"#,
                true,
            ),
            (
                r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY c DESC LIMIT 3"#,
                false,
            ),
        ] {
            let ctx = ctx_for(sql, None).await;
            assert!(ctx.agg_cache_fields.is_some(), "{sql}");
            assert_eq!(ctx.time_splittable_output, splittable, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_histogram_cardinality_skips_time_column() {
        let sql = r#"SELECT histogram(_timestamp, '1 hour') AS ts, service, count(*) AS c FROM "default" GROUP BY ts, service ORDER BY c DESC LIMIT 5"#;
        let ctx = ctx_for(sql, None).await;
        assert_eq!(
            ctx.agg_cache_fields,
            Some(vec![TIMESTAMP_COL_NAME.to_string(), "service".to_string()])
        );
        let fields = crate::partition::aggregate::cardinality_fields(&ctx);
        assert_eq!(fields, vec!["service".to_string()]);

        let sql = r#"SELECT histogram(_timestamp, '1 hour') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY c DESC LIMIT 5"#;
        let ctx = ctx_for(sql, None).await;
        let fields = crate::partition::aggregate::cardinality_fields(&ctx);
        assert!(fields.is_empty(), "{fields:?}");
    }

    #[tokio::test]
    async fn test_non_utc_histogram_skips_streaming_aggs() {
        for (sql, timezone, splits) in [
            (
                r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts"#,
                Some("Asia/Kolkata"),
                true,
            ),
            (
                r#"SELECT histogram(_timestamp, '1 day', '+05:30') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts"#,
                None,
                true,
            ),
            (
                r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY c DESC LIMIT 3"#,
                Some("Asia/Kolkata"),
                false,
            ),
        ] {
            let ctx = ctx_for(sql, timezone).await;
            assert_eq!(ctx.sql.histogram_offset, Some(19_800_000_000), "{sql}");
            assert!(ctx.agg_cache_fields.is_none(), "{sql}");
            assert_eq!(ctx.time_splittable_output, splits, "{sql}");
            assert_eq!(ctx.use_single_partition, !splits, "{sql}");
        }

        let mixed = r#"SELECT histogram(_timestamp, '1 hour', '+05:30') AS a, histogram(_timestamp, '1 hour', '+00:00') AS b, count(*) AS c FROM "default" GROUP BY a, b ORDER BY a"#;
        let ctx = ctx_for(mixed, None).await;
        assert_eq!(ctx.sql.histogram_offset, None);
        assert!(ctx.agg_cache_fields.is_none());
        assert!(ctx.use_single_partition);
    }
}
