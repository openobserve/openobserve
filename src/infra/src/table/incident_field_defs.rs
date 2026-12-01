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
    meta::alerts::incident_custom_fields::{
        FieldDef, FieldDefInput, FieldOption, MAX_FIELDS, validate_limit,
    },
    utils::time::now_micros,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DatabaseTransaction, DbBackend, DbErr,
    EntityTrait, PaginatorTrait, QueryFilter, QueryOrder, Select, Set, Statement, TransactionTrait,
};

use super::entity::incident_field_defs::{ActiveModel, Column, Entity, Model};
use crate::db::get_orm_client_rw;

#[derive(Debug, thiserror::Error)]
pub enum CatalogError {
    #[error("{0}")]
    Invalid(String),
    #[error("not found")]
    NotFound,
    #[error(transparent)]
    Db(#[from] DbErr),
}

impl TryFrom<Model> for FieldDef {
    type Error = DbErr;

    fn try_from(row: Model) -> Result<Self, Self::Error> {
        Ok(Self {
            id: row.id,
            key: row.key,
            label: row.label,
            kind: row
                .kind
                .parse()
                .map_err(|_| DbErr::Custom("invalid stored field kind".into()))?,
            options: row
                .options
                .as_deref()
                .map(decode_options)
                .transpose()?
                .unwrap_or_default(),
            required_at: row
                .required_at
                .parse()
                .map_err(|_| DbErr::Custom("invalid stored field requirement".into()))?,
            export_to_stream: row.export_to_stream,
            position: row.position,
            archived_at: row.archived_at,
        })
    }
}

pub async fn list(conn: &impl ConnectionTrait, org: &str) -> Result<Vec<FieldDef>, DbErr> {
    for_org(org)
        .order_by_asc(Column::Position)
        .order_by_asc(Column::Key)
        .all(conn)
        .await?
        .into_iter()
        .map(FieldDef::try_from)
        .collect()
}

pub async fn create(
    org: &str,
    actor: &str,
    input: FieldDefInput,
) -> Result<FieldDef, CatalogError> {
    let key = input
        .key
        .as_deref()
        .ok_or_else(|| CatalogError::Invalid("field key is required".into()))?;
    input.validate(key).map_err(CatalogError::Invalid)?;
    let txn = get_orm_client_rw().await.begin().await?;
    lock_catalog(&txn, org).await?;
    validate_limit(for_org(org).count(&txn).await? as usize, MAX_FIELDS)
        .map_err(CatalogError::Invalid)?;
    if for_org(org)
        .filter(Column::Key.eq(key))
        .one(&txn)
        .await?
        .is_some()
    {
        return Err(CatalogError::Invalid("field key already exists".into()));
    }
    let now = now_micros();
    let row = ActiveModel {
        id: Set(config::ider::uuid()),
        org_id: Set(org.to_owned()),
        key: Set(key.to_owned()),
        label: Set(input.label),
        kind: Set(input.kind.as_str().to_owned()),
        options: Set(encode_options(&input.options)?),
        required_at: Set(input.required_at.as_str().to_owned()),
        export_to_stream: Set(input.export_to_stream),
        position: Set(input.position),
        archived_at: Set(None),
        created_by: Set(actor.to_owned()),
        created_at: Set(now),
        updated_at: Set(now),
    }
    .insert(&txn)
    .await?;
    let field = FieldDef::try_from(row)?;
    txn.commit().await?;
    Ok(field)
}

pub async fn update(
    org: &str,
    id: &str,
    mut input: FieldDefInput,
) -> Result<FieldDef, CatalogError> {
    let txn = get_orm_client_rw().await.begin().await?;
    lock_catalog(&txn, org).await?;
    let row = for_org(org)
        .filter(Column::Id.eq(id))
        .one(&txn)
        .await?
        .ok_or(CatalogError::NotFound)?;
    validate_update(&row, &input)?;
    for mut option in row
        .options
        .as_deref()
        .map(decode_options)
        .transpose()?
        .unwrap_or_default()
    {
        if input.options.iter().all(|new| new.id != option.id) {
            option.archived = true;
            input.options.push(option);
        }
    }
    let mut active: ActiveModel = row.into();
    active.label = Set(input.label);
    active.options = Set(encode_options(&input.options)?);
    active.required_at = Set(input.required_at.as_str().to_owned());
    active.export_to_stream = Set(input.export_to_stream);
    active.position = Set(input.position);
    active.updated_at = Set(now_micros());
    let field = FieldDef::try_from(active.update(&txn).await?)?;
    txn.commit().await?;
    Ok(field)
}

pub async fn archive(org: &str, id: &str) -> Result<(), CatalogError> {
    let txn = get_orm_client_rw().await.begin().await?;
    lock_catalog(&txn, org).await?;
    let row = for_org(org)
        .filter(Column::Id.eq(id))
        .one(&txn)
        .await?
        .ok_or(CatalogError::NotFound)?;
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

pub async fn lock_catalog(txn: &DatabaseTransaction, org: &str) -> Result<(), DbErr> {
    // SQLite's write pool has one connection, which already serializes transactions.
    if txn.get_database_backend() == DbBackend::Postgres {
        txn.execute(Statement::from_sql_and_values(
            DbBackend::Postgres,
            "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
            [format!("incident_field_catalog/{org}").into()],
        ))
        .await?;
    }
    Ok(())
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

fn validate_update(row: &Model, input: &FieldDefInput) -> Result<(), CatalogError> {
    if row.archived_at.is_some() {
        return Err(CatalogError::Invalid("field archived".into()));
    }
    if input.key.as_ref().is_some_and(|key| key != &row.key) {
        return Err(CatalogError::Invalid("field key is immutable".into()));
    }
    if input.kind.as_str() != row.kind {
        return Err(CatalogError::Invalid("field kind is immutable".into()));
    }
    input.validate(&row.key).map_err(CatalogError::Invalid)
}

fn encode_options(options: &[FieldOption]) -> Result<Option<String>, DbErr> {
    if options.is_empty() {
        return Ok(None);
    }
    serde_json::to_string(options)
        .map(Some)
        .map_err(|err| DbErr::Custom(err.to_string()))
}

fn decode_options(raw: &str) -> Result<Vec<FieldOption>, DbErr> {
    serde_json::from_str(raw).map_err(|err| DbErr::Custom(err.to_string()))
}
