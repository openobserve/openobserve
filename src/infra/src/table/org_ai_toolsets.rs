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

//! Service layer for the `org_ai_toolsets` table.
//!
//! All functions operate with **plaintext** `data` at the service boundary.
//! Encryption (write) and decryption (read) are handled transparently using the
//! org's per-org DEK via [`cipher::get_dek`].

use sea_orm::{
    ActiveModelTrait, ColumnTrait, Condition, ConnectionTrait, DatabaseBackend, EntityTrait,
    IntoActiveModel, Order, QueryFilter, QueryOrder, QuerySelect, Set, SqlErr, TransactionTrait,
    sea_query::{Expr, LockType, OnConflict},
};
use svix_ksuid::{Ksuid, KsuidLike};

use super::entity::{ai_toolset_tombstones as tombstones, org_ai_toolsets::*};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
    table::cipher,
};

pub const STATE_OK: &str = "ok";
pub const STATE_FAILING: &str = "failing";

/// Filter options for [`list`].
#[derive(Debug, Default)]
pub struct ListFilter {
    /// Case-insensitive substring match on the `name` column (`LIKE '%val%'`).
    pub name: Option<String>,
    /// Exact match on the `kind` column (e.g. `"mcp"`, `"skill"`).
    pub kind: Option<String>,
}

/// Application-level view of an AI toolset record.
/// The `data` field always holds **plaintext** JSON (or `None`) at this layer.
#[derive(Clone)]
pub struct OrgToolset {
    /// 27-character KSUID primary key.
    pub id: String,
    pub org: String,
    pub name: String,
    /// One of: `mcp`, `skill`, `generic`.
    pub kind: String,
    pub description: Option<String>,
    /// Kind-specific plaintext JSON payload. `None` when no config is needed.
    pub data: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
    /// Never sent to, nor overwritten from, another region.
    pub region_only: bool,
    /// The region whose write this row holds; `None` for this region's own.
    pub origin_region: Option<String>,
    /// A disabled toolset is never pushed to the assistant.
    pub enabled: bool,
    /// `ok` | `failing`; `None` until the toolset was used or tested.
    pub status_state: Option<String>,
    pub status_since: Option<i64>,
    /// A fixed server sentence, never upstream text.
    pub last_error: Option<String>,
    pub last_used_at: Option<i64>,
}

/// One use or test of a toolset, as [`record_health`] stores it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HealthOutcome<'a> {
    Ok,
    Failing(&'a str),
}

/// A toolset's name, switch and health; its config is never read, so nothing is decrypted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolsetHealth {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub status_state: Option<String>,
    pub last_error: Option<String>,
    pub last_used_at: Option<i64>,
}

/// How long a tombstone is kept; each write and re-sync drops older ones.
pub const TOMBSTONE_KEEP_MICROS: i64 = 30 * 24 * 3600 * 1_000_000;

/// What an [`edit_locked`] closure decides about the locked row.
pub enum Edit<R> {
    Keep(R),
    /// Stores the row's name, kind, description, data, `updated_at`, `region_only` and origin
    /// region.
    Write(Box<OrgToolset>, R),
}

/// A deleted toolset's key, kept 30 days so a re-sync can't bring it back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Tombstone {
    pub org: String,
    /// The toolset's normalized name.
    pub key: String,
    pub deleted_at: i64,
    pub region: String,
}

// ---------------------------------------------------------------------------
// Encryption helpers (AES-256-SIV with the org DEK)
// ---------------------------------------------------------------------------

fn encrypt_data(dek: &[u8], plaintext: &str) -> Result<String, errors::Error> {
    config::utils::encryption::Algorithm::Aes256Siv
        .encrypt(dek, plaintext)
        .map_err(|e| errors::Error::Message(e.to_string()))
}

fn decrypt_data(dek: &[u8], ciphertext_b64: &str) -> Result<String, errors::Error> {
    config::utils::encryption::Algorithm::Aes256Siv
        .decrypt(dek, ciphertext_b64)
        .map_err(|e| errors::Error::Message(e.to_string()))
}

// ---------------------------------------------------------------------------
// Model conversion
// ---------------------------------------------------------------------------

fn model_to_toolset(model: Model, dek: &[u8]) -> Result<OrgToolset, errors::Error> {
    let data = model
        .data
        .as_deref()
        .map(|d| decrypt_data(dek, d))
        .transpose()?;
    Ok(OrgToolset {
        id: model.id,
        org: model.org,
        name: model.name,
        kind: model.kind,
        description: model.description,
        data,
        created_by: model.created_by,
        created_at: model.created_at,
        updated_at: model.updated_at,
        region_only: model.region_only,
        origin_region: model.origin_region,
        enabled: model.enabled,
        status_state: model.status_state,
        status_since: model.status_since,
        last_error: model.last_error,
        last_used_at: model.last_used_at,
    })
}

/// The columns a config save writes, keyed by id.
fn config_columns(entry: OrgToolset, encrypted_data: Option<String>) -> ActiveModel {
    ActiveModel {
        id: Set(entry.id),
        org: Set(entry.org),
        name: Set(entry.name),
        kind: Set(entry.kind),
        description: Set(entry.description),
        data: Set(encrypted_data),
        created_by: Set(entry.created_by),
        created_at: Set(entry.created_at),
        updated_at: Set(entry.updated_at),
        region_only: Set(entry.region_only),
        origin_region: Set(entry.origin_region),
        // Left unset so a stale save never undoes `set_enabled` or `record_health`.
        ..Default::default()
    }
}

// ---------------------------------------------------------------------------
// Public CRUD API
// ---------------------------------------------------------------------------

/// Insert a new toolset. The caller supplies plaintext `data`; this function
/// encrypts it with the org's DEK before persisting.
///
/// A new KSUID is generated for `entry.id` when it is empty.
pub async fn add(mut entry: OrgToolset) -> Result<(), errors::Error> {
    if entry.id.is_empty() {
        entry.id = Ksuid::new(None, None).to_string();
    }
    let encrypted_data = seal(&entry).await?;
    insert_with(get_orm_client_rw().await, entry, encrypted_data).await
}

/// Inserts `entry` in one primary transaction that runs `clash` on the org's names before and after
/// the insert; on a clash nothing is committed and the clashing name is returned.
pub async fn add_checked(
    entry: OrgToolset,
    clash: impl FnMut(&[String]) -> Option<String>,
) -> Result<Option<String>, errors::Error> {
    let encrypted_data = seal(&entry).await?;
    add_checked_with(get_orm_client_rw().await, entry, encrypted_data, clash).await
}

/// [`add_checked`] on the caller's transaction, with `data` already [`seal`]ed; on a clash the
/// caller rolls back.
pub async fn add_checked_in<C: ConnectionTrait>(
    txn: &C,
    entry: OrgToolset,
    sealed_data: Option<String>,
    mut clash: impl FnMut(&[String]) -> Option<String>,
) -> Result<Option<String>, errors::Error> {
    let org = entry.org.clone();
    if let Some(name) = clash(&list_raw_names_with(txn, &org).await?) {
        return Ok(Some(name));
    }
    insert_with(txn, entry, sealed_data).await?;
    // The second check runs after the insert so a row committed by a writer that skips the check
    // (an older node mid-rollout) between the first check and the insert is caught before commit.
    Ok(clash(&list_raw_names_with(txn, &org).await?))
}

/// `entry`'s `data` sealed with the org key; call it before opening a write transaction, since it
/// may provision the key.
pub async fn seal(entry: &OrgToolset) -> Result<Option<String>, errors::Error> {
    match entry.data.as_deref() {
        Some(plaintext) => Ok(Some(encrypt_data(
            &cipher::get_dek(&entry.org).await?,
            plaintext,
        )?)),
        None => Ok(None),
    }
}

/// Fetch a toolset by its KSUID `id`. Returns the record with plaintext `data`.
pub async fn get(org: &str, id: &str) -> Result<Option<OrgToolset>, errors::Error> {
    get_with(get_orm_client_ro().await, org, id).await
}

/// [`get`] on the given connection; writers pass the primary so they never act on a lagging
/// replica.
pub async fn get_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    id: &str,
) -> Result<Option<OrgToolset>, errors::Error> {
    let row = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .one(conn)
        .await
        .map_err(|e| errors::DbError::SeaORMError(e.to_string()))?;

    match row {
        Some(m) => {
            let dek = cipher::get_dek(org).await?;
            model_to_toolset(m, &dek).map(Some)
        }
        None => Ok(None),
    }
}

/// Fetch a toolset by its unique `(org, name)` pair. Returns the record with
/// plaintext `data`.
pub async fn get_by_name(org: &str, name: &str) -> Result<Option<OrgToolset>, errors::Error> {
    let client = get_orm_client_ro().await;
    let row = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Name.eq(name))
        .one(client)
        .await
        .map_err(|e| errors::DbError::SeaORMError(e.to_string()))?;

    match row {
        Some(m) => {
            let dek = cipher::get_dek(org).await?;
            model_to_toolset(m, &dek).map(Some)
        }
        None => Ok(None),
    }
}

/// `(id, name)` of the org's toolsets of `kind`, oldest first; their data is never read.
pub async fn list_kind_names(
    org: &str,
    kind: &str,
) -> Result<Vec<(String, String)>, errors::Error> {
    Ok(Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::Name)
        .filter(Column::Org.eq(org))
        .filter(Column::Kind.eq(kind))
        .order_by(Column::CreatedAt, Order::Asc)
        .into_tuple()
        .all(get_orm_client_ro().await)
        .await?)
}

/// Id, name and description of every toolset of `kind`, oldest first; `data` is never read.
pub async fn list_described(
    org: &str,
    kind: &str,
) -> Result<Vec<(String, String, Option<String>)>, errors::Error> {
    Ok(Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::Name)
        .column(Column::Description)
        .filter(Column::Org.eq(org))
        .filter(Column::Kind.eq(kind))
        .order_by(Column::CreatedAt, Order::Asc)
        .into_tuple()
        .all(get_orm_client_ro().await)
        .await?)
}

/// List toolsets for an org with optional filtering and limit.
///
/// Results are ordered by `created_at` descending.
/// All records are returned with plaintext `data`.
///
/// - `filter.name` — case-insensitive substring match (`LIKE '%val%'`)
/// - `filter.kind` — exact match on the `kind` column
/// - `limit`       — maximum number of rows to return
pub async fn list(
    org: &str,
    filter: ListFilter,
    limit: Option<u64>,
) -> Result<Vec<OrgToolset>, errors::Error> {
    list_with(get_orm_client_ro().await, org, filter, limit).await
}

pub async fn list_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    filter: ListFilter,
    limit: Option<u64>,
) -> Result<Vec<OrgToolset>, errors::Error> {
    let mut query = Entity::find()
        .filter(Column::Org.eq(org))
        .order_by(Column::CreatedAt, Order::Desc);

    if let Some(ref name) = filter.name {
        query = query.filter(Column::Name.contains(name));
    }
    if let Some(ref kind) = filter.kind {
        query = query.filter(Column::Kind.eq(kind));
    }
    if let Some(n) = limit {
        // sqlx binds LIMIT as i64 and panics on anything larger.
        query = query.limit(n.min(i64::MAX as u64));
    }

    let rows = query.all(conn).await?;

    if rows.is_empty() {
        return Ok(vec![]);
    }

    let dek = cipher::get_dek(org).await?;
    rows.into_iter()
        .map(|m| model_to_toolset(m, &dek))
        .collect()
}

/// Raw names of every toolset in the org; reads no `data`, so nothing is decrypted.
pub async fn list_raw_names(org: &str) -> Result<Vec<String>, errors::Error> {
    list_raw_names_with(get_orm_client_ro().await, org).await
}

/// [`list_raw_names`] on the given connection; a uniqueness check passes the primary.
pub async fn list_raw_names_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
) -> Result<Vec<String>, errors::Error> {
    let names = Entity::find()
        .filter(Column::Org.eq(org))
        .select_only()
        .column(Column::Name)
        .into_tuple::<String>()
        .all(conn)
        .await?;
    Ok(names)
}

/// Writes `entry`'s description, plaintext `data` and `updated_at` only if the row still has
/// `read_updated_at`; `false` means another update landed since it was read.
pub async fn update_if_unchanged(
    entry: OrgToolset,
    read_updated_at: i64,
) -> Result<bool, errors::Error> {
    let encrypted_data = seal(&entry).await?;
    write_if_unchanged(
        get_orm_client_rw().await,
        &entry,
        encrypted_data,
        read_updated_at,
    )
    .await
}

/// Reads the toolset under its row lock, lets `edit` judge it, and stores what it writes in the
/// same transaction; `None` when the row is gone.
pub async fn edit_locked<R>(
    org: &str,
    id: &str,
    edit: impl FnOnce(&OrgToolset) -> Edit<R>,
) -> Result<Option<R>, errors::Error> {
    // Fetched before the transaction: SQLite's only connection is held while it is open.
    let dek = cipher::get_dek(org).await?;
    edit_locked_with(get_orm_client_rw().await, &dek, org, id, edit).await
}

/// Every toolset of `org` with `data` left `None`, newest first; nothing is decrypted.
// shortcut: name-only reads skip the turn's `ai_toolsets` grants and repeat its row handling;
// fold them into ENT `push.rs`'s grant-filtered loader.
pub async fn list_names(org: &str) -> Result<Vec<OrgToolset>, errors::Error> {
    list_names_with(get_orm_client_ro().await, org).await
}

pub async fn list_names_with<C: ConnectionTrait>(
    client: &C,
    org: &str,
) -> Result<Vec<OrgToolset>, errors::Error> {
    let rows = Entity::find()
        .filter(Column::Org.eq(org))
        .order_by(Column::CreatedAt, Order::Desc)
        .all(client)
        .await?;
    rows.into_iter()
        .map(|row| model_to_toolset(Model { data: None, ..row }, &[]))
        .collect()
}

/// Name, switch and health of the org's toolsets among `ids`, unordered. Unlike [`get_with`] it
/// fetches no org key, so it is safe on a transaction that holds SQLite's only connection.
pub async fn health_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    ids: &[String],
) -> Result<Vec<ToolsetHealth>, errors::Error> {
    let rows = Entity::find()
        .select_only()
        .column(Column::Id)
        .column(Column::Name)
        .column(Column::Enabled)
        .column(Column::StatusState)
        .column(Column::LastError)
        .column(Column::LastUsedAt)
        .filter(Column::Org.eq(org))
        .filter(Column::Id.is_in(ids.iter().map(String::as_str)))
        .into_tuple::<(
            String,
            String,
            bool,
            Option<String>,
            Option<String>,
            Option<i64>,
        )>()
        .all(conn)
        .await?;
    let health = |(id, name, enabled, status_state, last_error, last_used_at)| ToolsetHealth {
        id,
        name,
        enabled,
        status_state,
        last_error,
        last_used_at,
    };
    Ok(rows.into_iter().map(health).collect())
}

/// Update an existing toolset. The caller supplies plaintext `data`; this
/// function re-encrypts it with the org's DEK before persisting.
pub async fn update(entry: OrgToolset) -> Result<(), errors::Error> {
    let encrypted_data = if let Some(ref plaintext) = entry.data {
        let dek = cipher::get_dek(&entry.org).await?;
        Some(encrypt_data(&dek, plaintext)?)
    } else {
        None
    };

    let client = get_orm_client_rw().await;
    config_columns(entry, encrypted_data).update(client).await?;
    Ok(())
}

/// Turn a toolset on or off; `false` when no such toolset exists.
pub async fn set_enabled(
    org: &str,
    id: &str,
    enabled: bool,
    now: i64,
) -> Result<bool, errors::Error> {
    set_enabled_with(get_orm_client_rw().await, org, id, enabled, now).await
}

pub async fn set_enabled_with<C: ConnectionTrait>(
    client: &C,
    org: &str,
    id: &str,
    enabled: bool,
    now: i64,
) -> Result<bool, errors::Error> {
    let result = Entity::update_many()
        .col_expr(Column::Enabled, Expr::value(enabled))
        .col_expr(Column::UpdatedAt, Expr::value(now))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(client)
        .await?;
    Ok(result.rows_affected > 0)
}

/// Store one use or test: `status_since` moves only when the state changes.
pub async fn record_health(
    org: &str,
    id: &str,
    outcome: HealthOutcome<'_>,
    now: i64,
) -> Result<(), errors::Error> {
    record_health_with(get_orm_client_rw().await, org, id, outcome, now).await
}

pub async fn record_health_with<C: ConnectionTrait>(
    client: &C,
    org: &str,
    id: &str,
    outcome: HealthOutcome<'_>,
    now: i64,
) -> Result<(), errors::Error> {
    let (state, error) = match outcome {
        HealthOutcome::Ok => (STATE_OK, None),
        HealthOutcome::Failing(error) => (STATE_FAILING, Some(error.to_string())),
    };
    // The guarded update keeps the earlier `status_since` while the state stays the same.
    Entity::update_many()
        .col_expr(Column::StatusSince, Expr::value(now))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .filter(
            Condition::any()
                .add(Column::StatusState.is_null())
                .add(Column::StatusState.ne(state)),
        )
        .exec(client)
        .await?;
    Entity::update_many()
        .col_expr(Column::StatusState, Expr::value(state))
        .col_expr(Column::LastError, Expr::value(error))
        .col_expr(Column::LastUsedAt, Expr::value(now))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(client)
        .await?;
    Ok(())
}

/// Forget the stored health, so the toolset reads as never used until its next use or test.
pub async fn clear_health(org: &str, id: &str) -> Result<(), errors::Error> {
    Entity::update_many()
        .col_expr(Column::StatusState, Expr::value(Option::<String>::None))
        .col_expr(Column::StatusSince, Expr::value(Option::<i64>::None))
        .col_expr(Column::LastError, Expr::value(Option::<String>::None))
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(())
}

#[cfg(any(test, feature = "test-utils"))]
pub async fn create_table_for_tests(
    db: &sea_orm::DatabaseConnection,
) -> Result<(), sea_orm::DbErr> {
    let backend = db.get_database_backend();
    let stmt = sea_orm::Schema::new(backend).create_table_from_entity(Entity);
    db.execute(backend.build(&stmt)).await.map(|_| ())
}

/// Inserts a toolset with no config and no health, on any connection.
#[cfg(any(test, feature = "test-utils"))]
pub async fn add_for_tests<C: ConnectionTrait>(
    conn: &C,
    entry: OrgToolset,
) -> Result<(), errors::Error> {
    insert_with(conn, entry, None).await
}

/// Delete a toolset by its KSUID `id`.
pub async fn remove(org: &str, id: &str) -> Result<(), errors::Error> {
    let client = get_orm_client_rw().await;
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id))
        .exec(client)
        .await?;
    Ok(())
}

/// Keeps the later of the stored and the given delete for the key, and drops expired ones.
pub async fn put_tombstone(tombstone: Tombstone) -> Result<(), errors::Error> {
    put_tombstone_with(get_orm_client_rw().await, tombstone).await
}

pub async fn get_tombstone(org: &str, key: &str) -> Result<Option<Tombstone>, errors::Error> {
    get_tombstone_with(get_orm_client_rw().await, org, key).await
}

/// Org cleanup: a reused org name must not inherit the old org's deletes.
pub async fn delete_tombstones_by_org(org: &str) -> Result<(), errors::Error> {
    tombstones::Entity::delete_many()
        .filter(tombstones::Column::Org.eq(org))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(())
}

/// Drops tombstones older than `before`, then returns the org's remaining ones.
pub async fn live_tombstones(org: &str, before: i64) -> Result<Vec<Tombstone>, errors::Error> {
    live_tombstones_with(get_orm_client_rw().await, org, before).await
}

/// Credentials are ciphertext under the org DEK, so they must go before the DEK does.
pub async fn delete_by_org(org: &str) -> Result<(), errors::Error> {
    Entity::delete_many()
        .filter(Column::Org.eq(org))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(())
}

async fn put_tombstone_with<C: ConnectionTrait>(
    conn: &C,
    t: Tombstone,
) -> Result<(), errors::Error> {
    tombstones::Entity::delete_many()
        .filter(tombstones::Column::DeletedAt.lt(t.deleted_at - TOMBSTONE_KEEP_MICROS))
        .exec(conn)
        .await?;
    if let Some(stored) = get_tombstone_with(conn, &t.org, &t.key).await?
        && stored.deleted_at >= t.deleted_at
    {
        return Ok(());
    }
    let record = tombstones::ActiveModel {
        org: Set(t.org),
        key: Set(t.key),
        deleted_at: Set(t.deleted_at),
        region: Set(t.region),
    };
    tombstones::Entity::insert(record)
        .on_conflict(
            OnConflict::columns([tombstones::Column::Org, tombstones::Column::Key])
                .update_columns([tombstones::Column::DeletedAt, tombstones::Column::Region])
                .to_owned(),
        )
        .exec(conn)
        .await?;
    Ok(())
}

async fn get_tombstone_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    key: &str,
) -> Result<Option<Tombstone>, errors::Error> {
    Ok(tombstones::Entity::find()
        .filter(tombstones::Column::Org.eq(org))
        .filter(tombstones::Column::Key.eq(key))
        .one(conn)
        .await?
        .map(to_tombstone))
}

async fn live_tombstones_with<C: ConnectionTrait>(
    conn: &C,
    org: &str,
    before: i64,
) -> Result<Vec<Tombstone>, errors::Error> {
    tombstones::Entity::delete_many()
        .filter(tombstones::Column::DeletedAt.lt(before))
        .exec(conn)
        .await?;
    Ok(tombstones::Entity::find()
        .filter(tombstones::Column::Org.eq(org))
        .all(conn)
        .await?
        .into_iter()
        .map(to_tombstone)
        .collect())
}

fn to_tombstone(m: tombstones::Model) -> Tombstone {
    Tombstone {
        org: m.org,
        key: m.key,
        deleted_at: m.deleted_at,
        region: m.region,
    }
}

pub(crate) async fn encrypt_entry_data(
    entry: &OrgToolset,
) -> Result<Option<String>, errors::Error> {
    match entry.data.as_deref() {
        Some(plaintext) => Ok(Some(encrypt_data(
            &cipher::get_dek(&entry.org).await?,
            plaintext,
        )?)),
        None => Ok(None),
    }
}

async fn insert_with<C: ConnectionTrait>(
    conn: &C,
    entry: OrgToolset,
    encrypted_data: Option<String>,
) -> Result<(), errors::Error> {
    let record = ActiveModel {
        id: Set(entry.id),
        org: Set(entry.org),
        name: Set(entry.name),
        kind: Set(entry.kind),
        description: Set(entry.description),
        data: Set(encrypted_data),
        created_by: Set(entry.created_by),
        created_at: Set(entry.created_at),
        updated_at: Set(entry.updated_at),
        region_only: Set(entry.region_only),
        origin_region: Set(entry.origin_region),
        enabled: Set(entry.enabled),
        status_state: Set(None),
        status_since: Set(None),
        last_error: Set(None),
        last_used_at: Set(None),
    };
    match Entity::insert(record).exec(conn).await {
        Ok(_) => Ok(()),
        Err(e) => match e.sql_err() {
            Some(SqlErr::UniqueConstraintViolation(_)) => {
                Err(errors::Error::DbError(errors::DbError::UniqueViolation))
            }
            _ => Err(e.into()),
        },
    }
}

async fn add_checked_with<C: TransactionTrait>(
    conn: &C,
    entry: OrgToolset,
    encrypted_data: Option<String>,
    clash: impl FnMut(&[String]) -> Option<String>,
) -> Result<Option<String>, errors::Error> {
    let txn = conn.begin().await?;
    let clashed = add_checked_in(&txn, entry, encrypted_data, clash).await?;
    if clashed.is_some() {
        txn.rollback().await?;
    } else {
        txn.commit().await?;
    }
    Ok(clashed)
}

async fn edit_locked_with<C: TransactionTrait, R>(
    conn: &C,
    dek: &[u8],
    org: &str,
    id: &str,
    edit: impl FnOnce(&OrgToolset) -> Edit<R>,
) -> Result<Option<R>, errors::Error> {
    let txn = conn.begin().await?;
    let edited = edit_locked_in(&txn, dek, org, id, edit).await;
    match edited {
        Ok(Some((done, true))) => {
            txn.commit().await?;
            Ok(Some(done))
        }
        Ok(Some((done, false))) => {
            txn.rollback().await?;
            Ok(Some(done))
        }
        Ok(None) => {
            txn.rollback().await?;
            Ok(None)
        }
        Err(e) => {
            txn.rollback().await?;
            Err(e)
        }
    }
}

/// [`edit_locked`] on the caller's transaction; the caller commits when the flag says the row was
/// written, and rolls back otherwise.
pub async fn edit_locked_in<C: ConnectionTrait, R>(
    txn: &C,
    dek: &[u8],
    org: &str,
    id: &str,
    edit: impl FnOnce(&OrgToolset) -> Edit<R>,
) -> Result<Option<(R, bool)>, errors::Error> {
    let mut query = Entity::find()
        .filter(Column::Org.eq(org))
        .filter(Column::Id.eq(id));
    if txn.get_database_backend() == DatabaseBackend::Postgres {
        query = query.lock(LockType::Update);
    }
    let Some(row) = query.one(txn).await? else {
        return Ok(None);
    };
    let current = model_to_toolset(row.clone(), dek)?;
    let (next, done) = match edit(&current) {
        Edit::Keep(done) => return Ok(Some((done, false))),
        Edit::Write(next, done) => (*next, done),
    };
    let data = next
        .data
        .as_deref()
        .map(|plain| encrypt_data(dek, plain))
        .transpose()?;
    let mut update = row.into_active_model();
    update.name = Set(next.name);
    update.kind = Set(next.kind);
    update.description = Set(next.description);
    update.data = Set(data);
    update.updated_at = Set(next.updated_at);
    update.region_only = Set(next.region_only);
    update.origin_region = Set(next.origin_region);
    update.update(txn).await?;
    Ok(Some((done, true)))
}

pub(crate) async fn write_if_unchanged<C: ConnectionTrait>(
    conn: &C,
    entry: &OrgToolset,
    encrypted_data: Option<String>,
    read_updated_at: i64,
) -> Result<bool, errors::Error> {
    let res = Entity::update_many()
        .col_expr(Column::Name, Expr::value(entry.name.clone()))
        .col_expr(Column::Kind, Expr::value(entry.kind.clone()))
        .col_expr(Column::Description, Expr::value(entry.description.clone()))
        .col_expr(Column::RegionOnly, Expr::value(entry.region_only))
        .col_expr(
            Column::OriginRegion,
            Expr::value(entry.origin_region.clone()),
        )
        .col_expr(Column::Data, Expr::value(encrypted_data))
        .col_expr(Column::UpdatedAt, Expr::value(entry.updated_at))
        .filter(Column::Org.eq(&entry.org))
        .filter(Column::Id.eq(&entry.id))
        .filter(Column::UpdatedAt.eq(read_updated_at))
        .exec(conn)
        .await
        .map_err(|e| match e.sql_err() {
            Some(SqlErr::UniqueConstraintViolation(_)) => {
                errors::Error::DbError(errors::DbError::UniqueViolation)
            }
            _ => e.into(),
        })?;
    Ok(res.rows_affected == 1)
}

#[cfg(test)]
mod tests {
    use base64::{Engine, prelude::BASE64_STANDARD};
    use config::utils::rand::random_bytes;
    use sea_orm::{ActiveModelTrait, Database, DatabaseConnection, Schema};

    use super::*;

    // -----------------------------------------------------------------------
    // ListFilter
    // -----------------------------------------------------------------------

    #[tokio::test]
    async fn list_with_an_out_of_range_limit_does_not_panic() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&stmt)).await.unwrap();

        let rows = list_with(&db, "org", ListFilter::default(), Some(u64::MAX)).await;
        assert!(rows.unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_tombstone_keeps_the_later_delete_and_old_ones_expire() {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(tombstones::Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        let at = |deleted_at, region: &str| Tombstone {
            org: "o".into(),
            key: "dd".into(),
            deleted_at,
            region: region.into(),
        };
        put_tombstone_with(&db, at(5, "us")).await.unwrap();
        put_tombstone_with(&db, at(3, "eu")).await.unwrap();
        assert_eq!(
            get_tombstone_with(&db, "o", "dd").await.unwrap(),
            Some(at(5, "us"))
        );
        put_tombstone_with(&db, at(9, "eu")).await.unwrap();
        assert_eq!(
            live_tombstones_with(&db, "o", 6).await.unwrap(),
            [at(9, "eu")]
        );
        assert!(live_tombstones_with(&db, "o", 10).await.unwrap().is_empty());
        let other = |deleted_at| Tombstone {
            key: "gh".into(),
            ..at(deleted_at, "eu")
        };
        put_tombstone_with(&db, other(1)).await.unwrap();
        put_tombstone_with(&db, at(TOMBSTONE_KEEP_MICROS + 2, "us"))
            .await
            .unwrap();
        assert!(
            get_tombstone_with(&db, "o", "gh").await.unwrap().is_none(),
            "expired on write"
        );
    }

    #[test]
    fn test_list_filter_default() {
        let f = ListFilter::default();
        assert!(f.name.is_none());
        assert!(f.kind.is_none());
    }

    // -----------------------------------------------------------------------
    // encrypt_data / decrypt_data roundtrip
    // -----------------------------------------------------------------------

    #[test]
    fn test_encrypt_decrypt_roundtrip() {
        let dek = random_bytes(64);
        let plaintext =
            r#"{"url":"https://api.example.com/mcp/","headers":{"Authorization":"Bearer tok"}}"#;

        let encrypted = encrypt_data(&dek, plaintext).unwrap();
        // Encrypted value must differ from plaintext
        assert_ne!(encrypted, plaintext);
        // Must be valid base64
        assert!(BASE64_STANDARD.decode(&encrypted).is_ok());

        let decrypted = decrypt_data(&dek, &encrypted).unwrap();
        assert_eq!(decrypted, plaintext);
    }

    #[test]
    fn test_encrypt_decrypt_different_plaintexts() {
        let dek = random_bytes(64);
        let a = encrypt_data(&dek, "plaintext-a").unwrap();
        let b = encrypt_data(&dek, "plaintext-b").unwrap();
        // Different inputs must produce different ciphertexts
        assert_ne!(a, b);
    }

    #[test]
    fn test_decrypt_with_wrong_dek_fails() {
        let dek1 = random_bytes(64);
        let dek2 = random_bytes(64);
        let encrypted = encrypt_data(&dek1, "secret data").unwrap();
        // Decrypting with a different key must fail (AES-SIV authentication)
        assert!(decrypt_data(&dek2, &encrypted).is_err());
    }

    #[test]
    fn test_encrypt_with_invalid_dek_size_fails() {
        let bad_dek = vec![0u8; 16]; // too short for AES-256-SIV
        assert!(encrypt_data(&bad_dek, "test").is_err());
    }

    #[test]
    fn test_decrypt_invalid_base64_fails() {
        let dek = random_bytes(64);
        assert!(decrypt_data(&dek, "not-valid-base64!!!").is_err());
    }

    #[test]
    fn test_decrypt_tampered_ciphertext_fails() {
        let dek = random_bytes(64);
        let encrypted = encrypt_data(&dek, "original").unwrap();
        let mut raw = BASE64_STANDARD.decode(&encrypted).unwrap();
        raw[0] ^= 0xFF; // flip a bit
        let tampered = BASE64_STANDARD.encode(raw);
        assert!(decrypt_data(&dek, &tampered).is_err());
    }

    #[test]
    fn test_encrypt_empty_string() {
        let dek = random_bytes(64);
        let encrypted = encrypt_data(&dek, "").unwrap();
        let decrypted = decrypt_data(&dek, &encrypted).unwrap();
        assert_eq!(decrypted, "");
    }

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        db
    }

    async fn insert(db: &DatabaseConnection, id: &str, name: &str, org: &str) {
        ActiveModel {
            id: Set(id.to_string()),
            org: Set(org.to_string()),
            name: Set(name.to_string()),
            kind: Set("mcp".to_string()),
            description: Set(None),
            data: Set(Some("v0".to_string())),
            created_by: Set("u".to_string()),
            created_at: Set(1),
            updated_at: Set(1),
            region_only: Set(false),
            origin_region: Set(None),
            enabled: Set(true),
            status_state: Set(None),
            status_since: Set(None),
            last_error: Set(None),
            last_used_at: Set(None),
        }
        .insert(db)
        .await
        .unwrap();
    }

    fn entry(description: &str, updated_at: i64) -> OrgToolset {
        OrgToolset {
            id: "t1".to_string(),
            org: "org".to_string(),
            name: "datadog-prod".to_string(),
            kind: "mcp".to_string(),
            description: Some(description.to_string()),
            data: None,
            created_by: "u".to_string(),
            created_at: 1,
            updated_at,
            region_only: false,
            origin_region: None,
            enabled: true,
            status_state: None,
            status_since: None,
            last_error: None,
            last_used_at: None,
        }
    }

    #[tokio::test]
    async fn two_updates_from_the_same_read_only_the_first_lands() {
        let db = db().await;
        insert(&db, "t1", "datadog-prod", "org").await;

        let rotated = entry("rotated", 2);
        let rotate = write_if_unchanged(&db, &rotated, Some("new-key".into()), 1).await;
        assert!(rotate.unwrap());
        let timeout = entry("timeout", 3);
        let timeout_only = write_if_unchanged(&db, &timeout, Some("old-key".into()), 1).await;
        assert!(!timeout_only.unwrap());

        let row = Entity::find_by_id("t1").one(&db).await.unwrap().unwrap();
        assert_eq!(row.data.as_deref(), Some("new-key"));
        assert_eq!(row.description.as_deref(), Some("rotated"));
        assert_eq!(row.updated_at, 2);
        assert_eq!(row.name, "datadog-prod");
    }

    #[tokio::test]
    async fn edit_locked_writes_what_the_edit_decides_and_keeps_the_rest() {
        let db = db().await;
        let dek = random_bytes(64);
        let mut stored = entry("before", 5);
        stored.data = Some(r#"{"auth":{"access_token":"a"}}"#.to_string());
        let encrypted = encrypt_data(&dek, stored.data.as_deref().unwrap()).unwrap();
        insert_with(&db, stored, Some(encrypted)).await.unwrap();

        let kept = edit_locked_with(&db, &dek, "org", "t1", |row| Edit::Keep(row.data.clone()));
        let kept = kept.await.unwrap().unwrap();
        assert_eq!(kept.as_deref(), Some(r#"{"auth":{"access_token":"a"}}"#));

        let written = edit_locked_with(&db, &dek, "org", "t1", |row| {
            let mut next = row.clone();
            next.data = Some(r#"{"auth":{"access_token":"b"}}"#.to_string());
            Edit::Write(Box::new(next), row.updated_at)
        });
        assert_eq!(written.await.unwrap(), Some(5));
        let row = Entity::find_by_id("t1").one(&db).await.unwrap().unwrap();
        let shown = model_to_toolset(row, &dek).unwrap();
        assert_eq!(
            shown.data.as_deref(),
            Some(r#"{"auth":{"access_token":"b"}}"#)
        );
        assert_eq!(
            (shown.updated_at, shown.description.as_deref()),
            (5, Some("before"))
        );
        assert_ne!(
            Entity::find_by_id("t1")
                .one(&db)
                .await
                .unwrap()
                .unwrap()
                .data,
            shown.data,
            "stored encrypted"
        );

        let gone = edit_locked_with(&db, &dek, "org", "missing", |_| Edit::Keep(()));
        assert!(gone.await.unwrap().is_none());
    }

    #[tokio::test]
    async fn list_names_reads_only_the_org_s_names() {
        let db = db().await;
        insert(&db, "t1", "Datadog Prod", "org").await;
        insert(&db, "t2", "github", "org").await;
        insert(&db, "t3", "other", "org2").await;

        let mut names = list_raw_names_with(&db, "org").await.unwrap();
        names.sort();
        assert_eq!(names, ["Datadog Prod", "github"]);
    }

    fn new_entry(id: &str, name: &str) -> OrgToolset {
        OrgToolset {
            id: id.to_string(),
            name: name.to_string(),
            ..entry("", 1)
        }
    }

    fn clash_with(name: &'static str) -> impl FnMut(&[String]) -> Option<String> {
        move |names| names.iter().find(|n| n.as_str() == name).cloned()
    }

    #[tokio::test]
    async fn add_checked_inserts_nothing_when_the_first_check_clashes() {
        let db = db().await;
        insert(&db, "t1", "Datadog Prod", "org").await;

        let clash = add_checked_with(
            &db,
            new_entry("t2", "datadog-prod"),
            None,
            clash_with("Datadog Prod"),
        );
        assert_eq!(clash.await.unwrap().as_deref(), Some("Datadog Prod"));
        assert!(Entity::find_by_id("t2").one(&db).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn add_checked_rolls_back_when_the_second_check_clashes() {
        let db = db().await;
        let mut calls = 0;
        let late_clash = |_: &[String]| {
            calls += 1;
            (calls == 2).then(|| "Datadog Prod".to_string())
        };

        let clash = add_checked_with(&db, new_entry("t2", "datadog-prod"), None, late_clash);
        assert_eq!(clash.await.unwrap().as_deref(), Some("Datadog Prod"));
        assert!(Entity::find_by_id("t2").one(&db).await.unwrap().is_none());
    }

    #[tokio::test]
    async fn add_checked_commits_and_its_second_check_sees_the_new_row() {
        let db = db().await;
        let mut seen = Vec::new();
        let record = |names: &[String]| {
            seen.push(names.to_vec());
            None
        };

        let clash = add_checked_with(&db, new_entry("t2", "datadog-prod"), None, record);
        assert!(clash.await.unwrap().is_none());
        assert_eq!(seen, [vec![], vec!["datadog-prod".to_string()]]);
        assert!(Entity::find_by_id("t2").one(&db).await.unwrap().is_some());
    }

    #[tokio::test]
    async fn names_are_listed_without_reading_any_data() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        for (id, org, name, at) in [
            ("a", "o", "GitHub", 1),
            ("b", "o", "Kube", 2),
            ("c", "x", "Other", 3),
        ] {
            ActiveModel {
                id: Set(id.to_string()),
                org: Set(org.to_string()),
                name: Set(name.to_string()),
                kind: Set("mcp".to_string()),
                description: Set(None),
                // Not ciphertext: a read that decrypted would fail on it.
                data: Set(Some("not-encrypted".to_string())),
                created_by: Set("u".to_string()),
                created_at: Set(at),
                updated_at: Set(at),
                enabled: Set(id != "a"),
                status_state: Set(None),
                status_since: Set(None),
                last_error: Set(None),
                last_used_at: Set(None),
                region_only: Set(false),
                origin_region: Set(None),
            }
            .insert(&db)
            .await
            .unwrap();
        }
        let names = list_names_with(&db, "o").await.unwrap();
        let names: Vec<_> = names
            .iter()
            .map(|t| (t.id.as_str(), t.name.as_str(), t.enabled, t.data.is_none()))
            .collect();
        assert_eq!(
            names,
            [("b", "Kube", true, true), ("a", "GitHub", false, true)]
        );
    }

    #[tokio::test]
    async fn health_keeps_its_since_until_the_state_changes_and_enable_toggles() {
        use sea_orm::{Database, Schema};

        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        ActiveModel {
            id: Set("t".to_string()),
            org: Set("o".to_string()),
            name: Set("GitHub".to_string()),
            kind: Set("mcp".to_string()),
            description: Set(None),
            data: Set(None),
            created_by: Set("u".to_string()),
            created_at: Set(1),
            updated_at: Set(1),
            enabled: Set(true),
            status_state: Set(None),
            status_since: Set(None),
            last_error: Set(None),
            last_used_at: Set(None),
            region_only: Set(false),
            origin_region: Set(None),
        }
        .insert(&db)
        .await
        .unwrap();
        let read = || async { Entity::find_by_id("t").one(&db).await.unwrap().unwrap() };
        record_health_with(&db, "o", "t", HealthOutcome::Ok, 10)
            .await
            .unwrap();
        record_health_with(&db, "o", "t", HealthOutcome::Ok, 20)
            .await
            .unwrap();
        let row = read().await;
        assert_eq!(row.status_state.as_deref(), Some(STATE_OK));
        assert_eq!((row.status_since, row.last_used_at), (Some(10), Some(20)));
        record_health_with(&db, "o", "t", HealthOutcome::Failing("down"), 30)
            .await
            .unwrap();
        let row = read().await;
        assert_eq!(row.status_state.as_deref(), Some(STATE_FAILING));
        assert_eq!(row.status_since, Some(30));
        assert_eq!(row.last_error.as_deref(), Some("down"));
        record_health_with(&db, "o", "t", HealthOutcome::Ok, 40)
            .await
            .unwrap();
        assert!(read().await.last_error.is_none());
        assert!(set_enabled_with(&db, "o", "t", false, 50).await.unwrap());
        assert!(!read().await.enabled);
        assert!(!set_enabled_with(&db, "x", "t", true, 60).await.unwrap());
        let mut stale = model_to_toolset(read().await, &[0; 32]).unwrap();
        stale.enabled = true;
        stale.updated_at = 70;
        config_columns(stale, None).update(&db).await.unwrap();
        let row = read().await;
        assert_eq!((row.enabled, row.updated_at), (false, 70));
        assert_eq!(row.status_state.as_deref(), Some(STATE_OK));
    }

    #[tokio::test]
    async fn health_is_read_for_the_asked_ids_of_the_org_without_any_org_key() {
        let db = db().await;
        insert(&db, "t1", "GitHub", "o").await;
        insert(&db, "t2", "Kube", "o").await;
        insert(&db, "t3", "Other", "o").await;
        insert(&db, "t4", "GitHub", "x").await;
        let down = HealthOutcome::Failing("could not be connected");
        record_health_with(&db, "o", "t1", down, 30).await.unwrap();
        record_health_with(&db, "o", "t2", HealthOutcome::Ok, 40)
            .await
            .unwrap();
        record_health_with(&db, "x", "t4", down, 50).await.unwrap();
        assert!(set_enabled_with(&db, "o", "t2", false, 45).await.unwrap());

        let asked = ["t1", "t2", "t4"].map(String::from);
        let mut got = health_with(&db, "o", &asked).await.unwrap();
        got.sort_by(|a, b| a.id.cmp(&b.id));

        let row = |id: &str, name: &str, state: &str, error: Option<&str>, at| ToolsetHealth {
            id: id.into(),
            name: name.into(),
            enabled: id != "t2",
            status_state: Some(state.into()),
            last_error: error.map(String::from),
            last_used_at: Some(at),
        };
        let failing = row(
            "t1",
            "GitHub",
            STATE_FAILING,
            Some("could not be connected"),
            30,
        );
        assert_eq!(got, [failing, row("t2", "Kube", STATE_OK, None, 40)]);
        assert!(health_with(&db, "o", &[]).await.unwrap().is_empty());
    }
}
