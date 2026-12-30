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

//! Each entity's detection risk; writes compare versions, so no node loses another's points.

use std::sync::atomic::{AtomicI64, Ordering};

use sea_orm::{
    ColumnTrait, ConnectionTrait, DatabaseConnection, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Set, TransactionTrait,
    sea_query::{Expr, LikeExpr, OnConflict},
};

pub use super::entity::security_entity_risk::Model;
use super::entity::security_entity_risk::{ActiveModel, Column, Entity};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

/// Rows one prune step reads at a time, coldest first.
const PRUNE_PAGE: u64 = 1000;
/// Pages one prune step reads at most, so an hourly run stays light.
const PRUNE_PAGES: usize = 10;

/// The last first version this process gave a row.
static LAST_FIRST_VERSION: AtomicI64 = AtomicI64::new(0);

/// One row to store, with the version it was computed from; `None` when the row was new.
#[derive(Debug, Clone)]
pub struct RiskWrite {
    pub row: Model,
    pub read_version: Option<i64>,
}

/// The rows of `kind` among `identities` in `org_id`.
pub async fn get_many_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    kind: &str,
    identities: &[String],
) -> Result<Vec<Model>, errors::Error> {
    if identities.is_empty() {
        return Ok(Vec::new());
    }
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityKind.eq(kind))
        .filter(Column::Identity.is_in(identities.iter().cloned()))
        .all(db)
        .await?)
}

/// The org's rows of `kind` with the latest contributions first, at most `limit`.
pub async fn list(org_id: &str, kind: &str, limit: u64) -> Result<Vec<Model>, errors::Error> {
    list_with(get_orm_client_ro().await, org_id, kind, limit).await
}

pub async fn list_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    kind: &str,
    limit: u64,
) -> Result<Vec<Model>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityKind.eq(kind))
        .order_by_desc(Column::LastContributionAt)
        .limit(limit)
        .all(db)
        .await?)
}

/// The org's rows of `kind` whose identity starts with `prefix`, latest contributions first.
pub async fn list_prefixed_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    kind: &str,
    prefix: &str,
    limit: u64,
) -> Result<Vec<Model>, errors::Error> {
    let pattern = format!("{}%", crate::db::escape_like_prefix(prefix));
    Ok(Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityKind.eq(kind))
        .filter(Expr::col(Column::Identity).like(LikeExpr::new(pattern).escape('\\')))
        .order_by_desc(Column::LastContributionAt)
        .limit(limit)
        .all(db)
        .await?)
}

/// Stores `writes` in one transaction; answers the keys another writer changed first.
pub async fn write_batch(
    db: &DatabaseConnection,
    writes: &[RiskWrite],
) -> Result<Vec<(String, String)>, errors::Error> {
    let txn = db.begin().await?;
    let mut lost = Vec::new();
    for write in writes {
        let row = &write.row;
        let stored = match write.read_version {
            None => insert_new(&txn, row).await?,
            Some(read) => update_if_unchanged(&txn, row, read).await?,
        };
        if !stored {
            lost.push((row.entity_kind.clone(), row.identity.clone()));
        }
    }
    txn.commit().await?;
    Ok(lost)
}

/// Gives a notable back when raising its case failed: clears `last_notable_at` if still `at`.
pub async fn clear_notable(
    org_id: &str,
    kind: &str,
    identity: &str,
    at: i64,
) -> Result<bool, errors::Error> {
    clear_notable_with(get_orm_client_rw().await, org_id, kind, identity, at).await
}

pub async fn clear_notable_with<C: ConnectionTrait>(
    db: &C,
    org_id: &str,
    kind: &str,
    identity: &str,
    at: i64,
) -> Result<bool, errors::Error> {
    let done = Entity::update_many()
        .col_expr(Column::LastNotableAt, Expr::value(Option::<i64>::None))
        .col_expr(Column::Version, Expr::col(Column::Version).add(1))
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::EntityKind.eq(kind))
        .filter(Column::Identity.eq(identity))
        .filter(Column::LastNotableAt.eq(at))
        .exec(db)
        .await?;
    Ok(done.rows_affected == 1)
}

/// Deletes rows idle since `before` that `cold` judges prunable; idempotent on every node.
pub async fn prune<C: ConnectionTrait>(
    db: &C,
    before: i64,
    cold: impl Fn(&Model) -> bool,
) -> Result<u64, errors::Error> {
    let mut removed = 0;
    for _ in 0..PRUNE_PAGES {
        let page = Entity::find()
            .filter(Column::LastContributionAt.lt(before))
            .order_by_asc(Column::Score)
            .limit(PRUNE_PAGE)
            .all(db)
            .await?;
        let full = page.len() as u64 == PRUNE_PAGE;
        let doomed: Vec<&Model> = page.iter().filter(|row| cold(row)).collect();
        for row in &doomed {
            removed += delete_if_unchanged(db, row).await?;
        }
        // A page that kept a warm row would be read again unchanged.
        if !full || doomed.len() < page.len() {
            break;
        }
    }
    Ok(removed)
}

pub async fn delete_by_org(org_id: &str) -> Result<(), errors::Error> {
    Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(get_orm_client_rw().await)
        .await?;
    Ok(())
}

/// Deletes `row` unless another writer changed, or deleted and recreated, it since it was read.
async fn delete_if_unchanged<C: ConnectionTrait>(
    db: &C,
    row: &Model,
) -> Result<u64, errors::Error> {
    Ok(Entity::delete_many()
        .filter(Column::OrgId.eq(&row.org_id))
        .filter(Column::EntityKind.eq(&row.entity_kind))
        .filter(Column::Identity.eq(&row.identity))
        .filter(Column::Version.eq(row.version))
        .exec(db)
        .await?
        .rows_affected)
}

/// A new row's version: its creation time in µs, so a recreated row never reuses an old version.
fn first_version() -> i64 {
    let now = config::utils::time::now_micros();
    let next = |last: i64| now.max(last + 1);
    let last = LAST_FIRST_VERSION
        .try_update(Ordering::SeqCst, Ordering::SeqCst, |last| Some(next(last)))
        .unwrap_or_else(|last| last);
    next(last)
}

async fn insert_new<C: ConnectionTrait>(db: &C, row: &Model) -> Result<bool, errors::Error> {
    let active = ActiveModel {
        org_id: Set(row.org_id.clone()),
        entity_kind: Set(row.entity_kind.clone()),
        identity: Set(row.identity.clone()),
        score: Set(row.score),
        score_at: Set(row.score_at),
        tactics: Set(row.tactics.clone()),
        sources: Set(row.sources.clone()),
        contributions: Set(row.contributions.clone()),
        last_contribution_at: Set(row.last_contribution_at),
        last_notable_at: Set(row.last_notable_at),
        version: Set(first_version()),
    };
    let keys = [Column::OrgId, Column::EntityKind, Column::Identity];
    let inserted = Entity::insert(active)
        .on_conflict(OnConflict::columns(keys).do_nothing().to_owned())
        .exec_without_returning(db)
        .await?;
    Ok(inserted == 1)
}

async fn update_if_unchanged<C: ConnectionTrait>(
    db: &C,
    row: &Model,
    read: i64,
) -> Result<bool, errors::Error> {
    let done = Entity::update_many()
        .col_expr(Column::Score, Expr::value(row.score))
        .col_expr(Column::ScoreAt, Expr::value(row.score_at))
        .col_expr(Column::Tactics, Expr::value(row.tactics.clone()))
        .col_expr(Column::Sources, Expr::value(row.sources.clone()))
        .col_expr(
            Column::Contributions,
            Expr::value(row.contributions.clone()),
        )
        .col_expr(
            Column::LastContributionAt,
            Expr::value(row.last_contribution_at),
        )
        .col_expr(Column::LastNotableAt, Expr::value(row.last_notable_at))
        .col_expr(Column::Version, Expr::value(read + 1))
        .filter(Column::OrgId.eq(&row.org_id))
        .filter(Column::EntityKind.eq(&row.entity_kind))
        .filter(Column::Identity.eq(&row.identity))
        .filter(Column::Version.eq(read))
        .exec(db)
        .await?;
    Ok(done.rows_affected == 1)
}

#[cfg(test)]
mod tests {
    use sea_orm::{Database, Schema};

    use super::*;

    async fn store() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&table)).await.unwrap();
        db
    }

    fn row(org: &str, identity: &str, score: f64, at: i64) -> Model {
        Model {
            org_id: org.to_string(),
            entity_kind: "host".to_string(),
            identity: identity.to_string(),
            score,
            score_at: at,
            tactics: "{}".to_string(),
            sources: "{}".to_string(),
            contributions: "[]".to_string(),
            last_contribution_at: at,
            last_notable_at: None,
            version: 0,
        }
    }

    fn new(row: Model) -> RiskWrite {
        RiskWrite {
            row,
            read_version: None,
        }
    }

    #[tokio::test]
    async fn a_write_from_a_stale_read_loses_and_a_fresh_one_wins() {
        let db = store().await;
        let lost = write_batch(&db, &[new(row("o1", "win-fin-07", 30.0, 10))]).await;
        assert!(lost.unwrap().is_empty());
        let again = write_batch(&db, &[new(row("o1", "win-fin-07", 50.0, 20))]).await;
        assert_eq!(
            again.unwrap(),
            vec![("host".to_string(), "win-fin-07".to_string())],
            "a second creator loses and rereads"
        );
        let read = get_many_with(&db, "o1", "host", &["win-fin-07".to_string()])
            .await
            .unwrap();
        assert_eq!((read.len(), read[0].score), (1, 30.0));
        let first = read[0].version;
        let update = |score: f64, version: i64| RiskWrite {
            row: row("o1", "win-fin-07", score, 30),
            read_version: Some(version),
        };
        assert!(
            write_batch(&db, &[update(80.0, first)])
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            write_batch(&db, &[update(99.0, first)])
                .await
                .unwrap()
                .len(),
            1
        );
        let read = get_many_with(&db, "o1", "host", &["win-fin-07".to_string()])
            .await
            .unwrap();
        assert_eq!((read[0].version, read[0].score), (first + 1, 80.0));
        assert!(
            get_many_with(&db, "o2", "host", &["win-fin-07".to_string()])
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn a_batch_of_fifty_entities_is_one_transaction_and_stays_cheap() {
        let db = store().await;
        let identities: Vec<String> = (0..50).map(|i| format!("host-{i}")).collect();
        let writes: Vec<RiskWrite> = identities
            .iter()
            .map(|id| new(row("o1", id, 30.0, 10)))
            .collect();
        let started = std::time::Instant::now();
        assert!(write_batch(&db, &writes).await.unwrap().is_empty());
        let read = get_many_with(&db, "o1", "host", &identities).await.unwrap();
        let first: std::collections::HashMap<String, i64> = read
            .iter()
            .map(|r| (r.identity.clone(), r.version))
            .collect();
        let updates: Vec<RiskWrite> = read
            .into_iter()
            .map(|mut stored| {
                let version = stored.version;
                stored.score += 30.0;
                RiskWrite {
                    row: stored,
                    read_version: Some(version),
                }
            })
            .collect();
        assert!(write_batch(&db, &updates).await.unwrap().is_empty());
        let spent = started.elapsed();
        log::info!("50 entity risk rows created and updated in {spent:?}");
        assert!(
            spent < std::time::Duration::from_secs(2),
            "a firing's risk writes took {spent:?}"
        );
        let listed = list_with(&db, "o1", "host", 10).await.unwrap();
        assert_eq!(listed.len(), 10);
        assert!(
            listed
                .iter()
                .all(|r| r.score == 60.0 && r.version == first[&r.identity] + 1)
        );
    }

    #[tokio::test]
    async fn a_given_back_notable_clears_only_its_own_mark() {
        let db = store().await;
        let mut marked = row("o1", "h", 120.0, 10);
        marked.last_notable_at = Some(10);
        write_batch(&db, &[new(marked)]).await.unwrap();
        let clear = |at: i64| clear_notable_with(&db, "o1", "host", "h", at);
        assert!(
            !clear(11).await.unwrap(),
            "a later notable is not the failed one"
        );
        let first = get_many_with(&db, "o1", "host", &["h".to_string()])
            .await
            .unwrap()[0]
            .version;
        assert!(clear(10).await.unwrap());
        let read = get_many_with(&db, "o1", "host", &["h".to_string()])
            .await
            .unwrap();
        assert_eq!(
            (read[0].last_notable_at, read[0].version),
            (None, first + 1)
        );
    }

    #[tokio::test]
    async fn a_stale_delete_or_update_never_touches_a_recreated_row() {
        let db = store().await;
        let ids = ["h".to_string()];
        write_batch(&db, &[new(row("o1", "h", 0.5, 10))])
            .await
            .unwrap();
        let stale = get_many_with(&db, "o1", "host", &ids).await.unwrap()[0].clone();
        assert_eq!(prune(&db, 100, |_| true).await.unwrap(), 1);
        write_batch(&db, &[new(row("o1", "h", 40.0, 500))])
            .await
            .unwrap();
        assert_eq!(delete_if_unchanged(&db, &stale).await.unwrap(), 0);
        let stale_update = RiskWrite {
            row: row("o1", "h", 0.0, 600),
            read_version: Some(stale.version),
        };
        assert_eq!(write_batch(&db, &[stale_update]).await.unwrap().len(), 1);
        let read = get_many_with(&db, "o1", "host", &ids).await.unwrap();
        assert_eq!((read.len(), read[0].score), (1, 40.0));
        assert!(read[0].version > stale.version);
    }

    #[tokio::test]
    async fn the_prune_deletes_cold_rows_and_keeps_warm_and_recent_ones() {
        let db = store().await;
        let writes = [
            new(row("o1", "cold", 0.5, 10)),
            new(row("o1", "warm", 1e12, 10)),
            new(row("o1", "recent", 0.5, 500)),
        ];
        write_batch(&db, &writes).await.unwrap();
        let removed = prune(&db, 100, |r| r.score < 1.0).await.unwrap();
        assert_eq!(removed, 1);
        let left: Vec<String> = list_with(&db, "o1", "host", 10)
            .await
            .unwrap()
            .into_iter()
            .map(|r| r.identity)
            .collect();
        assert_eq!(left, vec!["recent", "warm"]);
    }
}
