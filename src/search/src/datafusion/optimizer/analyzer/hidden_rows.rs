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

//! Drops the rows a reader may not see from every scan of a stream, whatever the query shape.

use std::sync::Arc;

use config::meta::{sql::TableReferenceExt, stream::StreamType};
use datafusion::{
    common::{
        DFSchema, Result,
        tree_node::{Transformed, TransformedResult},
    },
    config::ConfigOptions,
    error::DataFusionError,
    logical_expr::{Expr, Filter, LogicalPlan, TableScan},
    optimizer::{AnalyzerRule, analyzer::type_coercion::TypeCoercion},
    prelude::SessionContext,
};
use infra::errors::ErrorCodes;

/// The rows of one stream a reader may not see: those `predicate`, SQL over its columns, matches.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct HiddenRows {
    pub stream: String,
    pub stream_type: StreamType,
    pub predicate: String,
}

impl HiddenRows {
    /// Part of a cache key, so a filtered result is never served to an unfiltered reader.
    pub fn digest(&self) -> String {
        format!("{}/{}:{}", self.stream_type, self.stream, self.predicate)
    }
}

/// Puts `NOT predicate` right above every scan of a hidden stream, in subqueries too, so no
/// operator of any query shape reads a hidden row.
#[derive(Debug)]
pub struct HideRowsRule {
    hidden: Vec<HiddenRows>,
    default_type: StreamType,
}

impl HideRowsRule {
    pub fn new(hidden: Vec<HiddenRows>, default_type: StreamType) -> Self {
        Self {
            hidden,
            default_type,
        }
    }

    fn hidden_for(&self, scan: &TableScan) -> Option<&HiddenRows> {
        let name = scan.table_name.stream_name();
        let stream_type = scan.table_name.get_stream_type(self.default_type);
        self.hidden
            .iter()
            .find(|h| h.stream == name && h.stream_type == stream_type)
    }
}

impl AnalyzerRule for HideRowsRule {
    fn analyze(&self, plan: LogicalPlan, config: &ConfigOptions) -> Result<LogicalPlan> {
        if self.hidden.is_empty() {
            return Ok(plan);
        }
        plan.transform_up_with_subqueries(|node| {
            let hidden = match &node {
                LogicalPlan::TableScan(scan) => self.hidden_for(scan).cloned(),
                _ => None,
            };
            match hidden {
                Some(hidden) => hide(node, &hidden, config).map(Transformed::yes),
                None => Ok(Transformed::no(node)),
            }
        })
        .data()
    }

    fn name(&self) -> &str {
        "hide_rows"
    }
}

fn hide(scan: LogicalPlan, hidden: &HiddenRows, config: &ConfigOptions) -> Result<LogicalPlan> {
    let LogicalPlan::TableScan(table) = &scan else {
        return Ok(scan);
    };
    let schema =
        DFSchema::try_from_qualified_schema(table.table_name.clone(), &table.source.schema())?;
    let matched = SessionContext::new()
        .parse_sql_expr(&hidden.predicate, &schema)
        .map_err(|e| {
            log::error!(
                "[hide_rows] predicate on {} does not plan: {e}",
                hidden.stream
            );
            refused(hidden)
        })?;
    // A narrowed scan cannot be filtered on a column it drops, so it is refused, never read.
    if matched
        .column_refs()
        .iter()
        .any(|col| !scan.schema().has_column(col))
    {
        return Err(refused(hidden));
    }
    let filter = Filter::try_new(Expr::Not(Box::new(matched)), Arc::new(scan))?;
    TypeCoercion::new().analyze(LogicalPlan::Filter(filter), config)
}

fn refused(hidden: &HiddenRows) -> DataFusionError {
    ErrorCodes::SearchSecurityReadRequired(hidden.stream.clone()).into()
}

#[cfg(test)]
mod tests {
    use arrow::array::Array;
    use arrow_schema::{DataType, Field, Schema};
    use datafusion::{
        common::tree_node::TreeNodeRecursion,
        datasource::{MemTable, provider_as_source},
        execution::SessionStateBuilder,
        logical_expr::LogicalPlanBuilder,
    };

    use super::*;

    const SIEM_ROWS: &str = "(COALESCE(siem, false) OR severity IS NOT NULL)";

    fn triggers() -> Vec<HiddenRows> {
        vec![HiddenRows {
            stream: "triggers".to_string(),
            stream_type: StreamType::Logs,
            predicate: SIEM_ROWS.to_string(),
        }]
    }

    fn table(fields: Vec<Field>) -> Arc<MemTable> {
        Arc::new(MemTable::try_new(Arc::new(Schema::new(fields)), vec![vec![]]).unwrap())
    }

    fn session(hidden: Vec<HiddenRows>) -> SessionContext {
        let state = SessionStateBuilder::new()
            .with_default_features()
            .with_analyzer_rule(Arc::new(HideRowsRule::new(hidden, StreamType::Logs)))
            .build();
        let ctx = SessionContext::new_with_state(state);
        let triggers = table(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("key", DataType::Utf8, true),
            Field::new("siem", DataType::Boolean, true),
            Field::new("severity", DataType::Utf8, true),
        ]);
        let other = table(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("key", DataType::Utf8, true),
            Field::new("severity", DataType::Utf8, true),
        ]);
        ctx.register_table("triggers", triggers.clone()).unwrap();
        ctx.register_table("other", other).unwrap();
        ctx.catalog("datafusion")
            .unwrap()
            .register_schema(
                "logs",
                Arc::new(datafusion::catalog::MemorySchemaProvider::new()),
            )
            .unwrap();
        ctx.catalog("datafusion")
            .unwrap()
            .register_schema(
                "metrics",
                Arc::new(datafusion::catalog::MemorySchemaProvider::new()),
            )
            .unwrap();
        ctx.register_table("logs.triggers", triggers.clone())
            .unwrap();
        ctx.register_table("metrics.triggers", triggers).unwrap();
        ctx
    }

    /// Per scanned table: how many scans the plan has, and how many sit under a `NOT siem` filter.
    fn scans(plan: &LogicalPlan) -> Vec<(String, usize, usize)> {
        let mut counts: Vec<(String, usize, usize)> = Vec::new();
        let mut bump = |name: String, filtered: bool| {
            let at = match counts.iter().position(|(n, ..)| *n == name) {
                Some(at) => at,
                None => {
                    counts.push((name, 0, 0));
                    counts.len() - 1
                }
            };
            if filtered {
                counts[at].2 += 1;
            } else {
                counts[at].1 += 1;
            }
        };
        plan.apply_with_subqueries(|node| {
            match node {
                LogicalPlan::TableScan(scan) => bump(scan.table_name.to_string(), false),
                LogicalPlan::Filter(filter) => {
                    let text = filter.predicate.to_string();
                    if let LogicalPlan::TableScan(scan) = filter.input.as_ref()
                        && text.starts_with("NOT")
                        && text.contains("siem")
                    {
                        bump(scan.table_name.to_string(), true);
                    }
                }
                _ => {}
            }
            Ok(TreeNodeRecursion::Continue)
        })
        .unwrap();
        counts
    }

    async fn analyzed(ctx: &SessionContext, sql: &str) -> Result<LogicalPlan> {
        let plan = ctx.state().create_logical_plan(sql).await?;
        ctx.state()
            .analyzer()
            .execute_and_check(plan, ctx.state().config_options(), |_, _| {})
    }

    #[tokio::test]
    async fn every_scan_of_triggers_is_filtered_in_every_query_shape() {
        let ctx = session(triggers());
        for sql in [
            "SELECT * FROM triggers",
            "SELECT count(*) FROM triggers",
            "SELECT t.key FROM triggers t JOIN other o ON t.key = o.key",
            "SELECT key FROM other WHERE key IN (SELECT key FROM triggers)",
            "SELECT key FROM other WHERE EXISTS (SELECT 1 FROM triggers WHERE triggers.key = other.key)",
            "SELECT key, (SELECT max(key) FROM triggers) AS m FROM other",
            "SELECT key FROM other UNION ALL SELECT key FROM triggers",
            "WITH t AS (SELECT key FROM triggers) SELECT a.key FROM t a JOIN t b ON a.key = b.key",
            "SELECT key FROM (SELECT key FROM (SELECT * FROM triggers) x) y",
            "SELECT key FROM logs.triggers",
        ] {
            let plan = analyzed(&ctx, sql).await.unwrap();
            let found = scans(&plan);
            assert!(
                found.iter().any(|(name, ..)| name.ends_with("triggers")),
                "{sql}: {found:?}"
            );
            for (name, total, filtered) in found {
                let expected = if name.ends_with("triggers") { total } else { 0 };
                assert_eq!(filtered, expected, "{sql}: {name}\n{plan}");
            }
        }
    }

    #[tokio::test]
    async fn other_streams_and_types_are_left_alone() {
        let ctx = session(triggers());
        for sql in ["SELECT * FROM other", "SELECT * FROM metrics.triggers"] {
            let plan = analyzed(&ctx, sql).await.unwrap();
            assert!(
                scans(&plan).iter().all(|(_, _, f)| *f == 0),
                "{sql}\n{plan}"
            );
        }
        let plain = session(Vec::new());
        let plan = analyzed(&plain, "SELECT * FROM triggers").await.unwrap();
        assert!(scans(&plan).iter().all(|(_, _, f)| *f == 0), "{plan}");
    }

    #[tokio::test]
    async fn the_filter_drops_siem_rows_and_keeps_the_rest() {
        let ctx = session(triggers());
        let schema = Arc::new(Schema::new(vec![
            Field::new("key", DataType::Utf8, true),
            Field::new("siem", DataType::Boolean, true),
            Field::new("severity", DataType::Utf8, true),
        ]));
        let batch = arrow::record_batch::RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(arrow::array::StringArray::from(vec![
                    "ops", "siem", "old", "off",
                ])),
                Arc::new(arrow::array::BooleanArray::from(vec![
                    None,
                    Some(true),
                    None,
                    Some(false),
                ])),
                Arc::new(arrow::array::StringArray::from(vec![
                    None,
                    Some("high"),
                    Some("low"),
                    None,
                ])),
            ],
        )
        .unwrap();
        ctx.deregister_table("triggers").unwrap();
        ctx.register_table(
            "triggers",
            Arc::new(MemTable::try_new(schema, vec![vec![batch]]).unwrap()),
        )
        .unwrap();
        let rows = ctx
            .sql("SELECT key FROM triggers ORDER BY key")
            .await
            .unwrap()
            .collect()
            .await
            .unwrap();
        let keys: Vec<String> = rows
            .iter()
            .flat_map(|b| {
                let col = b
                    .column(0)
                    .as_any()
                    .downcast_ref::<arrow::array::StringArray>()
                    .unwrap()
                    .clone();
                (0..col.len())
                    .map(move |i| col.value(i).to_string())
                    .collect::<Vec<_>>()
            })
            .collect();
        assert_eq!(keys, ["off", "ops"]);
    }

    #[test]
    fn a_scan_narrowed_past_a_predicate_column_is_refused() {
        let source = provider_as_source(table(vec![
            Field::new("key", DataType::Utf8, true),
            Field::new("siem", DataType::Boolean, true),
            Field::new("severity", DataType::Utf8, true),
        ]));
        let plan = LogicalPlanBuilder::scan("triggers", source, Some(vec![0]))
            .unwrap()
            .build()
            .unwrap();
        let rule = HideRowsRule::new(triggers(), StreamType::Logs);
        let err = rule.analyze(plan, &ConfigOptions::default()).unwrap_err();
        let err = infra::errors::Error::from(err);
        assert_eq!(err.http_status(), 403, "{err}");
    }

    #[test]
    fn a_predicate_that_does_not_plan_is_refused() {
        let source = provider_as_source(table(vec![Field::new("key", DataType::Utf8, true)]));
        let plan = LogicalPlanBuilder::scan("triggers", source, None)
            .unwrap()
            .build()
            .unwrap();
        let rule = HideRowsRule::new(triggers(), StreamType::Logs);
        let err = rule.analyze(plan, &ConfigOptions::default()).unwrap_err();
        assert_eq!(infra::errors::Error::from(err).http_status(), 403);
    }

    /// `triggers` as `Sql::new` leaves a query naming `columns`, so its scan schema lacks the rest.
    fn pruned_sql(columns: &[&str]) -> crate::sql::Sql {
        let fields: Vec<Field> = columns
            .iter()
            .map(|c| match *c {
                "_timestamp" | "_o2_id" => Field::new(*c, DataType::Int64, false),
                _ => Field::new(*c, DataType::Utf8, true),
            })
            .collect();
        let table = datafusion::common::TableReference::from("triggers");
        let schemas = hashbrown::HashMap::from([(
            table.clone(),
            Arc::new(infra::schema::SchemaCache::new(Schema::new(fields))),
        )]);
        crate::sql::Sql {
            sql: String::new(),
            is_complex: false,
            org_id: "acme".to_string(),
            stream_type: StreamType::Logs,
            stream_names: vec![table],
            schemas,
            raw_streams: Default::default(),
            hidden_rows: Vec::new(),
            columns: Default::default(),
            aliases: vec![],
            equal_items: Default::default(),
            time_range: (0, 0),
            histogram_interval: None,
            histogram_offset: Some(0),
            timezone: None,
            order_by: vec![],
            sorted_by_time: false,
            limit_clause: None,
        }
    }

    async fn planned(sql: crate::sql::Sql, query: &str) -> Result<LogicalPlan> {
        let sql = Arc::new(sql);
        let ctx = crate::datafusion::context::SearchContextBuilder::new()
            .build(
                &crate::datafusion::request::PartitionRequest::default(),
                &sql,
            )
            .await
            .unwrap();
        crate::datafusion::context::register_table(&ctx, &sql)
            .await
            .unwrap();
        analyzed(&ctx, query).await
    }

    fn mark_columns() -> Vec<arrow_schema::FieldRef> {
        vec![
            Arc::new(Field::new("siem", DataType::Boolean, true)),
            Arc::new(Field::new("severity", DataType::Utf8, true)),
        ]
    }

    #[tokio::test]
    async fn a_query_naming_no_siem_column_is_filtered_on_the_widened_scan() {
        for (columns, query) in [
            (&["_timestamp", "key"][..], "SELECT key FROM triggers"),
            (&["_timestamp"][..], "SELECT count(*) FROM triggers"),
            (
                &["_timestamp", "key"][..],
                "SELECT key, count(*) AS n FROM triggers GROUP BY key",
            ),
            (&["_timestamp"][..], "SELECT max(_timestamp) FROM triggers"),
            (
                &["_timestamp", "key"][..],
                "SELECT key FROM (SELECT key FROM triggers) t UNION ALL SELECT key FROM triggers",
            ),
        ] {
            let mut sql = pruned_sql(columns);
            sql.hide_rows(triggers().remove(0), &mark_columns());
            let plan = planned(sql, query).await.unwrap();
            for (name, total, filtered) in scans(&plan) {
                assert_eq!(filtered, total, "{query}: {name}\n{plan}");
            }
        }
    }

    async fn physical(sql: crate::sql::Sql, query: &str) -> Result<String> {
        let sql = Arc::new(sql);
        let req = crate::datafusion::request::PartitionRequest {
            limit: 100,
            ..Default::default()
        };
        let ctx = crate::datafusion::context::SearchContextBuilder::new()
            .build(&req, &sql)
            .await
            .unwrap();
        crate::datafusion::context::register_table(&ctx, &sql)
            .await
            .unwrap();
        let plan = crate::datafusion::optimizer::create_physical_plan(&ctx, query, false).await?;
        Ok(datafusion::physical_plan::displayable(plan.as_ref())
            .indent(false)
            .to_string())
    }

    /// `query` on `org`'s seeded `triggers` stream, as the search resolves it.
    async fn resolved(org: &str, query: &str) -> crate::sql::Sql {
        let stored = Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("key", DataType::Utf8, true),
            Field::new("marker", DataType::Utf8, true),
            Field::new("siem", DataType::Boolean, true),
            Field::new("severity", DataType::Utf8, true),
        ]);
        infra::db_init().await.unwrap();
        infra::schema::merge(org, "triggers", StreamType::Logs, &stored, Some(1))
            .await
            .unwrap();
        let query = proto::cluster_rpc::SearchQuery {
            sql: query.to_string(),
            start_time: 1,
            end_time: 2_000_000_000_000_000,
            size: 100,
            ..Default::default()
        };
        crate::sql::Sql::new(&query, org, StreamType::Logs, None)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn a_cte_over_hidden_triggers_plans_with_the_filter() {
        let shapes = [
            r#"WITH t AS (SELECT _timestamp, marker FROM "triggers") SELECT marker FROM t WHERE marker IN ('a', 'b')"#,
            r#"WITH t AS (SELECT marker, _timestamp FROM "triggers") SELECT marker FROM t ORDER BY _timestamp DESC"#,
            r#"WITH t AS (SELECT * FROM "triggers") SELECT count(*) FROM t"#,
            r#"WITH t AS (SELECT key FROM "triggers") SELECT key FROM t UNION ALL SELECT key FROM "triggers""#,
        ];
        for query in shapes {
            let plain = resolved("hide_rows_cte", query).await;
            let text = plain.sql.clone();
            physical(plain, &text)
                .await
                .unwrap_or_else(|e| panic!("plain {query}: {e}"));
            let mut sql = resolved("hide_rows_cte", query).await;
            sql.hide_rows(triggers().remove(0), &mark_columns());
            let text = sql.sql.clone();
            let plan = physical(sql, &text)
                .await
                .unwrap_or_else(|e| panic!("{query}: {e}"));
            assert!(plan.contains("NOT"), "{query}\n{plan}");
        }
    }

    #[tokio::test]
    async fn the_filter_never_changes_whether_a_query_plans() {
        // The engine's default sort cannot reach `_timestamp` through a filtered CTE that drops it.
        let shapes = [
            r#"WITH t AS (SELECT marker FROM "triggers") SELECT marker FROM t"#,
            r#"WITH t AS (SELECT marker FROM "triggers") SELECT marker FROM t WHERE marker = 'a'"#,
            r#"SELECT marker FROM (SELECT marker FROM "triggers") s"#,
            r#"SELECT marker FROM (SELECT marker FROM "triggers") s WHERE marker = 'a'"#,
            r#"SELECT marker FROM "triggers" WHERE marker = 'a'"#,
            r#"SELECT * FROM "triggers""#,
        ];
        for query in shapes {
            let plain = resolved("hide_rows_same", query).await;
            let text = plain.sql.clone();
            let plain = physical(plain, &text)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string());
            let mut sql = resolved("hide_rows_same", query).await;
            sql.hide_rows(triggers().remove(0), &mark_columns());
            let text = sql.sql.clone();
            let hidden = physical(sql, &text)
                .await
                .map(|_| ())
                .map_err(|e| e.to_string());
            assert_eq!(plain, hidden, "{query}");
        }
    }

    #[tokio::test]
    async fn a_pruned_scan_without_the_siem_columns_is_refused_never_read() {
        let mut sql = pruned_sql(&["_timestamp", "key"]);
        sql.hidden_rows = triggers();
        let err = planned(sql, "SELECT key FROM triggers").await.unwrap_err();
        assert_eq!(infra::errors::Error::from(err).http_status(), 403);
    }

    #[test]
    fn the_digest_names_the_stream_and_the_predicate() {
        assert_eq!(triggers()[0].digest(), format!("logs/triggers:{SIEM_ROWS}"));
    }
}
