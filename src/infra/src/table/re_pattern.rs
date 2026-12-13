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

use config::ider;
use sea_orm::{
    ActiveValue::Unchanged, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, Set, SqlErr,
};
use serde::{Deserialize, Serialize};

use super::entity::re_patterns::*;
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PatternEntry {
    pub id: String,
    pub org: String,
    pub name: String,
    pub description: String,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub pattern: String,
}

impl From<Model> for PatternEntry {
    fn from(val: Model) -> Self {
        PatternEntry {
            id: val.id,
            org: val.org,
            name: val.name,
            description: val.description,
            created_by: val.created_by,
            created_at: val.created_at,
            updated_at: val.updated_at,
            pattern: val.pattern,
        }
    }
}

impl PatternEntry {
    pub fn new(org: &str, name: &str, description: &str, pattern: &str, user: &str) -> Self {
        let now = chrono::Utc::now().timestamp_micros();
        Self {
            id: ider::generate(),
            org: org.to_string(),
            name: name.to_string(),
            description: description.to_string(),
            created_by: user.to_string(),
            created_at: now,
            updated_at: now,
            pattern: pattern.to_string(),
        }
    }
}

pub async fn add(entry: PatternEntry) -> Result<(), errors::Error> {
    let record = ActiveModel {
        id: Set(entry.id),
        org: Set(entry.org),
        created_by: Set(entry.created_by),
        created_at: Set(entry.created_at),
        updated_at: Set(entry.updated_at),
        name: Set(entry.name),
        description: Set(entry.description),
        pattern: Set(entry.pattern),
    };

    let client = get_orm_client_rw().await;
    match Entity::insert(record).exec(client).await {
        Ok(_) => {}
        Err(e) => match e.sql_err() {
            Some(SqlErr::UniqueConstraintViolation(_)) => {
                return Err(errors::Error::DbError(errors::DbError::UniqueViolation));
            }
            _ => {
                return Err(e.into());
            }
        },
    }

    Ok(())
}

pub async fn update_pattern(id: &str, new_pattern: &str) -> Result<(), errors::Error> {
    let now = chrono::Utc::now().timestamp_micros();
    let record = ActiveModel {
        id: Unchanged(id.to_string()),
        updated_at: Set(now),
        pattern: Set(new_pattern.to_string()),
        ..Default::default()
    };

    let client = get_orm_client_rw().await;
    Entity::update(record)
        .filter(Column::Id.eq(id))
        .exec(client)
        .await?;

    Ok(())
}

pub async fn remove(org_id: &str, id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::Org.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(client)
        .await?;

    Ok(())
}

pub async fn get(id: &str) -> Result<Option<PatternEntry>, errors::DbError> {
    get_with(get_orm_client_ro().await, id).await
}

/// [`get`] from the primary, for a read that must not lag a write it was told about.
pub async fn get_primary(id: &str) -> Result<Option<PatternEntry>, errors::DbError> {
    get_with(get_orm_client_rw().await, id).await
}

pub async fn list_by_org(org: &str) -> Result<Vec<PatternEntry>, errors::Error> {
    list_by_org_with(get_orm_client_ro().await, org).await
}

/// [`list_by_org`] from the primary, for a reload that must not install older state.
pub async fn list_by_org_primary(org: &str) -> Result<Vec<PatternEntry>, errors::Error> {
    list_by_org_with(get_orm_client_rw().await, org).await
}

pub async fn list_all() -> Result<Vec<PatternEntry>, errors::Error> {
    list_all_with(get_orm_client_ro().await).await
}

/// [`list_all`] from the primary, for a reload that must not install older state.
pub async fn list_all_primary() -> Result<Vec<PatternEntry>, errors::Error> {
    list_all_with(get_orm_client_rw().await).await
}

pub async fn clear() -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many().exec(client).await?;

    Ok(())
}

/// Deletes all re_pattern entries belonging to the given org.
pub async fn delete_by_org(org: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(client)
        .await?;
    Ok(())
}

async fn get_with<C: ConnectionTrait>(
    client: &C,
    id: &str,
) -> Result<Option<PatternEntry>, errors::DbError> {
    Entity::find()
        .filter(Column::Id.eq(id))
        .into_model::<Model>()
        .one(client)
        .await
        .map_err(|e| errors::DbError::SeaORMError(e.to_string()))
        .map(|om| om.map(|m| m.into()))
}

async fn list_by_org_with<C: ConnectionTrait>(
    client: &C,
    org: &str,
) -> Result<Vec<PatternEntry>, errors::Error> {
    let res = Entity::find()
        .filter(Column::Org.eq(org))
        .into_model::<Model>()
        .all(client)
        .await?;

    let ret = res
        .into_iter()
        .map(<Model as Into<PatternEntry>>::into)
        .collect::<Vec<_>>();
    Ok(ret)
}

async fn list_all_with<C: ConnectionTrait>(client: &C) -> Result<Vec<PatternEntry>, errors::Error> {
    let records = Entity::find().into_model::<Model>().all(client).await?;

    let records = records
        .into_iter()
        .map(<Model as Into<PatternEntry>>::into)
        .collect::<Vec<_>>();
    Ok(records)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pattern_entry_new_sets_all_fields() {
        let entry = PatternEntry::new("myorg", "pat1", "a description", r"\d+", "alice");
        assert_eq!(entry.org, "myorg");
        assert_eq!(entry.name, "pat1");
        assert_eq!(entry.description, "a description");
        assert_eq!(entry.pattern, r"\d+");
        assert_eq!(entry.created_by, "alice");
        assert!(!entry.id.is_empty());
    }

    #[test]
    fn test_pattern_entry_new_timestamps_equal_at_creation() {
        let entry = PatternEntry::new("org", "name", "desc", "pat", "user");
        assert_eq!(entry.created_at, entry.updated_at);
        assert!(entry.created_at > 0);
    }

    #[test]
    fn test_pattern_entry_from_model_maps_all_fields() {
        let model = Model {
            id: "id-1".to_string(),
            org: "myorg".to_string(),
            name: "email".to_string(),
            description: "match emails".to_string(),
            created_by: "admin".to_string(),
            created_at: 1_000_000,
            updated_at: 2_000_000,
            pattern: r"\S+@\S+\.\S+".to_string(),
        };
        let entry = PatternEntry::from(model);
        assert_eq!(entry.id, "id-1");
        assert_eq!(entry.org, "myorg");
        assert_eq!(entry.name, "email");
        assert_eq!(entry.description, "match emails");
        assert_eq!(entry.created_by, "admin");
        assert_eq!(entry.created_at, 1_000_000);
        assert_eq!(entry.updated_at, 2_000_000);
        assert_eq!(entry.pattern, r"\S+@\S+\.\S+");
    }
}
