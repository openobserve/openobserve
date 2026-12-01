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

use common::meta::incidents_v2::incidents_v2_enabled;
use config::{
    meta::{
        alerts::{
            incidents::{
                IncidentEvent, IncidentEventType, StakeholderAudience, StakeholderDraft,
                StakeholderSendRequest, StakeholderSent, StakeholderUpdateTiming,
            },
            notification_kind::NotificationKind,
            reviews::utc_time,
        },
        destinations::DestinationType,
        oncall::MICROS_PER_MINUTE,
        system_settings::{SettingScope, keys},
    },
    utils::time::now_micros,
};
use infra::{
    db::{clock_micros, get_orm_client_rw},
    table::{
        alert_incidents::{self, ArchivedIncident},
        entity::alert_incidents::Model,
        incident_events, oncall_teams,
    },
};
use sea_orm::{ConnectionTrait, DbErr, TransactionTrait};

use super::{
    IncidentNotice, apply_incident_to_context, incident_page_url, mitigations::current_fix_summary,
    subject_notification_context,
};
use crate::alerts::notifications::notify::{self, NotifyError, Resolved};

pub const DEFAULT_INTERVAL_MIN: u32 = 30;
const MAX_TEXT_CHARS: usize = 4000;
const EVENT_NAME: &str = "stakeholder_update_sent";

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Incidents v2 is off on this deployment")]
    Disabled,
    #[error("Incident not found")]
    NotFound,
    #[error("The incident became a security case; reload it and try again")]
    CaseChanged,
    #[error(transparent)]
    Archived(#[from] ArchivedIncident),
    #[error("Provide update text between 1 and 4000 characters")]
    InvalidText,
    #[error("No channel destination is configured for this incident")]
    NoDestination,
    #[error("The update was recorded, but the destination could not receive it")]
    Delivery(#[source] NotifyError),
    #[error(transparent)]
    Internal(#[from] anyhow::Error),
}

impl From<sea_orm::DbErr> for Error {
    fn from(error: sea_orm::DbErr) -> Self {
        Self::Internal(error.into())
    }
}

struct SendIntent {
    incident: Model,
    recipient: Resolved,
    result: StakeholderSent,
    event: IncidentEvent,
    transition_id: String,
}

pub async fn draft(
    org: &str,
    id: &str,
    audience: StakeholderAudience,
    checked_case: bool,
) -> Result<StakeholderDraft, Error> {
    require_v2()?;
    current_incident(org, id, checked_case).await?;
    let events = incident_events::get_rw(org, id).await?;
    let interval_min = update_interval_min(org).await;
    let row = current_incident(org, id, checked_case).await?;
    Ok(StakeholderDraft {
        text: draft_text(&row, &events, audience, interval_min, now_micros()),
    })
}

pub async fn send(
    org: &str,
    id: &str,
    actor: &str,
    body: &StakeholderSendRequest,
    checked_case: bool,
) -> Result<StakeholderSent, Error> {
    send_with(org, id, actor, body, checked_case, async |intent, text| {
        dispatch_notice(
            &intent.incident,
            &intent.recipient,
            EVENT_NAME,
            "Stakeholder update",
            text,
        )
        .await
    })
    .await
}

pub async fn timing(
    db: &impl ConnectionTrait,
    org: &str,
    id: &str,
    opened_at: i64,
) -> Result<StakeholderUpdateTiming, DbErr> {
    timing_with_interval(db, org, id, opened_at, update_interval_min(org).await).await
}

pub(super) async fn timing_with_interval(
    db: &impl ConnectionTrait,
    org: &str,
    id: &str,
    opened_at: i64,
    interval_min: u32,
) -> Result<StakeholderUpdateTiming, DbErr> {
    let last = incident_events::last_delivered_stakeholder_with(db, org, id).await?;
    let last_sent_at = last.map(|(at, _)| at);
    Ok(StakeholderUpdateTiming {
        last_sent_at,
        last_audience: last.map(|(_, audience)| audience),
        interval_min,
        next_due_at: Some(deadline(last_sent_at.unwrap_or(opened_at), interval_min)),
    })
}

pub(super) async fn update_interval_min(org: &str) -> u32 {
    match crate::db::system_settings::get(
        &SettingScope::Org,
        Some(org),
        None,
        keys::UPDATE_INTERVAL_MIN,
    )
    .await
    {
        Ok(Some(setting)) => {
            match setting
                .setting_value
                .as_u64()
                .filter(|min| (5..=240).contains(min))
            {
                Some(min) => min as u32,
                None => {
                    log::warn!("[incidents] Invalid stakeholder update interval for {org}");
                    DEFAULT_INTERVAL_MIN
                }
            }
        }
        Ok(None) => DEFAULT_INTERVAL_MIN,
        Err(error) => {
            log::warn!("[incidents] Cannot load stakeholder update interval for {org}: {error}");
            DEFAULT_INTERVAL_MIN
        }
    }
}

fn require_v2() -> Result<(), Error> {
    if incidents_v2_enabled() {
        return Ok(());
    }
    Err(Error::Disabled)
}

fn deadline(at: i64, interval_min: u32) -> i64 {
    at.saturating_add(i64::from(interval_min) * MICROS_PER_MINUTE)
}

fn validate_text(text: &str) -> Result<(), Error> {
    if text.trim().is_empty() || text.chars().nth(MAX_TEXT_CHARS).is_some() {
        return Err(Error::InvalidText);
    }
    Ok(())
}

fn case_check(row: &Model, checked_case: bool) -> Result<(), Error> {
    if row.security_case && !checked_case {
        return Err(Error::CaseChanged);
    }
    Ok(())
}

fn refuse_archive(row: &Model) -> Result<(), Error> {
    ArchivedIncident::check(row).map_err(|_| ArchivedIncident.into())
}

async fn send_with(
    org: &str,
    id: &str,
    actor: &str,
    body: &StakeholderSendRequest,
    checked_case: bool,
    dispatch: impl AsyncFnOnce(&SendIntent, &str) -> Result<(), NotifyError>,
) -> Result<StakeholderSent, Error> {
    require_v2()?;
    validate_text(&body.text)?;
    let row = current_incident(org, id, checked_case).await?;
    refuse_archive(&row)?;
    let recipient = choose_destination(&row).await?;
    let mut intent = reserve(org, id, actor, body.audience, checked_case, recipient).await?;
    require_v2()?;
    let current = current_incident(org, id, checked_case).await?;
    refuse_archive(&current)?;
    dispatch(&intent, &body.text)
        .await
        .map_err(Error::Delivery)?;
    intent.result.sent_at =
        incident_events::confirm_stakeholder_delivery(org, id, &intent.transition_id).await?;
    after_commit(org, id, &intent).await;
    if body.also_status_page != Some(false)
        && !current.security_case
        && let Err(error) =
            super::status_page::mirror_stakeholder_update(org, id, actor, &body.text).await
    {
        log::warn!("[incidents] Could not mirror stakeholder update for {org}/{id}: {error:#}");
    }
    Ok(intent.result)
}

async fn current_incident(org: &str, id: &str, checked_case: bool) -> Result<Model, Error> {
    let row = alert_incidents::get_rw(org, id)
        .await
        .map_err(anyhow::Error::from)?
        .ok_or(Error::NotFound)?;
    case_check(&row, checked_case)?;
    Ok(row)
}

fn draft_text(
    row: &Model,
    events: &[IncidentEvent],
    audience: StakeholderAudience,
    interval_min: u32,
    now: i64,
) -> String {
    let heading = match audience {
        StakeholderAudience::Team => "Team update",
        StakeholderAudience::Leadership => "Leadership update",
    };
    let status = phase_label(row);
    let impact = row.impact_headline.as_deref().unwrap_or("Not measured");
    let cause = cause_text(row);
    let fix = current_fix_summary(row, events).unwrap_or("No fix recorded");
    let next = if row.status == "resolved" || row.archived_at.is_some() {
        "No further update scheduled".into()
    } else {
        utc_time(deadline(now, interval_min))
    };
    let title = row.title.as_deref().unwrap_or(&row.id);
    format!(
        "{heading} · {title}\nStatus: {status}\nImpact now: {impact}\nWhat we know: {cause}\nWhat we are doing: {fix}\nNext update: {next}"
    )
}

fn phase_label(row: &Model) -> &str {
    match (row.status.as_str(), row.mitigated_at, row.not_recovering_at) {
        ("resolved", ..) => "Resolved",
        (_, Some(_), _) => "Mitigated",
        (_, _, Some(_)) => "Open · Not recovering",
        ("acknowledged", ..) => "Acknowledged",
        _ => "Open",
    }
}

fn cause_text(row: &Model) -> String {
    let Some(cause) = row.cause_line.as_deref() else {
        return "Cause unknown".into();
    };
    let trust = if row.cause_reviewed_at.is_some() {
        "confirmed"
    } else {
        "unconfirmed"
    };
    format!("{cause} ({trust})")
}

async fn reserve(
    org: &str,
    id: &str,
    actor: &str,
    audience: StakeholderAudience,
    checked_case: bool,
    recipient: Resolved,
) -> Result<SendIntent, Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    let incident = alert_incidents::get_locked(&txn, org, id)
        .await?
        .ok_or(Error::NotFound)?;
    require_v2()?;
    case_check(&incident, checked_case)?;
    refuse_archive(&incident)?;
    if !destination_names(&txn, &incident)
        .await?
        .contains(&recipient.destination.name)
    {
        return Err(Error::NoDestination);
    }
    let destination_id = recipient
        .destination
        .id
        .as_ref()
        .ok_or(Error::NoDestination)?
        .to_string();
    let sent_at = clock_micros(&txn).await?;
    let transition_id = config::ider::generate();
    let event = IncidentEvent {
        timestamp: sent_at,
        seq: 0,
        event_type: IncidentEventType::StakeholderUpdateSent {
            audience,
            actor: actor.to_owned(),
            destination_id: destination_id.clone(),
            transition_id: transition_id.clone(),
        },
    };
    incident_events::append_in(&txn, org, id, event.clone()).await?;
    txn.commit().await?;
    Ok(SendIntent {
        incident,
        recipient,
        result: StakeholderSent {
            sent_at,
            destination_id,
        },
        event,
        transition_id,
    })
}

async fn destination_names(conn: &impl ConnectionTrait, row: &Model) -> Result<Vec<String>, Error> {
    let org = &row.org_id;
    if let Some(team) = row.owner_team_id.as_deref()
        && let Some(names) = oncall_teams::get_channel_with(conn, org, team).await?
    {
        return Ok(names);
    }
    Ok(alert_incidents::configured_destinations_with(conn, org, &row.id).await?)
}

async fn choose_destination(row: &Model) -> Result<Resolved, Error> {
    let org = &row.org_id;
    let names = destination_names(get_orm_client_rw().await, row).await?;
    for name in names {
        let resolved = match notify::resolve(org, &name, &[], NotificationKind::Incident).await {
            Ok(resolved) => resolved,
            Err(error) => {
                log::warn!(
                    "[incidents] Cannot resolve stakeholder destination {org}/{name}: {error}"
                );
                continue;
            }
        };
        if is_channel(&resolved.destination_type) && resolved.destination.id.is_some() {
            return Ok(resolved);
        }
    }
    Err(Error::NoDestination)
}

fn is_channel(destination: &DestinationType) -> bool {
    match destination {
        DestinationType::SlackApp(_) | DestinationType::Sns(_) => true,
        DestinationType::Http(endpoint) => !crate::alerts::notifications::jira::is_jira(endpoint),
        DestinationType::Email(_) => false,
    }
}

async fn after_commit(org: &str, id: &str, intent: &SendIntent) {
    let at = deadline(intent.result.sent_at, update_interval_min(org).await);
    if let Err(error) = super::housekeeping::rearm_reminder(org, id, at).await {
        log::warn!("[incidents] Cannot rearm stakeholder reminder for {org}/{id}: {error:#}");
    }
    if let Err(error) =
        crate::incidents::send_incident_event_trigger(org, id, intent.event.clone()).await
    {
        log::warn!("[incidents] Cannot publish stakeholder update event for {org}/{id}: {error:#}");
    }
}

async fn dispatch_notice(
    row: &Model,
    recipient: &Resolved,
    event: &str,
    subject: &str,
    text: &str,
) -> Result<(), NotifyError> {
    let title = row.title.as_deref().unwrap_or(&row.id);
    let mut ctx = subject_notification_context(&row.org_id, title, now_micros()).await;
    super::v2_fields::carry_notice(&mut ctx, text);
    let cfg = config::get_config();
    let url = incident_page_url(
        &cfg.common.web_url,
        &cfg.common.base_uri,
        &row.org_id,
        &row.id,
    );
    let service = row
        .group_values
        .get("service_name")
        .or_else(|| row.group_values.get("service"));
    apply_incident_to_context(
        &mut ctx,
        &IncidentNotice {
            org_id: &row.org_id,
            incident_id: &row.id,
            event,
            title,
            severity: &row.severity,
            service_name: service
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default(),
            incident_url: &url,
        },
    );
    notify::send(&row.org_id, recipient, Some(subject), &mut ctx).await?;
    Ok(())
}

#[cfg(test)]
mod tests;
