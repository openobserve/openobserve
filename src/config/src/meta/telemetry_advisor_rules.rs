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

//! Telemetry Advisor rules: what a rule drops, in the pipeline condition format, or merges.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    alerts::{
        ConditionGroup, ConditionItem, ConditionItemCondition, LogicalOperator, Operator,
        condition_ops::validate_condition_value,
    },
    promql::{METRICS_STRUCTURAL_LABELS, is_metrics_hash_excluded_label},
    stream::StreamType,
    telemetry_advisor::{ANALYSED_STREAM_TYPES, is_product_owned_stream},
};
use crate::is_uds_internal_column;

/// A `rows` condition joins at most this many terms.
pub const MAX_TERMS: usize = 10;
/// 1a registers a rule only after the user applied it, so it is never pending.
pub const STATE_REGISTERED: &str = "registered";
const MAX_FIELD_CHARS: usize = 512;
/// Bounds of the time between two points of a merged series.
pub const MERGE_WINDOW_SECS: std::ops::RangeInclusive<i64> = 10..=3600;
/// Series labels ingest writes from the OTLP envelope; no collector attribute carries them.
const INGEST_LABELS: [&str; 3] = [
    "aggregation_temporality",
    "instrumentation_library_name",
    "instrumentation_library_version",
];

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RuleKind {
    Rows,
    Field,
    Stream,
    /// Merges labels of a metric at the collector, under the metric's own name.
    Aggregation,
}

impl RuleKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rows => "rows",
            Self::Field => "field",
            Self::Stream => "stream",
            Self::Aggregation => "aggregation",
        }
    }
}

impl std::str::FromStr for RuleKind {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "rows" => Ok(Self::Rows),
            "field" => Ok(Self::Field),
            "stream" => Ok(Self::Stream),
            "aggregation" => Ok(Self::Aggregation),
            other => Err(format!("unknown rule kind {other}")),
        }
    }
}

/// Where the change lives: written by the Advisor, or applied by hand and reported.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RulePath {
    Fleet,
    CollectorManual,
    Pipeline,
    PipelineManual,
}

impl RulePath {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Fleet => "fleet",
            Self::CollectorManual => "collector_manual",
            Self::Pipeline => "pipeline",
            Self::PipelineManual => "pipeline_manual",
        }
    }

    /// The user applied it; the Advisor wrote nothing.
    pub fn is_manual(self) -> bool {
        matches!(self, Self::CollectorManual | Self::PipelineManual)
    }
}

impl std::str::FromStr for RulePath {
    type Err = String;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "fleet" => Ok(Self::Fleet),
            "collector_manual" => Ok(Self::CollectorManual),
            "pipeline" => Ok(Self::Pipeline),
            "pipeline_manual" => Ok(Self::PipelineManual),
            other => Err(format!("unknown rule path {other}")),
        }
    }
}

/// What a rule changes: `condition` for `rows`, `field` for `field`, `labels` for `aggregation`,
/// none for `stream`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RuleTarget {
    pub kind: RuleKind,
    pub stream_type: StreamType,
    pub stream_name: String,
    #[serde(default)]
    pub condition: Option<ConditionGroup>,
    #[serde(default)]
    pub field: Option<String>,
    /// The labels an `aggregation` rule merges away.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    /// Seconds between two points of a merged series; the preview measures and sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_secs: Option<i64>,
}

impl RuleTarget {
    /// The stored rule's `field`: the dropped field, or the merged labels joined by commas.
    pub fn stored_field(&self) -> Option<String> {
        match self.kind {
            RuleKind::Aggregation => Some(self.labels.join(",")),
            _ => self.field.clone(),
        }
    }

    /// A stored `field` as the dropped field and the merged labels.
    pub fn read_field(kind: RuleKind, stored: Option<&str>) -> (Option<String>, Vec<String>) {
        match kind {
            RuleKind::Aggregation => (
                None,
                stored
                    .unwrap_or_default()
                    .split(',')
                    .filter(|label| !label.is_empty())
                    .map(String::from)
                    .collect(),
            ),
            _ => (stored.map(String::from), Vec::new()),
        }
    }
}

/// `keys` maps a stored field to the collector key the user corrected it to.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PreviewRequest {
    pub target: RuleTarget,
    #[serde(default)]
    pub keys: BTreeMap<String, String>,
}

/// "I've applied it": `id` is the one the preview named the collector processor after.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TrackRequest {
    pub id: String,
    pub target: RuleTarget,
    pub path: RulePath,
}

/// One collector pipeline of one Fleet configuration.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FleetChoice {
    pub config_id: String,
    pub pipeline: String,
    /// The user confirmed a pipeline whose stream header is a variable.
    #[serde(default)]
    pub confirm_unresolved: bool,
}

/// What a Fleet edit was made on; the save is refused when either moved.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftToken {
    pub latest_version: i64,
    pub draft_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FleetDiffRequest {
    pub id: String,
    pub target: RuleTarget,
    #[serde(default)]
    pub keys: BTreeMap<String, String>,
    pub fleet: FleetChoice,
}

/// The Advisor writes the change: a Fleet draft, or its own pipeline.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ApplyRequest {
    pub id: String,
    pub target: RuleTarget,
    #[serde(default)]
    pub keys: BTreeMap<String, String>,
    pub path: RulePath,
    #[serde(default)]
    pub fleet: Option<FleetChoice>,
    /// From the diff the user read; a Fleet apply needs it.
    #[serde(default)]
    pub expected: Option<DraftToken>,
}

/// A target in canonical form, so the same rule written twice has one hash.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ValidTarget {
    pub target: RuleTarget,
    pub target_hash: String,
}

impl ValidTarget {
    /// The `rows` terms, in canonical order; empty for the other kinds.
    pub fn terms(&self) -> Vec<&ConditionItemCondition> {
        self.target
            .condition
            .as_ref()
            .map(|group| {
                group
                    .conditions
                    .iter()
                    .filter_map(|item| match item {
                        ConditionItem::Condition(c) => Some(c),
                        ConditionItem::Group { .. } => None,
                    })
                    .collect()
            })
            .unwrap_or_default()
    }

    /// The fields the rule reads: the condition's columns, the dropped field or the merged labels.
    pub fn fields(&self) -> Vec<String> {
        let mut fields: Vec<String> = match self.target.kind {
            RuleKind::Rows => self.terms().iter().map(|c| c.column.clone()).collect(),
            RuleKind::Field => self.target.field.iter().cloned().collect(),
            RuleKind::Stream => Vec::new(),
            RuleKind::Aggregation => self.target.labels.clone(),
        };
        fields.dedup();
        fields
    }
}

/// Checks a target and puts it in canonical form; the error is shown to the user as is.
pub fn validate_target(org: &str, target: &RuleTarget) -> Result<ValidTarget, String> {
    let name = target.stream_name.as_str();
    if name.is_empty() || is_product_owned_stream(org, name) {
        return Err("the Advisor makes no rule for this stream".to_string());
    }
    if !ANALYSED_STREAM_TYPES.contains(&target.stream_type) {
        return Err(format!("no rule for {} streams", target.stream_type));
    }
    if matches!(target.kind, RuleKind::Rows | RuleKind::Field)
        && target.stream_type != StreamType::Logs
    {
        return Err("rows and field rules are for log streams".to_string());
    }
    // A log or trace stream has no sender-side filter on its name; a metric is filtered by name.
    if target.kind == RuleKind::Stream && target.stream_type != StreamType::Metrics {
        return Err(
            "a stream rule is for metrics; shorten the retention of other streams".to_string(),
        );
    }
    if target.kind == RuleKind::Aggregation && target.stream_type != StreamType::Metrics {
        return Err("an aggregation rule is for metrics".to_string());
    }
    if target.kind != RuleKind::Aggregation
        && !(target.labels.is_empty() && target.window_secs.is_none())
    {
        return Err("only an aggregation rule takes labels and a window".to_string());
    }
    let mut canonical = RuleTarget {
        condition: None,
        field: None,
        labels: Vec::new(),
        ..target.clone()
    };
    match target.kind {
        RuleKind::Rows => {
            if target.field.is_some() {
                return Err("a rows rule takes a condition, not a field".to_string());
            }
            let condition = target
                .condition
                .as_ref()
                .ok_or("a rows rule needs a condition")?;
            canonical.condition = Some(canonical_condition(condition)?);
        }
        RuleKind::Field => {
            if target.condition.is_some() {
                return Err("a field rule takes a field, not a condition".to_string());
            }
            let field = target.field.as_deref().unwrap_or_default();
            check_column(field)?;
            canonical.field = Some(field.to_string());
        }
        RuleKind::Stream => {
            if target.condition.is_some() || target.field.is_some() {
                return Err("a stream rule takes neither a condition nor a field".to_string());
            }
        }
        RuleKind::Aggregation => {
            if target.condition.is_some() || target.field.is_some() {
                return Err("an aggregation rule takes labels only".to_string());
            }
            if target
                .window_secs
                .is_some_and(|window| !MERGE_WINDOW_SECS.contains(&window))
            {
                return Err("the window is 10 to 3600 seconds".to_string());
            }
            canonical.labels = canonical_labels(&target.labels)?;
        }
    }
    let target_hash = target_hash(&canonical);
    Ok(ValidTarget {
        target: canonical,
        target_hash,
    })
}

/// The rows rule of a log pattern: its regex on the mined field, so it is an ordinary rows rule.
pub fn pattern_target(stream: &str, field: &str, regex: &str) -> RuleTarget {
    RuleTarget {
        kind: RuleKind::Rows,
        stream_type: StreamType::Logs,
        stream_name: stream.to_string(),
        condition: Some(ConditionGroup {
            filter_type: "group".to_string(),
            logical_operator: LogicalOperator::And,
            conditions: vec![ConditionItem::Condition(ConditionItemCondition {
                column: field.to_string(),
                operator: Operator::ReMatch,
                value: Value::String(regex.to_string()),
                ignore_case: None,
                case_insensitive: None,
                logical_operator: LogicalOperator::And,
            })],
        }),
        field: None,
        labels: Vec::new(),
        window_secs: None,
    }
}

/// The condition a pipeline keeps: every record the rule does not match, missing fields included;
/// none for a range test, whose opposite a V2 condition cannot write.
pub fn kept_condition(valid: &ValidTarget) -> Option<ConditionGroup> {
    let terms = valid.terms();
    // Without NOT, the opposite of a range test also fails on a value that is not a number.
    if terms.is_empty() || terms.iter().any(|t| is_ordering(t.operator)) {
        return None;
    }
    let mut kept = Vec::new();
    for term in terms {
        // Leaving a term out would widen the drop to rows the rule keeps.
        let (negated, true_on_missing) = complement(term.operator)?;
        // The evaluator answers false for a missing field, so `!=` alone would drop it.
        if !true_on_missing {
            kept.push(item(
                &term.column,
                Operator::IsNull,
                Value::String(String::new()),
                None,
            ));
        }
        kept.push(item(
            &term.column,
            negated,
            term.value.clone(),
            term.case_insensitive,
        ));
    }
    Some(ConditionGroup {
        filter_type: "group".to_string(),
        logical_operator: LogicalOperator::Or,
        conditions: kept,
    })
}

/// The collector processor a rule adds; it carries the rule id so a version can be matched to it.
pub fn processor_id(kind: RuleKind, rule_id: &str) -> String {
    match kind {
        RuleKind::Field => format!("transform/o2_advisor_{rule_id}"),
        RuleKind::Rows | RuleKind::Stream | RuleKind::Aggregation => {
            format!("filter/o2_advisor_{rule_id}")
        }
    }
}

/// The Advisor pipeline keeps a record when no rule matches it: each rule's kept group, ANDed.
/// A V2 condition, so the pipeline editor shows and edits every rule.
pub fn advisor_pipeline_condition(
    existing: Option<&ConditionGroup>,
    valid: &ValidTarget,
) -> Option<ConditionGroup> {
    let kept = kept_condition(valid)?;
    let rule = ConditionItem::Group {
        logical_operator: LogicalOperator::And,
        conditions: kept.conditions,
    };
    let mut rules = existing.map(|g| g.conditions.clone()).unwrap_or_default();
    // A rule once taken off the list without being turned off left its group here.
    if !rules.contains(&rule) {
        rules.push(rule);
    }
    Some(ConditionGroup {
        filter_type: "group".to_string(),
        logical_operator: LogicalOperator::And,
        conditions: rules,
    })
}

/// A string value the pipeline evaluator would trim, which a V1 condition cannot hold as written.
pub fn quoted_literal(valid: &ValidTarget) -> Option<&str> {
    valid
        .terms()
        .into_iter()
        .filter_map(|t| t.value.as_str())
        .find(|v| v.starts_with('"') || v.ends_with('"'))
}

/// A condition as one line, `level = 'debug' AND ...`, joined by each item's operator.
pub fn describe(group: &ConditionGroup) -> String {
    let mut out = String::new();
    for (i, item) in group.conditions.iter().enumerate() {
        if i > 0 {
            out.push_str(match item.logical_operator() {
                LogicalOperator::And => " AND ",
                LogicalOperator::Or => " OR ",
            });
        }
        match item {
            ConditionItem::Condition(c) => out.push_str(&describe_term(c)),
            ConditionItem::Group { conditions, .. } => {
                let inner = ConditionGroup {
                    filter_type: "group".to_string(),
                    logical_operator: LogicalOperator::And,
                    conditions: conditions.clone(),
                };
                out.push_str(&format!("({})", describe(&inner)));
            }
        }
    }
    out
}

/// The values an `=` or `in` term names, as strings, for overlap checks.
pub fn term_values(term: &ConditionItemCondition) -> Option<Vec<String>> {
    match term.operator {
        Operator::EqualTo => Some(vec![value_text(&term.value)]),
        Operator::In => Some(list_values(&term.value).iter().map(value_text).collect()),
        _ => None,
    }
}

pub fn value_text(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn canonical_condition(group: &ConditionGroup) -> Result<ConditionGroup, String> {
    group.validate()?;
    if group.conditions.len() > MAX_TERMS {
        return Err(format!("a condition has at most {MAX_TERMS} terms"));
    }
    let mut terms = Vec::new();
    for item in &group.conditions {
        let ConditionItem::Condition(term) = item else {
            return Err("a rule condition is terms joined by AND, without groups".to_string());
        };
        terms.push(canonical_term(term, terms.is_empty())?);
    }
    terms.sort_by_key(|t| serde_json::to_string(t).unwrap_or_default());
    terms.dedup();
    Ok(ConditionGroup {
        filter_type: "group".to_string(),
        logical_operator: LogicalOperator::And,
        conditions: terms.into_iter().map(ConditionItem::Condition).collect(),
    })
}

fn canonical_term(
    term: &ConditionItemCondition,
    first: bool,
) -> Result<ConditionItemCondition, String> {
    // The evaluator ignores the first item's operator, so only later items must say AND.
    if !first && term.logical_operator != LogicalOperator::And {
        return Err("a rule condition joins its terms with AND".to_string());
    }
    check_column(&term.column)?;
    if complement(term.operator).is_none() {
        return Err(format!(
            "operator '{}' has no opposite a pipeline can keep, so a rule cannot use it",
            term.operator
        ));
    }
    let case_insensitive = term.in_memory_case_insensitive();
    let value = match term.operator {
        Operator::IsNull | Operator::IsNotNull | Operator::IsEmpty | Operator::IsNotEmpty => {
            Value::String(String::new())
        }
        Operator::In | Operator::NotIn => {
            let mut values = list_values(&term.value);
            values.sort_by_key(value_text);
            values.dedup();
            Value::Array(values)
        }
        _ => {
            if !(term.value.is_string() || term.value.is_number() || term.value.is_boolean()) {
                return Err(format!(
                    "the value for '{}' must be a string, number or boolean",
                    term.column
                ));
            }
            term.value.clone()
        }
    };
    validate_condition_value(&term.column, &term.operator, &value, case_insensitive)?;
    Ok(ConditionItemCondition {
        column: term.column.clone(),
        operator: term.operator,
        value,
        ignore_case: None,
        case_insensitive: case_insensitive.then_some(true),
        logical_operator: LogicalOperator::And,
    })
}

/// False for labels that give a series its meaning, and for those only ingest writes.
pub fn is_mergeable_label(label: &str) -> bool {
    !METRICS_STRUCTURAL_LABELS.contains(&label) && !INGEST_LABELS.contains(&label)
}

/// The labels to merge, sorted and once each; a label that must stay is refused by name.
fn canonical_labels(labels: &[String]) -> Result<Vec<String>, String> {
    let mut labels = labels.to_vec();
    labels.sort_unstable();
    labels.dedup();
    if labels.is_empty() {
        return Err("choose at least one label to merge".to_string());
    }
    for label in &labels {
        check_column(label)?;
        if !is_mergeable_label(label) || is_metrics_hash_excluded_label(label) {
            return Err(format!("{label} cannot be merged"));
        }
        // They are stored as one comma-separated value, which ingest's label names cannot hold.
        if label.contains(',') {
            return Err(format!("{label} is not a label of this metric"));
        }
    }
    if labels.join(",").chars().count() > MAX_FIELD_CHARS {
        return Err("too many labels for one rule; choose fewer".to_string());
    }
    Ok(labels)
}

fn check_column(field: &str) -> Result<(), String> {
    if field.is_empty() || field.chars().count() > MAX_FIELD_CHARS {
        return Err("a field name is 1 to 512 characters".to_string());
    }
    if is_uds_internal_column(field) {
        return Err(format!("{field} is a system column; a rule cannot drop it"));
    }
    Ok(())
}

/// Labels and window stay out of the hash, so a metric has one aggregation rule at a time.
fn target_hash(target: &RuleTarget) -> String {
    let condition = target
        .condition
        .as_ref()
        .map(|c| serde_json::to_string(c).unwrap_or_default())
        .unwrap_or_default();
    let field = target.field.as_deref().unwrap_or_default();
    let digest = Sha256::digest(format!("{}\n{field}\n{condition}", target.kind.as_str()));
    hex::encode(digest)
}

/// The opposite operator, and whether the rule's own operator is true for a missing field.
fn is_ordering(operator: Operator) -> bool {
    matches!(
        operator,
        Operator::GreaterThan
            | Operator::GreaterThanEquals
            | Operator::LessThan
            | Operator::LessThanEquals
    )
}

fn complement(operator: Operator) -> Option<(Operator, bool)> {
    Some(match operator {
        Operator::EqualTo => (Operator::NotEqualTo, false),
        Operator::NotEqualTo => (Operator::EqualTo, false),
        Operator::GreaterThan => (Operator::LessThanEquals, false),
        Operator::GreaterThanEquals => (Operator::LessThan, false),
        Operator::LessThan => (Operator::GreaterThanEquals, false),
        Operator::LessThanEquals => (Operator::GreaterThan, false),
        Operator::In => (Operator::NotIn, false),
        Operator::NotIn => (Operator::In, false),
        Operator::Contains => (Operator::NotContains, false),
        Operator::NotContains => (Operator::Contains, false),
        Operator::ReMatch => (Operator::ReNotMatch, false),
        Operator::ReNotMatch => (Operator::ReMatch, false),
        Operator::IsNull => (Operator::IsNotNull, true),
        Operator::IsNotNull => (Operator::IsNull, false),
        Operator::IsEmpty => (Operator::IsNotEmpty, true),
        Operator::IsNotEmpty => (Operator::IsEmpty, false),
        Operator::StartsWith | Operator::EndsWith => return None,
    })
}

fn item(
    column: &str,
    operator: Operator,
    value: Value,
    case_insensitive: Option<bool>,
) -> ConditionItem {
    ConditionItem::Condition(ConditionItemCondition {
        column: column.to_string(),
        operator,
        value,
        ignore_case: None,
        case_insensitive,
        logical_operator: LogicalOperator::Or,
    })
}

fn describe_term(term: &ConditionItemCondition) -> String {
    let column = &term.column;
    let literal = |v: &Value| match v {
        Value::String(s) => format!("'{}'", s.replace('\'', "''")),
        other => other.to_string(),
    };
    let text = match term.operator {
        Operator::IsNull => return format!("{column} IS NULL"),
        Operator::IsNotNull => return format!("{column} IS NOT NULL"),
        Operator::IsEmpty => return format!("{column} is empty"),
        Operator::IsNotEmpty => return format!("{column} is not empty"),
        Operator::In | Operator::NotIn => {
            let list: Vec<String> = list_values(&term.value).iter().map(literal).collect();
            format!("{column} {} ({})", term.operator, list.join(", "))
        }
        _ => format!("{column} {} {}", term.operator, literal(&term.value)),
    };
    if term.case_insensitive == Some(true) {
        format!("{text} (ignoring case)")
    } else {
        text
    }
}

/// `in` takes an array, or the comma-separated string the condition builder writes.
fn list_values(value: &Value) -> Vec<Value> {
    match value {
        Value::Array(values) => values.clone(),
        Value::String(s) => s
            .split(',')
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| Value::String(s.to_string()))
            .collect(),
        Value::Null => Vec::new(),
        other => vec![other.clone()],
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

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

    fn rows(conditions: Vec<ConditionItem>) -> RuleTarget {
        RuleTarget {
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
        }
    }

    fn merge(labels: &[&str]) -> RuleTarget {
        RuleTarget {
            kind: RuleKind::Aggregation,
            stream_type: StreamType::Metrics,
            stream_name: "http_requests_total".into(),
            condition: None,
            labels: labels.iter().map(|l| l.to_string()).collect(),
            ..rows(vec![])
        }
    }

    #[test]
    fn the_same_rule_written_in_another_order_has_one_hash() {
        let a = rows(vec![
            term("level", Operator::EqualTo, json!("debug")),
            term("svc", Operator::In, json!(["b", "a", "a"])),
        ]);
        let b = rows(vec![
            term("svc", Operator::In, json!("a, b")),
            term("level", Operator::EqualTo, json!("debug")),
        ]);
        let (a, b) = (
            validate_target("acme", &a).unwrap(),
            validate_target("acme", &b).unwrap(),
        );
        assert_eq!(a.target_hash, b.target_hash);
        assert_eq!(a.target, b.target);
        let other = validate_target(
            "acme",
            &rows(vec![term("level", Operator::EqualTo, json!("info"))]),
        )
        .unwrap();
        assert_ne!(a.target_hash, other.target_hash);
    }

    #[test]
    fn a_field_rule_and_a_stream_rule_hash_apart() {
        let field = RuleTarget {
            kind: RuleKind::Field,
            field: Some("payload".into()),
            condition: None,
            ..rows(vec![])
        };
        let stream = RuleTarget {
            kind: RuleKind::Stream,
            stream_type: StreamType::Metrics,
            field: None,
            condition: None,
            ..rows(vec![])
        };
        let (field, stream) = (
            validate_target("acme", &field).unwrap(),
            validate_target("acme", &stream).unwrap(),
        );
        assert_ne!(field.target_hash, stream.target_hash);
        assert_eq!(field.fields(), vec!["payload".to_string()]);
        assert!(stream.fields().is_empty());
    }

    #[test]
    fn a_rule_refuses_what_it_cannot_keep_or_target() {
        let refused = [
            rows(vec![term("level", Operator::StartsWith, json!("de"))]),
            rows(vec![term("_timestamp", Operator::EqualTo, json!(1))]),
            rows(vec![term("level", Operator::EqualTo, json!({"a": 1}))]),
            rows(vec![term("level", Operator::In, json!([]))]),
            rows(vec![ConditionItem::Group {
                logical_operator: LogicalOperator::And,
                conditions: vec![term("level", Operator::EqualTo, json!("x"))],
            }]),
            rows(vec![
                term("a", Operator::EqualTo, json!("x")),
                ConditionItem::Condition(ConditionItemCondition {
                    column: "b".into(),
                    operator: Operator::EqualTo,
                    value: json!("y"),
                    ignore_case: None,
                    case_insensitive: None,
                    logical_operator: LogicalOperator::Or,
                }),
            ]),
            rows(vec![]),
            RuleTarget {
                stream_type: StreamType::Metrics,
                ..rows(vec![term("a", Operator::EqualTo, json!("x"))])
            },
            RuleTarget {
                stream_name: "_o2_advisor_facts".into(),
                ..rows(vec![term("a", Operator::EqualTo, json!("x"))])
            },
            RuleTarget {
                kind: RuleKind::Field,
                ..rows(vec![term("a", Operator::EqualTo, json!("x"))])
            },
            RuleTarget {
                kind: RuleKind::Stream,
                condition: None,
                ..rows(vec![])
            },
        ];
        for target in refused {
            assert!(validate_target("acme", &target).is_err(), "{target:?}");
        }
        let metric = RuleTarget {
            kind: RuleKind::Stream,
            stream_type: StreamType::Metrics,
            condition: None,
            ..rows(vec![])
        };
        assert!(validate_target("acme", &metric).is_ok());
    }

    #[test]
    fn a_metric_has_one_aggregation_rule_whatever_its_labels_and_window() {
        let one = validate_target("acme", &merge(&["pod", "node", "pod"])).unwrap();
        assert_eq!(one.fields(), vec!["node".to_string(), "pod".to_string()]);
        let mut windowed = merge(&["zone"]);
        windowed.window_secs = Some(60);
        let two = validate_target("acme", &windowed).unwrap();
        assert_eq!(two.target.window_secs, Some(60));
        assert_eq!(one.target_hash, two.target_hash);
        let drop = RuleTarget {
            kind: RuleKind::Stream,
            labels: Vec::new(),
            ..merge(&[])
        };
        assert_ne!(
            one.target_hash,
            validate_target("acme", &drop).unwrap().target_hash
        );
    }

    #[test]
    fn stored_labels_read_back_and_a_stored_field_stays_a_field() {
        let valid = validate_target("acme", &merge(&["pod", "node"])).unwrap();
        let stored = valid.target.stored_field();
        assert_eq!(stored.as_deref(), Some("node,pod"));
        assert_eq!(
            RuleTarget::read_field(RuleKind::Aggregation, stored.as_deref()),
            (None, valid.target.labels)
        );
        assert_eq!(
            RuleTarget::read_field(RuleKind::Field, Some("a,b")),
            (Some("a,b".to_string()), Vec::new())
        );
    }

    #[test]
    fn an_aggregation_rule_refuses_labels_that_stay_and_windows_out_of_range() {
        let wide: Vec<String> = (0..40)
            .map(|i| format!("a_rather_long_label_{i}"))
            .collect();
        let wide: Vec<&str> = wide.iter().map(String::as_str).collect();
        for labels in [
            &[][..],
            &["le"],
            &["quantile"],
            &["__name__"],
            &["start_time"],
            &["aggregation_temporality"],
            &["instrumentation_library_name"],
            &["pod,node"],
            &wide,
        ] {
            assert!(
                validate_target("acme", &merge(labels)).is_err(),
                "{labels:?}"
            );
        }
        for window in [0, 9, 3601] {
            let mut target = merge(&["pod"]);
            target.window_secs = Some(window);
            assert!(validate_target("acme", &target).is_err(), "{window}");
        }
        let logs = RuleTarget {
            stream_type: StreamType::Logs,
            ..merge(&["pod"])
        };
        assert!(validate_target("acme", &logs).is_err());
        let field = RuleTarget {
            kind: RuleKind::Field,
            stream_type: StreamType::Logs,
            field: Some("payload".into()),
            ..merge(&["pod"])
        };
        assert!(validate_target("acme", &field).is_err());
    }

    #[test]
    fn the_kept_condition_keeps_records_without_the_field() {
        let valid = validate_target(
            "acme",
            &rows(vec![
                term("level", Operator::EqualTo, json!("debug")),
                term("code", Operator::IsNull, json!(null)),
            ]),
        )
        .unwrap();
        let kept = kept_condition(&valid).unwrap();
        assert_eq!(
            describe(&kept),
            "code IS NOT NULL OR level IS NULL OR level != 'debug'"
        );
        assert_eq!(
            describe(valid.target.condition.as_ref().unwrap()),
            "code IS NULL AND level = 'debug'"
        );
    }

    #[test]
    fn overlap_values_come_from_equality_and_lists_only() {
        let valid = validate_target(
            "acme",
            &rows(vec![
                term("code", Operator::In, json!([500, 404])),
                term("body", Operator::Contains, json!("timeout")),
            ]),
        )
        .unwrap();
        let values: Vec<Option<Vec<String>>> =
            valid.terms().iter().map(|t| term_values(t)).collect();
        assert_eq!(values, vec![None, Some(vec!["404".into(), "500".into()])]);
    }
}
