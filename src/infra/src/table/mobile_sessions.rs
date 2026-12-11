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

use config::meta::oncall::pairing::MobileSession;
use sea_orm::{
    ColumnTrait, ConnectionTrait, EntityTrait, Iterable, QueryFilter,
    sea_query::{Expr, OnConflict},
};

use super::entity::mobile_sessions::{self, Column, Entity};
use crate::{db::get_orm_client_rw, errors};

/// The session whose access token hashes to `access_hash`, revoked or not.
pub async fn get_by_access_hash(access_hash: &str) -> Result<Option<MobileSession>, errors::Error> {
    get_by_access_hash_in(get_orm_client_rw().await, access_hash).await
}

/// Revokes one session; `false` when it was already revoked or is gone. [strong]
pub async fn revoke(id: &str, now: i64) -> Result<bool, errors::Error> {
    revoke_in(get_orm_client_rw().await, Column::Id.eq(id), now).await
}

/// Revokes `user_email`'s session on `install_id`; `false` when none was live. [strong]
pub async fn revoke_install(
    user_email: &str,
    install_id: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    revoke_install_in(get_orm_client_rw().await, user_email, install_id, now).await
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
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use config::meta::oncall::pairing::{Claim, hash_secret};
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
        db
    }

    fn session(id: &str, install: &str, access: &str, refresh: &str) -> MobileSession {
        MobileSession::issue(id, "Ana@o2.ai", &claim(install, "k1"), access, refresh, 10)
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
}
