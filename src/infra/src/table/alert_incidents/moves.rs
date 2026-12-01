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

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use config::{
    ider,
    meta::{
        alerts::{
            grouping::group_key,
            housekeeping::HousekeepingKind,
            incidents::{
                IncidentEvent, IncidentEventType, IncidentLink, IncidentSeverity, InferredBy,
                LinkKind, LinkState,
            },
            merge::{MergeFix, MergeRecord},
            recovery::{RecoveryEvent, transitions::Phase},
        },
        triggers::{Trigger, TriggerModule},
    },
    utils::time::now_micros,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseBackend, DatabaseTransaction, DbErr,
    EntityTrait, QueryFilter, QueryOrder, QuerySelect, Set, Statement, TransactionTrait,
    sea_query::{Expr, LockType, OnConflict},
};

use super::{
    ArchivedIncident, FiringMove, alert_incident_alerts, alert_incidents, alert_states, get_locked,
    get_orm_client_rw, get_with, incident_recovery_checks, lock_case_endpoints, move_firings,
    oncall_responses, resolve_firings_fired_by_with, without_alert_node,
};
use crate::{
    errors::{DbError, Error},
    scheduler,
    table::{
        autoresolve_runs::{self, LifecycleStop},
        entity::{
            alert_pair_verdicts, autoresolve_runs::Model as Run, incident_links::Model as LinkRow,
        },
        incident_activity, incident_contexts, incident_events,
        incident_links::{self, MergeEpisode, MergeMoveState, PersistedMergeRecord},
        incident_membership, oncall_responses as responses,
    },
};

#[derive(Debug, thiserror::Error)]
pub enum MoveError {
    #[error("Incident not found")]
    NotFound,
    #[error("{0}")]
    Invalid(&'static str),
    #[error("Use the security case merge flow for security cases")]
    Forbidden,
    #[error("{0}")]
    Conflict(&'static str),
    #[error("Confirm merging across owner teams")]
    CrossTeam([Option<String>; 2]),
    #[error(transparent)]
    Database(#[from] Error),
}

impl From<DbErr> for MoveError {
    fn from(error: DbErr) -> Self {
        Self::Database(error.into())
    }
}

enum MergeMode<'a> {
    Case { severity: Option<&'a str> },
    Incident { confirm_cross_team: bool },
}

struct Merged {
    closed: Vec<String>,
    moved_alerts: usize,
    notified_teams: Vec<String>,
}

pub async fn lock_move_transition(
    txn: &DatabaseTransaction,
    org: &str,
    source: &str,
) -> Result<(), DbErr> {
    if txn.get_database_backend() == DatabaseBackend::Postgres {
        // Delivery can take incident row locks on another connection.
        let key = format!("incident_move|{org}|{source}");
        txn.execute(Statement::from_sql_and_values(
            DatabaseBackend::Postgres,
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            [key.into()],
        ))
        .await?;
    }
    Ok(())
}

pub async fn merge_incidents(
    org: &str,
    source: &str,
    target: &str,
    confirm_cross_team: bool,
    actor: &str,
) -> Result<(usize, Vec<String>), MoveError> {
    if target.trim().is_empty() || source == target {
        return Err(MoveError::Invalid(
            "Name a different incident to merge into",
        ));
    }
    let merged = merge_with(
        get_orm_client_rw().await,
        org,
        target,
        &[source.to_owned()],
        MergeMode::Incident { confirm_cross_team },
        actor,
    )
    .await?;
    Ok((merged.moved_alerts, merged.notified_teams))
}

pub async fn unmerge_incident(
    org: &str,
    id: &str,
    source: Option<&str>,
    actor: &str,
) -> Result<String, MoveError> {
    let txn = get_orm_client_rw().await.begin().await?;
    if source.is_some_and(|source| source.trim().is_empty() || source == id) {
        return Err(MoveError::Invalid("Name a different source incident"));
    }
    let snapshot = get_with(&txn, org, source.unwrap_or(id))
        .await?
        .ok_or(MoveError::NotFound)?;
    let target_id = match source {
        Some(_) => id.to_owned(),
        None => {
            check_archive(&snapshot)?;
            check_ops(&snapshot)?;
            snapshot
                .merged_into_id
                .ok_or(MoveError::Conflict("Incident is not merged away"))?
        }
    };
    let source_id = snapshot.id;
    let observed = incident_links::get_merge_link(&txn, org, &source_id, &target_id).await?;
    crate::race_point!("alert_incidents.s42_before_unmerge_locks");
    lock_move_transition(&txn, org, &source_id).await?;
    let mut rows = lock_case_endpoints(&txn, org, [source_id.as_str(), target_id.as_str()]).await?;
    let source = rows.remove(&source_id).ok_or(MoveError::NotFound)?;
    let target = rows.remove(&target_id).ok_or(MoveError::NotFound)?;
    check_archive(&source)?;
    check_archive(&target)?;
    check_ops(&source)?;
    check_ops(&target)?;
    check_open(&target)?;
    if source.merged_into_id.as_deref() != Some(target_id.as_str()) {
        return Err(MoveError::Conflict(
            "Incident is not merged into this target",
        ));
    }
    let link = confirmed_merge(&txn, org, &source_id, &target_id).await?;
    if snapshot.resolved_at != Some(link.created_at)
        || observed.is_none_or(|observed| {
            observed.id != link.id
                || observed.created_at != link.created_at
                || observed.state != link.state
        })
    {
        return Err(MoveError::Conflict(
            "Merge changed before it could be undone",
        ));
    }
    let stored = link
        .merge_record
        .as_deref()
        .ok_or(MoveError::Conflict("No merge record to restore"))?;
    let stored: PersistedMergeRecord = serde_json::from_str(stored).map_err(Error::from)?;
    let now = move_time(&source, &target);
    restore_firings(&txn, &source, &target, &stored).await?;
    let remaining = lock_firings(&txn, &target.id).await?;
    restore_episodes(
        &txn,
        &source.id,
        &target.id,
        stored.move_state.episodes,
        &remaining,
    )
    .await?;
    update_membership(&txn, target, &remaining, None, now).await?;
    reopen_source(&txn, source, stored.record, now).await?;
    incident_links::undo_merge_in(&txn, link, now).await?;
    let transition_id = ider::generate_ulid(now);
    record_transition(
        &txn,
        org,
        &source_id,
        &target_id,
        now,
        IncidentEventType::Unmerged {
            source: source_id.clone(),
            target: target_id.clone(),
            actor: actor.to_owned(),
            transition_id: transition_id.clone(),
        },
        &transition_id,
    )
    .await?;
    txn.commit().await?;
    Ok(source_id)
}

pub async fn split_members(
    org: &str,
    incident: &str,
    alert_ids: &[String],
    actor: &str,
    title: Option<&str>,
) -> Result<String, MoveError> {
    if let Some(title) = title {
        if title.trim().is_empty() {
            return Err(MoveError::Invalid("Title cannot be empty"));
        }
        if title.chars().count() > 255 {
            return Err(MoveError::Invalid("Title cannot exceed 255 characters"));
        }
    }
    let alerts: HashSet<_> = alert_ids.iter().map(String::as_str).collect();
    if alerts.is_empty() {
        return Err(MoveError::Invalid("Select at least one alert"));
    }
    let txn = get_orm_client_rw().await.begin().await?;
    let snapshot = get_with(&txn, org, incident)
        .await?
        .ok_or(MoveError::NotFound)?;
    crate::race_point!("alert_incidents.s42_before_move_locks");
    let source = get_locked(&txn, org, incident)
        .await?
        .ok_or(MoveError::NotFound)?;
    check_archive(&source)?;
    check_ops(&source)?;
    check_open(&source)?;
    check_revision(&snapshot, &source)?;
    let (removed, kept): (Vec<_>, Vec<_>) = lock_firings(&txn, incident)
        .await?
        .into_iter()
        .partition(|row| alerts.contains(row.alert_id.as_str()));
    if distinct_alerts(&removed).len() != alerts.len() {
        return Err(MoveError::Invalid(
            "Every selected alert must belong to the incident",
        ));
    }
    if kept.is_empty() {
        return Err(MoveError::Conflict(
            "An incident must keep at least one alert",
        ));
    }
    let opened = move_firings(&txn, &source, &removed, FiringMove::Person { actor, title }).await?;
    let topology = forget_split_alerts(&txn, &source, &alerts).await?;
    let now = now_micros().max(source.updated_at.saturating_add(1));
    record_separations(&txn, &source, &kept, &alerts, now).await?;
    update_membership(&txn, source, &kept, topology, now).await?;
    record_split(&txn, org, incident, &opened, actor, now).await?;
    txn.commit().await?;
    Ok(opened)
}

pub async fn record_incident_recovery(event: &RecoveryEvent) -> Result<Option<String>, Error> {
    let Some(source) = event.incident_id.as_deref() else {
        return Ok(None);
    };
    let org = &event.org_id;
    let txn = get_orm_client_rw().await.begin().await?;
    lock_move_transition(&txn, org, source).await?;
    let Some(first_target) = get_with(&txn, org, source)
        .await?
        .and_then(|row| row.merged_into_id)
    else {
        resolve_firings_fired_by_with(&txn, source, &event.alert_id, None, event.recovered_at)
            .await?;
        txn.commit().await?;
        return Ok(None);
    };
    let mut route = vec![source.to_owned()];
    let mut next = Some(first_target);
    while let Some(target) = next {
        if route.contains(&target) {
            return Err(Error::Message("Incident merge cycle".to_owned()));
        }
        next = get_with(&txn, org, &target)
            .await?
            .and_then(|row| row.merged_into_id);
        route.push(target);
    }

    let locked = lock_case_endpoints(&txn, org, route.iter().map(String::as_str)).await?;
    for (index, id) in route.iter().enumerate() {
        if locked
            .get(id)
            .is_none_or(|row| row.merged_into_id.as_ref() != route.get(index + 1))
        {
            return Err(Error::Message(
                "Incident merge changed during recovery".to_owned(),
            ));
        }
    }
    let target = &route[route.len() - 1];
    let keys = merged_recovery_keys(&txn, org, &route, event).await?;
    if keys.is_empty() {
        return Ok(None);
    }
    recover_move_keys(&txn, target, event, keys).await?;
    txn.commit().await?;
    Ok(Some(target.clone()))
}

pub async fn recover_unmerged_firings(event: &RecoveryEvent, source: &str) -> Result<bool, Error> {
    let Some(target) = event.incident_id.as_deref() else {
        return Ok(false);
    };
    let org = &event.org_id;
    let conn = get_orm_client_rw().await;
    if undone_merge_record(conn, org, source, target, event)
        .await?
        .is_none()
    {
        return Ok(false);
    }

    let txn = conn.begin().await?;
    let locked = lock_case_endpoints(&txn, org, [source, target]).await?;
    if locked
        .get(source)
        .is_none_or(|row| row.merged_into_id.is_some())
    {
        return Ok(false);
    }
    let Some(record) = undone_merge_record(&txn, org, source, target, event).await? else {
        return Ok(false);
    };
    let keys = firing_times(record, event);
    if keys.is_empty() {
        return Ok(false);
    }
    recover_move_keys(&txn, source, event, keys).await?;
    txn.commit().await?;
    Ok(true)
}

pub(super) async fn merge_cases_with<C: TransactionTrait>(
    conn: &C,
    org: &str,
    target: &str,
    sources: &[String],
    severity: Option<&str>,
    actor: &str,
) -> Result<Vec<String>, Error> {
    let result = merge_with(
        conn,
        org,
        target,
        sources,
        MergeMode::Case { severity },
        actor,
    )
    .await;
    match result {
        Ok(merged) => Ok(merged.closed),
        Err(MoveError::Database(error)) => Err(error),
        Err(error) => Err(Error::Message(error.to_string())),
    }
}

async fn merge_with<C: TransactionTrait>(
    conn: &C,
    org: &str,
    target: &str,
    sources: &[String],
    mode: MergeMode<'_>,
    actor: &str,
) -> Result<Merged, MoveError> {
    match mode {
        MergeMode::Case { severity } => {
            let txn = conn.begin().await?;
            let merged = merge_cases_in(&txn, org, target, sources, severity, actor).await?;
            txn.commit().await?;
            Ok(merged)
        }
        MergeMode::Incident { confirm_cross_team } => {
            let [source] = sources else {
                return Err(MoveError::Invalid("Merge one incident at a time"));
            };
            for _ in 0..2 {
                let txn = conn.begin().await?;
                if let Some(merged) =
                    merge_incident_in(&txn, org, source, target, confirm_cross_team, actor).await?
                {
                    txn.commit().await?;
                    return Ok(merged);
                }
                txn.rollback().await?;
            }
            Err(MoveError::Conflict(
                "AutoResolve run changed during the move",
            ))
        }
    }
}

async fn merge_cases_in(
    txn: &DatabaseTransaction,
    org: &str,
    target: &str,
    sources: &[String],
    severity: Option<&str>,
    actor: &str,
) -> Result<Merged, Error> {
    let missing = || Error::DbError(DbError::SeaORMError("Incident not found".to_owned()));
    let ids = std::iter::once(target).chain(sources.iter().map(String::as_str));
    let mut rows = lock_case_endpoints(txn, org, ids).await?;
    let into = rows.get(target).cloned().ok_or_else(missing)?;
    ArchivedIncident::check(&into)?;
    if into.status == "resolved" {
        return Err(Error::DbError(DbError::SeaORMError(
            "Reopen the target case before merging into it".to_owned(),
        )));
    }
    let now = now_micros();
    let (mut first, mut last) = (into.first_alert_at, into.last_alert_at);
    let mut historical = into.historical;
    let mut count = into.alert_count;
    let mut closed = Vec::new();
    for source in sources {
        let from = rows.remove(source).ok_or_else(missing)?;
        ArchivedIncident::check(&from)?;
        let firings = lock_firings(txn, source).await?;
        let inserted = copy_firings(txn, target, &firings).await?;
        // Entity cases can each count the same firing even though the target stores one row.
        count += (inserted.len() as i32).max(from.alert_count);
        delete_firings(txn, source).await?;
        first = first.min(from.first_alert_at);
        last = last.max(from.last_alert_at);
        historical = historical && from.historical;
        let was_open = from.status != "resolved";
        let epoch = from.lifecycle_epoch;
        let mut emptied = alert_incidents::ActiveModel::from(from);
        emptied.alert_count = Set(0);
        emptied.updated_at = Set(now);
        if was_open {
            mark_resolved(&mut emptied, actor, now, epoch);
            closed.push(source.clone());
        }
        let emptied = emptied.update(txn).await?;
        rows.insert(emptied.id.clone(), emptied);
    }
    let mut active = alert_incidents::ActiveModel::from(into);
    active.alert_count = Set(count);
    active.first_alert_at = Set(first);
    active.last_alert_at = Set(last);
    active.historical = Set(historical);
    if let Some(severity) = severity {
        active.severity = Set(severity.to_owned());
    }
    active.updated_at = Set(now);
    active.update(txn).await?;
    Ok(Merged {
        closed,
        moved_alerts: 0,
        notified_teams: Vec::new(),
    })
}

async fn merge_incident_in(
    txn: &DatabaseTransaction,
    org: &str,
    source_id: &str,
    target_id: &str,
    confirm_cross_team: bool,
    actor: &str,
) -> Result<Option<Merged>, MoveError> {
    lock_move_transition(txn, org, source_id).await?;
    let v2 = incident_activity::enabled();
    // The source run must be locked before either incident to match hand-out and recording.
    let locked_run = if v2 {
        lock_merge_run(txn, org, source_id, target_id).await?
    } else {
        None
    };
    let (source, target) = lock_merge_pair(txn, org, source_id, target_id).await?;
    let live = if v2 {
        autoresolve_runs::live_for_incident_with(txn, org, source_id).await?
    } else {
        None
    };
    if live
        .as_ref()
        .is_some_and(|live| locked_run.as_ref().is_none_or(|run| run.id != live.id))
    {
        return Ok(None);
    }
    if source.owner_team_id != target.owner_team_id && !confirm_cross_team {
        return Err(MoveError::CrossTeam([
            source.owner_team_id,
            target.owner_team_id,
        ]));
    }
    let now = move_time(&source, &target);
    let mut survivor = merged_survivor(&source, &target, now);
    let transition_id = ider::generate_ulid(now);
    let fix = merge_fix_in(txn, &source, &target, &mut survivor, &transition_id, now).await?;
    if let Some(run) = live {
        merge_run_in(txn, &run, &source, &target, &mut survivor, now).await?;
    }
    let firings = lock_firings(txn, source_id).await?;
    let inserted_rows = copy_firings(txn, target_id, &firings).await?;
    delete_firings(txn, source_id).await?;
    let alerts = distinct_alerts(&firings);
    let moved_alerts = alerts.len();
    let episodes = merge_episodes(txn, source_id, target_id, alerts).await?;
    let overlapping_firings = overlap(&firings, &inserted_rows);
    let overlapping_target_recoveries =
        target_recoveries(txn, target_id, &overlapping_firings).await?;
    survivor.alert_count = Set(target.alert_count + inserted_rows.len() as i32);
    survivor.update(txn).await?;
    let pages = responses::open_pages(responses::pages_held_by_incident(org, source_id))
        .select_only()
        .columns([
            oncall_responses::Column::Id,
            oncall_responses::Column::TeamId,
        ])
        .order_by_asc(oncall_responses::Column::Id)
        .into_tuple::<(String, Option<String>)>()
        .all(txn)
        .await?;
    let (source_oncall_response_ids, page_teams): (Vec<_>, Vec<_>) = pages.into_iter().unzip();
    let notified_teams: Vec<_> = page_teams
        .into_iter()
        .flatten()
        .chain(source.owner_team_id.iter().cloned())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let record = MergeRecord {
        firing_keys: firings
            .into_iter()
            .map(|row| (row.alert_id, row.alert_fired_at))
            .collect(),
        inserted_rows,
        source_owner_team_id: source.owner_team_id.clone(),
        source_severity: source.severity.clone(),
        source_oncall_response_ids,
        notified_teams: notified_teams.clone(),
        fix,
        at: now,
        actor: actor.to_owned(),
    };
    let stored = PersistedMergeRecord {
        record,
        move_state: MergeMoveState {
            episodes,
            overlapping_firings,
            overlapping_target_recoveries,
        },
    };
    incident_links::record_merge_in(txn, org, source_id, target_id, &stored).await?;
    close_merged_source(txn, source, target_id, actor, now).await?;
    record_transition(
        txn,
        org,
        source_id,
        target_id,
        now,
        IncidentEventType::Merged {
            source: source_id.to_owned(),
            target: target_id.to_owned(),
            actor: actor.to_owned(),
            transition_id: transition_id.clone(),
        },
        &transition_id,
    )
    .await?;
    Ok(Some(Merged {
        closed: vec![source_id.to_owned()],
        moved_alerts,
        notified_teams,
    }))
}

async fn lock_merge_run(
    txn: &DatabaseTransaction,
    org: &str,
    source: &str,
    target: &str,
) -> Result<Option<Run>, MoveError> {
    let mut ids = [source, target];
    ids.sort_unstable();
    for id in ids {
        autoresolve_runs::lock_incident_run_slot(txn, org, id).await?;
    }
    let Some(live) = autoresolve_runs::live_for_incident_with(txn, org, source).await? else {
        return Ok(None);
    };
    Ok(autoresolve_runs::locked(txn, org, &live.id).await?)
}

async fn merge_run_in(
    txn: &DatabaseTransaction,
    run: &Run,
    source: &alert_incidents::Model,
    target: &alert_incidents::Model,
    survivor: &mut alert_incidents::ActiveModel,
    now: i64,
) -> Result<(), MoveError> {
    if target.fix_attempt_id.is_none()
        && autoresolve_runs::live_for_incident_with(txn, &run.org, &target.id)
            .await?
            .is_none()
    {
        // A source approval must mismatch the target epoch even when both started at zero.
        survivor.lifecycle_epoch = Set(source.lifecycle_epoch.max(target.lifecycle_epoch) + 1);
        autoresolve_runs::move_incident_in(txn, run, &target.id, now).await?;
    } else {
        let label = target
            .number
            .map_or_else(|| target.id.clone(), |number| format!("INC-{number}"));
        autoresolve_runs::stop_for_lifecycle_in(txn, run, LifecycleStop::Merged(label), now)
            .await?;
    }
    Ok(())
}

async fn lock_merge_pair(
    txn: &DatabaseTransaction,
    org: &str,
    source: &str,
    target: &str,
) -> Result<(alert_incidents::Model, alert_incidents::Model), MoveError> {
    let (first, second) = if source < target {
        (source, target)
    } else {
        (target, source)
    };
    let first_snapshot = get_with(txn, org, first)
        .await?
        .ok_or(MoveError::NotFound)?;
    let second_snapshot = get_with(txn, org, second)
        .await?
        .ok_or(MoveError::NotFound)?;
    crate::race_point!("alert_incidents.s42_before_move_locks");
    let left = get_locked(txn, org, first)
        .await?
        .ok_or(MoveError::NotFound)?;
    crate::race_point!("alert_incidents.s42_after_first_merge_lock");
    let right = get_locked(txn, org, second)
        .await?
        .ok_or(MoveError::NotFound)?;
    check_archive(&left)?;
    check_archive(&right)?;
    check_ops(&left)?;
    check_ops(&right)?;
    check_open(&left)?;
    check_open(&right)?;
    check_revision(&first_snapshot, &left)?;
    check_revision(&second_snapshot, &right)?;
    Ok(if source == first {
        (left, right)
    } else {
        (right, left)
    })
}

fn check_revision(
    snapshot: &alert_incidents::Model,
    locked: &alert_incidents::Model,
) -> Result<(), MoveError> {
    if snapshot.updated_at != locked.updated_at {
        return Err(MoveError::Conflict("Incident changed during the move"));
    }
    Ok(())
}

async fn confirmed_merge(
    txn: &DatabaseTransaction,
    org: &str,
    source: &str,
    target: &str,
) -> Result<LinkRow, MoveError> {
    incident_links::get_merge_link(txn, org, source, target)
        .await?
        .filter(|link| link.state == LinkState::Confirmed.as_str())
        .ok_or(MoveError::Conflict("No confirmed merge to undo"))
}

async fn merged_recovery_keys(
    txn: &DatabaseTransaction,
    org: &str,
    route: &[String],
    event: &RecoveryEvent,
) -> Result<HashSet<i64>, Error> {
    let mut keys = HashSet::new();
    for (index, pair) in route.windows(2).enumerate() {
        let Some(record) = incident_links::get_merge_link(txn, org, &pair[0], &pair[1])
            .await?
            .filter(|link| link.state == LinkState::Confirmed.as_str())
            .and_then(|link| link.merge_record)
        else {
            return Ok(HashSet::new());
        };
        let record: MergeRecord = serde_json::from_str(&record)?;
        let moved = firing_times(record, event);
        if index == 0 {
            keys = moved;
        } else {
            keys.retain(|at| moved.contains(at));
        }
    }
    Ok(keys)
}

async fn undone_merge_record(
    conn: &impl ConnectionTrait,
    org: &str,
    source: &str,
    target: &str,
    event: &RecoveryEvent,
) -> Result<Option<MergeRecord>, Error> {
    let Some(body) = incident_links::get_merge_link(conn, org, source, target)
        .await?
        .filter(|link| link.state == LinkState::Undone.as_str())
        .and_then(|link| link.merge_record)
    else {
        return Ok(None);
    };
    let stored: PersistedMergeRecord = serde_json::from_str(&body)?;
    Ok(stored
        .move_state
        .episodes
        .iter()
        .any(|episode| {
            episode.alert_id == event.alert_id
                && episode.group_key == event.group_key
                && episode.episode_id == event.episode_id
        })
        .then_some(stored.record))
}

fn firing_times(record: MergeRecord, event: &RecoveryEvent) -> HashSet<i64> {
    record
        .firing_keys
        .into_iter()
        .filter(|(id, at)| id == &event.alert_id && *at <= event.recovered_at)
        .map(|(_, at)| at)
        .collect()
}

async fn recover_move_keys(
    txn: &DatabaseTransaction,
    incident: &str,
    event: &RecoveryEvent,
    keys: HashSet<i64>,
) -> Result<(), DbErr> {
    use alert_incident_alerts::{Column as Col, Entity};
    Entity::update_many()
        .col_expr(Col::ResolvedAt, Expr::value(event.recovered_at))
        .filter(Col::IncidentId.eq(incident))
        .filter(Col::AlertId.eq(&event.alert_id))
        .filter(Col::AlertFiredAt.is_in(keys))
        .filter(Col::ResolvedAt.is_null())
        .exec(txn)
        .await?;
    Ok(())
}

fn check_archive(row: &alert_incidents::Model) -> Result<(), MoveError> {
    if row.archived_at.is_some() {
        return Err(MoveError::Conflict(
            "Restore the archived incident before moving alerts",
        ));
    }
    Ok(())
}

fn check_open(row: &alert_incidents::Model) -> Result<(), MoveError> {
    match incident_recovery_checks::phase(row) {
        Phase::Open | Phase::Mitigated => Ok(()),
        Phase::Resolved => Err(MoveError::Conflict("Incident is resolved")),
        Phase::MergedAway => Err(MoveError::Conflict("Incident is merged away")),
    }
}

fn check_ops(row: &alert_incidents::Model) -> Result<(), MoveError> {
    if row.security_case {
        return Err(MoveError::Forbidden);
    }
    Ok(())
}

fn move_time(source: &alert_incidents::Model, target: &alert_incidents::Model) -> i64 {
    now_micros().max(source.updated_at.max(target.updated_at).saturating_add(1))
}

fn distinct_alerts(firings: &[alert_incident_alerts::Model]) -> HashSet<&str> {
    firings.iter().map(|row| row.alert_id.as_str()).collect()
}

async fn lock_firings(
    txn: &DatabaseTransaction,
    incident: &str,
) -> Result<Vec<alert_incident_alerts::Model>, DbErr> {
    use alert_incident_alerts::Column as Col;
    alert_incident_alerts::Entity::find()
        .filter(Col::IncidentId.eq(incident))
        .order_by_asc(Col::AlertId)
        .order_by_asc(Col::AlertFiredAt)
        .lock(LockType::Update)
        .all(txn)
        .await
}

async fn copy_firings(
    txn: &DatabaseTransaction,
    target: &str,
    firings: &[alert_incident_alerts::Model],
) -> Result<Vec<(String, String, i64)>, DbErr> {
    use alert_incident_alerts::Column as Col;
    let mut inserted = Vec::new();
    for row in firings {
        let active = alert_incident_alerts::ActiveModel {
            incident_id: Set(target.to_owned()),
            ..row.clone().into()
        };
        let written = alert_incident_alerts::Entity::insert(active)
            .on_conflict(
                OnConflict::columns([Col::IncidentId, Col::AlertId, Col::AlertFiredAt])
                    .do_nothing()
                    .to_owned(),
            )
            .exec_without_returning(txn)
            .await?;
        if written > 0 {
            inserted.push((target.to_owned(), row.alert_id.clone(), row.alert_fired_at));
        }
    }
    Ok(inserted)
}

async fn delete_firings(txn: &DatabaseTransaction, incident: &str) -> Result<(), DbErr> {
    use alert_incident_alerts::Column as Col;
    alert_incident_alerts::Entity::delete_many()
        .filter(Col::IncidentId.eq(incident))
        .exec(txn)
        .await?;
    Ok(())
}

fn merged_survivor(
    source: &alert_incidents::Model,
    target: &alert_incidents::Model,
    now: i64,
) -> alert_incidents::ActiveModel {
    let mut active = alert_incidents::ActiveModel::from(target.clone());
    if let Ok(severity) = source.severity.parse::<IncidentSeverity>()
        && target
            .severity
            .parse::<IncidentSeverity>()
            .map_or(true, |to| (severity as u8) < (to as u8))
    {
        active.severity = Set(severity.to_string());
    }
    active.first_alert_at = Set(source.first_alert_at.min(target.first_alert_at));
    active.last_alert_at = Set(source.last_alert_at.max(target.last_alert_at));
    active.historical = Set(source.historical && target.historical);
    active.updated_at = Set(now);
    active
}

fn mark_resolved(active: &mut alert_incidents::ActiveModel, actor: &str, now: i64, epoch: i64) {
    active.status = Set("resolved".to_owned());
    active.lifecycle_epoch = Set(epoch + 1);
    active.resolved_at = Set(Some(now));
    active.resolved_by = Set(Some(actor.to_owned()));
    active.muted_by_downtime_id = Set(None);
}

async fn close_merged_source(
    txn: &DatabaseTransaction,
    source: alert_incidents::Model,
    target: &str,
    actor: &str,
    now: i64,
) -> Result<(), DbErr> {
    let epoch = source.lifecycle_epoch;
    let mut emptied = alert_incidents::ActiveModel::from(source);
    mark_resolved(&mut emptied, actor, now, epoch);
    emptied.alert_count = Set(0);
    emptied.merged_into_id = Set(Some(target.to_owned()));
    emptied.fix_attempt_id = Set(None);
    emptied.fix_applied_at = Set(None);
    emptied.fix_applied_by = Set(None);
    emptied.recovery_due_at = Set(None);
    emptied.not_recovering_at = Set(None);
    emptied.updated_at = Set(now);
    emptied.update(txn).await?;
    Ok(())
}

async fn merge_fix_in(
    txn: &DatabaseTransaction,
    source: &alert_incidents::Model,
    target: &alert_incidents::Model,
    survivor: &mut alert_incidents::ActiveModel,
    transition: &str,
    now: i64,
) -> Result<MergeFix, DbErr> {
    let Some(attempt) = &source.fix_attempt_id else {
        return Ok(MergeFix::None);
    };
    if let Some(target_attempt) = &target.fix_attempt_id {
        incident_recovery_checks::cancel_merge_in(txn, source, attempt, now).await?;
        append_both(
            txn,
            &source.org_id,
            &source.id,
            &target.id,
            now,
            IncidentEventType::FixSuperseded {
                attempt_id: target_attempt.clone(),
                superseded_attempt_id: attempt.clone(),
                transition_id: Some(transition.to_owned()),
            },
        )
        .await?;
        return Ok(MergeFix::Cancelled);
    }
    incident_recovery_checks::move_merge_in(txn, source, &target.id, attempt, now).await?;
    let events = incident_events::get_with(txn, &source.org_id, &source.id).await?;
    if let Some(event) = events.into_iter().rev().find(|event| {
        matches!(&event.event_type, IncidentEventType::FixApplied { attempt_id, .. } if attempt_id == attempt)
    }) {
        incident_events::copy_history_in(txn, &target.org_id, &target.id, event).await?;
    }
    survivor.fix_attempt_id = Set(Some(attempt.clone()));
    survivor.fix_applied_at = Set(source.fix_applied_at);
    survivor.fix_applied_by = Set(source.fix_applied_by.clone());
    survivor.recovery_due_at = Set(source.recovery_due_at);
    survivor.not_recovering_at = Set(source.not_recovering_at);
    if source.mitigated_at > target.mitigated_at {
        survivor.mitigated_at = Set(source.mitigated_at);
        survivor.recovered_at = Set(source.recovered_at);
        survivor.impact_end_at = Set(target.impact_end_at.or(source.impact_end_at));
    }
    Ok(MergeFix::Moved)
}

fn overlap(
    firings: &[alert_incident_alerts::Model],
    inserted: &[(String, String, i64)],
) -> Vec<alert_incident_alerts::Model> {
    if inserted.len() == firings.len() {
        return Vec::new();
    }
    let inserted: HashSet<_> = inserted
        .iter()
        .map(|(_, id, at)| (id.as_str(), *at))
        .collect();
    firings
        .iter()
        .filter(|row| !inserted.contains(&(row.alert_id.as_str(), row.alert_fired_at)))
        .cloned()
        .collect()
}

async fn target_recoveries(
    txn: &DatabaseTransaction,
    target: &str,
    overlap: &[alert_incident_alerts::Model],
) -> Result<Vec<(String, i64, Option<i64>)>, DbErr> {
    if overlap.is_empty() {
        return Ok(Vec::new());
    }
    let keys: HashSet<_> = overlap
        .iter()
        .map(|row| (row.alert_id.as_str(), row.alert_fired_at))
        .collect();
    Ok(lock_firings(txn, target)
        .await?
        .into_iter()
        .filter(|row| keys.contains(&(row.alert_id.as_str(), row.alert_fired_at)))
        .map(|row| (row.alert_id, row.alert_fired_at, row.resolved_at))
        .collect())
}

async fn merge_episodes(
    txn: &DatabaseTransaction,
    source: &str,
    target: &str,
    alerts: HashSet<&str>,
) -> Result<Vec<MergeEpisode>, DbErr> {
    use alert_states::{Column as Col, Entity};

    if alerts.is_empty() {
        return Ok(Vec::new());
    }
    let states = Entity::update_many()
        .col_expr(Col::EpisodeIncidentId, Expr::value(target))
        .filter(Col::AlertId.is_in(alerts))
        .filter(Col::EpisodeIncidentId.eq(source))
        .filter(Col::EpisodeId.is_not_null())
        .exec_with_returning(txn)
        .await?;
    Ok(states
        .into_iter()
        .filter_map(|row| {
            Some(MergeEpisode {
                alert_id: row.alert_id,
                group_key: row.group_key,
                episode_id: row.episode_id?,
            })
        })
        .collect())
}

async fn restore_episodes(
    txn: &DatabaseTransaction,
    source: &str,
    target: &str,
    episodes: Vec<MergeEpisode>,
    remaining: &[alert_incident_alerts::Model],
) -> Result<(), DbErr> {
    use alert_states::{Column as Col, Entity};

    for episode in episodes {
        let Some(state) = Entity::find_by_id((episode.alert_id, episode.group_key))
            .filter(Col::EpisodeId.eq(episode.episode_id))
            .filter(Col::EpisodeIncidentId.eq(target))
            .lock(LockType::Update)
            .one(txn)
            .await?
        else {
            continue;
        };
        if remaining.iter().any(|row| firing_in_episode(row, &state)) {
            continue;
        }
        Entity::update_many()
            .col_expr(Col::EpisodeIncidentId, Expr::value(source))
            .filter(Col::AlertId.eq(state.alert_id))
            .filter(Col::GroupKey.eq(state.group_key))
            .exec(txn)
            .await?;
    }
    Ok(())
}

fn firing_in_episode(row: &alert_incident_alerts::Model, state: &alert_states::Model) -> bool {
    if row.alert_id != state.alert_id
        || state
            .episode_opened_at
            .is_some_and(|at| row.alert_fired_at < at)
    {
        return false;
    }
    state.group_key.is_empty()
        || row
            .labels
            .as_deref()
            .and_then(|raw| serde_json::from_str::<BTreeMap<String, String>>(raw).ok())
            .is_none_or(|labels| group_key(&labels) == state.group_key)
}

async fn restore_firings(
    txn: &DatabaseTransaction,
    source: &alert_incidents::Model,
    target: &alert_incidents::Model,
    stored: &PersistedMergeRecord,
) -> Result<(), MoveError> {
    use alert_incident_alerts::{Column as Col, Entity};

    let record = &stored.record;
    let keys: HashSet<_> = record
        .firing_keys
        .iter()
        .map(|(id, at)| (id.as_str(), *at))
        .collect();
    let mut missing: HashSet<(String, i64)> =
        keys.iter().map(|(id, at)| (id.to_string(), *at)).collect();
    let target_rows = lock_firings(txn, &target.id).await?;
    // A shared key kept the target's original row, so its columns cannot restore the source.
    let mut restored: Vec<_> = stored
        .move_state
        .overlapping_firings
        .iter()
        .filter(|row| missing.remove(&(row.alert_id.clone(), row.alert_fired_at)))
        .cloned()
        .collect();
    retain_overlap_recoveries(&mut restored, &target_rows, &stored.move_state);
    restored.extend(
        target_rows
            .into_iter()
            .filter(|row| missing.remove(&(row.alert_id.clone(), row.alert_fired_at))),
    );
    if !missing.is_empty() {
        return Err(MoveError::Conflict(
            "A merged firing is no longer on the target",
        ));
    }
    let inserted = copy_firings(txn, &source.id, &restored).await?;
    if inserted.len() != restored.len() {
        return Err(MoveError::Conflict(
            "A merged firing already exists on the source",
        ));
    }
    for (incident, alert, at) in &record.inserted_rows {
        if incident != &target.id || !keys.contains(&(alert.as_str(), *at)) {
            return Err(MoveError::Conflict(
                "Merge record does not match the target",
            ));
        }
        Entity::delete_many()
            .filter(Col::IncidentId.eq(incident))
            .filter(Col::AlertId.eq(alert))
            .filter(Col::AlertFiredAt.eq(*at))
            .exec(txn)
            .await?;
    }
    Ok(())
}

fn retain_overlap_recoveries(
    restored: &mut [alert_incident_alerts::Model],
    target_rows: &[alert_incident_alerts::Model],
    move_state: &MergeMoveState,
) {
    if move_state.overlapping_target_recoveries.is_empty() {
        return;
    }
    let current: HashMap<_, _> = target_rows
        .iter()
        .map(|row| ((row.alert_id.as_str(), row.alert_fired_at), row.resolved_at))
        .collect();
    let baseline: HashMap<_, _> = move_state
        .overlapping_target_recoveries
        .iter()
        .map(|(alert, at, recovered)| ((alert.as_str(), *at), *recovered))
        .collect();
    for row in restored {
        let key = (row.alert_id.as_str(), row.alert_fired_at);
        if row.resolved_at.is_none() && baseline.get(&key) == Some(&None) {
            row.resolved_at = current.get(&key).copied().flatten();
        }
    }
}

async fn reopen_source(
    txn: &DatabaseTransaction,
    source: alert_incidents::Model,
    record: MergeRecord,
    now: i64,
) -> Result<(), Error> {
    let reopen_count = source.reopen_count + 1;
    let epoch = source.lifecycle_epoch + 1;
    let mut active = alert_incidents::ActiveModel::from(source);
    active.status = Set("open".to_owned());
    active.lifecycle_epoch = Set(epoch);
    active.merged_into_id = Set(None);
    active.resolved_by = Set(None);
    active.resolved_at = Set(None);
    active.acknowledged_at = Set(None);
    active.acknowledged_by = Set(None);
    active.mitigated_at = Set(None);
    active.recovered_at = Set(None);
    active.impact_end_at = Set(None);
    active.owner_team_id = Set(record.source_owner_team_id);
    active.severity = Set(record.source_severity);
    active.reopen_count = Set(reopen_count);
    active.alert_count = Set(record.firing_keys.len() as i32);
    active.updated_at = Set(now);
    active.update(txn).await?;
    Ok(())
}

async fn update_membership(
    txn: &DatabaseTransaction,
    row: alert_incidents::Model,
    firings: &[alert_incident_alerts::Model],
    topology: Option<serde_json::Value>,
    now: i64,
) -> Result<(), DbErr> {
    let declared = incident_contexts::declared(txn, &row.org_id, &row.id)
        .await?
        .map(|context| context.created_at);
    let first = firings
        .iter()
        .map(|l| l.alert_fired_at)
        .chain(declared)
        .min();
    let last = firings
        .iter()
        .map(|l| l.alert_fired_at)
        .chain(declared)
        .max();
    let first = first.unwrap_or(row.first_alert_at);
    let last = last.unwrap_or(row.last_alert_at);
    let mut active = alert_incidents::ActiveModel::from(row);
    active.first_alert_at = Set(first);
    active.last_alert_at = Set(last);
    active.alert_count = Set(firings.len() as i32);
    active.updated_at = Set(now);
    if let Some(topology) = topology {
        active.topology_context = Set(Some(topology));
    }
    active.update(txn).await?;
    Ok(())
}

async fn record_separations(
    txn: &DatabaseTransaction,
    source: &alert_incidents::Model,
    kept: &[alert_incident_alerts::Model],
    moved: &HashSet<&str>,
    now: i64,
) -> Result<(), Error> {
    if incident_contexts::has_declared(txn, &source.org_id, &source.id).await? {
        return Ok(());
    }
    let Some(opener) = kept
        .iter()
        .min_by_key(|row| (row.alert_fired_at, &row.alert_id))
    else {
        return Ok(());
    };
    for alert in moved.iter().copied().collect::<BTreeSet<_>>() {
        let (alert_a, alert_b) = incident_membership::pair_key(&opener.alert_id, alert);
        incident_membership::put_pair_with(
            txn,
            alert_pair_verdicts::Model {
                org_id: source.org_id.clone(),
                alert_a,
                alert_b,
                verdict: incident_membership::SEPARATE.to_owned(),
                reason: "Split by a responder".to_owned(),
                decided_by: InferredBy::Person.as_str().to_owned(),
                signal: Some(InferredBy::Person.as_str().to_owned()),
                expires_at: now + incident_membership::PAIR_MEMORY_MICROS,
            },
        )
        .await?;
    }
    Ok(())
}

async fn forget_split_alerts(
    txn: &DatabaseTransaction,
    row: &alert_incidents::Model,
    alerts: &HashSet<&str>,
) -> Result<Option<serde_json::Value>, DbErr> {
    let mut topology = row.topology_context.clone();
    for alert in alerts {
        incident_events::forget_alert_in(txn, &row.org_id, &row.id, alert).await?;
        topology = without_alert_node(topology.as_ref(), alert).or(topology);
    }
    Ok(topology)
}

async fn record_split(
    txn: &DatabaseTransaction,
    org: &str,
    source: &str,
    opened: &str,
    actor: &str,
    now: i64,
) -> Result<(), DbErr> {
    let link = IncidentLink {
        id: ider::generate(),
        org_id: org.to_owned(),
        incident_id: opened.to_owned(),
        related_incident_id: source.to_owned(),
        kind: LinkKind::SplitFrom,
        score: None,
        reasons: Vec::new(),
        merge_record: None,
        source: "human".to_owned(),
        state: LinkState::Confirmed,
        created_by: actor.to_owned(),
        created_at: now,
        updated_at: now,
        deleted_at: None,
    };
    incident_links::insert_confirmed_in(txn, link).await?;
    Ok(())
}

async fn append_both(
    txn: &DatabaseTransaction,
    org: &str,
    source: &str,
    target: &str,
    now: i64,
    event_type: IncidentEventType,
) -> Result<(), DbErr> {
    let event = IncidentEvent {
        timestamp: now,
        seq: 0,
        event_type,
    };
    incident_events::append_in(txn, org, source, event.clone()).await?;
    incident_events::append_in(txn, org, target, event).await
}

async fn record_transition(
    txn: &DatabaseTransaction,
    org: &str,
    source: &str,
    target: &str,
    now: i64,
    event: IncidentEventType,
    transition: &str,
) -> Result<(), MoveError> {
    let data = serde_json::to_string(&event).map_err(Error::from)?;
    append_both(txn, org, source, target, now, event).await?;
    let trigger = Trigger {
        org: org.to_owned(),
        module: TriggerModule::IncidentHousekeeping,
        module_key: HousekeepingKind::Notify(target.to_owned(), transition.to_owned()).key(),
        next_run_at: now,
        data,
        ..Default::default()
    };
    scheduler::push_if_missing_with(txn, &trigger).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use config::meta::autoresolve::{RunState, TriggerKind};
    use sea_orm::{DatabaseConnection, Schema};

    use super::*;
    use crate::table::{
        alert_incidents::{new_incident, tests::incidents_db},
        entity::{
            autoresolve_runs as runs, incident_activity as activity, incident_activity_cursors,
            incident_field_values, incident_links as links,
        },
    };

    async fn source(db: &DatabaseConnection) -> alert_incidents::Model {
        let mut source = new_incident(
            "acme",
            "P2",
            serde_json::json!({}),
            "AlertId",
            (100, 100),
            None,
            None,
            None,
        );
        source.lifecycle_epoch = Set(7);
        source.insert(db).await.unwrap()
    }

    async fn merge_db() -> DatabaseConnection {
        let db = incidents_db().await;
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(alert_incident_alerts::Entity),
            schema.create_table_from_entity(oncall_responses::Entity),
            schema.create_table_from_entity(links::Entity),
            schema.create_table_from_entity(activity::Entity),
            schema.create_table_from_entity(incident_activity_cursors::Entity),
            schema.create_table_from_entity(incident_field_values::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
        db.execute_unprepared(
            "CREATE UNIQUE INDEX merge_pair_kind ON incident_links (incident_id, related_incident_id, kind)",
        )
        .await
        .unwrap();
        scheduler::create_scheduled_jobs_for_test(&db)
            .await
            .unwrap();
        autoresolve_runs::create_tables_for_tests(&db)
            .await
            .unwrap();
        db
    }

    async fn run_on(db: &DatabaseConnection, row: &alert_incidents::Model) -> Run {
        let id = autoresolve_runs::new_run_id();
        autoresolve_runs::insert_with(
            db,
            autoresolve_runs::NewRun {
                id: id.clone(),
                org: row.org_id.clone(),
                region: "default".into(),
                autoresolve_id: None,
                goal: "Investigate the incident".into(),
                connection_ids: "[]".into(),
                connection_names: "{}".into(),
                trigger_kind: TriggerKind::Incident,
                trigger_context: None,
                requester: "lead".into(),
                turn_identity: "lead".into(),
                session_id: id.clone(),
                approval_channel: "screen".into(),
                turn_deadline_us: None,
                idempotency_key: id,
                incident_id: Some(row.id.clone()),
                now_us: row.created_at,
            },
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn merge_into_an_incident_with_a_live_run_declines_the_source_run() {
        let db = merge_db().await;
        let from = source(&db).await;
        let mut target: alert_incidents::ActiveModel = source(&db).await.into();
        target.number = Set(Some(42));
        let target = target.update(&db).await.unwrap();
        let source_run = run_on(&db, &from).await;
        let target_run = run_on(&db, &target).await;

        incident_activity::with_enabled(
            true,
            merge_with(
                &db,
                "acme",
                &target.id,
                std::slice::from_ref(&from.id),
                MergeMode::Incident {
                    confirm_cross_team: false,
                },
                "lead",
            ),
        )
        .await
        .unwrap();

        let declined = autoresolve_runs::get_with(&db, "acme", &source_run.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(declined.state, RunState::Declined.as_str());
        assert_eq!(
            declined.error.as_deref(),
            Some("Incident merged into INC-42")
        );
        assert_eq!(declined.incident_id.as_deref(), Some(from.id.as_str()));
        assert_eq!(
            autoresolve_runs::live_for_incident_with(&db, "acme", &target.id)
                .await
                .unwrap(),
            Some(target_run),
        );
        let events = incident_events::get_with(&db, "acme", &from.id)
            .await
            .unwrap();
        assert!(events.iter().any(|event| matches!(
            &event.event_type,
            IncidentEventType::AutoResolveEnded { run_id, state: RunState::Declined, .. }
                if run_id == &source_run.id
        )));
    }

    #[tokio::test]
    async fn clean_merge_moves_the_run_and_resets_its_verdict_cursor() {
        let db = merge_db().await;
        let from = source(&db).await;
        let target = source(&db).await;
        let mut run: runs::ActiveModel = run_on(&db, &from).await.into();
        run.verdict_incident_id = Set(Some(from.id.clone()));
        run.platform_verdict_n = Set(9);
        let before = run.update(&db).await.unwrap();

        incident_activity::with_enabled(
            true,
            merge_with(
                &db,
                "acme",
                &target.id,
                std::slice::from_ref(&from.id),
                MergeMode::Incident {
                    confirm_cross_team: false,
                },
                "lead",
            ),
        )
        .await
        .unwrap();

        assert!(
            autoresolve_runs::live_for_incident_with(&db, "acme", &from.id)
                .await
                .unwrap()
                .is_none()
        );
        let moved = autoresolve_runs::live_for_incident_with(&db, "acme", &target.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(moved.id, before.id);
        assert_eq!(moved.state, before.state);
        assert_eq!(moved.incident_id.as_deref(), Some(target.id.as_str()));
        assert_eq!(
            moved.verdict_incident_id.as_deref(),
            Some(target.id.as_str())
        );
        assert_eq!(moved.platform_verdict_n, 0);
    }

    #[tokio::test]
    async fn merge_away_bumps_the_source_epoch() {
        let db = incidents_db().await;
        let before = source(&db).await;
        let target = source(&db).await;

        let txn = db.begin().await.unwrap();
        let locked = get_locked(&txn, "acme", &before.id).await.unwrap().unwrap();
        close_merged_source(&txn, locked, &target.id, "lead", 200)
            .await
            .unwrap();
        txn.commit().await.unwrap();

        let after = get_with(&db, "acme", &before.id).await.unwrap().unwrap();
        assert_eq!(after.status, "resolved");
        assert_eq!(after.merged_into_id.as_deref(), Some(target.id.as_str()));
        assert_eq!(after.lifecycle_epoch, before.lifecycle_epoch + 1);
        assert_eq!(
            get_with(&db, "acme", &target.id).await.unwrap().unwrap(),
            target
        );
    }

    #[tokio::test]
    async fn unmerge_bumps_the_reopened_source_epoch() {
        let db = incidents_db().await;
        let opened = source(&db).await;
        let target = source(&db).await;
        let record = MergeRecord {
            firing_keys: Vec::new(),
            inserted_rows: Vec::new(),
            source_owner_team_id: None,
            source_severity: opened.severity.clone(),
            source_oncall_response_ids: Vec::new(),
            fix: MergeFix::None,
            at: 200,
            actor: "lead".to_owned(),
        };

        let txn = db.begin().await.unwrap();
        let locked = get_locked(&txn, "acme", &opened.id).await.unwrap().unwrap();
        close_merged_source(&txn, locked, &target.id, "lead", 200)
            .await
            .unwrap();
        txn.commit().await.unwrap();

        let txn = db.begin().await.unwrap();
        let before = get_locked(&txn, "acme", &opened.id).await.unwrap().unwrap();
        reopen_source(&txn, before.clone(), record, 300)
            .await
            .unwrap();
        txn.commit().await.unwrap();

        let after = get_with(&db, "acme", &opened.id).await.unwrap().unwrap();
        assert_eq!(after.status, "open");
        assert_eq!(after.merged_into_id, None);
        assert_eq!(after.lifecycle_epoch, before.lifecycle_epoch + 1);
    }
}
