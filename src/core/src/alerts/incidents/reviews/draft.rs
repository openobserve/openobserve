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

#[cfg(feature = "enterprise")]
mod context;
mod evidence;
#[cfg(any(feature = "enterprise", test))]
mod response;
#[cfg(feature = "enterprise")]
mod worker;

use std::collections::HashSet;

use config::{
    meta::alerts::reviews::{AI_SECTION_NAMES, DRAFT_LEASE_US, EvidenceItem, Review},
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents::{self, Episode},
        entity::{alert_incidents::Model as Incident, incident_reviews::Model},
        incident_reviews as table,
    },
};
use sea_orm::{DatabaseTransaction, TransactionTrait};

use super::{Error, check_size, ensure_draft_in, review_from_row};

struct Request<'a> {
    principal: Option<&'a str>,
    sections: Option<Vec<String>>,
    episode: Option<&'a Episode>,
}

pub async fn request_draft(
    org: &str,
    id: &str,
    principal: Option<&str>,
    mut sections: Option<Vec<String>>,
) -> Result<Review, Error> {
    if let Some(names) = &mut sections {
        if names
            .iter()
            .any(|name| !AI_SECTION_NAMES.contains(&name.as_str()))
        {
            return Err(Error::BadRequest("Unknown AI review section".to_string()));
        }
        let mut seen = HashSet::new();
        names.retain(|name| seen.insert(name.clone()));
    }
    let row = queue(
        org,
        id,
        Request {
            principal,
            sections,
            episode: None,
        },
    )
    .await?
    .ok_or(Error::NotFound)?;
    review_from_row(&row)
}

pub(super) async fn on_resolve(
    org: &str,
    id: &str,
    principal: Option<&str>,
    episode: &Episode,
) -> Result<(), Error> {
    queue(
        org,
        id,
        Request {
            principal,
            sections: None,
            episode: Some(episode),
        },
    )
    .await?;
    Ok(())
}

pub(super) async fn snapshot_evidence(
    txn: &DatabaseTransaction,
    incident: &Incident,
    references: &[String],
) -> Result<Vec<EvidenceItem>, Error> {
    Ok(evidence::snapshot(txn, incident, references).await?)
}

pub(super) fn stale_error(row: &Model, now: i64) -> Option<&'static str> {
    let cutoff = now.saturating_sub(DRAFT_LEASE_US);
    match row.draft_state.as_deref() {
        Some("drafting") if row.draft_claimed_at.is_none_or(|at| at < cutoff) => {
            Some("lease_expired")
        }
        Some("requested")
            if row
                .draft_requested_at
                .max(row.draft_claimed_at)
                .is_none_or(|at| at < cutoff) =>
        {
            Some("not_started")
        }
        _ => None,
    }
}

async fn queue(org: &str, id: &str, request: Request<'_>) -> Result<Option<Model>, Error> {
    let available = available(org).await;
    let txn = get_orm_client_rw().await.begin().await?;
    infra::race_point!("incident_review.before_draft_lock");
    let incident = alert_incidents::get_locked(&txn, org, id)
        .await?
        .ok_or(Error::NotFound)?;
    if request
        .episode
        .is_some_and(|episode| Episode::of(&incident) != *episode)
    {
        return Ok(None);
    }
    let mut row = ensure_draft_in(&txn, &incident, request.principal).await?;
    let queued = queue_locked(&txn, &mut row, request, available).await?;
    txn.commit().await?;
    if queued {
        spawn(org, &row.id);
    }
    Ok(Some(row))
}

async fn queue_locked(
    txn: &DatabaseTransaction,
    row: &mut Model,
    request: Request<'_>,
    available: bool,
) -> Result<bool, Error> {
    let now = now_micros();
    if !can_request(row, now)? {
        return Ok(false);
    }

    row.draft_sections = request
        .sections
        .map(|names| serde_json::to_string(&names))
        .transpose()?;
    row.draft_state = Some(if available { "requested" } else { "failed" }.to_string());
    row.draft_requested_by = request.principal.map(str::to_string);
    row.draft_requested_at = Some(now);
    row.draft_token = None;
    row.draft_claimed_at = None;
    row.draft_attempts = 0;
    row.draft_error = (!available).then(|| "ai_unavailable".to_string());
    check_size(row)?;
    if !table::update_in(txn, row.clone(), row.version, &row.state).await? {
        return Err(Error::Conflict(
            "Review changed while requesting a draft".to_string(),
        ));
    }
    Ok(available)
}

fn can_request(row: &Model, now: i64) -> Result<bool, Error> {
    if row.state == "skipped" {
        return Err(Error::Conflict(
            "Skipped reviews cannot be drafted".to_string(),
        ));
    }
    let pending = matches!(row.draft_state.as_deref(), Some("requested" | "drafting"));
    Ok(!pending || stale_error(row, now).is_some())
}

#[cfg(feature = "enterprise")]
async fn available(org: &str) -> bool {
    use o2_enterprise::enterprise::{
        ai::client::get_agent_client, alerts::incident_membership::judge,
    };

    judge::available()
        && get_agent_client().is_some()
        && crate::ai_chat::org_settings(org)
            .await
            .is_ok_and(|settings| settings.enabled)
}

#[cfg(not(feature = "enterprise"))]
async fn available(_org: &str) -> bool {
    false
}

#[cfg(feature = "enterprise")]
fn spawn(org: &str, id: &str) {
    let (org, id) = (org.to_string(), id.to_string());
    tokio::spawn(async move {
        if let Err(error) = worker::run_draft(&org, &id).await {
            log::warn!("[Incident review] Draft worker for {org}/{id} failed: {error}");
        }
    });
}

#[cfg(not(feature = "enterprise"))]
fn spawn(_org: &str, _id: &str) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_reopen_stale_or_finished_drafts_without_duplicating_live_work() {
        let mut row = Model {
            draft_requested_at: Some(10),
            draft_claimed_at: Some(10),
            ..Default::default()
        };
        let cutoff = 10 + DRAFT_LEASE_US;
        for state in [None, Some("ready"), Some("failed")] {
            row.draft_state = state.map(str::to_string);
            assert!(can_request(&row, cutoff).unwrap());
        }
        for state in ["requested", "drafting"] {
            row.draft_state = Some(state.into());
            assert!(!can_request(&row, cutoff).unwrap());
            assert!(can_request(&row, cutoff + 1).unwrap());
        }
        row.state = "skipped".into();
        assert!(matches!(
            can_request(&row, cutoff + 1),
            Err(Error::Conflict(_))
        ));
    }

    #[test]
    fn derives_failure_only_when_requested_or_drafting_lease_expires() {
        let mut row = Model {
            draft_state: Some("requested".into()),
            draft_requested_at: Some(10),
            ..Default::default()
        };
        assert_eq!(stale_error(&row, 10 + DRAFT_LEASE_US), None);
        assert_eq!(stale_error(&row, 11 + DRAFT_LEASE_US), Some("not_started"));
        row.draft_state = Some("drafting".into());
        row.draft_claimed_at = Some(20);
        assert_eq!(stale_error(&row, 20 + DRAFT_LEASE_US), None);
        assert_eq!(
            stale_error(&row, 21 + DRAFT_LEASE_US),
            Some("lease_expired")
        );
        row.draft_state = Some("requested".into());
        assert_eq!(stale_error(&row, 20 + DRAFT_LEASE_US), None);
        assert_eq!(stale_error(&row, 21 + DRAFT_LEASE_US), Some("not_started"));
        row.draft_state = Some("ready".into());
        assert_eq!(stale_error(&row, 21 + DRAFT_LEASE_US), None);
    }
}
