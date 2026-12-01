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

use std::fmt::Display;

use common::meta::incidents_v2::recovery_settings;
use config::meta::alerts::{
    action_items::TrackerState,
    incidents::{IncidentEvent, IncidentEventType},
    rca_runs::RunState,
};
use infra::{
    db::get_orm_client_rw,
    scheduler,
    table::{
        entity::{alert_incidents, incident_action_items, incident_recovery_checks, rca_runs},
        incident_events,
    },
};
use sea_orm::{
    ColumnTrait, DatabaseConnection, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder,
    QuerySelect, QueryTrait,
};

use super::{DAY, MINUTE, ai_retry, delivery, enabled, notify};
use crate::alerts::incidents::{
    action_items::{create_tracker, propose_run},
    page_team, recovery, status_update,
};

const REPLAY_WINDOW: i64 = 2 * 60 * MINUTE;
const PAGE_SIZE: u64 = 100;

pub(in crate::alerts::incidents) async fn run(org: &str, now: i64) -> anyhow::Result<()> {
    if !enabled() {
        return Ok(());
    }
    let db = get_orm_client_rw().await;
    let cutoff = now - REPLAY_WINDOW;
    let results: [(&str, anyhow::Result<()>); 7] = [
        ("checks", reconcile_checks(db, org, now).await),
        (
            "incident effects",
            reconcile_incidents(db, org, cutoff, now).await,
        ),
        ("deliveries", delivery::reconcile(org, now).await),
        ("RCA retries", ai_retry::reconcile(org, cutoff).await),
        ("trackers", replay_trackers(db, org).await),
        (
            "RCA proposals",
            replay_proposals(db, org, cutoff, now).await,
        ),
        (
            "cleanup",
            scheduler::delete_finished_housekeeping(org, now - DAY)
                .await
                .map_err(Into::into),
        ),
    ];
    let mut failed = false;
    for (step, result) in results {
        failed |= log_failure(org, step, result);
    }
    anyhow::ensure!(
        !failed,
        "One or more incident repair steps failed for {org}"
    );
    Ok(())
}

async fn reconcile_checks(db: &DatabaseConnection, org: &str, now: i64) -> anyhow::Result<()> {
    use incident_recovery_checks::{Column, Entity};

    let settings = recovery_settings();
    let mut pages = Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(Column::OrgId.eq(org))
        .filter(Column::DeletedAt.is_null())
        .filter(Column::State.is_in(["checking", "soaking", "held"]))
        .filter(Column::IncidentId.in_subquery(live_incidents(org)))
        .order_by_asc(Column::Id)
        .into_tuple::<String>()
        .paginate(db, PAGE_SIZE);
    while let Some(ids) = pages.fetch_and_next().await? {
        for id in ids {
            log_failure(
                org,
                &id,
                recovery::triggers::reconcile(db, org, id.trim_end(), now, &settings).await,
            );
        }
    }
    Ok(())
}

async fn reconcile_incidents(
    db: &DatabaseConnection,
    org: &str,
    cutoff: i64,
    now: i64,
) -> anyhow::Result<()> {
    use alert_incidents::{Column, Entity};

    let interval = status_update::update_interval_min(org).await;
    let mut pages = Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::ArchivedAt.is_null())
        .filter(Column::MergedIntoId.is_null())
        .order_by_asc(Column::Id)
        .paginate(db, PAGE_SIZE);
    while let Some(rows) = pages.fetch_and_next().await? {
        for row in rows {
            let id = row.id.clone();
            log_failure(
                org,
                &id,
                reconcile_incident(db, row, cutoff, now, interval).await,
            );
        }
    }
    Ok(())
}

async fn reconcile_incident(
    db: &DatabaseConnection,
    row: alert_incidents::Model,
    cutoff: i64,
    now: i64,
    interval: u32,
) -> anyhow::Result<()> {
    let org = &row.org_id;
    let id = row.id.trim_end();
    let events = incident_events::get_with(db, org, id).await?;
    for event in events.iter().filter(|event| event.timestamp >= cutoff) {
        log_failure(org, id, reconcile_event(db, &row, event, now).await);
    }
    notify::reconcile_reminder(&row, &events, interval).await
}

async fn reconcile_event(
    db: &DatabaseConnection,
    row: &alert_incidents::Model,
    event: &IncidentEvent,
    now: i64,
) -> anyhow::Result<()> {
    let org = &row.org_id;
    let id = row.id.trim_end();
    if let Some(transition) = notify::transition_key(event)
        && notify::has_transition_intent(db, org, id, event).await?
    {
        infra::race_point!("s38.resync_before_notify");
        notify::arm_transition(org, id, &transition, now).await?;
    }
    if let IncidentEventType::TeamPaged {
        team_id,
        actor,
        transition_id,
    } = &event.event_type
    {
        page_team::reconcile(row, team_id, transition_id, actor).await?;
    }
    Ok(())
}

async fn replay_trackers(db: &DatabaseConnection, org: &str) -> anyhow::Result<()> {
    use incident_action_items::{Column, Entity};

    let mut after = String::new();
    loop {
        let ids = Entity::find()
            .select_only()
            .column(Column::Id)
            .filter(Column::OrgId.eq(org))
            .filter(Column::Id.gt(&after))
            .filter(Column::DeletedAt.is_null())
            .filter(Column::TrackerState.is_in([
                TrackerState::Pending.as_str(),
                TrackerState::Creating.as_str(),
            ]))
            .filter(Column::IncidentId.in_subquery(live_incidents(org)))
            .order_by_asc(Column::Id)
            .limit(PAGE_SIZE)
            .into_tuple::<String>()
            .all(db)
            .await?;
        if ids.is_empty() {
            return Ok(());
        }
        for id in ids {
            if let Err(error) = create_tracker(org, id.trim_end()).await {
                log::warn!("[INCIDENT HOUSEKEEPING] Tracker {org}/{id}: {error}");
            }
            after = id;
        }
    }
}

async fn replay_proposals(
    db: &DatabaseConnection,
    org: &str,
    cutoff: i64,
    now: i64,
) -> anyhow::Result<()> {
    use rca_runs::{Column, Entity};

    let mut pages = Entity::find()
        .select_only()
        .column(Column::RunId)
        .filter(Column::OrgId.eq(org))
        .filter(Column::State.eq(RunState::Completed.as_str()))
        .filter(Column::EndedAt.between(cutoff, now))
        .filter(Column::Fenced.eq(false))
        .filter(Column::Result.is_not_null())
        .filter(Column::IncidentId.in_subquery(live_incidents(org)))
        .order_by_asc(Column::RunId)
        .into_tuple::<String>()
        .paginate(db, PAGE_SIZE);
    while let Some(ids) = pages.fetch_and_next().await? {
        for run in ids {
            let run = run.trim_end();
            log_failure(org, run, replay_proposal(db, org, run).await);
        }
    }
    Ok(())
}

async fn replay_proposal(db: &DatabaseConnection, org: &str, run: &str) -> anyhow::Result<()> {
    if !has_proposals(db, org, run).await? {
        propose_run(org, run).await?;
    }
    Ok(())
}

fn log_failure(org: &str, work: &str, result: Result<(), impl Display>) -> bool {
    if let Err(error) = result {
        log::warn!("[INCIDENT HOUSEKEEPING] Resync {org}/{work}: {error}");
        return true;
    }
    false
}

async fn has_proposals(db: &DatabaseConnection, org: &str, run: &str) -> anyhow::Result<bool> {
    use incident_action_items::{Column, Entity};

    Ok(Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(Column::OrgId.eq(org))
        .filter(Column::OriginRef.starts_with(format!("{run}:")))
        .into_tuple::<String>()
        .one(db)
        .await?
        .is_some())
}

fn live_incidents(org: &str) -> sea_orm::sea_query::SelectStatement {
    use alert_incidents::{Column, Entity};

    Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(Column::OrgId.eq(org))
        .filter(Column::ArchivedAt.is_null())
        .into_query()
}
