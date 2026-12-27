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

pub mod histogram;
use std::sync::{Arc, LazyLock as Lazy};

use arrow_schema::{DataType, Field};
use config::{
    ALL_VALUES_COL_NAME, TIMESTAMP_COL_NAME, get_config,
    meta::{
        search::{Query, RawStreams, SearchEventType},
        self_reporting::protected_streams::{ProtectedReader, current_reader, refused_stream},
        sql::{OrderBy, TableReferenceExt, resolve_stream_names_with_type},
        stream::StreamType,
    },
    utils::sql::is_complex_query_stmt,
};
use datafusion::{arrow::datatypes::Schema, common::TableReference};
use hashbrown::{HashMap, HashSet};
use infra::{
    bad_sql_err, bad_sql_error,
    errors::{Error, ErrorCodes},
    no_stream_err,
    schema::SchemaCache,
};
use proto::cluster_rpc::SearchQuery;
use regex::Regex;
use sqlparser::{
    ast::{Statement, VisitMut},
    dialect::PostgreSqlDialect,
    parser::Parser,
};

use crate::{
    datafusion::physical_optimizer::sdr_redact,
    sql::{
        rewriter::track_total_hits::TrackTotalHitsVisitor,
        schema::{
            generate_schema_fields, generate_select_star_schema, has_original_column,
            without_all_values,
        },
        visitor::{
            column::ColumnVisitor,
            histogram_interval::{
                HistogramIntervalVisitor, validate_and_adjust_histogram_interval,
            },
            match_all::MatchVisitor,
            partition_column::PartitionColumnVisitor,
        },
    },
};

pub mod rewriter;
pub mod schema;
pub mod visitor;

pub static RE_ONLY_SELECT: Lazy<Regex> = Lazy::new(|| Regex::new(r"(?i)select[ ]+\*").unwrap());

#[derive(Clone, Debug)]
pub struct Sql {
    pub sql: String,
    pub is_complex: bool,

    pub org_id: String,
    pub stream_type: StreamType,
    pub stream_names: Vec<TableReference>,
    pub schemas: HashMap<TableReference, Arc<SchemaCache>>,
    /// Protected streams this query reads unredacted, so their index fields stay usable.
    pub raw_streams: RawStreams,

    /// table name -> the field names the query reads.
    pub columns: HashMap<TableReference, HashSet<String>>,
    /// (field name, alias) pairs.
    pub aliases: Vec<(String, String)>,
    /// table name -> (field name, value) pairs the top-level WHERE pins with `=` or `IN`.
    pub equal_items: HashMap<TableReference, Vec<(String, String)>>,

    pub time_range: (i64, i64),
    pub histogram_interval: Option<i64>,
    /// Shifted-time offset of every `histogram()` in microseconds; `None` when they disagree.
    pub histogram_offset: Option<i64>,
    pub timezone: Option<String>,

    /// One entry per ORDER BY key, named by the column, alias or ordinal target it sorts on,
    /// else by its expression text. Empty only when the query has no ORDER BY.
    pub order_by: Vec<(String, OrderBy)>,
    /// A plain scan that only orders by `_timestamp`.
    pub sorted_by_time: bool,
    /// Replaces the request's `from` and `size` when the SQL has its own LIMIT or OFFSET; 0 is the
    /// default limit, as for an OFFSET alone.
    pub limit_clause: Option<i64>,
}

impl Sql {
    /// This query over `window`; nothing is parsed again.
    pub fn for_partition(&self, window: (i64, i64)) -> Self {
        Self {
            time_range: window,
            ..self.clone()
        }
    }

    /// The search-time redaction this query reads under, which every cache key it uses carries.
    pub fn redaction_digest(&self) -> Option<String> {
        sdr_redact::redaction_digest(
            &self.org_id,
            self.stream_type,
            &self.stream_names,
            Some(&self.raw_streams),
        )
    }

    /// The request-level rewrite, run before the cache key and partitions are made: histogram
    /// zones are pinned at the request end, and a total-hits search becomes its count query.
    pub fn prepare_query(query: &mut Query) -> Result<(), Error> {
        histogram::pin_histogram_timezone(&mut query.sql, &mut query.timezone, query.end_time)?;
        if query.track_total_hits {
            let mut statement = parse_statement(&query.sql)?;
            let _ = statement.visit(&mut TrackTotalHitsVisitor::new());
            query.sql = statement.to_string();
            // The count is one row, so an offset would skip it.
            query.from = 0;
        }
        Ok(())
    }

    pub async fn new(
        query: &SearchQuery,
        org_id: &str,
        stream_type: StreamType,
        search_event_type: Option<SearchEventType>,
    ) -> Result<Sql, Error> {
        let cfg = get_config();
        let sql = query.sql.clone();
        // 1. get table name
        let stream_names =
            resolve_stream_names_with_type(&sql).map_err(|e| bad_sql_error!("{e}"))?;
        // Every data query resolves its streams here, so only a stream's own reader passes.
        let names = stream_names
            .iter()
            .map(|s| s.stream_name())
            .collect::<Vec<_>>();
        if let Some(refusal) = check_streams(names.iter().map(String::as_str), current_reader()) {
            return Err(refusal.into());
        }
        let mut total_schemas = HashMap::with_capacity(stream_names.len());
        for stream in stream_names.iter() {
            let stream_name = stream.stream_name();
            let stream_type = stream.get_stream_type(stream_type);
            let schema = infra::schema::get(org_id, &stream_name, stream_type)
                .await
                .unwrap_or_else(|_| Schema::empty());
            if schema.fields().is_empty() {
                return no_stream_err!("{stream_name}");
            }
            let schema = without_all_values(schema);
            total_schemas.insert(stream.clone(), Arc::new(SchemaCache::new(schema)));
        }

        let mut statement = parse_statement(&sql)?;

        // Search is read-only: reject non-SELECT (e.g. COPY ... TO) that could write files.
        if !is_read_only_sql_statement(&statement) {
            return bad_sql_err!("only SELECT queries are supported");
        }

        let reference_time = if query.end_time > 0 {
            query.end_time
        } else {
            query.start_time
        };
        let histogram_offset =
            histogram::histogram_offset(&statement, query.timezone.as_deref(), reference_time)?;

        rewriter::rewrite_query(&mut statement);

        // 5. get column name, alias, group by, order by
        let mut column_visitor = ColumnVisitor::new(&total_schemas);
        let _ = statement.visit(&mut column_visitor);
        if column_visitor.references_all_values {
            return bad_sql_err!("{ALL_VALUES_COL_NAME} can only be searched with match_all()");
        }

        let columns = column_visitor.columns.clone();
        let aliases = column_visitor
            .columns_alias
            .iter()
            .cloned()
            .collect::<Vec<_>>();
        let group_by = column_visitor.group_by;
        let mut order_by = column_visitor.order_by;

        // check if need sort by time
        if order_by.is_empty()
            && stream_names.len() == 1
            && group_by.is_empty()
            && !column_visitor.has_agg_function
            && !column_visitor.is_distinct
        {
            order_by.push((TIMESTAMP_COL_NAME.to_string(), OrderBy::Desc));
        }
        let is_complex = is_complex_query_stmt(&statement);
        let need_sort_by_time = can_use_time_order(is_complex, &order_by)
            && !total_schemas.iter().any(|(stream, _)| {
                matches!(stream.get_stream_type(stream_type), StreamType::Metrics)
            });

        let limit_clause = column_visitor.limit.map_err(|e| bad_sql_error!("{e}"))?;

        // 6. get match_all() value
        let mut match_visitor = MatchVisitor::new(&total_schemas);
        let _ = statement.visit(&mut match_visitor);

        // 7. check if have full text search filed in stream
        if match_visitor.has_match_all && !match_visitor.is_support_match_all {
            return bad_sql_err!(
                "match_all() should directly apply to stream, FROM clause should not be join/subuqery/cte"
            );
        } else if match_visitor.match_all_wrong_streams {
            return bad_sql_err!(
                "match_all() should only apply to the stream that have full text search fields"
            );
        }

        // 8. generate used schema
        let mut used_schemas = HashMap::with_capacity(total_schemas.len());
        if column_visitor.is_wildcard {
            let has_original_column = has_original_column(&columns);
            used_schemas = generate_select_star_schema(
                total_schemas,
                &columns,
                has_original_column,
                query.quick_mode || cfg.limit.quick_mode_force_enabled,
                stream_type,
                &search_event_type,
                match_visitor.has_match_all,
            );
        } else {
            for (stream, schema) in total_schemas.iter() {
                let columns = columns.get(stream).cloned().unwrap_or(Default::default());
                let fields = generate_schema_fields(columns, schema, match_visitor.has_match_all);
                let schema = Schema::new(fields).with_metadata(schema.schema().metadata().clone());
                used_schemas.insert(stream.clone(), Arc::new(SchemaCache::new(schema)));
            }
        }

        // 9. get partition column value
        let mut partition_column_visitor = PartitionColumnVisitor::new(&used_schemas);
        let _ = statement.visit(&mut partition_column_visitor);

        // 10. pick up histogram interval
        let mut histogram_interval_visitor =
            HistogramIntervalVisitor::new((query.start_time, query.end_time));
        let _ = statement.visit(&mut histogram_interval_visitor);
        if let Some(error) = histogram_interval_visitor.error {
            return bad_sql_err!("{error}");
        }
        let histogram_interval = histogram_interval_visitor
            .is_histogram
            .then(|| {
                if query.histogram_interval > 0 {
                    Some(validate_and_adjust_histogram_interval(
                        query.histogram_interval,
                        (query.start_time, query.end_time),
                    ))
                } else {
                    histogram_interval_visitor.interval
                }
            })
            .flatten();

        if !is_complex {
            rewriter::add_execution_columns(&mut statement, &used_schemas, &search_event_type);
        }

        // 13. replace the Utf8 to Utf8View type
        let final_schemas = finalize_schemas(&used_schemas);

        Ok(Sql {
            sql: statement.to_string(),
            is_complex,
            org_id: org_id.to_string(),
            stream_type,
            stream_names,
            schemas: final_schemas,
            raw_streams: RawStreams::default(),
            columns,
            aliases,
            equal_items: partition_column_visitor.equal_items,
            time_range: (query.start_time, query.end_time),
            histogram_interval,
            histogram_offset,
            timezone: query.timezone.clone(),
            order_by,
            sorted_by_time: need_sort_by_time,
            limit_clause,
        })
    }

    pub fn get_first_stream_key(&self) -> String {
        self.stream_names
            .first()
            .map(|s| {
                format!(
                    "{}/{}",
                    s.get_stream_type(self.stream_type),
                    s.stream_name()
                )
            })
            // For multi-stream / cross-index queries there is no single stream
            // name.  Fall back to the stream-type prefix so select_nodes always
            // receives a non-empty, deterministic key (rather than "" which
            // would silently select all nodes and defeat org/stream affinity).
            .unwrap_or_else(|| format!("{}/", self.stream_type))
    }
}

impl std::fmt::Display for Sql {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "sql: {}, time_range: {:?}, stream: {}/{}/{:?}, equal_items: {:?}, aliases: {:?}, limit: {:?}, order_by: {:?}, histogram_interval: {:?}, sorted_by_time: {}, is_complex: {}",
            self.sql,
            self.time_range,
            self.org_id,
            self.stream_type,
            self.stream_names,
            self.equal_items,
            self.aliases,
            self.limit_clause,
            self.order_by,
            self.histogram_interval,
            self.sorted_by_time,
            self.is_complex,
        )
    }
}

/// A search runs exactly one statement; several are refused instead of all but one dropped.
pub fn parse_statement(sql: &str) -> Result<Statement, Error> {
    let mut statements =
        Parser::parse_sql(&PostgreSqlDialect {}, sql).map_err(|e| bad_sql_error!("{e}"))?;

    let reason = match statements.len() {
        1 => return Ok(statements.remove(0)),
        0 => "empty sql",
        _ => "only one SQL statement is supported",
    };
    bad_sql_err!("{reason}")
}

/// The refusal for the first of `names` that `reader` may not search, worded by its owner.
pub fn check_streams<'a>(
    names: impl IntoIterator<Item = &'a str>,
    reader: Option<ProtectedReader>,
) -> Option<ErrorCodes> {
    refused_stream(names, reader).map(|(name, owner)| match owner {
        // To anyone but the Chat API, chat history does not exist.
        ProtectedReader::ChatHistory => ErrorCodes::SearchStreamNotFound(name.to_string()),
        // Listed in Streams for its retention, so "not found" would contradict the picker (P3b-D3).
        ProtectedReader::AlertCalibration | ProtectedReader::AutoResolve => {
            ErrorCodes::SearchStreamProtected(name.to_string())
        }
    })
}

// A follower interleaves its partitions, so only a plain scan can rely on the files' time order.
fn can_use_time_order(is_complex: bool, order_by: &[(String, OrderBy)]) -> bool {
    !is_complex
        && order_by.len() == 1
        && order_by[0].0 == TIMESTAMP_COL_NAME
        && order_by[0].1 == OrderBy::Desc
}

fn is_read_only_sql_statement(statement: &Statement) -> bool {
    match statement {
        Statement::Query(_) => true,
        Statement::Explain { statement, .. } => is_read_only_sql_statement(statement),
        _ => false,
    }
}

fn finalize_schemas(
    used_schemas: &HashMap<TableReference, Arc<SchemaCache>>,
) -> HashMap<TableReference, Arc<SchemaCache>> {
    let cfg = get_config();
    if cfg.common.utf8_view_enabled {
        let mut final_schemas = HashMap::with_capacity(used_schemas.len());
        for (stream, schema) in used_schemas.iter() {
            let mut fields = schema
                .schema()
                .fields()
                .iter()
                .map(|f| {
                    if f.data_type() == &DataType::Utf8 || f.data_type() == &DataType::LargeUtf8 {
                        Arc::new(Field::new(f.name(), DataType::Utf8View, f.is_nullable()))
                    } else {
                        f.clone()
                    }
                })
                .collect::<Vec<_>>();
            fields.sort_by(|a, b| a.name().cmp(b.name()));
            let new_schema = Schema::new(fields).with_metadata(schema.schema().metadata().clone());
            final_schemas.insert(stream.clone(), Arc::new(SchemaCache::new(new_schema)));
        }
        final_schemas
    } else {
        let mut final_schemas = HashMap::with_capacity(used_schemas.len());
        // sort the schema fields by name
        for (stream, schema) in used_schemas.iter() {
            let mut fields = schema.schema().fields().to_vec();
            fields.sort_by(|a, b| a.name().cmp(b.name()));
            let new_schema = Schema::new(fields).with_metadata(schema.schema().metadata().clone());
            final_schemas.insert(stream.clone(), Arc::new(SchemaCache::new(new_schema)));
        }
        final_schemas
    }
}

#[cfg(test)]
mod tests {
    use config::meta::self_reporting::{
        ai_chat::as_chat_history_reader, protected_streams::as_reader,
    };

    use super::*;

    fn parse_one(sql: &str) -> Statement {
        Parser::parse_sql(&PostgreSqlDialect {}, sql)
            .unwrap()
            .pop()
            .unwrap()
    }

    #[test]
    fn test_can_use_time_order_only_for_plain_scans() {
        let time_desc = [(TIMESTAMP_COL_NAME.to_string(), OrderBy::Desc)];
        let is_complex = |sql| is_complex_query_stmt(&parse_one(sql));
        assert!(can_use_time_order(
            is_complex("SELECT * FROM t ORDER BY _timestamp DESC LIMIT 10"),
            &time_desc
        ));
        for sql in [
            "SELECT a FROM t UNION ALL SELECT a FROM t ORDER BY _timestamp DESC LIMIT 10",
            "SELECT t.a FROM t JOIN u ON t.a = u.a ORDER BY _timestamp DESC LIMIT 10",
            "SELECT a FROM t WHERE a IN (SELECT a FROM u) ORDER BY _timestamp DESC LIMIT 10",
            "SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u) ORDER BY _timestamp DESC LIMIT 10",
        ] {
            assert!(!can_use_time_order(is_complex(sql), &time_desc), "{sql}");
        }
    }

    #[test]
    fn test_can_use_time_order_needs_exactly_time_descending() {
        for order_by in [
            vec![],
            vec![(TIMESTAMP_COL_NAME.to_string(), OrderBy::Asc)],
            vec![("a".to_string(), OrderBy::Desc)],
            vec![
                (TIMESTAMP_COL_NAME.to_string(), OrderBy::Desc),
                ("a".to_string(), OrderBy::Asc),
            ],
        ] {
            assert!(!can_use_time_order(false, &order_by), "{order_by:?}");
        }
    }

    #[test]
    fn test_read_only_sql_statement_allows_select_and_explain() {
        assert!(is_read_only_sql_statement(&parse_one("SELECT * FROM logs")));
        assert!(is_read_only_sql_statement(&parse_one(
            "EXPLAIN SELECT * FROM logs"
        )));
        assert!(is_read_only_sql_statement(&parse_one(
            "WITH t AS (SELECT 1) SELECT * FROM t"
        )));
    }

    #[test]
    fn test_read_only_sql_statement_rejects_writes() {
        for sql in [
            "COPY (SELECT * FROM logs) TO 'file:///tmp/x.parquet'",
            "COPY logs TO 'file:///tmp/x.parquet'",
            "INSERT INTO logs VALUES (1)",
            "CREATE TABLE t (a INT)",
            "EXPLAIN COPY (SELECT 1) TO 'file:///tmp/x.parquet'",
        ] {
            assert!(
                !is_read_only_sql_statement(&parse_one(sql)),
                "should reject: {sql}"
            );
        }
    }

    #[test]
    fn prepare_query_pins_named_histogram_zones_at_the_request_end() {
        let mut query = Query {
            sql: "SELECT histogram(_timestamp, '1 hour', 'Asia/Kolkata') AS ts FROM t GROUP BY ts"
                .to_string(),
            timezone: Some("Asia/Kolkata".to_string()),
            end_time: 1_735_689_600_000_000,
            ..Default::default()
        };
        Sql::prepare_query(&mut query).unwrap();
        assert!(query.sql.contains("'+05:30'"), "{}", query.sql);
        assert_eq!(query.timezone.as_deref(), Some("+05:30"));
    }

    #[test]
    fn parse_statement_takes_exactly_one_statement() {
        assert!(parse_statement("SELECT a FROM t").is_ok());
        assert!(parse_statement("").is_err());
        assert!(parse_statement("SELECT a FROM t; SELECT b FROM u").is_err());
    }

    #[test]
    fn prepare_query_turns_a_total_hits_search_into_its_count_once() {
        let mut query = Query {
            sql: "SELECT a FROM t WHERE b = 1 ORDER BY _timestamp DESC".to_string(),
            from: 50,
            track_total_hits: true,
            ..Default::default()
        };
        Sql::prepare_query(&mut query).unwrap();
        let count = "SELECT count(*) AS zo_sql_num FROM t WHERE b = 1";
        assert_eq!(query.sql, count);
        assert_eq!(query.from, 0);

        Sql::prepare_query(&mut query).unwrap();
        assert_eq!(query.sql, count);
    }

    #[test]
    fn test_re_only_select_matches_star() {
        assert!(RE_ONLY_SELECT.is_match("select * from logs"));
        assert!(RE_ONLY_SELECT.is_match("SELECT * FROM logs"));
    }

    #[test]
    fn test_re_only_select_no_match_named_columns() {
        assert!(!RE_ONLY_SELECT.is_match("select a, b from logs"));
    }

    const DIGEST_SQL: &str = r#"SELECT * FROM "_o2_alert_calibration_digests""#;
    const CHAT_SQL: &str = r#"SELECT * FROM "_o2_ai_chat_events""#;

    async fn resolve_sql(sql: &str) -> Result<Sql, Error> {
        let query = SearchQuery {
            sql: sql.to_string(),
            ..Default::default()
        };
        Sql::new(&query, "ops", StreamType::Logs, None).await
    }

    fn refused_as(result: Result<Sql, Error>) -> ErrorCodes {
        match result {
            Err(Error::ErrorCode(code)) => code,
            Err(other) => panic!("expected an error code, got {other:?}"),
            Ok(sql) => panic!("expected a refusal, got {sql}"),
        }
    }

    fn is_digest_refusal(code: &ErrorCodes) -> bool {
        matches!(code, ErrorCodes::SearchStreamProtected(s) if s == "_o2_alert_calibration_digests")
    }

    #[tokio::test]
    async fn the_digest_stream_is_refused_to_every_unmarked_query() {
        let code = refused_as(resolve_sql(DIGEST_SQL).await);
        assert!(is_digest_refusal(&code), "{code:?}");
    }

    #[tokio::test]
    async fn a_digest_read_inside_a_subquery_join_cte_or_typed_name_is_refused() {
        for sql in [
            r#"SELECT * FROM "default" WHERE x IN (SELECT alert_id FROM "_o2_alert_calibration_digests")"#,
            r#"SELECT * FROM "default" JOIN "_o2_alert_calibration_digests" ON "default".a = "_o2_alert_calibration_digests".a"#,
            r#"WITH d AS (SELECT * FROM "_o2_alert_calibration_digests") SELECT * FROM d"#,
            r#"SELECT * FROM "logs"."_o2_alert_calibration_digests""#,
            r#"SELECT * FROM "0ops" WHERE x IN (SELECT alert_id FROM "_o2_alert_calibration_digests")"#,
            r#"SELECT * FROM "0ops" JOIN "_o2_alert_calibration_digests" ON "0ops".a = "_o2_alert_calibration_digests".a"#,
        ] {
            let code = refused_as(resolve_sql(sql).await);
            assert!(is_digest_refusal(&code), "{sql}: {code:?}");
        }
    }

    #[tokio::test]
    async fn the_calibration_reader_passes_the_guard_in_scope() {
        let scoped = as_reader(ProtectedReader::AlertCalibration, resolve_sql(DIGEST_SQL)).await;
        let code = refused_as(scoped);
        assert!(
            matches!(code, ErrorCodes::SearchStreamNotFound(_)),
            "{code:?}"
        );
    }

    #[tokio::test]
    async fn the_chat_stream_is_still_not_found_to_everyone_else() {
        let unmarked = refused_as(resolve_sql(CHAT_SQL).await);
        let calibration =
            refused_as(as_reader(ProtectedReader::AlertCalibration, resolve_sql(CHAT_SQL)).await);
        for code in [unmarked, calibration] {
            assert!(
                matches!(code, ErrorCodes::SearchStreamNotFound(ref s) if s == "_o2_ai_chat_events"),
                "{code:?}"
            );
        }
    }

    #[tokio::test]
    async fn an_unmarked_query_passes_the_guard_on_the_advisor_streams() {
        use config::meta::telemetry_advisor::STREAMS;
        assert!(check_streams(STREAMS, None).is_none());
        for stream in STREAMS {
            let code = refused_as(resolve_sql(&format!(r#"SELECT * FROM "{stream}""#)).await);
            assert!(
                matches!(code, ErrorCodes::SearchStreamNotFound(ref s) if s == stream),
                "{code:?}"
            );
        }
    }

    #[tokio::test]
    async fn the_chat_reader_cannot_open_the_digest() {
        let code = refused_as(as_chat_history_reader(resolve_sql(DIGEST_SQL)).await);
        assert!(is_digest_refusal(&code), "{code:?}");
    }

    #[tokio::test]
    async fn resolved_where_runs_custom_values_and_the_all_placeholder() {
        let schema = Schema::new(vec![
            Field::new(TIMESTAMP_COL_NAME, DataType::Int64, false),
            Field::new("service", DataType::Utf8, true),
            Field::new("level", DataType::Utf8, true),
        ]);
        infra::db_init().await.unwrap();
        infra::schema::merge("rewrite_test", "logs", StreamType::Logs, &schema, Some(1))
            .await
            .unwrap();
        let query = SearchQuery {
            sql: "SELECT count(*) FROM logs \
                  WHERE service = 'api::_o2_custom' AND level IN ('_o2_all_')"
                .to_string(),
            ..Default::default()
        };
        let sql = Sql::new(&query, "rewrite_test", StreamType::Logs, None)
            .await
            .unwrap();
        assert_eq!(
            config::meta::sql::extract_where(&sql.sql).where_clause,
            "str_match(service, 'api') AND true"
        );
    }

    #[cfg(feature = "enterprise")]
    mod sigma_count {
        use datafusion::{datasource::MemTable, prelude::SessionContext};
        use o2_enterprise::enterprise::security::sigma::{self, catalog};

        use super::*;

        /// The web's rule-count batch budget (`useSigmaRules.ts`).
        const BATCH_BYTES: usize = 65_536;
        const BATCH_RULES: usize = 100;

        fn count_sql(wheres: &[&String]) -> String {
            let projections: Vec<String> = wheres
                .iter()
                .enumerate()
                .map(|(i, w)| format!("SUM(CASE WHEN {w} THEN 1 ELSE 0 END) AS r{i}"))
                .collect();
            format!("SELECT {} FROM \"sysmon\"", projections.join(", "))
        }

        async fn plan(ctx: &SessionContext, sql: &str) -> datafusion::error::Result<Vec<u8>> {
            let mut statement = parse_statement(sql).unwrap();
            rewriter::rewrite_query(&mut statement);
            let plan = ctx
                .sql(&statement.to_string())
                .await?
                .create_physical_plan()
                .await?;
            Ok(datafusion_proto::bytes::physical_plan_to_bytes(plan)?.to_vec())
        }

        #[tokio::test]
        async fn test_the_largest_sigma_count_batches_plan_on_the_default_stack() {
            let source = catalog::source_logsource("windows_sysmon").unwrap();
            let mut fields: Vec<String> = catalog::documented_fields(source).into_keys().collect();
            fields.push(TIMESTAMP_COL_NAME.to_string());
            fields.sort();
            let rules = sigma::applicable_rules(source, "", &fields, None);
            let wheres: Vec<&String> = rules
                .iter()
                .filter(|r| r.runnable)
                .map(|r| &r.compiled.where_clause)
                .collect();
            assert!(wheres.len() > BATCH_RULES, "{}", wheres.len());
            let mut batches: Vec<(usize, usize)> = Vec::new();
            let (mut start, mut bytes) = (0, 0);
            for (i, w) in wheres.iter().enumerate() {
                if i > start && (bytes + w.len() > BATCH_BYTES || i - start >= BATCH_RULES) {
                    batches.push((start, i));
                    (start, bytes) = (i, 0);
                }
                bytes += w.len();
            }
            batches.push((start, wheres.len()));
            let size = |b: &&(usize, usize)| count_sql(&wheres[b.0..b.1]).len();
            let widest = batches
                .iter()
                .filter(|b| b.1 - b.0 > 1)
                .max_by_key(size)
                .unwrap();
            let oversized = batches.iter().max_by_key(size).unwrap();
            let schema = Schema::new(
                fields
                    .iter()
                    .map(|f| match f.as_str() {
                        TIMESTAMP_COL_NAME => Field::new(f, DataType::Int64, false),
                        _ => Field::new(f, DataType::Utf8, true),
                    })
                    .collect::<Vec<_>>(),
            );
            let ctx = SessionContext::new();
            crate::datafusion::exec::register_builtin_udfs(&ctx);
            let table = MemTable::try_new(Arc::new(schema), vec![vec![]]).unwrap();
            ctx.register_table("sysmon", Arc::new(table)).unwrap();
            for (a, b) in [widest, oversized] {
                let sql = count_sql(&wheres[*a..*b]);
                let encoded = plan(&ctx, &sql).await.unwrap();
                assert!(!encoded.is_empty(), "{} rules, {} bytes", b - a, sql.len());
            }
        }
    }
}
