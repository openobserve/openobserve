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

use std::future::Future;

use config::meta::alerts::{
    housekeeping::HousekeepingKind,
    rca_runs::{AutoRunOpts, RunError, RunState, RunSubjectType, RunTrigger},
};
use infra::{
    db::get_orm_client_rw,
    table::{
        alert_incidents,
        entity::rca_runs::{Column, Entity, Model},
        incident_events, rca_runs,
    },
};
use sea_orm::{ColumnTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder};

use super::{MINUTE, arm, enabled};
use crate::alerts::incidents::{AutoStart, RCA_OFF_START_FAILED, start_automatic_rca};

const RETRY_DELAY: i64 = 10 * MINUTE;
const TURN_LIMIT: &str = "turn_limit";

pub(crate) async fn arm_refusal(org: &str, run_id: &str, trigger: RunTrigger, code: &str) {
    if !enabled() || !trigger.is_d15() || code != TURN_LIMIT {
        return;
    }
    if let Err(error) = arm_for_run(org, run_id).await {
        log::warn!("[INCIDENT HOUSEKEEPING] Could not arm retry for {org}/{run_id}: {error:#}");
    }
}

pub(super) async fn run(org: &str, id: &str, now: i64) -> anyhow::Result<Option<i64>> {
    let trigger = RunTrigger::AutoRetryBusy;
    run_if_due(org, id, now, async {
        match start_automatic_rca(org, id, trigger, AutoRunOpts::for_trigger(trigger)).await {
            AutoStart::NotStarted(None | Some(RCA_OFF_START_FAILED)) => Some(now + MINUTE),
            AutoStart::Started | AutoStart::NotStarted(Some(_)) => None,
        }
    })
    .await
}

pub(super) async fn run_if_due(
    org: &str,
    id: &str,
    now: i64,
    start: impl Future<Output = Option<i64>>,
) -> anyhow::Result<Option<i64>> {
    if !enabled() {
        return Ok(None);
    }
    let db = get_orm_client_rw().await;
    let Some(row) = alert_incidents::get_with(db, org, id).await? else {
        return Ok(None);
    };
    if row.archived_at.is_some()
        || row.security_case
        || row.merged_into_id.is_some()
        || row.rca_off_reason.is_some()
    {
        return Ok(None);
    }
    let Some(due) = refusal_due(org, id).await? else {
        return Ok(None);
    };
    if now < due {
        return Ok(Some(due));
    }
    infra::race_point!("s38.ai_retry_due");
    Ok(start.await)
}

pub(super) async fn reconcile(org: &str, cutoff: i64) -> anyhow::Result<()> {
    let db = get_orm_client_rw().await;
    let mut pages = Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::SubjectType.eq(RunSubjectType::Incident.as_str()))
        .filter(Column::State.eq(RunState::Failed.as_str()))
        .filter(Column::Trigger.is_in([
            RunTrigger::AutoNewIncident.as_str(),
            RunTrigger::AutoNewAlertType.as_str(),
            RunTrigger::AutoReopen.as_str(),
        ]))
        .filter(Column::EndedAt.gte(cutoff))
        .order_by_asc(Column::RunId)
        .paginate(db, 100);
    while let Some(rows) = pages.fetch_and_next().await? {
        for row in rows {
            if let Err(error) = arm_stored_refusal(&row).await {
                log::warn!(
                    "[INCIDENT HOUSEKEEPING] RCA retry intent {org}/{}: {error:#}",
                    row.run_id
                );
            }
        }
    }
    Ok(())
}

async fn arm_for_run(org: &str, run_id: &str) -> anyhow::Result<()> {
    let db = get_orm_client_rw().await;
    let Some(run) = rca_runs::get_with(db, org, run_id).await? else {
        return Ok(());
    };
    arm_stored_refusal(&run).await
}

async fn arm_stored_refusal(run: &Model) -> anyhow::Result<()> {
    if let Some(due) = retry_due(run) {
        let db = get_orm_client_rw().await;
        let id = run.subject_id.trim_end();
        if let Some(row) = alert_incidents::get_with(db, &run.org_id, id).await?
            && row.archived_at.is_none()
            && !incident_events::busy_retry_admitted(db, &run.org_id, id).await?
        {
            arm(&run.org_id, HousekeepingKind::AiRetry(id.to_owned()), due).await?;
        }
    }
    Ok(())
}

async fn refusal_due(org: &str, id: &str) -> anyhow::Result<Option<i64>> {
    let db = get_orm_client_rw().await;
    if incident_events::busy_retry_admitted(db, org, id).await? {
        return Ok(None);
    }
    let runs = Entity::find()
        .filter(Column::OrgId.eq(org))
        .filter(Column::SubjectType.eq(RunSubjectType::Incident.as_str()))
        .filter(Column::SubjectId.eq(id))
        .filter(Column::Trigger.is_in([
            RunTrigger::AutoNewIncident.as_str(),
            RunTrigger::AutoNewAlertType.as_str(),
            RunTrigger::AutoReopen.as_str(),
            RunTrigger::AutoRetryBusy.as_str(),
        ]))
        .order_by_asc(Column::EndedAt)
        .all(db)
        .await?;
    if runs
        .iter()
        .any(|run| run.trigger == RunTrigger::AutoRetryBusy.as_str())
    {
        return Ok(None);
    }
    Ok(runs.iter().find_map(retry_due))
}

fn retry_due(run: &Model) -> Option<i64> {
    if run.subject_type != RunSubjectType::Incident.as_str()
        || run.state != RunState::Failed.as_str()
        || run.fenced
        || !run
            .trigger
            .parse::<RunTrigger>()
            .is_ok_and(|trigger| trigger.is_d15())
        || rca_runs::decode::<RunError>(run.error.as_deref())?.code != TURN_LIMIT
    {
        return None;
    }
    Some(run.ended_at?.saturating_add(RETRY_DELAY))
}
