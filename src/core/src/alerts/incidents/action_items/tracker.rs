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

use config::{
    meta::{
        alerts::action_items::{ActionItem, ActionItemChange, TrackerState, tracker_label},
        destinations::{DestinationType, Endpoint, Module},
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents::{self, CaseChanged},
        destinations,
        entity::incident_action_items::Model,
        incident_action_items,
    },
};
use sea_orm::{ConnectionTrait, DatabaseTransaction, TransactionTrait};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    Error, action_item, append_event, ensure_enabled, lock_item, next_updated_at, save_in,
};
use crate::alerts::notifications::jira;

const CREATED_TTL_US: i64 = jira::CREATED_TTL.as_micros() as i64;

#[derive(Debug, Deserialize, ToSchema)]
#[serde(untagged, deny_unknown_fields)]
pub enum TrackerRequest {
    Create {
        destination: String,
    },
    Link {
        url: String,
        key: String,
        kind: String,
    },
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct Intent {
    destination: String,
    target: Option<JiraTarget>,
    actor: String,
    security_case: bool,
    reserved_at: Option<i64>,
    attempted_at: Option<i64>,
}

#[derive(PartialEq, Eq, Serialize, Deserialize)]
struct JiraTarget {
    site: String,
    project: String,
}

impl JiraTarget {
    fn from_endpoint(endpoint: &Endpoint) -> Result<Self, Error> {
        let project = endpoint
            .metadata
            .get("jira_project_key")
            .filter(|project| !project.trim().is_empty())
            .ok_or(Error::Invalid("Jira destination has no project key"))?;
        let site = endpoint.url.trim().trim_end_matches('/');
        let url = reqwest::Url::parse(site)
            .map_err(|_| Error::Invalid("Jira destination has an invalid site URL"))?;
        if !matches!(url.scheme(), "http" | "https")
            || url.host_str().is_none()
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(Error::Invalid("Jira destination has an invalid site URL"));
        }
        Ok(Self {
            site: site.to_owned(),
            project: project.clone(),
        })
    }
}

struct Reservation {
    item: ActionItem,
    run: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Attempt {
    Create,
    Search,
}

struct Work {
    row: Model,
    intent: Intent,
    attempt: Attempt,
}

impl Work {
    fn create_fence(&self) -> jira::TrackerCreateFence<'_> {
        jira::TrackerCreateFence {
            claimed: &self.row,
            security_case: self.intent.security_case,
        }
    }
}

#[async_trait::async_trait]
trait Transport: Sync {
    async fn resolve(
        &self,
        endpoint: &Endpoint,
        work: &Work,
    ) -> Result<Option<(String, String)>, Error>;
}

struct Jira;

#[async_trait::async_trait]
impl Transport for Jira {
    async fn resolve(
        &self,
        endpoint: &Endpoint,
        work: &Work,
    ) -> Result<Option<(String, String)>, Error> {
        let label = tracker_label(&work.row.id);
        match work.attempt {
            Attempt::Create => Ok(Some(
                jira::create_or_find_issue(
                    endpoint,
                    &label,
                    &work.row.title,
                    work.row.detail.as_deref().unwrap_or_default(),
                    work.create_fence(),
                )
                .await?,
            )),
            Attempt::Search => Ok(jira::find_issue(endpoint, &label).await?),
        }
    }
}

pub async fn link_tracker(
    org: &str,
    item_id: &str,
    actor: &str,
    security_case: bool,
    request: TrackerRequest,
) -> Result<ActionItem, Error> {
    let reservation = reserve_tracker(org, item_id, actor, security_case, request).await?;
    if reservation.run {
        let org = org.to_owned();
        let item_id = item_id.to_owned();
        tokio::spawn(async move {
            if let Err(error) = create_tracker(&org, &item_id).await {
                log::warn!("[ACTION_ITEMS] failed to link tracker for {org}/{item_id}: {error}");
            }
        });
    }
    Ok(reservation.item)
}

pub async fn create_tracker(org: &str, item_id: &str) -> Result<(), Error> {
    run_tracker_at(org, item_id, &Jira, now_micros()).await
}

async fn reserve_tracker(
    org: &str,
    item_id: &str,
    actor: &str,
    security_case: bool,
    request: TrackerRequest,
) -> Result<Reservation, Error> {
    ensure_enabled()?;
    let txn = get_orm_client_rw().await.begin().await?;
    infra::race_point!("s37.tracker_before_lock");
    let (_, mut row) = lock_item(&txn, org, item_id, Some(security_case)).await?;
    infra::race_point!("s37.tracker_after_lock");
    let run = if row.tracker_key.is_some() {
        false
    } else {
        reserve_in(&txn, &mut row, actor, security_case, request).await?
    };
    let item = action_item(row)?;
    txn.commit().await?;
    Ok(Reservation { item, run })
}

async fn reserve_in(
    txn: &DatabaseTransaction,
    row: &mut Model,
    actor: &str,
    security_case: bool,
    request: TrackerRequest,
) -> Result<bool, Error> {
    match request {
        TrackerRequest::Create { destination } => {
            if let Some(mut intent) = active_tracker_intent(row)? {
                if intent.destination != destination {
                    return Err(Error::Invalid(
                        "An existing tracker request uses another destination",
                    ));
                }
                if intent.security_case != security_case {
                    intent.security_case = security_case;
                    intent.actor = actor.to_owned();
                    row.tracker_url =
                        Some(serde_json::to_string(&intent).map_err(anyhow::Error::from)?);
                    advance_in(txn, row, now_micros()).await?;
                }
                return Ok(true);
            }
            let endpoint = jira_endpoint(txn, &row.org_id, &destination).await?;
            let reserved_at = next_updated_at(row);
            let intent = Intent {
                destination,
                target: Some(JiraTarget::from_endpoint(&endpoint)?),
                actor: actor.to_owned(),
                security_case,
                reserved_at: Some(reserved_at),
                attempted_at: None,
            };
            // The URL slot carries the durable intent until a Jira key and browse URL exist.
            row.tracker_url = Some(serde_json::to_string(&intent).map_err(anyhow::Error::from)?);
            row.tracker_kind = Some(jira::DESTINATION_TYPE.to_owned());
            row.tracker_state = Some(TrackerState::Pending.as_str().to_owned());
            advance_in(txn, row, reserved_at).await?;
            Ok(true)
        }
        TrackerRequest::Link { url, key, kind } => {
            if active_tracker_intent(row)?.is_some() {
                return Err(Error::Invalid("A tracker create request already exists"));
            }
            validate_link(&url, &key, &kind)?;
            row.tracker_url = Some(url);
            row.tracker_key = Some(key);
            row.tracker_kind = Some(kind);
            row.tracker_state = Some(TrackerState::Linked.as_str().to_owned());
            save_in(txn, row, actor, ActionItemChange::Tracker).await?;
            Ok(false)
        }
    }
}

async fn run_tracker_at(
    org: &str,
    item_id: &str,
    transport: &impl Transport,
    now: i64,
) -> Result<(), Error> {
    ensure_enabled()?;
    let Some(work) = claim(org, item_id, now).await? else {
        return Ok(());
    };
    match resolve_tracker(transport, &work).await {
        Ok(Some((key, url))) => finish(&work, key, url).await,
        Ok(None) => Ok(()),
        Err(error) => {
            if definitive_failure(&error) {
                mark_failed(&work).await?;
            }
            Err(error)
        }
    }
}

async fn claim(org: &str, item_id: &str, now: i64) -> Result<Option<Work>, Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    infra::race_point!("s37.tracker_before_claim_lock");
    let (incident, mut row) = lock_item(&txn, org, item_id, None).await?;
    let Some(mut intent) = active_tracker_intent(&row)? else {
        return Ok(None);
    };
    if incident.security_case != intent.security_case {
        fail_in(&txn, &mut row, &intent.actor).await?;
        txn.commit().await?;
        return Err(Error::CaseChanged);
    }
    let attempt = attempt(&row, &intent, now);
    if attempt == Attempt::Create {
        let attempted_at = now.max(row.updated_at.saturating_add(1));
        // Edits advance updated_at, so keep the claim's timestamp with the durable intent.
        intent.attempted_at = Some(attempted_at);
        row.tracker_url = Some(serde_json::to_string(&intent).map_err(anyhow::Error::from)?);
        row.tracker_state = Some(TrackerState::Creating.as_str().to_owned());
        advance_in(&txn, &mut row, attempted_at).await?;
    }
    txn.commit().await?;
    Ok(Some(Work {
        row,
        intent,
        attempt,
    }))
}

async fn resolve_tracker(
    transport: &impl Transport,
    work: &Work,
) -> Result<Option<(String, String)>, Error> {
    let expected = work.intent.target.as_ref().ok_or(Error::Invalid(
        "The original Jira target was not recorded; submit a new tracker request",
    ))?;
    let endpoint = jira_endpoint(
        get_orm_client_rw().await,
        &work.row.org_id,
        &work.intent.destination,
    )
    .await?;
    if &JiraTarget::from_endpoint(&endpoint)? != expected {
        return Err(Error::Invalid("The Jira destination target changed"));
    }
    match transport.resolve(&endpoint, work).await {
        Err(Error::Internal(error)) if error.is::<CaseChanged>() => Err(Error::CaseChanged),
        Err(Error::Internal(error)) if error.is::<super::ArchivedIncident>() => {
            Err(Error::Archived(super::ArchivedIncident))
        }
        result => result,
    }
}

async fn finish(work: &Work, key: String, url: String) -> Result<(), Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let Some(mut row) = lock_tracker_row(&txn, &work.row).await? else {
        return Ok(());
    };
    let Some(current) = tracker_intent(&row)? else {
        return Ok(());
    };
    if current.reserved_at != work.intent.reserved_at {
        return Ok(());
    }
    row.tracker_key = Some(key);
    row.tracker_url = Some(url);
    row.tracker_state = Some(TrackerState::Linked.as_str().to_owned());
    store_tracker_in(&txn, &mut row, &work.intent.actor).await?;
    txn.commit().await?;
    Ok(())
}

async fn mark_failed(work: &Work) -> Result<(), Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let Some(mut row) = lock_tracker_row(&txn, &work.row).await? else {
        return Ok(());
    };
    if active_tracker_intent(&row)?.as_ref() != Some(&work.intent) {
        return Ok(());
    }
    fail_in(&txn, &mut row, &work.intent.actor).await?;
    txn.commit().await?;
    Ok(())
}

async fn lock_tracker_row(txn: &DatabaseTransaction, work: &Model) -> Result<Option<Model>, Error> {
    if alert_incidents::get_locked(txn, &work.org_id, &work.incident_id)
        .await?
        .is_none_or(|incident| incident.archived_at.is_some())
    {
        return Ok(None);
    }
    Ok(incident_action_items::get_tracker_locked_in(txn, &work.org_id, &work.id).await?)
}

async fn fail_in(txn: &DatabaseTransaction, row: &mut Model, actor: &str) -> Result<(), Error> {
    row.tracker_state = Some(TrackerState::Failed.as_str().to_owned());
    store_tracker_in(txn, row, actor).await
}

async fn store_tracker_in(
    txn: &DatabaseTransaction,
    row: &mut Model,
    actor: &str,
) -> Result<(), Error> {
    row.updated_at = next_updated_at(row);
    incident_action_items::update_tracker_in(txn, row).await?;
    append_event(txn, row, actor, ActionItemChange::Tracker).await
}

async fn advance_in(txn: &DatabaseTransaction, row: &mut Model, now: i64) -> Result<(), Error> {
    let previous = row.updated_at;
    row.updated_at = now.max(previous.saturating_add(1));
    if !incident_action_items::update_in(txn, row.clone(), previous).await? {
        return Err(Error::Stale);
    }
    Ok(())
}

async fn jira_endpoint(
    conn: &impl ConnectionTrait,
    org: &str,
    destination: &str,
) -> Result<Endpoint, Error> {
    if destination.trim().is_empty() {
        return Err(Error::Invalid("A Jira destination is required"));
    }
    let destination = destinations::get_on(conn, org, destination)
        .await
        .map_err(anyhow::Error::from)?
        .ok_or(Error::Invalid("Jira destination not found"))?;
    if let Module::Alert {
        destination_type: DestinationType::Http(endpoint),
        ..
    } = destination.module
        && endpoint.is_jira()
    {
        Ok(endpoint)
    } else {
        Err(Error::Invalid("Choose a Jira destination"))
    }
}

fn active_tracker_intent(row: &Model) -> Result<Option<Intent>, Error> {
    if row.tracker_state.as_deref() == Some(TrackerState::Failed.as_str()) {
        return Ok(None);
    }
    tracker_intent(row)
}

fn tracker_intent(row: &Model) -> Result<Option<Intent>, Error> {
    if row.tracker_key.is_some()
        || !matches!(
            row.tracker_state.as_deref(),
            Some("pending" | "creating" | "failed")
        )
    {
        return Ok(None);
    }
    let raw = row
        .tracker_url
        .as_deref()
        .ok_or_else(|| anyhow::anyhow!("Tracker intent is missing"))?;
    Ok(Some(
        serde_json::from_str(raw).map_err(anyhow::Error::from)?,
    ))
}

fn attempt(row: &Model, intent: &Intent, now: i64) -> Attempt {
    if row.tracker_state.as_deref() == Some(TrackerState::Pending.as_str())
        || now.saturating_sub(intent.attempted_at.unwrap_or(row.updated_at)) >= CREATED_TTL_US
    {
        Attempt::Create
    } else {
        Attempt::Search
    }
}

fn definitive_failure(error: &Error) -> bool {
    match error {
        Error::CaseChanged | Error::Invalid(_) => true,
        Error::Internal(error) => error
            .downcast_ref::<jira::JiraRejected>()
            .is_some_and(|jira| {
                (400..500).contains(&jira.status) && !matches!(jira.status, 401 | 403 | 408 | 429)
            }),
        _ => false,
    }
}

fn validate_link(url: &str, key: &str, kind: &str) -> Result<(), Error> {
    if key.trim().is_empty() || key.chars().count() > 256 {
        return Err(Error::Invalid("Tracker key must be 1 to 256 characters"));
    }
    if kind.trim().is_empty() || kind.chars().count() > 16 {
        return Err(Error::Invalid("Tracker kind must be 1 to 16 characters"));
    }
    let url = reqwest::Url::parse(url).map_err(|_| Error::Invalid("Invalid tracker URL"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(Error::Invalid(
            "Tracker URL must use HTTP or HTTPS without credentials",
        ));
    }
    Ok(())
}

#[cfg(all(test, feature = "enterprise"))]
mod tests;
