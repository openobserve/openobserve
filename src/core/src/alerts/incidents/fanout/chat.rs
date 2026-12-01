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

use config::meta::alerts::incident_chat::ChatProvider;
#[cfg(feature = "enterprise")]
use config::meta::{
    alerts::incident_chat::{
        ChatArchiveInput, ChatArchiveReason, ChatError, ChatErrorKind, ChatRoomAction,
        ChatRoomInput, ChatRoomOutcome, ChatRoomState, ChatSettings, channel_name, wants_room,
    },
    alerts::incident_teams::{TeamsCardAction, TeamsCardInput, TeamsCardOutcome},
    alerts::incidents::{IncidentEvent, IncidentEventType},
    autoresolve::PlatformVerdict,
    system_settings::CHAT_SETTING_KEYS,
};
use infra::table::entity::incident_activity::Model;
#[cfg(feature = "enterprise")]
use infra::{
    db::{clock_micros, get_orm_client_rw},
    table::{
        alert_incidents, autoresolve_runs,
        entity::{alert_incidents::Model as Incident, incident_chat_rooms::Model as Room},
        incident_chat_rooms, incident_events, incident_recovery_checks, system_settings,
    },
};
use sea_orm::DatabaseConnection;
#[cfg(feature = "enterprise")]
use sea_orm::{ConnectionTrait, DatabaseTransaction, TransactionTrait};

#[cfg(feature = "enterprise")]
use super::super::facts;
use super::DeliveryError;
#[cfg(feature = "enterprise")]
use crate::autoresolve::chat as autoresolve_chat;

#[cfg(feature = "enterprise")]
const ARCHIVE_LIMIT: u64 = 25;

#[cfg(feature = "enterprise")]
pub(super) async fn deliver(
    db: &DatabaseConnection,
    org: &str,
    provider: ChatProvider,
    rows: &[Model],
) -> Result<(), DeliveryError> {
    let Some(last) = rows.last() else {
        return Ok(());
    };
    let result = match provider {
        ChatProvider::Slack => sync_slack(db, org, last).await,
        ChatProvider::Teams => sync_teams(db, org, last).await,
    };
    result.map_err(|error| {
        let retry_after_us = error
            .downcast_ref::<ChatError>()
            .and_then(|error| error.retry_after_us);
        DeliveryError {
            message: error.to_string(),
            retry_after_us,
        }
    })
}

#[cfg(not(feature = "enterprise"))]
pub(super) async fn deliver(
    _db: &DatabaseConnection,
    _org: &str,
    _provider: ChatProvider,
    _rows: &[Model],
) -> Result<(), DeliveryError> {
    Ok(())
}

#[cfg(feature = "enterprise")]
pub(in crate::alerts::incidents) async fn sweep_archive(org: &str) -> anyhow::Result<Option<i64>> {
    let db = get_orm_client_rw().await;
    let settings = read_settings(db, org).await?;
    let now = clock_micros(db).await?;
    let rooms =
        incident_chat_rooms::due_archive(db, org, now, settings.archive_days, ARCHIVE_LIMIT)
            .await?;
    for room in rooms {
        if let Err(error) = archive_one(db, &room, settings.archive_days).await {
            log::warn!("[INCIDENT CHAT] Archive for {org}/{}: {error:#}", room.id);
            if let Some(delay) = error
                .downcast_ref::<ChatError>()
                .and_then(|error| error.retry_after_us)
            {
                return Ok(Some(delay));
            }
        }
    }
    Ok(None)
}

#[cfg(feature = "enterprise")]
async fn sync_slack(db: &DatabaseConnection, org: &str, last: &Model) -> anyhow::Result<()> {
    let provider = ChatProvider::Slack;
    let txn = db.begin().await?;
    // Hold the case marker stable through the provider effect and its room write.
    let Some(incident) = alert_incidents::get_locked(&txn, org, &last.incident_id).await? else {
        return Ok(());
    };
    let room = incident_chat_rooms::get_by_incident(&txn, org, &incident.id, provider).await?;
    let outcome = if incident.security_case {
        match room {
            Some(room) if room.state != ChatRoomState::Restricted.as_str() => {
                o2_enterprise::enterprise::slack::incidents::sync_room(
                    &txn,
                    ChatRoomInput {
                        org,
                        incident_id: &incident.id,
                        last_rendered_n: last.n,
                        action: ChatRoomAction::Restrict {
                            link: &facts::incident_link(&incident),
                        },
                    },
                )
                .await?
            }
            _ => ChatRoomOutcome::Unchanged,
        }
    } else {
        render_slack(&txn, &incident, room, last.n).await?
    };
    if matches!(
        outcome,
        ChatRoomOutcome::Created | ChatRoomOutcome::Restricted
    ) {
        incident_chat_rooms::arm_archive(&txn, org, clock_micros(&txn).await?).await?;
    }
    if outcome == ChatRoomOutcome::Created
        && let Some(run) = autoresolve_runs::live_for_incident_with(&txn, org, &incident.id).await?
    {
        autoresolve_chat::queue_refresh(&txn, &run).await?;
    }
    txn.commit().await?;
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn render_slack(
    txn: &DatabaseTransaction,
    incident: &Incident,
    room: Option<Room>,
    last_rendered_n: i64,
) -> anyhow::Result<ChatRoomOutcome> {
    let org = &incident.org_id;
    let phase = incident_recovery_checks::phase(incident);
    let state = room
        .as_ref()
        .map(|room| room.state.parse::<ChatRoomState>())
        .transpose()?;
    let settings = read_settings(txn, org).await?;
    let eligible = match state {
        Some(ChatRoomState::Active) => incident.merged_into_id.is_none(),
        Some(ChatRoomState::Archived | ChatRoomState::Detached | ChatRoomState::Restricted) => {
            false
        }
        None | Some(ChatRoomState::Failed) => {
            incident.archived_at.is_none()
                && wants_room(
                    &settings,
                    incident.severity.parse().map_err(anyhow::Error::msg)?,
                    incident.security_case,
                    phase,
                )
        }
    };
    if !eligible
        || room
            .as_ref()
            .is_some_and(|room| room.last_rendered_n >= last_rendered_n)
    {
        return Ok(ChatRoomOutcome::Unchanged);
    }
    let facts = facts::build(txn, incident).await?;
    let number = facts
        .number
        .map_or_else(|| incident.id.clone(), |n| n.to_string());
    let channel_name = channel_name(&settings.name_pattern, &number, &facts.title);
    Ok(o2_enterprise::enterprise::slack::incidents::sync_room(
        txn,
        ChatRoomInput {
            org,
            incident_id: &incident.id,
            last_rendered_n,
            action: ChatRoomAction::Render {
                facts: &facts,
                channel_name: &channel_name,
                visibility: settings.visibility,
            },
        },
    )
    .await?)
}

#[cfg(feature = "enterprise")]
async fn archive_one(
    db: &DatabaseConnection,
    candidate: &Room,
    archive_days: u8,
) -> anyhow::Result<()> {
    let org = &candidate.org_id;
    let txn = db.begin().await?;
    let Some(seen) = alert_incidents::get_with(&txn, org, &candidate.incident_id).await? else {
        return Ok(());
    };
    let mut ids = vec![seen.id.as_str()];
    ids.extend(seen.merged_into_id.as_deref());
    // A merge notice may name its target only while that incident's case marker is stable.
    let endpoints = alert_incidents::lock_incidents_in_order(&txn, org, &ids).await?;
    let Some(incident) = endpoints.iter().find(|row| row.id == seen.id) else {
        return Ok(());
    };
    if incident.merged_into_id != seen.merged_into_id {
        return Ok(());
    }
    let target = endpoints
        .iter()
        .find(|row| Some(row.id.as_str()) == seen.merged_into_id.as_deref());
    let Some(room) = incident_chat_rooms::get(&txn, org, &candidate.id).await? else {
        return Ok(());
    };
    let cutoff = incident_chat_rooms::archive_cutoff(clock_micros(&txn).await?, archive_days);
    let provider = room.provider.parse::<ChatProvider>()?;
    if let Some(reason) = archive_reason(&txn, incident, &room, target, provider, cutoff).await? {
        let input = ChatArchiveInput {
            org,
            incident_id: &incident.id,
            room_id: &room.id,
            reason,
        };
        match provider {
            ChatProvider::Slack => {
                o2_enterprise::enterprise::slack::incidents::archive_room(&txn, input).await?;
            }
            ChatProvider::Teams => {}
        }
    }
    txn.commit().await?;
    Ok(())
}

#[cfg(feature = "enterprise")]
async fn archive_reason(
    txn: &DatabaseTransaction,
    incident: &Incident,
    room: &Room,
    target: Option<&Incident>,
    provider: ChatProvider,
    cutoff: i64,
) -> anyhow::Result<Option<ChatArchiveReason>> {
    if room.archived_at.is_some() {
        return Ok(None);
    }
    if room.state == ChatRoomState::Restricted.as_str() {
        return Ok(Some(ChatArchiveReason::Restricted));
    }
    if incident.security_case || room.state != ChatRoomState::Active.as_str() {
        return Ok(None);
    }
    if incident.merged_into_id.is_some() {
        let target = merged_target(txn, target, provider).await?;
        return Ok(Some(ChatArchiveReason::Merged { target }));
    }
    Ok(
        (incident.status == "resolved" && incident.resolved_at.is_some_and(|at| at <= cutoff))
            .then(|| ChatArchiveReason::Resolved {
                review_url: format!("{}&view=review", facts::incident_link(incident)),
            }),
    )
}

#[cfg(feature = "enterprise")]
async fn merged_target(
    txn: &DatabaseTransaction,
    target: Option<&Incident>,
    provider: ChatProvider,
) -> anyhow::Result<Option<String>> {
    let Some(target) = target.filter(|row| !row.security_case) else {
        return Ok(None);
    };
    let room = incident_chat_rooms::get_by_incident(txn, &target.org_id, &target.id, provider)
        .await?
        .filter(|room| room.state == ChatRoomState::Active.as_str());
    Ok(room
        .map(|room| room.channel_name)
        .or_else(|| target.number.map(|number| number.to_string())))
}

#[cfg(feature = "enterprise")]
async fn read_settings(conn: &impl ConnectionTrait, org: &str) -> anyhow::Result<ChatSettings> {
    let values = system_settings::incident_values_with(conn, org, &CHAT_SETTING_KEYS).await?;
    ChatSettings::parse(&values).map_err(anyhow::Error::msg)
}

#[cfg(feature = "enterprise")]
async fn sync_teams(db: &DatabaseConnection, org: &str, last: &Model) -> anyhow::Result<()> {
    use o2_enterprise::enterprise::teams::incidents::sync_card;

    let room =
        incident_chat_rooms::get_by_incident(db, org, &last.incident_id, ChatProvider::Teams)
            .await?;
    if room
        .as_ref()
        .is_some_and(|room| room.last_rendered_n >= last.n)
    {
        return Ok(());
    }

    let Some(incident) = alert_incidents::get_with(db, org, &last.incident_id).await? else {
        return Ok(());
    };
    let card_facts;
    let link;
    let action = if incident.security_case {
        if room.as_ref().is_none_or(|room| {
            room.facts_message_id.is_empty() || room.state == ChatRoomState::Restricted.as_str()
        }) {
            return Ok(());
        }
        link = facts::incident_link(&incident);
        TeamsCardAction::Restrict { link: &link }
    } else {
        if !teams_renderable(&incident, room.as_ref()) {
            return Ok(());
        }
        let mut projected = facts::build(db, &incident).await?;
        projected.autoresolve_line = autoresolve_line(db, &incident).await?;
        card_facts = projected;
        // Facts span multiple reads, so recheck classification before sending them.
        if alert_incidents::get_with(db, org, &incident.id)
            .await?
            .is_none_or(|current| {
                current.security_case
                    || !teams_renderable(&current, room.as_ref())
                    || current.fix_attempt_id != incident.fix_attempt_id
                    || (room.is_none() && current.owner_team_id != incident.owner_team_id)
            })
        {
            return Ok(());
        }
        TeamsCardAction::Render {
            facts: &card_facts,
            owner_team_id: incident.owner_team_id.as_deref(),
        }
    };
    let outcome = sync_card(
        TeamsCardInput {
            org,
            incident_id: &incident.id,
            last_rendered_n: last.n,
            action,
        },
        room.as_ref(),
    )
    .await?;
    save_teams_card(db, &incident, room.as_ref(), last.n, outcome).await
}

#[cfg(feature = "enterprise")]
async fn autoresolve_line(
    db: &DatabaseConnection,
    incident: &Incident,
) -> anyhow::Result<Option<String>> {
    let Some(attempt) = incident.fix_attempt_id.as_deref() else {
        return Ok(None);
    };
    let events = incident_events::get_with(db, &incident.org_id, &incident.id).await?;
    let Some((run_id, actor)) = autoresolve_fix(&events, attempt) else {
        return Ok(None);
    };
    let verdict = autoresolve_runs::get_with(db, &incident.org_id, run_id)
        .await?
        .filter(|run| run.attempt_id.as_deref() == Some(attempt))
        .and_then(|run| run.platform_verdict)
        .or_else(|| {
            events
                .iter()
                .rev()
                .find_map(|event| match &event.event_type {
                    IncidentEventType::AutoResolveVerdict {
                        run_id: id,
                        attempt_id,
                        verdict,
                    } if id == run_id && attempt_id == attempt => Some(verdict.as_str().to_owned()),
                    _ => None,
                })
        })
        .unwrap_or_else(|| PlatformVerdict::Checking.as_str().to_owned());
    let approver = autoresolve_chat::approver_name(&incident.org_id, actor).await;
    Ok(Some(format!(
        "Fix applied by AutoResolve · approved by {approver} · {}",
        verdict.replace('_', " ")
    )))
}

#[cfg(feature = "enterprise")]
fn autoresolve_fix<'a>(events: &'a [IncidentEvent], attempt: &str) -> Option<(&'a str, &'a str)> {
    events
        .iter()
        .rev()
        .find_map(|event| match &event.event_type {
            IncidentEventType::FixApplied {
                attempt_id,
                provenance,
                actor,
                ..
            } if attempt_id == attempt => provenance
                .as_ref()
                .filter(|fix| fix.source == "autoresolve")
                .map(|fix| (fix.run_id.as_str(), actor.as_str())),
            _ => None,
        })
}

#[cfg(feature = "enterprise")]
fn teams_renderable(incident: &Incident, room: Option<&Room>) -> bool {
    if incident.archived_at.is_some() || incident.merged_into_id.is_some() {
        return false;
    }
    room.map_or(incident.owner_team_id.is_some(), |room| {
        room.state == ChatRoomState::Active.as_str()
    })
}

#[cfg(feature = "enterprise")]
async fn save_teams_card(
    db: &DatabaseConnection,
    incident: &Incident,
    room: Option<&Room>,
    n: i64,
    outcome: TeamsCardOutcome,
) -> anyhow::Result<()> {
    let restricted = incident.security_case;
    let (target, activity_id, mut state, failure) = match outcome {
        TeamsCardOutcome::Unchanged => return Ok(()),
        TeamsCardOutcome::Detached { reason, .. } if restricted => {
            return Err(ChatError {
                message: reason,
                retry_after_us: None,
                kind: ChatErrorKind::Retryable,
            }
            .into());
        }
        TeamsCardOutcome::Created {
            target,
            activity_id,
        } => (Some(target), activity_id, ChatRoomState::Active, None),
        TeamsCardOutcome::Updated => (None, String::new(), ChatRoomState::Active, None),
        TeamsCardOutcome::Detached { target, reason } => (
            Some(target),
            String::new(),
            ChatRoomState::Detached,
            Some(reason),
        ),
    };
    if restricted {
        state = ChatRoomState::Restricted;
    }
    if let Some(room) = room {
        let txn = db.begin().await?;
        if incident_chat_rooms::cas_rendered(&txn, &room.id, n).await?
            && state.as_str() != room.state
        {
            incident_chat_rooms::set_state(&txn, &room.id, state, failure.as_deref(), None).await?;
        }
        txn.commit().await?;
    } else if let Some(target) = target {
        incident_chat_rooms::insert(
            db,
            Room {
                id: config::ider::uuid(),
                org_id: incident.org_id.clone(),
                incident_id: incident.id.clone(),
                provider: ChatProvider::Teams.as_str().to_owned(),
                installation_id: target.installation_id,
                channel_id: target.conversation_id,
                channel_name: target.conversation_name,
                facts_message_id: activity_id,
                state: state.as_str().to_owned(),
                last_rendered_n: n,
                failure,
                created_at: clock_micros(db).await?,
                archived_at: None,
            },
        )
        .await?;
    }
    Ok(())
}

#[cfg(all(test, feature = "enterprise"))]
mod tests {
    use config::meta::alerts::incidents::FixProvenance;

    use super::*;

    #[test]
    fn teams_fix_line_uses_only_the_current_autoresolve_attempt() {
        let fix = |attempt: &str, source: Option<&str>| IncidentEvent {
            timestamp: 1,
            seq: 1,
            event_type: IncidentEventType::FixApplied {
                transition_id: None,
                attempt_id: attempt.to_owned(),
                summary: "private fix summary".into(),
                kind: "change".into(),
                option_key: None,
                command: None,
                source_ref: None,
                observed_ref: None,
                watch_refused: None,
                provenance: source.map(|source| FixProvenance {
                    source: source.into(),
                    run_id: "run".into(),
                    revision: 1,
                    option_id: "A".into(),
                    executor: "system:autoresolve".into(),
                }),
                omitted_signals: Vec::new(),
                actor: "approver@example.com".into(),
            },
        };
        let events = [
            fix("ours", Some("autoresolve")),
            fix("manual", None),
            fix("other", Some("other")),
        ];
        for id in ["manual", "other", "missing"] {
            assert_eq!(autoresolve_fix(&events, id), None);
        }
        assert_eq!(
            autoresolve_fix(&events, "ours"),
            Some(("run", "approver@example.com"))
        );
    }
}
