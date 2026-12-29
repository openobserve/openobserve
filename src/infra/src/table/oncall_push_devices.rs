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

//! Mobile-app installs registered for on-call pages, one row per (org, person, install).

use config::meta::oncall::{
    PushDevice, REPLACED, device_reachable, replacement_targets, settle_registration,
};
use sea_orm::{
    ActiveModelTrait, ColumnTrait, ConnectionTrait, EntityTrait, QueryFilter, QueryOrder,
    QuerySelect, Select, TransactionTrait, sea_query::Expr,
};

use super::entity::{mobile_sessions, oncall_push_devices};
use crate::{db::get_orm_client_rw, errors};

/// A registration "It rang" just verified, and the rows it replaced, as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Verified {
    pub device: PushDevice,
    pub replaced: Vec<PushDevice>,
}

/// One person's devices in one org, oldest first.
pub async fn list_for(org_id: &str, user_email: &str) -> Result<Vec<PushDevice>, errors::Error> {
    list_for_in(get_orm_client_rw().await, org_id, user_email).await
}

/// Deletes one person's registration of one install; `false` when there was none. [strong]
pub async fn delete(
    org_id: &str,
    user_email: &str,
    install_id: &str,
) -> Result<bool, errors::Error> {
    delete_in(get_orm_client_rw().await, org_id, user_email, install_id).await
}

/// Upserts a replicated row by id, replacing its install's row under another id. [strong]
pub async fn put_replica(device: &PushDevice) -> Result<(), errors::Error> {
    put_replica_in(get_orm_client_rw().await, device).await
}

/// Deletes one person's install in every org; returns the deleted rows, oldest first. [strong]
pub async fn delete_install(
    user_email: &str,
    install_id: &str,
) -> Result<Vec<PushDevice>, errors::Error> {
    delete_install_in(get_orm_client_rw().await, user_email, install_id).await
}

/// Writes the caller's own registration, replacing its install's row under another id. [strong]
pub async fn upsert_own(device: &PushDevice) -> Result<(), errors::Error> {
    put_replica_in(get_orm_client_rw().await, device).await
}

/// Writes a registration under its live session and returns the row; `None` if it ended. [strong]
pub async fn upsert_in_session(device: &PushDevice) -> Result<Option<PushDevice>, errors::Error> {
    upsert_in_session_in(get_orm_client_rw().await, device).await
}

/// Disables the install row still holding `push_token`; `false` when there is none. [strong]
pub async fn disable(
    org_id: &str,
    user_email: &str,
    install_id: &str,
    push_token: &str,
    reason: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    disable_in(
        get_orm_client_rw().await,
        org_id,
        user_email,
        install_id,
        push_token,
        reason,
        now,
    )
    .await
}

/// The registration with this id, in any org. [strong: reads]
pub async fn get_by_id(id: &str) -> Result<Option<PushDevice>, errors::Error> {
    get_by_id_in(get_orm_client_rw().await, id).await
}

/// Verifies a live unverified row and replaces its live rivals (MD-10); `None` if not. [strong]
pub async fn verify_and_replace(id: &str, at: i64) -> Result<Option<Verified>, errors::Error> {
    verify_and_replace_in(get_orm_client_rw().await, id, at).await
}

/// Deletes `user_email`'s rows in `org_id`; returns their install ids, oldest first. [strong]
pub async fn delete_for_user_in_org(
    org_id: &str,
    user_email: &str,
) -> Result<Vec<String>, errors::Error> {
    delete_for_user_in_org_in(get_orm_client_rw().await, org_id, user_email).await
}

pub async fn delete_by_org<C: ConnectionTrait>(db: &C, org_id: &str) -> Result<u64, errors::Error> {
    Ok(oncall_push_devices::Entity::delete_many()
        .filter(oncall_push_devices::Column::OrgId.eq(org_id))
        .exec(db)
        .await?
        .rows_affected)
}

async fn list_for_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_email: &str,
) -> Result<Vec<PushDevice>, errors::Error> {
    Ok(oncall_push_devices::Entity::find()
        .filter(oncall_push_devices::Column::OrgId.eq(org_id))
        .filter(oncall_push_devices::Column::UserEmail.eq(user_email.to_lowercase()))
        .order_by_asc(oncall_push_devices::Column::CreatedAt)
        .order_by_asc(oncall_push_devices::Column::Id)
        .all(conn)
        .await?
        .into_iter()
        .map(to_device)
        .collect())
}

/// Locks one person's rows in one org, in id order so that two writers never wait in a ring.
fn locked_rows(org_id: &str, user_email: &str) -> Select<oncall_push_devices::Entity> {
    oncall_push_devices::Entity::find()
        .filter(oncall_push_devices::Column::OrgId.eq(org_id))
        .filter(oncall_push_devices::Column::UserEmail.eq(user_email.to_lowercase()))
        .order_by_asc(oncall_push_devices::Column::Id)
        .lock_exclusive()
}

async fn get_by_id_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
) -> Result<Option<PushDevice>, errors::Error> {
    Ok(oncall_push_devices::Entity::find_by_id(id.to_string())
        .one(conn)
        .await?
        .map(to_device))
}

async fn set_verified_in<C: ConnectionTrait>(
    conn: &C,
    id: &str,
    at: i64,
) -> Result<bool, errors::Error> {
    let updated = oncall_push_devices::Entity::update_many()
        .col_expr(oncall_push_devices::Column::VerifiedAt, Expr::value(at))
        .col_expr(oncall_push_devices::Column::UpdatedAt, Expr::value(at))
        .filter(oncall_push_devices::Column::Id.eq(id))
        .filter(oncall_push_devices::Column::VerifiedAt.is_null())
        .exec(conn)
        .await?;
    Ok(updated.rows_affected > 0)
}

async fn upsert_in_session_in<C: TransactionTrait>(
    db: &C,
    device: &PushDevice,
) -> Result<Option<PushDevice>, errors::Error> {
    let txn = db.begin().await?;
    // Locked, so a sign-out either is seen here or deletes the row written here.
    let session = mobile_sessions::Entity::find()
        .filter(mobile_sessions::Column::Id.eq(device.session_id.as_deref()))
        .filter(mobile_sessions::Column::RevokedAt.is_null())
        .lock_exclusive()
        .one(&txn)
        .await?;
    if session.is_none() {
        return Ok(None);
    }
    locked_rows(&device.org_id, &device.user_email)
        .all(&txn)
        .await?;
    let rows = list_for_in(&txn, &device.org_id, &device.user_email).await?;
    let settled = settle_registration(device, &rows);
    put_replica_in(&txn, &settled).await?;
    txn.commit().await?;
    Ok(Some(settled))
}

async fn verify_and_replace_in<C: TransactionTrait>(
    db: &C,
    id: &str,
    at: i64,
) -> Result<Option<Verified>, errors::Error> {
    let txn = db.begin().await?;
    let Some(found) = get_by_id_in(&txn, id).await? else {
        return Ok(None);
    };
    // Before the first write, so a phone coming back is either seen here or sees this one verified.
    locked_rows(&found.org_id, &found.user_email)
        .all(&txn)
        .await?;
    if !set_verified_in(&txn, id, at).await? {
        return Ok(None);
    }
    // A row disabled after its test push must not take pages from a live device.
    let Some(device) = get_by_id_in(&txn, id).await?.filter(device_reachable) else {
        return Ok(None);
    };
    let rows = list_for_in(&txn, &device.org_id, &device.user_email).await?;
    let ids: Vec<String> = replacement_targets(&device, &rows)
        .into_iter()
        .map(|d| d.id.clone())
        .collect();
    let mut replaced = Vec::with_capacity(ids.len());
    for old in ids {
        oncall_push_devices::Entity::update_many()
            .col_expr(oncall_push_devices::Column::Enabled, Expr::value(false))
            .col_expr(
                oncall_push_devices::Column::DisabledReason,
                Expr::value(REPLACED),
            )
            .col_expr(oncall_push_devices::Column::UpdatedAt, Expr::value(at))
            .filter(oncall_push_devices::Column::Id.eq(&old))
            .exec(&txn)
            .await?;
        replaced.extend(get_by_id_in(&txn, &old).await?);
    }
    txn.commit().await?;
    Ok(Some(Verified { device, replaced }))
}

async fn delete_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_email: &str,
    install_id: &str,
) -> Result<bool, errors::Error> {
    let deleted = oncall_push_devices::Entity::delete_many()
        .filter(oncall_push_devices::Column::OrgId.eq(org_id))
        .filter(oncall_push_devices::Column::UserEmail.eq(user_email.to_lowercase()))
        .filter(oncall_push_devices::Column::InstallId.eq(install_id))
        .exec(conn)
        .await?;
    Ok(deleted.rows_affected > 0)
}

async fn disable_in<C: ConnectionTrait>(
    conn: &C,
    org_id: &str,
    user_email: &str,
    install_id: &str,
    push_token: &str,
    reason: &str,
    now: i64,
) -> Result<bool, errors::Error> {
    let updated = oncall_push_devices::Entity::update_many()
        .col_expr(oncall_push_devices::Column::Enabled, Expr::value(false))
        .col_expr(
            oncall_push_devices::Column::DisabledReason,
            Expr::value(reason),
        )
        .col_expr(oncall_push_devices::Column::UpdatedAt, Expr::value(now))
        .filter(oncall_push_devices::Column::OrgId.eq(org_id))
        .filter(oncall_push_devices::Column::UserEmail.eq(user_email.to_lowercase()))
        .filter(oncall_push_devices::Column::InstallId.eq(install_id))
        .filter(oncall_push_devices::Column::PushToken.eq(push_token))
        .exec(conn)
        .await?;
    Ok(updated.rows_affected > 0)
}

async fn delete_install_in<C: TransactionTrait>(
    db: &C,
    user_email: &str,
    install_id: &str,
) -> Result<Vec<PushDevice>, errors::Error> {
    let email = user_email.to_lowercase();
    let txn = db.begin().await?;
    let deleted = oncall_push_devices::Entity::find()
        .filter(oncall_push_devices::Column::UserEmail.eq(&email))
        .filter(oncall_push_devices::Column::InstallId.eq(install_id))
        .order_by_asc(oncall_push_devices::Column::CreatedAt)
        .order_by_asc(oncall_push_devices::Column::Id)
        .all(&txn)
        .await?
        .into_iter()
        .map(to_device)
        .collect();
    oncall_push_devices::Entity::delete_many()
        .filter(oncall_push_devices::Column::UserEmail.eq(&email))
        .filter(oncall_push_devices::Column::InstallId.eq(install_id))
        .exec(&txn)
        .await?;
    txn.commit().await?;
    Ok(deleted)
}

async fn delete_for_user_in_org_in<C: TransactionTrait>(
    db: &C,
    org_id: &str,
    user_email: &str,
) -> Result<Vec<String>, errors::Error> {
    let email = user_email.to_lowercase();
    let txn = db.begin().await?;
    let installs = locked_rows(org_id, &email)
        .all(&txn)
        .await?
        .into_iter()
        .map(|row| row.install_id)
        .collect();
    oncall_push_devices::Entity::delete_many()
        .filter(oncall_push_devices::Column::OrgId.eq(org_id))
        .filter(oncall_push_devices::Column::UserEmail.eq(&email))
        .exec(&txn)
        .await?;
    txn.commit().await?;
    Ok(installs)
}

pub(crate) async fn put_replica_in<C: TransactionTrait>(
    db: &C,
    device: &PushDevice,
) -> Result<(), errors::Error> {
    let row = to_model(device);
    let txn = db.begin().await?;
    oncall_push_devices::Entity::delete_many()
        .filter(oncall_push_devices::Column::OrgId.eq(&row.org_id))
        .filter(oncall_push_devices::Column::UserEmail.eq(&row.user_email))
        .filter(oncall_push_devices::Column::InstallId.eq(&row.install_id))
        .filter(oncall_push_devices::Column::Id.ne(&row.id))
        .exec(&txn)
        .await?;
    let exists = oncall_push_devices::Entity::find_by_id(row.id.clone())
        .one(&txn)
        .await?
        .is_some();
    let active = oncall_push_devices::ActiveModel::from(row).reset_all();
    if exists {
        active.update(&txn).await?;
    } else {
        active.insert(&txn).await?;
    }
    txn.commit().await?;
    Ok(())
}

fn to_device(m: oncall_push_devices::Model) -> PushDevice {
    PushDevice {
        id: m.id,
        org_id: m.org_id,
        user_email: m.user_email,
        install_id: m.install_id,
        session_id: m.session_id,
        platform: m.platform,
        device_type: m.device_type,
        push_token: m.push_token,
        payload_key: m.payload_key,
        device_public_key: m.device_public_key,
        device_name: m.device_name,
        os_version: m.os_version,
        app_version: m.app_version,
        sound: m.sound,
        ring_through: m.ring_through,
        critical_alerts: m.critical_alerts,
        health: m.health,
        enabled: m.enabled,
        verified_at: m.verified_at,
        disabled_reason: m.disabled_reason,
        last_seen_at: m.last_seen_at,
        created_at: m.created_at,
        updated_at: m.updated_at,
    }
}

/// The row as stored; the email is lower-cased so one person never splits across rows. [pure]
fn to_model(d: &PushDevice) -> oncall_push_devices::Model {
    oncall_push_devices::Model {
        id: d.id.clone(),
        org_id: d.org_id.clone(),
        user_email: d.user_email.to_lowercase(),
        install_id: d.install_id.clone(),
        session_id: d.session_id.clone(),
        platform: d.platform,
        device_type: d.device_type.clone(),
        push_token: d.push_token.clone(),
        payload_key: d.payload_key.clone(),
        device_public_key: d.device_public_key.clone(),
        device_name: d.device_name.clone(),
        os_version: d.os_version.clone(),
        app_version: d.app_version.clone(),
        sound: d.sound.clone(),
        ring_through: d.ring_through,
        critical_alerts: d.critical_alerts,
        health: d.health.clone(),
        enabled: d.enabled,
        verified_at: d.verified_at,
        disabled_reason: d.disabled_reason.clone(),
        last_seen_at: d.last_seen_at,
        created_at: d.created_at,
        updated_at: d.updated_at,
    }
}

#[cfg(test)]
mod tests {
    use sea_orm::{ConnectOptions, Database, DatabaseConnection, QueryTrait, Schema};

    use super::*;

    fn device(id: &str, org: &str, email: &str, install: &str) -> PushDevice {
        PushDevice {
            id: id.into(),
            org_id: org.into(),
            user_email: email.into(),
            install_id: install.into(),
            session_id: None,
            platform: 1,
            device_type: "phone".into(),
            push_token: "tok".into(),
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
            created_at: 1,
            updated_at: 1,
        }
    }

    /// One connection, not a pool: two connections to `sqlite::memory:` are two databases.
    async fn db() -> DatabaseConnection {
        let mut opts = ConnectOptions::new("sqlite::memory:".to_string());
        opts.max_connections(1);
        let db = Database::connect(opts).await.unwrap();
        let backend = db.get_database_backend();
        let table = Schema::new(backend).create_table_from_entity(oncall_push_devices::Entity);
        db.execute(backend.build(&table)).await.unwrap();
        db
    }

    async fn ids(db: &DatabaseConnection, org: &str, email: &str) -> Vec<String> {
        list_for_in(db, org, email)
            .await
            .unwrap()
            .into_iter()
            .map(|d| d.id)
            .collect()
    }

    #[tokio::test]
    async fn test_list_for_returns_only_that_person_in_that_org() {
        let db = db().await;
        for d in [
            device("d_1", "acme", "Ana@o2.ai", "i_1"),
            device("d_2", "acme", "bo@o2.ai", "i_2"),
            device("d_3", "beta", "ana@o2.ai", "i_1"),
        ] {
            put_replica_in(&db, &d).await.unwrap();
        }

        let listed = list_for_in(&db, "acme", "ANA@o2.ai").await.unwrap();

        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "d_1");
        assert_eq!(listed[0].user_email, "ana@o2.ai", "stored lower-cased");
    }

    #[tokio::test]
    async fn test_delete_removes_only_the_named_persons_install() {
        let db = db().await;
        put_replica_in(&db, &device("d_1", "acme", "ana@o2.ai", "i_1"))
            .await
            .unwrap();
        put_replica_in(&db, &device("d_2", "acme", "bo@o2.ai", "i_2"))
            .await
            .unwrap();

        assert!(
            !delete_in(&db, "acme", "ana@o2.ai", "i_2").await.unwrap(),
            "another person's install id deletes nothing"
        );
        assert_eq!(ids(&db, "acme", "bo@o2.ai").await, vec!["d_2"]);
        assert!(delete_in(&db, "acme", "Ana@o2.ai", "i_1").await.unwrap());
        assert!(!delete_in(&db, "acme", "ana@o2.ai", "i_1").await.unwrap());
        assert!(ids(&db, "acme", "ana@o2.ai").await.is_empty());
    }

    #[tokio::test]
    async fn test_put_replica_upserts_by_id_and_replaces_the_install_under_another_id() {
        let db = db().await;
        put_replica_in(&db, &device("d_1", "acme", "ana@o2.ai", "i_1"))
            .await
            .unwrap();

        let renamed = PushDevice {
            device_name: "Work phone".into(),
            ..device("d_1", "acme", "ana@o2.ai", "i_1")
        };
        put_replica_in(&db, &renamed).await.unwrap();
        let listed = list_for_in(&db, "acme", "ana@o2.ai").await.unwrap();
        assert_eq!(listed, vec![renamed]);

        put_replica_in(&db, &device("d_9", "acme", "ana@o2.ai", "i_1"))
            .await
            .unwrap();
        assert_eq!(ids(&db, "acme", "ana@o2.ai").await, vec!["d_9"]);
    }

    /// A2b-R12: a leaver's rows in that org go, each install named once; others stay.
    #[tokio::test]
    async fn test_delete_for_user_in_org_removes_only_that_org_and_names_each_install() {
        let db = db().await;
        for d in [
            device("d_1", "acme", "ana@o2.ai", "i_1"),
            device("d_2", "acme", "ana@o2.ai", "i_2"),
            device("d_3", "beta", "ana@o2.ai", "i_1"),
            device("d_4", "acme", "bo@o2.ai", "i_1"),
        ] {
            put_replica_in(&db, &d).await.unwrap();
        }

        let gone = delete_for_user_in_org_in(&db, "acme", "ANA@o2.ai")
            .await
            .unwrap();

        assert_eq!(gone, vec!["i_1", "i_2"]);
        assert!(ids(&db, "acme", "ana@o2.ai").await.is_empty());
        assert_eq!(ids(&db, "beta", "ana@o2.ai").await, vec!["d_3"]);
        assert_eq!(ids(&db, "acme", "bo@o2.ai").await, vec!["d_4"]);
        assert!(
            delete_for_user_in_org_in(&db, "acme", "ana@o2.ai")
                .await
                .unwrap()
                .is_empty()
        );
    }

    /// [strong] tag: a failed delete keeps every row of the leaver.
    #[tokio::test]
    async fn test_a_failed_delete_for_user_in_org_changes_nothing() {
        let db = db().await;
        for d in [
            device("d_1", "acme", "ana@o2.ai", "i_1"),
            device("d_2", "acme", "ana@o2.ai", "i_2"),
        ] {
            put_replica_in(&db, &d).await.unwrap();
        }
        db.execute(sea_orm::Statement::from_string(
            db.get_database_backend(),
            "CREATE TRIGGER fail_delete BEFORE DELETE ON oncall_push_devices \
             BEGIN SELECT RAISE(ABORT, 'forced'); END",
        ))
        .await
        .unwrap();

        assert!(
            delete_for_user_in_org_in(&db, "acme", "ana@o2.ai")
                .await
                .is_err()
        );

        assert_eq!(ids(&db, "acme", "ana@o2.ai").await, vec!["d_1", "d_2"]);
    }

    /// The replacement and the upsert are one transaction: a failed write keeps the old row.
    #[tokio::test]
    async fn test_a_failed_put_replica_changes_nothing() {
        let db = db().await;
        let old = device("d_1", "acme", "ana@o2.ai", "i_1");
        put_replica_in(&db, &old).await.unwrap();
        db.execute(sea_orm::Statement::from_string(
            db.get_database_backend(),
            "CREATE TRIGGER fail_insert BEFORE INSERT ON oncall_push_devices \
             BEGIN SELECT RAISE(ABORT, 'forced'); END",
        ))
        .await
        .unwrap();

        let put = put_replica_in(&db, &device("d_2", "acme", "ana@o2.ai", "i_1")).await;

        assert!(put.is_err());
        assert_eq!(
            list_for_in(&db, "acme", "ana@o2.ai").await.unwrap(),
            vec![old]
        );
    }

    /// A3-R8: a dead token disables only that person's install in that org, with its reason.
    #[tokio::test]
    async fn test_disable_marks_only_the_named_install_and_keeps_the_row() {
        let db = db().await;
        for d in [
            device("d_1", "acme", "ana@o2.ai", "i_1"),
            device("d_2", "acme", "ana@o2.ai", "i_2"),
            device("d_3", "beta", "ana@o2.ai", "i_1"),
        ] {
            put_replica_in(&db, &d).await.unwrap();
        }

        assert!(
            disable_in(&db, "acme", "Ana@o2.ai", "i_1", "tok", "app_removed", 9)
                .await
                .unwrap()
        );
        assert!(
            !disable_in(&db, "acme", "bo@o2.ai", "i_1", "tok", "app_removed", 9)
                .await
                .unwrap(),
            "another person's install disables nothing"
        );

        let acme = list_for_in(&db, "acme", "ana@o2.ai").await.unwrap();
        let disabled = PushDevice {
            enabled: false,
            disabled_reason: Some("app_removed".into()),
            updated_at: 9,
            ..device("d_1", "acme", "ana@o2.ai", "i_1")
        };
        assert_eq!(
            acme,
            vec![disabled, device("d_2", "acme", "ana@o2.ai", "i_2")]
        );
        assert_eq!(
            list_for_in(&db, "beta", "ana@o2.ai").await.unwrap(),
            vec![device("d_3", "beta", "ana@o2.ai", "i_1")]
        );
    }

    /// R1-1: a token rotated since the send leaves the re-registered row alone.
    #[tokio::test]
    async fn test_disable_leaves_a_row_whose_token_was_rotated() {
        let db = db().await;
        let rotated = PushDevice {
            push_token: "tok-new".into(),
            ..device("d_1", "acme", "ana@o2.ai", "i_1")
        };
        put_replica_in(&db, &rotated).await.unwrap();

        assert!(
            !disable_in(&db, "acme", "ana@o2.ai", "i_1", "tok", "app_removed", 9)
                .await
                .unwrap()
        );

        assert_eq!(
            list_for_in(&db, "acme", "ana@o2.ai").await.unwrap(),
            vec![rotated]
        );
    }

    /// [strong] tag: a failed disable leaves the row as it was.
    #[tokio::test]
    async fn test_a_failed_disable_changes_nothing() {
        let db = db().await;
        let row = device("d_1", "acme", "ana@o2.ai", "i_1");
        put_replica_in(&db, &row).await.unwrap();
        db.execute(sea_orm::Statement::from_string(
            db.get_database_backend(),
            "CREATE TRIGGER fail_update BEFORE UPDATE ON oncall_push_devices \
             BEGIN SELECT RAISE(ABORT, 'forced'); END",
        ))
        .await
        .unwrap();

        let disabled = disable_in(&db, "acme", "ana@o2.ai", "i_1", "tok", "app_removed", 9).await;

        assert!(disabled.is_err());
        assert_eq!(
            list_for_in(&db, "acme", "ana@o2.ai").await.unwrap(),
            vec![row]
        );
    }

    /// A4-R5: a registration is read by its id alone; an unknown id is `None`.
    #[tokio::test]
    async fn test_get_by_id_reads_one_row_in_any_org() {
        let db = db().await;
        let row = device("d_1", "beta", "ana@o2.ai", "i_1");
        put_replica_in(&db, &row).await.unwrap();
        put_replica_in(&db, &device("d_2", "acme", "ana@o2.ai", "i_1"))
            .await
            .unwrap();

        assert_eq!(get_by_id_in(&db, "d_1").await.unwrap(), Some(row));
        assert_eq!(get_by_id_in(&db, "d_9").await.unwrap(), None);
    }

    /// A4-R9: the first verification sticks; a second, or a missing row, changes nothing.
    #[tokio::test]
    async fn test_set_verified_keeps_the_first_time() {
        let db = db().await;
        let row = device("d_1", "acme", "ana@o2.ai", "i_1");
        put_replica_in(&db, &row).await.unwrap();

        assert!(set_verified_in(&db, "d_1", 50).await.unwrap());
        assert!(!set_verified_in(&db, "d_1", 60).await.unwrap());
        assert!(!set_verified_in(&db, "d_9", 60).await.unwrap());

        let stored = get_by_id_in(&db, "d_1").await.unwrap().unwrap();
        let want = PushDevice {
            verified_at: Some(50),
            updated_at: 50,
            ..row
        };
        assert_eq!(stored, want);
        assert_eq!(get_by_id_in(&db, "d_9").await.unwrap(), None);
    }

    /// [strong] tag: a failed verification leaves the row unverified.
    #[tokio::test]
    async fn test_a_failed_set_verified_changes_nothing() {
        let db = db().await;
        let row = device("d_1", "acme", "ana@o2.ai", "i_1");
        put_replica_in(&db, &row).await.unwrap();
        db.execute(sea_orm::Statement::from_string(
            db.get_database_backend(),
            "CREATE TRIGGER fail_update BEFORE UPDATE ON oncall_push_devices \
             BEGIN SELECT RAISE(ABORT, 'forced'); END",
        ))
        .await
        .unwrap();

        assert!(set_verified_in(&db, "d_1", 50).await.is_err());

        assert_eq!(get_by_id_in(&db, "d_1").await.unwrap(), Some(row));
    }

    /// A2a-R10: sign-out deletes the person's install in every org and returns each row once.
    #[tokio::test]
    async fn test_delete_install_removes_that_install_in_every_org() {
        let db = db().await;
        for d in [
            device("d_1", "acme", "ana@o2.ai", "i_1"),
            device("d_2", "beta", "ana@o2.ai", "i_1"),
            device("d_3", "acme", "ana@o2.ai", "i_2"),
            device("d_4", "acme", "bo@o2.ai", "i_1"),
        ] {
            put_replica_in(&db, &d).await.unwrap();
        }

        let deleted = delete_install_in(&db, "Ana@o2.ai", "i_1").await.unwrap();

        let deleted: Vec<_> = deleted.into_iter().map(|d| d.id).collect();
        assert_eq!(deleted, ["d_1", "d_2"]);
        assert_eq!(ids(&db, "acme", "ana@o2.ai").await, vec!["d_3"]);
        assert!(ids(&db, "beta", "ana@o2.ai").await.is_empty());
        assert_eq!(ids(&db, "acme", "bo@o2.ai").await, vec!["d_4"]);
        assert!(
            delete_install_in(&db, "ana@o2.ai", "i_1")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn test_delete_by_org_removes_only_that_orgs_rows() {
        let db = db().await;
        put_replica_in(&db, &device("d_1", "acme", "ana@o2.ai", "i_1"))
            .await
            .unwrap();
        put_replica_in(&db, &device("d_2", "beta", "ana@o2.ai", "i_1"))
            .await
            .unwrap();

        assert_eq!(delete_by_org(&db, "acme").await.unwrap(), 1);

        assert!(ids(&db, "acme", "ana@o2.ai").await.is_empty());
        assert_eq!(ids(&db, "beta", "ana@o2.ai").await, vec!["d_2"]);
    }

    fn verified(id: &str, org: &str, email: &str, install: &str) -> PushDevice {
        PushDevice {
            verified_at: Some(5),
            ..device(id, org, email, install)
        }
    }

    /// A7-R3, R4: "It rang" replaces the person's live phone, once; a repeat replaces nothing.
    #[tokio::test]
    async fn test_verify_and_replace_replaces_the_live_phone_once() {
        let db = db().await;
        for d in [
            verified("old", "acme", "ana@o2.ai", "i_old"),
            device("new", "acme", "ana@o2.ai", "i_new"),
            verified("shared_bo", "acme", "bo@o2.ai", "i_old"),
        ] {
            put_replica_in(&db, &d).await.unwrap();
        }

        let done = verify_and_replace_in(&db, "new", 9).await.unwrap().unwrap();

        assert_eq!(done.device.id, "new");
        assert_eq!(done.device.verified_at, Some(9));
        let replaced: Vec<_> = done.replaced.iter().map(|d| d.id.as_str()).collect();
        assert_eq!(replaced, ["old"]);
        let old = get_by_id_in(&db, "old").await.unwrap().unwrap();
        assert!(!old.enabled);
        assert_eq!(old.disabled_reason.as_deref(), Some("replaced"));
        assert_eq!(old.updated_at, 9);
        assert_eq!(done.replaced[0], old, "the stored row is returned");
        let bo = get_by_id_in(&db, "shared_bo").await.unwrap().unwrap();
        assert!(
            bo.enabled && bo.disabled_reason.is_none(),
            "R5: shared phone"
        );
        assert!(
            verify_and_replace_in(&db, "new", 10)
                .await
                .unwrap()
                .is_none()
        );
        assert!(
            verify_and_replace_in(&db, "missing", 10)
                .await
                .unwrap()
                .is_none()
        );
    }

    /// O1: a phone that comes back after the person's next one was verified stays off as replaced.
    #[tokio::test]
    async fn test_a_phone_that_comes_back_never_rings_beside_its_successor() {
        let db = crate::table::mobile_sessions::tests::db().await;
        let session = crate::table::mobile_sessions::tests::session("s_1", "i_old", "a", "r");
        crate::table::mobile_sessions::upsert_in(&db, &session)
            .await
            .unwrap();
        put_replica_in(&db, &verified("old", "acme", "ana@o2.ai", "i_old"))
            .await
            .unwrap();
        put_replica_in(&db, &device("new", "acme", "ana@o2.ai", "i_new"))
            .await
            .unwrap();
        // Planned while the old phone was on; the rest happens before it is written.
        let planned = PushDevice {
            session_id: Some("s_1".into()),
            push_token: "tok_2".into(),
            ..verified("old", "acme", "ana@o2.ai", "i_old")
        };
        assert!(
            disable_in(&db, "acme", "ana@o2.ai", "i_old", "tok", "app_removed", 7)
                .await
                .unwrap()
        );
        verify_and_replace_in(&db, "new", 9).await.unwrap().unwrap();

        let written = upsert_in_session_in(&db, &planned).await.unwrap().unwrap();

        assert_eq!(
            get_by_id_in(&db, "old").await.unwrap(),
            Some(written.clone())
        );
        assert_eq!(written.push_token, "tok_2");
        assert!(!written.enabled);
        assert_eq!(written.disabled_reason.as_deref(), Some("replaced"));
        let new = get_by_id_in(&db, "new").await.unwrap().unwrap();
        assert!(device_reachable(&new));
    }

    /// O1: a register and a verification of the same person wait for each other on Postgres.
    #[test]
    fn test_a_persons_rows_are_locked_in_one_order_on_postgres() {
        let sql = locked_rows("acme", "Ana@o2.ai")
            .build(sea_orm::DbBackend::Postgres)
            .to_string();
        assert!(sql.contains("'ana@o2.ai'"), "{sql}");
        assert!(
            sql.ends_with(r#"ORDER BY "oncall_push_devices"."id" ASC FOR UPDATE"#),
            "{sql}"
        );
        let src = include_str!("oncall_push_devices.rs");
        for (caller, write) in [
            ("async fn upsert_in_session_in", "put_replica_in("),
            ("async fn verify_and_replace_in", "set_verified_in("),
            ("async fn delete_for_user_in_org_in", "delete_many("),
        ] {
            let body = &src[src.find(caller).unwrap()..];
            let locked = body.find("locked_rows(").unwrap();
            assert!(locked < body.find(write).unwrap(), "{caller}");
        }
    }

    /// A7-R3: a row disabled before its "It rang" verifies nothing and replaces nothing.
    #[tokio::test]
    async fn test_a_disabled_row_replaces_nothing() {
        let db = db().await;
        put_replica_in(&db, &verified("old", "acme", "ana@o2.ai", "i_old"))
            .await
            .unwrap();
        let dead = PushDevice {
            disabled_reason: Some("app_removed".into()),
            enabled: false,
            ..device("new", "acme", "ana@o2.ai", "i_new")
        };
        put_replica_in(&db, &dead).await.unwrap();

        assert!(
            verify_and_replace_in(&db, "new", 9)
                .await
                .unwrap()
                .is_none()
        );

        assert_eq!(
            get_by_id_in(&db, "new").await.unwrap().unwrap().verified_at,
            None
        );
        let old = get_by_id_in(&db, "old").await.unwrap().unwrap();
        assert!(old.enabled && old.disabled_reason.is_none());
    }

    /// [strong]: a failed replace leaves the new row unverified and the old one live.
    #[tokio::test]
    async fn test_verify_and_replace_failure_changes_nothing() {
        let db = db().await;
        put_replica_in(&db, &verified("old", "acme", "ana@o2.ai", "i_old"))
            .await
            .unwrap();
        put_replica_in(&db, &device("new", "acme", "ana@o2.ai", "i_new"))
            .await
            .unwrap();
        db.execute_unprepared(
            "CREATE TRIGGER fail_old BEFORE UPDATE ON oncall_push_devices WHEN OLD.id = 'old' \
             BEGIN SELECT RAISE(ABORT, 'forced'); END;",
        )
        .await
        .unwrap();

        assert!(verify_and_replace_in(&db, "new", 9).await.is_err());

        let new = get_by_id_in(&db, "new").await.unwrap().unwrap();
        assert_eq!(new.verified_at, None);
        let old = get_by_id_in(&db, "old").await.unwrap().unwrap();
        assert!(old.enabled && old.disabled_reason.is_none());
    }
}
