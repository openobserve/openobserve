// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use std::{collections::HashSet, sync::Arc};

use config::{datafusion::request::Request, meta::sql::TableReferenceExt};
use datafusion::{arrow::datatypes::Metadata, prelude::SessionContext};
use infra::errors::Result;

use super::{
    datasource::{catalog::StreamTypeProvider, empty_table::NewEmptyTable},
    exec::{DataFusionContextBuilder, register_udf},
    optimizer::{
        generate_analyzer_rules, generate_optimizer_rules, generate_physical_optimizer_rules,
    },
    physical_optimizer::context::PhysicalOptimizerContext,
    sort_order::FileSortOrder,
};
use crate::sql::Sql;

pub struct SearchContextBuilder {
    pub target_partitions: usize,
    pub contexts: Vec<PhysicalOptimizerContext>,
}

impl Default for SearchContextBuilder {
    fn default() -> Self {
        Self::new()
    }
}

impl SearchContextBuilder {
    pub fn new() -> Self {
        Self {
            target_partitions: 0,
            contexts: vec![],
        }
    }

    pub fn target_partitions(mut self, target_partitions: usize) -> Self {
        self.target_partitions = target_partitions;
        self
    }

    pub fn add_context(mut self, context: PhysicalOptimizerContext) -> Self {
        self.contexts.push(context);
        self
    }

    pub async fn build(self, req: &Request, sql: &Arc<Sql>) -> Result<SessionContext> {
        let analyzer_rules = generate_analyzer_rules();
        let optimizer_rules = generate_optimizer_rules(req, sql);
        let physical_optimizer_rules = generate_physical_optimizer_rules(req, sql, self.contexts);
        let mut ctx = DataFusionContextBuilder::new()
            .trace_id(&req.trace_id)
            .work_group(req.work_group.clone())
            .analyzer_rules(analyzer_rules)
            .optimizer_rules(optimizer_rules)
            .physical_optimizer_rules(physical_optimizer_rules)
            .sort_order(FileSortOrder::from_sorted_by_time(sql.sorted_by_time))
            .build(self.target_partitions)
            .await?;

        register_udf(&ctx, &sql.org_id)?;
        datafusion_functions_json::register_all(&mut ctx)?;

        Ok(ctx)
    }
}

pub async fn register_table(ctx: &SessionContext, sql: &Sql) -> Result<()> {
    let mut registered_schemas = HashSet::new();
    for (stream, _) in &sql.schemas {
        let stream_type = stream.stream_type();
        if !stream.has_stream_type() || registered_schemas.contains(&stream_type) {
            continue;
        }
        registered_schemas.insert(stream_type.clone());
        let schema_provider = StreamTypeProvider::create().await?;
        let _ = ctx
            .catalog("datafusion")
            .unwrap()
            .as_ref()
            .register_schema(&stream_type, schema_provider);
    }

    for (stream, schema) in &sql.schemas {
        let schema = schema
            .schema()
            .as_ref()
            .clone()
            .with_metadata(Metadata::default());
        let stream_name = stream.to_quoted_string();
        let table = Arc::new(
            NewEmptyTable::new(&stream_name, Arc::new(schema))
                .with_sql_columns(sql.columns.get(stream))?
                .with_partitions(ctx.state().config().target_partitions())
                .with_sort_order(FileSortOrder::from_sorted_by_time(sql.sorted_by_time)),
        );
        ctx.register_table(&stream_name, table)?;
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use arrow::{
        array::{ArrayRef, Int64Array, StringArray},
        compute::cast,
        record_batch::RecordBatch,
    };
    use arrow_schema::{DataType, Field, Schema};
    use config::{
        ALL_VALUES_COL_NAME, ORIGINAL_DATA_COL_NAME,
        meta::stream::{StreamSettings, StreamType},
    };
    use datafusion::{
        common::tree_node::TreeNode,
        datasource::{MemTable, TableProvider},
        logical_expr::LogicalPlan,
        physical_optimizer::PhysicalOptimizerRule,
        physical_plan::collect,
    };
    use infra::schema::{self, SchemaCache};
    use proto::cluster_rpc::SearchQuery;

    use super::*;
    use crate::datafusion::{
        exec::create_session_config,
        physical_optimizer::index_optimizer::rewrite_match::RewriteMatchPhysical,
        physical_plan::empty_exec::{NewEmptyExecVisitor, ReplaceTableScanExec},
        udf::fulltext::match_all::MATCH_ALL_UDF,
    };

    async fn resolve(query: SearchQuery) -> Result<(SessionContext, Sql)> {
        let org = config::ider::generate();
        let mut cache = schema::STREAM_SCHEMAS_LATEST.write().await;
        for stream in ["logs_a", "logs_b"] {
            let settings = StreamSettings {
                store_original_data: true,
                index_original_data: stream == "logs_a",
                index_all_values: stream == "logs_a",
                full_text_search_keys: vec!["msg".into()],
                defined_schema_fields: if stream == "logs_b" {
                    vec!["msg".into(), "other".into()]
                } else {
                    vec![]
                },
                ..Default::default()
            };
            let mut fields = vec![
                Field::new("_timestamp", DataType::Int64, false),
                Field::new("_o2_id", DataType::Utf8, false),
                Field::new("msg", DataType::Utf8, true),
                Field::new(ORIGINAL_DATA_COL_NAME, DataType::Utf8, true),
            ];
            fields.push(Field::new(
                if stream == "logs_a" {
                    ALL_VALUES_COL_NAME
                } else {
                    "other"
                },
                DataType::Utf8,
                true,
            ));
            let metadata = Metadata::from([(
                "settings".to_string(),
                config::utils::json::to_string(&settings).unwrap(),
            )]);
            let schema = Schema::new_with_metadata(fields, metadata);
            schema::insert_latest(
                &mut cache,
                format!("{org}/logs/{stream}"),
                SchemaCache::new(schema),
            );
        }
        for stream_type in ["logs", "traces"] {
            let fields = vec![
                Field::new("_timestamp", DataType::Int64, false),
                Field::new(ORIGINAL_DATA_COL_NAME, DataType::Utf8, true),
                Field::new(stream_type, DataType::Utf8, true),
            ];
            schema::insert_latest(
                &mut cache,
                format!("{org}/{stream_type}/events"),
                SchemaCache::new(Schema::new(fields)),
            );
        }
        drop(cache);
        let sql = Sql::new(&query, &org, StreamType::Logs, None).await;
        let mut cache = schema::STREAM_SCHEMAS_LATEST.write().await;
        for stream in ["logs_a", "logs_b"] {
            schema::remove_latest(&mut cache, &format!("{org}/logs/{stream}"));
        }
        for stream_type in ["logs", "traces"] {
            schema::remove_latest(&mut cache, &format!("{org}/{stream_type}/events"));
        }
        drop(cache);
        let sql = sql?;
        let ctx = SessionContext::new_with_config(create_session_config(FileSortOrder::None, 2)?);
        ctx.register_udf(MATCH_ALL_UDF.clone());
        register_table(&ctx, &sql).await?;
        Ok((ctx, sql))
    }

    async fn plan_query(query: &str) -> Result<(SessionContext, LogicalPlan)> {
        let (ctx, sql) = resolve(SearchQuery {
            sql: query.into(),
            ..Default::default()
        })
        .await?;
        let plan = ctx.state().create_logical_plan(&sql.sql).await?;
        Ok((ctx, plan))
    }

    async fn logical_projection(query: &str, expected: &[&str]) -> (SessionContext, LogicalPlan) {
        let (ctx, plan) = plan_query(query).await.unwrap();
        let names = plan
            .schema()
            .fields()
            .iter()
            .map(|f| f.name().as_str())
            .collect::<Vec<_>>();
        assert_eq!(names, expected, "{query}");
        (ctx, plan)
    }

    async fn assert_projection(query: &str, expected: &[&str]) {
        let (ctx, plan) = logical_projection(query, expected).await;
        ctx.state().optimize(&plan).unwrap();
    }

    #[tokio::test]
    async fn stream_stars_hide_search_inputs_before_binding() {
        let visible = ["_o2_id", "_timestamp", "msg"];
        for (query, expected) in [
            (
                "SELECT * FROM logs_a WHERE _original IS NOT NULL",
                &visible[..],
            ),
            ("SELECT a.* FROM logs_a a ORDER BY a._original", &visible),
            (
                "SELECT b.* FROM logs_b b WHERE b._original IS NOT NULL",
                &["_o2_id", "_timestamp", "msg", "other"],
            ),
            (
                "SELECT a.*, b._original AS raw FROM logs_a a JOIN logs_b b ON a.msg = b.msg",
                &["_o2_id", "_timestamp", "msg", "raw"],
            ),
            (
                "SELECT * FROM (SELECT _original FROM logs_a) s",
                &["_original"],
            ),
            ("SELECT * FROM logs_a WHERE _ORIGINAL IS NULL", &visible),
            (
                "SELECT * FROM logs_a WHERE _original IS NOT NULL UNION ALL BY NAME SELECT msg AS _original FROM logs_b",
                &["_o2_id", "_timestamp", "msg", "_original"],
            ),
            ("SELECT * FROM logs_a WHERE match_all('x')", &visible),
            (
                "SELECT *, _original AS raw FROM logs_a",
                &["_o2_id", "_timestamp", "msg", "raw"],
            ),
            (
                "SELECT _original FROM logs_a",
                &["_o2_id", "_timestamp", "_original"],
            ),
            (
                "SELECT * FROM logs_a WHERE match_all('x') UNION ALL BY NAME SELECT * FROM logs_b",
                &["_o2_id", "_timestamp", "msg", "other"],
            ),
            (
                "SELECT * FROM (SELECT msg AS _original FROM logs_a) s",
                &["_original"],
            ),
            (
                "SELECT * FROM (SELECT count(*) AS _original FROM logs_a) s",
                &["_original"],
            ),
            (
                "SELECT * FROM (SELECT msg AS _all_values FROM logs_a) s",
                &["_all_values"],
            ),
        ] {
            assert_projection(query, expected).await;
        }
    }

    #[tokio::test]
    async fn joined_stars_preserve_native_projection() {
        let visible = ["_o2_id", "_timestamp", "msg"];
        for (query, expected) in [
            (
                "WITH vals AS (SELECT 1 AS _original) SELECT * FROM logs_a a CROSS JOIN vals WHERE a._original IS NOT NULL",
                &["_o2_id", "_timestamp", "msg", "_original"][..],
            ),
            (
                "SELECT j.* FROM (logs_a a CROSS JOIN (SELECT 1 AS extra)) j WHERE j._original IS NOT NULL",
                &["_o2_id", "_timestamp", "msg", "extra"],
            ),
            (
                "SELECT a.* FROM (logs_a a JOIN logs_b b ON a.msg = b.msg) WHERE a._original IS NOT NULL",
                &visible[..],
            ),
            (
                "SELECT * FROM logs_a a JOIN logs_b b USING (msg) WHERE a._original IS NOT NULL",
                &[
                    "_o2_id",
                    "_timestamp",
                    "msg",
                    "_o2_id",
                    "_timestamp",
                    "other",
                ],
            ),
            (
                "SELECT * FROM logs_a a LEFT SEMI JOIN logs_b b ON a.msg = b.msg WHERE a._original IS NOT NULL",
                &visible,
            ),
            (
                "SELECT * FROM logs_a a CROSS JOIN (SELECT 1 AS extra) WHERE a._original IS NOT NULL",
                &["_o2_id", "_timestamp", "msg", "extra"],
            ),
        ] {
            assert_projection(query, expected).await;
        }
    }

    #[tokio::test]
    async fn scope_table_alias_columns_follow_storage_positions() {
        assert_projection(
            "SELECT a.* FROM logs_a AS a(_o2_id, msg, _timestamp, _original) WHERE a._original IS NOT NULL",
            &["_o2_id", "_timestamp", "_original"],
        ).await;
    }

    #[tokio::test]
    async fn scope_cte_can_shadow_its_input() {
        assert_projection(
            "WITH logs_a AS (SELECT msg AS _original FROM logs_a WHERE _original IS NOT NULL) SELECT * FROM logs_a",
            &["_original"],
        ).await;
    }

    #[tokio::test]
    async fn scope_cte_aliases_bind_to_visible_columns() {
        assert_projection(
            "WITH v(id, ts, val) AS (SELECT a.* FROM logs_a a JOIN logs_b b ON a.msg = b.msg WHERE a._original IS NOT NULL) SELECT * FROM v",
            &["id", "ts", "val"],
        ).await;
    }

    #[tokio::test]
    async fn scope_later_cte_uses_earlier_visible_fields() {
        assert_projection(
            "WITH first_cte AS (SELECT msg AS _original FROM logs_a), \
             second_cte AS (SELECT * FROM logs_b b CROSS JOIN first_cte WHERE b._original IS NOT NULL) \
             SELECT * FROM second_cte",
            &["_o2_id", "_timestamp", "msg", "other", "_original"],
        ).await;
    }

    #[tokio::test]
    async fn boundary_nested_join_keeps_explicit_original() {
        for stream in ["logs_b", "logs_a"] {
            let query = format!(
                "SELECT j.* FROM (logs_a a CROSS JOIN (SELECT _original AS raw FROM {stream}) b) j \
             WHERE j._original IS NOT NULL"
            );
            assert_projection(&query, &["_o2_id", "_timestamp", "msg", "raw"]).await;
        }
    }

    #[tokio::test]
    async fn boundary_qualified_stream_join() {
        assert_projection(
            "SELECT logs.logs_a.* FROM logs.logs_a JOIN logs.logs_b b ON logs.logs_a.msg = b.msg \
             WHERE logs.logs_a._original IS NOT NULL",
            &["_o2_id", "_timestamp", "msg"],
        )
        .await;
    }

    #[tokio::test]
    async fn boundary_recursive_cte() {
        assert_projection(
            "WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 2) \
             SELECT a.* FROM logs_a a CROSS JOIN nums WHERE a._original IS NOT NULL",
            &["_o2_id", "_timestamp", "msg"],
        )
        .await;
        assert_projection(
            "WITH RECURSIVE nums(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM nums WHERE n < 2) \
             SELECT * FROM logs_a a CROSS JOIN nums WHERE a._original IS NOT NULL",
            &["_o2_id", "_timestamp", "msg", "n"],
        )
        .await;
    }

    #[tokio::test]
    async fn joins_retain_explicit_lateral_projection() {
        assert_projection(
            "SELECT * FROM logs_a a CROSS JOIN LATERAL (SELECT a._original AS raw) b",
            &["_o2_id", "_timestamp", "msg", "raw"],
        )
        .await;
        assert_projection(
            "SELECT * FROM logs_a a CROSS JOIN LATERAL (SELECT a._original AS _original) b",
            &["_o2_id", "_timestamp", "msg", "_original"],
        )
        .await;
    }

    #[tokio::test]
    async fn joins_keep_derived_fields_when_hidden_input_is_on_excluded_side() {
        assert_projection(
            "SELECT j.* FROM ((SELECT 'shown' AS _original) v LEFT SEMI JOIN logs_a a ON v._original = a._original) j",
            &["_original"],
        ).await;
    }

    #[tokio::test]
    async fn joins_follow_nested_positional_names() {
        assert_projection(
            "SELECT j.* FROM (logs_a a CROSS JOIN LATERAL (SELECT a._original AS raw) b) AS j(id, hidden, ts, val, _original)",
            &["id", "ts", "val", "_original"],
        ).await;
    }

    #[tokio::test]
    async fn joins_retain_stream_type_qualifiers() {
        assert_projection(
            "SELECT * FROM logs.events JOIN traces.events ON logs.events._timestamp = traces.events._timestamp WHERE logs.events._original IS NOT NULL",
            &["_timestamp", "logs", "_timestamp", "traces"],
        ).await;
    }

    #[tokio::test]
    async fn enclosing_exists_resolves_outer_columns() {
        let query = "SELECT a.* FROM logs_a a WHERE EXISTS (SELECT * FROM logs_b b JOIN (SELECT c.msg AS key_msg FROM logs_a c WHERE c.msg = a.msg) d ON b.msg = d.key_msg WHERE b._original IS NOT NULL)";
        let (_, plan) = logical_projection(query, &["_o2_id", "_timestamp", "msg"]).await;
        let text = plan.display_indent().to_string();
        assert!(text.contains("outer_ref(a.msg)"), "{text}");
        assert!(
            text.contains("Projection: b._o2_id, b._timestamp, b.msg, b.other, d.key_msg"),
            "{text}"
        );
        // DF56 decorrelation loses d.msg when c.msg is renamed, even without a wildcard.
        assert_projection(
            "SELECT a.* FROM logs_a a WHERE EXISTS (SELECT * FROM logs_b b JOIN (SELECT c.msg FROM logs_a c WHERE c.msg = a.msg) d ON b.msg = d.msg WHERE b._original IS NOT NULL)",
            &["_o2_id", "_timestamp", "msg"],
        ).await;
    }

    #[tokio::test]
    async fn enclosing_recursive_term_resolves_working_table() {
        assert_projection(
            "WITH RECURSIVE r AS (SELECT * FROM logs_a WHERE _original IS NOT NULL UNION ALL SELECT * FROM logs_a a LEFT SEMI JOIN r ON a.msg = r.msg WHERE FALSE) SELECT * FROM r",
            &["_o2_id", "_timestamp", "msg"],
        ).await;
    }

    #[tokio::test]
    async fn enclosing_explain_and_multiple_stars() {
        assert_projection(
            "SELECT a.*, b.* FROM logs_a a JOIN logs_b b ON a.msg = b.msg WHERE a._original IS NOT NULL",
            &["_o2_id", "_timestamp", "msg", "_o2_id", "_timestamp", "msg", "other"],
        ).await;
        assert_projection(
            "EXPLAIN SELECT * FROM logs_a WHERE _original IS NOT NULL",
            &["plan_type", "plan"],
        )
        .await;
    }

    #[tokio::test]
    async fn output_slots_hide_both_physical_originals() {
        assert_projection(
            "SELECT j.* FROM (logs_a a JOIN logs_b b ON a.msg = b.msg) j WHERE j._original IS NOT NULL",
            &["_o2_id", "_timestamp", "msg", "_o2_id:1", "_timestamp:1", "msg:1", "other"],
        ).await;
    }

    #[tokio::test]
    async fn output_slots_preserve_derived_original_on_either_side() {
        assert_projection(
            "SELECT j.* FROM ((SELECT msg AS _original FROM logs_b) d CROSS JOIN logs_a a) j WHERE j._original IS NOT NULL",
            &["_original", "_o2_id", "_timestamp", "msg"],
        ).await;
        assert_projection(
            "SELECT j.* FROM (logs_a a CROSS JOIN (SELECT msg AS _original FROM logs_b) d) j WHERE j._original IS NOT NULL",
            &["_o2_id", "_timestamp", "msg", "_original:1"],
        ).await;
    }

    #[tokio::test]
    async fn output_slots_drop_discarded_join_inputs() {
        assert_projection(
            "SELECT * FROM logs_a a LEFT SEMI JOIN logs_b ON a.msg = logs_b.msg CROSS JOIN (SELECT _original FROM logs_b)",
            &["_o2_id", "_timestamp", "msg", "_original"],
        ).await;
        assert_projection(
            "SELECT * FROM logs_a RIGHT ANTI JOIN logs_b b ON logs_a.msg = b.msg CROSS JOIN (SELECT _original FROM logs_a)",
            &["_o2_id", "_timestamp", "msg", "other", "_original"],
        ).await;
        assert_projection(
            "SELECT * FROM logs_a a, LATERAL (SELECT a._original AS raw) b",
            &["_o2_id", "_timestamp", "msg", "raw"],
        )
        .await;
    }

    #[tokio::test]
    async fn wildcard_join_asof() {
        assert_projection(
            "SELECT a.* FROM logs_a a ASOF JOIN logs_b b MATCH_CONDITION (a._timestamp >= b._timestamp) ON a.msg = b.msg WHERE a._original IS NOT NULL",
            &["_o2_id", "_timestamp", "msg"],
        ).await;
        assert_projection(
            "SELECT * FROM logs_a a ASOF JOIN logs_b b MATCH_CONDITION (a._timestamp >= b._timestamp) USING (msg) WHERE b._original IS NOT NULL",
            &["_o2_id", "_timestamp", "msg", "_o2_id", "_timestamp", "other"],
        ).await;
    }

    #[tokio::test]
    async fn wildcard_join_with_qualified_using_keys() {
        assert_projection(
            "WITH v(aid, ats, amsg, bid, bts, bmsg, other) AS (SELECT a.*, b.* FROM logs_a a JOIN logs_b b USING (msg) WHERE a._original IS NOT NULL) SELECT * FROM v",
            &["aid", "ats", "amsg", "bid", "bts", "bmsg", "other"],
        ).await;
    }

    #[tokio::test]
    async fn positional_set_names_follow_left_projection() {
        let left = "SELECT 0 AS x, *, 0 AS y FROM logs_a WHERE _original IS NOT NULL";
        for right in [
            "UNION ALL SELECT 1, *, 1 FROM logs_a",
            "UNION SELECT 1, *, 1 FROM logs_a",
            "INTERSECT SELECT 1, *, 1 FROM logs_a",
            "EXCEPT SELECT 1, *, 1 FROM logs_a",
            "UNION ALL (SELECT 1, *, 1 FROM logs_a LIMIT 5)",
            "UNION ALL (WITH v AS (SELECT * FROM logs_a) SELECT 1, *, 1 FROM v)",
        ] {
            assert_projection(
                &format!("{left} {right}"),
                &["x", "_o2_id", "_timestamp", "msg", "y"],
            )
            .await;
        }
        let by_name = format!("{left} UNION ALL BY NAME SELECT 1, *, 1 FROM logs_a");
        let Err(err) = plan_query(&by_name).await else {
            panic!("BY NAME requires distinct output names")
        };
        assert!(err.to_string().contains("unique expression names"), "{err}");
    }

    #[tokio::test]
    async fn internal_column_cannot_be_bound() {
        for query in [
            "SELECT _all_values FROM logs_a",
            "SELECT a._all_values AS raw FROM logs_a a WHERE match_all('x')",
            "SELECT * FROM logs_a WHERE match_all('x') AND _all_values IS NULL",
            "SELECT _original FROM (SELECT * FROM logs_a WHERE match_all('x')) s",
        ] {
            let Err(infra::errors::Error::ErrorCode(
                infra::errors::ErrorCodes::SearchFieldNotFound(message),
            )) = plan_query(query).await
            else {
                panic!("expected a field-not-found error for {query}");
            };
            assert!(message.contains("No field named"), "{query}: {message}");
        }
    }

    #[tokio::test]
    async fn match_inputs_are_not_distinct_keys() {
        for (query, track_total_hits, expected) in [
            (
                "SELECT count(*) FROM (SELECT DISTINCT * FROM logs_a WHERE match_all('needle')) s",
                false,
                1,
            ),
            (
                "SELECT DISTINCT * FROM logs_a WHERE match_all('needle')",
                true,
                1,
            ),
            (
                "SELECT count(*) FROM logs_a WHERE match_all('needle')",
                false,
                2,
            ),
            (
                "SELECT count(*) FROM logs_b WHERE match_all('needle')",
                false,
                0,
            ),
        ] {
            let (ctx, sql) = resolve(SearchQuery {
                sql: query.into(),
                track_total_hits,
                ..Default::default()
            })
            .await
            .unwrap();
            let plan = ctx
                .sql(&sql.sql)
                .await
                .unwrap()
                .create_physical_plan()
                .await
                .unwrap();
            let settings =
                schema::unwrap_stream_settings(sql.schemas.values().next().unwrap().schema());
            let mut scan = NewEmptyExecVisitor::new();
            plan.visit(&mut scan).unwrap();
            let full = scan.plan().full_schema();
            let fields = schema::get_stream_setting_fts_fields(&settings)
                .into_iter()
                .filter_map(|name| {
                    full.field_with_name(&name)
                        .ok()
                        .map(|field| (name, field.data_type().clone()))
                })
                .collect();
            let plan = RewriteMatchPhysical::new(fields)
                .optimize(plan, ctx.state().config_options())
                .unwrap();
            plan.visit(&mut scan).unwrap();
            let columns = full
                .fields()
                .iter()
                .map(|field| -> ArrayRef {
                    let values = match field.name().as_str() {
                        "_timestamp" => return Arc::new(Int64Array::from(vec![1, 1])),
                        ORIGINAL_DATA_COL_NAME => ["needle", "b"],
                        ALL_VALUES_COL_NAME => ["a", "needle"],
                        _ => ["same", "same"],
                    };
                    cast(&StringArray::from(Vec::from(values)), field.data_type()).unwrap()
                })
                .collect();
            let batch = RecordBatch::try_new(full.clone(), columns).unwrap();
            let table = MemTable::try_new(full, vec![vec![batch]]).unwrap();
            let input = table
                .scan(&ctx.state(), scan.plan().projection(), &[], None)
                .await
                .unwrap();
            let plan = plan
                .rewrite(&mut ReplaceTableScanExec::new(input))
                .unwrap()
                .data;
            let rows = collect(plan, ctx.task_ctx()).await.unwrap();
            assert_eq!(
                rows[0]
                    .column(0)
                    .as_any()
                    .downcast_ref::<Int64Array>()
                    .unwrap()
                    .value(0),
                expected,
                "{query}"
            );
        }
    }
}
