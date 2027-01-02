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

use ::datafusion::{physical_plan::ExecutionPlan, prelude::SessionContext};
use arrow_schema::Schema;
use config::meta::{inverted_index::IndexOptimizeMode, stream::StreamType};
use datafusion::physical_optimizer::PhysicalOptimizerRule;
use hashbrown::HashSet;
use infra::errors::Error;
use parking_lot::Mutex;
use proto::cluster_rpc::IndexInfo;

use super::scan::StreamSearchSettings;
use crate::{
    datafusion::physical_optimizer::index_optimizer::{
        FollowerIndexOptimizerRule, index::IndexRule, rewrite_match::RewriteMatchPhysical,
    },
    index::IndexCondition,
};

/// What the tantivy index does for this query, as decided by the physical optimizer rules.
pub(super) struct IndexPlan {
    pub(super) condition: Option<IndexCondition>,
    pub(super) mode: Option<IndexOptimizeMode>,
}

impl IndexPlan {
    pub(super) fn use_metadata_count(&self) -> bool {
        matches!(self.mode, Some(IndexOptimizeMode::SimpleCount))
            && self
                .condition
                .as_ref()
                .is_some_and(IndexCondition::is_condition_all)
    }

    pub(super) fn aggregate_mode(&self) -> Option<&IndexOptimizeMode> {
        self.mode.as_ref().filter(|mode| mode.is_aggregate())
    }

    /// Mode handed to the storage scan; aggregate modes are answered before the scan.
    pub(super) fn scan_mode(&self) -> Option<IndexOptimizeMode> {
        self.mode.clone().filter(|mode| !mode.is_aggregate())
    }

    /// Condition handed to the storage and WAL scans; `None` means they skip the index,
    /// as for a query without filters.
    pub(super) fn scan_condition(&self) -> Option<IndexCondition> {
        self.condition
            .clone()
            .filter(|condition| !condition.is_condition_all())
    }
}

pub(super) fn apply_index_rules(
    plan: Arc<dyn ExecutionPlan>,
    ctx: &SessionContext,
    schema: &Schema,
    stream_type: StreamType,
    time_range: (i64, i64),
    settings: &StreamSearchSettings,
    index_info: &IndexInfo,
) -> Result<(Arc<dyn ExecutionPlan>, IndexPlan), Error> {
    let index_condition_ref = Arc::new(Mutex::new(None));
    let index_mode = index_info
        .index_optimize_mode
        .clone()
        .map(Into::into)
        .filter(|mode| !settings.reads_redacted(mode));
    let index_optimizer_rule_ref = Arc::new(Mutex::new(index_mode));
    let index_fields: HashSet<String> = settings.index_fields.iter().cloned().collect();

    // files written before a field joined FTS have none of its terms in `_all`
    let fts_fields = settings.match_all_fts_fields(time_range.0);
    let mut index_rule = IndexRule::new(
        index_fields.clone(),
        settings.fts_fields_indexed_since(time_range.0),
        fts_fields.to_vec(),
        index_condition_ref.clone(),
    );
    if settings.fts_index_disabled {
        index_rule = index_rule.without_match_all();
    }
    let original_plan = Arc::clone(&plan);
    // a skipped rule leaves no condition and cannot optimize, which also drops the leader's mode
    let plan = if index_info.use_index {
        index_rule.optimize(plan, ctx.state().config_options())?
    } else {
        plan
    };

    // if the index rule can't optimize, we should take the index optimizer rule
    if !index_rule.can_optimize() {
        index_optimizer_rule_ref.lock().take();
    }

    // if the index condition is some, and the index optimizer rule is none,
    // and filter only have _timestamp filter, we can try to optimize the plan
    if index_condition_ref.lock().is_some()
        && index_optimizer_rule_ref.lock().is_none()
        && index_rule.can_optimize()
    {
        let index_optimizer_rule = FollowerIndexOptimizerRule::new(
            time_range,
            index_fields.clone(),
            index_optimizer_rule_ref.clone(),
        );
        let _ = index_optimizer_rule.optimize(original_plan, ctx.state().config_options())?;
    }

    {
        let mut index_optimizer_rule = index_optimizer_rule_ref.lock();
        *index_optimizer_rule =
            index_optimize_mode_for_stream(stream_type, index_optimizer_rule.take())
                .filter(|mode| !settings.reads_redacted(mode));
    }

    let rewrite_match_rule = RewriteMatchPhysical::new(
        fts_fields
            .iter()
            .map(|f| {
                (
                    f.clone(),
                    schema.field_with_name(f).unwrap().data_type().clone(),
                )
            })
            .collect(),
    );
    let plan = rewrite_match_rule.optimize(plan, ctx.state().config_options())?;

    // reset the index_condition if index_optimizer_rule is none and index_condition is all
    let index_condition = index_condition_ref.lock().clone();
    if index_condition.is_some()
        && index_condition.as_ref().unwrap().is_condition_all()
        && index_optimizer_rule_ref.lock().is_none()
    {
        index_condition_ref.lock().take();
    }

    let index = IndexPlan {
        condition: index_condition_ref.lock().take(),
        mode: index_optimizer_rule_ref.lock().take(),
    };
    Ok((plan, index))
}

fn index_optimize_mode_for_stream(
    stream_type: StreamType,
    mode: Option<IndexOptimizeMode>,
) -> Option<IndexOptimizeMode> {
    // Metrics files may be hash-ordered, so Tantivy doc IDs do not guarantee timestamp order.
    if stream_type == StreamType::Metrics
        && matches!(mode, Some(IndexOptimizeMode::SimpleSelect(..)))
    {
        None
    } else {
        mode
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow::{
        array::{ArrayRef, AsArray, Int64Array, RecordBatch, StringArray, StringViewArray},
        datatypes::Int64Type,
    };
    use arrow_schema::{DataType, Field, Schema};
    use config::{ALL_VALUES_COL_NAME, meta::stream::StreamSettings, utils::time::BASE_TIME};
    use datafusion::{
        execution::{SessionStateBuilder, runtime_env::RuntimeEnvBuilder},
        physical_plan::{collect, displayable},
        prelude::SessionConfig,
    };
    use hashbrown::HashMap;

    use super::{super::plan::replace_table_scan, *};
    use crate::{
        datafusion::{
            datasource::{empty_table::NewEmptyTable, memtable::NewMemTable},
            exec::register_builtin_udfs,
            optimizer::rewrite_histogram::RewriteHistogram,
            request::FlightSearchRequest,
            sort_order::FileSortOrder,
            udf::{fulltext::match_all::MATCH_ALL_UDF, time::histogram},
        },
        grpc::QueryParams,
        index::Condition,
    };

    #[tokio::test]
    async fn test_apply_index_rules_detects_histogram_with_index_filter() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("kubernetes_namespace_name", DataType::Utf8, false),
        ]));
        let start_time = 1757401694060000;
        let end_time = 1757402594060000;
        let state = SessionStateBuilder::new()
            .with_config(SessionConfig::new().with_target_partitions(12))
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_default_features()
            .with_optimizer_rule(Arc::new(RewriteHistogram::new(
                start_time, end_time, 60, None,
            )))
            .build();
        let ctx = SessionContext::new_with_state(state);
        let provider = NewEmptyTable::new("default", schema.clone());
        ctx.register_table("default", Arc::new(provider)).unwrap();
        ctx.register_udf(histogram::HISTOGRAM_UDF.clone());

        let logical_plan = ctx
            .state()
            .create_logical_plan(
                "SELECT histogram(_timestamp) as ts, count(*) as cnt \
                 FROM default \
                 WHERE kubernetes_namespace_name = 'ziox' \
                 GROUP BY ts ORDER BY ts",
            )
            .await
            .unwrap();
        let physical_plan = ctx
            .state()
            .create_physical_plan(&logical_plan)
            .await
            .unwrap();
        let (_plan, index) = apply_index_rules(
            physical_plan,
            &ctx,
            &schema,
            StreamType::Logs,
            (start_time, end_time),
            &StreamSearchSettings {
                index_fields: vec!["kubernetes_namespace_name".to_string()],
                ..Default::default()
            },
            &index_on(),
        )
        .unwrap();

        assert_eq!(
            index.condition,
            Some(IndexCondition {
                conditions: vec![Condition::Equal(
                    "kubernetes_namespace_name".to_string(),
                    "ziox".to_string(),
                )],
                ..Default::default()
            })
        );
        assert!(matches!(
            index.mode,
            Some(IndexOptimizeMode::SimpleHistogram(..))
        ));
    }

    fn index_on() -> IndexInfo {
        IndexInfo {
            use_index: true,
            ..Default::default()
        }
    }

    async fn plan_with_index(sql: &str, use_index: bool) -> (Arc<dyn ExecutionPlan>, IndexPlan) {
        let settings = StreamSearchSettings {
            index_fields: vec!["service".to_string()],
            fts_fields: vec!["message".to_string()],
            ..Default::default()
        };
        let index_info = IndexInfo {
            use_index,
            ..Default::default()
        };
        let start_time = BASE_TIME.timestamp_micros();
        plan_with_settings(sql, (start_time, start_time + 100), &settings, &index_info).await
    }

    async fn plan_with_settings(
        sql: &str,
        time_range: (i64, i64),
        settings: &StreamSearchSettings,
        index_info: &IndexInfo,
    ) -> (Arc<dyn ExecutionPlan>, IndexPlan) {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("service", DataType::Utf8, false),
            Field::new("message", DataType::Utf8, false),
            Field::new(ALL_VALUES_COL_NAME, DataType::Utf8, true),
        ]));
        let ctx = SessionContext::new();
        ctx.register_udf(MATCH_ALL_UDF.clone());
        let provider = NewEmptyTable::new("default", schema.clone());
        ctx.register_table("default", Arc::new(provider)).unwrap();
        let logical_plan = ctx.state().create_logical_plan(sql).await.unwrap();
        let physical_plan = ctx
            .state()
            .create_physical_plan(&logical_plan)
            .await
            .unwrap();
        apply_index_rules(
            physical_plan,
            &ctx,
            &schema,
            StreamType::Logs,
            time_range,
            settings,
            index_info,
        )
        .unwrap()
    }

    fn settings_with_fts_added_at(
        field_added_at: Option<i64>,
        index_updated_at: i64,
    ) -> StreamSearchSettings {
        StreamSearchSettings {
            settings: Some(StreamSettings {
                index_updated_at,
                index_fields_updated_at: field_added_at
                    .map(|added_at| ("message".to_string(), added_at))
                    .into_iter()
                    .collect(),
                ..Default::default()
            }),
            index_fields: vec!["service".to_string()],
            fts_fields: vec!["message".to_string()],
            ..Default::default()
        }
    }

    fn plan_text(plan: &Arc<dyn ExecutionPlan>) -> String {
        displayable(plan.as_ref()).indent(false).to_string()
    }

    #[tokio::test]
    async fn test_apply_index_rules_like_on_fts_field_keeps_filter() {
        let (plan, index) = plan_with_index(
            "SELECT count(*) FROM default WHERE message LIKE '%timeout%'",
            true,
        )
        .await;
        assert_eq!(
            index.condition,
            Some(IndexCondition {
                conditions: vec![Condition::Like {
                    field: "message".to_string(),
                    value: "timeout".to_string(),
                }],
                fts_fields: vec!["message".to_string()],
            })
        );
        assert!(index.scan_condition().is_some());
        assert_eq!(index.mode, None);
        assert!(plan_text(&plan).contains("LIKE %timeout%"));
    }

    #[tokio::test]
    async fn match_functions_find_their_rows_below_a_window() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("service", DataType::Utf8, false),
            Field::new("host", DataType::Utf8, false),
            Field::new("message", DataType::Utf8View, true),
        ]));
        let start = BASE_TIME.timestamp_micros();
        let time_range = (start, start + 100);
        let texts = |values: [&str; 6]| Arc::new(StringArray::from_iter_values(values)) as ArrayRef;
        let rows = RecordBatch::try_new(
            schema.clone(),
            vec![
                Arc::new(Int64Array::from_iter_values(start..start + 6)),
                texts(["api", "api", "db", "db", "web", "web"]),
                texts(["h1", "h2", "h1", "h2", "h1", "h2"]),
                Arc::new(StringViewArray::from(vec![
                    Some("disk error"),
                    Some("disk eror"),
                    Some("errors on disk"),
                    Some("all good"),
                    Some("%error%"),
                    None,
                ])),
            ],
        )
        .unwrap();
        let settings = StreamSearchSettings {
            index_fields: vec!["service".to_string()],
            fts_fields: vec!["message".to_string()],
            ..Default::default()
        };
        let ctx = SessionContext::new();
        register_builtin_udfs(&ctx);
        let empty = NewEmptyTable::new("default", schema.clone());
        ctx.register_table("default", Arc::new(empty)).unwrap();

        // the offsets of the rows each filter keeps
        let cases: [(&str, &[i64]); 9] = [
            ("fuzzy_match_all('error', 1)", &[0, 1, 2, 4]),
            ("fuzzy_match_all('error', 0)", &[0, 4]),
            ("fuzzy_match_all('error', 1) AND service = 'api'", &[0, 1]),
            // the index has no host, so the whole filter runs on the rows
            (
                "fuzzy_match_all('error', 1) OR host = 'h2'",
                &[0, 1, 2, 3, 4, 5],
            ),
            ("fuzzy_match_all('error', 1) AND host = 'h2'", &[1]),
            ("match_all('error')", &[0, 2, 4]),
            ("match_all('error') AND service = 'api'", &[0]),
            ("str_match(service, 'b')", &[2, 3, 4, 5]),
            ("str_match_ignore_case(service, 'API')", &[0, 1]),
        ];
        for (filter, expected) in cases {
            for use_index in [true, false] {
                let sql = format!(
                    "SELECT _timestamp, row_number() OVER (\
                       PARTITION BY service ORDER BY _timestamp DESC\
                     ) AS rn FROM default WHERE {filter}"
                );
                let plan = ctx.sql(&sql).await.unwrap();
                let plan = plan.create_physical_plan().await.unwrap();
                let index_info = IndexInfo {
                    use_index,
                    ..Default::default()
                };
                let (plan, index) = apply_index_rules(
                    plan,
                    &ctx,
                    &schema,
                    StreamType::Logs,
                    time_range,
                    &settings,
                    &index_info,
                )
                .unwrap();
                let table = NewMemTable::try_new(
                    schema.clone(),
                    vec![vec![rows.clone()]],
                    HashMap::new(),
                    FileSortOrder::None,
                    index.scan_condition(),
                    time_range,
                );
                let query = QueryParams {
                    trace_id: "test".to_string(),
                    org_id: "default".to_string(),
                    stream: "default".into(),
                    stream_type: StreamType::Logs,
                    stream_name: "default".to_string(),
                    time_range,
                    work_group: None,
                };
                let request = FlightSearchRequest {
                    query_identifier: Default::default(),
                    search_info: Default::default(),
                    index_info,
                    super_cluster_info: Default::default(),
                    raw_streams: vec![],
                };
                let tables = vec![Arc::new(table.unwrap()) as _];
                let redaction = &settings.redaction;
                let plan = replace_table_scan(&query, &request, &ctx, plan, tables, redaction)
                    .await
                    .unwrap();
                let batches = collect(plan, ctx.task_ctx()).await.unwrap();
                let mut found: Vec<i64> = batches
                    .iter()
                    .flat_map(|batch| batch["_timestamp"].as_primitive::<Int64Type>().values())
                    .map(|timestamp| timestamp - start)
                    .collect();
                found.sort_unstable();
                assert_eq!(found, expected, "{filter}, index {use_index}");
            }
        }
    }

    #[tokio::test]
    async fn all_values_is_the_only_match_all_input() {
        let mut settings = settings_with_fts_added_at(None, 0);
        settings.settings.as_mut().unwrap().index_all_values = true;
        settings.fts_fields.push(ALL_VALUES_COL_NAME.into());
        let start = BASE_TIME.timestamp_micros() + 100;
        let sql = "SELECT count(*) FROM default WHERE match_all('conn-timeout')";

        let (_, index) = plan_with_settings(sql, (start, start + 10), &settings, &index_on()).await;
        assert_eq!(index.condition.unwrap().fts_fields, [ALL_VALUES_COL_NAME]);
        let (scan, _) =
            plan_with_settings(sql, (start, start + 10), &settings, &IndexInfo::default()).await;
        let text = plan_text(&scan);
        assert!(
            text.contains("_all_values@") && !text.contains("message@"),
            "{text}"
        );

        settings
            .settings
            .as_mut()
            .unwrap()
            .index_fields_updated_at
            .insert(ALL_VALUES_COL_NAME.into(), start);
        let (_, before_index) =
            plan_with_settings(sql, (start - 1, start + 10), &settings, &index_on()).await;
        assert_eq!(
            before_index.condition.unwrap().fts_fields,
            ["message", ALL_VALUES_COL_NAME]
        );
        let (before_scan, _) = plan_with_settings(
            sql,
            (start - 1, start + 10),
            &settings,
            &IndexInfo::default(),
        )
        .await;
        let before_text = plan_text(&before_scan);
        assert!(
            before_text.contains("message@") && before_text.contains("_all_values@"),
            "{before_text}"
        );

        let (_, after_index) =
            plan_with_settings(sql, (start, start + 10), &settings, &index_on()).await;
        assert_eq!(
            after_index.condition.unwrap().fts_fields,
            [ALL_VALUES_COL_NAME]
        );
        let (after_scan, _) =
            plan_with_settings(sql, (start, start + 10), &settings, &IndexInfo::default()).await;
        let after_text = plan_text(&after_scan);
        assert!(
            after_text.contains("_all_values@") && !after_text.contains("message@"),
            "{after_text}"
        );
    }

    #[tokio::test]
    async fn test_apply_index_rules_like_needs_fts_field_older_than_query() {
        let sql = "SELECT count(*) FROM default WHERE message LIKE '%timeout%'";
        let start = BASE_TIME.timestamp_micros() + 100;
        for (field_added_at, index_updated_at, uses_index) in [
            (None, 0, true),
            (Some(start - 1), 0, true),
            (Some(start), 0, true),
            (Some(start + 1), 0, false),
            (None, start, true),
            (None, start + 1, false),
            (Some(start), start + 1, true),
            (Some(start + 1), start, false),
        ] {
            let settings = settings_with_fts_added_at(field_added_at, index_updated_at);
            let (plan, index) =
                plan_with_settings(sql, (start, start + 100), &settings, &index_on()).await;
            assert_eq!(
                index.condition.is_some(),
                uses_index,
                "{field_added_at:?} {index_updated_at}"
            );
            assert!(plan_text(&plan).contains("LIKE %timeout%"));
        }
    }

    #[tokio::test]
    async fn test_apply_index_rules_like_skips_fts_field_that_is_also_index_field() {
        let settings = StreamSearchSettings {
            index_fields: vec!["service".to_string()],
            fts_fields: vec!["service".to_string(), "message".to_string()],
            ..Default::default()
        };
        let sql = "SELECT count(*) FROM default WHERE service LIKE '%auth%'";
        let start = BASE_TIME.timestamp_micros();
        let (plan, index) =
            plan_with_settings(sql, (start, start + 100), &settings, &index_on()).await;
        assert_eq!(index.condition, None);
        assert!(plan_text(&plan).contains("LIKE %auth%"));
    }

    #[tokio::test]
    async fn test_apply_index_rules_late_fts_field_keeps_other_conditions() {
        let sql = "SELECT * FROM default WHERE service = 'auth' AND message LIKE '%timeout%'";
        let start = BASE_TIME.timestamp_micros() + 100;
        let settings = settings_with_fts_added_at(Some(start + 1), 0);
        let (plan, index) =
            plan_with_settings(sql, (start, start + 100), &settings, &index_on()).await;
        assert_eq!(
            index.condition,
            Some(IndexCondition {
                conditions: vec![Condition::Equal("service".to_string(), "auth".to_string(),)],
                // filter back evaluates match_all over every FTS field, even one added late
                fts_fields: vec!["message".to_string()],
            })
        );
        assert!(plan_text(&plan).contains("LIKE %timeout%"));
    }

    #[tokio::test]
    async fn test_apply_index_rules_skips_index_when_disabled() {
        let sql = "SELECT count(*) FROM default WHERE service = 'auth'";
        let (_plan, index) = plan_with_index(sql, true).await;
        assert!(index.scan_condition().is_some());
        assert_eq!(index.mode, Some(IndexOptimizeMode::SimpleCount));

        let (plan, index) = plan_with_index(sql, false).await;
        assert_eq!(index.condition, None);
        assert_eq!(index.mode, None);
        assert!(plan_text(&plan).contains("service@"));
    }

    #[tokio::test]
    async fn test_scan_condition_drops_condition_all() {
        let (_plan, index) = plan_with_index("SELECT count(*) FROM default", true).await;
        assert!(
            index
                .condition
                .as_ref()
                .is_some_and(IndexCondition::is_condition_all)
        );
        assert_eq!(index.scan_condition(), None);

        let (_plan, index) =
            plan_with_index("SELECT * FROM default WHERE service = 'auth'", true).await;
        assert_eq!(index.scan_condition(), index.condition);
    }

    #[tokio::test]
    async fn test_apply_index_rules_keeps_sql_timestamp_filter() {
        let start = BASE_TIME.timestamp_micros();
        let end = start + 100;
        let filters = [
            format!("_timestamp >= {start} AND _timestamp < {end}"),
            format!("_timestamp >= {}", start + 10),
            format!(
                "_timestamp >= {} AND _timestamp < {}",
                start - 1000,
                start - 500
            ),
            format!("service = 'auth' AND _timestamp < {}", end - 50),
        ];

        for filter in filters {
            let sql = format!("SELECT count(*) FROM default WHERE {filter}");
            let (plan, index) = plan_with_index(&sql, true).await;
            assert_eq!(index.mode, None, "{sql}");
            assert!(!index.use_metadata_count(), "{sql}");
            assert!(plan_text(&plan).contains("_timestamp@"), "{sql}");
        }
    }

    #[test]
    fn test_index_optimize_mode_for_stream_disables_metrics_simple_select() {
        let simple_select = Some(IndexOptimizeMode::SimpleSelect(10, false));

        assert_eq!(
            index_optimize_mode_for_stream(StreamType::Metrics, simple_select.clone()),
            None
        );
        assert_eq!(
            index_optimize_mode_for_stream(StreamType::Logs, simple_select.clone()),
            simple_select
        );
        assert_eq!(
            index_optimize_mode_for_stream(
                StreamType::Metrics,
                Some(IndexOptimizeMode::SimpleCount),
            ),
            Some(IndexOptimizeMode::SimpleCount)
        );
    }

    #[tokio::test]
    async fn test_apply_index_rules_disables_detected_metrics_simple_select() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("name", DataType::Utf8, false),
        ]));
        let state = SessionStateBuilder::new()
            .with_config(SessionConfig::new().with_target_partitions(12))
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_default_features()
            .build();
        let ctx = SessionContext::new_with_state(state);
        let provider = NewEmptyTable::new("default", schema.clone()).with_partitions(12);
        ctx.register_table("default", Arc::new(provider)).unwrap();

        let logical_plan = ctx
            .state()
            .create_logical_plan("SELECT * FROM default ORDER BY _timestamp DESC LIMIT 10")
            .await
            .unwrap();
        let physical_plan = ctx
            .state()
            .create_physical_plan(&logical_plan)
            .await
            .unwrap();

        for (stream_type, expected_mode) in [
            (
                StreamType::Logs,
                Some(IndexOptimizeMode::SimpleSelect(10, false)),
            ),
            (StreamType::Metrics, None),
        ] {
            let is_metrics = stream_type == StreamType::Metrics;

            let (_plan, index) = apply_index_rules(
                physical_plan.clone(),
                &ctx,
                &schema,
                stream_type,
                (0, 100),
                &StreamSearchSettings::default(),
                &index_on(),
            )
            .unwrap();

            assert_eq!(index.mode, expected_mode);
            assert_eq!(index.condition.is_none(), is_metrics);
        }
    }

    #[test]
    fn test_use_metadata_count_only_for_unfiltered_simple_count() {
        let condition = |condition: Condition| {
            let mut index_condition = IndexCondition::new(Vec::new());
            index_condition.add_condition(condition);
            Some(index_condition)
        };
        let plan = |condition, mode| IndexPlan { condition, mode };

        assert!(
            plan(
                condition(Condition::All()),
                Some(IndexOptimizeMode::SimpleCount)
            )
            .use_metadata_count()
        );
        assert!(
            !plan(
                condition(Condition::Equal("service".into(), "a".into())),
                Some(IndexOptimizeMode::SimpleCount),
            )
            .use_metadata_count()
        );
        assert!(
            !plan(
                condition(Condition::All()),
                Some(IndexOptimizeMode::SimpleHistogram(0, 1, 1, 0)),
            )
            .use_metadata_count()
        );
        assert!(!plan(None, Some(IndexOptimizeMode::SimpleCount)).use_metadata_count());
    }

    #[test]
    fn test_scan_mode_excludes_aggregate_modes() {
        let aggregates = [
            IndexOptimizeMode::SimpleCount,
            IndexOptimizeMode::SimpleHistogram(0, 1, 1, 0),
            IndexOptimizeMode::SimpleMultiHistogram(0, 1, 1, 0, "service".into()),
            IndexOptimizeMode::SimpleTopN(vec!["service".into()], 10, false),
            IndexOptimizeMode::SimpleDistinct("service".into(), 10, false),
        ];
        for mode in aggregates {
            let plan = IndexPlan {
                condition: None,
                mode: Some(mode.clone()),
            };
            assert_eq!(plan.scan_mode(), None, "{mode:?}");
            assert_eq!(plan.aggregate_mode(), Some(&mode));
        }

        let select = IndexOptimizeMode::SimpleSelect(10, false);
        let plan = IndexPlan {
            condition: None,
            mode: Some(select.clone()),
        };
        assert_eq!(plan.scan_mode(), Some(select));
        assert_eq!(plan.aggregate_mode(), None);
    }
}
