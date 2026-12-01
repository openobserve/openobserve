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

use std::collections::HashMap;

use config::{
    meta::alerts::{
        incidents::{IncidentEvent, IncidentEventType},
        reviews::{
            ApproveReview, CauseTrust, Delivery, DeliveryState, PublishedBody, PublishedCause,
            PutReview, Review, ReviewReason, ReviewState, SubmitReview,
        },
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents,
        entity::{alert_incidents::Model as Incident, incident_reviews::Model},
        incident_events, incident_reviews,
    },
};
use sea_orm::{DatabaseTransaction, TransactionTrait};

use super::{
    Error, approval_changed, check_size, decode_optional, evidence, facts, invalidate_approval,
    recipients, review_from_row,
};
#[cfg(feature = "enterprise")]
use crate::alerts::incidents::housekeeping::delivery;

struct ReviewWrite {
    txn: DatabaseTransaction,
    incident: Incident,
    before: Model,
    #[cfg(feature = "enterprise")]
    _sqlite_delivery_turn: Option<tokio::sync::MutexGuard<'static, ()>>,
}

impl ReviewWrite {
    async fn lock(org: &str, incident: &str) -> Result<Self, Error> {
        #[cfg(feature = "enterprise")]
        let sqlite_delivery_turn = delivery::sqlite_review_turn(incident).await;
        let txn = get_orm_client_rw().await.begin().await?;
        let incident = alert_incidents::get_locked(&txn, org, incident)
            .await?
            .ok_or(Error::NotFound)?;
        let before = incident_reviews::get_locked_in(&txn, org, &incident.id)
            .await?
            .ok_or(Error::NotFound)?;
        Ok(Self {
            txn,
            incident,
            before,
            #[cfg(feature = "enterprise")]
            _sqlite_delivery_turn: sqlite_delivery_turn,
        })
    }

    fn check_state(&self, allowed: &[ReviewState]) -> Result<(), Error> {
        if ReviewState::from_wire(&self.before.state).is_some_and(|state| allowed.contains(&state))
        {
            Ok(())
        } else {
            Err(Error::Conflict(
                "Review state does not allow this operation".into(),
            ))
        }
    }

    fn check_version(&self, version: i32, state: &str) -> Result<(), Error> {
        if self.before.version != version || self.before.state != state {
            Err(Error::Stale {
                current_version: self.before.version,
            })
        } else {
            Ok(())
        }
    }

    async fn finish(self, mut row: Model, principal: Option<&str>) -> Result<Review, Error> {
        row.updated_at = now_micros();
        check_size(&row)?;
        if !incident_reviews::update_in(
            &self.txn,
            row.clone(),
            self.before.version,
            &self.before.state,
        )
        .await?
        {
            return Err(Error::Stale {
                current_version: self.before.version,
            });
        }
        if self.before.state != row.state
            && let Some(actor) = principal
        {
            append_state_change(&self.txn, &self.before, &row, actor).await?;
        }
        let review = review_from_row(&row)?;
        self.txn.commit().await?;
        if self.before.state != row.state && row.state == ReviewState::Published.as_str() {
            super::super::fanout::nudge(&row.org_id, &row.incident_id);
        }
        approval_changed(&self.before, &row);
        Ok(review)
    }
}

pub async fn put(
    org: &str,
    incident: &str,
    principal: &str,
    edit: &PutReview,
) -> Result<Review, Error> {
    let state = observed_state(org, incident, edit.version).await?;
    let write = ReviewWrite::lock(org, incident).await?;
    write.check_version(edit.version, &state)?;
    write.check_state(&[
        ReviewState::Draft,
        ReviewState::InReview,
        ReviewState::Published,
    ])?;
    let mut row = write.before.clone();
    if !apply_edits(&mut row, edit)? {
        return review_from_row(&row);
    }
    row.version = next_version(row.version)?;
    invalidate_approval(&mut row);
    write.finish(row, Some(principal)).await
}

pub async fn submit(
    org: &str,
    incident: &str,
    principal: &str,
    submit: &SubmitReview,
) -> Result<Review, Error> {
    let write = ReviewWrite::lock(org, incident).await?;
    write.check_state(&[ReviewState::Draft])?;
    let settings = recipients::settings(&write.txn, org).await?;
    let selected = recipients::destinations(&write.incident, &settings, &submit.recipients).await?;
    let mut row = write.before.clone();
    row.approvers = serde_json::to_string(&settings.approvers)?;
    row.recipients = serde_json::to_string(&selected)?;
    row.state = ReviewState::InReview.as_str().into();
    write.finish(row, Some(principal)).await
}

pub async fn approve(
    org: &str,
    incident: &str,
    principal: &str,
    approval: &ApproveReview,
) -> Result<Review, Error> {
    let observed = observed_state(org, incident, approval.version).await?;
    let write = ReviewWrite::lock(org, incident).await?;
    write.check_version(approval.version, &observed)?;
    write.check_state(&[ReviewState::InReview])?;
    let settings = recipients::settings(&write.txn, org).await?;
    require_approver(org, principal, &settings.approvers).await?;
    let review = review_from_row(&write.before)?;
    publish_guard(&review, approval.ack_unreviewed.as_deref())?;
    let snapshot = evidence::snapshot(&write.txn, &write.incident, &write.before, &review).await?;
    let channels = recipients::delivery_channels(&write.txn, org, &review.recipients).await?;
    let mut row = write.before.clone();
    let now = now_micros();
    row.approvers = serde_json::to_string(&settings.approvers)?;
    row.approved_version = Some(row.version);
    row.approved_by = Some(principal.to_owned());
    row.approved_at = Some(now);
    row.published_at = Some(now);
    row.state = ReviewState::Published.as_str().into();
    row.deliveries = Some(serde_json::to_string(&publish_deliveries(
        &row,
        &review.recipients,
        &channels,
    )?)?);
    let (action_items, action_items_omitted) =
        super::super::action_items::review_projection(&write.txn, org, incident).await?;
    let (evidence_snapshot, published_body) = snapshot.encode_publication(PublishedBody {
        version: review.version,
        title: review.title,
        body: review.body,
        leadership_summary: review.leadership_summary,
        customer_statement: review.customer_statement,
        cause: cause(&write.incident, &review.sections.trigger),
        sections: review.sections,
        timeline: review.timeline,
        action_items,
        action_items_omitted,
        evidence_snapshot: Vec::new(),
    })?;
    row.evidence_snapshot = Some(evidence_snapshot);
    row.published_body = Some(published_body);
    let published = write.finish(row, Some(principal)).await?;
    #[cfg(feature = "enterprise")]
    if !published.recipients.is_empty() {
        delivery::arm_review(org, &published.id, published.version, now).await;
    }
    Ok(published)
}

pub async fn skip(
    org: &str,
    incident: &str,
    principal: &str,
    request: &ReviewReason,
) -> Result<Review, Error> {
    let reason = reason(request)?;
    let write = ReviewWrite::lock(org, incident).await?;
    write.check_state(&[ReviewState::Draft, ReviewState::InReview])?;
    if write.before.published_body.is_some() {
        return Err(Error::Conflict(
            "This review has a published version".into(),
        ));
    }
    let settings = recipients::settings(&write.txn, org).await?;
    require_approver(org, principal, &settings.approvers).await?;
    let mut row = write.before.clone();
    row.state = ReviewState::Skipped.as_str().into();
    row.skip_reason = Some(reason.to_owned());
    row.draft_state = None;
    row.draft_token = None;
    row.draft_claimed_at = None;
    row.draft_requested_at = None;
    row.draft_requested_by = None;
    row.draft_sections = None;
    row.draft_attempts = 0;
    row.draft_error = None;
    write.finish(row, Some(principal)).await
}

pub async fn retry_delivery(org: &str, incident: &str, key: &str) -> Result<Delivery, Error> {
    let write = ReviewWrite::lock(org, incident).await?;
    let mut row = write.before.clone();
    let published: Option<PublishedBody> = decode_optional(row.published_body.as_deref())?;
    let mut deliveries: Vec<Delivery> =
        decode_optional(row.deliveries.as_deref())?.unwrap_or_default();
    let delivery = deliveries
        .iter_mut()
        .find(|delivery| delivery.key == key)
        .ok_or(Error::NotFound)?;
    if !published.is_some_and(|body| body.version == delivery.approved_version)
        || row.approved_version != Some(delivery.approved_version)
        || !matches!(
            delivery.state,
            DeliveryState::Failed | DeliveryState::PossibleDuplicate
        )
    {
        return Err(Error::Conflict("Delivery cannot be retried".into()));
    }
    delivery.state = DeliveryState::Pending;
    delivery.attempts = 0;
    delivery.last_error = None;
    delivery.claimed_at = None;
    delivery.sent_at = None;
    delivery.retry_at = None;
    let delivery = delivery.clone();
    row.deliveries = Some(serde_json::to_string(&deliveries)?);
    let review = write.finish(row, None).await?;
    #[cfg(feature = "enterprise")]
    delivery::arm_review(org, &review.id, delivery.approved_version, now_micros()).await;
    #[cfg(not(feature = "enterprise"))]
    drop(review);
    Ok(delivery)
}

pub async fn redact(
    org: &str,
    incident: &str,
    item: &str,
    principal: &str,
    request: &ReviewReason,
) -> Result<Review, Error> {
    let reason = reason(request)?;
    let write = ReviewWrite::lock(org, incident).await?;
    let mut row = write.before.clone();
    evidence::redact(&mut row, item, principal, reason)?;
    row.version = next_version(row.version)?;
    write.finish(row, None).await
}

fn next_version(version: i32) -> Result<i32, Error> {
    version
        .checked_add(1)
        .ok_or_else(|| anyhow::anyhow!("Review version exhausted").into())
}

fn publish_guard(review: &Review, ack: Option<&[String]>) -> Result<(), Error> {
    let required = [
        ("leadership_summary", review.leadership_summary.as_str()),
        ("impact", review.sections.impact.as_str()),
        ("trigger", review.sections.trigger.as_str()),
    ];
    if let Some((empty, _)) = required
        .into_iter()
        .find(|(_, text)| text.trim().is_empty())
    {
        return Err(Error::Empty { empty });
    }
    if !review.ai_sections.is_empty() && ack != Some(review.ai_sections.as_slice()) {
        return Err(Error::Unreviewed {
            unreviewed: review.ai_sections.clone(),
        });
    }
    Ok(())
}

fn publish_deliveries(
    row: &Model,
    recipients: &[String],
    channels: &HashMap<String, String>,
) -> Result<Vec<Delivery>, Error> {
    let mut deliveries: Vec<Delivery> =
        decode_optional(row.deliveries.as_deref())?.unwrap_or_default();
    for delivery in &mut deliveries {
        delivery.supersede_before(row.version);
    }
    deliveries.extend(recipients.iter().map(|destination_id| Delivery {
        key: format!("{}:{}:{destination_id}", row.id, row.version),
        approved_version: row.version,
        channel: if destination_id.contains('@') {
            "email".into()
        } else {
            channels
                .get(destination_id)
                .cloned()
                .unwrap_or_else(|| "destination".into())
        },
        destination_id: destination_id.clone(),
        state: DeliveryState::Pending,
        attempts: 0,
        claimed_at: None,
        sent_at: None,
        last_error: None,
        retry_at: None,
        possible_duplicate: false,
    }));
    Ok(deliveries)
}

async fn append_state_change(
    txn: &DatabaseTransaction,
    before: &Model,
    after: &Model,
    actor: &str,
) -> Result<(), Error> {
    let invalid_state = || anyhow::anyhow!("Invalid review state");
    let from = ReviewState::from_wire(&before.state).ok_or_else(invalid_state)?;
    let to = ReviewState::from_wire(&after.state).ok_or_else(invalid_state)?;
    incident_events::append_in(
        txn,
        &after.org_id,
        &after.incident_id,
        IncidentEvent {
            timestamp: now_micros(),
            seq: 0,
            event_type: IncidentEventType::ReviewStateChanged {
                review_id: after.id.clone(),
                from,
                to,
                version: after.version,
                actor: actor.to_owned(),
            },
        },
    )
    .await?;
    Ok(())
}

async fn observed_state(org: &str, incident: &str, version: i32) -> Result<String, Error> {
    let row = incident_reviews::get(org, incident)
        .await?
        .ok_or(Error::NotFound)?;
    if row.version != version {
        return Err(Error::Stale {
            current_version: row.version,
        });
    }
    // Approve changes state at the same version, so competing requests must see the same state.
    infra::race_point!("incident_review_before_lock");
    Ok(row.state)
}

async fn require_approver(org: &str, principal: &str, approvers: &[String]) -> Result<(), Error> {
    if approvers
        .iter()
        .any(|email| email.eq_ignore_ascii_case(principal))
        || crate::users::is_org_admin(org, principal).await
    {
        Ok(())
    } else {
        Err(Error::Forbidden)
    }
}

fn apply_edits(row: &mut Model, edit: &PutReview) -> Result<bool, Error> {
    let before = row.clone();
    let mut reviewed = Vec::new();
    if let Some(title) = &edit.title {
        if title.chars().count() > 256 {
            return Err(Error::Unprocessable("Title exceeds 256 characters".into()));
        }
        row.title.clone_from(title);
    }
    if let Some(text) = &edit.leadership_summary {
        if text.chars().count() > 1500 {
            return Err(Error::Unprocessable(
                "Leadership summary exceeds 1500 characters".into(),
            ));
        }
        if row.leadership_summary != *text {
            reviewed.push("leadership_summary");
            row.leadership_summary.clone_from(text);
        }
    }
    if let Some(text) = &edit.body {
        row.body.clone_from(text);
    }
    if let Some(after) = &edit.sections {
        let before = serde_json::from_str(&row.sections)?;
        reviewed.extend(changed_sections(&before, after));
        row.sections = serde_json::to_string(after)?;
    }
    if let Some(timeline) = &edit.timeline {
        row.timeline = serde_json::to_string(timeline)?;
    }
    if let Some(statement) = &edit.customer_statement {
        let value = (!statement.trim().is_empty()).then(|| statement.clone());
        if row.customer_statement != value {
            row.customer_statement = value;
            reviewed.push("customer_statement");
        }
    }
    if !reviewed.is_empty() {
        let mut ai: Vec<String> = serde_json::from_str(&row.ai_sections)?;
        ai.retain(|section| !reviewed.contains(&section.as_str()));
        row.ai_sections = serde_json::to_string(&ai)?;
    }
    Ok(*row != before)
}

fn changed_sections(
    before: &config::meta::alerts::reviews::ReviewSections,
    after: &config::meta::alerts::reviews::ReviewSections,
) -> impl Iterator<Item = &'static str> {
    [
        ("trigger", before.trigger != after.trigger),
        ("contributing", before.contributing != after.contributing),
        ("ruled_out", before.ruled_out != after.ruled_out),
        ("went_well", before.went_well != after.went_well),
        ("hard", before.hard != after.hard),
        (
            "open_questions",
            before.open_questions != after.open_questions,
        ),
    ]
    .into_iter()
    .filter_map(|(name, changed)| changed.then_some(name))
}

fn cause(incident: &Incident, trigger: &str) -> PublishedCause {
    let reviewed_with_stamp = facts::reviewed_trigger(incident);
    let reviewed = reviewed_with_stamp.is_some()
        && (reviewed_with_stamp.as_deref() == Some(trigger)
            || incident.cause_line.as_deref() == Some(trigger));
    PublishedCause {
        sentence: facts::cause_sentence(trigger).into(),
        trust: if reviewed {
            CauseTrust::Reviewed
        } else {
            CauseTrust::Unconfirmed
        },
    }
}

fn reason(request: &ReviewReason) -> Result<&str, Error> {
    let reason = request.reason.trim();
    if reason.is_empty() {
        Err(Error::Unprocessable("Reason is required".into()))
    } else {
        Ok(reason)
    }
}
