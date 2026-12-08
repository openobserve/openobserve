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
        FollowerIndexOptimizerRule, index::IndexRule, narrows_time_range,
        rewrite_match::RewriteMatchPhysical,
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
    let mut index_rule = IndexRule::new(
        index_fields.clone(),
        settings.fts_fields_indexed_since(time_range.0),
        settings.fts_fields.clone(),
        index_condition_ref.clone(),
    );
    if settings.fts_index_disabled {
        index_rule = index_rule.without_match_all();
    }
    let original_plan = Arc::clone(&plan);
    let narrows_time = narrows_time_range(&original_plan, time_range);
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
        // index modes read the whole request range and ignore a tighter row filter
        let mode = index_optimizer_rule.take().filter(|_| !narrows_time);
        *index_optimizer_rule = index_optimize_mode_for_stream(stream_type, mode)
            .filter(|mode| !settings.reads_redacted(mode));
    }

    let rewrite_match_rule = RewriteMatchPhysical::new(
        settings
            .fts_fields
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

    use arrow_schema::{DataType, Field, Schema};
    use config::{meta::stream::StreamSettings, utils::time::BASE_TIME};
    use datafusion::{
        execution::{SessionStateBuilder, runtime_env::RuntimeEnvBuilder},
        physical_plan::displayable,
        prelude::SessionConfig,
    };

    use super::*;
    use crate::{
        datafusion::{
            datasource::empty_table::NewEmptyTable, optimizer::rewrite_histogram::RewriteHistogram,
            udf::time::histogram,
        },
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

    #[tokio::test]
    async fn test_apply_index_rules_drops_aggregate_mode_for_narrower_time_filter() {
        const REQUEST: &str = "_timestamp >= 1000000 AND _timestamp < 2000000";
        let settings = StreamSearchSettings {
            index_fields: vec!["service".to_string()],
            ..Default::default()
        };
        let top_n = || IndexInfo {
            use_index: true,
            index_optimize_mode: Some(
                IndexOptimizeMode::SimpleTopN(vec!["service".to_string()], 10, true).into(),
            ),
            ..Default::default()
        };

        for (filter, kept) in [
            (REQUEST.to_string(), true),
            (
                "_timestamp >= 500000 AND _timestamp < 3000000".to_string(),
                true,
            ),
            (format!("{REQUEST} AND _timestamp >= 1500000"), false),
            (format!("{REQUEST} AND _timestamp < 1500000"), false),
        ] {
            let count = format!("SELECT count(*) FROM default WHERE {filter}");
            let (_, index) =
                plan_with_settings(&count, (1_000_000, 2_000_000), &settings, &index_on()).await;
            assert_eq!(
                index.mode == Some(IndexOptimizeMode::SimpleCount),
                kept,
                "{count}"
            );

            let top = format!(
                "SELECT service, count(*) AS c FROM default WHERE {filter} \
                 GROUP BY service ORDER BY c DESC LIMIT 10"
            );
            let (_, index) =
                plan_with_settings(&top, (1_000_000, 2_000_000), &settings, &top_n()).await;
            assert_eq!(index.mode.is_some(), kept, "{top}");
        }
    }

    #[tokio::test]
    async fn test_apply_index_rules_select_mode_follows_time_filter() {
        for (extra, kept) in [("", true), (" AND _timestamp >= 1500000", false)] {
            let (_, index) = plan_with_settings(
                &format!(
                    "SELECT * FROM default WHERE _timestamp >= 1000000 AND _timestamp < 2000000{extra} \
                     ORDER BY _timestamp DESC LIMIT 10"
                ),
                (1_000_000, 2_000_000),
                &StreamSearchSettings::default(),
                &index_on(),
            )
            .await;
            assert_eq!(
                index.mode == Some(IndexOptimizeMode::SimpleSelect(10, false)),
                kept,
                "{extra}"
            );
        }
    }

    #[tokio::test]
    async fn test_apply_index_rules_drops_histogram_mode_for_narrower_time_filter() {
        let schema = Arc::new(Schema::new(vec![
            Field::new("_timestamp", DataType::Int64, false),
            Field::new("service", DataType::Utf8, false),
        ]));
        let (start_time, end_time) = (1757401694060000, 1757402594060000);
        let state = SessionStateBuilder::new()
            .with_config(SessionConfig::new().with_target_partitions(12))
            .with_runtime_env(Arc::new(RuntimeEnvBuilder::new().build().unwrap()))
            .with_default_features()
            .with_optimizer_rule(Arc::new(RewriteHistogram::new(
                start_time, end_time, 60, None,
            )))
            .build();
        let ctx = SessionContext::new_with_state(state);
        ctx.register_table(
            "default",
            Arc::new(NewEmptyTable::new("default", schema.clone())),
        )
        .unwrap();
        ctx.register_udf(histogram::HISTOGRAM_UDF.clone());
        let request = format!("_timestamp >= {start_time} AND _timestamp < {end_time}");

        for (filter, kept) in [
            (request.clone(), true),
            (
                format!("{request} AND _timestamp >= {}", start_time - 3_600_000_000),
                true,
            ),
            (
                format!("{request} AND _timestamp >= {}", start_time + 300_000_000),
                false,
            ),
        ] {
            for sql in [
                format!(
                    "SELECT histogram(_timestamp) AS ts, count(*) AS cnt FROM default \
                     WHERE {filter} GROUP BY ts"
                ),
                format!(
                    "SELECT histogram(_timestamp) AS ts, service, count(*) AS cnt FROM default \
                     WHERE {filter} GROUP BY ts, service"
                ),
            ] {
                let logical_plan = ctx.state().create_logical_plan(&sql).await.unwrap();
                let physical_plan = ctx
                    .state()
                    .create_physical_plan(&logical_plan)
                    .await
                    .unwrap();
                let (_, index) = apply_index_rules(
                    physical_plan,
                    &ctx,
                    &schema,
                    StreamType::Logs,
                    (start_time, end_time),
                    &StreamSearchSettings {
                        index_fields: vec!["service".to_string()],
                        ..Default::default()
                    },
                    &index_on(),
                )
                .unwrap();
                assert_eq!(index.mode.is_some(), kept, "{sql}");
            }
        }
    }

    #[tokio::test]
    async fn test_apply_index_rules_narrower_time_filter_keeps_index_condition() {
        let settings = StreamSearchSettings {
            index_fields: vec!["service".to_string()],
            ..Default::default()
        };
        let (_, index) = plan_with_settings(
            "SELECT count(*) FROM default WHERE service = 'a' \
             AND _timestamp >= 1000000 AND _timestamp < 2000000 AND _timestamp >= 1500000",
            (1_000_000, 2_000_000),
            &settings,
            &index_on(),
        )
        .await;
        assert_eq!(index.mode, None);
        assert!(index.condition.is_some());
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
        ]));
        let ctx = SessionContext::new();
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
