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

use config::meta::synthetics_variables::GLOBAL_ENVIRONMENT_NAME;
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, Set, SqlErr,
    TransactionTrait, sea_query::Expr,
};

use super::entity::synthetics_environments::{ActiveModel, Column, Entity, Model};
use crate::errors::{self, DbError, Error};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyntheticsEnvironmentRecord {
    pub id: String,
    pub org_id: String,
    pub name: String,
    pub description: String,
    pub owner: Option<String>,
    pub is_global: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl SyntheticsEnvironmentRecord {
    /// The OpenFGA object id: the environment id, which never changes and never clashes, so a
    /// renamed loser keeps its grants. The global environment keeps the shared `global` object.
    pub fn fga_key(&self) -> &str {
        fga_key(&self.id, self.is_global)
    }

    fn to_active_model(&self) -> ActiveModel {
        ActiveModel {
            id: Set(self.id.clone()),
            org_id: Set(self.org_id.clone()),
            name: Set(self.name.clone()),
            description: Set(self.description.clone()),
            owner: Set(self.owner.clone()),
            is_global: Set(self.is_global),
            created_at: Set(self.created_at),
            updated_at: Set(self.updated_at),
        }
    }
}

impl From<Model> for SyntheticsEnvironmentRecord {
    fn from(m: Model) -> Self {
        Self {
            id: m.id,
            org_id: m.org_id,
            name: m.name,
            description: m.description,
            owner: m.owner,
            is_global: m.is_global,
            created_at: m.created_at,
            updated_at: m.updated_at,
        }
    }
}

/// [`SyntheticsEnvironmentRecord::fga_key`] for callers that hold only the id and the flag.
pub fn fga_key(id: &str, is_global: bool) -> &str {
    if is_global {
        GLOBAL_ENVIRONMENT_NAME
    } else {
        id
    }
}

/// The global environment's id, derived from the org so every region and node mints the same row.
pub fn global_environment_id(org_id: &str) -> String {
    format!("{GLOBAL_ENVIRONMENT_NAME}_{org_id}")
}

/// The id for a new environment: a random KSUID, so a recreated name never reuses an old id.
/// Rows made before this keep their `{org_id}/{name}` id; both forms are opaque.
pub fn new_environment_id() -> String {
    config::ider::ksuid()
}

pub async fn add<C: ConnectionTrait>(
    conn: &C,
    record: &SyntheticsEnvironmentRecord,
) -> Result<(), errors::Error> {
    match Entity::insert(record.to_active_model()).exec(conn).await {
        Ok(_) => Ok(()),
        Err(e) => match e.sql_err() {
            Some(SqlErr::UniqueConstraintViolation(_)) => Err(duplicate_name(&record.name)),
            _ => Err(Error::DbError(DbError::SeaORMError(e.to_string()))),
        },
    }
}

pub async fn get_by_id<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<SyntheticsEnvironmentRecord>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .one(conn)
        .await?
        .map(SyntheticsEnvironmentRecord::from))
}

/// The org's global environment, inserted on first sight; `true` when this call inserted it.
pub async fn get_or_create_global<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<(SyntheticsEnvironmentRecord, bool), errors::Error> {
    if let Some(found) = get_by_name(conn, org_id, GLOBAL_ENVIRONMENT_NAME).await? {
        return Ok((found, false));
    }
    let record = SyntheticsEnvironmentRecord {
        id: global_environment_id(org_id),
        org_id: org_id.to_string(),
        name: GLOBAL_ENVIRONMENT_NAME.to_string(),
        description: String::new(),
        owner: None,
        is_global: true,
        // Zero in every region, so no region's copy ever wins a replication race over another's.
        created_at: 0,
        updated_at: 0,
    };
    match Entity::insert(record.to_active_model()).exec(conn).await {
        Ok(_) => Ok((record, true)),
        // Another node won the race; its row is the one to return.
        Err(e) if matches!(e.sql_err(), Some(SqlErr::UniqueConstraintViolation(_))) => {
            get_by_name(conn, org_id, GLOBAL_ENVIRONMENT_NAME)
                .await?
                .map(|found| (found, false))
                .ok_or_else(|| Error::DbError(DbError::SeaORMError(e.to_string())))
        }
        Err(e) => Err(Error::DbError(DbError::SeaORMError(e.to_string()))),
    }
}

/// Looks an environment up by the name the URL and OpenFGA both use.
pub async fn get_by_name<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    name: &str,
) -> Result<Option<SyntheticsEnvironmentRecord>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Name.eq(name))
        .one(conn)
        .await?
        // A case-insensitive collation matches `Prod` to `prod`; grants key on the exact name.
        .filter(|m| m.name == name)
        .map(SyntheticsEnvironmentRecord::from))
}

/// Every org's environments, for one-off passes such as the OpenFGA id migration.
pub async fn list_all<C: ConnectionTrait>(
    conn: &C,
) -> Result<Vec<SyntheticsEnvironmentRecord>, errors::Error> {
    Ok(Entity::find()
        .order_by_asc(Column::OrgId)
        .order_by_asc(Column::Id)
        .all(conn)
        .await?
        .into_iter()
        .map(SyntheticsEnvironmentRecord::from)
        .collect())
}

pub async fn list<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<Vec<SyntheticsEnvironmentRecord>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .order_by_asc(Column::Name)
        .all(conn)
        .await?
        .into_iter()
        .map(SyntheticsEnvironmentRecord::from)
        .collect())
}

/// Edits the description. The name is never written: names do not change after create, and a
/// loser rename that a replicated put made after the caller read the row must stay. Returns the
/// stored row, or `None` if the environment is gone.
pub async fn update<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
    description: &str,
    updated_at: i64,
) -> Result<Option<SyntheticsEnvironmentRecord>, errors::Error> {
    Entity::update_many()
        .col_expr(Column::Description, Expr::value(description))
        .col_expr(Column::UpdatedAt, Expr::value(updated_at))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    get_by_id(conn, org_id, id).await
}

/// Writes a row as another region has it, unless the stored copy is newer. A name clash renames the
/// loser.
pub async fn apply_upsert<C: TransactionTrait>(
    conn: &C,
    record: &SyntheticsEnvironmentRecord,
) -> Result<bool, errors::Error> {
    let txn = conn.begin().await?;
    let applied = apply_upsert_in(&txn, record).await?;
    txn.commit().await?;
    Ok(applied)
}

/// Deletes an environment and the variables scoped to it, in one transaction.
pub async fn delete<C: TransactionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<bool, errors::Error> {
    let txn = conn.begin().await?;
    super::synthetics_variables::delete_by_env(&txn, org_id, id).await?;
    let res = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(&txn)
        .await?;
    txn.commit().await?;
    Ok(res.rows_affected > 0)
}

/// Deletes an org's environments; its variables go first (`synthetics_variables_env_fk`).
pub async fn delete_by_org<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<(), errors::Error> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(conn)
        .await?;
    Ok(())
}

async fn apply_upsert_in<C: ConnectionTrait>(
    conn: &C,
    record: &SyntheticsEnvironmentRecord,
) -> Result<bool, errors::Error> {
    let mut record = record.clone();
    // Names never change after create, so a different name is a loser's rename. A rename is
    // one-way: keep the stored loser name against a stale message, and take the incoming loser
    // name when another region renamed this row and this region did not (the winner was deleted
    // here first). Both regions then end with the loser name, whichever way a resync runs.
    if let Some(stored) = get_by_id(conn, &record.org_id, &record.id).await? {
        if record.name != loser_name(&stored.name, &record.id) {
            record.name = stored.name;
        } else {
            // The rename is not an edit: apply it even when the stored copy is newer.
            Entity::update_many()
                .col_expr(Column::Name, Expr::value(&record.name))
                .filter(Column::OrgId.eq(&record.org_id))
                .filter(Column::Id.eq(&record.id))
                .exec(conn)
                .await?;
        }
    }
    // Two regions can create one name at once, each with its own random id. Every region runs
    // the same rule: the winner keeps the name and the loser is renamed, never deleted, so its
    // variables and check bindings stay valid in any message order.
    let rival = Entity::find()
        .filter(Column::OrgId.eq(&record.org_id))
        .filter(Column::Name.eq(&record.name))
        .filter(Column::Id.ne(&record.id))
        .one(conn)
        .await?
        .map(SyntheticsEnvironmentRecord::from);
    if let Some(rival) = rival {
        if incoming_wins(&record, &rival) {
            let renamed = loser_name(&rival.name, &rival.id);
            Entity::update_many()
                .col_expr(Column::Name, Expr::value(&renamed))
                .filter(Column::OrgId.eq(&rival.org_id))
                .filter(Column::Id.eq(&rival.id))
                .exec(conn)
                .await?;
            log_rename(&rival, &renamed, &record.id);
        } else {
            let renamed = loser_name(&record.name, &record.id);
            log_rename(&record, &renamed, &rival.id);
            record.name = renamed;
        }
    }
    let updated = Entity::update_many()
        .set(record.to_active_model())
        .filter(Column::OrgId.eq(&record.org_id))
        .filter(Column::Id.eq(&record.id))
        .filter(Column::UpdatedAt.lte(record.updated_at))
        .exec(conn)
        .await?;
    if updated.rows_affected > 0 {
        return Ok(true);
    }
    let inserted = Entity::insert(record.to_active_model())
        .on_conflict(
            sea_orm::sea_query::OnConflict::column(Column::Id)
                .do_nothing()
                .to_owned(),
        )
        .exec_without_returning(conn)
        .await?;
    Ok(inserted > 0)
}

/// `<name>.<id>` within the 64-char column. A user name cannot hold `.`, so a loser name never
/// clashes with one, and the id part keeps two losers apart. It depends only on the row, so
/// every region picks the same name in any message order. A legacy `{org}/{name}` id is
/// replaced by a digest of it.
pub fn loser_name(name: &str, id: &str) -> String {
    let suffix = if id.len() <= LOSER_SUFFIX_LEN && id.chars().all(|c| c.is_ascii_alphanumeric()) {
        id.to_string()
    } else {
        sha256::digest(id)[..LOSER_SUFFIX_LEN].to_string()
    };
    let base: String = name
        .chars()
        .take(NAME_MAX_CHARS - 1 - suffix.len())
        .collect();
    format!("{base}.{suffix}")
}

/// A KSUID is 27 chars.
const LOSER_SUFFIX_LEN: usize = 27;

/// `synthetics_environments.name` is `VARCHAR(64)`.
const NAME_MAX_CHARS: usize = 64;

/// `updated_at` stays as it is: each region would stamp its own time and the rows would differ.
fn log_rename(loser: &SyntheticsEnvironmentRecord, renamed: &str, winner_id: &str) {
    log::warn!(
        "[SYNTHETICS] environment renamed after a same-name race between regions: org={} id={} \
         name={} -> {} (the name now belongs to id={})",
        loser.org_id,
        loser.id,
        loser.name,
        renamed,
        winner_id
    );
}

/// Two ids for one `(org, name)`: the later `created_at` wins, then the lower id, in every
/// region. Later wins so a create that arrives before an older life's delete still survives.
fn incoming_wins(
    incoming: &SyntheticsEnvironmentRecord,
    stored: &SyntheticsEnvironmentRecord,
) -> bool {
    (incoming.created_at, std::cmp::Reverse(&incoming.id))
        > (stored.created_at, std::cmp::Reverse(&stored.id))
}

/// Written to be shown: `DbError` would prefix it with its own type names.
fn duplicate_name(name: &str) -> Error {
    Error::DuplicateName(format!("environment '{name}' already exists in this org"))
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectOptions, Database, DatabaseConnection, Schema};

    use super::*;

    /// One connection: separate connections to `sqlite::memory:` are separate databases.
    async fn db() -> DatabaseConnection {
        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        db.execute(backend.build(&schema.create_table_from_entity(Entity)))
            .await
            .unwrap();
        db
    }

    #[tokio::test]
    async fn the_global_environment_is_created_once_and_then_returned() {
        let db = db().await;
        assert!(list(&db, "acme").await.unwrap().is_empty());

        let (first, created) = get_or_create_global(&db, "acme").await.unwrap();
        assert!(created);
        assert!(first.is_global);
        assert_eq!(first.name, "global");
        assert_eq!(first.id, global_environment_id("acme"));
        assert_eq!(first.owner, None);
        assert_eq!((first.created_at, first.updated_at), (0, 0));

        let (second, created) = get_or_create_global(&db, "acme").await.unwrap();
        assert!(!created, "the second call must not insert");
        assert_eq!(second, first);
        assert_eq!(list(&db, "acme").await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn each_org_gets_its_own_global_environment() {
        let db = db().await;
        let (acme, _) = get_or_create_global(&db, "acme").await.unwrap();
        let (zeta, created) = get_or_create_global(&db, "zeta").await.unwrap();
        assert!(created);
        assert_ne!(acme.id, zeta.id);
    }

    #[tokio::test]
    async fn an_update_never_writes_the_global_flag() {
        let db = db().await;
        let (global, _) = get_or_create_global(&db, "acme").await.unwrap();
        assert!(
            update(&db, "acme", &global.id, "shared defaults", 2)
                .await
                .unwrap()
                .is_some()
        );
        let stored = get_by_id(&db, "acme", &global.id).await.unwrap().unwrap();
        assert!(stored.is_global);
        assert_eq!(stored.description, "shared defaults");
    }

    fn env(id: &str, description: &str, updated_at: i64) -> SyntheticsEnvironmentRecord {
        SyntheticsEnvironmentRecord {
            id: id.to_string(),
            org_id: "acme".to_string(),
            name: "staging".to_string(),
            description: description.to_string(),
            owner: None,
            is_global: false,
            created_at: 1,
            updated_at,
        }
    }

    #[tokio::test]
    async fn an_older_replicated_environment_never_overwrites_a_newer_one() {
        let db = db().await;
        assert!(
            apply_upsert(&db, &env("acme/staging", "new", 5))
                .await
                .unwrap()
        );
        assert!(
            !apply_upsert(&db, &env("acme/staging", "old", 3))
                .await
                .unwrap()
        );
        assert!(
            apply_upsert(&db, &env("acme/staging", "same", 5))
                .await
                .unwrap()
        );
        let stored = get_by_id(&db, "acme", "acme/staging")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.description, "same");
    }

    #[test]
    fn each_new_environment_gets_a_fresh_random_id() {
        let first = new_environment_id();
        let second = new_environment_id();
        assert_ne!(first, second);
        assert!(!first.contains('/'));
        assert_ne!(new_environment_id(), global_environment_id("acme"));
        assert!(!global_environment_id("acme").contains('/'));
    }

    #[test]
    fn the_later_life_wins_a_name_then_the_lower_id() {
        let mut older = env("b", "", 1);
        older.created_at = 10;
        let mut newer = env("c", "", 1);
        newer.created_at = 20;
        assert!(incoming_wins(&newer, &older));
        assert!(!incoming_wins(&older, &newer));
        let mut tie = env("a", "", 1);
        tie.created_at = 10;
        assert!(incoming_wins(&tie, &older));
        assert!(!incoming_wins(&older, &tie));
    }

    fn life(id: &str, created_at: i64) -> SyntheticsEnvironmentRecord {
        let mut record = env(id, id, 1);
        record.created_at = created_at;
        record
    }

    async fn name_of(db: &DatabaseConnection, id: &str) -> String {
        get_by_id(db, "acme", id).await.unwrap().unwrap().name
    }

    #[tokio::test]
    async fn a_later_rival_from_another_region_renames_the_local_life() {
        let db = db().await;
        let local = life("local", 10);
        add(&db, &local).await.unwrap();

        assert!(apply_upsert(&db, &life("remote", 20)).await.unwrap());
        assert_eq!(name_of(&db, "remote").await, "staging");
        assert_eq!(name_of(&db, "local").await, "staging.local");

        // A message sent before the rename still carries the old name; it must not take it back.
        let mut stale = local.clone();
        stale.updated_at = 2;
        assert!(apply_upsert(&db, &stale).await.unwrap());
        assert_eq!(name_of(&db, "local").await, "staging.local");
        assert_eq!(name_of(&db, "remote").await, "staging");
    }

    #[tokio::test]
    async fn an_older_rival_from_another_region_arrives_renamed() {
        let db = db().await;
        add(&db, &life("local", 20)).await.unwrap();

        assert!(apply_upsert(&db, &life("remote", 10)).await.unwrap());
        assert_eq!(name_of(&db, "local").await, "staging");
        assert_eq!(name_of(&db, "remote").await, "staging.remote");
    }

    /// Hengfei's sequence: X and Y race for `staging`, Y wins. Region A gets put(Y) then
    /// delete(Y), so X is `staging.x`. Region B deletes Y before put(X), so X is `staging`.
    #[tokio::test]
    async fn the_survivor_has_one_name_after_a_resync_in_either_direction() {
        async fn regions() -> (DatabaseConnection, DatabaseConnection) {
            let a = db().await;
            add(&a, &life("x", 10)).await.unwrap();
            apply_upsert(&a, &life("y", 20)).await.unwrap();
            Entity::delete_by_id("y").exec(&a).await.unwrap();
            assert_eq!(name_of(&a, "x").await, "staging.x");

            let b = db().await;
            apply_upsert(&b, &life("x", 10)).await.unwrap();
            assert_eq!(name_of(&b, "x").await, "staging");
            (a, b)
        }
        async fn resync(from: &DatabaseConnection, to: &DatabaseConnection) {
            let row = get_by_id(from, "acme", "x").await.unwrap().unwrap();
            apply_upsert(to, &row).await.unwrap();
        }

        let (a, b) = regions().await;
        // B edited the description after A renamed: the rename still reaches B.
        let mut edited = get_by_id(&b, "acme", "x").await.unwrap().unwrap();
        edited.updated_at = 9;
        apply_upsert(&b, &edited).await.unwrap();
        resync(&a, &b).await;
        assert_eq!(name_of(&b, "x").await, "staging.x");
        resync(&b, &a).await;
        assert_eq!(name_of(&a, "x").await, "staging.x");

        let (a, b) = regions().await;
        resync(&b, &a).await;
        assert_eq!(name_of(&a, "x").await, "staging.x");
        resync(&a, &b).await;
        assert_eq!(name_of(&b, "x").await, "staging.x");
    }

    /// A description edit that read `staging` before a replicated put renamed the row must not
    /// write `staging` back.
    #[tokio::test]
    async fn a_description_edit_keeps_a_rename_made_after_its_read() {
        let db = db().await;
        add(&db, &life("x", 10)).await.unwrap();
        apply_upsert(&db, &life("y", 20)).await.unwrap();
        let stored = update(&db, "acme", "x", "edited", 5)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.name, "staging.x");
        assert_eq!(stored.description, "edited");
    }

    #[tokio::test]
    async fn two_regions_end_with_the_same_names() {
        let us = db().await;
        add(&us, &life("x", 10)).await.unwrap();
        apply_upsert(&us, &life("y", 20)).await.unwrap();

        let eu = db().await;
        add(&eu, &life("y", 20)).await.unwrap();
        apply_upsert(&eu, &life("x", 10)).await.unwrap();

        for id in ["x", "y"] {
            assert_eq!(name_of(&us, id).await, name_of(&eu, id).await);
        }
        assert_eq!(name_of(&us, "y").await, "staging");
    }

    #[tokio::test]
    async fn a_renamed_loser_keeps_its_variables() {
        let db = db_with_variables().await;
        add(&db, &life("local", 10)).await.unwrap();
        db.execute_unprepared(
            "INSERT INTO synthetics_variables (id, org_id, env, name, value, kind, description, \
             example, tags, created_at, updated_at) VALUES ('v1', 'acme', 'local', 'API_KEY', \
             'k', 'plain', '', '', '[]', 1, 1)",
        )
        .await
        .unwrap();

        apply_upsert(&db, &life("remote", 20)).await.unwrap();
        let left = db
            .query_one(sea_orm::Statement::from_string(
                db.get_database_backend(),
                "SELECT COUNT(*) AS n FROM synthetics_variables WHERE env = 'local'",
            ))
            .await
            .unwrap()
            .unwrap()
            .try_get::<i64>("", "n")
            .unwrap();
        assert_eq!(left, 1);
    }

    #[test]
    fn a_loser_name_fits_the_column_and_ends_with_its_id() {
        let id = "2Zx9abcdefghijklmnopqrstuvw";
        let renamed = loser_name(&"n".repeat(64), id);
        assert_eq!(renamed.chars().count(), 64);
        assert!(renamed.ends_with(&format!(".{id}")));
        assert_eq!(loser_name("prod", id), format!("prod.{id}"));
    }

    #[test]
    fn a_legacy_id_gets_a_digest_and_two_legacy_ids_stay_apart() {
        let a = loser_name("a-b", "acme/a-b");
        let b = loser_name("ab", "acme/ab");
        assert!(a.starts_with("a-b."));
        assert_eq!(a.len(), "a-b.".len() + LOSER_SUFFIX_LEN);
        assert_ne!(a.split('.').nth(1), b.split('.').nth(1));
        assert!(!a.contains('/'));
    }

    #[test]
    fn a_loser_name_is_never_a_name_a_user_can_create() {
        let renamed = loser_name("prod", "2Zx9abcdefghijklmnopqrstuvw");
        assert!(config::meta::synthetics_variables::validate_environment_name(&renamed).is_err());
    }

    #[tokio::test]
    async fn the_same_rows_get_the_same_names_in_any_order() {
        let a = life("aaaa", 10);
        let b = life("bbbb", 20);
        let mut first = db().await;
        let mut second = db().await;
        for (db, order) in [(&mut first, [&a, &b]), (&mut second, [&b, &a])] {
            for row in order {
                apply_upsert(&*db, row).await.unwrap();
            }
        }
        for id in ["aaaa", "bbbb"] {
            assert_eq!(name_of(&first, id).await, name_of(&second, id).await);
        }
        assert_eq!(name_of(&first, "aaaa").await, "staging.aaaa");
    }

    async fn db_with_variables() -> DatabaseConnection {
        let db = db().await;
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        db.execute(backend.build(
            &schema.create_table_from_entity(super::super::entity::synthetics_variables::Entity),
        ))
        .await
        .unwrap();
        db
    }
}
