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

//! Mobile-app sessions, one per (person, install), found only by a token's hash; region-local.

use config::meta::oncall::pairing::{ENDED_SESSION_KEPT_MICROS, MobileSession, reminder_due};
use sea_orm::{
    ActiveModelTrait,
    ActiveValue::NotSet,
    ColumnTrait, Condition, ConnectionTrait, EntityTrait, Iterable, QueryFilter, QueryOrder,
    TransactionTrait,
    sea_query::{Expr, OnConflict},
};

use super::entity::{
    mobile_sessions::{self, Column, Entity},
    oncall_push_devices,
};
use crate::{db::get_orm_client_rw, errors};

/// The session whose access token hashes to `access_hash`, revoked or not.
pub async fn get_by_access_hash(access_hash: &str) -> Result<Option<MobileSession>, errors::Error> {
    get_by_access_hash_in(get_orm_client_rw().await, access_hash).await
}

/// The session with this id, revoked or not.
pub async fn get(id: &str) -> Result<Option<MobileSession>, errors::Error> {
    Ok(Entity::find_by_id(id.to_string())
        .one(get_orm_client_rw().await)
        .await?
        .map(to_session))
}

/// The session whose current or previous refresh token hashes to `refresh_hash`.
pub async fn get_by_refresh_hash(
    refresh_hash: &str,
) -> Result<Option<MobileSession>, errors::Error> {
    get_by_refresh_hash_in(get_orm_client_rw().await, refresh_hash).await
}

/// Writes `new` over `old` if `old`'s hashes still stand; `false` if a racer won. [strong]
pub async fn rotate(
    old: &MobileSession,
    new: &MobileSession,
    now: i64,
) -> Result<bool, errors::Error> {
    rotate_in(get_orm_client_rw().await, old, new, now).await
}

/// Ends the previous refresh token if `access_hash` is still current; `true` once. [strong]
pub async fn clear_prev(id: &str, access_hash: &str) -> Result<bool, errors::Error> {
    clear_prev_in(get_orm_client_rw().await, id, access_hash).await
}

/// Revokes every live session of `user_email`; returns how many. [strong]
pub async fn revoke_all_for_user(user_email: &str, now: i64) -> Result<u64, errors::Error> {
    revoke_all_for_user_in(get_orm_client_rw().await, user_email, now).await
}

/// Inserts the session or replaces the (person, install) one under its old id. [strong: one txn]
pub async fn issue_for_login(session: &MobileSession, now: i64) -> Result<String, errors::Error> {
    issue_for_login_in(get_orm_client_rw().await, session, now).await
}

/// Revokes one session, already revoked or not; `false` when it is gone or a newer sign-in owns it.
/// [strong]
pub async fn revoke(id: &str, device_public_key: &str, now: i64) -> Result<bool, errors::Error> {
    // A sign-in keeps the row's id and brings a new device key; a refresh keeps the key.
    let revoked = Entity::update_many()
        .col_expr(Column::RevokedAt, Expr::value(Some(now)))
        .filter(Column::Id.eq(id))
        .filter(Column::DevicePublicKey.eq(device_public_key))
        .exec(get_orm_client_rw().await)
        .await?
        .rows_affected;
    Ok(revoked > 0)
}

/// Revokes `user_email`'s session on `install_id`; `false` when none was live. [strong]
pub async fn revoke_install(
    user_email: &str,
    install_id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    revoke_install_in(get_orm_client_rw().await, user_email, install_id, now).await
}

/// Live sessions expiring in `(after, by]`, each with its expiry already reminded. [strong: reads]
pub async fn list_ending(
    after: i64,
    by: i64,
) -> Result<Vec<(MobileSession, Option<i64>)>, errors::Error> {
    list_ending_in(get_orm_client_rw().await, after, by).await
}

/// Claims a due reminder: the org of the install's oldest live registration, else `None`. [strong]
pub async fn claim_reminder(
    session: &MobileSession,
    reminded_for: Option<i64>,
    now: i64,
) -> Result<Option<String>, errors::Error> {
    claim_reminder_in(get_orm_client_rw().await, session, reminded_for, now).await
}

/// Re-issues `session` into the live row `id`; `false` if it is gone or revoked. Never unrevokes.
pub(crate) async fn reissue_live_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    session: &MobileSession,
) -> Result<bool, errors::Error> {
    let mut row = mobile_sessions::ActiveModel::from(to_model(session)).reset_all();
    row.id = NotSet;
    row.revoked_at = NotSet;
    // One conditional write, so a revoke that lands first is never overwritten.
    let reissued = Entity::update_many()
        .set(row)
        .filter(Column::Id.eq(id))
        .filter(Column::RevokedAt.is_null())
        .exec(conn)
        .await?
        .rows_affected;
    Ok(reissued == 1)
}

/// Inserts the session, or replaces the (person, install) one under its old id; returns the id.
pub(crate) async fn upsert_in<C: ConnectionTrait>(
    conn: &C,
    session: &MobileSession,
) -> Result<String, errors::Error> {
    let row = to_model(session);
    // One statement, so two pick-ups racing for a new install cannot both insert.
    Entity::insert(mobile_sessions::ActiveModel::from(row.clone()))
        .on_conflict(
            OnConflict::columns([Column::UserEmail, Column::InstallId])
                .update_columns(Column::iter().filter(|c| !matches!(c, Column::Id)))
                .to_owned(),
        )
        .exec_without_returning(conn)
        .await?;
    let stored = Entity::find()
        .filter(Column::UserEmail.eq(&row.user_email))
        .filter(Column::InstallId.eq(&row.install_id))
        .one(conn)
        .await?
        .ok_or_else(|| {
            errors::Error::Message("mobile_sessions row vanished after upsert".into())
        })?;
    Ok(stored.id)
}

/// Deletes `user_email`'s sessions that ended more than 30 days before `now` (A2b-R13).
pub(crate) async fn purge_ended_in<C: ConnectionTrait>(
    conn: &C,
    user_email: &str,
    now: i64,
) -> Result<u64, errors::Error> {
    let cutoff = now - ENDED_SESSION_KEPT_MICROS;
    let ended = Condition::any()
        .add(Column::RevokedAt.lt(cutoff))
        .add(Column::RefreshExpiresAt.lt(cutoff));
    Ok(Entity::delete_many()
        .filter(Column::UserEmail.eq(user_email.to_lowercase()))
        .filter(ended)
        .exec(conn)
        .await?
        .rows_affected)
}

pub(crate) async fn get_by_access_hash_in<C: ConnectionTrait>(
    conn: &C,
    access_hash: &str,
) -> Result<Option<MobileSession>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::AccessHash.eq(access_hash))
        .one(conn)
        .await?
        .map(to_session))
}

async fn get_by_refresh_hash_in<C: ConnectionTrait>(
    conn: &C,
    refresh_hash: &str,
) -> Result<Option<MobileSession>, errors::Error> {
    let either = Condition::any()
        .add(Column::RefreshHash.eq(refresh_hash))
        .add(Column::PrevRefreshHash.eq(refresh_hash));
    Ok(Entity::find()
        .filter(either)
        .one(conn)
        .await?
        .map(to_session))
}

async fn rotate_in<C: TransactionTrait>(
    db: &C,
    old: &MobileSession,
    new: &MobileSession,
    now: i64,
) -> Result<bool, errors::Error> {
    let txn = db.begin().await?;
    purge_ended_in(&txn, &old.user_email, now).await?;
    let prev_unchanged = match &old.prev_refresh_hash {
        Some(prev) => Column::PrevRefreshHash.eq(prev.as_str()),
        None => Column::PrevRefreshHash.is_null(),
    };
    let written = Entity::update_many()
        .col_expr(Column::AccessHash, Expr::value(new.access_hash.clone()))
        .col_expr(Column::AccessExpiresAt, Expr::value(new.access_expires_at))
        .col_expr(Column::RefreshHash, Expr::value(new.refresh_hash.clone()))
        .col_expr(
            Column::PrevRefreshHash,
            Expr::value(new.prev_refresh_hash.clone()),
        )
        .col_expr(
            Column::RefreshExpiresAt,
            Expr::value(new.refresh_expires_at),
        )
        .col_expr(Column::LastUsedAt, Expr::value(new.last_used_at))
        .filter(Column::Id.eq(&old.id))
        .filter(Column::RefreshHash.eq(&old.refresh_hash))
        .filter(prev_unchanged)
        .filter(Column::RevokedAt.is_null())
        .exec(&txn)
        .await?
        .rows_affected;
    txn.commit().await?;
    Ok(written == 1)
}

async fn clear_prev_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    access_hash: &str,
) -> Result<bool, errors::Error> {
    // A call validated before a rotation carries a replaced token; only the new pair's use counts.
    let cleared = Entity::update_many()
        .col_expr(Column::PrevRefreshHash, Expr::value(Option::<String>::None))
        .filter(Column::Id.eq(id))
        .filter(Column::AccessHash.eq(access_hash))
        .filter(Column::PrevRefreshHash.is_not_null())
        .exec(conn)
        .await?
        .rows_affected;
    Ok(cleared > 0)
}

async fn revoke_all_for_user_in<C: ConnectionTrait>(
    conn: &C,
    user_email: &str,
    now: i64,
) -> Result<u64, errors::Error> {
    Ok(Entity::update_many()
        .col_expr(Column::RevokedAt, Expr::value(Some(now)))
        .filter(Column::UserEmail.eq(user_email.to_lowercase()))
        .filter(Column::RevokedAt.is_null())
        .exec(conn)
        .await?
        .rows_affected)
}

async fn issue_for_login_in<C: TransactionTrait>(
    db: &C,
    session: &MobileSession,
    now: i64,
) -> Result<String, errors::Error> {
    let txn = db.begin().await?;
    purge_ended_in(&txn, &session.user_email, now).await?;
    let id = upsert_in(&txn, session).await?;
    txn.commit().await?;
    Ok(id)
}

pub(crate) async fn revoke_install_in<C: ConnectionTrait>(
    conn: &C,
    user_email: &str,
    install_id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    let cond = Column::UserEmail
        .eq(user_email.to_lowercase())
        .and(Column::InstallId.eq(install_id));
    revoke_in(conn, cond, now).await
}

async fn revoke_in<C: ConnectionTrait>(
    conn: &C,
    cond: sea_orm::sea_query::SimpleExpr,
    now: i64,
) -> Result<bool, errors::Error> {
    let revoked = Entity::update_many()
        .col_expr(Column::RevokedAt, Expr::value(Some(now)))
        .filter(cond)
        .filter(Column::RevokedAt.is_null())
        .exec(conn)
        .await?
        .rows_affected;
    Ok(revoked > 0)
}

async fn list_ending_in<C: ConnectionTrait>(
    conn: &C,
    after: i64,
    by: i64,
) -> Result<Vec<(MobileSession, Option<i64>)>, errors::Error> {
    Ok(Entity::find()
        .filter(Column::RevokedAt.is_null())
        .filter(Column::RefreshExpiresAt.gt(after))
        .filter(Column::RefreshExpiresAt.lte(by))
        .order_by_asc(Column::RefreshExpiresAt)
        .order_by_asc(Column::Id)
        .all(conn)
        .await?
        .into_iter()
        .map(|m| {
            let reminded_for = m.expiry_reminded_for;
            (to_session(m), reminded_for)
        })
        .collect())
}

async fn claim_reminder_in<C: ConnectionTrait>(
    conn: &C,
    session: &MobileSession,
    reminded_for: Option<i64>,
    now: i64,
) -> Result<Option<String>, errors::Error> {
    use oncall_push_devices::Column as Device;

    if !reminder_due(session, reminded_for, now) {
        return Ok(None);
    }
    // Enabled and not disabled, verified or not: such a phone still takes pages for its person.
    let Some(org_id) = oncall_push_devices::Entity::find()
        .filter(Device::UserEmail.eq(session.user_email.to_lowercase()))
        .filter(Device::InstallId.eq(&session.install_id))
        .filter(Device::Enabled.eq(true))
        .filter(Device::DisabledReason.is_null())
        .order_by_asc(Device::CreatedAt)
        .order_by_asc(Device::Id)
        .one(conn)
        .await?
        .map(|d| d.org_id)
    else {
        return Ok(None);
    };
    let claimed = mark_reminded_in(conn, &session.id, session.refresh_expires_at).await?;
    Ok(claimed.then_some(org_id))
}

/// Sets `expiry_reminded_for` while `expiry` is the live session's and not yet reminded.
async fn mark_reminded_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    expiry: i64,
) -> Result<bool, errors::Error> {
    // SQL `<>` is never true against NULL, so a never-reminded row needs its own case.
    let not_reminded = Condition::any()
        .add(Column::ExpiryRemindedFor.is_null())
        .add(Column::ExpiryRemindedFor.ne(expiry));
    let marked = Entity::update_many()
        .col_expr(Column::ExpiryRemindedFor, Expr::value(Some(expiry)))
        .filter(Column::Id.eq(id))
        .filter(Column::RefreshExpiresAt.eq(expiry))
        .filter(Column::RevokedAt.is_null())
        .filter(not_reminded)
        .exec(conn)
        .await?
        .rows_affected;
    Ok(marked == 1)
}

fn to_session(m: mobile_sessions::Model) -> MobileSession {
    MobileSession {
        id: m.id,
        user_email: m.user_email,
        install_id: m.install_id,
        device_name: m.device_name,
        platform: m.platform,
        device_public_key: m.device_public_key,
        access_hash: m.access_hash,
        access_expires_at: m.access_expires_at,
        refresh_hash: m.refresh_hash,
        prev_refresh_hash: m.prev_refresh_hash,
        refresh_expires_at: m.refresh_expires_at,
        created_at: m.created_at,
        last_used_at: m.last_used_at,
        revoked_at: m.revoked_at,
    }
}

/// The row as stored; the email is lower-cased so one person never splits across rows. [pure]
fn to_model(s: &MobileSession) -> mobile_sessions::Model {
    mobile_sessions::Model {
        id: s.id.clone(),
        user_email: s.user_email.to_lowercase(),
        install_id: s.install_id.clone(),
        device_name: s.device_name.clone(),
        platform: s.platform,
        device_public_key: s.device_public_key.clone(),
        access_hash: s.access_hash.clone(),
        access_expires_at: s.access_expires_at,
        refresh_hash: s.refresh_hash.clone(),
        prev_refresh_hash: s.prev_refresh_hash.clone(),
        refresh_expires_at: s.refresh_expires_at,
        created_at: s.created_at,
        last_used_at: s.last_used_at,
        revoked_at: s.revoked_at,
        // A new or re-paired session has a new expiry, so nothing is reminded yet.
        expiry_reminded_for: None,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use config::meta::oncall::{
        PushDevice,
        pairing::{
            Claim, ENDED_SESSION_KEPT_MICROS, REFRESH_TTL_MICROS, RefreshDecision, SessionDevice,
            hash_secret,
        },
    };
    use sea_orm::{ConnectOptions, Database, DatabaseConnection, Schema};

    use super::*;

    pub(crate) fn claim(install: &str, key: &str) -> Claim {
        Claim {
            install_id: install.into(),
            device_name: "Pixel 8".into(),
            os_version: "Android 15".into(),
            platform: 2,
            app_version: "1.0.0".into(),
            device_public_key: key.into(),
        }
    }

    /// One connection, not a pool: two connections to `sqlite::memory:` are two databases.
    pub(crate) async fn db() -> DatabaseConnection {
        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let schema = Schema::new(backend);
        db.execute(backend.build(&schema.create_table_from_entity(Entity)))
            .await
            .unwrap();
        // The entity cannot declare the composite unique index the migration creates.
        let user_install = sea_orm::sea_query::Index::create()
            .name("idx_mobile_sessions_user_install")
            .table(Entity)
            .col(Column::UserEmail)
            .col(Column::InstallId)
            .unique()
            .to_owned();
        db.execute(backend.build(&user_install)).await.unwrap();
        db.execute(backend.build(
            &schema.create_table_from_entity(super::super::entity::mobile_pairing_codes::Entity),
        ))
        .await
        .unwrap();
        db.execute(backend.build(
            &schema.create_table_from_entity(super::super::entity::oncall_push_devices::Entity),
        ))
        .await
        .unwrap();
        db
    }

    pub(crate) fn session(id: &str, install: &str, access: &str, refresh: &str) -> MobileSession {
        let device = SessionDevice::from(&claim(install, "k1"));
        MobileSession::issue(id, "Ana@o2.ai", &device, access, refresh, 10)
    }

    const DAY: i64 = 24 * 60 * 60 * 1_000_000;

    async fn ids(db: &DatabaseConnection) -> Vec<String> {
        let mut ids: Vec<String> = Entity::find()
            .all(db)
            .await
            .unwrap()
            .into_iter()
            .map(|m| m.id)
            .collect();
        ids.sort();
        ids
    }

    /// A2a-R13: a re-pair replaces the install's row under its old id; old hashes stop matching.
    #[tokio::test]
    async fn test_upsert_replaces_the_installs_session_and_its_hashes() {
        let db = db().await;
        let first = upsert_in(&db, &session("s_1", "i_1", "o2m.a1", "o2mr.r1"))
            .await
            .unwrap();
        let again = MobileSession {
            device_public_key: "k2".into(),
            ..session("s_2", "i_1", "o2m.a2", "o2mr.r2")
        };
        let second = upsert_in(&db, &again).await.unwrap();

        assert_eq!((first.as_str(), second.as_str()), ("s_1", "s_1"));
        assert!(
            get_by_access_hash_in(&db, &hash_secret("o2m.a1"))
                .await
                .unwrap()
                .is_none()
        );
        let now = get_by_access_hash_in(&db, &hash_secret("o2m.a2"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(now.device_public_key, "k2");
        assert_eq!(now.user_email, "ana@o2.ai");
    }

    /// A2a-R13: two pick-ups racing for one new install both succeed and leave one row.
    #[tokio::test]
    async fn test_racing_upserts_for_a_new_install_share_one_row() {
        let db = db().await;
        let (one, two) = (
            session("s_1", "i_1", "o2m.a1", "o2mr.r1"),
            session("s_2", "i_1", "o2m.a2", "o2mr.r2"),
        );
        let (a, b) = tokio::join!(upsert_in(&db, &one), upsert_in(&db, &two));
        let (a, b) = (a.unwrap(), b.unwrap());
        assert_eq!(a, b);
        let rows = Entity::find().all(&db).await.unwrap();
        assert_eq!(rows.len(), 1);
    }

    /// A2a-R8: a refresh token's hash never finds a session through the access column.
    #[tokio::test]
    async fn test_a_refresh_token_misses_the_access_column() {
        let db = db().await;
        upsert_in(&db, &session("s_1", "i_1", "o2m.a1", "o2mr.r1"))
            .await
            .unwrap();
        for wrong in ["o2mr.r1", "o2m.r1", "o2m.unknown"] {
            assert!(
                get_by_access_hash_in(&db, &hash_secret(wrong))
                    .await
                    .unwrap()
                    .is_none(),
                "{wrong}"
            );
        }
    }

    /// A2b-R3: a session is found by its current or its previous refresh token, never by another.
    #[tokio::test]
    async fn test_a_session_is_found_by_its_current_or_previous_refresh_token() {
        let db = db().await;
        let s = MobileSession {
            prev_refresh_hash: Some(hash_secret("o2mr.r0")),
            ..session("s_1", "i_1", "o2m.a1", "o2mr.r1")
        };
        upsert_in(&db, &s).await.unwrap();
        for (token, found) in [
            ("o2mr.r1", true),
            ("o2mr.r0", true),
            ("o2m.a1", false),
            ("o2mr.unknown", false),
        ] {
            let got = get_by_refresh_hash_in(&db, &hash_secret(token))
                .await
                .unwrap();
            assert_eq!(got.is_some(), found, "{token}");
        }
    }

    /// A2b-R3: the update applies only on the hashes it read, so of two racers one writes.
    #[tokio::test]
    async fn test_rotate_applies_once_on_the_hashes_it_read() {
        let db = db().await;
        let s = session("s_1", "i_1", "o2m.a1", "o2mr.r1");
        upsert_in(&db, &s).await.unwrap();
        let one = s
            .rotated(RefreshDecision::Rotate, "o2m.a2", "o2mr.r2", 20)
            .unwrap();
        let two = s
            .rotated(RefreshDecision::Rotate, "o2m.a3", "o2mr.r3", 20)
            .unwrap();

        assert!(rotate_in(&db, &s, &one, 20).await.unwrap());
        assert!(!rotate_in(&db, &s, &two, 20).await.unwrap(), "lost race");

        let stored = get_by_refresh_hash_in(&db, &hash_secret("o2mr.r2"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored, one);
        let revoked = MobileSession {
            revoked_at: Some(30),
            ..stored.clone()
        };
        revoke_in(&db, Column::Id.eq("s_1"), 30).await.unwrap();
        let three = stored
            .rotated(RefreshDecision::Rotate, "o2m.a4", "o2mr.r4", 40)
            .unwrap();
        assert!(
            !rotate_in(&db, &revoked, &three, 40).await.unwrap(),
            "a revoked session never rotates"
        );
    }

    /// A2b-R4: only the first call clears the previous token.
    #[tokio::test]
    async fn test_clear_prev_needs_the_current_access_token_and_writes_once() {
        let db = db().await;
        let s = MobileSession {
            prev_refresh_hash: Some(hash_secret("o2mr.r0")),
            ..session("s_1", "i_1", "o2m.a1", "o2mr.r1")
        };
        upsert_in(&db, &s).await.unwrap();
        let superseded = clear_prev_in(&db, "s_1", &hash_secret("o2m.a0")).await;
        assert!(
            !superseded.unwrap(),
            "a call validated on a replaced access token"
        );
        assert!(
            get_by_refresh_hash_in(&db, &hash_secret("o2mr.r0"))
                .await
                .unwrap()
                .is_some()
        );
        assert!(
            clear_prev_in(&db, "s_1", &hash_secret("o2m.a1"))
                .await
                .unwrap()
        );
        assert!(
            !clear_prev_in(&db, "s_1", &hash_secret("o2m.a1"))
                .await
                .unwrap()
        );
        assert!(
            get_by_refresh_hash_in(&db, &hash_secret("o2mr.r0"))
                .await
                .unwrap()
                .is_none()
        );
    }

    /// Fails every write to `mobile_sessions` of `kind` (INSERT or UPDATE).
    async fn fail_writes(db: &DatabaseConnection, kind: &str) {
        db.execute(sea_orm::Statement::from_string(
            db.get_database_backend(),
            format!(
                "CREATE TRIGGER fail_{kind} BEFORE {kind} ON mobile_sessions \
                 BEGIN SELECT RAISE(ABORT, 'forced'); END"
            ),
        ))
        .await
        .unwrap();
    }

    /// A long-ended session of Ana's, which a successful issue or rotate would purge.
    fn ended(now: i64) -> MobileSession {
        MobileSession {
            revoked_at: Some(now - ENDED_SESSION_KEPT_MICROS - DAY),
            ..session("s_old", "i_9", "o2m.old", "o2mr.old")
        }
    }

    /// [strong] tags: a failed upsert or update rolls the purge back and changes no session.
    #[tokio::test]
    async fn test_a_failed_session_write_changes_nothing() {
        let now = 100 * DAY;
        let live = MobileSession {
            prev_refresh_hash: Some(hash_secret("o2mr.r0")),
            ..session("s_1", "i_1", "o2m.a1", "o2mr.r1")
        };
        let issuing = db().await;
        upsert_in(&issuing, &ended(now)).await.unwrap();
        fail_writes(&issuing, "INSERT").await;
        let next = session("s_2", "i_2", "o2m.a2", "o2mr.r2");
        assert!(issue_for_login_in(&issuing, &next, now).await.is_err());
        assert_eq!(ids(&issuing).await, vec!["s_old"], "issue");

        let db = db().await;
        for s in [ended(now), live.clone()] {
            upsert_in(&db, &s).await.unwrap();
        }
        fail_writes(&db, "UPDATE").await;
        let rotated = live
            .rotated(RefreshDecision::Rotate, "o2m.a2", "o2mr.r2", now)
            .unwrap();
        assert!(rotate_in(&db, &live, &rotated, now).await.is_err());
        assert!(
            clear_prev_in(&db, "s_1", &hash_secret("o2m.a1"))
                .await
                .is_err()
        );
        assert!(revoke_all_for_user_in(&db, "ana@o2.ai", now).await.is_err());
        assert_eq!(ids(&db).await, vec!["s_1", "s_old"], "rotate");
        let stored = get_by_access_hash_in(&db, &hash_secret("o2m.a1"))
            .await
            .unwrap()
            .expect("the session keeps its access token");
        assert_eq!(
            (
                stored.refresh_hash,
                stored.prev_refresh_hash,
                stored.revoked_at
            ),
            (live.refresh_hash, live.prev_refresh_hash, None)
        );
    }

    /// A2b-R12: deleting a user ends every session of theirs and no one else's.
    #[tokio::test]
    async fn test_revoke_all_for_user_ends_every_session_of_that_user() {
        let db = db().await;
        upsert_in(&db, &session("s_1", "i_1", "o2m.a1", "o2mr.r1"))
            .await
            .unwrap();
        upsert_in(&db, &session("s_2", "i_2", "o2m.a2", "o2mr.r2"))
            .await
            .unwrap();
        let other = MobileSession {
            user_email: "bo@o2.ai".into(),
            ..session("s_3", "i_1", "o2m.a3", "o2mr.r3")
        };
        upsert_in(&db, &other).await.unwrap();

        assert_eq!(
            revoke_all_for_user_in(&db, "ANA@o2.ai", 20).await.unwrap(),
            2
        );
        assert_eq!(
            revoke_all_for_user_in(&db, "ana@o2.ai", 21).await.unwrap(),
            0
        );
        for (access, revoked) in [("o2m.a1", true), ("o2m.a2", true), ("o2m.a3", false)] {
            let s = get_by_access_hash_in(&db, &hash_secret(access))
                .await
                .unwrap()
                .unwrap();
            assert_eq!(s.revoked_at.is_some(), revoked, "{access}");
        }
    }

    /// A2b-R13: an issue and a refresh purge the caller's sessions ended more than 30 days ago.
    #[tokio::test]
    async fn test_issue_and_rotate_purge_the_callers_long_ended_sessions() {
        let now = 100 * DAY;
        let kept = ENDED_SESSION_KEPT_MICROS;
        let seed = |id: &str, install: &str, user: &str, revoked: Option<i64>, refresh_end: i64| {
            MobileSession {
                user_email: user.into(),
                revoked_at: revoked,
                refresh_expires_at: refresh_end,
                ..session(id, install, &format!("o2m.{id}"), &format!("o2mr.{id}"))
            }
        };
        for purge_by in ["issue", "rotate"] {
            let db = db().await;
            let live = seed("s_live", "i_0", "ana@o2.ai", None, now + DAY);
            for s in [
                live.clone(),
                seed(
                    "s_rev31",
                    "i_1",
                    "ana@o2.ai",
                    Some(now - kept - DAY),
                    now + DAY,
                ),
                seed(
                    "s_rev29",
                    "i_2",
                    "ana@o2.ai",
                    Some(now - kept + DAY),
                    now + DAY,
                ),
                seed("s_exp31", "i_3", "ana@o2.ai", None, now - kept - DAY),
                seed("s_exp29", "i_4", "ana@o2.ai", None, now - kept + DAY),
                seed(
                    "s_bo31",
                    "i_1",
                    "bo@o2.ai",
                    Some(now - kept - DAY),
                    now + DAY,
                ),
            ] {
                upsert_in(&db, &s).await.unwrap();
            }
            match purge_by {
                "issue" => {
                    let next = MobileSession {
                        created_at: now,
                        ..session("s_new", "i_9", "o2m.new", "o2mr.new")
                    };
                    issue_for_login_in(&db, &next, now).await.unwrap();
                }
                _ => {
                    let next = live
                        .rotated(RefreshDecision::Rotate, "o2m.next", "o2mr.next", now)
                        .unwrap();
                    assert!(rotate_in(&db, &live, &next, now).await.unwrap());
                }
            }
            let mut want = vec!["s_bo31", "s_exp29", "s_live", "s_rev29"];
            if purge_by == "issue" {
                want.push("s_new");
            }
            want.sort();
            assert_eq!(ids(&db).await, want, "{purge_by}");
        }
    }

    /// A2b-R6: a login on an install replaces its session under the old id, like a re-pair.
    #[tokio::test]
    async fn test_issue_for_login_replaces_the_installs_session() {
        let db = db().await;
        upsert_in(&db, &session("s_1", "i_1", "o2m.a1", "o2mr.r1"))
            .await
            .unwrap();
        let login = MobileSession {
            device_public_key: "k2".into(),
            ..session("s_2", "i_1", "o2m.a2", "o2mr.r2")
        };
        assert_eq!(issue_for_login_in(&db, &login, 10).await.unwrap(), "s_1");
        assert!(
            get_by_access_hash_in(&db, &hash_secret("o2m.a1"))
                .await
                .unwrap()
                .is_none()
        );
        let now = get_by_access_hash_in(&db, &hash_secret("o2m.a2"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            (now.id.as_str(), now.device_public_key.as_str()),
            ("s_1", "k2")
        );
    }

    /// A2a-R11: revoking an install ends only that install's session, once.
    #[tokio::test]
    async fn test_revoke_install_ends_only_that_installs_session() {
        let db = db().await;
        upsert_in(&db, &session("s_1", "i_1", "o2m.a1", "o2mr.r1"))
            .await
            .unwrap();
        upsert_in(&db, &session("s_2", "i_2", "o2m.a2", "o2mr.r2"))
            .await
            .unwrap();

        assert!(
            revoke_install_in(&db, "ANA@o2.ai", "i_1", 20)
                .await
                .unwrap()
        );
        assert!(
            !revoke_install_in(&db, "ana@o2.ai", "i_1", 20)
                .await
                .unwrap()
        );

        let one = get_by_access_hash_in(&db, &hash_secret("o2m.a1"))
            .await
            .unwrap()
            .unwrap();
        let two = get_by_access_hash_in(&db, &hash_secret("o2m.a2"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(one.revoked_at, Some(20));
        assert_eq!(two.revoked_at, None);
    }

    async fn reminded_for(db: &DatabaseConnection, id: &str) -> Option<i64> {
        Entity::find_by_id(id.to_string())
            .one(db)
            .await
            .unwrap()
            .unwrap()
            .expiry_reminded_for
    }

    /// A8-R5: one expiry's reminder is claimed once, only while it is the live session's expiry.
    #[tokio::test]
    async fn test_mark_reminded_claims_one_expiry_once() {
        let db = db().await;
        let s = session("s_1", "i_1", "o2m.a1", "o2mr.r1");
        upsert_in(&db, &s).await.unwrap();
        let expiry = s.refresh_expires_at;

        assert!(
            !mark_reminded_in(&db, "s_1", expiry + 1).await.unwrap(),
            "another expiry"
        );
        assert!(mark_reminded_in(&db, "s_1", expiry).await.unwrap());
        assert!(
            !mark_reminded_in(&db, "s_1", expiry).await.unwrap(),
            "claimed"
        );
        assert_eq!(reminded_for(&db, "s_1").await, Some(expiry));
        let listed = list_ending_in(&db, 0, expiry).await.unwrap();
        assert_eq!(listed, vec![(s.clone(), Some(expiry))]);
        assert!(list_ending_in(&db, 0, expiry - 1).await.unwrap().is_empty());

        upsert_in(&db, &session("s_2", "i_2", "o2m.a2", "o2mr.r2"))
            .await
            .unwrap();
        revoke_in(&db, Column::Id.eq("s_2"), 20).await.unwrap();
        assert!(
            !mark_reminded_in(&db, "s_2", expiry).await.unwrap(),
            "revoked"
        );
        assert_eq!(list_ending_in(&db, 0, expiry).await.unwrap().len(), 1);
    }

    /// [strong] tag of `mark_reminded`: a failed mark leaves the expiry unclaimed.
    #[tokio::test]
    async fn test_a_failed_mark_changes_nothing() {
        let db = db().await;
        let s = session("s_1", "i_1", "o2m.a1", "o2mr.r1");
        upsert_in(&db, &s).await.unwrap();
        fail_writes(&db, "UPDATE").await;
        assert!(
            mark_reminded_in(&db, "s_1", s.refresh_expires_at)
                .await
                .is_err()
        );
        assert_eq!(reminded_for(&db, "s_1").await, None);
    }

    /// [strong] tag of `claim_reminder`: a failed registration read claims nothing.
    #[tokio::test]
    async fn test_a_failed_claim_changes_nothing() {
        let db = db().await;
        let s = session("s_1", "i_1", "o2m.a1", "o2mr.r1");
        upsert_in(&db, &s).await.unwrap();
        db.execute(sea_orm::Statement::from_string(
            db.get_database_backend(),
            "DROP TABLE oncall_push_devices".to_string(),
        ))
        .await
        .unwrap();
        let now = s.refresh_expires_at - 3 * DAY;
        assert!(claim_reminder_in(&db, &s, None, now).await.is_err());
        assert_eq!(reminded_for(&db, "s_1").await, None);
    }

    /// A8-R6, Q2, Q3: only a due session with a live registration is claimed, for its oldest org.
    #[tokio::test]
    async fn test_claim_reminder_needs_a_live_registration() {
        use super::super::oncall_push_devices::put_replica_in;

        let db = db().await;
        let row = |id: &str, org: &str, email: &str, install: &str, at: i64| PushDevice {
            id: id.into(),
            org_id: org.into(),
            user_email: email.into(),
            install_id: install.into(),
            session_id: None,
            platform: 2,
            device_type: "phone".into(),
            push_token: format!("tok_{id}"),
            payload_key: "plain:k".into(),
            device_public_key: "pk".into(),
            device_name: "Pixel 8".into(),
            os_version: None,
            app_version: None,
            sound: "default".into(),
            ring_through: 1,
            critical_alerts: true,
            health: None,
            enabled: true,
            verified_at: None,
            disabled_reason: None,
            last_seen_at: None,
            created_at: at,
            updated_at: at,
        };
        for d in [
            PushDevice {
                disabled_reason: Some("replaced".into()),
                ..row("d_1", "acme", "ana@o2.ai", "i_1", 1)
            },
            row("d_2", "beta", "ana@o2.ai", "i_1", 2),
            row("d_3", "gamma", "ana@o2.ai", "i_1", 3),
            PushDevice {
                enabled: false,
                ..row("d_4", "acme", "ana@o2.ai", "i_2", 1)
            },
            row("d_5", "acme", "bo@o2.ai", "i_3", 1),
        ] {
            put_replica_in(&db, &d).await.unwrap();
        }
        let live = session("s_1", "i_1", "o2m.a1", "o2mr.r1");
        let disabled_only = session("s_2", "i_2", "o2m.a2", "o2mr.r2");
        let other_persons = session("s_3", "i_3", "o2m.a3", "o2mr.r3");
        for s in [&live, &disabled_only, &other_persons] {
            upsert_in(&db, s).await.unwrap();
        }
        let now = 10 + REFRESH_TTL_MICROS - 3 * DAY;

        let early = now - 30 * DAY;
        assert_eq!(
            claim_reminder_in(&db, &live, None, early).await.unwrap(),
            None
        );
        assert_eq!(reminded_for(&db, "s_1").await, None, "not due");
        assert_eq!(
            claim_reminder_in(&db, &live, None, now)
                .await
                .unwrap()
                .as_deref(),
            Some("beta")
        );
        let expiry = Some(live.refresh_expires_at);
        assert_eq!(
            claim_reminder_in(&db, &live, None, now).await.unwrap(),
            None,
            "once"
        );
        assert_eq!(
            claim_reminder_in(&db, &live, expiry, now).await.unwrap(),
            None
        );
        for s in [&disabled_only, &other_persons] {
            assert_eq!(
                claim_reminder_in(&db, s, None, now).await.unwrap(),
                None,
                "{}",
                s.id
            );
            assert_eq!(reminded_for(&db, &s.id).await, None, "{}", s.id);
        }
    }
}
