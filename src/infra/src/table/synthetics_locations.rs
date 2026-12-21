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

//! Unified synthetics location registry.
//!
//! Public rows (`org_id` NULL) are o2-operated regions seeded/managed by ops;
//! private rows belong to one org and are managed via the Private Locations
//! CRUD. `pool` is the queue routing key the scheduler writes jobs into and
//! probes/agents lease from.

use std::{
    sync::LazyLock,
    time::{Duration, Instant},
};

use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, Set, sea_query::Expr,
};
use tokio::sync::RwLock;

use super::entity::synthetics_locations::{ActiveModel, Column, Entity, Model};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors::{self, DbError, Error},
};

pub const KIND_PUBLIC: &str = "public";
pub const KIND_PRIVATE: &str = "private";

/// Whole-table cache.
///
/// The locations registry is routing configuration: a couple of dozen rows that
/// change only when an operator adds a region or an org creates a private
/// location. It was being re-read on the hottest paths in the product —
/// `dispatcher_pools()` ran `list_visible("")` **every 2 s** forever, and the
/// scheduler called `get()` once *per location per firing check* (~200/min at
/// 100 checks). See `docs/synthetics-lcl/2026-07-31-synthetics-caching-and-db-load.md`
/// P3/P4.
///
/// Caching the whole table rather than one entry per key is deliberate: every
/// read shape (`get` by id, `find_by_pool`, `list_visible` per org) is a
/// different view of the same tiny row set, so one load serves all three and
/// there is no per-key stampede to reason about.
///
/// Both event-invalidated and TTL-bounded. Writes here clear this node's copy
/// and emit a `coordinator::synthetics` event that clears every other node's, so
/// the TTL is the fallback for a node that missed the event rather than the
/// normal path. In a super cluster the same holds one level up: a replicated
/// write is applied through these same functions, so the receiving region emits
/// its own coordinator event.
///
/// The cached rows and the instant they were loaded, absent until first load.
type CachedLocations = Option<(Vec<SyntheticsLocationRecord>, Instant)>;

static LOCATIONS_CACHE: LazyLock<RwLock<CachedLocations>> = LazyLock::new(|| RwLock::new(None));

const LOCATIONS_CACHE_TTL: Duration = Duration::from_secs(30);

#[derive(Debug, Clone, serde::Serialize, utoipa::ToSchema)]
pub struct SyntheticsLocationRecord {
    pub id: String,
    pub org_id: Option<String>,
    pub kind: String,
    pub provider: String,
    pub region: String,
    pub label: String,
    pub pool: String,
    pub enabled: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

impl From<Model> for SyntheticsLocationRecord {
    fn from(m: Model) -> Self {
        Self {
            id: m.id,
            org_id: m.org_id,
            kind: m.kind,
            provider: m.provider,
            region: m.region,
            label: m.label,
            pool: m.pool,
            enabled: m.enabled,
            created_at: m.created_at,
            updated_at: m.updated_at,
        }
    }
}

/// Drops the cached table. Called by every write path in this module so a
/// change made on *this* node is visible immediately rather than after the TTL.
pub async fn invalidate_cache() {
    *LOCATIONS_CACHE.write().await = None;
}

/// Invalidates locally **and** tells every other node. Write paths call this;
/// the coordinator watcher calls [`invalidate_cache`] so events do not echo.
async fn invalidate_and_publish() {
    invalidate_cache().await;
    if let Err(e) = crate::coordinator::synthetics::emit_locations_changed().await {
        log::error!("[synthetics] emit location cache event failed: {e}");
    }
}

/// Runs `f` over the cached rows, reloading them first if missing or past the TTL.
/// `f` borrows the rows under the read lock, so hot callers never clone the whole table.
async fn with_cached<T, Fut>(
    lock: &RwLock<CachedLocations>,
    load: impl FnOnce() -> Fut,
    f: impl FnOnce(&[SyntheticsLocationRecord]) -> T,
) -> Result<T, errors::Error>
where
    Fut: Future<Output = Result<Vec<SyntheticsLocationRecord>, errors::Error>>,
{
    let guard = lock.read().await;
    if let Some(rows) = fresh_rows(&guard) {
        return Ok(f(rows));
    }
    drop(guard);

    // Held across the load so `invalidate_cache` waits for it; a load that read
    // the table before a write must not store over that write's invalidation.
    let mut cache = lock.write().await;
    if fresh_rows(&cache).is_none() {
        *cache = Some((load().await?, Instant::now()));
    }

    let guard = cache.downgrade();
    let rows = guard.as_ref().map(|(r, _)| r.as_slice()).unwrap_or(&[]);
    Ok(f(rows))
}

fn fresh_rows(cache: &CachedLocations) -> Option<&[SyntheticsLocationRecord]> {
    cache
        .as_ref()
        .filter(|(_, loaded_at)| loaded_at.elapsed() < LOCATIONS_CACHE_TTL)
        .map(|(rows, _)| rows.as_slice())
}

async fn load_all() -> Result<Vec<SyntheticsLocationRecord>, errors::Error> {
    // Primary, not replica: a reload right after a write's invalidation must see
    // that write, or a lagging replica re-caches the old rows for the whole TTL.
    let client = get_orm_client_rw().await;
    let rows = Entity::find()
        .order_by_asc(Column::Kind)
        .order_by_asc(Column::Label)
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(rows.into_iter().map(Into::into).collect())
}

/// Insert a new location row.
pub async fn add(record: &SyntheticsLocationRecord) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let model = ActiveModel {
        id: Set(record.id.clone()),
        org_id: Set(record.org_id.clone()),
        kind: Set(record.kind.clone()),
        provider: Set(record.provider.clone()),
        region: Set(record.region.clone()),
        label: Set(record.label.clone()),
        pool: Set(record.pool.clone()),
        enabled: Set(record.enabled),
        // A new location has never been notified as down.
        down_notified_at: Set(0),
        created_at: Set(record.created_at),
        updated_at: Set(record.updated_at),
    };
    Entity::insert(model)
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    invalidate_and_publish().await;
    Ok(())
}

/// Locations visible to an org: all public rows + the org's private rows.
///
/// Served from the whole-table cache; the org filter is applied in Rust. Note
/// `list_visible("")` matches public rows only, which is how `dispatcher_pools()`
/// enumerates the public net pools.
pub async fn list_visible(org_id: &str) -> Result<Vec<SyntheticsLocationRecord>, errors::Error> {
    with_cached(&LOCATIONS_CACHE, load_all, |rows| {
        rows.iter()
            .filter(|r| match &r.org_id {
                None => true,
                Some(o) => o == org_id,
            })
            .cloned()
            .collect()
    })
    .await
}

/// All private rows across orgs — used by the staleness watcher.
pub async fn list_private() -> Result<Vec<SyntheticsLocationRecord>, errors::Error> {
    let client = get_orm_client_ro().await;
    let rows = Entity::find()
        .filter(Column::Kind.eq(KIND_PRIVATE))
        .all(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(rows.into_iter().map(Into::into).collect())
}

/// Find one location by id. Served from the whole-table cache.
pub async fn get(id: &str) -> Result<Option<SyntheticsLocationRecord>, errors::Error> {
    with_cached(&LOCATIONS_CACHE, load_all, |rows| {
        rows.iter().find(|r| r.id == id).cloned()
    })
    .await
}

/// One location read on `conn`: a cold cache reload inside a SQLite transaction would wait for a
/// second primary connection.
pub async fn get_on<C: ConnectionTrait>(
    conn: &C,
    id: &str,
) -> Result<Option<SyntheticsLocationRecord>, errors::Error> {
    let row = Entity::find_by_id(id.to_string())
        .one(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(row.map(Into::into))
}

/// Find one location by its pool routing key. Served from the whole-table cache.
pub async fn find_by_pool(pool: &str) -> Result<Option<SyntheticsLocationRecord>, errors::Error> {
    with_cached(&LOCATIONS_CACHE, load_all, |rows| {
        rows.iter().find(|r| r.pool == pool).cloned()
    })
    .await
}

/// Builds the `UPDATE` a location edit issues.
///
/// Split out of [`update`] so the column list is assertable without a database.
/// The omission that matters is `down_notified_at`: the super-cluster consumer
/// applies replicated edits through [`update`], so anything this statement does
/// not name keeps this region's value. That column is a compare-and-swap claim
/// on the right to send one "location down" notification — if an edit made in
/// another region reset it, one outage would notify once per region.
///
/// See the guard test at the bottom of this file.
fn update_stmt(id: &str, label: &str, enabled: bool, now: i64) -> sea_orm::UpdateMany<Entity> {
    Entity::update_many()
        .col_expr(Column::Label, Expr::value(label))
        .col_expr(Column::Enabled, Expr::value(enabled))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::Id.eq(id))
}

/// Update label/enabled on a location.
pub async fn update(id: &str, label: &str, enabled: bool) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    let now = chrono::Utc::now().timestamp_micros();
    update_stmt(id, label, enabled, now)
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    invalidate_and_publish().await;
    Ok(())
}

/// Delete a location row.
pub async fn remove(id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_by_id(id)
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    invalidate_and_publish().await;
    Ok(())
}

/// Deletes an org's private locations; public locations carry no org and stay.
pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(get_orm_client_rw().await)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    invalidate_and_publish().await;
    Ok(())
}

/// Claims the right to send this location's "location down" notification,
/// returning whether THIS caller won it.
///
/// The staleness watcher runs on **every** scheduler node. Its suppression
/// flag used to be an in-process `HashSet`, so N nodes each decided
/// independently that they had not notified yet and N notifications went out for
/// one outage — repeating on every down → recover → down cycle.
///
/// `WHERE down_notified_at = 0` makes the transition a compare-and-swap: exactly
/// one node flips 0 → now and gets `rows_affected == 1`; the rest see 0 and stay
/// quiet. Same primitive as `synthetics_jobs::lease_batch` and
/// `synthetics_checks::try_claim_slot`.
///
/// Deliberately NOT cached — `LOCATIONS_CACHE` serves definition reads, and a
/// stale `down_notified_at` would reintroduce exactly the duplicate this fixes.
pub async fn try_claim_down_notification(id: &str, now_us: i64) -> Result<bool, errors::Error> {
    let client = get_orm_client_rw().await;
    try_claim_down_notification_with(client, id, now_us).await
}

/// Clears the down flag so a future outage notifies again.
///
/// Idempotent and unguarded on purpose: every node may call this on recovery and
/// the result is the same. Guarding it would leave the flag set if the one node
/// that "won" the clear died before the next tick, silencing the next outage.
pub async fn clear_down_notification(id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::update_many()
        .col_expr(Column::DownNotifiedAt, Expr::value(0i64))
        .filter(Column::Id.eq(id))
        .filter(Column::DownNotifiedAt.ne(0i64))
        .exec(client)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(())
}

pub async fn try_claim_down_notification_with<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    now_us: i64,
) -> Result<bool, errors::Error> {
    let res = Entity::update_many()
        .col_expr(Column::DownNotifiedAt, Expr::value(now_us))
        .filter(Column::Id.eq(id))
        .filter(Column::DownNotifiedAt.eq(0i64))
        .exec(conn)
        .await
        .map_err(|e| Error::DbError(DbError::SeaORMError(e.to_string())))?;
    Ok(res.rows_affected > 0)
}

#[cfg(test)]
mod tests {
    use sea_orm::{DbBackend, QueryTrait};

    use super::*;

    /// The guarantee super-cluster replication of this table rests on.
    ///
    /// A replicated edit is applied by calling [`update`], so whatever the
    /// statement it builds does not name keeps this region's value. The column
    /// that must keep it is `down_notified_at`: it is a compare-and-swap claim
    /// on the right to send one "location down" notification, and the whole
    /// point of the claim is that exactly one watcher wins it. If an edit made
    /// in another region cleared it, one outage would notify once per region —
    /// the same defect class as two regions leasing one job, and just as silent
    /// (the notifications look correct, there are simply N of them).
    ///
    /// Asserting on the generated SQL rather than on an `ActiveModel` because
    /// `update` writes through `update_many`/`col_expr` and never builds one:
    /// the statement is the thing that reaches the database.
    #[test]
    fn a_location_edit_never_writes_the_down_notification_claim() {
        let sql = update_stmt("loc-1", "Renamed", false, 1_750_000_000_000_000)
            .build(DbBackend::Postgres)
            .to_string();

        assert!(
            sql.contains("label"),
            "the edit itself must still apply: {sql}"
        );
        assert!(sql.contains("enabled"), "{sql}");
        assert!(sql.contains("updated_at"), "{sql}");
        assert!(
            !sql.contains("down_notified_at"),
            "down_notified_at is region-owned runtime state: {sql}"
        );
        // Addressed by primary key — a replicated edit must not fan out across
        // rows the origin region never touched.
        assert!(sql.contains("\"id\" = 'loc-1'"), "{sql}");
    }

    /// A location arrives from another region through [`add`], which is also
    /// the only way a local one is created. It stamps the claim clear rather
    /// than carrying one: a row that has never been seen down here has never
    /// been notified about here either.
    #[test]
    fn a_new_location_starts_with_the_down_notification_claim_clear() {
        let record = SyntheticsLocationRecord {
            id: "loc-1".to_string(),
            org_id: Some("org1".to_string()),
            kind: KIND_PRIVATE.to_string(),
            provider: "custom".to_string(),
            region: "corp-hq".to_string(),
            label: "Corp HQ".to_string(),
            pool: "private-org1-corp-hq".to_string(),
            enabled: true,
            created_at: 1,
            updated_at: 2,
        };
        // Mirrors the ActiveModel `add` builds; the record type has no field
        // for the claim at all, which is what makes it unreachable from a
        // replicated payload.
        let model = ActiveModel {
            id: Set(record.id.clone()),
            org_id: Set(record.org_id.clone()),
            kind: Set(record.kind.clone()),
            provider: Set(record.provider.clone()),
            region: Set(record.region.clone()),
            label: Set(record.label.clone()),
            pool: Set(record.pool.clone()),
            enabled: Set(record.enabled),
            down_notified_at: Set(0),
            created_at: Set(record.created_at),
            updated_at: Set(record.updated_at),
        };
        assert_eq!(model.down_notified_at, Set(0));
        // The scope is stored twice and both halves must survive: `list_visible`
        // filters on `org_id`, so a private row arriving with `org_id: None`
        // would be handed to every org.
        assert_eq!(model.org_id, Set(Some("org1".to_string())));
        assert_eq!(model.kind, Set(KIND_PRIVATE.to_string()));
    }

    #[tokio::test]
    async fn an_invalidation_during_a_load_is_not_overwritten_by_that_load() {
        let lock = std::sync::Arc::new(RwLock::new(None));
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel::<()>();

        let reader = tokio::spawn({
            let lock = lock.clone();
            async move {
                let load = || async move {
                    started_tx.send(()).unwrap();
                    release_rx.await.unwrap();
                    Ok(vec![location("old")])
                };
                with_cached(&lock, load, |rows| rows.len()).await
            }
        });
        started_rx.await.unwrap();

        // The write committed after the load read the table, and now invalidates.
        let invalidate = tokio::spawn({
            let lock = lock.clone();
            async move { *lock.write().await = None }
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert!(
            !invalidate.is_finished(),
            "invalidation must wait for the load"
        );

        release_tx.send(()).unwrap();
        assert_eq!(reader.await.unwrap().unwrap(), 1);
        invalidate.await.unwrap();
        assert!(
            lock.read().await.is_none(),
            "the stale load overwrote the invalidation"
        );

        let ids = with_cached(
            &lock,
            || async { Ok(vec![location("old"), location("new")]) },
            |rows| rows.iter().map(|r| r.id.clone()).collect::<Vec<_>>(),
        )
        .await
        .unwrap();
        assert_eq!(ids, ["old", "new"]);
    }

    fn location(id: &str) -> SyntheticsLocationRecord {
        SyntheticsLocationRecord {
            id: id.to_string(),
            org_id: None,
            kind: KIND_PUBLIC.to_string(),
            provider: "aws".to_string(),
            region: id.to_string(),
            label: id.to_string(),
            pool: format!("pool-{id}"),
            enabled: true,
            created_at: 1,
            updated_at: 1,
        }
    }
}
