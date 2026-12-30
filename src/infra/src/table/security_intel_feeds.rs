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

//! Scheduled threat-intel feeds: each row is one source, its schedule and its last sync's health.

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect,
    Set, TransactionTrait, sea_query::Expr,
};

pub use super::entity::security_intel_feeds::Model;
use super::entity::security_intel_feeds::{ActiveModel, Column, Entity};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
    table::security_intel_indicators::FeedFence,
};

/// What one sync leaves on its feed; the editable settings are never touched by it.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SyncRecord {
    pub cursor: Option<String>,
    pub last_full_sync_at: Option<i64>,
    pub health: String,
    pub failures: i32,
    /// Set only when the sync changed a stored indicator.
    pub content_changed_at: Option<i64>,
}

pub async fn list(org_id: &str) -> Result<Vec<Model>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .order_by_asc(Column::Name)
        .all(get_orm_client_ro().await)
        .await?)
}

/// The org's feeds on the caller's connection, for the secret store's reference scans.
pub async fn list_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<Vec<Model>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .order_by_asc(Column::Name)
        .all(conn)
        .await?)
}

pub async fn get(org_id: &str, id: &str) -> Result<Option<Model>, errors::Error> {
    get_on(get_orm_client_ro().await, org_id, id).await
}

/// The feed as the primary holds it, for a run that must not act on a lagging read.
pub async fn get_primary(org_id: &str, id: &str) -> Result<Option<Model>, errors::Error> {
    get_on(get_orm_client_rw().await, org_id, id).await
}

pub async fn get_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<Option<Model>, errors::Error> {
    Ok(Entity::find_by_id(id)
        .filter(Column::OrgId.eq(org_id))
        .one(conn)
        .await?)
}

/// Whether another feed of the org already has `name`.
pub async fn name_taken_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    name: &str,
    except_id: Option<&str>,
) -> Result<bool, errors::Error> {
    let mut query = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Name.eq(name));
    if let Some(id) = except_id {
        query = query.filter(Column::Id.ne(id));
    }
    Ok(query.one(conn).await?.is_some())
}

pub async fn insert_on<C: ConnectionTrait>(conn: &C, feed: Model) -> Result<(), errors::Error> {
    let row: ActiveModel = feed.into();
    Entity::insert(row).exec_without_returning(conn).await?;
    Ok(())
}

/// Writes `feed` over `read`, the feed the edit read; false once the stored source differs.
pub async fn update_settings_on<C: ConnectionTrait>(
    conn: &C,
    read: &Model,
    feed: &Model,
) -> Result<bool, errors::Error> {
    let row = ActiveModel {
        id: Set(feed.id.clone()),
        org_id: Set(feed.org_id.clone()),
        name: Set(feed.name.clone()),
        kind: Set(feed.kind.clone()),
        url: Set(feed.url.clone()),
        collection: Set(feed.collection.clone()),
        auth_header: Set(feed.auth_header.clone()),
        auth_value: Set(feed.auth_value.clone()),
        cadence_minutes: Set(feed.cadence_minutes),
        jitter_minutes: Set(feed.jitter_minutes),
        enabled: Set(feed.enabled),
        confidence: Set(feed.confidence),
        severity: Set(feed.severity.clone()),
        tlp: Set(feed.tlp.clone()),
        updated_at: Set(feed.updated_at),
        ..Default::default()
    };
    let mut update = Entity::update_many().set(row);
    if !same_source(read, feed) {
        update = update
            .col_expr(Column::Cursor, Expr::value(Option::<String>::None))
            .col_expr(Column::LastFullSyncAt, Expr::value(Option::<i64>::None));
    }
    let updated = update
        .filter(Column::OrgId.eq(&read.org_id))
        .filter(Column::Id.eq(&read.id))
        .filter(source_of(read))
        .exec(conn)
        .await?;
    Ok(updated.rows_affected == 1)
}

/// Records a sync's result in one statement, only while `fence` (the run's, if it took one) holds.
pub async fn record_sync(
    read: &Model,
    sync: SyncRecord,
    fence: Option<&FeedFence>,
) -> Result<bool, errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    if let Some(fence) = fence
        && !fence.check_in(&txn).await?
    {
        txn.rollback().await?;
        return Ok(false);
    }
    let recorded = record_sync_on(&txn, read, sync).await?;
    txn.commit().await?;
    Ok(recorded)
}

/// Records a sync's result on `read`, the feed it read; false once deleted or re-sourced.
pub async fn record_sync_on<C: ConnectionTrait>(
    conn: &C,
    read: &Model,
    sync: SyncRecord,
) -> Result<bool, errors::Error> {
    let mut update = Entity::update_many()
        .col_expr(Column::Cursor, Expr::value(sync.cursor))
        .col_expr(Column::LastFullSyncAt, Expr::value(sync.last_full_sync_at))
        .col_expr(Column::Health, Expr::value(Some(sync.health)))
        .col_expr(Column::Failures, Expr::value(sync.failures));
    if let Some(at) = sync.content_changed_at {
        update = update.col_expr(Column::ContentChangedAt, Expr::value(Some(at)));
    }
    let updated = update
        .filter(Column::OrgId.eq(&read.org_id))
        .filter(Column::Id.eq(&read.id))
        .filter(source_of(read))
        .exec(conn)
        .await?;
    Ok(updated.rows_affected == 1)
}

/// Whether both read the same source; a sync's cursor and health belong to one source.
pub fn same_source(a: &Model, b: &Model) -> bool {
    a.kind == b.kind && a.url == b.url && a.collection == b.collection
}

pub async fn delete_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    id: &str,
) -> Result<bool, errors::Error> {
    let deleted = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Id.eq(id))
        .exec(conn)
        .await?;
    Ok(deleted.rows_affected == 1)
}

pub async fn delete_by_org<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<u64, errors::Error> {
    Ok(Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(conn)
        .await?
        .rows_affected)
}

/// When any feed of the org last changed a stored indicator; a snapshot older than it is stale.
pub async fn max_content_changed_at(org_id: &str) -> Result<Option<i64>, errors::Error> {
    let latest: Option<Option<i64>> = Entity::find()
        .select_only()
        .column_as(Column::ContentChangedAt.max(), "latest")
        .filter(Column::OrgId.eq(org_id))
        .into_tuple()
        .one(get_orm_client_ro().await)
        .await?;
    Ok(latest.flatten())
}

fn source_of(read: &Model) -> Condition {
    let collection = match &read.collection {
        Some(collection) => Column::Collection.eq(collection),
        None => Column::Collection.is_null(),
    };
    Condition::all()
        .add(Column::Kind.eq(&read.kind))
        .add(Column::Url.eq(&read.url))
        .add(collection)
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, DatabaseConnection};

    use super::*;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let schema = sea_orm::Schema::new(db.get_database_backend());
        let create = schema.create_table_from_entity(Entity);
        db.execute(db.get_database_backend().build(&create))
            .await
            .unwrap();
        db
    }

    fn feed(org: &str, id: &str, name: &str) -> Model {
        Model {
            id: id.to_string(),
            org_id: org.to_string(),
            name: name.to_string(),
            kind: "urlhaus".to_string(),
            url: "https://urlhaus.abuse.ch/downloads/csv_recent/".to_string(),
            collection: None,
            auth_header: Some("Auth-Key".to_string()),
            auth_value: Some("{{secrets.ABUSECH}}".to_string()),
            cadence_minutes: 60,
            jitter_minutes: 5,
            enabled: true,
            confidence: 75,
            severity: "medium".to_string(),
            tlp: "clear".to_string(),
            cursor: None,
            last_full_sync_at: None,
            health: None,
            failures: 0,
            content_changed_at: None,
            created_by: "a@b.c".to_string(),
            created_at: 1,
            updated_at: 1,
        }
    }

    #[tokio::test]
    async fn a_name_is_taken_per_org_and_an_edit_keeps_the_sync_state() {
        let db = db().await;
        insert_on(&db, feed("o1", "f1", "URLhaus")).await.unwrap();
        insert_on(&db, feed("o2", "f3", "URLhaus")).await.unwrap();
        assert!(name_taken_on(&db, "o1", "URLhaus", None).await.unwrap());
        assert!(
            !name_taken_on(&db, "o1", "URLhaus", Some("f1"))
                .await
                .unwrap()
        );
        let mut edited = feed("o1", "f1", "URLhaus recent");
        edited.cadence_minutes = 30;
        assert!(
            update_settings_on(&db, &feed("o1", "f1", "URLhaus"), &edited)
                .await
                .unwrap()
        );
        let stored = get_on(&db, "o1", "f1").await.unwrap().unwrap();
        assert_eq!(
            (stored.name.as_str(), stored.cadence_minutes),
            ("URLhaus recent", 30)
        );
        assert!(get_on(&db, "o2", "f1").await.unwrap().is_none());
        assert_eq!(delete_by_org(&db, "o1").await.unwrap(), 1);
    }

    async fn state(db: &DatabaseConnection) -> (String, Option<String>, Option<i64>) {
        let stored = get_on(db, "o1", "f1").await.unwrap().unwrap();
        (stored.url, stored.cursor, stored.last_full_sync_at)
    }

    fn synced(cursor: &str, at: i64) -> SyncRecord {
        SyncRecord {
            cursor: Some(cursor.to_string()),
            last_full_sync_at: Some(at),
            health: "{}".to_string(),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn a_sync_and_an_edit_racing_never_write_back_each_others_cursor() {
        let db = db().await;
        let mut first = feed("o1", "f1", "URLhaus");
        first.cursor = Some("initial".to_string());
        first.last_full_sync_at = Some(100);
        insert_on(&db, first.clone()).await.unwrap();

        let mut renamed = first.clone();
        renamed.name = "URLhaus recent".to_string();
        assert!(
            record_sync_on(&db, &first, synced("advanced", 200))
                .await
                .unwrap()
        );
        assert!(update_settings_on(&db, &first, &renamed).await.unwrap());
        assert_eq!(
            state(&db).await,
            (first.url.clone(), Some("advanced".to_string()), Some(200)),
            "an edit read before the sync keeps the sync's cursor"
        );

        let mut moved = renamed.clone();
        moved.url = "https://threatfox.abuse.ch/export/csv/recent/".to_string();
        assert!(update_settings_on(&db, &renamed, &moved).await.unwrap());
        assert!(
            !record_sync_on(&db, &first, synced("old_source_end", 300))
                .await
                .unwrap()
        );
        assert_eq!(
            state(&db).await,
            (moved.url.clone(), None, None),
            "a sync of the old source leaves the new one to start over"
        );
    }

    fn taxii(collection: &str) -> Model {
        let mut taxii = feed("o1", "f1", "TAXII");
        taxii.kind = "taxii".to_string();
        taxii.url = "https://taxii.example.com/api/".to_string();
        taxii.collection = Some(collection.to_string());
        taxii
    }

    #[tokio::test]
    async fn a_delayed_edit_of_a_replaced_source_writes_nothing() {
        let db = db().await;
        let a = taxii("A");
        insert_on(&db, a.clone()).await.unwrap();
        let mut renamed = a.clone();
        renamed.name = "TAXII renamed".to_string();
        let b = taxii("B");
        assert!(update_settings_on(&db, &a, &b).await.unwrap());
        assert!(record_sync_on(&db, &b, synced("B-10", 10)).await.unwrap());

        assert!(!update_settings_on(&db, &a, &renamed).await.unwrap());
        let stored = get_on(&db, "o1", "f1").await.unwrap().unwrap();
        assert_eq!(
            (stored.name, stored.collection, stored.cursor),
            (
                "TAXII".to_string(),
                Some("B".to_string()),
                Some("B-10".to_string())
            ),
            "an edit read on A never writes A back over B, nor keeps B's cursor for A"
        );
    }

    #[tokio::test]
    async fn an_old_source_run_never_records_its_health_over_the_new_source() {
        let db = db().await;
        let a = taxii("A");
        insert_on(&db, a.clone()).await.unwrap();
        let b = taxii("B");
        assert!(update_settings_on(&db, &a, &b).await.unwrap());
        let ok = SyncRecord {
            health: "ok-B".to_string(),
            ..synced("B-10", 10)
        };
        assert!(record_sync_on(&db, &b, ok).await.unwrap());
        let failed = SyncRecord {
            cursor: None,
            last_full_sync_at: None,
            health: "failure-A".to_string(),
            failures: 2,
            content_changed_at: Some(20),
        };
        assert!(!record_sync_on(&db, &a, failed).await.unwrap());
        let stored = get_on(&db, "o1", "f1").await.unwrap().unwrap();
        assert_eq!(
            (
                stored.health.as_deref(),
                stored.failures,
                stored.content_changed_at
            ),
            (Some("ok-B"), 0, None)
        );
    }

    #[tokio::test]
    async fn a_sync_result_lands_whole_or_not_at_all() {
        let db = db().await;
        let a = taxii("A");
        insert_on(&db, a.clone()).await.unwrap();
        db.execute_unprepared(
            "CREATE TRIGGER refuse_health BEFORE UPDATE OF health ON security_intel_feeds \
             WHEN NEW.health = 'refused' BEGIN SELECT RAISE(ABORT, 'health refused'); END",
        )
        .await
        .unwrap();
        let refused = SyncRecord {
            health: "refused".to_string(),
            content_changed_at: Some(10),
            ..synced("B-10", 10)
        };
        assert!(record_sync_on(&db, &a, refused).await.is_err());
        let stored = get_on(&db, "o1", "f1").await.unwrap().unwrap();
        assert_eq!(
            (
                stored.cursor,
                stored.last_full_sync_at,
                stored.health,
                stored.content_changed_at
            ),
            (None, None, None, None),
            "a failed health write leaves the cursor where the next sync must restart"
        );
    }
}
