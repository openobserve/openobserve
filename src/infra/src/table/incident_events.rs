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

use config::meta::{
    alerts::incidents::{IncidentEvent, Resolution, SYSTEM_USER_EMAIL},
    oncall::ResolutionCause,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseTransaction, EntityTrait, QueryFilter,
    QuerySelect, Select, Set, TransactionTrait, sea_query::LockType,
};

use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    table::entity::{alert_incident_alerts, incident_events},
};

/// The author of the comments the system writes, such as a resolve while muted.
pub const SYSTEM_COMMENTER: &str = "system";

/// Encode events for storage, surfacing failures instead of writing a null column.
///
/// `unwrap_or_default()` here would persist JSON `null`, erasing the timeline on a write
/// that was meant to extend it. Propagating the error aborts the surrounding transaction
/// and leaves the existing row untouched.
fn encode_events(events: &[IncidentEvent]) -> Result<serde_json::Value, sea_orm::DbErr> {
    serde_json::to_value(events)
        .map_err(|e| sea_orm::DbErr::Custom(format!("serialize incident events: {e}")))
}

/// Decode a stored `events` JSON column into events.
///
/// Decodes element-wise rather than parsing the array as a whole: one malformed entry must
/// not discard the entire timeline. Every caller that decodes then writes back (`append`,
/// `record_alert`) would otherwise persist the truncated list, turning a transient read
/// failure into permanent data loss.
///
/// Unknown-but-well-formed event types are preserved by `IncidentEventType::Unknown`, so
/// they survive a read/write cycle on an older node during a rolling deploy.
///
/// Note that `Unknown` is a wide net: serde falls back to it for any entry the tagged
/// variants reject, so a *known* tag with a malformed payload is retained too and never
/// reaches the `dropped` counter below. Those two cases mean very different things, so they
/// are logged at different levels — see `malformed` vs `forward_compat`. In practice
/// `dropped` only counts entries that are not JSON objects at all.
fn decode_events(org_id: &str, incident_id: &str, raw: &serde_json::Value) -> Vec<IncidentEvent> {
    use config::meta::alerts::incidents::IncidentEventType;

    let Some(items) = raw.as_array() else {
        if !raw.is_null() {
            log::error!(
                "[INCIDENTS] events column for {org_id}/{incident_id} is not an array; \
                 ignoring stored value"
            );
        }
        return vec![];
    };

    let mut events = Vec::with_capacity(items.len());
    let mut dropped = 0usize;
    let mut malformed = 0usize;
    let mut forward_compat = 0usize;
    for item in items {
        match serde_json::from_value::<IncidentEvent>(item.clone()) {
            Ok(event) => {
                // Separate a newer node's event type (benign) from a known tag whose payload
                // failed to parse (a real bug that would otherwise be invisible).
                if let IncidentEventType::Unknown(raw_event) = &event.event_type {
                    if IncidentEventType::is_known_tag(raw_event) {
                        malformed += 1;
                    } else {
                        forward_compat += 1;
                    }
                }
                events.push(event);
            }
            Err(e) => {
                dropped += 1;
                log::error!(
                    "[INCIDENTS] skipping undecodable event for {org_id}/{incident_id}: {e}"
                );
            }
        }
    }
    if malformed > 0 {
        // Schema drift or a serialization bug: the tag is one we own, so the payload should
        // have decoded. Retained verbatim rather than dropped, but it needs investigation.
        log::error!(
            "[INCIDENTS] {malformed} event(s) for {org_id}/{incident_id} use a known type but \
             failed to decode; retained as opaque JSON"
        );
    }
    if forward_compat > 0 {
        // Expected while a newer node is writing types this binary predates.
        log::debug!(
            "[INCIDENTS] {forward_compat} event(s) for {org_id}/{incident_id} have unrecognized \
             types; preserved for forward compatibility"
        );
    }
    if dropped > 0 {
        log::error!(
            "[INCIDENTS] dropped {dropped} of {} events for {org_id}/{incident_id}",
            items.len()
        );
    }
    events
}

/// Initialize events row for a new incident with a Created event
pub async fn init(org_id: &str, incident_id: &str) -> Result<(), sea_orm::DbErr> {
    use config::meta::alerts::incidents::IncidentEventType;

    let txn = get_orm_client_rw().await.begin().await?;
    let mut created = IncidentEvent::created();
    // A moved alert's incident is visible before its setup, so its SplitFrom may already be there.
    match locked_row(&txn, org_id, incident_id).one(&txn).await? {
        Some(model) => {
            let mut events = decode_events(org_id, incident_id, &model.events);
            if !events
                .iter()
                .any(|e| matches!(e.event_type, IncidentEventType::Created))
            {
                let earliest = events.iter().map(|e| e.timestamp).min();
                created.timestamp =
                    earliest.map_or(created.timestamp, |t| t.min(created.timestamp));
                // Why the incident opened stays its first entry.
                let at = events
                    .iter()
                    .take_while(|e| matches!(e.event_type, IncidentEventType::SplitFrom { .. }))
                    .count();
                events.insert(at, created);
                let mut active: incident_events::ActiveModel = model.into();
                active.events = Set(encode_events(&events)?);
                active.update(&txn).await?;
            }
        }
        None => {
            let model = incident_events::ActiveModel {
                org_id: Set(org_id.to_string()),
                incident_id: Set(incident_id.to_string()),
                events: Set(encode_events(&[created])?),
            };
            model.insert(&txn).await?;
        }
    }
    txn.commit().await
}

/// Get all events for an incident
pub async fn get(org_id: &str, incident_id: &str) -> Result<Vec<IncidentEvent>, sea_orm::DbErr> {
    get_with(get_orm_client_ro().await, org_id, incident_id).await
}

/// [get] on the primary, for a decision an event written in the same transaction as a change
/// drives.
pub async fn get_rw(org_id: &str, incident_id: &str) -> Result<Vec<IncidentEvent>, sea_orm::DbErr> {
    get_with(get_orm_client_rw().await, org_id, incident_id).await
}

/// [get] on a given connection, such as a transaction holding the incident row.
pub async fn get_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    incident_id: &str,
) -> Result<Vec<IncidentEvent>, sea_orm::DbErr> {
    let row = incident_events::Entity::find()
        .filter(incident_events::Column::OrgId.eq(org_id))
        .filter(incident_events::Column::IncidentId.eq(incident_id))
        .one(db)
        .await?;

    match row {
        Some(model) => Ok(decode_events(org_id, incident_id, &model.events)),
        None => Ok(vec![]),
    }
}

/// Assemble the reconstructed timeline from authoritative incident/alert columns.
///
/// Split out from [`reconstruct_if_empty`] so the event-shaping rules are testable without
/// a database. Events carry their historical timestamps — deliberately not the
/// `IncidentEvent::*` constructors, which stamp `now()` and would date a rebuilt timeline to
/// the moment of repair.
fn build_reconstructed_events(
    created_at: i64,
    resolved_at: Option<i64>,
    alerts: impl Iterator<Item = (String, String, i64)>,
) -> Vec<IncidentEvent> {
    use config::meta::alerts::incidents::IncidentEventType;

    let mut events = Vec::new();

    for (alert_id, alert_name, fired_at) in alerts {
        events.push(IncidentEvent {
            timestamp: fired_at,
            event_type: IncidentEventType::Alert {
                alert_id,
                alert_name,
                // Each join row is one firing; the pre-compaction shape is the honest
                // representation, since the original per-event counts are unrecoverable.
                count: 1,
                first_at: fired_at,
                last_at: fired_at,
            },
        });
    }

    if let Some(resolved_at) = resolved_at {
        events.push(IncidentEvent {
            timestamp: resolved_at,
            // `None` reads as system-resolved, the truthful choice over guessing an identity;
            // the caller names the closer when the row recorded one.
            event_type: IncidentEventType::Resolved {
                user_id: None,
                reason: None,
                cause: None,
                note: None,
            },
        });
    }

    events.sort_by_key(|e| e.timestamp);

    // `Created` is prepended after sorting rather than sorted in with the rest. The
    // triggering alert routinely fires a few hundred milliseconds BEFORE the incident row
    // is written (observed locally: alert at ..419417 vs created_at ..883003), so sorting
    // purely by timestamp renders an "Alert" above the "Created" that opens the incident.
    // The incident cannot precede its own creation in any readable timeline, so it is
    // pinned to the front while every other event keeps its true chronological position.
    events.insert(
        0,
        IncidentEvent {
            timestamp: created_at,
            event_type: IncidentEventType::Created,
        },
    );

    events
}

/// Rebuild a partial timeline for incidents whose events row was emptied by the pre-fix
/// read/write cycle (see [`decode_events`]).
///
/// Releases up to v0.91.x decoded the events column with `unwrap_or_default()`, so a single
/// unparseable entry yielded `[]`, and the next `append` persisted that — permanently losing
/// the timeline. The lost events cannot be recovered; they were never stored anywhere else.
/// What *can* be rebuilt is the subset derivable from authoritative columns that were never
/// part of the corrupted blob:
///
/// - `Created` from `alert_incidents.created_at`
/// - `Alert` from the `alert_incident_alerts` join rows (id, name, fired-at all preserved)
/// - `Resolved` from `alert_incidents.resolved_at`
///
/// Deliberately NOT reconstructed: comments, acknowledgements, title/severity/assignment
/// changes and RCA events. Those exist only in the lost blob, and inventing them would be
/// worse than a gap. The result is therefore explicitly partial — an incomplete-but-true
/// timeline, preferred over a blank Activity tab.
///
/// Returns the number of events written, or `None` if the row was left untouched. A row is
/// only repaired when it currently decodes to zero events; a timeline with any surviving
/// content is never rewritten.
pub async fn reconstruct_if_empty(
    org_id: &str,
    incident_id: &str,
) -> Result<Option<usize>, sea_orm::DbErr> {
    let db = get_orm_client_rw().await;

    let txn = db.begin().await?;

    // Locked like an append, so a comment landing mid-rebuild waits instead of being overwritten.
    let row = locked_row(&txn, org_id, incident_id).one(&txn).await?;

    // Only touch rows that are genuinely empty. Anything with surviving events is left
    // alone — a partial rebuild must never displace real history.
    if let Some(model) = &row
        && !decode_events(org_id, incident_id, &model.events).is_empty()
    {
        txn.rollback().await?;
        return Ok(None);
    }

    let Some(incident) = super::entity::alert_incidents::Entity::find()
        .filter(super::entity::alert_incidents::Column::Id.eq(incident_id))
        .filter(super::entity::alert_incidents::Column::OrgId.eq(org_id))
        .one(&txn)
        .await?
    else {
        txn.rollback().await?;
        return Ok(None);
    };

    let alerts: Vec<(String, String, i64)> = alert_incident_alerts::Entity::find()
        .select_only()
        .column(alert_incident_alerts::Column::AlertId)
        .column(alert_incident_alerts::Column::AlertName)
        .column(alert_incident_alerts::Column::AlertFiredAt)
        .filter(alert_incident_alerts::Column::IncidentId.eq(incident_id))
        .into_tuple()
        .all(&txn)
        .await?;

    let mut events = build_reconstructed_events(
        incident.created_at,
        incident.resolved_at,
        alerts.into_iter(),
    );
    if let Some(resolution) = recorded_resolution(&incident) {
        name_closer(&mut events, &resolution);
    }
    let events_json = encode_events(&events)?;
    let count = events.len();

    match row {
        Some(model) => {
            let mut active: incident_events::ActiveModel = model.into();
            active.events = Set(events_json);
            active.update(&txn).await?;
        }
        None => {
            let model = incident_events::ActiveModel {
                org_id: Set(org_id.to_string()),
                incident_id: Set(incident_id.to_string()),
                events: Set(events_json),
            };
            model.insert(&txn).await?;
        }
    }

    txn.commit().await?;
    log::info!(
        "[INCIDENTS] reconstructed {count} event(s) for {org_id}/{incident_id} from incident \
         and alert rows; pre-corruption history could not be recovered"
    );
    Ok(Some(count))
}

/// The person who closed the incident; an automatic close names nobody on its timeline.
fn recorded_resolution(incident: &super::entity::alert_incidents::Model) -> Option<Resolution> {
    let by = incident.resolved_by.clone()?;
    (by != SYSTEM_USER_EMAIL).then(|| Resolution {
        by,
        cause: incident
            .resolve_cause
            .as_deref()
            .and_then(ResolutionCause::from_str_opt),
        note: incident.resolve_note.clone(),
    })
}

fn name_closer(events: &mut [IncidentEvent], resolution: &Resolution) {
    use config::meta::alerts::incidents::IncidentEventType;
    for event in events {
        if matches!(event.event_type, IncidentEventType::Resolved { .. }) {
            event.event_type = IncidentEvent::resolved_with(resolution).event_type;
        }
    }
}

/// Append a generic event to an incident's event timeline
pub async fn append(
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
) -> Result<(), sea_orm::DbErr> {
    append_with(get_orm_client_rw().await, org_id, incident_id, event).await
}

/// A persisted resolution timestamp lets retries repair a missing event without duplicating it.
pub async fn ensure_resolved(
    org_id: &str,
    incident_id: &str,
    resolved_at: i64,
    user_id: &str,
) -> Result<(), sea_orm::DbErr> {
    let resolution = Resolution {
        by: user_id.to_string(),
        cause: None,
        note: None,
    };
    ensure_resolution(org_id, incident_id, resolved_at, &resolution).await
}

/// [`ensure_resolved`] with the cause and note the person recorded.
pub async fn ensure_resolution(
    org_id: &str,
    incident_id: &str,
    resolved_at: i64,
    resolution: &Resolution,
) -> Result<(), sea_orm::DbErr> {
    let txn = get_orm_client_rw().await.begin().await?;
    let mut event = IncidentEvent::resolved_with(resolution);
    event.timestamp = resolved_at;
    append_once_in(&txn, org_id, incident_id, event, true).await?;
    txn.commit().await
}

/// Appends the event `decide` builds from the timeline under its row lock; `None` appends nothing.
pub async fn append_if(
    org_id: &str,
    incident_id: &str,
    decide: impl FnOnce(&[IncidentEvent]) -> Option<IncidentEvent>,
) -> Result<Option<IncidentEvent>, sea_orm::DbErr> {
    edit(org_id, incident_id, |events| {
        let event = decide(events)?;
        events.push(event.clone());
        Some(event)
    })
    .await
}

/// Rewrites the timeline under its row lock; `edit` returning `None` leaves it unchanged.
pub async fn edit<T>(
    org_id: &str,
    incident_id: &str,
    edit: impl FnOnce(&mut Vec<IncidentEvent>) -> Option<T>,
) -> Result<Option<T>, sea_orm::DbErr> {
    let txn = get_orm_client_rw().await.begin().await?;
    let Some(edited) = edit_in(&txn, org_id, incident_id, edit).await? else {
        txn.rollback().await?;
        return Ok(None);
    };
    txn.commit().await?;
    Ok(Some(edited))
}

pub async fn edit_in<T>(
    txn: &DatabaseTransaction,
    org_id: &str,
    incident_id: &str,
    edit: impl FnOnce(&mut Vec<IncidentEvent>) -> Option<T>,
) -> Result<Option<T>, sea_orm::DbErr> {
    let row = locked_row(txn, org_id, incident_id).one(txn).await?;
    let mut events = row
        .as_ref()
        .map(|model| decode_events(org_id, incident_id, &model.events))
        .unwrap_or_default();
    let Some(edited) = edit(&mut events) else {
        return Ok(None);
    };
    let encoded = encode_events(&events)?;
    match row {
        Some(model) => {
            let mut active: incident_events::ActiveModel = model.into();
            active.events = Set(encoded);
            active.update(txn).await?;
        }
        None => {
            incident_events::ActiveModel {
                org_id: Set(org_id.to_string()),
                incident_id: Set(incident_id.to_string()),
                events: Set(encoded),
            }
            .insert(txn)
            .await?;
        }
    }
    Ok(Some(edited))
}

/// The incidents among `ids` a person commented on; the system's own notes do not count.
pub async fn commented_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    ids: &[String],
) -> Result<std::collections::HashSet<String>, sea_orm::DbErr> {
    Ok(timelines_with(db, org_id, ids)
        .await?
        .into_iter()
        .filter(|(_, events)| has_person_comment(events))
        .map(|(id, _)| id)
        .collect())
}

/// Whether a person commented on the incident, read under its timeline's row lock.
pub async fn commented_in(
    txn: &DatabaseTransaction,
    org_id: &str,
    incident_id: &str,
) -> Result<bool, sea_orm::DbErr> {
    Ok(locked_row(txn, org_id, incident_id)
        .one(txn)
        .await?
        .is_some_and(|row| has_person_comment(&decode_events(org_id, incident_id, &row.events))))
}

/// The timelines of the incidents among `ids` that have one.
pub async fn timelines_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    ids: &[String],
) -> Result<Vec<(String, Vec<IncidentEvent>)>, sea_orm::DbErr> {
    if ids.is_empty() {
        return Ok(Vec::new());
    }
    let rows = incident_events::Entity::find()
        .filter(incident_events::Column::OrgId.eq(org_id))
        .filter(incident_events::Column::IncidentId.is_in(ids.iter().cloned()))
        .all(db)
        .await?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let events = decode_events(org_id, &row.incident_id, &row.events);
            (row.incident_id, events)
        })
        .collect())
}

/// [append] on a given connection, in its own transaction (a savepoint when `db` is one).
pub async fn append_with<C: TransactionTrait>(
    db: &C,
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
) -> Result<(), sea_orm::DbErr> {
    let txn = db.begin().await?;
    append_in(&txn, org_id, incident_id, event).await?;
    txn.commit().await?;
    Ok(())
}

/// [append] inside the caller's transaction, so the event commits or rolls back with it.
pub async fn append_in(
    txn: &DatabaseTransaction,
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
) -> Result<(), sea_orm::DbErr> {
    append_once_in(txn, org_id, incident_id, event, false).await
}

/// Drops one alert's firing entries and the wording of its severity raises, in the caller's
/// transaction; the raises' levels and alert id stay so a put-back can replay them.
pub async fn forget_alert_in(
    txn: &DatabaseTransaction,
    org_id: &str,
    incident_id: &str,
    alert_id: &str,
) -> Result<(), sea_orm::DbErr> {
    use config::meta::alerts::incidents::IncidentEventType;

    let Some(model) = locked_row(txn, org_id, incident_id).one(txn).await? else {
        return Ok(());
    };
    let mut events = decode_events(org_id, incident_id, &model.events);
    let before = events.len();
    events.retain(
        |e| !matches!(&e.event_type, IncidentEventType::Alert { alert_id: a, .. } if a == alert_id),
    );
    let mut changed = events.len() != before;
    for event in &mut events {
        if let IncidentEventType::SeverityUpgrade {
            reason,
            alert_id: Some(by),
            ..
        } = &mut event.event_type
            && by == alert_id
            && !reason.is_empty()
        {
            reason.clear();
            changed = true;
        }
    }
    if !changed {
        return Ok(());
    }
    let mut active: incident_events::ActiveModel = model.into();
    active.events = Set(encode_events(&events)?);
    active.update(txn).await?;
    Ok(())
}

async fn append_once_in(
    txn: &DatabaseTransaction,
    org_id: &str,
    incident_id: &str,
    event: IncidentEvent,
    resolution: bool,
) -> Result<(), sea_orm::DbErr> {
    let row = locked_row(txn, org_id, incident_id).one(txn).await?;

    match row {
        Some(model) => {
            let mut events = decode_events(org_id, incident_id, &model.events);
            if resolution && has_resolution(&events, event.timestamp) {
                if !explain_automatic(&mut events, event) {
                    return Ok(());
                }
            } else {
                events.push(event);
            }
            let events_json = encode_events(&events)?;

            let mut active: incident_events::ActiveModel = model.into();
            active.events = Set(events_json);
            active.update(txn).await?;
        }
        None => {
            // Row doesn't exist yet (incident created before events table)
            let events_json = encode_events(&[event])?;
            let model = incident_events::ActiveModel {
                org_id: Set(org_id.to_string()),
                incident_id: Set(incident_id.to_string()),
                events: Set(events_json),
            };
            model.insert(txn).await?;
        }
    }
    Ok(())
}

/// A status update counts: whoever posts one is working the incident.
fn has_person_comment(events: &[IncidentEvent]) -> bool {
    use config::meta::alerts::incidents::IncidentEventType;
    events.iter().any(|e| match &e.event_type {
        IncidentEventType::Comment { user_id, .. } => user_id != SYSTEM_COMMENTER,
        IncidentEventType::StatusUpdate { .. } => true,
        _ => false,
    })
}

fn has_resolution(events: &[IncidentEvent], resolved_at: i64) -> bool {
    events.iter().any(|event| {
        event.timestamp >= resolved_at
            && matches!(
                event.event_type,
                config::meta::alerts::incidents::IncidentEventType::Resolved { .. }
            )
    })
}

/// Puts the cause a person gave on the automatic close they answered; false when nothing changed.
/// The sweep records its close a moment after the row's `resolved_at`, which `given` carries.
fn explain_automatic(events: &mut [IncidentEvent], given: IncidentEvent) -> bool {
    use config::meta::alerts::incidents::IncidentEventType::Resolved;
    if !matches!(&given.event_type, Resolved { cause, note, .. } if cause.is_some() || note.is_some())
    {
        return false;
    }
    let automatic = events.iter_mut().find(|event| {
        event.timestamp >= given.timestamp
            && matches!(
                &event.event_type,
                Resolved { user_id, cause: None, note: None, .. }
                    if user_id.as_deref().is_none_or(|user| user == SYSTEM_USER_EMAIL)
            )
    });
    let Some(automatic) = automatic else {
        return false;
    };
    automatic.event_type = given.event_type;
    true
}

/// Row lock so concurrent rewrites cannot drop each other's event; SQLite has no `FOR UPDATE`.
fn locked_row<C: ConnectionTrait>(
    txn: &C,
    org_id: &str,
    incident_id: &str,
) -> Select<incident_events::Entity> {
    let query = incident_events::Entity::find()
        .filter(incident_events::Column::OrgId.eq(org_id))
        .filter(incident_events::Column::IncidentId.eq(incident_id));
    if txn.get_database_backend() == sea_orm::DatabaseBackend::Sqlite {
        query
    } else {
        query.lock(LockType::Update)
    }
}

/// Adds the firing to the locked timeline `row`; `true` when a manual reopen awaited it.
async fn push_alert_row<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    incident_id: &str,
    row: Option<incident_events::Model>,
    (alert_id, alert_name, triggered_at): (&str, &str, i64),
) -> Result<bool, sea_orm::DbErr> {
    match row {
        Some(model) => {
            let mut events = decode_events(org_id, incident_id, &model.events);
            let waited = config::meta::alerts::incidents::manual_reopen_awaits_firing(&events);
            config::meta::alerts::incidents::push_alert_event(
                &mut events,
                alert_id,
                alert_name,
                triggered_at,
            );
            let events_json = encode_events(&events)?;

            let mut active: incident_events::ActiveModel = model.into();
            active.events = Set(events_json);
            active.update(conn).await?;
            Ok(waited)
        }
        None => {
            let events = vec![IncidentEvent::alert(alert_id, alert_name, triggered_at)];
            let model = incident_events::ActiveModel {
                org_id: Set(org_id.to_string()),
                incident_id: Set(incident_id.to_string()),
                events: Set(encode_events(&events)?),
            };
            model.insert(conn).await?;
            Ok(false)
        }
    }
}

pub async fn record_alert(
    org_id: &str,
    incident_id: &str,
    alert_id: &str,
    alert_name: &str,
    triggered_at: i64,
) -> Result<Option<bool>, sea_orm::DbErr> {
    let db = get_orm_client_rw().await;

    let txn = db.begin().await?;

    let row = locked_row(&txn, org_id, incident_id).one(&txn).await?;
    // A move out drops the alert's entries under this lock; a firing it already moved records none.
    if !super::alert_incidents::has_member_in(&txn, incident_id, alert_id).await? {
        txn.rollback().await?;
        return Ok(None);
    }
    let firing = (alert_id, alert_name, triggered_at);
    let waited = push_alert_row(&txn, org_id, incident_id, row, firing).await?;
    txn.commit().await?;
    Ok(Some(waited))
}

/// [record_alert] for a firing the caller's transaction just linked, so both commit together.
pub async fn record_alert_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    incident_id: &str,
    alert_id: &str,
    alert_name: &str,
    triggered_at: i64,
) -> Result<bool, sea_orm::DbErr> {
    let row = locked_row(conn, org_id, incident_id).one(conn).await?;
    let firing = (alert_id, alert_name, triggered_at);
    push_alert_row(conn, org_id, incident_id, row, firing).await
}

/// Deletes all incident event entries belonging to the given org.
pub async fn delete_by_org(org_id: &str) -> Result<(), sea_orm::DbErr> {
    use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

    let db = get_orm_client_rw().await;
    incident_events::Entity::delete_many()
        .filter(incident_events::Column::OrgId.eq(org_id))
        .exec(db)
        .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use config::meta::alerts::incidents::IncidentEventType;

    use super::*;

    /// SQLite, then a Postgres schema of its own when `ZO_META_POSTGRES_DSN` is set.
    async fn event_backends() -> Vec<(&'static str, sea_orm::DatabaseConnection, Option<String>)> {
        use sea_orm::{ConnectOptions, Database};

        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let mut out = vec![("sqlite", Database::connect(opts).await.unwrap(), None)];
        if let Some(schema) = event_schema().await {
            out.insert(
                0,
                ("postgres", schema_connection(&schema).await, Some(schema)),
            );
        }
        for (_, db, _) in &out {
            let backend = db.get_database_backend();
            let table =
                sea_orm::Schema::new(backend).create_table_from_entity(incident_events::Entity);
            db.execute(backend.build(&table)).await.unwrap();
        }
        out
    }

    /// A fresh schema on `ZO_META_POSTGRES_DSN`; the SQLite lane sets the variable empty.
    async fn event_schema() -> Option<String> {
        let dsn = std::env::var("ZO_META_POSTGRES_DSN").unwrap_or_default();
        if dsn.trim().is_empty() {
            return None;
        }
        let schema = format!("iev_test_{}", config::ider::generate().to_ascii_lowercase());
        let admin = sea_orm::Database::connect(&dsn).await.unwrap();
        let create = format!(r#"CREATE SCHEMA "{schema}""#);
        admin.execute_unprepared(&create).await.unwrap();
        Some(schema)
    }

    async fn schema_connection(schema: &str) -> sea_orm::DatabaseConnection {
        let mut options =
            sea_orm::ConnectOptions::new(std::env::var("ZO_META_POSTGRES_DSN").unwrap());
        options
            .max_connections(1)
            .set_schema_search_path(schema.to_string());
        sea_orm::Database::connect(options).await.unwrap()
    }

    async fn drop_event_schema(schema: Option<String>) {
        let Some(schema) = schema else {
            return;
        };
        let admin = sea_orm::Database::connect(std::env::var("ZO_META_POSTGRES_DSN").unwrap())
            .await
            .unwrap();
        let drop = format!(r#"DROP SCHEMA "{schema}" CASCADE"#);
        admin.execute_unprepared(&drop).await.unwrap();
        println!("postgres arm ran");
    }

    async fn resolutions(db: &sea_orm::DatabaseConnection) -> Vec<IncidentEvent> {
        let row = incident_events::Entity::find()
            .one(db)
            .await
            .unwrap()
            .unwrap();
        decode_events("demo-org", "incident", &row.events)
    }

    fn resolution_at(timestamp: i64) -> IncidentEvent {
        let mut event = IncidentEvent::resolved(None);
        event.timestamp = timestamp;
        event
    }

    #[tokio::test]
    async fn resolution_event_repair_survives_rollback_and_retries() {
        for (backend, db, schema) in event_backends().await {
            append_with(&db, "demo-org", "incident", IncidentEvent::created())
                .await
                .unwrap();
            let event = resolution_at(100);
            let interrupted = db.begin().await.unwrap();
            append_once_in(&interrupted, "demo-org", "incident", event.clone(), true)
                .await
                .unwrap();
            interrupted.rollback().await.unwrap();
            for _ in 0..2 {
                let retry = db.begin().await.unwrap();
                append_once_in(&retry, "demo-org", "incident", event.clone(), true)
                    .await
                    .unwrap();
                retry.commit().await.unwrap();
            }
            let events = resolutions(&db).await;
            assert_eq!(events.len(), 2, "{backend}");
            assert!(has_resolution(&events, 100), "{backend}");
            assert!(
                !has_resolution(&events, 101),
                "{backend}: a later resolution needs its own event"
            );
            let later = db.begin().await.unwrap();
            append_once_in(&later, "demo-org", "incident", resolution_at(101), true)
                .await
                .unwrap();
            later.commit().await.unwrap();
            assert!(has_resolution(&resolutions(&db).await, 101), "{backend}");
            drop_event_schema(schema).await;
        }
    }

    /// SQLite's write pool has one connection, so two writes there cannot overlap at all.
    #[tokio::test]
    async fn an_event_written_while_a_repair_holds_the_row_keeps_both_on_postgres() {
        let Some(schema) = event_schema().await else {
            println!("postgres arm skipped: ZO_META_POSTGRES_DSN is unset");
            return;
        };
        let (db, other) = (
            schema_connection(&schema).await,
            schema_connection(&schema).await,
        );
        let backend = db.get_database_backend();
        let table = sea_orm::Schema::new(backend).create_table_from_entity(incident_events::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        append_with(&db, "demo-org", "incident", IncidentEvent::created())
            .await
            .unwrap();
        let repair = db.begin().await.unwrap();
        append_once_in(&repair, "demo-org", "incident", resolution_at(100), true)
            .await
            .unwrap();
        let comment = IncidentEvent::comment("someone@example.com", "still looking");
        let second = append_with(&other, "demo-org", "incident", comment);
        tokio::pin!(second);
        let early = tokio::time::timeout(std::time::Duration::from_millis(500), &mut second).await;
        assert!(early.is_err(), "the second write waits on the row lock");
        repair.commit().await.unwrap();
        second.await.unwrap();
        let events = resolutions(&db).await;
        assert!(
            has_resolution(&events, 100),
            "the overlapping write kept the repair"
        );
        assert_eq!(events.len(), 3, "created, the resolution, the comment");
        let retry = db.begin().await.unwrap();
        append_once_in(&retry, "demo-org", "incident", resolution_at(100), true)
            .await
            .unwrap();
        retry.commit().await.unwrap();
        assert_eq!(resolutions(&db).await.len(), 3, "the retry records it once");
        drop_event_schema(Some(schema)).await;
    }

    #[test]
    fn test_decode_events_preserves_unknown_and_skips_non_objects() {
        let raw = serde_json::json!([
            {"timestamp": 1, "type": "Created"},
            {"timestamp": 2, "type": "some_future_event", "data": {"k": "v"}},
            "not-an-event",
            {"timestamp": 3, "type": "ai_analysis_complete"},
        ]);

        let events = decode_events("org", "inc", &raw);

        // The bare string is undecodable and dropped; everything else survives.
        assert_eq!(events.len(), 3);
        assert!(matches!(events[0].event_type, IncidentEventType::Created));
        assert!(matches!(
            events[1].event_type,
            IncidentEventType::Unknown(_)
        ));
        assert!(matches!(
            events[2].event_type,
            IncidentEventType::AIAnalysisComplete
        ));
    }

    #[test]
    fn test_decode_events_handles_non_array_and_null() {
        assert!(decode_events("org", "inc", &serde_json::Value::Null).is_empty());
        assert!(decode_events("org", "inc", &serde_json::json!({"a": 1})).is_empty());
    }

    /// A malformed *known* event is retained (not dropped), which is the whole point of the
    /// Unknown catch-all — losing it would reintroduce the data loss this guards against.
    #[test]
    fn test_decode_events_retains_malformed_known_event() {
        let raw = serde_json::json!([
            {"timestamp": 1, "type": "Created"},
            {"timestamp": 2, "type": "Comment", "data": {"user_id": 5}},
        ]);

        let events = decode_events("org", "inc", &raw);
        assert_eq!(events.len(), 2, "malformed known event must be retained");

        let IncidentEventType::Unknown(inner) = &events[1].event_type else {
            panic!("expected malformed known event to land in Unknown");
        };
        assert!(
            IncidentEventType::is_known_tag(inner),
            "should be classified as schema drift, not forward-compat"
        );
    }

    #[test]
    fn test_reconstructed_events_are_ordered_and_use_historical_timestamps() {
        // Alerts deliberately out of order to prove sorting.
        let alerts = vec![
            ("a2".to_string(), "Disk full".to_string(), 300),
            ("a1".to_string(), "CPU high".to_string(), 200),
        ];

        let events = build_reconstructed_events(100, Some(400), alerts.into_iter());

        let timestamps: Vec<i64> = events.iter().map(|e| e.timestamp).collect();
        assert_eq!(
            timestamps,
            vec![100, 200, 300, 400],
            "events must be chronological using stored timestamps, not now()"
        );
        assert!(matches!(events[0].event_type, IncidentEventType::Created));
        assert!(matches!(
            events[3].event_type,
            IncidentEventType::Resolved { user_id: None, .. }
        ));

        match &events[1].event_type {
            IncidentEventType::Alert {
                alert_id,
                count,
                first_at,
                last_at,
                ..
            } => {
                assert_eq!(alert_id, "a1");
                assert_eq!(*count, 1);
                assert_eq!((*first_at, *last_at), (200, 200));
            }
            other => panic!("expected Alert, got {other:?}"),
        }
    }

    /// `Created` must open the timeline even when an alert fired before the incident row
    /// was written. Uses the real timestamps from a local incident, where the triggering
    /// alert preceded `created_at` by ~464ms; sorting purely by timestamp put `Alert` first.
    #[test]
    fn test_reconstructed_created_is_first_despite_earlier_alert() {
        let created_at = 1_784_737_392_883_003;
        let alerts = vec![
            (
                "a1".to_string(),
                "payment_gateway_errors".to_string(),
                1_784_737_392_419_417, // fired BEFORE created_at
            ),
            (
                "a1".to_string(),
                "payment_gateway_errors".to_string(),
                1_784_737_442_419_840,
            ),
        ];

        let events =
            build_reconstructed_events(created_at, Some(1_785_020_636_649_257), alerts.into_iter());

        assert!(
            matches!(events[0].event_type, IncidentEventType::Created),
            "Created must anchor the timeline, got {:?}",
            events[0].event_type
        );
        assert!(matches!(
            events.last().unwrap().event_type,
            IncidentEventType::Resolved { .. }
        ));
        // Everything after Created stays in true chronological order.
        let rest: Vec<i64> = events[1..].iter().map(|e| e.timestamp).collect();
        let mut sorted = rest.clone();
        sorted.sort();
        assert_eq!(rest, sorted, "non-Created events must remain chronological");
    }

    #[test]
    fn test_reconstructed_events_unresolved_incident_has_no_resolved_event() {
        let events = build_reconstructed_events(100, None, std::iter::empty());
        assert_eq!(events.len(), 1);
        assert!(matches!(events[0].event_type, IncidentEventType::Created));
    }

    /// The rebuilt timeline must survive the same encode/decode cycle as a real one.
    #[test]
    fn test_reconstructed_events_roundtrip() {
        let events = build_reconstructed_events(
            10,
            Some(30),
            vec![("a1".to_string(), "n".to_string(), 20)].into_iter(),
        );
        let encoded = encode_events(&events).unwrap();
        let decoded = decode_events("org", "inc", &encoded);
        assert_eq!(decoded.len(), 3);
        assert!(
            !decoded
                .iter()
                .any(|e| matches!(e.event_type, IncidentEventType::Unknown(_))),
            "reconstructed events must decode as known types"
        );
    }

    #[test]
    fn a_rebuilt_close_names_the_person_the_row_recorded_with_the_cause_and_note() {
        let mut events = build_reconstructed_events(10, Some(30), std::iter::empty());
        let resolution = Resolution {
            by: "ana@example.com".to_string(),
            cause: Some(ResolutionCause::NoisyThreshold),
            note: Some("Raised it".to_string()),
        };
        name_closer(&mut events, &resolution);
        assert!(matches!(events[0].event_type, IncidentEventType::Created));
        assert_eq!(events[1].timestamp, 30);
        let IncidentEventType::Resolved {
            user_id,
            cause,
            note,
            ..
        } = &events[1].event_type
        else {
            panic!("expected Resolved, got {:?}", events[1].event_type);
        };
        assert_eq!(user_id.as_deref(), Some("ana@example.com"));
        assert_eq!(*cause, resolution.cause);
        assert_eq!(*note, resolution.note);
    }

    #[test]
    fn a_later_cause_goes_on_the_automatic_close_recorded_just_after_the_row() {
        let close = |at: i64, by: Option<&str>| {
            let mut event = IncidentEvent::resolved(by.map(str::to_string));
            event.timestamp = at;
            event
        };
        let given = |at: i64| {
            let mut event = IncidentEvent::resolved_with(&Resolution {
                by: "ana@example.com".to_string(),
                cause: Some(ResolutionCause::NoisyThreshold),
                note: None,
            });
            event.timestamp = at;
            event
        };
        let causes = |events: &[IncidentEvent]| -> Vec<bool> {
            let explained = |event: &IncidentEvent| matches!(&event.event_type, IncidentEventType::Resolved { cause, .. } if cause.is_some());
            events.iter().map(explained).collect()
        };

        let mut events = vec![close(10, None), close(35, None)];
        assert!(explain_automatic(&mut events, given(30)));
        assert_eq!(causes(&events), [false, true]);
        assert_eq!(events[1].timestamp, 35);
        assert!(!explain_automatic(&mut events, given(30)));

        let mut by_person = vec![close(35, Some("bo@example.com"))];
        assert!(!explain_automatic(&mut by_person, given(30)));
    }

    #[test]
    fn a_status_update_counts_as_a_persons_comment_and_a_system_comment_does_not() {
        use config::meta::alerts::incidents::IncidentStatus;
        let update = IncidentEvent::status_update("ana", "On it", IncidentStatus::Open, None);
        for (event, counts) in [
            (update, true),
            (IncidentEvent::comment("ana", "hi"), true),
            (IncidentEvent::comment(SYSTEM_COMMENTER, "hi"), false),
            (IncidentEvent::resolved(None), false),
        ] {
            assert_eq!(
                has_person_comment(std::slice::from_ref(&event)),
                counts,
                "{event:?}"
            );
        }
    }

    /// `append` and `append_in` write identical rows, with and without an existing row.
    #[tokio::test]
    async fn append_and_append_in_write_identical_rows() {
        use sea_orm::{ConnectOptions, Database, Schema};

        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        db.execute(
            backend.build(&Schema::new(backend).create_table_from_entity(incident_events::Entity)),
        )
        .await
        .unwrap();

        let seed = encode_events(&[IncidentEvent::created()]).unwrap();
        let read = |incident_id: &'static str| {
            let db = &db;
            async move {
                incident_events::Entity::find()
                    .filter(incident_events::Column::OrgId.eq("acme"))
                    .filter(incident_events::Column::IncidentId.eq(incident_id))
                    .one(db)
                    .await
                    .unwrap()
                    .unwrap()
                    .events
            }
        };
        for incident_id in ["inc-a", "inc-b"] {
            incident_events::ActiveModel {
                org_id: Set("acme".to_string()),
                incident_id: Set(incident_id.to_string()),
                events: Set(seed.clone()),
            }
            .insert(&db)
            .await
            .unwrap();
        }

        let event = IncidentEvent::ai_analysis_begin();
        for (via_append, via_append_in) in [("inc-a", "inc-b"), ("new-a", "new-b")] {
            append_with(&db, "acme", via_append, event.clone())
                .await
                .unwrap();
            let txn = db.begin().await.unwrap();
            append_in(&txn, "acme", via_append_in, event.clone())
                .await
                .unwrap();
            txn.commit().await.unwrap();
            assert_eq!(read(via_append).await, read(via_append_in).await);
        }
        assert_eq!(
            decode_events("acme", "inc-a", &read("inc-a").await).len(),
            2
        );
        assert_eq!(
            decode_events("acme", "new-a", &read("new-a").await).len(),
            1
        );
    }
}
