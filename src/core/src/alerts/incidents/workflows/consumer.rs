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

use config::meta::alerts::{
    incident_workflows::{Condition, MAX_DEPTH, OpenedBy, Trigger},
    incidents::ActivitySnapshot,
};
use infra::{
    db::clock_micros,
    table::{entity::incident_activity::Model, incident_workflow_runs, incident_workflows},
};
use sea_orm::DatabaseConnection;

pub(in crate::alerts::incidents) async fn enqueue(
    db: &DatabaseConnection,
    org: &str,
    rows: &[Model],
) -> anyhow::Result<Vec<String>> {
    if !common::meta::incidents_v2::incidents_v2_enabled() {
        return Ok(Vec::new());
    }
    let mut run_ids = Vec::new();
    let mut opening = None;
    for row in rows.iter().filter(|row| row.depth < MAX_DEPTH) {
        let Some(trigger) = Trigger::for_activity(&row.kind) else {
            continue;
        };
        enqueue_for_activity(db, org, row, trigger, &mut opening, &mut run_ids).await?;
    }
    Ok(run_ids)
}

async fn enqueue_for_activity(
    db: &DatabaseConnection,
    org: &str,
    row: &Model,
    trigger: Trigger,
    opening: &mut Option<Option<OpenedBy>>,
    run_ids: &mut Vec<String>,
) -> anyhow::Result<()> {
    let workflows = incident_workflows::matching(db, org, trigger.as_str()).await?;
    if workflows.is_empty() {
        return Ok(());
    }
    let snapshot: ActivitySnapshot = serde_json::from_str(&row.snapshot)?;
    if snapshot.security_case {
        return Ok(());
    }
    for workflow in workflows {
        if row.created_at < workflow.updated_at || !super::eligible(&workflow.id, row, &snapshot) {
            continue;
        }
        let input = incident_workflows::input(&workflow)?;
        if opening.is_none()
            && input
                .conditions
                .iter()
                .any(|condition| matches!(condition, Condition::OpenedBy { .. }))
        {
            let sources =
                super::opening_sources(db, org, std::slice::from_ref(&row.incident_id)).await?;
            *opening = Some(sources.get(&row.incident_id).copied());
        }
        if super::matches(&input, row, &snapshot, opening.flatten())
            && let Some(run) =
                incident_workflow_runs::insert_run_once(db, &workflow, row, clock_micros(db).await?)
                    .await?
        {
            run_ids.push(run.id);
        }
    }
    Ok(())
}
