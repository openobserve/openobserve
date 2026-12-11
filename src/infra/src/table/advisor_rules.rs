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

//! Telemetry Advisor rules: drops a user applied and the Advisor tracks, one per target.

use sea_orm::{
    ActiveValue::Set, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QueryOrder,
    SqlErr,
};

pub use super::entity::advisor_rules::Model;
use super::entity::advisor_rules::{ActiveModel, Column, Entity};
use crate::errors::{DbError, Error};

/// A rule as the user registers it; the Fleet and pipeline columns stay empty until 1b.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewRule {
    pub id: String,
    pub stream_type: String,
    pub stream_name: String,
    pub kind: String,
    pub condition: Option<String>,
    pub field: Option<String>,
    pub target_hash: String,
    pub path: String,
    pub state: String,
    pub reported_by_user: bool,
    pub registered_by: String,
}

pub async fn list<C: ConnectionTrait>(conn: &C, org: &str) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .order_by_desc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .all(conn)
        .await?)
}

pub async fn get<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find_by_id(id)
        .filter(Column::Org.eq(org))
        .one(conn)
        .await?)
}

/// The tracked rule with the same target, if any.
pub async fn find_target<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    stream_type: &str,
    stream_name: &str,
    kind: &str,
    target_hash: &str,
) -> Result<Option<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::StreamType.eq(stream_type))
        .filter(Column::StreamName.eq(stream_name))
        .filter(Column::Kind.eq(kind))
        .filter(Column::TargetHash.eq(target_hash))
        .one(conn)
        .await?)
}

/// A rule whose id or target is already tracked fails with `DbError::UniqueViolation`.
pub async fn add<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    rule: NewRule,
    now: i64,
) -> Result<Model, Error> {
    let id = rule.id.clone();
    let row = ActiveModel {
        id: Set(rule.id),
        org: Set(org.to_string()),
        stream_type: Set(rule.stream_type),
        stream_name: Set(rule.stream_name),
        kind: Set(rule.kind),
        condition: Set(rule.condition),
        field: Set(rule.field),
        target_hash: Set(rule.target_hash),
        path: Set(rule.path),
        fleet_config_id: Set(None),
        fleet_base_version: Set(None),
        fleet_pipeline: Set(None),
        fleet_exporter: Set(None),
        pipeline_id: Set(None),
        state: Set(rule.state),
        reported_by_user: Set(rule.reported_by_user),
        registered_by: Set(Some(rule.registered_by)),
        registered_at: Set(Some(now)),
        created_at: Set(now),
    };
    Entity::insert(row)
        .exec_without_returning(conn)
        .await
        .map_err(unique_violation)?;
    Entity::find_by_id(id)
        .one(conn)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("rule vanished after insert".into())))
}

/// Stops tracking; `false` when the org holds no such rule.
pub async fn delete<C: ConnectionTrait>(conn: &C, org: &str, id: &str) -> Result<bool, Error> {
    let result = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

pub async fn delete_by_org<C: ConnectionTrait>(conn: &C, org: &str) -> Result<(), Error> {
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(conn)
        .await?;
    Ok(())
}

fn unique_violation(e: DbErr) -> Error {
    match e.sql_err() {
        Some(SqlErr::UniqueConstraintViolation(_)) => Error::DbError(DbError::UniqueViolation),
        _ => e.into(),
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection};

    use super::*;
    use crate::table::migration::create_advisor_tables_for_test;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        create_advisor_tables_for_test(&db).await.unwrap();
        db
    }

    fn rule(id: &str, hash: &str) -> NewRule {
        NewRule {
            id: id.into(),
            stream_type: "logs".into(),
            stream_name: "app".into(),
            kind: "rows".into(),
            condition: Some("{}".into()),
            field: None,
            target_hash: hash.into(),
            path: "collector_manual".into(),
            state: "registered".into(),
            reported_by_user: true,
            registered_by: "u@acme".into(),
        }
    }

    #[tokio::test]
    async fn a_target_is_tracked_once_per_org() {
        let db = db().await;
        let row = add(&db, "acme", rule("r1", "h1"), 10).await.unwrap();
        assert_eq!((row.registered_at, row.created_at), (Some(10), 10));
        assert_eq!(row.registered_by.as_deref(), Some("u@acme"));
        let again = add(&db, "acme", rule("r2", "h1"), 11).await;
        assert!(matches!(
            again,
            Err(Error::DbError(DbError::UniqueViolation))
        ));
        let same_id = add(&db, "globex", rule("r1", "h9"), 11).await;
        assert!(matches!(
            same_id,
            Err(Error::DbError(DbError::UniqueViolation))
        ));
        add(&db, "acme", rule("r3", "h2"), 12).await.unwrap();
        add(&db, "globex", rule("r4", "h1"), 13).await.unwrap();
        let ids: Vec<String> = list(&db, "acme")
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(ids, vec!["r3", "r1"]);
        let found = find_target(&db, "acme", "logs", "app", "rows", "h1")
            .await
            .unwrap();
        assert_eq!(found.map(|r| r.id).as_deref(), Some("r1"));
        assert!(get(&db, "globex", "r1").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn stop_tracking_frees_the_target() {
        let db = db().await;
        add(&db, "acme", rule("r1", "h1"), 10).await.unwrap();
        assert!(!delete(&db, "globex", "r1").await.unwrap());
        assert!(delete(&db, "acme", "r1").await.unwrap());
        assert!(!delete(&db, "acme", "r1").await.unwrap());
        add(&db, "acme", rule("r2", "h1"), 11).await.unwrap();
        delete_by_org(&db, "acme").await.unwrap();
        assert!(list(&db, "acme").await.unwrap().is_empty());
    }
}
