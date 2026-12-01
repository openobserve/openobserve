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

use config::{
    meta::{
        alerts::action_items::{ActionItemKind, ActionOrigin},
        oncall::{agent::ActionKind, rca_run::RcaRunRecord},
    },
    utils::time::now_micros,
};
use infra::table::{
    entity::alert_incident_alerts::{Column, Entity},
    incident_contexts, rca_fence, rca_runs,
};
use sea_orm::{ColumnTrait, DatabaseTransaction, EntityTrait, QueryFilter, TransactionTrait};

use super::{
    ArchivedIncident, CreateRequest, Error, Incident, get_orm_client_rw, insert_in, lock_incident,
    new_row, rows,
};

const MAX_TITLE_CHARS: usize = 256;
const MAX_SERVICE_NAME_CHARS: usize = 256;

pub async fn propose_run(org: &str, run_id: &str) -> Result<(), Error> {
    if !super::incidents_v2_enabled() {
        return Ok(());
    }
    let txn = get_orm_client_rw().await.begin().await?;
    let Some(run) = rca_runs::get_with(&txn, org, run_id).await? else {
        return Ok(());
    };
    let Some(incident_id) = run.incident_id.as_deref().map(str::trim_end) else {
        return Ok(());
    };
    let incident = match lock_incident(&txn, org, incident_id, None).await {
        Ok(incident) => incident,
        Err(Error::NotFound | Error::Archived(_)) => return Ok(()),
        Err(error) => return Err(error),
    };
    if run.state != "completed" || run.fenced || rca_fence::is_fenced_with(&txn, &run).await? {
        return Ok(());
    }
    let Some(result) = run.result.as_deref() else {
        return Ok(());
    };
    let result: RcaRunRecord = serde_json::from_str(result).map_err(anyhow::Error::from)?;
    let Some(verdict) = result.verdict else {
        return Ok(());
    };
    let now = now_micros();
    for (index, action) in verdict.proposed_actions.into_iter().enumerate() {
        let kind = match action.kind {
            ActionKind::Rollback | ActionKind::Scale | ActionKind::Restart => {
                ActionItemKind::Mitigate
            }
            ActionKind::Runbook => ActionItemKind::Prevent,
            ActionKind::Other => ActionItemKind::Investigate,
        };
        let request = proposal_request(&incident, action.title, action.detail, kind);
        if request.title.trim().is_empty() {
            continue;
        }
        let origin_ref = format!("{run_id}:{index}");
        if !rows::origin_exists_in(&txn, org, &origin_ref).await? {
            let mut row = new_row(&incident, "ai", request, now)?;
            row.origin = ActionOrigin::Ai.as_str().into();
            row.origin_ref = Some(origin_ref);
            insert_in(&txn, &row).await?;
        }
    }
    txn.commit().await?;
    Ok(())
}

pub(in crate::alerts::incidents) async fn propose_detect_in(
    txn: &DatabaseTransaction,
    incident: &Incident,
) -> Result<(), Error> {
    if !super::incidents_v2_enabled() || ArchivedIncident::check(incident).is_err() {
        return Ok(());
    }
    let org = &incident.org_id;
    let id = incident.id.trim_end();
    let origin_ref = format!("detect:{id}");
    if rows::origin_exists_in(txn, org, &origin_ref).await? {
        return Ok(());
    }
    let Some(declared) = incident_contexts::declared(txn, org, id).await? else {
        return Ok(());
    };
    let covered = Entity::find()
        .filter(Column::IncidentId.eq(id))
        .filter(Column::AlertFiredAt.lte(declared.created_at))
        .one(txn)
        .await?
        .is_some();
    if covered {
        return Ok(());
    }
    let subject = incident
        .title
        .as_deref()
        .filter(|title| !title.trim().is_empty())
        .unwrap_or(&declared.title);
    let title = format!("Add an alert for {subject}");
    let minutes = declared
        .created_at
        .saturating_sub(incident.impact_start_at.unwrap_or(declared.created_at))
        .max(0)
        / 60_000_000;
    let request = proposal_request(
        incident,
        title,
        format!("declared {minutes}m after impact start"),
        ActionItemKind::Detect,
    );
    let mut row = new_row(incident, "system", request, now_micros())?;
    row.origin = ActionOrigin::System.as_str().into();
    row.origin_ref = Some(origin_ref);
    insert_in(txn, &row).await
}

fn proposal_request(
    incident: &Incident,
    title: String,
    detail: String,
    kind: ActionItemKind,
) -> CreateRequest {
    CreateRequest {
        title: title.chars().take(MAX_TITLE_CHARS).collect(),
        detail: Some(detail),
        kind,
        priority: incident.severity.parse().unwrap_or_default(),
        owner_email: None,
        owner_team_id: incident.owner_team_id.clone(),
        due_at: None,
        service_name: incident
            .group_values
            .get("service")
            .and_then(serde_json::Value::as_str)
            .map(|name| name.chars().take(MAX_SERVICE_NAME_CHARS).collect()),
    }
}
