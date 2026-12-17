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

//! Secret store rows. Every query names the org, so one org's id or name never reaches
//! another org's row.

use config::meta::secret_refs::fold_name;
use sea_orm::{
    ActiveValue::NotSet,
    ColumnTrait, ConnectionTrait, DbErr, EntityTrait, FromQueryResult, IntoActiveModel,
    QueryFilter, QueryOrder, QuerySelect, Set, SqlErr,
    sea_query::{Expr, Func},
};

use super::entity::org_secrets::{ActiveModel, Column, Entity};
pub use super::entity::org_secrets::{Ciphertext, Model};
use crate::{db::get_orm_client_rw, errors};

pub const SOURCE_LOCAL: &str = "local";
pub const SOURCE_POINTER: &str = "pointer";
/// What every new row holds in the legacy `allowed_hosts` column.
pub const NO_HOSTS: &str = "[]";

/// A row without its ciphertext, so a list does not load every sealed value.
#[derive(Clone, Debug, PartialEq, Eq, FromQueryResult)]
pub struct Listed {
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub description: String,
    pub source: String,
    pub backend_id: String,
    pub locator: String,
    pub version: String,
    pub json_key: String,
    pub created_by: String,
    pub updated_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    pub has_value: bool,
}

pub async fn list<C: ConnectionTrait>(conn: &C, org_id: &str) -> Result<Vec<Listed>, DbErr> {
    Entity::find()
        .select_only()
        .columns([
            Column::Id,
            Column::OrgId,
            Column::Name,
            Column::Description,
            Column::Source,
            Column::BackendId,
            Column::Locator,
            Column::Version,
            Column::JsonKey,
            Column::CreatedBy,
            Column::UpdatedBy,
            Column::CreatedAt,
            Column::UpdatedAt,
        ])
        .expr_as(Column::Ciphertext.ne(""), "has_value")
        .filter(Column::OrgId.eq(org_id))
        .order_by_asc(Column::Name)
        .into_model::<Listed>()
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

/// Holds the row until the caller's transaction ends; no-op lock on SQLite's single writer.
pub async fn get_for_update<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Model>, DbErr> {
    by_id(org_id, id).lock_exclusive().one(conn).await
}

/// Case-insensitive: the first by name of the rows whose name folds to `name`'s, so `is_some`
/// means the name is taken in any case.
pub async fn get_by_name<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    name: &str,
) -> Result<Option<Model>, DbErr> {
    by_name(org_id, name).one(conn).await
}

/// Unlocked: one row holds value and locator, so a read during a PUT sees the old row whole.
/// Case-insensitive; two legacy rows folding to one name both come back, for the caller to refuse.
pub async fn get_by_names<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    names: &[&str],
) -> Result<Vec<Model>, DbErr> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    by_names(org_id, names).all(conn).await
}

/// Taken by a save that references the secrets, so a delete under `FOR UPDATE` waits for it.
/// Case-insensitive, as [`get_by_names`].
pub async fn get_by_names_for_share<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    names: &[&str],
) -> Result<Vec<Model>, DbErr> {
    if names.is_empty() {
        return Ok(Vec::new());
    }
    by_names(org_id, names).lock_shared().all(conn).await
}

/// Whether any secret points into this backend, for its delete; one indexed row at most.
pub async fn has_pointer_to<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    backend_id: &str,
) -> Result<bool, DbErr> {
    let found = Entity::find()
        .select_only()
        .column(Column::Id)
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::BackendId.eq(backend_id))
        .limit(1)
        .into_tuple::<String>()
        .one(conn)
        .await?;
    Ok(found.is_some())
}

/// A taken name fails with a unique violation; see [`is_name_taken`].
pub async fn insert<C: ConnectionTrait>(conn: &C, mut row: Model) -> Result<(), DbErr> {
    row.allowed_hosts = NO_HOSTS.to_string();
    Entity::insert(row.into_active_model()).exec(conn).await?;
    Ok(())
}

/// Writes the mutable fields of the row with this `(org_id, id)`; false when there is none.
/// Name, source, creator and creation time are immutable and never written.
pub async fn update<C: ConnectionTrait>(conn: &C, row: Model) -> Result<bool, DbErr> {
    let active = ActiveModel {
        id: NotSet,
        org_id: NotSet,
        name: NotSet,
        description: Set(row.description),
        source: NotSet,
        ciphertext: Set(row.ciphertext),
        backend_id: Set(row.backend_id),
        locator: Set(row.locator),
        version: Set(row.version),
        json_key: Set(row.json_key),
        allowed_hosts: NotSet,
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

fn by_name(org_id: &str, name: &str) -> sea_orm::Select<Entity> {
    by_names(org_id, &[name])
}

/// Names are ASCII, so SQL `UPPER` folds them as [`fold_name`] does on both stores.
fn by_names(org_id: &str, names: &[&str]) -> sea_orm::Select<Entity> {
    let folded = names.iter().map(|name| fold_name(name));
    Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Expr::expr(Func::upper(Expr::col(Column::Name))).is_in(folded))
        .order_by_asc(Column::Name)
        .order_by_asc(Column::Id)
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
            description: String::new(),
            source: SOURCE_LOCAL.to_string(),
            ciphertext: format!("sealed-{id}").into(),
            backend_id: String::new(),
            locator: String::new(),
            version: String::new(),
            json_key: String::new(),
            allowed_hosts: r#"["api.example.com"]"#.to_string(),
            created_by: "a@example.com".to_string(),
            updated_by: "a@example.com".to_string(),
            created_at: 1,
            updated_at: 1,
        }
    }

    #[tokio::test]
    async fn debug_output_never_shows_the_ciphertext() {
        let db = db().await;
        insert(&db, row("o1", "s1", "TOKEN")).await.unwrap();
        let read = get(&db, "o1", "s1").await.unwrap().unwrap();
        assert_eq!(read.ciphertext.as_str(), "sealed-s1");
        let active = read.clone().into_active_model();
        for shown in [
            format!("{read:?}"),
            format!("{read:#?}"),
            format!("{active:?}"),
        ] {
            assert!(!shown.contains("sealed-s1"), "{shown}");
        }
    }

    #[tokio::test]
    async fn reads_and_writes_never_cross_orgs() {
        let db = db().await;
        insert(&db, row("o1", "s1", "TOKEN")).await.unwrap();
        insert(&db, row("o2", "s2", "TOKEN")).await.unwrap();

        assert!(get(&db, "o2", "s1").await.unwrap().is_none());
        assert!(get_for_update(&db, "o2", "s1").await.unwrap().is_none());
        assert_eq!(
            get_by_name(&db, "o1", "TOKEN").await.unwrap().unwrap().id,
            "s1"
        );
        let shared = get_by_names_for_share(&db, "o2", &["TOKEN", "OTHER"])
            .await
            .unwrap();
        assert_eq!(shared.len(), 1);
        assert_eq!(shared[0].id, "s2");
        let read = get_by_names(&db, "o2", &["TOKEN", "OTHER"]).await.unwrap();
        assert_eq!(read, shared);
        assert!(get_by_names(&db, "o2", &[]).await.unwrap().is_empty());

        let mut foreign = row("o2", "s1", "TOKEN");
        foreign.description = "hijack".to_string();
        assert!(!update(&db, foreign).await.unwrap());
        assert!(!delete(&db, "o2", "s1").await.unwrap());
        assert_eq!(get(&db, "o1", "s1").await.unwrap().unwrap().description, "");
    }

    #[tokio::test]
    async fn names_are_unique_per_org_and_immutable_on_update() {
        let db = db().await;
        insert(&db, row("o1", "s1", "TOKEN")).await.unwrap();
        let taken = insert(&db, row("o1", "s9", "TOKEN")).await.unwrap_err();
        assert!(is_name_taken(&taken), "{taken}");

        let mut edited = row("o1", "s1", "RENAMED");
        edited.source = SOURCE_POINTER.to_string();
        edited.description = "new".to_string();
        edited.updated_at = 7;
        assert!(update(&db, edited).await.unwrap());
        let stored = get(&db, "o1", "s1").await.unwrap().unwrap();
        assert_eq!(
            (stored.name.as_str(), stored.source.as_str()),
            ("TOKEN", SOURCE_LOCAL)
        );
        assert_eq!((stored.description.as_str(), stored.updated_at), ("new", 7));
    }

    #[tokio::test]
    async fn backend_scan_and_list_are_scoped_and_ordered() {
        let db = db().await;
        for (org, id, name, backend) in [
            ("o1", "s1", "B", "k1"),
            ("o1", "s2", "A", "k1"),
            ("o1", "s3", "C", ""),
            ("o2", "s4", "A", "k1"),
        ] {
            let mut entry = row(org, id, name);
            entry.backend_id = backend.to_string();
            if id == "s3" {
                entry.ciphertext = String::new().into();
            }
            insert(&db, entry).await.unwrap();
        }
        let listed = list(&db, "o1").await.unwrap();
        let names: Vec<_> = listed.iter().map(|r| r.name.as_str()).collect();
        assert_eq!(names, ["A", "B", "C"]);
        let set: Vec<_> = listed.iter().map(|r| r.has_value).collect();
        assert_eq!(set, [true, true, false]);
        assert!(has_pointer_to(&db, "o1", "k1").await.unwrap());
        assert!(!has_pointer_to(&db, "o1", "k2").await.unwrap());
        assert!(!has_pointer_to(&db, "o3", "k1").await.unwrap());
        assert!(
            get_by_names_for_share(&db, "o1", &[])
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn name_lookups_ignore_case_and_return_every_colliding_row() {
        let db = db().await;
        insert(&db, row("o1", "s1", "api_key")).await.unwrap();
        insert(&db, row("o1", "s2", "API_KEY")).await.unwrap();
        insert(&db, row("o1", "s3", "OTHER")).await.unwrap();
        insert(&db, row("o2", "s4", "Api_Key")).await.unwrap();

        let taken = get_by_name(&db, "o1", "Api_key").await.unwrap().unwrap();
        assert_eq!(taken.id, "s2");
        assert!(get_by_name(&db, "o1", "MISSING").await.unwrap().is_none());
        let ids = |rows: Vec<Model>| rows.into_iter().map(|r| r.id).collect::<Vec<_>>();
        let read = get_by_names(&db, "o1", &["API_KEY", "other"])
            .await
            .unwrap();
        assert_eq!(ids(read), ["s2", "s3", "s1"]);
        let shared = get_by_names_for_share(&db, "o2", &["api_key"])
            .await
            .unwrap();
        assert_eq!(ids(shared), ["s4"]);
    }

    #[tokio::test]
    async fn the_legacy_hosts_column_is_written_empty_and_never_updated() {
        let db = db().await;
        insert(&db, row("o1", "s1", "TOKEN")).await.unwrap();
        assert_eq!(
            get(&db, "o1", "s1").await.unwrap().unwrap().allowed_hosts,
            NO_HOSTS
        );
        assert!(update(&db, row("o1", "s1", "TOKEN")).await.unwrap());
        assert_eq!(
            get(&db, "o1", "s1").await.unwrap().unwrap().allowed_hosts,
            NO_HOSTS
        );
    }

    #[tokio::test]
    async fn org_delete_spares_a_sibling_org_with_a_shared_prefix() {
        let db = db().await;
        insert(&db, row("acme", "s1", "A")).await.unwrap();
        insert(&db, row("acme", "s2", "B")).await.unwrap();
        insert(&db, row("acme2", "s3", "A")).await.unwrap();
        assert_eq!(delete_by_org_in(&db, "acme").await.unwrap(), 2);
        assert!(list(&db, "acme").await.unwrap().is_empty());
        assert_eq!(list(&db, "acme2").await.unwrap().len(), 1);
    }
}
