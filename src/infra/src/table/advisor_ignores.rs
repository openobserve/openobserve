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

//! Telemetry Advisor ignores: judgments a user took off the list until someone restores them.

use sea_orm::{
    ActiveValue::Set, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QueryOrder,
    SqlErr,
};

use super::entity::advisor_ignores::{ActiveModel, Column, Entity, Model};
use crate::errors::{DbError, Error};

/// What a user ignores; `field` is empty for a judgment about the whole stream.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewIgnore {
    pub kind: String,
    pub stream_type: String,
    pub stream_name: String,
    pub field: String,
    pub reason: Option<String>,
    pub created_by: String,
}

pub async fn list<C: ConnectionTrait>(conn: &C, org: &str) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .order_by_desc(Column::CreatedAt)
        .order_by_asc(Column::Id)
        .all(conn)
        .await?)
}

/// An ignore that already exists fails with `DbError::UniqueViolation`.
pub async fn add<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
    ignore: NewIgnore,
    now: i64,
) -> Result<Model, Error> {
    let row = ActiveModel {
        id: Set(id.to_string()),
        org: Set(org.to_string()),
        kind: Set(ignore.kind),
        stream_type: Set(ignore.stream_type),
        stream_name: Set(ignore.stream_name),
        field: Set(ignore.field),
        reason: Set(ignore.reason),
        created_by: Set(ignore.created_by),
        created_at: Set(now),
    };
    Entity::insert(row)
        .exec_without_returning(conn)
        .await
        .map_err(unique_violation)?;
    Entity::find_by_id(id)
        .one(conn)
        .await?
        .ok_or_else(|| Error::DbError(DbError::SeaORMError("ignore vanished after insert".into())))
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

/// Restores the judgment; `false` when the org holds no such ignore.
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

    fn ignore(field: &str) -> NewIgnore {
        NewIgnore {
            kind: "index_remove".into(),
            stream_type: "logs".into(),
            stream_name: "app".into(),
            field: field.into(),
            reason: Some("kept for audits".into()),
            created_by: "u@acme".into(),
        }
    }

    #[tokio::test]
    async fn an_ignore_is_listed_once_per_target_and_only_in_its_org() {
        let db = db().await;
        let row = add(&db, "acme", "i1", ignore("host"), 10).await.unwrap();
        assert_eq!((row.field.as_str(), row.created_at), ("host", 10));
        let again = add(&db, "acme", "i2", ignore("host"), 11).await;
        assert!(matches!(
            again,
            Err(Error::DbError(DbError::UniqueViolation))
        ));
        add(&db, "acme", "i3", ignore(""), 12).await.unwrap();
        add(&db, "globex", "i4", ignore("host"), 13).await.unwrap();
        let ids: Vec<String> = list(&db, "acme")
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.id)
            .collect();
        assert_eq!(ids, vec!["i3", "i1"]);
        assert!(get(&db, "globex", "i1").await.unwrap().is_none());
    }

    #[tokio::test]
    async fn a_restore_removes_only_the_named_ignore_of_that_org() {
        let db = db().await;
        add(&db, "acme", "i1", ignore("host"), 10).await.unwrap();
        assert!(!delete(&db, "globex", "i1").await.unwrap());
        assert!(delete(&db, "acme", "i1").await.unwrap());
        assert!(!delete(&db, "acme", "i1").await.unwrap());
        add(&db, "acme", "i2", ignore("host"), 11).await.unwrap();
        delete_by_org(&db, "acme").await.unwrap();
        assert!(list(&db, "acme").await.unwrap().is_empty());
    }
}
