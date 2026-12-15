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

//! What the rule routes answer, and the SQL the UI runs for a rule's counts.

use std::collections::BTreeMap;

use config::{
    meta::{
        alerts::{ConditionGroup, ConditionList},
        pipeline::{
            Pipeline, PipelineKind,
            components::{ConditionParams, Edge, Node, NodeData, PipelineSource},
        },
        stream::{StreamParams, StreamType},
        telemetry_advisor::{LogPattern, RefRole, StreamSample},
        telemetry_advisor_rules::{
            DraftToken, RuleKind, RuleTarget, ValidTarget, advisor_pipeline_condition, describe,
            describe_list, kept_condition,
        },
    },
    utils::{
        sql::quote_identifier,
        time::{day_micros, hour_micros},
    },
};
use infra::table::advisor_rules::Model as Rule;
use serde::Serialize;

/// The name of the realtime pipeline the Advisor creates for one stream's `rows` rules.
pub const ADVISOR_PIPELINE_PREFIX: &str = "advisor-drop-";
/// The preview counts this many days back, the span the sample and the effect view use.
pub const PREVIEW_DAYS: i64 = 7;
/// The effect view compares the week before registering with the last day.
pub const EFFECT_BEFORE_DAYS: i64 = 7;
pub const EFFECT_AFTER_HOURS: i64 = 24;
/// The effect chart spans at most this many days, starting the week before the change.
pub const EFFECT_CHART_DAYS: i64 = 30;
/// Distinct past search texts a `rows` preview reads.
pub const DEPENDENCY_TEXTS: usize = 1_000;

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct RuleView {
    pub id: String,
    pub stream_type: String,
    pub stream_name: String,
    pub kind: String,
    pub condition: Option<ConditionGroup>,
    pub condition_text: Option<String>,
    pub field: Option<String>,
    pub path: String,
    pub state: String,
    pub reported_by_user: bool,
    pub registered_by: Option<String>,
    pub registered_at: Option<i64>,
    /// The pipeline the Advisor wrote the rule into, for its `pipeline` path.
    pub pipeline_id: Option<String>,
    /// The stream was deleted, so the rule has nothing left to measure.
    pub stream_deleted: bool,
}

impl RuleView {
    pub fn from_rule(rule: &Rule) -> Self {
        let condition: Option<ConditionGroup> = rule
            .condition
            .as_deref()
            .and_then(|c| serde_json::from_str(c).ok());
        Self {
            id: rule.id.clone(),
            stream_type: rule.stream_type.clone(),
            stream_name: rule.stream_name.clone(),
            kind: rule.kind.clone(),
            condition_text: condition.as_ref().map(describe),
            condition,
            field: rule.field.clone(),
            path: rule.path.clone(),
            state: rule.state.clone(),
            reported_by_user: rule.reported_by_user,
            registered_by: rule.registered_by.clone(),
            registered_at: rule.registered_at,
            pipeline_id: rule.pipeline_id.clone(),
            stream_deleted: false,
        }
    }
}

/// A search the UI runs on `_search_stream` as an Advisor search, between the two times.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct CountQuery {
    pub sql: String,
    pub start_time: i64,
    pub end_time: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct SnippetView {
    pub sender: String,
    pub yaml: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct CollectorView {
    pub snippets: Vec<SnippetView>,
    pub not_translatable: Option<String>,
    pub keys: BTreeMap<String, String>,
    pub notes: Vec<String>,
}

/// The manual pipeline path; `not_offered` says why a kind has none.
#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct PipelineView {
    pub kept_condition: Option<ConditionGroup>,
    pub kept_text: Option<String>,
    pub vrl: Option<String>,
    pub not_offered: Option<String>,
    /// What the Advisor would write itself; absent when only the manual path is open.
    pub auto: Option<PipelinePlan>,
    /// Why the Advisor does not write the pipeline itself.
    pub auto_blocked: Option<String>,
    /// The condition the Advisor's own pipeline gets for this rule, `NOT (rule)`.
    pub auto_text: Option<String>,
}

/// `create` a pipeline for the stream, or `extend` the Advisor's own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct PipelinePlan {
    pub action: String,
    pub pipeline_id: Option<String>,
    pub pipeline_name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct FleetTargetView {
    pub pipeline: String,
    /// `exclusive`, `shared` or `unresolved`.
    pub class: String,
    pub exporters: Vec<String>,
    pub others: Vec<String>,
    pub has_processor: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct FleetConfigView {
    pub config_id: String,
    pub description: String,
    pub latest_version: i64,
    /// `draft` when the caller's own open draft is the base, else `version`.
    pub base: String,
    /// Why the Advisor will not edit it, such as another user's open draft.
    pub blocked: Option<String>,
    pub targets: Vec<FleetTargetView>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct FleetTargetsView {
    pub available: bool,
    pub reason: Option<String>,
    pub configs: Vec<FleetConfigView>,
}

/// The edited configuration and its diff; `refused` says why the snippet is the way instead.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct FleetDiffView {
    pub config_id: String,
    pub pipeline: String,
    pub base: String,
    pub token: DraftToken,
    pub diff: Option<String>,
    pub refused: Option<String>,
}

#[derive(Clone, Debug, serde::Deserialize, utoipa::IntoParams)]
pub struct FleetTargetsQuery {
    pub kind: RuleKind,
    pub stream_type: StreamType,
    pub stream_name: String,
    /// The preview's rule id, to mark pipelines that already run its processor.
    pub id: String,
}

/// A Fleet rule's place between draft and rollout.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct FleetEffectView {
    pub config_id: String,
    pub pipeline: Option<String>,
    /// `draft_in_fleet`, `draft_discarded`, `published_not_rolled_out`, `rolling_out` or
    /// `rolled_out`.
    pub state: String,
    pub version: Option<i64>,
    pub started_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct DependentObject {
    pub object_kind: String,
    pub object_id: String,
    pub object_name: String,
    pub folder_id: String,
    /// `names_field`, `reads_stream`, `unknown_fields` or `unparsed`.
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct DependentQuery {
    pub text: String,
    pub queries: u64,
}

/// What the rule would take data from; it is always shown and cannot be turned off.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct DependencyView {
    pub window_days: i32,
    pub objects: Vec<DependentObject>,
    /// Objects the caller cannot open, counted.
    pub hidden_objects: usize,
    /// `rows`: objects that read the stream without a rule field.
    pub collapsed_objects: usize,
    pub queries: Vec<DependentQuery>,
    /// Searches that read a stream the caller cannot read, counted.
    pub hidden_queries: u64,
    pub unfiltered_queries: u64,
    pub disjoint_queries: u64,
    pub unparsed_queries: u64,
    /// `rows`: only the most frequent search texts were checked.
    pub queries_truncated: bool,
    /// `rows`: usage carries no search texts, so searches were not checked.
    pub query_texts_missing: bool,
    /// `field`: searches in the window by role, `filter`, `group` and `select`.
    pub field_queries: BTreeMap<String, u64>,
    /// `stream`: searches of the stream in the window.
    pub stream_queries: u64,
    pub not_checked: Vec<String>,
}

/// Stored figures: the stream's volume as of the last run, the field's from the latest sample.
#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct StoredFigures {
    pub volume_measured_at: Option<i64>,
    pub bytes_per_day: f64,
    pub rows_per_day: f64,
    pub sample_at: Option<i64>,
    pub sizes_available: Option<bool>,
    pub field_share: Option<f64>,
    pub field_bytes_per_day: Option<f64>,
    pub field_empty_ratio: Option<f64>,
    pub field_avg_value_bytes: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct PreviewView {
    /// The id "I've applied it" registers, which the snippet's processor already carries.
    pub rule_id: String,
    pub target: RuleTarget,
    pub condition_text: Option<String>,
    pub existing: Option<RuleView>,
    /// `rows`: matched and total rows per day, run by the UI.
    pub count: Option<CountQuery>,
    pub stored: StoredFigures,
    pub dependencies: DependencyView,
    pub collector: CollectorView,
    pub pipeline: PipelineView,
}

#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct EffectView {
    pub rule: RuleView,
    pub fleet: Option<FleetEffectView>,
    /// Absent when the rule's stream was deleted.
    pub measure: Option<EffectMeasure>,
}

/// The UI runs `before` and `after` with the same SQL and derives the state from the two.
#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct EffectMeasure {
    pub before: CountQuery,
    pub after: CountQuery,
    /// The same quantity per day, from the start of the day a week before the change until now.
    pub daily: CountQuery,
    pub stored: StoredFigures,
}

pub struct EffectQueries {
    pub before: CountQuery,
    pub after: CountQuery,
    pub daily: CountQuery,
}

/// One log stream's patterns from its latest sample, with the searches the page runs.
#[derive(Clone, Debug, Default, PartialEq, Serialize, utoipa::ToSchema)]
pub struct PatternsView {
    pub sampled: bool,
    pub sample: Option<StreamSample>,
    /// The stream's rows per day over the preview span; an estimate is a share of them.
    pub total: Option<CountQuery>,
    pub patterns: Vec<PatternView>,
}

/// A stored pattern; its search, filter and rule exist only for an exact condition.
#[derive(Clone, Debug, PartialEq, Serialize, utoipa::ToSchema)]
pub struct PatternView {
    #[serde(flatten)]
    pub pattern: LogPattern,
    pub count: Option<CountQuery>,
    /// The same filter for the Logs page.
    pub logs_filter: Option<String>,
    pub target: Option<RuleTarget>,
}

/// Matched and total rows per day over the preview span.
pub fn count_query(stream: &str, condition_sql: &str, now: i64) -> CountQuery {
    CountQuery {
        sql: format!(
            "SELECT histogram(_timestamp, '1 day') AS day, COUNT(*) AS total, SUM(CASE WHEN {condition_sql} THEN 1 ELSE 0 END) AS matched FROM {} GROUP BY day ORDER BY day",
            quote_identifier(stream)
        ),
        start_time: now - day_micros(PREVIEW_DAYS),
        end_time: now,
    }
}

/// One `match_all` per word only narrows what the index hands the scan; the condition decides.
pub fn pattern_filter(words: &[&str], condition_sql: &str) -> String {
    words
        .iter()
        .map(|word| format!("match_all('{}')", word.replace('\'', "''")))
        .chain([condition_sql.to_string()])
        .collect::<Vec<_>>()
        .join(" AND ")
}

/// Rows matching a pattern's filter per day over the preview span, the span Drop previews.
pub fn pattern_count_query(stream: &str, filter: &str, now: i64) -> CountQuery {
    CountQuery {
        sql: format!(
            "SELECT histogram(_timestamp, '1 day') AS day, COUNT(*) AS matched FROM {} WHERE {filter} GROUP BY day ORDER BY day",
            quote_identifier(stream)
        ),
        start_time: now - day_micros(PREVIEW_DAYS),
        end_time: now,
    }
}

/// The stream's rows per day over the preview span.
pub fn total_query(stream: &str, now: i64) -> CountQuery {
    CountQuery {
        sql: format!(
            "SELECT histogram(_timestamp, '1 day') AS day, COUNT(*) AS total FROM {} GROUP BY day ORDER BY day",
            quote_identifier(stream)
        ),
        start_time: now - day_micros(PREVIEW_DAYS),
        end_time: now,
    }
}

/// The week before registering and the last day, or the time since registering when shorter.
pub fn effect_queries(
    valid: &ValidTarget,
    condition_sql: Option<&str>,
    registered_at: i64,
    now: i64,
) -> EffectQueries {
    let quantity = match (valid.target.kind, condition_sql, &valid.target.field) {
        (RuleKind::Rows, Some(condition), _) => {
            format!("SUM(CASE WHEN {condition} THEN 1 ELSE 0 END)")
        }
        (RuleKind::Field, _, Some(field)) => format!("COUNT({})", quote_identifier(field)),
        _ => "COUNT(*)".to_string(),
    };
    let stream = quote_identifier(&valid.target.stream_name);
    let sql = format!("SELECT COUNT(*) AS total, {quantity} AS quantity FROM {stream}");
    let before = CountQuery {
        sql: sql.clone(),
        start_time: registered_at - day_micros(EFFECT_BEFORE_DAYS),
        end_time: registered_at,
    };
    let after = CountQuery {
        sql,
        start_time: registered_at.max(now - hour_micros(EFFECT_AFTER_HOURS)),
        end_time: now,
    };
    // Starting on a day boundary keeps the first day's bar a whole day.
    let first = before.start_time - before.start_time.rem_euclid(day_micros(1));
    let daily = CountQuery {
        sql: format!(
            "SELECT histogram(_timestamp, '1 day') AS day, COUNT(*) AS total, {quantity} AS quantity FROM {stream} GROUP BY day ORDER BY day"
        ),
        start_time: first,
        end_time: now.min(first + day_micros(EFFECT_CHART_DAYS)),
    };
    EffectQueries {
        before,
        after,
        daily,
    }
}

pub fn pipeline_view(valid: &ValidTarget) -> PipelineView {
    match valid.target.kind {
        RuleKind::Rows => {
            let kept = kept_condition(valid);
            PipelineView {
                kept_text: kept.as_ref().map(describe),
                kept_condition: kept,
                auto_text: advisor_pipeline_condition(None, valid).as_ref().map(describe_list),
                ..Default::default()
            }
        }
        RuleKind::Field => PipelineView {
            vrl: valid
                .target
                .field
                .as_ref()
                .map(|f| format!("del(.{})", vrl_path(f))),
            ..Default::default()
        },
        RuleKind::Stream => PipelineView {
            not_offered: Some(
                "A pipeline runs after ingest has parsed and metered the data, so it cannot stop a stream; drop it at the sender."
                    .to_string(),
            ),
            ..Default::default()
        },
    }
}

/// One id per stream, so two first rules applied at once collide on the key instead of making two
/// pipelines.
pub fn advisor_pipeline_id(org: &str, stream: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("{org}\n{stream}"));
    let hex: String = digest.iter().take(16).map(|b| format!("{b:02x}")).collect();
    format!("{ADVISOR_PIPELINE_PREFIX}{hex}")
}

/// Source stream, one condition, the same stream: the only shape the Advisor writes or extends.
pub fn advisor_pipeline(id: &str, org: &str, stream: &str, condition: ConditionList) -> Pipeline {
    let params = || NodeData::Stream(StreamParams::new(org, stream, StreamType::Logs));
    let nodes = vec![
        Node::new("advisor-source".into(), params(), 0.0, 0.0, "input".into()),
        Node::new(
            "advisor-keep".into(),
            NodeData::Condition(ConditionParams::V1 {
                conditions: condition,
            }),
            0.0,
            150.0,
            "default".into(),
        ),
        Node::new(
            "advisor-destination".into(),
            params(),
            0.0,
            300.0,
            "output".into(),
        ),
    ];
    let edges = vec![
        Edge::new("advisor-source".into(), "advisor-keep".into()),
        Edge::new("advisor-keep".into(), "advisor-destination".into()),
    ];
    Pipeline {
        id: id.to_string(),
        version: 0,
        enabled: true,
        org: org.to_string(),
        name: format!("{ADVISOR_PIPELINE_PREFIX}{stream}"),
        description:
            "Created by the Telemetry Advisor: keeps the records its drop rules do not drop."
                .to_string(),
        source: PipelineSource::default(),
        kind: PipelineKind::User,
        nodes,
        edges,
    }
}

/// The condition of a pipeline that still has the Advisor's shape; `None` once a user changed it.
pub fn advisor_condition(pipeline: &Pipeline, org: &str, stream: &str) -> Option<ConditionList> {
    let is_stream = |node: &Node| {
        matches!(&node.data, NodeData::Stream(p)
            if p.stream_name == stream && p.stream_type == StreamType::Logs
                && (p.org_id.is_empty() || p.org_id == org))
    };
    let [source, keep, destination] = pipeline.nodes.as_slice() else {
        return None;
    };
    let NodeData::Condition(ConditionParams::V1 { conditions }) = &keep.data else {
        return None;
    };
    let wired = |from: &Node, to: &Node| {
        pipeline
            .edges
            .iter()
            .any(|e| e.source == from.id && e.target == to.id)
    };
    let groups_only = matches!(conditions, ConditionList::AndNode { and }
        if and.iter().all(|c| matches!(c, ConditionList::NotNode { .. })));
    (pipeline.edges.len() == 2
        && is_stream(source)
        && is_stream(destination)
        && !keep.is_disabled
        && wired(source, keep)
        && wired(keep, destination)
        && groups_only)
        .then(|| conditions.clone())
}

/// Searches that filter, group or select `field`; pattern and term markers already have `Filter`.
pub fn field_queries(
    refs: Vec<(String, RefRole, i64, u64)>,
    full_text: &[String],
    field: &str,
) -> BTreeMap<String, u64> {
    let mut out = BTreeMap::new();
    for (name, role, _, queries) in super::read::expand_match_all(refs, full_text) {
        let role = match role {
            RefRole::Filter => "filter",
            RefRole::Group => "group",
            RefRole::Select => "select",
            _ => continue,
        };
        if name == field {
            *out.entry(role.to_string()).or_default() += queries;
        }
    }
    out
}

/// Searches that read the stream, including those whose text did not parse.
pub fn stream_queries(refs: &[(String, RefRole, i64, u64)]) -> u64 {
    refs.iter()
        .filter(|(_, role, ..)| matches!(role, RefRole::Stream | RefRole::Unparsed))
        .map(|(_, _, _, queries)| queries)
        .sum()
}

/// A rule id names a collector processor, so it is the 27 letters and digits of a KSUID.
pub fn is_rule_id(id: &str) -> bool {
    id.len() == 27 && id.chars().all(|c| c.is_ascii_alphanumeric())
}

fn vrl_path(field: &str) -> String {
    if field.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        field.to_string()
    } else {
        format!("\"{}\"", field.replace('\\', "\\\\").replace('"', "\\\""))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use arrow_schema::{DataType, Field, Schema};
    use config::meta::{
        alerts::{ConditionItem, ConditionItemCondition, LogicalOperator, Operator},
        stream::StreamType,
        telemetry_advisor_rules::{quoted_literal, validate_target},
    };
    use serde_json::{Map, Value, json};

    use super::*;
    use crate::alerts::ConditionGroupExt;

    fn term(column: &str, operator: Operator, value: Value) -> ConditionItem {
        ConditionItem::Condition(ConditionItemCondition {
            column: column.into(),
            operator,
            value,
            ignore_case: None,
            case_insensitive: None,
            logical_operator: LogicalOperator::And,
        })
    }

    fn rows(conditions: Vec<ConditionItem>) -> ValidTarget {
        validate_target(
            "acme",
            &RuleTarget {
                kind: RuleKind::Rows,
                stream_type: StreamType::Logs,
                stream_name: "app".into(),
                condition: Some(ConditionGroup {
                    filter_type: "group".into(),
                    logical_operator: LogicalOperator::And,
                    conditions,
                }),
                field: None,
            },
        )
        .unwrap()
    }

    fn record(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }

    fn schema() -> Arc<Schema> {
        Arc::new(Schema::new(vec![
            Field::new("level", DataType::Utf8, true),
            Field::new("code", DataType::Int64, true),
            Field::new("body", DataType::Utf8, true),
        ]))
    }

    #[test]
    fn the_pipeline_keeps_every_record_the_rule_does_not_drop() {
        let cases = [
            term("level", Operator::EqualTo, json!("debug")),
            term("level", Operator::In, json!(["debug", "trace"])),
            term("body", Operator::Contains, json!("timeout")),
            term("level", Operator::NotEqualTo, json!("info")),
            term("code", Operator::GreaterThanEquals, json!(500)),
            term("level", Operator::IsNull, json!(null)),
            term("body", Operator::ReMatch, json!("^x")),
            term("level", Operator::NotIn, json!(["info"])),
            term("body", Operator::NotContains, json!("20")),
            term("body", Operator::Contains, json!(42)),
        ];
        let records = [
            json!({}),
            json!({"level": null, "code": null, "body": null}),
            json!({"level": "debug", "code": 500, "body": "a timeout here"}),
            json!({"level": "trace", "code": 200, "body": "ok"}),
            json!({"level": "info", "code": 404, "body": "fine"}),
            json!({"level": 0, "code": "x", "body": 200}),
            json!({"level": false, "code": "y", "body": true}),
            json!({"level": "warn", "body": "x42"}),
        ];
        for item in cases {
            let rule = rows(vec![item]);
            let drops = rule.target.condition.clone().unwrap();
            let Some(keeps) = kept_condition(&rule) else {
                assert_eq!(
                    describe(&drops),
                    "code >= 500",
                    "only a range test is withheld"
                );
                continue;
            };
            for r in &records {
                let r = record(r.clone());
                let dropped = drops.evaluate(&r);
                assert_eq!(
                    keeps.evaluate(&r),
                    !dropped,
                    "{} on {r:?}",
                    describe(&drops)
                );
            }
        }
    }

    #[test]
    fn a_record_without_the_field_is_kept_by_the_pipeline() {
        let rule = rows(vec![term("level", Operator::EqualTo, json!("debug"))]);
        let keeps = kept_condition(&rule).unwrap();
        assert!(keeps.evaluate(&record(json!({}))));
        assert!(keeps.evaluate(&record(json!({"level": null}))));
        assert!(keeps.evaluate(&record(json!({"level": "info"}))));
        assert!(!keeps.evaluate(&record(json!({"level": "debug"}))));
    }

    #[tokio::test]
    async fn the_count_and_effect_sql_use_the_pipeline_condition_sql() {
        let rule = rows(vec![
            term("level", Operator::EqualTo, json!("debug")),
            term("code", Operator::In, json!([500, 404])),
        ]);
        let condition = rule
            .target
            .condition
            .as_ref()
            .unwrap()
            .to_sql(&schema())
            .await
            .unwrap();
        let count = count_query("app", &condition, 1_000_000_000_000);
        assert!(count.sql.contains("SUM(CASE WHEN ("), "{}", count.sql);
        assert!(count.sql.contains("\"level\" = 'debug'"), "{}", count.sql);
        assert!(
            count
                .sql
                .ends_with("FROM \"app\" GROUP BY day ORDER BY day")
        );
        assert_eq!(count.end_time - count.start_time, day_micros(PREVIEW_DAYS));
        let now = 100 * day_micros(1);
        let registered = now - hour_micros(2);
        let EffectQueries {
            before,
            after,
            daily,
        } = effect_queries(&rule, Some(&condition), registered, now);
        assert_eq!(before.sql, after.sql);
        assert!(daily.sql.contains("AS quantity FROM \"app\" GROUP BY day"));
        assert_eq!(
            (daily.start_time, daily.end_time),
            (now - day_micros(8), now)
        );
        assert_eq!(
            (before.start_time, before.end_time),
            (registered - day_micros(7), registered)
        );
        assert_eq!((after.start_time, after.end_time), (registered, now));
        let after = effect_queries(&rule, Some(&condition), now - day_micros(3), now).after;
        assert_eq!(after.start_time, now - hour_micros(24));
        let old = effect_queries(&rule, Some(&condition), now - day_micros(60), now);
        assert_eq!(old.daily.start_time, now - day_micros(67));
        assert_eq!(old.daily.end_time, now - day_micros(37));
        assert_eq!(old.after.end_time, now);
    }

    #[tokio::test]
    async fn a_pattern_count_adds_one_match_all_per_word_before_the_rule_regex() {
        let target = config::meta::telemetry_advisor_rules::pattern_target(
            "app",
            "body",
            r"(?s)^\s*it's\s+.*?\s+ms\s*$",
        );
        let valid = validate_target("acme", &target).unwrap();
        let condition = valid
            .target
            .condition
            .as_ref()
            .unwrap()
            .to_sql(&schema())
            .await
            .unwrap();
        assert!(condition.contains("regexp_like("), "{condition}");
        let filter = pattern_filter(&["it's", "ms"], &condition);
        assert_eq!(
            filter,
            format!("match_all('it''s') AND match_all('ms') AND {condition}")
        );
        let count = pattern_count_query("app", &filter, 10 * day_micros(1));
        assert_eq!(
            count.sql,
            format!(
                "SELECT histogram(_timestamp, '1 day') AS day, COUNT(*) AS matched FROM \"app\" WHERE {filter} GROUP BY day ORDER BY day"
            )
        );
        assert_eq!(count.end_time - count.start_time, day_micros(PREVIEW_DAYS));
        assert_eq!(pattern_filter(&[], &condition), condition);
        let total = total_query("app", 10 * day_micros(1));
        assert_eq!(
            (total.start_time, total.end_time),
            (count.start_time, count.end_time)
        );
    }

    #[test]
    fn a_field_rule_counts_rows_holding_the_field() {
        let field = validate_target(
            "acme",
            &RuleTarget {
                kind: RuleKind::Field,
                stream_type: StreamType::Logs,
                stream_name: "app".into(),
                condition: None,
                field: Some("request.headers".into()),
            },
        )
        .unwrap();
        let before = effect_queries(&field, None, 10, 20).before;
        assert_eq!(
            before.sql,
            "SELECT COUNT(*) AS total, COUNT(\"request.headers\") AS quantity FROM \"app\""
        );
        assert_eq!(
            pipeline_view(&field).vrl.as_deref(),
            Some("del(.\"request.headers\")")
        );
    }

    #[test]
    fn a_rule_id_is_a_ksuid() {
        assert!(is_rule_id(&config::ider::uuid()));
        assert!(!is_rule_id("r1"));
        assert!(!is_rule_id("abcdefghijklmnopqrstuvwxy-1"));
    }

    #[test]
    fn the_advisor_pipeline_keeps_what_no_rule_drops_and_is_recognised_until_changed() {
        use crate::alerts::ConditionExt;
        let debug = rows(vec![term("level", Operator::EqualTo, json!("debug"))]);
        let timeout = rows(vec![term("body", Operator::Contains, json!("timeout"))]);
        let one = advisor_pipeline_condition(None, &debug).unwrap();
        let two = advisor_pipeline_condition(Some(&one), &timeout).unwrap();
        assert_eq!(
            describe_list(&two),
            "NOT (level = 'debug') AND NOT (body contains 'timeout')"
        );
        let id = advisor_pipeline_id("acme", "app");
        assert_eq!(id, advisor_pipeline_id("acme", "app"));
        assert_ne!(id, advisor_pipeline_id("acme", "app2"));
        let mut pipeline = advisor_pipeline(&id, "acme", "app", two.clone());
        pipeline.validate().unwrap();
        assert_eq!(pipeline.name, "advisor-drop-app");
        assert_eq!(
            advisor_condition(&pipeline, "acme", "app"),
            Some(two.clone())
        );
        for (record, kept) in [
            (json!({}), true),
            (json!({"level": "info", "body": "ok"}), true),
            (json!({"level": "debug", "body": "ok"}), false),
            (json!({"level": "info", "body": "a timeout"}), false),
            (json!({"body": "a timeout"}), false),
            (json!({"level": 7, "body": 200}), true),
        ] {
            assert_eq!(two.evaluate(&record_of(record.clone())), kept, "{record}");
        }
        assert_eq!(advisor_condition(&pipeline, "acme", "other"), None);
        pipeline.nodes[1].is_disabled = true;
        assert_eq!(advisor_condition(&pipeline, "acme", "app"), None);
        pipeline.nodes[1].is_disabled = false;
        pipeline.edges.push(Edge::new(
            "advisor-source".into(),
            "advisor-destination".into(),
        ));
        assert_eq!(advisor_condition(&pipeline, "acme", "app"), None);
    }

    #[test]
    fn a_value_of_another_type_is_kept_as_the_rule_skips_it() {
        use crate::alerts::ConditionExt;
        let rule = rows(vec![term("body", Operator::Contains, json!("timeout"))]);
        let drops = rule.target.condition.clone().unwrap();
        let keeps = advisor_pipeline_condition(None, &rule).unwrap();
        let record = record_of(json!({"body": 200}));
        assert!(!drops.evaluate(&record));
        assert!(
            keeps.evaluate(&record),
            "the rule skips it, so the pipeline keeps it"
        );
        let rule = rows(vec![term("level", Operator::EqualTo, json!("debug"))]);
        let keeps = advisor_pipeline_condition(None, &rule).unwrap();
        for level in [json!(0), json!(false)] {
            assert!(
                keeps.evaluate(&record_of(json!({ "level": level }))),
                "{level}"
            );
        }
        assert!(!keeps.evaluate(&record_of(json!({"level": "debug"}))));
    }

    #[test]
    fn a_number_is_compared_as_the_text_the_preview_reads() {
        use crate::alerts::ConditionExt;
        let keeps = |op, value| {
            advisor_pipeline_condition(None, &rows(vec![term("body", op, value)])).unwrap()
        };
        let number = record_of(json!({"body": 200}));
        assert!(
            keeps(Operator::NotContains, json!("20")).evaluate(&number),
            "\"200\" contains 20"
        );
        assert!(!keeps(Operator::Contains, json!("20")).evaluate(&number));
        assert!(keeps(Operator::ReMatch, json!("^x")).evaluate(&number));
        for literal in [json!(42), json!("42")] {
            let rule = keeps(Operator::Contains, literal.clone());
            assert!(
                rule.evaluate(&record_of(json!({"body": "ok"}))),
                "{literal}"
            );
            assert!(
                !rule.evaluate(&record_of(json!({"body": "x42"}))),
                "{literal}"
            );
        }
    }

    #[test]
    fn a_case_insensitive_rule_folds_a_boolean_as_the_preview_does() {
        use crate::alerts::ConditionExt;
        let folded = |op, value| {
            let mut item = term("body", op, json!(value));
            if let ConditionItem::Condition(c) = &mut item {
                c.case_insensitive = Some(true);
            }
            advisor_pipeline_condition(None, &rows(vec![item])).unwrap()
        };
        let raw = record_of(json!({"body": true}));
        assert!(folded(Operator::NotContains, "TR").evaluate(&raw));
        assert!(!folded(Operator::Contains, "TR").evaluate(&raw));
        assert!(!folded(Operator::EqualTo, "TRUE").evaluate(&raw));
        assert!(folded(Operator::NotEqualTo, "TRUE").evaluate(&raw));
        assert!(!folded(Operator::In, "TRUE").evaluate(&raw));
        assert!(folded(Operator::NotIn, "TRUE").evaluate(&raw));
    }

    #[test]
    fn a_value_with_an_outer_double_quote_is_not_written_by_the_advisor() {
        let quoted = rows(vec![term("body", Operator::Contains, json!("\""))]);
        assert_eq!(quoted_literal(&quoted), Some("\""));
        let inner = rows(vec![term(
            "body",
            Operator::Contains,
            json!("say \"hi\" now"),
        )]);
        assert_eq!(quoted_literal(&inner), None);
    }

    #[test]
    fn a_field_filtered_only_by_like_still_counts_and_pattern_markers_add_nothing() {
        let refs = vec![
            ("msg".to_string(), RefRole::Filter, 1, 3),
            ("msg".to_string(), RefRole::LikeSubstring, 1, 3),
            ("msg".to_string(), RefRole::IlikeSubstring, 1, 2),
            ("msg".to_string(), RefRole::FullTextTerm, 1, 3),
            ("msg".to_string(), RefRole::MatchAllTerm, 1, 2),
            (String::new(), RefRole::PatternCoverage, 1, 7),
            ("msg".to_string(), RefRole::PatternCoverage, 1, 7),
            (String::new(), RefRole::Stream, 1, 5),
        ];
        assert_eq!(
            field_queries(refs.clone(), &[], "msg"),
            BTreeMap::from([("filter".to_string(), 3)])
        );
        assert!(field_queries(refs.clone(), &[], "").is_empty());
        assert_eq!(stream_queries(&refs), 5);
    }

    fn record_of(value: Value) -> Map<String, Value> {
        value.as_object().unwrap().clone()
    }
}
