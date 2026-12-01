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

mod draft;
mod evidence;
pub(super) mod export;
mod facts;
mod mutations;
pub(super) mod recipients;

use std::collections::HashMap;

use config::{
    meta::alerts::reviews::{
        DraftState, Review, ReviewDraft, ReviewListQuery, ReviewPage, ReviewState,
        within_size_limit,
    },
    utils::time::now_micros,
};
pub use draft::request_draft;
pub use export::{ReviewExport, export};
use infra::table::{
    entity::{alert_incidents, incident_reviews::Model},
    incident_events, incident_recovery_checks, incident_reviews,
};
pub use mutations::{approve, put, redact, retry_delivery, skip, submit};
use sea_orm::DatabaseTransaction;
use serde::de::DeserializeOwned;
use svix_ksuid::KsuidLike;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Review or incident not found")]
    NotFound,
    #[error("Permission denied")]
    Forbidden,
    #[error("{0}")]
    Conflict(String),
    #[error("Review version changed")]
    Stale { current_version: i32 },
    #[error("AI sections require acknowledgement")]
    Unreviewed { unreviewed: Vec<String> },
    #[error("Required review section is empty: {empty}")]
    Empty { empty: &'static str },
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Unprocessable(String),
    #[error("Review exceeds 512,000 serialized bytes")]
    TooLarge,
    #[error("{0}")]
    Unavailable(String),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sea_orm::DbErr> for Error {
    fn from(error: sea_orm::DbErr) -> Self {
        Self::Internal(error.into())
    }
}

impl From<serde_json::Error> for Error {
    fn from(error: serde_json::Error) -> Self {
        Self::Internal(error.into())
    }
}

pub async fn get(org: &str, incident: &str) -> Result<Review, Error> {
    let row = incident_reviews::get(org, incident)
        .await?
        .ok_or(Error::NotFound)?;
    review_from_row(&row)
}

pub async fn list(
    org: &str,
    query: &ReviewListQuery,
    include_cases: bool,
) -> Result<ReviewPage, Error> {
    let limit = query.limit.unwrap_or(50).clamp(1, 200);
    let after = query
        .cursor
        .as_deref()
        .map(|raw| {
            incident_reviews::Cursor::decode(raw)
                .ok_or_else(|| Error::BadRequest("Invalid review cursor".into()))
        })
        .transpose()?;
    let mut rows = incident_reviews::list_page(
        org,
        incident_reviews::ListFilter {
            state: query.state.map(ReviewState::as_str),
            due_before: query.due_before,
            team: query.team.as_deref(),
            after,
            limit: (limit + 1) as u64,
            include_cases,
        },
    )
    .await?;
    let next_cursor = if rows.len() > limit {
        rows.pop();
        rows.last()
            .map(|row| {
                incident_reviews::Cursor {
                    due_at: row.due_at,
                    id: row.id.clone(),
                }
                .encode()
            })
            .transpose()?
    } else {
        None
    };
    let reviews = rows.iter().map(review_from_row).collect::<Result<_, _>>()?;
    Ok(ReviewPage {
        reviews,
        next_cursor,
    })
}

pub async fn states_for_incidents(
    org: &str,
    ids: &[String],
    include_cases: bool,
) -> Result<HashMap<String, ReviewState>, Error> {
    Ok(
        incident_reviews::states_for_incidents(org, ids, include_cases)
            .await?
            .into_iter()
            .filter_map(|(id, state)| Some((id, ReviewState::from_wire(&state)?)))
            .collect(),
    )
}

pub async fn filter_review_for_viewer(org: &str, principal: &str, review: &mut Review) {
    facts::mask_unreadable_titles(org, principal, review).await;
    evidence::hide_unreadable_evidence(org, principal, review).await;
}

pub(super) async fn on_resolve(
    org: &str,
    incident: &str,
    principal: Option<&str>,
    episode: &infra::table::alert_incidents::Episode,
) -> Result<(), Error> {
    draft::on_resolve(org, incident, principal, episode).await
}

async fn ensure_draft_in(
    txn: &DatabaseTransaction,
    incident: &alert_incidents::Model,
    principal: Option<&str>,
) -> Result<Model, Error> {
    let org = &incident.org_id;
    let id = &incident.id;
    super::action_items::propose_detect_in(txn, incident)
        .await
        .map_err(anyhow::Error::from)?;
    if let Some(row) = incident_reviews::get_locked_in(txn, org, id).await? {
        return Ok(row);
    }
    let events = incident_events::get_with(txn, org, id).await?;
    let last_resolution = events.iter().rev().find_map(|event| {
        if let config::meta::alerts::incidents::IncidentEventType::Resolved { user_id } =
            &event.event_type
        {
            Some((event.timestamp, user_id.as_deref()))
        } else {
            None
        }
    });
    let resolved_at = incident
        .resolved_at
        .or_else(|| last_resolution.map(|(at, _)| at))
        .ok_or_else(|| Error::Conflict("Resolve the incident before creating a review".into()))?;
    let settings = recipients::settings(txn, org).await?;
    let mut contexts = infra::table::incident_contexts::list_metadata(txn, org, id).await?;
    facts::mask_context_metadata(org, principal, &mut contexts).await;
    let checks = incident_recovery_checks::list(txn, org, id).await?;
    let now = now_micros();
    let row = Model {
        id: svix_ksuid::Ksuid::new(None, None).to_string(),
        org_id: org.clone(),
        incident_id: id.clone(),
        state: ReviewState::Draft.as_str().into(),
        required: facts::required(incident, &settings.policy),
        due_at: Some(config::meta::alerts::reviews::business_due_at(
            resolved_at,
            settings.policy.due_business_days,
        )),
        title: incident
            .title
            .as_deref()
            .unwrap_or_default()
            .chars()
            .take(256)
            .collect(),
        sections: serde_json::to_string(&facts::sections(incident, &events, &checks))?,
        timeline: serde_json::to_string(&facts::timeline(incident, &events, &contexts, &checks))?,
        ai_sections: "[]".into(),
        author_email: incident
            .resolved_by
            .as_deref()
            .or_else(|| last_resolution.and_then(|(_, by)| by))
            .unwrap_or_default()
            .to_owned(),
        approvers: serde_json::to_string(&settings.approvers)?,
        recipients: "[]".into(),
        version: 1,
        created_at: now,
        updated_at: now,
        ..Default::default()
    };
    check_size(&row)?;
    incident_reviews::insert_draft_in(txn, row).await?;
    incident_reviews::get_locked_in(txn, org, id)
        .await?
        .ok_or(Error::NotFound)
}

fn review_from_row(row: &Model) -> Result<Review, Error> {
    let now = now_micros();
    let state = ReviewState::from_wire(&row.state)
        .ok_or_else(|| anyhow::anyhow!("Invalid review state"))?;
    let published_body: Option<config::meta::alerts::reviews::PublishedBody> =
        decode_optional(row.published_body.as_deref())?;
    let mut deliveries: Vec<config::meta::alerts::reviews::Delivery> =
        decode_optional(row.deliveries.as_deref())?.unwrap_or_default();
    deliveries.retain(|delivery| {
        published_body
            .as_ref()
            .is_some_and(|body| body.version == delivery.approved_version)
    });
    let sections = serde_json::from_str(&row.sections)?;
    let warnings = facts::blameless_warnings(row, &sections);
    Ok(Review {
        id: row.id.clone(),
        org_id: row.org_id.clone(),
        incident_id: row.incident_id.clone(),
        state,
        required: row.required,
        due_at: row.due_at,
        overdue: row.required
            && matches!(state, ReviewState::Draft | ReviewState::InReview)
            && row.due_at.is_some_and(|at| at < now),
        title: row.title.clone(),
        leadership_summary: row.leadership_summary.clone(),
        body: row.body.clone(),
        sections,
        timeline: serde_json::from_str(&row.timeline)?,
        evidence_snapshot: decode_optional(row.evidence_snapshot.as_deref())?,
        customer_statement: row.customer_statement.clone(),
        ai_sections: serde_json::from_str(&row.ai_sections)?,
        source_run_id: row.source_run_id.clone(),
        author_email: row.author_email.clone(),
        approvers: serde_json::from_str(&row.approvers)?,
        recipients: serde_json::from_str(&row.recipients)?,
        approved_by: row.approved_by.clone(),
        approved_version: row.approved_version,
        approved_at: row.approved_at,
        published_at: row.published_at,
        published_body,
        deliveries,
        skip_reason: row.skip_reason.clone(),
        version: row.version,
        created_at: row.created_at,
        updated_at: row.updated_at,
        draft: draft_view(row, now)?,
        warnings,
    })
}

fn draft_view(row: &Model, now: i64) -> Result<ReviewDraft, Error> {
    let stale = draft::stale_error(row, now);
    let state = if stale.is_some() {
        Some(DraftState::Failed)
    } else {
        match row.draft_state.as_deref() {
            Some("requested") => Some(DraftState::Requested),
            Some("drafting") => Some(DraftState::Drafting),
            Some("ready") => Some(DraftState::Ready),
            Some("failed") => Some(DraftState::Failed),
            _ => None,
        }
    };
    Ok(ReviewDraft {
        state,
        sections: decode_optional(row.draft_sections.as_deref())?,
        requested_at: row.draft_requested_at,
        attempts: row.draft_attempts,
        error: stale.map(str::to_owned).or_else(|| row.draft_error.clone()),
    })
}

fn check_size(row: &Model) -> Result<(), Error> {
    if within_size_limit(row)? {
        Ok(())
    } else {
        Err(Error::TooLarge)
    }
}

fn decode_optional<T: DeserializeOwned>(raw: Option<&str>) -> Result<Option<T>, Error> {
    Ok(raw.map(serde_json::from_str).transpose()?)
}

fn invalidate_approval(row: &mut Model) {
    if row.approved_version.take().is_some() {
        row.approved_by = None;
        row.approved_at = None;
        row.state = ReviewState::InReview.as_str().into();
    }
}

fn approval_changed(before: &Model, after: &Model) {
    if before.approved_version.is_some() && after.approved_version.is_none() {
        log::info!(
            "[Incidents] Review {}/{} changed after your approval",
            after.org_id,
            after.incident_id,
        );
    }
}

#[cfg(all(test, feature = "enterprise"))]
mod tests;
