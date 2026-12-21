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

use config::{
    meta::{
        search::Request,
        sql::{OrderBy, TableReferenceExt},
        stream::StreamType,
    },
    utils::sql::{is_explain_query, is_time_splittable},
};
use infra::schema::unwrap_stream_settings;

use crate::{
    partition::{
        aggregate::agg_cache_group_by_fields,
        stream_files::ScannedStream,
        ts_order::{
            get_ts_col_order_by, is_ranked_by_non_timestamp, is_ts_order_field,
            normalize_ts_order_by,
        },
    },
    sql::Sql,
};

/// What the partition planner reads from a search's resolved SQL.
pub struct PartitionSqlContext {
    pub sql: Arc<Sql>,
    pub mode: PartitionMode,
    pub sql_order_by: OrderBy,
}

impl PartitionSqlContext {
    pub(crate) async fn new(trace_id: &str, req: &Request, sql: Arc<Sql>) -> Self {
        let ts_column = get_ts_col_order_by(&sql).map(|(v, _)| v);
        let mode = if reads_only_enrichment_tables(&sql) {
            PartitionMode::Single
        } else {
            match agg_cache_group_by_fields(trace_id, req, &sql).await {
                Some(fields) => PartitionMode::AggCache(fields),
                None if splits_rows_by_time(req, &sql, ts_column.as_deref()) => {
                    PartitionMode::ByTime
                }
                None => PartitionMode::Single,
            }
        };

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

        Self {
            sql,
            mode,
            sql_order_by,
        }
    }

    /// The streams the SQL reads, each under its own type.
    pub fn scanned_streams(&self) -> Vec<ScannedStream> {
        let stream_type = self.sql.stream_type;
        self.sql
            .schemas
            .iter()
            .map(|(stream, schema)| ScannedStream {
                name: stream.stream_name(),
                stream_type: stream.get_stream_type(stream_type),
                settings: unwrap_stream_settings(schema.schema()).unwrap_or_default(),
            })
            .collect()
    }
}

/// How `plan_partitions` cuts a query's time range.
#[derive(Debug, PartialEq)]
pub enum PartitionMode {
    Single,
    /// The aggregation cache merges slice state; these are its cache point's GROUP BY fields.
    /// Partitioning can still decline the cache, e.g. on huge cardinality.
    AggCache(Vec<String>),
    /// Time-ordered rows, whose partitions' results concatenate.
    ByTime,
}

/// Enrichment tables read no time-range cache, so slicing them only repeats the search per slice.
fn reads_only_enrichment_tables(sql: &Sql) -> bool {
    !sql.schemas.is_empty()
        && sql
            .schemas
            .keys()
            .all(|stream| stream.get_stream_type(sql.stream_type) == StreamType::EnrichmentTables)
}

/// Agg cache slices merge state; any other split concatenates final rows, which only
/// time-ordered rows survive.
fn splits_rows_by_time(req: &Request, sql: &Sql, ts_column: Option<&str>) -> bool {
    !sql.is_complex
        && !is_explain_query(&req.query.sql)
        && is_time_splittable(&req.query.sql).unwrap_or(false)
        // A slice cannot be concatenated unless the leading ORDER BY is the time column.
        && ts_column.is_some_and(|ts| {
            !is_ranked_by_non_timestamp(&normalize_ts_order_by(&sql.order_by, ts, &sql.aliases), ts)
        })
}

#[cfg(test)]
mod tests {
    use arrow_schema::{DataType, Field, Schema};
    use config::TIMESTAMP_COL_NAME;
    use proto::cluster_rpc;

    use super::*;

    #[tokio::test]
    async fn only_an_explicit_sql_limit_is_the_sql_limit() {
        let plain = ctx_for(r#"SELECT * FROM "default""#, None).await;
        assert_eq!(plain.sql.limit_clause, None);
        let limited = ctx_for(r#"SELECT * FROM "default" LIMIT 1000"#, None).await;
        assert_eq!(limited.sql.limit_clause, Some(1000));
    }

    // ── streaming aggregation cache admission ─────────────────────────────────

    async fn ctx_for(sql: &str, timezone: Option<&str>) -> PartitionSqlContext {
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
        let req = Request {
            query: config::meta::search::Query {
                sql: sql.to_string(),
                start_time: 1_700_000_000_000_000,
                end_time: 1_700_086_400_000_000,
                timezone: timezone.map(str::to_string),
                ..Default::default()
            },
            ..Default::default()
        };
        let query = cluster_rpc::SearchQuery {
            sql: req.query.sql.clone(),
            start_time: req.query.start_time,
            end_time: req.query.end_time,
            timezone: req.query.timezone.clone(),
            ..Default::default()
        };
        let sql = Sql::new(&query, "ranked_hist_test", StreamType::Logs, None)
            .await
            .unwrap();
        PartitionSqlContext::new("ranked_hist_test", &req, Arc::new(sql)).await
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
            assert!(matches!(ctx.mode, PartitionMode::AggCache(_)), "{sql}");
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
            assert_eq!(ctx.mode, PartitionMode::Single, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_cross_slice_query_uses_single_partition() {
        for sql in [
            r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" WHERE service IN (SELECT service FROM "default" WHERE duration > 10) GROUP BY ts ORDER BY ts"#,
            r#"SELECT histogram(a._timestamp, '1 day') AS ts, count(*) AS c FROM "default" a JOIN "default" b ON a.service = b.service GROUP BY ts ORDER BY ts"#,
            r#"SELECT * FROM "default" ORDER BY _timestamp DESC LIMIT 10 OFFSET 5"#,
        ] {
            let ctx = ctx_for(sql, None).await;
            assert_eq!(ctx.mode, PartitionMode::Single, "{sql}");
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
            let ctx = ctx_for(sql, None).await;
            assert!(matches!(ctx.mode, PartitionMode::AggCache(_)), "{sql}");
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
            assert_eq!(
                matches!(ctx.mode, PartitionMode::AggCache(_)),
                admitted,
                "{sql}"
            );
        }
    }

    #[tokio::test]
    async fn test_time_dependent_query_runs_as_one_partition() {
        for sql in [
            r#"SELECT histogram(_timestamp, '5 minute') AS ts, count(*) AS c FROM "default" WHERE _timestamp > to_unixtime(now()) GROUP BY ts ORDER BY ts"#,
            r#"SELECT _timestamp, service FROM "default" WHERE _timestamp > to_unixtime(current_timestamp) ORDER BY _timestamp DESC"#,
        ] {
            let ctx = ctx_for(sql, None).await;
            assert_eq!(ctx.mode, PartitionMode::Single, "{sql}");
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
            let ctx = ctx_for(sql, None).await;
            assert_eq!(ctx.mode, PartitionMode::ByTime, "{sql}");
        }
    }

    async fn enrichment_ctx(sql: &str, request_type: StreamType) -> PartitionSqlContext {
        const ORG: &str = "enrich_partition_test";
        let schema = Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("indicator", DataType::Utf8, true),
        ]);
        infra::db_init().await.unwrap();
        for (name, stream_type) in [
            ("ioc_list", StreamType::EnrichmentTables),
            ("app", StreamType::Logs),
        ] {
            infra::schema::merge(ORG, name, stream_type, &schema, Some(1_700_000_000_000_000))
                .await
                .unwrap();
        }
        let req = Request {
            query: config::meta::search::Query {
                sql: sql.to_string(),
                start_time: 1_000_000,
                end_time: 1_800_000_000_000_000,
                ..Default::default()
            },
            ..Default::default()
        };
        let query = cluster_rpc::SearchQuery {
            sql: req.query.sql.clone(),
            start_time: req.query.start_time,
            end_time: req.query.end_time,
            ..Default::default()
        };
        let sql = Sql::new(&query, ORG, request_type, None).await.unwrap();
        PartitionSqlContext::new(ORG, &req, Arc::new(sql)).await
    }

    #[tokio::test]
    async fn test_enrichment_table_query_runs_as_one_partition() {
        for (sql, request_type) in [
            (
                r#"SELECT COUNT(*) AS n FROM "ioc_list""#,
                StreamType::EnrichmentTables,
            ),
            (
                r#"SELECT indicator, count(*) AS c FROM "ioc_list" GROUP BY indicator"#,
                StreamType::EnrichmentTables,
            ),
            (
                r#"SELECT * FROM "ioc_list" ORDER BY _timestamp DESC"#,
                StreamType::EnrichmentTables,
            ),
            (
                r#"SELECT COUNT(*) AS n FROM "enrichment_tables"."ioc_list""#,
                StreamType::Logs,
            ),
        ] {
            let ctx = enrichment_ctx(sql, request_type).await;
            assert!(reads_only_enrichment_tables(&ctx.sql), "{sql}");
            assert_eq!(ctx.mode, PartitionMode::Single, "{sql}");
        }
    }

    #[tokio::test]
    async fn test_query_reading_a_log_stream_keeps_its_partitions() {
        for (sql, request_type) in [
            (
                r#"SELECT * FROM "logs"."app" ORDER BY _timestamp DESC"#,
                StreamType::EnrichmentTables,
            ),
            (
                r#"SELECT a._timestamp, a.indicator FROM "app" a JOIN "enrichment_tables"."ioc_list" b ON a.indicator = b.indicator ORDER BY a._timestamp DESC"#,
                StreamType::Logs,
            ),
        ] {
            let ctx = enrichment_ctx(sql, request_type).await;
            assert!(!reads_only_enrichment_tables(&ctx.sql), "{sql}");
        }
        let ctx = enrichment_ctx(
            r#"SELECT * FROM "logs"."app" ORDER BY _timestamp DESC"#,
            StreamType::EnrichmentTables,
        )
        .await;
        assert_eq!(ctx.mode, PartitionMode::ByTime);
    }

    #[tokio::test]
    async fn test_histogram_cardinality_skips_time_column() {
        let sql = r#"SELECT histogram(_timestamp, '1 hour') AS ts, service, count(*) AS c FROM "default" GROUP BY ts, service ORDER BY c DESC LIMIT 5"#;
        let ctx = ctx_for(sql, None).await;
        let agg_fields = vec![TIMESTAMP_COL_NAME.to_string(), "service".to_string()];
        assert_eq!(ctx.mode, PartitionMode::AggCache(agg_fields.clone()));
        let fields = crate::partition::aggregate::cardinality_fields(&agg_fields, Some(3600));
        assert_eq!(fields, vec!["service".to_string()]);
        let fields = crate::partition::aggregate::cardinality_fields(&agg_fields, None);
        assert_eq!(fields, agg_fields);
    }

    #[tokio::test]
    async fn test_only_pinned_histogram_zones_use_streaming_aggs() {
        let hist = r#"SELECT histogram(_timestamp, '1 day') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts"#;
        for (sql, timezone, offset, admitted) in [
            (hist, Some("+05:30"), Some(19_800_000_000), true),
            (
                r#"SELECT histogram(_timestamp, '1 day', '-05:00') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts"#,
                None,
                Some(-18_000_000_000),
                true,
            ),
            (hist, Some("Asia/Kolkata"), Some(19_800_000_000), false),
            (
                r#"SELECT histogram(_timestamp, '1 day', 'America/New_York') AS ts, count(*) AS c FROM "default" GROUP BY ts ORDER BY ts"#,
                None,
                Some(-18_000_000_000),
                false,
            ),
            (
                r#"SELECT service, count(*) AS c FROM "default" GROUP BY service"#,
                Some("America/New_York"),
                Some(0),
                true,
            ),
            (
                r#"SELECT histogram(_timestamp, '1 hour', '+05:30') AS a, histogram(_timestamp, '1 hour', '+00:00') AS b, count(*) AS c FROM "default" GROUP BY a, b ORDER BY a"#,
                None,
                None,
                false,
            ),
        ] {
            let ctx = ctx_for(sql, timezone).await;
            assert_eq!(ctx.sql.histogram_offset, offset, "{sql}");
            assert_eq!(
                matches!(ctx.mode, PartitionMode::AggCache(_)),
                admitted,
                "{sql}"
            );
            assert_eq!(ctx.mode == PartitionMode::Single, !admitted, "{sql}");
        }
    }
}
