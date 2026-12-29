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
        alerts::{ConditionGroup, ConditionItem, LogicalOperator},
        function::Transform,
        pipeline::{
            Pipeline, PipelineDependencyItem, PipelineKind,
            components::{ConditionParams, Edge, FunctionParams, Node, NodeData, PipelineSource},
        },
        stream::{StreamParams, StreamType},
        telemetry_advisor::{LogPattern, RefRole, StreamSample},
        telemetry_advisor_rules::{
            DraftToken, RuleKind, RuleTarget, ValidTarget, advisor_pipeline_condition, describe,
            kept_condition,
        },
    },
    utils::{
        sql::quote_identifier,
        time::{day_micros, hour_micros},
    },
};
use infra::table::advisor_rules::{Model as Rule, PENDING};
use serde::Serialize;

/// The name of the realtime pipeline the Advisor creates for one stream's drop rules.
pub const ADVISOR_PIPELINE_PREFIX: &str = "advisor-drop-";
/// The saved VRL function the Advisor's pipeline runs to delete one stream's dropped fields.
pub const ADVISOR_FUNCTION_PREFIX: &str = "advisor_drop_fields_";
/// The preview counts this many days back, the span the sample and the effect view use.
pub const PREVIEW_DAYS: i64 = 7;
/// The effect view compares the week before registering with the last day.
pub const EFFECT_BEFORE_DAYS: i64 = 7;
pub const EFFECT_AFTER_HOURS: i64 = 24;
/// The effect chart spans at most this many days, starting the week before the change.
pub const EFFECT_CHART_DAYS: i64 = 30;
/// Distinct past search texts a `rows` preview reads.
pub const DEPENDENCY_TEXTS: usize = 1_000;

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct RuleView {
    pub id: String,
    pub stream_type: String,
    pub stream_name: String,
    pub kind: String,
    pub condition: Option<ConditionGroup>,
    pub condition_text: Option<String>,
    pub field: Option<String>,
    /// The labels an `aggregation` rule merges away.
    pub labels: Vec<String>,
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
        let (field, labels) = rule.kind.parse().map_or_else(
            |_| (rule.field.clone(), Vec::new()),
            |kind| RuleTarget::read_field(kind, rule.field.as_deref()),
        );
        Self {
            id: rule.id.clone(),
            stream_type: rule.stream_type.clone(),
            stream_name: rule.stream_name.clone(),
            kind: rule.kind.clone(),
            condition_text: condition.as_ref().map(describe),
            condition,
            field,
            labels,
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
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct CountQuery {
    pub sql: String,
    pub start_time: i64,
    pub end_time: i64,
    /// SQL that is true for a row the rule drops; only the rows preview sets it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub filter: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct SnippetView {
    pub sender: String,
    pub yaml: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct CollectorView {
    pub snippets: Vec<SnippetView>,
    pub not_translatable: Option<String>,
    pub keys: BTreeMap<String, String>,
    pub notes: Vec<String>,
}

/// The manual pipeline path; `not_offered` says why a kind has none.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct PipelineView {
    pub kept_condition: Option<ConditionGroup>,
    pub kept_text: Option<String>,
    pub vrl: Option<String>,
    pub not_offered: Option<String>,
    /// What the Advisor would write itself; absent when only the manual path is open.
    pub auto: Option<PipelinePlan>,
    /// Why the Advisor does not write the pipeline itself.
    pub auto_blocked: Option<String>,
}

/// `create` a pipeline for the stream, or `extend` the Advisor's own.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct PipelinePlan {
    pub action: String,
    pub pipeline_id: Option<String>,
    pub pipeline_name: String,
    /// The function a `field` rule's line goes into, which the pipeline runs.
    pub function_name: Option<String>,
}

/// The Advisor's nodes in its pipeline: a keep condition, then a drop-fields function.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct AdvisorShape {
    pub condition: Option<ConditionGroup>,
    pub function: Option<String>,
}

/// What the Advisor can write for the stream's `rows` and `field` rules: a new pipeline or its own.
#[derive(Debug)]
pub enum PipelineSlot {
    Create,
    Extend(Box<Pipeline>, AdvisorShape),
    Blocked(String),
}

/// What turning a rule off does to the Advisor's pipeline.
#[derive(Debug, PartialEq)]
pub enum PipelineUndo {
    /// The pipeline does not drop by the rule, so there is nothing to undo.
    Nothing,
    /// The user has to take the rule out by hand, and why.
    Refused(String),
    Remove(Box<PipelineRemoval>),
}

/// The Advisor's pipeline without one rule; an empty `after` means the rule was the last one.
#[derive(Debug, PartialEq)]
pub struct PipelineRemoval {
    pub pipeline: Pipeline,
    pub before: AdvisorShape,
    pub after: AdvisorShape,
    /// A `field` rule: the fields the function still deletes.
    pub fields: Option<Vec<String>>,
}

/// What stopping a rule changed besides removing it from the list.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case", tag = "outcome")]
pub enum StopView {
    /// Nothing else: the user applied the rule by hand, or it was already undone.
    RecordOnly,
    PipelineChanged,
    /// The rule was in the caller's unpublished Fleet draft only.
    DraftChanged {
        config_id: String,
    },
    /// Collectors keep dropping until the user rolls this version out.
    VersionPublished {
        config_id: String,
        version: i64,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FleetTargetView {
    pub pipeline: String,
    /// `exclusive`, `shared` or `unresolved`.
    pub class: String,
    pub exporters: Vec<String>,
    pub others: Vec<String>,
    pub has_processor: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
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

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
pub struct FleetTargetsView {
    pub available: bool,
    pub reason: Option<String>,
    pub configs: Vec<FleetConfigView>,
}

/// The edited configuration and its diff; `refused` says why the snippet is the way instead.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FleetDiffView {
    pub config_id: String,
    pub pipeline: String,
    pub base: String,
    pub token: DraftToken,
    pub diff: Option<String>,
    pub refused: Option<String>,
}

#[derive(Clone, Debug, serde::Deserialize)]
pub struct FleetTargetsQuery {
    pub kind: RuleKind,
    pub stream_type: StreamType,
    pub stream_name: String,
    /// The preview's rule id, to mark pipelines that already run its processor.
    pub id: String,
}

/// A Fleet rule's place between draft and rollout.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct FleetEffectView {
    pub config_id: String,
    pub pipeline: Option<String>,
    /// `draft_in_fleet`, `draft_discarded`, `incomplete`, `published_not_rolled_out`,
    /// `rolling_out` or `rolled_out`.
    pub state: String,
    pub version: Option<i64>,
    pub started_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DependentObject {
    pub object_kind: String,
    pub object_id: String,
    pub object_name: String,
    pub folder_id: String,
    /// `names_field`, `reads_stream`, `unknown_fields` or `unparsed`.
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct DependentQuery {
    pub text: String,
    pub queries: u64,
}

/// What the rule would take data from; it is always shown and cannot be turned off.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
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
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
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

#[derive(Clone, Debug, PartialEq, Serialize)]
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

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct EffectView {
    pub rule: RuleView,
    pub fleet: Option<FleetEffectView>,
    /// Absent when the rule's stream was deleted.
    pub measure: Option<EffectMeasure>,
}

/// The UI runs `before` and `after` with the same SQL and derives the state from the two.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct EffectMeasure {
    pub before: CountQuery,
    pub after: CountQuery,
    /// The same quantity per day, from the start of the day a week before the change until now.
    pub daily: CountQuery,
    pub stored: StoredFigures,
    /// Only for an `aggregation` rule.
    pub drops: Option<DropsView>,
}

/// How to count the points the Collector of a merge rule dropped; no count is not a count of 0.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum DropsView {
    /// No Collector sent this telemetry to the org.
    NotSent,
    /// The streams the caller cannot read.
    NotReadable { streams: Vec<String> },
    Query {
        /// The merge processors each Collector runs, per start of the Collector.
        processors: CountQuery,
        /// The points it counted, per start and error; absent until some Collector counted one.
        points: Option<CountQuery>,
        /// The rule's own processor in the first search.
        processor: String,
    },
}

pub struct EffectQueries {
    pub before: CountQuery,
    pub after: CountQuery,
    pub daily: CountQuery,
}

/// One log stream's patterns from its latest sample, with the searches the page runs.
#[derive(Clone, Debug, Default, PartialEq, Serialize)]
pub struct PatternsView {
    pub sampled: bool,
    pub sample: Option<StreamSample>,
    /// The stream's rows per day over the preview span; an estimate is a share of them.
    pub total: Option<CountQuery>,
    pub patterns: Vec<PatternView>,
}

/// A stored pattern with an exact condition, with its count search and rule.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct PatternView {
    #[serde(flatten)]
    pub pattern: LogPattern,
    pub count: CountQuery,
    /// The same filter for the Logs page.
    pub logs_filter: String,
    pub target: RuleTarget,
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
        filter: Some(condition_sql.to_string()),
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
        filter: None,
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
        filter: None,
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
        (RuleKind::Aggregation, ..) => {
            let carried: Vec<String> = valid
                .target
                .labels
                .iter()
                .map(|label| format!("COALESCE({}, '') <> ''", quote_identifier(label)))
                .collect();
            format!("SUM(CASE WHEN {} THEN 1 ELSE 0 END)", carried.join(" OR "))
        }
        _ => "COUNT(*)".to_string(),
    };
    // A merge is judged by its labels leaving, and shown by the rows it leaves.
    let daily_quantity = match valid.target.kind {
        RuleKind::Aggregation => "COUNT(*)",
        _ => quantity.as_str(),
    };
    let stream = quote_identifier(&valid.target.stream_name);
    let sql = format!("SELECT COUNT(*) AS total, {quantity} AS quantity FROM {stream}");
    let before = CountQuery {
        sql: sql.clone(),
        start_time: registered_at - day_micros(EFFECT_BEFORE_DAYS),
        end_time: registered_at,
        filter: None,
    };
    let after = CountQuery {
        sql,
        start_time: registered_at.max(now - hour_micros(EFFECT_AFTER_HOURS)),
        end_time: now,
        filter: None,
    };
    // Starting on a day boundary keeps the first day's bar a whole day.
    let first = before.start_time - before.start_time.rem_euclid(day_micros(1));
    let daily = CountQuery {
        sql: format!(
            "SELECT histogram(_timestamp, '1 day') AS day, COUNT(*) AS total, {daily_quantity} AS quantity FROM {stream} GROUP BY day ORDER BY day"
        ),
        start_time: first,
        end_time: now.min(first + day_micros(EFFECT_CHART_DAYS)),
        filter: None,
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
        RuleKind::Aggregation => PipelineView {
            not_offered: Some("A pipeline cannot aggregate a counter; do it at the sender.".to_string()),
            ..Default::default()
        },
    }
}

/// One id per stream, so two first rules applied at once collide on the key instead of making two
/// pipelines.
pub fn advisor_pipeline_id(org: &str, stream: &str) -> String {
    format!("{ADVISOR_PIPELINE_PREFIX}{}", stream_hash(org, stream))
}

/// One function per stream; a stream name with a character a function name cannot hold is hashed.
pub fn advisor_function_name(org: &str, stream: &str) -> String {
    if stream
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        format!("{ADVISOR_FUNCTION_PREFIX}{stream}")
    } else {
        format!("{ADVISOR_FUNCTION_PREFIX}{}", stream_hash(org, stream))
    }
}

/// The function body deleting `fields`, one `del` line each, in the order given.
pub fn drop_fields_vrl(fields: &[String]) -> String {
    fields
        .iter()
        .map(|f| format!("del(.{})", vrl_path(f)))
        .collect::<Vec<_>>()
        .join("\n")
}

/// The fields of a body the Advisor wrote; `None` once any line is not one of its `del` lines.
pub fn drop_fields_of(body: &str) -> Option<Vec<String>> {
    // The function save appends " \n ." to a VRL body lacking a trailing ".".
    let body = body.trim_end_matches(|c: char| c.is_whitespace() || c == '.');
    let mut fields = Vec::new();
    for line in body.lines().map(str::trim).filter(|l| !l.is_empty()) {
        let field = del_field(line)?;
        if !fields.contains(&field) {
            fields.push(field);
        }
    }
    (!fields.is_empty()).then_some(fields)
}

/// Source stream, then a keep condition and a drop-fields function as `shape` has them, then the
/// same stream: the only shape the Advisor writes or extends.
pub fn advisor_pipeline(id: &str, org: &str, stream: &str, shape: &AdvisorShape) -> Pipeline {
    let params = || NodeData::Stream(StreamParams::new(org, stream, StreamType::Logs));
    let mut nodes = vec![Node::new(
        "advisor-source".into(),
        params(),
        0.0,
        0.0,
        "input".into(),
    )];
    let below = |nodes: &Vec<Node>| 150.0 * nodes.len() as f32;
    if let Some(conditions) = &shape.condition {
        nodes.push(Node::new(
            "advisor-keep".into(),
            NodeData::Condition(ConditionParams::V2 {
                conditions: conditions.clone(),
            }),
            0.0,
            below(&nodes),
            "default".into(),
        ));
    }
    if let Some(name) = &shape.function {
        nodes.push(Node::new(
            "advisor-drop-fields".into(),
            NodeData::Function(FunctionParams {
                name: name.clone(),
                after_flatten: true,
                num_args: 0,
                raw_fn: None,
            }),
            0.0,
            below(&nodes),
            "default".into(),
        ));
    }
    nodes.push(Node::new(
        "advisor-destination".into(),
        params(),
        0.0,
        below(&nodes),
        "output".into(),
    ));
    let edges = nodes
        .windows(2)
        .map(|pair| Edge::new(pair[0].id.clone(), pair[1].id.clone()))
        .collect();
    Pipeline {
        id: id.to_string(),
        version: 0,
        enabled: true,
        org: org.to_string(),
        name: format!("{ADVISOR_PIPELINE_PREFIX}{stream}"),
        description:
            "Created by the Telemetry Advisor: keeps the records and fields its drop rules do not drop."
                .to_string(),
        source: PipelineSource::default(),
        kind: PipelineKind::User,
        nodes,
        edges,
    }
}

/// The nodes of a pipeline that still has the Advisor's shape; `None` once a user changed it.
pub fn advisor_shape(pipeline: &Pipeline, org: &str, stream: &str) -> Option<AdvisorShape> {
    let is_stream = |node: &Node| {
        matches!(&node.data, NodeData::Stream(p)
            if p.stream_name == stream && p.stream_type == StreamType::Logs
                && (p.org_id.is_empty() || p.org_id == org))
    };
    let nodes = pipeline.nodes.as_slice();
    let (source, rest) = nodes.split_first()?;
    let (destination, middle) = rest.split_last()?;
    if middle.is_empty() || !is_stream(source) || !is_stream(destination) {
        return None;
    }
    let chained = pipeline.edges.len() == nodes.len() - 1
        && nodes.windows(2).all(|pair| {
            pipeline
                .edges
                .iter()
                .any(|e| e.source == pair[0].id && e.target == pair[1].id)
        });
    if !chained {
        return None;
    }
    let mut shape = AdvisorShape::default();
    for node in middle {
        if node.is_disabled {
            return None;
        }
        match &node.data {
            NodeData::Condition(ConditionParams::V2 { conditions })
                if shape.condition.is_none() && shape.function.is_none() =>
            {
                let groups_only = conditions.conditions.iter().all(|c| {
                    matches!(c, ConditionItem::Group { logical_operator, .. }
                        if *logical_operator == LogicalOperator::And)
                });
                if !groups_only {
                    return None;
                }
                shape.condition = Some(conditions.clone());
            }
            NodeData::Function(f)
                if shape.function.is_none()
                    && f.after_flatten
                    && f.name == advisor_function_name(org, stream) =>
            {
                shape.function = Some(f.name.clone());
            }
            _ => return None,
        }
    }
    Some(shape)
}

/// The slot `stored`, the stream's user pipeline, leaves; `change` is what the user adds by hand.
pub fn slot_of(stored: Option<Pipeline>, org: &str, stream: &str, change: &str) -> PipelineSlot {
    let Some(pipeline) = stored else {
        return PipelineSlot::Create;
    };
    let name = &pipeline.name;
    if pipeline.id != advisor_pipeline_id(org, stream) {
        return PipelineSlot::Blocked(format!(
            "the stream already has the pipeline {name}; add the {change} to it by hand"
        ));
    }
    if !pipeline.enabled {
        return PipelineSlot::Blocked(format!(
            "the Advisor's pipeline {name} is paused; resume it in Pipelines, or add the {change} by hand"
        ));
    }
    match advisor_shape(&pipeline, org, stream) {
        Some(shape) => PipelineSlot::Extend(Box::new(pipeline), shape),
        None => PipelineSlot::Blocked(format!(
            "the Advisor's pipeline {name} was changed by hand, so the Advisor no longer edits it"
        )),
    }
}

/// Why the Advisor leaves `function` alone: a pipeline other than `own_id` runs it too.
/// Other pipelines are not named, as the caller may lack the right to see them.
pub fn shared_function_refusal(
    function: &str,
    used_by: &[PipelineDependencyItem],
    own_id: &str,
    by_hand: &str,
) -> Option<String> {
    used_by.iter().any(|p| p.id != own_id).then(|| {
        format!(
            "the function {function} is also used by another pipeline, which a change would affect; {by_hand}"
        )
    })
}

/// How to take the rule out of `stored`, the stream's user pipeline; `function` is the stream's
/// drop-fields function.
pub fn pipeline_undo(
    stored: Option<Pipeline>,
    function: Option<&Transform>,
    org: &str,
    valid: &ValidTarget,
) -> PipelineUndo {
    let stream = valid.target.stream_name.as_str();
    let Some(pipeline) = stored.filter(|p| p.id == advisor_pipeline_id(org, stream)) else {
        return PipelineUndo::Nothing;
    };
    if !drops_by(&pipeline, function, org, valid) {
        return PipelineUndo::Nothing;
    }
    let name = &pipeline.name;
    if !pipeline.enabled {
        return PipelineUndo::Refused(format!(
            "the Advisor's pipeline {name} is paused; resume it, or remove the rule from it by hand, then turn the rule off again"
        ));
    }
    let rule = pipeline_group(valid);
    let as_written = |shape: &AdvisorShape| {
        valid.target.kind != RuleKind::Rows
            || shape
                .condition
                .as_ref()
                .zip(rule.as_ref())
                .is_some_and(|(group, rule)| group.conditions.contains(rule))
    };
    let Some(before) = advisor_shape(&pipeline, org, stream).filter(as_written) else {
        return PipelineUndo::Refused(format!(
            "the Advisor's pipeline {name} was changed by hand, so the Advisor no longer edits it; remove the rule from it by hand, then turn the rule off again"
        ));
    };
    let mut after = before.clone();
    let mut fields = None;
    if let Some(field) = &valid.target.field {
        let Some(mut left) = function
            .filter(|f| f.is_vrl())
            .and_then(|f| drop_fields_of(&f.function))
        else {
            return PipelineUndo::Refused(format!(
                "the function {} was changed by hand, so the Advisor no longer edits it; remove the field from it by hand, then turn the rule off again",
                advisor_function_name(org, stream)
            ));
        };
        left.retain(|f| f != field);
        if left.is_empty() {
            after.function = None;
        }
        fields = Some(left);
    } else if let Some(rule) = rule {
        after.condition = after.condition.and_then(|mut group| {
            group.conditions.retain(|c| c != &rule);
            (!group.conditions.is_empty()).then_some(group)
        });
    }
    PipelineUndo::Remove(Box::new(PipelineRemoval {
        pipeline,
        before,
        after,
        fields,
    }))
}

/// The fields the function must delete once `field` is added; `None` when `stored` already does.
/// A function the pipeline does not run is a leftover, so its fields are not carried over.
pub fn next_drop_fields(stored: &[String], in_use: bool, field: &str) -> Option<Vec<String>> {
    let mut next = if in_use { stored.to_vec() } else { Vec::new() };
    if !next.iter().any(|f| f == field) {
        next.push(field.to_string());
    }
    (next != stored).then_some(next)
}

/// Whether a rule other than `id` is still being applied; one pending since before
/// `pending_since` was left by a crashed apply.
pub fn another_is_applying(rules: &[Rule], id: &str, pending_since: i64) -> bool {
    rules
        .iter()
        .any(|r| r.id != id && r.state == PENDING && r.created_at >= pending_since)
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

/// The field of one `del` line exactly as [`drop_fields_vrl`] writes it.
fn del_field(line: &str) -> Option<String> {
    let path = line.strip_prefix("del(.")?.strip_suffix(')')?;
    let field = match path.strip_prefix('"').and_then(|p| p.strip_suffix('"')) {
        Some(quoted) => {
            let mut out = String::new();
            let mut chars = quoted.chars();
            while let Some(c) = chars.next() {
                out.push(if c == '\\' { chars.next()? } else { c });
            }
            out
        }
        None => path.to_string(),
    };
    (!field.is_empty() && format!("del(.{})", vrl_path(&field)) == line).then_some(field)
}

/// The one group a `rows` rule adds to the Advisor's keep condition.
fn pipeline_group(valid: &ValidTarget) -> Option<ConditionItem> {
    advisor_pipeline_condition(None, valid)?.conditions.pop()
}

/// Whether the pipeline may still drop by the rule, also after a user changed what was written.
fn drops_by(
    pipeline: &Pipeline,
    function: Option<&Transform>,
    org: &str,
    valid: &ValidTarget,
) -> bool {
    let active = || pipeline.nodes.iter().filter(|n| !n.is_disabled);
    match (valid.target.kind, &valid.target.field) {
        (RuleKind::Rows, _) => kept_condition(valid).is_some_and(|kept| {
            active().any(|n| {
                matches!(&n.data, NodeData::Condition(ConditionParams::V2 { conditions })
                    if holds_terms(&conditions.conditions, &kept.conditions))
            })
        }),
        (RuleKind::Field, Some(field)) => {
            let name = advisor_function_name(org, &valid.target.stream_name);
            active().any(|n| matches!(&n.data, NodeData::Function(f) if f.name == name))
                && function.is_some_and(|f| match drop_fields_of(&f.function) {
                    Some(fields) => fields.contains(field),
                    // Code a user wrote can delete the field in any form that names it.
                    None => names_field(&f.function, field),
                })
        }
        _ => false,
    }
}

/// Whether one group holds every term of `wanted`; terms a user added beside them do not matter.
fn holds_terms(items: &[ConditionItem], wanted: &[ConditionItem]) -> bool {
    let same = |a: &ConditionItem, b: &ConditionItem| match (a, b) {
        (ConditionItem::Condition(a), ConditionItem::Condition(b)) => {
            a.column == b.column && a.operator == b.operator && a.value == b.value
        }
        _ => a == b,
    };
    wanted.iter().all(|w| items.iter().any(|i| same(i, w)))
        || items.iter().any(|item| {
            matches!(item, ConditionItem::Group { conditions, .. }
                if holds_terms(conditions, wanted))
        })
}

/// Whether the code holds `field` as a whole word, so `id` is not found in `valid`.
fn names_field(code: &str, field: &str) -> bool {
    let in_word = |c: char| c.is_alphanumeric() || c == '_';
    code.match_indices(field).any(|(at, _)| {
        !code[..at].ends_with(in_word) && !code[at + field.len()..].starts_with(in_word)
    })
}

fn stream_hash(org: &str, stream: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(format!("{org}\n{stream}"));
    digest.iter().take(16).map(|b| format!("{b:02x}")).collect()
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
                labels: Vec::new(),
                window_secs: None,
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
        assert_eq!(count.filter.as_deref(), Some(condition.as_str()));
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
                labels: Vec::new(),
                window_secs: None,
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
    fn an_aggregation_rule_counts_rows_still_carrying_a_label_and_charts_all_rows() {
        let valid = validate_target(
            "acme",
            &RuleTarget {
                kind: RuleKind::Aggregation,
                stream_type: StreamType::Metrics,
                stream_name: "requests_total".into(),
                condition: None,
                field: None,
                labels: vec!["pod".into(), "node".into()],
                window_secs: Some(30),
            },
        )
        .unwrap();
        let queries = effect_queries(&valid, None, 0, day_micros(1));
        assert_eq!(
            queries.after.sql,
            "SELECT COUNT(*) AS total, SUM(CASE WHEN COALESCE(\"node\", '') <> '' OR COALESCE(\"pod\", '') <> '' THEN 1 ELSE 0 END) AS quantity FROM \"requests_total\""
        );
        assert!(
            queries
                .daily
                .sql
                .contains("COUNT(*) AS total, COUNT(*) AS quantity"),
            "{}",
            queries.daily.sql
        );
        assert!(pipeline_view(&valid).not_offered.is_some());
    }

    #[test]
    fn a_rule_id_is_a_ksuid() {
        assert!(is_rule_id(&config::ider::uuid()));
        assert!(!is_rule_id("r1"));
        assert!(!is_rule_id("abcdefghijklmnopqrstuvwxy-1"));
    }

    #[test]
    fn the_advisor_pipeline_keeps_what_no_rule_drops_and_is_recognised_until_changed() {
        let debug = rows(vec![term("level", Operator::EqualTo, json!("debug"))]);
        let timeout = rows(vec![term("body", Operator::Contains, json!("timeout"))]);
        let one = advisor_pipeline_condition(None, &debug).unwrap();
        let two = advisor_pipeline_condition(Some(&one), &timeout).unwrap();
        assert_eq!(
            describe(&two),
            "(level IS NULL OR level != 'debug') AND (body IS NULL OR body not contains 'timeout')"
        );
        assert_eq!(
            advisor_pipeline_condition(Some(&two), &debug),
            Some(two.clone()),
            "a rule already in the pipeline is not added twice"
        );
        let range = rows(vec![term("code", Operator::GreaterThanEquals, json!(500))]);
        assert_eq!(advisor_pipeline_condition(Some(&two), &range), None);
        let id = advisor_pipeline_id("acme", "app");
        assert_eq!(id, advisor_pipeline_id("acme", "app"));
        assert_ne!(id, advisor_pipeline_id("acme", "app2"));
        let keep_only = AdvisorShape {
            condition: Some(two.clone()),
            function: None,
        };
        let mut pipeline = advisor_pipeline(&id, "acme", "app", &keep_only);
        pipeline.validate().unwrap();
        assert_eq!(pipeline.name, "advisor-drop-app");
        assert_eq!(
            advisor_shape(&pipeline, "acme", "app"),
            Some(keep_only.clone())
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
        assert_eq!(advisor_shape(&pipeline, "acme", "other"), None);
        pipeline.nodes[1].is_disabled = true;
        assert_eq!(advisor_shape(&pipeline, "acme", "app"), None);
        pipeline.nodes[1].is_disabled = false;
        pipeline.edges.push(Edge::new(
            "advisor-source".into(),
            "advisor-destination".into(),
        ));
        assert_eq!(advisor_shape(&pipeline, "acme", "app"), None);
    }

    #[test]
    fn the_advisor_pipeline_runs_its_drop_fields_function_after_the_keep_condition() {
        let keep = advisor_pipeline_condition(
            None,
            &rows(vec![term("level", Operator::EqualTo, json!("debug"))]),
        )
        .unwrap();
        let name = advisor_function_name("acme", "app");
        assert_eq!(name, "advisor_drop_fields_app");
        let colon = advisor_function_name("acme", "k8s:app");
        assert!(colon.starts_with(ADVISOR_FUNCTION_PREFIX) && !colon.contains(':'));
        for shape in [
            AdvisorShape {
                condition: None,
                function: Some(name.clone()),
            },
            AdvisorShape {
                condition: Some(keep.clone()),
                function: Some(name.clone()),
            },
        ] {
            let mut pipeline = advisor_pipeline("p1", "acme", "app", &shape);
            pipeline.validate().unwrap();
            assert_eq!(pipeline.edges.len(), pipeline.nodes.len() - 1);
            assert_eq!(advisor_shape(&pipeline, "acme", "app"), Some(shape));
        }
        let both = AdvisorShape {
            condition: Some(keep),
            function: Some(name),
        };
        let mut swapped = advisor_pipeline("p1", "acme", "app", &both);
        swapped.nodes.swap(1, 2);
        assert_eq!(
            advisor_shape(&swapped, "acme", "app"),
            None,
            "the function runs after the condition"
        );
        let mut other = advisor_pipeline("p1", "acme", "app", &both);
        if let NodeData::Function(f) = &mut other.nodes[2].data {
            f.name = "someone_elses".into();
        }
        assert_eq!(advisor_shape(&other, "acme", "app"), None);
        let source_only = advisor_pipeline("p1", "acme", "app", &AdvisorShape::default());
        assert_eq!(advisor_shape(&source_only, "acme", "app"), None);
    }

    #[test]
    fn a_drop_fields_body_is_read_back_only_while_it_holds_nothing_but_the_advisors_lines() {
        let fields = vec![
            "trace_id".to_string(),
            "request.headers".to_string(),
            "a\\\"b".to_string(),
        ];
        let body = drop_fields_vrl(&fields);
        assert_eq!(
            body,
            "del(.trace_id)\ndel(.\"request.headers\")\ndel(.\"a\\\\\\\"b\")"
        );
        assert_eq!(drop_fields_of(&body), Some(fields.clone()));
        assert_eq!(
            drop_fields_of(&format!("{body} \n .")),
            Some(fields),
            "the trailing dot the function save appends is not a line"
        );
        assert_eq!(drop_fields_of("del(.a)\n.b = 1"), None);
        assert_eq!(drop_fields_of("del(.a) ?? null"), None);
        assert_eq!(drop_fields_of("del(.\"plain\")"), None);
        assert_eq!(drop_fields_of(" \n ."), None);
    }

    fn field_shape(stream: &str) -> AdvisorShape {
        AdvisorShape {
            condition: None,
            function: Some(advisor_function_name("acme", stream)),
        }
    }

    #[test]
    fn the_advisors_pipeline_is_its_own_by_id_and_any_other_is_refused() {
        let blocked =
            |stored: &Pipeline| match slot_of(Some(stored.clone()), "acme", "app", "function") {
                PipelineSlot::Blocked(reason) => reason,
                slot => panic!("{slot:?}"),
            };
        assert!(matches!(
            slot_of(None, "acme", "app", "function"),
            PipelineSlot::Create
        ));
        let shape = field_shape("app");
        let id = advisor_pipeline_id("acme", "app");
        let own = advisor_pipeline(&id, "acme", "app", &shape);
        match slot_of(Some(own.clone()), "acme", "app", "function") {
            PipelineSlot::Extend(p, found) => assert_eq!((p.id, found), (id, shape.clone())),
            slot => panic!("{slot:?}"),
        }
        let paused = Pipeline {
            enabled: false,
            ..own.clone()
        };
        assert!(blocked(&paused).contains("is paused"));
        let mut edited = own.clone();
        edited.nodes[1].is_disabled = true;
        assert!(blocked(&edited).contains("was changed by hand"));
        let foreign = advisor_pipeline("p1", "acme", "app", &shape);
        assert_eq!(
            blocked(&foreign),
            "the stream already has the pipeline advisor-drop-app; add the function to it by hand"
        );
        let other_stream = advisor_pipeline_id("acme", "app2");
        let foreign = advisor_pipeline(&other_stream, "acme", "app", &shape);
        assert!(blocked(&foreign).contains("already has the pipeline"));
    }

    #[test]
    fn a_function_another_pipeline_runs_is_left_alone() {
        let own = advisor_pipeline_id("acme", "app");
        let refusal = |ids: &[&str]| {
            let used_by: Vec<_> = ids
                .iter()
                .map(|id| PipelineDependencyItem {
                    id: id.to_string(),
                    name: format!("name-{id}"),
                })
                .collect();
            shared_function_refusal("advisor_drop_fields_app", &used_by, &own, "do it by hand")
        };
        assert_eq!(refusal(&[]), None, "a leftover function");
        assert_eq!(refusal(&[&own]), None, "only the Advisor's pipeline");
        for used_by in [&["p1"][..], &[&own, "p1"]] {
            let reason = refusal(used_by).unwrap();
            assert!(reason.contains("used by another pipeline"), "{reason}");
            assert!(!reason.contains("p1"), "{reason}");
        }
    }

    fn field(name: &str) -> ValidTarget {
        validate_target(
            "acme",
            &RuleTarget {
                kind: RuleKind::Field,
                stream_type: StreamType::Logs,
                stream_name: "app".into(),
                condition: None,
                field: Some(name.into()),
                labels: Vec::new(),
                window_secs: None,
            },
        )
        .unwrap()
    }

    fn drop_function(body: &str) -> Transform {
        Transform {
            function: body.into(),
            name: advisor_function_name("acme", "app"),
            params: "row".into(),
            num_args: 0,
            trans_type: Some(0),
            streams: None,
        }
    }

    /// The Advisor's pipeline of `app` with these `rows` rules, and its function if `fields`.
    fn stored(rules: &[&ValidTarget], fields: bool) -> Pipeline {
        let condition = rules
            .iter()
            .fold(None, |group: Option<ConditionGroup>, rule| {
                advisor_pipeline_condition(group.as_ref(), rule)
            });
        let shape = AdvisorShape {
            condition,
            function: fields.then(|| advisor_function_name("acme", "app")),
        };
        advisor_pipeline(&advisor_pipeline_id("acme", "app"), "acme", "app", &shape)
    }

    fn removal(undo: PipelineUndo) -> PipelineRemoval {
        match undo {
            PipelineUndo::Remove(removal) => *removal,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn turning_a_rows_rule_off_leaves_the_other_rules() {
        let debug = rows(vec![term("level", Operator::EqualTo, json!("debug"))]);
        let timeout = rows(vec![term("body", Operator::Contains, json!("timeout"))]);
        let both = stored(&[&debug, &timeout], false);
        let left = removal(pipeline_undo(Some(both), None, "acme", &debug));
        assert_eq!(
            left.after.condition,
            advisor_pipeline_condition(None, &timeout)
        );
        assert_eq!(left.fields, None);

        let last = removal(pipeline_undo(
            Some(stored(&[&debug], false)),
            None,
            "acme",
            &debug,
        ));
        assert_eq!(last.after, AdvisorShape::default(), "the pipeline goes");

        let with_function = removal(pipeline_undo(
            Some(stored(&[&debug], true)),
            Some(&drop_function("del(.host)\n .")),
            "acme",
            &debug,
        ));
        assert_eq!(with_function.after.condition, None);
        assert_eq!(with_function.after.function, with_function.before.function);
    }

    #[test]
    fn turning_a_field_rule_off_leaves_the_other_fields() {
        let debug = rows(vec![term("level", Operator::EqualTo, json!("debug"))]);
        let two = drop_function("del(.host)\ndel(.trace_id) \n .");
        let left = removal(pipeline_undo(
            Some(stored(&[], true)),
            Some(&two),
            "acme",
            &field("host"),
        ));
        assert_eq!(left.fields, Some(vec!["trace_id".to_string()]));
        assert_eq!(left.after, left.before, "the pipeline still runs it");

        let one = drop_function("del(.host) \n .");
        let last = removal(pipeline_undo(
            Some(stored(&[], true)),
            Some(&one),
            "acme",
            &field("host"),
        ));
        assert_eq!(last.fields, Some(Vec::new()));
        assert_eq!(last.after, AdvisorShape::default());

        let beside_rows = removal(pipeline_undo(
            Some(stored(&[&debug], true)),
            Some(&one),
            "acme",
            &field("host"),
        ));
        assert_eq!(beside_rows.after.function, None);
        assert_eq!(beside_rows.after.condition, beside_rows.before.condition);
    }

    #[test]
    fn a_rule_the_pipeline_no_longer_holds_needs_no_undo() {
        let debug = rows(vec![term("level", Operator::EqualTo, json!("debug"))]);
        let timeout = rows(vec![term("body", Operator::Contains, json!("timeout"))]);
        let host = drop_function("del(.host) \n .");
        let undo =
            |pipeline, rule: &ValidTarget| pipeline_undo(pipeline, Some(&host), "acme", rule);
        assert_eq!(undo(None, &debug), PipelineUndo::Nothing);
        assert_eq!(
            undo(Some(stored(&[&timeout], false)), &debug),
            PipelineUndo::Nothing
        );
        assert_eq!(
            undo(Some(stored(&[&debug], true)), &field("level")),
            PipelineUndo::Nothing
        );
        assert_eq!(
            undo(Some(stored(&[&debug], false)), &field("host")),
            PipelineUndo::Nothing,
            "the pipeline does not run the function"
        );
        assert_eq!(
            pipeline_undo(
                Some(stored(&[], true)),
                Some(&drop_function(".env = \"prod\"\n .")),
                "acme",
                &field("host")
            ),
            PipelineUndo::Nothing,
            "the user took the field out of a changed function"
        );
        assert!(names_field("del(.id) # x", "id"));
        assert!(!names_field(".valid = .id_2", "id"));
        let mut edited = stored(&[&debug], false);
        if let NodeData::Condition(ConditionParams::V2 { conditions }) = &mut edited.nodes[1].data
            && let ConditionItem::Group { conditions, .. } = &mut conditions.conditions[0]
        {
            conditions[1] = term("level", Operator::NotEqualTo, json!("trace"));
        }
        assert_eq!(
            undo(Some(edited), &debug),
            PipelineUndo::Nothing,
            "it drops another value now"
        );
        let mut someone_elses = stored(&[&debug], false);
        someone_elses.id = "p1".into();
        assert_eq!(undo(Some(someone_elses), &debug), PipelineUndo::Nothing);
        let mut disabled = stored(&[&debug], false);
        disabled.nodes[1].is_disabled = true;
        assert_eq!(undo(Some(disabled), &debug), PipelineUndo::Nothing);
    }

    #[test]
    fn a_rule_in_a_paused_or_changed_pipeline_is_left_to_the_user() {
        let debug = rows(vec![term("level", Operator::EqualTo, json!("debug"))]);
        let refused = |pipeline, function: &str, rule: &ValidTarget| match pipeline_undo(
            Some(pipeline),
            Some(&drop_function(function)),
            "acme",
            rule,
        ) {
            PipelineUndo::Refused(reason) => reason,
            other => panic!("{other:?}"),
        };
        let mut paused = stored(&[&debug], false);
        paused.enabled = false;
        assert!(refused(paused, "", &debug).contains("is paused"));

        let mut nested = stored(&[&debug], false);
        if let NodeData::Condition(ConditionParams::V2 { conditions }) = &mut nested.nodes[1].data {
            conditions.conditions = vec![ConditionItem::Group {
                logical_operator: LogicalOperator::Or,
                conditions: conditions.conditions.clone(),
            }];
        }
        assert!(refused(nested, "", &debug).contains("was changed by hand"));

        let mut widened = stored(&[&debug], false);
        if let NodeData::Condition(ConditionParams::V2 { conditions }) = &mut widened.nodes[1].data
            && let ConditionItem::Group { conditions, .. } = &mut conditions.conditions[0]
        {
            conditions.push(term("env", Operator::EqualTo, json!("prod")));
        }
        assert!(refused(widened, "", &debug).contains("was changed by hand"));

        for body in [
            "del(.host)\n.env = \"prod\"\n .",
            "del(.host) # drop host\n .",
            "if .env == \"dev\" { del(.host) }\n .",
        ] {
            let reason = refused(stored(&[], true), body, &field("host"));
            assert!(
                reason.contains("the function advisor_drop_fields_app was changed by hand"),
                "{reason}"
            );
        }
    }

    #[test]
    fn a_leftover_functions_fields_are_not_dropped_again() {
        let names = |fields: &[&str]| fields.iter().map(|f| f.to_string()).collect::<Vec<_>>();
        let stored = names(&["level", "trace_id"]);
        assert_eq!(
            next_drop_fields(&stored, false, "host"),
            Some(names(&["host"]))
        );
        assert_eq!(
            next_drop_fields(&stored, false, "level"),
            Some(names(&["level"])),
            "the other leftover field goes"
        );
        assert_eq!(
            next_drop_fields(&names(&["host"]), false, "host"),
            None,
            "nothing to write"
        );
        assert_eq!(next_drop_fields(&[], false, "host"), Some(names(&["host"])));
        assert_eq!(
            next_drop_fields(&stored, true, "host"),
            Some(names(&["level", "trace_id", "host"])),
            "a running function keeps its fields"
        );
        assert_eq!(next_drop_fields(&stored, true, "level"), None);
    }

    #[test]
    fn only_another_rule_pending_lately_counts_as_being_applied() {
        let rule = |id: &str, state: &str, created_at| Rule {
            id: id.into(),
            org: "acme".into(),
            stream_type: "logs".into(),
            stream_name: "app".into(),
            kind: "field".into(),
            condition: None,
            field: Some("level".into()),
            target_hash: id.into(),
            path: "pipeline".into(),
            fleet_config_id: None,
            fleet_base_version: None,
            fleet_pipeline: None,
            fleet_exporter: None,
            pipeline_id: Some("p1".into()),
            state: state.into(),
            reported_by_user: false,
            registered_by: None,
            registered_at: None,
            created_at,
        };
        let applying = |r: Rule| another_is_applying(&[rule("own", PENDING, 20), r], "own", 10);
        assert!(applying(rule("r1", PENDING, 10)));
        assert!(!applying(rule("r1", PENDING, 9)), "left by a crashed apply");
        assert!(!applying(rule("r1", "registered", 20)));
    }

    #[test]
    fn a_value_of_another_type_is_kept_as_the_rule_skips_it() {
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
