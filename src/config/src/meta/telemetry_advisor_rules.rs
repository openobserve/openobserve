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

//! Telemetry Advisor drop rules: what a rule drops, in the pipeline condition format.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    alerts::{
        Condition, ConditionGroup, ConditionItem, ConditionItemCondition, ConditionList,
        LogicalOperator, Operator, condition_ops::validate_condition_value,
    },
    stream::StreamType,
    telemetry_advisor::{ANALYSED_STREAM_TYPES, is_product_owned_stream},
};
use crate::is_uds_internal_column;

/// A `rows` condition joins at most this many terms.
pub const MAX_TERMS: usize = 10;
/// 1a registers a rule only after the user applied it, so it is never pending.
pub const STATE_REGISTERED: &str = "registered";
const MAX_FIELD_CHARS: usize = 512;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RuleKind {
    Rows,
    Field,
    Stream,
}

impl RuleKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Rows => "rows",
            Self::Field => "field",
            Self::Stream => "stream",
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
            other => Err(format!("unknown rule kind {other}")),
        }
    }
}

/// Where the change lives: written by the Advisor, or applied by hand and reported.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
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

/// What a rule drops: `condition` for `rows`, `field` for `field`, neither for `stream`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct RuleTarget {
    pub kind: RuleKind,
    pub stream_type: StreamType,
    pub stream_name: String,
    #[serde(default)]
    pub condition: Option<ConditionGroup>,
    #[serde(default)]
    pub field: Option<String>,
}

/// `keys` maps a stored field to the collector key the user corrected it to.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PreviewRequest {
    pub target: RuleTarget,
    #[serde(default)]
    pub keys: BTreeMap<String, String>,
}

/// "I've applied it": `id` is the one the preview named the collector processor after.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TrackRequest {
    pub id: String,
    pub target: RuleTarget,
    pub path: RulePath,
}

/// One collector pipeline of one Fleet configuration.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FleetChoice {
    pub config_id: String,
    pub pipeline: String,
    /// The user confirmed a pipeline whose stream header is a variable.
    #[serde(default)]
    pub confirm_unresolved: bool,
}

/// What a Fleet edit was made on; the save is refused when either moved.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DraftToken {
    pub latest_version: i64,
    pub draft_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FleetDiffRequest {
    pub id: String,
    pub target: RuleTarget,
    #[serde(default)]
    pub keys: BTreeMap<String, String>,
    pub fleet: FleetChoice,
}

/// The Advisor writes the change: a Fleet draft, or its own pipeline.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, utoipa::ToSchema)]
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

    /// The fields the rule reads: the condition's columns, or the dropped field.
    pub fn fields(&self) -> Vec<String> {
        let mut fields: Vec<String> = match self.target.kind {
            RuleKind::Rows => self.terms().iter().map(|c| c.column.clone()).collect(),
            RuleKind::Field => self.target.field.iter().cloned().collect(),
            RuleKind::Stream => Vec::new(),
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
    if target.kind != RuleKind::Stream && target.stream_type != StreamType::Logs {
        return Err("rows and field rules are for log streams".to_string());
    }
    // A log or trace stream has no sender-side filter on its name; a metric is filtered by name.
    if target.kind == RuleKind::Stream && target.stream_type != StreamType::Metrics {
        return Err(
            "a stream rule is for metrics; shorten the retention of other streams".to_string(),
        );
    }
    let mut canonical = RuleTarget {
        condition: None,
        field: None,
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
        let Some((negated, true_on_missing)) = complement(term.operator) else {
            continue;
        };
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
        RuleKind::Rows | RuleKind::Stream => format!("filter/o2_advisor_{rule_id}"),
    }
}

/// The Advisor pipeline keeps a record when no rule matches it: `NOT` of each rule, ANDed. The
/// evaluator itself negates, so a value of another type is kept exactly as the rule skips it.
pub fn advisor_pipeline_condition(
    existing: Option<&ConditionList>,
    valid: &ValidTarget,
) -> Option<ConditionList> {
    let terms: Vec<ConditionList> = valid
        .terms()
        .into_iter()
        .map(|t| {
            ConditionList::EndCondition(Condition {
                column: t.column.clone(),
                operator: t.operator,
                value: t.value.clone(),
                ignore_case: false,
                case_insensitive: t.case_insensitive,
            })
        })
        .collect();
    if terms.is_empty() {
        return None;
    }
    let mut rules = match existing {
        Some(ConditionList::AndNode { and }) => and.clone(),
        _ => Vec::new(),
    };
    rules.push(ConditionList::NotNode {
        not: Box::new(ConditionList::AndNode { and: terms }),
    });
    Some(ConditionList::AndNode { and: rules })
}

/// A string value the pipeline evaluator would trim, which a V1 condition cannot hold as written.
pub fn quoted_literal(valid: &ValidTarget) -> Option<&str> {
    valid
        .terms()
        .into_iter()
        .filter_map(|t| t.value.as_str())
        .find(|v| v.starts_with('"') || v.ends_with('"'))
}

/// The Advisor pipeline's condition as one line, `NOT (a) AND NOT (b)`.
pub fn describe_list(list: &ConditionList) -> String {
    match list {
        ConditionList::AndNode { and } => and
            .iter()
            .map(describe_list)
            .collect::<Vec<_>>()
            .join(" AND "),
        ConditionList::OrNode { or } => format!(
            "({})",
            or.iter()
                .map(describe_list)
                .collect::<Vec<_>>()
                .join(" OR ")
        ),
        ConditionList::NotNode { not } => format!("NOT ({})", describe_list(not)),
        ConditionList::EndCondition(c) => describe_term(&ConditionItemCondition {
            column: c.column.clone(),
            operator: c.operator,
            value: c.value.clone(),
            ignore_case: None,
            case_insensitive: c.case_insensitive,
            logical_operator: LogicalOperator::And,
        }),
        ConditionList::LegacyConditions(cs) => cs
            .iter()
            .map(|c| describe_list(&ConditionList::EndCondition(c.clone())))
            .collect::<Vec<_>>()
            .join(" AND "),
    }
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

fn check_column(field: &str) -> Result<(), String> {
    if field.is_empty() || field.chars().count() > MAX_FIELD_CHARS {
        return Err("a field name is 1 to 512 characters".to_string());
    }
    if is_uds_internal_column(field) {
        return Err(format!("{field} is a system column; a rule cannot drop it"));
    }
    Ok(())
}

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
