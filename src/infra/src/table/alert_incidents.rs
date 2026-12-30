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

//! Alert Incidents Table Operations
//!
//! Provides CRUD operations for incidents and incident-alert associations.

use std::collections::{HashMap, HashSet};

use config::meta::alerts::{
    case_sla::{CaseClocks, SlaTarget, SlaTargets},
    incidents::{IncidentAlertGroup, RowLabels},
    rca_runs::{V1_PREVIOUS_REPORTS_KEY, V1_REPORT_KEY},
};
use futures_util::StreamExt;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, PaginatorTrait, QueryFilter,
    QueryOrder, QuerySelect, QueryTrait, RelationTrait, Set, StreamTrait, TransactionTrait,
    TryIntoModel,
    sea_query::{CaseStatement, Expr, JoinType, LikeExpr, LockType, Query, SimpleExpr},
};
use svix_ksuid::KsuidLike;

use super::entity::{alert_incident_alerts, alert_incidents, alert_states, oncall_responses};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, DbError, Error},
};

/// Why a firing could not join the incident it chose: a sweep or a person resolved it first.
pub const RESOLVED_BEFORE_JOIN: &str = "Incident resolved before firing join; retry correlation";

/// The `IncidentTopology` key an escalation link lives under.
const RELATED_IDS_KEY: &str = "related_incident_ids";
/// Cases linked by promotion; kept apart from the escalation, which a case may have only one of.
const LINKED_CASE_IDS_KEY: &str = "linked_case_ids";
/// Incident ids read per query by [firing_labels].
const FIRING_LABELS_IDS_CHUNK: usize = 500;
const FIRING_ROW_LABELS_READ_MAX_BYTES: usize = 4 * 1024 * 1024;
/// Ids per `IN` list of the batched reads, far below every backend's bind limit.
const IDS_PER_QUERY: usize = 500;
/// Where org settings live in the meta store; `db::organization` owns the same prefix.
pub const ORG_SETTINGS_KEY_PREFIX: &str = "/organization/setting";
const MICROS_PER_MINUTE: i64 = 60_000_000;
const PRIORITIES: [&str; 4] = ["P1", "P2", "P3", "P4"];

#[derive(Debug, sea_orm::FromQueryResult)]
pub struct CorrelationCandidate {
    pub id: String,
    pub group_values: serde_json::Value,
    pub first_alert_at: i64,
}

/// An unresolved security case, as a case's detail compares it for related cases.
#[derive(Debug, sea_orm::FromQueryResult)]
pub struct OpenCase {
    pub id: String,
    pub title: Option<String>,
    pub status: String,
    pub severity: String,
    pub last_alert_at: i64,
    pub group_values: serde_json::Value,
}

/// A security case's times, close and priority, as SOC metrics read them.
#[derive(Clone, Debug, Default, PartialEq, Eq, sea_orm::FromQueryResult)]
pub struct CaseMetricsRow {
    pub id: String,
    pub status: String,
    pub severity: String,
    pub created_at: i64,
    pub resolved_at: Option<i64>,
    pub triaged_at: Option<i64>,
    pub verdict: Option<String>,
    pub resolved_by: Option<String>,
    pub historical: bool,
    pub sla_ack_due_at: Option<i64>,
    pub sla_resolve_due_at: Option<i64>,
}

/// A closed security case's verdict and what it names, for per-detection verdicts.
#[derive(Clone, Debug, PartialEq, sea_orm::FromQueryResult)]
pub struct ClosedCaseVerdict {
    pub id: String,
    pub verdict: Option<String>,
    pub group_values: serde_json::Value,
}

/// One detection linked to a case by a firing.
#[derive(Clone, Debug, PartialEq, Eq, sea_orm::FromQueryResult)]
pub struct CaseDetectionLink {
    pub incident_id: String,
    pub alert_id: String,
}

/// The sources a merge closed, and the resolution time it gave them.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MergedCases {
    pub closed: Vec<String>,
    /// Binds each close's follow-up verdict to this merge, not a later close.
    pub resolved_at: i64,
}

/// What SOC metrics read, all from one snapshot of the cases.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct CaseMetricsSnapshot {
    pub rows: Vec<CaseMetricsRow>,
    /// Closed cases with one of the asked verdicts and the detections they hold, when asked.
    pub detections: Option<(Vec<ClosedCaseVerdict>, Vec<CaseDetectionLink>)>,
}

/// One incident [auto_resolve_stale] resolved and recorded.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutoResolved {
    pub org_id: String,
    pub incident_id: String,
}

/// A stale sweep stopped by `error`; `resolved` holds the resolves it committed before, which
/// still need their audit rows.
#[derive(Debug)]
pub struct StaleSweepError {
    pub resolved: Vec<AutoResolved>,
    pub error: errors::Error,
}

/// What a firing lists on the case it joins, written in its link transaction: the timeline note
/// `note` picks from the case as it was, and the group-values edit `list`.
pub struct CaseListing<'a> {
    pub note: Box<CaseNote<'a>>,
    pub list: Box<dyn FnOnce(&mut serde_json::Value) -> bool + Send + 'a>,
}

/// The note a [CaseListing] adds to the case's timeline, if any.
pub type CaseNote<'a> = dyn FnOnce(
        &alert_incidents::Model,
        &[config::meta::alerts::incidents::IncidentEvent],
    ) -> Option<config::meta::alerts::incidents::IncidentEvent>
    + Send
    + 'a;

/// Where a [`firings_to_heal`] page ended: the incident's last alert, its id, and the firing (alert
/// id, fired at) it stopped after when the incident may hold more.
pub type HealCursor = (i64, String, Option<(String, i64)>);

/// Which incidents [`firings_to_heal`] pages over.
#[derive(Clone, Copy, Debug)]
pub enum HealScope {
    Open,
    /// Resolved ones whose last alert is at or after this time.
    ResolvedSince(i64),
}

/// A firing whose stream may be sending again.
#[derive(Clone, Debug, sea_orm::FromQueryResult)]
pub struct HealFiring {
    pub org_id: String,
    pub incident_id: String,
    pub alert_id: String,
    pub alert_fired_at: i64,
    pub resolved_at: Option<i64>,
}

/// Which incidents a stale sweep may resolve.
#[derive(Clone, Copy)]
pub enum StaleScope<'a> {
    /// Every org's incidents that are not security cases and hold no unrecovered AutoObserve
    /// firing.
    Ops,
    /// This org's security cases of a priority the closure takes, unowned, unacknowledged and
    /// uncommented.
    OrgCases(&'a str, &'a CaseCloses),
}

/// Whether the sweep may close a quiet security case of this priority (`None`: unprioritized).
pub type CaseCloses =
    dyn Fn(Option<config::meta::alerts::incidents::IncidentSeverity>) -> bool + Sync;

/// What [resolve_stale] tests again under its write: the cutoff and the scope's own filters.
struct StaleRow {
    cutoff: i64,
    scope: sea_orm::Condition,
    security_case: bool,
}

/// Which incidents a list or count keeps, by the durable `security_case` marker.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum CaseFilter {
    #[default]
    All,
    OnlyCases,
    NoCases,
}

impl CaseFilter {
    /// An alert's own incidents: a detection's are security cases, any other alert's never are.
    pub fn of_kind(detection: bool) -> Self {
        if detection {
            Self::OnlyCases
        } else {
            Self::NoCases
        }
    }

    pub fn keeps(self, security_case: bool) -> bool {
        match self {
            Self::All => true,
            Self::OnlyCases => security_case,
            Self::NoCases => !security_case,
        }
    }
}

/// A security firing's evidence span and whether only a backfill over past data found it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CaseActivity {
    pub first_event_at: i64,
    pub last_event_at: i64,
    pub historical: bool,
}

/// A new security case's row, as [`open_security_case`] inserts it.
pub struct NewCase<'a> {
    pub severity: &'a str,
    pub group_values: serde_json::Value,
    pub key_type: &'a str,
    pub activity: CaseActivity,
    pub title: Option<String>,
    pub muted_by_downtime_id: Option<String>,
}

/// An incident another region opened, as its create message carries it.
pub struct IncidentCreate<'a> {
    pub severity: &'a str,
    pub group_values: serde_json::Value,
    pub key_type: &'a str,
    pub first_alert_at: i64,
    pub title: Option<String>,
    pub muted_by_downtime_id: Option<String>,
}

/// A security case's opening firing and its listing, written in the transaction that inserts it.
pub struct CaseOpening<'a> {
    pub alert: &'a FirstAlert<'a>,
    pub fired_at: i64,
    pub activity: Option<CaseActivity>,
    pub listing: Option<CaseListing<'a>>,
    /// The earlier cases the new one continues, recurs or was promoted from; both timelines say
    /// so.
    pub links: Vec<CaseLink>,
}

/// Why a new security case points at an earlier one with the same group values.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaseLink {
    /// The earlier case is open but its span ran out.
    Continues(String),
    /// The earlier case was resolved within the recurrence window.
    Recurs(String),
    /// The earlier case is the detection's own, which the entity fired in often enough.
    Promoted(
        String,
        config::meta::alerts::incidents::JoinedEntity,
        Option<config::meta::alerts::incidents::PromotionCount>,
    ),
}

impl CaseLink {
    /// Whether both cases also list each other among their linked incidents.
    fn lists(&self) -> bool {
        matches!(self, Self::Promoted(..))
    }

    /// The earlier case's id, the new case's event and the earlier case's event.
    fn events(
        &self,
        new_id: &str,
    ) -> (
        &str,
        config::meta::alerts::incidents::IncidentEvent,
        config::meta::alerts::incidents::IncidentEvent,
    ) {
        match self {
            Self::Continues(old) => (
                old,
                config::meta::alerts::incidents::IncidentEvent::continuation_of(old),
                config::meta::alerts::incidents::IncidentEvent::continued_as(new_id),
            ),
            Self::Recurs(old) => (
                old,
                config::meta::alerts::incidents::IncidentEvent::recurrence_of(old),
                config::meta::alerts::incidents::IncidentEvent::recurred_as(new_id),
            ),
            Self::Promoted(old, entity, counted) => (
                old,
                config::meta::alerts::incidents::IncidentEvent::promoted_from(old, *counted),
                config::meta::alerts::incidents::IncidentEvent::promoted_to(new_id, entity.clone()),
            ),
        }
    }
}

/// What [`link_escalation`] found when linking a security case to an observability incident.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EscalationLink {
    /// Each now names the other, and each timeline records it.
    Linked,
    /// The case was escalated before; it keeps that incident.
    Already(String),
    CaseNotFound,
    IncidentNotFound,
    IncidentIsCase,
    IncidentResolved,
}

/// The junction-table truth about one incident's firings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncidentAlertCounts {
    /// Every firing; heals the denormalized `alert_count`.
    pub total: i32,
    /// Every alert that fired into the incident, most-fired first.
    pub groups: Vec<IncidentAlertGroup>,
}

/// The links one incident row's stored topology holds.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct IncidentLinks {
    /// [related_ids]: escalation links only.
    pub incidents: Vec<String>,
    /// [linked_case_ids]: promotion links between security cases.
    pub cases: Vec<String>,
}

/// A firing's link: the one a new incident opens with, or the one a join adds.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FirstAlert<'a> {
    pub alert_id: &'a str,
    pub alert_name: &'a str,
    pub alert_kind: &'a str,
    pub correlation_reason: &'a str,
    /// The firing's labels, as `config::meta::alerts::incidents::firing_labels_json` makes them.
    pub labels: Option<&'a str>,
    /// The anchor keys of the evaluation's other rows, as `RowLabels` JSON.
    pub row_labels: Option<&'a str>,
    pub severity: Option<&'a str>,
}

/// What moving an alert out of an incident did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemberRemoval {
    /// The alert's latest firing, as it now sits in `moved_to`.
    pub latest: alert_incident_alerts::Model,
    /// The alert's own incident, created in the move's transaction; resolved unless still firing.
    pub moved_to: String,
    /// The pair kept apart, against the opener read under the move's lock.
    pub pair: Option<super::entity::alert_pair_verdicts::Model>,
}

impl MemberRemoval {
    pub fn still_firing(&self) -> bool {
        self.latest.resolved_at.is_none()
    }
}

/// Why a removal did not happen.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RemovalRefused {
    NotAMember,
    LastAlert,
    Resolved,
}

/// Builds the pair a move out stores from the opener the move reads under its lock.
pub type PairFor<'a> = &'a (dyn Fn(&str) -> super::entity::alert_pair_verdicts::Model + Sync);

/// What [replan_severity] reads under the incident lock.
#[derive(Debug, Clone, Copy)]
pub struct SeverityPlan<'a> {
    pub current: &'a str,
    pub events: &'a [config::meta::alerts::incidents::IncidentEvent],
    pub firings: &'a [alert_incident_alerts::Model],
}

/// What [add_labelled_alert_to_incident] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Linked {
    Joined {
        new_alert_type: bool,
        event: FiringEvent,
    },
    /// The alert was moved out of incidents this one's opener started.
    Separated,
}

/// What a link did with the firing's Alert event on the incident's timeline.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FiringEvent {
    /// Not written; an ops incident's caller records its firings itself.
    Caller,
    /// Another entity of the same firing already linked and recorded it in this case.
    Counted,
    /// Written with the link; `after_manual_reopen` when a manual reopen awaited this firing.
    Written { after_manual_reopen: bool },
}

/// What [create_with_first_alert] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Opening {
    Opened(Box<alert_incidents::Model>),
    /// The fixed id is taken by an incident the alert's locks did not cover, as its first one.
    IdTaken,
    /// Another write already placed this firing, in the incident with this id; nothing written.
    Held(String),
}

/// What [add_firing_once] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Joining {
    /// Linked; `new_alert_type` when the alert had no firing in the incident before.
    Joined { new_alert_type: bool },
    /// Another write already placed this firing, in the incident with this id; nothing written.
    Held(String),
}

/// One status episode of an incident: the status and resolution time its last status write left.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Episode {
    pub status: String,
    pub resolved_at: Option<i64>,
}

impl Episode {
    pub fn of(incident: &alert_incidents::Model) -> Self {
        Self {
            status: incident.status.clone(),
            resolved_at: incident.resolved_at,
        }
    }

    /// `query` narrowed to the incident while it is still in this episode.
    pub(crate) fn held<Q: QueryFilter>(&self, query: Q) -> Q {
        let query = query.filter(alert_incidents::Column::Status.eq(self.status.as_str()));
        match self.resolved_at {
            Some(at) => query.filter(alert_incidents::Column::ResolvedAt.eq(at)),
            None => query.filter(alert_incidents::Column::ResolvedAt.is_null()),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AutomaticResolution {
    Kept,
    /// Every firing recovered, but a person who acknowledged or was assigned it owns the close.
    Owned,
    AlreadyResolved(Box<alert_incidents::Model>),
    Resolved {
        before: Box<alert_incidents::Model>,
        after: Box<alert_incidents::Model>,
    },
}

/// One distinct label set of an incident's firings; a firing without labels names nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FiringLabels {
    pub incident_id: String,
    pub fired_at: i64,
    /// A sorted JSON object string.
    pub labels: Option<String>,
}

/// The label sets read of one incident, newest first, and how many it has in all.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct IncidentFirings {
    pub sets: Vec<FiringLabels>,
    pub total: usize,
    /// A firing's stored sets were cut when written or could not be parsed.
    pub fabric_cut: bool,
}

/// What [firing_labels] knows of each incident asked for.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct FiringEvidence {
    /// Incidents with firings by the window's end; their sets may be fewer than `total`.
    pub read: HashMap<String, IncidentFirings>,
    /// Incidents with no firing in this region at all.
    pub absent: HashSet<String>,
    /// Incidents whose firings here all came after the window's end.
    pub later_only: HashSet<String>,
    /// Incidents the allowance left no room to read.
    pub unread: HashSet<String>,
}

/// Which firings of an incident to read the label sets of.
#[derive(Clone, Copy)]
enum FiringQuery {
    InWindow(i64, i64),
    /// The newest firing at or before the end.
    Latest(i64),
}

/// Which of an incident's label sets, newest first, one read takes.
#[derive(Clone, Copy)]
enum Rank {
    First,
    /// The rest, and the first group again when it holds other rows to expand.
    Rest,
}

/// One distinct `labels` (first pass) or `(labels, row_labels)` pair (rest pass) of an
/// incident's firings, at its newest firing.
struct FiringGroup {
    incident_id: String,
    labels: Option<String>,
    row_labels: Option<String>,
    /// Whether the group has other rows, read or not.
    has_rows: bool,
    fired_at: i64,
    rank: usize,
    /// How many such groups the incident has in all.
    count: usize,
}

/// Keeps at most `room` new sets, newest group first; `total` counts every distinct set read,
/// one more for each group no read reached and one for each group whose other rows went unread.
struct Expansion {
    rank: Rank,
    room: usize,
    kept: usize,
    known: HashMap<String, HashSet<Option<String>>>,
    reached: HashMap<String, Reached>,
}

impl Expansion {
    fn new(rank: Rank, room: usize) -> Self {
        Self {
            rank,
            room,
            kept: 0,
            known: HashMap::new(),
            reached: HashMap::new(),
        }
    }

    fn add(&mut self, found: &mut FiringEvidence, group: FiringGroup) {
        let own = found.read.entry(group.incident_id.clone()).or_default();
        let seen = self
            .known
            .entry(group.incident_id.clone())
            .or_insert_with(|| own.sets.iter().map(|set| set.labels.clone()).collect());
        let stored = group.row_labels.as_deref().and_then(RowLabels::parse);
        if group.row_labels.is_some() && stored.is_none() {
            log::warn!(
                "[INCIDENTS] unreadable row_labels on a firing of incident {}",
                group.incident_id
            );
            own.fabric_cut = true;
        }
        own.fabric_cut |= stored.as_ref().is_some_and(|rows| rows.cut);
        let others = stored
            .into_iter()
            .flat_map(|rows| rows.sets)
            .filter_map(|set| serde_json::to_string(&set).ok().map(Some));
        let sets = std::iter::once(group.labels.clone()).chain(others);
        for (n, labels) in sets.enumerate() {
            if !seen.insert(labels.clone()) {
                continue;
            }
            let wanted = match self.rank {
                Rank::First => n == 0,
                Rank::Rest => true,
            };
            if wanted && self.kept < self.room {
                self.kept += 1;
                own.sets.push(FiringLabels {
                    incident_id: group.incident_id.clone(),
                    fired_at: group.fired_at,
                    labels,
                });
            }
        }
        let reached = self.reached.entry(group.incident_id).or_default();
        reached.rank = reached.rank.max(group.rank);
        reached.count = group.count;
        reached.unread = usize::from(group.has_rows && group.row_labels.is_none());
    }

    /// Sets each touched incident's `total`; returns the sets kept.
    fn finish(self, found: &mut FiringEvidence) -> usize {
        for (id, reached) in self.reached {
            if let Some(own) = found.read.get_mut(&id) {
                let missed = reached.count.saturating_sub(reached.rank);
                own.total = self.known[&id].len() + missed + reached.unread;
            }
        }
        self.kept
    }
}

#[derive(Default)]
struct Reached {
    rank: usize,
    count: usize,
    unread: usize,
}

/// A statement under construction, with a placeholder per value in the backend's own form.
struct Sql {
    backend: sea_orm::DbBackend,
    text: String,
    values: Vec<sea_orm::Value>,
}

impl Sql {
    fn bind(&mut self, value: impl Into<sea_orm::Value>) -> String {
        self.values.push(value.into());
        match self.backend {
            sea_orm::DbBackend::Postgres => format!("${}", self.values.len()),
            _ => "?".to_string(),
        }
    }

    /// Ids bound as `bpchar`, the type of the `char(27)` id columns, so Postgres keeps their index.
    fn list(&mut self, ids: &[String]) -> String {
        let marks: Vec<String> = ids
            .iter()
            .map(|id| format!("CAST({} AS bpchar)", self.bind(id.as_str())))
            .collect();
        marks.join(", ")
    }
}

/// The part of the stored org settings the SLA clocks read.
#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct StoredOrgSla {
    security_cases: StoredCaseSla,
}

#[derive(Debug, Default, serde::Deserialize)]
#[serde(default)]
struct StoredCaseSla {
    sla_targets: SlaTargets,
}

/// The row a new incident starts as. One construction site, so the plain create
/// and the on-call promotion's transaction cannot drift as columns are added.
#[allow(clippy::too_many_arguments)]
fn new_incident(
    org_id: &str,
    severity: &str,
    group_values: serde_json::Value,
    key_type: &str,
    span: (i64, i64),
    title: Option<String>,
    muted_by_downtime_id: Option<String>,
    case_historical: Option<bool>,
) -> alert_incidents::ActiveModel {
    let now = chrono::Utc::now().timestamp_micros();

    alert_incidents::ActiveModel {
        id: Set(svix_ksuid::Ksuid::new(None, None).to_string()),
        org_id: Set(org_id.to_string()),
        status: Set("open".to_string()),
        severity: Set(severity.to_string()),
        group_values: Set(group_values),
        key_type: Set(key_type.to_string()),
        topology_context: Set(None),
        first_alert_at: Set(span.0),
        last_alert_at: Set(span.1),
        resolved_at: Set(None),
        alert_count: Set(0), // Will be incremented by add_alert_to_incident
        title: Set(title),
        assigned_to: Set(None),
        acknowledged_by: Set(None),
        acknowledged_at: Set(None),
        created_at: Set(now),
        updated_at: Set(now),
        muted_by_downtime_id: Set(muted_by_downtime_id),
        rca_run_id: Set(None),
        rca_state: Set(None),
        rca_started_at: Set(None),
        rca_updated_at: Set(None),
        rca_outcome: Set(None),
        rca_confidence: Set(None),
        rca_summary: Set(None),
        rca_off_reason: Set(None),
        security_case: Set(case_historical.is_some()),
        historical: Set(case_historical.unwrap_or_default()),
        last_detection_at: Set(None),
        verdict: Set(None),
        resolved_by: Set(None),
        triaged_at: Set(None),
        sla_ack_due_at: Set(None),
        sla_resolve_due_at: Set(None),
        sla_started_at: Set(None),
        team: Set(None),
        handed_off_at: Set(None),
    }
}

/// Locks the alert's incidents in id order, then reads which one holds the firing.
async fn firing_holder_locked<C: ConnectionTrait>(
    txn: &C,
    org_id: &str,
    alert_id: &str,
    fired_at: i64,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let holding = sea_orm::sea_query::Query::select()
        .column(alert_incident_alerts::Column::IncidentId)
        .from(alert_incident_alerts::Entity)
        .and_where(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .to_owned();
    // One order for every writer of this alert's firings, so two of them never deadlock.
    let _: Vec<String> = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.in_subquery(holding))
        .order_by_asc(alert_incidents::Column::Id)
        .lock(LockType::Update)
        .into_tuple()
        .all(txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    find_incident_with_firing_with(txn, org_id, alert_id, fired_at).await
}

/// Links a firing into an incident in `txn`; never [Linked::Separated].
async fn link_firing<C: ConnectionTrait>(
    txn: &C,
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
    activity: Option<CaseActivity>,
) -> Result<Linked, errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();

    // Two READ COMMITTED joins serialise on the incident row, so only one counts its alert new.
    let incident = alert_incidents::Entity::find_by_id(incident_id)
        .lock(LockType::Update)
        .one(txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;

    if incident.status == "resolved" {
        return Err(Error::DbError(DbError::SeaORMError(
            RESOLVED_BEFORE_JOIN.to_string(),
        )));
    }

    let is_new_alert_type = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .filter(alert_incident_alerts::Column::AlertId.eq(alert.alert_id))
        .into_tuple::<String>()
        // LIMIT 1: a long-firing alert links tens of thousands of rows to one incident.
        .one(txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .is_none();

    // Several entities of one firing can roll up into one security case; it is linked once.
    let already_linked = activity.is_some()
        && alert_incident_alerts::Entity::find()
            .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
            .filter(alert_incident_alerts::Column::AlertId.eq(alert.alert_id))
            .filter(alert_incident_alerts::Column::AlertFiredAt.eq(alert_fired_at))
            .one(txn)
            .await
            .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
            .is_some();

    if !already_linked {
        alert_incident_alerts::ActiveModel {
            incident_id: Set(incident_id.to_string()),
            alert_id: Set(alert.alert_id.to_string()),
            alert_fired_at: Set(alert_fired_at),
            alert_name: Set(alert.alert_name.to_string()),
            alert_kind: Set(alert.alert_kind.to_string()),
            correlation_reason: Set(Some(alert.correlation_reason.to_string())),
            created_at: Set(now),
            resolved_at: Set(None),
            labels: Set(alert.labels.map(str::to_string)),
            severity: Set(alert.severity.map(str::to_string)),
            row_labels: Set(alert.row_labels.map(str::to_string)),
        }
        .insert(txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    }

    let (first, last, historical) = match activity {
        Some(a) => (
            incident.first_alert_at.min(a.first_event_at),
            incident.last_alert_at.max(a.last_event_at),
            incident.historical && a.historical,
        ),
        None => (
            incident.first_alert_at,
            incident.last_alert_at.max(alert_fired_at),
            incident.historical,
        ),
    };
    let event = match activity {
        None => FiringEvent::Caller,
        Some(_) if already_linked => FiringEvent::Counted,
        Some(_) => FiringEvent::Written {
            after_manual_reopen: super::incident_events::record_alert_in(
                txn,
                &incident.org_id,
                incident_id,
                alert.alert_id,
                alert.alert_name,
                alert_fired_at,
            )
            .await
            .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?,
        },
    };
    let mut active: alert_incidents::ActiveModel = incident.into();
    if !already_linked {
        active.alert_count = Set(active.alert_count.unwrap() + 1);
    }
    active.first_alert_at = Set(first);
    active.last_alert_at = Set(last);
    active.historical = Set(historical);
    active.updated_at = Set(now);
    active
        .update(txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(Linked::Joined {
        new_alert_type: is_new_alert_type,
        event,
    })
}

/// Adds the new distinct sets of `query`'s groups to `found`, at most `room`; says whether the
/// groups were cut. The rest pass streams groups until `room` is filled or the bytes cap passes.
async fn read_sets<C: ConnectionTrait + StreamTrait>(
    conn: &C,
    (incident_ids, subject): (&[String], Option<&str>),
    (query, rank, room): (FiringQuery, Rank, usize),
    found: &mut FiringEvidence,
) -> Result<(usize, bool), errors::Error> {
    if incident_ids.is_empty() || room == 0 {
        return Ok((0, room == 0 && !incident_ids.is_empty()));
    }
    let backend = conn.get_database_backend();
    let limit = matches!(rank, Rank::First).then_some(room + 1);
    let statement = firing_statement(backend, (incident_ids, subject), (query, rank, limit));
    let mut expansion = Expansion::new(rank, room);
    if let Rank::First = rank {
        let mut groups = Vec::new();
        for row in conn.query_all(statement).await? {
            groups.push(group_of(&row)?);
        }
        let cut = groups.len() > room;
        groups.truncate(room);
        for group in groups {
            expansion.add(found, group);
        }
        return Ok((expansion.finish(found), cut));
    }
    let mut bytes = 0;
    let mut stream = std::pin::pin!(conn.stream(statement).await?);
    while let Some(row) = stream.next().await {
        let group = group_of(&row?)?;
        bytes += group.row_labels.as_ref().map_or(0, String::len);
        expansion.add(found, group);
        if expansion.kept >= room || bytes > FIRING_ROW_LABELS_READ_MAX_BYTES {
            break;
        }
    }
    Ok((expansion.finish(found), false))
}

fn group_of(row: &sea_orm::QueryResult) -> Result<FiringGroup, sea_orm::DbErr> {
    Ok(FiringGroup {
        incident_id: row.try_get("", "incident_id")?,
        labels: row.try_get("", "labels")?,
        row_labels: row.try_get("", "row_labels")?,
        has_rows: row.try_get::<i64>("", "has_rows")? != 0,
        fired_at: row.try_get("", "t")?,
        rank: row.try_get::<i64>("", "rn")? as usize,
        count: row.try_get::<i64>("", "total")? as usize,
    })
}

/// The statement for [read_sets] in `backend`'s own placeholder form.
fn firing_statement(
    backend: sea_orm::DbBackend,
    (incident_ids, subject): (&[String], Option<&str>),
    (query, rank, limit): (FiringQuery, Rank, Option<usize>),
) -> sea_orm::Statement {
    let mut sql = Sql {
        backend,
        text: String::new(),
        values: Vec::new(),
    };
    let ids = sql.list(incident_ids);
    // The first pass keeps one set per incident, so it groups by labels alone and leaves the
    // row_labels text unread.
    let row_columns = |a: &str| match rank {
        Rank::First => (
            format!(
                "CAST(NULL AS TEXT) AS row_labels, MAX(CASE WHEN {a}row_labels IS NULL THEN 0 ELSE 1 END) AS has_rows"
            ),
            String::new(),
        ),
        Rank::Rest => (
            format!(
                "{a}row_labels AS row_labels, CASE WHEN {a}row_labels IS NULL THEN 0 ELSE 1 END AS has_rows"
            ),
            format!(", {a}row_labels"),
        ),
    };
    let sets = match query {
        FiringQuery::InWindow(start, end) => {
            let (from, to) = (sql.bind(start), sql.bind(end));
            let (rows, by) = row_columns("");
            format!(
                "WITH g AS (SELECT incident_id, labels, {rows}, MAX(alert_fired_at) AS t FROM alert_incident_alerts WHERE incident_id IN ({ids}) AND alert_fired_at >= {from} AND alert_fired_at <= {to} GROUP BY incident_id, labels{by})"
            )
        }
        FiringQuery::Latest(end) => {
            let to = sql.bind(end);
            let (rows, by) = row_columns("a.");
            format!(
                "WITH last AS (SELECT incident_id, MAX(alert_fired_at) AS t FROM alert_incident_alerts WHERE incident_id IN ({ids}) AND alert_fired_at <= {to} GROUP BY incident_id), g AS (SELECT a.incident_id AS incident_id, a.labels AS labels, {rows}, MAX(a.alert_fired_at) AS t FROM alert_incident_alerts a JOIN last l ON a.incident_id = l.incident_id AND a.alert_fired_at = l.t GROUP BY a.incident_id, a.labels{by})"
            )
        }
    };
    let subject = sql.bind(subject.unwrap_or_default());
    let limit = limit.map_or_else(String::new, |n| format!(" LIMIT {}", sql.bind(n as i64)));
    let wanted = match rank {
        Rank::First => "rn = 1",
        Rank::Rest => "(rn > 1 OR has_rows = 1)",
    };
    sql.text = format!(
        "{sets}, r AS (SELECT incident_id, labels, row_labels, has_rows, t, ROW_NUMBER() OVER (PARTITION BY incident_id ORDER BY t DESC, labels, row_labels) AS rn, COUNT(*) OVER (PARTITION BY incident_id) AS total FROM g) SELECT incident_id, labels, row_labels, CAST(has_rows AS BIGINT) AS has_rows, t, rn, total FROM r WHERE {wanted} ORDER BY CASE WHEN incident_id = {subject} THEN 0 ELSE 1 END, rn, incident_id{limit}"
    );
    sea_orm::Statement::from_sql_and_values(sql.backend, sql.text, sql.values)
}

/// The incidents among `incident_ids` that have any firing at all.
async fn with_any_firing<Conn: ConnectionTrait>(
    conn: &Conn,
    incident_ids: &[String],
) -> Result<HashSet<String>, errors::Error> {
    use alert_incident_alerts::Column as C;
    let found: Vec<String> = alert_incident_alerts::Entity::find()
        .select_only()
        .column(C::IncidentId)
        .filter(C::IncidentId.is_in(incident_ids))
        .distinct()
        .into_tuple()
        .all(conn)
        .await?;
    Ok(found.into_iter().collect())
}

/// Get incident by ID
pub async fn get(org_id: &str, id: &str) -> Result<Option<alert_incidents::Model>, errors::Error> {
    get_with(get_orm_client_ro().await, org_id, id).await
}

pub async fn get_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// [get] on the primary, for a write that must not act on a lagging replica.
pub async fn get_rw(
    org_id: &str,
    id: &str,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let client = get_orm_client_rw().await;

    alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Reads the incident under a row lock, except on SQLite, which serializes writers; a status
/// change waits for the caller's transaction.
pub async fn locked(
    txn: &sea_orm::DatabaseTransaction,
    org_id: &str,
    id: &str,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let mut query =
        alert_incidents::Entity::find_by_id(id).filter(alert_incidents::Column::OrgId.eq(org_id));
    if txn.get_database_backend() != sea_orm::DatabaseBackend::Sqlite {
        query = query.lock(LockType::Update);
    }
    query
        .one(txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Create a new incident
pub async fn create(
    org_id: &str,
    severity: &str,
    group_values: serde_json::Value,
    key_type: &str,
    first_alert_at: i64,
    title: Option<String>,
) -> Result<alert_incidents::Model, errors::Error> {
    create_with_mute(
        org_id,
        severity,
        group_values,
        key_type,
        first_alert_at,
        title,
        None,
    )
    .await
}

/// [`create`] for an incident opened by a firing that a downtime suppressed (D3).
pub async fn create_with_mute(
    org_id: &str,
    severity: &str,
    group_values: serde_json::Value,
    key_type: &str,
    first_alert_at: i64,
    title: Option<String>,
    muted_by_downtime_id: Option<String>,
) -> Result<alert_incidents::Model, errors::Error> {
    let client = get_orm_client_rw().await;

    new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (first_alert_at, first_alert_at),
        title,
        muted_by_downtime_id,
        None,
    )
    .insert(client)
    .await
    .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// [`create_with_mute`] under the id the opening region chose; a repeat of it inserts nothing.
pub async fn create_as(
    org_id: &str,
    id: &str,
    create: IncidentCreate<'_>,
) -> Result<(), errors::Error> {
    let mut row = new_incident(
        org_id,
        create.severity,
        create.group_values,
        create.key_type,
        (create.first_alert_at, create.first_alert_at),
        create.title,
        create.muted_by_downtime_id,
        None,
    );
    row.id = Set(id.to_string());
    alert_incidents::Entity::insert(row)
        .on_conflict(
            sea_orm::sea_query::OnConflict::column(alert_incidents::Column::Id)
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

/// [`create_with_mute`] for a security case spanning `activity`, marked in the same insert.
pub async fn create_security_case(
    org_id: &str,
    severity: &str,
    group_values: serde_json::Value,
    key_type: &str,
    activity: CaseActivity,
    title: Option<String>,
    muted_by_downtime_id: Option<String>,
) -> Result<alert_incidents::Model, errors::Error> {
    let targets = sla_targets(org_id).await;
    let mut row = new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (activity.first_event_at, activity.last_event_at),
        title,
        muted_by_downtime_id,
        Some(activity.historical),
    );
    start_sla(&mut row, &targets);
    row.insert(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// [`create_security_case`] with its opening firing in one transaction, so a link or listing that
/// fails leaves no case open without a firing.
pub async fn open_security_case(
    org_id: &str,
    case: NewCase<'_>,
    opening: CaseOpening<'_>,
) -> Result<alert_incidents::Model, errors::Error> {
    open_security_case_with(get_orm_client_rw().await, org_id, case, opening).await
}

pub async fn open_security_case_with<C: TransactionTrait>(
    db: &C,
    org_id: &str,
    case: NewCase<'_>,
    opening: CaseOpening<'_>,
) -> Result<alert_incidents::Model, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let targets = sla_targets(org_id).await;
    let txn = db.begin().await.map_err(db_err)?;
    let NewCase {
        severity,
        group_values,
        key_type,
        activity,
        title,
        muted_by_downtime_id,
    } = case;
    let mut row = new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (activity.first_event_at, activity.last_event_at),
        title,
        muted_by_downtime_id,
        Some(activity.historical),
    );
    start_sla(&mut row, &targets);
    let case = row.insert(&txn).await.map_err(db_err)?;
    let CaseOpening {
        alert,
        fired_at,
        activity: linked,
        listing,
        links,
    } = opening;
    let mut case = case;
    let joined = link_firing(&txn, &case.id, alert, fired_at, linked).await?;
    if let Linked::Joined {
        event: FiringEvent::Caller,
        ..
    } = joined
    {
        let (id, name) = (alert.alert_id, alert.alert_name);
        super::incident_events::record_alert_in(&txn, org_id, &case.id, id, name, fired_at)
            .await
            .map_err(db_err)?;
    }
    if let Some(listing) = listing {
        list_noted_in(&txn, &case.id, listing).await?;
    }
    for link in &links {
        let (old, on_new, on_old) = link.events(&case.id);
        if link.lists() {
            list_linked_cases_in(&txn, org_id, &mut case, old)
                .await
                .map_err(db_err)?;
        }
        for (id, event) in [(case.id.as_str(), on_new), (old, on_old)] {
            super::incident_events::append_in(&txn, org_id, id, event)
                .await
                .map_err(db_err)?;
        }
    }
    txn.commit().await.map_err(db_err)?;
    Ok(case)
}

/// Lists `case` and the earlier case `old_id` among each other's linked incidents, under the
/// earlier row's lock so a concurrent link to it is kept.
async fn list_linked_cases_in<C: ConnectionTrait>(
    txn: &C,
    org_id: &str,
    case: &mut alert_incidents::Model,
    old_id: &str,
) -> Result<(), sea_orm::DbErr> {
    let old = alert_incidents::Entity::find_by_id(old_id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(txn)
        .await?;
    let Some(old) = old else {
        return Ok(());
    };
    let listed = with_link(case.topology_context.take(), LINKED_CASE_IDS_KEY, old_id);
    case.topology_context = Some(listed);
    for (id, topology) in [
        (
            old_id,
            with_link(old.topology_context, LINKED_CASE_IDS_KEY, &case.id),
        ),
        (
            case.id.as_str(),
            case.topology_context.clone().unwrap_or_default(),
        ),
    ] {
        alert_incidents::Entity::update_many()
            .col_expr(
                alert_incidents::Column::TopologyContext,
                Expr::value(topology),
            )
            .filter(alert_incidents::Column::OrgId.eq(org_id))
            .filter(alert_incidents::Column::Id.eq(id))
            .exec(txn)
            .await?;
    }
    Ok(())
}

/// Marks the incident a security case; idempotent, and the marker is never cleared.
pub async fn mark_security_case(org_id: &str, id: &str) -> Result<(), errors::Error> {
    use alert_incidents::Column as C;

    let targets = sla_targets(org_id).await;
    let created: SimpleExpr = Expr::col(C::CreatedAt).into();
    let closed = sea_orm::Condition::any().add(C::Status.eq("resolved"));
    let acted = closed.clone().add(C::TriagedAt.is_not_null());
    alert_incidents::Entity::update_many()
        .col_expr(C::SecurityCase, Expr::value(true))
        .col_expr(C::SlaStartedAt, created.clone())
        .col_expr(
            C::SlaAckDueAt,
            due_expr(&targets, created.clone(), |t| t.ack_minutes, acted),
        )
        .col_expr(
            C::SlaResolveDueAt,
            due_expr(&targets, created, |t| t.resolve_minutes, closed),
        )
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::SecurityCase.eq(false))
        .exec(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

/// Records that a different detection joined the case at `at`, for the analysts working it.
pub async fn mark_new_detection(org_id: &str, id: &str, at: i64) -> Result<(), errors::Error> {
    alert_incidents::Entity::update_many()
        .col_expr(alert_incidents::Column::LastDetectionAt, Expr::value(at))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.eq(id))
        .exec(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

/// The incident's security-case marker; `None` when the org has no such incident.
pub async fn security_case_of(org_id: &str, id: &str) -> Result<Option<bool>, errors::Error> {
    alert_incidents::Entity::find_by_id(id)
        .select_only()
        .column(alert_incidents::Column::SecurityCase)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .into_tuple::<bool>()
        .one(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Each found incident's security-case marker, read on the primary; an id the org lacks is absent.
pub async fn security_cases_of(
    org_id: &str,
    ids: &[String],
) -> Result<HashMap<String, bool>, errors::Error> {
    security_cases_of_with(get_orm_client_rw().await, org_id, ids).await
}

pub async fn security_cases_of_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    ids: &[String],
) -> Result<HashMap<String, bool>, errors::Error> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .column(alert_incidents::Column::SecurityCase)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.is_in(ids.iter().map(String::as_str)))
        .into_tuple::<(String, bool)>()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(rows.into_iter().collect())
}

/// Links a security case and an observability incident both ways, with each timeline's event, in
/// one transaction under both row locks; a case escalated before keeps its incident.
pub async fn link_escalation(
    org_id: &str,
    case_id: &str,
    incident_id: &str,
    opened: bool,
) -> Result<EscalationLink, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = get_orm_client_rw().await.begin().await.map_err(db_err)?;
    // In id order, so two links over the same pair cannot deadlock.
    let rows = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.is_in([case_id, incident_id]))
        .order_by_asc(alert_incidents::Column::Id)
        .lock(LockType::Update)
        .all(&txn)
        .await
        .map_err(db_err)?;
    let row = |id: &str| rows.iter().find(|r| r.id == id);
    if let Some(refused) = escalation_refusal(row(case_id), row(incident_id)) {
        txn.rollback().await.map_err(db_err)?;
        return Ok(refused);
    }
    let now = chrono::Utc::now().timestamp_micros();
    for (id, other) in [(case_id, incident_id), (incident_id, case_id)] {
        let stored = row(id).and_then(|r| r.topology_context.clone());
        alert_incidents::Entity::update_many()
            .col_expr(
                alert_incidents::Column::TopologyContext,
                Expr::value(with_link(stored, RELATED_IDS_KEY, other)),
            )
            .col_expr(alert_incidents::Column::UpdatedAt, Expr::value(now))
            .filter(alert_incidents::Column::OrgId.eq(org_id))
            .filter(alert_incidents::Column::Id.eq(id))
            .exec(&txn)
            .await
            .map_err(db_err)?;
    }
    for (id, event) in [
        (
            case_id,
            config::meta::alerts::incidents::IncidentEvent::escalated_to(incident_id),
        ),
        (
            incident_id,
            config::meta::alerts::incidents::IncidentEvent::escalated_from(case_id, opened),
        ),
    ] {
        super::incident_events::append_in(&txn, org_id, id, event)
            .await
            .map_err(db_err)?;
    }
    txn.commit().await.map_err(db_err)?;
    Ok(EscalationLink::Linked)
}

/// Deletes an incident an escalation inserted and never linked, so never announced or
/// replicated; a linked incident or a case stays.
pub async fn discard_unlinked(org_id: &str, id: &str) -> Result<bool, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = get_orm_client_rw().await.begin().await.map_err(db_err)?;
    let row = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await
        .map_err(db_err)?;
    let Some(row) =
        row.filter(|r| !r.security_case && related_ids(r.topology_context.as_ref()).is_empty())
    else {
        txn.rollback().await.map_err(db_err)?;
        return Ok(false);
    };
    alert_incident_alerts::Entity::delete_many()
        .filter(alert_incident_alerts::Column::IncidentId.eq(&row.id))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    super::entity::incident_events::Entity::delete_many()
        .filter(super::entity::incident_events::Column::OrgId.eq(org_id))
        .filter(super::entity::incident_events::Column::IncidentId.eq(&row.id))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    super::alert_incident_links::delete_for_incident_with(&txn, org_id, &row.id).await?;
    alert_incidents::Entity::delete_by_id(row.id)
        .exec(&txn)
        .await
        .map_err(db_err)?;
    txn.commit().await.map_err(db_err)?;
    Ok(true)
}

/// Incidents opened since `since`, across orgs, without security cases.
pub async fn count_opened_since(
    db: &sea_orm::DatabaseConnection,
    since: i64,
) -> Result<u64, sea_orm::DbErr> {
    let opened = sea_orm::Condition::all()
        .add(alert_incidents::Column::CreatedAt.gte(since))
        .add(alert_incidents::Column::SecurityCase.eq(false));
    super::count_rows::<alert_incidents::Entity>(db, opened).await
}

/// Orgs holding at least one unresolved security case.
pub async fn orgs_with_open_cases() -> Result<Vec<String>, errors::Error> {
    alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::OrgId)
        .filter(alert_incidents::Column::SecurityCase.eq(true))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .distinct()
        .into_tuple::<String>()
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The org's unresolved security cases, in one read; ops incidents are never among them.
pub async fn open_security_cases(org_id: &str) -> Result<Vec<OpenCase>, errors::Error> {
    open_security_cases_with(get_orm_client_ro().await, org_id).await
}

pub async fn open_security_cases_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
) -> Result<Vec<OpenCase>, errors::Error> {
    open_security_cases_query(org_id)
        .into_model::<OpenCase>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The org's unresolved security cases holding a firing of any of `alert_ids`, in one read.
pub async fn open_cases_holding(
    org_id: &str,
    alert_ids: &[String],
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    open_cases_holding_with(get_orm_client_ro().await, org_id, alert_ids, None, None).await
}

/// With `written_since_us`, only cases one of the alerts fired into at or after it, by when the
/// firing was written; with `newest`, at most that many, the newest `last_alert_at` first.
pub async fn open_cases_holding_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_ids: &[String],
    written_since_us: Option<i64>,
    newest: Option<u64>,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    if alert_ids.is_empty() {
        return Ok(Vec::new());
    }
    open_cases_holding_query(org_id, alert_ids, written_since_us, newest)
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The org's security cases titled one of `titles`, alone or `<title> on <entity>`, in one read.
pub async fn cases_titled(
    org_id: &str,
    titles: &[String],
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    if titles.is_empty() {
        return Ok(Vec::new());
    }
    let mut named = sea_orm::Condition::any();
    for title in titles {
        let on_entity = format!("{} on %", crate::db::escape_like_prefix(title));
        named = named
            .add(alert_incidents::Column::Title.eq(title.as_str()))
            .add(
                Expr::col(alert_incidents::Column::Title)
                    .like(LikeExpr::new(on_entity).escape('\\')),
            );
    }
    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::SecurityCase.eq(true))
        .filter(named)
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Opens an incident and points an on-call record at it, in one transaction.
///
/// A promotion is two writes, and they were two statements: a failure between
/// them left an incident nothing pointed at and a record still saying it had
/// never been promoted, so the retry passed the already-promoted guard and
/// opened a second incident for the same firing.
///
/// The update is conditional on the record still being unpromoted, which is also
/// what makes that guard hold under two promotions at once: one commits, the
/// other writes nothing.
///
/// `Ok(None)` means nothing was written.
pub async fn create_and_attach_to_oncall_response(
    org_id: &str,
    response_id: &str,
    severity: &str,
    group_values: serde_json::Value,
    key_type: &str,
    first_alert_at: i64,
    title: Option<String>,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let client = get_orm_client_rw().await;
    let txn = client
        .begin()
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    let incident = new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (first_alert_at, first_alert_at),
        title,
        None,
        None,
    )
    .insert(&txn)
    .await
    .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    let attached = oncall_responses::Entity::update_many()
        .col_expr(
            oncall_responses::Column::IncidentId,
            Expr::value(incident.id.clone()),
        )
        // Writes the record, so it moves the revision a replica orders snapshots by.
        .col_expr(
            oncall_responses::Column::UpdatedAt,
            super::oncall_responses::next_revision(config::utils::time::now_micros()),
        )
        .filter(oncall_responses::Column::OrgId.eq(org_id))
        .filter(oncall_responses::Column::Id.eq(response_id))
        .filter(oncall_responses::Column::IncidentId.is_null())
        .exec(&txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    if attached.rows_affected == 0 {
        txn.rollback()
            .await
            .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
        return Ok(None);
    }

    txn.commit()
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(Some(incident))
}

/// Opens an incident with its first firing in one transaction; a fixed `id` places it once.
#[allow(clippy::too_many_arguments)]
pub async fn create_with_first_alert(
    id: Option<&str>,
    org_id: &str,
    severity: &str,
    group_values: serde_json::Value,
    key_type: &str,
    first_alert_at: i64,
    title: Option<String>,
    muted_by_downtime_id: Option<String>,
    alert: &FirstAlert<'_>,
) -> Result<Opening, errors::Error> {
    create_with_first_alert_with(
        get_orm_client_rw().await,
        id,
        org_id,
        severity,
        group_values,
        key_type,
        first_alert_at,
        title,
        muted_by_downtime_id,
        alert,
    )
    .await
}

/// [`create_with_first_alert`] on a given connection.
#[allow(clippy::too_many_arguments)]
pub async fn create_with_first_alert_with(
    db: &sea_orm::DatabaseConnection,
    id: Option<&str>,
    org_id: &str,
    severity: &str,
    group_values: serde_json::Value,
    key_type: &str,
    first_alert_at: i64,
    title: Option<String>,
    muted_by_downtime_id: Option<String>,
    alert: &FirstAlert<'_>,
) -> Result<Opening, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let mut row = new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (first_alert_at, first_alert_at),
        title,
        muted_by_downtime_id,
        None,
    );
    if let Some(id) = id {
        row.id = Set(id.to_string());
    }
    row.alert_count = Set(1);
    let incident = row.clone().try_into_model().map_err(db_err)?;
    let txn = db.begin().await.map_err(db_err)?;
    if id.is_some()
        && let Some(holder) =
            firing_holder_locked(&txn, org_id, alert.alert_id, first_alert_at).await?
    {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Opening::Held(holder.id));
    }
    // The id is the claim: of two attempts at one firing, the second inserts nothing.
    let inserted = alert_incidents::Entity::insert(row)
        .on_conflict(
            sea_orm::sea_query::OnConflict::column(alert_incidents::Column::Id)
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(&txn)
        .await
        .map_err(db_err)?;
    if inserted == 0 {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Opening::IdTaken);
    }
    alert_incident_alerts::ActiveModel {
        incident_id: Set(incident.id.clone()),
        alert_id: Set(alert.alert_id.to_string()),
        alert_fired_at: Set(first_alert_at),
        alert_name: Set(alert.alert_name.to_string()),
        alert_kind: Set(alert.alert_kind.to_string()),
        correlation_reason: Set(Some(alert.correlation_reason.to_string())),
        created_at: Set(incident.created_at),
        resolved_at: Set(None),
        labels: Set(alert.labels.map(str::to_string)),
        severity: Set(alert.severity.map(str::to_string)),
        row_labels: Set(alert.row_labels.map(str::to_string)),
    }
    .insert(&txn)
    .await
    .map_err(db_err)?;
    txn.commit().await.map_err(db_err)?;
    Ok(Opening::Opened(Box::new(incident)))
}

/// Add an alert to an existing incident (updates last_alert_at and alert_count)
/// Add an alert to an incident and return whether this is the first time this
/// `alert_id` appears in the incident (`true` = new alert type, `false` = repeat).
///
/// The check and the insert happen inside the same transaction to avoid the
/// read-then-write race that would occur if they were separate operations.
pub async fn add_alert_to_incident(
    incident_id: &str,
    alert_id: &str,
    alert_name: &str,
    alert_kind: &str,
    alert_fired_at: i64,
    correlation_reason: &str,
) -> Result<bool, errors::Error> {
    let alert = FirstAlert {
        row_labels: None,
        alert_id,
        alert_name,
        alert_kind,
        correlation_reason,
        labels: None,
        severity: None,
    };
    let db = get_orm_client_rw().await;
    let linked = link_alert(db, incident_id, &alert, alert_fired_at, None, false, None).await?;
    Ok(matches!(
        linked,
        Linked::Joined {
            new_alert_type: true,
            ..
        }
    ))
}

/// [`add_alert_to_incident`] that also stores the firing's labels and refuses a separated alert.
pub async fn add_labelled_alert_to_incident(
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
) -> Result<Linked, errors::Error> {
    let db = get_orm_client_rw().await;
    link_alert(db, incident_id, alert, alert_fired_at, None, true, None).await
}

/// [`add_labelled_alert_to_incident`] for a firing another region already placed: it never refuses
/// a separated alert, and reopens a resolved incident, as a move with the firing in it opens it.
pub async fn add_placed_alert_to_incident(
    org_id: &str,
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
) -> Result<Linked, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = get_orm_client_rw().await.begin().await.map_err(db_err)?;
    let held = alert_incidents::Entity::find_by_id(incident_id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await
        .map_err(db_err)?;
    if held.is_some_and(|incident| incident.status == "resolved") {
        update_status_with(&txn, org_id, incident_id, "open").await?;
    }
    let linked = link_firing(&txn, incident_id, alert, alert_fired_at, None).await?;
    txn.commit().await.map_err(db_err)?;
    Ok(linked)
}

/// Whether `e` is the refusal of a firing whose incident was resolved before it joined.
pub fn is_resolved_before_join(e: &errors::Error) -> bool {
    matches!(e, Error::DbError(DbError::SeaORMError(message)) if message == RESOLVED_BEFORE_JOIN)
}

/// [`add_alert_to_incident`] for a security case: its span widens to the firing's event time, and
/// `listing` commits with the join or rolls it back.
pub async fn add_firing_to_case(
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
    activity: CaseActivity,
    listing: Option<CaseListing<'_>>,
) -> Result<Linked, errors::Error> {
    let db = get_orm_client_rw().await;
    add_firing_to_case_with(db, incident_id, alert, alert_fired_at, activity, listing).await
}

pub async fn add_firing_to_case_with<C: TransactionTrait>(
    db: &C,
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
    activity: CaseActivity,
    listing: Option<CaseListing<'_>>,
) -> Result<Linked, errors::Error> {
    let activity = Some(activity);
    link_alert(
        db,
        incident_id,
        alert,
        alert_fired_at,
        activity,
        false,
        listing,
    )
    .await
}

async fn link_alert<C: TransactionTrait>(
    db: &C,
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
    activity: Option<CaseActivity>,
    guard: bool,
    listing: Option<CaseListing<'_>>,
) -> Result<Linked, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = db.begin().await.map_err(db_err)?;
    if guard && activity.is_none() && separated_locked(&txn, incident_id, alert.alert_id).await? {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Linked::Separated);
    }
    let linked = link_firing(&txn, incident_id, alert, alert_fired_at, activity).await?;
    if let Some(listing) = listing {
        list_noted_in(&txn, incident_id, listing).await?;
    }
    txn.commit().await.map_err(db_err)?;
    Ok(linked)
}

/// Applies `listing` to the incident `txn` holds: its timeline note, then its group values; the
/// incident row is locked before its timeline, the order every other writer takes.
async fn list_noted_in(
    txn: &sea_orm::DatabaseTransaction,
    incident_id: &str,
    listing: CaseListing<'_>,
) -> Result<(), errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let Some(incident) = alert_incidents::Entity::find_by_id(incident_id)
        .lock(LockType::Update)
        .one(txn)
        .await
        .map_err(db_err)?
    else {
        return Ok(());
    };
    let CaseListing { note, list } = listing;
    let org_id = incident.org_id.clone();
    super::incident_events::edit_in(txn, &org_id, incident_id, |events| {
        let event = note(&incident, events)?;
        events.push(event);
        Some(())
    })
    .await
    .map_err(db_err)?;
    let mut dims = incident.group_values.clone();
    if list(&mut dims) {
        let mut active: alert_incidents::ActiveModel = incident.into();
        active.group_values = Set(dims);
        active.updated_at = Set(chrono::Utc::now().timestamp_micros());
        active.update(txn).await.map_err(db_err)?;
    }
    Ok(())
}

// Under the row lock a move out takes, so a firing read before the move commits cannot rejoin.
async fn separated_locked<C: ConnectionTrait>(
    txn: &C,
    incident_id: &str,
    alert_id: &str,
) -> Result<bool, errors::Error> {
    let Some(incident) = alert_incidents::Entity::find_by_id(incident_id)
        .lock(LockType::Update)
        .one(txn)
        .await?
    else {
        return Ok(false);
    };
    if incident.security_case {
        return Ok(false);
    }
    if has_member_in(txn, incident_id, alert_id).await? {
        return Ok(false);
    }
    super::incident_membership::separated_with(txn, &incident.org_id, incident_id, alert_id).await
}

/// Rewrites an incident's group values under a row lock; `edit` returns whether it changed them.
pub async fn update_group_values(
    org_id: &str,
    id: &str,
    edit: impl FnOnce(&mut serde_json::Value) -> bool,
) -> Result<(), errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = get_orm_client_rw().await.begin().await.map_err(db_err)?;
    let Some(incident) = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await
        .map_err(db_err)?
    else {
        return Ok(());
    };
    let mut dims = incident.group_values.clone();
    if !edit(&mut dims) {
        return Ok(());
    }
    let mut active: alert_incidents::ActiveModel = incident.into();
    active.group_values = Set(dims);
    active.updated_at = Set(chrono::Utc::now().timestamp_micros());
    active.update(&txn).await.map_err(db_err)?;
    txn.commit().await.map_err(db_err)
}

/// Widens a case's first and last seen to cover an event an analyst attached.
pub async fn widen_case_span(
    org_id: &str,
    id: &str,
    first: i64,
    last: i64,
) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let Some(incident) = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
    else {
        return Ok(());
    };
    let (new_first, new_last) = (
        incident.first_alert_at.min(first),
        incident.last_alert_at.max(last),
    );
    if (new_first, new_last) == (incident.first_alert_at, incident.last_alert_at) {
        return Ok(());
    }
    let mut active: alert_incidents::ActiveModel = incident.into();
    active.first_alert_at = Set(new_first);
    active.last_alert_at = Set(new_last);
    active.updated_at = Set(chrono::Utc::now().timestamp_micros());
    active
        .update(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

/// Joins a finding's firing unless another write placed it first, under [firing_holder_locked].
pub async fn add_firing_once(
    org_id: &str,
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
) -> Result<Joining, errors::Error> {
    add_firing_once_with(
        get_orm_client_rw().await,
        org_id,
        incident_id,
        alert,
        alert_fired_at,
    )
    .await
}

/// [`add_firing_once`] on a given connection.
pub async fn add_firing_once_with(
    db: &sea_orm::DatabaseConnection,
    org_id: &str,
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
) -> Result<Joining, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = db.begin().await.map_err(db_err)?;
    if let Some(holder) = firing_holder_locked(&txn, org_id, alert.alert_id, alert_fired_at).await?
    {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Joining::Held(holder.id));
    }
    let linked = link_firing(&txn, incident_id, alert, alert_fired_at, None).await?;
    txn.commit().await.map_err(db_err)?;
    Ok(Joining::Joined {
        new_alert_type: matches!(
            linked,
            Linked::Joined {
                new_alert_type: true,
                ..
            }
        ),
    })
}

/// `owned` reports an owner-held incident whose firings all recovered as
/// [AutomaticResolution::Owned]; without it that incident is Kept before any link read.
pub async fn resolve_if_recovered(
    org_id: &str,
    id: &str,
    owned: bool,
) -> Result<AutomaticResolution, errors::Error> {
    resolve_if_recovered_with(get_orm_client_rw().await, org_id, id, owned).await
}

pub async fn resolve_if_recovered_with(
    db: &sea_orm::DatabaseConnection,
    org_id: &str,
    id: &str,
    owned: bool,
) -> Result<AutomaticResolution, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = db.begin().await.map_err(db_err)?;
    let Some(before) = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await
        .map_err(db_err)?
    else {
        txn.rollback().await.map_err(db_err)?;
        return Ok(AutomaticResolution::Kept);
    };
    if before.status == "resolved" {
        txn.rollback().await.map_err(db_err)?;
        return Ok(AutomaticResolution::AlreadyResolved(Box::new(before)));
    }
    let held =
        before.status != "open" || before.acknowledged_by.is_some() || before.assigned_to.is_some();
    // A security case is an analyst's to close, whatever its detections do.
    if before.security_case || (held && !owned) {
        txn.rollback().await.map_err(db_err)?;
        return Ok(AutomaticResolution::Kept);
    }
    // Two single-row reads under the row lock, however many links a long-lived incident holds.
    let links = alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::IncidentId.eq(id));
    let open_link = links
        .clone()
        .filter(alert_incident_alerts::Column::ResolvedAt.is_null())
        .one(&txn)
        .await
        .map_err(db_err)?;
    if open_link.is_some() || links.one(&txn).await.map_err(db_err)?.is_none() {
        txn.rollback().await.map_err(db_err)?;
        return Ok(AutomaticResolution::Kept);
    }
    if held {
        txn.rollback().await.map_err(db_err)?;
        return Ok(AutomaticResolution::Owned);
    }
    let now = chrono::Utc::now().timestamp_micros();
    let mut active: alert_incidents::ActiveModel = before.clone().into();
    active.status = Set("resolved".to_string());
    active.resolved_at = Set(Some(now));
    active.updated_at = Set(now);
    active.muted_by_downtime_id = Set(None);
    let after = active.update(&txn).await.map_err(db_err)?;
    txn.commit().await.map_err(db_err)?;
    Ok(AutomaticResolution::Resolved {
        before: Box::new(before),
        after: Box::new(after),
    })
}

/// Runs `act` while no status write can end `episode`; None, without running it, once one did.
pub async fn while_in_episode<T>(
    org_id: &str,
    id: &str,
    episode: &Episode,
    act: impl std::future::Future<Output = T>,
) -> Result<Option<T>, errors::Error> {
    let db = get_orm_client_rw().await;
    let Some(txn) = hold_episode(db, org_id, id, episode).await? else {
        return Ok(None);
    };
    let done = act.await;
    txn.commit().await?;
    Ok(Some(done))
}

/// A transaction holding the incident's row while it is in `episode`, or None once it left it.
pub(crate) async fn hold_episode(
    db: &sea_orm::DatabaseConnection,
    org_id: &str,
    id: &str,
    episode: &Episode,
) -> Result<Option<sea_orm::DatabaseTransaction>, errors::Error> {
    let txn = db.begin().await?;
    // On SQLite the one write connection this transaction holds keeps other writers out instead.
    let held = episode
        .held(alert_incidents::Entity::find_by_id(id))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await?;
    if held.is_none() {
        txn.rollback().await?;
        return Ok(None);
    }
    Ok(Some(txn))
}

/// Update incident status
pub async fn update_status(
    org_id: &str,
    id: &str,
    status: &str,
) -> Result<alert_incidents::Model, errors::Error> {
    update_status_with(get_orm_client_rw().await, org_id, id, status).await
}

/// [`update_status`] on a given connection; resolve ends the mute, reopen clears resolve and ack.
pub async fn update_status_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    status: &str,
) -> Result<alert_incidents::Model, errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();

    let incident = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .one(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;

    // Like `acknowledge()`, an ack only takes an open incident, so a replica cannot undo a resolve.
    if status == "acknowledged" && incident.status != "open" {
        return Ok(incident);
    }
    let reopened_case = status == "open" && incident.status == "resolved" && incident.security_case;
    let reopened_sla = if reopened_case {
        let targets = sla_targets(org_id).await;
        Some(targets.due_times(CaseClocks {
            severity: &incident.severity,
            started_at: now,
            triaged: incident.triaged_at.is_some(),
            resolved: false,
        }))
    } else {
        None
    };
    let mut active: alert_incidents::ActiveModel = incident.into();
    active.status = Set(status.to_string());
    active.updated_at = Set(now);

    if status == "resolved" {
        active.resolved_at = Set(Some(now));
        // A manual reopen must run as a live incident, not stay muted forever.
        active.muted_by_downtime_id = Set(None);
        active.sla_ack_due_at = Set(None);
        active.sla_resolve_due_at = Set(None);
    } else if status == "open" {
        active.resolved_at = Set(None);
        active.acknowledged_by = Set(None);
        active.acknowledged_at = Set(None);
        active.verdict = Set(None);
        active.resolved_by = Set(None);
    }
    if let Some((ack, resolve)) = reopened_sla {
        active.sla_started_at = Set(Some(now));
        active.sla_ack_due_at = Set(ack);
        active.sla_resolve_due_at = Set(resolve);
    }

    active
        .update(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Acknowledges an incident. Returns `None` if it is gone, and the current
/// record if the WHERE guard did not match — somebody else already acknowledged
/// it, or it is already resolved.
///
/// The state filter is part of the UPDATE, so of two people clicking at once
/// exactly one row is written and the loser reads back who has it.
/// Read-then-write would let both pass the check.
pub async fn acknowledge(
    org_id: &str,
    id: &str,
    user_id: &str,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();
    alert_incidents::Entity::update_many()
        .col_expr(alert_incidents::Column::Status, Expr::value("acknowledged"))
        .col_expr(
            alert_incidents::Column::AcknowledgedBy,
            Expr::value(user_id.to_string()),
        )
        .col_expr(alert_incidents::Column::AcknowledgedAt, Expr::value(now))
        .col_expr(alert_incidents::Column::UpdatedAt, Expr::value(now))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.eq("open"))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    get(org_id, id).await
}

/// Moves the incident's ack to `user_id` only while `previous_holder` holds it; false otherwise.
pub async fn take_over_acknowledgement(
    org_id: &str,
    id: &str,
    previous_holder: &str,
    user_id: &str,
) -> Result<bool, errors::Error> {
    take_over_acknowledgement_with(
        get_orm_client_rw().await,
        org_id,
        id,
        previous_holder,
        user_id,
    )
    .await
}

/// [`take_over_acknowledgement`] on a given connection.
pub async fn take_over_acknowledgement_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    previous_holder: &str,
    user_id: &str,
) -> Result<bool, errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    let res = alert_incidents::Entity::update_many()
        .col_expr(
            alert_incidents::Column::AcknowledgedBy,
            Expr::value(user_id.to_string()),
        )
        .col_expr(alert_incidents::Column::AcknowledgedAt, Expr::value(now))
        .col_expr(alert_incidents::Column::UpdatedAt, Expr::value(now))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.eq("acknowledged"))
        .filter(alert_incidents::Column::AcknowledgedBy.eq(previous_holder))
        .exec(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(res.rows_affected > 0)
}

/// Clears the ack and reopens the incident only while `holder` holds it; false otherwise.
pub async fn unacknowledge(org_id: &str, id: &str, holder: &str) -> Result<bool, errors::Error> {
    unacknowledge_with(get_orm_client_rw().await, org_id, id, holder).await
}

/// [`unacknowledge`] on a given connection.
pub async fn unacknowledge_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    holder: &str,
) -> Result<bool, errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    let res = alert_incidents::Entity::update_many()
        .col_expr(alert_incidents::Column::Status, Expr::value("open"))
        .col_expr(
            alert_incidents::Column::AcknowledgedBy,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            alert_incidents::Column::AcknowledgedAt,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(alert_incidents::Column::UpdatedAt, Expr::value(now))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.eq("acknowledged"))
        .filter(alert_incidents::Column::AcknowledgedBy.eq(holder))
        .exec(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(res.rows_affected > 0)
}

/// Clears the mute only while it names `downtime_id`, so one of two concurrent firings sees `true`.
pub async fn clear_muted_by_downtime_id(
    org_id: &str,
    id: &str,
    downtime_id: &str,
) -> Result<bool, errors::Error> {
    clear_muted_by_downtime_id_with(get_orm_client_rw().await, org_id, id, downtime_id).await
}

/// [`clear_muted_by_downtime_id`] on a given connection.
pub async fn clear_muted_by_downtime_id_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    downtime_id: &str,
) -> Result<bool, errors::Error> {
    replace_muted_by_downtime_id_with(conn, org_id, id, downtime_id, None).await
}

/// Names the downtime that mutes the incident now, only while it still names `downtime_id`.
pub async fn retarget_muted_by_downtime_id(
    org_id: &str,
    id: &str,
    downtime_id: &str,
    current: &str,
) -> Result<bool, errors::Error> {
    replace_muted_by_downtime_id_with(
        get_orm_client_rw().await,
        org_id,
        id,
        downtime_id,
        Some(current),
    )
    .await
}

/// Clears the mute a firing of `alert_id` ends, only while that alert is still a member; read
/// under the incident lock a move out takes, so a moved alert's firing un-mutes nothing.
pub async fn clear_mute_for_member(
    org_id: &str,
    id: &str,
    downtime_id: &str,
    alert_id: &str,
) -> Result<bool, errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let locked = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await?;
    let member = locked.is_some() && has_member_in(&txn, id, alert_id).await?;
    if !member {
        txn.rollback().await?;
        return Ok(false);
    }
    let cleared = replace_muted_by_downtime_id_with(&txn, org_id, id, downtime_id, None).await?;
    txn.commit().await?;
    Ok(cleared)
}

/// Read on the primary, so an effect checked after a move out commits sees the alert gone.
pub async fn has_member(incident_id: &str, alert_id: &str) -> Result<bool, errors::Error> {
    Ok(has_member_in(get_orm_client_rw().await, incident_id, alert_id).await?)
}

/// Distinct label sets of the firings in `window`, else of the latest by its end: `allowance` in
/// all, the subject's first, then each incident's newest before any incident's second.
pub async fn firing_labels(
    incident_ids: &[String],
    subject: Option<&str>,
    window: (i64, i64),
    allowance: usize,
) -> Result<FiringEvidence, errors::Error> {
    let conn = get_orm_client_ro().await;
    firing_labels_with(conn, incident_ids, subject, window, allowance).await
}

pub async fn firing_labels_with<C: ConnectionTrait + StreamTrait>(
    conn: &C,
    incident_ids: &[String],
    subject: Option<&str>,
    (start, end): (i64, i64),
    allowance: usize,
) -> Result<FiringEvidence, errors::Error> {
    let mut found = FiringEvidence::default();
    let mut taken = 0;
    let mut by_window: Vec<String> = Vec::new();
    let mut by_latest: Vec<String> = Vec::new();
    // First one set of every incident, so none is starved, the subject's first.
    for chunk in incident_ids.chunks(FIRING_LABELS_IDS_CHUNK) {
        let (kept, cut) = read_sets(
            conn,
            (chunk, subject),
            (
                FiringQuery::InWindow(start, end),
                Rank::First,
                allowance - taken,
            ),
            &mut found,
        )
        .await?;
        taken += kept;
        by_window.extend(
            chunk
                .iter()
                .filter(|id| found.read.contains_key(*id))
                .cloned(),
        );
        let missing: Vec<String> = chunk
            .iter()
            .filter(|id| !found.read.contains_key(*id))
            .cloned()
            .collect();
        if cut || taken >= allowance {
            found.unread.extend(missing);
            continue;
        }
        let (kept, cut) = read_sets(
            conn,
            (&missing, subject),
            (FiringQuery::Latest(end), Rank::First, allowance - taken),
            &mut found,
        )
        .await?;
        taken += kept;
        let nothing: Vec<String> = missing
            .into_iter()
            .filter(|id| {
                let read = found.read.contains_key(id);
                if read {
                    by_latest.push(id.clone());
                }
                !read
            })
            .collect();
        if cut {
            found.unread.extend(nothing);
            continue;
        }
        let later = with_any_firing(conn, &nothing).await?;
        for id in nothing {
            match later.contains(&id) {
                true => found.later_only.insert(id),
                false => found.absent.insert(id),
            };
        }
    }
    // Then the further sets, in rank order, with what is left.
    for (ids, query) in [
        (by_window, FiringQuery::InWindow(start, end)),
        (by_latest, FiringQuery::Latest(end)),
    ] {
        let more: Vec<String> = ids
            .into_iter()
            .filter(|id| found.read[id].total > found.read[id].sets.len())
            .collect();
        for chunk in more.chunks(FIRING_LABELS_IDS_CHUNK) {
            let (kept, _) = read_sets(
                conn,
                (chunk, subject),
                (query, Rank::Rest, allowance - taken),
                &mut found,
            )
            .await?;
            taken += kept;
        }
    }
    Ok(found)
}

/// Whether any firing of `alert_id` is in the incident, on the caller's connection.
pub async fn has_member_in<C: ConnectionTrait>(
    conn: &C,
    incident_id: &str,
    alert_id: &str,
) -> Result<bool, sea_orm::DbErr> {
    Ok(alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .into_tuple::<String>()
        .one(conn)
        .await?
        .is_some())
}

/// Compare-and-set of the mute from `downtime_id` to `next`; `true` when this call changed it.
pub async fn replace_muted_by_downtime_id_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    downtime_id: &str,
    next: Option<&str>,
) -> Result<bool, errors::Error> {
    let res = alert_incidents::Entity::update_many()
        .col_expr(
            alert_incidents::Column::MutedByDowntimeId,
            Expr::value(next.map(str::to_string)),
        )
        .col_expr(
            alert_incidents::Column::UpdatedAt,
            Expr::value(chrono::Utc::now().timestamp_micros()),
        )
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::MutedByDowntimeId.eq(downtime_id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected == 1)
}

/// Records why automatic runs never start; leaves `updated_at` alone so the list order holds.
pub async fn set_rca_off_reason(
    org_id: &str,
    id: &str,
    reason: Option<&str>,
) -> Result<(), errors::Error> {
    alert_incidents::Entity::update_many()
        .col_expr(
            alert_incidents::Column::RcaOffReason,
            Expr::value(reason.map(str::to_string)),
        )
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .exec(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

/// Update incident title
pub async fn update_title(
    org_id: &str,
    id: &str,
    title: &str,
) -> Result<alert_incidents::Model, errors::Error> {
    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();

    let incident = get(org_id, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;

    let mut active: alert_incidents::ActiveModel = incident.into();
    active.title = Set(Some(title.to_string()));
    active.updated_at = Set(now);

    active
        .update(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Sets or clears the incident's assignee.
pub async fn update_assigned_to(
    org_id: &str,
    id: &str,
    assigned_to: Option<&str>,
) -> Result<alert_incidents::Model, errors::Error> {
    let client = get_orm_client_rw().await;
    let incident = get_rw(org_id, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;

    let now = chrono::Utc::now().timestamp_micros();
    let stamp = handoff_stamp(
        incident.assigned_to.as_deref(),
        assigned_to,
        incident.handed_off_at,
        now,
    );
    let mut active: alert_incidents::ActiveModel = incident.into();
    active.assigned_to = Set(assigned_to.map(str::to_string));
    active.updated_at = Set(now);
    active.handed_off_at = Set(stamp);
    active
        .update(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Update incident severity
pub async fn update_severity(
    org_id: &str,
    id: &str,
    severity: &str,
) -> Result<alert_incidents::Model, errors::Error> {
    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();

    let incident = get(org_id, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;

    let due = if incident.security_case {
        Some(sla_of(&sla_targets(org_id).await, &incident, severity))
    } else {
        None
    };
    let mut active: alert_incidents::ActiveModel = incident.into();
    active.severity = Set(severity.to_string());
    active.updated_at = Set(now);
    if let Some(due) = due {
        set_due(&mut active, due);
    }

    active
        .update(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Sets the severity and records the event `plan` picks from the history and members, all read
/// and written under the incident lock a move out takes; returns (from, to).
pub async fn replan_severity<F>(
    org_id: &str,
    id: &str,
    plan: F,
) -> Result<Option<(String, String)>, errors::Error>
where
    F: FnOnce(SeverityPlan<'_>) -> Option<(String, config::meta::alerts::incidents::IncidentEvent)>
        + Send,
{
    let txn = get_orm_client_rw().await.begin().await?;
    let Some(incident) = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await?
    else {
        txn.rollback().await?;
        return Ok(None);
    };
    let firings = alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::IncidentId.eq(id))
        .all(&txn)
        .await?;
    let events = super::incident_events::get_with(&txn, org_id, id).await?;
    let inputs = SeverityPlan {
        current: &incident.severity,
        events: &events,
        firings: &firings,
    };
    let Some((to, event)) = plan(inputs).filter(|(to, _)| *to != incident.severity) else {
        txn.rollback().await?;
        return Ok(None);
    };
    let from = incident.severity.clone();
    let due = if incident.security_case {
        Some(sla_of(&sla_targets(org_id).await, &incident, &to))
    } else {
        None
    };
    let mut active: alert_incidents::ActiveModel = incident.into();
    active.severity = Set(to.clone());
    active.updated_at = Set(chrono::Utc::now().timestamp_micros());
    if let Some(due) = due {
        set_due(&mut active, due);
    }
    active.update(&txn).await?;
    if event.event_type.person_triage() {
        mark_triaged_in(&txn, org_id, id, event.timestamp).await?;
    }
    super::incident_events::append_in(&txn, org_id, id, event).await?;
    txn.commit().await?;
    Ok(Some((from, to)))
}

/// The titles of the incidents among `ids` in this org; untitled and unknown ids are absent.
pub async fn titles(
    org_id: &str,
    ids: &[String],
) -> Result<HashMap<String, String>, errors::Error> {
    titles_with(get_orm_client_ro().await, org_id, ids).await
}

/// [`titles`] on a given connection.
pub async fn titles_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    ids: &[String],
) -> Result<HashMap<String, String>, errors::Error> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    Ok(alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .column(alert_incidents::Column::Title)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.is_in(ids.to_vec()))
        .filter(alert_incidents::Column::Title.is_not_null())
        .into_tuple::<(String, Option<String>)>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .into_iter()
        .filter_map(|(id, title)| title.map(|t| (id, t)))
        .collect())
}

/// List incidents with optional filters
pub async fn list(
    org_id: &str,
    status: Option<&str>,
    limit: u64,
    offset: u64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    list_with(get_orm_client_ro().await, org_id, status, limit, offset).await
}

/// Lists incidents, keeping only the security cases [`CaseFilter`] allows.
pub async fn list_filtered(
    org_id: &str,
    status: Option<&str>,
    cases: CaseFilter,
    limit: u64,
    offset: u64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    list_with_cases(
        get_orm_client_ro().await,
        org_id,
        status,
        cases,
        limit,
        offset,
    )
    .await
}

/// [`list`] on a given connection.
pub async fn list_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    status: Option<&str>,
    limit: u64,
    offset: u64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    list_with_cases(client, org_id, status, CaseFilter::All, limit, offset).await
}

/// [`list_filtered`] on a given connection.
pub async fn list_with_cases<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    status: Option<&str>,
    cases: CaseFilter,
    limit: u64,
    offset: u64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    let mut query = alert_incidents::Entity::find()
        .select_only()
        // Skip topology_context for performance; the run summary columns feed the list's AI cell.
        .column(alert_incidents::Column::Id)
        .column(alert_incidents::Column::OrgId)
        .column(alert_incidents::Column::Status)
        .column(alert_incidents::Column::Severity)
        .column(alert_incidents::Column::GroupValues)
        .column(alert_incidents::Column::KeyType)
        .column(alert_incidents::Column::FirstAlertAt)
        .column(alert_incidents::Column::LastAlertAt)
        .column(alert_incidents::Column::ResolvedAt)
        .column(alert_incidents::Column::AlertCount)
        .column(alert_incidents::Column::Title)
        .column(alert_incidents::Column::AssignedTo)
        .column(alert_incidents::Column::CreatedAt)
        .column(alert_incidents::Column::UpdatedAt)
        .column(alert_incidents::Column::MutedByDowntimeId)
        .column(alert_incidents::Column::RcaRunId)
        .column(alert_incidents::Column::RcaState)
        .column(alert_incidents::Column::RcaStartedAt)
        .column(alert_incidents::Column::RcaUpdatedAt)
        .column(alert_incidents::Column::RcaOutcome)
        .column(alert_incidents::Column::RcaConfidence)
        .column(alert_incidents::Column::RcaSummary)
        .column(alert_incidents::Column::RcaOffReason)
        .column(alert_incidents::Column::SecurityCase)
        .column(alert_incidents::Column::Historical)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .order_by_desc(alert_incidents::Column::LastAlertAt);

    if let Some(s) = status {
        query = query.filter(alert_incidents::Column::Status.eq(s));
    }
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }

    let page_size = limit.max(1);
    query
        .paginate(client, page_size)
        .fetch_page(offset / page_size)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The org's incidents with an `alert_kind` trigger, newest first, each with every link of that
/// kind, oldest firing first.
pub async fn list_by_alert_kind(
    org_id: &str,
    alert_kind: &str,
    only: Option<&str>,
    limit: u64,
    offset: u64,
) -> Result<
    (
        Vec<(alert_incidents::Model, Vec<alert_incident_alerts::Model>)>,
        bool,
    ),
    errors::Error,
> {
    let conn = get_orm_client_ro().await;
    list_by_alert_kind_with(conn, org_id, alert_kind, only, limit, offset).await
}

/// [`list_by_alert_kind`] on a given connection; the flag says another page follows.
pub async fn list_by_alert_kind_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_kind: &str,
    only: Option<&str>,
    limit: u64,
    offset: u64,
) -> Result<
    (
        Vec<(alert_incidents::Model, Vec<alert_incident_alerts::Model>)>,
        bool,
    ),
    errors::Error,
> {
    // Paged by incident, not by link: a trigger that fires again adds a link at its new time.
    let with_kind = sea_orm::sea_query::Query::select()
        .column(alert_incident_alerts::Column::IncidentId)
        .from(alert_incident_alerts::Entity)
        .and_where(alert_incident_alerts::Column::AlertKind.eq(alert_kind))
        .to_owned();
    let mut incidents = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.in_subquery(with_kind))
        .apply_if(only, |q, id| q.filter(alert_incidents::Column::Id.eq(id)))
        .order_by_desc(alert_incidents::Column::FirstAlertAt)
        .order_by_desc(alert_incidents::Column::Id)
        .limit(limit.saturating_add(1))
        .offset(offset)
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let page = usize::try_from(limit).unwrap_or(usize::MAX);
    let has_more = incidents.len() > page;
    incidents.truncate(page);
    if incidents.is_empty() {
        return Ok((Vec::new(), has_more));
    }
    let links = alert_incident_alerts::Entity::find()
        .filter(
            alert_incident_alerts::Column::IncidentId
                .is_in(incidents.iter().map(|i| i.id.as_str())),
        )
        .filter(alert_incident_alerts::Column::AlertKind.eq(alert_kind))
        .order_by_asc(alert_incident_alerts::Column::AlertFiredAt)
        .order_by_asc(alert_incident_alerts::Column::AlertId)
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut held: HashMap<String, Vec<alert_incident_alerts::Model>> = HashMap::new();
    for link in links {
        held.entry(link.incident_id.clone()).or_default().push(link);
    }
    let rows = incidents
        .into_iter()
        .filter_map(|i| held.remove(&i.id).map(|l| (i, l)))
        .collect();
    Ok((rows, has_more))
}

/// The org's open `alert_kind` incidents created since `since`, read on the primary.
pub async fn open_with_alert_kind_since(
    org_id: &str,
    alert_kind: &str,
    since: i64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .filter(alert_incidents::Column::CreatedAt.gte(since))
        .filter(alert_incidents::Column::Id.in_subquery(with_alert_kind(alert_kind)))
        .order_by_desc(alert_incidents::Column::CreatedAt)
        .order_by_desc(alert_incidents::Column::Id)
        .all(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The org's `alert_kind` incidents of any status created since `since`, newest first, on the
/// primary.
pub async fn created_with_alert_kind_since(
    org_id: &str,
    alert_kind: &str,
    since: i64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::CreatedAt.gte(since))
        .filter(alert_incidents::Column::Id.in_subquery(with_alert_kind(alert_kind)))
        .order_by_desc(alert_incidents::Column::CreatedAt)
        .order_by_desc(alert_incidents::Column::Id)
        .all(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The org's newest incidents with an `alert_kind` trigger, any status, on the primary.
pub async fn newest_with_alert_kind(
    org_id: &str,
    alert_kind: &str,
    limit: u64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.in_subquery(with_alert_kind(alert_kind)))
        .order_by_desc(alert_incidents::Column::CreatedAt)
        .order_by_desc(alert_incidents::Column::Id)
        .limit(limit)
        .all(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Every `alert_kind` link of these incidents, oldest firing first.
pub async fn links_with_alert_kind(
    incident_ids: &[String],
    alert_kind: &str,
) -> Result<Vec<alert_incident_alerts::Model>, errors::Error> {
    if incident_ids.is_empty() {
        return Ok(Vec::new());
    }
    alert_incident_alerts::Entity::find()
        .filter(
            alert_incident_alerts::Column::IncidentId
                .is_in(incident_ids.iter().map(String::as_str)),
        )
        .filter(alert_incident_alerts::Column::AlertKind.eq(alert_kind))
        .order_by_asc(alert_incident_alerts::Column::AlertFiredAt)
        .order_by_asc(alert_incident_alerts::Column::AlertId)
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Mark every open firing of `alert_id` in this incident as recovered.
///
/// Keyed on the alert rather than one `alert_fired_at` because the episode's
/// clock is the evaluation's, not the junction row's, and a firing that landed
/// twice in the same incident recovers once. Idempotent: rows already carrying
/// a `resolved_at` are left at their first value.
pub async fn resolve_alert_firings(
    incident_id: &str,
    alert_id: &str,
    resolved_at: i64,
) -> Result<u64, errors::Error> {
    resolve_firings_fired_by(incident_id, alert_id, None, resolved_at).await
}

/// [`resolve_alert_firings`], only for the firings fired at or before `fired_by` when given.
pub async fn resolve_firings_fired_by(
    incident_id: &str,
    alert_id: &str,
    fired_by: Option<i64>,
    resolved_at: i64,
) -> Result<u64, errors::Error> {
    let client = get_orm_client_rw().await;
    let mut update = alert_incident_alerts::Entity::update_many()
        .col_expr(
            alert_incident_alerts::Column::ResolvedAt,
            Expr::value(Some(resolved_at)),
        )
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .filter(alert_incident_alerts::Column::ResolvedAt.is_null());
    if let Some(fired_by) = fired_by {
        update = update.filter(alert_incident_alerts::Column::AlertFiredAt.lte(fired_by));
    }
    let res = update
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(res.rows_affected)
}

/// Get alerts for an incident
pub async fn get_incident_alerts(
    incident_id: &str,
) -> Result<Vec<alert_incident_alerts::Model>, errors::Error> {
    get_incident_alerts_with(get_orm_client_ro().await, incident_id).await
}

/// [get_incident_alerts] on a given connection.
pub async fn get_incident_alerts_with<C: ConnectionTrait>(
    client: &C,
    incident_id: &str,
) -> Result<Vec<alert_incident_alerts::Model>, errors::Error> {
    alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .order_by_desc(alert_incident_alerts::Column::AlertFiredAt)
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The alert ids of the incident's firings, newest first, without loading their row labels.
pub async fn incident_alert_ids(incident_id: &str) -> Result<Vec<String>, errors::Error> {
    incident_alert_ids_with(get_orm_client_ro().await, incident_id).await
}

pub async fn incident_alert_ids_with<C: ConnectionTrait>(
    conn: &C,
    incident_id: &str,
) -> Result<Vec<String>, errors::Error> {
    alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .order_by_desc(alert_incident_alerts::Column::AlertFiredAt)
        .into_tuple()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The incident's first linked firing as (alert id, alert kind), read on the primary.
pub async fn opening_alert(incident_id: &str) -> Result<Option<(String, String)>, errors::Error> {
    alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .column(alert_incident_alerts::Column::AlertKind)
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .order_by_asc(alert_incident_alerts::Column::CreatedAt)
        .order_by_asc(alert_incident_alerts::Column::AlertFiredAt)
        .into_tuple()
        .one(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The incident a move out of `from_id` took the alert's firings to, named by its SplitFrom event
/// (never its key type, which a later firing's dimensions change) and read on the primary.
pub async fn moved_out_to(
    org_id: &str,
    from_id: &str,
    alert_id: &str,
) -> Result<Option<String>, errors::Error> {
    use config::meta::alerts::incidents::IncidentEventType;
    let conn = get_orm_client_rw().await;
    let Some(from) = alert_incidents::Entity::find_by_id(from_id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .one(conn)
        .await?
    else {
        return Ok(None);
    };
    let holding = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .into_query();
    let candidates: Vec<String> = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::CreatedAt.gte(from.created_at))
        .filter(alert_incidents::Column::Id.in_subquery(holding))
        .order_by_asc(alert_incidents::Column::CreatedAt)
        .into_tuple()
        .all(conn)
        .await?;
    for id in candidates {
        let events = super::incident_events::get_with(conn, org_id, &id).await?;
        let split_from = events.iter().any(|e| {
            matches!(&e.event_type, IncidentEventType::SplitFrom {
                from_incident_id,
                alert_id: moved,
                ..
            } if from_incident_id == from_id && moved == alert_id)
        });
        if split_from {
            return Ok(Some(id));
        }
    }
    Ok(None)
}

/// [get_incident_alerts] on the primary, for a decision right after a link write.
pub async fn get_incident_alerts_rw(
    incident_id: &str,
) -> Result<Vec<alert_incident_alerts::Model>, errors::Error> {
    get_incident_alerts_with(get_orm_client_rw().await, incident_id).await
}

/// [get_incident_alerts_rw] for many incidents, in bounded batches, unordered.
pub async fn incident_alerts_rw(
    incident_ids: &[String],
) -> Result<Vec<alert_incident_alerts::Model>, errors::Error> {
    let client = get_orm_client_rw().await;
    let mut links = Vec::new();
    for chunk in incident_ids.chunks(IDS_PER_QUERY) {
        let rows = alert_incident_alerts::Entity::find()
            .filter(
                alert_incident_alerts::Column::IncidentId.is_in(chunk.iter().map(String::as_str)),
            )
            .all(client)
            .await
            .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
        links.extend(rows);
    }
    Ok(links)
}

/// Find an open AlertId incident that already contains a given alert_id.
///
/// Uses two queries (junction lookup + incident fetch) instead of loading all
/// open incidents and calling get_incident_alerts in a loop.
pub async fn find_open_incident_by_alert_id(
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    // The primary: a replica behind a just-opened incident would let the next firing open another.
    find_open_incident_by_alert_id_with(get_orm_client_rw().await, org_id, alert_id, cases).await
}

/// Every open AlertId incident holding a firing of `alert_id`.
pub async fn find_open_incidents_by_alert_id(
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    find_open_incidents_by_alert_id_with(get_orm_client_ro().await, org_id, alert_id, cases).await
}

/// [`find_open_incidents_by_alert_id`] on a given connection.
pub async fn find_open_incidents_by_alert_id_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    let holding = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .into_query();
    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .filter(alert_incidents::Column::KeyType.eq("AlertId"))
        .filter(alert_incidents::Column::Id.in_subquery(holding));
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }
    query
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The incident holding this exact firing, whatever its status or key type, read on the primary.
pub async fn find_incident_with_firing(
    org_id: &str,
    alert_id: &str,
    alert_fired_at: i64,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    find_incident_with_firing_with(get_orm_client_rw().await, org_id, alert_id, alert_fired_at)
        .await
}

/// [`find_incident_with_firing`] on a given connection.
pub async fn find_incident_with_firing_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: &str,
    alert_fired_at: i64,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let holding = sea_orm::sea_query::Query::select()
        .column(alert_incident_alerts::Column::IncidentId)
        .from(alert_incident_alerts::Entity)
        .and_where(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .and_where(alert_incident_alerts::Column::AlertFiredAt.eq(alert_fired_at))
        .to_owned();
    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.in_subquery(holding))
        .order_by_asc(alert_incidents::Column::CreatedAt)
        .one(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The ids of the org's incidents holding any firing of `alert_id`, sorted, read on the primary.
pub async fn incident_ids_for_alert(
    org_id: &str,
    alert_id: &str,
) -> Result<Vec<String>, errors::Error> {
    incident_ids_for_alert_with(get_orm_client_rw().await, org_id, alert_id).await
}

/// [`incident_ids_for_alert`] on a given connection.
pub async fn incident_ids_for_alert_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: &str,
) -> Result<Vec<String>, errors::Error> {
    let holding = sea_orm::sea_query::Query::select()
        .column(alert_incident_alerts::Column::IncidentId)
        .from(alert_incident_alerts::Entity)
        .and_where(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .to_owned();
    alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.in_subquery(holding))
        .order_by_asc(alert_incidents::Column::Id)
        .into_tuple()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Find the open incident (of any key type) that a given alert_id currently
/// belongs to, via the junction table. Unlike `find_open_incident_by_alert_id`,
/// this does not filter to `KeyType::AlertId` — used to locate an incident to
/// auto-resolve when its source alert clears, regardless of how it was
/// originally correlated.
pub async fn find_open_incident_containing_alert(
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    find_open_incident_containing_alert_with(get_orm_client_ro().await, org_id, alert_id, cases)
        .await
}

/// `named`, the open incidents with an unrecovered firing of `alert_id` begun by `at`, and any
/// incident whose such firing was recovered at `at` (a retried recovery); each with its marker.
pub async fn open_incidents_firing(
    org_id: &str,
    alert_id: &str,
    named: &str,
    at: i64,
) -> Result<Vec<(String, bool)>, errors::Error> {
    // The primary: a replica behind the alert's last firing would miss the incident it joined.
    open_incidents_firing_with(get_orm_client_rw().await, org_id, alert_id, named, at).await
}

/// The incidents among `ids` in this org, by id, read in one query.
pub async fn get_many(
    org_id: &str,
    ids: &[String],
) -> Result<HashMap<String, alert_incidents::Model>, errors::Error> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    let client = get_orm_client_ro().await;
    Ok(alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.is_in(ids.to_vec()))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .into_iter()
        .map(|incident| (incident.id.clone(), incident))
        .collect())
}

/// [get_many] on the primary, in bounded batches.
pub async fn get_many_rw(
    org_id: &str,
    ids: &[String],
) -> Result<HashMap<String, alert_incidents::Model>, errors::Error> {
    let client = get_orm_client_rw().await;
    let mut found = HashMap::new();
    for chunk in ids.chunks(IDS_PER_QUERY) {
        let rows = alert_incidents::Entity::find()
            .filter(alert_incidents::Column::OrgId.eq(org_id))
            .filter(alert_incidents::Column::Id.is_in(chunk.iter().map(String::as_str)))
            .all(client)
            .await
            .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
        found.extend(rows.into_iter().map(|i| (i.id.clone(), i)));
    }
    Ok(found)
}

/// [`find_open_incident_containing_alert`] for many alerts in two queries, each by its own filter.
pub async fn find_open_incidents_containing_alerts(
    org_id: &str,
    alerts: &HashMap<String, CaseFilter>,
) -> Result<HashMap<String, alert_incidents::Model>, errors::Error> {
    find_open_incidents_containing_alerts_with(get_orm_client_ro().await, org_id, alerts).await
}

/// The resolved incidents among the alert's `limit` latest firings, newest first.
pub async fn resolved_incidents_for_alert(
    org_id: &str,
    alert_id: &str,
    limit: u64,
) -> Result<Vec<String>, errors::Error> {
    resolved_incidents_for_alert_with(get_orm_client_ro().await, org_id, alert_id, limit).await
}

/// [`resolved_incidents_for_alert`] against a caller-supplied connection.
pub async fn resolved_incidents_for_alert_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: &str,
    limit: u64,
) -> Result<Vec<String>, errors::Error> {
    let links: Vec<String> = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .order_by_desc(alert_incident_alerts::Column::AlertFiredAt)
        .limit(limit)
        .into_tuple()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut ids: Vec<String> = Vec::with_capacity(links.len());
    for id in links {
        if !ids.contains(&id) {
            ids.push(id);
        }
    }
    if ids.is_empty() {
        return Ok(ids);
    }
    let resolved: Vec<String> = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.eq("resolved"))
        .filter(alert_incidents::Column::Id.is_in(ids.clone()))
        .into_tuple()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(ids.into_iter().filter(|id| resolved.contains(id)).collect())
}

/// Firing total plus groups ranked by count desc, then name, then id, stable across pages.
pub fn rank_alert_groups(mut groups: Vec<IncidentAlertGroup>) -> IncidentAlertCounts {
    let total = groups.iter().map(|g| g.count).sum();
    groups.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.alert_name.cmp(&b.alert_name))
            .then_with(|| a.alert_id.cmp(&b.alert_id))
    });
    IncidentAlertCounts { total, groups }
}

/// Per-incident firing totals and alert groups; incidents with no links are absent.
pub async fn get_alert_counts(
    incident_ids: &[String],
) -> Result<HashMap<String, IncidentAlertCounts>, errors::Error> {
    let client = get_orm_client_ro().await;
    get_alert_counts_with(client, incident_ids).await
}

pub async fn get_alert_counts_with<C: ConnectionTrait>(
    conn: &C,
    incident_ids: &[String],
) -> Result<HashMap<String, IncidentAlertCounts>, errors::Error> {
    if incident_ids.is_empty() {
        return Ok(HashMap::new());
    }

    // One grouped scan the PK serves; ranking happens in Rust to stay backend-neutral.
    let rows: Vec<(String, String, Option<String>, i64)> = alert_incident_alerts::Entity::find()
        .filter(
            alert_incident_alerts::Column::IncidentId
                .is_in(incident_ids.iter().map(|s| s.as_str())),
        )
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .column(alert_incident_alerts::Column::AlertId)
        .column_as(alert_incident_alerts::Column::AlertName.max(), "alert_name")
        .column_as(alert_incident_alerts::Column::AlertId.count(), "count")
        .group_by(alert_incident_alerts::Column::IncidentId)
        .group_by(alert_incident_alerts::Column::AlertId)
        .into_tuple()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    let mut by_incident: HashMap<String, Vec<IncidentAlertGroup>> = HashMap::new();
    for (incident_id, alert_id, alert_name, count) in rows {
        by_incident
            .entry(incident_id)
            .or_default()
            .push(IncidentAlertGroup {
                alert_name: alert_name.unwrap_or_else(|| alert_id.clone()),
                alert_id,
                count: count as i32,
            });
    }
    Ok(by_incident
        .into_iter()
        .map(|(id, groups)| (id, rank_alert_groups(groups)))
        .collect())
}

/// One node per alert linked to `incident_id` with its firing count and span, first fired first.
pub async fn alert_nodes(
    incident_id: &str,
    service_name: &str,
) -> Result<Vec<config::meta::alerts::incidents::AlertNode>, errors::Error> {
    let rows = alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .column_as(alert_incident_alerts::Column::AlertName.max(), "alert_name")
        .column_as(alert_incident_alerts::Column::AlertId.count(), "count")
        .column_as(
            alert_incident_alerts::Column::AlertFiredAt.min(),
            "first_fired_at",
        )
        .column_as(
            alert_incident_alerts::Column::AlertFiredAt.max(),
            "last_fired_at",
        )
        .group_by(alert_incident_alerts::Column::AlertId)
        .into_tuple::<(String, Option<String>, i64, Option<i64>, Option<i64>)>()
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut nodes: Vec<_> = rows
        .into_iter()
        .map(|(alert_id, alert_name, count, first, last)| {
            config::meta::alerts::incidents::AlertNode {
                alert_name: alert_name.unwrap_or_else(|| alert_id.clone()),
                alert_id,
                service_name: service_name.to_string(),
                alert_count: u32::try_from(count).unwrap_or(u32::MAX),
                first_fired_at: first.unwrap_or_default(),
                last_fired_at: last.unwrap_or_default(),
                display_name: None,
            }
        })
        .collect();
    nodes.sort_by(|a, b| (a.first_fired_at, &a.alert_id).cmp(&(b.first_fired_at, &b.alert_id)));
    Ok(nodes)
}

/// The links each of `incident_ids` holds, for those with any, in one read.
pub async fn linked_ids(
    incident_ids: &[String],
) -> Result<HashMap<String, IncidentLinks>, errors::Error> {
    if incident_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows: Vec<(String, Option<serde_json::Value>)> = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .column(alert_incidents::Column::TopologyContext)
        .filter(alert_incidents::Column::Id.is_in(incident_ids.iter().map(String::as_str)))
        .filter(alert_incidents::Column::TopologyContext.is_not_null())
        .into_tuple()
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(rows
        .into_iter()
        .map(|(id, stored)| {
            let links = IncidentLinks {
                incidents: related_ids(stored.as_ref()),
                cases: linked_case_ids(stored.as_ref()),
            };
            (id, links)
        })
        .filter(|(_, links)| *links != IncidentLinks::default())
        .collect())
}

/// The incident ids a stored topology links, read without parsing its nodes and edges.
pub fn related_ids(stored: Option<&serde_json::Value>) -> Vec<String> {
    ids_under(stored, RELATED_IDS_KEY)
}

/// The security cases a promotion split this one from or into, kept apart from escalation links.
pub fn linked_case_ids(stored: Option<&serde_json::Value>) -> Vec<String> {
    ids_under(stored, LINKED_CASE_IDS_KEY)
}

/// Built apart from the call so its shape is testable without a database.
fn linked_firings_query(
    org_id: &str,
    start_micros: i64,
    end_micros: i64,
) -> sea_orm::Select<alert_incident_alerts::Entity> {
    // The junction carries no org, so scoping has to come through the incident row.
    alert_incident_alerts::Entity::find()
        .join(
            JoinType::InnerJoin,
            alert_incident_alerts::Relation::Incident.def(),
        )
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incident_alerts::Column::AlertFiredAt.gte(start_micros))
        .filter(alert_incident_alerts::Column::AlertFiredAt.lt(end_micros))
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .column_as(alert_incident_alerts::Column::AlertId.count(), "count")
        .group_by(alert_incident_alerts::Column::AlertId)
}

/// Firings that joined an incident, per alert, over a half-open window.
pub async fn count_linked_firings_by_alert(
    org_id: &str,
    start_micros: i64,
    end_micros: i64,
) -> Result<std::collections::HashMap<String, u64>, errors::Error> {
    let counts = linked_firings_query(org_id, start_micros, end_micros)
        .into_tuple::<(String, i64)>()
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(counts
        .into_iter()
        .map(|(alert_id, count)| (alert_id, count as u64))
        .collect())
}

/// Count open incidents for an org
pub async fn count_open(org_id: &str) -> Result<u64, errors::Error> {
    let client = get_orm_client_ro().await;

    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .count(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Count incidents with optional status filter
pub async fn count(org_id: &str, status: Option<&str>) -> Result<u64, errors::Error> {
    count_filtered(org_id, status, CaseFilter::All).await
}

/// Counts incidents, keeping only the security cases [`CaseFilter`] allows.
pub async fn count_filtered(
    org_id: &str,
    status: Option<&str>,
    cases: CaseFilter,
) -> Result<u64, errors::Error> {
    let client = get_orm_client_ro().await;

    let mut query =
        alert_incidents::Entity::find().filter(alert_incidents::Column::OrgId.eq(org_id));

    if let Some(s) = status {
        query = query.filter(alert_incidents::Column::Status.eq(s));
    }
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }

    query
        .count(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// What a security case search keeps, before text and entity matching.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct CaseSearch {
    pub statuses: Vec<String>,
    pub severities: Vec<String>,
    /// Only cases one of these detections fired into; empty matches every case.
    pub alert_ids: Vec<String>,
    /// `Some(None)` keeps unassigned cases only.
    pub assignee: Option<Option<String>>,
    /// Only cases of these teams; `None` keeps every case.
    pub team: Option<TeamFilter>,
    /// Only cases with a running due time before this (µs), read through the SLA indexes.
    pub sla_due_before: Option<i64>,
}

/// The teams a case search keeps.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TeamFilter {
    /// Team ids; empty with `unteamed` false matches no case.
    pub ids: Vec<String>,
    /// Also keeps cases without a team.
    pub unteamed: bool,
}

/// An org's security cases matching `search`, most recent activity first, at most `cap` rows.
pub async fn search_security_cases(
    org_id: &str,
    search: &CaseSearch,
    cap: u64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    search_security_cases_with(get_orm_client_ro().await, org_id, search, cap).await
}

/// [`search_security_cases`] on a given connection.
pub async fn search_security_cases_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    search: &CaseSearch,
    cap: u64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    security_case_search_query(org_id, search)
        .limit(cap)
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Merges `sources` into `target` in one transaction, the target taking the most severe priority
/// of its own, `severity` and the sources'; returns the sources it closed.
pub async fn merge_cases(
    org_id: &str,
    target: &str,
    sources: &[String],
    severity: Option<&str>,
) -> Result<MergedCases, errors::Error> {
    merge_cases_with(get_orm_client_rw().await, org_id, target, sources, severity).await
}

/// [`merge_cases`] on a given connection.
pub async fn merge_cases_with<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    target: &str,
    sources: &[String],
    severity: Option<&str>,
) -> Result<MergedCases, errors::Error> {
    merge_cases_absorbing_with(conn, org_id, target, sources, severity, |_, _| {}).await
}

/// [`merge_cases`] that also hands `absorb` the target's group values and each locked source's,
/// so what the sources name is kept in the same transaction.
pub async fn merge_cases_absorbing(
    org_id: &str,
    target: &str,
    sources: &[String],
    severity: Option<&str>,
    absorb: impl FnMut(&mut serde_json::Value, &serde_json::Value),
) -> Result<MergedCases, errors::Error> {
    let conn = get_orm_client_rw().await;
    merge_cases_absorbing_with(conn, org_id, target, sources, severity, absorb).await
}

/// [`merge_cases_absorbing`] on a given connection.
pub async fn merge_cases_absorbing_with<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    target: &str,
    sources: &[String],
    severity: Option<&str>,
    mut absorb: impl FnMut(&mut serde_json::Value, &serde_json::Value),
) -> Result<MergedCases, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let missing = || Error::DbError(DbError::SeaORMError("Incident not found".to_string()));
    let targets = sla_targets(org_id).await;
    let txn = conn.begin().await.map_err(db_err)?;
    let found = |id: &str| {
        alert_incidents::Entity::find_by_id(id.to_string())
            .filter(alert_incidents::Column::OrgId.eq(org_id))
            .lock(LockType::Update)
    };
    let into = found(target)
        .one(&txn)
        .await
        .map_err(db_err)?
        .ok_or_else(missing)?;
    if into.status == "resolved" {
        return Err(Error::DbError(DbError::SeaORMError(
            "Reopen the target case before merging into it".to_string(),
        )));
    }
    let now = chrono::Utc::now().timestamp_micros();
    let (mut first, mut last) = (into.first_alert_at, into.last_alert_at);
    let mut historical = into.historical;
    let mut count = into.alert_count;
    let mut group_values = into.group_values.clone();
    let rank = |s: &str| {
        s.parse::<config::meta::alerts::incidents::IncidentSeverity>()
            .map_or(u8::MAX, |s| s as u8)
    };
    let mut raised = into.severity.clone();
    if let Some(severity) = severity.filter(|s| rank(s) < rank(&raised)) {
        raised = severity.to_string();
    }
    let mut closed = Vec::new();
    for source in sources {
        let from = found(source)
            .one(&txn)
            .await
            .map_err(db_err)?
            .ok_or_else(missing)?;
        absorb(&mut group_values, &from.group_values);
        // A merge never lowers the priority of the firings it moves.
        if rank(&from.severity) < rank(&raised) {
            raised.clone_from(&from.severity);
        }
        let firings = alert_incident_alerts::Entity::find()
            .filter(alert_incident_alerts::Column::IncidentId.eq(source.as_str()))
            .all(&txn)
            .await
            .map_err(db_err)?;
        let mut moved = 0;
        for firing in firings {
            let exists = alert_incident_alerts::Entity::find_by_id((
                target.to_string(),
                firing.alert_id.clone(),
                firing.alert_fired_at,
            ))
            .one(&txn)
            .await
            .map_err(db_err)?
            .is_some();
            if !exists {
                alert_incident_alerts::ActiveModel {
                    incident_id: Set(target.to_string()),
                    ..firing.clone().into()
                }
                .insert(&txn)
                .await
                .map_err(db_err)?;
                moved += 1;
            }
        }
        // One firing split over several entity cases shares one link, yet each case counted it.
        count += moved.max(from.alert_count);
        alert_incident_alerts::Entity::delete_many()
            .filter(alert_incident_alerts::Column::IncidentId.eq(source.as_str()))
            .exec(&txn)
            .await
            .map_err(db_err)?;
        first = first.min(from.first_alert_at);
        last = last.max(from.last_alert_at);
        historical = historical && from.historical;
        let was_open = from.status != "resolved";
        let mut emptied: alert_incidents::ActiveModel = from.into();
        emptied.alert_count = Set(0);
        emptied.updated_at = Set(now);
        if was_open {
            emptied.status = Set("resolved".to_string());
            emptied.resolved_at = Set(Some(now));
            emptied.muted_by_downtime_id = Set(None);
            set_due(&mut emptied, (None, None));
            closed.push(source.clone());
        }
        emptied.update(&txn).await.map_err(db_err)?;
    }
    let due = (raised != into.severity).then(|| sla_of(&targets, &into, &raised));
    let mut active: alert_incidents::ActiveModel = into.into();
    active.alert_count = Set(count);
    active.first_alert_at = Set(first);
    active.last_alert_at = Set(last);
    active.historical = Set(historical);
    active.group_values = Set(group_values);
    active.severity = Set(raised);
    if let Some(due) = due {
        set_due(&mut active, due);
    }
    active.updated_at = Set(now);
    active.update(&txn).await.map_err(db_err)?;
    txn.commit().await.map_err(db_err)?;
    Ok(MergedCases {
        closed,
        resolved_at: now,
    })
}

/// Moves `firings` (alert id, fired at) of `source` into `target` in one transaction: their links,
/// their counts and the most severe of their priorities; `unlist` edits the source's group values.
pub async fn move_entity_firings(
    org_id: &str,
    target: &str,
    source: &str,
    firings: &[(String, i64)],
    reason: &str,
    unlist: impl FnOnce(&mut serde_json::Value) -> bool,
) -> Result<usize, errors::Error> {
    let conn = get_orm_client_rw().await;
    move_entity_firings_with(conn, org_id, target, source, firings, reason, unlist).await
}

/// [`move_entity_firings`] on a given connection; returns how many firings moved.
pub async fn move_entity_firings_with<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    target: &str,
    source: &str,
    firings: &[(String, i64)],
    reason: &str,
    unlist: impl FnOnce(&mut serde_json::Value) -> bool,
) -> Result<usize, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let missing = || Error::DbError(DbError::SeaORMError("Incident not found".to_string()));
    let txn = conn.begin().await.map_err(db_err)?;
    let found = |id: &str| {
        alert_incidents::Entity::find_by_id(id.to_string())
            .filter(alert_incidents::Column::OrgId.eq(org_id))
            .lock(LockType::Update)
    };
    let into = found(target)
        .one(&txn)
        .await
        .map_err(db_err)?
        .ok_or_else(missing)?;
    let from = found(source)
        .one(&txn)
        .await
        .map_err(db_err)?
        .ok_or_else(missing)?;
    let rank = |s: &str| {
        s.parse::<config::meta::alerts::incidents::IncidentSeverity>()
            .map_or(u8::MAX, |s| s as u8)
    };
    let mut raised = into.severity.clone();
    let mut moved = 0;
    for (alert_id, fired_at) in firings {
        let key = (source.to_string(), alert_id.clone(), *fired_at);
        let Some(link) = alert_incident_alerts::Entity::find_by_id(key)
            .one(&txn)
            .await
            .map_err(db_err)?
        else {
            continue;
        };
        let held = alert_incident_alerts::Entity::find_by_id((
            target.to_string(),
            alert_id.clone(),
            *fired_at,
        ))
        .one(&txn)
        .await
        .map_err(db_err)?
        .is_some();
        if !held {
            let first = FirstAlert {
                alert_id: &link.alert_id,
                alert_name: &link.alert_name,
                alert_kind: &link.alert_kind,
                correlation_reason: reason,
                labels: link.labels.as_deref(),
                row_labels: link.row_labels.as_deref(),
                severity: link.severity.as_deref(),
            };
            link_firing(&txn, target, &first, link.alert_fired_at, None).await?;
        }
        if let Some(severity) = link.severity.as_deref().filter(|s| rank(s) < rank(&raised)) {
            raised = severity.to_string();
        }
        alert_incident_alerts::Entity::delete_by_id((
            source.to_string(),
            alert_id.clone(),
            *fired_at,
        ))
        .exec(&txn)
        .await
        .map_err(db_err)?;
        moved += 1;
    }
    let now = chrono::Utc::now().timestamp_micros();
    let mut group_values = from.group_values.clone();
    let unlisted = unlist(&mut group_values);
    let count = from.alert_count;
    let mut emptied: alert_incidents::ActiveModel = from.into();
    emptied.alert_count = Set((count - moved as i32).max(0));
    if unlisted {
        emptied.group_values = Set(group_values);
    }
    emptied.updated_at = Set(now);
    emptied.update(&txn).await.map_err(db_err)?;
    if raised != into.severity {
        let (ack, resolve) = if into.security_case {
            sla_of(&sla_targets(org_id).await, &into, &raised)
        } else {
            (into.sla_ack_due_at, into.sla_resolve_due_at)
        };
        alert_incidents::Entity::update_many()
            .col_expr(alert_incidents::Column::Severity, Expr::value(raised))
            .col_expr(alert_incidents::Column::SlaAckDueAt, Expr::value(ack))
            .col_expr(
                alert_incidents::Column::SlaResolveDueAt,
                Expr::value(resolve),
            )
            .filter(alert_incidents::Column::OrgId.eq(org_id))
            .filter(alert_incidents::Column::Id.eq(target))
            .exec(&txn)
            .await
            .map_err(db_err)?;
    }
    txn.commit().await.map_err(db_err)?;
    Ok(moved)
}

/// Get topology context from incident with proper deserialization
///
/// This is the SINGLE SOURCE OF TRUTH for topology deserialization.
/// Returns None if incident doesn't exist, has no topology, or deserialization fails.
pub async fn get_topology(
    org_id: &str,
    id: &str,
) -> Result<Option<config::meta::alerts::incidents::IncidentTopology>, errors::Error> {
    let incident = get(org_id, id).await?;

    match incident {
        Some(inc) => match inc.topology_context {
            Some(json_value) => {
                match serde_json::from_value::<config::meta::alerts::incidents::IncidentTopology>(
                    json_value.clone(),
                ) {
                    Ok(topology) => Ok(Some(topology)),
                    Err(e) => {
                        log::error!(
                            "[DB::alert_incidents] Failed to deserialize topology_context for incident {}: {}. Raw JSON: {:?}",
                            id,
                            e,
                            json_value
                        );
                        Ok(None)
                    }
                }
            }
            None => Ok(None),
        },
        None => Ok(None),
    }
}

/// Update topology context for an incident
///
/// Accepts typed IncidentTopology and handles serialization internally.
/// This is the SINGLE SOURCE OF TRUTH for topology serialization.
pub async fn update_topology(
    org_id: &str,
    id: &str,
    topology: &config::meta::alerts::incidents::IncidentTopology,
) -> Result<(), errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = get_orm_client_rw().await.begin().await.map_err(db_err)?;
    let now = chrono::Utc::now().timestamp_micros();

    // Under the row lock Remove takes, so a late enrichment cannot bring a removed node back.
    let mut incident = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await
        .map_err(db_err)?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;
    let drawn: HashSet<&str> = topology.nodes.iter().map(|n| n.alert_id.as_str()).collect();
    let members: HashSet<String> = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .filter(alert_incident_alerts::Column::IncidentId.eq(id))
        .filter(alert_incident_alerts::Column::AlertId.is_in(drawn))
        .distinct()
        .into_tuple::<String>()
        .all(&txn)
        .await
        .map_err(db_err)?
        .into_iter()
        .collect();
    let mut topology = topology.clone();
    for gone in topology
        .nodes
        .iter()
        .filter(|n| !members.contains(&n.alert_id))
        .map(|n| n.alert_id.clone())
        .collect::<HashSet<_>>()
    {
        topology = drop_alert_node(topology, &gone);
    }

    // Serialize topology to JSON - ONLY place this happens
    let mut topology_json = topology_for_storage(&topology).map_err(|e| {
        Error::DbError(DbError::SeaORMError(format!(
            "Failed to serialize topology: {}",
            e
        )))
    })?;
    // An enrichment that read the topology before an escalation linked it keeps the link.
    for id in related_ids(incident.topology_context.as_ref()) {
        topology_json = with_link(Some(topology_json), RELATED_IDS_KEY, &id);
    }
    // The pre-run reports are not part of the struct but are still read as v1 reports.
    if let (serde_json::Value::Object(new), Some(serde_json::Value::Object(mut old))) =
        (&mut topology_json, incident.topology_context.take())
    {
        for key in [V1_REPORT_KEY, V1_PREVIOUS_REPORTS_KEY, LINKED_CASE_IDS_KEY] {
            if let Some(value) = old.remove(key) {
                new.insert(key.to_string(), value);
            }
        }
    }

    let mut active: alert_incidents::ActiveModel = incident.into();
    active.topology_context = Set(Some(topology_json));
    active.updated_at = Set(now);

    active.update(&txn).await.map_err(db_err)?;
    txn.commit().await.map_err(db_err)?;
    Ok(())
}

/// Update incident metadata (alert_count, last_alert_at, optionally group_values)
///
/// Used when adding alerts to existing incidents to:
/// - Increment alert counter
/// - Update last alert timestamp
/// - Optionally merge new group_values (for dimension accumulation on superset upgrade)
pub async fn update_incident_metadata(
    org_id: &str,
    id: &str,
    alert_count: i32,
    last_alert_at: i64,
    group_values: Option<serde_json::Value>,
    key_type: Option<&str>,
) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();

    let incident = get(org_id, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;

    let mut active: alert_incidents::ActiveModel = incident.into();

    active.alert_count = Set(alert_count);
    active.last_alert_at = Set(last_alert_at);
    active.updated_at = Set(now);

    if let Some(gv) = group_values {
        active.group_values = Set(gv);
    }

    if let Some(kt) = key_type {
        active.key_type = Set(kt.to_string());
    }

    active
        .update(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    Ok(())
}

pub async fn find_correlation_candidates(
    org_id: &str,
    cases: CaseFilter,
) -> Result<Vec<CorrelationCandidate>, errors::Error> {
    find_correlation_candidates_with(get_orm_client_ro().await, org_id, cases).await
}

pub async fn find_correlation_candidates_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    cases: CaseFilter,
) -> Result<Vec<CorrelationCandidate>, errors::Error> {
    correlation_candidates_query(org_id, cases)
        .into_model::<CorrelationCandidate>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Ids of the open incidents in `org_id` that hold a firing of `alert_id`.
pub async fn open_incident_ids_holding_alert_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_id: &str,
) -> Result<HashSet<String>, errors::Error> {
    let holding = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .into_query();
    let ids: Vec<String> = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .filter(alert_incidents::Column::Id.in_subquery(holding))
        .into_tuple()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(ids.into_iter().collect())
}

/// Upgrade incident group_values and key_type during hierarchical upgrade
///
/// This function is called when an incident is upgraded from a weaker key_type
/// (e.g., AlertId or Secondary) to a stronger one (e.g., Primary).
///
/// Atomically updates:
/// - group_values: Merged/refined dimension values
/// - key_type: The new stronger key type
/// - alert_count: Current count (after alert was added)
/// - last_alert_at: Latest alert timestamp
pub async fn upgrade_incident_group_values(
    org_id: &str,
    id: &str,
    new_group_values: serde_json::Value,
    new_key_type: &str,
    alert_count: i32,
    last_alert_at: i64,
) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();

    let incident = get(org_id, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;

    let mut active: alert_incidents::ActiveModel = incident.into();

    active.group_values = Set(new_group_values);
    active.key_type = Set(new_key_type.to_string());
    active.alert_count = Set(alert_count);
    active.last_alert_at = Set(last_alert_at);
    active.updated_at = Set(now);

    active
        .update(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    log::info!(
        "[DB::alert_incidents] Upgraded incident {} key_type to {}",
        id,
        new_key_type
    );

    Ok(())
}

/// Resolves the incidents in `scope` with no alert within the threshold, returning them.
pub async fn auto_resolve_stale(
    stale_threshold_micros: i64,
    scope: StaleScope<'_>,
) -> Result<(u64, Vec<AutoResolved>), StaleSweepError> {
    let now = chrono::Utc::now().timestamp_micros();
    auto_resolve_stale_with(
        get_orm_client_rw().await,
        now.saturating_sub(stale_threshold_micros),
        now,
        scope,
    )
    .await
}

/// [auto_resolve_stale] on a given connection, for incidents with no alert since `cutoff`.
pub async fn auto_resolve_stale_with<C: ConnectionTrait + TransactionTrait>(
    client: &C,
    cutoff: i64,
    now: i64,
    scope: StaleScope<'_>,
) -> Result<(u64, Vec<AutoResolved>), StaleSweepError> {
    let mut resolved = Vec::new();
    match sweep_stale(client, cutoff, now, scope, &mut resolved).await {
        Ok(()) => Ok((resolved.len() as u64, resolved)),
        Err(error) => Err(StaleSweepError { resolved, error }),
    }
}

/// The group values of the security cases `org_id` opened since `since`, resolved or not.
pub async fn case_keys_opened_since(
    org_id: &str,
    since: i64,
) -> Result<Vec<serde_json::Value>, errors::Error> {
    alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::GroupValues)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::SecurityCase.eq(true))
        .filter(alert_incidents::Column::CreatedAt.gte(since))
        .into_tuple()
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The security cases of `org_id` resolved since `since` that hold a firing of `alert_id`, however
/// many newer firings it has.
pub async fn resolved_cases_with_alert(
    org_id: &str,
    alert_id: &str,
    since: i64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    resolved_cases_with_alert_with(get_orm_client_ro().await, org_id, alert_id, since).await
}

pub async fn resolved_cases_with_alert_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: &str,
    since: i64,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    let holding = Query::select()
        .column(alert_incident_alerts::Column::IncidentId)
        .from(alert_incident_alerts::Entity)
        .and_where(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .to_owned();
    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::SecurityCase.eq(true))
        .filter(alert_incidents::Column::Status.eq("resolved"))
        .filter(alert_incidents::Column::ResolvedAt.gte(since))
        .filter(alert_incidents::Column::Id.in_subquery(holding))
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// The security cases of `org_id` resolved since `since`, as correlation candidates.
pub async fn resolved_case_candidates(
    org_id: &str,
    since: i64,
) -> Result<Vec<CorrelationCandidate>, errors::Error> {
    resolved_case_candidates_with(get_orm_client_ro().await, org_id, since).await
}

/// [`resolved_case_candidates`] on a given connection.
pub async fn resolved_case_candidates_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    since: i64,
) -> Result<Vec<CorrelationCandidate>, errors::Error> {
    alert_incidents::Entity::find()
        .select_only()
        .columns([
            alert_incidents::Column::Id,
            alert_incidents::Column::GroupValues,
            alert_incidents::Column::FirstAlertAt,
        ])
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::SecurityCase.eq(true))
        .filter(alert_incidents::Column::Status.eq("resolved"))
        .filter(alert_incidents::Column::ResolvedAt.gte(since))
        .into_model::<CorrelationCandidate>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Reopens a resolved incident; `None` when it is no longer resolved, so one caller reopens it.
pub async fn reopen_resolved(
    org_id: &str,
    id: &str,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    use alert_incidents::Column as C;

    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();
    let targets = sla_targets(org_id).await;
    let not_case = sea_orm::Condition::any().add(C::SecurityCase.eq(false));
    let acted = not_case.clone().add(C::TriagedAt.is_not_null());
    let reopened = alert_incidents::Entity::update_many()
        .col_expr(
            C::SlaStartedAt,
            CaseStatement::new()
                .case(not_case.clone(), Expr::col(C::SlaStartedAt))
                .finally(Expr::value(now))
                .into(),
        )
        .col_expr(
            C::SlaAckDueAt,
            due_expr(&targets, Expr::value(now), |t| t.ack_minutes, acted),
        )
        .col_expr(
            C::SlaResolveDueAt,
            due_expr(&targets, Expr::value(now), |t| t.resolve_minutes, not_case),
        )
        .col_expr(alert_incidents::Column::Status, Expr::value("open"))
        .col_expr(
            alert_incidents::Column::ResolvedAt,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            alert_incidents::Column::AcknowledgedBy,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            alert_incidents::Column::AcknowledgedAt,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            alert_incidents::Column::Verdict,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            alert_incidents::Column::ResolvedBy,
            Expr::value(Option::<String>::None),
        )
        .col_expr(alert_incidents::Column::UpdatedAt, Expr::value(now))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::Status.eq("resolved"))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    if reopened.rows_affected == 0 {
        return Ok(None);
    }
    get_rw(org_id, id).await
}

/// Records the verdict of the close that set `resolved_at` on the case row and on its timeline in
/// one transaction; `false` when that close was since reopened or replaced, and nothing is written.
pub async fn record_verdict(
    org_id: &str,
    id: &str,
    resolved_at: i64,
    user_id: &str,
    verdict: config::meta::alerts::incidents::CaseVerdict,
    reason: &str,
) -> Result<bool, errors::Error> {
    record_verdict_with(
        get_orm_client_rw().await,
        org_id,
        id,
        resolved_at,
        user_id,
        verdict,
        reason,
    )
    .await
}

/// [`record_verdict`] on a given connection.
pub async fn record_verdict_with<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    resolved_at: i64,
    user_id: &str,
    verdict: config::meta::alerts::incidents::CaseVerdict,
    reason: &str,
) -> Result<bool, errors::Error> {
    use config::meta::alerts::incidents::IncidentEvent;

    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = conn.begin().await.map_err(db_err)?;
    // The resolution time is the close's version: a reopen clears it and a later close moves it.
    let written = alert_incidents::Entity::update_many()
        .col_expr(
            alert_incidents::Column::Verdict,
            Expr::value(verdict.as_str()),
        )
        .col_expr(alert_incidents::Column::ResolvedBy, Expr::value(user_id))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::Status.eq("resolved"))
        .filter(alert_incidents::Column::ResolvedAt.eq(resolved_at))
        .exec(&txn)
        .await
        .map_err(db_err)?;
    if written.rows_affected == 0 {
        txn.rollback().await.map_err(db_err)?;
        return Ok(false);
    }
    // The close acted at its resolution time, however late its verdict lands.
    if config::meta::alerts::incidents::is_person(user_id) {
        mark_triaged_in(&txn, org_id, id, resolved_at)
            .await
            .map_err(db_err)?;
    }
    super::incident_events::append_in(
        &txn,
        org_id,
        id,
        IncidentEvent::verdict(user_id, verdict, reason),
    )
    .await
    .map_err(db_err)?;
    txn.commit().await.map_err(db_err)?;
    Ok(true)
}

/// Appends a timeline event; a person's triage action also sets the case's first-touch time in
/// the same transaction, so a lost event never counts as the first response.
pub async fn append_event(
    org_id: &str,
    id: &str,
    event: config::meta::alerts::incidents::IncidentEvent,
) -> Result<(), sea_orm::DbErr> {
    append_event_with(get_orm_client_rw().await, org_id, id, event).await
}

/// [`append_event`] on a given connection.
pub async fn append_event_with<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    event: config::meta::alerts::incidents::IncidentEvent,
) -> Result<(), sea_orm::DbErr> {
    let txn = conn.begin().await?;
    if event.event_type.person_triage() {
        mark_triaged_in(&txn, org_id, id, event.timestamp).await?;
    }
    super::incident_events::append_in(&txn, org_id, id, event).await?;
    txn.commit().await
}

/// Keeps the earliest time a person acted on a security case, whatever order the actions land in.
pub async fn mark_triaged_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    at: i64,
) -> Result<(), sea_orm::DbErr> {
    use sea_orm::Condition;

    alert_incidents::Entity::update_many()
        .col_expr(alert_incidents::Column::TriagedAt, Expr::value(at))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::SecurityCase.eq(true))
        .filter(
            Condition::any()
                .add(alert_incidents::Column::TriagedAt.is_null())
                .add(alert_incidents::Column::TriagedAt.gt(at)),
        )
        .exec(conn)
        .await?;
    // Any person's action meets the acknowledgement, however late it lands.
    alert_incidents::Entity::update_many()
        .col_expr(
            alert_incidents::Column::SlaAckDueAt,
            Expr::value(Option::<i64>::None),
        )
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::SecurityCase.eq(true))
        .filter(alert_incidents::Column::SlaAckDueAt.is_not_null())
        .exec(conn)
        .await
        .map(|_| ())
}

/// The org's case response targets as its stored settings name them; the defaults when unreadable.
pub async fn sla_targets(org_id: &str) -> SlaTargets {
    #[cfg(test)]
    {
        let _ = org_id;
        tests::SLA_TARGETS
            .with(std::cell::Cell::get)
            .unwrap_or_default()
    }
    #[cfg(not(test))]
    {
        stored_sla_targets(org_id).await.unwrap_or_else(|e| {
            log::warn!("[SECURITY] SLA targets of {org_id} unreadable, using the defaults: {e}");
            SlaTargets::default()
        })
    }
}

/// The due times (ack, resolve) still running on `case`: none once closed, no ack once met.
pub fn running_clocks(case: &alert_incidents::Model) -> (Option<i64>, Option<i64>) {
    if case.status == "resolved" {
        return (None, None);
    }
    let ack = case.sla_ack_due_at.filter(|_| case.triaged_at.is_none());
    (ack, case.sla_resolve_due_at)
}

/// The handoff time of the current analyst: an unassign or a first assignment has none.
pub fn handoff_stamp(
    from: Option<&str>,
    to: Option<&str>,
    stamp: Option<i64>,
    now: i64,
) -> Option<i64> {
    match (from, to) {
        (Some(from), Some(to)) if from.eq_ignore_ascii_case(to) => stamp,
        (Some(_), Some(_)) => Some(now),
        _ => None,
    }
}

/// Sets or clears the Security team whose queue holds the case.
pub async fn update_team(
    org_id: &str,
    id: &str,
    team: Option<&str>,
) -> Result<alert_incidents::Model, errors::Error> {
    let incident = get_rw(org_id, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;
    let mut active: alert_incidents::ActiveModel = incident.into();
    active.team = Set(team.map(str::to_string));
    active.updated_at = Set(chrono::Utc::now().timestamp_micros());
    active
        .update(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Puts `back` as the team only while the row still holds `wrote`; false when another write won.
pub async fn restore_team(
    org_id: &str,
    id: &str,
    wrote: Option<&str>,
    back: Option<&str>,
) -> Result<bool, errors::Error> {
    restore_team_with(get_orm_client_rw().await, org_id, id, wrote, back).await
}

/// [`restore_team`] on a given connection.
pub async fn restore_team_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    wrote: Option<&str>,
    back: Option<&str>,
) -> Result<bool, errors::Error> {
    let held = match wrote {
        Some(team) => alert_incidents::Column::Team.eq(team),
        None => alert_incidents::Column::Team.is_null(),
    };
    let res = alert_incidents::Entity::update_many()
        .col_expr(
            alert_incidents::Column::Team,
            Expr::value(back.map(str::to_string)),
        )
        .col_expr(
            alert_incidents::Column::UpdatedAt,
            Expr::value(chrono::Utc::now().timestamp_micros()),
        )
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(held)
        .exec(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(res.rows_affected > 0)
}

/// The org's open security cases and those closed since `since`, with the detections of those
/// closed with one of `verdicts` when given, read in one snapshot for SOC metrics.
pub async fn case_metrics(
    org_id: &str,
    since: i64,
    verdicts: Option<&[&str]>,
) -> Result<CaseMetricsSnapshot, errors::Error> {
    case_metrics_with(get_orm_client_ro().await, org_id, since, verdicts).await
}

/// [`case_metrics`] on a given connection.
pub async fn case_metrics_with<C: TransactionTrait + ConnectionTrait>(
    conn: &C,
    org_id: &str,
    since: i64,
    verdicts: Option<&[&str]>,
) -> Result<CaseMetricsSnapshot, errors::Error> {
    use sea_orm::{AccessMode, DbBackend, IsolationLevel};

    // SQLite transactions are serializable and take no isolation or access mode.
    let snapshot = conn.get_database_backend() != DbBackend::Sqlite;
    let txn = conn
        .begin_with_config(
            snapshot.then_some(IsolationLevel::RepeatableRead),
            snapshot.then_some(AccessMode::ReadOnly),
        )
        .await?;
    let rows = case_metrics_rows_with(&txn, org_id, since).await?;
    let detections = match verdicts {
        Some(verdicts) => Some(closed_case_detections_with(&txn, org_id, since, verdicts).await?),
        None => None,
    };
    txn.commit().await?;
    Ok(CaseMetricsSnapshot { rows, detections })
}

/// The open security cases and those closed since `since`, in one statement so a case changing
/// status between two reads is neither lost nor counted twice.
pub async fn case_metrics_rows_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    since: i64,
) -> Result<Vec<CaseMetricsRow>, errors::Error> {
    use alert_incidents::Column as C;
    use sea_orm::Condition;

    Ok(alert_incidents::Entity::find()
        .select_only()
        .columns([
            C::Id,
            C::Status,
            C::Severity,
            C::CreatedAt,
            C::ResolvedAt,
            C::TriagedAt,
            C::Verdict,
            C::ResolvedBy,
            C::Historical,
            C::SlaAckDueAt,
            C::SlaResolveDueAt,
        ])
        .filter(C::OrgId.eq(org_id))
        .filter(C::SecurityCase.eq(true))
        .filter(
            Condition::any()
                .add(C::Status.is_in(["open", "acknowledged"]))
                .add(C::Status.eq("resolved").and(C::ResolvedAt.gte(since))),
        )
        .into_model::<CaseMetricsRow>()
        .all(conn)
        .await?)
}

/// The org's security cases closed since `since` with one of `verdicts`, and the detections
/// whose firings they hold.
pub async fn closed_case_detections_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    since: i64,
    verdicts: &[&str],
) -> Result<(Vec<ClosedCaseVerdict>, Vec<CaseDetectionLink>), errors::Error> {
    use alert_incidents::Column as C;

    let closed = || {
        alert_incidents::Entity::find()
            .select_only()
            .filter(C::OrgId.eq(org_id))
            .filter(C::SecurityCase.eq(true))
            .filter(C::ResolvedAt.gte(since))
            .filter(C::Status.eq("resolved"))
            .filter(C::Verdict.is_in(verdicts.iter().copied()))
    };
    let cases = closed()
        .columns([C::Id, C::Verdict, C::GroupValues])
        .into_model::<ClosedCaseVerdict>()
        .all(conn)
        .await?;
    if cases.is_empty() {
        return Ok((cases, Vec::new()));
    }
    let links = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .column(alert_incident_alerts::Column::AlertId)
        .distinct()
        .filter(
            alert_incident_alerts::Column::IncidentId
                .in_subquery(closed().column(C::Id).into_query()),
        )
        .into_model::<CaseDetectionLink>()
        .all(conn)
        .await?;
    Ok((cases, links))
}

/// Deletes all alert incidents belonging to the given org.
pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    alert_incidents::Entity::delete_many()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .exec(client)
        .await?;
    super::security_entity_evaluations::delete_by_org(org_id).await?;
    super::alert_incident_links::delete_by_org(org_id).await?;
    super::incident_membership::delete_by_org(org_id).await
}

/// The most urgent level the firings stored when they fired; none when none stored one.
pub fn stored_severity(
    firings: &[alert_incident_alerts::Model],
) -> Option<config::meta::alerts::incidents::IncidentSeverity> {
    use config::meta::alerts::incidents::IncidentSeverity;
    let urgency = |s: &IncidentSeverity| 4 - *s as u8;
    firings
        .iter()
        .filter_map(|l| l.severity.as_deref()?.parse::<IncidentSeverity>().ok())
        .max_by_key(urgency)
}

/// Moves every firing of the alert and its graph node to its own incident in one transaction, as
/// `moved_to` when another region named it and muted by `muted_by` while it still fires.
pub async fn remove_member(
    org_id: &str,
    incident_id: &str,
    split: &config::meta::alerts::incidents::SplitNote,
    pair: Option<PairFor<'_>>,
    moved_to: Option<&str>,
    muted_by: Option<&str>,
) -> Result<Result<MemberRemoval, RemovalRefused>, errors::Error> {
    let alert_id = split.alert_id.as_str();
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let txn = get_orm_client_rw().await.begin().await.map_err(db_err)?;
    let Some(incident) = alert_incidents::Entity::find_by_id(incident_id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await
        .map_err(db_err)?
    else {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Err(RemovalRefused::NotAMember));
    };
    // A replicated move follows its origin, which refused a resolved incident under its own lock.
    if moved_to.is_none() && incident.status == "resolved" {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Err(RemovalRefused::Resolved));
    }
    // The alert's rows are locked so a recovery resolving them waits for the move.
    let removed = alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .lock(LockType::Update)
        .all(&txn)
        .await
        .map_err(db_err)?;
    let kept: Vec<(String, i64)> = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .column(alert_incident_alerts::Column::AlertFiredAt)
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .filter(alert_incident_alerts::Column::AlertId.ne(alert_id))
        .into_tuple()
        .all(&txn)
        .await
        .map_err(db_err)?;
    if removed.is_empty() || kept.is_empty() {
        txn.rollback().await.map_err(db_err)?;
        let refused = if removed.is_empty() {
            RemovalRefused::NotAMember
        } else {
            RemovalRefused::LastAlert
        };
        return Ok(Err(refused));
    }
    let moved_to = move_firings(&txn, &incident, &removed, (moved_to, muted_by), split).await?;
    // The original incident keeps nothing of the moved alert, its firing entries included.
    super::incident_events::forget_alert_in(&txn, org_id, incident_id, alert_id)
        .await
        .map_err(db_err)?;
    let mut latest = removed
        .iter()
        .max_by_key(|l| l.alert_fired_at)
        .cloned()
        .ok_or_else(|| Error::Message("no firings to move".to_string()))?;
    latest.incident_id = moved_to.clone();
    let opener = kept.iter().min_by(|a, b| (a.1, &a.0).cmp(&(b.1, &b.0)));
    let pair = pair
        .zip(opener)
        .map(|(pair_for, opener)| pair_for(&opener.0));
    if let Some(pair) = &pair {
        super::incident_membership::put_pair_with(&txn, pair.clone()).await?;
    }
    let now = chrono::Utc::now().timestamp_micros();
    let mut active: alert_incidents::ActiveModel = incident.clone().into();
    active.alert_count = Set(kept.len() as i32);
    active.first_alert_at = Set(kept.iter().map(|l| l.1).min().unwrap_or(0));
    active.last_alert_at = Set(kept.iter().map(|l| l.1).max().unwrap_or(0));
    active.updated_at = Set(now);
    if let Some(topology) = without_alert_node(incident.topology_context.as_ref(), alert_id) {
        active.topology_context = Set(Some(topology));
    }
    active.update(&txn).await.map_err(db_err)?;
    txn.commit().await.map_err(db_err)?;
    Ok(Ok(MemberRemoval {
        latest,
        moved_to,
        pair,
    }))
}

/// At most `limit` `alert_kind` firings to heal, from at most `limit` of `scope`'s incidents:
/// unresolved ones, and resolved ones of open, unowned incidents no unresolved firing keeps open.
pub async fn firings_to_heal(
    alert_kind: &str,
    scope: HealScope,
    after: Option<HealCursor>,
    limit: u64,
) -> Result<(Vec<HealFiring>, Option<HealCursor>), errors::Error> {
    use alert_incident_alerts::Column as L;
    use alert_incidents::Column as I;
    use sea_orm::{Condition, sea_query::Alias};

    let page = heal_page(scope, after.as_ref(), limit).await?;
    if page.is_empty() {
        return Ok((Vec::new(), None));
    }
    let handled = after.and_then(|(_, id, firing)| firing.map(|(alert, at)| (id, alert, at)));
    let unhandled = Condition::all().add_option(handled.map(|(id, alert, at)| {
        let tied = Condition::all()
            .add(L::AlertId.eq(alert.as_str()))
            .add(L::AlertFiredAt.gt(at));
        Condition::any()
            .add(L::IncidentId.ne(id))
            .add(L::AlertId.gt(alert))
            .add(tied)
    }));

    let ids = || page.iter().map(|(_, id)| id.as_str());
    let pending = Alias::new("pending");
    let still_open = Query::select()
        .expr(Expr::val(1))
        .from_as(alert_incident_alerts::Entity, pending.clone())
        .and_where(
            Expr::col((pending.clone(), L::IncidentId)).equals((alert_incidents::Entity, I::Id)),
        )
        .and_where(Expr::col((pending, L::ResolvedAt)).is_null())
        .to_owned();
    let left_open = Condition::all()
        .add(L::ResolvedAt.is_not_null())
        .add(I::Status.eq("open"))
        .add(I::AcknowledgedBy.is_null())
        .add(I::AssignedTo.is_null())
        .add(I::SecurityCase.eq(false))
        .add(Expr::exists(still_open).not());
    let firings: Vec<HealFiring> = alert_incident_alerts::Entity::find()
        .select_only()
        .column(I::OrgId)
        .column(L::IncidentId)
        .column(L::AlertId)
        .column(L::AlertFiredAt)
        .column(L::ResolvedAt)
        .join(
            JoinType::InnerJoin,
            alert_incident_alerts::Relation::Incident.def(),
        )
        // On both sides: PostgreSQL carries no IN list across a join, and would scan the other
        // table.
        .filter(L::IncidentId.is_in(ids()))
        .filter(I::Id.is_in(ids()))
        .filter(L::AlertKind.eq(alert_kind))
        .filter(Condition::any().add(L::ResolvedAt.is_null()).add(left_open))
        .filter(unhandled)
        .order_by_asc(I::LastAlertAt)
        .order_by_asc(L::IncidentId)
        .order_by_asc(L::AlertId)
        .order_by_asc(L::AlertFiredAt)
        .limit(limit)
        .into_model()
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let full = |len: usize| len as u64 == limit;
    let next = match firings.last().filter(|_| full(firings.len())) {
        Some(f) => page
            .into_iter()
            .find(|(_, id)| *id == f.incident_id)
            .map(|(at, id)| (at, id, Some((f.alert_id.clone(), f.alert_fired_at)))),
        None if full(page.len()) => page.into_iter().last().map(|(at, id)| (at, id, None)),
        None => None,
    };
    Ok((firings, next))
}

/// The last alert and id of one page of `scope`'s incidents, read off the `last_alert_at` indexes.
async fn heal_page(
    scope: HealScope,
    after: Option<&HealCursor>,
    limit: u64,
) -> Result<Vec<(i64, String)>, errors::Error> {
    use alert_incidents::Column as I;
    use sea_orm::Condition;

    // Inlined, not bound: PostgreSQL's generic plan cannot match a bind to the partial index.
    let resolved = SimpleExpr::Constant("resolved".into());
    let status = Expr::col((alert_incidents::Entity, I::Status));
    let mut page = alert_incidents::Entity::find()
        .select_only()
        .column(I::LastAlertAt)
        .column(I::Id)
        .filter(match scope {
            HealScope::Open => Condition::all().add(status.ne(resolved)),
            HealScope::ResolvedSince(since) => Condition::all()
                .add(status.eq(resolved))
                .add(I::LastAlertAt.gte(since)),
        });
    if let Some((at, id, firing)) = after {
        let id = id.as_str();
        let rest = if firing.is_some() {
            I::Id.gte(id)
        } else {
            I::Id.gt(id)
        };
        let tied = Condition::all().add(I::LastAlertAt.eq(*at)).add(rest);
        page = page
            .filter(I::LastAlertAt.gte(*at))
            .filter(Condition::any().add(I::LastAlertAt.gt(*at)).add(tied));
    }
    page.order_by_asc(I::LastAlertAt)
        .order_by_asc(I::Id)
        .limit(limit)
        .into_tuple()
        .all(get_orm_client_ro().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Opens the moved alert's own incident, as `id` when another region named it, resolved when no
/// firing is open, and moves its firings and recovery episode there.
async fn move_firings(
    txn: &sea_orm::DatabaseTransaction,
    from: &alert_incidents::Model,
    firings: &[alert_incident_alerts::Model],
    (id, muted_by): (Option<&str>, Option<&str>),
    split: &config::meta::alerts::incidents::SplitNote,
) -> Result<String, errors::Error> {
    use config::meta::alerts::incidents::KeyType;
    let first = firings.iter().map(|l| l.alert_fired_at).min().unwrap_or(0);
    let Some(latest) = firings.iter().max_by_key(|l| l.alert_fired_at) else {
        return Err(Error::Message("no firings to move".to_string()));
    };
    let severity =
        stored_severity(firings).map_or_else(|| from.severity.clone(), |s| s.to_string());
    let mut row = new_incident(
        &from.org_id,
        &severity,
        serde_json::json!({}),
        &KeyType::AlertId.to_string(),
        (first, latest.alert_fired_at),
        Some(latest.alert_name.clone()),
        None,
        None,
    );
    if let Some(id) = id {
        row.id = Set(id.to_string());
    }
    row.alert_count = Set(firings.len() as i32);
    if latest.resolved_at.is_some() {
        row.status = Set("resolved".to_string());
        row.resolved_at = Set(firings.iter().filter_map(|l| l.resolved_at).max());
    } else {
        row.muted_by_downtime_id = Set(muted_by.map(str::to_string));
    }
    let opened = row.insert(txn).await?;
    let event = config::meta::alerts::incidents::IncidentEvent::split_from(
        split,
        &from.id,
        from.title.clone(),
    );
    super::incident_events::append_in(txn, &from.org_id, &opened.id, event).await?;
    alert_incident_alerts::Entity::update_many()
        .col_expr(
            alert_incident_alerts::Column::IncidentId,
            Expr::value(opened.id.clone()),
        )
        .filter(alert_incident_alerts::Column::IncidentId.eq(&from.id))
        .filter(alert_incident_alerts::Column::AlertId.eq(&latest.alert_id))
        .exec(txn)
        .await?;
    alert_states::Entity::update_many()
        .col_expr(
            alert_states::Column::EpisodeIncidentId,
            Expr::value(opened.id.clone()),
        )
        .filter(alert_states::Column::AlertId.eq(&latest.alert_id))
        .filter(alert_states::Column::EpisodeIncidentId.eq(&from.id))
        .exec(txn)
        .await?;
    Ok(opened.id)
}

#[cfg(not(test))]
async fn stored_sla_targets(org_id: &str) -> Result<SlaTargets, errors::Error> {
    let key = format!("{ORG_SETTINGS_KEY_PREFIX}/{org_id}");
    match crate::db::get_db().await.get(&key).await {
        Ok(bytes) => stored_targets_of(&bytes).map_err(|e| Error::Message(e.to_string())),
        Err(Error::DbError(DbError::KeyNotExists(_))) => Ok(SlaTargets::default()),
        Err(e) => Err(e),
    }
}

/// The targets stored org settings carry; settings saved before they existed read the defaults.
fn stored_targets_of(bytes: &[u8]) -> Result<SlaTargets, serde_json::Error> {
    serde_json::from_slice::<StoredOrgSla>(bytes).map(|stored| stored.security_cases.sla_targets)
}

/// The due times `case` runs once its priority is `severity`, from its own clock start.
fn sla_of(
    targets: &SlaTargets,
    case: &alert_incidents::Model,
    severity: &str,
) -> (Option<i64>, Option<i64>) {
    targets.due_times(CaseClocks {
        severity,
        started_at: case.sla_started_at.unwrap_or(case.created_at),
        triaged: case.triaged_at.is_some(),
        resolved: case.status == "resolved",
    })
}

fn set_due(active: &mut alert_incidents::ActiveModel, (ack, resolve): (Option<i64>, Option<i64>)) {
    active.sla_ack_due_at = Set(ack);
    active.sla_resolve_due_at = Set(resolve);
}

/// Starts a new case's clocks at its creation.
fn start_sla(row: &mut alert_incidents::ActiveModel, targets: &SlaTargets) {
    use sea_orm::ActiveValue;

    let (ActiveValue::Set(severity), ActiveValue::Set(started_at)) =
        (&row.severity, &row.created_at)
    else {
        return;
    };
    let started_at = *started_at;
    let due = targets.due_times(CaseClocks {
        severity,
        started_at,
        triaged: false,
        resolved: false,
    });
    row.sla_started_at = Set(Some(started_at));
    set_due(row, due);
}

/// Per row: `start` plus the target `minutes` picks for the row's priority; NULL where `met`.
fn due_expr(
    targets: &SlaTargets,
    start: SimpleExpr,
    minutes: fn(SlaTarget) -> u32,
    met: sea_orm::Condition,
) -> SimpleExpr {
    let mut due = CaseStatement::new().case(met, Expr::value(Option::<i64>::None));
    for severity in PRIORITIES {
        let Some(after) = targets.target(severity).map(minutes).filter(|m| *m > 0) else {
            continue;
        };
        due = due.case(
            alert_incidents::Column::Severity.eq(severity),
            start.clone().add(i64::from(after) * MICROS_PER_MINUTE),
        );
    }
    due.finally(Expr::value(Option::<i64>::None)).into()
}

/// Built apart from the call so its shape is testable without a database.
fn security_case_search_query(
    org_id: &str,
    search: &CaseSearch,
) -> sea_orm::Select<alert_incidents::Entity> {
    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::SecurityCase.eq(true))
        .order_by_desc(alert_incidents::Column::LastAlertAt);
    if !search.statuses.is_empty() {
        query = query.filter(alert_incidents::Column::Status.is_in(search.statuses.clone()));
    }
    if !search.severities.is_empty() {
        query = query.filter(alert_incidents::Column::Severity.is_in(search.severities.clone()));
    }
    match &search.assignee {
        Some(Some(user)) => query = query.filter(alert_incidents::Column::AssignedTo.eq(user)),
        Some(None) => query = query.filter(alert_incidents::Column::AssignedTo.is_null()),
        None => {}
    }
    if let Some(team) = &search.team {
        let mut held =
            sea_orm::Condition::any().add(alert_incidents::Column::Team.is_in(team.ids.clone()));
        if team.unteamed {
            held = held.add(alert_incidents::Column::Team.is_null());
        }
        query = query.filter(held);
    }
    // A union of one range per due-time index; an OR the planner may read as an org-wide scan.
    if let Some(before) = search.sla_due_before {
        let due = |column: alert_incidents::Column| {
            Query::select()
                .column(alert_incidents::Column::Id)
                .from(alert_incidents::Entity)
                .and_where(alert_incidents::Column::OrgId.eq(org_id))
                .and_where(alert_incidents::Column::SecurityCase.eq(true))
                .and_where(column.lt(before))
                .to_owned()
        };
        let mut due_ids = due(alert_incidents::Column::SlaAckDueAt);
        due_ids.union(
            sea_orm::sea_query::UnionType::Distinct,
            due(alert_incidents::Column::SlaResolveDueAt),
        );
        query = query.filter(alert_incidents::Column::Id.in_subquery(due_ids));
    }
    if !search.alert_ids.is_empty() {
        query = query.filter(
            alert_incidents::Column::Id.in_subquery(
                alert_incident_alerts::Entity::find()
                    .select_only()
                    .column(alert_incident_alerts::Column::IncidentId)
                    .filter(alert_incident_alerts::Column::AlertId.is_in(search.alert_ids.clone()))
                    .into_query(),
            ),
        );
    }
    query
}

fn case_condition(cases: CaseFilter) -> Option<sea_orm::Condition> {
    let marked = |is_case: bool| {
        sea_orm::Condition::all().add(alert_incidents::Column::SecurityCase.eq(is_case))
    };
    match cases {
        CaseFilter::All => None,
        CaseFilter::OnlyCases => Some(marked(true)),
        CaseFilter::NoCases => Some(marked(false)),
    }
}

fn with_alert_kind(alert_kind: &str) -> sea_orm::sea_query::SelectStatement {
    Query::select()
        .column(alert_incident_alerts::Column::IncidentId)
        .from(alert_incident_alerts::Entity)
        .and_where(alert_incident_alerts::Column::AlertKind.eq(alert_kind))
        .to_owned()
}

fn correlation_candidates_query(
    org_id: &str,
    cases: CaseFilter,
) -> sea_orm::Select<alert_incidents::Entity> {
    let mut query = alert_incidents::Entity::find()
        .select_only()
        .columns([
            alert_incidents::Column::Id,
            alert_incidents::Column::GroupValues,
            alert_incidents::Column::FirstAlertAt,
        ])
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.ne("resolved"));
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }
    query.order_by_desc(alert_incidents::Column::CreatedAt)
}

fn open_security_cases_query(org_id: &str) -> sea_orm::Select<alert_incidents::Entity> {
    alert_incidents::Entity::find()
        .select_only()
        .columns([
            alert_incidents::Column::Id,
            alert_incidents::Column::Title,
            alert_incidents::Column::Status,
            alert_incidents::Column::Severity,
            alert_incidents::Column::LastAlertAt,
            alert_incidents::Column::GroupValues,
        ])
        // Inlined, not bound: PostgreSQL's generic plan cannot match a bind to the partial index.
        .filter(
            Expr::col(alert_incidents::Column::Status).ne(SimpleExpr::Constant("resolved".into())),
        )
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::SecurityCase.eq(true))
}

/// [open_cases_holding_with]'s read; `newest` walks the unresolved `last_alert_at` index from its
/// newest end and stops at the limit, so it never sorts every open case first.
fn open_cases_holding_query(
    org_id: &str,
    alert_ids: &[String],
    written_since_us: Option<i64>,
    newest: Option<u64>,
) -> sea_orm::Select<alert_incidents::Entity> {
    let holding = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .filter(alert_incident_alerts::Column::AlertId.is_in(alert_ids.iter().map(String::as_str)))
        .apply_if(written_since_us, |q, since| {
            q.filter(alert_incident_alerts::Column::CreatedAt.gte(since))
        });
    let open = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::SecurityCase.eq(true));
    let Some(n) = newest else {
        return open
            .filter(alert_incidents::Column::Status.ne("resolved"))
            .filter(alert_incidents::Column::Id.in_subquery(holding.into_query()));
    };
    // Per case, a primary-key probe of its firings, so the walk stops after `n` cases.
    let held = holding.filter(
        Expr::col((
            alert_incident_alerts::Entity,
            alert_incident_alerts::Column::IncidentId,
        ))
        .equals((alert_incidents::Entity, alert_incidents::Column::Id)),
    );
    // Inlined, not bound: PostgreSQL's generic plan cannot match a bind to the partial index.
    open.filter(
        Expr::col(alert_incidents::Column::Status).ne(SimpleExpr::Constant("resolved".into())),
    )
    .filter(Expr::exists(held.into_query()))
    .order_by_desc(alert_incidents::Column::LastAlertAt)
    .limit(n)
}

/// The filters `scope` adds to [stale_incidents_query]; the resolving write tests them again.
fn stale_scope_condition(cutoff: i64, scope: StaleScope<'_>) -> sea_orm::Condition {
    use config::meta::alerts::incidents::{AlertKind, IncidentSeverity};

    let StaleScope::OrgCases(org_id, closes) = scope else {
        // A finding fires once, so its incident idles while the stream it watches is still down.
        let open_finding = Query::select()
            .expr(Expr::val(1))
            .from(alert_incident_alerts::Entity)
            .and_where(
                Expr::col((
                    alert_incident_alerts::Entity,
                    alert_incident_alerts::Column::IncidentId,
                ))
                .equals((alert_incidents::Entity, alert_incidents::Column::Id)),
            )
            .and_where(alert_incident_alerts::Column::AlertKind.eq(AlertKind::AutoObserve.as_str()))
            .and_where(alert_incident_alerts::Column::ResolvedAt.is_null())
            .to_owned();
        return sea_orm::Condition::all()
            .add(alert_incidents::Column::SecurityCase.eq(false))
            .add(Expr::exists(open_finding).not());
    };
    let levels = [
        IncidentSeverity::P1,
        IncidentSeverity::P2,
        IncidentSeverity::P3,
        IncidentSeverity::P4,
    ];
    let taken = levels
        .iter()
        .filter(|p| closes(Some(**p)))
        .map(|p| p.as_str());
    let mut priority =
        sea_orm::Condition::any().add(alert_incidents::Column::Severity.is_in(taken));
    if closes(None) {
        let known = levels.iter().map(|p| p.as_str());
        priority = priority.add(alert_incidents::Column::Severity.is_not_in(known));
    }
    sea_orm::Condition::all()
        .add(alert_incidents::Column::SecurityCase.eq(true))
        .add(alert_incidents::Column::OrgId.eq(org_id))
        // A case's last alert is event time, so one opened or fed from old events must also be
        // idle.
        .add(alert_incidents::Column::UpdatedAt.lt(cutoff))
        .add(alert_incidents::Column::CreatedAt.lt(cutoff))
        .add(alert_incidents::Column::AssignedTo.is_null())
        .add(alert_incidents::Column::Status.ne("acknowledged"))
        .add(priority)
}

/// The pages of [auto_resolve_stale_with]; each resolve lands in `resolved` as it commits, so an
/// error on a later row or page keeps it.
async fn sweep_stale<C: ConnectionTrait + TransactionTrait>(
    client: &C,
    cutoff: i64,
    now: i64,
    scope: StaleScope<'_>,
    resolved: &mut Vec<AutoResolved>,
) -> Result<(), errors::Error> {
    const PAGE_SIZE: u64 = 500;

    let org_id = match scope {
        StaleScope::Ops => None,
        StaleScope::OrgCases(org_id, _) => Some(org_id),
    };
    let stale = StaleRow {
        cutoff,
        scope: stale_scope_condition(cutoff, scope),
        security_case: org_id.is_some(),
    };
    let mut after: Option<String> = None;
    loop {
        let mut query = stale_incidents_query(cutoff).filter(stale.scope.clone());
        if let Some(after) = after.as_deref() {
            query = query.filter(alert_incidents::Column::Id.gt(after));
        }
        let stale_incidents = query
            .order_by_asc(alert_incidents::Column::Id)
            .limit(PAGE_SIZE)
            .all(client)
            .await
            .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
        let Some(last) = stale_incidents.last() else {
            break;
        };
        after = Some(last.id.clone());
        let page_full = stale_incidents.len() as u64 == PAGE_SIZE;

        let commented = match org_id {
            Some(org_id) => {
                let ids: Vec<String> = stale_incidents.iter().map(|i| i.id.clone()).collect();
                super::incident_events::commented_with(client, org_id, &ids)
                    .await
                    .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
            }
            None => HashSet::new(),
        };
        for incident in stale_incidents
            .into_iter()
            .filter(|incident| !commented.contains(&incident.id))
        {
            if resolve_stale(client, &incident, &stale, now).await? {
                resolved.push(AutoResolved {
                    org_id: incident.org_id,
                    incident_id: incident.id,
                });
            }
        }
        if !page_full {
            break;
        }
    }
    Ok(())
}

/// Resolves one stale incident and records it in one transaction; `false` when it is no longer
/// stale, someone took or commented on the case, or another sweep resolved it first.
async fn resolve_stale<C: ConnectionTrait + TransactionTrait>(
    client: &C,
    incident: &alert_incidents::Model,
    stale: &StaleRow,
    now: i64,
) -> Result<bool, errors::Error> {
    use config::meta::alerts::incidents::{
        CaseVerdict, IncidentEvent, NO_FURTHER_ACTIVITY_REASON, SYSTEM_USER_EMAIL,
    };

    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let (org_id, id) = (incident.org_id.as_str(), incident.id.as_str());
    let muted_note = match incident.muted_by_downtime_id.as_deref() {
        Some(downtime_id) => {
            let name = super::downtimes::get_with(client, org_id, downtime_id)
                .await
                .ok()
                .flatten()
                .map_or_else(|| downtime_id.to_string(), |d| d.name);
            Some(IncidentEvent::comment(
                super::incident_events::SYSTEM_COMMENTER,
                format!("Resolved while muted by {name}"),
            ))
        }
        None => None,
    };
    let txn = client.begin().await.map_err(db_err)?;
    // Joins link under this lock; the UPDATE's snapshot, taken after it, sees a firing one
    // committed.
    let _: Option<String> = alert_incidents::Entity::find_by_id(id)
        .select_only()
        .column(alert_incidents::Column::Id)
        .lock(LockType::Update)
        .into_tuple()
        .one(&txn)
        .await
        .map_err(db_err)?;
    let mut close = alert_incidents::Entity::update_many()
        .col_expr(alert_incidents::Column::Status, Expr::value("resolved"))
        .col_expr(alert_incidents::Column::ResolvedAt, Expr::value(Some(now)))
        .col_expr(alert_incidents::Column::UpdatedAt, Expr::value(now))
        .col_expr(
            alert_incidents::Column::MutedByDowntimeId,
            Expr::value(Option::<String>::None),
        )
        .col_expr(
            alert_incidents::Column::SlaAckDueAt,
            Expr::value(Option::<i64>::None),
        )
        .col_expr(
            alert_incidents::Column::SlaResolveDueAt,
            Expr::value(Option::<i64>::None),
        );
    if stale.security_case {
        close = close
            .col_expr(
                alert_incidents::Column::Verdict,
                Expr::value(CaseVerdict::Undetermined.as_str()),
            )
            .col_expr(
                alert_incidents::Column::ResolvedBy,
                Expr::value(SYSTEM_USER_EMAIL),
            );
    }
    // The whole stale test again, so a firing, owner, ack or priority since the read keeps it open.
    let changed = close
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .filter(alert_incidents::Column::LastAlertAt.lt(stale.cutoff))
        .filter(stale.scope.clone())
        .exec(&txn)
        .await
        .map_err(db_err)?;
    // The incident row is locked first, then its timeline, the order every other writer takes.
    if changed.rows_affected == 0
        || (stale.security_case
            && super::incident_events::commented_in(&txn, org_id, id)
                .await
                .map_err(db_err)?)
    {
        txn.rollback().await.map_err(db_err)?;
        return Ok(false);
    }
    let resolved = if stale.security_case {
        IncidentEvent::auto_closed()
    } else {
        IncidentEvent::resolved(None)
    };
    let verdict = stale.security_case.then(|| {
        IncidentEvent::verdict(
            SYSTEM_USER_EMAIL,
            CaseVerdict::Undetermined,
            NO_FURTHER_ACTIVITY_REASON,
        )
    });
    for event in std::iter::once(resolved).chain(muted_note).chain(verdict) {
        super::incident_events::append_in(&txn, org_id, id, event)
            .await
            .map_err(db_err)?;
    }
    txn.commit().await.map_err(db_err)?;
    Ok(true)
}

fn stale_incidents_query(cutoff: i64) -> sea_orm::Select<alert_incidents::Entity> {
    // Inlined, not bound: PostgreSQL's generic plan cannot match a bind to the partial index.
    alert_incidents::Entity::find()
        .filter(
            Expr::col(alert_incidents::Column::Status).ne(SimpleExpr::Constant("resolved".into())),
        )
        .filter(alert_incidents::Column::LastAlertAt.lt(cutoff))
}

/// The stored topology without the alert's node and its edges; `None` when nothing changes.
fn without_alert_node(
    stored: Option<&serde_json::Value>,
    alert_id: &str,
) -> Option<serde_json::Value> {
    let topology: config::meta::alerts::incidents::IncidentTopology =
        serde_json::from_value(stored?.clone()).ok()?;
    if !topology.nodes.iter().any(|n| n.alert_id == alert_id) {
        return None;
    }
    let topology = drop_alert_node(topology, alert_id);
    let mut value = topology_for_storage(&topology).ok()?;
    // The pre-run reports are not part of the struct but are still read as v1 reports.
    if let (serde_json::Value::Object(new), Some(serde_json::Value::Object(old))) =
        (&mut value, stored)
    {
        for key in [V1_REPORT_KEY, V1_PREVIOUS_REPORTS_KEY] {
            if let Some(v) = old.get(key) {
                new.insert(key.to_string(), v.clone());
            }
        }
    }
    Some(value)
}

/// Edges point at node indices, so every index past a dropped node shifts down.
fn drop_alert_node(
    mut topology: config::meta::alerts::incidents::IncidentTopology,
    alert_id: &str,
) -> config::meta::alerts::incidents::IncidentTopology {
    let gone: Vec<usize> = topology
        .nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.alert_id == alert_id)
        .map(|(i, _)| i)
        .collect();
    let shift = |i: usize| i - gone.iter().filter(|g| **g < i).count();
    topology.edges = topology
        .edges
        .into_iter()
        .filter(|e| !gone.contains(&e.from_node_index) && !gone.contains(&e.to_node_index))
        .map(|mut e| {
            e.from_node_index = shift(e.from_node_index);
            e.to_node_index = shift(e.to_node_index);
            e
        })
        .collect();
    topology.nodes.retain(|n| n.alert_id != alert_id);
    topology
}

/// Display names are computed on read, so the stored topology never carries them.
/// Why a case cannot be linked to an incident, checked under both row locks.
fn escalation_refusal(
    case: Option<&alert_incidents::Model>,
    incident: Option<&alert_incidents::Model>,
) -> Option<EscalationLink> {
    let Some(case) = case.filter(|case| case.security_case) else {
        return Some(EscalationLink::CaseNotFound);
    };
    if let Some(linked) = related_ids(case.topology_context.as_ref())
        .into_iter()
        .next()
    {
        return Some(EscalationLink::Already(linked));
    }
    match incident {
        None => Some(EscalationLink::IncidentNotFound),
        Some(incident) if incident.security_case => Some(EscalationLink::IncidentIsCase),
        Some(incident) if incident.status == "resolved" => Some(EscalationLink::IncidentResolved),
        Some(_) => None,
    }
}

/// `stored` with `id` listed under `key`, keeping every other key it holds.
fn with_link(stored: Option<serde_json::Value>, key: &str, id: &str) -> serde_json::Value {
    let mut ids = ids_under(stored.as_ref(), key);
    if !ids.iter().any(|known| known == id) {
        ids.push(id.to_string());
    }
    let mut topology = match stored {
        Some(serde_json::Value::Object(map)) => map,
        _ => serde_json::Map::new(),
    };
    // A stored topology must still parse as one, which needs its nodes and edges.
    if let Ok(serde_json::Value::Object(defaults)) =
        serde_json::to_value(config::meta::alerts::incidents::IncidentTopology::default())
    {
        for (key, value) in defaults {
            topology.entry(key).or_insert(value);
        }
    }
    topology.insert(key.to_string(), serde_json::json!(ids));
    serde_json::Value::Object(topology)
}

fn ids_under(stored: Option<&serde_json::Value>, key: &str) -> Vec<String> {
    stored
        .and_then(|topology| topology.get(key))
        .and_then(serde_json::Value::as_array)
        .map(|ids| {
            ids.iter()
                .filter_map(|id| id.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

fn topology_for_storage(
    topology: &config::meta::alerts::incidents::IncidentTopology,
) -> Result<serde_json::Value, serde_json::Error> {
    let mut stored = topology.clone();
    for node in &mut stored.nodes {
        node.display_name = None;
    }
    serde_json::to_value(&stored)
}

async fn incident_ids_holding<C: ConnectionTrait>(
    client: &C,
    alert_id: &str,
) -> Result<Vec<String>, errors::Error> {
    alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::IncidentId)
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .distinct()
        .into_tuple()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

async fn find_open_incident_by_alert_id_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let incident_ids = incident_ids_holding(client, alert_id).await?;

    if incident_ids.is_empty() {
        return Ok(None);
    }

    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .filter(alert_incidents::Column::KeyType.eq("AlertId"))
        .filter(alert_incidents::Column::Id.is_in(incident_ids));
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }
    query
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

async fn find_open_incident_containing_alert_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let incident_ids = incident_ids_holding(client, alert_id).await?;

    if incident_ids.is_empty() {
        return Ok(None);
    }

    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .filter(alert_incidents::Column::Id.is_in(incident_ids));
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }
    query
        .one(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

async fn open_incidents_firing_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_id: &str,
    named: &str,
    at: i64,
) -> Result<Vec<(String, bool)>, errors::Error> {
    let firing = |recovered: SimpleExpr| {
        alert_incident_alerts::Entity::find()
            .select_only()
            .column(alert_incident_alerts::Column::IncidentId)
            .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
            .filter(recovered)
            .filter(alert_incident_alerts::Column::AlertFiredAt.lte(at))
            .into_query()
    };
    let unrecovered = firing(alert_incident_alerts::Column::ResolvedAt.is_null());
    let open = alert_incidents::Column::Status
        .ne("resolved")
        .and(alert_incidents::Column::Id.in_subquery(unrecovered));
    // Whatever its status: the attempt that recovered it may not have finished its follow-ups.
    let retried = firing(alert_incident_alerts::Column::ResolvedAt.eq(at));
    let held = open.or(alert_incidents::Column::Id.in_subquery(retried));
    alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .column(alert_incidents::Column::SecurityCase)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(held.or(alert_incidents::Column::Id.eq(named)))
        .order_by_asc(alert_incidents::Column::Id)
        .into_tuple()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

async fn find_open_incidents_containing_alerts_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alerts: &HashMap<String, CaseFilter>,
) -> Result<HashMap<String, alert_incidents::Model>, errors::Error> {
    if alerts.is_empty() {
        return Ok(HashMap::new());
    }
    let links: Vec<(String, String)> = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .column(alert_incident_alerts::Column::IncidentId)
        .filter(alert_incident_alerts::Column::AlertId.is_in(alerts.keys().cloned()))
        .distinct()
        .into_tuple()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let incident_ids: Vec<String> = links.iter().map(|(_, incident)| incident.clone()).collect();
    let open: HashMap<String, alert_incidents::Model> = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.ne("resolved"))
        .filter(alert_incidents::Column::Id.is_in(incident_ids))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .into_iter()
        .map(|incident| (incident.id.clone(), incident))
        .collect();
    Ok(links
        .into_iter()
        .filter_map(|(alert_id, incident_id)| {
            let incident = open.get(&incident_id)?;
            let keeps = alerts.get(&alert_id)?.keeps(incident.security_case);
            keeps.then(|| (alert_id, incident.clone()))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection, Schema};

    use super::*;

    thread_local! {
        pub(super) static SLA_TARGETS: std::cell::Cell<Option<SlaTargets>> =
            const { std::cell::Cell::new(None) };
    }

    // The join, the org scope and the half-open bounds are the whole correctness of this query.
    #[test]
    fn linked_firings_query_scopes_by_org_through_the_incident_join() {
        use sea_orm::{DbBackend, QueryTrait};

        let sql = linked_firings_query("acme", 100, 200)
            .build(DbBackend::Postgres)
            .to_string();

        assert!(sql.contains("INNER JOIN \"alert_incidents\""), "{sql}");
        assert!(
            sql.contains("\"alert_incidents\".\"org_id\" = 'acme'"),
            "{sql}"
        );
        assert!(
            sql.contains("\"alert_fired_at\" >= 100") && sql.contains("\"alert_fired_at\" < 200"),
            "window must be half-open, or a firing on a boundary is counted twice: {sql}"
        );
        assert!(
            sql.contains("GROUP BY \"alert_incident_alerts\".\"alert_id\""),
            "{sql}"
        );
    }

    // A bound status would let PostgreSQL's generic plan skip the partial index.
    #[test]
    fn stale_incidents_query_inlines_the_resolved_status() {
        use sea_orm::{DbBackend, QueryTrait};

        let stmt = stale_incidents_query(100).build(DbBackend::Postgres);

        assert!(
            stmt.sql.contains(r#""status" <> 'resolved'"#),
            "{}",
            stmt.sql
        );
    }

    #[tokio::test]
    async fn stale_incidents_query_uses_the_unresolved_index() {
        use sea_orm::QueryTrait;

        let db = incidents_db().await;
        crate::table::migration::create_alert_incidents_unresolved_index_for_test(&db)
            .await
            .unwrap();
        let mut stmt = stale_incidents_query(100)
            .limit(500)
            .build(db.get_database_backend());
        stmt.sql = format!("EXPLAIN QUERY PLAN {}", stmt.sql);

        let plan = db
            .query_all(stmt)
            .await
            .unwrap()
            .iter()
            .map(|row| row.try_get::<String>("", "detail").unwrap())
            .collect::<Vec<_>>()
            .join("\n");

        assert!(
            plan.contains("USING INDEX alert_incidents_unresolved_last_alert_idx"),
            "{plan}"
        );
    }

    async fn firings_db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        make_firings_table(&db).await;
        db
    }

    // Without the entity's foreign key, which would need an incident row per firing.
    async fn make_firings_table<C: ConnectionTrait>(db: &C) {
        db.execute_unprepared(
            "CREATE TABLE alert_incident_alerts (incident_id TEXT NOT NULL, alert_id TEXT NOT NULL, \
             alert_fired_at BIGINT NOT NULL, alert_name TEXT NOT NULL, alert_kind TEXT NOT NULL, \
             correlation_reason TEXT, created_at BIGINT NOT NULL, resolved_at BIGINT, labels TEXT, \
             severity TEXT, row_labels TEXT, PRIMARY KEY (incident_id, alert_id, alert_fired_at))",
        )
        .await
        .unwrap();
    }

    async fn firing_with<C: ConnectionTrait>(
        db: &C,
        incident: &str,
        at: i64,
        labels: Option<&str>,
    ) {
        firing_rows(db, incident, at, (labels, None)).await;
    }

    async fn firing_rows<C: ConnectionTrait>(
        db: &C,
        incident: &str,
        at: i64,
        (labels, row_labels): (Option<&str>, Option<&str>),
    ) {
        alert_incident_alerts::ActiveModel {
            incident_id: Set(incident.to_string()),
            alert_id: Set(format!("alert-{at}")),
            alert_fired_at: Set(at),
            alert_name: Set("a".to_string()),
            alert_kind: Set("internal".to_string()),
            correlation_reason: Set(None),
            created_at: Set(at),
            resolved_at: Set(None),
            labels: Set(labels.map(str::to_string)),
            severity: Set(None),
            row_labels: Set(row_labels.map(str::to_string)),
        }
        .insert(db)
        .await
        .unwrap();
    }

    fn ids(names: &[&str]) -> Vec<String> {
        names.iter().map(|n| n.to_string()).collect()
    }

    fn sets_of(evidence: &FiringEvidence, id: &str) -> Vec<(i64, Option<String>)> {
        evidence.read[id]
            .sets
            .iter()
            .map(|s| (s.fired_at, s.labels.clone()))
            .collect()
    }

    /// The same checks run on SQLite here and on PostgreSQL when `ZO_TEST_PG_DSN` is set.
    pub(super) async fn check_firing_evidence<C: ConnectionTrait + StreamTrait>(db: &C) {
        let l = |v: &str| Some(format!(r#"{{"host":"{v}"}}"#));
        firing_with(db, "in", 150, l("a").as_deref()).await;
        firing_with(db, "in", 160, l("a").as_deref()).await;
        firing_with(db, "in", 170, l("b").as_deref()).await;
        firing_with(db, "in", 50, l("old").as_deref()).await;
        firing_with(db, "quiet", 40, l("q1").as_deref()).await;
        firing_with(db, "quiet", 60, l("q2").as_deref()).await;
        firing_with(db, "quiet", 300, l("after").as_deref()).await;
        firing_with(db, "bare", 70, None).await;
        firing_with(db, "bare", 20, l("older-labelled").as_deref()).await;
        let read = firing_labels_with(
            db,
            &ids(&["in", "quiet", "bare", "gone"]),
            None,
            (100, 200),
            100,
        )
        .await
        .unwrap();
        // the newest set first; two firings with one label set are one set
        assert_eq!(sets_of(&read, "in"), [(170, l("b")), (160, l("a"))]);
        assert_eq!(read.read["in"].total, 2);
        assert_eq!(sets_of(&read, "quiet"), [(60, l("q2"))]);
        // the latest firing is the unlabelled one, so the incident names nothing
        assert_eq!(sets_of(&read, "bare"), [(70, None)]);
        assert_eq!(read.absent, HashSet::from(["gone".to_string()]));
        assert!(read.unread.is_empty());
    }

    /// An incident whose only firings came after the window's end is not a firing-less one.
    pub(super) async fn check_later_only<C: ConnectionTrait + StreamTrait>(db: &C) {
        firing_with(db, "later", 1_100, Some(r#"{"host":"vm-b"}"#)).await;
        let read = firing_labels_with(db, &ids(&["later", "nowhere"]), None, (900, 1_000), 100)
            .await
            .unwrap();
        assert_eq!(read.later_only, HashSet::from(["later".to_string()]));
        assert_eq!(read.absent, HashSet::from(["nowhere".to_string()]));
        assert!(read.read.is_empty());
    }

    /// A subject with only a firing before the window, a noisy peer and an incident of a second
    /// chunk all get a set under one allowance.
    pub(super) async fn check_every_incident_gets_a_set<C: ConnectionTrait + StreamTrait>(db: &C) {
        firing_with(db, "subj", 50, Some(r#"{"host":"s"}"#)).await;
        for n in 0..1_000 {
            firing_with(db, "peer", 200 + n, Some(&format!(r#"{{"n":"{n:04}"}}"#))).await;
        }
        let mut order = ids(&["subj", "peer"]);
        order.extend((0..FIRING_LABELS_IDS_CHUNK).map(|n| format!("filler{n:04}")));
        firing_with(db, "filler0499", 300, Some(r#"{"host":"f"}"#)).await;
        let read = firing_labels_with(db, &order, Some("subj"), (100, 5_000), 1_000)
            .await
            .unwrap();
        assert_eq!(
            sets_of(&read, "subj"),
            [(50, Some(r#"{"host":"s"}"#.to_string()))]
        );
        assert!(!read.read["peer"].sets.is_empty());
        assert_eq!(read.read["peer"].total, 1_000);
        assert_eq!(read.read["filler0499"].sets.len(), 1);
        assert!(read.read.values().map(|f| f.sets.len()).sum::<usize>() <= 1_000);
        assert!(read.unread.is_empty());
    }

    fn host(v: &str) -> Option<String> {
        Some(format!(r#"{{"host":"{v}"}}"#))
    }

    fn rows(hosts: &[&str], cut: bool) -> String {
        let sets: Vec<String> = hosts
            .iter()
            .map(|h| format!(r#"{{"host":"{h}"}}"#))
            .collect();
        format!(r#"{{"sets":[{}],"cut":{cut}}}"#, sets.join(","))
    }

    pub(super) async fn check_row_label_sets<C: ConnectionTrait + StreamTrait>(db: &C) {
        let (a, b) = (rows(&["a"], false), rows(&["b"], false));
        firing_rows(db, "i", 100, (host("first").as_deref(), Some(&a))).await;
        firing_rows(db, "i", 200, (host("first").as_deref(), Some(&b))).await;
        let read = firing_labels_with(db, &ids(&["i"]), None, (0, 300), 100)
            .await
            .unwrap();
        assert_eq!(
            sets_of(&read, "i"),
            [(200, host("first")), (200, host("b")), (100, host("a"))]
        );
        assert_eq!(read.read["i"].total, 3);
        assert!(!read.read["i"].fabric_cut);
        let short = firing_labels_with(db, &ids(&["i"]), None, (0, 300), 2)
            .await
            .unwrap();
        assert_eq!(
            sets_of(&short, "i"),
            [(200, host("first")), (200, host("b"))]
        );
        assert_eq!(short.read["i"].total, 3);
        firing_rows(
            db,
            "j",
            100,
            (host("x").as_deref(), Some(&rows(&["s", "t"], false))),
        )
        .await;
        firing_rows(
            db,
            "j",
            200,
            (host("y").as_deref(), Some(&rows(&["t", "u"], false))),
        )
        .await;
        let read = firing_labels_with(db, &ids(&["j"]), None, (0, 300), 100)
            .await
            .unwrap();
        let hosts: Vec<_> = sets_of(&read, "j").into_iter().collect();
        assert_eq!(
            hosts,
            [
                (200, host("y")),
                (200, host("t")),
                (200, host("u")),
                (100, host("x")),
                (100, host("s"))
            ]
        );
        assert_eq!(read.read["j"].total, 5);
    }

    pub(super) async fn check_fabric_cut<C: ConnectionTrait + StreamTrait>(db: &C) {
        firing_rows(
            db,
            "cut",
            100,
            (host("f").as_deref(), Some(&rows(&["a"], true))),
        )
        .await;
        firing_rows(db, "bad", 100, (host("f").as_deref(), Some("not json"))).await;
        firing_rows(db, "plain", 100, (host("f").as_deref(), None)).await;
        let read = firing_labels_with(db, &ids(&["cut", "bad", "plain"]), None, (0, 300), 100)
            .await
            .unwrap();
        assert!(read.read["cut"].fabric_cut);
        assert_eq!(read.read["cut"].sets.len(), 2);
        assert!(read.read["bad"].fabric_cut);
        assert_eq!(sets_of(&read, "bad"), [(100, host("f"))]);
        assert!(!read.read["plain"].fabric_cut);
    }

    pub(super) async fn check_paged_groups<C: ConnectionTrait + StreamTrait>(db: &C) {
        let (b, c) = (rows(&["b"], false), rows(&["c"], false));
        let a_row = rows(&["a"], false);
        firing_rows(db, "overlap", 300, (host("a").as_deref(), Some(&b))).await;
        firing_rows(db, "overlap", 200, (host("b").as_deref(), Some(&a_row))).await;
        firing_rows(db, "overlap", 100, (host("a").as_deref(), Some(&c))).await;
        let read = firing_labels_with(db, &ids(&["overlap"]), None, (0, 400), 3)
            .await
            .unwrap();
        let mut hosts: Vec<_> = sets_of(&read, "overlap").into_iter().map(|s| s.1).collect();
        hosts.sort();
        assert_eq!(hosts, [host("a"), host("b"), host("c")]);
        assert_eq!(read.read["overlap"].total, 3);

        for n in 0..70 {
            firing_with(db, "many", 100 + n, host(&format!("h{n:02}")).as_deref()).await;
        }
        let read = firing_labels_with(db, &ids(&["many"]), None, (0, 1_000), 1_000)
            .await
            .unwrap();
        assert_eq!(
            (read.read["many"].sets.len(), read.read["many"].total),
            (70, 70)
        );

        let big = |n: usize| {
            let set = format!(r#"{{"host":"{n:02}{}"}}"#, "x".repeat(100_000));
            format!(r#"{{"sets":[{set}],"cut":false}}"#)
        };
        for n in 0..70 {
            let own = host(&format!("g{n:02}"));
            firing_rows(db, "big", 100 + n as i64, (own.as_deref(), Some(&big(n)))).await;
        }
        let read = firing_labels_with(db, &ids(&["big"]), None, (0, 1_000), 1_000)
            .await
            .unwrap();
        assert!(read.read["big"].sets.len() < read.read["big"].total);
    }

    pub(super) async fn check_byte_cap_before_a_first_group_with_rows<
        C: ConnectionTrait + StreamTrait,
    >(
        db: &C,
    ) {
        let big = |n: usize| {
            let set = format!(r#"{{"host":"{n}{}"}}"#, "x".repeat(3 * 1024 * 1024));
            format!(r#"{{"sets":[{set}],"cut":false}}"#)
        };
        firing_rows(db, "i1", 100, (host("a").as_deref(), Some(&big(1)))).await;
        firing_rows(db, "i2", 100, (host("b").as_deref(), Some(&big(2)))).await;
        firing_rows(
            db,
            "i3",
            100,
            (host("c").as_deref(), Some(&rows(&["d"], false))),
        )
        .await;
        let read = firing_labels_with(db, &ids(&["i1", "i2", "i3"]), None, (0, 1_000), 1_000)
            .await
            .unwrap();
        for id in ["i1", "i2"] {
            assert_eq!(read.read[id].sets.len(), read.read[id].total, "{id}");
        }
        assert_eq!(sets_of(&read, "i3"), [(100, host("c"))]);
        assert!(read.read["i3"].total > 1);
    }

    #[tokio::test]
    async fn a_byte_capped_rest_pass_leaves_a_later_incident_with_other_rows_incomplete() {
        check_byte_cap_before_a_first_group_with_rows(&firings_db().await).await;
    }

    #[tokio::test]
    async fn the_rest_pass_streams_overlapping_groups_and_stops_at_the_byte_cap() {
        check_paged_groups(&firings_db().await).await;
    }

    #[tokio::test]
    async fn firings_sharing_a_first_row_with_other_rows_that_differ_both_count() {
        check_row_label_sets(&firings_db().await).await;
    }

    #[tokio::test]
    async fn a_cut_firing_marks_its_incident_and_unreadable_rows_are_left_out() {
        check_fabric_cut(&firings_db().await).await;
    }

    #[tokio::test]
    async fn firings_after_the_window_are_told_from_no_firing() {
        check_later_only(&firings_db().await).await;
    }

    #[tokio::test]
    async fn a_pre_window_subject_a_noisy_peer_and_a_second_chunk_all_get_a_set() {
        check_every_incident_gets_a_set(&firings_db().await).await;
    }

    #[tokio::test]
    async fn firing_labels_read_the_window_else_the_latest_firing_labelled_or_not() {
        check_firing_evidence(&firings_db().await).await;
    }

    #[tokio::test]
    async fn one_noisy_incident_does_not_starve_another() {
        let db = firings_db().await;
        for n in 0..1_500 {
            firing_with(&db, "noisy", 100 + n, Some(&format!(r#"{{"n":"{n:04}"}}"#))).await;
        }
        for n in 0..3 {
            firing_with(&db, "calm", 100 + n, Some(&format!(r#"{{"c":"{n}"}}"#))).await;
        }
        let read = firing_labels_with(&db, &ids(&["noisy", "calm"]), None, (0, 5_000), 1_000)
            .await
            .unwrap();
        assert_eq!(read.read["calm"].sets.len(), 3);
        assert_eq!(read.read["calm"].total, 3);
        assert_eq!(read.read["noisy"].sets.len(), 997);
        assert_eq!(read.read["noisy"].total, 1_500);
        assert_eq!(read.read["noisy"].sets[0].fired_at, 1_599);
    }

    #[tokio::test]
    async fn the_allowance_reads_the_subject_first_and_leaves_the_rest_unread() {
        let db = firings_db().await;
        for (id, n) in [("a", 1), ("b", 2), ("subject", 3)] {
            firing_with(&db, id, 100 + n, Some(r#"{"host":"x"}"#)).await;
        }
        let read = firing_labels_with(
            &db,
            &ids(&["subject", "a", "b"]),
            Some("subject"),
            (0, 200),
            2,
        )
        .await
        .unwrap();
        let mut got: Vec<&String> = read.read.keys().collect();
        got.sort();
        assert_eq!(got, ["a", "subject"]);
        assert_eq!(read.unread, HashSet::from(["b".to_string()]));
    }

    #[tokio::test]
    async fn a_cut_incident_says_how_many_sets_it_has_and_a_spent_allowance_leaves_none_read() {
        let db = firings_db().await;
        for n in 0..5 {
            firing_with(&db, "i", 100 + n, Some(&format!(r#"{{"n":"{n}"}}"#))).await;
        }
        let read = firing_labels_with(&db, &ids(&["i"]), None, (0, 200), 3)
            .await
            .unwrap();
        assert_eq!((read.read["i"].sets.len(), read.read["i"].total), (3, 5));
        let spent = firing_labels_with(&db, &ids(&["i", "j"]), None, (0, 200), 0)
            .await
            .unwrap();
        assert_eq!(spent.unread.len(), 2);
    }

    #[tokio::test]
    async fn firing_labels_read_every_chunk_of_ids() {
        let db = firings_db().await;
        let many: Vec<String> = (0..FIRING_LABELS_IDS_CHUNK + 3)
            .map(|n| format!("i{n:04}"))
            .collect();
        for id in [&many[0], &many[FIRING_LABELS_IDS_CHUNK + 2]] {
            firing_with(&db, id, 150, Some(r#"{"host":"a"}"#)).await;
        }
        let read = firing_labels_with(&db, &many, None, (100, 200), 10)
            .await
            .unwrap();
        assert_eq!(read.read.len(), 2);
        assert_eq!(read.absent.len(), many.len() - 2);
    }

    #[tokio::test]
    async fn incident_alert_ids_lists_one_incidents_firings_newest_first() {
        let db = firings_db().await;
        let rows = r#"{"sets":[{"host":"b"}],"cut":false}"#;
        firing_rows(&db, "i", 100, (Some(r#"{"host":"a"}"#), Some(rows))).await;
        firing_with(&db, "i", 200, None).await;
        firing_with(&db, "other", 150, None).await;
        let ids = incident_alert_ids_with(&db, "i").await.unwrap();
        assert_eq!(ids, ["alert-200", "alert-100"]);
        assert!(
            incident_alert_ids_with(&db, "none")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn the_firing_statement_uses_each_backends_own_placeholders() {
        let (ids, subject) = (ids(&["a", "b"]), Some("a"));
        for query in [
            (FiringQuery::InWindow(1, 2), Rank::First),
            (FiringQuery::Latest(2), Rank::Rest),
        ] {
            let limit = matches!(query.1, Rank::First).then_some(7);
            let postgres = firing_statement(
                sea_orm::DbBackend::Postgres,
                (&ids, subject),
                (query.0, query.1, limit),
            );
            let numbered = (1..=postgres.values.as_ref().map_or(0, |v| v.0.len()))
                .all(|n| postgres.sql.contains(&format!("${n}")));
            assert!(numbered && !postgres.sql.contains('?'), "{}", postgres.sql);
            let count = postgres.values.as_ref().map_or(0, |v| v.0.len());
            let end = match limit {
                Some(_) => format!("LIMIT ${count}"),
                None => "incident_id".to_string(),
            };
            assert!(postgres.sql.ends_with(&end), "{}", postgres.sql);
            let sqlite = firing_statement(
                sea_orm::DbBackend::Sqlite,
                (&ids, subject),
                (query.0, query.1, limit),
            );
            assert!(
                sqlite.sql.contains('?') && !sqlite.sql.contains('$'),
                "{}",
                sqlite.sql
            );
            assert_eq!(
                postgres.values.map(|v| v.0.len()),
                sqlite.values.map(|v| v.0.len())
            );
        }
    }

    /// Needs a PostgreSQL the test may create a schema in; skipped without `ZO_TEST_PG_DSN`.
    #[tokio::test]
    async fn firing_labels_read_the_same_on_postgres() {
        let Ok(dsn) = std::env::var("ZO_TEST_PG_DSN") else {
            return;
        };
        let mut options = sea_orm::ConnectOptions::new(dsn);
        options.max_connections(1);
        let db = Database::connect(options).await.unwrap();
        let schema = format!("fl_test_{}", config::ider::generate().replace('-', "_"));
        db.execute_unprepared(&format!("CREATE SCHEMA {schema}"))
            .await
            .unwrap();
        db.execute_unprepared(&format!("SET search_path TO {schema}"))
            .await
            .unwrap();
        make_firings_table(&db).await;
        check_firing_evidence(&db).await;
        check_later_only(&db).await;
        check_every_incident_gets_a_set(&db).await;
        check_row_label_sets(&db).await;
        check_fabric_cut(&db).await;
        check_paged_groups(&db).await;
        check_byte_cap_before_a_first_group_with_rows(&db).await;
        db.execute_unprepared(&format!("DROP SCHEMA {schema} CASCADE"))
            .await
            .unwrap();
    }

    async fn incidents_db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        // The case sweep reads each stale case's timeline for comments.
        for stmt in [
            schema.create_table_from_entity(alert_incidents::Entity),
            schema.create_table_from_entity(crate::table::entity::incident_events::Entity),
            schema.create_table_from_entity(crate::table::entity::alert_incident_links::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        db
    }

    /// An incident in `status` that alert `a1` fired into at `fired_at`.
    async fn fired_into(db: &DatabaseConnection, status: &str, fired_at: i64) -> String {
        alert_fired_into(db, "a1", status, fired_at).await
    }

    /// An incident in `status` that `alert_id` fired into at `fired_at`.
    async fn alert_fired_into(
        db: &DatabaseConnection,
        alert_id: &str,
        status: &str,
        fired_at: i64,
    ) -> String {
        let mut incident = new_incident(
            "acme",
            "P2",
            serde_json::json!({"service": "payments"}),
            "service",
            (fired_at, fired_at),
            None,
            None,
            alert_id
                .starts_with("siem")
                .then_some(alert_id.ends_with("-backfill")),
        );
        incident.status = Set(status.to_string());
        let incident = incident.insert(db).await.unwrap();
        alert_incident_alerts::ActiveModel {
            row_labels: Set(None),
            incident_id: Set(incident.id.clone()),
            alert_id: Set(alert_id.to_string()),
            alert_fired_at: Set(fired_at),
            alert_name: Set(alert_id.to_string()),
            alert_kind: Set("alert".to_string()),
            correlation_reason: Set(None),
            created_at: Set(fired_at),
            resolved_at: Set(None),
            labels: Set(None),
            severity: Set(None),
        }
        .insert(db)
        .await
        .unwrap();
        incident.id
    }

    #[tokio::test]
    async fn a_detections_resolved_cases_are_found_past_its_newer_firings_within_the_window() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        // (alert, status, resolved at, found)
        let rows = [
            ("siem-1", "resolved", Some(100), true),
            ("siem-1", "resolved", Some(10), false),
            ("siem-2", "resolved", Some(100), false),
            ("gc-pause", "resolved", Some(100), false),
        ];
        let mut expected = Vec::new();
        for (fired_at, (alert, status, resolved_at, found)) in (1..).zip(rows) {
            let id = alert_fired_into(&db, alert, status, fired_at).await;
            let mut active: alert_incidents::ActiveModel =
                alert_incidents::Entity::find_by_id(id.clone())
                    .one(&db)
                    .await
                    .unwrap()
                    .unwrap()
                    .into();
            active.resolved_at = Set(resolved_at);
            active.update(&db).await.unwrap();
            if found {
                expected.push(id);
            }
        }
        // More newer firings than the old link scan read, all into open cases.
        for fired_at in 10..25 {
            alert_fired_into(&db, "siem-1", "open", fired_at).await;
        }
        let found: Vec<String> = resolved_cases_with_alert_with(&db, "acme", "siem-1", 50)
            .await
            .unwrap()
            .into_iter()
            .map(|case| case.id)
            .collect();
        assert_eq!(found, expected);
        assert!(
            resolved_cases_with_alert_with(&db, "other", "siem-1", 50)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn the_largest_page_the_handler_lets_through_binds_on_sqlite() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        fired_into(&db, "open", 1).await;
        let max = i64::MAX as u64;
        let all = list_with_cases(&db, "acme", None, CaseFilter::All, max, 0).await;
        assert_eq!(all.unwrap().len(), 1);
        let past = list_with_cases(&db, "acme", None, CaseFilter::All, max, max).await;
        assert!(past.unwrap().is_empty());
        let small = list_with_cases(&db, "acme", None, CaseFilter::All, 1, max).await;
        assert!(small.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_firing_after_the_window_finds_the_resolved_incidents_but_not_the_open_one() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let oldest = fired_into(&db, "resolved", 1).await;
        let quiet = fired_into(&db, "resolved", 2).await;
        let open = fired_into(&db, "open", 3).await;

        let found = resolved_incidents_for_alert_with(&db, "acme", "a1", 10)
            .await
            .unwrap();
        assert_eq!(found, [quiet.clone(), oldest]);
        assert!(!found.contains(&open));
        let latest_two = resolved_incidents_for_alert_with(&db, "acme", "a1", 2)
            .await
            .unwrap();
        assert_eq!(latest_two, [quiet]);
        assert!(
            resolved_incidents_for_alert_with(&db, "other", "a1", 10)
                .await
                .unwrap()
                .is_empty()
        );
    }

    async fn acked_by(db: &DatabaseConnection, holder: &str) -> String {
        let id = fired_into(db, "open", 1).await;
        alert_incidents::Entity::update_many()
            .col_expr(alert_incidents::Column::Status, Expr::value("acknowledged"))
            .col_expr(
                alert_incidents::Column::AcknowledgedBy,
                Expr::value(holder.to_string()),
            )
            .col_expr(alert_incidents::Column::AcknowledgedAt, Expr::value(5_i64))
            .filter(alert_incidents::Column::Id.eq(&id))
            .exec(db)
            .await
            .unwrap();
        id
    }

    async fn holder_of(db: &DatabaseConnection, id: &str) -> (String, Option<String>) {
        let m = alert_incidents::Entity::find_by_id(id)
            .one(db)
            .await
            .unwrap()
            .unwrap();
        (m.status, m.acknowledged_by)
    }

    #[tokio::test]
    async fn a_take_over_and_an_unack_change_the_incident_only_while_the_holder_still_holds_it() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let id = acked_by(&db, "ana@acme.io").await;

        assert!(
            !take_over_acknowledgement_with(&db, "acme", &id, "kim@acme.io", "bo@acme.io")
                .await
                .unwrap(),
            "a stale holder moves nothing"
        );
        assert!(
            take_over_acknowledgement_with(&db, "acme", &id, "ana@acme.io", "bo@acme.io")
                .await
                .unwrap()
        );
        assert_eq!(
            holder_of(&db, &id).await,
            ("acknowledged".to_string(), Some("bo@acme.io".to_string()))
        );

        assert!(
            !unacknowledge_with(&db, "acme", &id, "ana@acme.io")
                .await
                .unwrap(),
            "an ack that landed in between is kept"
        );
        assert!(
            unacknowledge_with(&db, "acme", &id, "bo@acme.io")
                .await
                .unwrap()
        );
        assert_eq!(holder_of(&db, &id).await, ("open".to_string(), None));
    }

    fn group(name: &str, count: i32) -> IncidentAlertGroup {
        IncidentAlertGroup {
            alert_id: format!("id-{name}"),
            alert_name: name.to_string(),
            count,
        }
    }

    #[test]
    fn alert_groups_rank_by_count_then_name_and_keep_every_alert() {
        let ranked = rank_alert_groups(vec![
            group("c", 1),
            group("b", 2),
            group("a", 1),
            group("z", 9),
            group("y", 2),
            group("d", 1),
            group("e", 1),
        ]);
        assert_eq!(ranked.total, 17);
        assert_eq!(
            ranked.groups,
            [
                group("z", 9),
                group("b", 2),
                group("y", 2),
                group("a", 1),
                group("c", 1),
                group("d", 1),
                group("e", 1)
            ]
        );
    }

    /// An incident with `firings` (alert name, fired_at) links.
    async fn incident_with_firings(db: &DatabaseConnection, firings: &[(&str, i64)]) -> String {
        let incident = new_incident(
            "acme",
            "P2",
            serde_json::json!({"service": "payments"}),
            "service",
            (1, 1),
            None,
            None,
            None,
        )
        .insert(db)
        .await
        .unwrap();
        for &(name, fired_at) in firings {
            alert_incident_alerts::ActiveModel {
                row_labels: Set(None),
                incident_id: Set(incident.id.clone()),
                alert_id: Set(format!("id-{name}")),
                alert_fired_at: Set(fired_at),
                alert_name: Set(name.to_string()),
                alert_kind: Set("alert".to_string()),
                correlation_reason: Set(None),
                created_at: Set(fired_at),
                resolved_at: Set(None),
                labels: Set(None),
                severity: Set(None),
            }
            .insert(db)
            .await
            .unwrap();
        }
        incident.id
    }

    #[tokio::test]
    async fn alert_counts_fold_repeat_firings_into_ranked_groups() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let repeat =
            incident_with_firings(&db, &[("b", 1), ("a", 2), ("b", 3), ("c", 4), ("b", 5)]).await;
        let seven: Vec<(String, i64)> = ["g", "f", "e", "d", "c", "b", "a"]
            .iter()
            .enumerate()
            .map(|(i, n)| (n.to_string(), i as i64))
            .chain([("f".to_string(), 10), ("g".to_string(), 11)])
            .collect();
        let seven_refs: Vec<(&str, i64)> = seven.iter().map(|(n, t)| (n.as_str(), *t)).collect();
        let wide = incident_with_firings(&db, &seven_refs).await;
        let unlinked = incident_with_firings(&db, &[]).await;

        let counts = get_alert_counts_with(&db, &[repeat.clone(), wide.clone(), unlinked.clone()])
            .await
            .unwrap();

        let repeat = &counts[&repeat];
        assert_eq!(repeat.total, 5);
        assert_eq!(repeat.groups, [group("b", 3), group("a", 1), group("c", 1)]);
        let wide = &counts[&wide];
        assert_eq!(wide.total, 9);
        assert_eq!(
            wide.groups,
            [
                group("f", 2),
                group("g", 2),
                group("a", 1),
                group("b", 1),
                group("c", 1),
                group("d", 1),
                group("e", 1)
            ]
        );
        assert!(!counts.contains_key(&unlinked));
        assert!(get_alert_counts_with(&db, &[]).await.unwrap().is_empty());
    }

    async fn muted_incident(db: &DatabaseConnection, downtime_id: &str) -> alert_incidents::Model {
        new_incident(
            "acme",
            "P2",
            serde_json::json!({"service": "payments"}),
            "service",
            (1, 1),
            None,
            Some(downtime_id.to_string()),
            None,
        )
        .insert(db)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn two_concurrent_unmutes_clear_the_incident_once() {
        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        let (a, b) = tokio::join!(
            clear_muted_by_downtime_id_with(&db, "acme", &incident.id, "dt-1"),
            clear_muted_by_downtime_id_with(&db, "acme", &incident.id, "dt-1"),
        );
        let winners = [a.unwrap(), b.unwrap()].iter().filter(|won| **won).count();
        assert_eq!(
            winners, 1,
            "exactly one firing sends the opened notification"
        );
        let row = alert_incidents::Entity::find_by_id(incident.id.clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.muted_by_downtime_id, None);
    }

    #[tokio::test]
    async fn a_second_downtime_takes_over_the_mute_of_the_first() {
        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        assert!(
            replace_muted_by_downtime_id_with(&db, "acme", &incident.id, "dt-1", Some("dt-2"))
                .await
                .unwrap()
        );
        assert!(
            !replace_muted_by_downtime_id_with(&db, "acme", &incident.id, "dt-1", Some("dt-3"))
                .await
                .unwrap()
        );
        let row = alert_incidents::Entity::find_by_id(incident.id.clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.muted_by_downtime_id.as_deref(), Some("dt-2"));
    }

    #[tokio::test]
    async fn an_unmute_for_another_downtime_or_org_changes_nothing() {
        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        assert!(
            !clear_muted_by_downtime_id_with(&db, "acme", &incident.id, "dt-2")
                .await
                .unwrap()
        );
        assert!(
            !clear_muted_by_downtime_id_with(&db, "other", &incident.id, "dt-1")
                .await
                .unwrap()
        );
        let row = alert_incidents::Entity::find_by_id(incident.id.clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.muted_by_downtime_id.as_deref(), Some("dt-1"));
    }

    #[tokio::test]
    async fn a_resolve_clears_the_mute_so_a_manual_reopen_is_live() {
        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        let ack = update_status_with(&db, "acme", &incident.id, "acknowledged")
            .await
            .unwrap();
        assert_eq!(ack.muted_by_downtime_id.as_deref(), Some("dt-1"));
        let resolved = update_status_with(&db, "acme", &incident.id, "resolved")
            .await
            .unwrap();
        assert_eq!(resolved.muted_by_downtime_id, None);
        assert!(resolved.resolved_at.is_some());
        let reopened = update_status_with(&db, "acme", &incident.id, "open")
            .await
            .unwrap();
        assert_eq!(reopened.status, "open");
        assert_eq!(reopened.muted_by_downtime_id, None);
        assert!(
            update_status_with(&db, "other", &incident.id, "resolved")
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn a_reopen_clears_the_resolve_and_the_acknowledgement() {
        let db = incidents_db().await;
        let mut incident = new_incident(
            "acme",
            "P2",
            serde_json::json!({"service": "payments"}),
            "service",
            (1, 1),
            None,
            None,
            None,
        );
        incident.status = Set("acknowledged".to_string());
        incident.acknowledged_by = Set(Some("ana@example.com".to_string()));
        incident.acknowledged_at = Set(Some(2));
        let incident = incident.insert(&db).await.unwrap();

        let resolved = update_status_with(&db, "acme", &incident.id, "resolved")
            .await
            .unwrap();
        assert!(resolved.resolved_at.is_some());
        assert_eq!(resolved.acknowledged_by.as_deref(), Some("ana@example.com"));

        // A replicated ack never clears the resolve; only a reopen does.
        let acked = update_status_with(&db, "acme", &incident.id, "acknowledged")
            .await
            .unwrap();
        assert_eq!(acked.status, "resolved");
        assert_eq!(acked.resolved_at, resolved.resolved_at);

        let reopened = update_status_with(&db, "acme", &incident.id, "open")
            .await
            .unwrap();
        assert_eq!(reopened.status, "open");
        assert_eq!(reopened.resolved_at, None);
        assert_eq!(reopened.acknowledged_by, None);
        assert_eq!(reopened.acknowledged_at, None);
    }

    async fn security_case(db: &DatabaseConnection, status: &str) -> alert_incidents::Model {
        let mut case = new_incident(
            "acme",
            "P2",
            serde_json::json!({"host": "win-fin-07"}),
            "service",
            (1, 1),
            None,
            None,
            Some(false),
        );
        case.status = Set(status.to_string());
        case.insert(db).await.unwrap()
    }

    #[tokio::test]
    async fn a_verdict_lands_on_the_row_and_the_timeline_and_a_reopen_clears_it() {
        use config::meta::alerts::incidents::{CaseVerdict, IncidentEventType};

        let db = incidents_db().await;
        let case = security_case(&db, "open").await;
        let resolved = update_status_with(&db, "acme", &case.id, "resolved")
            .await
            .unwrap();
        assert!(
            record_verdict_with(
                &db,
                "acme",
                &case.id,
                resolved.resolved_at.unwrap(),
                "a@acme.io",
                CaseVerdict::FalsePositive,
                "admin script",
            )
            .await
            .unwrap()
        );
        let closed = get_with(&db, "acme", &case.id).await.unwrap().unwrap();
        assert_eq!(closed.verdict.as_deref(), Some("false_positive"));
        assert_eq!(closed.resolved_by.as_deref(), Some("a@acme.io"));
        let first_touch = closed
            .triaged_at
            .expect("the close is a person's first action");
        assert_eq!(
            Some(first_touch),
            resolved.resolved_at,
            "a close acts when it resolves, not when its verdict lands"
        );
        let events = super::super::incident_events::get_with(&db, "acme", &case.id)
            .await
            .unwrap();
        assert!(matches!(
            events.last().map(|e| &e.event_type),
            Some(IncidentEventType::Verdict {
                verdict: CaseVerdict::FalsePositive,
                ..
            })
        ));

        let reopened = update_status_with(&db, "acme", &case.id, "open")
            .await
            .unwrap();
        assert_eq!((reopened.verdict, reopened.resolved_by), (None, None));
        assert_eq!(reopened.triaged_at, Some(first_touch));
    }

    #[tokio::test]
    async fn a_verdict_racing_a_reopen_leaves_the_open_case_without_one() {
        use config::meta::alerts::incidents::CaseVerdict;

        let db = incidents_db().await;
        let case = security_case(&db, "open").await;
        let landed = record_verdict_with(
            &db,
            "acme",
            &case.id,
            1,
            "a@acme.io",
            CaseVerdict::Benign,
            "ok",
        )
        .await
        .unwrap();
        assert!(!landed);
        let row = get_with(&db, "acme", &case.id).await.unwrap().unwrap();
        assert_eq!((row.verdict, row.resolved_by), (None, None));
    }

    #[tokio::test]
    async fn a_late_verdict_leaves_a_later_close_and_its_timeline_alone() {
        use config::meta::alerts::incidents::{CaseVerdict, IncidentEventType};

        let db = incidents_db().await;
        let case = security_case(&db, "open").await;
        let alice = update_status_with(&db, "acme", &case.id, "resolved")
            .await
            .unwrap()
            .resolved_at
            .unwrap();
        update_status_with(&db, "acme", &case.id, "open")
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        let bob = update_status_with(&db, "acme", &case.id, "resolved")
            .await
            .unwrap()
            .resolved_at
            .unwrap();
        assert_ne!(alice, bob);
        let verdict =
            |at, who, verdict| record_verdict_with(&db, "acme", &case.id, at, who, verdict, "");
        assert!(
            verdict(bob, "bob@acme.io", CaseVerdict::TruePositive)
                .await
                .unwrap()
        );
        assert!(
            !verdict(alice, "alice@acme.io", CaseVerdict::FalsePositive)
                .await
                .unwrap()
        );
        let row = get_with(&db, "acme", &case.id).await.unwrap().unwrap();
        assert_eq!(
            (
                row.resolved_at,
                row.resolved_by.as_deref(),
                row.verdict.as_deref()
            ),
            (Some(bob), Some("bob@acme.io"), Some("true_positive"))
        );
        let events = super::super::incident_events::get_with(&db, "acme", &case.id)
            .await
            .unwrap();
        let verdicts = events
            .iter()
            .filter(|e| matches!(e.event_type, IncidentEventType::Verdict { .. }))
            .count();
        assert_eq!(verdicts, 1, "the stale verdict adds no timeline event");
    }

    #[tokio::test]
    async fn a_failed_event_append_leaves_no_first_touch_time() {
        use config::meta::alerts::incidents::IncidentEvent;

        let db = incidents_db().await;
        let case = security_case(&db, "open").await;
        let mut comment = IncidentEvent::comment("a@acme.io", "looking");
        comment.timestamp = 10;
        db.execute_unprepared("DROP TABLE incident_events")
            .await
            .unwrap();
        assert!(
            append_event_with(&db, "acme", &case.id, comment)
                .await
                .is_err()
        );
        let row = get_with(&db, "acme", &case.id).await.unwrap().unwrap();
        assert_eq!(
            row.triaged_at, None,
            "no event was saved, so nobody responded yet"
        );
    }

    #[tokio::test]
    async fn the_first_persons_action_is_kept_and_ops_incidents_get_none() {
        let db = incidents_db().await;
        let case = security_case(&db, "open").await;
        mark_triaged_in(&db, "acme", &case.id, 90).await.unwrap();
        mark_triaged_in(&db, "acme", &case.id, 40).await.unwrap();
        mark_triaged_in(&db, "acme", &case.id, 60).await.unwrap();
        let row = get_with(&db, "acme", &case.id).await.unwrap().unwrap();
        assert_eq!(
            row.triaged_at,
            Some(40),
            "the earliest action, in any order"
        );

        let ops = new_incident(
            "acme",
            "P2",
            serde_json::json!({}),
            "service",
            (1, 1),
            None,
            None,
            None,
        )
        .insert(&db)
        .await
        .unwrap();
        mark_triaged_in(&db, "acme", &ops.id, 40).await.unwrap();
        let ops = get_with(&db, "acme", &ops.id).await.unwrap().unwrap();
        assert_eq!(ops.triaged_at, None);
    }

    #[tokio::test]
    async fn metrics_read_open_cases_and_those_closed_since_and_links_for_counted_verdicts() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let open = security_case(&db, "open").await;
        let closed = |verdict: &'static str, resolved_at: i64| {
            let db = &db;
            async move {
                let mut case: alert_incidents::ActiveModel =
                    security_case(db, "resolved").await.into();
                case.verdict = Set(Some(verdict.to_string()));
                case.resolved_at = Set(Some(resolved_at));
                case.update(db).await.unwrap()
            }
        };
        let fp = closed("false_positive", 100).await;
        let old = closed("true_positive", 10).await;
        let swept = closed("undetermined", 100).await;
        for (case, alert) in [
            (&fp, "mimikatz"),
            (&fp, "lsass"),
            (&old, "mimikatz"),
            (&swept, "x"),
        ] {
            for fired_at in [1, 2] {
                alert_incident_alerts::ActiveModel {
                    incident_id: Set(case.id.clone()),
                    alert_id: Set(alert.to_string()),
                    alert_fired_at: Set(fired_at),
                    alert_name: Set(alert.to_string()),
                    alert_kind: Set("scheduled".to_string()),
                    correlation_reason: Set(None),
                    created_at: Set(1),
                    resolved_at: Set(None),
                    ..Default::default()
                }
                .insert(&db)
                .await
                .unwrap();
            }
        }

        let mut ids: Vec<String> = case_metrics_rows_with(&db, "acme", 50)
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        ids.sort();
        let mut expected = vec![open.id.clone(), fp.id.clone(), swept.id.clone()];
        expected.sort();
        assert_eq!(ids, expected);

        let snapshot =
            case_metrics_with(&db, "acme", 50, Some(&["false_positive", "true_positive"]))
                .await
                .unwrap();
        assert_eq!(snapshot.rows.len(), 3);
        let (cases, mut links) = snapshot.detections.unwrap();
        assert_eq!(cases.len(), 1);
        assert_eq!(cases[0].id, fp.id);
        links.sort_by(|a, b| a.alert_id.cmp(&b.alert_id));
        let alerts: Vec<&str> = links.iter().map(|l| l.alert_id.as_str()).collect();
        assert_eq!(alerts, ["lsass", "mimikatz"]);
    }

    #[tokio::test]
    async fn the_metrics_read_every_case_in_one_statement() {
        use std::collections::BTreeMap;

        use sea_orm::{DatabaseBackend, MockDatabase, Value};

        let row = || {
            BTreeMap::from([
                ("id", Value::from("A")),
                ("status", Value::from("resolved")),
                ("severity", Value::from("P2")),
                ("created_at", Value::from(1_i64)),
                ("resolved_at", Value::from(Some(60_i64))),
                ("triaged_at", Value::from(Option::<i64>::None)),
                ("verdict", Value::from(Option::<String>::None)),
                ("resolved_by", Value::from(Option::<String>::None)),
                ("historical", Value::from(false)),
            ])
        };
        // A second read would see the case again after a close between the two.
        let db = MockDatabase::new(DatabaseBackend::Postgres)
            .append_query_results([vec![row()], vec![row()]])
            .into_connection();
        let rows = case_metrics_rows_with(&db, "acme", 50).await.unwrap();
        assert_eq!(rows.len(), 1, "one case, one row");
        assert_eq!(db.into_transaction_log().len(), 1);
    }

    #[tokio::test]
    async fn the_list_carries_the_muting_downtime_for_the_muted_chip() {
        let db = incidents_db().await;
        let muted = muted_incident(&db, "dt-1").await;
        let rows = list_with(&db, "acme", None, 50, 0).await.unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].id, muted.id);
        assert_eq!(rows[0].muted_by_downtime_id.as_deref(), Some("dt-1"));
    }

    /// The list selects the run summary columns (no join, no `topology_context`).
    #[tokio::test]
    async fn the_list_carries_the_run_summary_columns() {
        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        alert_incidents::Entity::update_many()
            .col_expr(alert_incidents::Column::RcaRunId, Expr::value("run-1"))
            .col_expr(alert_incidents::Column::RcaState, Expr::value("completed"))
            .col_expr(alert_incidents::Column::RcaStartedAt, Expr::value(10_i64))
            .col_expr(alert_incidents::Column::RcaUpdatedAt, Expr::value(20_i64))
            .col_expr(
                alert_incidents::Column::RcaOutcome,
                Expr::value("root_cause"),
            )
            .col_expr(alert_incidents::Column::RcaConfidence, Expr::value("high"))
            .col_expr(
                alert_incidents::Column::RcaSummary,
                Expr::value(r#"{"steps":3}"#),
            )
            .col_expr(alert_incidents::Column::RcaOffReason, Expr::value("l0_off"))
            .col_expr(
                alert_incidents::Column::TopologyContext,
                Expr::value(serde_json::json!({"nodes": []})),
            )
            .filter(alert_incidents::Column::Id.eq(incident.id.as_str()))
            .exec(&db)
            .await
            .unwrap();
        let rows = list_with(&db, "acme", None, 50, 0).await.unwrap();
        let row = &rows[0];
        assert_eq!(row.rca_run_id.as_deref(), Some("run-1"));
        assert_eq!(row.rca_state.as_deref(), Some("completed"));
        assert_eq!(
            (row.rca_started_at, row.rca_updated_at),
            (Some(10), Some(20))
        );
        assert_eq!(row.rca_outcome.as_deref(), Some("root_cause"));
        assert_eq!(row.rca_confidence.as_deref(), Some("high"));
        assert_eq!(row.rca_summary.as_deref(), Some(r#"{"steps":3}"#));
        assert_eq!(row.rca_off_reason.as_deref(), Some("l0_off"));
        assert_eq!(
            row.topology_context, None,
            "the list skips topology_context"
        );
    }

    #[tokio::test]
    async fn the_case_filter_reads_the_durable_marker_not_the_alerts() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let case = alert_fired_into(&db, "siem-1", "open", 1).await;
        let ops = alert_fired_into(&db, "gc-pause", "open", 2).await;
        let ids =
            |rows: Vec<alert_incidents::Model>| rows.into_iter().map(|r| r.id).collect::<Vec<_>>();

        let cases = list_with_cases(&db, "acme", None, CaseFilter::OnlyCases, 50, 0)
            .await
            .unwrap();
        assert!(cases.iter().all(|r| r.security_case));
        assert_eq!(ids(cases), std::slice::from_ref(&case));
        let without = list_with_cases(&db, "acme", None, CaseFilter::NoCases, 50, 0)
            .await
            .unwrap();
        assert_eq!(
            ids(without),
            [ops],
            "a user without Security never sees a case"
        );
        let all = list_with_cases(&db, "acme", None, CaseFilter::All, 50, 0)
            .await
            .unwrap();
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|r| !r.historical));

        let old = alert_fired_into(&db, "siem-2-backfill", "open", 3).await;
        let cases = list_with_cases(&db, "acme", None, CaseFilter::OnlyCases, 50, 0)
            .await
            .unwrap();
        let listed = |id: &str| cases.iter().find(|r| r.id == id).unwrap().historical;
        assert!(listed(&old), "the list carries the historical marker");
        assert!(!listed(&case));
    }

    #[test]
    fn test_ksuid_generation() {
        let id = svix_ksuid::Ksuid::new(None, None).to_string();
        assert_eq!(id.len(), 27);
    }

    #[tokio::test]
    async fn test_stored_topology_keeps_the_edges_key_older_readers_require() {
        use config::meta::alerts::incidents::AlertNode;

        let node1 = AlertNode {
            alert_id: "alert_cpu_high".to_string(),
            alert_name: "High CPU Usage".to_string(),
            service_name: "api-gateway".to_string(),
            alert_count: 1,
            first_fired_at: 1000,
            last_fired_at: 1000,
            display_name: None,
        };

        let node2 = AlertNode {
            alert_id: "alert_db_pool".to_string(),
            alert_name: "Connection Pool Exhausted".to_string(),
            service_name: "database".to_string(),
            alert_count: 1,
            first_fired_at: 1500,
            last_fired_at: 1500,
            display_name: None,
        };

        let legacy_edge = config::meta::alerts::incidents::AlertEdge {
            from_node_index: 0,
            to_node_index: 1,
            edge_type: config::meta::alerts::incidents::EdgeType::Temporal,
        };
        let topology = config::meta::alerts::incidents::IncidentTopology {
            nodes: vec![node1, node2],
            edges: vec![legacy_edge],
            related_incident_ids: vec![],
        };

        let json = topology_for_storage(&topology).unwrap();
        assert_eq!(json["nodes"][0]["alert_id"], "alert_cpu_high");
        assert_eq!(json["nodes"][1]["service_name"], "database");
        // Released nodes require `edges`; legacy indices may point at rebuilt nodes, so it is
        // empty.
        let linked = with_link(None, RELATED_IDS_KEY, "inc-1");
        assert_eq!(
            (&json["edges"], &linked["edges"]),
            (&serde_json::json!([]), &serde_json::json!([]))
        );
    }

    #[tokio::test]
    async fn test_topology_deserialization() {
        // Test that get_topology properly deserializes JSON to typed IncidentTopology
        let json = serde_json::json!({
            "nodes": [
                {
                    "alert_id": "alert_1",
                    "alert_name": "High Latency",
                    "service_name": "api-gateway",
                    "alert_count": 2,
                    "first_fired_at": 1000,
                    "last_fired_at": 2000
                }
            ],
            "related_incident_ids": [],
            "suggested_root_cause": "# Root Cause\n\na pre-run report the struct does not own"
        });

        // Deserialize
        let topology: config::meta::alerts::incidents::IncidentTopology =
            serde_json::from_value(json).unwrap();

        assert_eq!(topology.nodes.len(), 1);
        assert!(topology.edges.is_empty());
        assert_eq!(topology.nodes[0].alert_id, "alert_1");
        assert_eq!(topology.nodes[0].alert_count, 2);
    }

    #[tokio::test]
    async fn test_topology_deserialization_handles_missing_fields() {
        // Test minimal topology structure
        let json = serde_json::json!({
            "nodes": [],
            "related_incident_ids": []
        });

        let topology: config::meta::alerts::incidents::IncidentTopology =
            serde_json::from_value(json).unwrap();

        assert!(topology.nodes.is_empty());
        assert!(topology.edges.is_empty());
    }

    #[tokio::test]
    async fn test_topology_deserialization_rejects_invalid_json() {
        // Test that malformed JSON is properly rejected
        let json = serde_json::json!({
            "invalid_field": "value",
            "nodes": 123  // Wrong type
        });

        let result: Result<config::meta::alerts::incidents::IncidentTopology, _> =
            serde_json::from_value(json);

        assert!(result.is_err(), "Should reject malformed JSON");
    }

    #[tokio::test]
    async fn titles_answer_only_titled_incidents_of_the_org_in_one_read() {
        let db = incidents_db().await;
        let titled = |org: &str, title: Option<&str>| {
            new_incident(
                org,
                "P2",
                serde_json::json!({}),
                "service",
                (1, 1),
                title.map(str::to_string),
                None,
                None,
            )
        };
        let paid = titled("acme", Some("Payments down"))
            .insert(&db)
            .await
            .unwrap();
        let untitled = titled("acme", None).insert(&db).await.unwrap();
        let foreign = titled("other", Some("Not yours"))
            .insert(&db)
            .await
            .unwrap();
        let asked = [
            paid.id.clone(),
            untitled.id,
            foreign.id,
            "missing".to_string(),
        ];

        let found = titles_with(&db, "acme", &asked).await.unwrap();
        assert_eq!(
            found,
            HashMap::from([(paid.id, "Payments down".to_string())])
        );
        assert!(titles_with(&db, "acme", &[]).await.unwrap().is_empty());
    }

    #[tokio::test]
    async fn the_bulk_auto_resolve_clears_the_mute_and_records_it_or_changes_nothing() {
        use config::meta::alerts::incidents::{IncidentEvent, IncidentEventType};

        use crate::table::entity::incident_events;

        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        let now = incident.last_alert_at + 1_000;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let drop = sea_orm::sea_query::Table::drop()
            .table(incident_events::Entity)
            .to_owned();
        db.execute(backend.build(&drop)).await.unwrap();
        assert!(
            auto_resolve_stale_with(&db, now, now, StaleScope::Ops)
                .await
                .is_err()
        );
        let row = alert_incidents::Entity::find_by_id(incident.id.clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (row.status.as_str(), row.muted_by_downtime_id.as_deref()),
            ("open", Some("dt-1")),
            "an event that cannot be written leaves the incident for the next sweep"
        );
        let create = Schema::new(backend).create_table_from_entity(incident_events::Entity);
        db.execute(backend.build(&create)).await.unwrap();

        let (count, resolved) = auto_resolve_stale_with(&db, now, now, StaleScope::Ops)
            .await
            .unwrap();
        let events = crate::table::incident_events::get_with(&db, "acme", &incident.id)
            .await
            .unwrap();
        assert!(
            matches!(
                &events[..],
                [
                    IncidentEvent {
                        event_type: IncidentEventType::Resolved { user_id: None, reason: None },
                        ..
                    },
                    IncidentEvent {
                        event_type: IncidentEventType::Comment { comment, .. },
                        ..
                    },
                ] if comment == "Resolved while muted by dt-1"
            ),
            "{events:?}"
        );
        assert_eq!(count, 1);
        assert_eq!(
            resolved,
            [AutoResolved {
                org_id: "acme".to_string(),
                incident_id: incident.id.clone(),
            }]
        );
        let row = alert_incidents::Entity::find_by_id(incident.id)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, "resolved");
        assert_eq!(row.muted_by_downtime_id, None);

        // A row that fails after another committed still hands that one back.
        let pair = [
            muted_incident(&db, "dt-2").await,
            muted_incident(&db, "dt-2").await,
        ];
        let ids = pair.iter().map(|i| i.id.as_str());
        let (kept, refused) = (ids.clone().min().unwrap(), ids.max().unwrap());
        db.execute_unprepared(&format!(
            "CREATE TRIGGER refuse BEFORE UPDATE ON alert_incidents WHEN OLD.id = '{refused}' \
             BEGIN SELECT RAISE(ABORT, 'refused'); END"
        ))
        .await
        .unwrap();
        let swept = auto_resolve_stale_with(&db, now, now, StaleScope::Ops)
            .await
            .unwrap_err();
        let committed: Vec<&str> = swept
            .resolved
            .iter()
            .map(|r| r.incident_id.as_str())
            .collect();
        assert_eq!(committed, [kept], "{}", swept.error);
    }

    /// A firing opens or joins a case only together with its entity listing and timeline note, so a
    /// failed timeline read or write rolls back the join, or the new case itself.
    #[tokio::test]
    async fn a_firing_opens_or_joins_a_case_only_with_its_entity_note() {
        use config::meta::alerts::incidents::{IncidentEvent, JoinedEntity};

        use crate::table::entity::incident_events;

        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let links = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&links)).await.unwrap();
        let Opening::Opened(case) = open_fixed(&db, "case-1", &FIRST, 100).await.unwrap() else {
            panic!("expected a new case");
        };
        let joined = JoinedEntity {
            kind: "ip".to_string(),
            value: "10.0.0.9".to_string(),
        };
        let activity = CaseActivity {
            first_event_at: 200,
            last_event_at: 200,
            historical: false,
        };
        let drop = sea_orm::sea_query::Table::drop()
            .table(incident_events::Entity)
            .to_owned();
        let create = Schema::new(backend).create_table_from_entity(incident_events::Entity);
        // (timeline writable, so the entity is listed)
        for writable in [false, true] {
            let timeline = if writable {
                backend.build(&create)
            } else {
                backend.build(&drop)
            };
            db.execute(timeline).await.unwrap();
            let listing = CaseListing {
                note: Box::new(|_, _| Some(IncidentEvent::entities_joined(vec![joined.clone()]))),
                list: Box::new(|dims| {
                    dims["ip"] = serde_json::json!(joined.value);
                    true
                }),
            };
            let linked =
                add_firing_to_case_with(&db, &case.id, &FIRST, 200, activity, Some(listing)).await;
            assert_eq!(linked.is_ok(), writable);
            let row = alert_incidents::Entity::find_by_id(case.id.clone())
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(row.group_values.get("ip").is_some(), writable);
            let onsets: &[i64] = if writable { &[100, 200] } else { &[100] };
            assert_eq!(
                onsets_in(&db, &case.id).await,
                onsets,
                "writable {writable}"
            );
            // An opening listing notes nothing, yet still reads the timeline.
            let opening = CaseOpening {
                alert: &FIRST,
                fired_at: 300,
                activity: Some(activity),
                listing: Some(CaseListing {
                    note: Box::new(|_, _| None),
                    list: Box::new(|dims| {
                        dims["ip"] = serde_json::json!(joined.value);
                        true
                    }),
                }),
                links: vec![],
            };
            let case = NewCase {
                severity: "P2",
                group_values: serde_json::json!({}),
                key_type: "primary",
                activity,
                title: None,
                muted_by_downtime_id: None,
            };
            let opened = open_security_case_with(&db, "demo-org", case, opening).await;
            assert_eq!(opened.is_ok(), writable, "{opened:?}");
            let cases = alert_incidents::Entity::find()
                .filter(alert_incidents::Column::SecurityCase.eq(true))
                .all(&db)
                .await
                .unwrap();
            assert_eq!(cases.len(), usize::from(writable), "writable {writable}");
            for opened in cases {
                assert_eq!(onsets_in(&db, &opened.id).await, [300]);
                assert!(opened.group_values.get("ip").is_some());
            }
        }
        let events = crate::table::incident_events::get_with(&db, "demo-org", &case.id)
            .await
            .unwrap();
        assert_eq!(
            events.len(),
            2,
            "the firing and its entity note: {events:?}"
        );

        // A refused write to the earlier case's timeline rolls the new case back with its link.
        let refuse = format!(
            "CREATE TRIGGER refuse_link BEFORE UPDATE ON incident_events \
             WHEN OLD.incident_id = '{}' BEGIN SELECT RAISE(ABORT, 'refused'); END",
            case.id
        );
        db.execute_unprepared(&refuse).await.unwrap();
        for writable in [false, true] {
            if writable {
                db.execute_unprepared("DROP TRIGGER refuse_link")
                    .await
                    .unwrap();
            }
            // A case may carry several links; a promotion's is listed on both cases.
            let opening = CaseOpening {
                alert: &FIRST,
                fired_at: 400,
                activity: None,
                listing: None,
                links: vec![
                    CaseLink::Continues(case.id.clone()),
                    CaseLink::Promoted(
                        case.id.clone(),
                        JoinedEntity {
                            kind: "ip".to_string(),
                            value: "10.0.0.9".to_string(),
                        },
                        None,
                    ),
                ],
            };
            let new_case = NewCase {
                severity: "P2",
                group_values: serde_json::json!({}),
                key_type: "primary",
                activity,
                title: None,
                muted_by_downtime_id: None,
            };
            let opened = open_security_case_with(&db, "demo-org", new_case, opening).await;
            assert_eq!(opened.is_ok(), writable, "{opened:?}");
            let cases = alert_incidents::Entity::find()
                .filter(alert_incidents::Column::SecurityCase.eq(true))
                .count(&db)
                .await
                .unwrap();
            assert_eq!(cases, 1 + u64::from(writable), "writable {writable}");
            let tags = |events: Vec<IncidentEvent>| -> Vec<serde_json::Value> {
                events
                    .iter()
                    .map(|e| serde_json::to_value(e).unwrap()["type"].clone())
                    .collect()
            };
            let earlier = crate::table::incident_events::get_with(&db, "demo-org", &case.id);
            let earlier = tags(earlier.await.unwrap());
            assert_eq!(earlier.contains(&"ContinuedAs".into()), writable);
            assert_eq!(earlier.contains(&"PromotedTo".into()), writable);
            let topology = |id: String| {
                let db = &db;
                async move {
                    let row = alert_incidents::Entity::find_by_id(id).one(db).await;
                    row.unwrap().unwrap().topology_context
                }
            };
            let earlier = topology(case.id.clone()).await;
            assert!(related_ids(earlier.as_ref()).is_empty());
            if let Ok(new) = opened {
                let held = crate::table::incident_events::get_with(&db, "demo-org", &new.id);
                let held = tags(held.await.unwrap());
                assert!(held.contains(&"ContinuationOf".into()));
                assert!(held.contains(&"PromotedFrom".into()));
                assert_eq!(linked_case_ids(earlier.as_ref()), [new.id.as_str()]);
                let new = topology(new.id.clone()).await;
                assert_eq!(linked_case_ids(new.as_ref()), [case.id.as_str()]);
                assert!(related_ids(new.as_ref()).is_empty(), "{new:?}");
            } else {
                assert!(linked_case_ids(earlier.as_ref()).is_empty(), "rolled back");
            }
        }
    }

    /// A case firing's link, count and Alert event commit together, once per firing however many
    /// entities link it and whatever notes lie between; an ops link leaves the event to its caller.
    #[tokio::test]
    async fn a_case_firing_is_recorded_once_and_with_its_link() {
        use config::meta::alerts::incidents::IncidentEvent;

        use crate::table::entity::incident_events;

        for (backend, db, schema) in kind_backends().await {
            let kind = db.get_database_backend();
            let mut timeline = Schema::new(kind).create_table_from_entity(incident_events::Entity);
            db.execute(kind.build(timeline.if_not_exists()))
                .await
                .unwrap();
            let span = |at| CaseActivity {
                first_event_at: at,
                last_event_at: at,
                historical: false,
            };
            let mut cases = Vec::new();
            // Opened with and without an evidence span: the opening firing is recorded either way.
            for activity in [Some(span(100)), None] {
                let case = NewCase {
                    severity: "P2",
                    group_values: serde_json::json!({}),
                    key_type: "primary",
                    activity: span(100),
                    title: None,
                    muted_by_downtime_id: None,
                };
                let opening = CaseOpening {
                    alert: &FIRST,
                    fired_at: 100,
                    activity,
                    listing: None,
                    links: vec![],
                };
                let case = open_security_case_with(&db, "demo-org", case, opening).await;
                let id = case.unwrap().id;
                assert_eq!(firing_counts(&db, &id).await, (1, 1, 1), "{backend}");
                cases.push(id);
            }
            let id = &cases[0];
            let note = || CaseListing {
                note: Box::new(|_, _| Some(IncidentEvent::entities_joined(vec![]))),
                list: Box::new(|_| false),
            };
            let written = FiringEvent::Written {
                after_manual_reopen: false,
            };
            // (fired at, an entity note with the link, what the link did, firings counted)
            for (at, noted, event, counted) in [
                (100, true, FiringEvent::Counted, 1),
                (100, false, FiringEvent::Counted, 1),
                (200, true, written, 2),
                (200, true, FiringEvent::Counted, 2),
            ] {
                let listing = noted.then(note);
                let linked = add_firing_to_case_with(&db, id, &FIRST, at, span(at), listing).await;
                let joined = Linked::Joined {
                    new_alert_type: false,
                    event,
                };
                assert_eq!(linked.unwrap(), joined, "{backend} at {at}");
                let (count, recorded, _) = firing_counts(&db, id).await;
                assert_eq!(
                    (count, recorded),
                    (counted, counted as u32),
                    "{backend} {at}"
                );
            }
            // A timeline that refuses the event refuses the link and its count with it.
            let drop = sea_orm::sea_query::Table::drop()
                .table(incident_events::Entity)
                .to_owned();
            db.execute(kind.build(&drop)).await.unwrap();
            let refused = add_firing_to_case_with(&db, id, &FIRST, 300, span(300), None).await;
            assert!(refused.is_err(), "{backend}");
            let links = alert_incident_alerts::Entity::find()
                .filter(alert_incident_alerts::Column::IncidentId.eq(id.as_str()))
                .count(&db)
                .await
                .unwrap();
            let row = alert_incidents::Entity::find_by_id(id.clone()).one(&db);
            assert_eq!((links, row.await.unwrap().unwrap().alert_count), (2, 2));
            let ops = link_alert(&db, id, &FIRST, 400, None, false, None).await;
            let caller = Linked::Joined {
                new_alert_type: false,
                event: FiringEvent::Caller,
            };
            assert_eq!(ops.unwrap(), caller, "{backend}");
            drop_kind_schema(schema).await;
        }
    }

    /// An incident's stored firing count, its timeline's Alert count and its Alert events.
    async fn firing_counts(db: &DatabaseConnection, id: &str) -> (i32, u32, usize) {
        use config::meta::alerts::incidents::IncidentEventType;

        let row = alert_incidents::Entity::find_by_id(id.to_string()).one(db);
        let count = row.await.unwrap().unwrap().alert_count;
        let events = crate::table::incident_events::get_with(db, "demo-org", id);
        let counts: Vec<u32> = (events.await.unwrap().into_iter())
            .filter_map(|e| match e.event_type {
                IncidentEventType::Alert { count, .. } => Some(count),
                _ => None,
            })
            .collect();
        (count, counts.iter().sum(), counts.len())
    }

    #[tokio::test]
    async fn correlation_candidates_project_all_unresolved_rows_in_newest_first_order() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE alert_incidents (id TEXT, org_id TEXT, status TEXT, group_values TEXT, created_at BIGINT, first_alert_at BIGINT)",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            r#"INSERT INTO alert_incidents VALUES
                ('old', 'acme', 'open', '{"ns":"prod"}', 1, 10),
                ('resolved', 'acme', 'resolved', '{}', 5, 50),
                ('other', 'other', 'open', '{}', 6, 60),
                ('conflict', 'acme', 'open', '{"ns":"dev"}', 4, 40),
                ('acknowledged', 'acme', 'acknowledged', '{"ns":"prod","db":"redis"}', 3, 30),
                ('empty', 'acme', 'open', '{}', 2, 20)"#,
        )
        .await
        .unwrap();

        let candidates = find_correlation_candidates_with(&db, "acme", CaseFilter::All)
            .await
            .unwrap();
        assert_eq!(
            candidates
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>(),
            ["conflict", "acknowledged", "empty", "old"]
        );
        assert_eq!(candidates[0].group_values, serde_json::json!({"ns": "dev"}));
        assert_eq!(candidates[2].group_values, serde_json::json!({}));
        assert_eq!(candidates[2].first_alert_at, 20);
        assert!(
            find_correlation_candidates_with(&db, "absent", CaseFilter::All)
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn every_lookup_keeps_cases_and_ops_incidents_apart() {
        use std::collections::BTreeSet;

        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let links = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&links)).await.unwrap();
        let mut ids = HashMap::new();
        for (kind, case_historical) in [("case", Some(false)), ("ops", None)] {
            let row = new_incident(
                "acme",
                "P2",
                serde_json::json!({}),
                "AlertId",
                (1, 1),
                None,
                None,
                case_historical,
            );
            let row = row.insert(&db).await.unwrap();
            alert_incident_alerts::ActiveModel {
                row_labels: Set(None),
                incident_id: Set(row.id.clone()),
                alert_id: Set("a1".to_string()),
                alert_fired_at: Set(1),
                alert_name: Set("a1".to_string()),
                alert_kind: Set("internal".to_string()),
                correlation_reason: Set(None),
                created_at: Set(1),
                resolved_at: Set(None),
                labels: Set(None),
                severity: Set(None),
            }
            .insert(&db)
            .await
            .unwrap();
            ids.insert(kind, row.id);
        }

        for (cases, kinds) in [
            (CaseFilter::All, &["case", "ops"][..]),
            (CaseFilter::OnlyCases, &["case"]),
            (CaseFilter::NoCases, &["ops"]),
        ] {
            let want: BTreeSet<String> = kinds.iter().map(|k| ids[k].clone()).collect();
            let candidates = find_correlation_candidates_with(&db, "acme", cases).await;
            let candidates = candidates.unwrap().into_iter().map(|c| c.id).collect();
            assert_eq!(want, candidates, "{cases:?}");
            let by_alert = find_open_incidents_by_alert_id_with(&db, "acme", "a1", cases).await;
            let by_alert = by_alert.unwrap().into_iter().map(|c| c.id).collect();
            assert_eq!(want, by_alert, "{cases:?}");
            let one = find_open_incident_by_alert_id_with(&db, "acme", "a1", cases).await;
            assert!(want.contains(&one.unwrap().unwrap().id), "{cases:?}");
            let one = find_open_incident_containing_alert_with(&db, "acme", "a1", cases).await;
            assert!(want.contains(&one.unwrap().unwrap().id), "{cases:?}");
            let many = HashMap::from([("a1".to_string(), cases)]);
            let many = find_open_incidents_containing_alerts_with(&db, "acme", &many).await;
            assert!(want.contains(&many.unwrap()["a1"].id), "{cases:?}");
        }
        let firing_and = async |named: &str, at: i64| {
            let firing = open_incidents_firing_with(&db, "acme", "a1", named, at).await;
            BTreeSet::from_iter(firing.unwrap())
        };
        let firing = async |at: i64| firing_and("", at).await;
        let (case, ops) = ((ids["case"].clone(), true), (ids["ops"].clone(), false));
        let both = [case.clone(), ops.clone()].into();
        assert_eq!(firing(1).await, both, "both kinds");
        assert_eq!(firing(0).await, [].into(), "a firing begun later");
        alert_incident_alerts::Entity::update_many()
            .col_expr(
                alert_incident_alerts::Column::ResolvedAt,
                Expr::value(Some(2i64)),
            )
            .filter(alert_incident_alerts::Column::IncidentId.eq(&ids["ops"]))
            .exec(&db)
            .await
            .unwrap();
        assert_eq!(firing(1).await, [case].into(), "a recovered firing");
        assert_eq!(firing(2).await, both, "recovered just now");
        update_status_with(&db, "acme", &ids["ops"], "resolved")
            .await
            .unwrap();
        assert_eq!(firing(2).await, both, "settled just now");
        let named = firing_and(&ops.0, 0).await;
        assert_eq!(named, [ops].into(), "the named incident, firing or not");
    }

    #[tokio::test]
    async fn open_security_cases_are_this_orgs_unresolved_cases_read_by_the_unresolved_index() {
        let db = incidents_db().await;
        crate::table::migration::create_alert_incidents_unresolved_index_for_test(&db)
            .await
            .unwrap();
        // (row, org, a security case, resolved, listed)
        let rows = [
            ("open case", "acme", true, false, true),
            ("resolved case", "acme", true, true, false),
            ("another org's case", "other", true, false, false),
            ("ops incident", "acme", false, false, false),
        ];
        let mut ids = Vec::new();
        for (row, org, case, resolved, want) in rows {
            let gv = serde_json::json!({"security_ip": "10.0.0.1"});
            let model = new_incident(
                org,
                "P2",
                gv,
                "AlertId",
                (1, 2),
                None,
                None,
                case.then_some(false),
            );
            let model = model.insert(&db).await.unwrap();
            if resolved {
                update_status_with(&db, org, &model.id, "resolved")
                    .await
                    .unwrap();
            }
            ids.push((row, model.id, want));
        }
        let open = open_security_cases_with(&db, "acme").await.unwrap();
        for (row, id, want) in &ids {
            assert_eq!(open.iter().any(|c| &c.id == id), *want, "{row}");
        }
        // A failed read is an error, never an empty list the detail would show as no related cases.
        let unreadable = Database::connect("sqlite::memory:").await.unwrap();
        assert!(open_security_cases_with(&unreadable, "acme").await.is_err());
        assert_eq!(open.len(), 1);
        assert_eq!(
            (
                open[0].severity.as_str(),
                open[0].last_alert_at,
                &open[0].group_values
            ),
            ("P2", 2, &serde_json::json!({"security_ip": "10.0.0.1"}))
        );

        let mut stmt = open_security_cases_query("acme").build(db.get_database_backend());
        stmt.sql = format!("EXPLAIN QUERY PLAN {}", stmt.sql);
        let plan = db.query_all(stmt).await.unwrap();
        let plan: Vec<String> = plan
            .iter()
            .map(|r| r.try_get("", "detail").unwrap())
            .collect();
        assert!(
            plan.join("\n")
                .contains("USING INDEX alert_incidents_unresolved_last_alert_idx"),
            "{plan:?}"
        );
    }

    #[tokio::test]
    async fn correlation_candidates_propagate_database_errors() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        assert!(matches!(
            find_correlation_candidates_with(&db, "acme", CaseFilter::All).await,
            Err(Error::DbError(DbError::SeaORMError(_)))
        ));
    }

    #[test]
    fn correlation_candidates_select_only_id_dimensions_and_start_without_json_predicates() {
        use sea_orm::{DbBackend, QueryTrait};

        for backend in [DbBackend::Sqlite, DbBackend::Postgres] {
            let stmt = correlation_candidates_query("acme", CaseFilter::All).build(backend);
            assert!(
                stmt.sql.starts_with(
                    r#"SELECT "alert_incidents"."id", "alert_incidents"."group_values", "alert_incidents"."first_alert_at" FROM "alert_incidents" WHERE "#
                ),
                "{}",
                stmt.sql
            );
            assert!(stmt.sql.contains(r#""org_id" = "#), "{}", stmt.sql);
            assert!(stmt.sql.contains(r#""status" <> "#), "{}", stmt.sql);
            assert!(
                stmt.sql
                    .ends_with(r#"ORDER BY "alert_incidents"."created_at" DESC"#),
                "{}",
                stmt.sql
            );
            assert!(!stmt.sql.contains("LIMIT"), "{}", stmt.sql);
            assert!(!stmt.sql.contains("json"), "{}", stmt.sql);
            assert!(!stmt.sql.contains("@>"), "{}", stmt.sql);
            assert!(!stmt.sql.contains("<@"), "{}", stmt.sql);
            assert_eq!(stmt.values.unwrap().0, ["acme".into(), "resolved".into()]);
        }
    }

    #[tokio::test]
    async fn a_case_search_filters_on_the_database_side() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let open = alert_fired_into(&db, "siem-1", "open", 10).await;
        let closed = alert_fired_into(&db, "siem-2", "resolved", 20).await;
        alert_fired_into(&db, "gc-pause", "open", 30).await;
        let ids =
            |rows: Vec<alert_incidents::Model>| rows.into_iter().map(|r| r.id).collect::<Vec<_>>();

        let all = search_security_cases_with(&db, "acme", &CaseSearch::default(), 10)
            .await
            .unwrap();
        assert_eq!(ids(all), [closed.clone(), open.clone()]);
        let only_open = CaseSearch {
            statuses: vec!["open".to_string()],
            ..Default::default()
        };
        let found = search_security_cases_with(&db, "acme", &only_open, 10)
            .await
            .unwrap();
        assert_eq!(ids(found), std::slice::from_ref(&open));
        let by_detection = CaseSearch {
            alert_ids: vec!["siem-2".to_string(), "no-such-detection".to_string()],
            assignee: Some(None),
            ..Default::default()
        };
        let found = search_security_cases_with(&db, "acme", &by_detection, 10)
            .await
            .unwrap();
        assert_eq!(ids(found), [closed]);
        let capped = search_security_cases_with(&db, "acme", &CaseSearch::default(), 1)
            .await
            .unwrap();
        assert_eq!(capped.len(), 1);
        assert!(
            search_security_cases_with(&db, "other", &CaseSearch::default(), 10)
                .await
                .unwrap()
                .is_empty()
        );
    }

    /// Stores the count a firing's link adds, as [`link_alert`] does.
    async fn counted_once(db: &DatabaseConnection, id: &str) {
        let row = alert_incidents::Entity::find_by_id(id.to_string())
            .one(db)
            .await
            .unwrap()
            .unwrap();
        let mut active: alert_incidents::ActiveModel = row.into();
        active.alert_count = Set(1);
        active.update(db).await.unwrap();
    }

    #[tokio::test]
    async fn merging_moves_the_firings_closes_the_sources_and_raises_the_target() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let target = alert_fired_into(&db, "siem-1", "open", 50).await;
        let source = alert_fired_into(&db, "siem-2", "open", 10).await;
        let done = alert_fired_into(&db, "siem-3", "resolved", 70).await;
        for id in [&target, &source, &done] {
            counted_once(&db, id).await;
        }
        let row = |id: String| {
            let db = &db;
            async move {
                alert_incidents::Entity::find_by_id(id)
                    .one(db)
                    .await
                    .unwrap()
                    .unwrap()
            }
        };

        let closed = merge_cases_with(
            &db,
            "acme",
            &target,
            &[source.clone(), done.clone()],
            Some("P1"),
        )
        .await
        .unwrap()
        .closed;
        assert_eq!(closed, std::slice::from_ref(&source));
        let merged = row(target.clone()).await;
        assert_eq!((merged.first_alert_at, merged.last_alert_at), (10, 70));
        assert_eq!(merged.severity, "P1");
        assert_eq!(merged.status, "open");
        let source_row = row(source.clone()).await;
        assert_eq!(source_row.status, "resolved");
        assert!(source_row.resolved_at.is_some());
        let links = alert_incident_alerts::Entity::find()
            .filter(alert_incident_alerts::Column::IncidentId.eq(target.as_str()))
            .count(&db)
            .await
            .unwrap();
        assert_eq!(links, 3);
        let left = alert_incident_alerts::Entity::find()
            .filter(alert_incident_alerts::Column::IncidentId.is_in([source.clone(), done]))
            .count(&db)
            .await
            .unwrap();
        assert_eq!(left, 0);
        assert_eq!(merged.alert_count, 3);
    }

    #[tokio::test]
    async fn a_merge_keeps_what_the_locked_sources_name_in_its_transaction() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let target = alert_fired_into(&db, "siem-1", "open", 50).await;
        let source = alert_fired_into(&db, "siem-2", "open", 10).await;
        let named = |id: &str, host: &str| {
            let (db, id, host) = (&db, id.to_string(), host.to_string());
            async move {
                let row = alert_incidents::Entity::find_by_id(id).one(db).await;
                let mut active: alert_incidents::ActiveModel = row.unwrap().unwrap().into();
                active.group_values = Set(serde_json::json!({ "host": host }));
                active.update(db).await.unwrap();
            }
        };
        named(&target, "host-1").await;
        // Written after the handler read the source, as a firing joining it would.
        named(&source, "host-3").await;
        let mut seen = Vec::new();
        merge_cases_absorbing_with(
            &db,
            "acme",
            &target,
            std::slice::from_ref(&source),
            None,
            |into, from| {
                seen.push(from["host"].clone());
                into["also"] = from["host"].clone();
            },
        )
        .await
        .unwrap();
        assert_eq!(seen, [serde_json::json!("host-3")]);
        let merged = alert_incidents::Entity::find_by_id(target)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            merged.group_values,
            serde_json::json!({"host": "host-1", "also": "host-3"})
        );
    }

    #[tokio::test]
    async fn merging_cases_split_from_one_firing_keeps_every_cases_count() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let target = alert_fired_into(&db, "siem-kerberos", "open", 50).await;
        counted_once(&db, &target).await;
        let mut sources = Vec::new();
        for _ in 0..7 {
            let source = alert_fired_into(&db, "siem-kerberos", "open", 50).await;
            counted_once(&db, &source).await;
            sources.push(source);
        }
        merge_cases_with(&db, "acme", &target, &sources, None)
            .await
            .unwrap();
        let merged = alert_incidents::Entity::find_by_id(target.clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            merged.alert_count, 8,
            "eight cases of one firing are eight alerts"
        );
        let links = alert_incident_alerts::Entity::find()
            .filter(alert_incident_alerts::Column::IncidentId.eq(target.as_str()))
            .count(&db)
            .await
            .unwrap();
        assert_eq!(links, 1);
    }

    #[tokio::test]
    async fn a_merge_keeps_the_most_severe_priority() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let target = alert_fired_into(&db, "siem-lsass", "open", 50).await;
        let source = alert_fired_into(&db, "siem-mimikatz", "open", 10).await;
        for (id, severity) in [(&target, "P3"), (&source, "P1")] {
            alert_incidents::Entity::update_many()
                .col_expr(alert_incidents::Column::Severity, Expr::value(severity))
                .filter(alert_incidents::Column::Id.eq(id.as_str()))
                .exec(&db)
                .await
                .unwrap();
        }
        merge_cases_with(&db, "acme", &target, std::slice::from_ref(&source), None)
            .await
            .unwrap();
        let merged = get_with(&db, "acme", &target).await.unwrap().unwrap();
        assert_eq!(merged.severity, "P1", "the absorbed P1 is not lost");
        let third = alert_fired_into(&db, "siem-dcsync", "open", 60).await;
        merge_cases_with(&db, "acme", &target, &[third], Some("P4"))
            .await
            .unwrap();
        let merged = get_with(&db, "acme", &target).await.unwrap().unwrap();
        assert_eq!(merged.severity, "P1");
    }

    #[tokio::test]
    async fn a_merge_verdict_leaves_an_analysts_later_close_alone() {
        use config::meta::alerts::incidents::CaseVerdict;

        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let target = alert_fired_into(&db, "siem-lsass", "open", 50).await;
        let source = alert_fired_into(&db, "siem-mimikatz", "open", 10).await;
        let merged = merge_cases_with(&db, "acme", &target, std::slice::from_ref(&source), None)
            .await
            .unwrap();
        assert_eq!(merged.closed, std::slice::from_ref(&source));
        update_status_with(&db, "acme", &source, "open")
            .await
            .unwrap();
        tokio::time::sleep(std::time::Duration::from_millis(2)).await;
        let analyst = update_status_with(&db, "acme", &source, "resolved")
            .await
            .unwrap()
            .resolved_at
            .unwrap();
        let verdict =
            |at, who, verdict| record_verdict_with(&db, "acme", &source, at, who, verdict, "");
        assert!(
            verdict(analyst, "a@acme.io", CaseVerdict::FalsePositive)
                .await
                .unwrap()
        );
        assert!(
            !verdict(
                merged.resolved_at,
                "system@openobserve.ai",
                CaseVerdict::Duplicate
            )
            .await
            .unwrap()
        );
        let row = get_with(&db, "acme", &source).await.unwrap().unwrap();
        assert_eq!(row.verdict.as_deref(), Some("false_positive"));
    }

    #[tokio::test]
    async fn promoting_each_entity_of_a_roll_up_gives_each_case_only_its_own_firing() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let roll_up = alert_fired_into(&db, "siem-scan", "open", 10).await;
        alert_incident_alerts::Entity::update_many()
            .col_expr(
                alert_incident_alerts::Column::Labels,
                Expr::value(r#"{"host":"x"}"#),
            )
            .col_expr(alert_incident_alerts::Column::Severity, Expr::value("P1"))
            .exec(&db)
            .await
            .unwrap();
        alert_incident_alerts::ActiveModel {
            row_labels: Set(None),
            incident_id: Set(roll_up.clone()),
            alert_id: Set("siem-scan".to_string()),
            alert_fired_at: Set(11),
            alert_name: Set("siem-scan".to_string()),
            alert_kind: Set("alert".to_string()),
            correlation_reason: Set(None),
            created_at: Set(11),
            resolved_at: Set(None),
            labels: Set(Some(r#"{"host":"y"}"#.to_string())),
            severity: Set(None),
        }
        .insert(&db)
        .await
        .unwrap();
        let on_x = alert_fired_into(&db, "siem-dump", "open", 12).await;
        let on_y = alert_fired_into(&db, "siem-dump", "open", 13).await;
        let firings = |id: String| {
            let db = &db;
            async move {
                let mut at: Vec<i64> = alert_incident_alerts::Entity::find()
                    .filter(alert_incident_alerts::Column::IncidentId.eq(id.as_str()))
                    .filter(alert_incident_alerts::Column::AlertId.eq("siem-scan"))
                    .all(db)
                    .await
                    .unwrap()
                    .into_iter()
                    .map(|l| l.alert_fired_at)
                    .collect();
                at.sort_unstable();
                at
            }
        };
        let moved = move_entity_firings_with(
            &db,
            "acme",
            &on_x,
            &roll_up,
            &[("siem-scan".to_string(), 10)],
            "entity",
            |_| false,
        )
        .await
        .unwrap();
        assert_eq!(moved, 1);
        assert_eq!(firings(on_x.clone()).await, [10]);
        assert_eq!(
            firings(roll_up.clone()).await,
            [11],
            "x's firing left the roll-up"
        );
        let x = get_with(&db, "acme", &on_x).await.unwrap().unwrap();
        assert_eq!(x.severity, "P1", "the moved firing's priority");
        merge_cases_with(&db, "acme", &on_y, std::slice::from_ref(&roll_up), None)
            .await
            .unwrap();
        assert_eq!(firings(on_y).await, [11], "only y's evidence belongs on y");
    }

    #[tokio::test]
    async fn a_failed_merge_changes_nothing() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let target = alert_fired_into(&db, "siem-1", "open", 50).await;
        let source = alert_fired_into(&db, "siem-2", "open", 10).await;

        let missing = "no-such-case".to_string();
        assert!(
            merge_cases_with(&db, "acme", &target, &[source.clone(), missing], Some("P1"))
                .await
                .is_err()
        );
        let source_row = alert_incidents::Entity::find_by_id(source.clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            source_row.status, "open",
            "the first source's close rolled back"
        );
        let target_row = alert_incidents::Entity::find_by_id(target.clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_ne!(target_row.severity, "P1");
        let left = alert_incident_alerts::Entity::find()
            .filter(alert_incident_alerts::Column::IncidentId.eq(source.as_str()))
            .count(&db)
            .await
            .unwrap();
        assert_eq!(left, 1, "the first source's firings rolled back");
        assert!(
            merge_cases_with(&db, "other", &target, &[source], None)
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn the_stale_sweep_leaves_security_cases_to_their_own_org_scope() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let case = alert_fired_into(&db, "siem-1", "open", 1).await;
        let ops = alert_fired_into(&db, "gc-pause", "open", 1).await;
        let resolved_ids = |resolved: Vec<AutoResolved>| {
            resolved
                .into_iter()
                .map(|r| r.incident_id)
                .collect::<Vec<_>>()
        };

        let later = chrono::Utc::now().timestamp_micros() + 1;

        let (_, resolved) = auto_resolve_stale_with(&db, 10, 10, StaleScope::Ops)
            .await
            .unwrap();
        assert_eq!(resolved_ids(resolved), [ops]);
        let (count, _) =
            auto_resolve_stale_with(&db, later, later, StaleScope::OrgCases("other", &|_| true))
                .await
                .unwrap();
        assert_eq!(count, 0);
        let (_, resolved) =
            auto_resolve_stale_with(&db, later, later, StaleScope::OrgCases("acme", &|_| true))
                .await
                .unwrap();
        assert_eq!(resolved_ids(resolved), [case]);
    }

    #[tokio::test]
    async fn the_stale_sweep_pages_past_a_full_page_of_cases() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        for _ in 0..501 {
            alert_fired_into(&db, "siem-7", "open", 1).await;
        }
        let ops = alert_fired_into(&db, "gc-pause", "open", 1).await;

        let (count, resolved) = auto_resolve_stale_with(&db, 10, 10, StaleScope::Ops)
            .await
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(resolved[0].incident_id, ops);
        let later = chrono::Utc::now().timestamp_micros() + 1;
        let (count, _) =
            auto_resolve_stale_with(&db, later, later, StaleScope::OrgCases("acme", &|_| true))
                .await
                .unwrap();
        assert_eq!(count, 501);
    }

    #[tokio::test]
    async fn a_case_opened_from_an_old_event_is_not_stale_until_it_idles() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let opened_at = chrono::Utc::now().timestamp_micros();
        let case = alert_fired_into(&db, "siem-1", "open", 1).await;
        let ops = alert_fired_into(&db, "gc-pause", "open", 1).await;
        let resolved_ids = |resolved: Vec<AutoResolved>| {
            resolved
                .into_iter()
                .map(|r| r.incident_id)
                .collect::<Vec<_>>()
        };

        let cutoff = opened_at - 1;
        let (count, _) =
            auto_resolve_stale_with(&db, cutoff, cutoff, StaleScope::OrgCases("acme", &|_| true))
                .await
                .unwrap();
        assert_eq!(
            count, 0,
            "a case opened just now on a day-old event stays open"
        );
        let (_, resolved) = auto_resolve_stale_with(&db, cutoff, cutoff, StaleScope::Ops)
            .await
            .unwrap();
        assert_eq!(
            resolved_ids(resolved),
            [ops],
            "an ops incident still ages by its last alert alone"
        );

        let idle = chrono::Utc::now().timestamp_micros() + 1;
        let (_, resolved) =
            auto_resolve_stale_with(&db, idle, idle, StaleScope::OrgCases("acme", &|_| true))
                .await
                .unwrap();
        assert_eq!(resolved_ids(resolved), [case]);
    }

    #[tokio::test]
    async fn the_case_sweep_spares_owned_urgent_or_commented_cases_and_resolves_each_once() {
        use config::meta::alerts::incidents::{IncidentEvent, IncidentEventType, IncidentSeverity};

        use crate::table::entity::incident_events;

        let closes = |p: Option<IncidentSeverity>| {
            matches!(p, None | Some(IncidentSeverity::P3 | IncidentSeverity::P4))
        };
        // (row, security case, severity, assignee, status, comment author, resolved by the sweep)
        let rows = [
            ("quiet P4 case", true, "P4", None, "open", None, true),
            ("P2 case", true, "P2", None, "open", None, false),
            (
                "assigned case",
                true,
                "P4",
                Some("a@acme.io"),
                "open",
                None,
                false,
            ),
            (
                "acknowledged case",
                true,
                "P3",
                None,
                "acknowledged",
                None,
                false,
            ),
            (
                "commented case",
                true,
                "P4",
                None,
                "open",
                Some("a@acme.io"),
                false,
            ),
            (
                "system-noted case",
                true,
                "P4",
                None,
                "open",
                Some(super::super::incident_events::SYSTEM_COMMENTER),
                true,
            ),
            (
                "assigned ops",
                false,
                "P2",
                Some("a@acme.io"),
                "open",
                None,
                true,
            ),
            (
                "acknowledged ops",
                false,
                "P1",
                None,
                "acknowledged",
                None,
                true,
            ),
            (
                "commented ops",
                false,
                "P3",
                None,
                "open",
                Some("a@acme.io"),
                true,
            ),
        ];
        for (name, db, schema) in kind_backends().await {
            let backend = db.get_database_backend();
            let mut stmt = Schema::new(backend).create_table_from_entity(incident_events::Entity);
            db.execute(backend.build(stmt.if_not_exists()))
                .await
                .unwrap();
            let mut labels = HashMap::new();
            for (row, case, severity, assignee, status, commenter, _) in rows {
                let span = (1, 1);
                let gv = serde_json::json!({ "row": row });
                let mut incident = new_incident(
                    "acme",
                    severity,
                    gv,
                    "service",
                    span,
                    None,
                    None,
                    case.then_some(false),
                );
                incident.status = Set(status.to_string());
                incident.assigned_to = Set(assignee.map(str::to_string));
                let incident = incident.insert(&db).await.unwrap();
                if let Some(author) = commenter {
                    incident_events::ActiveModel {
                        org_id: Set("acme".to_string()),
                        incident_id: Set(incident.id.clone()),
                        events: Set(serde_json::json!([IncidentEvent::comment(
                            author, "looking"
                        )])),
                    }
                    .insert(&db)
                    .await
                    .unwrap();
                }
                labels.insert(incident.id, row);
            }
            let later = chrono::Utc::now().timestamp_micros() + 1;
            let mut resolved = Vec::new();
            for scope in [StaleScope::OrgCases("acme", &closes), StaleScope::Ops] {
                let (_, swept) = auto_resolve_stale_with(&db, later, later, scope)
                    .await
                    .unwrap();
                resolved.extend(swept.into_iter().map(|r| labels[&r.incident_id]));
            }
            resolved.sort_unstable();
            let mut expected: Vec<&str> = rows.iter().filter(|r| r.6).map(|r| r.0).collect();
            expected.sort_unstable();
            assert_eq!(resolved, expected, "{name}");

            for scope in [StaleScope::OrgCases("acme", &closes), StaleScope::Ops] {
                let (count, _) = auto_resolve_stale_with(&db, later, later, scope)
                    .await
                    .unwrap();
                assert_eq!(count, 0, "{name}: a second sweep resolves nothing again");
            }
            let quiet = labels
                .iter()
                .find(|(_, row)| **row == "quiet P4 case")
                .unwrap()
                .0;
            let closed = crate::table::incident_events::get_with(&db, "acme", quiet)
                .await
                .unwrap();
            assert!(
                matches!(
                    &closed[..],
                    [
                        IncidentEvent {
                            event_type: IncidentEventType::Resolved {
                                reason: Some(_),
                                ..
                            },
                            ..
                        },
                        IncidentEvent {
                            event_type: IncidentEventType::Verdict { .. },
                            ..
                        },
                    ]
                ),
                "{name}: the close and its verdict commit with it: {closed:?}"
            );
            let read = alert_incidents::Entity::find_by_id(quiet.clone())
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(read.verdict.as_deref(), Some("undetermined"), "{name}");
            assert_eq!(
                read.resolved_by.as_deref(),
                Some(config::meta::alerts::incidents::SYSTEM_USER_EMAIL),
                "{name}"
            );
            let stale = |scope| StaleRow {
                cutoff: later,
                scope: stale_scope_condition(later, scope),
                security_case: matches!(scope, StaleScope::OrgCases(..)),
            };
            let case_scope = stale(StaleScope::OrgCases("acme", &closes));
            assert!(
                !resolve_stale(&db, &read, &case_scope, later).await.unwrap(),
                "{name}: a sweep that read the case before another resolved it reports nothing"
            );
            changed_after_the_read(&db, &closes, later, name).await;
            drop_kind_schema(schema).await;
        }
    }

    /// A sweep reads an idle incident, then a firing, owner, ack, priority or comment lands
    /// before its write; the write leaves the incident open.
    async fn changed_after_the_read(
        db: &DatabaseConnection,
        closes: &CaseCloses,
        later: i64,
        backend: &str,
    ) {
        use config::meta::alerts::incidents::IncidentEvent;

        use crate::table::entity::incident_events;

        let after = later + 1_000;
        // (change, security case)
        for (change, case) in [
            ("firing", true),
            ("assigned", true),
            ("acknowledged", true),
            ("raised to P2", true),
            ("commented", true),
            ("firing", false),
        ] {
            let read = new_incident(
                "acme",
                "P4",
                serde_json::json!({ "change": change }),
                "service",
                (1, 1),
                None,
                None,
                case.then_some(false),
            )
            .insert(db)
            .await
            .unwrap();
            let mut active: alert_incidents::ActiveModel = read.clone().into();
            match change {
                "firing" => {
                    active.last_alert_at = Set(after);
                    active.updated_at = Set(after);
                }
                "assigned" => active.assigned_to = Set(Some("a@acme.io".to_string())),
                "acknowledged" => active.status = Set("acknowledged".to_string()),
                "raised to P2" => active.severity = Set("P2".to_string()),
                _ => {
                    incident_events::ActiveModel {
                        org_id: Set("acme".to_string()),
                        incident_id: Set(read.id.clone()),
                        events: Set(serde_json::json!([IncidentEvent::comment(
                            "a@acme.io",
                            "mine"
                        )])),
                    }
                    .insert(db)
                    .await
                    .unwrap();
                }
            }
            if change != "commented" {
                active.update(db).await.unwrap();
            }
            let scope = if case {
                StaleScope::OrgCases("acme", closes)
            } else {
                StaleScope::Ops
            };
            let stale = StaleRow {
                cutoff: later,
                scope: stale_scope_condition(later, scope),
                security_case: case,
            };
            assert!(
                !resolve_stale(db, &read, &stale, later).await.unwrap(),
                "{backend}: {change} (case {case}) after the read keeps it open"
            );
            let row = alert_incidents::Entity::find_by_id(read.id)
                .one(db)
                .await
                .unwrap()
                .unwrap();
            assert_ne!(row.status, "resolved", "{backend}: {change}");
        }
    }

    #[tokio::test]
    async fn the_stale_sweep_keeps_an_incident_while_an_autoobserve_firing_is_unrecovered() {
        use crate::table::entity::incident_events;

        // (row, links as (kind, recovered at), resolved)
        type Links = &'static [(&'static str, Option<i64>)];
        let rows: [(&str, Links, bool); 3] = [
            (
                "open finding",
                &[
                    ("autoobserve", Some(5)),
                    ("autoobserve", None),
                    ("internal", Some(5)),
                ],
                false,
            ),
            ("ordinary alerts only", &[("internal", None)], true),
            (
                "findings all recovered",
                &[("autoobserve", Some(5)), ("internal", None)],
                true,
            ),
        ];
        for (name, db, schema) in kind_backends().await {
            let backend = db.get_database_backend();
            let mut stmt = Schema::new(backend).create_table_from_entity(incident_events::Entity);
            db.execute(backend.build(stmt.if_not_exists()))
                .await
                .unwrap();
            let mut labels = HashMap::new();
            for (row, links, _) in rows {
                let id = incident_at(&db, "acme", 1).await;
                for (n, (kind, recovered_at)) in (1..).zip(links) {
                    link_at(&db, &id, &format!("{kind}:{n}"), kind, n).await;
                    alert_incident_alerts::Entity::update_many()
                        .col_expr(
                            alert_incident_alerts::Column::ResolvedAt,
                            Expr::value(*recovered_at),
                        )
                        .filter(alert_incident_alerts::Column::IncidentId.eq(id.as_str()))
                        .filter(alert_incident_alerts::Column::AlertFiredAt.eq(n))
                        .exec(&db)
                        .await
                        .unwrap();
                }
                labels.insert(id, row);
            }
            let later = chrono::Utc::now().timestamp_micros() + 1;
            let (_, swept) = auto_resolve_stale_with(&db, later, later, StaleScope::Ops)
                .await
                .unwrap();
            let mut resolved: Vec<&str> = swept.iter().map(|r| labels[&r.incident_id]).collect();
            resolved.sort_unstable();
            let mut expected: Vec<&str> = rows.iter().filter(|r| r.2).map(|r| r.0).collect();
            expected.sort_unstable();
            assert_eq!(resolved, expected, "{name}");

            // The write tests the firing again, so one landing after the sweep's read keeps it.
            let kept = labels
                .iter()
                .find(|(_, row)| **row == "open finding")
                .unwrap()
                .0;
            let read = alert_incidents::Entity::find_by_id(kept.clone())
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            let stale = StaleRow {
                cutoff: later,
                scope: stale_scope_condition(later, StaleScope::Ops),
                security_case: false,
            };
            assert!(
                !resolve_stale(&db, &read, &stale, later).await.unwrap(),
                "{name}"
            );
            if let Some(schema) = schema.as_deref() {
                a_join_holding_the_row_keeps_it_open(&db, schema, later).await;
            }
            drop_kind_schema(schema).await;
        }
    }

    /// PostgreSQL only: a join holds the incident row while its firing is uncommitted when the
    /// sweep writes; the sweep waits for it and then sees the firing.
    async fn a_join_holding_the_row_keeps_it_open(
        db: &DatabaseConnection,
        schema: &str,
        later: i64,
    ) {
        use sea_orm::{ConnectOptions, Statement};

        let id = incident_at(db, "acme", 1).await;
        let read = alert_incidents::Entity::find_by_id(id.clone())
            .one(db)
            .await
            .unwrap()
            .unwrap();
        let mut options = ConnectOptions::new(std::env::var("ZO_META_POSTGRES_DSN").unwrap());
        // One connection holds the join, the other watches the sweep wait.
        options
            .max_connections(2)
            .set_schema_search_path(schema.to_string());
        let peer = Database::connect(options).await.unwrap();
        let join = peer.begin().await.unwrap();
        let _: Option<String> = alert_incidents::Entity::find_by_id(id.clone())
            .select_only()
            .column(alert_incidents::Column::Id)
            .lock(LockType::Update)
            .into_tuple()
            .one(&join)
            .await
            .unwrap();
        link_at_with(&join, &id, "autoobserve:late", "autoobserve", 2).await;
        let backend = db.get_database_backend();
        let pid: i32 = db
            .query_one(Statement::from_string(
                backend,
                "SELECT pg_backend_pid() AS pid",
            ))
            .await
            .unwrap()
            .unwrap()
            .try_get("", "pid")
            .unwrap();
        let waiting =
            format!("SELECT count(*) AS n FROM pg_locks WHERE pid = {pid} AND NOT granted");
        let commit = async {
            for _ in 0..400 {
                let row = peer
                    .query_one(Statement::from_string(backend, waiting.clone()))
                    .await
                    .unwrap()
                    .unwrap();
                if row.try_get::<i64>("", "n").unwrap() > 0 {
                    return join.commit().await.unwrap();
                }
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
            panic!("the sweep never waited on the joined incident's row");
        };
        let stale = StaleRow {
            cutoff: later,
            scope: stale_scope_condition(later, StaleScope::Ops),
            security_case: false,
        };
        let (swept, ()) = tokio::join!(resolve_stale(db, &read, &stale, later), commit);
        assert!(
            !swept.unwrap(),
            "a firing joined under the row lock keeps it open"
        );
    }

    /// Postgres first when `ZO_META_POSTGRES_DSN` is set, so a failure names it; then SQLite.
    async fn kind_backends() -> Vec<(&'static str, DatabaseConnection, Option<String>)> {
        let sqlite = incidents_db().await;
        let backend = sqlite.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        sqlite.execute(backend.build(&stmt)).await.unwrap();
        let mut out = vec![("sqlite", sqlite, None)];
        let dsn = std::env::var("ZO_META_POSTGRES_DSN").unwrap_or_default();
        // The SQLite lane sets the variable empty rather than unsetting it.
        if dsn.trim().is_empty() {
            return out;
        }
        let schema = format!("aik_test_{}", config::ider::generate().to_ascii_lowercase());
        let admin = Database::connect(&dsn).await.unwrap();
        admin
            .execute_unprepared(&format!(r#"CREATE SCHEMA "{schema}""#))
            .await
            .unwrap();
        let mut options = sea_orm::ConnectOptions::new(dsn);
        options
            .max_connections(1)
            .set_schema_search_path(schema.clone());
        let pg = Database::connect(options).await.unwrap();
        let backend = pg.get_database_backend();
        for stmt in [
            Schema::new(backend).create_table_from_entity(alert_incidents::Entity),
            Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity),
        ] {
            pg.execute(backend.build(&stmt)).await.unwrap();
        }
        out.insert(0, ("postgres", pg, Some(schema)));
        out
    }

    async fn drop_kind_schema(schema: Option<String>) {
        let Some(schema) = schema else {
            return;
        };
        let admin = Database::connect(std::env::var("ZO_META_POSTGRES_DSN").unwrap())
            .await
            .unwrap();
        admin
            .execute_unprepared(&format!(r#"DROP SCHEMA "{schema}" CASCADE"#))
            .await
            .unwrap();
        println!("postgres arm ran");
    }

    async fn incident_at(db: &DatabaseConnection, org: &str, first_at: i64) -> String {
        new_incident(
            org,
            "P2",
            serde_json::json!({}),
            "AlertId",
            (first_at, first_at),
            None,
            None,
            None,
        )
        .insert(db)
        .await
        .unwrap()
        .id
    }

    async fn link_at(
        db: &DatabaseConnection,
        incident_id: &str,
        alert_id: &str,
        kind: &str,
        at: i64,
    ) {
        link_at_with(db, incident_id, alert_id, kind, at).await;
    }

    async fn link_at_with<C: ConnectionTrait>(
        db: &C,
        incident_id: &str,
        alert_id: &str,
        kind: &str,
        at: i64,
    ) {
        alert_incident_alerts::ActiveModel {
            row_labels: Set(None),
            incident_id: Set(incident_id.to_string()),
            alert_id: Set(alert_id.to_string()),
            alert_fired_at: Set(at),
            alert_name: Set(alert_id.to_string()),
            alert_kind: Set(kind.to_string()),
            correlation_reason: Set(None),
            created_at: Set(at),
            resolved_at: Set(None),
            labels: Set(None),
            severity: Set(None),
        }
        .insert(db)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn listing_by_alert_kind_keeps_only_that_kind_in_this_org_newest_first() {
        for (name, db, schema) in kind_backends().await {
            let older = incident_at(&db, "demo-org", 100).await;
            link_at(&db, &older, "autoobserve:a", "autoobserve", 100).await;
            let newer = incident_at(&db, "demo-org", 200).await;
            link_at(&db, &newer, "autoobserve:b", "autoobserve", 200).await;
            let alert = incident_at(&db, "demo-org", 300).await;
            link_at(&db, &alert, "alert-1", "internal", 300).await;
            let elsewhere = incident_at(&db, "other-org", 400).await;
            link_at(&db, &elsewhere, "autoobserve:c", "autoobserve", 400).await;

            let ids = |rows: &[(alert_incidents::Model, Vec<alert_incident_alerts::Model>)]| {
                rows.iter().map(|(i, _)| i.id.clone()).collect::<Vec<_>>()
            };
            let (all, more) = list_by_alert_kind_with(&db, "demo-org", "autoobserve", None, 10, 0)
                .await
                .unwrap();
            assert_eq!(ids(&all), [newer.clone(), older.clone()], "{name}");
            assert!(!more, "{name}");
            assert!(
                all.iter()
                    .flat_map(|(_, l)| l)
                    .all(|l| l.alert_kind == "autoobserve"),
                "{name}"
            );
            let (first, more) = list_by_alert_kind_with(&db, "demo-org", "autoobserve", None, 1, 0)
                .await
                .unwrap();
            assert_eq!(ids(&first), std::slice::from_ref(&newer), "{name}");
            assert!(more, "{name}");
            let (second, more) =
                list_by_alert_kind_with(&db, "demo-org", "autoobserve", None, 1, 1)
                    .await
                    .unwrap();
            assert_eq!(ids(&second), std::slice::from_ref(&older), "{name}");
            assert!(!more, "{name}");
            let (none, _) = list_by_alert_kind_with(&db, "nobody", "autoobserve", None, 10, 0)
                .await
                .unwrap();
            assert!(none.is_empty(), "{name}");
            for (only, want) in [(&older, vec![older.clone()]), (&alert, vec![])] {
                let (one, more) =
                    list_by_alert_kind_with(&db, "demo-org", "autoobserve", Some(only), 10, 0)
                        .await
                        .unwrap();
                assert_eq!((ids(&one), more), (want, false), "{name}: {only}");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn an_incident_an_alert_joined_is_listed_once() {
        for (name, db, schema) in kind_backends().await {
            let id = incident_at(&db, "demo-org", 100).await;
            link_at(&db, &id, "autoobserve:a", "autoobserve", 100).await;
            link_at(&db, &id, "alert-1", "internal", 150).await;
            link_at(&db, &id, "autoobserve:a", "autoobserve", 200).await;
            let (rows, more) = list_by_alert_kind_with(&db, "demo-org", "autoobserve", None, 10, 0)
                .await
                .unwrap();
            assert_eq!(rows.len(), 1, "{name}: {rows:?}");
            assert!(!more, "{name}");
            let (incident, links) = &rows[0];
            assert_eq!(incident.id, id, "{name}");
            let held: Vec<_> = links
                .iter()
                .map(|l| (l.alert_id.as_str(), l.alert_kind.as_str(), l.alert_fired_at))
                .collect();
            assert_eq!(
                held,
                [
                    ("autoobserve:a", "autoobserve", 100),
                    ("autoobserve:a", "autoobserve", 200)
                ],
                "{name}: every autoobserve firing, oldest first"
            );
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn the_incidents_holding_an_alert_are_listed_once_in_id_order() {
        for (name, db, schema) in kind_backends().await {
            let first = incident_at(&db, "demo-org", 100).await;
            link_at(&db, &first, "autoobserve:a", "autoobserve", 100).await;
            link_at(&db, &first, "autoobserve:a", "autoobserve", 150).await;
            let second = incident_at(&db, "demo-org", 200).await;
            link_at(&db, &second, "autoobserve:a", "autoobserve", 200).await;
            let other = incident_at(&db, "demo-org", 300).await;
            link_at(&db, &other, "autoobserve:b", "autoobserve", 300).await;
            let elsewhere = incident_at(&db, "other-org", 400).await;
            link_at(&db, &elsewhere, "autoobserve:a", "autoobserve", 400).await;
            let mut expected = vec![first, second];
            expected.sort();
            let ids = incident_ids_for_alert_with(&db, "demo-org", "autoobserve:a")
                .await
                .unwrap();
            assert_eq!(ids, expected, "{name}");
            let none = incident_ids_for_alert_with(&db, "demo-org", "autoobserve:c")
                .await
                .unwrap();
            assert!(none.is_empty(), "{name}");
            drop_kind_schema(schema).await;
        }
    }

    const FIRST: FirstAlert<'static> = FirstAlert {
        row_labels: None,
        alert_id: "autoobserve:a",
        alert_name: "checkout (logs) stopped sending data",
        alert_kind: "autoobserve",
        correlation_reason: "alert_id",
        labels: None,
        severity: None,
    };

    async fn open_fixed(
        db: &DatabaseConnection,
        id: &str,
        alert: &FirstAlert<'_>,
        at: i64,
    ) -> Result<Opening, errors::Error> {
        create_with_first_alert_with(
            db,
            Some(id),
            "demo-org",
            "P2",
            serde_json::json!({"stream_name": "checkout"}),
            "AlertId",
            at,
            Some(alert.alert_name.to_string()),
            None,
            alert,
        )
        .await
    }

    #[tokio::test]
    async fn both_insert_paths_store_the_firings_row_labels() {
        let first = r#"{"sets":[{"chassis_id":"c2"}],"cut":false}"#;
        let later = r#"{"sets":[{"chassis_id":"c9"}],"cut":true}"#;
        for (name, db, schema) in kind_backends().await {
            let opened = FirstAlert {
                row_labels: Some(first),
                ..FIRST
            };
            open_fixed(&db, "inc-1", &opened, 100).await.unwrap();
            let again = FirstAlert {
                row_labels: Some(later),
                ..FIRST
            };
            link_alert(&db, "inc-1", &again, 200, None, true, None)
                .await
                .unwrap();
            link_alert(&db, "inc-1", &FIRST, 300, None, true, None)
                .await
                .unwrap();
            let stored: Vec<(i64, Option<String>)> = alert_incident_alerts::Entity::find()
                .filter(alert_incident_alerts::Column::IncidentId.eq("inc-1"))
                .order_by_asc(alert_incident_alerts::Column::AlertFiredAt)
                .all(&db)
                .await
                .unwrap()
                .into_iter()
                .map(|row| (row.alert_fired_at, row.row_labels))
                .collect();
            let want = [
                (100, Some(first.to_string())),
                (200, Some(later.to_string())),
                (300, None),
            ];
            assert_eq!(stored, want, "{name}");
            drop_kind_schema(schema).await;
        }
    }

    async fn org_counts(db: &DatabaseConnection, org: &str) -> (u64, u64) {
        let incidents = alert_incidents::Entity::find()
            .filter(alert_incidents::Column::OrgId.eq(org))
            .count(db)
            .await
            .unwrap();
        let ids = alert_incidents::Entity::find()
            .filter(alert_incidents::Column::OrgId.eq(org))
            .all(db)
            .await
            .unwrap()
            .into_iter()
            .map(|i| i.id);
        let links = alert_incident_alerts::Entity::find()
            .filter(alert_incident_alerts::Column::IncidentId.is_in(ids))
            .count(db)
            .await
            .unwrap();
        (incidents, links)
    }

    #[tokio::test]
    async fn a_firing_is_found_whatever_its_incidents_status_or_key_type() {
        for (name, db, schema) in kind_backends().await {
            let mut row = new_incident(
                "demo-org",
                "P2",
                serde_json::json!({}),
                "Primary",
                (100, 100),
                None,
                None,
                None,
            );
            row.status = Set("resolved".to_string());
            let id = row.insert(&db).await.unwrap().id;
            link_at(&db, &id, "autoobserve:a", "autoobserve", 100).await;
            let found = find_incident_with_firing_with(&db, "demo-org", "autoobserve:a", 100)
                .await
                .unwrap();
            assert_eq!(found.map(|i| i.id), Some(id), "{name}");
            for (org, alert, at) in [
                ("demo-org", "autoobserve:a", 200),
                ("demo-org", "autoobserve:b", 100),
                ("other-org", "autoobserve:a", 100),
            ] {
                let none = find_incident_with_firing_with(&db, org, alert, at)
                    .await
                    .unwrap();
                assert!(none.is_none(), "{name}: {org} {alert} {at}");
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_second_open_with_the_same_id_inserts_nothing() {
        for (name, db, schema) in kind_backends().await {
            let first = open_fixed(&db, "inc-fixed", &FIRST, 100).await.unwrap();
            let Opening::Opened(first) = first else {
                panic!("{name}: the first open writes the incident: {first:?}");
            };
            assert_eq!(
                (first.id.as_str(), first.alert_count),
                ("inc-fixed", 1),
                "{name}"
            );
            let again = open_fixed(&db, "inc-fixed", &FIRST, 200).await.unwrap();
            assert_eq!(again, Opening::IdTaken, "{name}: the id is taken");
            assert_eq!(org_counts(&db, "demo-org").await, (1, 1), "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_refused_first_firing_leaves_no_incident() {
        for (name, db, schema) in kind_backends().await {
            let refuse = match &schema {
                Some(s) => vec![
                    format!(
                        r#"CREATE FUNCTION "{s}".refuse_link() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.alert_id = 'FAIL' THEN RAISE EXCEPTION 'the test refused this link'; END IF; RETURN NEW; END $$"#
                    ),
                    format!(
                        r#"CREATE TRIGGER refuse_link BEFORE INSERT ON "{s}".alert_incident_alerts FOR EACH ROW EXECUTE FUNCTION "{s}".refuse_link()"#
                    ),
                ],
                None => vec![
                    "CREATE TRIGGER refuse_link BEFORE INSERT ON alert_incident_alerts \
                     WHEN NEW.alert_id = 'FAIL' BEGIN SELECT RAISE(ABORT, 'the test refused this link'); END"
                        .to_string(),
                ],
            };
            for sql in refuse {
                db.execute_unprepared(&sql).await.unwrap();
            }
            let refused = FirstAlert {
                alert_id: "FAIL",
                ..FIRST
            };
            assert!(
                open_fixed(&db, "inc-refused", &refused, 100).await.is_err(),
                "{name}"
            );
            assert_eq!(org_counts(&db, "demo-org").await, (0, 0), "{name}");
            drop_kind_schema(schema).await;
        }
    }

    /// A second pool on the test's Postgres schema, for a writer another transaction blocks.
    async fn second_connection(schema: &str) -> DatabaseConnection {
        let mut options =
            sea_orm::ConnectOptions::new(std::env::var("ZO_META_POSTGRES_DSN").unwrap());
        options
            .max_connections(1)
            .set_schema_search_path(schema.to_string());
        Database::connect(options).await.unwrap()
    }

    /// The onsets linked into `incident_id`, oldest first.
    async fn onsets_in(db: &DatabaseConnection, incident_id: &str) -> Vec<i64> {
        alert_incident_alerts::Entity::find()
            .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
            .order_by_asc(alert_incident_alerts::Column::AlertFiredAt)
            .all(db)
            .await
            .unwrap()
            .into_iter()
            .map(|l| l.alert_fired_at)
            .collect()
    }

    #[tokio::test]
    async fn a_finding_firing_is_placed_once_whichever_writer_comes_second() {
        for (name, db, schema) in kind_backends().await {
            let Opening::Opened(x) = open_fixed(&db, "inc-x", &FIRST, 100).await.unwrap() else {
                panic!("{name}: the first open writes the incident");
            };
            let joined = add_firing_once_with(&db, "demo-org", &x.id, &FIRST, 200)
                .await
                .unwrap();
            assert_eq!(
                joined,
                Joining::Joined {
                    new_alert_type: false
                },
                "{name}"
            );
            alert_incidents::Entity::update_many()
                .col_expr(alert_incidents::Column::Status, Expr::value("resolved"))
                .filter(alert_incidents::Column::Id.eq(&x.id))
                .exec(&db)
                .await
                .unwrap();
            let opened = open_fixed(&db, "inc-y", &FIRST, 200).await.unwrap();
            assert!(
                matches!(&opened, Opening::Held(h) if *h == x.id),
                "{name}: a resolved incident still holds its firing: {opened:?}"
            );
            let rejoined = add_firing_once_with(&db, "demo-org", &x.id, &FIRST, 200)
                .await
                .unwrap();
            assert!(
                matches!(&rejoined, Joining::Held(h) if *h == x.id),
                "{name}: {rejoined:?}"
            );
            assert_eq!(org_counts(&db, "demo-org").await, (1, 2), "{name}");
            assert_eq!(onsets_in(&db, &x.id).await, [100, 200], "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn automatic_resolution_observes_ownership_and_current_links() {
        for (name, db, schema) in kind_backends().await {
            for (case, acknowledged, assigned, unresolved, security_case, owned) in [
                ("ack", true, false, false, false, true),
                ("ack-unasked", true, false, false, false, false),
                ("assigned", false, true, false, false, true),
                ("assigned-unasked", false, true, false, false, false),
                ("assigned-new-link", false, true, true, false, true),
                ("new-link", false, false, true, false, true),
                ("security-case", false, false, false, true, true),
                ("recovered", false, false, false, false, false),
            ] {
                let id = incident_at(&db, "demo-org", 100).await;
                link_at(&db, &id, "finding", "autoobserve", 100).await;
                alert_incident_alerts::Entity::update_many()
                    .col_expr(
                        alert_incident_alerts::Column::ResolvedAt,
                        Expr::value(Some(200_i64)),
                    )
                    .filter(alert_incident_alerts::Column::IncidentId.eq(&id))
                    .exec(&db)
                    .await
                    .unwrap();
                let mut row: alert_incidents::ActiveModel =
                    alert_incidents::Entity::find_by_id(&id)
                        .one(&db)
                        .await
                        .unwrap()
                        .unwrap()
                        .into();
                row.acknowledged_by = Set(acknowledged.then(|| "owner".to_string()));
                row.assigned_to = Set(assigned.then(|| "owner".to_string()));
                row.security_case = Set(security_case);
                row.update(&db).await.unwrap();
                if unresolved {
                    link_at(&db, &id, "new-finding", "autoobserve", 300).await;
                }
                let result = resolve_if_recovered_with(&db, "demo-org", &id, owned)
                    .await
                    .unwrap();
                if unresolved || security_case || ((acknowledged || assigned) && !owned) {
                    assert_eq!(result, AutomaticResolution::Kept, "{name}/{case}");
                } else if acknowledged || assigned {
                    assert_eq!(result, AutomaticResolution::Owned, "{name}/{case}");
                } else {
                    let AutomaticResolution::Resolved { before, after } = result else {
                        panic!("{name}/{case}: expected resolution");
                    };
                    assert_eq!(before.status, "open");
                    assert_eq!(after.status, "resolved");
                    assert!(after.resolved_at.is_some());
                    assert_eq!(
                        resolve_if_recovered_with(&db, "demo-org", &id, owned)
                            .await
                            .unwrap(),
                        AutomaticResolution::AlreadyResolved(after),
                        "{name}/{case}: retry preserves timestamp"
                    );
                }
            }
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_resolved_target_rejects_new_firings_but_keeps_existing_holders() {
        for (name, db, schema) in kind_backends().await {
            let Opening::Opened(incident) =
                open_fixed(&db, "inc-closed", &FIRST, 100).await.unwrap()
            else {
                panic!("{name}: expected an open incident");
            };
            update_status_with(&db, "demo-org", &incident.id, "resolved")
                .await
                .unwrap();
            assert!(
                add_firing_once_with(&db, "demo-org", &incident.id, &FIRST, 200)
                    .await
                    .is_err(),
                "{name}: a new finding cannot join a resolved incident"
            );
            let txn = db.begin().await.unwrap();
            let refused = link_firing(&txn, &incident.id, &FIRST, 300, None).await;
            assert!(
                refused.is_err_and(|e| is_resolved_before_join(&e)),
                "{name}: regular alerts share the same protection, which correlation retries"
            );
            txn.rollback().await.unwrap();
            assert_eq!(
                add_firing_once_with(&db, "demo-org", &incident.id, &FIRST, 100)
                    .await
                    .unwrap(),
                Joining::Held(incident.id.clone()),
                "{name}"
            );
            assert_eq!(onsets_in(&db, &incident.id).await, [100], "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_create_waits_on_the_lock_a_join_holds_then_finds_its_firing() {
        for (name, db, schema) in kind_backends().await {
            // SQLite has one writer at a time, so there is no lock to wait on.
            let Some(path) = schema.clone() else {
                continue;
            };
            let Opening::Opened(x) = open_fixed(&db, "inc-x", &FIRST, 100).await.unwrap() else {
                panic!("{name}: the first open writes the incident");
            };
            let join = db.begin().await.unwrap();
            let held = firing_holder_locked(&join, "demo-org", FIRST.alert_id, 200)
                .await
                .unwrap();
            assert!(
                held.is_none(),
                "{name}: the join locked X and found no holder"
            );
            let other = second_connection(&path).await;
            let create =
                tokio::spawn(async move { open_fixed(&other, "inc-y", &FIRST, 200).await });
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            assert!(
                !create.is_finished(),
                "{name}: the create waits on X's lock before it decides"
            );
            link_firing(&join, &x.id, &FIRST, 200, None).await.unwrap();
            join.commit().await.unwrap();
            let opened = create.await.unwrap().unwrap();
            assert!(
                matches!(&opened, Opening::Held(h) if *h == x.id),
                "{name}: {opened:?}"
            );
            assert_eq!(org_counts(&db, "demo-org").await, (1, 2), "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_join_waits_on_the_lock_a_create_holds_then_finds_its_firing() {
        for (name, db, schema) in kind_backends().await {
            // SQLite has one writer at a time, so there is no lock to wait on.
            let Some(path) = schema.clone() else {
                continue;
            };
            let Opening::Opened(x) = open_fixed(&db, "inc-x", &FIRST, 100).await.unwrap() else {
                panic!("{name}: the first open writes the incident");
            };
            let create = db.begin().await.unwrap();
            let held = firing_holder_locked(&create, "demo-org", FIRST.alert_id, 200)
                .await
                .unwrap();
            assert!(
                held.is_none(),
                "{name}: the create locked X and found no holder"
            );
            let mut y = new_incident(
                "demo-org",
                "P2",
                serde_json::json!({"stream_name": "checkout"}),
                "AlertId",
                (200, 200),
                None,
                None,
                None,
            );
            y.id = Set("inc-y".to_string());
            y.insert(&create).await.unwrap();
            link_firing(&create, "inc-y", &FIRST, 200, None)
                .await
                .unwrap();
            let other = second_connection(&path).await;
            let x_id = x.id.clone();
            let join = tokio::spawn(async move {
                add_firing_once_with(&other, "demo-org", &x_id, &FIRST, 200).await
            });
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
            assert!(
                !join.is_finished(),
                "{name}: the join waits on X's lock before it links"
            );
            create.commit().await.unwrap();
            let joined = join.await.unwrap().unwrap();
            assert!(
                matches!(&joined, Joining::Held(h) if h == "inc-y"),
                "{name}: {joined:?}"
            );
            assert_eq!(
                onsets_in(&db, &x.id).await,
                [100],
                "{name}: X never gets it"
            );
            assert_eq!(onsets_in(&db, "inc-y").await, [200], "{name}");
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn an_episode_is_held_only_while_the_incident_is_still_in_it() {
        for (kind, db, schema) in kind_backends().await {
            let org = "org-episode";
            let id = incident_at(&db, org, 1).await;
            let row = alert_incidents::Entity::find_by_id(id.as_str())
                .one(&db)
                .await;
            let opened = Episode::of(&row.unwrap().unwrap());
            let held = hold_episode(&db, org, &id, &opened).await.unwrap();
            held.expect("the open incident is in its episode")
                .rollback()
                .await
                .unwrap();

            let resolved =
                Episode::of(&update_status_with(&db, org, &id, "resolved").await.unwrap());
            for (episode, why) in [(&opened, "opened"), (&resolved, "resolved")] {
                let held = hold_episode(&db, org, &id, episode).await.unwrap();
                assert_eq!(held.is_some(), why == "resolved", "{kind}: {why}");
                if let Some(txn) = held {
                    txn.commit().await.unwrap();
                }
            }
            let elsewhere = hold_episode(&db, "another-org", &id, &resolved)
                .await
                .unwrap();
            assert!(elsewhere.is_none(), "{kind}: another org's incident");

            update_status_with(&db, org, &id, "open").await.unwrap();
            let ended = hold_episode(&db, org, &id, &resolved).await.unwrap();
            assert!(ended.is_none(), "{kind}: a reopen ends the resolution");
            let row = alert_incidents::Entity::find_by_id(id.as_str())
                .one(&db)
                .await;
            let reopened = Episode::of(&row.unwrap().unwrap());
            assert_eq!(reopened.resolved_at, None, "{kind}");
            drop_kind_schema(schema).await;
        }
    }

    #[test]
    fn stored_topology_never_carries_display_names() {
        use config::meta::alerts::incidents::{AlertNode, IncidentTopology};
        let topology = IncidentTopology {
            nodes: vec![AlertNode {
                alert_id: "a".into(),
                alert_name: "High latency".into(),
                service_name: "checkoutservice".into(),
                alert_count: 1,
                first_fired_at: 1,
                last_fired_at: 1,
                display_name: Some("CheckoutService".into()),
            }],
            edges: vec![],
            related_incident_ids: vec![],
        };
        let stored = topology_for_storage(&topology).unwrap();
        assert_eq!(stored["nodes"][0]["service_name"], "checkoutservice");
        assert!(stored["nodes"][0].get("display_name").is_none());
        assert!(topology.nodes[0].display_name.is_some());
    }

    #[tokio::test]
    async fn security_cases_of_reads_only_the_orgs_found_incidents() {
        for (backend, db, schema) in kind_backends().await {
            if backend != "postgres" {
                continue;
            }
            let conn = &db;
            let insert = move |org: &'static str, case: Option<bool>| {
                new_incident(
                    org,
                    "P2",
                    serde_json::json!({}),
                    "k",
                    (1, 1),
                    None,
                    None,
                    case,
                )
                .insert(conn)
            };
            let case = insert("org-a", Some(false)).await.unwrap().id;
            let plain = insert("org-a", None).await.unwrap().id;
            let other = insert("org-a", None).await.unwrap().id;
            let foreign = insert("org-b", None).await.unwrap().id;
            let ids = vec![
                case.clone(),
                plain.clone(),
                other.clone(),
                foreign.clone(),
                "unknown".to_string(),
            ];
            let found = security_cases_of_with(&db, "org-a", &ids).await.unwrap();
            let expected = HashMap::from([(case, true), (plain, false), (other, false)]);
            assert_eq!(found, expected);
            assert!(!found.contains_key(&foreign));
            assert!(
                security_cases_of_with(&db, "org-a", &[])
                    .await
                    .unwrap()
                    .is_empty()
            );
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn opened_incidents_count_from_the_cutoff_without_security_cases() {
        let db = incidents_db().await;
        assert_eq!(count_opened_since(&db, 0).await.unwrap(), 0);
        for (created_at, security_case) in [(99, false), (100, false), (101, false), (101, true)] {
            let mut incident = new_incident(
                "acme",
                "P2",
                serde_json::json!({}),
                "service",
                (1, 1),
                None,
                None,
                None,
            );
            incident.created_at = Set(created_at);
            incident.security_case = Set(security_case);
            incident.insert(&db).await.unwrap();
        }
        assert_eq!(count_opened_since(&db, 100).await.unwrap(), 2);
    }

    /// The hot id reads on the migrated Postgres schema, where the id columns are `char(27)`.
    #[tokio::test]
    async fn incident_id_reads_use_the_id_index_on_postgres() {
        let dsn = std::env::var("ZO_META_POSTGRES_DSN").unwrap_or_default();
        if dsn.trim().is_empty() || !crate::table::testing::meta_store().await {
            return;
        }
        let mut options = sea_orm::ConnectOptions::new(dsn);
        options.max_connections(1);
        let mut db = Database::connect(options).await.unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        db.set_metric_callback(move |info| log.lock().unwrap().push(info.statement.clone()));
        let mut incident = new_incident(
            "t_pkey",
            "P2",
            serde_json::json!({}),
            "AlertId",
            (1, 1),
            None,
            None,
            None,
        )
        .try_into_model()
        .unwrap();
        incident.id = crate::table::testing::unique("t_pkey");
        let (org, id) = (incident.org_id.as_str(), incident.id.as_str());
        get_with(&db, org, id).await.unwrap();
        get_incident_alerts_with(&db, id).await.unwrap();
        firing_labels_with(&db, &[id.to_string()], Some(id), (0, 1), 10)
            .await
            .unwrap();
        crate::table::incident_events::get_with(&db, org, id)
            .await
            .unwrap();
        let stale = StaleRow {
            cutoff: 0,
            scope: sea_orm::Condition::all(),
            security_case: false,
        };
        assert!(!resolve_stale(&db, &incident, &stale, 2).await.unwrap());

        let statements = std::mem::take(&mut *seen.lock().unwrap());
        assert!(statements.iter().any(|s| s.sql.contains("FOR UPDATE")));
        // With sequential scans priced out, a plan still scanning has no usable index.
        db.execute_unprepared("SET enable_seqscan = off")
            .await
            .unwrap();
        for stmt in statements {
            let explain = sea_orm::Statement::from_sql_and_values(
                sea_orm::DbBackend::Postgres,
                format!("EXPLAIN {}", stmt.sql),
                stmt.values.map(|v| v.0).unwrap_or_default(),
            );
            let plan = db
                .query_all(explain)
                .await
                .unwrap()
                .iter()
                .map(|row| row.try_get_by_index::<String>(0).unwrap())
                .collect::<Vec<_>>()
                .join("\n");
            let id_as_text = plan.contains("(id)::text") || plan.contains("(incident_id)::text");
            assert!(
                !plan.contains("Seq Scan") && !id_as_text,
                "{}\n{plan}",
                stmt.sql
            );
        }
    }

    const MIN: i64 = MICROS_PER_MINUTE;

    async fn p1_case(db: &DatabaseConnection, team: Option<&str>) -> alert_incidents::Model {
        let mut row = new_incident(
            "acme",
            "P1",
            serde_json::json!({"security_host": "win-fin-07"}),
            "alert_id",
            (1, 1),
            None,
            None,
            Some(false),
        );
        start_sla(&mut row, &SlaTargets::default());
        row.team = Set(team.map(str::to_string));
        row.insert(db).await.unwrap()
    }

    #[tokio::test]
    async fn a_new_case_runs_both_clocks_from_its_creation() {
        let db = incidents_db().await;
        let case = p1_case(&db, None).await;
        assert_eq!(case.sla_started_at, Some(case.created_at));
        assert_eq!(case.sla_ack_due_at, Some(case.created_at + 15 * MIN));
        assert_eq!(case.sla_resolve_due_at, Some(case.created_at + 240 * MIN));
    }

    #[tokio::test]
    async fn a_first_persons_action_meets_the_ack_and_a_close_meets_both() {
        let db = incidents_db().await;
        let case = p1_case(&db, None).await;
        mark_triaged_in(&db, "acme", &case.id, case.created_at + MIN)
            .await
            .unwrap();
        let triaged = get_with(&db, "acme", &case.id).await.unwrap().unwrap();
        assert_eq!(triaged.sla_ack_due_at, None);
        assert_eq!(triaged.sla_resolve_due_at, case.sla_resolve_due_at);

        let closed = update_status_with(&db, "acme", &case.id, "resolved")
            .await
            .unwrap();
        assert_eq!(
            (closed.sla_ack_due_at, closed.sla_resolve_due_at),
            (None, None)
        );
    }

    #[tokio::test]
    async fn a_reopen_restarts_the_resolve_clock_and_keeps_a_met_ack() {
        let db = incidents_db().await;
        let case = p1_case(&db, None).await;
        mark_triaged_in(&db, "acme", &case.id, case.created_at + MIN)
            .await
            .unwrap();
        update_status_with(&db, "acme", &case.id, "resolved")
            .await
            .unwrap();
        let reopened = update_status_with(&db, "acme", &case.id, "open")
            .await
            .unwrap();
        let started = reopened.sla_started_at.expect("a reopen starts the clock");
        assert!(started >= case.created_at);
        assert_eq!(
            reopened.sla_ack_due_at, None,
            "the ack was met before the close"
        );
        assert_eq!(reopened.sla_resolve_due_at, Some(started + 240 * MIN));
    }

    #[tokio::test]
    async fn a_reopen_before_any_action_restarts_the_ack_clock_too() {
        let db = incidents_db().await;
        let case = p1_case(&db, None).await;
        update_status_with(&db, "acme", &case.id, "resolved")
            .await
            .unwrap();
        let reopened = update_status_with(&db, "acme", &case.id, "open")
            .await
            .unwrap();
        let started = reopened.sla_started_at.unwrap();
        assert_eq!(reopened.sla_ack_due_at, Some(started + 15 * MIN));
    }

    #[tokio::test]
    async fn an_unack_is_no_reopen_and_leaves_the_clocks() {
        let db = incidents_db().await;
        let case = p1_case(&db, None).await;
        let acked = update_status_with(&db, "acme", &case.id, "acknowledged")
            .await
            .unwrap();
        let unacked = update_status_with(&db, "acme", &acked.id, "open")
            .await
            .unwrap();
        assert_eq!(unacked.sla_started_at, case.sla_started_at);
        assert_eq!(unacked.sla_resolve_due_at, case.sla_resolve_due_at);
    }

    #[test]
    fn a_priority_change_keeps_the_clock_start_and_a_met_ack() {
        let targets = SlaTargets::default();
        let mut case = new_incident(
            "acme",
            "P3",
            serde_json::json!({}),
            "x",
            (1, 1),
            None,
            None,
            Some(false),
        )
        .try_into_model()
        .unwrap();
        case.sla_started_at = Some(1_000);
        assert_eq!(
            sla_of(&targets, &case, "P1"),
            (Some(1_000 + 15 * MIN), Some(1_000 + 240 * MIN))
        );
        case.triaged_at = Some(2_000);
        assert_eq!(
            sla_of(&targets, &case, "P2"),
            (None, Some(1_000 + 24 * 60 * MIN))
        );
        case.status = "resolved".to_string();
        assert_eq!(sla_of(&targets, &case, "P1"), (None, None));
    }

    #[test]
    fn running_clocks_drop_a_met_ack_and_every_clock_of_a_closed_case() {
        let mut case = new_incident(
            "acme",
            "P1",
            serde_json::json!({}),
            "x",
            (1, 1),
            None,
            None,
            Some(false),
        )
        .try_into_model()
        .unwrap();
        case.sla_ack_due_at = Some(10);
        case.sla_resolve_due_at = Some(20);
        assert_eq!(running_clocks(&case), (Some(10), Some(20)));
        case.triaged_at = Some(5);
        assert_eq!(running_clocks(&case), (None, Some(20)));
        case.status = "resolved".to_string();
        assert_eq!(running_clocks(&case), (None, None));
    }

    #[tokio::test]
    async fn a_team_restore_never_overwrites_a_newer_team() {
        async fn team(db: &DatabaseConnection, id: String) -> Option<String> {
            let row = alert_incidents::Entity::find_by_id(id)
                .one(db)
                .await
                .unwrap();
            row.unwrap().team
        }
        let db = incidents_db().await;
        let id = new_incident(
            "acme",
            "P2",
            serde_json::json!({"service": "payments"}),
            "service",
            (10, 10),
            None,
            None,
            Some(false),
        )
        .insert(&db)
        .await
        .unwrap()
        .id;
        alert_incidents::Entity::update_many()
            .col_expr(alert_incidents::Column::Team, Expr::value("blue"))
            .filter(alert_incidents::Column::Id.eq(&id))
            .exec(&db)
            .await
            .unwrap();
        let undone = restore_team_with(&db, "acme", &id, Some("green"), Some("red"))
            .await
            .unwrap();
        assert!(!undone, "another request moved the case on");
        assert_eq!(team(&db, id.clone()).await.as_deref(), Some("blue"));
        let undone = restore_team_with(&db, "acme", &id, Some("blue"), Some("red"))
            .await
            .unwrap();
        assert!(undone);
        assert_eq!(team(&db, id.clone()).await.as_deref(), Some("red"));
        assert!(
            restore_team_with(&db, "acme", &id, Some("red"), None)
                .await
                .unwrap()
        );
        assert!(
            restore_team_with(&db, "acme", &id, None, Some("red"))
                .await
                .unwrap()
        );
    }

    #[test]
    fn a_handoff_stamp_belongs_to_the_current_analyst_only() {
        assert_eq!(handoff_stamp(Some("a"), Some("b"), None, 2), Some(2));
        assert_eq!(
            handoff_stamp(Some("b"), None, Some(2), 3),
            None,
            "unassigned"
        );
        assert_eq!(
            handoff_stamp(None, Some("c"), Some(2), 4),
            None,
            "a first assignment"
        );
        assert_eq!(
            handoff_stamp(Some("c"), Some("C"), Some(2), 5),
            Some(2),
            "kept"
        );
    }

    #[test]
    fn stored_settings_without_targets_read_the_defaults() {
        let saved = br#"{"security_cases":{"quiet_after_hours":4}}"#;
        assert_eq!(stored_targets_of(saved).unwrap(), SlaTargets::default());
        let tuned =
            br#"{"security_cases":{"sla_targets":{"p1":{"ack_minutes":5,"resolve_minutes":30}}}}"#;
        assert_eq!(stored_targets_of(tuned).unwrap().p1.ack_minutes, 5);
        assert_eq!(stored_targets_of(b"{}").unwrap(), SlaTargets::default());
    }

    #[tokio::test]
    async fn opening_reads_the_orgs_targets() {
        let mut targets = SlaTargets::default();
        targets.p1.ack_minutes = 5;
        SLA_TARGETS.with(|t| t.set(Some(targets)));
        assert_eq!(sla_targets("acme").await.p1.ack_minutes, 5);
        SLA_TARGETS.with(|t| t.set(None));
        assert_eq!(sla_targets("acme").await, SlaTargets::default());
    }

    #[tokio::test]
    async fn marking_an_incident_a_case_starts_its_clocks_from_its_creation() {
        let db = incidents_db().await;
        let incident = new_incident(
            "acme",
            "P2",
            serde_json::json!({}),
            "x",
            (1, 1),
            None,
            None,
            None,
        )
        .insert(&db)
        .await
        .unwrap();
        let mark = alert_incidents::Entity::update_many()
            .col_expr(alert_incidents::Column::SecurityCase, Expr::value(true))
            .col_expr(
                alert_incidents::Column::SlaResolveDueAt,
                due_expr(
                    &SlaTargets::default(),
                    Expr::col(alert_incidents::Column::CreatedAt).into(),
                    |t| t.resolve_minutes,
                    sea_orm::Condition::any().add(alert_incidents::Column::Status.eq("resolved")),
                ),
            )
            .filter(alert_incidents::Column::Id.eq(&incident.id));
        mark.exec(&db).await.unwrap();
        let marked = get_with(&db, "acme", &incident.id).await.unwrap().unwrap();
        assert_eq!(
            marked.sla_resolve_due_at,
            Some(incident.created_at + 24 * 60 * MIN)
        );
    }

    #[tokio::test]
    async fn the_breaching_soon_search_reads_through_the_sla_indexes() {
        use sea_orm::QueryTrait;

        let db = incidents_db().await;
        for sql in [
            "CREATE INDEX alert_incidents_org_sla_ack_idx ON alert_incidents (org_id, \
             security_case, sla_ack_due_at)",
            "CREATE INDEX alert_incidents_org_sla_resolve_idx ON alert_incidents (org_id, \
             security_case, sla_resolve_due_at)",
        ] {
            db.execute_unprepared(sql).await.unwrap();
        }
        let due = p1_case(&db, None).await;
        let calm = {
            let mut row = new_incident(
                "acme",
                "P4",
                serde_json::json!({}),
                "x",
                (1, 1),
                None,
                None,
                Some(false),
            );
            start_sla(&mut row, &SlaTargets::default());
            row.insert(&db).await.unwrap()
        };
        let search = CaseSearch {
            sla_due_before: Some(due.created_at + 30 * MIN),
            ..Default::default()
        };
        let found = search_security_cases_with(&db, "acme", &search, 10)
            .await
            .unwrap();
        assert_eq!(
            found.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            [due.id.as_str()]
        );
        assert!(calm.sla_ack_due_at > search.sla_due_before);

        let mut stmt = security_case_search_query("acme", &search)
            .limit(10)
            .build(db.get_database_backend());
        stmt.sql = format!("EXPLAIN QUERY PLAN {}", stmt.sql);
        let plan = db
            .query_all(stmt)
            .await
            .unwrap()
            .iter()
            .map(|row| row.try_get::<String>("", "detail").unwrap())
            .collect::<Vec<_>>()
            .join("\n");
        for range in [
            "alert_incidents_org_sla_ack_idx (org_id=? AND security_case=? AND sla_ack_due_at<?)",
            "alert_incidents_org_sla_resolve_idx (org_id=? AND security_case=? AND \
             sla_resolve_due_at<?)",
        ] {
            assert!(plan.contains(range), "{plan}");
        }
    }

    #[tokio::test]
    async fn a_team_search_keeps_its_cases_and_unteamed_ones_only_when_asked() {
        let db = incidents_db().await;
        let cloud = p1_case(&db, Some("cloud")).await;
        let nobody = p1_case(&db, None).await;
        p1_case(&db, Some("identity")).await;
        let ids = |rows: Vec<alert_incidents::Model>| {
            let mut ids: Vec<String> = rows.into_iter().map(|r| r.id).collect();
            ids.sort();
            ids
        };
        let search = |ids: &[&str], unteamed: bool| CaseSearch {
            team: Some(TeamFilter {
                ids: ids.iter().map(|s| s.to_string()).collect(),
                unteamed,
            }),
            ..Default::default()
        };
        let found = search_security_cases_with(&db, "acme", &search(&["cloud"], false), 10)
            .await
            .unwrap();
        assert_eq!(ids(found), std::slice::from_ref(&cloud.id));
        let found = search_security_cases_with(&db, "acme", &search(&["cloud"], true), 10)
            .await
            .unwrap();
        let mut both = vec![cloud.id.clone(), nobody.id.clone()];
        both.sort();
        assert_eq!(ids(found), both);
        let none = search_security_cases_with(&db, "acme", &search(&[], false), 10)
            .await
            .unwrap();
        assert!(none.is_empty(), "a caller in no team matches no case");
    }
}
