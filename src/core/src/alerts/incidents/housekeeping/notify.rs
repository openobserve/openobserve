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

use std::{future::Future, time::Duration};

use config::{
    meta::{
        alerts::{
            housekeeping::HousekeepingKind,
            incidents::{IncidentEvent, IncidentEventType, RecoveryFailureReason},
        },
        destinations::Email,
        triggers::Trigger,
    },
    utils::time::now_micros,
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents::{self, ArchivedIncident},
        entity::alert_incidents::Model,
        incident_events::{self, ReopenEffect},
    },
};
use sea_orm::{ConnectionTrait, DatabaseConnection, DatabaseTransaction, TransactionTrait};
use serde::Serialize;

use super::{REMIND, arm, rearm_reminder};
use crate::alerts::{
    alert::send_email_notification,
    incidents::{
        relapse_repage::{RelapseRepage, RepageOutcome},
        status_update, v2_fields,
    },
    notifications::render::markdown::escape_html,
};

#[derive(Clone)]
enum Notice {
    Assignment { from: Option<String>, actor: String },
    Lead(&'static str),
    AutoResolve(&'static str),
    Reminder,
}

#[derive(Serialize)]
#[serde(tag = "state", content = "reason", rename_all = "snake_case")]
enum Outcome {
    Sent,
    PossibleDuplicate(&'static str),
    Skipped(&'static str),
}

struct Work {
    row: Model,
    notice: Notice,
    repage: bool,
    transition: String,
}

pub(in crate::alerts::incidents) struct Dispatch {
    row: Model,
    notice: Notice,
    recipient: Option<String>,
}

enum Decision {
    Send(Box<Work>),
    Wait(i64),
    Skip(&'static str),
}

pub(in crate::alerts::incidents) fn transition_key(event: &IncidentEvent) -> Option<String> {
    match &event.event_type {
        IncidentEventType::RecoveryRelapsed { transition_id, .. }
        | IncidentEventType::RecoveryVerified { transition_id, .. }
        | IncidentEventType::RecoveryFailed {
            transition_id,
            reason: RecoveryFailureReason::Unverified,
            ..
        } => Some(transition_id.clone()),
        IncidentEventType::AutoResolveLateResult { step_id, .. } => {
            Some(format!("late-result-{step_id}"))
        }
        IncidentEventType::AssignmentChanged {
            to: Some(_),
            user_id: Some(_),
            role: None,
            via: Some(via),
            ..
        } if via == "assign" && event.seq > 0 => Some(format!("assignment-{}", event.seq)),
        _ => None,
    }
}

#[cfg(feature = "enterprise")]
pub(crate) async fn queue_transition_in(
    txn: &DatabaseTransaction,
    org: &str,
    id: &str,
    transition: &str,
    now: i64,
) -> Result<(), sea_orm::DbErr> {
    infra::scheduler::push_if_missing_with(
        txn,
        &Trigger {
            org: org.to_owned(),
            module: config::meta::triggers::TriggerModule::IncidentHousekeeping,
            module_key: HousekeepingKind::Notify(id.to_owned(), transition.to_owned()).key(),
            next_run_at: now,
            ..Default::default()
        },
    )
    .await
}

pub(super) async fn has_transition_intent(
    db: &impl ConnectionTrait,
    org: &str,
    id: &str,
    event: &IncidentEvent,
) -> anyhow::Result<bool> {
    if matches!(
        event.event_type,
        IncidentEventType::AssignmentChanged { .. }
    ) {
        return Ok(incident_events::has_assignment_notice_with(db, org, id, event.seq).await?);
    }
    Ok(true)
}

pub(in crate::alerts::incidents) async fn arm_transitions(org: &str, id: &str, keys: &[String]) {
    for transition in keys {
        if let Err(error) = arm_transition(org, id, transition, now_micros()).await {
            log::warn!("[INCIDENT HOUSEKEEPING] Notify intent {org}/{id}/{transition}: {error:#}");
        }
    }
}

pub(super) async fn arm_transition(
    org: &str,
    id: &str,
    transition: &str,
    at: i64,
) -> anyhow::Result<()> {
    arm(
        org,
        HousekeepingKind::Notify(id.to_owned(), transition.to_owned()),
        at,
    )
    .await
}

pub(super) async fn reconcile_reminder(
    row: &Model,
    _events: &[IncidentEvent],
    interval: u32,
) -> anyhow::Result<()> {
    if row.security_case || row.status == "resolved" {
        return Ok(());
    }
    let org = &row.org_id;
    let id = row.id.trim_end();
    let db = get_orm_client_rw().await;
    let timing = status_update::timing_with_interval(db, org, id, row.created_at, interval).await?;
    if let Some(due) = timing.next_due_at {
        let period = format!("{REMIND}-{due}");
        if !incident_events::completed_reopen_effects(org, id, &period)
            .await?
            .contains(&ReopenEffect::Notify)
        {
            rearm_reminder(org, id, due).await?;
        }
    }
    Ok(())
}

pub(super) async fn run(
    trigger: &mut Trigger,
    id: &str,
    transition: &str,
    now: i64,
) -> anyhow::Result<Option<i64>> {
    run_with_dispatch(trigger, id, transition, now, dispatch_notice).await
}

pub(in crate::alerts::incidents) async fn run_with_dispatch<F: Future<Output = Option<String>>>(
    trigger: &mut Trigger,
    id: &str,
    transition: &str,
    now: i64,
    dispatch: impl FnOnce(Dispatch) -> F,
) -> anyhow::Result<Option<i64>> {
    let interval = if transition == REMIND {
        Some(status_update::update_interval_min(&trigger.org).await)
    } else {
        None
    };
    let db = get_orm_client_rw().await;
    let txn = db.begin().await?;
    let decision = decide(&txn, trigger, id, now, interval).await?;
    txn.commit().await?;
    match decision {
        Decision::Wait(at) => return Ok(Some(at)),
        Decision::Skip(reason) => trigger.data = serde_json::to_string(&Outcome::Skipped(reason))?,
        Decision::Send(work) => {
            let notice = send(&work, dispatch).await;
            if let Ok(ref outcome) = notice {
                trigger.data = serde_json::to_string(outcome)?;
            }
            if matches!(
                run_repage(db, &work).await?,
                RepageOutcome::PossibleDuplicate
            ) {
                trigger.data =
                    serde_json::to_string(&Outcome::PossibleDuplicate("repage_after_commit"))?;
            }
            notice?;
        }
    }
    if transition == REMIND {
        return next_reminder(&trigger.org, id, now).await;
    }
    Ok(None)
}

async fn run_repage(db: &DatabaseConnection, work: &Work) -> anyhow::Result<RepageOutcome> {
    if work.repage {
        let org = &work.row.org_id;
        let id = &work.row.id;
        if let Some(repage) =
            incident_events::relapse_repage_with::<RelapseRepage>(db, org, id, &work.transition)
                .await?
        {
            return repage.execute(db, org, id).await;
        }
    }
    Ok(RepageOutcome::Settled)
}

async fn decide(
    txn: &DatabaseTransaction,
    trigger: &Trigger,
    id: &str,
    now: i64,
    interval: Option<u32>,
) -> anyhow::Result<Decision> {
    let org = &trigger.org;
    let Some(row) = alert_incidents::get_locked(txn, org, id).await? else {
        return Ok(Decision::Skip("missing_incident"));
    };
    if ArchivedIncident::check(&row).is_err() || row.merged_into_id.is_some() || row.security_case {
        return Ok(Decision::Skip("inactive_incident"));
    }
    if let Some(interval) = interval {
        return prepare_reminder(txn, row, now, interval).await;
    }
    let events = incident_events::get_with(txn, org, id).await?;
    let transition = trigger
        .module_key
        .rsplit_once(':')
        .map_or("", |(_, key)| key);
    let Some(event) = events
        .iter()
        .find(|event| transition_key(event).as_deref() == Some(transition))
        .or_else(|| events.iter().find(|event| {
            matches!(&event.event_type, IncidentEventType::RecoveryWorse { transition_id, .. } if transition_id == transition)
        }))
    else {
        return Ok(Decision::Skip("missing_transition"));
    };
    if !has_transition_intent(txn, org, id, event).await? {
        return Ok(Decision::Skip("missing_transition_intent"));
    }
    let Some(notice) = transition_notice(&row, &event.event_type) else {
        return Ok(Decision::Skip("superseded_or_muted"));
    };
    let repage = matches!(event.event_type, IncidentEventType::RecoveryRelapsed { .. });
    Ok(Decision::Send(Box::new(Work {
        row,
        notice,
        repage,
        transition: transition.to_owned(),
    })))
}

async fn prepare_reminder(
    txn: &DatabaseTransaction,
    row: Model,
    now: i64,
    interval: u32,
) -> anyhow::Result<Decision> {
    if row.status == "resolved" || row.security_case {
        return Ok(Decision::Skip("inactive_incident"));
    }
    let timing =
        status_update::timing_with_interval(txn, &row.org_id, &row.id, row.created_at, interval)
            .await?;
    let Some(due) = timing.next_due_at else {
        return Ok(Decision::Skip("no_update_due"));
    };
    if now < due {
        return Ok(Decision::Wait(due));
    }
    Ok(Decision::Send(Box::new(Work {
        row,
        notice: Notice::Reminder,
        repage: false,
        transition: format!("{REMIND}-{due}"),
    })))
}

async fn next_reminder(org: &str, id: &str, now: i64) -> anyhow::Result<Option<i64>> {
    let db = get_orm_client_rw().await;
    let Some(row) = alert_incidents::get_with(db, org, id).await? else {
        return Ok(None);
    };
    if row.status == "resolved" || row.security_case || row.archived_at.is_some() {
        return Ok(None);
    }
    let timing = status_update::timing(db, org, id, row.created_at).await?;
    Ok(timing.next_due_at.filter(|due| *due > now))
}

fn transition_notice(row: &Model, event: &IncidentEventType) -> Option<Notice> {
    match event {
        IncidentEventType::RecoveryRelapsed { .. } => Some(Notice::Lead("Recovery relapsed")),
        IncidentEventType::RecoveryVerified { .. } => Some(Notice::Lead("Recovery verified")),
        IncidentEventType::AutoResolveLateResult { .. } => Some(Notice::AutoResolve(
            "AutoResolve change finished after Resolve",
        )),
        IncidentEventType::RecoveryWorse { .. } => Some(Notice::AutoResolve(
            "Metrics are worse than before the change",
        )),
        IncidentEventType::RecoveryFailed { .. } => {
            Some(Notice::Lead("Recovery monitoring incomplete"))
        }
        IncidentEventType::AssignmentChanged {
            from,
            to,
            user_id: Some(actor),
            ..
        } if &row.assigned_to == to && row.muted_by_downtime_id.is_none() => {
            Some(Notice::Assignment {
                from: from.clone(),
                actor: actor.clone(),
            })
        }
        _ => None,
    }
}

async fn send<F: Future<Output = Option<String>>>(
    work: &Work,
    dispatch: impl FnOnce(Dispatch) -> F,
) -> anyhow::Result<Outcome> {
    let org = &work.row.org_id;
    let id = &work.row.id;
    let recipient = notice_recipient(&work.row, &work.notice);
    let skip = match (&work.notice, recipient) {
        (Notice::Assignment { .. }, _) => None,
        (_, None) => Some("no_recipient"),
        (_, Some(recipient)) if crate::users::get_user(Some(org), recipient).await.is_none() => {
            Some("recipient_no_longer_in_org")
        }
        _ => None,
    };
    let db = get_orm_client_rw().await;
    let txn = db.begin().await?;
    let Some(current) = alert_incidents::get_locked(&txn, org, id).await? else {
        return Ok(Outcome::Skipped("missing_incident"));
    };
    if let Some(reason) = skip_handoff(work, &current) {
        return Ok(Outcome::Skipped(reason));
    }
    let previous = claim_notice(&txn, work).await?;
    txn.commit().await?;
    if let Some(previous) = previous {
        return Ok(previous);
    }
    if let Some(reason) = skip {
        return Ok(Outcome::Skipped(reason));
    }
    infra::race_point!("s38.notice_before_handoff");
    deliver(work, dispatch).await
}

async fn claim_notice(txn: &DatabaseTransaction, work: &Work) -> anyhow::Result<Option<Outcome>> {
    let org = &work.row.org_id;
    let id = &work.row.id;
    let transition = &work.transition;
    let effects = incident_events::completed_reopen_effects_with(txn, org, id, transition).await?;
    if effects.contains(&ReopenEffect::NotifySent) {
        return Ok(Some(Outcome::Sent));
    }
    let first =
        incident_events::claim_reopen_effect_in(txn, org, id, transition, ReopenEffect::Notify)
            .await?;
    Ok((!first).then_some(Outcome::PossibleDuplicate("already_claimed")))
}

async fn deliver<F: Future<Output = Option<String>>>(
    work: &Work,
    dispatch: impl FnOnce(Dispatch) -> F,
) -> anyhow::Result<Outcome> {
    let org = &work.row.org_id;
    let id = &work.row.id;
    let (txn, current) = match lock_for_dispatch(work).await {
        Ok(Some(locked)) => locked,
        Ok(None) => return Ok(Outcome::Skipped("missing_incident")),
        Err(error) => {
            release_before_send(work).await?;
            return Err(error);
        }
    };
    if let Some(reason) = skip_handoff(work, &current) {
        return Ok(Outcome::Skipped(reason));
    }
    let txn = if matches!(work.notice, Notice::AutoResolve(_)) {
        txn.commit().await?;
        None
    } else {
        Some(txn)
    };
    let timeout = Duration::from_secs(config::get_config().limit.alert_notification_timeout);
    let dispatch = dispatch(Dispatch {
        recipient: notice_recipient(&current, &work.notice).map(str::to_owned),
        row: current,
        notice: work.notice.clone(),
    });
    match tokio::time::timeout(timeout, dispatch).await {
        Ok(None) => {}
        Ok(Some(error)) => {
            log::warn!("[INCIDENT HOUSEKEEPING] Notice failed for {org}/{id}: {error}");
            return Ok(Outcome::PossibleDuplicate("send_failed"));
        }
        Err(_) => return Ok(Outcome::PossibleDuplicate("send_timed_out")),
    }
    let txn = match txn {
        Some(txn) => txn,
        None => {
            let Some((txn, _)) = lock_for_dispatch(work).await? else {
                return Ok(Outcome::Sent);
            };
            txn
        }
    };
    incident_events::claim_reopen_effect_in(
        &txn,
        org,
        id,
        &work.transition,
        ReopenEffect::NotifySent,
    )
    .await?;
    txn.commit().await?;
    Ok(Outcome::Sent)
}

async fn lock_for_dispatch(work: &Work) -> anyhow::Result<Option<(DatabaseTransaction, Model)>> {
    let txn = get_orm_client_rw().await.begin().await?;
    let row = alert_incidents::get_locked(&txn, &work.row.org_id, &work.row.id).await?;
    Ok(row.map(|row| (txn, row)))
}

async fn release_before_send(work: &Work) -> anyhow::Result<()> {
    let org = &work.row.org_id;
    let id = &work.row.id;
    let txn = get_orm_client_rw().await.begin().await?;
    if let Some(row) = alert_incidents::get_locked(&txn, org, id).await?
        && ArchivedIncident::check(&row).is_ok()
    {
        incident_events::release_notice_before_send_in(&txn, org, id, &work.transition).await?;
    }
    txn.commit().await?;
    Ok(())
}

fn skip_handoff(work: &Work, current: &Model) -> Option<&'static str> {
    if current.security_case {
        return Some("security_case");
    }
    if ArchivedIncident::check(current).is_err() || current.merged_into_id.is_some() {
        return Some("inactive_incident");
    }
    if let Notice::Assignment { .. } = work.notice {
        if current.assigned_to != work.row.assigned_to || current.muted_by_downtime_id.is_some() {
            return Some("superseded_or_muted");
        }
    } else if notice_recipient(current, &work.notice) != notice_recipient(&work.row, &work.notice) {
        return Some("recipient_changed");
    }
    if matches!(work.notice, Notice::Reminder) && current.status == "resolved" {
        return Some("inactive_incident");
    }
    None
}

fn notice_recipient<'a>(row: &'a Model, notice: &Notice) -> Option<&'a str> {
    match notice {
        Notice::Assignment { .. } => None,
        Notice::Lead(_) | Notice::AutoResolve(_) => row.assigned_to.as_deref(),
        Notice::Reminder => row.comms_owner.as_deref().or(row.assigned_to.as_deref()),
    }
}

async fn dispatch_notice(dispatch: Dispatch) -> Option<String> {
    let Dispatch {
        row,
        notice,
        recipient,
    } = dispatch;
    match notice {
        Notice::Assignment { from, actor } => {
            v2_fields::notify_assignment(from.as_deref(), &row, &actor).await
        }
        Notice::Lead(subject) | Notice::AutoResolve(subject) => {
            send_personal(&row, recipient.as_deref()?, subject).await
        }
        Notice::Reminder => {
            send_personal(&row, recipient.as_deref()?, "Stakeholder update due").await
        }
    }
}

async fn send_personal(row: &Model, user: &str, label: &str) -> Option<String> {
    let cfg = config::get_config();
    let title = row.title.as_deref().unwrap_or(&row.id);
    let link = crate::alerts::incidents::incident_page_url(
        &cfg.common.web_url,
        &cfg.common.base_uri,
        &row.org_id,
        &row.id,
    );
    let subject = format!("{label}: {title}");
    let text = format!("{label} for {title}\n{link}");
    let body = format!("<p>{}</p>", escape_html(&text));
    let recipient = Email {
        recipients: vec![user.to_owned()],
    };
    send_email_notification(&subject, &recipient, Some(text), body)
        .await
        .err()
        .map(|error| error.to_string())
}
