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

//! `ai_chat_user_versions`: one counter per user and org, bumped by every write that changes the
//! user's active chat list. A list read that sees version N sees every change bumped up to N.

use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QuerySelect, QueryTrait, Set,
    sea_query::{Expr, OnConflict},
};

use super::entity::{ai_chat_sessions, ai_chat_user_versions::*};
use crate::{db::get_orm_client_rw, errors};

/// Live sync's sink for committed bumps; unset where nothing serves live streams.
static ANNOUNCER: std::sync::OnceLock<fn(Bumped)> = std::sync::OnceLock::new();

/// What a bump changed, named so live sync can send the matching hint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Change {
    TurnStarted {
        session_id: String,
        turn_id: String,
    },
    TurnEnded {
        session_id: String,
        turn_id: String,
        status: String,
    },
    ApprovalPending {
        session_id: String,
        card_id: String,
    },
    ApprovalResolved {
        session_id: String,
        card_id: String,
        approved: bool,
    },
    /// `op`: `create`, `rename`, `pin`, `delete` or `clear`.
    History {
        session_id: String,
        op: &'static str,
    },
    /// `reason`: `seen`, `answered`, `agent` or `confirmation`.
    List {
        session_id: String,
        reason: &'static str,
    },
    /// Only the version moved; no hint names the change.
    Quiet,
}

impl Change {
    pub fn history(session_id: &str, op: &'static str) -> Self {
        Self::History {
            session_id: session_id.to_string(),
            op,
        }
    }

    pub fn list(session_id: &str, reason: &'static str) -> Self {
        Self::List {
            session_id: session_id.to_string(),
            reason,
        }
    }
}

/// One committed bump of `(org_id, user_id)` to `version`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Bumped {
    pub org_id: String,
    pub user_id: String,
    pub version: i64,
    pub change: Change,
}

fn db_err(e: impl ToString) -> errors::Error {
    errors::DbError::SeaORMError(e.to_string()).into()
}

/// Routes committed bumps to live sync; the first registration wins.
pub fn set_announcer(announcer: fn(Bumped)) {
    let _ = ANNOUNCER.set(announcer);
}

/// Tells live sync about a bump; call it only after the bump's transaction committed.
pub fn announce(org_id: &str, user_id: &str, version: i64, change: Change) {
    if let Some(announcer) = ANNOUNCER.get() {
        announcer(Bumped {
            org_id: org_id.to_string(),
            user_id: user_id.to_string(),
            version,
            change,
        });
    }
}

/// Bumps the user's version and returns it. Call it as the write transaction's last statement:
/// every writer then locks its data rows before the counter row, so two writers never deadlock.
pub async fn bump_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_id: &str,
    now: i64,
) -> Result<i64, errors::Error> {
    let row = ActiveModel {
        org_id: Set(org_id.to_string()),
        user_id: Set(user_id.to_string()),
        version: Set(1),
        updated_at: Set(now),
    };
    let stmt = Entity::insert(row)
        .on_conflict(
            OnConflict::columns([Column::OrgId, Column::UserId])
                .value(Column::Version, Expr::col((Entity, Column::Version)).add(1))
                .update_column(Column::UpdatedAt)
                .to_owned(),
        )
        .build(conn.get_database_backend());
    conn.execute(stmt).await.map_err(db_err)?;
    get_with(conn, org_id, user_id).await
}

/// Bumps the version of the session's owner; `None` when the session row is gone.
pub async fn bump_for_session_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    session_id: &str,
    now: i64,
) -> Result<Option<(String, i64)>, errors::Error> {
    let owner: Option<String> = ai_chat_sessions::Entity::find()
        .select_only()
        .column(ai_chat_sessions::Column::UserId)
        .filter(ai_chat_sessions::Column::OrgId.eq(org_id))
        .filter(ai_chat_sessions::Column::SessionId.eq(session_id))
        .into_tuple()
        .one(conn)
        .await
        .map_err(db_err)?;
    let Some(user_id) = owner else {
        return Ok(None);
    };
    let version = bump_with(conn, org_id, &user_id, now).await?;
    Ok(Some((user_id, version)))
}

/// The user's current version; 0 before the first bump.
pub async fn get_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_id: &str,
) -> Result<i64, errors::Error> {
    let version: Option<i64> = Entity::find()
        .select_only()
        .column(Column::Version)
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::UserId.eq(user_id))
        .into_tuple()
        .one(conn)
        .await
        .map_err(db_err)?;
    Ok(version.unwrap_or(0))
}

/// Removes every counter of the org, for the org's deletion.
pub async fn delete_by_org(org_id: &str) -> Result<u64, errors::Error> {
    delete_by_org_with(get_orm_client_rw().await, org_id).await
}

pub async fn delete_by_org_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
) -> Result<u64, errors::Error> {
    let result = Entity::delete_many()
        .filter(Column::OrgId.eq(org_id))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected)
}

/// Fresh SQLite and (with `ZO_META_POSTGRES_DSN`) PostgreSQL databases with every AI chat table.
#[cfg(test)]
pub(crate) async fn ai_chat_dbs_for_test(label: &str) -> Vec<sea_orm::DatabaseConnection> {
    use sea_orm::Schema;

    use super::entity::{ai_approvals, ai_chat_imports, ai_chat_turns, ai_turn_marks};
    let dbs = super::migration::sqlite_and_postgres_for_test(label).await;
    for db in &dbs {
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        for stmt in [
            schema.create_table_from_entity(Entity),
            schema.create_table_from_entity(ai_chat_sessions::Entity),
            schema.create_table_from_entity(ai_chat_turns::Entity),
            schema.create_table_from_entity(ai_chat_imports::Entity),
            schema.create_table_from_entity(ai_approvals::Entity),
            schema.create_table_from_entity(ai_turn_marks::Entity),
        ] {
            db.execute(backend.build(&stmt)).await.unwrap();
        }
    }
    dbs
}

#[cfg(test)]
mod tests {
    use sea_orm::TransactionTrait;

    use super::*;

    async fn dbs() -> Vec<sea_orm::DatabaseConnection> {
        ai_chat_dbs_for_test("ai_chat_user_versions").await
    }

    #[tokio::test]
    async fn the_first_bump_creates_one_and_each_later_bump_adds_one() {
        for db in dbs().await {
            assert_eq!(get_with(&db, "o", "u").await.unwrap(), 0);
            assert_eq!(bump_with(&db, "o", "u", 10).await.unwrap(), 1);
            assert_eq!(bump_with(&db, "o", "u", 11).await.unwrap(), 2);
            assert_eq!(get_with(&db, "o", "u").await.unwrap(), 2);
            assert_eq!(get_with(&db, "o", "other").await.unwrap(), 0);
            assert_eq!(get_with(&db, "o2", "u").await.unwrap(), 0);
        }
    }

    #[tokio::test]
    async fn deleting_an_org_removes_only_its_counters() {
        for db in dbs().await {
            bump_with(&db, "gone", "u", 1).await.unwrap();
            bump_with(&db, "kept", "u", 1).await.unwrap();
            assert_eq!(delete_by_org_with(&db, "gone").await.unwrap(), 1);
            assert_eq!(get_with(&db, "gone", "u").await.unwrap(), 0);
            assert_eq!(get_with(&db, "kept", "u").await.unwrap(), 1);
        }
    }

    #[tokio::test]
    async fn a_rolled_back_bump_leaves_no_trace() {
        for db in dbs().await {
            bump_with(&db, "o", "u", 1).await.unwrap();
            let txn = db.begin().await.unwrap();
            assert_eq!(bump_with(&txn, "o", "u", 2).await.unwrap(), 2);
            txn.rollback().await.unwrap();
            assert_eq!(get_with(&db, "o", "u").await.unwrap(), 1);
        }
    }

    #[tokio::test]
    async fn a_session_bump_lands_on_its_owner_and_skips_a_missing_session() {
        for db in dbs().await {
            crate::table::ai_chat_sessions::get_or_create_with(
                &db, "o", "s1", "alice", "a@x", "a", 1,
            )
            .await
            .unwrap();
            let before = get_with(&db, "o", "alice").await.unwrap();
            let bumped = bump_for_session_with(&db, "o", "s1", 2).await.unwrap();
            assert_eq!(bumped, Some(("alice".to_string(), before + 1)));
            assert_eq!(
                bump_for_session_with(&db, "o", "gone", 3).await.unwrap(),
                None
            );
        }
    }
}
