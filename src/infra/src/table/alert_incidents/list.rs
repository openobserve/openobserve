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

//! One page of an org's incidents, filtered, sorted and counted.

use std::collections::{BTreeMap, HashMap};

use config::meta::{
    alerts::{
        incidents::{IncidentSeverity, IncidentStatus, RCA_OFF_START_FAILED, scalar_labels},
        rca_runs::RunState,
    },
    oncall::rca_run::RcaOutcome,
};
use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, FromQueryResult, IntoSimpleExpr,
    Iterable, QueryFilter, QueryOrder, QuerySelect, Select,
    sea_query::{Alias, BinOper, Expr, Func, Order, Query, SimpleExpr},
};
use serde::Serialize;
use utoipa::ToSchema;

use super::{CaseFilter, case_condition};
use crate::{
    db::get_orm_client_ro,
    errors,
    table::{
        ai_chat_sessions::escape_like,
        entity::{alert_incident_alerts, alert_incidents},
    },
};

/// Incidents a label filter reads at most, as labels are matched here and not in SQL.
pub(super) const LABEL_SCAN_MAX: u64 = 20_000;
const LABEL_OPTIONS_MAX: usize = 200;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum OwnerFilter {
    #[default]
    Any,
    Nobody,
    Is(String),
}

/// Where an incident's latest analysis stands.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AiFilter {
    RootCause,
    Inconclusive,
    Failed,
    Running,
    NotRun,
}

impl AiFilter {
    pub const ALL: [Self; 5] = [
        Self::RootCause,
        Self::Inconclusive,
        Self::Failed,
        Self::Running,
        Self::NotRun,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::RootCause => "root_cause",
            Self::Inconclusive => "inconclusive",
            Self::Failed => "failed",
            Self::Running => "running",
            Self::NotRun => "not_run",
        }
    }

    /// The group of a stored state, outcome and reason for not running; none for a completed run
    /// without an outcome.
    pub(super) fn of(
        state: Option<&str>,
        outcome: Option<&str>,
        off_reason: Option<&str>,
    ) -> Option<Self> {
        let Some(state) = state else {
            return Some(if off_reason == Some(RCA_OFF_START_FAILED) {
                Self::Failed
            } else {
                Self::NotRun
            });
        };
        Self::ALL.into_iter().find(|group| {
            let outcomes = group.outcomes();
            group.states().iter().any(|s| s.as_str() == state)
                && (outcomes.is_empty()
                    || outcomes.iter().any(|known| Some(known.as_str()) == outcome))
        })
    }

    /// Empty when no run exists.
    fn states(self) -> &'static [RunState] {
        match self {
            Self::RootCause | Self::Inconclusive => &[RunState::Completed],
            Self::Failed => &[RunState::Failed, RunState::Cancelled],
            Self::Running => &[RunState::Running, RunState::WaitingInput],
            Self::NotRun => &[],
        }
    }

    /// Empty when the states alone decide.
    fn outcomes(self) -> &'static [RcaOutcome] {
        match self {
            Self::RootCause => &[
                RcaOutcome::RootCauseIdentified,
                RcaOutcome::MultipleRootCauses,
                RcaOutcome::ContributingFactor,
            ],
            Self::Inconclusive => &[RcaOutcome::Inconclusive, RcaOutcome::Blocked],
            Self::Failed | Self::Running | Self::NotRun => &[],
        }
    }

    fn condition(self) -> Condition {
        let none_ran = || Condition::all().add(alert_incidents::Column::RcaState.is_null());
        let off_reason = alert_incidents::Column::RcaOffReason;
        if self == Self::NotRun {
            return none_ran().add(
                Condition::any()
                    .add(off_reason.is_null())
                    .add(off_reason.ne(RCA_OFF_START_FAILED)),
            );
        }
        let states = self.states().iter().map(|state| state.as_str());
        let mut condition = Condition::all().add(alert_incidents::Column::RcaState.is_in(states));
        if self == Self::Failed {
            return Condition::any()
                .add(condition)
                .add(none_ran().add(off_reason.eq(RCA_OFF_START_FAILED)));
        }
        if !self.outcomes().is_empty() {
            let outcomes = self.outcomes().iter().map(|outcome| outcome.as_str());
            condition = condition.add(alert_incidents::Column::RcaOutcome.is_in(outcomes));
        }
        condition
    }
}

impl std::str::FromStr for AiFilter {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        Self::ALL
            .into_iter()
            .find(|group| group.as_str() == s)
            .ok_or("invalid ai filter")
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum IncidentSort {
    #[default]
    LastAlert,
    /// Ascending puts P1 first; resolved incidents come last in both orders.
    Severity,
    Opened,
    /// Keeps resolved incidents only.
    Resolved,
    Firings,
}

impl std::str::FromStr for IncidentSort {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "last_alert" => Ok(Self::LastAlert),
            "severity" => Ok(Self::Severity),
            "opened" => Ok(Self::Opened),
            "resolved" => Ok(Self::Resolved),
            "firings" => Ok(Self::Firings),
            _ => Err("invalid incident sort"),
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum SortOrder {
    Asc,
    #[default]
    Desc,
}

impl std::str::FromStr for SortOrder {
    type Err = &'static str;

    fn from_str(s: &str) -> Result<Self, Self::Err> {
        match s {
            "asc" => Ok(Self::Asc),
            "desc" => Ok(Self::Desc),
            _ => Err("invalid sort order"),
        }
    }
}

impl From<SortOrder> for Order {
    fn from(order: SortOrder) -> Self {
        match order {
            SortOrder::Asc => Self::Asc,
            SortOrder::Desc => Self::Desc,
        }
    }
}

/// Which incidents a page keeps; an empty list filters nothing.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IncidentFilter {
    pub cases: CaseFilter,
    pub statuses: Vec<IncidentStatus>,
    pub severities: Vec<IncidentSeverity>,
    pub owner: OwnerFilter,
    pub ai: Vec<AiFilter>,
    /// Any value of one key, and every key.
    pub labels: BTreeMap<String, Vec<String>>,
    /// Part of the title, a label or a fired alert's name, the whole id, or the name of a severity
    /// or status.
    pub text: Option<String>,
    pub resolved_since: Option<i64>,
    /// The id of the alert that opened the incident.
    pub opening_alert: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IncidentPageQuery {
    pub filter: IncidentFilter,
    pub sort: IncidentSort,
    pub order: SortOrder,
    pub limit: u64,
    pub offset: u64,
}

#[derive(Clone, Debug, PartialEq)]
pub struct IncidentPage {
    /// Without `topology_context`.
    pub rows: Vec<alert_incidents::Model>,
    pub total: u64,
    /// Every severity, counted as if the page did not filter by it.
    pub severity_counts: BTreeMap<String, u64>,
    /// A label filter hit its read limit, so the counts and the last pages miss incidents.
    pub labels_cut: bool,
}

/// One label of the incidents a filter keeps, on `count` of them.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, ToSchema)]
// Dashboards already publish a `LabelOption` schema, and the spec keeps one per name.
#[schema(as = IncidentLabelOption)]
pub struct LabelOption {
    pub key: String,
    pub value: String,
    pub count: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, ToSchema)]
pub struct LabelOptions {
    /// Most common first.
    pub labels: Vec<LabelOption>,
    /// More labels, or incidents not read, exist.
    pub cut: bool,
}

/// What [read_page] reads, whatever built it.
pub(super) struct PageRead<'a> {
    /// Every filter but severity and labels.
    pub condition: Condition,
    pub severities: &'a [IncidentSeverity],
    pub labels: &'a BTreeMap<String, Vec<String>>,
    pub order: Vec<(SimpleExpr, Order)>,
    pub limit: u64,
    pub offset: u64,
}

impl PageRead<'_> {
    fn keeps(&self, severity: &str) -> bool {
        self.severities.is_empty() || self.severities.iter().any(|s| s.as_str() == severity)
    }

    fn filters_labels(&self) -> bool {
        self.labels.values().any(|values| !values.is_empty())
    }
}

#[derive(FromQueryResult)]
struct Labelled {
    id: String,
    severity: String,
    group_values: serde_json::Value,
}

pub async fn page(org_id: &str, query: &IncidentPageQuery) -> Result<IncidentPage, errors::Error> {
    page_with(get_orm_client_ro().await, org_id, query).await
}

/// [`page`] on a given connection.
pub async fn page_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    query: &IncidentPageQuery,
) -> Result<IncidentPage, errors::Error> {
    read_page(conn, &page_read(org_id, query), LABEL_SCAN_MAX).await
}

/// The labels of the incidents `filter` keeps.
pub async fn label_options(
    org_id: &str,
    filter: &IncidentFilter,
) -> Result<LabelOptions, errors::Error> {
    label_options_with(get_orm_client_ro().await, org_id, filter).await
}

/// [`label_options`] on a given connection.
pub async fn label_options_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    filter: &IncidentFilter,
) -> Result<LabelOptions, errors::Error> {
    let order = sort_columns(IncidentSort::LastAlert, SortOrder::Desc, &filter.statuses);
    let query = labelled_query(filter_condition(org_id, filter), &order);
    let (rows, rows_cut) = read_labelled(conn, query, LABEL_SCAN_MAX).await?;
    let mut counts: HashMap<(String, String), u64> = HashMap::new();
    for row in rows
        .iter()
        .filter(|row| matches_labels(&row.group_values, &filter.labels))
    {
        for label in scalar_labels(&row.group_values) {
            *counts.entry(label).or_default() += 1;
        }
    }
    let mut labels: Vec<LabelOption> = counts
        .into_iter()
        .map(|((key, value), count)| LabelOption { key, value, count })
        .collect();
    labels.sort_by(|a, b| (b.count, &a.key, &a.value).cmp(&(a.count, &b.key, &b.value)));
    let cut = rows_cut || labels.len() > LABEL_OPTIONS_MAX;
    labels.truncate(LABEL_OPTIONS_MAX);
    Ok(LabelOptions { labels, cut })
}

pub(super) async fn read_page<C: ConnectionTrait>(
    conn: &C,
    read: &PageRead<'_>,
    scan_max: u64,
) -> Result<IncidentPage, errors::Error> {
    if read.filters_labels() {
        return labelled_page(conn, read, scan_max).await;
    }
    let counted: Vec<(String, i64)> = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Severity)
        .column_as(alert_incidents::Column::Id.count(), "incidents")
        .filter(read.condition.clone())
        .group_by(alert_incidents::Column::Severity)
        .into_tuple()
        .all(conn)
        .await?;
    let severity_counts = all_severities(
        counted
            .into_iter()
            .map(|(severity, n)| (severity, n.unsigned_abs())),
    );
    let total = severity_counts
        .iter()
        .filter(|(severity, _)| read.keeps(severity))
        .map(|(_, n)| n)
        .sum();
    let rows = if read.offset >= total {
        Vec::new()
    } else {
        let mut query = alert_incidents::Entity::find()
            .select_only()
            .columns(listed_columns())
            .filter(read.condition.clone())
            .limit(bindable(read.limit))
            .offset(bindable(read.offset));
        if let Some(condition) = severity_condition(read.severities) {
            query = query.filter(condition);
        }
        ordered(query, &read.order).all(conn).await?
    };
    Ok(IncidentPage {
        rows,
        total,
        severity_counts,
        labels_cut: false,
    })
}

/// Every column a list shows; `topology_context` can be megabytes a row.
pub(super) fn listed_columns() -> impl Iterator<Item = alert_incidents::Column> {
    alert_incidents::Column::iter()
        .filter(|column| !matches!(column, alert_incidents::Column::TopologyContext))
}

/// Every filter but severity and labels.
pub(super) fn base_condition(org_id: &str, filter: &IncidentFilter) -> Condition {
    let mut condition = Condition::all().add(alert_incidents::Column::OrgId.eq(org_id));
    if let Some(cases) = case_condition(filter.cases) {
        condition = condition.add(cases);
    }
    if !filter.statuses.is_empty() {
        let statuses = filter.statuses.iter().map(ToString::to_string);
        condition = condition.add(alert_incidents::Column::Status.is_in(statuses));
    }
    condition = match &filter.owner {
        OwnerFilter::Any => condition,
        OwnerFilter::Nobody => condition.add(alert_incidents::Column::AssignedTo.is_null()),
        // Older rows keep the email as it was typed.
        OwnerFilter::Is(user) => condition.add(
            Expr::expr(Func::lower(
                alert_incidents::Column::AssignedTo.into_simple_expr(),
            ))
            .eq(user.to_lowercase()),
        ),
    };
    if !filter.ai.is_empty() {
        let any = filter
            .ai
            .iter()
            .fold(Condition::any(), |any, group| any.add(group.condition()));
        condition = condition.add(any);
    }
    if let Some(since) = filter.resolved_since {
        condition = condition.add(alert_incidents::Column::ResolvedAt.gte(since));
    }
    if let Some(alert) = &filter.opening_alert {
        condition = condition.add(alert_incidents::Column::OpeningAlertId.eq(alert));
    }
    let text = filter.text.as_deref().map(str::trim);
    if let Some(text) = text.filter(|text| !text.is_empty()) {
        condition = condition.add(text_condition(text));
    }
    condition
}

/// `sort` with its ties over the asked `statuses`; the id last, so no two pages share or skip an
/// incident.
pub(super) fn sort_columns(
    sort: IncidentSort,
    order: SortOrder,
    statuses: &[IncidentStatus],
) -> Vec<(SimpleExpr, Order)> {
    use alert_incidents::Column;
    let column = |column: Column, order: Order| (column.into_simple_expr(), order);
    let mut columns = match sort {
        IncidentSort::LastAlert => vec![column(Column::LastAlertAt, order.into())],
        IncidentSort::Severity => {
            let by_severity = [
                column(Column::Severity, order.into()),
                column(Column::LastAlertAt, Order::Desc),
            ];
            let resolved_last = mixes_resolved(statuses).then(resolved_last);
            resolved_last.into_iter().chain(by_severity).collect()
        }
        IncidentSort::Opened => vec![column(Column::CreatedAt, order.into())],
        IncidentSort::Resolved => vec![column(Column::ResolvedAt, order.into())],
        IncidentSort::Firings => vec![
            column(Column::AlertCount, order.into()),
            column(Column::LastAlertAt, Order::Desc),
        ],
    };
    columns.push(column(Column::Id, Order::Desc));
    columns
}

/// Whether `statuses`, all of them when empty, ask for resolved and unresolved incidents.
fn mixes_resolved(statuses: &[IncidentStatus]) -> bool {
    let resolved = |status: &IncidentStatus| *status == IncidentStatus::Resolved;
    statuses.is_empty() || (statuses.iter().any(resolved) && !statuses.iter().all(resolved))
}

fn resolved_last() -> (SimpleExpr, Order) {
    let status = Expr::col((alert_incidents::Entity, alert_incidents::Column::Status));
    let is_resolved = status.eq(SimpleExpr::Constant("resolved".into()));
    (is_resolved, Order::Asc)
}

/// The databases place NULL differently, so sorting by the close keeps closed incidents only.
pub(super) fn sort_condition(sort: IncidentSort) -> Option<SimpleExpr> {
    (sort == IncidentSort::Resolved)
        .then(|| alert_incidents::Column::Status.eq(IncidentStatus::Resolved.to_string()))
}

fn page_read<'a>(org_id: &str, query: &'a IncidentPageQuery) -> PageRead<'a> {
    PageRead {
        condition: base_condition(org_id, &query.filter).add_option(sort_condition(query.sort)),
        severities: &query.filter.severities,
        labels: &query.filter.labels,
        order: sort_columns(query.sort, query.order, &query.filter.statuses),
        limit: query.limit,
        offset: query.offset,
    }
}

/// Every filter but labels, which SQL cannot match the same way on both databases.
fn filter_condition(org_id: &str, filter: &IncidentFilter) -> Condition {
    base_condition(org_id, filter).add_option(severity_condition(&filter.severities))
}

fn severity_condition(severities: &[IncidentSeverity]) -> Option<SimpleExpr> {
    (!severities.is_empty())
        .then(|| alert_incidents::Column::Severity.is_in(severities.iter().map(|s| s.as_str())))
}

fn text_condition(text: &str) -> Condition {
    // SQLite lowers ASCII only; lowering both sides in SQL still matches other text as typed.
    let holds = |column: SimpleExpr, text: &str| {
        let pattern = format!("%{}%", escape_like(text));
        let pattern = SimpleExpr::from(Func::lower(Expr::val(pattern)))
            .binary(BinOper::Escape, SimpleExpr::Constant('\\'.into()));
        SimpleExpr::from(Func::lower(column)).binary(BinOper::Like, pattern)
    };
    let fired = Query::select()
        .expr(Expr::val(1))
        .from(alert_incident_alerts::Entity)
        .and_where(
            Expr::col((
                alert_incident_alerts::Entity,
                alert_incident_alerts::Column::IncidentId,
            ))
            .equals((alert_incidents::Entity, alert_incidents::Column::Id)),
        )
        .and_where(holds(
            alert_incident_alerts::Column::AlertName.into_simple_expr(),
            text,
        ))
        .to_owned();
    let labels = label_texts(text).into_iter().map(|text| {
        let stored = alert_incidents::Column::GroupValues.into_simple_expr();
        holds(Func::cast_as(stored, Alias::new("text")).into(), &text)
    });
    let severity = named_severity(text).map(|s| alert_incidents::Column::Severity.eq(s.as_str()));
    let status = named_status(text).map(|s| alert_incidents::Column::Status.eq(s.to_string()));
    labels.fold(
        Condition::any()
            .add(holds(
                alert_incidents::Column::Title.into_simple_expr(),
                text,
            ))
            .add(alert_incidents::Column::Id.eq(text))
            .add(Expr::exists(fired))
            .add_option(severity)
            .add_option(status),
        Condition::add,
    )
}

/// Letters of a word before it is read as a severity or a status, which match many incidents.
const NAME_MIN_CHARS: usize = 3;

/// The entry whose name `text` starts, in any case.
fn named<T: Copy>(names: &[(&str, T)], text: &str) -> Option<T> {
    let text = text.to_lowercase();
    names
        .iter()
        .find(|(name, _)| text.len() >= NAME_MIN_CHARS && name.starts_with(&text))
        .map(|(_, value)| *value)
}

fn named_severity(text: &str) -> Option<IncidentSeverity> {
    use IncidentSeverity::{P1, P2, P3, P4};
    [P1, P2, P3, P4]
        .into_iter()
        .find(|severity| severity.as_str().eq_ignore_ascii_case(text))
        .or_else(|| {
            let names = [("critical", P1), ("high", P2), ("medium", P3), ("low", P4)];
            named(&names, text)
        })
}

fn named_status(text: &str) -> Option<IncidentStatus> {
    use IncidentStatus::{Acknowledged, Open, Resolved};
    let names = [
        ("open", Open),
        ("acknowledged", Acknowledged),
        ("resolved", Resolved),
    ];
    named(&names, text)
}

/// What `text` can look like inside the labels' stored JSON, also when typed as `key=value`.
fn label_texts(text: &str) -> Vec<String> {
    // Punctuation alone would match the JSON itself.
    if !text.contains(char::is_alphanumeric) {
        return Vec::new();
    }
    let in_json = |text: &str| {
        let quoted = serde_json::Value::from(text).to_string();
        quoted[1..quoted.len() - 1].to_string()
    };
    let mut texts = vec![in_json(text)];
    if let Some((key, value)) = text.split_once('=') {
        // Postgres prints a space after the colon, SQLite keeps the text as written.
        for colon in [":", ": "] {
            texts.push(format!(r#"{}"{colon}"{}"#, in_json(key), in_json(value)));
        }
    }
    texts
}

fn matches_labels(
    group_values: &serde_json::Value,
    wanted: &BTreeMap<String, Vec<String>>,
) -> bool {
    let mut wanted = wanted
        .iter()
        .filter(|(_, values)| !values.is_empty())
        .peekable();
    if wanted.peek().is_none() {
        return true;
    }
    let labels = scalar_labels(group_values);
    wanted.all(|(key, values)| labels.get(key).is_some_and(|label| values.contains(label)))
}

/// P1 to P4, zero included, and any other level a row holds.
fn all_severities(counts: impl IntoIterator<Item = (String, u64)>) -> BTreeMap<String, u64> {
    use IncidentSeverity::{P1, P2, P3, P4};
    let mut all: BTreeMap<String, u64> = [P1, P2, P3, P4].map(|s| (s.to_string(), 0)).into();
    for (severity, n) in counts {
        *all.entry(severity).or_default() += n;
    }
    all
}

/// Both databases take a page bound as a signed number.
fn bindable(n: u64) -> u64 {
    n.min(i64::MAX.unsigned_abs())
}

fn ordered(
    query: Select<alert_incidents::Entity>,
    order: &[(SimpleExpr, Order)],
) -> Select<alert_incidents::Entity> {
    order.iter().fold(query, |query, (column, order)| {
        query.order_by(column.clone(), order.clone())
    })
}

fn labelled_query(
    condition: Condition,
    order: &[(SimpleExpr, Order)],
) -> Select<alert_incidents::Entity> {
    let query = alert_incidents::Entity::find()
        .select_only()
        .columns([
            alert_incidents::Column::Id,
            alert_incidents::Column::Severity,
            alert_incidents::Column::GroupValues,
        ])
        .filter(condition);
    ordered(query, order)
}

/// At most `max` rows, and whether more exist.
async fn read_labelled<C: ConnectionTrait>(
    conn: &C,
    query: Select<alert_incidents::Entity>,
    max: u64,
) -> Result<(Vec<Labelled>, bool), errors::Error> {
    let mut rows: Vec<Labelled> = query
        .limit(max.saturating_add(1))
        .into_model()
        .all(conn)
        .await?;
    let max = usize::try_from(max).unwrap_or(usize::MAX);
    let cut = rows.len() > max;
    rows.truncate(max);
    Ok((rows, cut))
}

/// [read_page] with a label filter: the scan keeps the page's order, so a cut costs last pages.
async fn labelled_page<C: ConnectionTrait>(
    conn: &C,
    read: &PageRead<'_>,
    scan_max: u64,
) -> Result<IncidentPage, errors::Error> {
    let query = labelled_query(read.condition.clone(), &read.order);
    let (mut rows, labels_cut) = read_labelled(conn, query, scan_max).await?;
    rows.retain(|row| matches_labels(&row.group_values, read.labels));
    let severity_counts = all_severities(rows.iter().map(|row| (row.severity.clone(), 1)));
    rows.retain(|row| read.keeps(&row.severity));
    let total = rows.len() as u64;
    let ids: Vec<String> = rows
        .into_iter()
        .skip(usize::try_from(read.offset).unwrap_or(usize::MAX))
        .take(usize::try_from(read.limit).unwrap_or(usize::MAX))
        .map(|row| row.id)
        .collect();
    Ok(IncidentPage {
        rows: rows_in_order(conn, &ids).await?,
        total,
        severity_counts,
        labels_cut,
    })
}

async fn rows_in_order<C: ConnectionTrait>(
    conn: &C,
    ids: &[String],
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let mut found: HashMap<String, alert_incidents::Model> = alert_incidents::Entity::find()
        .select_only()
        .columns(listed_columns())
        .filter(alert_incidents::Column::Id.is_in(ids))
        .all(conn)
        .await?
        .into_iter()
        .map(|row| (row.id.clone(), row))
        .collect();
    Ok(ids.iter().filter_map(|id| found.remove(id)).collect())
}

#[cfg(test)]
mod tests {
    use sea_orm::{
        ActiveModelTrait, DatabaseConnection, DbBackend, QueryTrait, Set, Statement, Value,
    };
    use serde_json::json;

    use super::{
        super::{
            new_incident,
            tests::{drop_kind_schema, kind_backends, link_at},
        },
        *,
    };

    const ORG: &str = "acme";

    fn incident(id: &str, severity: &str, at: i64) -> alert_incidents::ActiveModel {
        let span = (at, at);
        let mut row = new_incident(ORG, severity, json!({}), "service", span, None, None, None);
        row.id = Set(id.to_string());
        row.created_at = Set(at);
        row
    }

    async fn put(db: &DatabaseConnection, rows: Vec<alert_incidents::ActiveModel>) {
        for row in rows {
            row.insert(db).await.unwrap();
        }
    }

    fn page_of(filter: IncidentFilter) -> IncidentPageQuery {
        IncidentPageQuery {
            filter,
            limit: 20,
            ..Default::default()
        }
    }

    async fn ids(db: &DatabaseConnection, query: &IncidentPageQuery) -> Vec<String> {
        let page = page_with(db, ORG, query).await.unwrap();
        page.rows.into_iter().map(|row| row.id).collect()
    }

    fn labels(wanted: &[(&str, &[&str])]) -> BTreeMap<String, Vec<String>> {
        wanted
            .iter()
            .map(|(key, values)| {
                (
                    key.to_string(),
                    values.iter().map(|v| v.to_string()).collect(),
                )
            })
            .collect()
    }

    fn filtered(backend: DbBackend, filter: &IncidentFilter) -> Statement {
        alert_incidents::Entity::find()
            .select_only()
            .column(alert_incidents::Column::Id)
            .filter(filter_condition(ORG, filter))
            .build(backend)
    }

    /// The WHERE clause `filter` builds, after the org's.
    fn clause(backend: DbBackend, filter: &IncidentFilter) -> String {
        let sql = filtered(backend, filter).to_string();
        let org = r#"WHERE "alert_incidents"."org_id" = 'acme'"#;
        let (_, rest) = sql.split_once(org).unwrap();
        rest.trim_start_matches(" AND ")
            .replace(r#""alert_incidents"."#, "")
    }

    #[test]
    fn each_filter_builds_one_clause_and_the_same_on_both_backends() {
        let all = IncidentFilter::default;
        let table = [
            (all(), ""),
            (
                IncidentFilter {
                    cases: CaseFilter::NoCases,
                    ..all()
                },
                r#""security_case" = FALSE"#,
            ),
            (
                IncidentFilter {
                    statuses: vec![IncidentStatus::Open, IncidentStatus::Acknowledged],
                    severities: vec![IncidentSeverity::P1],
                    ..all()
                },
                r#""status" IN ('open', 'acknowledged') AND "severity" IN ('P1')"#,
            ),
            (
                IncidentFilter {
                    owner: OwnerFilter::Nobody,
                    ..all()
                },
                r#""assigned_to" IS NULL"#,
            ),
            (
                IncidentFilter {
                    owner: OwnerFilter::Is("ana@example.com".to_string()),
                    ..all()
                },
                r#"LOWER("assigned_to") = 'ana@example.com'"#,
            ),
            (
                IncidentFilter {
                    ai: vec![AiFilter::Failed, AiFilter::NotRun],
                    ..all()
                },
                r#"("rca_state" IN ('failed', 'cancelled') OR ("rca_state" IS NULL AND "rca_off_reason" = 'start_failed') OR ("rca_state" IS NULL AND ("rca_off_reason" IS NULL OR "rca_off_reason" <> 'start_failed')))"#,
            ),
            (
                IncidentFilter {
                    ai: vec![AiFilter::Inconclusive],
                    ..all()
                },
                r#"("rca_state" IN ('completed') AND "rca_outcome" IN ('inconclusive', 'blocked'))"#,
            ),
            (
                IncidentFilter {
                    resolved_since: Some(7),
                    ..all()
                },
                r#""resolved_at" >= 7"#,
            ),
            (
                IncidentFilter {
                    opening_alert: Some("a1".to_string()),
                    ..all()
                },
                r#""opening_alert_id" = 'a1'"#,
            ),
            (
                IncidentFilter {
                    text: Some("  ".to_string()),
                    labels: labels(&[("service", &["api"])]),
                    ..all()
                },
                "",
            ),
        ];
        for (filter, expected) in table {
            for backend in [DbBackend::Postgres, DbBackend::Sqlite] {
                assert_eq!(clause(backend, &filter), expected, "{backend:?} {filter:?}");
            }
        }
    }

    #[test]
    fn a_text_filter_escapes_its_wildcards_on_both_backends() {
        let filter = IncidentFilter {
            text: Some("100%_".to_string()),
            ..Default::default()
        };
        let postgres = clause(DbBackend::Postgres, &filter);
        assert_eq!(
            postgres,
            r#"(LOWER("title") LIKE LOWER(E'%100\\%\\_%') ESCAPE E'\\' OR "id" = CAST('100%_' AS bpchar) OR EXISTS(SELECT 1 FROM "alert_incident_alerts" WHERE "alert_incident_alerts"."incident_id" = "id" AND LOWER("alert_incident_alerts"."alert_name") LIKE LOWER(E'%100\\%\\_%') ESCAPE E'\\') OR LOWER(CAST("group_values" AS text)) LIKE LOWER(E'%100\\%\\_%') ESCAPE E'\\')"#
        );
        // Printing a statement misreads SQLite's one-backslash escape, so its parts are compared.
        let sqlite = filtered(DbBackend::Sqlite, &filter);
        assert!(
            sqlite.sql.ends_with(
                r#"AND (LOWER("alert_incidents"."title") LIKE LOWER(?) ESCAPE '\' OR "alert_incidents"."id" = CAST(? AS bpchar) OR EXISTS(SELECT ? FROM "alert_incident_alerts" WHERE "alert_incident_alerts"."incident_id" = "alert_incidents"."id" AND LOWER("alert_incident_alerts"."alert_name") LIKE LOWER(?) ESCAPE '\') OR LOWER(CAST("alert_incidents"."group_values" AS text)) LIKE LOWER(?) ESCAPE '\')"#
            ),
            "{}",
            sqlite.sql
        );
        let pattern = r"%100\%\_%";
        let bound: Vec<Value> = vec![
            ORG.into(),
            pattern.into(),
            "100%_".into(),
            1i32.into(),
            pattern.into(),
            pattern.into(),
        ];
        assert_eq!(sqlite.values.unwrap().0, bound);
    }

    #[test]
    fn an_ai_group_is_the_one_its_filter_finds() {
        for (state, outcome, group) in [
            (Some("running"), None, Some(AiFilter::Running)),
            (Some("waiting_input"), None, Some(AiFilter::Running)),
            (Some("cancelled"), None, Some(AiFilter::Failed)),
            (
                Some("completed"),
                Some("multiple_root_causes"),
                Some(AiFilter::RootCause),
            ),
            (
                Some("completed"),
                Some("blocked"),
                Some(AiFilter::Inconclusive),
            ),
            (Some("completed"), None, None),
        ] {
            let found = AiFilter::of(state, outcome, None);
            assert_eq!(found, group, "{state:?} {outcome:?}");
        }
        for (off_reason, group) in [
            (None, AiFilter::NotRun),
            (Some("l0_off"), AiFilter::NotRun),
            (Some(RCA_OFF_START_FAILED), AiFilter::Failed),
        ] {
            let found = AiFilter::of(None, None, off_reason);
            assert_eq!(found, Some(group), "{off_reason:?}");
        }
        for group in AiFilter::ALL {
            assert_eq!(group.as_str().parse(), Ok(group));
        }
        assert!("rootcause".parse::<AiFilter>().is_err());
    }

    #[test]
    fn sorts_and_orders_parse_their_wire_values_only() {
        assert_eq!("last_alert".parse(), Ok(IncidentSort::LastAlert));
        assert_eq!("severity".parse(), Ok(IncidentSort::Severity));
        assert_eq!("opened".parse(), Ok(IncidentSort::Opened));
        assert_eq!("resolved".parse(), Ok(IncidentSort::Resolved));
        assert_eq!("firings".parse(), Ok(IncidentSort::Firings));
        assert!("title".parse::<IncidentSort>().is_err());
        assert_eq!("asc".parse(), Ok(SortOrder::Asc));
        assert!("ASC".parse::<SortOrder>().is_err());
    }

    #[tokio::test]
    async fn pages_of_tied_incidents_share_and_skip_none_at_any_offset() {
        for (name, db, schema) in kind_backends().await {
            let rows = (0..45).map(|n| incident(&format!("i{n:02}"), "P2", 100));
            put(&db, rows.collect()).await;
            let newest_first: Vec<String> = (0..45).rev().map(|n| format!("i{n:02}")).collect();
            for offset in [0, 5, 30, 45] {
                let query = IncidentPageQuery {
                    offset: offset as u64,
                    ..page_of(IncidentFilter::default())
                };
                let end = (offset + 20).min(45);
                assert_eq!(ids(&db, &query).await, newest_first[offset..end], "{name}");
                let listed = super::super::list_with(&db, ORG, None, 20, offset as u64).await;
                let listed: Vec<String> = listed.unwrap().into_iter().map(|row| row.id).collect();
                assert_eq!(
                    listed,
                    newest_first[offset..end],
                    "{name}: list at {offset}"
                );
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn each_sort_orders_and_breaks_its_ties() {
        use IncidentSort::{Firings, LastAlert, Opened, Resolved, Severity};
        let resolved = |id: &str, severity: &str, at: i64, resolved_at: i64| {
            let mut row = incident(id, severity, at);
            row.status = Set("resolved".to_string());
            row.resolved_at = Set(Some(resolved_at));
            row
        };
        for (name, db, schema) in kind_backends().await {
            let mut late_alert = incident("a", "P2", 1);
            late_alert.last_alert_at = Set(9);
            late_alert.alert_count = Set(7);
            put(
                &db,
                vec![
                    late_alert,
                    incident("b", "P1", 2),
                    resolved("c", "P1", 3, 50),
                    resolved("d", "P4", 4, 40),
                ],
            )
            .await;
            for (sort, order, expected) in [
                (LastAlert, SortOrder::Desc, vec!["a", "d", "c", "b"]),
                (LastAlert, SortOrder::Asc, vec!["b", "c", "d", "a"]),
                (Severity, SortOrder::Asc, vec!["b", "a", "c", "d"]),
                (Severity, SortOrder::Desc, vec!["a", "b", "d", "c"]),
                (Opened, SortOrder::Desc, vec!["d", "c", "b", "a"]),
                (Resolved, SortOrder::Desc, vec!["c", "d"]),
                (Resolved, SortOrder::Asc, vec!["d", "c"]),
                (Firings, SortOrder::Desc, vec!["a", "d", "c", "b"]),
                (Firings, SortOrder::Asc, vec!["d", "c", "b", "a"]),
            ] {
                let query = IncidentPageQuery {
                    sort,
                    order,
                    ..page_of(IncidentFilter::default())
                };
                assert_eq!(
                    ids(&db, &query).await,
                    expected,
                    "{name}: {sort:?} {order:?}"
                );
                let page = page_with(&db, ORG, &query).await.unwrap();
                assert_eq!(page.total, expected.len() as u64, "{name}: {sort:?}");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[test]
    fn a_severity_sort_puts_resolved_incidents_last_only_among_unresolved_ones() {
        use IncidentStatus::{Acknowledged, Open, Resolved};
        for (statuses, mixed) in [
            (vec![], true),
            (vec![Open, Resolved], true),
            (vec![Open, Acknowledged], false),
            (vec![Resolved], false),
        ] {
            let columns = |sort| sort_columns(sort, SortOrder::Asc, &statuses).len();
            let expected = if mixed { 4 } else { 3 };
            assert_eq!(columns(IncidentSort::Severity), expected, "{statuses:?}");
            assert_eq!(columns(IncidentSort::Opened), 2, "{statuses:?}");
        }
    }

    #[tokio::test]
    async fn severity_counts_ignore_the_severity_filter_and_the_total_does_not() {
        for (name, db, schema) in kind_backends().await {
            let mut elsewhere = incident("other", "P1", 1);
            elsewhere.org_id = Set("other".to_string());
            let mut closed = incident("closed", "P1", 1);
            closed.status = Set("resolved".to_string());
            put(
                &db,
                vec![
                    incident("a", "P1", 1),
                    incident("b", "P1", 2),
                    incident("c", "P3", 3),
                    elsewhere,
                    closed,
                ],
            )
            .await;
            let open_p1 = IncidentFilter {
                statuses: vec![IncidentStatus::Open],
                severities: vec![IncidentSeverity::P1],
                ..Default::default()
            };
            for filter in [
                open_p1.clone(),
                IncidentFilter {
                    labels: labels(&[("service", &[])]),
                    ..open_p1
                },
            ] {
                let page = page_with(&db, ORG, &page_of(filter)).await.unwrap();
                assert_eq!((page.rows.len(), page.total), (2, 2), "{name}");
                let counts: Vec<u64> = page.severity_counts.values().copied().collect();
                assert_eq!(counts, [2, 0, 1, 0], "{name}: P1 to P4");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn text_finds_a_label_by_its_value_or_as_key_and_value() {
        for (name, db, schema) in kind_backends().await {
            let on = |id: &str, group: serde_json::Value| {
                let mut row = incident(id, "P2", 1);
                row.group_values = Set(group);
                row
            };
            put(
                &db,
                vec![
                    on("i1", json!({"service": "checkout", "zone": "a"})),
                    on("i2", json!({"host": "Web-1", "path": "C:\\logs"})),
                ],
            )
            .await;
            for (text, expected) in [
                ("checkout", vec!["i1"]),
                ("web-1", vec!["i2"]),
                ("service=check", vec!["i1"]),
                ("zone=checkout", vec![]),
                ("C:\\logs", vec!["i2"]),
                (":", vec![]),
                ("\"", vec![]),
            ] {
                let query = page_of(IncidentFilter {
                    text: Some(text.to_string()),
                    ..Default::default()
                });
                assert_eq!(ids(&db, &query).await, expected, "{name}: {text}");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn an_owner_is_found_in_any_spelling_of_the_email() {
        for (name, db, schema) in kind_backends().await {
            let mut row = incident("i1", "P2", 1);
            row.assigned_to = Set(Some("Ana@Example.com".to_string()));
            put(&db, vec![row, incident("i2", "P2", 1)]).await;
            for owner in ["ana@example.com", "ANA@example.com"] {
                let query = page_of(IncidentFilter {
                    owner: OwnerFilter::Is(owner.to_string()),
                    ..Default::default()
                });
                assert_eq!(ids(&db, &query).await, ["i1"], "{name}: {owner}");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[test]
    fn text_names_a_severity_or_a_status_by_its_first_letters() {
        for (text, severity) in [
            ("p1", Some(IncidentSeverity::P1)),
            ("P4", Some(IncidentSeverity::P4)),
            ("Critical", Some(IncidentSeverity::P1)),
            ("med", Some(IncidentSeverity::P3)),
            ("hi", None),
            ("p", None),
            ("highest", None),
        ] {
            assert_eq!(named_severity(text), severity, "{text}");
        }
        for (text, status) in [
            ("Open", Some(IncidentStatus::Open)),
            ("ack", Some(IncidentStatus::Acknowledged)),
            ("resolved", Some(IncidentStatus::Resolved)),
            ("re", None),
            ("opened", None),
        ] {
            assert_eq!(named_status(text), status, "{text}");
        }
    }

    #[tokio::test]
    async fn a_filter_finds_by_severity_status_opening_alert_and_a_run_that_never_started() {
        for (name, db, schema) in kind_backends().await {
            let mut opened = incident("a", "P1", 3);
            opened.opening_alert_id = Set(Some("a1".to_string()));
            let mut never_started = incident("b", "P2", 2);
            never_started.rca_off_reason = Set(Some(RCA_OFF_START_FAILED.to_string()));
            never_started.status = Set("resolved".to_string());
            let mut off = incident("c", "P2", 1);
            off.rca_off_reason = Set(Some("l0_off".to_string()));
            put(&db, vec![opened, never_started, off]).await;

            let text = |text: &str| IncidentFilter {
                text: Some(text.to_string()),
                ..Default::default()
            };
            let ai = |group| IncidentFilter {
                ai: vec![group],
                ..Default::default()
            };
            let by_alert = IncidentFilter {
                opening_alert: Some("a1".to_string()),
                ..Default::default()
            };
            for (filter, expected) in [
                (text("P1"), vec!["a"]),
                (text("high"), vec!["b", "c"]),
                (text("resolved"), vec!["b"]),
                (ai(AiFilter::Failed), vec!["b"]),
                (ai(AiFilter::NotRun), vec!["a", "c"]),
                (by_alert, vec!["a"]),
            ] {
                let found = ids(&db, &page_of(filter.clone())).await;
                assert_eq!(found, expected, "{name} {filter:?}");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn text_finds_a_title_an_alert_name_or_a_whole_id_literally() {
        for (name, db, schema) in kind_backends().await {
            let titled = |id: &str, title: &str| {
                let mut row = incident(id, "P2", 1);
                row.title = Set(Some(title.to_string()));
                row
            };
            put(
                &db,
                vec![
                    titled("i1", "Disk at 100%_full"),
                    titled("i2", "Disk at 100 files"),
                    titled("i3", "École down"),
                    incident("i4", "P2", 1),
                ],
            )
            .await;
            link_at(&db, "i4", "Checkout OOM", "alert", 1).await;
            for (text, expected) in [
                ("100%_", vec!["i1"]),
                ("disk AT", vec!["i2", "i1"]),
                ("École", vec!["i3"]),
                ("oom", vec!["i4"]),
                ("i4", vec!["i4"]),
                ("4", vec![]),
                ("\\", vec![]),
            ] {
                let query = page_of(IncidentFilter {
                    text: Some(text.to_string()),
                    ..Default::default()
                });
                assert_eq!(ids(&db, &query).await, expected, "{name}: {text}");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_listed_incident_carries_every_column_but_its_topology() {
        for (name, db, schema) in kind_backends().await {
            let mut row = incident("i1", "P2", 1);
            row.topology_context = Set(Some(json!({"nodes": []})));
            row.acknowledged_by = Set(Some("ana@example.com".to_string()));
            row.acknowledged_at = Set(Some(5));
            row.last_detection_at = Set(Some(6));
            row.resolve_note = Set(Some("note".to_string()));
            row.repeat_key = Set(Some("k".to_string()));
            let stored = row.insert(&db).await.unwrap();
            let expected = alert_incidents::Model {
                topology_context: None,
                ..stored
            };
            let query = page_of(IncidentFilter::default());
            let page = page_with(&db, ORG, &query).await.unwrap();
            assert_eq!(page.rows, std::slice::from_ref(&expected), "{name}");
            let listed = super::super::list_with(&db, ORG, None, 10, 0).await;
            assert_eq!(listed.unwrap(), [expected], "{name}");
            drop_kind_schema(schema).await;
        }
    }

    async fn labelled_incidents(db: &DatabaseConnection) {
        for (at, id, severity, values) in [
            (1, "a", "P1", json!({"service": "api", "cluster": "prod"})),
            (2, "b", "P2", json!({"service": "api", "cluster": "dev"})),
            (
                3,
                "c",
                "P2",
                json!({"service": "web", "cluster": "prod", "shard": 3}),
            ),
            (4, "d", "P2", json!({})),
        ] {
            let mut row = incident(id, severity, at);
            row.group_values = Set(values);
            row.insert(db).await.unwrap();
        }
    }

    #[tokio::test]
    async fn labels_match_any_value_of_a_key_and_every_key() {
        for (name, db, schema) in kind_backends().await {
            labelled_incidents(&db).await;
            for (wanted, expected) in [
                (labels(&[("service", &["api"])]), vec!["b", "a"]),
                (labels(&[("service", &["api", "web"])]), vec!["c", "b", "a"]),
                (
                    labels(&[("service", &["api", "web"]), ("cluster", &["prod"])]),
                    vec!["c", "a"],
                ),
                (labels(&[("shard", &["3"])]), vec!["c"]),
                (labels(&[("service", &["API"])]), vec![]),
                (
                    labels(&[("service", &[]), ("cluster", &["dev"])]),
                    vec!["b"],
                ),
            ] {
                let query = page_of(IncidentFilter {
                    labels: wanted.clone(),
                    ..Default::default()
                });
                assert_eq!(ids(&db, &query).await, expected, "{name}: {wanted:?}");
            }
            let query = IncidentPageQuery {
                limit: 1,
                offset: 1,
                ..page_of(IncidentFilter {
                    severities: vec![IncidentSeverity::P2],
                    labels: labels(&[("service", &["api", "web"])]),
                    ..Default::default()
                })
            };
            let page = page_with(&db, ORG, &query).await.unwrap();
            assert_eq!((page.rows[0].id.as_str(), page.total), ("b", 2), "{name}");
            let counts: Vec<u64> = page.severity_counts.values().copied().collect();
            assert_eq!(counts, [1, 2, 0, 0], "{name}");
            assert!(!page.labels_cut, "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_label_scan_past_its_limit_says_so_and_keeps_the_first_pages_exact() {
        for (name, db, schema) in kind_backends().await {
            labelled_incidents(&db).await;
            let query = page_of(IncidentFilter {
                labels: labels(&[("cluster", &["prod", "dev"])]),
                ..Default::default()
            });
            let read = page_read(ORG, &query);
            for (max, cut, expected) in [
                (2, true, vec!["c"]),
                (3, true, vec!["c", "b"]),
                (4, false, vec!["c", "b", "a"]),
            ] {
                let page = read_page(&db, &read, max).await.unwrap();
                let found: Vec<&str> = page.rows.iter().map(|row| row.id.as_str()).collect();
                assert_eq!((page.labels_cut, found), (cut, expected), "{name}: {max}");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn label_options_are_counted_most_common_first() {
        for (name, db, schema) in kind_backends().await {
            labelled_incidents(&db).await;
            let options = label_options_with(&db, ORG, &IncidentFilter::default())
                .await
                .unwrap();
            let found: Vec<(&str, &str, u64)> = options
                .labels
                .iter()
                .map(|o| (o.key.as_str(), o.value.as_str(), o.count))
                .collect();
            let expected = [
                ("cluster", "prod", 2),
                ("service", "api", 2),
                ("cluster", "dev", 1),
                ("service", "web", 1),
                ("shard", "3", 1),
            ];
            assert_eq!(
                (found.as_slice(), options.cut),
                (&expected[..], false),
                "{name}"
            );
            let mut busy = incident("e", "P1", 5);
            let many = (0..LABEL_OPTIONS_MAX).map(|n| (format!("k{n}"), json!("v")));
            busy.group_values = Set(serde_json::Value::Object(many.collect()));
            busy.insert(&db).await.unwrap();
            let options = label_options_with(&db, ORG, &IncidentFilter::default())
                .await
                .unwrap();
            assert_eq!((options.labels.len(), options.cut), (200, true), "{name}");
            assert_eq!(options.labels[0].count, 2, "{name}");
            drop_kind_schema(schema).await;
        }
    }
}
