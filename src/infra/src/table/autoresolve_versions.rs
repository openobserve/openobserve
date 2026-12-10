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

//! `autoresolve_versions`: the goal and connections of a saved AutoResolve at each save that
//! changed them; a version is written once and never edited.

use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, QueryFilter, QueryOrder,
    Set, SqlErr,
};

use super::entity::autoresolve_versions::{ActiveModel, Column, Entity, Model};
use crate::{
    db::get_orm_client_rw,
    errors::{DbError, Error},
};

/// The row a version is inserted as.
#[derive(Debug, Clone)]
pub struct NewVersion {
    pub org: String,
    pub autoresolve_id: String,
    pub n: i32,
    pub goal: String,
    /// JSON text, as the `autoresolve` row stores it.
    pub connection_ids: String,
    pub connection_names: String,
    pub saved_by: String,
    pub saved_at_us: i64,
}

/// A version number already written fails with `DbError::UniqueViolation`.
pub async fn insert_with<C: ConnectionTrait>(
    conn: &C,
    version: NewVersion,
) -> Result<Model, Error> {
    ActiveModel {
        org: Set(version.org),
        autoresolve_id: Set(version.autoresolve_id),
        n: Set(version.n),
        goal: Set(version.goal),
        connection_ids: Set(version.connection_ids),
        connection_names: Set(version.connection_names),
        saved_by: Set(version.saved_by),
        saved_at_us: Set(version.saved_at_us),
    }
    .insert(conn)
    .await
    .map_err(unique_violation)
}

pub async fn get(org: &str, autoresolve_id: &str, n: i32) -> Result<Option<Model>, Error> {
    get_with(get_orm_client_rw().await, org, autoresolve_id, n).await
}

pub async fn get_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
    n: i32,
) -> Result<Option<Model>, Error> {
    let key = (org.to_string(), autoresolve_id.to_string(), n);
    Ok(Entity::find_by_id(key).one(conn).await?)
}

/// The AutoResolve's versions, newest first.
pub async fn list(org: &str, autoresolve_id: &str) -> Result<Vec<Model>, Error> {
    list_with(get_orm_client_rw().await, org, autoresolve_id).await
}

pub async fn list_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
) -> Result<Vec<Model>, Error> {
    Ok(Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.eq(autoresolve_id))
        .order_by_desc(Column::N)
        .all(conn)
        .await?)
}

pub async fn delete_for_autoresolve_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    autoresolve_id: &str,
) -> Result<u64, Error> {
    let res = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::AutoresolveId.eq(autoresolve_id))
        .exec(conn)
        .await?;
    Ok(res.rows_affected)
}

pub async fn delete_by_org(org: &str) -> Result<u64, Error> {
    let res = Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(res.rows_affected)
}

fn unique_violation(e: DbErr) -> Error {
    match e.sql_err() {
        Some(SqlErr::UniqueConstraintViolation(_)) => Error::DbError(DbError::UniqueViolation),
        _ => e.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::table::autoresolve_test_support::{backends, drop_schema};

    fn version(autoresolve_id: &str, n: i32) -> NewVersion {
        NewVersion {
            org: "acme".into(),
            autoresolve_id: autoresolve_id.into(),
            n,
            goal: format!("goal {n}"),
            connection_ids: r#"["c1"]"#.into(),
            connection_names: r#"{"c1":"k8s"}"#.into(),
            saved_by: "ada@example.com".into(),
            saved_at_us: i64::from(n),
        }
    }

    #[tokio::test]
    async fn a_version_is_written_once_and_listed_newest_first() {
        for (backend, db, schema) in backends().await {
            for (flow, n) in [("f1", 1), ("f1", 2), ("f2", 1)] {
                insert_with(&db, version(flow, n)).await.unwrap();
            }
            let again = insert_with(&db, version("f1", 2)).await;
            let taken = matches!(again, Err(Error::DbError(DbError::UniqueViolation)));
            assert!(taken, "{backend}: {again:?}");

            let of_f1 = list_with(&db, "acme", "f1").await.unwrap();
            let numbers: Vec<i32> = of_f1.iter().map(|v| v.n).collect();
            assert_eq!(numbers, [2, 1], "{backend}");
            let second = get_with(&db, "acme", "f1", 2).await.unwrap().unwrap();
            assert_eq!(second.goal, "goal 2", "{backend}");
            assert!(get_with(&db, "acme", "f1", 3).await.unwrap().is_none());
            assert!(get_with(&db, "other", "f1", 1).await.unwrap().is_none());

            let gone = delete_for_autoresolve_with(&db, "acme", "f1").await;
            assert_eq!(gone.unwrap(), 2, "{backend}");
            assert_eq!(list_with(&db, "acme", "f2").await.unwrap().len(), 1);
            drop_schema(schema).await;
        }
    }
}
