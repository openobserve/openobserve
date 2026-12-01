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
    meta::alerts::{
        incident_custom_fields::{
            DEFAULT_TYPE_NAME, IncidentType, IncidentTypeInput, MAX_TYPES, validate_limit,
        },
        incidents::{IncidentEvent, IncidentEventType},
    },
    utils::time::now_micros,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseTransaction, DbErr, EntityTrait,
    PaginatorTrait, QueryFilter, QueryOrder, Select, Set, TransactionTrait,
};

use super::{
    entity::{
        alert_incidents, incident_field_defs as fields,
        incident_types::{ActiveModel, Column, Entity, Model},
    },
    incident_events,
    incident_field_defs::{CatalogError, lock_catalog},
};
use crate::db::get_orm_client_rw;

impl TryFrom<Model> for IncidentType {
    type Error = DbErr;

    fn try_from(row: Model) -> Result<Self, Self::Error> {
        Ok(Self {
            id: row.id,
            name: row.name,
            description: row.description,
            required_at_declare_ids: decode_ids(&row.required_at_declare_ids)?,
            required_at_resolve_ids: decode_ids(&row.required_at_resolve_ids)?,
            review_template_key: row.review_template_key,
            is_default: row.is_default,
            archived_at: row.archived_at,
        })
    }
}

pub async fn list(conn: &impl ConnectionTrait, org: &str) -> Result<Vec<IncidentType>, DbErr> {
    for_org(org)
        .order_by_desc(Column::IsDefault)
        .order_by_asc(Column::Name)
        .all(conn)
        .await?
        .into_iter()
        .map(IncidentType::try_from)
        .collect()
}

pub async fn get(
    conn: &impl ConnectionTrait,
    org: &str,
    id: &str,
) -> Result<Option<IncidentType>, DbErr> {
    for_org(org)
        .filter(Column::Id.eq(id))
        .one(conn)
        .await?
        .map(IncidentType::try_from)
        .transpose()
}

pub async fn get_default(
    conn: &impl ConnectionTrait,
    org: &str,
) -> Result<Option<IncidentType>, DbErr> {
    for_org(org)
        .filter(Column::IsDefault.eq(true))
        .one(conn)
        .await?
        .map(IncidentType::try_from)
        .transpose()
}

pub async fn ensure_default(org: &str) -> Result<IncidentType, CatalogError> {
    let conn = get_orm_client_rw().await;
    if let Some(existing) = get_default(conn, org).await? {
        return Ok(existing);
    }
    let txn = conn.begin().await?;
    lock_catalog(&txn, org).await?;
    if let Some(existing) = get_default(&txn, org).await? {
        txn.commit().await?;
        return Ok(existing);
    }
    let input = IncidentTypeInput {
        name: DEFAULT_TYPE_NAME.into(),
        description: None,
        required_at_declare_ids: Vec::new(),
        required_at_resolve_ids: Vec::new(),
        review_template_key: None,
    };
    let incident_type = insert_in(&txn, org, input, true).await?;
    txn.commit().await?;
    Ok(incident_type)
}

pub async fn create(org: &str, input: IncidentTypeInput) -> Result<IncidentType, CatalogError> {
    input.validate().map_err(CatalogError::Invalid)?;
    let txn = get_orm_client_rw().await.begin().await?;
    lock_catalog(&txn, org).await?;
    let reserved = usize::from(get_default(&txn, org).await?.is_none());
    validate_limit(
        for_org(org).count(&txn).await? as usize + reserved,
        MAX_TYPES,
    )
    .map_err(CatalogError::Invalid)?;
    validate_name(&txn, org, None, &input.name).await?;
    validate_field_ids(&txn, org, &input).await?;
    let incident_type = insert_in(&txn, org, input, false).await?;
    txn.commit().await?;
    Ok(incident_type)
}

pub async fn update(
    org: &str,
    id: &str,
    input: IncidentTypeInput,
) -> Result<IncidentType, CatalogError> {
    input.validate().map_err(CatalogError::Invalid)?;
    let txn = get_orm_client_rw().await.begin().await?;
    lock_catalog(&txn, org).await?;
    let row = for_org(org)
        .filter(Column::Id.eq(id))
        .one(&txn)
        .await?
        .ok_or(CatalogError::NotFound)?;
    if row.archived_at.is_some() {
        return Err(CatalogError::Invalid("type archived".into()));
    }
    if row.is_default {
        if input.name != DEFAULT_TYPE_NAME {
            return Err(CatalogError::Invalid(
                "default type name is immutable".into(),
            ));
        }
    } else {
        validate_name(&txn, org, Some(id), &input.name).await?;
    }
    validate_field_ids(&txn, org, &input).await?;
    let mut active: ActiveModel = row.into();
    active.name = Set(input.name);
    active.description = Set(input.description);
    active.required_at_declare_ids = Set(encode_ids(&input.required_at_declare_ids)?);
    active.required_at_resolve_ids = Set(encode_ids(&input.required_at_resolve_ids)?);
    active.review_template_key = Set(input.review_template_key);
    active.updated_at = Set(now_micros());
    let incident_type = IncidentType::try_from(active.update(&txn).await?)?;
    txn.commit().await?;
    Ok(incident_type)
}

pub async fn archive(org: &str, id: &str) -> Result<(), CatalogError> {
    let txn = get_orm_client_rw().await.begin().await?;
    lock_catalog(&txn, org).await?;
    let row = for_org(org)
        .filter(Column::Id.eq(id))
        .one(&txn)
        .await?
        .ok_or(CatalogError::NotFound)?;
    if row.is_default {
        return Err(CatalogError::Invalid(
            "default type cannot be archived".into(),
        ));
    }
    if row.archived_at.is_none() {
        let now = now_micros();
        let mut active: ActiveModel = row.into();
        active.archived_at = Set(Some(now));
        active.updated_at = Set(now);
        active.update(&txn).await?;
    }
    txn.commit().await?;
    Ok(())
}

pub async fn set_in(
    txn: &DatabaseTransaction,
    incident: &alert_incidents::Model,
    type_id: Option<&str>,
    by: &str,
    now: i64,
) -> Result<alert_incidents::Model, CatalogError> {
    lock_catalog(txn, &incident.org_id).await?;
    let selected = selected_type(txn, &incident.org_id, type_id).await?;
    if selected == incident.incident_type_id {
        return Ok(incident.clone());
    }
    let mut active: alert_incidents::ActiveModel = incident.clone().into();
    active.incident_type_id = Set(selected.clone());
    active.updated_at = Set(now);
    let row = active.update(txn).await?;
    incident_events::append_in(
        txn,
        &incident.org_id,
        &incident.id,
        IncidentEvent {
            timestamp: now,
            seq: 0,
            event_type: IncidentEventType::TypeChanged {
                from: incident.incident_type_id.clone(),
                to: selected,
                by: by.to_owned(),
            },
        },
    )
    .await?;
    Ok(row)
}

pub async fn delete_by_org(conn: &impl ConnectionTrait, org: &str) -> Result<(), DbErr> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

fn for_org(org: &str) -> Select<Entity> {
    Entity::find().filter(Column::OrgId.eq(org))
}

async fn insert_in(
    txn: &DatabaseTransaction,
    org: &str,
    input: IncidentTypeInput,
    is_default: bool,
) -> Result<IncidentType, DbErr> {
    let now = now_micros();
    let row = ActiveModel {
        id: Set(config::ider::uuid()),
        org_id: Set(org.to_owned()),
        name: Set(input.name),
        description: Set(input.description),
        required_at_declare_ids: Set(encode_ids(&input.required_at_declare_ids)?),
        required_at_resolve_ids: Set(encode_ids(&input.required_at_resolve_ids)?),
        review_template_key: Set(input.review_template_key),
        is_default: Set(is_default),
        archived_at: Set(None),
        created_at: Set(now),
        updated_at: Set(now),
    }
    .insert(txn)
    .await?;
    IncidentType::try_from(row)
}

async fn validate_name(
    txn: &DatabaseTransaction,
    org: &str,
    current_id: Option<&str>,
    name: &str,
) -> Result<(), CatalogError> {
    let named = for_org(org).filter(Column::Name.eq(name)).one(txn).await?;
    if name == DEFAULT_TYPE_NAME || named.is_some_and(|row| Some(row.id.as_str()) != current_id) {
        return Err(CatalogError::Invalid("type name already exists".into()));
    }
    Ok(())
}

async fn validate_field_ids(
    txn: &DatabaseTransaction,
    org: &str,
    input: &IncidentTypeInput,
) -> Result<(), CatalogError> {
    let ids: std::collections::HashSet<_> = input
        .required_at_declare_ids
        .iter()
        .chain(&input.required_at_resolve_ids)
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let stored = fields::Entity::find()
        .filter(fields::Column::OrgId.eq(org))
        .filter(fields::Column::Id.is_in(ids.iter().map(|id| id.as_str())))
        .count(txn)
        .await?;
    if stored as usize != ids.len() {
        return Err(CatalogError::Invalid(
            "unknown field id in type requirements".into(),
        ));
    }
    Ok(())
}

async fn selected_type(
    txn: &DatabaseTransaction,
    org: &str,
    type_id: Option<&str>,
) -> Result<Option<String>, CatalogError> {
    let Some(id) = type_id else {
        return Ok(None);
    };
    let incident_type = get(txn, org, id)
        .await?
        .ok_or_else(|| CatalogError::Invalid("unknown type id".into()))?;
    if incident_type.archived_at.is_some() {
        return Err(CatalogError::Invalid("type archived".into()));
    }
    Ok((!incident_type.is_default).then_some(incident_type.id))
}

fn encode_ids(ids: &[String]) -> Result<String, DbErr> {
    serde_json::to_string(ids).map_err(|err| DbErr::Custom(err.to_string()))
}

fn decode_ids(raw: &str) -> Result<Vec<String>, DbErr> {
    serde_json::from_str(raw).map_err(|err| DbErr::Custom(err.to_string()))
}
