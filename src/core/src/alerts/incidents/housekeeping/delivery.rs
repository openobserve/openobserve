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

use std::time::Duration;

use config::{
    SMTP_CLIENT, get_config,
    meta::{
        alerts::{
            housekeeping::HousekeepingKind,
            notification_kind::{NotificationEvent, NotificationKind},
            reviews::{Delivery, DeliveryState, PublishedBody},
        },
        triggers::Trigger,
    },
    utils::time::now_micros,
};
use infra::{
    db::{clock_micros, get_orm_client_rw},
    scheduler,
    table::{
        alert_incidents::{self, ArchivedIncident},
        entity::{destinations, incident_reviews::Model},
        incident_reviews,
    },
};
use lettre::{
    AsyncTransport, Message as EmailMessage,
    message::{Attachment, MultiPart, header::ContentType},
};
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseBackend, DatabaseTransaction, EntityTrait, QueryFilter,
    QuerySelect, TransactionTrait,
};

use super::{arm, enabled};
use crate::alerts::{
    incidents::{
        incident_page_url, incident_turn,
        reviews::{export, recipients},
        subject_notification_context,
        v2_fields::carry_notice,
    },
    notifications::{
        NotificationContext,
        notify::{self, NotifyError, Resolved},
    },
};

const MINUTE: i64 = 60 * 1_000_000;
const CLAIM_TIMEOUT: i64 = 5 * MINUTE;
// Even a deployment with a longer destination timeout must release before reclaim.
const SEND_TIMEOUT: Duration = Duration::from_secs(240);
const RETRY_DELAYS: [i64; 3] = [MINUTE, 5 * MINUTE, 15 * MINUTE];
const RECONCILE_PAGE: u64 = 100;
const SUBJECT: &str = "Incident review";

struct Publication<'a> {
    org: &'a str,
    id: &'a str,
    incident: &'a str,
    version: i32,
}

impl Publication<'_> {
    async fn lock(&self) -> anyhow::Result<Option<LockedReview>> {
        let txn = get_orm_client_rw().await.begin().await?;
        let Some(incident) = alert_incidents::get_locked(&txn, self.org, self.incident).await?
        else {
            return Ok(None);
        };
        if ArchivedIncident::check(&incident).is_err() {
            return Ok(None);
        }
        let Some(row) = incident_reviews::get_by_id_locked_in(&txn, self.org, self.id).await?
        else {
            return Ok(None);
        };
        let deliveries = row
            .deliveries
            .as_deref()
            .map(serde_json::from_str)
            .transpose()?
            .unwrap_or_default();
        Ok(Some(LockedReview {
            txn,
            row,
            deliveries,
        }))
    }
}

struct LockedReview {
    txn: DatabaseTransaction,
    row: Model,
    deliveries: Vec<Delivery>,
}

impl LockedReview {
    fn matching_claim(&mut self, lease: &Lease) -> Option<&mut Delivery> {
        if self.row.approved_version != Some(lease.version) {
            return None;
        }
        self.deliveries.iter_mut().find(|entry| {
            entry.key == lease.key
                && entry.approved_version == lease.version
                && entry.claimed_at == Some(lease.claimed_at)
                && entry.state == DeliveryState::Sending
        })
    }

    async fn save(self) -> anyhow::Result<()> {
        let deliveries = serde_json::to_string(&self.deliveries)?;
        incident_reviews::save_deliveries_in(&self.txn, &self.row, deliveries).await?;
        self.txn.commit().await?;
        Ok(())
    }
}

struct Lease {
    key: String,
    version: i32,
    claimed_at: i64,
}

enum Work {
    Send(Lease, String, Box<PublishedBody>),
    Wait(Option<i64>),
}

enum Dispatch {
    LostClaim,
    Finished(Result<(), NotifyError>),
}

enum Target {
    Destination(Box<DestinationMessage>),
    Email {
        address: String,
        message: Box<EmailMessage>,
    },
}

struct DestinationMessage {
    destination: Resolved,
    context: NotificationContext,
}

pub(in crate::alerts::incidents) struct DeliveryMessage {
    org: String,
    target: Target,
}

pub(in crate::alerts::incidents) async fn arm_review(org: &str, id: &str, version: i32, at: i64) {
    if let Err(error) = rearm(org, id, version, at).await {
        log::warn!("[incidents] Arm review delivery {org}/{id}/{version}: {error:#}");
    }
}

pub(super) async fn run(
    trigger: &Trigger,
    review_id: &str,
    version: i32,
) -> anyhow::Result<Option<i64>> {
    run_with(trigger, review_id, version, || None, send_bounded).await
}

pub(in crate::alerts::incidents) async fn run_with<F>(
    trigger: &Trigger,
    review_id: &str,
    version: i32,
    mut claim_time: impl FnMut() -> Option<i64> + Send,
    mut dispatch: impl FnMut(DeliveryMessage) -> F + Send,
) -> anyhow::Result<Option<i64>>
where
    F: Future<Output = Result<(), NotifyError>> + Send,
{
    let org = &trigger.org;
    let Some(incident) = incident_reviews::incident_for_review(org, review_id).await? else {
        return Ok(None);
    };
    let publication = Publication {
        org,
        id: review_id,
        incident: &incident,
        version,
    };
    loop {
        match claim_next(&publication, &mut claim_time).await? {
            Work::Send(lease, recipient, body) => {
                process_delivery(&publication, &lease, recipient, *body, &mut dispatch).await?;
            }
            Work::Wait(next) => return Ok(next),
        }
    }
}

pub(super) async fn reconcile(org: &str, now: i64) -> anyhow::Result<()> {
    let mut after = String::new();
    loop {
        let page = incident_reviews::delivery_reconcile_page(org, &after, RECONCILE_PAGE).await?;
        if page.is_empty() {
            return Ok(());
        }
        for (id, version, raw) in page {
            if let Err(error) = reconcile_one(org, &id, version, &raw, now).await {
                log::warn!("[incidents] Reconcile review delivery {org}/{id}/{version}: {error:#}");
            }
            after = id;
        }
    }
}

pub(in crate::alerts::incidents) async fn sqlite_review_turn(
    incident: &str,
) -> Option<tokio::sync::MutexGuard<'static, ()>> {
    if get_orm_client_rw().await.get_database_backend() == DatabaseBackend::Sqlite {
        return Some(incident_turn(incident).lock().await);
    }
    None
}

async fn rearm(org: &str, id: &str, version: i32, at: i64) -> anyhow::Result<()> {
    if enabled() {
        let kind = HousekeepingKind::Delivery(id.to_owned(), version);
        let key = kind.key();
        arm(org, kind, at).await?;
        scheduler::rearm_completed_housekeeping(org, &key, at).await?;
    }
    Ok(())
}

async fn reconcile_one(
    org: &str,
    id: &str,
    version: i32,
    raw: &str,
    now: i64,
) -> anyhow::Result<()> {
    let deliveries: Vec<Delivery> = serde_json::from_str(raw)?;
    if let Some(at) = deliveries
        .iter()
        .filter(|entry| entry.approved_version == version)
        .filter_map(|entry| due_at(entry, now))
        .min()
    {
        rearm(org, id, version, at).await?;
    }
    Ok(())
}

async fn claim_next(
    publication: &Publication<'_>,
    claim_time: &mut (impl FnMut() -> Option<i64> + Send),
) -> anyhow::Result<Work> {
    let _sqlite_turn = sqlite_review_turn(publication.incident).await;
    let Some(mut review) = publication.lock().await? else {
        return Ok(Work::Wait(None));
    };
    let Some(approved) = review.row.approved_version else {
        return Ok(Work::Wait(None));
    };
    let now = match claim_time() {
        Some(now) => now,
        None => clock_micros(&review.txn).await?,
    };
    let mut changed = false;
    for delivery in &mut review.deliveries {
        changed |= delivery.supersede_before(approved);
    }
    let next_entry = if publication.version == approved {
        next_delivery(&mut review.deliveries, approved, now)
    } else {
        None
    };
    let work = match next_entry {
        Some((entry, at)) if at <= now => claim(entry, now, review.row.published_body.as_deref())?,
        Some((_, at)) => Work::Wait(Some(at)),
        None => Work::Wait(None),
    };
    if changed || matches!(work, Work::Send(..)) {
        review.save().await?;
    }
    Ok(work)
}

fn next_delivery(
    deliveries: &mut [Delivery],
    version: i32,
    now: i64,
) -> Option<(&mut Delivery, i64)> {
    deliveries
        .iter_mut()
        .filter(|entry| entry.approved_version == version)
        .filter_map(|entry| due_at(entry, now).map(move |at| (entry, at)))
        .min_by_key(|(_, at)| *at)
}

fn due_at(entry: &Delivery, now: i64) -> Option<i64> {
    match entry.state {
        DeliveryState::Pending => Some(entry.retry_at.unwrap_or(now)),
        DeliveryState::Sending => Some(
            entry
                .claimed_at
                .map_or(now, |at| at.saturating_add(CLAIM_TIMEOUT)),
        ),
        DeliveryState::Sent
        | DeliveryState::Failed
        | DeliveryState::PossibleDuplicate
        | DeliveryState::Superseded => None,
    }
}

fn claim(entry: &mut Delivery, now: i64, raw: Option<&str>) -> anyhow::Result<Work> {
    let body: PublishedBody =
        serde_json::from_str(raw.ok_or_else(|| anyhow::anyhow!("Missing published review body"))?)?;
    anyhow::ensure!(
        body.version == entry.approved_version,
        "Review delivery version mismatch"
    );
    entry.possible_duplicate |= entry.state == DeliveryState::Sending;
    entry.state = DeliveryState::Sending;
    entry.claimed_at = Some(now);
    entry.retry_at = None;
    entry.attempts = entry.attempts.saturating_add(1);
    Ok(Work::Send(
        Lease {
            key: entry.key.clone(),
            version: entry.approved_version,
            claimed_at: now,
        },
        entry.destination_id.clone(),
        Box::new(body),
    ))
}

async fn process_delivery<F>(
    publication: &Publication<'_>,
    lease: &Lease,
    recipient: String,
    body: PublishedBody,
    dispatch: &mut (impl FnMut(DeliveryMessage) -> F + Send),
) -> anyhow::Result<()>
where
    F: Future<Output = Result<(), NotifyError>> + Send,
{
    infra::race_point!("s38.delivery_claimed");
    let target = prepare_target(publication, &recipient, &body).await;
    infra::race_point!("s38.delivery_before_dispatch");
    let (result, ambiguous) = match target {
        Err(error) => (Err(error), false),
        Ok(target) => {
            let Dispatch::Finished(result) =
                dispatch_claimed(publication, lease, target, dispatch).await?
            else {
                return Ok(());
            };
            let ambiguous = matches!(result, Err(NotifyError::Transport(_)));
            (result, ambiguous)
        }
    };
    infra::race_point!("s38.delivery_before_completion");
    complete(publication, lease, result, ambiguous).await
}

async fn dispatch_claimed<F>(
    publication: &Publication<'_>,
    lease: &Lease,
    target: Target,
    dispatch: &mut (impl FnMut(DeliveryMessage) -> F + Send),
) -> anyhow::Result<Dispatch>
where
    F: Future<Output = Result<(), NotifyError>> + Send,
{
    let sqlite_turn = sqlite_review_turn(publication.incident).await;
    let Some(mut review) = publication.lock().await? else {
        return Ok(Dispatch::LostClaim);
    };
    if review.matching_claim(lease).is_none() {
        return Ok(Dispatch::LostClaim);
    }
    if let Target::Email { address, .. } = &target
        && !recipients::external_allowed(&review.txn, publication.org, address).await?
    {
        return Ok(Dispatch::Finished(Err(NotifyError::Blocked(
            "Recipient is no longer allowed".into(),
        ))));
    }

    // On SQLite the transport may need the single writer, so review writers share the local turn.
    let lock = if sqlite_turn.is_some() {
        review.txn.commit().await?;
        None
    } else {
        Some(review.txn)
    };
    infra::race_point!("s38.delivery_after_handoff_check");
    let result = dispatch(DeliveryMessage {
        org: publication.org.to_owned(),
        target,
    })
    .await;
    if let Some(txn) = lock {
        txn.commit().await?;
    }
    Ok(Dispatch::Finished(result))
}

async fn complete(
    publication: &Publication<'_>,
    lease: &Lease,
    result: Result<(), NotifyError>,
    ambiguous: bool,
) -> anyhow::Result<()> {
    let Some(mut review) = publication.lock().await? else {
        return Ok(());
    };
    let Some(entry) = review.matching_claim(lease) else {
        return Ok(());
    };
    let at = now_micros().max(lease.claimed_at);
    match result {
        Ok(()) => {
            entry.sent_at = Some(at);
            entry.last_error = None;
            entry.state = if entry.possible_duplicate {
                log::warn!(
                    "[incidents] Review delivery {} may be duplicated",
                    lease.key
                );
                DeliveryState::PossibleDuplicate
            } else {
                DeliveryState::Sent
            };
        }
        Err(error) => failed(entry, at, error, ambiguous),
    }
    review.save().await
}

fn failed(entry: &mut Delivery, at: i64, error: NotifyError, ambiguous: bool) {
    let delay = usize::try_from(entry.attempts.saturating_sub(1))
        .ok()
        .and_then(|index| RETRY_DELAYS.get(index));
    entry.retry_at = delay.map(|delay| at.saturating_add(*delay));
    entry.last_error = Some(failure_message(&error));
    entry.possible_duplicate |= ambiguous;
    entry.state = if entry.retry_at.is_some() {
        DeliveryState::Pending
    } else {
        DeliveryState::Failed
    };
}

fn failure_message(error: &NotifyError) -> String {
    match error {
        NotifyError::Rejected { status, .. } => format!("Destination returned HTTP {status}"),
        NotifyError::Transport(_) => "Review delivery transport failed".into(),
        NotifyError::Render(_) => "Review delivery could not render".into(),
        NotifyError::Blocked(_) => "Review delivery was blocked".into(),
        other => other.to_string().chars().take(256).collect(),
    }
}

async fn resolve_destination(org: &str, id: &str) -> Result<Resolved, NotifyError> {
    let name: String = destinations::Entity::find_by_id(id)
        .select_only()
        .column(destinations::Column::Name)
        .filter(destinations::Column::Org.eq(org))
        .filter(destinations::Column::Module.eq("alert"))
        .into_tuple()
        .one(get_orm_client_rw().await)
        .await
        .map_err(|error| NotifyError::Transport(error.to_string()))?
        .ok_or_else(|| NotifyError::DestinationNotFound(id.to_owned()))?;
    let target = notify::resolve(org, &name, &[], NotificationKind::Incident).await?;
    if target
        .destination
        .id
        .as_ref()
        .is_none_or(|stored| stored.to_string() != id)
    {
        return Err(NotifyError::DestinationNotFound(id.to_owned()));
    }
    Ok(target)
}

async fn prepare_target(
    publication: &Publication<'_>,
    recipient: &str,
    body: &PublishedBody,
) -> Result<Target, NotifyError> {
    let markdown = export::leadership_markdown(body);
    let cfg = get_config();
    let url = incident_page_url(
        &cfg.common.web_url,
        &cfg.common.base_uri,
        publication.org,
        publication.incident,
    );
    let url = format!("{url}&view=review");
    if recipient.contains('@') {
        return Ok(Target::Email {
            address: recipient.to_owned(),
            message: Box::new(prepare_email(recipient, &markdown, &url).await?),
        });
    }
    let destination = resolve_destination(publication.org, recipient).await?;
    let mut context = subject_notification_context(publication.org, SUBJECT, now_micros()).await;
    context.kind = NotificationKind::Incident;
    context.event = NotificationEvent::Informational;
    context.alert_url = url;
    context.alert_url_label = "Open review".into();
    carry_notice(&mut context, &markdown);
    Ok(Target::Destination(Box::new(DestinationMessage {
        destination,
        context,
    })))
}

async fn send_bounded(message: DeliveryMessage) -> Result<(), NotifyError> {
    tokio::time::timeout(SEND_TIMEOUT, send(message))
        .await
        .map_err(|_| NotifyError::Transport("Review delivery timed out".to_owned()))?
}

async fn send(message: DeliveryMessage) -> Result<(), NotifyError> {
    match message.target {
        Target::Destination(mut target) => {
            notify::send(
                &message.org,
                &target.destination,
                Some(SUBJECT),
                &mut target.context,
            )
            .await?;
        }
        Target::Email { message, .. } => send_email(*message).await?,
    }
    Ok(())
}

async fn prepare_email(
    address: &str,
    markdown: &str,
    url: &str,
) -> Result<EmailMessage, NotifyError> {
    let cfg = get_config();
    if !cfg.smtp.smtp_enabled {
        return Err(NotifyError::Blocked("SMTP is not configured".into()));
    }
    let mut mail = EmailMessage::builder()
        .from(
            cfg.smtp
                .smtp_from_email
                .parse()
                .map_err(mail_config_error)?,
        )
        .to(address.parse().map_err(mail_config_error)?)
        .subject(SUBJECT);
    if !cfg.smtp.smtp_reply_to.is_empty() {
        mail = mail.reply_to(cfg.smtp.smtp_reply_to.parse().map_err(mail_config_error)?);
    }
    let markdown = format!("{markdown}\n\n[Open review]({url})\n");
    let (html, attachment) = export::leadership_attachment(&markdown).await;
    mail.multipart(
        MultiPart::mixed()
            .multipart(MultiPart::alternative_plain_html(markdown, html))
            .singlepart(
                Attachment::new(format!("incident-review.{}", attachment.extension)).body(
                    attachment.bytes,
                    ContentType::parse(attachment.content_type).map_err(mail_config_error)?,
                ),
            ),
    )
    .map_err(mail_config_error)
}

async fn send_email(mail: EmailMessage) -> Result<(), NotifyError> {
    let smtp = SMTP_CLIENT
        .as_ref()
        .ok_or_else(|| NotifyError::Blocked("SMTP is not configured".into()))?;
    let timeout = Duration::from_secs(get_config().limit.alert_notification_timeout);
    tokio::time::timeout(timeout, smtp.send(mail))
        .await
        .map_err(|_| NotifyError::Transport("Review email timed out".into()))?
        .map_err(|error| NotifyError::Transport(error.to_string()))?;
    Ok(())
}

fn mail_config_error(error: impl std::fmt::Display) -> NotifyError {
    NotifyError::Render(error.to_string())
}
