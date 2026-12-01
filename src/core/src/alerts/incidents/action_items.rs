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

mod proposals;
mod tracker;

use std::collections::{HashMap, HashSet};

use common::meta::incidents_v2::incidents_v2_enabled;
use config::{
    meta::{
        alerts::{
            action_items::{
                ActionItem, ActionItemChange, ActionItemKind, ActionItemState, ActionOrigin,
                default_due,
            },
            incidents::{IncidentEvent, IncidentEventType, IncidentSeverity},
            reviews::PublishedActionItem,
        },
        oncall::rotation::MICROS_PER_DAY,
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents::{self, ArchivedIncident},
        entity::{alert_incidents::Model as Incident, incident_action_items::Model},
        incident_action_items as rows, incident_events, oncall_teams,
    },
};
pub(super) use proposals::propose_detect_in;
pub use proposals::propose_run;
pub use rows::{Cursor, ListFilter};
use sea_orm::{ConnectionTrait, DatabaseTransaction, TransactionTrait};
use serde::{Deserialize, Deserializer};
use svix_ksuid::KsuidLike;
pub use tracker::{TrackerRequest, create_tracker, link_tracker};
use utoipa::ToSchema;

const REVIEW_ACTION_ITEM_LIMIT: u64 = 50;
const RECURRENCE_WINDOW_US: i64 = 365 * MICROS_PER_DAY;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Incident or action item not found")]
    NotFound,
    #[error("Incidents v2 is off on this deployment")]
    Disabled,
    #[error(transparent)]
    Archived(ArchivedIncident),
    #[error("The incident's security classification changed")]
    CaseChanged,
    #[error("The action item changed")]
    Stale,
    #[error("{0}")]
    Invalid(&'static str),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sea_orm::DbErr> for Error {
    fn from(error: sea_orm::DbErr) -> Self {
        Self::Internal(error.into())
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct CreateRequest {
    pub title: String,
    pub detail: Option<String>,
    pub kind: ActionItemKind,
    pub priority: IncidentSeverity,
    pub owner_email: Option<String>,
    pub owner_team_id: Option<String>,
    pub due_at: Option<i64>,
    pub service_name: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct AcceptRequest {
    pub owner_email: Option<String>,
    pub owner_team_id: Option<String>,
    pub due_at: Option<i64>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PatchRequest {
    pub expected_updated_at: i64,
    pub title: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub detail: Option<Option<String>>,
    pub kind: Option<ActionItemKind>,
    pub priority: Option<IncidentSeverity>,
    #[serde(default, deserialize_with = "present")]
    pub owner_email: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub owner_team_id: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub due_at: Option<Option<i64>>,
    pub state: Option<ActionItemState>,
    #[serde(default, deserialize_with = "present")]
    pub done_proof: Option<Option<String>>,
    #[serde(default, deserialize_with = "present")]
    pub service_name: Option<Option<String>>,
}

pub async fn get(org: &str, id: &str) -> Result<ActionItem, Error> {
    action_item(rows::get(org, id).await?.ok_or(Error::NotFound)?)
}

pub async fn create(
    org: &str,
    incident_id: &str,
    actor: &str,
    security_case: bool,
    request: CreateRequest,
) -> Result<ActionItem, Error> {
    ensure_enabled()?;
    let txn = get_orm_client_rw().await.begin().await?;
    let incident = lock_incident(&txn, org, incident_id, Some(security_case)).await?;
    let mut row = new_row(&incident, actor, request, now_micros())?;
    validate_fields(&row)?;
    if has_owner(&row) && row.due_at.is_some() {
        row.state = ActionItemState::Open.as_str().into();
    }
    insert_in(&txn, &row).await?;
    txn.commit().await?;
    action_item(row)
}

pub async fn accept(
    org: &str,
    id: &str,
    actor: &str,
    security_case: bool,
    request: AcceptRequest,
) -> Result<ActionItem, Error> {
    ensure_enabled()?;
    let txn = get_orm_client_rw().await.begin().await?;
    let (_, mut row) = lock_item(&txn, org, id, Some(security_case)).await?;
    if row.state != ActionItemState::Proposed.as_str() {
        return Err(Error::Invalid("Only proposed action items can be accepted"));
    }
    row.owner_email = nonempty(request.owner_email);
    row.owner_team_id = nonempty(request.owner_team_id);
    row.due_at = request.due_at;
    validate_fields(&row)?;
    require_owner_due(&row)?;
    row.state = ActionItemState::Open.as_str().into();
    save_in(&txn, &mut row, actor, ActionItemChange::Accepted).await?;
    txn.commit().await?;
    action_item(row)
}

pub async fn patch(
    org: &str,
    id: &str,
    actor: &str,
    security_case: bool,
    request: PatchRequest,
) -> Result<ActionItem, Error> {
    ensure_enabled()?;
    let txn = get_orm_client_rw().await.begin().await?;
    let (_, mut row) = lock_item(&txn, org, id, Some(security_case)).await?;
    if row.updated_at != request.expected_updated_at {
        return Err(Error::Stale);
    }
    let change = apply_patch(&mut row, actor, request)?;
    validate_fields(&row)?;
    save_in(&txn, &mut row, actor, change).await?;
    txn.commit().await?;
    action_item(row)
}

pub async fn delete(
    org: &str,
    id: &str,
    actor: &str,
    security_case: bool,
    expected_updated_at: Option<i64>,
) -> Result<(), Error> {
    ensure_enabled()?;
    let txn = get_orm_client_rw().await.begin().await?;
    let (_, mut row) = lock_item(&txn, org, id, Some(security_case)).await?;
    let expected = row.updated_at;
    if expected_updated_at.is_some_and(|version| version != expected) {
        return Err(Error::Stale);
    }
    row.updated_at = next_updated_at(&row);
    row.deleted_at = Some(row.updated_at);
    if !rows::tombstone_in(&txn, row.clone(), expected).await? {
        return Err(Error::Stale);
    }
    append_event(&txn, &row, actor, ActionItemChange::Deleted).await?;
    txn.commit().await?;
    Ok(())
}

pub async fn list_for_incident(org: &str, id: &str) -> Result<Vec<ActionItem>, Error> {
    let conn = get_orm_client_rw().await;
    let incident = alert_incidents::get_rw(org, id)
        .await
        .map_err(anyhow::Error::from)?
        .ok_or(Error::NotFound)?;
    let rows = rows::list_for_incident(conn, org, id).await?;
    let now = now_micros();
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(with_suggestions(action_item_at(row, now)?, &incident, now).await?);
    }
    Ok(items)
}

pub async fn list_page(
    org: &str,
    filter: ListFilter<'_>,
) -> Result<Vec<(Cursor, ActionItem)>, Error> {
    let now = filter.now;
    let rows = rows::list_page(org, filter).await?;
    let mut items = Vec::with_capacity(rows.len());
    let mut incidents = HashMap::new();
    for row in rows {
        let cursor = Cursor::from(&row);
        let mut item = action_item_at(row, now)?;
        if item.state == ActionItemState::Proposed {
            if let std::collections::hash_map::Entry::Vacant(entry) =
                incidents.entry(item.incident_id.clone())
            {
                let incident = alert_incidents::get_rw(org, &item.incident_id)
                    .await
                    .map_err(anyhow::Error::from)?;
                entry.insert(incident);
            }
            if let Some(Some(incident)) = incidents.get(&item.incident_id) {
                item = with_suggestions(item, incident, now).await?;
            }
        }
        items.push((cursor, item));
    }
    Ok(items)
}

pub async fn fill_recurrence_counts(
    org: &str,
    items: &mut [ActionItem],
    include_cases: bool,
    now: i64,
) -> Result<(), Error> {
    if items.is_empty() {
        return Ok(());
    }
    let mut incident_ids: Vec<_> = items.iter().map(|item| item.incident_id.as_str()).collect();
    incident_ids.sort_unstable();
    incident_ids.dedup();
    let conn = get_orm_client_rw().await;
    let by_incident: HashMap<_, _> = alert_incidents::get_many_with(conn, org, &incident_ids)
        .await?
        .into_iter()
        .filter_map(|incident| incident.group_fingerprint.map(|fp| (incident.id, fp)))
        .collect();
    if by_incident.is_empty() {
        return Ok(());
    }

    let fingerprints: HashSet<_> = by_incident.values().map(String::as_str).collect();
    let since = now.saturating_sub(RECURRENCE_WINDOW_US);
    let occurrences =
        alert_incidents::fingerprint_occurrences(conn, org, &fingerprints, since, include_cases)
            .await?;
    let mut by_fingerprint: HashMap<_, Vec<_>> = HashMap::new();
    for (fingerprint, at) in occurrences.into_iter().filter(|(_, at)| *at <= now) {
        by_fingerprint.entry(fingerprint).or_default().push(at);
    }
    for times in by_fingerprint.values_mut() {
        times.sort_unstable();
    }
    for item in items {
        let Some(fingerprint) = by_incident.get(&item.incident_id) else {
            continue;
        };
        let times = by_fingerprint
            .get(fingerprint)
            .map(Vec::as_slice)
            .unwrap_or_default();
        item.recurrence_count = Some(u32::try_from(times.len()).map_err(anyhow::Error::from)?);
        if let (ActionItemState::Done, Some(done_at)) = (item.state, item.done_at) {
            let after_done = times.len() - times.partition_point(|&at| at <= done_at);
            item.recurrences_since_done =
                Some(u32::try_from(after_done).map_err(anyhow::Error::from)?);
        }
    }
    Ok(())
}

pub fn recurrences_after<'a>(
    occurrences: impl IntoIterator<Item = (&'a str, i64)>,
    fingerprint: &str,
    done_at: i64,
) -> (usize, usize) {
    let mut counts = (0, 0);
    for (group, at) in occurrences {
        if group == fingerprint {
            match at.cmp(&done_at) {
                std::cmp::Ordering::Less => counts.0 += 1,
                std::cmp::Ordering::Greater => counts.1 += 1,
                std::cmp::Ordering::Equal => {}
            }
        }
    }
    counts
}

pub(super) async fn review_projection(
    conn: &impl ConnectionTrait,
    org: &str,
    incident: &str,
) -> Result<(Vec<PublishedActionItem>, usize), sea_orm::DbErr> {
    if !incidents_v2_enabled() {
        return Ok((Vec::new(), 0));
    }
    rows::review_items(conn, org, incident, REVIEW_ACTION_ITEM_LIMIT).await
}

fn ensure_enabled() -> Result<(), Error> {
    if incidents_v2_enabled() {
        Ok(())
    } else {
        Err(Error::Disabled)
    }
}

async fn lock_incident(
    txn: &DatabaseTransaction,
    org: &str,
    id: &str,
    security_case: Option<bool>,
) -> Result<Incident, Error> {
    let incident = alert_incidents::get_locked(txn, org, id)
        .await?
        .ok_or(Error::NotFound)?;
    if security_case.is_some_and(|checked| incident.security_case != checked) {
        return Err(Error::CaseChanged);
    }
    ArchivedIncident::check(&incident).map_err(|_| Error::Archived(ArchivedIncident))?;
    Ok(incident)
}

async fn lock_item(
    txn: &DatabaseTransaction,
    org: &str,
    id: &str,
    security_case: Option<bool>,
) -> Result<(Incident, Model), Error> {
    let observed = rows::get_in(txn, org, id).await?.ok_or(Error::NotFound)?;
    let incident = lock_incident(txn, org, &observed.incident_id, security_case).await?;
    let row = rows::get_locked_in(txn, org, id)
        .await?
        .ok_or(Error::NotFound)?;
    Ok((incident, row))
}

async fn insert_in(txn: &DatabaseTransaction, row: &Model) -> Result<(), Error> {
    rows::insert_in(txn, row.clone()).await?;
    append_event(txn, row, &row.created_by, ActionItemChange::Created).await
}

async fn save_in(
    txn: &DatabaseTransaction,
    row: &mut Model,
    actor: &str,
    change: ActionItemChange,
) -> Result<(), Error> {
    let expected = row.updated_at;
    row.updated_at = next_updated_at(row);
    if !rows::update_in(txn, row.clone(), expected).await? {
        return Err(Error::Stale);
    }
    append_event(txn, row, actor, change).await
}

async fn append_event(
    txn: &DatabaseTransaction,
    row: &Model,
    actor: &str,
    change: ActionItemChange,
) -> Result<(), Error> {
    Ok(incident_events::append_in(
        txn,
        &row.org_id,
        &row.incident_id,
        IncidentEvent {
            timestamp: row.updated_at,
            seq: 0,
            event_type: IncidentEventType::ActionItemChanged {
                item_id: row.id.clone(),
                change,
                actor: actor.to_owned(),
            },
        },
    )
    .await?)
}

fn next_updated_at(row: &Model) -> i64 {
    now_micros().max(row.updated_at.saturating_add(1))
}

fn new_row(
    incident: &Incident,
    actor: &str,
    request: CreateRequest,
    now: i64,
) -> Result<Model, Error> {
    Ok(Model {
        id: svix_ksuid::Ksuid::new(None, None).to_string(),
        org_id: incident.org_id.clone(),
        incident_id: incident.id.trim_end().to_owned(),
        title: checked_title(&request.title)?,
        detail: request.detail,
        kind: request.kind.as_str().into(),
        priority: request.priority.as_str().into(),
        state: ActionItemState::Proposed.as_str().into(),
        owner_email: nonempty(request.owner_email),
        owner_team_id: nonempty(request.owner_team_id),
        due_at: request.due_at,
        done_at: None,
        done_by: None,
        done_proof: None,
        tracker_kind: None,
        tracker_key: None,
        tracker_url: None,
        tracker_state: None,
        origin: ActionOrigin::Human.as_str().into(),
        origin_ref: None,
        cause_class: incident.resolution_cause.clone(),
        service_name: nonempty(request.service_name),
        created_by: actor.into(),
        created_at: now,
        updated_at: now,
        deleted_at: None,
    })
}

fn apply_patch(
    row: &mut Model,
    actor: &str,
    request: PatchRequest,
) -> Result<ActionItemChange, Error> {
    if let Some(title) = request.title {
        row.title = checked_title(&title)?;
    }
    if let Some(detail) = request.detail {
        row.detail = detail;
    }
    if let Some(kind) = request.kind {
        row.kind = kind.as_str().into();
    }
    if let Some(priority) = request.priority {
        row.priority = priority.as_str().into();
    }
    if let Some(owner) = request.owner_email {
        row.owner_email = nonempty(owner);
    }
    if let Some(team) = request.owner_team_id {
        row.owner_team_id = nonempty(team);
    }
    if let Some(due) = request.due_at {
        row.due_at = due;
    }
    if let Some(proof) = request.done_proof {
        row.done_proof = nonempty(proof);
    }
    if let Some(service) = request.service_name {
        row.service_name = nonempty(service);
    }
    let change = apply_state(row, actor, request.state)?;
    if row.state != ActionItemState::Proposed.as_str() {
        require_owner_due(row)?;
    }
    if row.state == ActionItemState::Done.as_str()
        && [
            ActionItemKind::Detect.as_str(),
            ActionItemKind::Prevent.as_str(),
        ]
        .contains(&row.kind.as_str())
        && row.done_proof.is_none()
    {
        return Err(Error::Invalid(
            "Done proof is required for Detect and Prevent action items",
        ));
    }
    Ok(change)
}

fn apply_state(
    row: &mut Model,
    actor: &str,
    next: Option<ActionItemState>,
) -> Result<ActionItemChange, Error> {
    let Some(next) = next.filter(|state| state.as_str() != row.state) else {
        return Ok(ActionItemChange::Edited);
    };
    match (row.state.as_str(), next) {
        ("open", ActionItemState::InProgress) | ("in_progress", ActionItemState::WontDo) => {}
        ("in_progress", ActionItemState::Done) => {
            row.done_at = Some(next_updated_at(row));
            row.done_by = Some(actor.into());
        }
        _ => return Err(Error::Invalid("Invalid action item state transition")),
    }
    row.state = next.as_str().into();
    Ok(ActionItemChange::State)
}

fn action_item(row: Model) -> Result<ActionItem, Error> {
    action_item_at(row, now_micros())
}

fn action_item_at(row: Model, now: i64) -> Result<ActionItem, Error> {
    let mut item = rows::to_action_item(row)?;
    item.overdue = item.due_at.is_some_and(|due| due < now);
    Ok(item)
}

async fn with_suggestions(
    mut item: ActionItem,
    incident: &Incident,
    now: i64,
) -> Result<ActionItem, Error> {
    if item.state != ActionItemState::Proposed {
        return Ok(item);
    }
    item.suggested_due_at = Some(
        item.due_at
            .unwrap_or_else(|| default_due(item.priority, now)),
    );
    item.suggested_owner_email = item.owner_email.clone();
    if item.suggested_owner_email.is_none()
        && let (Some(team), Some(lead)) = (
            incident.owner_team_id.as_deref(),
            incident.assigned_to.as_deref(),
        )
        && item
            .owner_team_id
            .as_deref()
            .is_none_or(|owner_team| owner_team == team)
        && oncall_teams::has_member_ignore_ascii_case(team, lead)
            .await
            .map_err(anyhow::Error::from)?
    {
        item.suggested_owner_email = Some(lead.into());
    }
    Ok(item)
}

fn has_owner(row: &Model) -> bool {
    row.owner_email.is_some() || row.owner_team_id.is_some()
}

fn require_owner_due(row: &Model) -> Result<(), Error> {
    if has_owner(row) && row.due_at.is_some() {
        Ok(())
    } else {
        Err(Error::Invalid("An owner and a due date are required"))
    }
}

fn validate_fields(row: &Model) -> Result<(), Error> {
    for (value, max_chars, message) in [
        (
            &row.owner_email,
            256,
            "Owner email must be at most 256 characters",
        ),
        (
            &row.owner_team_id,
            27,
            "Owner team ID must be at most 27 characters",
        ),
        (
            &row.service_name,
            256,
            "Service name must be at most 256 characters",
        ),
    ] {
        if value
            .as_ref()
            .is_some_and(|value| value.chars().count() > max_chars)
        {
            return Err(Error::Invalid(message));
        }
    }
    Ok(())
}

fn checked_title(title: &str) -> Result<String, Error> {
    let title = title.trim();
    if title.is_empty() || title.chars().count() > 256 {
        return Err(Error::Invalid("Title must contain 1 to 256 characters"));
    }
    Ok(title.into())
}

fn nonempty(value: Option<String>) -> Option<String> {
    value
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

fn present<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Option::deserialize(deserializer).map(Some)
}

#[cfg(test)]
mod tests;
