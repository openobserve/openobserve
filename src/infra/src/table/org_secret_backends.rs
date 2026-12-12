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

//! Secret store backend rows. Every query names the org, so a pointer to another org's backend
//! finds nothing.

use sea_orm::{
    ActiveValue::NotSet, ColumnTrait, ConnectionTrait, DbErr, EntityTrait, IntoActiveModel,
    QueryFilter, QueryOrder, QuerySelect, Set, SqlErr,
};

pub use super::entity::org_secret_backends::Model;
use super::entity::org_secret_backends::{ActiveModel, Column, Entity};
use crate::{db::get_orm_client_rw, errors};

pub const AUTH_STATIC: &str = "static";
pub const AUTH_MAPPED: &str = "mapped";

pub async fn list<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<Vec<Model>, DbErr> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .order_by_asc(Column::Name)
        .all(conn)
        .await
}

pub async fn get<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Model>, DbErr> {
    by_id(org_id, id).one(conn).await
}

/// Taken by a pointer create or edit, so a backend delete under `FOR UPDATE` waits for it.
pub async fn get_for_share<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Model>, DbErr> {
    by_id(org_id, id).lock_shared().one(conn).await
}

/// Taken by backend edits and deletes before their pointer scan.
pub async fn get_for_update<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Model>, DbErr> {
    by_id(org_id, id).lock_exclusive().one(conn).await
}

/// A taken name fails with a unique violation; see [`is_name_taken`].
pub async fn insert<C: ConnectionTrait>(conn: &C, row: Model) -> Result<(), DbErr> {
    Entity::insert(row.into_active_model()).exec(conn).await?;
    Ok(())
}

/// Writes the mutable fields of the row with this `(org_id, id)`; false when there is none.
/// Name, provider, external id, creator and creation time are immutable and never written.
pub async fn update<C: ConnectionTrait>(conn: &C, row: Model) -> Result<bool, DbErr> {
    let active = ActiveModel {
        id: NotSet,
        org_id: NotSet,
        name: NotSet,
        provider: NotSet,
        auth_mode: Set(row.auth_mode),
        config: Set(row.config),
        ciphertext: Set(row.ciphertext),
        external_id: NotSet,
        created_by: NotSet,
        updated_by: Set(row.updated_by),
        created_at: NotSet,
        updated_at: Set(row.updated_at),
    };
    let result = Entity::update_many()
        .set(active)
        .filter(Column::OrgId.eq(row.org_id))
        .filter(Column::Id.eq(row.id))
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

pub async fn delete<C: ConnectionTrait>(conn: &C, org_id: &str, id: &str) -> Result<bool, DbErr> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(result.rows_affected > 0)
}

pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    delete_by_org_in(get_orm_client_rw().await, org_id).await?;
    Ok(())
}

/// Matches the exact `org_id` only, so a sibling org with a shared prefix keeps its rows.
pub async fn delete_by_org_in<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<u64, DbErr> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(conn)
        .await?;
    Ok(result.rows_affected)
}

pub fn is_name_taken(error: &DbErr) -> bool {
    matches!(error.sql_err(), Some(SqlErr::UniqueConstraintViolation(_)))
}

fn by_id(org_id: &str, id: &str) -> sea_orm::Select<Entity> {
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectOptions, Database, DatabaseConnection};

    use super::*;
    use crate::table::create_secret_store_tables_for_test;

    async fn db() -> DatabaseConnection {
        let mut options = ConnectOptions::new("sqlite::memory:".to_string());
        options.max_connections(1);
        let db = Database::connect(options).await.unwrap();
        create_secret_store_tables_for_test(&db).await.unwrap();
        db
    }

    fn row(org_id: &str, id: &str, name: &str) -> Model {
        Model {
            id: id.to_string(),
            org_id: org_id.to_string(),
            name: name.to_string(),
            provider: "aws".to_string(),
            auth_mode: AUTH_STATIC.to_string(),
            config: r#"{"region":"us-east-1"}"#.to_string(),
            ciphertext: format!("sealed-{id}").into(),
            external_id: String::new(),
            created_by: "a@example.com".to_string(),
            updated_by: "a@example.com".to_string(),
            created_at: 1,
            updated_at: 1,
        }
    }

    #[tokio::test]
    async fn debug_output_never_shows_the_ciphertext() {
        let db = db().await;
        insert(&db, row("o1", "b1", "TOKEN")).await.unwrap();
        let read = get(&db, "o1", "b1").await.unwrap().unwrap();
        assert_eq!(read.ciphertext.as_str(), "sealed-b1");
        let active = read.clone().into_active_model();
        for shown in [
            format!("{read:?}"),
            format!("{read:#?}"),
            format!("{active:?}"),
        ] {
            assert!(!shown.contains("sealed-b1"), "{shown}");
        }
    }

    #[tokio::test]
    async fn reads_and_writes_never_cross_orgs() {
        let db = db().await;
        insert(&db, row("o1", "b1", "prod")).await.unwrap();
        insert(&db, row("o2", "b2", "prod")).await.unwrap();
        for found in [
            get(&db, "o2", "b1").await.unwrap(),
            get_for_share(&db, "o2", "b1").await.unwrap(),
            get_for_update(&db, "o2", "b1").await.unwrap(),
        ] {
            assert!(found.is_none());
        }
        assert!(!update(&db, row("o2", "b1", "prod")).await.unwrap());
        assert!(!delete(&db, "o2", "b1").await.unwrap());
        assert_eq!(list(&db, "o1").await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn names_are_unique_per_org_and_provider_and_external_id_are_immutable() {
        let db = db().await;
        insert(&db, row("o1", "b1", "prod")).await.unwrap();
        let taken = insert(&db, row("o1", "b9", "prod")).await.unwrap_err();
        assert!(is_name_taken(&taken), "{taken}");

        let mut edited = row("o1", "b1", "renamed");
        edited.provider = "gcp".to_string();
        edited.config = "{}".to_string();
        edited.external_id = "changed".to_string();
        assert!(update(&db, edited).await.unwrap());
        let stored = get(&db, "o1", "b1").await.unwrap().unwrap();
        assert_eq!(
            (
                stored.name.as_str(),
                stored.provider.as_str(),
                stored.external_id.as_str()
            ),
            ("prod", "aws", "")
        );
        assert_eq!(stored.config, "{}");
    }

    #[tokio::test]
    async fn org_delete_spares_a_sibling_org_with_a_shared_prefix() {
        let db = db().await;
        insert(&db, row("acme", "b1", "A")).await.unwrap();
        insert(&db, row("acme", "b2", "B")).await.unwrap();
        insert(&db, row("acme2", "b3", "A")).await.unwrap();
        assert_eq!(delete_by_org_in(&db, "acme").await.unwrap(), 2);
        assert!(list(&db, "acme").await.unwrap().is_empty());
        assert_eq!(list(&db, "acme2").await.unwrap().len(), 1);
    }
}
