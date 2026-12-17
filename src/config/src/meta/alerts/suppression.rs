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

use serde::{Deserialize, Serialize};
use sqlparser::{
    ast::{Expr, LimitClause, Offset, OffsetRows, Query, Statement, Value as SqlValue},
    dialect::PostgreSqlDialect,
    parser::Parser,
};
use strum::{EnumDiscriminants, EnumIter, IntoEnumIterator};
use utoipa::ToSchema;

use crate::{
    meta::self_reporting::usage::RunOutcome,
    utils::json::{self, Value},
};

pub const MAX_CONDITIONS: usize = 10;
pub const MAX_SQL_BYTES: usize = 8 * 1024;
/// Rows pass 2 asks for: enough to tell 0, 1 and "2 or more" apart.
pub const QUERY_ROW_LIMIT: usize = 2;
/// Alert names a folder condition lists, so one big folder cannot bloat a run record.
pub const MAX_EVIDENCE: usize = 10;
const MAX_SUMMARY_CHARS: usize = 200;

/// The stored `suppression` of an alert. A rule this build cannot read (for example a function
/// added by a newer build) stays as written, so loading, replicating and re-saving keep it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SuppressionRule {
    Parsed(Suppression),
    Unparsed(Value),
}

impl SuppressionRule {
    /// The rule this build evaluates, or the reason it cannot read it.
    pub fn parsed(&self) -> Result<&Suppression, SuppressionError> {
        match self {
            Self::Parsed(rule) => Ok(rule),
            Self::Unparsed(raw) => Err(unreadable(raw)),
        }
    }

    /// `None` for a rule with nothing to check; an unreadable rule is kept for validation to
    /// reject.
    pub fn normalized(self) -> Option<Self> {
        match self {
            Self::Parsed(rule) => rule.normalized().map(Self::Parsed),
            Self::Unparsed(raw) => Some(Self::Unparsed(raw)),
        }
    }

    pub fn mem_size(&self) -> usize {
        match self {
            Self::Parsed(rule) => rule.mem_size(),
            Self::Unparsed(raw) => json::to_string(raw).map_or(0, |s| s.len()),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Suppression {
    #[serde(default)]
    pub conditions: SuppressionConditions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<SuppressionQuery>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub combine: Option<Combine>,
}

impl Suppression {
    /// Neither pass has anything to check; save stores `None` instead.
    pub fn is_empty(&self) -> bool {
        self.conditions.items.is_empty() && self.sql().is_none()
    }

    /// The pass-2 SQL, unless it is missing or blank.
    pub fn sql(&self) -> Option<&str> {
        self.query
            .as_ref()
            .map(|q| q.sql.trim())
            .filter(|sql| !sql.is_empty())
    }

    pub fn combine(&self) -> Combine {
        self.combine.unwrap_or_default()
    }

    /// Drops the parts that hold nothing, so the stored JSON omits `query` and `combine` unless
    /// used.
    pub fn normalized(mut self) -> Option<Self> {
        if self.sql().is_none() {
            self.query = None;
        }
        if self.query.is_none() || self.conditions.items.is_empty() {
            self.combine = None;
        }
        (!self.is_empty()).then_some(self)
    }

    pub fn mem_size(&self) -> usize {
        let items = json::to_string(&self.conditions).map_or(0, |s| s.len());
        std::mem::size_of::<Self>() + items + self.query.as_ref().map_or(0, |q| q.sql.len())
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SuppressionConditions {
    #[serde(rename = "match", default)]
    pub match_mode: MatchMode,
    #[serde(default)]
    pub items: Vec<SuppressionCondition>,
}

/// One pass-1 condition: `{"fn": .., "args": {..}, "negate": ..}` on the wire.
/// Read through [`RawCondition`]: `flatten` cannot deny unknown keys, the raw shape can.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(try_from = "RawCondition")]
pub struct SuppressionCondition {
    #[serde(flatten)]
    pub function: SuppressionFn,
    #[serde(default)]
    pub negate: bool,
}

/// A condition as written, before its `fn` and `args` are matched to a function.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawCondition {
    #[serde(rename = "fn")]
    function: Value,
    #[serde(default)]
    args: Option<Value>,
    #[serde(default)]
    negate: bool,
}

impl TryFrom<RawCondition> for SuppressionCondition {
    type Error = serde_json::Error;

    fn try_from(raw: RawCondition) -> Result<Self, Self::Error> {
        let mut tagged = json::Map::new();
        tagged.insert("fn".to_string(), raw.function);
        if let Some(args) = raw.args {
            tagged.insert("args".to_string(), args);
        }
        Ok(Self {
            function: SuppressionFn::deserialize(Value::Object(tagged))?,
            negate: raw.negate,
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct SuppressionQuery {
    pub sql: String,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Combine {
    #[default]
    Or,
    And,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum MatchMode {
    #[default]
    Any,
    All,
}

/// The pass-1 functions; the serde tag is the name the UI calls a function by.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema, EnumDiscriminants)]
#[serde(tag = "fn", content = "args", rename_all = "snake_case")]
#[strum_discriminants(name(FnKind), derive(EnumIter))]
pub enum SuppressionFn {
    AlertFiring(AlertArgs),
    AnyAlertFiringInFolder(FolderArgs),
}

impl SuppressionFn {
    pub fn kind(&self) -> FnKind {
        FnKind::from(self)
    }

    /// The stored data the call reads; the loader batches these for the whole rule.
    pub fn references(&self) -> Vec<Reference> {
        match self {
            Self::AlertFiring(a) => vec![Reference::Alert(a.alert_id.clone())],
            Self::AnyAlertFiringInFolder(a) => vec![Reference::Folder(a.folder_id.clone())],
        }
    }

    pub fn evaluate(&self, ctx: &EvalContext<'_>) -> Result<FnOutcome, SuppressionError> {
        match self {
            Self::AlertFiring(a) => a.evaluate(ctx),
            Self::AnyAlertFiringInFolder(a) => a.evaluate(ctx),
        }
    }
}

impl FnKind {
    /// Catalog entry; `name` equals the serde tag, which a test holds for every kind.
    pub fn spec(self) -> &'static FnSpec {
        match self {
            Self::AlertFiring => &FnSpec {
                name: "alert_firing",
                label: "Alert is firing",
                negated_label: "Alert is not firing",
                description: "True while the chosen alert is firing: its last run fired (firing or notify failed) and its own suppression rule did not hold that run back. A run held back by a downtime or an acknowledgement still counts as firing.",
                args: &[ArgSpec {
                    name: "alert_id",
                    label: "Alert",
                    kind: ArgKind::AlertId,
                    required: true,
                }],
            },
            Self::AnyAlertFiringInFolder => &FnSpec {
                name: "any_alert_firing_in_folder",
                label: "Any alert in folder is firing",
                negated_label: "No alert in folder is firing",
                description: "True while at least one other enabled scheduled alert in the folder is firing, by the same test as Alert is firing.",
                args: &[ArgSpec {
                    name: "folder_id",
                    label: "Folder",
                    kind: ArgKind::FolderId,
                    required: true,
                }],
            },
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::iter().find(|kind| kind.spec().name == name)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct AlertArgs {
    pub alert_id: String,
}

impl AlertArgs {
    fn evaluate(&self, ctx: &EvalContext<'_>) -> Result<FnOutcome, SuppressionError> {
        let id = &self.alert_id;
        if ctx.alert_id == Some(id.as_str()) {
            return Err(SuppressionError::SelfReference);
        }
        if ctx.snapshot.composites.contains(id) {
            return Err(SuppressionError::CompositeReference(id.clone()));
        }
        let Some(alert) = ctx.snapshot.alerts.get(id) else {
            return Err(SuppressionError::ReferenceNotFound(Reference::Alert(
                id.clone(),
            )));
        };
        if alert.is_real_time {
            return Err(SuppressionError::RealtimeReference(id.clone()));
        }
        let state = ctx.snapshot.states.get(id);
        let last_outcome = state.and_then(RefState::outcome);
        // A disabled alert's last state is frozen, so it must not hold suppression on forever.
        let (value, detail) = match (alert.enabled, last_outcome.as_ref()) {
            (false, _) => (false, "disabled".to_string()),
            (true, None) => (false, "never evaluated".to_string()),
            (true, Some(outcome)) => (outcome.is_firing(), outcome.as_str().to_string()),
        };
        Ok(FnOutcome {
            value,
            label: alert.name.clone(),
            detail,
            last_outcome,
            last_run_at: state.and_then(|s| s.last_outcome_at),
        })
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct FolderArgs {
    pub folder_id: String,
}

impl FolderArgs {
    fn evaluate(&self, ctx: &EvalContext<'_>) -> Result<FnOutcome, SuppressionError> {
        let Some(folder) = ctx.snapshot.folders.get(&self.folder_id) else {
            return Err(SuppressionError::ReferenceNotFound(Reference::Folder(
                self.folder_id.clone(),
            )));
        };
        let mut firing = Vec::new();
        let mut hidden = 0;
        let mut eligible = 0;
        for id in &folder.alert_ids {
            // The evaluating alert is skipped, or its own firing would always suppress it.
            if Some(id.as_str()) == ctx.alert_id {
                continue;
            }
            let Some(alert) = ctx
                .snapshot
                .alerts
                .get(id)
                .filter(|a| a.enabled && !a.is_real_time)
            else {
                continue;
            };
            eligible += 1;
            let is_firing = ctx
                .snapshot
                .states
                .get(id)
                .and_then(RefState::outcome)
                .is_some_and(|o| o.is_firing());
            match (is_firing, ctx.snapshot.hidden.contains(id)) {
                (false, _) => {}
                (true, false) => firing.push(alert.name.as_str()),
                (true, true) => hidden += 1,
            }
        }
        let total = firing.len() + hidden;
        let detail = if total == 0 {
            format!("none of {eligible} alerts firing")
        } else if !ctx.name_members {
            format!("{total} of {eligible} alerts firing")
        } else {
            let mut shown = firing[..firing.len().min(MAX_EVIDENCE)].join(", ");
            if hidden > 0 {
                let sep = if shown.is_empty() { "" } else { ", " };
                shown = format!("{shown}{sep}{hidden} you cannot view");
            }
            format!("{total} of {eligible} alerts firing: {shown}")
        };
        Ok(FnOutcome {
            value: total > 0,
            label: folder.name.clone(),
            detail,
            last_outcome: None,
            last_run_at: None,
        })
    }
}

#[derive(Debug, Serialize, ToSchema)]
pub struct FnSpec {
    pub name: &'static str,
    pub label: &'static str,
    pub negated_label: &'static str,
    pub description: &'static str,
    #[schema(value_type = Vec<ArgSpec>)]
    pub args: &'static [ArgSpec],
}

#[derive(Debug, Serialize, ToSchema)]
pub struct ArgSpec {
    pub name: &'static str,
    pub label: &'static str,
    #[serde(rename = "type")]
    pub kind: ArgKind,
    pub required: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ArgKind {
    AlertId,
    FolderId,
    String,
    Number,
    Bool,
}

/// Stored data a condition reads; the loader batches every reference of a run into one read per
/// kind.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum Reference {
    Alert(String),
    Folder(String),
}

impl std::fmt::Display for Reference {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Alert(id) => write!(f, "alert {id}"),
            Self::Folder(id) => write!(f, "folder {id}"),
        }
    }
}

/// Everything pass 1 may read, loaded once per run.
pub struct EvalContext<'a> {
    /// The alert being evaluated; `None` for an unsaved alert in a dry run.
    pub alert_id: Option<&'a str>,
    pub snapshot: &'a Snapshot,
    /// Dry run only: name the firing members of a folder (those the caller may see). A run's
    /// stored record names the folder and counts only, since history readers may not see them.
    pub name_members: bool,
}

#[derive(Debug, Default)]
pub struct Snapshot {
    /// Referenced alerts and the members of referenced folders.
    pub alerts: hashbrown::HashMap<String, RefAlert>,
    pub folders: hashbrown::HashMap<String, RefFolder>,
    /// Last outcome per alert id; an absent id was never evaluated.
    pub states: hashbrown::HashMap<String, RefState>,
    /// Referenced ids that name a composite alert, which keeps no state pass 1 can read.
    pub composites: hashbrown::HashSet<String>,
    /// Folder members the caller may not see: counted, never named. Dry run only.
    pub hidden: hashbrown::HashSet<String>,
}

#[derive(Clone, Debug)]
pub struct RefAlert {
    pub name: String,
    pub enabled: bool,
    pub is_real_time: bool,
}

/// The rollup row's outcome axis, all pass 1 reads of an alert's state.
#[derive(Clone, Debug, PartialEq)]
pub struct RefState {
    pub last_outcome: Option<RunOutcome>,
    pub last_outcome_at: Option<i64>,
    /// The alert's own rule held its latest run back (`alert_states.last_suppression` is set).
    pub held_by_rule: bool,
}

impl RefState {
    /// The outcome pass 1 reads (decision 21): the rollup stores a run the alert's own rule held
    /// back as firing, and such a run counts as suppressed, so two alerts that reference each
    /// other cannot hold each other back for good. A downtime or ack hold stays firing.
    pub fn outcome(&self) -> Option<RunOutcome> {
        match &self.last_outcome {
            Some(o) if self.held_by_rule && o.is_firing() => Some(RunOutcome::Suppressed),
            other => other.clone(),
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct RefFolder {
    pub name: String,
    pub alert_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct FnOutcome {
    pub value: bool,
    /// Name of the referenced alert or folder at evaluation time.
    pub label: String,
    pub detail: String,
    pub last_outcome: Option<RunOutcome>,
    pub last_run_at: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, thiserror::Error)]
pub enum SuppressionError {
    #[error("UnknownFunction: unknown suppression function '{0}'")]
    UnknownFunction(String),
    #[error("InvalidArgs: invalid arguments for '{function}': {reason}")]
    InvalidArgs { function: String, reason: String },
    #[error("InvalidRule: {0}")]
    InvalidRule(String),
    #[error("ReferenceNotFound: {0} does not exist")]
    ReferenceNotFound(Reference),
    #[error("RealtimeReference: alert {0} is a real-time alert and keeps no firing state")]
    RealtimeReference(String),
    #[error(
        "CompositeReference: alert {0} is a composite alert; reference one of its member alerts instead"
    )]
    CompositeReference(String),
    #[error("SelfReference: an alert cannot be suppressed by its own state")]
    SelfReference,
    #[error("RealtimeAlert: suppression rules are only available on scheduled alerts")]
    RealtimeAlert,
    #[error("TooManyConditions: {0} conditions, at most {MAX_CONDITIONS} are allowed")]
    TooManyConditions(usize),
    #[error("QueryTooLong: the query is {0} bytes, at most {MAX_SQL_BYTES} are allowed")]
    QueryTooLong(usize),
    #[error("InvalidQuery: {0}")]
    InvalidQuery(String),
    #[error("Query: {0}")]
    Query(String),
    #[error("Internal: {0}")]
    Internal(String),
}

impl SuppressionError {
    /// Stable machine code the editor uses to mark the offending row.
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnknownFunction(_) => "UnknownFunction",
            Self::InvalidArgs { .. } => "InvalidArgs",
            Self::InvalidRule(_) => "InvalidRule",
            Self::ReferenceNotFound(_) => "ReferenceNotFound",
            Self::RealtimeReference(_) => "RealtimeReference",
            Self::CompositeReference(_) => "CompositeReference",
            Self::SelfReference => "SelfReference",
            Self::RealtimeAlert => "RealtimeAlert",
            Self::TooManyConditions(_) => "TooManyConditions",
            Self::QueryTooLong(_) => "QueryTooLong",
            Self::InvalidQuery(_) => "InvalidQuery",
            Self::Query(_) => "Query",
            Self::Internal(_) => "Internal",
        }
    }

    /// A failed read or search is the server's fault; every other variant is a bad rule.
    pub fn is_internal(&self) -> bool {
        matches!(self, Self::Internal(_) | Self::Query(_))
    }
}

/// What a run decided and why; recorded as `suppressed_by` and returned by the dry run.
#[derive(Clone, Debug, PartialEq, Serialize, ToSchema)]
pub struct SuppressionRecord {
    pub summary: String,
    pub conditions: Vec<ConditionRecord>,
    pub query: QueryRecord,
    pub combine: Combine,
    pub verdict: bool,
    /// Dry run only: the first error, which makes the verdict false.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RecordError>,
}

#[derive(Clone, Debug, PartialEq, Serialize, ToSchema)]
pub struct ConditionRecord {
    #[serde(flatten)]
    pub function: SuppressionFn,
    pub negate: bool,
    pub label: Option<String>,
    /// After `negate`; `None` when the condition was not evaluated.
    pub result: Option<bool>,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(value_type = Option<String>)]
    pub last_outcome: Option<RunOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RecordError>,
}

impl ConditionRecord {
    fn from_outcome(cond: &SuppressionCondition, outcome: FnOutcome) -> Self {
        Self {
            function: cond.function.clone(),
            negate: cond.negate,
            label: Some(outcome.label),
            result: Some(outcome.value ^ cond.negate),
            detail: outcome.detail,
            last_outcome: outcome.last_outcome,
            last_run_at: outcome.last_run_at,
            error: None,
        }
    }

    fn failed(cond: &SuppressionCondition, e: &SuppressionError) -> Self {
        Self {
            function: cond.function.clone(),
            negate: cond.negate,
            label: None,
            result: None,
            detail: e.to_string(),
            last_outcome: None,
            last_run_at: None,
            error: Some(RecordError::from(e)),
        }
    }
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, ToSchema)]
pub struct QueryRecord {
    pub ran: bool,
    pub rows: Option<RowCount>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<RecordError>,
}

impl QueryRecord {
    pub fn rows(rows: RowCount) -> Self {
        Self {
            ran: true,
            rows: Some(rows),
            error: None,
        }
    }

    pub fn failed(e: &SuppressionError) -> Self {
        Self {
            ran: true,
            rows: None,
            error: Some(RecordError::from(e)),
        }
    }

    pub fn value(&self) -> Option<bool> {
        self.rows.map(|rows| rows != RowCount::Zero)
    }
}

/// Rows a pass-2 query returned under [`QUERY_ROW_LIMIT`]; any row makes it true.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
pub enum RowCount {
    #[serde(rename = "0")]
    Zero,
    #[serde(rename = "1")]
    One,
    #[serde(rename = "2+")]
    TwoOrMore,
}

impl RowCount {
    pub fn from_len(len: usize) -> Self {
        match len {
            0 => Self::Zero,
            1 => Self::One,
            _ => Self::TwoOrMore,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::Zero => "0",
            Self::One => "1",
            Self::TwoOrMore => "2+",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, ToSchema)]
pub struct RecordError {
    pub code: String,
    pub message: String,
}

impl From<&SuppressionError> for RecordError {
    fn from(e: &SuppressionError) -> Self {
        Self {
            code: e.code().to_string(),
            message: e.to_string(),
        }
    }
}

/// Pass 1 of a run: the folded value (`None` without conditions) and one record per condition.
#[derive(Clone, Debug, PartialEq)]
pub struct PassOne {
    pub value: Option<bool>,
    pub conditions: Vec<ConditionRecord>,
}

pub fn catalog() -> Vec<&'static FnSpec> {
    FnKind::iter().map(FnKind::spec).collect()
}

/// Caps and query shape, then every condition's references for the loader.
pub fn check_shape(rule: &Suppression) -> Result<Vec<Reference>, SuppressionError> {
    let count = rule.conditions.items.len();
    if count > MAX_CONDITIONS {
        return Err(SuppressionError::TooManyConditions(count));
    }
    if let Some(sql) = rule.sql() {
        if sql.len() > MAX_SQL_BYTES {
            return Err(SuppressionError::QueryTooLong(sql.len()));
        }
        // The text that runs, so a query save accepts is the query the scheduler can run.
        run_sql(sql)?;
    }
    Ok(rule
        .conditions
        .items
        .iter()
        .flat_map(|item| item.function.references())
        .collect())
}

/// Exactly one statement, and it is a query (SELECT or WITH).
pub fn single_select(sql: &str) -> Result<(), SuppressionError> {
    parse_query(sql).map(|_| ())
}

fn parse_query(sql: &str) -> Result<Box<Query>, SuppressionError> {
    let mut statements = Parser::parse_sql(&PostgreSqlDialect {}, sql)
        .map_err(|e| SuppressionError::InvalidQuery(e.to_string()))?;
    match (statements.len(), statements.pop()) {
        (1, Some(Statement::Query(query))) => Ok(query),
        (0, _) => Err(SuppressionError::InvalidQuery("the query is empty".into())),
        (1, _) => Err(SuppressionError::InvalidQuery(
            "only a SELECT query is allowed".into(),
        )),
        _ => Err(SuppressionError::InvalidQuery(
            "only one statement is allowed".into(),
        )),
    }
}

/// The pass-2 SQL as it runs: the user's query printed back from its parse, so comments and a
/// trailing `;` are gone, with its own outermost LIMIT capped at [`QUERY_ROW_LIMIT`]. The search
/// reads only the outermost LIMIT, and an explicit one wins over the request size, so a larger
/// LIMIT would otherwise read more rows. The query keeps its shape: no wrapping subquery. Save
/// checks this text and the scheduler runs it, so the two cannot disagree.
pub fn run_sql(sql: &str) -> Result<String, SuppressionError> {
    let mut query = parse_query(sql)?;
    if query.fetch.is_some() {
        return Err(SuppressionError::InvalidQuery(
            "FETCH is not supported, use LIMIT".into(),
        ));
    }
    let cap = QUERY_ROW_LIMIT as u64;
    let (own, offset) = match query.limit_clause.take() {
        None => (None, None),
        Some(LimitClause::LimitOffset { limit, offset, .. }) => (limit, offset),
        Some(LimitClause::OffsetCommaLimit { offset, limit }) => (
            Some(limit),
            Some(Offset {
                value: offset,
                rows: OffsetRows::None,
            }),
        ),
    };
    let own = own.as_ref().and_then(|limit| match limit {
        Expr::Value(v) => match &v.value {
            SqlValue::Number(n, _) => n.parse::<u64>().ok(),
            _ => None,
        },
        _ => None,
    });
    let limit = own.map_or(cap, |n| n.min(cap));
    query.limit_clause = Some(LimitClause::LimitOffset {
        limit: Some(Expr::value(SqlValue::Number(limit.to_string(), false))),
        offset,
        limit_by: Vec::new(),
    });
    let text = query.to_string();
    // The printed text must read back as the same single query.
    single_select(&text)?;
    Ok(text)
}

/// Pass 1 at run time: every condition is evaluated, and the first error ends the check.
pub fn pass_one(
    conditions: &SuppressionConditions,
    ctx: &EvalContext<'_>,
) -> Result<PassOne, SuppressionError> {
    let records = conditions
        .items
        .iter()
        .map(|item| {
            item.function
                .evaluate(ctx)
                .map(|o| ConditionRecord::from_outcome(item, o))
        })
        .collect::<Result<Vec<_>, _>>()?;
    Ok(PassOne {
        value: fold(conditions.match_mode, &records),
        conditions: records,
    })
}

/// Pass 1 for the dry run: a failing condition is recorded and the others still run.
pub fn pass_one_each(
    conditions: &SuppressionConditions,
    ctx: &EvalContext<'_>,
) -> (PassOne, Option<RecordError>) {
    let mut first_error = None;
    let mut records = Vec::with_capacity(conditions.items.len());
    for item in &conditions.items {
        match item.function.evaluate(ctx) {
            Ok(outcome) => records.push(ConditionRecord::from_outcome(item, outcome)),
            Err(e) => {
                first_error.get_or_insert_with(|| RecordError::from(&e));
                records.push(ConditionRecord::failed(item, &e));
            }
        }
    }
    let value = if first_error.is_some() {
        None
    } else {
        fold(conditions.match_mode, &records)
    };
    (
        PassOne {
            value,
            conditions: records,
        },
        first_error,
    )
}

/// `Some(verdict)` when pass 1 already decides it, `None` when the query must run.
pub fn decided_without_query(combine: Combine, pass_one: Option<bool>) -> Option<bool> {
    match (combine, pass_one) {
        (Combine::Or, Some(true)) => Some(true),
        (Combine::And, Some(false)) => Some(false),
        _ => None,
    }
}

/// A missing pass leaves the other to decide alone.
pub fn combine(combine: Combine, pass_one: Option<bool>, query: Option<bool>) -> bool {
    match (pass_one, query) {
        (Some(p), Some(q)) => match combine {
            Combine::Or => p || q,
            Combine::And => p && q,
        },
        (Some(v), None) | (None, Some(v)) => v,
        (None, None) => false,
    }
}

/// Builds the record of a finished check; `error` forces the verdict false.
pub fn record(
    rule: &Suppression,
    pass_one: PassOne,
    query: QueryRecord,
    error: Option<RecordError>,
) -> SuppressionRecord {
    let verdict = error.is_none() && combine(rule.combine(), pass_one.value, query.value());
    let summary = summary(verdict, &pass_one.conditions, &query);
    SuppressionRecord {
        summary,
        conditions: pass_one.conditions,
        query,
        combine: rule.combine(),
        verdict,
        error,
    }
}

/// Names the first condition this build cannot read, so the error points at the row.
fn unreadable(raw: &Value) -> SuppressionError {
    let items = raw.pointer("/conditions/items").and_then(Value::as_array);
    for item in items.into_iter().flatten() {
        let Err(e) = SuppressionCondition::deserialize(item) else {
            continue;
        };
        if let Some(key) = item.as_object().and_then(|o| {
            o.keys()
                .find(|k| !matches!(k.as_str(), "fn" | "args" | "negate"))
        }) {
            return SuppressionError::InvalidRule(format!("unknown field `{key}` on a condition"));
        }
        let name = item.get("fn").and_then(Value::as_str).unwrap_or_default();
        return match FnKind::from_name(name) {
            None => SuppressionError::UnknownFunction(name.to_string()),
            Some(_) => SuppressionError::InvalidArgs {
                function: name.to_string(),
                reason: e.to_string(),
            },
        };
    }
    match Suppression::deserialize(raw) {
        Err(e) => SuppressionError::InvalidRule(e.to_string()),
        Ok(_) => SuppressionError::InvalidRule("the suppression rule is not an object".into()),
    }
}

fn fold(mode: MatchMode, records: &[ConditionRecord]) -> Option<bool> {
    if records.is_empty() {
        return None;
    }
    let mut values = records.iter().map(|r| r.result == Some(true));
    Some(match mode {
        MatchMode::Any => values.any(|v| v),
        MatchMode::All => values.all(|v| v),
    })
}

fn summary(verdict: bool, conditions: &[ConditionRecord], query: &QueryRecord) -> String {
    if !verdict {
        return "Not suppressed".to_string();
    }
    let mut parts: Vec<String> = conditions
        .iter()
        .filter(|c| c.result == Some(true))
        .map(|c| {
            let spec = c.function.kind().spec();
            let phrase = if c.negate {
                spec.negated_label
            } else {
                spec.label
            };
            format!("{phrase}: {}", c.label.as_deref().unwrap_or_default())
        })
        .collect();
    if let Some(rows) = query.rows.filter(|r| *r != RowCount::Zero) {
        let noun = if rows == RowCount::One { "row" } else { "rows" };
        parts.push(format!("Query returned {} {noun}", rows.as_str()));
    }
    let line = format!("Suppressed: {}", parts.join("; "));
    match line.char_indices().nth(MAX_SUMMARY_CHARS) {
        Some((cut, _)) => format!("{}…", &line[..cut]),
        None => line,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(outcome: Option<RunOutcome>) -> RefState {
        RefState {
            last_outcome: outcome,
            last_outcome_at: Some(42),
            held_by_rule: false,
        }
    }

    fn alert(name: &str, enabled: bool, is_real_time: bool) -> RefAlert {
        RefAlert {
            name: name.to_string(),
            enabled,
            is_real_time,
        }
    }

    fn firing(id: &str) -> SuppressionFn {
        SuppressionFn::AlertFiring(AlertArgs {
            alert_id: id.into(),
        })
    }

    fn in_folder(id: &str) -> SuppressionFn {
        SuppressionFn::AnyAlertFiringInFolder(FolderArgs {
            folder_id: id.into(),
        })
    }

    fn cond(function: SuppressionFn, negate: bool) -> SuppressionCondition {
        SuppressionCondition { function, negate }
    }

    fn snapshot_with(id: &str, enabled: bool, outcome: Option<RunOutcome>) -> Snapshot {
        let mut snap = Snapshot::default();
        snap.alerts.insert(id.into(), alert("A", enabled, false));
        if outcome.is_some() {
            snap.states.insert(id.into(), state(outcome));
        }
        snap
    }

    fn rule(items: Vec<SuppressionCondition>, sql: Option<&str>) -> Suppression {
        Suppression {
            conditions: SuppressionConditions {
                match_mode: MatchMode::Any,
                items,
            },
            query: sql.map(|sql| SuppressionQuery { sql: sql.into() }),
            combine: None,
        }
    }

    #[test]
    fn contract_json_round_trips() {
        let raw = r#"{"conditions":{"match":"any","items":[{"fn":"alert_firing","args":{"alert_id":"2rX"},"negate":false},{"fn":"any_alert_firing_in_folder","args":{"folder_id":"platform"},"negate":true}]},"query":{"sql":"SELECT 1 FROM \"deployments\""},"combine":"or"}"#;
        let parsed: Suppression = json::from_str(raw).unwrap();
        assert_eq!(parsed.conditions.items[0].function, firing("2rX"));
        assert_eq!(json::to_string(&parsed).unwrap(), raw);
        let bare: Suppression = json::from_str(r#"{"conditions":{"items":[]}}"#).unwrap();
        assert_eq!(bare.conditions.match_mode, MatchMode::Any);
        assert_eq!(bare.combine(), Combine::Or);
        assert!(bare.is_empty());
    }

    #[test]
    fn bad_args_do_not_parse() {
        for item in [
            r#"{"fn":"alert_firing","args":{},"negate":false}"#,
            r#"{"fn":"alert_firing","args":{"alert_id":"a","extra":1}}"#,
            r#"{"fn":"alert_firing","args":{"alert_id":7}}"#,
            r#"{"fn":"alert_firing"}"#,
            r#"{"fn":"nope","args":{}}"#,
        ] {
            assert!(
                json::from_str::<SuppressionCondition>(item).is_err(),
                "{item}"
            );
        }
    }

    #[test]
    fn unreadable_rule_is_kept_and_explained() {
        let cases = [
            (
                r#"{"conditions":{"items":[{"fn":"alert_firing","args":{"alert_id":"a"}},{"fn":"from_the_future","args":{"x":1}}]}}"#,
                SuppressionError::UnknownFunction("from_the_future".into()),
            ),
            (
                r#"{"conditions":{"items":[{"fn":"alert_firing","args":{"id":"a"}}]}}"#,
                SuppressionError::InvalidArgs {
                    function: "alert_firing".into(),
                    reason: "unknown field `id`, expected `alert_id`".into(),
                },
            ),
        ];
        for (raw, want) in cases {
            let stored: SuppressionRule = json::from_str(raw).unwrap();
            assert!(matches!(stored, SuppressionRule::Unparsed(_)), "{raw}");
            assert_eq!(stored.parsed().unwrap_err(), want);
            // Re-saving keeps what a newer build wrote.
            assert_eq!(
                json::to_value(&stored).unwrap(),
                json::from_str::<Value>(raw).unwrap()
            );
            assert!(stored.clone().normalized().is_some());
        }
        let bad_combine: SuppressionRule =
            json::from_str(r#"{"conditions":{"items":[]},"combine":"xor"}"#).unwrap();
        assert_eq!(bad_combine.parsed().unwrap_err().code(), "InvalidRule");
        let ok: SuppressionRule = json::from_str(
            r#"{"conditions":{"items":[{"fn":"alert_firing","args":{"alert_id":"a"}}]}}"#,
        )
        .unwrap();
        assert!(matches!(ok, SuppressionRule::Parsed(_)));
    }

    #[test]
    fn normalized_drops_unused_parts() {
        let mut blank = rule(vec![], Some("  "));
        blank.combine = Some(Combine::And);
        assert_eq!(blank.normalized(), None);
        let mut only_conditions = rule(vec![cond(firing("a"), false)], Some(""));
        only_conditions.conditions.match_mode = MatchMode::All;
        only_conditions.combine = Some(Combine::And);
        let kept = only_conditions.normalized().unwrap();
        assert_eq!(
            json::to_string(&kept).unwrap(),
            r#"{"conditions":{"match":"all","items":[{"fn":"alert_firing","args":{"alert_id":"a"},"negate":false}]}}"#
        );
    }

    #[test]
    fn catalog_covers_every_function_with_its_serde_name() {
        let names: Vec<_> = catalog().iter().map(|s| s.name).collect();
        assert_eq!(names, ["alert_firing", "any_alert_firing_in_folder"]);
        for kind in FnKind::iter() {
            let spec = kind.spec();
            let args: json::Map<String, Value> = spec
                .args
                .iter()
                .map(|a| (a.name.to_string(), Value::from("x")))
                .collect();
            let item = json::json!({ "fn": spec.name, "args": args });
            let parsed: SuppressionCondition = json::from_value(item).unwrap();
            assert_eq!(parsed.function.kind(), kind);
            assert_eq!(FnKind::from_name(spec.name), Some(kind));
        }
        assert_eq!(FnKind::from_name("nope"), None);
        let v = json::to_value(catalog()[0]).unwrap();
        assert_eq!(v["negated_label"], "Alert is not firing");
        assert_eq!(v["args"][0]["type"], "alert_id");
        assert_eq!(v["args"][0]["required"], true);
    }

    #[test]
    fn alert_firing_truth_table() {
        let cases = [
            (true, Some(RunOutcome::Firing), true, "firing"),
            (true, Some(RunOutcome::NotifyFailed), true, "notify_failed"),
            (true, Some(RunOutcome::Pending), false, "pending"),
            (true, Some(RunOutcome::Normal), false, "normal"),
            (true, Some(RunOutcome::Error), false, "error"),
            (true, None, false, "never evaluated"),
            (false, Some(RunOutcome::Firing), false, "disabled"),
        ];
        for (enabled, outcome, want, detail) in cases {
            let snap = snapshot_with("a", enabled, outcome.clone());
            let ctx = EvalContext {
                alert_id: Some("me"),
                snapshot: &snap,
                name_members: true,
            };
            let got = firing("a").evaluate(&ctx).unwrap();
            assert_eq!(
                (got.value, got.detail.as_str()),
                (want, detail),
                "{outcome:?}"
            );
            assert_eq!(got.label, "A");
            assert_eq!(got.last_outcome, outcome);
        }
    }

    #[test]
    fn a_run_held_by_its_own_rule_is_not_firing_and_a_downtime_hold_is() {
        // The rollup stores every held run as firing; only `held_by_rule` tells them apart.
        let cases = [
            (
                RunOutcome::Firing,
                true,
                false,
                Some(RunOutcome::Suppressed),
            ),
            (
                RunOutcome::NotifyFailed,
                true,
                false,
                Some(RunOutcome::Suppressed),
            ),
            (RunOutcome::Firing, false, true, Some(RunOutcome::Firing)),
            (RunOutcome::Normal, true, false, Some(RunOutcome::Normal)),
        ];
        for (stored, held_by_rule, want, reported) in cases {
            let mut snap = snapshot_with("a", true, Some(stored.clone()));
            snap.states.get_mut("a").unwrap().held_by_rule = held_by_rule;
            let ctx = EvalContext {
                alert_id: Some("me"),
                snapshot: &snap,
                name_members: true,
            };
            let got = firing("a").evaluate(&ctx).unwrap();
            assert_eq!(got.value, want, "{stored:?} held={held_by_rule}");
            assert_eq!(got.last_outcome, reported, "{stored:?} held={held_by_rule}");
        }
    }

    #[test]
    fn two_alerts_that_reference_each_other_do_not_both_stay_held() {
        // A's rule: "B is firing"; B's rule: "A is firing". Both conditions keep matching, so
        // every run stores firing; a run's rule verdict becomes that alert's `held_by_rule`.
        let mut snap = Snapshot::default();
        for id in ["a", "b"] {
            snap.alerts.insert(id.into(), alert(id, true, false));
            snap.states
                .insert(id.into(), state(Some(RunOutcome::Firing)));
        }
        for round in 0..6 {
            let (me, other) = if round % 2 == 0 {
                ("a", "b")
            } else {
                ("b", "a")
            };
            let ctx = EvalContext {
                alert_id: Some(me),
                snapshot: &snap,
                name_members: true,
            };
            let held = firing(other).evaluate(&ctx).unwrap().value;
            snap.states.get_mut(me).unwrap().held_by_rule = held;
            let both = snap.states.values().all(|s| s.held_by_rule);
            assert!(!both, "round {round}: both alerts held");
        }
    }

    #[test]
    fn a_folder_member_held_by_its_own_rule_is_not_firing_and_hidden_members_are_not_named() {
        let mut snap = Snapshot::default();
        for id in ["held", "seen", "secret"] {
            snap.alerts.insert(id.into(), alert(id, true, false));
            snap.states
                .insert(id.into(), state(Some(RunOutcome::Firing)));
        }
        snap.states.get_mut("held").unwrap().held_by_rule = true;
        snap.hidden.insert("secret".into());
        snap.folders.insert(
            "f".into(),
            RefFolder {
                name: "F".into(),
                alert_ids: vec!["held".into(), "seen".into(), "secret".into()],
            },
        );
        let ctx = EvalContext {
            alert_id: None,
            snapshot: &snap,
            name_members: true,
        };
        let got = in_folder("f").evaluate(&ctx).unwrap();
        assert!(got.value);
        assert_eq!(got.detail, "2 of 3 alerts firing: seen, 1 you cannot view");
        snap.states.get_mut("seen").unwrap().last_outcome = Some(RunOutcome::Normal);
        let ctx = EvalContext {
            alert_id: None,
            snapshot: &snap,
            name_members: true,
        };
        assert_eq!(
            in_folder("f").evaluate(&ctx).unwrap().detail,
            "1 of 3 alerts firing: 1 you cannot view"
        );
    }

    #[test]
    fn two_alerts_that_reference_each_other_in_the_same_tick_alternate_and_never_stay_held() {
        // Both run before either writes: the first tick holds both, the next releases both.
        let mut snap = Snapshot::default();
        for id in ["a", "b"] {
            snap.alerts.insert(id.into(), alert(id, true, false));
            snap.states
                .insert(id.into(), state(Some(RunOutcome::Firing)));
        }
        let mut history: Vec<(bool, bool)> = Vec::new();
        for _ in 0..6 {
            let verdict = |me: &str, other: &str| {
                let ctx = EvalContext {
                    alert_id: Some(me),
                    snapshot: &snap,
                    name_members: false,
                };
                firing(other).evaluate(&ctx).unwrap().value
            };
            let (a, b) = (verdict("a", "b"), verdict("b", "a"));
            snap.states.get_mut("a").unwrap().held_by_rule = a;
            snap.states.get_mut("b").unwrap().held_by_rule = b;
            history.push((a, b));
        }
        assert_eq!(history[0], (true, true), "the first tick holds both");
        for pair in history.windows(2) {
            assert!(
                !(pair[0].0 && pair[1].0) && !(pair[0].1 && pair[1].1),
                "an alert stayed held two ticks running: {history:?}"
            );
        }
    }

    #[test]
    fn a_run_record_names_the_folder_and_counts_but_no_members() {
        let mut snap = Snapshot::default();
        for id in ["x", "y", "z"] {
            snap.alerts.insert(id.into(), alert(id, true, false));
            snap.states
                .insert(id.into(), state(Some(RunOutcome::Firing)));
        }
        snap.states.get_mut("z").unwrap().last_outcome = Some(RunOutcome::Normal);
        snap.folders.insert(
            "f".into(),
            RefFolder {
                name: "Platform".into(),
                alert_ids: vec!["x".into(), "y".into(), "z".into()],
            },
        );
        let run = EvalContext {
            alert_id: None,
            snapshot: &snap,
            name_members: false,
        };
        let got = in_folder("f").evaluate(&run).unwrap();
        assert_eq!(
            (got.label.as_str(), got.detail.as_str()),
            ("Platform", "2 of 3 alerts firing")
        );
        let record = record(
            &rule(vec![cond(in_folder("f"), false)], None),
            pass_one(
                &rule(vec![cond(in_folder("f"), false)], None).conditions,
                &run,
            )
            .unwrap(),
            QueryRecord::default(),
            None,
        );
        let stored = json::to_string(&record).unwrap();
        assert!(
            !stored.contains("\"x\"") && !stored.contains(", y"),
            "{stored}"
        );
        let test = EvalContext {
            name_members: true,
            ..run
        };
        assert_eq!(
            in_folder("f").evaluate(&test).unwrap().detail,
            "2 of 3 alerts firing: x, y"
        );
    }

    #[test]
    fn a_composite_reference_has_its_own_error() {
        let mut snap = Snapshot::default();
        snap.composites.insert("c".into());
        let ctx = EvalContext {
            alert_id: None,
            snapshot: &snap,
            name_members: true,
        };
        let e = firing("c").evaluate(&ctx).unwrap_err();
        assert_eq!(e.code(), "CompositeReference");
        assert!(e.to_string().contains("composite alert"), "{e}");
    }

    #[test]
    fn unknown_keys_are_refused_at_every_level() {
        for raw in [
            r#"{"conditions":{"items":[]},"extra":1}"#,
            r#"{"conditions":{"items":[],"mode":"any"}}"#,
            r#"{"conditions":{"items":[{"fn":"alert_firing","args":{"alert_id":"a"},"weight":2}]}}"#,
            r#"{"query":{"sql":"SELECT 1","dialect":"pg"}}"#,
        ] {
            let stored: SuppressionRule = json::from_str(raw).unwrap();
            assert!(matches!(stored, SuppressionRule::Unparsed(_)), "{raw}");
            assert_eq!(stored.parsed().unwrap_err().code(), "InvalidRule", "{raw}");
        }
        let weight: SuppressionRule = json::from_str(
            r#"{"conditions":{"items":[{"fn":"alert_firing","args":{"alert_id":"a"},"weight":2}]}}"#,
        )
        .unwrap();
        assert_eq!(
            weight.parsed().unwrap_err().to_string(),
            "InvalidRule: unknown field `weight` on a condition"
        );
    }

    #[test]
    fn the_run_text_drops_comments_and_caps_the_outermost_limit() {
        let cases = [
            ("SELECT a FROM t -- x", "SELECT a FROM t LIMIT 2"),
            ("SELECT a FROM t;", "SELECT a FROM t LIMIT 2"),
            ("SELECT a FROM t; -- x", "SELECT a FROM t LIMIT 2"),
            (
                "SELECT a /* why */ FROM t /* end */",
                "SELECT a FROM t LIMIT 2",
            ),
            ("SELECT a FROM t LIMIT 500", "SELECT a FROM t LIMIT 2"),
            ("SELECT a FROM t LIMIT 1", "SELECT a FROM t LIMIT 1"),
            (
                "SELECT a FROM t LIMIT 50 OFFSET 5",
                "SELECT a FROM t LIMIT 2 OFFSET 5",
            ),
            (
                "SELECT a FROM t ORDER BY a DESC",
                "SELECT a FROM t ORDER BY a DESC LIMIT 2",
            ),
            (
                "SELECT a FROM t UNION ALL SELECT a FROM u LIMIT 9",
                "SELECT a FROM t UNION ALL SELECT a FROM u LIMIT 2",
            ),
            (
                "WITH x AS (SELECT a FROM t LIMIT 100) SELECT a FROM x",
                "WITH x AS (SELECT a FROM t LIMIT 100) SELECT a FROM x LIMIT 2",
            ),
        ];
        for (sql, want) in cases {
            assert_eq!(run_sql(sql).as_deref(), Ok(want), "{sql}");
        }
        assert_eq!(
            run_sql("SELECT a FROM t FETCH FIRST 5 ROWS ONLY")
                .unwrap_err()
                .code(),
            "InvalidQuery"
        );
    }

    #[test]
    fn save_rejects_exactly_what_the_run_text_rejects() {
        for sql in [
            "SELECT a FROM t -- x",
            "SELECT a FROM t; -- x",
            "SELECT 1; SELECT 2",
            "DELETE FROM t",
            "SELEC 1",
            "SELECT a FROM t FETCH FIRST 5 ROWS ONLY",
            "-- only a comment",
        ] {
            let saved = check_shape(&rule(vec![], Some(sql))).map(|_| ());
            let runs = run_sql(sql).map(|_| ());
            assert_eq!(saved, runs, "{sql}");
        }
    }

    #[test]
    fn alert_firing_reference_errors() {
        let mut snap = Snapshot::default();
        snap.alerts.insert("rt".into(), alert("R", true, true));
        let ctx = EvalContext {
            alert_id: Some("me"),
            snapshot: &snap,
            name_members: true,
        };
        assert_eq!(
            firing("gone").evaluate(&ctx).unwrap_err(),
            SuppressionError::ReferenceNotFound(Reference::Alert("gone".into()))
        );
        assert_eq!(
            firing("rt").evaluate(&ctx).unwrap_err(),
            SuppressionError::RealtimeReference("rt".into())
        );
        assert_eq!(
            firing("me").evaluate(&ctx).unwrap_err(),
            SuppressionError::SelfReference
        );
    }

    #[test]
    fn folder_truth() {
        let mut snap = Snapshot::default();
        let members = [
            ("me", true, false),
            ("on", true, false),
            ("off", false, false),
            ("rt", true, true),
            ("quiet", true, false),
        ];
        for (id, enabled, rt) in members {
            snap.alerts.insert(id.into(), alert(id, enabled, rt));
            let outcome = if id == "quiet" {
                RunOutcome::Normal
            } else {
                RunOutcome::Firing
            };
            snap.states.insert(id.into(), state(Some(outcome)));
        }
        snap.folders.insert(
            "f".into(),
            RefFolder {
                name: "Platform".into(),
                alert_ids: members.iter().map(|m| m.0.to_string()).collect(),
            },
        );
        snap.folders.insert("empty".into(), RefFolder::default());
        let ctx = EvalContext {
            alert_id: Some("me"),
            snapshot: &snap,
            name_members: true,
        };
        let got = in_folder("f").evaluate(&ctx).unwrap();
        assert!(got.value);
        assert_eq!(got.label, "Platform");
        assert_eq!(got.detail, "1 of 2 alerts firing: on");
        assert!(!in_folder("empty").evaluate(&ctx).unwrap().value);
        assert_eq!(
            in_folder("gone").evaluate(&ctx).unwrap_err().code(),
            "ReferenceNotFound"
        );
        snap.states
            .insert("on".into(), state(Some(RunOutcome::Normal)));
        let ctx = EvalContext {
            alert_id: Some("me"),
            snapshot: &snap,
            name_members: true,
        };
        assert!(!in_folder("f").evaluate(&ctx).unwrap().value);
    }

    #[test]
    fn folder_detail_caps_names() {
        let mut snap = Snapshot::default();
        let ids: Vec<String> = (0..15).map(|i| format!("a{i}")).collect();
        for id in &ids {
            snap.alerts.insert(id.clone(), alert(id, true, false));
            snap.states
                .insert(id.clone(), state(Some(RunOutcome::Firing)));
        }
        snap.folders.insert(
            "f".into(),
            RefFolder {
                name: "F".into(),
                alert_ids: ids,
            },
        );
        let ctx = EvalContext {
            alert_id: None,
            snapshot: &snap,
            name_members: true,
        };
        let got = in_folder("f").evaluate(&ctx).unwrap();
        assert!(got.detail.starts_with("15 of 15 alerts firing: "));
        assert_eq!(got.detail.matches(", ").count(), MAX_EVIDENCE - 1);
    }

    #[test]
    fn pass_one_folds_with_negate() {
        let snap = snapshot_with("a", true, Some(RunOutcome::Firing));
        let ctx = EvalContext {
            alert_id: None,
            snapshot: &snap,
            name_members: true,
        };
        let yes = cond(firing("a"), false);
        let no = cond(firing("a"), true);
        let cases = [
            (MatchMode::Any, vec![yes.clone()], Some(true)),
            (MatchMode::Any, vec![no.clone()], Some(false)),
            (MatchMode::Any, vec![no.clone(), yes.clone()], Some(true)),
            (MatchMode::All, vec![no.clone(), yes.clone()], Some(false)),
            (MatchMode::All, vec![yes.clone(), yes.clone()], Some(true)),
            (MatchMode::All, vec![], None),
        ];
        for (match_mode, items, want) in cases {
            let conditions = SuppressionConditions { match_mode, items };
            let got = pass_one(&conditions, &ctx).unwrap();
            assert_eq!(got.value, want, "{conditions:?}");
            assert_eq!(got.conditions.len(), conditions.items.len());
        }
    }

    #[test]
    fn pass_one_error_ends_the_run_but_not_the_dry_run() {
        let snap = snapshot_with("a", true, Some(RunOutcome::Firing));
        let ctx = EvalContext {
            alert_id: None,
            snapshot: &snap,
            name_members: true,
        };
        let conditions = SuppressionConditions {
            match_mode: MatchMode::Any,
            items: vec![cond(firing("gone"), false), cond(firing("a"), false)],
        };
        assert_eq!(
            pass_one(&conditions, &ctx).unwrap_err().code(),
            "ReferenceNotFound"
        );
        let (each, error) = pass_one_each(&conditions, &ctx);
        assert_eq!(error.unwrap().code, "ReferenceNotFound");
        assert_eq!(each.value, None);
        assert_eq!(each.conditions[0].result, None);
        assert_eq!(each.conditions[1].result, Some(true));
    }

    #[test]
    fn decided_without_query_table() {
        let cases = [
            (Combine::Or, None, None),
            (Combine::Or, Some(true), Some(true)),
            (Combine::Or, Some(false), None),
            (Combine::And, None, None),
            (Combine::And, Some(false), Some(false)),
            (Combine::And, Some(true), None),
        ];
        for (c, p, want) in cases {
            assert_eq!(decided_without_query(c, p), want, "{c:?} {p:?}");
        }
    }

    #[test]
    fn combine_table() {
        let cases = [
            (Combine::Or, Some(false), Some(true), true),
            (Combine::Or, Some(false), Some(false), false),
            (Combine::And, Some(true), Some(false), false),
            (Combine::And, Some(true), Some(true), true),
            (Combine::And, None, Some(true), true),
            (Combine::Or, Some(true), None, true),
            (Combine::And, None, None, false),
        ];
        for (c, p, q, want) in cases {
            assert_eq!(combine(c, p, q), want, "{c:?} {p:?} {q:?}");
        }
    }

    #[test]
    fn query_rows_decide_truth() {
        for (len, rows, value) in [
            (0, RowCount::Zero, false),
            (1, RowCount::One, true),
            (2, RowCount::TwoOrMore, true),
        ] {
            let r = QueryRecord::rows(RowCount::from_len(len));
            assert_eq!(r.rows, Some(rows));
            assert_eq!(r.value(), Some(value));
        }
        assert_eq!(QueryRecord::default().value(), None);
        assert_eq!(json::to_value(RowCount::TwoOrMore).unwrap(), "2+");
    }

    #[test]
    fn single_select_table() {
        for ok in [
            "SELECT 1",
            "SELECT 1;",
            "WITH x AS (SELECT 1 AS a) SELECT a FROM x",
            "SELECT * FROM \"deployments\" WHERE status = 'in_progress'",
        ] {
            assert_eq!(single_select(ok), Ok(()), "{ok}");
        }
        for bad in ["SELECT 1; SELECT 2", "DELETE FROM t", "", "SELEC 1"] {
            assert_eq!(
                single_select(bad).unwrap_err().code(),
                "InvalidQuery",
                "{bad}"
            );
        }
    }

    #[test]
    fn check_shape_caps() {
        let many = rule(vec![cond(firing("a"), false); MAX_CONDITIONS + 1], None);
        assert_eq!(
            check_shape(&many).unwrap_err(),
            SuppressionError::TooManyConditions(MAX_CONDITIONS + 1)
        );
        let long = rule(
            vec![],
            Some(&format!("SELECT '{}'", "x".repeat(MAX_SQL_BYTES))),
        );
        assert_eq!(check_shape(&long).unwrap_err().code(), "QueryTooLong");
        let both = rule(
            vec![cond(firing("a"), false), cond(in_folder("f"), true)],
            Some("SELECT 1"),
        );
        assert_eq!(
            check_shape(&both).unwrap(),
            [Reference::Alert("a".into()), Reference::Folder("f".into())]
        );
    }

    #[test]
    fn record_shape_and_summary() {
        let snap = snapshot_with("a", true, Some(RunOutcome::Firing));
        let ctx = EvalContext {
            alert_id: None,
            snapshot: &snap,
            name_members: true,
        };
        let mut rule = rule(vec![cond(firing("a"), false)], Some("SELECT 1"));
        rule.combine = Some(Combine::And);
        let p = pass_one(&rule.conditions, &ctx).unwrap();
        let rec = record(&rule, p, QueryRecord::rows(RowCount::TwoOrMore), None);
        assert!(rec.verdict);
        assert_eq!(
            rec.summary,
            "Suppressed: Alert is firing: A; Query returned 2+ rows"
        );
        let v = json::to_value(&rec).unwrap();
        assert_eq!(v["query"], json::json!({ "ran": true, "rows": "2+" }));
        assert_eq!(v["combine"], "and");
        assert_eq!(v["conditions"][0]["fn"], "alert_firing");
        assert_eq!(v["conditions"][0]["args"]["alert_id"], "a");
        assert_eq!(v["conditions"][0]["label"], "A");
        assert_eq!(v["conditions"][0]["result"], true);
        assert_eq!(v["conditions"][0]["last_outcome"], "firing");
        assert!(v.get("error").is_none());
        let failed = record(
            &rule,
            PassOne {
                value: Some(true),
                conditions: vec![],
            },
            QueryRecord::default(),
            Some(RecordError::from(&SuppressionError::SelfReference)),
        );
        assert!(!failed.verdict);
        assert_eq!(failed.summary, "Not suppressed");
    }
}
