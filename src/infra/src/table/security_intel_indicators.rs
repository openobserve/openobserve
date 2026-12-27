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

//! The threat-intel feed store; every sync write is fenced by the feed's `kv_store` generation.

use std::collections::HashMap;

use sea_orm::{
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder, QuerySelect,
    Set, TransactionTrait,
    sea_query::{Expr, OnConflict},
};

pub use super::entity::security_intel_indicators::Model;
use super::entity::security_intel_indicators::{ActiveModel, Column, Entity};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
    table::{
        kv_store,
        security_intel_feeds::{self, Model as Feed},
    },
};

pub const STATUS_ACTIVE: &str = "active";
/// Past its `valid_until`.
pub const STATUS_EXPIRED: &str = "expired";
/// Missing from a complete full sync of its feed.
pub const STATUS_WITHDRAWN: &str = "withdrawn";
/// Revoked by its source.
pub const STATUS_REVOKED: &str = "revoked";

const GENERATION_PREFIX: &str = "threat_intel_feed_generation/";
/// Holders only bump at the start of a sync, so a conflict means two raced past a lease.
const GENERATION_TRIES: usize = 5;
/// Rows of one `IN` read; well under every backend's bound-parameter limit.
const READ_CHUNK: usize = 500;

/// One indicator as a sync writes it; the store adds identity, status and timestamps.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IndicatorWrite {
    pub kind: String,
    pub value: String,
    pub valid_until: Option<i64>,
    pub revoked: bool,
    pub confidence: i16,
    pub severity: String,
    pub tlp: String,
    /// JSON array text.
    pub tags: String,
    pub source_ref: Option<String>,
}

/// How a batch changed the store.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct BatchCounts {
    pub added: u64,
    pub updated: u64,
    pub unchanged: u64,
    /// Rows the source revoked in this batch that were not revoked before.
    pub revoked: u64,
    /// Rows written already past their `valid_until`.
    pub expired: u64,
}

/// The lifecycle pass that ends a sync.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Expiry {
    pub now: i64,
    /// A complete full sync's start: active rows it did not see are withdrawn.
    pub withdraw_unseen_before: Option<i64>,
    /// Rows out of `active` since before this are deleted.
    pub purge_before: i64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ExpiryCounts {
    pub expired: u64,
    pub withdrawn: u64,
    pub purged: u64,
}

/// The fence token a sync or delete carries for one feed.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FeedFence {
    org_id: String,
    key: String,
    token: Vec<u8>,
}

impl FeedFence {
    /// Moves the feed to its next generation, which every earlier holder's writes then miss.
    pub async fn claim(org_id: &str, feed_id: &str) -> Result<Self, errors::Error> {
        let key = generation_key(feed_id);
        let conn = get_orm_client_rw().await;
        for _ in 0..GENERATION_TRIES {
            let seen = kv_store::get_in(conn, org_id, &key)
                .await?
                .map(|row| row.value);
            if let Some(fence) = Self::bump(conn, org_id, &key, seen.as_deref()).await? {
                return Ok(fence);
            }
        }
        Err(contended(feed_id))
    }

    /// [`Self::claim`] only while the feed reads `read`'s source; an obsolete run never bumps.
    pub async fn claim_for(read: &Feed) -> Result<FeedClaim, errors::Error> {
        let key = generation_key(&read.id);
        let conn = get_orm_client_rw().await;
        for _ in 0..GENERATION_TRIES {
            // Read before the feed: a source edit bumps it, so the bump below misses.
            let seen = kv_store::get_in(conn, &read.org_id, &key)
                .await?
                .map(|row| row.value);
            match security_intel_feeds::get_on(conn, &read.org_id, &read.id).await? {
                None => return Ok(FeedClaim::Deleted),
                Some(stored) if !security_intel_feeds::same_source(&stored, read) => {
                    return Ok(FeedClaim::Replaced);
                }
                Some(_) => {}
            }
            if let Some(fence) = Self::bump(conn, &read.org_id, &key, seen.as_deref()).await? {
                return Ok(FeedClaim::Held(fence));
            }
        }
        Err(contended(&read.id))
    }

    /// Moves the generation on `txn`, fencing out every run that read the feed before.
    pub async fn advance_on<C: ConnectionTrait>(
        txn: &C,
        org_id: &str,
        feed_id: &str,
    ) -> Result<(), errors::Error> {
        let key = generation_key(feed_id);
        for _ in 0..GENERATION_TRIES {
            let seen = kv_store::get_in(txn, org_id, &key)
                .await?
                .map(|row| row.value);
            if Self::bump(txn, org_id, &key, seen.as_deref())
                .await?
                .is_some()
            {
                return Ok(());
            }
        }
        Err(contended(feed_id))
    }

    /// Re-sets the generation to itself on `txn`, which fails once a later holder bumped it.
    pub(crate) async fn check_in<C: ConnectionTrait>(
        &self,
        txn: &C,
    ) -> Result<bool, errors::Error> {
        kv_store::compare_and_set_in(txn, &self.org_id, &self.key, Some(&self.token), &self.token)
            .await
    }

    async fn bump<C: ConnectionTrait>(
        conn: &C,
        org_id: &str,
        key: &str,
        seen: Option<&[u8]>,
    ) -> Result<Option<Self>, errors::Error> {
        let current = seen
            .and_then(|value| std::str::from_utf8(value).ok())
            .and_then(|value| value.parse::<u64>().ok())
            .unwrap_or(0);
        let token = (current + 1).to_string().into_bytes();
        if !kv_store::compare_and_set_in(conn, org_id, key, seen, &token).await? {
            return Ok(None);
        }
        Ok(Some(Self {
            org_id: org_id.to_string(),
            key: key.to_string(),
            token,
        }))
    }
}

/// What a sync found when it asked for its feed's fence.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FeedClaim {
    Held(FeedFence),
    Deleted,
    /// The feed now reads another source than the one the run read.
    Replaced,
}

/// SHA-256 hex of `kind:value`, the indicator's identity within its feed.
pub fn value_key(kind: &str, value: &str) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(kind.as_bytes());
    hasher.update(b":");
    hasher.update(value.as_bytes());
    hex::encode(hasher.finalize())
}

/// Writes `rows` as seen at `seen_at` in one fenced transaction; `None` when fenced out.
pub async fn write_batch(
    fence: &FeedFence,
    feed_id: &str,
    rows: &[IndicatorWrite],
    seen_at: i64,
    now: i64,
) -> Result<Option<BatchCounts>, errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    if !fence.check_in(&txn).await? {
        txn.rollback().await?;
        return Ok(None);
    }
    let counts = write_batch_on(&txn, &fence.org_id, feed_id, rows, seen_at, now).await?;
    txn.commit().await?;
    Ok(Some(counts))
}

/// [`write_batch`] on a connection the caller holds; `rows` must hold each value once.
pub async fn write_batch_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    feed_id: &str,
    rows: &[IndicatorWrite],
    seen_at: i64,
    now: i64,
) -> Result<BatchCounts, errors::Error> {
    let mut counts = BatchCounts::default();
    if rows.is_empty() {
        return Ok(counts);
    }
    let keyed: Vec<(String, &IndicatorWrite)> = rows
        .iter()
        .map(|row| (value_key(&row.kind, &row.value), row))
        .collect();
    let keys: Vec<String> = keyed.iter().map(|(key, _)| key.clone()).collect();
    let stored = stored_rows(conn, org_id, feed_id, &keys).await?;
    let mut models = Vec::with_capacity(keyed.len());
    for (key, row) in keyed {
        let status = status_of(row, now);
        let before = stored.get(&key);
        match before {
            None => counts.added += 1,
            Some(old) if same_content(old, row, status) => counts.unchanged += 1,
            Some(_) => counts.updated += 1,
        }
        if row.revoked && before.is_none_or(|old| !old.revoked) {
            counts.revoked += 1;
        }
        if status == STATUS_EXPIRED && before.is_none_or(|old| old.status != STATUS_EXPIRED) {
            counts.expired += 1;
        }
        let expired_at = (status != STATUS_ACTIVE).then(|| {
            before
                .filter(|old| old.status == status)
                .and_then(|old| old.expired_at)
                .unwrap_or(now)
        });
        models.push(ActiveModel {
            org_id: Set(org_id.to_string()),
            feed_id: Set(feed_id.to_string()),
            value_key: Set(key),
            kind: Set(row.kind.clone()),
            value: Set(row.value.clone()),
            status: Set(status.to_string()),
            first_seen: Set(before.map_or(seen_at, |old| old.first_seen)),
            last_seen: Set(seen_at),
            valid_until: Set(row.valid_until),
            revoked: Set(row.revoked),
            confidence: Set(row.confidence),
            severity: Set(row.severity.clone()),
            tlp: Set(row.tlp.clone()),
            tags: Set(row.tags.clone()),
            source_ref: Set(row.source_ref.clone()),
            expired_at: Set(expired_at),
            updated_at: Set(now),
        });
    }
    let refreshed = [
        Column::Kind,
        Column::Value,
        Column::Status,
        Column::LastSeen,
        Column::ValidUntil,
        Column::Revoked,
        Column::Confidence,
        Column::Severity,
        Column::Tlp,
        Column::Tags,
        Column::SourceRef,
        Column::ExpiredAt,
        Column::UpdatedAt,
    ];
    Entity::insert_many(models)
        .on_conflict(
            OnConflict::columns([Column::OrgId, Column::FeedId, Column::ValueKey])
                .update_columns(refreshed)
                .to_owned(),
        )
        .exec_without_returning(conn)
        .await?;
    Ok(counts)
}

/// Runs the end-of-sync lifecycle pass in one fenced transaction; `None` when fenced out.
pub async fn expire(
    fence: &FeedFence,
    feed_id: &str,
    expiry: Expiry,
) -> Result<Option<ExpiryCounts>, errors::Error> {
    let txn = get_orm_client_rw().await.begin().await?;
    if !fence.check_in(&txn).await? {
        txn.rollback().await?;
        return Ok(None);
    }
    let counts = expire_on(&txn, &fence.org_id, feed_id, expiry).await?;
    txn.commit().await?;
    Ok(Some(counts))
}

pub async fn expire_on<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    feed_id: &str,
    expiry: Expiry,
) -> Result<ExpiryCounts, errors::Error> {
    let of_feed = || {
        Condition::all()
            .add(Column::OrgId.eq(org_id))
            .add(Column::FeedId.eq(feed_id))
    };
    let leave = |status: &str, condition: Condition| {
        Entity::update_many()
            .col_expr(Column::Status, Expr::value(status))
            .col_expr(Column::ExpiredAt, Expr::value(Some(expiry.now)))
            .col_expr(Column::UpdatedAt, Expr::value(expiry.now))
            .filter(
                of_feed()
                    .add(Column::Status.eq(STATUS_ACTIVE))
                    .add(condition),
            )
    };
    let expired = leave(
        STATUS_EXPIRED,
        Condition::all().add(Column::ValidUntil.lte(expiry.now)),
    )
    .exec(conn)
    .await?
    .rows_affected;
    let withdrawn = match expiry.withdraw_unseen_before {
        Some(before) => {
            leave(
                STATUS_WITHDRAWN,
                Condition::all().add(Column::LastSeen.lt(before)),
            )
            .exec(conn)
            .await?
            .rows_affected
        }
        None => 0,
    };
    let purged = Entity::delete_many()
        .filter(
            of_feed()
                .add(Column::Status.ne(STATUS_ACTIVE))
                .add(Column::ExpiredAt.lt(expiry.purge_before)),
        )
        .exec(conn)
        .await?
        .rows_affected;
    Ok(ExpiryCounts {
        expired,
        withdrawn,
        purged,
    })
}

/// Active rows of a feed, counted from the primary after a sync.
pub async fn count_active(org_id: &str, feed_id: &str) -> Result<u64, errors::Error> {
    use sea_orm::PaginatorTrait;
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::FeedId.eq(feed_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .count(get_orm_client_rw().await)
        .await?)
}

/// Active rows after the `(feed_id, value_key)` cursor; callers still check `valid_until`.
pub async fn active_page(
    org_id: &str,
    after: Option<(&str, &str)>,
    limit: u64,
) -> Result<Vec<Model>, errors::Error> {
    let mut query = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Status.eq(STATUS_ACTIVE));
    if let Some((feed_id, key)) = after {
        query = query.filter(
            Condition::any().add(Column::FeedId.gt(feed_id)).add(
                Condition::all()
                    .add(Column::FeedId.eq(feed_id))
                    .add(Column::ValueKey.gt(key)),
            ),
        );
    }
    Ok(query
        .order_by_asc(Column::FeedId)
        .order_by_asc(Column::ValueKey)
        .limit(limit)
        .all(get_orm_client_ro().await)
        .await?)
}

/// A feed's active rows first seen at or after `since`, most confident first: what a sync added.
pub async fn added_since(
    org_id: &str,
    feed_id: &str,
    since: i64,
    limit: u64,
) -> Result<Vec<Model>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::Status.eq(STATUS_ACTIVE))
        .filter(Column::FeedId.eq(feed_id))
        .filter(Column::FirstSeen.gte(since))
        .order_by_desc(Column::Confidence)
        .limit(limit)
        .all(get_orm_client_rw().await)
        .await?)
}

/// Every feed's row for one canonical value, whatever its status.
pub async fn lookup(org_id: &str, kind: &str, value: &str) -> Result<Vec<Model>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::ValueKey.eq(value_key(kind, value)))
        .all(get_orm_client_ro().await)
        .await?)
}

/// Deletes the feed's rows in the caller's transaction, after it took the feed's fence.
pub async fn delete_by_feed_on<C: ConnectionTrait>(
    conn: &C,
    fence: &FeedFence,
    feed_id: &str,
) -> Result<bool, errors::Error> {
    if !fence.check_in(conn).await? {
        return Ok(false);
    }
    Entity::delete_many()
        .filter(Column::OrgId.eq(&fence.org_id))
        .filter(Column::FeedId.eq(feed_id))
        .exec(conn)
        .await?;
    Ok(true)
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

fn status_of(row: &IndicatorWrite, now: i64) -> &'static str {
    if row.revoked {
        STATUS_REVOKED
    } else if row.valid_until.is_some_and(|until| until <= now) {
        STATUS_EXPIRED
    } else {
        STATUS_ACTIVE
    }
}

fn same_content(old: &Model, row: &IndicatorWrite, status: &str) -> bool {
    old.status == status
        && old.valid_until == row.valid_until
        && old.revoked == row.revoked
        && old.confidence == row.confidence
        && old.severity == row.severity
        && old.tlp == row.tlp
        && old.tags == row.tags
        && old.source_ref == row.source_ref
}

async fn stored_rows<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    feed_id: &str,
    keys: &[String],
) -> Result<HashMap<String, Model>, errors::Error> {
    let mut stored = HashMap::with_capacity(keys.len());
    for chunk in keys.chunks(READ_CHUNK) {
        let rows = Entity::find()
            .filter(Column::OrgId.eq(org_id))
            .filter(Column::FeedId.eq(feed_id))
            .filter(Column::ValueKey.is_in(chunk.iter().cloned()))
            .all(conn)
            .await?;
        stored.extend(rows.into_iter().map(|row| (row.value_key.clone(), row)));
    }
    Ok(stored)
}

fn generation_key(feed_id: &str) -> String {
    format!("{GENERATION_PREFIX}{feed_id}")
}

fn contended(feed_id: &str) -> errors::Error {
    errors::Error::Message(format!(
        "the write generation of threat-intel feed {feed_id} kept changing"
    ))
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectionTrait, Database, DatabaseConnection};

    use super::*;

    const T0: i64 = 1_700_000_000_000_000;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let schema = sea_orm::Schema::new(db.get_database_backend());
        let create = schema.create_table_from_entity(Entity);
        db.execute(db.get_database_backend().build(&create))
            .await
            .unwrap();
        db
    }

    fn ioc(value: &str) -> IndicatorWrite {
        IndicatorWrite {
            kind: "ip".to_string(),
            value: value.to_string(),
            valid_until: None,
            revoked: false,
            confidence: 75,
            severity: "medium".to_string(),
            tlp: "clear".to_string(),
            tags: "[]".to_string(),
            source_ref: None,
        }
    }

    async fn status(db: &DatabaseConnection, value: &str) -> (String, i64, Option<i64>) {
        let row = Entity::find()
            .filter(Column::ValueKey.eq(value_key("ip", value)))
            .one(db)
            .await
            .unwrap()
            .unwrap();
        (row.status, row.first_seen, row.expired_at)
    }

    #[tokio::test]
    async fn a_second_sync_counts_new_changed_and_unchanged_rows_and_keeps_first_seen() {
        let db = db().await;
        let first = [ioc("1.1.1.1"), ioc("2.2.2.2")];
        let counts = write_batch_on(&db, "o", "f", &first, T0, T0).await.unwrap();
        assert_eq!((counts.added, counts.updated, counts.unchanged), (2, 0, 0));
        let mut changed = ioc("2.2.2.2");
        changed.confidence = 90;
        let mut revoked = ioc("3.3.3.3");
        revoked.revoked = true;
        let later = T0 + 3_600_000_000;
        let second = [ioc("1.1.1.1"), changed, revoked];
        let counts = write_batch_on(&db, "o", "f", &second, later, later)
            .await
            .unwrap();
        assert_eq!(
            (
                counts.added,
                counts.updated,
                counts.unchanged,
                counts.revoked
            ),
            (1, 1, 1, 1)
        );
        assert_eq!(
            status(&db, "1.1.1.1").await,
            ("active".to_string(), T0, None)
        );
        assert_eq!(status(&db, "3.3.3.3").await.0, STATUS_REVOKED);
    }

    #[tokio::test]
    async fn a_full_sync_withdraws_what_it_did_not_see_and_valid_until_expires_rows() {
        let db = db().await;
        let mut short = ioc("9.9.9.9");
        short.valid_until = Some(T0 + 10);
        let rows = [ioc("1.1.1.1"), ioc("2.2.2.2"), short];
        write_batch_on(&db, "o", "f", &rows, T0, T0).await.unwrap();
        let later = T0 + 100;
        write_batch_on(&db, "o", "f", &[ioc("1.1.1.1")], later, later)
            .await
            .unwrap();
        let incremental = Expiry {
            now: later,
            withdraw_unseen_before: None,
            purge_before: 0,
        };
        let counts = expire_on(&db, "o", "f", incremental).await.unwrap();
        assert_eq!((counts.expired, counts.withdrawn), (1, 0));
        let full = Expiry {
            withdraw_unseen_before: Some(later),
            ..incremental
        };
        let counts = expire_on(&db, "o", "f", full).await.unwrap();
        assert_eq!((counts.expired, counts.withdrawn), (0, 1));
        assert_eq!(status(&db, "2.2.2.2").await.0, STATUS_WITHDRAWN);
        assert_eq!(status(&db, "1.1.1.1").await.0, STATUS_ACTIVE);
        let purge = Expiry {
            now: later + 1,
            withdraw_unseen_before: None,
            purge_before: later + 1,
        };
        assert_eq!(expire_on(&db, "o", "f", purge).await.unwrap().purged, 2);
        write_batch_on(&db, "o", "f", &[ioc("2.2.2.2")], later + 2, later + 2)
            .await
            .unwrap();
        assert_eq!(
            status(&db, "2.2.2.2").await,
            ("active".to_string(), later + 2, None)
        );
    }

    #[test]
    fn the_value_key_separates_type_and_value() {
        assert_eq!(value_key("ip", "1.1.1.1").len(), 64);
        assert_ne!(value_key("ip", "1.1.1.1"), value_key("domain", "1.1.1.1"));
    }
}
