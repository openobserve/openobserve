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

//! Service layer for `ai_turn_marks`: cluster-visible facts about a running assistant turn.

use std::collections::HashMap;

use sea_orm::{ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, Set, SqlErr};

pub use super::entity::ai_turn_marks::Model;
use super::{entity::ai_turn_marks::*, fit};
use crate::{
    db::{get_orm_client_ro, get_orm_client_rw},
    errors,
};

/// A turn of `user_email` runs `session_id`.
pub const KIND_TURN: &str = "turn";
/// `user_email` asked the org's admins for assistant access on the UTC day in `value`.
pub const KIND_ACCESS_REQUEST: &str = "access_request";
/// A committed event at seq `value` asks `user_email` to confirm a delete.
pub const KIND_ASKED: &str = "asked";
/// The list reports a confirmation only while its turn is a day old or less.
pub const ASKED_TTL_MICROS: i64 = 24 * 3600 * 1_000_000;

const MICROS_PER_DAY: i64 = 24 * 3600 * 1_000_000;

/// One mark to store; the id and time are filled in.
#[derive(Debug, Clone, Copy)]
pub struct NewMark<'a> {
    pub org_id: &'a str,
    pub session_id: &'a str,
    pub user_email: &'a str,
    pub kind: &'static str,
    pub value: Option<&'a str>,
    pub expires_at: i64,
}

fn db_err(e: impl ToString) -> errors::Error {
    errors::DbError::SeaORMError(e.to_string()).into()
}

/// Stores `mark` and returns its id.
pub async fn insert(mark: &NewMark<'_>, now: i64) -> Result<String, errors::Error> {
    insert_with(get_orm_client_rw().await, mark, now).await
}

pub async fn insert_with<C: ConnectionTrait>(
    conn: &C,
    mark: &NewMark<'_>,
    now: i64,
) -> Result<String, errors::Error> {
    insert_record(conn, mark, now).await.map_err(db_err)
}

/// Whether an unexpired mark of this kind (and `value`, when given) exists.
pub async fn exists(
    org_id: &str,
    session_id: &str,
    user_email: &str,
    kind: &str,
    value: Option<&str>,
    now: i64,
) -> Result<bool, errors::Error> {
    exists_with(
        get_orm_client_ro().await,
        (org_id, session_id, user_email),
        kind,
        value,
        now,
    )
    .await
}

pub async fn exists_with<C: ConnectionTrait>(
    conn: &C,
    key: (&str, &str, &str),
    kind: &str,
    value: Option<&str>,
    now: i64,
) -> Result<bool, errors::Error> {
    let found = matching(key, kind, value, now)
        .one(conn)
        .await
        .map_err(db_err)?;
    Ok(found.is_some())
}

pub async fn delete(id: &str) -> Result<(), errors::Error> {
    delete_with(get_orm_client_rw().await, id).await
}

pub async fn delete_with<C: ConnectionTrait>(conn: &C, id: &str) -> Result<(), errors::Error> {
    Entity::delete_by_id(id).exec(conn).await.map_err(db_err)?;
    Ok(())
}

/// A request's UTC day, the unit of the once-a-day limit.
pub fn day_of(micros: i64) -> i64 {
    micros.div_euclid(MICROS_PER_DAY)
}

/// Stores the request unless the member already asked in this org today; `false` then.
pub async fn insert_access_request(
    org_id: &str,
    user_email: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    insert_access_request_with(get_orm_client_rw().await, org_id, user_email, now).await
}

/// The partial unique index on `(org_id, user_email, value)` holds the limit on every node.
pub async fn insert_access_request_with<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_email: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    let day = day_of(now);
    let value = day.to_string();
    let mark = NewMark {
        org_id,
        session_id: "",
        user_email,
        kind: KIND_ACCESS_REQUEST,
        value: Some(value.as_str()),
        // A day past its own, so the midnight reaper never frees a key an in-flight request holds.
        expires_at: (day + 2) * MICROS_PER_DAY,
    };
    match insert_record(conn, &mark, now).await {
        Ok(_) => Ok(true),
        Err(e) if matches!(e.sql_err(), Some(SqlErr::UniqueConstraintViolation(_))) => Ok(false),
        Err(e) => Err(db_err(e)),
    }
}

/// The `(created_at, seq)` of each unexpired [`KIND_ASKED`] mark per listed session.
pub async fn asked_per_session_with<C: ConnectionTrait>(
    conn: &C,
    (org_id, user_email): (&str, &str),
    session_ids: &[String],
    now: i64,
) -> Result<HashMap<String, Vec<(i64, i64)>>, errors::Error> {
    if session_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let rows = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::UserEmail.eq(user_email))
        .filter(Column::Kind.eq(KIND_ASKED))
        .filter(Column::SessionId.is_in(session_ids.iter().map(String::as_str)))
        .filter(Column::ExpiresAt.gt(now))
        .all(conn)
        .await
        .map_err(db_err)?;
    let mut asked: HashMap<String, Vec<(i64, i64)>> = HashMap::new();
    for row in rows {
        if let Some(seq) = row.value.and_then(|v| v.parse::<i64>().ok()) {
            asked
                .entry(row.session_id)
                .or_default()
                .push((row.created_at, seq));
        }
    }
    Ok(asked)
}

/// Removes every expired mark, e.g. of a node that died mid-turn.
pub async fn delete_expired(now: i64) -> Result<u64, errors::Error> {
    delete_expired_with(get_orm_client_rw().await, now).await
}

pub async fn delete_expired_with<C: ConnectionTrait>(
    conn: &C,
    now: i64,
) -> Result<u64, errors::Error> {
    let result = Entity::delete_many()
        .filter(Column::ExpiresAt.lte(now))
        .exec(conn)
        .await
        .map_err(db_err)?;
    Ok(result.rows_affected)
}

async fn insert_record<C: ConnectionTrait>(
    conn: &C,
    mark: &NewMark<'_>,
    now: i64,
) -> Result<String, sea_orm::DbErr> {
    let id = config::ider::ksuid();
    let record = ActiveModel {
        id: Set(id.clone()),
        org_id: Set(fit(mark.org_id, 256)),
        session_id: Set(fit(mark.session_id, 64)),
        user_email: Set(fit(mark.user_email, 256)),
        kind: Set(mark.kind.to_string()),
        value: Set(mark.value.map(|v| fit(v, 256))),
        expires_at: Set(mark.expires_at),
        created_at: Set(now),
    };
    Entity::insert(record).exec_without_returning(conn).await?;
    Ok(id)
}

fn matching(
    (org_id, session_id, user_email): (&str, &str, &str),
    kind: &str,
    value: Option<&str>,
    now: i64,
) -> sea_orm::Select<Entity> {
    let select = Entity::find()
        .filter(Column::OrgId.eq(org_id))
        .filter(Column::SessionId.eq(session_id))
        .filter(Column::UserEmail.eq(user_email))
        .filter(Column::Kind.eq(kind))
        .filter(Column::ExpiresAt.gt(now));
    match value {
        Some(value) => select.filter(Column::Value.eq(value)),
        None => select,
    }
}

/// Remove every row of `org_id`, for the org's deletion; returns how many.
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

#[cfg(test)]
mod tests {
    use sea_orm::{Database, DatabaseConnection, Schema};

    use super::*;

    async fn db() -> DatabaseConnection {
        let db = Database::connect("sqlite::memory:").await.unwrap();
        let backend = db.get_database_backend();
        let stmt = Schema::new(backend).create_table_from_entity(Entity);
        db.execute(backend.build(&stmt)).await.unwrap();
        db
    }

    fn mark(kind: &'static str, value: Option<&'static str>) -> NewMark<'static> {
        NewMark {
            org_id: "o",
            session_id: "s",
            user_email: "a@x",
            kind,
            value,
            expires_at: 100,
        }
    }

    #[tokio::test]
    async fn a_turn_mark_binds_only_its_member_until_it_expires_or_ends() {
        let db = db().await;
        let id = insert_with(&db, &mark(KIND_TURN, None), 1).await.unwrap();
        let bound = |user: &'static str, now| {
            let db = &db;
            async move {
                exists_with(db, ("o", "s", user), KIND_TURN, None, now)
                    .await
                    .unwrap()
            }
        };
        assert!(bound("a@x", 50).await);
        assert!(!bound("m@x", 50).await);
        assert!(!bound("a@x", 100).await);
        delete_with(&db, &id).await.unwrap();
        assert!(!bound("a@x", 50).await);
    }

    #[tokio::test]
    async fn one_access_request_per_member_and_org_per_utc_day() {
        let db = db().await;
        // The partial unique key migration m20261229_000001 creates.
        db.execute_unprepared(
            "CREATE UNIQUE INDEX uq ON ai_turn_marks (org_id, user_email, value) \
             WHERE kind = 'access_request'",
        )
        .await
        .unwrap();
        let day = MICROS_PER_DAY;
        let ask = |org: &'static str, user: &'static str, now: i64| {
            let db = &db;
            async move {
                insert_access_request_with(db, org, user, now)
                    .await
                    .unwrap()
            }
        };
        assert!(ask("o", "a@x", day + 5).await);
        assert!(!ask("o", "a@x", 2 * day - 1).await);
        assert!(ask("p", "a@x", day + 9).await);
        assert!(ask("o", "b@x", day + 9).await);
        assert!(ask("o", "a@x", 2 * day).await);
        // Turn marks are not limited: a member runs many turns a day.
        insert_with(&db, &mark(KIND_TURN, None), 1).await.unwrap();
        insert_with(&db, &mark(KIND_TURN, None), 1).await.unwrap();
        assert_eq!(delete_expired_with(&db, 2 * day).await.unwrap(), 2);
        assert!(!ask("o", "a@x", 2 * day + 1).await);
        assert_eq!(delete_expired_with(&db, 3 * day).await.unwrap(), 3);
        assert_eq!(Entity::find().all(&db).await.unwrap().len(), 1);
    }

    #[tokio::test]
    async fn a_request_stamped_before_midnight_still_meets_its_days_key_after_the_reaper() {
        let db = db().await;
        db.execute_unprepared(
            "CREATE UNIQUE INDEX uq ON ai_turn_marks (org_id, user_email, value) \
             WHERE kind = 'access_request'",
        )
        .await
        .unwrap();
        let day = MICROS_PER_DAY;
        assert!(
            insert_access_request_with(&db, "o", "a@x", day + 5)
                .await
                .unwrap()
        );
        // The reaper runs at midnight while a repeat stamped just before it waits for a connection.
        assert_eq!(delete_expired_with(&db, 2 * day).await.unwrap(), 0);
        assert!(
            !insert_access_request_with(&db, "o", "a@x", 2 * day - 1)
                .await
                .unwrap()
        );
        assert!(
            insert_access_request_with(&db, "o", "a@x", 2 * day)
                .await
                .unwrap()
        );
    }

    #[tokio::test]
    async fn no_mark_bumps_the_chat_owner() {
        for db in
            crate::table::ai_chat_user_versions::ai_chat_dbs_for_test("ai_turn_marks_bump").await
        {
            crate::table::ai_chat_sessions::get_or_create_with(
                &db, "o", "s", "u", "a@x", "o2-ai", 1,
            )
            .await
            .unwrap();
            let version = || crate::table::ai_chat_user_versions::get_with(&db, "o", "u");
            let start = version().await.unwrap();
            for kind in [KIND_TURN, KIND_ASKED] {
                insert_with(&db, &mark(kind, Some("1")), 2).await.unwrap();
                assert_eq!(version().await.unwrap(), start, "{kind}");
            }
            insert_access_request_with(&db, "o", "a@x", 2)
                .await
                .unwrap();
            assert_eq!(version().await.unwrap(), start, "access request");
        }
    }
}
