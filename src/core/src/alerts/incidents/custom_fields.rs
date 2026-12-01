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

use config::meta::alerts::{
    incident_custom_fields::{FieldValue, FieldValueInput, IncidentTypeSummary, RequiredAt},
    incidents::{ActivityOrigin, Incident},
};
use infra::{
    db::{clock_micros, get_orm_client_rw},
    table::{
        alert_incidents::{self, ArchivedIncident, CaseFence},
        entity::alert_incidents::Model,
        incident_activity, incident_field_values,
        incident_recovery_checks::ClosedIncident,
        incident_types,
    },
};
use sea_orm::{DatabaseTransaction, DbErr, TransactionTrait};

pub async fn required_missing(
    org_id: &str,
    incident_id: &str,
    stage: RequiredAt,
) -> anyhow::Result<Vec<String>> {
    let row = alert_incidents::get_rw(org_id, incident_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Incident not found"))?;
    Ok(required_keys(get_orm_client_rw().await, &row, stage).await?)
}

pub async fn missing_for_resolve(org_id: &str, incident_id: &str) -> anyhow::Result<Vec<String>> {
    required_missing(org_id, incident_id, RequiredAt::Resolve).await
}

#[cfg(feature = "enterprise")]
pub(super) async fn missing_for_resolve_in(
    txn: &DatabaseTransaction,
    row: &Model,
) -> anyhow::Result<Vec<String>> {
    // A failed catalog read must leave the recovery transaction able to record the prompt.
    let guard = txn.begin().await?;
    let missing = async {
        infra::table::incident_field_defs::lock_catalog(&guard, &row.org_id).await?;
        required_keys(&guard, row, RequiredAt::Resolve).await
    }
    .await;
    match missing {
        Ok(keys) => {
            guard.commit().await?;
            Ok(keys)
        }
        Err(error) => {
            guard.rollback().await?;
            Err(error.into())
        }
    }
}

pub async fn read(
    org_id: &str,
    incident_id: &str,
    type_id: Option<&str>,
) -> Result<(Option<IncidentTypeSummary>, Vec<FieldValue>), DbErr> {
    let conn = get_orm_client_rw().await;
    read_with(conn, org_id, incident_id, type_id).await
}

pub(super) async fn populate(incident: &mut Incident) -> Result<(), DbErr> {
    let (kind, fields) = read(
        &incident.org_id,
        &incident.id,
        incident.incident_type_id.as_deref(),
    )
    .await?;
    incident.incident_type = kind;
    incident.fields = Some(fields);
    Ok(())
}

pub async fn set_type(
    org_id: &str,
    incident_id: &str,
    type_id: Option<&str>,
    actor: &str,
) -> anyhow::Result<Incident> {
    let txn = get_orm_client_rw().await.begin().await?;
    let before = lock_for_edit(&txn, org_id, incident_id).await?;
    let now = clock_micros(&txn).await?;
    let row = incident_types::set_in(&txn, &before, type_id, actor, now).await?;
    let changed = before.incident_type_id != row.incident_type_id;
    txn.commit().await?;
    after_edit(row, changed).await
}

pub async fn set_values(
    org_id: &str,
    incident_id: &str,
    fields: &[FieldValueInput],
    actor: &str,
) -> anyhow::Result<Incident> {
    let txn = get_orm_client_rw().await.begin().await?;
    let row = lock_for_edit(&txn, org_id, incident_id).await?;
    let now = clock_micros(&txn).await?;
    let changed = incident_field_values::set_in(&txn, &row, fields, actor, now).await?;
    txn.commit().await?;
    after_edit(row, changed).await
}

pub(super) async fn set_workflow_type_in(
    txn: &DatabaseTransaction,
    row: &Model,
    type_id: &str,
    origin: &ActivityOrigin,
    now: i64,
) -> anyhow::Result<()> {
    ensure_editable(row)?;
    incident_activity::with_origin(
        &row.org_id,
        &row.id,
        origin,
        incident_types::set_in(txn, row, Some(type_id), &origin.actor_id, now),
    )
    .await?;
    Ok(())
}

pub(super) async fn set_workflow_field_in(
    txn: &DatabaseTransaction,
    row: &Model,
    field: FieldValueInput,
    origin: &ActivityOrigin,
    now: i64,
) -> anyhow::Result<()> {
    ensure_editable(row)?;
    incident_activity::with_origin(
        &row.org_id,
        &row.id,
        origin,
        incident_field_values::set_in(txn, row, &[field], &origin.actor_id, now),
    )
    .await?;
    Ok(())
}

async fn read_with(
    conn: &impl sea_orm::ConnectionTrait,
    org_id: &str,
    incident_id: &str,
    type_id: Option<&str>,
) -> Result<(Option<IncidentTypeSummary>, Vec<FieldValue>), DbErr> {
    let kind = match type_id {
        Some(id) => incident_types::get(conn, org_id, id).await?,
        None => incident_types::get_default(conn, org_id).await?,
    };
    let values = incident_field_values::values_for(conn, org_id, &[incident_id.to_owned()])
        .await?
        .remove(incident_id)
        .unwrap_or_default();
    Ok((
        kind.map(|kind| IncidentTypeSummary {
            id: kind.id,
            name: kind.name,
        }),
        values,
    ))
}

async fn required_keys(
    conn: &impl sea_orm::ConnectionTrait,
    row: &Model,
    stage: RequiredAt,
) -> Result<Vec<String>, DbErr> {
    Ok(incident_field_values::required_missing(conn, row, stage)
        .await?
        .into_iter()
        .map(|field| field.key)
        .collect())
}

async fn lock_for_edit(
    txn: &DatabaseTransaction,
    org_id: &str,
    incident_id: &str,
) -> anyhow::Result<Model> {
    let row = alert_incidents::get_locked(txn, org_id, incident_id)
        .await?
        .ok_or_else(|| anyhow::anyhow!("Incident not found"))?;
    ensure_editable(&row)?;
    Ok(row)
}

fn ensure_editable(row: &Model) -> anyhow::Result<()> {
    CaseFence::check_locked(row)?;
    ArchivedIncident::check(row)?;
    if row.merged_into_id.is_some() {
        return Err(infra::errors::Error::OtherError(ClosedIncident("merged away").into()).into());
    }
    Ok(())
}

async fn after_edit(row: Model, changed: bool) -> anyhow::Result<Incident> {
    if changed {
        super::fanout::nudge(&row.org_id, &row.id);
    }
    let mut incident = super::model_to_incident(row).await?;
    populate(&mut incident).await?;
    Ok(incident)
}
