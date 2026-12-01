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

use std::collections::{BTreeMap, HashMap, HashSet};

use config::meta::alerts::{
    incident_custom_fields::{
        FieldDef, FieldKind, FieldValue, FieldValueInput, RequiredAt, StoredValue,
    },
    incidents::{IncidentEvent, IncidentEventType},
};
use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseTransaction, DbErr, EntityTrait, QueryFilter, Set,
    sea_query::OnConflict,
};

use super::{
    alert_incidents::ArchivedIncident,
    entity::{alert_incidents, incident_field_values as values},
    incident_activity, incident_events,
    incident_field_defs::{self, CatalogError},
    incident_recovery_checks::ClosedIncident,
    incident_types,
};
use crate::errors::Error;

#[derive(Debug, thiserror::Error)]
#[error("Fill {label}")]
pub struct MissingField {
    pub key: String,
    pub label: String,
}

pub async fn values_for<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    incident_ids: &[String],
) -> Result<HashMap<String, Vec<FieldValue>>, DbErr> {
    if incident_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = stored_for(org)
        .filter(values::Column::IncidentId.is_in(incident_ids.iter().cloned()))
        .all(conn)
        .await?;
    if rows.is_empty() {
        return Ok(HashMap::new());
    }
    let defs = incident_field_defs::list(conn, org).await?;
    let mut records = HashMap::new();
    for row in rows {
        let Some(def) = defs.iter().find(|def| def.id == row.field_id) else {
            continue;
        };
        records
            .entry(row.incident_id.clone())
            .or_insert_with(Vec::new)
            .push(present(def, row));
    }
    for fields in records.values_mut() {
        fields.sort_by_key(|field| defs.iter().position(|def| def.key == field.key));
    }
    Ok(records)
}

pub(super) async fn snapshot_fields(
    txn: &DatabaseTransaction,
    incident: &alert_incidents::Model,
) -> Result<BTreeMap<String, String>, DbErr> {
    let rows = stored_for(&incident.org_id)
        .filter(values::Column::IncidentId.eq(&incident.id))
        .all(txn)
        .await?;
    if rows.is_empty() {
        return Ok(BTreeMap::new());
    }
    let defs = incident_field_defs::list(txn, &incident.org_id).await?;
    Ok(rows
        .into_iter()
        .filter_map(|row| {
            let def = defs.iter().find(|def| def.id == row.field_id)?;
            let display = match stored_value(row)? {
                StoredValue::Text(text) => display_text(def, &text),
                StoredValue::Number(num) => num.to_string(),
            };
            Some((def.key.clone(), display))
        })
        .collect())
}

pub async fn required_missing<C: ConnectionTrait>(
    conn: &C,
    incident: &alert_incidents::Model,
    stage: RequiredAt,
) -> Result<Vec<MissingField>, DbErr> {
    if stage == RequiredAt::Never {
        return Ok(Vec::new());
    }
    let org = &incident.org_id;
    let incident_type = match &incident.incident_type_id {
        Some(id) => incident_types::get(conn, org, id).await?,
        None => incident_types::get_default(conn, org).await?,
    };
    let type_requirements = incident_type
        .map(|kind| match stage {
            RequiredAt::Declare => kind.required_at_declare_ids,
            RequiredAt::Resolve => kind.required_at_resolve_ids,
            RequiredAt::Never => Vec::new(),
        })
        .unwrap_or_default();
    let mut required: Vec<_> = incident_field_defs::list(conn, org)
        .await?
        .into_iter()
        .filter(|def| {
            def.archived_at.is_none()
                && (def.required_at == stage || type_requirements.contains(&def.id))
        })
        .collect();
    if required.is_empty() {
        return Ok(Vec::new());
    }
    let set_ids: HashSet<_> = stored_for(org)
        .filter(values::Column::IncidentId.eq(&incident.id))
        .all(conn)
        .await?
        .into_iter()
        .filter(|row| {
            row.value_num.is_some()
                || row
                    .value_text
                    .as_ref()
                    .is_some_and(|text| !text.trim().is_empty())
        })
        .map(|row| row.field_id)
        .collect();
    required.retain(|def| !set_ids.contains(&def.id));
    Ok(required
        .into_iter()
        .map(|def| MissingField {
            key: def.key,
            label: def.label,
        })
        .collect())
}

pub async fn set_in(
    txn: &DatabaseTransaction,
    incident: &alert_incidents::Model,
    inputs: &[FieldValueInput],
    actor: &str,
    now: i64,
) -> Result<bool, CatalogError> {
    if inputs.is_empty() {
        return Ok(false);
    }
    let org = &incident.org_id;
    incident_field_defs::lock_catalog(txn, org).await?;
    let defs = incident_field_defs::list(txn, org).await?;
    let desired = validate_values(&defs, inputs)?;
    let mut existing: HashMap<_, _> = stored_for(org)
        .filter(values::Column::IncidentId.eq(&incident.id))
        .all(txn)
        .await?
        .into_iter()
        .map(|row| (row.field_id.clone(), row))
        .collect();
    let mut changed = false;
    for (def, to) in desired {
        let from = existing.remove(&def.id).and_then(stored_value);
        if from == to {
            continue;
        }
        write_value(txn, incident, &def.id, to.as_ref(), actor, now).await?;
        incident_events::append_in(
            txn,
            org,
            &incident.id,
            IncidentEvent {
                timestamp: now,
                seq: 0,
                event_type: IncidentEventType::FieldChanged {
                    field_key: def.key.clone(),
                    from: from.map(event_value),
                    to: to.map(event_value),
                    by: actor.to_owned(),
                },
            },
        )
        .await?;
        changed = true;
    }
    Ok(changed)
}

pub(super) async fn apply_resolve_fields(
    txn: &DatabaseTransaction,
    incident: &alert_incidents::Model,
    fields: &[FieldValueInput],
    actor: &str,
    now: i64,
) -> Result<(), Error> {
    incident_field_defs::lock_catalog(txn, &incident.org_id).await?;
    if !fields.is_empty() {
        ArchivedIncident::check(incident)?;
        if incident.merged_into_id.is_some() {
            return Err(Error::OtherError(ClosedIncident("merged away").into()));
        }
        set_in(txn, incident, fields, actor, now)
            .await
            .map_err(|error| Error::OtherError(error.into()))?;
    }
    if let Some(field) = required_missing(txn, incident, RequiredAt::Resolve)
        .await?
        .into_iter()
        .next()
    {
        return Err(Error::OtherError(field.into()));
    }
    Ok(())
}

pub(super) async fn record_missing_on_close(
    txn: &DatabaseTransaction,
    incident: &alert_incidents::Model,
    now: i64,
) -> Result<(), DbErr> {
    if !incident_activity::enabled() {
        return Ok(());
    }
    incident_field_defs::lock_catalog(txn, &incident.org_id).await?;
    let missing = required_missing(txn, incident, RequiredAt::Resolve).await?;
    if !missing.is_empty() {
        incident_events::append_in(
            txn,
            &incident.org_id,
            &incident.id,
            IncidentEvent {
                timestamp: now,
                seq: 0,
                event_type: IncidentEventType::MissingFields {
                    keys: missing.into_iter().map(|field| field.key).collect(),
                },
            },
        )
        .await?;
    }
    Ok(())
}

pub async fn delete_by_org<C: ConnectionTrait>(conn: &C, org: &str) -> Result<(), DbErr> {
    values::Entity::delete_many()
        .filter(values::Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

fn stored_for(org: &str) -> sea_orm::Select<values::Entity> {
    values::Entity::find().filter(values::Column::OrgId.eq(org))
}

fn present(def: &FieldDef, row: values::Model) -> FieldValue {
    let archived = def.archived_at.is_some();
    let (text, option_ids) = match def.kind {
        FieldKind::SingleSelect | FieldKind::MultiSelect => (
            None,
            row.value_text
                .map(|text| text.split(',').map(str::to_owned).collect()),
        ),
        _ => (row.value_text, None),
    };
    FieldValue {
        key: def.key.clone(),
        label: def.label.clone(),
        kind: def.kind,
        text,
        num: row.value_num,
        option_ids,
        archived,
    }
}

fn stored_value(row: values::Model) -> Option<StoredValue> {
    row.value_text
        .map(StoredValue::Text)
        .or_else(|| row.value_num.map(StoredValue::Number))
}

fn display_text(def: &FieldDef, value: &str) -> String {
    if matches!(def.kind, FieldKind::SingleSelect | FieldKind::MultiSelect) {
        value
            .split(',')
            .map(|id| {
                def.options
                    .iter()
                    .find(|option| option.id == id)
                    .map_or(id, |option| option.label.as_str())
            })
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        value.to_owned()
    }
}

fn validate_values<'a>(
    defs: &'a [FieldDef],
    inputs: &[FieldValueInput],
) -> Result<Vec<(&'a FieldDef, Option<StoredValue>)>, CatalogError> {
    let mut keys = HashSet::new();
    inputs
        .iter()
        .map(|input| {
            if !keys.insert(&input.field_key) {
                return Err(CatalogError::Invalid(format!(
                    "Field {} is repeated",
                    input.field_key
                )));
            }
            let def = defs
                .iter()
                .find(|def| def.key == input.field_key)
                .ok_or_else(|| {
                    CatalogError::Invalid(format!("Unknown field {}", input.field_key))
                })?;
            let value = StoredValue::parse(def, &input.value).map_err(CatalogError::Invalid)?;
            Ok((def, value))
        })
        .collect()
}

async fn write_value(
    txn: &DatabaseTransaction,
    incident: &alert_incidents::Model,
    field_id: &str,
    value: Option<&StoredValue>,
    actor: &str,
    now: i64,
) -> Result<(), DbErr> {
    use values::Column as Col;

    let key = (
        incident.org_id.clone(),
        incident.id.clone(),
        field_id.to_owned(),
    );
    let (text, num) = match value {
        None => {
            values::Entity::delete_by_id(key).exec(txn).await?;
            return Ok(());
        }
        Some(StoredValue::Text(text)) => (Some(text.clone()), None),
        Some(StoredValue::Number(num)) => (None, Some(*num)),
    };
    let (org_id, incident_id, field_id) = key;
    values::Entity::insert(values::ActiveModel {
        org_id: Set(org_id),
        incident_id: Set(incident_id),
        field_id: Set(field_id),
        value_text: Set(text),
        value_num: Set(num),
        updated_at: Set(now),
        updated_by: Set(actor.to_owned()),
    })
    .on_conflict(
        OnConflict::columns([Col::OrgId, Col::IncidentId, Col::FieldId])
            .update_columns([
                Col::ValueText,
                Col::ValueNum,
                Col::UpdatedAt,
                Col::UpdatedBy,
            ])
            .to_owned(),
    )
    .exec(txn)
    .await?;
    Ok(())
}

fn event_value(value: StoredValue) -> String {
    match value {
        StoredValue::Text(text) => text,
        StoredValue::Number(num) => num.to_string(),
    }
}
