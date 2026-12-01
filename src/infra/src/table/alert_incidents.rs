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

mod archive;
mod guarded_close;
mod moves;
mod ownership;
pub mod relapse_repage;
mod v2_fields;

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
    future::Future,
};

use config::meta::{
    alerts::{
        incident_custom_fields::FieldValueInput,
        incident_fields::{CustomerImpact, ResolutionDetails},
        incidents::{
            ActivityKind, ActorKind, AlertNoImpactCount, IncidentAlertGroup, IncidentEvent,
            IncidentEventType, KeyType, ListViewCounts, MANUAL_REOPEN_REASON,
        },
        rca_runs::{V1_PREVIOUS_REPORTS_KEY, V1_REPORT_KEY},
        recovery::transitions::RecoveryEvent,
        reviews::ReviewState,
    },
    autoresolve::{CauseSource, SuggestedCause},
    oncall::ResolutionCause,
};
use futures::TryStreamExt;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DatabaseBackend, DatabaseConnection,
    DatabaseTransaction, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, QuerySelect,
    QueryTrait, RelationTrait, Set, Statement, StreamTrait, TransactionTrait, TryIntoModel,
    sea_query::{
        Alias, BinOper, Expr, Func, IntoCondition, JoinType, LikeExpr, LockType, Order, Query,
        SimpleExpr,
    },
};
use svix_ksuid::KsuidLike;

pub use self::{
    archive::{ArchiveError, ArchivedIncident, archive, restore},
    guarded_close::{
        CloseCaller, GuardedClose, KeptReason, SYSTEM_RESOLVER, fix_running, has_open_firing,
        resolve_guarded, resolve_guarded_in,
    },
    lock_incidents_in_order as lock_similarity_incidents,
    moves::{
        MoveError, lock_move_transition, merge_incidents, record_incident_recovery,
        recover_unmerged_firings, split_members, unmerge_incident,
    },
    ownership::{
        LeadAck, OwnershipRequest, OwnershipResult, assign_lead, assign_lead_for_notify,
        assign_lead_with, clear_ack_lead_in, ensure_lead_for_human, ensure_lead_for_human_with,
        take_ownership, take_ownership_with,
    },
    v2_fields::{
        Edited, FieldEdit, edit_fields, edit_fields_in, first_opened_at_with, mark_first_opened,
        mark_first_opened_with, move_impact_start_to_onset, move_impact_start_to_onset_with,
        set_owner_team_if_unset, set_owner_team_if_unset_with,
    },
};
use super::{
    entity::{
        alert_incident_alerts, alert_incident_numbers, alert_incidents, alert_states, alerts,
        incident_field_values, incident_reviews, oncall_responses, rca_feedback,
    },
    incident_activity, incident_recovery_checks,
};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, DbError, Error},
};

tokio::task_local! {
    static CASE_FENCE: CaseFence;
    static ACK_CASE_SOURCE: (String, String);
}

/// A stalled lock holder must fail the create instead of tying up waiters' connections.
pub const CORRELATION_LOCK_TIMEOUT_SECS: u64 = 30;

#[derive(Debug, sea_orm::FromQueryResult)]
pub struct CorrelationCandidate {
    pub id: String,
    pub group_values: serde_json::Value,
    pub first_alert_at: i64,
}

/// One incident [auto_resolve_stale] resolved, with the downtime that muted it until then.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AutoResolved {
    pub org_id: String,
    pub incident_id: String,
    pub muted_by_downtime_id: Option<String>,
}

pub struct Reopened {
    pub row: alert_incidents::Model,
    pub event: Option<IncidentEvent>,
    pub stopped_checks: Vec<String>,
}

pub struct AckClaim {
    pub row: alert_incidents::Model,
    pub event: Option<IncidentEvent>,
    pub transitioned: bool,
}

#[derive(Debug, thiserror::Error)]
#[error("The requested details were not recorded for this resolution")]
pub struct ResolutionConflict;

#[derive(Clone, Copy, Default)]
pub struct ResolutionEdit<'a> {
    pub details: Option<&'a ResolutionDetails>,
    pub fields: Option<&'a [FieldValueInput]>,
    pub from_suggestion: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("The incident became a security case; reload it and try again")]
pub struct CaseChanged;

pub struct CaseFence {
    pub checked_case: bool,
}

impl CaseFence {
    pub async fn run<T>(self, effect: impl Future<Output = T>) -> T {
        CASE_FENCE.scope(self, effect).await
    }

    /// The one ack may write related rows without updating the source incident.
    pub async fn run_ack_effects<T>(
        org_id: &str,
        incident_id: &str,
        effects: impl Future<Output = T>,
    ) -> T {
        if Self::needs_check() {
            ACK_CASE_SOURCE
                .scope((org_id.to_owned(), incident_id.to_owned()), effects)
                .await
        } else {
            effects.await
        }
    }

    pub fn is_active() -> bool {
        CASE_FENCE.try_with(|_| ()).is_ok()
    }

    /// A retry can skip the row write and still reach the effects it would have started.
    pub async fn check_current(org: &str, id: &str) -> Result<(), Error> {
        if !Self::needs_check() {
            return Ok(());
        }
        let txn = get_orm_client_rw().await.begin().await?;
        if let Some(row) = get_locked(&txn, org, id).await? {
            Self::check_locked(&row)?;
        }
        txn.commit().await?;
        Ok(())
    }

    pub(crate) fn checks_ack_effect(org_id: &str) -> bool {
        ACK_CASE_SOURCE
            .try_with(|(org, _)| org == org_id)
            .unwrap_or(false)
    }

    pub(crate) async fn check_ack_effect_in(
        txn: &DatabaseTransaction,
        org_id: &str,
    ) -> Result<(), Error> {
        let Ok(Some(incident_id)) =
            ACK_CASE_SOURCE.try_with(|(org, id)| (org == org_id).then(|| id.clone()))
        else {
            return Ok(());
        };
        let row = get_locked(txn, org_id, &incident_id)
            .await?
            .ok_or_else(|| Error::Message("Incident not found".to_owned()))?;
        Self::check_locked(&row)
    }

    pub(crate) fn check_classification(&self, row: &alert_incidents::Model) -> Result<(), Error> {
        if row.security_case && !self.checked_case {
            return Err(Error::OtherError(CaseChanged.into()));
        }
        Ok(())
    }

    pub fn check_locked(row: &alert_incidents::Model) -> Result<(), Error> {
        CASE_FENCE
            .try_with(|fence| fence.check_classification(row))
            .unwrap_or(Ok(()))
    }

    fn needs_check() -> bool {
        CASE_FENCE
            .try_with(|fence| !fence.checked_case)
            .unwrap_or(false)
    }
}

/// Which incidents a stale sweep may resolve.
#[derive(Clone, Copy, Debug)]
pub enum StaleScope<'a> {
    /// Every org's incidents that are not security cases.
    Ops,
    /// Only this org's security cases.
    OrgCases(&'a str),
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

/// The incident list's sort, with `id` breaking any remaining ties.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ListSortColumn {
    #[default]
    LastAlertAt,
    FirstAlertAt,
    Severity,
    AlertCount,
    Title,
    UpdatedAt,
    ImpactStartAt,
    NeedsResponse,
}

impl ListSortColumn {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::LastAlertAt => "last_alert_at",
            Self::FirstAlertAt => "first_alert_at",
            Self::Severity => "severity",
            Self::AlertCount => "alert_count",
            Self::Title => "title",
            Self::UpdatedAt => "updated_at",
            Self::ImpactStartAt => "impact_start_at",
            Self::NeedsResponse => "needs_response",
        }
    }

    fn parse(name: &str) -> Option<Self> {
        [
            Self::LastAlertAt,
            Self::FirstAlertAt,
            Self::Severity,
            Self::AlertCount,
            Self::Title,
            Self::UpdatedAt,
            Self::ImpactStartAt,
            Self::NeedsResponse,
        ]
        .into_iter()
        .find(|column| column.as_str() == name)
    }

    fn key_of(self, row: &alert_incidents::Model) -> SortKey {
        self.key(ListSortRow {
            last_alert_at: row.last_alert_at,
            first_alert_at: row.first_alert_at,
            alert_count: row.alert_count,
            severity: &row.severity,
            title: row.title.as_deref(),
            updated_at: row.updated_at,
            impact_start_at: row.impact_start_at,
            status: &row.status,
            assigned: row.assigned_to.is_some(),
        })
    }

    fn key(self, row: ListSortRow<'_>) -> SortKey {
        match self {
            Self::LastAlertAt => SortKey::Int(row.last_alert_at),
            Self::FirstAlertAt => SortKey::Int(row.first_alert_at),
            Self::Severity => SortKey::Text(row.severity.to_owned()),
            Self::AlertCount => SortKey::Int(row.alert_count.into()),
            Self::Title => SortKey::Text(row.title.unwrap_or_default().to_owned()),
            Self::UpdatedAt => SortKey::Int(row.updated_at),
            Self::ImpactStartAt => SortKey::Int(row.impact_start_at.unwrap_or(row.first_alert_at)),
            Self::NeedsResponse => SortKey::Tuple(
                i32::from(row.status == "resolved"),
                row.severity.to_owned(),
                i32::from(row.assigned),
                row.impact_start_at.unwrap_or(row.first_alert_at),
            ),
        }
    }
}

struct ListSortRow<'a> {
    last_alert_at: i64,
    first_alert_at: i64,
    alert_count: i32,
    severity: &'a str,
    title: Option<&'a str>,
    updated_at: i64,
    impact_start_at: Option<i64>,
    status: &'a str,
    assigned: bool,
}

/// The list's order, written `column:desc` or `column:asc`; newest activity first by default.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ListSort {
    pub column: ListSortColumn,
    pub descending: bool,
}

impl ListSort {
    /// `None` for a column the list does not sort on or a direction other than `asc`/`desc`.
    pub fn parse(param: &str) -> Option<Self> {
        let mut parts = param.splitn(2, ':');
        let name = parts.next()?;
        let column = ListSortColumn::parse(name)?;
        let descending = match parts.next() {
            None => column != ListSortColumn::NeedsResponse,
            Some("desc") if column != ListSortColumn::NeedsResponse => true,
            Some("asc") => false,
            _ => return None,
        };
        Some(Self { column, descending })
    }

    pub fn as_param(self) -> String {
        let direction = if self.descending { "desc" } else { "asc" };
        format!("{}:{direction}", self.column.as_str())
    }

    fn keys(self) -> Vec<(SimpleExpr, bool)> {
        use alert_incidents::Column;

        let id = Expr::col(Column::Id).into();
        let primary = match self.column {
            ListSortColumn::LastAlertAt => Expr::col(Column::LastAlertAt).into(),
            ListSortColumn::FirstAlertAt => Expr::col(Column::FirstAlertAt).into(),
            ListSortColumn::Severity => Expr::col(Column::Severity).into(),
            ListSortColumn::AlertCount => Expr::col(Column::AlertCount).into(),
            // A NULL title would make every keyset comparison NULL, so it sorts as ''.
            ListSortColumn::Title => {
                Func::coalesce([Expr::col(Column::Title).into(), Expr::val("").into()]).into()
            }
            ListSortColumn::UpdatedAt => Expr::col(Column::UpdatedAt).into(),
            ListSortColumn::ImpactStartAt => list_impact_start(),
            ListSortColumn::NeedsResponse => {
                return vec![
                    (list_flag(Column::Status.eq("resolved")), false),
                    (Expr::col(Column::Severity).into(), false),
                    (list_flag(Column::AssignedTo.is_not_null()), false),
                    (list_impact_start(), true),
                    (id, true),
                ];
            }
        };
        vec![(primary, self.descending), (id, self.descending)]
    }
}

impl Default for ListSort {
    fn default() -> Self {
        Self {
            column: ListSortColumn::LastAlertAt,
            descending: true,
        }
    }
}

/// A row's value in the sort column, as a cursor carries it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(untagged)]
pub enum SortKey {
    Int(i64),
    Text(String),
    Tuple(i32, String, i32, i64),
}

impl SortKey {
    fn values(&self) -> Vec<sea_orm::Value> {
        match self {
            Self::Int(value) => vec![(*value).into()],
            Self::Text(value) => vec![value.clone().into()],
            Self::Tuple(resolved, severity, assigned, started) => vec![
                (*resolved).into(),
                severity.clone().into(),
                (*assigned).into(),
                (*started).into(),
            ],
        }
    }
}

/// The last row a page returned, with the sort it was read under; the next page starts after it.
#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct ListCursor {
    #[serde(rename = "s")]
    pub sort: String,
    #[serde(rename = "v")]
    pub key: SortKey,
    pub id: String,
}

impl ListCursor {
    /// Opaque to clients: URL-safe base64 of the JSON form.
    pub fn encode(&self) -> String {
        let json = serde_json::to_string(self).unwrap_or_default();
        config::utils::base64::encode_url(&json)
    }

    /// `None` when `raw` is not a cursor this server wrote.
    pub fn decode(raw: &str) -> Option<Self> {
        let json = config::utils::base64::decode_url(raw).ok()?;
        let cursor: Self = serde_json::from_str(&json).ok()?;
        let valid = match ListSort::parse(&cursor.sort)?.column {
            ListSortColumn::NeedsResponse => {
                matches!(cursor.key, SortKey::Tuple(0 | 1, _, 0 | 1, _))
            }
            ListSortColumn::Severity | ListSortColumn::Title => {
                matches!(cursor.key, SortKey::Text(_))
            }
            ListSortColumn::LastAlertAt
            | ListSortColumn::FirstAlertAt
            | ListSortColumn::AlertCount
            | ListSortColumn::UpdatedAt
            | ListSortColumn::ImpactStartAt => matches!(cursor.key, SortKey::Int(_)),
        };
        valid.then_some(cursor)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ListPhase {
    Open,
    Mitigated,
    Resolved,
    FixApplied,
    NotRecovering,
}

impl ListPhase {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "open" => Some(Self::Open),
            "mitigated" => Some(Self::Mitigated),
            "resolved" => Some(Self::Resolved),
            "fix_applied" => Some(Self::FixApplied),
            "not_recovering" => Some(Self::NotRecovering),
            _ => None,
        }
    }

    fn condition(self) -> Condition {
        use alert_incidents::Column;

        let unmerged = || Condition::all().add(Column::MergedIntoId.is_null());
        let open = || {
            unmerged()
                .add(Column::Status.is_in(["open", "acknowledged"]))
                .add(Column::MitigatedAt.is_null())
        };
        match self {
            Self::Open => open(),
            Self::Resolved => unmerged().add(Column::Status.eq("resolved")),
            Self::Mitigated => unmerged()
                .add(Column::Status.ne("resolved"))
                .add(Column::MitigatedAt.is_not_null()),
            Self::FixApplied => open()
                .add(Column::FixAttemptId.is_not_null())
                .add(Column::NotRecoveringAt.is_null()),
            Self::NotRecovering => open()
                .add(Column::FixAttemptId.is_not_null())
                .add(Column::NotRecoveringAt.is_not_null()),
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ListAiOutcome {
    Correct,
    Partly,
    Wrong,
    CannotTell,
    None,
}

impl ListAiOutcome {
    pub fn parse(value: &str) -> Option<Self> {
        match value {
            "correct" => Some(Self::Correct),
            "partly" => Some(Self::Partly),
            "wrong" => Some(Self::Wrong),
            "cannot_tell" => Some(Self::CannotTell),
            "none" => Some(Self::None),
            _ => None,
        }
    }

    fn verdict(self) -> Option<&'static str> {
        match self {
            Self::Correct => Some("correct"),
            Self::Partly => Some("partly"),
            Self::Wrong => Some("wrong"),
            Self::CannotTell => Some("cannot_tell"),
            Self::None => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ListAssignee {
    User(String),
    Unassigned,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum ArchiveFilter {
    #[default]
    Exclude,
    Only,
    Include,
}

impl ArchiveFilter {
    fn apply(
        self,
        select: sea_orm::Select<alert_incidents::Entity>,
    ) -> sea_orm::Select<alert_incidents::Entity> {
        match self {
            Self::Exclude => select.filter(alert_incidents::Column::ArchivedAt.is_null()),
            Self::Only => select.filter(alert_incidents::Column::ArchivedAt.is_not_null()),
            Self::Include => select,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImpactSource {
    Declared,
    Slo,
    Alert,
    TracesRed,
}

impl ImpactSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Declared => "declared",
            Self::Slo => "slo",
            Self::Alert => "alert",
            Self::TracesRed => "traces_red",
        }
    }
}

pub enum ImpactSnapshot<'a> {
    Headline(&'a str),
    Brief(BriefSnapshot<'a>),
}

impl<'a> From<&'a str> for ImpactSnapshot<'a> {
    fn from(headline: &'a str) -> Self {
        Self::Headline(headline)
    }
}

impl<'a> From<BriefSnapshot<'a>> for ImpactSnapshot<'a> {
    fn from(snapshot: BriefSnapshot<'a>) -> Self {
        Self::Brief(snapshot)
    }
}

pub struct BriefSnapshot<'a> {
    pub headline: Option<&'a str>,
    pub cause_line: Option<&'a str>,
    pub expected_seq: i64,
    pub security_case: bool,
}

/// Only the keep-closure path filters severity in Rust because it counts accepted rows first.
#[derive(Clone, Debug, Default)]
pub struct ListPageQuery {
    /// Empty keeps every status.
    pub statuses: Vec<String>,
    /// Empty keeps every severity; [`ListPage::counts_by_severity`] ignores it.
    pub severities: Vec<String>,
    pub phases: Vec<ListPhase>,
    pub ai_outcomes: Vec<ListAiOutcome>,
    pub assigned_to: Vec<ListAssignee>,
    pub owner_team_ids: Option<Vec<String>>,
    pub type_ids: Vec<String>,
    pub field_filters: Vec<ListFieldFilter>,
    /// Inclusive bounds on `first_alert_at`, in microseconds.
    pub start_time: Option<i64>,
    pub end_time: Option<i64>,
    pub cases: CaseFilter,
    pub archived: ArchiveFilter,
    pub review_state: Option<ReviewState>,
    pub sort: ListSort,
    pub after: Option<ListCursor>,
    /// Rows skipped after the cursor, for API clients that still page by offset.
    pub offset: u64,
    pub limit: u64,
}

#[derive(Clone, Debug)]
pub struct ListFieldFilter {
    pub field_id: String,
    pub values: ListFieldValues,
}

#[derive(Clone, Debug)]
pub enum ListFieldValues {
    Text(Vec<String>),
    MultiSelect(Vec<String>),
    Number(Vec<f64>),
}

/// The fields of a list row that the caller's own filters read.
#[derive(Clone, Debug, PartialEq)]
pub struct ListCandidate {
    pub id: String,
    pub number: Option<i64>,
    pub status: String,
    pub severity: String,
    pub title: Option<String>,
    pub group_values: serde_json::Value,
}

/// The caller's Rust-side row filter for [`list_page`].
pub type ListKeep<'a> = dyn Fn(&ListCandidate) -> bool + Sync + 'a;

/// One page of the incident list, with the totals of every row the filters keep.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ListPage {
    pub rows: Vec<alert_incidents::Model>,
    /// Rows that every filter keeps, on any page.
    pub total: u64,
    /// P1..P4 counts over the rows every filter but `severities` keeps.
    pub counts_by_severity: [u64; 4],
    pub next: Option<ListCursor>,
}

/// A row of the Rust-filtered list pass, with the stored values its sort key comes from.
#[derive(Debug, sea_orm::FromQueryResult)]
struct CandidateRow {
    id: String,
    number: Option<i64>,
    status: String,
    severity: String,
    title: Option<String>,
    group_values: serde_json::Value,
    last_alert_at: i64,
    first_alert_at: i64,
    alert_count: i32,
    updated_at: i64,
    impact_start_at: Option<i64>,
    assigned_to: Option<String>,
    after_cursor: i32,
}

/// A security firing's evidence span and whether only a backfill over past data found it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CaseActivity {
    pub first_event_at: i64,
    pub last_event_at: i64,
    pub historical: bool,
}

/// The junction-table truth about one incident's firings.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IncidentAlertCounts {
    /// Every firing; heals the denormalized `alert_count`.
    pub total: i32,
    /// Every alert that fired into the incident, most-fired first.
    pub groups: Vec<IncidentAlertGroup>,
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
    pub severity: Option<&'a str>,
}

/// The incident a promoted on-call record opens; its owner is the team the record paged (I-22).
#[derive(Debug, Clone)]
pub struct PromotedIncident<'a> {
    pub severity: &'a str,
    pub group_values: serde_json::Value,
    pub key_type: &'a str,
    pub first_alert_at: i64,
    pub title: Option<String>,
    pub owner_team_id: Option<String>,
}

pub struct DeclaredIncident<'a> {
    pub org: &'a str,
    pub severity: &'a str,
    pub title: &'a str,
    pub groups: serde_json::Value,
    pub now: i64,
    pub impact_start_at: Option<i64>,
    pub source_fingerprint: Option<String>,
    pub owner_team_id: Option<String>,
    pub muted_by: Option<String>,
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

#[derive(Clone, Copy)]
enum FiringMove<'a> {
    Model {
        id: Option<&'a str>,
        muted_by: Option<&'a str>,
        split: &'a config::meta::alerts::incidents::SplitNote,
    },
    Person {
        actor: &'a str,
        title: Option<&'a str>,
    },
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
    },
    /// The alert was moved out of incidents this one's opener started.
    Separated,
}

/// What [create_with_first_alert_in] did.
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
    // A security case groups by entity, not by service, so it joins no similarity group.
    let group_fingerprint = case_historical
        .is_none()
        .then(|| config::meta::alerts::incident_fields::group_fingerprint(&group_values))
        .flatten();

    alert_incidents::ActiveModel {
        id: Set(svix_ksuid::Ksuid::new(None, None).to_string()),
        org_id: Set(org_id.to_string()),
        number: Set(None),
        status: Set("open".to_string()),
        severity: Set(severity.to_string()),
        group_values: Set(group_values),
        key_type: Set(key_type.to_string()),
        topology_context: Set(None),
        first_alert_at: Set(span.0),
        last_alert_at: Set(span.1),
        resolved_at: Set(None),
        archived_at: Set(None),
        archived_by: Set(None),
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
        group_fingerprint: Set(group_fingerprint),
        owner_team_id: Set(None),
        comms_owner: Set(None),
        first_opened_at: Set(None),
        fix_applied_at: Set(None),
        fix_applied_by: Set(None),
        fix_attempt_id: Set(None),
        not_recovering_at: Set(None),
        recovery_due_at: Set(None),
        mitigated_at: Set(None),
        recovered_at: Set(None),
        // Design 6.1's fallback; the onset detector may move it earlier after the commit.
        impact_start_at: Set(Some(span.0)),
        impact_end_at: Set(None),
        customer_impact: Set(None),
        resolution_cause: Set(None),
        resolution_note: Set(None),
        resolved_by: Set(None),
        cause_reviewed_by: Set(None),
        cause_reviewed_at: Set(None),
        impact_headline: Set(None),
        impact_source: Set(None),
        cause_line: Set(None),
        merged_into_id: Set(None),
        reopen_count: Set(0),
        lifecycle_epoch: sea_orm::NotSet,
        suggested_cause: sea_orm::NotSet,
        cause_source: sea_orm::NotSet,
        activity_n: Set(0),
        incident_type_id: Set(None),
    }
}

async fn number_incident_in(
    txn: &DatabaseTransaction,
    row: &mut alert_incidents::ActiveModel,
) -> Result<(), sea_orm::DbErr> {
    row.number = Set(Some(allocate_number_in(txn, row.org_id.as_ref()).await?));
    Ok(())
}

async fn insert_numbered_in(
    txn: &DatabaseTransaction,
    mut row: alert_incidents::ActiveModel,
) -> Result<alert_incidents::Model, sea_orm::DbErr> {
    number_incident_in(txn, &mut row).await?;
    row.insert(txn).await
}

async fn insert_numbered(
    row: alert_incidents::ActiveModel,
) -> Result<alert_incidents::Model, errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let incident = insert_numbered_in(&txn, row).await?;
    txn.commit().await?;
    Ok(incident)
}

async fn claim_opening_id(
    txn: &DatabaseTransaction,
    row: &mut alert_incidents::ActiveModel,
    fixed_id: Option<&str>,
    org: &str,
) -> Result<bool, Error> {
    let Some(id) = fixed_id else {
        return insert_opening(txn, row.clone()).await;
    };
    let generated = std::mem::replace(&mut row.id, Set(id.to_owned()));
    if insert_opening(txn, row.clone()).await? {
        return Ok(true);
    }
    // The firing lock set already included this ID if it existed.
    if get_with(txn, org, id)
        .await?
        .is_none_or(|incident| incident.archived_at.is_none())
    {
        return Ok(false);
    }
    // An archived id remains reserved for history even when the new firing has the same key.
    row.id = generated;
    insert_opening(txn, row.clone()).await
}

async fn insert_opening(
    txn: &DatabaseTransaction,
    row: alert_incidents::ActiveModel,
) -> Result<bool, Error> {
    let inserted = alert_incidents::Entity::insert(row)
        .on_conflict(
            sea_orm::sea_query::OnConflict::column(alert_incidents::Column::Id)
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(txn)
        .await?;
    Ok(inserted != 0)
}

async fn lock_firing_incidents(
    txn: &DatabaseTransaction,
    org_id: &str,
    alert_id: &str,
    fired_at: i64,
    destination: &str,
) -> Result<Vec<String>, errors::Error> {
    use alert_incidents::Column as Col;

    // An unplaced firing has no row to lock, even when retries choose different incident ids.
    lock_correlation(
        txn,
        &format!("incident_firing/{org_id}/{alert_id}/{fired_at}"),
    )
    .await?;
    let holding = sea_orm::sea_query::Query::select()
        .column(alert_incident_alerts::Column::IncidentId)
        .from(alert_incident_alerts::Entity)
        .and_where(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .to_owned();
    // Lock the destination with the holders to avoid reversing the incident lock order.
    alert_incidents::Entity::find()
        .select_only()
        .column(Col::Id)
        .filter(Col::OrgId.eq(org_id))
        .filter(Col::Id.in_subquery(holding).or(Col::Id.eq(destination)))
        .order_by_asc(incident_id_byte_order(txn))
        .lock(LockType::Update)
        .into_tuple()
        .all(txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

/// Links a firing into an incident in `txn`; `true` when the alert had no firing there before.
async fn link_firing<C: ConnectionTrait>(
    txn: &C,
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
    activity: Option<CaseActivity>,
) -> Result<bool, errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();

    // Two READ COMMITTED joins serialise on the incident row, so only one counts its alert new.
    let incident = alert_incidents::Entity::find_by_id(incident_id)
        .lock(LockType::Update)
        .one(txn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;

    ArchivedIncident::check(&incident)?;
    if incident.status == "resolved" {
        return Err(Error::DbError(DbError::SeaORMError(
            "Incident resolved before firing join; retry correlation".to_string(),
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
    Ok(is_new_alert_type)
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

pub async fn get_many_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    ids: &[&str],
) -> Result<Vec<alert_incidents::Model>, sea_orm::DbErr> {
    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org))
        .filter(alert_incidents::Column::Id.is_in(ids.iter().copied()))
        .all(conn)
        .await
}

pub async fn get_by_number(
    conn: &impl ConnectionTrait,
    org: &str,
    number: i64,
) -> Result<Option<alert_incidents::Model>, sea_orm::DbErr> {
    alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org))
        .filter(alert_incidents::Column::Number.eq(number))
        .one(conn)
        .await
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
    insert_numbered(new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (first_alert_at, first_alert_at),
        title,
        muted_by_downtime_id,
        None,
    ))
    .await
}

/// Each region uses its own counter because Phase 1 writes are local transactions.
/// Home-region allocation is Phase 2 (s49).
pub async fn allocate_number_in(
    txn: &DatabaseTransaction,
    org_id: &str,
) -> Result<i64, sea_orm::DbErr> {
    crate::race_point!("alert_incidents.allocate_number_before_upsert");
    let row = txn
        .query_one(Statement::from_sql_and_values(
            txn.get_database_backend(),
            "INSERT INTO alert_incident_numbers (org_id, last_number) VALUES ($1, 1) \
             ON CONFLICT (org_id) DO UPDATE SET \
             last_number = alert_incident_numbers.last_number + 1 RETURNING last_number",
            [org_id.into()],
        ))
        .await?
        .ok_or_else(|| sea_orm::DbErr::RecordNotFound(org_id.to_owned()))?;
    row.try_get("", "last_number")
}

pub async fn insert_declared_in(
    txn: &sea_orm::DatabaseTransaction,
    input: DeclaredIncident<'_>,
) -> Result<alert_incidents::Model, sea_orm::DbErr> {
    let key_type = if input.groups.get("service").is_some() {
        KeyType::Primary
    } else {
        KeyType::AlertId
    };
    let mut row = new_incident(
        input.org,
        input.severity,
        input.groups,
        &key_type.to_string(),
        (input.now, input.now),
        Some(input.title.to_owned()),
        input.muted_by,
        None,
    );
    if let Some(fingerprint) = input.source_fingerprint {
        row.group_fingerprint = Set(Some(fingerprint));
    }
    row.impact_start_at = Set(input.impact_start_at);
    row.owner_team_id = Set(input.owner_team_id);
    insert_numbered_in(txn, row).await
}

pub async fn get_locked(
    txn: &sea_orm::DatabaseTransaction,
    org: &str,
    id: &str,
) -> Result<Option<alert_incidents::Model>, sea_orm::DbErr> {
    alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org))
        .lock(LockType::Update)
        .one(txn)
        .await
}

pub fn epoch_bump() -> SimpleExpr {
    Expr::col(alert_incidents::Column::LifecycleEpoch).add(1)
}

pub fn is_similarity_eligible(incident: &alert_incidents::Model) -> bool {
    !incident.security_case && incident.merged_into_id.is_none() && incident.archived_at.is_none()
}

pub(super) fn incident_id_byte_order(conn: &impl ConnectionTrait) -> SimpleExpr {
    // Rust compares incident IDs bytewise when locking them individually.
    let sql = match conn.get_database_backend() {
        DatabaseBackend::Postgres => r#"$1 COLLATE "C""#,
        _ => "? COLLATE BINARY",
    };
    Expr::cust_with_expr(
        sql,
        Expr::col((alert_incidents::Entity, alert_incidents::Column::Id)),
    )
}

pub async fn lock_incidents_in_order(
    txn: &DatabaseTransaction,
    org: &str,
    ids: &[&str],
) -> Result<Vec<alert_incidents::Model>, sea_orm::DbErr> {
    use alert_incidents::Column as Col;

    // Match the lock order of link editors and keep foreign-key checks compatible.
    alert_incidents::Entity::find()
        .filter(Col::OrgId.eq(org))
        .filter(Col::Id.is_in(ids.iter().copied()))
        .order_by_asc(incident_id_byte_order(txn))
        .lock(LockType::NoKeyUpdate)
        .all(txn)
        .await
}

pub async fn similarity_candidates<C: ConnectionTrait>(
    conn: &C,
    source: &alert_incidents::Model,
    since_us: i64,
    limit: u64,
) -> Result<Vec<alert_incidents::Model>, sea_orm::DbErr> {
    use alert_incidents::Column as Col;

    let earlier_created = Col::CreatedAt.lt(source.created_at).or(Col::CreatedAt
        .eq(source.created_at)
        .and(Expr::expr(incident_id_byte_order(conn)).lt(&source.id)));
    let older = Col::FirstAlertAt
        .lt(source.first_alert_at)
        .or(Col::FirstAlertAt
            .eq(source.first_alert_at)
            .and(earlier_created));
    let recent = ArchiveFilter::Exclude
        .apply(alert_incidents::Entity::find())
        .filter(Col::OrgId.eq(&source.org_id))
        .filter(Col::Id.ne(&source.id))
        .filter(Col::SecurityCase.eq(false))
        .filter(Col::MergedIntoId.is_null())
        .filter(Col::FirstAlertAt.between(since_us, source.first_alert_at))
        .filter(older)
        .order_by_desc(Col::FirstAlertAt)
        .order_by_desc(Col::CreatedAt)
        .order_by_desc(incident_id_byte_order(conn));
    let mut candidates = Vec::new();
    if let Some(fingerprint) = &source.group_fingerprint {
        candidates = recent
            .clone()
            .filter(Col::GroupFingerprint.eq(fingerprint))
            .limit(limit)
            .all(conn)
            .await?;
    }
    let remaining = limit - candidates.len() as u64;
    if let Some(team) = &source.owner_team_id
        && remaining > 0
    {
        let mut team_rows = recent.filter(Col::OwnerTeamId.eq(team));
        if let Some(fingerprint) = &source.group_fingerprint {
            team_rows = team_rows.filter(
                Col::GroupFingerprint
                    .ne(fingerprint)
                    .or(Col::GroupFingerprint.is_null()),
            );
        }
        candidates.extend(team_rows.limit(remaining).all(conn).await?);
    }
    Ok(candidates)
}

pub async fn fingerprint_occurrences(
    conn: &impl ConnectionTrait,
    org: &str,
    fingerprints: &HashSet<&str>,
    since: i64,
    include_cases: bool,
) -> Result<Vec<(String, i64)>, sea_orm::DbErr> {
    use alert_incidents::Column as Col;

    let mut query = alert_incidents::Entity::find()
        .filter(Col::OrgId.eq(org))
        .filter(Col::GroupFingerprint.is_in(fingerprints.iter().copied()))
        .filter(Col::FirstAlertAt.gte(since))
        .filter(Col::MergedIntoId.is_null());
    if !include_cases {
        query = query.filter(Col::SecurityCase.eq(false));
    }
    query
        .select_only()
        .columns([Col::GroupFingerprint, Col::FirstAlertAt])
        .into_tuple::<(String, i64)>()
        .all(conn)
        .await
}

pub async fn similarity_alert_ids<C: ConnectionTrait>(
    conn: &C,
    ids: Vec<&str>,
) -> Result<HashMap<String, HashSet<String>>, sea_orm::DbErr> {
    use alert_incident_alerts::Column as Col;

    let mut incident_alerts = HashMap::<_, HashSet<_>>::new();
    let pairs = alert_incident_alerts::Entity::find()
        .filter(Col::IncidentId.is_in(ids))
        .select_only()
        .columns([Col::IncidentId, Col::AlertId])
        .distinct()
        .into_tuple::<(String, String)>()
        .all(conn)
        .await?;
    for (incident, alert) in pairs {
        incident_alerts.entry(incident).or_default().insert(alert);
    }
    Ok(incident_alerts)
}

pub async fn fingerprint_backfill_page<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    since_us: i64,
    after: Option<&str>,
    limit: u64,
) -> Result<Vec<(String, serde_json::Value)>, sea_orm::DbErr> {
    use alert_incidents::Column as Col;

    let mut page = alert_incidents::Entity::find()
        .filter(Col::OrgId.eq(org))
        .filter(Col::FirstAlertAt.gte(since_us))
        .filter(Col::SecurityCase.eq(false))
        .filter(Col::GroupFingerprint.is_null());
    if let Some(after) = after {
        page = page.filter(Col::Id.gt(after));
    }
    page.select_only()
        .columns([Col::Id, Col::GroupValues])
        .order_by_asc(Col::Id)
        .limit(limit)
        .into_tuple::<(String, serde_json::Value)>()
        .all(conn)
        .await
}

pub async fn set_missing_fingerprint<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    fingerprint: String,
) -> Result<(), sea_orm::DbErr> {
    use alert_incidents::Column as Col;

    alert_incidents::Entity::update_many()
        .filter(Col::OrgId.eq(org))
        .filter(Col::Id.eq(id))
        .filter(Col::SecurityCase.eq(false))
        .filter(Col::GroupFingerprint.is_null())
        .col_expr(Col::GroupFingerprint, Expr::value(fingerprint))
        .exec(conn)
        .await?;
    Ok(())
}

pub async fn declare_service_candidates<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    fingerprint: &str,
    cutoff: i64,
    now: i64,
    same_env: bool,
) -> Result<Vec<alert_incidents::Model>, sea_orm::DbErr> {
    use alert_incidents::Column as Col;
    let fingerprint_filter = if same_env {
        Col::GroupFingerprint.eq(fingerprint)
    } else {
        Col::GroupFingerprint
            .ne(fingerprint)
            .or(Col::GroupFingerprint.is_null())
    };
    alert_incidents::Entity::find()
        .filter(Col::OrgId.eq(org))
        .filter(Col::SecurityCase.eq(false))
        .filter(Col::Status.is_in(["open", "acknowledged"]))
        .filter(Col::ArchivedAt.is_null())
        .filter(Col::MergedIntoId.is_null())
        .filter(Col::FirstAlertAt.lte(now))
        .filter(Col::ImpactEndAt.is_null().or(Col::ImpactEndAt.gte(cutoff)))
        .filter(fingerprint_filter)
        .order_by_desc(Col::FirstAlertAt)
        .order_by_asc(Col::Id)
        .all(conn)
        .await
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
    insert_numbered(new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (activity.first_event_at, activity.last_event_at),
        title,
        muted_by_downtime_id,
        Some(activity.historical),
    ))
    .await
}

/// Marks the incident a security case; idempotent, and the marker is never cleared.
pub async fn mark_security_case(org_id: &str, id: &str) -> Result<(), errors::Error> {
    mark_security_case_with(get_orm_client_rw().await, org_id, id)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

pub async fn mark_security_case_with(
    db: &DatabaseConnection,
    org_id: &str,
    id: &str,
) -> Result<(), sea_orm::DbErr> {
    let txn = db.begin().await?;
    crate::race_point!("rca_fence.before_reclassify_lock");
    super::rca_runs::locked(
        &txn,
        alert_incidents::Entity::find_by_id(id).filter(alert_incidents::Column::OrgId.eq(org_id)),
    )
    .one(&txn)
    .await?;
    let recorded = mark_security_case_in(&txn, org_id, id, None).await?;
    txn.commit().await?;
    incident_activity::nudge_if_recorded(org_id, id, recorded);
    Ok(())
}

pub async fn prepare_case_attachment(
    org_id: &str,
    id: &str,
    user_id: &str,
) -> Result<alert_incidents::Model, Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let mut case = lock_case_for_attachment(&txn, org_id, id).await?;
    let recorded = mark_security_case_in(&txn, org_id, id, Some(user_id)).await?;
    txn.commit().await?;
    case.lifecycle_epoch += i64::from(!case.security_case);
    incident_activity::nudge_if_recorded(org_id, id, recorded);
    case.security_case = true;
    Ok(case)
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
        .one(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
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
    promoted: PromotedIncident<'_>,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let PromotedIncident {
        severity,
        group_values,
        key_type,
        first_alert_at,
        title,
        owner_team_id,
    } = promoted;
    let client = get_orm_client_rw().await;
    let txn = client
        .begin()
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    let mut incident = new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (first_alert_at, first_alert_at),
        title,
        None,
        None,
    );
    incident.owner_team_id = Set(owner_team_id);
    let incident = insert_numbered_in(&txn, incident).await?;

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

/// Opens an incident with its first firing in the caller's transaction, which commits only
/// `Opened`; a fixed `id` places it once.
#[allow(clippy::too_many_arguments)]
pub async fn create_with_first_alert_in(
    txn: &DatabaseTransaction,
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
    row.alert_count = Set(1);
    if let Some(id) = id {
        lock_firing_incidents(txn, org_id, alert.alert_id, first_alert_at, id).await?;
        if let Some(holder) =
            find_incident_with_firing_with(txn, org_id, alert.alert_id, first_alert_at).await?
        {
            return Ok(Opening::Held(holder.id));
        }
    }
    // The id is the claim: of two attempts at one firing, the second inserts nothing.
    if !claim_opening_id(txn, &mut row, id, org_id).await? {
        return Ok(Opening::IdTaken);
    }
    let incident = row.try_into_model().map_err(db_err)?;
    let mut numbered: alert_incidents::ActiveModel = incident.into();
    number_incident_in(txn, &mut numbered).await?;
    let incident = numbered.update(txn).await?;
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
    }
    .insert(txn)
    .await
    .map_err(db_err)?;
    Ok(Opening::Opened(Box::new(incident)))
}

/// [`create_security_case`] with its first firing, inside the caller's transaction.
#[allow(clippy::too_many_arguments)]
pub async fn create_security_case_in(
    txn: &DatabaseTransaction,
    org_id: &str,
    severity: &str,
    group_values: serde_json::Value,
    key_type: &str,
    span: CaseActivity,
    title: Option<String>,
    muted_by_downtime_id: Option<String>,
    first: (&FirstAlert<'_>, i64, Option<CaseActivity>),
) -> Result<alert_incidents::Model, errors::Error> {
    let (alert, fired_at, activity) = first;
    let row = new_incident(
        org_id,
        severity,
        group_values,
        key_type,
        (span.first_event_at, span.last_event_at),
        title,
        muted_by_downtime_id,
        Some(span.historical),
    );
    let case = insert_numbered_in(txn, row).await?;
    link_firing(txn, &case.id, alert, fired_at, activity).await?;
    Ok(case)
}

/// Orders the incident creates that share `key` until the transaction ends; call it inside one.
pub async fn lock_correlation<C: ConnectionTrait>(
    conn: &C,
    key: &str,
) -> Result<(), errors::Error> {
    // SQLite has one write connection, so a transaction on it already excludes every other writer.
    if conn.get_database_backend() != sea_orm::DbBackend::Postgres {
        return Ok(());
    }
    // SET LOCAL keeps later lock waits in the create transaction bounded too.
    conn.execute_unprepared(&format!(
        "SET LOCAL lock_timeout = '{}s'",
        CORRELATION_LOCK_TIMEOUT_SECS
    ))
    .await
    .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    conn.execute(sea_orm::Statement::from_sql_and_values(
        sea_orm::DbBackend::Postgres,
        "SELECT pg_advisory_xact_lock(hashtext($1))",
        vec![key.into()],
    ))
    .await
    .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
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
        alert_id,
        alert_name,
        alert_kind,
        correlation_reason,
        labels: None,
        severity: None,
    };
    let linked = link_alert(incident_id, &alert, alert_fired_at, None, false).await?;
    Ok(matches!(
        linked,
        Linked::Joined {
            new_alert_type: true
        }
    ))
}

/// [`add_alert_to_incident`] that also stores the firing's labels and refuses a separated alert.
pub async fn add_labelled_alert_to_incident(
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
) -> Result<Linked, errors::Error> {
    link_alert(incident_id, alert, alert_fired_at, None, true).await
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
    let db = get_orm_client_rw().await;
    let txn = db.begin().await.map_err(db_err)?;
    let held = alert_incidents::Entity::find_by_id(incident_id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await
        .map_err(db_err)?;
    let stopped = if held.is_some_and(|incident| incident.status == "resolved") {
        reopen_with(&txn, org_id, incident_id, None)
            .await?
            .stopped_checks
    } else {
        Vec::new()
    };
    let new_alert_type = link_firing(&txn, incident_id, alert, alert_fired_at, None).await?;
    txn.commit().await.map_err(db_err)?;
    incident_recovery_checks::retire_stopped_triggers(db, org_id, stopped).await;
    Ok(Linked::Joined { new_alert_type })
}

/// [`add_alert_to_incident`] for a security case: its span widens to the firing's event time.
pub async fn add_firing_to_case(
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
    activity: CaseActivity,
) -> Result<bool, errors::Error> {
    let linked = link_alert(incident_id, alert, alert_fired_at, Some(activity), false).await?;
    Ok(matches!(
        linked,
        Linked::Joined {
            new_alert_type: true
        }
    ))
}

async fn link_alert(
    incident_id: &str,
    alert: &FirstAlert<'_>,
    alert_fired_at: i64,
    activity: Option<CaseActivity>,
    guard: bool,
) -> Result<Linked, errors::Error> {
    let db_err = |e: sea_orm::DbErr| Error::DbError(DbError::SeaORMError(e.to_string()));
    let client = get_orm_client_rw().await;
    let txn = client.begin().await.map_err(db_err)?;
    if guard && activity.is_none() && separated_locked(&txn, incident_id, alert.alert_id).await? {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Linked::Separated);
    }
    let is_new_alert_type = link_firing(&txn, incident_id, alert, alert_fired_at, activity).await?;
    txn.commit().await.map_err(db_err)?;
    Ok(Linked::Joined {
        new_alert_type: is_new_alert_type,
    })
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
    ArchivedIncident::check(&incident)?;
    edit_group_values_in(&txn, incident, edit).await?;
    txn.commit().await.map_err(db_err)
}

pub async fn attach_case_event(
    org_id: &str,
    id: &str,
    event_at: i64,
    event: IncidentEvent,
) -> Result<(), Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let case = lock_case_for_attachment(&txn, org_id, id).await?;
    if event_at < case.first_alert_at || event_at > case.last_alert_at {
        let first = case.first_alert_at.min(event_at);
        let last = case.last_alert_at.max(event_at);
        let mut active: alert_incidents::ActiveModel = case.into();
        active.first_alert_at = Set(first);
        active.last_alert_at = Set(last);
        active.updated_at = Set(chrono::Utc::now().timestamp_micros());
        active.update(&txn).await?;
    }
    let actor = match &event.event_type {
        IncidentEventType::EventAttached { user_id, .. } => Some(user_id.as_str()),
        _ => None,
    };
    let recorded = mark_security_case_in(&txn, org_id, id, actor).await?;
    super::incident_events::append_in(&txn, org_id, id, event).await?;
    txn.commit().await?;
    incident_activity::nudge_if_recorded(org_id, id, recorded);
    Ok(())
}

/// Joins a finding's firing unless another write placed it first.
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
    let held =
        lock_firing_incidents(&txn, org_id, alert.alert_id, alert_fired_at, incident_id).await?;
    if let Some(holder) =
        find_incident_with_firing_with(&txn, org_id, alert.alert_id, alert_fired_at).await?
    {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Joining::Held(holder.id));
    }
    if !held.iter().any(|id| id == incident_id) {
        return Err(Error::DbError(DbError::SeaORMError(
            "Incident not found".to_string(),
        )));
    }
    let new_alert_type = link_firing(&txn, incident_id, alert, alert_fired_at, None).await?;
    txn.commit().await.map_err(db_err)?;
    Ok(Joining::Joined { new_alert_type })
}

/// `owned` reports an owner-held incident whose firings all recovered as
/// [AutomaticResolution::Owned]; without it that incident is Kept.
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
    let txn = db.begin().await?;
    let now = chrono::Utc::now().timestamp_micros();
    let closed =
        resolve_guarded_in(&txn, org_id, id, CloseCaller::AlertRecovery, now, None).await?;
    if let GuardedClose::Closed {
        before,
        after,
        stopped_checks,
    } = closed
    {
        txn.commit().await?;
        incident_recovery_checks::retire_stopped_triggers(db, org_id, stopped_checks).await;
        return Ok(AutomaticResolution::Resolved { before, after });
    }
    txn.rollback().await?;
    Ok(match closed {
        GuardedClose::AlreadyResolved(before) => AutomaticResolution::AlreadyResolved(before),
        GuardedClose::Kept(KeptReason::Owned) if owned => AutomaticResolution::Owned,
        _ => AutomaticResolution::Kept,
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
    let Some(held) = held else {
        txn.rollback().await?;
        return Ok(None);
    };
    CaseFence::check_locked(&held)?;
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

/// [`update_status`] recording who resolved it; a write without a resolver leaves it as stored.
pub async fn update_status_by(
    org_id: &str,
    id: &str,
    status: &str,
    resolved_by: &str,
) -> Result<alert_incidents::Model, errors::Error> {
    let conn = get_orm_client_rw().await;
    update_status_by_with(conn, org_id, id, status, Some(resolved_by)).await
}

/// [`update_status`] on a given connection; resolve ends the mute, reopen clears resolve and ack.
pub async fn update_status_with(
    conn: &DatabaseConnection,
    org_id: &str,
    id: &str,
    status: &str,
) -> Result<alert_incidents::Model, errors::Error> {
    update_status_by_with(conn, org_id, id, status, None).await
}

/// [`update_status_by`] on a given connection.
pub async fn update_status_by_with(
    conn: &DatabaseConnection,
    org_id: &str,
    id: &str,
    status: &str,
    resolved_by: Option<&str>,
) -> Result<alert_incidents::Model, errors::Error> {
    if status == "open" {
        let reopened = reopen_with(conn, org_id, id, resolved_by).await?;
        incident_recovery_checks::retire_stopped_triggers(conn, org_id, reopened.stopped_checks)
            .await;
        return Ok(reopened.row);
    }
    Ok(write_status_with(
        conn,
        org_id,
        id,
        status,
        resolved_by,
        ResolutionEdit::default(),
    )
    .await?
    .row)
}

pub async fn update_resolution_with(
    conn: &DatabaseConnection,
    org_id: &str,
    id: &str,
    actor: &str,
    details: &ResolutionDetails,
) -> Result<alert_incidents::Model, errors::Error> {
    Ok(
        update_resolution_with_event(conn, org_id, id, actor, details)
            .await?
            .row,
    )
}

pub async fn update_resolution_with_event(
    conn: &DatabaseConnection,
    org_id: &str,
    id: &str,
    actor: &str,
    details: &ResolutionDetails,
) -> Result<Edited, errors::Error> {
    resolve_with_edit(
        conn,
        org_id,
        id,
        actor,
        ResolutionEdit {
            details: Some(details),
            fields: None,
            from_suggestion: false,
        },
    )
    .await
}

pub async fn resolve_with_edit(
    conn: &DatabaseConnection,
    org_id: &str,
    id: &str,
    actor: &str,
    edit: ResolutionEdit<'_>,
) -> Result<Edited, errors::Error> {
    write_status_with(conn, org_id, id, "resolved", Some(actor), edit).await
}

pub async fn cause_source_for(
    txn: &DatabaseTransaction,
    row: &alert_incidents::Model,
    cause: ResolutionCause,
    text: Option<&str>,
    from_suggestion: bool,
) -> Result<CauseSource, Error> {
    if !from_suggestion {
        if let Some(text) = text.map(str::trim).filter(|text| !text.is_empty())
            && row.rca_run_id.is_some()
            && super::rca_runs::matches_cause_verdict_with(txn, &row.org_id, &row.id, cause, text)
                .await?
        {
            return Ok(CauseSource::AiVerdict);
        }
        return Ok(CauseSource::Person);
    }
    let (Some(raw), Some(attempt)) = (&row.suggested_cause, &row.fix_attempt_id) else {
        return Ok(CauseSource::Person);
    };
    let suggestion = match serde_json::from_str::<SuggestedCause>(raw) {
        Ok(suggestion) => suggestion,
        Err(error) => {
            log::warn!(
                "Unreadable suggested cause for incident {}/{}: {error}",
                row.org_id,
                row.id
            );
            return Ok(CauseSource::Person);
        }
    };
    if row.security_case || suggestion.class != cause.as_str() {
        return Ok(CauseSource::Person);
    }
    let run = super::autoresolve_runs::get_with(txn, &row.org_id, &suggestion.run_id).await?;
    Ok(
        if run.is_some_and(|run| {
            run.incident_id.as_deref() == Some(row.id.as_str())
                && run.attempt_id.as_deref() == Some(attempt.as_str())
                && run.revision == suggestion.revision
        }) {
            CauseSource::AutoresolveConfirmed
        } else {
            CauseSource::Person
        },
    )
}

pub async fn reopen_by(
    org_id: &str,
    id: &str,
    actor: &str,
) -> Result<(alert_incidents::Model, Option<IncidentEvent>), errors::Error> {
    let db = get_orm_client_rw().await;
    let reopened = reopen_with(db, org_id, id, Some(actor)).await?;
    incident_recovery_checks::retire_stopped_triggers(db, org_id, reopened.stopped_checks).await;
    Ok((reopened.row, reopened.event))
}

pub async fn reopen_in(
    txn: &sea_orm::DatabaseTransaction,
    prior: alert_incidents::Model,
    mut event: Option<IncidentEvent>,
    now: i64,
) -> Result<Reopened, errors::Error> {
    use alert_incidents::Column as Col;

    let org = &prior.org_id;
    let id = &prior.id;
    ArchivedIncident::check(&prior)?;
    if prior.merged_into_id.is_some() {
        return Err(Error::OtherError(anyhow::Error::new(
            incident_recovery_checks::ClosedIncident("merged away"),
        )));
    }
    let reopen_count = prior.reopen_count + i32::from(prior.status == "resolved");
    let mut update = alert_incidents::Entity::update_many()
        .col_expr(Col::Status, Expr::value("open"))
        .col_expr(Col::UpdatedAt, Expr::value(now))
        .col_expr(Col::ResolvedAt, Expr::value(Option::<i64>::None))
        .col_expr(Col::ResolvedBy, Expr::value(Option::<String>::None))
        .col_expr(Col::AcknowledgedBy, Expr::value(Option::<String>::None))
        .col_expr(Col::AcknowledgedAt, Expr::value(Option::<i64>::None))
        .col_expr(Col::ReopenCount, Expr::value(reopen_count))
        .filter(Col::OrgId.eq(org))
        .filter(Col::Id.eq(id))
        .filter(Col::ReopenCount.eq(prior.reopen_count));
    if prior.status != "open" {
        update = update.col_expr(Col::LifecycleEpoch, epoch_bump());
    }
    let stopped_checks = if prior.status == "resolved" {
        let stopped =
            incident_recovery_checks::status_in(txn, &prior, RecoveryEvent::Reopen, now).await?;
        update = update
            .col_expr(Col::FixAttemptId, Expr::value(Option::<String>::None))
            .col_expr(Col::FixAppliedAt, Expr::value(Option::<i64>::None))
            .col_expr(Col::FixAppliedBy, Expr::value(Option::<String>::None))
            .col_expr(Col::RecoveryDueAt, Expr::value(Option::<i64>::None))
            .col_expr(Col::NotRecoveringAt, Expr::value(Option::<i64>::None))
            .col_expr(Col::MitigatedAt, Expr::value(Option::<i64>::None))
            .col_expr(Col::RecoveredAt, Expr::value(Option::<i64>::None))
            .col_expr(Col::SuggestedCause, Expr::value(Option::<String>::None))
            .col_expr(Col::ImpactEndAt, Expr::value(Option::<i64>::None));
        stopped
    } else {
        Vec::new()
    };
    let updated = Episode::of(&prior).held(update).exec(txn).await?;
    if updated.rows_affected != 1 {
        return Err(Error::DbError(DbError::SeaORMError(
            "Incident episode changed during reopen".to_owned(),
        )));
    }
    let reopened = get_with(txn, org, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_owned())))?;
    if let Some(event) = &mut event {
        super::incident_events::append_in(txn, org, id, event.clone()).await?;
        event.seq = super::incident_events::seq_with(txn, org, id).await?;
    }
    Ok(Reopened {
        row: reopened,
        event,
        stopped_checks,
    })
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
    acknowledge_with(get_orm_client_rw().await, org_id, id, user_id).await
}

pub async fn acknowledge_with(
    conn: &DatabaseConnection,
    org_id: &str,
    id: &str,
    user_id: &str,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    Ok(acknowledge_in_store(conn, org_id, id, user_id, None)
        .await?
        .map(|edited| edited.row))
}

/// Keeps the lead assignment under the same case check as the acknowledgement.
pub async fn acknowledge_with_lead(
    org_id: &str,
    id: &str,
    user_id: &str,
) -> Result<Option<Edited>, errors::Error> {
    Ok(claim_acknowledgement(org_id, id, user_id, Some(user_id))
        .await?
        .map(|claim| Edited {
            row: claim.row,
            event: claim.event,
        }))
}

pub async fn claim_acknowledgement(
    org_id: &str,
    id: &str,
    user_id: &str,
    lead_if_unset: Option<&str>,
) -> Result<Option<AckClaim>, errors::Error> {
    acknowledge_in_store(
        get_orm_client_rw().await,
        org_id,
        id,
        user_id,
        lead_if_unset,
    )
    .await
}

/// Moves the incident's ack to `user_id` only while `previous_holder` holds it; false otherwise.
pub async fn take_over_acknowledgement(
    org_id: &str,
    id: &str,
    previous_holder: &str,
    user_id: &str,
) -> Result<bool, errors::Error> {
    Ok(
        take_over_acknowledgement_row(org_id, id, previous_holder, user_id)
            .await?
            .is_some(),
    )
}

/// [`take_over_acknowledgement`] on a given connection.
pub async fn take_over_acknowledgement_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    previous_holder: &str,
    user_id: &str,
) -> Result<bool, errors::Error> {
    Ok(
        take_over_acknowledgement_row_with(conn, org_id, id, previous_holder, user_id)
            .await?
            .is_some(),
    )
}

pub async fn take_over_acknowledgement_row(
    org_id: &str,
    id: &str,
    previous_holder: &str,
    user_id: &str,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    take_over_acknowledgement_row_with(
        get_orm_client_rw().await,
        org_id,
        id,
        previous_holder,
        user_id,
    )
    .await
}

pub async fn take_over_acknowledgement_row_with<C: ConnectionTrait + TransactionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    previous_holder: &str,
    user_id: &str,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let txn = conn.begin().await?;
    let Some(row) = alert_incidents::Entity::find_by_id(id)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .lock(LockType::Update)
        .one(&txn)
        .await?
    else {
        txn.rollback().await?;
        return Ok(None);
    };
    ArchivedIncident::check(&row)?;
    if row.status != "acknowledged" || row.acknowledged_by.as_deref() != Some(previous_holder) {
        txn.rollback().await?;
        return Ok(None);
    }
    let now = chrono::Utc::now().timestamp_micros();
    let mut active: alert_incidents::ActiveModel = row.into();
    active.acknowledged_by = Set(Some(user_id.to_string()));
    active.acknowledged_at = Set(Some(now));
    active.updated_at = Set(now);
    let row = active.update(&txn).await?;
    txn.commit().await?;
    Ok(Some(row))
}

/// Clears the ack and reopens the incident only while `holder` holds it; false otherwise.
pub async fn unacknowledge(org_id: &str, id: &str, holder: &str) -> Result<bool, errors::Error> {
    Ok(unacknowledge_by(org_id, id, holder, holder)
        .await?
        .is_some())
}

pub async fn unacknowledge_by(
    org_id: &str,
    id: &str,
    holder: &str,
    actor: &str,
) -> Result<Option<Edited>, errors::Error> {
    unacknowledge_by_with(get_orm_client_rw().await, org_id, id, holder, actor).await
}

/// [`unacknowledge`] on a given connection.
pub async fn unacknowledge_with<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    holder: &str,
) -> Result<bool, errors::Error> {
    Ok(unacknowledge_by_with(conn, org_id, id, holder, holder)
        .await?
        .is_some())
}

pub async fn unacknowledge_by_with<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    holder: &str,
    actor: &str,
) -> Result<Option<Edited>, errors::Error> {
    let txn = conn.begin().await?;
    let changed = ownership::release_ack_in(&txn, org_id, id, holder, actor).await?;
    txn.commit().await?;
    Ok(changed)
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
    if let Some(row) = &locked {
        ArchivedIncident::check(row)?;
    }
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
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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
    let txn = get_orm_client_rw().await.begin().await?;
    let incident = get_locked(&txn, org_id, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_string())))?;
    CaseFence::check_locked(&incident)?;

    let mut active: alert_incidents::ActiveModel = incident.into();
    active.title = Set(Some(title.to_string()));
    active.updated_at = Set(chrono::Utc::now().timestamp_micros());

    let updated = active.update(&txn).await?;
    txn.commit().await?;
    Ok(updated)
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

    let mut active: alert_incidents::ActiveModel = incident.into();
    active.assigned_to = Set(assigned_to.map(str::to_string));
    active.updated_at = Set(chrono::Utc::now().timestamp_micros());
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

    let mut active: alert_incidents::ActiveModel = incident.into();
    active.severity = Set(severity.to_string());
    active.updated_at = Set(now);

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
    let Some(incident) = get_locked(&txn, org_id, id).await? else {
        txn.rollback().await?;
        return Ok(None);
    };
    CaseFence::check_locked(&incident)?;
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
    let mut active: alert_incidents::ActiveModel = incident.into();
    active.severity = Set(to.clone());
    active.updated_at = Set(chrono::Utc::now().timestamp_micros());
    active.update(&txn).await?;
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
    let mut query = list_columns(alert_incidents::Entity::find())
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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

/// One page of the list, keyset-paged on the sort column and `id`; `keep` filters in Rust.
pub async fn list_page(
    org_id: &str,
    query: &ListPageQuery,
    keep: Option<&ListKeep<'_>>,
) -> Result<ListPage, errors::Error> {
    list_page_on(
        get_orm_client_ro().await,
        get_orm_client_rw().await,
        org_id,
        query,
        keep,
    )
    .await
}

pub async fn list_page_on(
    replica: &DatabaseConnection,
    primary: &DatabaseConnection,
    org_id: &str,
    query: &ListPageQuery,
    keep: Option<&ListKeep<'_>>,
) -> Result<ListPage, errors::Error> {
    let mut rejected = Vec::new();
    loop {
        let mut page = list_page_excluding(replica, org_id, query, keep, &rejected).await?;
        if query.cases == CaseFilter::All || page.rows.is_empty() {
            return Ok(page);
        }
        let permitted: HashSet<_> = alert_incidents::Entity::find()
            .select_only()
            .column(alert_incidents::Column::Id)
            .column(alert_incidents::Column::SecurityCase)
            .filter(alert_incidents::Column::OrgId.eq(org_id))
            .filter(alert_incidents::Column::Id.is_in(page.rows.iter().map(|row| row.id.as_str())))
            .into_tuple::<(String, bool)>()
            .all(primary)
            .await
            .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
            .into_iter()
            .filter_map(|(id, security_case)| query.cases.keeps(security_case).then_some(id))
            .collect();
        page.rows.retain(|row| {
            if permitted.contains(&row.id) {
                return true;
            }
            rejected.push(row.id.clone());
            decrement_list_counts(&mut page.total, &mut page.counts_by_severity, &row.severity);
            false
        });
        if page
            .next
            .as_ref()
            .is_none_or(|cursor| permitted.contains(&cursor.id))
        {
            return Ok(page);
        }
        // The next request uses replica order, which can differ from primary order during lag.
    }
}

/// [`list_page`] on a given connection. Without `keep` the page, `total` and the counts are
/// read in SQL; with it every SQL-kept row is read once, so all three come from one pass.
pub async fn list_page_with<C: ConnectionTrait + StreamTrait>(
    client: &C,
    org_id: &str,
    query: &ListPageQuery,
    keep: Option<&ListKeep<'_>>,
) -> Result<ListPage, errors::Error> {
    list_page_excluding(client, org_id, query, keep, &[]).await
}

pub async fn list_merged_sources<C: ConnectionTrait>(
    client: &C,
    org: &str,
    page_ids: &[&str],
    cases: CaseFilter,
    limit: u64,
) -> Result<Vec<alert_incidents::Model>, sea_orm::DbErr> {
    let mut query = list_columns(alert_incidents::Entity::find())
        .filter(alert_incidents::Column::OrgId.eq(org))
        .filter(alert_incidents::Column::MergedIntoId.is_in(page_ids.iter().copied()))
        .filter(alert_incidents::Column::Id.is_not_in(page_ids.iter().copied()));
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }
    query
        .order_by_desc(alert_incidents::Column::LastAlertAt)
        .order_by_asc(alert_incidents::Column::Id)
        .limit(limit)
        .all(client)
        .await
}

pub async fn list_view_counts(
    org_id: &str,
    cases: CaseFilter,
    user: &str,
    team_ids: &[String],
) -> Result<ListViewCounts, Error> {
    list_view_counts_with(get_orm_client_rw().await, org_id, cases, user, team_ids).await
}

pub async fn set_impact_snapshot<'a>(
    org_id: &str,
    id: &str,
    headline: impl Into<ImpactSnapshot<'a>>,
    source: ImpactSource,
) -> Result<bool, Error> {
    let db = get_orm_client_rw().await;
    match headline.into() {
        ImpactSnapshot::Headline(headline) => {
            set_impact_snapshot_with(db, org_id, id, headline, source).await
        }
        ImpactSnapshot::Brief(snapshot) => {
            write_brief_snapshot(db, org_id, id, snapshot, source).await
        }
    }
}

/// The org's incidents with an `alert_kind` trigger, newest first, each with its first one.
pub async fn list_by_alert_kind(
    org_id: &str,
    alert_kind: &str,
    only: Option<&str>,
    limit: u64,
    offset: u64,
) -> Result<
    (
        Vec<(alert_incidents::Model, alert_incident_alerts::Model)>,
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
        Vec<(alert_incidents::Model, alert_incident_alerts::Model)>,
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
        .apply_if(only.is_none().then_some(()), |q, ()| {
            q.filter(alert_incidents::Column::ArchivedAt.is_null())
        })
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
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut first: HashMap<String, alert_incident_alerts::Model> = HashMap::new();
    for link in links {
        first.entry(link.incident_id.clone()).or_insert(link);
    }
    let rows = incidents
        .into_iter()
        .filter_map(|i| first.remove(&i.id).map(|l| (i, l)))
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
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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
    resolve_firings_fired_by_with(
        get_orm_client_rw().await,
        incident_id,
        alert_id,
        fired_by,
        resolved_at,
    )
    .await
}

/// Get alerts for an incident
pub async fn get_incident_alerts(
    incident_id: &str,
) -> Result<Vec<alert_incident_alerts::Model>, errors::Error> {
    get_incident_alerts_with(get_orm_client_ro().await, incident_id).await
}

pub async fn get_incident_alerts_with<C: ConnectionTrait>(
    client: &C,
    incident_id: &str,
) -> Result<Vec<alert_incident_alerts::Model>, errors::Error> {
    alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .order_by_desc(alert_incident_alerts::Column::AlertFiredAt)
        .order_by_asc(alert_incident_alerts::Column::AlertId)
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))
}

pub async fn count_no_impact_resolutions(
    client: &impl ConnectionTrait,
    org_id: &str,
    alert_ids: Vec<String>,
    since: i64,
) -> Result<Vec<AlertNoImpactCount>, sea_orm::DbErr> {
    let counts = alert_incident_alerts::Entity::find()
        .join(
            JoinType::InnerJoin,
            alert_incident_alerts::Relation::Incident.def(),
        )
        .filter(alert_incident_alerts::Column::AlertId.is_in(alert_ids))
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.eq("resolved"))
        .filter(alert_incidents::Column::CustomerImpact.eq(CustomerImpact::None.as_str()))
        .filter(alert_incidents::Column::ResolvedAt.gte(since))
        .filter(alert_incidents::Column::ArchivedAt.is_null())
        .filter(alert_incidents::Column::SecurityCase.eq(false))
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .column_as(
            Expr::col((
                alert_incident_alerts::Entity,
                alert_incident_alerts::Column::IncidentId,
            ))
            .count_distinct(),
            "count",
        )
        .group_by(alert_incident_alerts::Column::AlertId)
        .order_by_asc(alert_incident_alerts::Column::AlertId)
        .into_tuple::<(String, i64)>()
        .all(client)
        .await?;
    Ok(counts
        .into_iter()
        .map(|(alert_id, count)| AlertNoImpactCount {
            alert_id,
            count: count as u64,
        })
        .collect())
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

pub async fn configured_destinations_with(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
) -> Result<Vec<String>, sea_orm::DbErr> {
    let linked_alerts = Query::select()
        .column(alert_incident_alerts::Column::AlertId)
        .from(alert_incident_alerts::Entity)
        .and_where(Expr::col(alert_incident_alerts::Column::IncidentId).eq(incident))
        .to_owned();
    let rows = alerts::Entity::find()
        .filter(alerts::Column::Org.eq(org))
        .filter(alerts::Column::Id.in_subquery(linked_alerts))
        .order_by_asc(alerts::Column::Id)
        .select_only()
        .column(alerts::Column::Destinations)
        .into_tuple::<serde_json::Value>()
        .all(conn)
        .await?;

    let mut names = Vec::new();
    let mut seen = HashSet::new();
    for row in rows {
        let destinations: Vec<String> = serde_json::from_value(row).map_err(|error| {
            sea_orm::DbErr::Custom(format!("decode alert destinations: {error}"))
        })?;
        names.extend(
            destinations
                .into_iter()
                .filter(|name| seen.insert(name.clone())),
        );
    }
    Ok(names)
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

/// Every open AlertId incident holding a firing of `alert_id`.
pub async fn find_open_incidents_by_alert_id(
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Vec<alert_incidents::Model>, errors::Error> {
    find_open_incidents_by_alert_id_with(get_orm_client_ro().await, org_id, alert_id, cases).await
}

/// Reads through the supplied connection so correlation can see links under its lock.
pub async fn find_open_incident_by_alert_id_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    // Step 1: find all incident IDs that reference this alert_id in the junction table
    let rows = alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    if rows.is_empty() {
        return Ok(None);
    }

    let incident_ids: Vec<String> = rows.into_iter().map(|r| r.incident_id).collect();

    // Step 2: find the open AlertId incident from those IDs
    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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

/// Auto-resolve needs every key type when an alert clears.
/// [`find_open_incident_by_alert_id_with`] only considers `KeyType::AlertId` for correlation.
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
) -> Result<Vec<(String, Episode)>, errors::Error> {
    resolved_incidents_for_alert_with(get_orm_client_rw().await, org_id, alert_id, limit).await
}

/// [`resolved_incidents_for_alert`] against a caller-supplied connection.
pub async fn resolved_incidents_for_alert_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    alert_id: &str,
    limit: u64,
) -> Result<Vec<(String, Episode)>, errors::Error> {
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
        return Ok(Vec::new());
    }
    let resolved: Vec<(String, String, Option<i64>)> = alert_incidents::Entity::find()
        .select_only()
        .column(alert_incidents::Column::Id)
        .column(alert_incidents::Column::Status)
        .column(alert_incidents::Column::ResolvedAt)
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Status.eq("resolved"))
        .filter(alert_incidents::Column::Id.is_in(ids.clone()))
        .into_tuple()
        .all(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut resolved: HashMap<_, _> = resolved
        .into_iter()
        .map(|(id, status, resolved_at)| {
            (
                id,
                Episode {
                    status,
                    resolved_at,
                },
            )
        })
        .collect();
    Ok(ids
        .into_iter()
        .filter_map(|id| resolved.remove(&id).map(|episode| (id, episode)))
        .collect())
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
    count_open_filtered(org_id, CaseFilter::All).await
}

pub async fn count_open_filtered(org_id: &str, cases: CaseFilter) -> Result<u64, errors::Error> {
    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::ArchivedAt.is_null())
        .filter(alert_incidents::Column::Status.ne("resolved"));
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }
    query
        .count(get_orm_client_ro().await)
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

    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::ArchivedAt.is_null());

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

/// Merges `sources` into `target` in one transaction; returns the sources it closed.
pub async fn merge_cases(
    org_id: &str,
    target: &str,
    sources: &[String],
    severity: Option<&str>,
    resolved_by: &str,
) -> Result<Vec<String>, errors::Error> {
    let conn = get_orm_client_rw().await;
    merge_cases_with(conn, org_id, target, sources, severity, resolved_by).await
}

pub async fn absorb_case_firings(
    org: &str,
    target: &str,
    source: &str,
    reason: &str,
    edit_source: impl FnOnce(&mut serde_json::Value) -> bool,
) -> Result<Vec<alert_incident_alerts::Model>, Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let mut rows = lock_case_endpoints(&txn, org, [target, source]).await?;
    ArchivedIncident::check(
        rows.get(target)
            .ok_or_else(|| Error::Message("Target case not found".into()))?,
    )?;
    let source = rows
        .remove(source)
        .ok_or_else(|| Error::Message("Source case not found".into()))?;
    ArchivedIncident::check(&source)?;
    let links = get_incident_alerts_with(&txn, &source.id).await?;
    let mut seen = HashSet::new();
    for link in &links {
        if !seen.insert(link.alert_id.as_str()) {
            continue;
        }
        let firing = FirstAlert {
            alert_id: &link.alert_id,
            alert_name: &link.alert_name,
            alert_kind: &link.alert_kind,
            correlation_reason: reason,
            labels: link.labels.as_deref(),
            severity: link.severity.as_deref(),
        };
        link_firing(&txn, target, &firing, link.alert_fired_at, None).await?;
    }
    edit_group_values_in(&txn, source, edit_source).await?;
    txn.commit().await?;
    Ok(links)
}

/// [`merge_cases`] on a given connection.
pub async fn merge_cases_with<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    target: &str,
    sources: &[String],
    severity: Option<&str>,
    resolved_by: &str,
) -> Result<Vec<String>, errors::Error> {
    moves::merge_cases_with(conn, org_id, target, sources, severity, resolved_by).await
}

/// Get topology context from incident with proper deserialization
///
/// This is the SINGLE SOURCE OF TRUTH for topology deserialization.
/// Returns None if incident doesn't exist, has no topology, or deserialization fails.
pub async fn get_topology(
    org_id: &str,
    id: &str,
) -> Result<Option<config::meta::alerts::incidents::IncidentTopology>, errors::Error> {
    get_topology_with(get_orm_client_ro().await, org_id, id).await
}

pub async fn get_topology_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<config::meta::alerts::incidents::IncidentTopology>, errors::Error> {
    let incident = get_with(client, org_id, id).await?;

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
    // The pre-run reports are not part of the struct but are still read as v1 reports.
    if let (serde_json::Value::Object(new), Some(serde_json::Value::Object(mut old))) =
        (&mut topology_json, incident.topology_context.take())
    {
        for key in [V1_REPORT_KEY, V1_PREVIOUS_REPORTS_KEY] {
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

    // The primary: the firing just joined a row a replica may not have yet.
    let incident = get_with(client, org_id, id)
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
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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

    // The primary: the firing just joined a row a replica may not have yet.
    let incident = get_with(client, org_id, id)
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

/// Resolves the incidents in `scope` with no activity within the threshold, returning them.
pub async fn auto_resolve_stale(
    stale_threshold_micros: i64,
    scope: StaleScope<'_>,
) -> Result<(u64, Vec<AutoResolved>), errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    auto_resolve_stale_with(
        get_orm_client_rw().await,
        now.saturating_sub(stale_threshold_micros),
        now,
        scope,
    )
    .await
}

/// [auto_resolve_stale] on a given connection, for incidents with no activity since `cutoff`.
pub async fn auto_resolve_stale_with(
    client: &DatabaseConnection,
    cutoff: i64,
    now: i64,
    scope: StaleScope<'_>,
) -> Result<(u64, Vec<AutoResolved>), errors::Error> {
    const PAGE_SIZE: u64 = 500;

    let (org_id, cases) = match scope {
        StaleScope::Ops => (None, CaseFilter::NoCases),
        StaleScope::OrgCases(org_id) => (Some(org_id), CaseFilter::OnlyCases),
    };
    let mut resolved_ids = Vec::new();
    let mut after: Option<String> = None;
    loop {
        let mut query = stale_incidents_query(cutoff);
        if let Some(condition) = case_condition(cases) {
            query = query.filter(condition);
        }
        if let Some(org_id) = org_id {
            // A case's last alert is event time, so one opened or fed from old events must also be
            // idle.
            query = query
                .filter(alert_incidents::Column::OrgId.eq(org_id))
                .filter(alert_incidents::Column::UpdatedAt.lt(cutoff))
                .filter(alert_incidents::Column::CreatedAt.lt(cutoff));
        }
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

        crate::race_point!("alert_incidents.stale_before_lock");
        // One failing row must not drop the closes already committed; the next tick retries it.
        for candidate in &stale_incidents {
            match close_stale(client, candidate, cutoff, now, scope).await {
                Ok(closed) => resolved_ids.extend(closed),
                Err(e) => log::warn!(
                    "[INCIDENTS] stale sweep could not close {}/{}: {e}",
                    candidate.org_id,
                    candidate.id
                ),
            }
        }
        if !page_full {
            break;
        }
    }

    let count = resolved_ids.len() as u64;
    Ok((count, resolved_ids))
}

/// Old nodes can still insert incidents without numbers during a rolling upgrade.
pub async fn number_missing_incidents(limit: u64) -> Result<u64, errors::Error> {
    number_missing_incidents_with(get_orm_client_rw().await, limit).await
}

/// Deletes all alert incidents belonging to the given org.
pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    // Take the counter lock before deleting so an in-flight allocation can commit first.
    txn.execute(Statement::from_sql_and_values(
        txn.get_database_backend(),
        "INSERT INTO alert_incident_numbers (org_id, last_number) VALUES ($1, 0) \
         ON CONFLICT (org_id) DO UPDATE SET last_number = alert_incident_numbers.last_number",
        [org_id.into()],
    ))
    .await?;
    alert_incidents::Entity::delete_many()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .exec(&txn)
        .await?;
    super::rca_run_grades::delete_by_org(&txn, org_id).await?;
    alert_incident_numbers::Entity::delete_by_id(org_id)
        .exec(&txn)
        .await?;
    txn.commit().await?;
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
    let kept = alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .filter(alert_incident_alerts::Column::AlertId.ne(alert_id))
        .all(&txn)
        .await
        .map_err(db_err)?;
    if removed.is_empty() {
        txn.rollback().await.map_err(db_err)?;
        return Ok(Err(RemovalRefused::NotAMember));
    }
    let declared_at = if kept.is_empty() {
        let declared = super::incident_contexts::declared(&txn, org_id, incident_id)
            .await
            .map_err(db_err)?;
        let Some(declared) = declared else {
            txn.rollback().await.map_err(db_err)?;
            return Ok(Err(RemovalRefused::LastAlert));
        };
        Some(declared.created_at)
    } else {
        None
    };
    let moved_to = move_firings(
        &txn,
        &incident,
        &removed,
        FiringMove::Model {
            id: moved_to,
            muted_by,
            split,
        },
    )
    .await?;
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
    let opener = kept
        .iter()
        .min_by(|a, b| (a.alert_fired_at, &a.alert_id).cmp(&(b.alert_fired_at, &b.alert_id)));
    let pair = pair
        .zip(opener)
        .map(|(pair_for, opener)| pair_for(&opener.alert_id));
    if let Some(pair) = &pair {
        super::incident_membership::put_pair_with(&txn, pair.clone()).await?;
    }
    let now = chrono::Utc::now().timestamp_micros();
    let mut active: alert_incidents::ActiveModel = incident.clone().into();
    active.alert_count = Set(kept.len() as i32);
    active.first_alert_at = Set(kept
        .iter()
        .map(|l| l.alert_fired_at)
        .min()
        .or(declared_at)
        .unwrap_or(incident.first_alert_at));
    active.last_alert_at = Set(kept
        .iter()
        .map(|l| l.alert_fired_at)
        .max()
        .or(declared_at)
        .unwrap_or(incident.last_alert_at));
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

async fn move_firings(
    txn: &DatabaseTransaction,
    from: &alert_incidents::Model,
    firings: &[alert_incident_alerts::Model],
    mode: FiringMove<'_>,
) -> Result<String, Error> {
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
    row.alert_count = Set(firings.len() as i32);
    match mode {
        FiringMove::Model { id, muted_by, .. } => {
            if let Some(id) = id {
                row.id = Set(id.to_string());
            }
            if latest.resolved_at.is_some() {
                row.status = Set("resolved".to_string());
                row.resolved_at = Set(firings.iter().filter_map(|l| l.resolved_at).max());
                row.lifecycle_epoch = Set(1);
            } else {
                row.muted_by_downtime_id = Set(muted_by.map(str::to_string));
            }
        }
        FiringMove::Person { title, .. } => {
            row.owner_team_id = Set(from.owner_team_id.clone());
            if let Some(title) = title {
                row.title = Set(Some(title.to_owned()));
            }
        }
    }
    let opened = insert_numbered_in(txn, row).await?;
    let mut alerts = HashSet::new();
    for firing in firings {
        if !alerts.insert(firing.alert_id.as_str()) {
            continue;
        }
        let note = match mode {
            FiringMove::Model { split, .. } => Cow::Borrowed(split),
            FiringMove::Person { actor, .. } => {
                use config::meta::alerts::incidents::{InferredBy, SplitNote};
                Cow::Owned(SplitNote {
                    alert_id: firing.alert_id.clone(),
                    alert_name: firing.alert_name.clone(),
                    inferred_by: InferredBy::Person,
                    reason: "Split by a responder".to_string(),
                    actor: Some(actor.to_owned()),
                })
            }
        };
        let event = IncidentEvent::split_from(&note, &from.id, from.title.clone());
        super::incident_events::append_in(txn, &from.org_id, &opened.id, event).await?;
    }
    alert_incident_alerts::Entity::update_many()
        .col_expr(
            alert_incident_alerts::Column::IncidentId,
            Expr::value(opened.id.clone()),
        )
        .filter(alert_incident_alerts::Column::IncidentId.eq(&from.id))
        .filter(alert_incident_alerts::Column::AlertId.is_in(alerts.iter().copied()))
        .exec(txn)
        .await?;
    move_alert_episodes(txn, &from.id, &opened.id, alerts).await?;
    Ok(opened.id)
}

async fn move_alert_episodes(
    txn: &DatabaseTransaction,
    from: &str,
    to: &str,
    alerts: HashSet<&str>,
) -> Result<(), sea_orm::DbErr> {
    if alerts.is_empty() {
        return Ok(());
    }
    alert_states::Entity::update_many()
        .col_expr(alert_states::Column::EpisodeIncidentId, Expr::value(to))
        .filter(alert_states::Column::AlertId.is_in(alerts))
        .filter(alert_states::Column::EpisodeIncidentId.eq(from))
        .exec(txn)
        .await?;
    Ok(())
}

async fn lock_case_for_attachment(
    txn: &DatabaseTransaction,
    org_id: &str,
    id: &str,
) -> Result<alert_incidents::Model, Error> {
    let case = get_locked(txn, org_id, id)
        .await?
        .ok_or_else(|| Error::Message("Incident not found".to_string()))?;
    ArchivedIncident::check(&case)?;
    Ok(case)
}

async fn mark_security_case_in(
    txn: &DatabaseTransaction,
    org_id: &str,
    id: &str,
    actor: Option<&str>,
) -> Result<bool, sea_orm::DbErr> {
    let updated = alert_incidents::Entity::update_many()
        .col_expr(alert_incidents::Column::SecurityCase, Expr::value(true))
        .col_expr(alert_incidents::Column::LifecycleEpoch, epoch_bump())
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::Id.eq(id))
        .filter(alert_incidents::Column::SecurityCase.eq(false))
        .exec(txn)
        .await?;
    super::entity::rca_runs::Entity::update_many()
        .col_expr(super::entity::rca_runs::Column::Fenced, Expr::value(true))
        .filter(super::entity::rca_runs::Column::OrgId.eq(org_id))
        .filter(super::entity::rca_runs::Column::IncidentId.eq(id))
        .filter(super::entity::rca_runs::Column::State.is_in(["running", "waiting_input"]))
        .exec(txn)
        .await?;
    if updated.rows_affected == 0 {
        return Ok(false);
    }
    incident_activity::record_in(
        txn,
        org_id,
        id,
        ActivityKind::ReclassifiedCase,
        ActorKind::of_user(actor),
        None,
        config::utils::time::now_micros(),
    )
    .await
}

async fn lock_case_endpoints<'a>(
    txn: &DatabaseTransaction,
    org: &str,
    ids: impl IntoIterator<Item = &'a str>,
) -> Result<HashMap<String, alert_incidents::Model>, Error> {
    // Opposite merges must wait on the same first row.
    let rows = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org))
        .filter(alert_incidents::Column::Id.is_in(ids))
        .order_by_asc(incident_id_byte_order(txn))
        .lock(LockType::Update)
        .all(txn)
        .await?;
    Ok(rows.into_iter().map(|row| (row.id.clone(), row)).collect())
}

async fn edit_group_values_in(
    txn: &DatabaseTransaction,
    row: alert_incidents::Model,
    edit: impl FnOnce(&mut serde_json::Value) -> bool,
) -> Result<(), Error> {
    let mut dims = row.group_values.clone();
    if edit(&mut dims) {
        let mut active: alert_incidents::ActiveModel = row.into();
        active.group_values = Set(dims);
        active.updated_at = Set(chrono::Utc::now().timestamp_micros());
        active.update(txn).await?;
    }
    Ok(())
}

/// Built apart from the call so its shape is testable without a database.
fn security_case_search_query(
    org_id: &str,
    search: &CaseSearch,
) -> sea_orm::Select<alert_incidents::Entity> {
    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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

/// The list's columns; `topology_context` is skipped, the run summary feeds the list's AI cell.
fn list_columns(
    select: sea_orm::Select<alert_incidents::Entity>,
) -> sea_orm::Select<alert_incidents::Entity> {
    select
        .select_only()
        .column(alert_incidents::Column::Id)
        .column(alert_incidents::Column::OrgId)
        .column(alert_incidents::Column::Number)
        .column(alert_incidents::Column::Status)
        .column(alert_incidents::Column::Severity)
        .column(alert_incidents::Column::GroupValues)
        .column(alert_incidents::Column::KeyType)
        .column(alert_incidents::Column::FirstAlertAt)
        .column(alert_incidents::Column::LastAlertAt)
        .column(alert_incidents::Column::ResolvedAt)
        .column(alert_incidents::Column::ArchivedAt)
        .column(alert_incidents::Column::ArchivedBy)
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
        .column(alert_incidents::Column::OwnerTeamId)
        .column(alert_incidents::Column::ImpactStartAt)
        .column(alert_incidents::Column::FixAppliedAt)
        .column(alert_incidents::Column::FixAppliedBy)
        .column(alert_incidents::Column::FixAttemptId)
        .column(alert_incidents::Column::NotRecoveringAt)
        .column(alert_incidents::Column::RecoveryDueAt)
        .column(alert_incidents::Column::MitigatedAt)
        .column(alert_incidents::Column::ImpactHeadline)
        .column(alert_incidents::Column::ImpactSource)
        .column(alert_incidents::Column::CauseLine)
        .column(alert_incidents::Column::MergedIntoId)
        .column(alert_incidents::Column::IncidentTypeId)
        .column(alert_incidents::Column::ActivityN)
        // Not null, so the row cannot decode without it.
        .column(alert_incidents::Column::ReopenCount)
}

async fn list_page_excluding<C: ConnectionTrait + StreamTrait>(
    client: &C,
    org_id: &str,
    query: &ListPageQuery,
    keep: Option<&ListKeep<'_>>,
    excluded: &[String],
) -> Result<ListPage, errors::Error> {
    match keep {
        Some(keep) => list_page_kept(client, org_id, query, keep, excluded).await,
        None => list_page_sql(client, org_id, query, excluded).await,
    }
}

async fn list_page_sql<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    query: &ListPageQuery,
    excluded: &[String],
) -> Result<ListPage, errors::Error> {
    let counted = list_stored_filters(query, org_id, excluded)
        .select_only()
        .column(alert_incidents::Column::Severity)
        .column_as(alert_incidents::Column::Id.count(), "n")
        .group_by(alert_incidents::Column::Severity)
        .into_tuple::<(String, i64)>()
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut page = ListPage::default();
    for (severity, n) in counted {
        let n = u64::try_from(n).unwrap_or_default();
        if let Some(slot) = severity_slot(&severity) {
            page.counts_by_severity[slot] += n;
        }
        if query.severities.is_empty() || query.severities.contains(&severity) {
            page.total += n;
        }
    }
    let mut select = list_columns(list_row_filters(query, org_id, excluded));
    if let Some(cursor) = &query.after {
        select = select.filter(keyset_after(&query.sort.keys(), cursor));
    }
    let mut rows = list_order(select, query.sort)
        .offset(query.offset)
        .limit(query.limit + 1)
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let more = rows.len() as u64 > query.limit;
    rows.truncate(query.limit as usize);
    page.next = rows.last().filter(|_| more).map(|row| ListCursor {
        sort: query.sort.as_param(),
        key: query.sort.column.key_of(row),
        id: row.id.clone(),
    });
    page.rows = rows;
    Ok(page)
}

async fn list_page_kept<C: ConnectionTrait + StreamTrait>(
    client: &C,
    org_id: &str,
    query: &ListPageQuery,
    keep: &ListKeep<'_>,
    excluded: &[String],
) -> Result<ListPage, errors::Error> {
    let mut scan = Cow::Borrowed(query);
    loop {
        let (page, resume) = list_page_kept_batch(client, org_id, &scan, keep, excluded).await?;
        let Some(resume) = resume else {
            return Ok(page);
        };
        // An empty batch cannot publish a cursor, but its ordered boundary can advance the scan.
        let scan = scan.to_mut();
        scan.after = Some(resume);
        scan.offset = 0;
    }
}

async fn list_page_kept_batch<C: ConnectionTrait + StreamTrait>(
    client: &C,
    org_id: &str,
    query: &ListPageQuery,
    keep: &ListKeep<'_>,
    excluded: &[String],
) -> Result<(ListPage, Option<ListCursor>), errors::Error> {
    let mut candidates = list_page_candidates(query, org_id, excluded)
        .into_model::<CandidateRow>()
        .stream(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let mut page = ListPage::default();
    let mut picked = Vec::new();
    let mut skipped = 0;
    while let Some(row) = candidates
        .try_next()
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?
    {
        let candidate = ListCandidate {
            id: row.id,
            number: row.number,
            status: row.status,
            severity: row.severity,
            title: row.title,
            group_values: row.group_values,
        };
        if !keep(&candidate) {
            continue;
        }
        if let Some(slot) = severity_slot(&candidate.severity) {
            page.counts_by_severity[slot] += 1;
        }
        if !query.severities.is_empty() && !query.severities.contains(&candidate.severity) {
            continue;
        }
        page.total += 1;
        if row.after_cursor == 0 || picked.len() as u64 > query.limit {
            continue;
        }
        if skipped < query.offset {
            skipped += 1;
            continue;
        }
        let key = query.sort.column.key(ListSortRow {
            last_alert_at: row.last_alert_at,
            first_alert_at: row.first_alert_at,
            alert_count: row.alert_count,
            severity: &candidate.severity,
            title: candidate.title.as_deref(),
            updated_at: row.updated_at,
            impact_start_at: row.impact_start_at,
            status: &candidate.status,
            assigned: row.assigned_to.is_some(),
        });
        picked.push((candidate.id, key, candidate.severity));
    }
    drop(candidates);
    crate::race_point!("alert_incidents.list_before_reread");
    crate::race_point!("alert_incidents.list_resume_reread");
    let more = picked.len() as u64 > query.limit;
    picked.truncate(query.limit as usize);
    let ids: Vec<String> = picked.iter().map(|(id, ..)| id.clone()).collect();
    let mut rows = list_columns(list_row_filters(query, org_id, excluded))
        .filter(alert_incidents::Column::Id.is_in(ids.clone()))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    rows.sort_by_key(|row| ids.iter().position(|id| *id == row.id));
    let reread: HashSet<&str> = rows.iter().map(|row| row.id.as_str()).collect();
    for (_, _, severity) in picked
        .iter()
        .filter(|(id, ..)| !reread.contains(id.as_str()))
    {
        decrement_list_counts(&mut page.total, &mut page.counts_by_severity, severity);
    }
    // The cursor keeps the key the pass ordered by; the re-read above may see a newer one.
    let cursor_for = |(id, key, _): &(String, SortKey, String)| ListCursor {
        sort: query.sort.as_param(),
        key: key.clone(),
        id: id.clone(),
    };
    page.next = more
        .then(|| {
            picked
                .iter()
                .rev()
                .find(|(id, ..)| reread.contains(id.as_str()))
        })
        .flatten()
        .map(cursor_for);
    let resume = if more && rows.is_empty() {
        picked.last().map(cursor_for)
    } else {
        None
    };
    page.rows = rows;
    Ok((page, resume))
}

fn decrement_list_counts(total: &mut u64, counts_by_severity: &mut [u64; 4], severity: &str) {
    *total = total.saturating_sub(1);
    if let Some(slot) = severity_slot(severity) {
        counts_by_severity[slot] = counts_by_severity[slot].saturating_sub(1);
    }
}

fn list_row_filters(
    query: &ListPageQuery,
    org_id: &str,
    excluded: &[String],
) -> sea_orm::Select<alert_incidents::Entity> {
    let select = list_stored_filters(query, org_id, excluded);
    if query.severities.is_empty() {
        select
    } else {
        select.filter(alert_incidents::Column::Severity.is_in(query.severities.clone()))
    }
}

/// The org's rows that the list's stored-column filters keep, other than severity.
fn list_stored_filters(
    query: &ListPageQuery,
    org_id: &str,
    excluded: &[String],
) -> sea_orm::Select<alert_incidents::Entity> {
    use alert_incidents::Column;

    let mut select = query
        .archived
        .apply(alert_incidents::Entity::find().filter(Column::OrgId.eq(org_id)));
    if !excluded.is_empty() {
        select = select.filter(Column::Id.is_not_in(excluded.iter().map(String::as_str)));
    }
    if !query.statuses.is_empty() {
        select = select.filter(Column::Status.is_in(query.statuses.clone()));
    }
    if !query.phases.is_empty() {
        select = select.filter(
            query
                .phases
                .iter()
                .fold(Condition::any(), |any, phase| any.add(phase.condition())),
        );
    }
    if !query.ai_outcomes.is_empty() {
        select = select.filter(list_ai_outcome_condition(&query.ai_outcomes));
    }
    if !query.assigned_to.is_empty() {
        select = select.filter(
            query
                .assigned_to
                .iter()
                .fold(Condition::any(), |any, assignee| {
                    any.add(match assignee {
                        ListAssignee::User(user) => Column::AssignedTo.eq(user.as_str()),
                        ListAssignee::Unassigned => Column::AssignedTo.is_null(),
                    })
                }),
        );
    }
    if let Some(teams) = &query.owner_team_ids {
        select = select.filter(Column::OwnerTeamId.is_in(teams.clone()));
    }
    if let Some(start) = query.start_time {
        select = select.filter(Column::FirstAlertAt.gte(start));
    }
    if let Some(end) = query.end_time {
        select = select.filter(Column::FirstAlertAt.lte(end));
    }
    if let Some(condition) = case_condition(query.cases) {
        select = select.filter(condition);
    }
    if let Some(state) = query.review_state {
        let matching = incident_reviews::Entity::find()
            .select_only()
            .column(incident_reviews::Column::IncidentId)
            .filter(incident_reviews::Column::OrgId.eq(org_id))
            .filter(incident_reviews::Column::State.eq(state.as_str()))
            .filter(incident_reviews::Column::DeletedAt.is_null())
            .into_query();
        select = select.filter(Column::Id.in_subquery(matching));
    }
    apply_custom_field_filters(select, query, org_id)
}

fn apply_custom_field_filters(
    mut select: sea_orm::Select<alert_incidents::Entity>,
    query: &ListPageQuery,
    org_id: &str,
) -> sea_orm::Select<alert_incidents::Entity> {
    if !query.type_ids.is_empty() {
        let explicit: Vec<_> = query
            .type_ids
            .iter()
            .map(String::as_str)
            .filter(|id| *id != "default")
            .collect();
        let includes_default = query.type_ids.iter().any(|id| id == "default");
        let column = alert_incidents::Column::IncidentTypeId;
        select = select.filter(
            Condition::any()
                .add_option((!explicit.is_empty()).then(|| column.is_in(explicit)))
                .add_option(includes_default.then(|| column.is_null())),
        );
    }
    for filter in &query.field_filters {
        select = select.filter(list_field_matches(org_id, filter));
    }
    select
}

fn list_field_matches(org_id: &str, filter: &ListFieldFilter) -> SimpleExpr {
    use incident_field_values::Column;

    let values = match &filter.values {
        ListFieldValues::Text(values) => Column::ValueText.is_in(values.iter()).into_condition(),
        ListFieldValues::Number(values) => Column::ValueNum
            .is_in(values.iter().copied())
            .into_condition(),
        ListFieldValues::MultiSelect(values) => {
            values.iter().fold(Condition::any(), |any, value| {
                any.add(list_multi_select_matches(value))
            })
        }
    };
    let matching = Query::select()
        .column(Column::IncidentId)
        .from(incident_field_values::Entity)
        .and_where(Column::OrgId.eq(org_id))
        .and_where(Column::FieldId.eq(filter.field_id.as_str()))
        .and_where(
            Expr::col((incident_field_values::Entity, Column::IncidentId))
                .equals((alert_incidents::Entity, alert_incidents::Column::Id)),
        )
        .cond_where(values)
        .to_owned();
    Expr::exists(matching)
}

fn list_multi_select_matches(value: &str) -> Condition {
    let column = Expr::col((
        incident_field_values::Entity,
        incident_field_values::Column::ValueText,
    ));
    let escaped = value
        .replace('!', "!!")
        .replace('%', "!%")
        .replace('_', "!_");
    let matching = [
        format!("{escaped},%"),
        format!("%,{escaped}"),
        format!("%,{escaped},%"),
    ]
    .into_iter()
    .fold(
        Condition::any().add(column.clone().eq(value)),
        |any, pattern| any.add(column.clone().like(LikeExpr::new(pattern).escape('!'))),
    );
    // SQLite LIKE folds ASCII case, but option IDs are case-sensitive.
    let delimited = Expr::val(",")
        .binary(BinOper::Custom("||"), column)
        .binary(BinOper::Custom("||"), ",");
    let without = Func::cust(Alias::new("replace"))
        .arg(delimited.clone())
        .arg(format!(",{value},"))
        .arg("");
    Condition::all()
        .add(matching)
        .add(Expr::expr(without).ne(delimited))
}

fn list_ai_outcome_condition(outcomes: &[ListAiOutcome]) -> Condition {
    use rca_feedback::Column;

    let latest_verdict = Query::select()
        .column(Column::Verdict)
        .from(rca_feedback::Entity)
        .and_where(Column::TargetKind.eq("run"))
        .and_where(Column::DeletedAt.is_null())
        .and_where(
            Expr::col((rca_feedback::Entity, Column::RunId))
                .equals((alert_incidents::Entity, alert_incidents::Column::RcaRunId)),
        )
        .and_where(
            Expr::col((rca_feedback::Entity, Column::OrgId))
                .equals((alert_incidents::Entity, alert_incidents::Column::OrgId)),
        )
        .order_by(Column::UpdatedAt, Order::Desc)
        .order_by(Column::Id, Order::Desc)
        .limit(1)
        .to_owned();
    let verdict = SimpleExpr::SubQuery(None, Box::new(latest_verdict.into_sub_query_statement()));
    let selected: Vec<_> = outcomes
        .iter()
        .filter_map(|outcome| outcome.verdict())
        .collect();
    Condition::any()
        .add_option((!selected.is_empty()).then(|| Expr::expr(verdict.clone()).is_in(selected)))
        .add_option(
            outcomes
                .contains(&ListAiOutcome::None)
                .then(|| Expr::expr(verdict).is_null()),
        )
}

async fn list_view_counts_with(
    client: &impl ConnectionTrait,
    org_id: &str,
    cases: CaseFilter,
    user: &str,
    team_ids: &[String],
) -> Result<ListViewCounts, Error> {
    use alert_incidents::Column;

    let unarchived = || Condition::all().add(Column::ArchivedAt.is_null());
    let unresolved = unarchived()
        .add(Column::Status.ne("resolved"))
        .add(Column::MergedIntoId.is_null());
    let mut query = alert_incidents::Entity::find()
        .select_only()
        .expr_as(
            conditional_sum(unarchived().add(ListPhase::Open.condition())),
            "needs_response",
        )
        .expr_as(
            conditional_sum(unresolved.clone().add(Column::AssignedTo.eq(user))),
            "assigned_to_me",
        )
        .expr_as(
            conditional_sum(unresolved.add(Column::OwnerTeamId.is_in(team_ids.iter().cloned()))),
            "my_team",
        )
        .expr_as(conditional_sum(unarchived()), "all")
        .expr_as(
            conditional_sum(Condition::all().add(Column::ArchivedAt.is_not_null())),
            "archived",
        )
        .filter(Column::OrgId.eq(org_id));
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }
    let (needs_response, assigned_to_me, my_team, all, archived) = query
        .into_tuple::<(i64, i64, i64, i64, i64)>()
        .one(client)
        .await?
        .ok_or_else(|| Error::Message("Incident view count query returned no row".to_owned()))?;
    Ok(ListViewCounts {
        needs_response: needs_response as u64,
        assigned_to_me: assigned_to_me as u64,
        my_team: my_team as u64,
        all: all as u64,
        archived: archived as u64,
    })
}

async fn set_impact_snapshot_with(
    client: &impl ConnectionTrait,
    org_id: &str,
    id: &str,
    headline: &str,
    source: ImpactSource,
) -> Result<bool, Error> {
    use alert_incidents::Column;

    let updated = alert_incidents::Entity::update_many()
        .col_expr(Column::ImpactHeadline, Expr::value(headline))
        .col_expr(Column::ImpactSource, Expr::value(source.as_str()))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(client)
        .await?;
    Ok(updated.rows_affected == 1)
}

async fn write_brief_snapshot(
    db: &impl TransactionTrait,
    org: &str,
    id: &str,
    snapshot: BriefSnapshot<'_>,
    source: ImpactSource,
) -> Result<bool, Error> {
    let txn = db.begin().await?;
    let Some(row) = get_locked(&txn, org, id).await? else {
        return Ok(false);
    };
    if ArchivedIncident::check(&row).is_err() || row.security_case != snapshot.security_case {
        return Ok(false);
    }
    if !super::incident_events::record_snapshot_in(
        &txn,
        org,
        id,
        snapshot.expected_seq,
        crate::db::clock_micros(&txn).await?,
    )
    .await?
    {
        return Ok(false);
    }
    let mut active: alert_incidents::ActiveModel = row.into();
    active.impact_headline = Set(snapshot.headline.map(str::to_owned));
    active.impact_source = Set(snapshot.headline.map(|_| source.as_str().to_owned()));
    active.cause_line = Set(snapshot.cause_line.map(str::to_owned));
    active.update(&txn).await?;
    txn.commit().await?;
    Ok(true)
}

fn conditional_sum(condition: Condition) -> SimpleExpr {
    Func::coalesce([Func::sum(list_flag(condition)).into(), Expr::cust("0")]).into()
}

fn list_flag(condition: impl IntoCondition) -> SimpleExpr {
    Expr::case(condition, Expr::cust("1"))
        .finally(Expr::cust("0"))
        .into()
}

fn list_impact_start() -> SimpleExpr {
    Func::coalesce([
        Expr::col(alert_incidents::Column::ImpactStartAt).into(),
        Expr::col(alert_incidents::Column::FirstAlertAt).into(),
    ])
    .into()
}

fn list_order(
    select: sea_orm::Select<alert_incidents::Entity>,
    sort: ListSort,
) -> sea_orm::Select<alert_incidents::Entity> {
    sort.keys()
        .into_iter()
        .fold(select, |select, (expr, desc)| {
            select.order_by(expr, if desc { Order::Desc } else { Order::Asc })
        })
}

/// Every row the SQL filters but severity keep, in list order, flagged 1 past the cursor.
fn list_page_candidates(
    query: &ListPageQuery,
    org_id: &str,
    excluded: &[String],
) -> sea_orm::Select<alert_incidents::Entity> {
    let after = match &query.after {
        Some(cursor) => keyset_after(&query.sort.keys(), cursor),
        None => Expr::cust("1 = 1"),
    };
    let select = list_stored_filters(query, org_id, excluded)
        .select_only()
        .column(alert_incidents::Column::Id)
        .column(alert_incidents::Column::Number)
        .column(alert_incidents::Column::Status)
        .column(alert_incidents::Column::Severity)
        .column(alert_incidents::Column::Title)
        .column(alert_incidents::Column::GroupValues)
        .column(alert_incidents::Column::LastAlertAt)
        .column(alert_incidents::Column::FirstAlertAt)
        .column(alert_incidents::Column::AlertCount)
        .column(alert_incidents::Column::UpdatedAt)
        .column(alert_incidents::Column::ImpactStartAt)
        .column(alert_incidents::Column::AssignedTo)
        .expr_as(list_flag(after), "after_cursor");
    list_order(select, query.sort)
}

/// SQL compares every cursor key in its own order so ties use the database's collation.
fn keyset_after(keys: &[(SimpleExpr, bool)], cursor: &ListCursor) -> SimpleExpr {
    let mut values = cursor.key.values();
    values.push(cursor.id.clone().into());
    keys.iter()
        .zip(values)
        .rfold(
            None,
            |tail: Option<SimpleExpr>, ((expr, descending), value)| {
                let left = Expr::expr(expr.clone());
                let past = if *descending {
                    left.clone().lt(value.clone())
                } else {
                    left.clone().gt(value.clone())
                };
                Some(match tail {
                    Some(tail) => past.or(left.eq(value).and(tail)),
                    None => past,
                })
            },
        )
        .unwrap_or_else(|| Expr::cust("1 = 0"))
}

fn severity_slot(severity: &str) -> Option<usize> {
    ["P1", "P2", "P3", "P4"]
        .iter()
        .position(|known| *known == severity)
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

async fn acknowledge_in_store(
    conn: &DatabaseConnection,
    org_id: &str,
    id: &str,
    user_id: &str,
    lead_if_unset: Option<&str>,
) -> Result<Option<AckClaim>, Error> {
    let txn = conn.begin().await?;
    let Some(row) = get_locked(&txn, org_id, id).await? else {
        txn.rollback().await?;
        return Ok(None);
    };
    CaseFence::check_locked(&row)?;
    ArchivedIncident::check(&row)?;
    let open = row.status == "open";
    let lead = lead_if_unset.filter(|actor| {
        row.assigned_to.is_none()
            && (open
                || (row.status == "acknowledged"
                    && row.acknowledged_at.is_some()
                    && row
                        .acknowledged_by
                        .as_deref()
                        .is_some_and(|holder| holder.eq_ignore_ascii_case(actor))))
    });
    if !open && lead.is_none() {
        txn.rollback().await?;
        return Ok(Some(AckClaim {
            row,
            event: None,
            transitioned: false,
        }));
    }
    let now = chrono::Utc::now().timestamp_micros();
    let mut active: alert_incidents::ActiveModel = row.into();
    if open {
        active.status = Set("acknowledged".to_string());
        active.acknowledged_by = Set(Some(user_id.to_string()));
        active.acknowledged_at = Set(Some(now));
    }
    active.updated_at = Set(now);
    if let Some(lead) = lead {
        active.assigned_to = Set(Some(lead.to_owned()));
    }
    let row = active.update(&txn).await?;
    let event = if let Some(lead) = lead {
        let event = IncidentEvent::assignment_changed_via_ack(None, Some(lead.to_owned()), lead);
        Some(ownership::append_assignment_in(&txn, org_id, id, event).await?)
    } else {
        None
    };
    txn.commit().await?;
    Ok(Some(AckClaim {
        row,
        event,
        transitioned: open,
    }))
}

async fn write_status_with(
    conn: &DatabaseConnection,
    org_id: &str,
    id: &str,
    status: &str,
    resolved_by: Option<&str>,
    edit: ResolutionEdit<'_>,
) -> Result<Edited, errors::Error> {
    let txn = conn.begin().await?;
    let incident = get_locked(&txn, org_id, id)
        .await?
        .ok_or_else(|| Error::Message("Incident not found".to_owned()))?;
    if status == "resolved" {
        crate::race_point!("alert_incidents.after_resolve_lock");
    }
    CaseFence::check_locked(&incident)?;
    if matches!(status, "open" | "acknowledged") {
        ArchivedIncident::check(&incident)?;
    }

    let resolution = edit.details;
    let replaces_review = incident.cause_reviewed_at.is_some()
        && resolution
            .and_then(|details| details.resolution_cause)
            .is_some_and(|cause| incident.resolution_cause.as_deref() != Some(cause.as_str()));
    let correcting_closed = incident.status == "resolved" && replaces_review;
    if incident.status == "resolved"
        && let Some(details) = resolution
        && !has_resolution_details(&txn, &incident, details, correcting_closed).await?
    {
        return Err(Error::OtherError(ResolutionConflict.into()));
    }
    let now = chrono::Utc::now().timestamp_micros();
    if let Some(fields) = edit.fields {
        super::incident_field_values::apply_resolve_fields(
            &txn,
            &incident,
            fields,
            resolved_by.unwrap_or(SYSTEM_RESOLVER),
            now,
        )
        .await?;
    }
    // Like `acknowledge()`, an ack only takes an open incident, so a replica cannot undo a resolve.
    if (status == "acknowledged" && incident.status != "open")
        || ((resolution.is_some() || edit.fields.is_some())
            && incident.status == "resolved"
            && !correcting_closed)
    {
        txn.commit().await?;
        return Ok(Edited {
            row: incident,
            event: None,
        });
    }
    let cause_source = if let Some(details) = resolution
        && let Some(cause) = details.resolution_cause
    {
        Some(
            cause_source_for(
                &txn,
                &incident,
                cause,
                details.resolution_note.as_deref(),
                edit.from_suggestion,
            )
            .await?,
        )
    } else {
        None
    };
    let closing = status == "resolved" && !correcting_closed;
    let stopped = if closing {
        resolve_recovery_in(&txn, &incident, now).await?
    } else {
        Vec::new()
    };
    let recorded_at = if correcting_closed {
        now.max(incident.resolved_at.unwrap_or(now))
    } else {
        now
    };
    let next_epoch = (incident.status != status && matches!(status, "open" | "resolved"))
        .then(|| incident.lifecycle_epoch + 1);
    let (mut active, event) = if closing
        && let Some(edit) = resolution.and_then(resolution_window_edit)
        && let Some(actor) = resolved_by
    {
        let mut active = incident.clone().into();
        let event = edit.apply(&incident, &mut active, actor).flatten();
        if let Some(event) = &event {
            super::incident_events::append_in(&txn, org_id, id, event.clone()).await?;
        }
        (active, event)
    } else {
        (incident.into(), None)
    };
    active.status = Set(status.to_string());
    if let Some(next_epoch) = next_epoch {
        active.lifecycle_epoch = Set(next_epoch);
    }
    active.updated_at = Set(recorded_at);
    if replaces_review {
        active.cause_reviewed_by = Set(None);
        active.cause_reviewed_at = Set(None);
    }
    if let Some(source) = cause_source {
        active.cause_source = Set(Some(source.as_str().to_owned()));
    }
    if closing {
        active.resolved_at = Set(Some(now));
        // A manual reopen must run as a live incident, not stay muted forever.
        active.muted_by_downtime_id = Set(None);
        active.recovery_due_at = Set(None);
        if let Some(by) = resolved_by {
            active.resolved_by = Set(Some(by.to_string()));
        }
    }
    let resolution_event = resolution
        .zip(resolved_by)
        .map(|(details, actor)| apply_resolution(&mut active, details, actor, recorded_at));
    let row = active.update(&txn).await?;
    if let Some(event) = resolution_event {
        super::incident_events::append_in(&txn, org_id, id, event).await?;
    } else if closing
        && next_epoch.is_some()
        && !row.security_case
        && incident_activity::enabled()
        && super::autoresolve_runs::live_for_incident_with(&txn, org_id, id)
            .await?
            .is_some()
    {
        incident_activity::record_resolved_in(&txn, &row, resolved_by, now).await?;
    }
    txn.commit().await?;
    incident_recovery_checks::retire_stopped_triggers(conn, org_id, stopped).await;
    Ok(Edited { row, event })
}

fn resolution_window_edit(details: &ResolutionDetails) -> Option<FieldEdit> {
    if details.customer_impact == Some(CustomerImpact::None) {
        return Some(FieldEdit::ClearImpactWindow);
    }
    details.impact_window.map(|window| FieldEdit::ImpactWindow {
        start: window.start,
        end: window.end,
    })
}

async fn has_resolution_details(
    txn: &sea_orm::DatabaseTransaction,
    incident: &alert_incidents::Model,
    requested: &ResolutionDetails,
    correcting_closed: bool,
) -> Result<bool, sea_orm::DbErr> {
    if correcting_closed && requested.impact_window.is_none() {
        return Ok(true);
    }
    let events = super::incident_events::get_with(txn, &incident.org_id, &incident.id).await?;
    let mut recorded = events
        .iter()
        .rev()
        .take_while(|event| {
            !event.is_manual_reopen()
                && !matches!(
                    event.event_type,
                    IncidentEventType::Reopened {
                        transition_id: Some(_),
                        ..
                    }
                )
        })
        .filter_map(|event| match &event.event_type {
            IncidentEventType::ResolutionRecorded { details, .. }
                if incident.resolved_at.is_some_and(|at| event.timestamp >= at) =>
            {
                Some(details)
            }
            _ => None,
        });
    let Some(details) = recorded.next() else {
        return Ok(false);
    };
    // A reviewed-cause correction can append a record without the original window.
    let matches_window = requested.impact_window.is_none_or(|window| {
        details
            .impact_window
            .or_else(|| recorded.find_map(|details| details.impact_window))
            == Some(window)
    });
    let matches_details = correcting_closed
        || (requested
            .resolution_cause
            .is_none_or(|cause| details.resolution_cause == Some(cause))
            && requested
                .resolution_note
                .as_ref()
                .is_none_or(|note| details.resolution_note.as_ref() == Some(note))
            && requested
                .customer_impact
                .is_none_or(|impact| details.customer_impact == Some(impact)));
    Ok(matches_window && matches_details)
}

fn apply_resolution(
    active: &mut alert_incidents::ActiveModel,
    details: &ResolutionDetails,
    actor: &str,
    at: i64,
) -> IncidentEvent {
    if let Some(cause) = details.resolution_cause {
        active.resolution_cause = Set(Some(cause.as_str().to_owned()));
    }
    if let Some(note) = &details.resolution_note {
        active.resolution_note = Set(Some(note.clone()));
    }
    if let Some(impact) = details.customer_impact {
        active.customer_impact = Set(Some(impact.as_str().to_owned()));
    }
    IncidentEvent {
        timestamp: at,
        seq: 0,
        event_type: IncidentEventType::ResolutionRecorded {
            transition_id: config::ider::generate_ulid(at),
            actor: actor.to_owned(),
            details: details.clone(),
        },
    }
}

async fn resolve_recovery_in(
    txn: &sea_orm::DatabaseTransaction,
    row: &alert_incidents::Model,
    now: i64,
) -> Result<Vec<String>, errors::Error> {
    if row.fix_attempt_id.is_some() && row.status != "resolved" && row.merged_into_id.is_none() {
        return incident_recovery_checks::status_in(txn, row, RecoveryEvent::Resolve, now)
            .await
            .map_err(Into::into);
    }
    Ok(Vec::new())
}

async fn reopen_with(
    conn: &impl TransactionTrait,
    org: &str,
    id: &str,
    actor: Option<&str>,
) -> Result<Reopened, errors::Error> {
    let txn = conn.begin().await?;
    let prior = get_locked(&txn, org, id)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("Incident not found".to_owned())))?;
    CaseFence::check_locked(&prior)?;
    ArchivedIncident::check(&prior)?;
    if prior.merged_into_id.is_some() {
        return Err(Error::OtherError(anyhow::Error::new(
            incident_recovery_checks::ClosedIncident("merged away"),
        )));
    }
    if let Some(actor) = actor
        && prior.status == "open"
    {
        let reopen = if prior.reopen_count > 0 {
            let events = super::incident_events::get_with(&txn, org, id).await?;
            reopen_for_retry(events, actor)
        } else {
            None
        };
        txn.commit().await?;
        return Ok(Reopened {
            row: prior,
            event: reopen,
            stopped_checks: Vec::new(),
        });
    }
    let now = chrono::Utc::now().timestamp_micros();
    let event = actor
        .filter(|_| prior.status == "resolved")
        .map(|actor| IncidentEvent {
            timestamp: now,
            seq: 0,
            event_type: IncidentEventType::Reopened {
                transition_id: Some(config::ider::generate_ulid(now)),
                user_id: actor.to_owned(),
                reason: MANUAL_REOPEN_REASON.to_owned(),
            },
        });
    let reopened = reopen_in(&txn, prior, event, now).await?;
    txn.commit().await?;
    Ok(reopened)
}

fn reopen_for_retry(events: Vec<IncidentEvent>, actor: &str) -> Option<IncidentEvent> {
    for event in events.into_iter().rev() {
        match &event.event_type {
            IncidentEventType::Resolved { .. }
            | IncidentEventType::Merged { .. }
            | IncidentEventType::Unmerged { .. } => return None,
            IncidentEventType::Reopened {
                user_id,
                transition_id,
                ..
            } => {
                return (event.is_manual_reopen() && user_id == actor && transition_id.is_some())
                    .then_some(event);
            }
            _ => {}
        }
    }
    None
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
        .filter(alert_incidents::Column::ArchivedAt.is_null())
        .filter(alert_incidents::Column::Status.ne("resolved"));
    if let Some(condition) = case_condition(cases) {
        query = query.filter(condition);
    }
    query.order_by_desc(alert_incidents::Column::CreatedAt)
}

fn stale_incidents_query(cutoff: i64) -> sea_orm::Select<alert_incidents::Entity> {
    // Inlined, not bound: PostgreSQL's generic plan cannot match a bind to the partial index.
    alert_incidents::Entity::find()
        .filter(
            Expr::col(alert_incidents::Column::Status).ne(SimpleExpr::Constant("resolved".into())),
        )
        .filter(alert_incidents::Column::LastAlertAt.lt(cutoff))
}

async fn close_stale(
    client: &DatabaseConnection,
    candidate: &alert_incidents::Model,
    cutoff: i64,
    now: i64,
    scope: StaleScope<'_>,
) -> Result<Option<AutoResolved>, errors::Error> {
    let txn = client.begin().await?;
    let caller = match scope {
        StaleScope::Ops => CloseCaller::StaleSweep { cutoff },
        StaleScope::OrgCases(_) => CloseCaller::SecurityCaseSweep { cutoff },
    };
    let closed =
        resolve_guarded_in(&txn, &candidate.org_id, &candidate.id, caller, now, None).await?;
    let GuardedClose::Closed {
        before,
        stopped_checks,
        ..
    } = closed
    else {
        txn.rollback().await?;
        return Ok(None);
    };
    txn.commit().await?;
    incident_recovery_checks::retire_stopped_triggers(client, &before.org_id, stopped_checks).await;
    Ok(Some(AutoResolved {
        org_id: before.org_id,
        incident_id: before.id,
        muted_by_downtime_id: before.muted_by_downtime_id,
    }))
}

async fn number_missing_incidents_with(
    client: &DatabaseConnection,
    limit: u64,
) -> Result<u64, errors::Error> {
    use alert_incidents::{Column, Entity};

    let missing = Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::OrgId)
        .filter(Column::Number.is_null())
        .order_by_asc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .limit(limit)
        .into_tuple::<(String, String)>()
        .all(client)
        .await?;
    let mut numbered = 0;
    for (id, org_id) in missing {
        let txn = client.begin().await?;
        let number = allocate_number_in(&txn, &org_id).await?;
        let updated = Entity::update_many()
            .col_expr(Column::Number, Expr::value(number))
            .filter(Column::Id.eq(id))
            .filter(Column::Number.is_null())
            .exec(&txn)
            .await?;
        if updated.rows_affected == 0 {
            txn.rollback().await?;
        } else {
            txn.commit().await?;
            numbered += 1;
        }
    }
    Ok(numbered)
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
fn topology_for_storage(
    topology: &config::meta::alerts::incidents::IncidentTopology,
) -> Result<serde_json::Value, serde_json::Error> {
    let mut stored = topology.clone();
    for node in &mut stored.nodes {
        node.display_name = None;
    }
    let mut value = serde_json::to_value(&stored)?;
    // Older nodes require this key to decode the topology during a rolling upgrade.
    value["related_incident_ids"] = serde_json::json!([]);
    Ok(value)
}

async fn find_open_incident_containing_alert_with<C: ConnectionTrait>(
    client: &C,
    org_id: &str,
    alert_id: &str,
    cases: CaseFilter,
) -> Result<Option<alert_incidents::Model>, errors::Error> {
    let rows = alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::AlertId.eq(alert_id))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;

    if rows.is_empty() {
        return Ok(None);
    }

    let incident_ids: Vec<String> = rows.into_iter().map(|r| r.incident_id).collect();

    let mut query = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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

async fn resolve_firings_fired_by_with<C: ConnectionTrait>(
    conn: &C,
    incident_id: &str,
    alert_id: &str,
    fired_by: Option<i64>,
    resolved_at: i64,
) -> Result<u64, errors::Error> {
    use alert_incident_alerts::{Column as Col, Entity};
    let mut update = Entity::update_many()
        .col_expr(Col::ResolvedAt, Expr::value(Some(resolved_at)))
        .filter(Col::IncidentId.eq(incident_id))
        .filter(Col::AlertId.eq(alert_id))
        .filter(Col::ResolvedAt.is_null());
    if let Some(fired_by) = fired_by {
        update = update.filter(Col::AlertFiredAt.lte(fired_by));
    }
    Ok(update.exec(conn).await?.rows_affected)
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
    let links = alert_incident_alerts::Entity::find()
        .filter(alert_incident_alerts::Column::AlertId.is_in(alerts.keys().cloned()))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    let incident_ids: Vec<String> = links.iter().map(|l| l.incident_id.clone()).collect();
    let open: HashMap<String, alert_incidents::Model> = alert_incidents::Entity::find()
        .filter(alert_incidents::Column::OrgId.eq(org_id))
        .filter(alert_incidents::Column::ArchivedAt.is_null())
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
        .filter_map(|l| {
            let incident = open.get(&l.incident_id)?;
            let keeps = alerts.get(&l.alert_id)?.keeps(incident.security_case);
            keeps.then(|| (l.alert_id, incident.clone()))
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection, Schema};

    use super::*;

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

    pub(super) async fn incidents_db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        for stmt in [
            Schema::new(backend).create_table_from_entity(alert_incidents::Entity),
            Schema::new(backend).create_table_from_entity(alert_incident_numbers::Entity),
            Schema::new(backend)
                .create_table_from_entity(super::super::entity::incident_events::Entity),
            Schema::new(backend)
                .create_table_from_entity(super::super::entity::incident_recovery_checks::Entity),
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
        let found_ids: Vec<_> = found.iter().map(|(id, _)| id).collect();
        assert_eq!(found_ids, [&quiet, &oldest]);
        assert!(!found_ids.contains(&&open));
        let latest_two = resolved_incidents_for_alert_with(&db, "acme", "a1", 2)
            .await
            .unwrap();
        assert_eq!(latest_two.len(), 1);
        assert_eq!(latest_two[0].0, quiet);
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
    async fn a_persons_resolve_records_them_and_a_reopen_clears_it() {
        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        let resolved = update_status_by_with(&db, "acme", &incident.id, "resolved", Some("p@a.io"))
            .await
            .unwrap();
        assert_eq!(resolved.resolved_by.as_deref(), Some("p@a.io"));
        let reopened = update_status_with(&db, "acme", &incident.id, "open")
            .await
            .unwrap();
        assert_eq!(reopened.resolved_by, None);
        assert_eq!(reopened.lifecycle_epoch, resolved.lifecycle_epoch + 1);
        let still_open = update_status_with(&db, "acme", &incident.id, "open")
            .await
            .unwrap();
        assert_eq!(still_open.lifecycle_epoch, reopened.lifecycle_epoch);
    }

    #[tokio::test]
    async fn a_resolve_clears_the_mute_so_a_manual_reopen_is_live() {
        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        let ack = update_status_with(&db, "acme", &incident.id, "acknowledged")
            .await
            .unwrap();
        assert_eq!(ack.muted_by_downtime_id.as_deref(), Some("dt-1"));
        assert_eq!(ack.lifecycle_epoch, incident.lifecycle_epoch);
        let resolved = update_status_with(&db, "acme", &incident.id, "resolved")
            .await
            .unwrap();
        assert_eq!(resolved.muted_by_downtime_id, None);
        assert!(resolved.resolved_at.is_some());
        assert_eq!(resolved.lifecycle_epoch, ack.lifecycle_epoch + 1);
        let still_resolved = update_status_with(&db, "acme", &incident.id, "resolved")
            .await
            .unwrap();
        assert_eq!(still_resolved.lifecycle_epoch, resolved.lifecycle_epoch);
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
    async fn recovery_reopen_retry_returns_the_existing_transition() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        let id = fired_into(&db, "resolved", 1).await;
        let first = reopen_with(&db, "acme", &id, Some("ana")).await.unwrap();
        let event = serde_json::to_value(first.event.unwrap()).unwrap();
        let retried = reopen_with(&db, "acme", &id, Some("ana")).await.unwrap();
        assert_eq!(retried.row.updated_at, first.row.updated_at);
        assert_eq!(retried.row.reopen_count, first.row.reopen_count);
        assert_eq!(serde_json::to_value(retried.event.unwrap()).unwrap(), event);
        assert!(
            reopen_with(&db, "acme", &id, Some("bea"))
                .await
                .unwrap()
                .event
                .is_none()
        );
        assert_eq!(
            super::super::incident_events::get_with(&db, "acme", &id)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn a_reopen_clears_the_resolve_and_the_acknowledgement() {
        for (_, db, schema) in list_backends().await {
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

            let txn = db.begin().await.unwrap();
            let reopened = reopen_with(&txn, "acme", &incident.id, None)
                .await
                .unwrap()
                .row;
            assert_eq!(reopened.status, "open");
            assert_eq!(reopened.resolved_at, None);
            assert_eq!(reopened.acknowledged_by, None);
            assert_eq!(reopened.acknowledged_at, None);
            assert_eq!(reopened.reopen_count, 1);
            txn.commit().await.unwrap();
            let repeated = update_status_with(&db, "acme", &incident.id, "open")
                .await
                .unwrap();
            assert_eq!(repeated.reopen_count, reopened.reopen_count);
            drop_list_schema(schema).await;
        }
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

    #[tokio::test]
    async fn reclassification_bumps_the_epoch_once() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let table =
            Schema::new(backend).create_table_from_entity(super::super::entity::rca_runs::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        let id = incident_at(&db, "acme", 100).await;
        let before = get_with(&db, "acme", &id).await.unwrap().unwrap();
        assert!(!before.security_case);

        for _ in 0..2 {
            mark_security_case_with(&db, "acme", &id).await.unwrap();
            let after = get_with(&db, "acme", &id).await.unwrap().unwrap();
            assert!(after.security_case);
            assert_eq!(after.lifecycle_epoch, before.lifecycle_epoch + 1);
        }
    }

    /// SQLite, then a Postgres schema of its own when `ZO_META_POSTGRES_DSN` is set.
    async fn list_backends() -> Vec<(&'static str, DatabaseConnection, Option<String>)> {
        let mut out = vec![("sqlite", incidents_db().await, None)];
        if let Some((db, schema)) = postgres_list_backend().await {
            crate::table::migration::create_incident_recovery_checks_for_test(&db)
                .await
                .unwrap();
            out.insert(0, ("postgres", db, Some(schema)));
        }
        out
    }

    async fn postgres_list_backend() -> Option<(DatabaseConnection, String)> {
        let dsn = std::env::var("ZO_META_POSTGRES_DSN").unwrap_or_default();
        if dsn.trim().is_empty() {
            return None;
        }
        let schema = format!("ail_test_{}", config::ider::generate().to_ascii_lowercase());
        let admin = Database::connect(&dsn).await.unwrap();
        admin
            .execute_unprepared(&format!(r#"CREATE SCHEMA "{schema}""#))
            .await
            .unwrap();
        let mut options = sea_orm::ConnectOptions::new(dsn);
        options
            .max_connections(1)
            .set_schema_search_path(schema.clone());
        let db = Database::connect(options).await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incidents::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        Some((db, schema))
    }

    async fn drop_list_schema(schema: Option<String>) {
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

    /// An `acme` incident last active at `last`, first seen at `last - 1`.
    async fn listed(
        db: &DatabaseConnection,
        severity: &str,
        status: &str,
        last: i64,
        edit: impl FnOnce(&mut alert_incidents::ActiveModel),
    ) -> String {
        let mut incident = new_incident(
            "acme",
            severity,
            serde_json::json!({"service": "payments"}),
            "service",
            (last - 1, last),
            None,
            None,
            None,
        );
        incident.status = Set(status.to_string());
        edit(&mut incident);
        incident.insert(db).await.unwrap().id
    }

    /// Without `keep` the SQL path runs, and must agree with the Rust pass keeping every row.
    async fn page_of(
        db: &DatabaseConnection,
        query: &ListPageQuery,
        keep: Option<&ListKeep<'_>>,
    ) -> (Vec<String>, ListPage) {
        let page = list_page_with(db, "acme", query, keep).await.unwrap();
        if keep.is_none() {
            let every = list_page_with(db, "acme", query, Some(&|_: &ListCandidate| true))
                .await
                .unwrap();
            assert_eq!(page, every, "the SQL page and the Rust pass disagree");
        }
        (page.rows.iter().map(|r| r.id.clone()).collect(), page)
    }

    #[tokio::test]
    async fn custom_field_filters_match_delimited_options_and_typed_numbers() {
        for db in
            crate::table::migration::sqlite_and_postgres_for_test("custom_field_filters").await
        {
            let backend = db.get_database_backend();
            for table in [
                Schema::new(backend).create_table_from_entity(alert_incidents::Entity),
                Schema::new(backend).create_table_from_entity(incident_field_values::Entity),
            ] {
                db.execute(backend.build(&table)).await.unwrap();
            }

            let mut matched = Vec::new();
            for (offset, (choices, number, kind, keep)) in [
                ("A%_!", Some(2.0), None, true),
                ("A%_!,b", Some(2.0), None, true),
                ("b,A%_!", Some(2.0), None, true),
                ("b,A%_!,c", Some(2.0), None, true),
                ("b,a%_!,c", Some(2.0), None, false),
                ("b,Axy!,c", Some(2.0), None, false),
                ("b,xA%_!,c", Some(2.0), None, false),
                ("b,A%_!x,c", Some(2.0), None, false),
                ("A%_!", None, None, false),
                ("A%_!", Some(2.0), Some("other"), false),
            ]
            .into_iter()
            .enumerate()
            {
                let id = listed(&db, "P2", "open", 100 + offset as i64, |row| {
                    row.incident_type_id = Set(kind.map(str::to_owned));
                })
                .await;
                for (field, text, num) in [
                    ("choices", Some(choices), None),
                    ("weight", number.is_none().then_some("2.0"), number),
                ] {
                    incident_field_values::ActiveModel {
                        org_id: Set("acme".into()),
                        incident_id: Set(id.clone()),
                        field_id: Set(field.into()),
                        value_text: Set(text.map(str::to_owned)),
                        value_num: Set(num),
                        updated_by: Set("user".into()),
                        updated_at: Set(100),
                    }
                    .insert(&db)
                    .await
                    .unwrap();
                }
                if keep {
                    matched.push(id);
                }
            }
            matched.reverse();

            let query = ListPageQuery {
                type_ids: vec!["default".into()],
                field_filters: vec![
                    ListFieldFilter {
                        field_id: "choices".into(),
                        values: ListFieldValues::MultiSelect(vec!["A%_!".into()]),
                    },
                    ListFieldFilter {
                        field_id: "weight".into(),
                        values: ListFieldValues::Number(vec![2.0]),
                    },
                ],
                limit: 20,
                ..Default::default()
            };
            let (rows, page) = page_of(&db, &query, None).await;
            assert_eq!(rows, matched);
            assert_eq!(page.total, 4);
            assert_eq!(page.counts_by_severity, [0, 4, 0, 0]);
        }
    }

    #[tokio::test]
    async fn gaps_a_g1_list_pages_exclude_cases_hidden_by_replica_lag() {
        use crate::table::migration::sqlite_and_postgres_for_test;

        let replicas = sqlite_and_postgres_for_test("list_cases_replica").await;
        let primaries = sqlite_and_postgres_for_test("list_cases_primary").await;
        for (replica, primary) in replicas.into_iter().zip(primaries) {
            for (db, security_case) in [(&replica, false), (&primary, true)] {
                let backend = db.get_database_backend();
                let stmt = Schema::new(backend).create_table_from_entity(alert_incidents::Entity);
                db.execute(backend.build(&stmt)).await.unwrap();
                listed(db, "P2", "open", 100, |row| {
                    row.id = Set("incident-1".to_string());
                    row.security_case = Set(security_case);
                })
                .await;
            }
            let query = ListPageQuery {
                cases: CaseFilter::NoCases,
                limit: 10,
                ..Default::default()
            };
            let keep = |_: &ListCandidate| true;
            for filter in [None, Some(&keep as &ListKeep<'_>)] {
                let page = list_page_on(&replica, &primary, "acme", &query, filter)
                    .await
                    .unwrap();
                assert!(page.rows.is_empty());
                assert_eq!(page.total, 0);
                assert_eq!(page.counts_by_severity, [0; 4]);
            }
        }
    }

    #[tokio::test]
    async fn gaps_b1_list_cursors_never_anchor_to_a_case_rejected_by_primary() {
        let Some((replica, replica_schema)) = postgres_list_backend().await else {
            return;
        };
        let (primary, primary_schema) = postgres_list_backend().await.unwrap();
        for (id, started, case) in [
            ("first-visible", 50, false),
            ("hidden-boundary", 40, true),
            ("hidden-next", 30, true),
            ("second-visible", 20, false),
            ("third-visible", 10, false),
        ] {
            let primary_start = if id == "second-visible" { 5 } else { started };
            for (db, marked, impact_start) in
                [(&replica, false, started), (&primary, case, primary_start)]
            {
                listed(db, "P2", "open", started, |row| {
                    row.id = Set(id.into());
                    row.impact_start_at = Set(Some(impact_start));
                    row.security_case = Set(marked);
                })
                .await;
            }
        }
        let keep = |row: &ListCandidate| row.group_values["service"] == "payments";
        for keep in [None, Some(&keep as &ListKeep<'_>)] {
            for (limit, offset, expected_pages) in [
                (
                    2,
                    0,
                    vec![
                        vec!["first-visible", "second-visible"],
                        vec!["third-visible"],
                    ],
                ),
                (
                    1,
                    0,
                    vec![
                        vec!["first-visible"],
                        vec!["second-visible"],
                        vec!["third-visible"],
                    ],
                ),
                (1, 1, vec![vec!["second-visible"], vec!["third-visible"]]),
            ] {
                let mut query = ListPageQuery {
                    cases: CaseFilter::NoCases,
                    sort: ListSort::parse("needs_response").unwrap(),
                    limit,
                    offset,
                    ..Default::default()
                };
                let mut pages = expected_pages.into_iter().peekable();
                while let Some(expected) = pages.next() {
                    let page = list_page_on(&replica, &primary, "acme", &query, keep)
                        .await
                        .unwrap();
                    let ids: Vec<_> = page.rows.iter().map(|row| row.id.as_str()).collect();
                    assert_eq!(ids, expected);
                    if ids.contains(&"second-visible") {
                        assert_eq!(page.total, 3);
                        assert_eq!(page.counts_by_severity, [0, 3, 0, 0]);
                    }
                    assert_eq!(page.next.is_some(), pages.peek().is_some());
                    query.after = page.next.map(|cursor| {
                        let cursor = ListCursor::decode(&cursor.encode()).unwrap();
                        let row = page.rows.last().unwrap();
                        assert_eq!(cursor.id, row.id);
                        assert_eq!(cursor.key, query.sort.column.key_of(row));
                        cursor
                    });
                    query.offset = 0;
                }
            }
        }
        drop_list_schema(Some(replica_schema)).await;
        drop_list_schema(Some(primary_schema)).await;
    }

    #[tokio::test]
    async fn list_pages_read_the_stored_recovery_fields_and_snapshots() {
        let db = incidents_db().await;
        let id = listed(&db, "P2", "resolved", 20, |row| {
            row.number = Set(Some(7));
            row.fix_applied_at = Set(Some(21));
            row.fix_applied_by = Set(Some("lead@example.com".to_string()));
            row.fix_attempt_id = Set(Some("attempt-1".to_string()));
            row.not_recovering_at = Set(Some(22));
            row.recovery_due_at = Set(Some(23));
            row.mitigated_at = Set(Some(24));
            row.impact_headline = Set(Some("Checkout down".to_string()));
            row.cause_line = Set(Some("Payment overload".to_string()));
            row.merged_into_id = Set(Some("inc-2".to_string()));
            row.security_case = Set(true);
        })
        .await;
        let query = ListPageQuery {
            limit: 10,
            ..Default::default()
        };
        let (ids, page) = page_of(&db, &query, None).await;
        assert_eq!(ids, std::slice::from_ref(&id));
        let row = &page.rows[0];
        assert_eq!(row.number, Some(7));
        assert_eq!(row.fix_applied_at, Some(21));
        assert_eq!(row.fix_applied_by.as_deref(), Some("lead@example.com"));
        assert_eq!(row.fix_attempt_id.as_deref(), Some("attempt-1"));
        assert_eq!(row.not_recovering_at, Some(22));
        assert_eq!(row.recovery_due_at, Some(23));
        assert_eq!(row.mitigated_at, Some(24));
        assert_eq!(row.impact_headline.as_deref(), Some("Checkout down"));
        assert_eq!(row.cause_line.as_deref(), Some("Payment overload"));
        assert_eq!(row.merged_into_id.as_deref(), Some("inc-2"));
        assert!(row.security_case);
        let keep = |row: &ListCandidate| row.number == Some(7);
        let (ids, _) = page_of(&db, &query, Some(&keep)).await;
        assert_eq!(ids, [id]);
    }

    #[tokio::test]
    async fn kept_list_pages_exclude_incidents_reclassified_before_the_reread() {
        let db = incidents_db().await;
        let reclassified = listed(&db, "P2", "open", 20, |_| {}).await;
        let visible = listed(&db, "P2", "open", 10, |_| {}).await;
        let query = ListPageQuery {
            cases: CaseFilter::NoCases,
            limit: 10,
            ..Default::default()
        };
        let race = crate::race::Barriers::new();
        race.arm("alert_incidents.list_before_reread", 2)
            .arm("alert_incidents.list_resume_reread", 2);
        let read = race.run(page_of(&db, &query, Some(&|_: &ListCandidate| true)));
        let reclassify = async {
            race.wait("alert_incidents.list_before_reread").await;
            alert_incidents::Entity::update_many()
                .col_expr(alert_incidents::Column::SecurityCase, Expr::value(true))
                .filter(alert_incidents::Column::Id.eq(reclassified.as_str()))
                .exec(&db)
                .await
                .unwrap();
            race.wait("alert_incidents.list_resume_reread").await;
        };
        let ((ids, page), ()) = tokio::join!(read, reclassify);
        race.assert_all_met();
        assert_eq!(ids, [visible]);
        assert_eq!(page.total, 1);
        assert_eq!(page.counts_by_severity, [0, 1, 0, 0]);
        assert!(page.next.is_none());
    }

    #[tokio::test]
    async fn gaps_b1_kept_list_rereads_phase_outcome_assignee_team_and_severity() {
        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        crate::table::migration::create_rca_feedback_for_test(&db)
            .await
            .unwrap();
        let owner = "owner@acme.io";
        for (index, id) in [
            "phase", "outcome", "assignee", "team", "severity", "visible",
        ]
        .into_iter()
        .enumerate()
        {
            let run_id = format!("{id}-run");
            listed(&db, "P2", "open", index as i64 + 1, |row| {
                row.id = Set(id.into());
                row.assigned_to = Set(Some(owner.into()));
                row.owner_team_id = Set(Some("ops".into()));
                row.rca_run_id = Set(Some(run_id.clone()));
            })
            .await;
            rca_feedback::ActiveModel {
                id: Set(format!("{id}-feedback")),
                org_id: Set("acme".into()),
                incident_id: Set(id.into()),
                run_id: Set(run_id.clone()),
                target_kind: Set("run".into()),
                target_id: Set(run_id),
                verdict: Set("correct".into()),
                author_email: Set(owner.into()),
                created_at: Set(1),
                updated_at: Set(1),
                ..Default::default()
            }
            .insert(&db)
            .await
            .unwrap();
        }
        let query = ListPageQuery {
            phases: vec![ListPhase::Open],
            ai_outcomes: vec![ListAiOutcome::Correct],
            assigned_to: vec![ListAssignee::User(owner.into())],
            owner_team_ids: Some(vec!["ops".into()]),
            severities: vec!["P2".into()],
            limit: 10,
            ..Default::default()
        };
        let race = crate::race::Barriers::new();
        race.arm("alert_incidents.list_before_reread", 2)
            .arm("alert_incidents.list_resume_reread", 2);
        let keep = |row: &ListCandidate| row.group_values["service"] == "payments";
        let read = race.run(page_of(&db, &query, Some(&keep)));
        let update = async {
            use alert_incidents::Column;

            race.wait("alert_incidents.list_before_reread").await;
            for (id, column, value) in [
                ("phase", Column::MitigatedAt, Expr::value(2_i64)),
                ("assignee", Column::AssignedTo, Expr::value("other@acme.io")),
                ("team", Column::OwnerTeamId, Expr::value("other")),
                ("severity", Column::Severity, Expr::value("P1")),
            ] {
                alert_incidents::Entity::update_many()
                    .col_expr(column, value)
                    .filter(Column::Id.eq(id))
                    .exec(&db)
                    .await
                    .unwrap();
            }
            rca_feedback::Entity::update_many()
                .col_expr(rca_feedback::Column::Verdict, Expr::value("wrong"))
                .filter(rca_feedback::Column::IncidentId.eq("outcome"))
                .exec(&db)
                .await
                .unwrap();
            race.wait("alert_incidents.list_resume_reread").await;
        };
        let ((ids, page), ()) = tokio::join!(read, update);
        race.assert_all_met();
        assert_eq!(ids, ["visible"]);
        assert_eq!(page.total, 1);
        assert_eq!(page.counts_by_severity, [0, 1, 0, 0]);
        assert!(page.next.is_none());
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn gaps_b1_kept_list_continues_when_the_entire_batch_is_reclassified() {
        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        let hidden = listed(&db, "P2", "open", 30, |_| {}).await;
        let first_visible = listed(&db, "P2", "open", 20, |_| {}).await;
        let second_visible = listed(&db, "P2", "open", 10, |_| {}).await;
        let mut query = ListPageQuery {
            cases: CaseFilter::NoCases,
            limit: 1,
            ..Default::default()
        };
        let race = crate::race::Barriers::new();
        race.arm("alert_incidents.list_before_reread", 2)
            .arm("alert_incidents.list_resume_reread", 2);
        let keep = |row: &ListCandidate| row.group_values["service"] == "payments";
        let read = race.run(page_of(&db, &query, Some(&keep)));
        let reclassify = async {
            race.wait("alert_incidents.list_before_reread").await;
            alert_incidents::Entity::update_many()
                .col_expr(alert_incidents::Column::SecurityCase, Expr::value(true))
                .filter(alert_incidents::Column::Id.eq(hidden.as_str()))
                .exec(&db)
                .await
                .unwrap();
            race.wait("alert_incidents.list_resume_reread").await;
        };
        let ((ids, page), ()) = tokio::join!(read, reclassify);
        race.assert_all_met();
        assert_eq!(ids, std::slice::from_ref(&first_visible));
        assert_eq!(page.total, 2);
        let cursor = page.next.unwrap();
        assert_eq!(cursor.id, first_visible);
        query.after = Some(cursor);
        let (ids, page) = page_of(&db, &query, Some(&keep)).await;
        assert_eq!(ids, [second_visible]);
        assert!(page.next.is_none());
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn list_pages_neither_repeat_nor_skip_when_a_newer_incident_arrives() {
        for (backend, db, schema) in list_backends().await {
            // The tied pair's ids differ by a digit only, so every collation orders them alike.
            let mut ids = Vec::new();
            for (last, id) in [
                (60, ""),
                (50, "tie-2"),
                (50, "tie-1"),
                (30, ""),
                (20, ""),
                (10, ""),
            ] {
                let named = |row: &mut alert_incidents::ActiveModel| {
                    if !id.is_empty() {
                        row.id = Set(id.to_string());
                    }
                };
                ids.push(listed(&db, "P2", "open", last, named).await);
            }
            let mut query = ListPageQuery {
                limit: 2,
                ..Default::default()
            };
            let (first, page) = page_of(&db, &query, None).await;
            assert_eq!(first, ids[..2], "{backend}");
            assert_eq!(page.total, 6, "{backend}");

            listed(&db, "P2", "open", 70, |_| {}).await;
            query.after = page.next;
            let (second, page) = page_of(&db, &query, None).await;
            assert_eq!(second, ids[2..4], "{backend}");
            assert_eq!(page.total, 7, "{backend}: the new row still counts");
            query.after = page.next;
            let (third, page) = page_of(&db, &query, None).await;
            assert_eq!(third, ids[4..], "{backend}");
            assert_eq!(page.next, None, "{backend}: the last page has no cursor");
            drop_list_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn gaps_b1_list_phases_filter_by_stored_state() {
        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        for (id, status, last, mitigated, fix, stalled, merged) in [
            ("open", "open", 10, false, false, false, false),
            (
                "acknowledged",
                "acknowledged",
                20,
                false,
                false,
                false,
                false,
            ),
            ("fix", "open", 30, false, true, false, false),
            ("stalled", "acknowledged", 40, false, true, true, false),
            ("mitigated", "acknowledged", 50, true, true, true, false),
            ("resolved", "resolved", 60, true, true, true, false),
            ("merged", "open", 70, false, true, true, true),
        ] {
            listed(&db, "P2", status, last, |row| {
                row.id = Set(id.into());
                row.mitigated_at = Set(mitigated.then_some(last));
                row.fix_attempt_id = Set(fix.then(|| "attempt".into()));
                row.not_recovering_at = Set(stalled.then_some(i64::MAX));
                row.merged_into_id = Set(merged.then(|| "open".into()));
            })
            .await;
        }
        use ListPhase::*;
        for (phases, expected) in [
            (vec![Open], vec!["stalled", "fix", "acknowledged", "open"]),
            (vec![Mitigated], vec!["mitigated"]),
            (vec![Resolved], vec!["resolved"]),
            (vec![FixApplied], vec!["fix"]),
            (vec![NotRecovering], vec!["stalled"]),
            (vec![FixApplied, Resolved], vec!["resolved", "fix"]),
        ] {
            let query = ListPageQuery {
                phases,
                limit: 10,
                ..Default::default()
            };
            let (ids, page) = page_of(&db, &query, None).await;
            assert_eq!(ids, expected);
            assert_eq!(page.total, expected.len() as u64);
        }
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn gaps_b1_list_ai_outcomes_keep_the_latest_live_run_verdict() {
        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        crate::table::migration::create_rca_feedback_for_test(&db)
            .await
            .unwrap();
        for (last, id) in [
            "correct",
            "partly",
            "wrong",
            "cannot_tell",
            "unreviewed",
            "without_run",
        ]
        .into_iter()
        .enumerate()
        {
            listed(&db, "P2", "open", last as i64, |row| {
                row.id = Set(id.into());
                row.rca_run_id = Set((id != "without_run").then(|| format!("{id}-run")));
            })
            .await;
        }
        for (id, incident, kind, verdict, updated_at, deleted_at) in [
            ("a", "correct", "run", "correct", 10, None),
            ("b", "partly", "run", "partly", 10, None),
            ("c", "cannot_tell", "run", "cannot_tell", 10, None),
            ("d", "wrong", "run", "correct", 10, None),
            ("e", "wrong", "run", "partly", 20, None),
            ("f", "wrong", "run", "wrong", 20, None),
            ("g", "wrong", "run", "correct", 40, Some(41)),
            ("h", "wrong", "finding", "correct", 50, None),
            ("i", "unreviewed", "run", "correct", 60, Some(61)),
        ] {
            rca_feedback::ActiveModel {
                id: Set(id.into()),
                org_id: Set("acme".into()),
                incident_id: Set(incident.into()),
                run_id: Set(format!("{incident}-run")),
                target_kind: Set(kind.into()),
                target_id: Set(format!("{incident}-run")),
                verdict: Set(verdict.into()),
                author_email: Set(format!("{id}@acme.io")),
                created_at: Set(1),
                updated_at: Set(updated_at),
                deleted_at: Set(deleted_at),
                ..Default::default()
            }
            .insert(&db)
            .await
            .unwrap();
        }
        use ListAiOutcome::{CannotTell, Correct, None as NoVerdict, Partly, Wrong};
        for (ai_outcomes, expected) in [
            (vec![Correct], vec!["correct"]),
            (vec![Partly], vec!["partly"]),
            (vec![Wrong], vec!["wrong"]),
            (vec![CannotTell], vec!["cannot_tell"]),
            (vec![NoVerdict], vec!["without_run", "unreviewed"]),
            (
                vec![Wrong, NoVerdict],
                vec!["without_run", "unreviewed", "wrong"],
            ),
        ] {
            let query = ListPageQuery {
                ai_outcomes,
                limit: 10,
                ..Default::default()
            };
            let (ids, page) = page_of(&db, &query, None).await;
            assert_eq!(ids, expected);
            assert_eq!(page.total, expected.len() as u64);
        }
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn gaps_b1_list_filters_by_multiple_teams_and_resolved_assignees() {
        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        for (id, last, team, assignee) in [
            ("lead", 10, "ops", Some("lead@acme.io")),
            ("other", 20, "db", Some("other@acme.io")),
            ("unassigned", 30, "ops", None),
            ("outside_team", 40, "search", Some("lead@acme.io")),
            ("outside_assignees", 50, "ops", Some("outside@acme.io")),
        ] {
            listed(&db, "P2", "open", last, |row| {
                row.id = Set(id.into());
                row.owner_team_id = Set(Some(team.into()));
                row.assigned_to = Set(assignee.map(str::to_owned));
            })
            .await;
        }
        let mut query = ListPageQuery {
            owner_team_ids: Some(vec!["ops".into(), "db".into()]),
            assigned_to: vec![
                ListAssignee::User("lead@acme.io".into()),
                ListAssignee::User("other@acme.io".into()),
                ListAssignee::Unassigned,
            ],
            limit: 10,
            ..Default::default()
        };
        let (ids, _) = page_of(&db, &query, None).await;
        assert_eq!(ids, ["unassigned", "other", "lead"]);
        query.owner_team_ids = Some(Vec::new());
        let (ids, page) = page_of(&db, &query, None).await;
        assert!(ids.is_empty());
        assert_eq!(page.total, 0);
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn gaps_b1_list_new_sorts_page_through_ties_and_null_impact_starts() {
        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        for (id, status, severity, first, impact, updated, assigned) in [
            ("a", "open", "P2", 90, None, 100, false),
            ("b", "acknowledged", "P2", 90, Some(90), 100, false),
            ("c", "open", "P1", 19, Some(10), 70, true),
            ("d", "open", "P2", 200, Some(150), 100, true),
            ("e", "resolved", "P1", 220, None, 70, false),
            ("f", "open", "P2", 80, None, 120, false),
            ("g", "resolved", "P2", 110, Some(100), 55, true),
        ] {
            listed(&db, severity, status, first + 1, |row| {
                row.id = Set(id.into());
                row.impact_start_at = Set(impact);
                row.updated_at = Set(updated);
                row.assigned_to = Set(assigned.then(|| "owner@acme.io".into()));
            })
            .await;
        }
        listed(&db, "P4", "open", 500, |row| {
            row.group_values = Set(serde_json::json!({"service": "search"}));
        })
        .await;
        let payments = |row: &ListCandidate| row.group_values["service"] == "payments";
        for (sort, expected) in [
            ("updated_at:desc", ["f", "d", "b", "a", "e", "c", "g"]),
            ("updated_at:asc", ["g", "c", "e", "a", "b", "d", "f"]),
            ("impact_start_at:desc", ["e", "d", "g", "b", "a", "f", "c"]),
            ("impact_start_at:asc", ["c", "f", "a", "b", "g", "d", "e"]),
            ("needs_response", ["c", "b", "a", "f", "d", "e", "g"]),
        ] {
            for (keep, severities) in [
                (None, vec!["P1".into(), "P2".into()]),
                (Some(&payments as &ListKeep<'_>), Vec::new()),
            ] {
                let mut query = ListPageQuery {
                    severities,
                    sort: ListSort::parse(sort).unwrap(),
                    limit: 2,
                    ..Default::default()
                };
                let mut seen = Vec::new();
                for page_index in 0..4 {
                    let page = list_page_on(&db, &db, "acme", &query, keep).await.unwrap();
                    assert_eq!(page.total, 7, "{sort}");
                    seen.extend(page.rows.into_iter().map(|row| row.id));
                    if page_index == 3 {
                        assert_eq!(page.next, None, "{sort}");
                    } else {
                        let next = page.next.expect("three pages have a successor");
                        query.after = Some(ListCursor::decode(&next.encode()).unwrap());
                        if sort == "needs_response" && page_index == 0 {
                            let wrong_shape = ListCursor {
                                key: SortKey::Int(100),
                                ..next
                            };
                            assert!(ListCursor::decode(&wrong_shape.encode()).is_none());
                        }
                    }
                }
                assert_eq!(seen, expected, "{sort}");
            }
        }
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn gaps_b1_incident_view_counts_apply_the_case_filter_and_org() {
        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        let user = "lead@acme.io";
        for (status, is_case, assigned, team, mitigated, merged) in [
            ("open", false, Some(user), Some("ops"), false, false),
            ("acknowledged", false, Some(user), Some("db"), true, false),
            ("resolved", false, Some(user), Some("ops"), false, false),
            ("open", false, Some(user), Some("ops"), false, true),
            ("acknowledged", true, Some(user), Some("ops"), false, false),
            ("open", true, None, None, false, false),
            (
                "open",
                true,
                Some("other@acme.io"),
                Some("search"),
                false,
                false,
            ),
        ] {
            listed(&db, "P2", status, 10, |row| {
                row.security_case = Set(is_case);
                row.assigned_to = Set(assigned.map(str::to_owned));
                row.owner_team_id = Set(team.map(str::to_owned));
                row.mitigated_at = Set(mitigated.then_some(11));
                row.merged_into_id = Set(merged.then(|| "another".into()));
            })
            .await;
        }
        listed(&db, "P2", "open", 10, |row| {
            row.org_id = Set("other".into());
            row.assigned_to = Set(Some(user.into()));
            row.owner_team_id = Set(Some("ops".into()));
        })
        .await;
        let teams = ["ops".to_owned(), "db".to_owned()];
        for (cases, team_ids, expected) in [
            (CaseFilter::NoCases, teams.as_slice(), (1, 2, 2, 4)),
            (CaseFilter::OnlyCases, teams.as_slice(), (3, 1, 1, 3)),
            (CaseFilter::All, teams.as_slice(), (4, 3, 3, 7)),
            (CaseFilter::All, &[][..], (4, 3, 0, 7)),
        ] {
            let counts = list_view_counts_with(&db, "acme", cases, user, team_ids)
                .await
                .unwrap();
            assert_eq!(
                (
                    counts.needs_response,
                    counts.assigned_to_me,
                    counts.my_team,
                    counts.all
                ),
                expected,
                "{cases:?}"
            );
        }
        assert_eq!(
            list_view_counts_with(&db, "empty", CaseFilter::All, user, &teams)
                .await
                .unwrap(),
            ListViewCounts::default()
        );
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn gaps_b1_set_impact_snapshot_updates_both_list_fields_for_the_incident_org() {
        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        let id = listed(&db, "P2", "open", 10, |_| {}).await;
        assert!(
            !set_impact_snapshot_with(&db, "other", &id, "Wrong org", ImpactSource::Alert)
                .await
                .unwrap()
        );
        for (headline, source, expected) in [
            ("Alert fired", ImpactSource::Alert, "alert"),
            ("Checkout failed", ImpactSource::Declared, "declared"),
            ("Burn rate high", ImpactSource::Slo, "slo"),
            ("Errors increased", ImpactSource::TracesRed, "traces_red"),
        ] {
            assert!(
                set_impact_snapshot_with(&db, "acme", &id, headline, source)
                    .await
                    .unwrap()
            );
            let query = ListPageQuery {
                limit: 10,
                ..Default::default()
            };
            let (ids, page) = page_of(&db, &query, None).await;
            assert_eq!(ids, std::slice::from_ref(&id));
            assert_eq!(page.rows[0].impact_headline.as_deref(), Some(headline));
            assert_eq!(page.rows[0].impact_source.as_deref(), Some(expected));
        }
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn gaps_b1_migration_190_preserves_incidents_and_installs_list_indexes() {
        use crate::table::migration::{Migrator, MigratorTrait, SchemaManager};

        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        let id = listed(&db, "P2", "open", 100, |row| {
            row.impact_headline = Set(Some("Checkout failed".into()));
            row.impact_start_at = Set(None);
        })
        .await;
        db.execute_unprepared("ALTER TABLE alert_incidents DROP COLUMN impact_source")
            .await
            .unwrap();
        let manager = SchemaManager::new(&db);
        let migration = Migrator::migrations()
            .into_iter()
            .find(|migration| migration.name() == "m20270105_000001_add_incident_list_fields")
            .unwrap();
        migration.up(&manager).await.unwrap();
        migration.up(&manager).await.unwrap();

        let query = ListPageQuery {
            limit: 10,
            ..Default::default()
        };
        let (ids, page) = page_of(&db, &query, None).await;
        assert_eq!(ids, std::slice::from_ref(&id));
        assert_eq!(page.rows[0].impact_start_at, None);
        assert_eq!(
            page.rows[0].impact_headline.as_deref(),
            Some("Checkout failed")
        );
        assert_eq!(page.rows[0].impact_source, None);

        let indexes = [
            "alert_incidents_org_updated_idx",
            "alert_incidents_org_impact_start_idx",
        ];
        for index in indexes {
            assert!(manager.has_index("alert_incidents", index).await.unwrap());
        }
        migration.down(&manager).await.unwrap();
        assert!(
            !manager
                .has_column("alert_incidents", "impact_source")
                .await
                .unwrap()
        );
        for index in indexes {
            assert!(!manager.has_index("alert_incidents", index).await.unwrap());
        }
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn s69_migration_adds_archive_columns() {
        use crate::table::migration::{Migrator, MigratorTrait, SchemaManager};

        let Some((db, schema)) = postgres_list_backend().await else {
            return;
        };
        let id = listed(&db, "P2", "resolved", 100, |row| {
            row.title = Set(Some("Checkout failed".to_owned()));
        })
        .await;
        db.execute_unprepared(
            "ALTER TABLE alert_incidents DROP COLUMN archived_at, DROP COLUMN archived_by",
        )
        .await
        .unwrap();
        let manager = SchemaManager::new(&db);
        let migration = Migrator::migrations()
            .into_iter()
            .find(|migration| migration.name() == "m20270106_000001_add_incident_archive")
            .unwrap();
        migration.up(&manager).await.unwrap();
        migration.up(&manager).await.unwrap();

        let row = get_with(&db, "acme", &id).await.unwrap().unwrap();
        assert_eq!(row.status, "resolved");
        assert_eq!(row.title.as_deref(), Some("Checkout failed"));
        assert_eq!(row.archived_at, None);
        assert_eq!(row.archived_by, None);
        let index = "alert_incidents_org_archived_idx";
        assert!(manager.has_index("alert_incidents", index).await.unwrap());

        migration.down(&manager).await.unwrap();
        assert!(!manager.has_index("alert_incidents", index).await.unwrap());
        for column in ["archived_at", "archived_by"] {
            assert!(!manager.has_column("alert_incidents", column).await.unwrap());
        }
        migration.up(&manager).await.unwrap();
        assert_eq!(get_with(&db, "acme", &id).await.unwrap(), Some(row));
        drop_list_schema(Some(schema)).await;
    }

    #[tokio::test]
    async fn list_filters_narrow_the_total_and_the_severity_counts_skip_only_severity() {
        for (backend, db, schema) in list_backends().await {
            let mine = |row: &mut alert_incidents::ActiveModel| {
                row.assigned_to = Set(Some("me@acme.io".to_string()));
            };
            let a = listed(&db, "P1", "open", 100, mine).await;
            let b = listed(&db, "P2", "acknowledged", 200, mine).await;
            let c = listed(&db, "P2", "resolved", 300, mine).await;
            let d = listed(&db, "P3", "open", 400, |row| {
                row.owner_team_id = Set(Some("team-db".to_string()));
            })
            .await;
            let e = listed(&db, "P1", "open", 500, |row| {
                row.group_values = Set(serde_json::json!({"service": "search"}));
            })
            .await;
            let case = listed(&db, "P1", "open", 600, |row| {
                row.security_case = Set(true);
            })
            .await;
            let all = |rows: &[&String]| rows.iter().map(|id| (*id).clone()).collect::<Vec<_>>();
            let base = ListPageQuery {
                limit: 50,
                ..Default::default()
            };

            let active = ListPageQuery {
                statuses: vec!["open".into(), "acknowledged".into()],
                ..base.clone()
            };
            let (rows, page) = page_of(&db, &active, None).await;
            assert_eq!(rows, all(&[&case, &e, &d, &b, &a]), "{backend}");
            assert_eq!(page.counts_by_severity, [3, 1, 1, 0], "{backend}");

            let p1 = ListPageQuery {
                severities: vec!["P1".into()],
                ..active.clone()
            };
            let (rows, page) = page_of(&db, &p1, None).await;
            assert_eq!(rows, all(&[&case, &e, &a]), "{backend}");
            assert_eq!(page.total, 3, "{backend}");
            assert_eq!(
                page.counts_by_severity,
                [3, 1, 1, 0],
                "{backend}: the severity cards count every severity"
            );

            let assigned = ListPageQuery {
                assigned_to: vec![ListAssignee::User("me@acme.io".into())],
                ..base.clone()
            };
            let (rows, page) = page_of(&db, &assigned, None).await;
            assert_eq!(rows, all(&[&c, &b, &a]), "{backend}");
            assert_eq!(page.counts_by_severity, [1, 2, 0, 0], "{backend}");

            let window = ListPageQuery {
                start_time: Some(199),
                end_time: Some(399),
                ..base.clone()
            };
            let (rows, _) = page_of(&db, &window, None).await;
            assert_eq!(rows, all(&[&d, &c, &b]), "{backend}: bounds are inclusive");

            let owned = ListPageQuery {
                owner_team_ids: Some(vec!["team-db".into()]),
                ..base.clone()
            };
            let (rows, page) = page_of(&db, &owned, None).await;
            assert_eq!(rows, all(&[&d]), "{backend}");
            let row = &page.rows[0];
            assert_eq!(row.owner_team_id.as_deref(), Some("team-db"), "{backend}");
            assert_eq!(row.impact_start_at, Some(399), "{backend}: first_alert_at");

            let combined = ListPageQuery {
                severities: vec!["P1".into()],
                cases: CaseFilter::NoCases,
                ..active.clone()
            };
            let payments = |row: &ListCandidate| row.group_values["service"] == "payments";
            let (rows, page) = page_of(&db, &combined, Some(&payments)).await;
            assert_eq!(rows, all(&[&a]), "{backend}");
            assert_eq!(page.total, 1, "{backend}");
            assert_eq!(
                page.counts_by_severity,
                [1, 1, 1, 0],
                "{backend}: a hidden case and another service count nowhere"
            );
            drop_list_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn list_sorts_on_stored_columns_with_untitled_rows_first_ascending() {
        for (backend, db, schema) in list_backends().await {
            let titled = |title: &'static str, count: i32| {
                move |row: &mut alert_incidents::ActiveModel| {
                    row.title = Set((!title.is_empty()).then(|| title.to_string()));
                    row.alert_count = Set(count);
                }
            };
            let b = listed(&db, "P2", "open", 10, titled("beta", 5)).await;
            let none = listed(&db, "P2", "open", 20, titled("", 1)).await;
            let a = listed(&db, "P2", "open", 30, titled("alpha", 9)).await;
            let mut query = ListPageQuery {
                sort: ListSort::parse("title:asc").unwrap(),
                limit: 1,
                ..Default::default()
            };
            let mut seen = Vec::new();
            loop {
                let (rows, page) = page_of(&db, &query, None).await;
                seen.extend(rows);
                let Some(next) = page.next else { break };
                query.after = Some(ListCursor::decode(&next.encode()).unwrap());
            }
            assert_eq!(seen, [none.clone(), a.clone(), b.clone()], "{backend}");

            let by_count = ListPageQuery {
                sort: ListSort::parse("alert_count:desc").unwrap(),
                limit: 10,
                ..Default::default()
            };
            let (rows, _) = page_of(&db, &by_count, None).await;
            assert_eq!(rows, [a, b, none], "{backend}");
            drop_list_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn a_list_cursor_keeps_the_key_its_page_was_picked_by() {
        for (backend, db, schema) in list_backends().await {
            let a = listed(&db, "P2", "open", 60, |_| {}).await;
            let b = listed(&db, "P2", "open", 50, |_| {}).await;
            let c = listed(&db, "P2", "open", 40, |_| {}).await;
            let d = listed(&db, "P2", "open", 30, |_| {}).await;
            let mut query = ListPageQuery {
                limit: 2,
                ..Default::default()
            };
            let race = crate::race::Barriers::new();
            race.arm("alert_incidents.list_before_reread", 2)
                .arm("alert_incidents.list_resume_reread", 2);
            let read = race.run(page_of(&db, &query, Some(&|_: &ListCandidate| true)));
            let bump = async {
                race.wait("alert_incidents.list_before_reread").await;
                alert_incidents::Entity::update_many()
                    .col_expr(alert_incidents::Column::LastAlertAt, Expr::value(90))
                    .filter(alert_incidents::Column::Id.eq(b.as_str()))
                    .exec(&db)
                    .await
                    .unwrap();
                race.wait("alert_incidents.list_resume_reread").await;
            };
            let ((first, page), ()) = tokio::join!(read, bump);
            race.assert_all_met();
            assert_eq!(first, [a.clone(), b.clone()], "{backend}");
            assert_eq!(page.rows[1].last_alert_at, 90, "{backend}");
            let next = page.next.unwrap();
            assert_eq!(
                (next.key.clone(), next.id.clone()),
                (SortKey::Int(50), b),
                "{backend}"
            );

            query.after = Some(next);
            let (second, _) = page_of(&db, &query, None).await;
            assert_eq!(
                second,
                [c, d.clone()],
                "{backend}: page 1's rows are not repeated"
            );
            query.offset = 1;
            let (offset, page) = page_of(&db, &query, Some(&|_: &ListCandidate| true)).await;
            assert_eq!(offset, [d], "{backend}");
            assert_eq!(page.total, 4, "{backend}");
            assert_eq!(page.counts_by_severity, [0, 4, 0, 0], "{backend}");
            assert_eq!(page.next, None, "{backend}");
            drop_list_schema(schema).await;
        }
    }

    #[test]
    fn a_list_cursor_round_trips_and_refuses_a_key_of_the_wrong_kind() {
        let cursor = ListCursor {
            sort: ListSort::default().as_param(),
            key: SortKey::Int(42),
            id: "abc".into(),
        };
        assert_eq!(ListCursor::decode(&cursor.encode()), Some(cursor.clone()));
        let wrong = ListCursor {
            sort: "title:asc".into(),
            ..cursor
        };
        assert_eq!(ListCursor::decode(&wrong.encode()), None);
        assert_eq!(ListCursor::decode("not a cursor"), None);
        assert_eq!(
            ListSort::parse("severity"),
            ListSort::parse("severity:desc")
        );
        assert_eq!(ListSort::parse("phase:desc"), None);
        assert_eq!(ListSort::parse("title:up"), None);
    }

    #[test]
    fn test_ksuid_generation() {
        let id = svix_ksuid::Ksuid::new(None, None).to_string();
        assert_eq!(id.len(), 27);
    }

    #[tokio::test]
    async fn test_topology_serialization() {
        // Test that update_topology properly serializes typed IncidentTopology
        use config::meta::alerts::incidents::{AlertEdge, AlertNode, EdgeType};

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

        let edge = AlertEdge {
            from_node_index: 0,
            to_node_index: 1,
            edge_type: EdgeType::ServiceDependency,
        };

        let topology = config::meta::alerts::incidents::IncidentTopology {
            nodes: vec![node1, node2],
            edges: vec![edge],
        };

        // Serialize to JSON
        let json = serde_json::to_value(&topology).unwrap();

        // Verify structure
        assert_eq!(json["nodes"][0]["alert_id"], "alert_cpu_high");
        assert_eq!(json["nodes"][1]["service_name"], "database");
        assert_eq!(json["edges"][0]["from_node_index"], 0);
        assert_eq!(json["edges"][0]["edge_type"], "service_dependency");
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
            "edges": [
                {
                    "from_node_index": 0,
                    "to_node_index": 1,
                    "edge_type": "temporal"
                }
            ],
            "related_incident_ids": [],
            "suggested_root_cause": "# Root Cause\n\na pre-run report the struct does not own"
        });

        // Deserialize
        let topology: config::meta::alerts::incidents::IncidentTopology =
            serde_json::from_value(json).unwrap();

        assert_eq!(topology.nodes.len(), 1);
        assert_eq!(topology.edges.len(), 1);
        assert_eq!(topology.nodes[0].alert_id, "alert_1");
        assert_eq!(topology.nodes[0].alert_count, 2);
    }

    #[tokio::test]
    async fn test_topology_deserialization_handles_missing_fields() {
        // Test minimal topology structure
        let json = serde_json::json!({
            "nodes": [],
            "edges": [],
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
    async fn the_bulk_auto_resolve_clears_the_mute_and_reports_it() {
        let db = incidents_db().await;
        let incident = muted_incident(&db, "dt-1").await;
        let now = incident.last_alert_at + 1_000;

        let (count, resolved) = auto_resolve_stale_with(&db, now, now, StaleScope::Ops)
            .await
            .unwrap();
        assert_eq!(count, 1);
        assert_eq!(
            resolved,
            [AutoResolved {
                org_id: "acme".to_string(),
                incident_id: incident.id.clone(),
                muted_by_downtime_id: Some("dt-1".to_string()),
            }]
        );
        let row = alert_incidents::Entity::find_by_id(incident.id)
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.status, "resolved");
        assert_eq!(row.muted_by_downtime_id, None);
    }

    #[tokio::test]
    async fn correlation_candidates_project_all_unresolved_rows_in_newest_first_order() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        db.execute_unprepared(
            "CREATE TABLE alert_incidents (id TEXT, org_id TEXT, status TEXT, group_values TEXT, \
             created_at BIGINT, first_alert_at BIGINT, archived_at BIGINT)",
        )
        .await
        .unwrap();
        db.execute_unprepared(
            r#"INSERT INTO alert_incidents VALUES
                ('old', 'acme', 'open', '{"ns":"prod"}', 1, 10, NULL),
                ('resolved', 'acme', 'resolved', '{}', 5, 50, NULL),
                ('other', 'other', 'open', '{}', 6, 60, NULL),
                ('conflict', 'acme', 'open', '{"ns":"dev"}', 4, 40, NULL),
                ('acknowledged', 'acme', 'acknowledged', '{"ns":"prod","db":"redis"}', 3, 30, NULL),
                ('empty', 'acme', 'open', '{}', 2, 20, NULL)"#,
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
            "ana@acme.io",
        )
        .await
        .unwrap();
        assert_eq!(closed, std::slice::from_ref(&source));
        let merged = row(target.clone()).await;
        assert_eq!((merged.first_alert_at, merged.last_alert_at), (10, 70));
        assert_eq!(merged.severity, "P1");
        assert_eq!(merged.status, "open");
        let source_row = row(source.clone()).await;
        assert_eq!(source_row.status, "resolved");
        assert!(source_row.resolved_at.is_some());
        assert_eq!(source_row.resolved_by.as_deref(), Some("ana@acme.io"));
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
        merge_cases_with(&db, "acme", &target, &sources, None, SYSTEM_RESOLVER)
            .await
            .unwrap();
        let rolled_up = alert_incidents::Entity::find_by_id(sources[0].clone())
            .one(&db)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(rolled_up.resolved_by.as_deref(), Some(SYSTEM_RESOLVER));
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
    async fn a_failed_merge_changes_nothing() {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let target = alert_fired_into(&db, "siem-1", "open", 50).await;
        let source = alert_fired_into(&db, "siem-2", "open", 10).await;

        let missing = "no-such-case".to_string();
        assert!(
            merge_cases_with(
                &db,
                "acme",
                &target,
                &[source.clone(), missing],
                Some("P1"),
                "u"
            )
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
            merge_cases_with(&db, "other", &target, &[source], None, "u")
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
        let (count, _) = auto_resolve_stale_with(&db, later, later, StaleScope::OrgCases("other"))
            .await
            .unwrap();
        assert_eq!(count, 0);
        let (_, resolved) =
            auto_resolve_stale_with(&db, later, later, StaleScope::OrgCases("acme"))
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
        let (count, _) = auto_resolve_stale_with(&db, later, later, StaleScope::OrgCases("acme"))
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
        let (count, _) = auto_resolve_stale_with(&db, cutoff, cutoff, StaleScope::OrgCases("acme"))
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
        let (_, resolved) = auto_resolve_stale_with(&db, idle, idle, StaleScope::OrgCases("acme"))
            .await
            .unwrap();
        assert_eq!(resolved_ids(resolved), [case]);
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
            .max_connections(2)
            .set_schema_search_path(schema.clone());
        let pg = Database::connect(options).await.unwrap();
        let backend = pg.get_database_backend();
        for stmt in [
            Schema::new(backend).create_table_from_entity(alert_incidents::Entity),
            Schema::new(backend).create_table_from_entity(alert_incident_alerts::Entity),
            Schema::new(backend).create_table_from_entity(alert_incident_numbers::Entity),
        ] {
            pg.execute(backend.build(&stmt)).await.unwrap();
        }
        crate::table::migration::create_incident_recovery_checks_for_test(&pg)
            .await
            .unwrap();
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

    async fn declare_in(txn: &DatabaseTransaction, org: &str) -> alert_incidents::Model {
        insert_declared_in(
            txn,
            DeclaredIncident {
                org,
                severity: "P2",
                title: "Checkout unavailable",
                groups: serde_json::json!({}),
                now: 100,
                impact_start_at: None,
                source_fingerprint: None,
                owner_team_id: None,
                muted_by: None,
            },
        )
        .await
        .unwrap()
    }

    async fn declare_numbered(db: &DatabaseConnection, org: &str) -> alert_incidents::Model {
        let txn = db.begin().await.unwrap();
        let row = declare_in(&txn, org).await;
        txn.commit().await.unwrap();
        row
    }

    #[tokio::test]
    async fn incident_number_allocation_serializes_concurrent_creates_per_org() {
        for (backend, db, schema) in kind_backends().await {
            let k = declare_numbered(&db, "acme").await.number.unwrap();
            assert_eq!(k, 1, "{backend}");
            let create = || declare_numbered(&db, "acme");
            let (first, second) = if schema.is_some() {
                let race = crate::race::Barriers::new();
                race.arm("alert_incidents.allocate_number_before_upsert", 2);
                let rows = tokio::join!(race.run(create()), race.run(create()));
                race.assert_all_met();
                rows
            } else {
                (create().await, create().await)
            };
            let mut numbers = [first.number, second.number];
            numbers.sort();
            assert_eq!(numbers, [Some(k + 1), Some(k + 2)], "{backend}");
            assert_eq!(
                declare_numbered(&db, "other").await.number,
                Some(1),
                "{backend}"
            );
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn incident_number_rollback_preserves_the_counter_and_deletion_does_not_reset_it() {
        for (backend, db, schema) in kind_backends().await {
            let first = declare_numbered(&db, "acme").await;
            let txn = db.begin().await.unwrap();
            let rolled_back = declare_in(&txn, "acme").await;
            assert_eq!(rolled_back.number, Some(2), "{backend}");
            txn.rollback().await.unwrap();
            let counter = alert_incident_numbers::Entity::find_by_id("acme")
                .one(&db)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(counter.last_number, 1, "{backend}");

            alert_incidents::Entity::delete_by_id(first.id)
                .exec(&db)
                .await
                .unwrap();
            assert_eq!(
                declare_numbered(&db, "acme").await.number,
                Some(2),
                "{backend}"
            );
            drop_kind_schema(schema).await;
        }
    }

    #[tokio::test]
    async fn merging_cases_preserves_both_incident_numbers() {
        for (backend, db, schema) in kind_backends().await {
            let target = declare_numbered(&db, "acme").await;
            let source = declare_numbered(&db, "acme").await;
            let closed = merge_cases_with(
                &db,
                "acme",
                &target.id,
                std::slice::from_ref(&source.id),
                None,
                SYSTEM_RESOLVER,
            )
            .await
            .unwrap();
            assert_eq!(closed, std::slice::from_ref(&source.id), "{backend}");
            for (row, increment) in [(target, 0), (source, 1)] {
                let merged = get_with(&db, "acme", &row.id).await.unwrap().unwrap();
                assert_eq!(merged.number, row.number, "{backend}");
                assert_eq!(merged.lifecycle_epoch, row.lifecycle_epoch + increment);
            }
            drop_kind_schema(schema).await;
        }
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

    #[tokio::test]
    async fn incident_number_sweep_assigns_the_next_number_once() {
        for (backend, db, schema) in kind_backends().await {
            let first = declare_numbered(&db, "acme").await;
            assert_eq!(first.number, Some(1), "{backend}");
            let id = incident_at(&db, "acme", 100).await;
            assert_eq!(
                number_missing_incidents_with(&db, 500).await.unwrap(),
                1,
                "{backend}"
            );
            let row = get_with(&db, "acme", &id).await.unwrap().unwrap();
            assert_eq!(row.number, Some(2), "{backend}");
            assert_eq!(
                number_missing_incidents_with(&db, 500).await.unwrap(),
                0,
                "{backend}"
            );
            drop_kind_schema(schema).await;
        }
    }

    async fn link_at(
        db: &DatabaseConnection,
        incident_id: &str,
        alert_id: &str,
        kind: &str,
        at: i64,
    ) {
        alert_incident_alerts::ActiveModel {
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
    async fn moving_a_recovered_firing_writes_a_resolved_incident_with_a_new_epoch() {
        use config::meta::alerts::incidents::{InferredBy, SplitNote};

        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for table in [
            schema.create_table_from_entity(alert_incident_alerts::Entity),
            schema.create_table_from_entity(alert_states::Entity),
        ] {
            db.execute(backend.build(&table)).await.unwrap();
        }
        let source = fired_into(&db, "open", 1).await;
        let before = get_with(&db, "acme", &source).await.unwrap().unwrap();
        alert_incident_alerts::Entity::update_many()
            .col_expr(
                alert_incident_alerts::Column::ResolvedAt,
                Expr::value(2_i64),
            )
            .filter(alert_incident_alerts::Column::IncidentId.eq(&source))
            .exec(&db)
            .await
            .unwrap();
        let firings = get_incident_alerts_with(&db, &source).await.unwrap();
        let split = SplitNote {
            alert_id: "a1".to_owned(),
            alert_name: "a1".to_owned(),
            inferred_by: InferredBy::AlertHistory,
            reason: "Separate alert history".to_owned(),
            actor: None,
        };

        let txn = db.begin().await.unwrap();
        let moved_to = move_firings(
            &txn,
            &before,
            &firings,
            FiringMove::Model {
                id: None,
                muted_by: None,
                split: &split,
            },
        )
        .await
        .unwrap();
        txn.commit().await.unwrap();

        let moved = get_with(&db, "acme", &moved_to).await.unwrap().unwrap();
        assert_eq!(moved.status, "resolved");
        assert_eq!(moved.lifecycle_epoch, 1);
        let source = get_with(&db, "acme", &source).await.unwrap().unwrap();
        assert_eq!(source.lifecycle_epoch, before.lifecycle_epoch);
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

            let ids = |rows: &[(alert_incidents::Model, alert_incident_alerts::Model)]| {
                rows.iter().map(|(i, _)| i.id.clone()).collect::<Vec<_>>()
            };
            let (all, more) = list_by_alert_kind_with(&db, "demo-org", "autoobserve", None, 10, 0)
                .await
                .unwrap();
            assert_eq!(ids(&all), [newer.clone(), older.clone()], "{name}");
            assert!(!more, "{name}");
            assert!(
                all.iter().all(|(_, l)| l.alert_kind == "autoobserve"),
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
            let (incident, link) = &rows[0];
            assert_eq!(incident.id, id, "{name}");
            assert_eq!(
                (
                    link.alert_id.as_str(),
                    link.alert_kind.as_str(),
                    link.alert_fired_at
                ),
                ("autoobserve:a", "autoobserve", 100),
                "{name}: the first autoobserve firing"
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
        alert_id: "autoobserve:a",
        alert_name: "checkout (logs) stopped sending data",
        alert_kind: "autoobserve",
        correlation_reason: "alert_id",
        labels: None,
        severity: None,
    };

    async fn open_fixed_in(
        txn: &DatabaseTransaction,
        id: &str,
        alert: &FirstAlert<'_>,
        at: i64,
    ) -> Result<Opening, errors::Error> {
        create_with_first_alert_in(
            txn,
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

    async fn open_fixed(
        db: &DatabaseConnection,
        id: &str,
        alert: &FirstAlert<'_>,
        at: i64,
    ) -> Result<Opening, errors::Error> {
        let txn = db.begin().await.unwrap();
        let opening = open_fixed_in(&txn, id, alert, at).await?;
        match opening {
            Opening::Opened(_) => txn.commit().await.unwrap(),
            _ => txn.rollback().await.unwrap(),
        }
        Ok(opening)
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
                (first.id.as_str(), first.alert_count, first.number),
                ("inc-fixed", 1, Some(1)),
                "{name}"
            );
            let txn = db.begin().await.unwrap();
            let again = open_fixed_in(&txn, "inc-fixed", &FIRST, 200).await.unwrap();
            assert_eq!(again, Opening::IdTaken, "{name}: the id is taken");
            txn.commit().await.unwrap();
            assert_eq!(org_counts(&db, "demo-org").await, (1, 1), "{name}");
            let second = open_fixed(&db, "inc-second", &FIRST, 200).await.unwrap();
            let Opening::Opened(second) = second else {
                panic!("{name}: the second id opens a new incident: {second:?}");
            };
            assert_eq!(second.number, Some(2), "{name}");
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
            assert!(
                link_firing(&txn, &incident.id, &FIRST, 300, None)
                    .await
                    .is_err(),
                "{name}: regular alerts share the same protection"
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
            let locked = lock_firing_incidents(&join, "demo-org", FIRST.alert_id, 200, &x.id)
                .await
                .unwrap();
            assert_eq!(locked, std::slice::from_ref(&x.id));
            let held = find_incident_with_firing_with(&join, "demo-org", FIRST.alert_id, 200)
                .await
                .unwrap();
            assert!(held.is_none(), "{name}");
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
            let locked = lock_firing_incidents(&create, "demo-org", FIRST.alert_id, 200, "inc-y")
                .await
                .unwrap();
            assert_eq!(locked, std::slice::from_ref(&x.id));
            let held = find_incident_with_firing_with(&create, "demo-org", FIRST.alert_id, 200)
                .await
                .unwrap();
            assert!(held.is_none(), "{name}");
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
    async fn s41_firing_and_similarity_lock_existing_destinations_in_byte_order() {
        for (_, db, schema) in kind_backends().await {
            if schema.is_none() {
                continue;
            }
            let other = FirstAlert {
                alert_id: "another-alert",
                ..FIRST
            };
            open_fixed(&db, "a-holder", &FIRST, 100).await.unwrap();
            open_fixed(&db, "Z-destination", &other, 100).await.unwrap();
            let txn = db.begin().await.unwrap();
            let locked =
                lock_firing_incidents(&txn, "demo-org", FIRST.alert_id, 200, "Z-destination")
                    .await
                    .unwrap();
            assert_eq!(locked, ["Z-destination", "a-holder"]);
            txn.rollback().await.unwrap();

            let txn = db.begin().await.unwrap();
            let rows = lock_similarity_incidents(&txn, "demo-org", &["a-holder", "Z-destination"])
                .await
                .unwrap();
            assert_eq!(
                rows.iter().map(|row| row.id.as_str()).collect::<Vec<_>>(),
                locked
            );
            txn.rollback().await.unwrap();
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
        };
        let stored = topology_for_storage(&topology).unwrap();
        assert_eq!(stored["related_incident_ids"], serde_json::json!([]));
        let mut legacy = stored.clone();
        legacy["related_incident_ids"] = serde_json::json!(["legacy-incident"]);
        let decoded: IncidentTopology = serde_json::from_value(legacy).unwrap();
        assert_eq!(decoded.nodes[0].alert_id, "a");
        assert_eq!(stored["nodes"][0]["service_name"], "checkoutservice");
        assert!(stored["nodes"][0].get("display_name").is_none());
        assert!(topology.nodes[0].display_name.is_some());
    }
}
