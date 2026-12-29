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

use std::collections::BTreeSet;

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, Order, QueryFilter, QueryOrder, Schema,
    Set, TransactionTrait,
    sea_query::{Expr, Query},
};
use serde::{Deserialize, Serialize};

use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
    table::entity::score_configs::{ActiveModel, Column, Entity, Model},
};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScoreConfigDataType {
    #[default]
    Numeric,
    Categorical,
    Boolean,
}

impl ScoreConfigDataType {
    pub fn as_str(&self) -> &str {
        match self {
            Self::Numeric => "numeric",
            Self::Categorical => "categorical",
            Self::Boolean => "boolean",
        }
    }
}

impl std::str::FromStr for ScoreConfigDataType {
    type Err = String;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "numeric" => Ok(Self::Numeric),
            "categorical" => Ok(Self::Categorical),
            "boolean" => Ok(Self::Boolean),
            _ => Err(value.to_string()),
        }
    }
}

impl std::fmt::Display for ScoreConfigDataType {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ScoreConfig {
    pub id: String,
    pub org_id: String,
    pub entity_id: String,
    pub name: String,
    pub version: i32,
    pub data_type: ScoreConfigDataType,
    pub description: Option<String>,
    pub numeric_range: Option<serde_json::Value>,
    pub categories: Option<serde_json::Value>,
    pub healthy_threshold: Option<serde_json::Value>,
    pub is_active: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<Model> for ScoreConfig {
    fn from(model: Model) -> Self {
        Self {
            id: model.id,
            org_id: model.org_id,
            entity_id: model.entity_id,
            name: model.name,
            version: model.version,
            data_type: model.data_type.parse().unwrap_or_default(),
            description: model.description,
            numeric_range: model.numeric_range,
            categories: model.categories,
            healthy_threshold: model.healthy_threshold,
            is_active: model.is_active,
            created_at: model.created_at,
            updated_at: model.updated_at,
        }
    }
}

pub async fn create_table() -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let builder = client.get_database_backend();

    let schema = Schema::new(builder);
    let create_table_stmt = schema
        .create_table_from_entity(Entity)
        .if_not_exists()
        .take();

    client.execute(builder.build(&create_table_stmt)).await?;

    Ok(())
}

pub async fn add(config: &ScoreConfig) -> Result<(), errors::Error> {
    add_with(get_orm_client_rw().await, config).await
}

pub async fn add_with<C: ConnectionTrait>(
    conn: &C,
    config: &ScoreConfig,
) -> Result<(), errors::Error> {
    let record = ActiveModel {
        id: Set(config.id.clone()),
        org_id: Set(config.org_id.clone()),
        entity_id: Set(config.entity_id.clone()),
        name: Set(config.name.clone()),
        version: Set(config.version),
        data_type: Set(config.data_type.to_string()),
        description: Set(config.description.clone()),
        numeric_range: Set(config.numeric_range.clone()),
        categories: Set(config.categories.clone()),
        healthy_threshold: Set(config.healthy_threshold.clone()),
        is_active: Set(config.is_active),
        created_at: Set(config.created_at),
        updated_at: Set(config.updated_at),
    };

    Entity::insert(record).exec(conn).await?;

    Ok(())
}

pub async fn update(config: &ScoreConfig) -> Result<(), errors::Error> {
    let record = ActiveModel {
        id: Set(config.id.clone()),
        org_id: Set(config.org_id.clone()),
        entity_id: Set(config.entity_id.clone()),
        name: Set(config.name.clone()),
        version: Set(config.version),
        data_type: Set(config.data_type.to_string()),
        description: Set(config.description.clone()),
        numeric_range: Set(config.numeric_range.clone()),
        categories: Set(config.categories.clone()),
        healthy_threshold: Set(config.healthy_threshold.clone()),
        is_active: Set(config.is_active),
        created_at: Set(config.created_at),
        updated_at: Set(config.updated_at),
    };

    let client = get_orm_client_rw().await;
    Entity::update(record).exec(client).await?;

    Ok(())
}

pub async fn get(id: &str) -> Result<Option<ScoreConfig>, errors::Error> {
    let client = get_orm_client_ro().await;

    let record = Entity::find()
        .filter(Column::Id.eq(id))
        .one(client)
        .await?
        .map(ScoreConfig::from);

    Ok(record)
}

pub async fn get_by_entity_id(
    org_id: &str,
    entity_id: &str,
) -> Result<Option<ScoreConfig>, errors::Error> {
    get_by_entity_id_with(get_orm_client_ro().await, org_id, entity_id).await
}

pub async fn get_by_entity_id_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    entity_id: &str,
) -> Result<Option<ScoreConfig>, errors::Error> {
    let record = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityId.eq(entity_id))
        .filter(Column::IsActive.eq(true))
        .order_by(Column::Version, Order::Desc)
        .one(conn)
        .await?
        .map(ScoreConfig::from);

    Ok(record)
}

pub async fn get_by_entity_id_and_version(
    org_id: &str,
    entity_id: &str,
    version: i32,
) -> Result<Option<ScoreConfig>, errors::Error> {
    let client = get_orm_client_ro().await;

    let record = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityId.eq(entity_id))
        .filter(Column::Version.eq(version))
        .one(client)
        .await?
        .map(ScoreConfig::from);

    Ok(record)
}

pub async fn get_by_active_name(
    org_id: &str,
    name: &str,
) -> Result<Option<ScoreConfig>, errors::Error> {
    get_by_active_name_with(get_orm_client_ro().await, org_id, name).await
}

/// [`get_by_active_name`] on a given connection; pass the primary to see a just-committed write.
pub async fn get_by_active_name_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    name: &str,
) -> Result<Option<ScoreConfig>, errors::Error> {
    let record = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Name.eq(name))
        .filter(Column::IsActive.eq(true))
        .order_by(Column::Version, Order::Desc)
        .one(conn)
        .await?
        .map(ScoreConfig::from);

    Ok(record)
}

pub async fn get_versions(
    org_id: &str,
    entity_id: &str,
) -> Result<Vec<ScoreConfig>, errors::Error> {
    let client = get_orm_client_ro().await;

    let records = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityId.eq(entity_id))
        .order_by(Column::Version, Order::Desc)
        .all(client)
        .await?
        .into_iter()
        .map(ScoreConfig::from)
        .collect();

    Ok(records)
}

/// The exact `(entity_id, version)` rows named in `pins`, including versions a newer one
/// replaced; a deleted config (no active version left) returns none.
pub async fn get_pinned_versions_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    pins: &BTreeSet<(String, i32)>,
) -> Result<Vec<ScoreConfig>, errors::Error> {
    if pins.is_empty() {
        return Ok(Vec::new());
    }
    let pinned = pins
        .iter()
        .fold(Condition::any(), |pinned, (entity_id, version)| {
            pinned.add(
                Column::EntityId
                    .eq(entity_id.as_str())
                    .and(Column::Version.eq(*version)),
            )
        });
    let live = Query::select()
        .column(Column::EntityId)
        .from(Entity)
        .and_where(Column::OrgId.eq(org_id))
        .and_where(Column::IsActive.eq(true))
        .to_owned();
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(pinned)
        .filter(Column::EntityId.in_subquery(live))
        .all(conn)
        .await?
        .into_iter()
        .map(ScoreConfig::from)
        .collect())
}

/// Updating a score config deactivates its previous versions, so each entity
/// has one active row; the dedupe only guards legacy rows written before that
/// rule. Reads the primary: the web refetches this list right after a save, and a
/// lagging read-only replica would return the pre-save rows.
pub async fn get_all_by_org(org_id: &str) -> Result<Vec<ScoreConfig>, errors::Error> {
    let records: Vec<Model> = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::IsActive.eq(true))
        .order_by(Column::Name, Order::Asc)
        .order_by(Column::Version, Order::Desc)
        .all(get_orm_client_rw().await)
        .await?;

    // Keep the highest version per logical entity.
    let mut seen = std::collections::HashSet::new();
    Ok(records
        .into_iter()
        .map(ScoreConfig::from)
        .filter(|c| seen.insert(c.entity_id.clone()))
        .collect())
}

pub async fn delete(entity_id: &str, org_id: &str) -> Result<(), errors::Error> {
    delete_with(get_orm_client_rw().await, entity_id, org_id).await
}

/// Deactivates every version of the entity in one statement.
pub async fn delete_with<C: ConnectionTrait>(
    conn: &C,
    entity_id: &str,
    org_id: &str,
) -> Result<(), errors::Error> {
    Entity::update_many()
        .col_expr(Column::IsActive, Expr::value(false))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityId.eq(entity_id))
        .exec(conn)
        .await?;

    Ok(())
}

/// Atomically makes `config` the only active version of its entity.
pub async fn replace_active_version_with<C: TransactionTrait>(
    conn: &C,
    config: &ScoreConfig,
) -> Result<(), errors::Error> {
    let txn = conn.begin().await?;
    delete_with(&txn, &config.entity_id, &config.org_id).await?;
    add_with(&txn, config).await?;
    txn.commit().await?;

    Ok(())
}

pub async fn delete_all_by_org(org_id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(client)
        .await?;

    Ok(())
}

pub async fn exists(id: &str) -> Result<bool, errors::Error> {
    let client = get_orm_client_ro().await;
    let record = Entity::find().filter(Column::Id.eq(id)).one(client).await?;

    Ok(record.is_some())
}

/// Returns the latest version number for a given entity, or 0 if none exist.
pub async fn get_latest_version(org_id: &str, entity_id: &str) -> Result<i32, errors::Error> {
    get_latest_version_with(get_orm_client_ro().await, org_id, entity_id).await
}

pub async fn get_latest_version_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    entity_id: &str,
) -> Result<i32, errors::Error> {
    let model = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityId.eq(entity_id))
        .order_by(Column::Version, Order::Desc)
        .one(conn)
        .await?
        .map(|m| m.version)
        .unwrap_or(0);

    Ok(model)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_model() -> Model {
        Model {
            id: "sc-1".to_string(),
            org_id: "myorg".to_string(),
            entity_id: "scfg-entity-1".to_string(),
            name: "faithfulness".to_string(),
            version: 2,
            data_type: "numeric".to_string(),
            description: Some("Measures factual accuracy".to_string()),
            numeric_range: Some(serde_json::json!({"min": 0.0, "max": 1.0})),
            categories: None,
            healthy_threshold: Some(serde_json::json!({"direction": "gte", "value": 0.7})),
            is_active: true,
            created_at: 1000,
            updated_at: 2000,
        }
    }

    #[test]
    fn test_score_config_from_model_fields() {
        let model = make_model();
        let sc = ScoreConfig::from(model);
        assert_eq!(sc.id, "sc-1");
        assert_eq!(sc.org_id, "myorg");
        assert_eq!(sc.entity_id, "scfg-entity-1");
        assert_eq!(sc.name, "faithfulness");
        assert_eq!(sc.version, 2);
        assert_eq!(sc.data_type, ScoreConfigDataType::Numeric);
        assert!(sc.is_active);
        assert!(sc.categories.is_none());
    }

    #[test]
    fn test_score_config_from_model_categorical() {
        let mut model = make_model();
        model.data_type = "categorical".to_string();
        model.numeric_range = None;
        model.categories = Some(serde_json::json!(["excellent", "good", "poor"]));
        model.healthy_threshold =
            Some(serde_json::json!({"healthy_categories": ["excellent", "good"]}));
        let sc = ScoreConfig::from(model);
        assert_eq!(sc.data_type, ScoreConfigDataType::Categorical);
        assert!(sc.categories.is_some());
        assert!(sc.numeric_range.is_none());
    }

    #[test]
    fn test_score_config_from_model_boolean() {
        let mut model = make_model();
        model.data_type = "boolean".to_string();
        model.numeric_range = None;
        model.healthy_threshold = Some(serde_json::json!({"healthy_value": true}));
        let sc = ScoreConfig::from(model);
        assert_eq!(sc.data_type, ScoreConfigDataType::Boolean);
        assert!(sc.numeric_range.is_none());
    }

    #[tokio::test]
    async fn replacing_a_version_leaves_one_active_row_and_never_none() {
        let db = sea_orm::Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&table)).await.unwrap();

        let mut config = ScoreConfig::from(make_model());
        config.version = 1;
        add_with(&db, &config).await.unwrap();

        // The pool has one connection, so each writer await lets a waiting read interleave.
        let writer = async {
            for version in 2..=20 {
                config.id = format!("sc-{version}");
                config.version = version;
                replace_active_version_with(&db, &config).await.unwrap();
            }
        };
        let reader = async {
            let mut misses = 0;
            for _ in 0..200 {
                if get_by_active_name_with(&db, "myorg", "faithfulness")
                    .await
                    .unwrap()
                    .is_none()
                {
                    misses += 1;
                }
                tokio::task::yield_now().await;
            }
            misses
        };
        let ((), misses) = tokio::join!(writer, reader);
        assert_eq!(misses, 0);

        let active: Vec<Model> = Entity::find()
            .filter(Column::EntityId.eq("scfg-entity-1"))
            .filter(Column::IsActive.eq(true))
            .all(&db)
            .await
            .unwrap();
        assert_eq!(active.len(), 1);
        assert_eq!(active[0].version, 20);
    }
}
