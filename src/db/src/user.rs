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

use std::sync::Arc;

use bytes::Bytes;
use common::infra::config::{ORG_USERS, ROOT_USER, USERS, USERS_RUM_TOKEN};
use config::{
    DEFAULT_ORG,
    meta::user::{DBUser, User, UserOrg, UserRole},
};
use infra::{
    db::{self, delete_from_db_coordinator, put_into_db_coordinator},
    table::users::{self, UserUpdate},
};
#[cfg(feature = "cloud")]
use o2_enterprise::enterprise::cloud::{InvitationRecord, org_invites};

use super::org_users::{self, get_cached_user_org};

pub fn is_root_user(user_id: &str) -> bool {
    ORG_USERS
        .get(&format!("{DEFAULT_ORG}/{user_id}"))
        .is_some_and(|user| user.role == UserRole::Root)
}

pub const USER_RECORD_KEY: &str = "/user_record/";

/// Broadcast marker for a bulk update that touched many user rows at once.
///
/// The per-row events behind [`USER_RECORD_KEY`] do not scale to a sweep that can touch every user
/// on the instance, so a sweep publishes one event here and each node rebuilds its cache instead.
pub const USER_BULK_REFRESH_KEY: &str = "/user_bulk_refresh/";

/// A user delete that committed locally; `notified` is whether the other nodes and regions heard.
#[derive(Debug)]
pub struct UserDeleted {
    pub notified: Result<(), anyhow::Error>,
}

/// Tell every node its users cache is stale.
///
/// Callers that bypass the per-user write path — bulk `UPDATE`s straight to the table — must call
/// this, or the change stays invisible to every node until the next restart.
pub async fn broadcast_bulk_refresh() -> Result<(), anyhow::Error> {
    put_into_db_coordinator(USER_BULK_REFRESH_KEY, Bytes::new(), true, None)
        .await
        .map_err(|e| anyhow::anyhow!("Error broadcasting a users cache refresh: {e}"))
}

/// Rebuild the users cache whenever a bulk update announces itself.
pub async fn watch_bulk_refresh() -> Result<(), anyhow::Error> {
    let cluster_coordinator = db::get_coordinator().await;
    let mut events = cluster_coordinator.watch(USER_BULK_REFRESH_KEY).await?;
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("Start watching user bulk refresh");
    loop {
        let Some(ev) = events.recv().await else {
            log::error!("watch_user_bulk_refresh: event channel closed");
            break;
        };
        // The key carries no payload; its arrival is the whole message.
        if matches!(ev, db::Event::Put(_))
            && let Err(e) = cache().await
        {
            log::error!("Error refreshing the users cache after a bulk update: {e}");
        }
    }
    Ok(())
}

pub async fn get_user_record(email: &str) -> Result<users::UserRecord, anyhow::Error> {
    users::get(email)
        .await
        .map_err(|e| anyhow::anyhow!("Error getting user record: {e}"))
}

/// The users row and its stable id as of any uncommitted change to it, so a sign-in that checks it
/// after writing its session cannot miss a change, removal or recreation that revoked before.
pub async fn get_latest_user_record(
    email: &str,
) -> Result<(String, users::UserRecord), anyhow::Error> {
    users::get_latest(email)
        .await
        .map_err(|e| anyhow::anyhow!("Error getting user record: {e}"))
}

pub async fn get(org_id: Option<&str>, name: &str) -> Result<Option<User>, anyhow::Error> {
    // Do not rely on the org_id to check if the user is root. If the user is root,
    // Just return the root user.
    let user = if is_root_user(name) {
        ROOT_USER.get("root").map(|usr| usr.clone())
    } else {
        match org_id {
            None => ROOT_USER.get("root").map(|usr| usr.clone()),
            Some(org_id) => get_cached_user_org(org_id, name),
        }
    };

    if let Some(user) = user {
        return Ok(Some(user.clone()));
    }
    if org_id.is_none() {
        return Err(anyhow::anyhow!("Missing org_id"));
    }

    let org_id = org_id.unwrap();
    let user = org_users::get_expanded_user_org(org_id, name).await?;

    Ok(Some(User {
        email: user.email,
        first_name: user.first_name,
        last_name: user.last_name,
        password: user.password,
        role: user.role,
        org: user.org_id,
        token: user.token,
        rum_token: user.rum_token,
        salt: user.salt,
        is_external: user.user_type.is_external(),
        password_ext: user.password_ext,
    }))
}

/// Retrieve the user object given token and the requested org
pub async fn get_by_token(
    org_id: Option<&str>,
    token: &str,
) -> Result<Option<User>, anyhow::Error> {
    let user = match org_id {
        None => ROOT_USER.get("root").map(|v| v.value().clone()),
        Some(org_id) => USERS_RUM_TOKEN
            .clone()
            .get(&format!("{org_id}/{token}"))
            .and_then(|v| get_cached_user_org(org_id, &v.email)),
    };

    if let Some(user) = user {
        return Ok(Some(user.clone()));
    }
    if org_id.is_none() {
        return Err(anyhow::anyhow!("Missing org_id"));
    }

    let org_id = org_id.unwrap();
    let user = org_users::get_user_by_rum_token(org_id, token).await?;

    Ok(Some(User {
        email: user.email,
        first_name: user.first_name,
        last_name: user.last_name,
        password: user.password,
        role: user.role,
        org: user.org_id,
        token: user.token,
        rum_token: user.rum_token,
        salt: user.salt,
        is_external: user.user_type.is_external(),
        password_ext: user.password_ext,
    }))
}

pub async fn get_db_user(name: &str) -> Result<DBUser, anyhow::Error> {
    let user = match users::get(name).await {
        Ok(user) => user,
        Err(e) => {
            log::error!("Error retrieving user from db: {e}");
            return Err(anyhow::anyhow!("User not found"));
        }
    };

    let orgs = org_users::list_orgs_by_user(name).await?;
    Ok(DBUser {
        email: user.email,
        password: user.password,
        salt: user.salt,
        first_name: user.first_name,
        last_name: user.last_name,
        is_external: user.user_type.is_external(),
        organizations: orgs
            .into_iter()
            .map(|org| UserOrg {
                name: org.org_id,
                org_name: org.org_name,
                token: org.token,
                rum_token: org.rum_token,
                role: org.role,
            })
            .collect(),
        password_ext: user.password_ext,
    })
}

/// Insert a users row and publish the event every node caches it from; a raw table write skips it.
pub async fn add_record(user: users::UserRecord) -> Result<(), anyhow::Error> {
    store_record(user, false, None).await
}

pub async fn add(db_user: &DBUser) -> Result<(), anyhow::Error> {
    add_user(db_user, false, None).await
}

/// Like [`add`], but an email that already has a row fails before any membership is written;
/// `id` fixes the new row's id.
pub async fn add_new(db_user: &DBUser, id: Option<String>) -> Result<(), anyhow::Error> {
    add_user(db_user, true, id).await
}

/// Update a user, then refresh the local cache and the rest of the cluster.
///
/// `password_changed` carries through to the row write — see [`users::update`] — and on to the
/// other clusters, so a password set here does not read as expired everywhere else.
pub async fn update(
    user_email: &str,
    first_name: &str,
    last_name: &str,
    password: &str,
    password_ext: Option<String>,
    password_changed: bool,
) -> Result<(), anyhow::Error> {
    let key = format!("{USER_RECORD_KEY}{user_email}");
    let change = UserUpdate {
        email: user_email.to_string(),
        first_name: first_name.to_string(),
        last_name: last_name.to_string(),
        password: password.to_string(),
        password_ext,
        password_changed,
    };
    // Native sessions carry no password, so a new one ends them in the same transaction.
    let ended = if password_changed {
        let token = crate::session::native_session_token(&stored_email(user_email).await);
        users::update_ending_sessions(&change, &token).await
    } else {
        users::update(
            user_email,
            first_name,
            last_name,
            password,
            change.password_ext.clone(),
            false,
        )
        .await
        .map(|_| Vec::new())
    }
    .map_err(|e| anyhow::anyhow!("Error updating user: {e}"))?;
    // The watch event is async; a login right after a password change must not see the old hash.
    if let Ok(record) = get_user_record(user_email).await {
        cache_user_record(user_email, record);
    }
    let evicted = evict_ended_sessions(user_email, &ended).await;
    let _ = put_into_db_coordinator(&key, Bytes::new(), true, None).await;

    #[cfg(feature = "enterprise")]
    super_cluster::update_user_in_super_cluster(&change).await?;
    evicted
}

/// Deletes the users row under its email's lock until its binding cleanup; `Err` when the delete
/// did not commit, and `UserDeleted::notified` reports a later step that failed.
pub async fn delete(name: &str) -> Result<UserDeleted, anyhow::Error> {
    // Boxed: sign-ins await it deep inside futures whose debug size already nears the stack.
    let removal = Box::pin(delete_row(name));
    if !cfg!(feature = "enterprise") {
        return removal.await;
    }
    let keys = [crate::sso_lock::LockKey::Email(name)];
    crate::sso_lock::serialized(&keys, removal).await
}

/// Drops sessions a user write already deleted from every node's cache.
pub async fn evict_ended_sessions(email: &str, ended: &[String]) -> Result<(), anyhow::Error> {
    if !ended.is_empty() {
        log::info!(
            "[SESSION] revoked {} native session(s) of {email}",
            ended.len()
        );
    }
    crate::session::forget_everywhere(ended).await
}

/// Native sessions carry no password, so a password change or a removal must end them here.
pub async fn revoke_sessions(email: &str) -> Result<usize, anyhow::Error> {
    let revoked = crate::session::revoke_native_sessions(email).await?;
    if revoked > 0 {
        log::info!("[SESSION] revoked {revoked} native session(s) of {email}");
    }
    Ok(revoked)
}

/// Evicts a user from every node's cache and leaves its row in place.
pub async fn evict_cached(name: &str) -> Result<(), anyhow::Error> {
    delete_from_db_coordinator(&format!("{USER_RECORD_KEY}{name}"), false, true, None).await?;
    Ok(())
}

#[cfg(feature = "cloud")]
pub async fn list_user_invites(user_id: &str) -> Result<Vec<InvitationRecord>, anyhow::Error> {
    org_invites::list_by_invitee(user_id).await
}

#[cfg(feature = "cloud")]
pub async fn delete_invites_for_user(org_id: &str, user_email: &str) -> Result<(), anyhow::Error> {
    org_invites::delete_invites_for_user(org_id, user_email).await
}

pub async fn list_users(
    limit: Option<i64>,
) -> Result<Vec<infra::table::users::UserRecord>, anyhow::Error> {
    users::list(limit)
        .await
        .map_err(|e| anyhow::anyhow!("Error listing users: {e}"))
}

pub async fn watch() -> Result<(), anyhow::Error> {
    let key = USER_RECORD_KEY;
    let cluster_coordinator = db::get_coordinator().await;
    let mut events = cluster_coordinator.watch(key).await?;
    let events = Arc::get_mut(&mut events).unwrap();
    log::info!("Start watching user");
    loop {
        let ev = match events.recv().await {
            Some(ev) => ev,
            None => {
                log::error!("watch_users: event channel closed");
                break;
            }
        };
        match ev {
            db::Event::Put(ev) => {
                let item_key = ev.key.strip_prefix(key).unwrap();
                let item_value: infra::table::users::UserRecord =
                    match get_user_record(item_key).await {
                        Ok(val) => val,
                        Err(e) => {
                            log::error!("Error getting value: {e}");
                            continue;
                        }
                    };

                cache_user_record(item_key, item_value);
            }
            db::Event::Delete(ev) => {
                let item_key = ev.key.strip_prefix(key).unwrap();
                USERS.remove(&item_key.to_lowercase());
            }
            db::Event::Empty => {}
        }
    }
    Ok(())
}

pub async fn cache() -> Result<(), anyhow::Error> {
    let users = list_users(None).await?;
    for user in users {
        USERS.insert(user.email.to_lowercase(), user);
    }
    log::info!("Users Cached");
    Ok(())
}

pub async fn root_user_exists() -> bool {
    // Cache into the ROOT_USER
    match users::get_root_user().await {
        Ok(user) => {
            ROOT_USER.insert(
                "root".to_string(),
                User {
                    email: user.email,
                    first_name: user.first_name,
                    last_name: user.last_name,
                    password: user.password,
                    role: UserRole::Root,
                    org: "".to_string(),
                    token: "".to_string(),
                    rum_token: None,
                    salt: user.salt,
                    is_external: false,
                    password_ext: user.password_ext,
                },
            );
            true
        }
        _ => false,
    }
}

pub async fn reset() -> Result<(), anyhow::Error> {
    let _key = USER_RECORD_KEY;
    users::clear()
        .await
        .map_err(|e| anyhow::anyhow!("Error clearing users: {e}"))?;
    // TODO: Clear all coordinator keys
    Ok(())
}

pub async fn get_user_by_email(email: &str) -> Option<DBUser> {
    find_db_user(email).await.unwrap_or_else(|e| {
        log::error!("Error getting user {email}: {e}");
        None
    })
}

/// The user and memberships for an email; `None` only when no row exists, a DB failure is an error.
pub async fn find_db_user(email: &str) -> Result<Option<DBUser>, anyhow::Error> {
    let Some(user) = users::find_by_email(email).await? else {
        return Ok(None);
    };
    db_user_of(user).await.map(Some)
}

/// The user `user` with the memberships of its row, which are stored under its exact spelling.
pub async fn db_user_of(user: users::UserRecord) -> Result<DBUser, anyhow::Error> {
    let orgs = infra::table::org_users::list_orgs_of_row(&user.email).await?;
    Ok(DBUser {
        email: user.email,
        password: user.password,
        salt: user.salt,
        first_name: user.first_name,
        last_name: user.last_name,
        is_external: user.user_type.is_external(),
        organizations: orgs
            .into_iter()
            .map(|org| UserOrg {
                name: org.org_id,
                org_name: org.org_name,
                token: org.token,
                rum_token: org.rum_token,
                role: org.role,
            })
            .collect(),
        password_ext: user.password_ext,
    })
}

fn cache_user_record(email: &str, record: users::UserRecord) {
    if record.is_root {
        // Root is created on first run, so the entry always exists.
        let mut root = ROOT_USER.get_mut("root").unwrap();
        root.first_name = record.first_name.clone();
        root.last_name = record.last_name.clone();
        root.password = record.password.clone();
        root.salt = record.salt.clone();
        root.password_ext = record.password_ext.clone();
    }
    USERS.insert(email.to_lowercase(), record);
}

// Session rows name the account by its stored email, which a caller's spelling may not match.
async fn stored_email(email: &str) -> String {
    get_user_record(email)
        .await
        .map_or_else(|_| email.to_string(), |record| record.email)
}

async fn delete_row(name: &str) -> Result<UserDeleted, anyhow::Error> {
    let intent = crate::sso_binding::note_deleting(name).await?;
    #[cfg(test)]
    tests::at_stage(name, tests::Stage::Noted).await?;
    let token = crate::session::native_session_token(&stored_email(name).await);
    let noted = crate::mcp_policy::cut_off_entry_on_delete(name)?;
    let cut_off = infra::mcp_oauth::policy::CutOffOnDelete {
        outbox_entry: noted.as_ref().map(|noted| (noted.id(), noted.value())),
    };
    // One transaction: a failed notification must not leave a users row whose memberships are
    // gone, and no native session outlives the row.
    let ended = users::remove_ending_sessions_cutting_off_mcp(name, true, &token, cut_off)
        .await
        .map_err(|e| {
            log::error!("Error deleting user: {e}");
            anyhow::anyhow!("Error deleting user: {}", e)
        })?;
    Ok(UserDeleted {
        notified: notify_user_deleted(name, &ended, intent.as_ref(), noted).await,
    })
}

#[cfg(feature = "enterprise")]
mod super_cluster {
    use config::{meta::user::DBUser, utils::json};
    use infra::table::users::UserUpdate;
    use o2_enterprise::enterprise::common::config::get_config as get_o2_config;

    use super::USER_RECORD_KEY;

    pub async fn add_user_to_super_cluster(user: &DBUser) -> Result<(), infra::errors::Error> {
        let key = format!("{USER_RECORD_KEY}{}", user.email);
        let value = json::to_vec(user)?;
        if get_o2_config().super_cluster.enabled {
            o2_enterprise::enterprise::super_cluster::queue::user_add(
                &key,
                value.into(),
                infra::db::NEED_WATCH,
                None,
            )
            .await
            .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
        }

        Ok(())
    }

    pub async fn update_user_in_super_cluster(
        user: &UserUpdate,
    ) -> Result<(), infra::errors::Error> {
        let key = format!("{USER_RECORD_KEY}{}", user.email);
        let value = json::to_vec(user)?;
        if get_o2_config().super_cluster.enabled {
            o2_enterprise::enterprise::super_cluster::queue::user_update(
                &key,
                value.into(),
                infra::db::NEED_WATCH,
                None,
            )
            .await
            .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
        }
        Ok(())
    }

    pub async fn delete_user_from_super_cluster(email: &str) -> Result<(), infra::errors::Error> {
        let key = format!("{USER_RECORD_KEY}{email}");
        if get_o2_config().super_cluster.enabled {
            o2_enterprise::enterprise::super_cluster::queue::user_delete(
                &key,
                infra::db::NEED_WATCH,
                None,
            )
            .await
            .map_err(|e| infra::errors::Error::Message(e.to_string()))?;
        }
        Ok(())
    }
}

async fn notify_user_deleted(
    name: &str,
    ended: &[String],
    intent: Option<&crate::sso_binding::Deleting>,
    noted: Option<crate::sso_outbox::Noted>,
) -> Result<(), anyhow::Error> {
    #[cfg(test)]
    tests::at_stage(name, tests::Stage::RowGone).await?;
    if let Some(noted) = noted {
        crate::sso_outbox::send_noted(noted).await;
    }
    let evicted = evict_ended_sessions(name, ended).await;
    org_users::notify_removed_by_user(name).await?;
    let key = format!("{USER_RECORD_KEY}{name}");
    delete_from_db_coordinator(&key, false, true, None)
        .await
        .inspect_err(|e| {
            log::error!("error sending delete user to nats {name} : {e}");
        })?;
    // After the row: a failed delete keeps the row and its bindings, or the noted tombstone.
    #[cfg(feature = "enterprise")]
    crate::sso_binding::delete_for_email(name)
        .await
        .inspect_err(|e| log::error!("Error deleting the SSO bindings of {name}: {e}"))?;
    if let Some(intent) = intent {
        crate::sso_outbox::forget_tombstone(&intent.entry).await;
    }
    #[cfg(feature = "enterprise")]
    super_cluster::delete_user_from_super_cluster(name).await?;
    evicted
}

async fn store_record(
    user: users::UserRecord,
    must_be_new: bool,
    id: Option<String>,
) -> Result<(), anyhow::Error> {
    let key = format!("{USER_RECORD_KEY}{}", user.email);
    let email = user.email.clone();
    let sign_up = id.clone();
    let added = if must_be_new {
        users::add_new(user, id).await
    } else {
        users::add(user).await
    };
    if let (Err(_), Some(row)) = (&added, &sign_up)
        && let Err(e) = crate::sso_binding::release_sign_up_row(&email, row).await
    {
        log::error!("[SSO] releasing the unmade sign-up row of {email} failed: {e}");
    }
    added.map_err(|e| anyhow::anyhow!("Error adding user: {e}"))?;
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::support_session::user_added(&email).await;
    let _ = put_into_db_coordinator(&key, Bytes::new(), true, None).await;
    // A failed announce already untrusts this node's binding cache; the user row stays.
    if sign_up.is_some()
        && let Err(e) = crate::sso_binding::account_created(&email).await
    {
        log::error!("[SSO] announcing the sign-up row of {email} failed: {e}");
    }
    Ok(())
}

async fn add_user(
    db_user: &DBUser,
    must_be_new: bool,
    id: Option<String>,
) -> Result<(), anyhow::Error> {
    let user = users::UserRecord::from(db_user);
    store_record(user.clone(), must_be_new, id).await?;

    // Add user to orgs
    for org in &db_user.organizations {
        org_users::add(
            &org.name,
            &user.email,
            org.role.clone(),
            &org.token,
            org.rum_token.clone(),
        )
        .await?;
    }

    #[cfg(feature = "enterprise")]
    super_cluster::add_user_to_super_cluster(db_user).await?;

    Ok(())
}

#[cfg(test)]
mod tests {
    use std::{
        collections::HashMap,
        future::Future,
        pin::Pin,
        sync::{Arc, LazyLock, Mutex, PoisonError},
    };

    use common::meta::organization::{CUSTOM, Organization};
    use infra::{db as infra_db, table as infra_table};

    use super::*;

    type StageHook =
        Box<dyn FnOnce() -> Pin<Box<dyn Future<Output = anyhow::Result<()>> + Send>> + Send>;

    static STAGE_HOOKS: LazyLock<Mutex<HashMap<(String, Stage), StageHook>>> =
        LazyLock::new(Default::default);

    /// The points of a user delete a test can stop or race at.
    #[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
    pub(super) enum Stage {
        Noted,
        RowGone,
    }

    pub(super) async fn at_stage(email: &str, stage: Stage) -> anyhow::Result<()> {
        let hook = STAGE_HOOKS
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .remove(&(email.to_string(), stage));
        match hook {
            Some(hook) => hook().await,
            None => Ok(()),
        }
    }

    #[tokio::test]
    async fn test_user() {
        user_tables().await;
        crate::organization::save_org(&Organization {
            identifier: "dummy".to_string(),
            name: "dummy".to_string(),
            org_type: CUSTOM.to_string(),
            service_account: None,
        })
        .await
        .unwrap();
        let org_id = "dummy".to_string();
        let email = "user3@example.com";
        let resp = add(&DBUser {
            email: email.to_string(),
            password: "pass".to_string(),
            salt: String::from("sdfjshdkfshdfkshdfkshdfkjh"),
            first_name: "admin".to_owned(),
            last_name: "".to_owned(),
            is_external: false,
            organizations: vec![UserOrg {
                role: UserRole::Admin,
                name: org_id.clone(),
                org_name: org_id.clone(),
                token: "Abcd".to_string(),
                rum_token: Some("rumAbcd".to_string()),
            }],
            password_ext: Some("pass".to_string()),
        })
        .await;
        assert!(resp.is_ok());
        let _ = cache().await;

        let resp = get(Some(&org_id), email).await;
        assert!(resp.unwrap().is_some());

        let resp = delete(email).await;
        assert!(resp.is_ok());
    }

    // Writing straight to the table skipped the cache event, so `get_cached_user_org` returned
    // None.
    #[tokio::test]
    async fn test_add_record_publishes_cache_event() {
        infra_db::create_table().await.unwrap();
        infra_table::create_user_tables().await.unwrap();
        let email = "add-record-event@example.com";
        let expected_key = format!("{USER_RECORD_KEY}{email}");
        let mut events = db::get_coordinator()
            .await
            .watch(USER_RECORD_KEY)
            .await
            .unwrap();
        let events = Arc::get_mut(&mut events).unwrap();

        let record = users::UserRecord::from(&DBUser {
            email: email.to_string(),
            password: "pass".to_string(),
            salt: "salt".to_string(),
            first_name: "add".to_owned(),
            last_name: "record".to_owned(),
            is_external: false,
            organizations: vec![],
            password_ext: None,
        });
        add_record(record).await.unwrap();

        let published = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            while let Some(ev) = events.recv().await {
                if let db::Event::Put(ev) = ev
                    && ev.key == expected_key
                {
                    return true;
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        assert!(published, "no {expected_key} put event after add_record");

        delete(email).await.unwrap();
    }

    // SSO provisioning creates through `add_new`, so a native row made after its check keeps
    // exactly its own memberships.
    #[tokio::test]
    async fn add_new_refuses_an_email_that_already_has_a_row() {
        save_orgs(&["native-org", "sso-org"]).await;
        let email = format!("taken-{}@example.com", config::utils::time::now_micros());
        add(&one_org_user(&email, false, "native-org"))
            .await
            .unwrap();
        assert!(
            add_new(&one_org_user(&email, true, "sso-org"), None)
                .await
                .is_err()
        );
        assert_eq!(
            memberships(&email).await,
            [("native-org".to_string(), UserRole::Admin)]
        );
        let _ = delete(&email).await;
    }

    // Under `while_external` a write changes only the checked row, exactly as spelled, and nothing
    // at all once that row or a case variant the sign-in read is native; the scope then says so.
    #[tokio::test]
    async fn sso_writes_apply_only_while_the_row_is_external() {
        use config::meta::user::UserType;
        use infra::table::{
            entity::users as users_entity,
            sso_write_guard::{CaseVariants, GuardBroken, while_external},
        };
        use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, sea_query::Expr};

        #[derive(PartialEq)]
        enum Later {
            Nothing,
            VariantTurnsNative,
            VariantAdded,
        }
        save_orgs(&["home-org", "sso-org"]).await;
        for (name, is_external, variant_external, later) in [
            ("native row", false, None, Later::Nothing),
            ("external row", true, None, Later::Nothing),
            (
                "external row, external case variant",
                true,
                Some(true),
                Later::Nothing,
            ),
            (
                "external row, native case variant",
                true,
                Some(false),
                Later::Nothing,
            ),
            (
                "external row, variant turns native",
                true,
                Some(true),
                Later::VariantTurnsNative,
            ),
            (
                "external row, native variant added",
                true,
                Some(false),
                Later::VariantAdded,
            ),
        ] {
            let email = format!("Guarded-{}@example.com", config::utils::time::now_micros());
            let variant = email.to_lowercase();
            add(&one_org_user(&email, is_external, "home-org"))
                .await
                .unwrap();
            let add_variant = async || {
                if let Some(variant_external) = variant_external {
                    add(&one_org_user(&variant, variant_external, "home-org"))
                        .await
                        .unwrap();
                    org_users::add("sso-org", &variant, UserRole::Editor, "tok", None)
                        .await
                        .unwrap();
                }
            };
            if later != Later::VariantAdded {
                add_variant().await;
            }
            // The sign-in's one read; changes after it are seen only through exact spellings.
            let variants = CaseVariants::read(&email).await.unwrap();
            if later == Later::VariantAdded {
                add_variant().await;
            }
            if later == Later::VariantTurnsNative {
                users_entity::Entity::update_many()
                    .col_expr(
                        users_entity::Column::UserType,
                        Expr::value(i16::from(UserType::Internal)),
                    )
                    .filter(users_entity::Column::Email.eq(&variant))
                    .exec(infra_db::get_orm_client_rw().await)
                    .await
                    .unwrap();
            }
            let changed = while_external(&email, &variants, async {
                let _ = org_users::add("sso-org", &email, UserRole::Editor, "tok", None).await;
                let _ = org_users::update("home-org", &email, UserRole::Viewer, "tok", None).await;
            })
            .await;
            let removed = while_external(&email, &variants, async {
                let _ = org_users::remove("sso-org", &email).await;
                let _ = delete(&email).await;
            })
            .await;
            let row_left = users::find_by_email(&email)
                .await
                .unwrap()
                .is_some_and(|row| row.email == email);
            if is_external && variant_external != Some(false) && later != Later::VariantTurnsNative
            {
                assert_eq!((changed, removed), (Ok(()), Ok(())), "{name}");
                assert!(!row_left, "{name}");
            } else {
                assert_eq!(
                    (changed, removed),
                    (
                        Err(GuardBroken::AccountChanged),
                        Err(GuardBroken::AccountChanged)
                    ),
                    "{name}"
                );
                assert!(row_left, "{name}");
                assert_eq!(
                    memberships(&email).await,
                    [("home-org".to_string(), UserRole::Admin)],
                    "{name}"
                );
            }
            if variant_external.is_some() {
                assert_eq!(
                    memberships(&variant).await,
                    [
                        ("home-org".to_string(), UserRole::Admin),
                        ("sso-org".to_string(), UserRole::Editor)
                    ],
                    "{name}: the case variant is untouched"
                );
            }
            let _ = delete(&email).await;
            let _ = delete(&variant).await;
        }
    }

    // A conversion holding the users row makes a guarded write wait, then refuse once it commits.
    #[tokio::test]
    async fn a_guarded_write_waits_for_a_conversion_and_then_refuses() {
        use config::meta::user::UserType;
        use infra::table::{
            entity::users as users_entity,
            sso_write_guard::{CaseVariants, GuardBroken, while_external},
        };
        use sea_orm::{ColumnTrait, EntityTrait, QueryFilter, TransactionTrait, sea_query::Expr};

        save_orgs(&["race-org"]).await;
        let email = format!("race-{}@example.com", config::utils::time::now_micros());
        add(&one_org_user(&email, true, "race-org")).await.unwrap();
        let variants = CaseVariants::read(&email).await.unwrap();
        let conversion = infra_db::get_orm_client_rw().await.begin().await.unwrap();
        users_entity::Entity::update_many()
            .col_expr(
                users_entity::Column::UserType,
                Expr::value(i16::from(UserType::Internal)),
            )
            .filter(users_entity::Column::Email.eq(&email))
            .exec(&conversion)
            .await
            .unwrap();
        let write = tokio::spawn({
            let email = email.clone();
            async move {
                while_external(&email, &variants, async {
                    org_users::update("race-org", &email, UserRole::Viewer, "tok", None).await
                })
                .await
            }
        });
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        assert!(
            !write.is_finished(),
            "the guarded write must wait for the conversion"
        );
        conversion.commit().await.unwrap();

        let outcome = write.await.unwrap();
        assert!(
            matches!(outcome, Err(GuardBroken::AccountChanged)),
            "{outcome:?}"
        );
        assert_eq!(
            memberships(&email).await,
            [("race-org".to_string(), UserRole::Admin)]
        );
        let _ = delete(&email).await;
    }

    // `org_users_user_email_fk` keeps a membership on its row's exact spelling, so that spelling
    // finds every membership of the row, and a case-variant row's are not its.
    #[tokio::test]
    async fn find_db_user_reads_every_membership_of_its_row() {
        save_orgs(&["case-org", "other-org"]).await;
        let stored = format!("Case-{}@Example.com", config::utils::time::now_micros());
        add(&one_org_user(&stored, true, "case-org")).await.unwrap();
        assert!(
            org_users::add(
                "other-org",
                &stored.to_uppercase(),
                UserRole::Editor,
                "tok",
                None
            )
            .await
            .is_err(),
            "a membership spelled unlike every users row must not exist"
        );
        let orgs_of = |user: Option<DBUser>| {
            let user = user.unwrap();
            let orgs: Vec<_> = user.organizations.into_iter().map(|o| o.name).collect();
            (user.email, orgs)
        };
        let want = (stored.clone(), vec!["case-org".to_string()]);
        assert_eq!(
            orgs_of(find_db_user(&stored.to_uppercase()).await.unwrap()),
            want
        );
        add(&one_org_user(&stored.to_lowercase(), false, "other-org"))
            .await
            .unwrap();
        assert_eq!(orgs_of(find_db_user(&stored).await.unwrap()), want);
        let _ = delete(&stored).await;
    }

    // CI seeds test slots from a released build, so the schema can lag these migrations.
    async fn user_tables() {
        infra_db::create_table().await.unwrap();
        infra_table::migrate().await.unwrap();
        infra_table::create_user_tables().await.unwrap();
    }

    async fn save_orgs(orgs: &[&str]) {
        user_tables().await;
        for org in orgs {
            crate::organization::save_org(&Organization {
                identifier: org.to_string(),
                name: org.to_string(),
                org_type: CUSTOM.to_string(),
                service_account: None,
            })
            .await
            .unwrap();
        }
    }

    fn one_org_user(email: &str, is_external: bool, org: &str) -> DBUser {
        DBUser {
            email: email.to_string(),
            password: "pass".to_string(),
            salt: "salt".to_string(),
            first_name: String::new(),
            last_name: String::new(),
            is_external,
            organizations: vec![UserOrg {
                role: UserRole::Admin,
                name: org.to_string(),
                org_name: org.to_string(),
                token: "tok".to_string(),
                rum_token: None,
            }],
            password_ext: None,
        }
    }

    async fn memberships(email: &str) -> Vec<(String, UserRole)> {
        let mut orgs: Vec<_> = infra::table::org_users::list_orgs_of_row(email)
            .await
            .unwrap()
            .into_iter()
            .map(|org| (org.org_id, org.role))
            .collect();
        orgs.sort_by(|a, b| a.0.cmp(&b.0));
        orgs
    }

    #[tokio::test]
    async fn password_change_and_removal_end_native_sessions() {
        infra_db::create_table().await.unwrap();
        infra_table::create_user_tables().await.unwrap();
        let email = "session-revoke@example.com";
        let user = DBUser {
            email: email.to_string(),
            password: "pass".to_string(),
            salt: "salt".to_string(),
            first_name: "revoke".to_owned(),
            last_name: "".to_owned(),
            is_external: false,
            organizations: vec![],
            password_ext: None,
        };
        add(&user).await.unwrap();
        let forever = i64::MAX;
        let native = crate::session::native_session_token(email);
        let session = |id: &'static str, token: String| async move {
            crate::session::set_with_expiry(id, &token, 1, forever)
                .await
                .unwrap();
        };
        let live = |id: &'static str| async move {
            infra_table::sessions::get(id).await.unwrap().is_some()
                && common::infra::config::USER_SESSIONS.contains_key(id)
        };
        session("revoke-a", native.clone()).await;
        session("revoke-b", native.clone()).await;
        session(
            "revoke-other",
            "Native someone-else@example.com".to_string(),
        )
        .await;
        session("revoke-dex", "eyJdex.jwt.sig".to_string()).await;

        update(email, "revoke", "", "pass", None, false)
            .await
            .unwrap();
        assert!(live("revoke-a").await, "a profile edit keeps the sessions");
        update(email, "revoke", "", "pass2", None, true)
            .await
            .unwrap();
        assert!(!live("revoke-a").await && !live("revoke-b").await);
        assert!(live("revoke-other").await && live("revoke-dex").await);

        session("revoke-c", native).await;
        delete(email).await.unwrap();
        assert!(
            !live("revoke-c").await,
            "removing the user ends its sessions"
        );
        assert!(live("revoke-other").await);
    }

    // A delete holds the email's lock from its tombstone to its binding cleanup: a failed step
    // leaves the row bound or the tombstone, and no sign-in or sweep loses another account's pair.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_user_delete_keeps_the_bindings_until_the_row_is_gone() {
        use crate::{
            sso_binding::{
                BindMethod, Binding, BindingState, EmailGuard, Identity, SubjectKind, WriteOutcome,
            },
            sso_lock::{LockKey, serialized},
        };

        fn pair(email: &str, account: &str, subject: &str) -> Binding {
            Binding {
                identity: Identity {
                    issuer: "dex:x#google".into(),
                    connector_id: "google".into(),
                    subject: format!("{email}-{subject}"),
                },
                email: email.to_string(),
                state: BindingState::Bound,
                subject_kind: SubjectKind::Upstream,
                bind_method: BindMethod::SignUp,
                remap_from: None,
                account_id: Some(account.to_string()),
                sign_up_token: None,
                account_key: None,
                row_region: None,
                rows: Default::default(),
                first: false,
                moved_to: None,
                retired_at: None,
                created_at: 1,
                updated_at: 1,
            }
        }
        async fn bind(pair: Binding) -> anyhow::Result<()> {
            let keys = [LockKey::Email(&pair.email)];
            let commit = crate::sso_binding::commit(&pair, None, EmailGuard::Latest);
            match serialized(&keys, commit).await? {
                WriteOutcome::Written => Ok(()),
                other => anyhow::bail!("binding of {} not written: {other:?}", pair.email),
            }
        }
        fn record(email: &str) -> infra_table::users::UserRecord {
            infra_table::users::UserRecord {
                email: email.to_string(),
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                is_root: false,
                password_ext: None,
                user_type: config::meta::user::UserType::External,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            }
        }
        fn hook<F>(email: &str, stage: Stage, run: F)
        where
            F: Future<Output = anyhow::Result<()>> + Send + 'static,
        {
            let run: StageHook = Box::new(move || Box::pin(run));
            let mut hooks = STAGE_HOOKS.lock().unwrap_or_else(PoisonError::into_inner);
            hooks.insert((email.to_string(), stage), run);
        }
        // Whether a writer under the email's lock finds the row gone or still bound.
        async fn sees_bound_or_gone(email: String) -> bool {
            let keys = [LockKey::Email(&email)];
            let read = serialized(&keys, async {
                let row = infra_table::users::find_row_primary(&email).await?;
                let (snapshot, _) = crate::sso_binding::load_snapshot(&email).await?;
                Ok(row.is_none_or(|row| {
                    !snapshot.bindings.is_empty() || snapshot.was_bound(Some(&row.id))
                }))
            });
            read.await.unwrap()
        }

        infra_db::create_table().await.unwrap();
        infra_table::create_user_tables().await.unwrap();
        let rows = [
            "fails before the row goes",
            "a sign-in during the delete",
            "a sign-up during the delete",
            "re-created before the sweep",
            "inside the email's lock",
            "replicating, crashes after the commit",
        ];
        let mut failed = Vec::new();
        for row in rows {
            let email = format!("del-{}@x.io", config::utils::time::now_micros());
            let old = config::ider::ksuid();
            infra_table::users::add_new(record(&email), Some(old.clone()))
                .await
                .unwrap();
            bind(pair(&email, &old, "old")).await.unwrap();
            let old_key = crate::sso_binding::load(&email).await.unwrap().account_key;
            let new = config::ider::ksuid();
            let new_pair = pair(&email, &new, "new");
            let raced: Arc<Mutex<Option<tokio::task::JoinHandle<bool>>>> = Arc::default();
            let (spawned, mail) = (Arc::clone(&raced), email.clone());
            let wait = std::time::Duration::from_millis(500);
            match row {
                "fails before the row goes" => {
                    hook(&email, Stage::Noted, async { anyhow::bail!("crashed") })
                }
                "a sign-in during the delete" => hook(&email, Stage::Noted, async move {
                    let reader = tokio::spawn(sees_bound_or_gone(mail));
                    tokio::time::sleep(wait).await;
                    *spawned.lock().unwrap_or_else(PoisonError::into_inner) = Some(reader);
                    Ok(())
                }),
                "a sign-up during the delete" => {
                    let (pair, account) = (new_pair.clone(), new.clone());
                    hook(&email, Stage::RowGone, async move {
                        infra_table::users::add_new(record(&mail), Some(account)).await?;
                        let signer = tokio::spawn(async move { bind(pair).await.is_ok() });
                        tokio::time::sleep(wait).await;
                        *spawned.lock().unwrap_or_else(PoisonError::into_inner) = Some(signer);
                        Ok(())
                    })
                }
                "re-created before the sweep" | "replicating, crashes after the commit" => {
                    hook(&email, Stage::RowGone, async { anyhow::bail!("crashed") })
                }
                _ => {}
            }
            let started = config::utils::time::now_micros();
            let deleted = match row {
                "inside the email's lock" => {
                    let keys = [LockKey::Email(&email)];
                    serialized(&keys, delete(&email)).await
                }
                "replicating, crashes after the commit" => {
                    crate::sso_outbox::replicating(delete(&email)).await
                }
                _ => delete(&email).await,
            }
            .and_then(|deleted| deleted.notified);
            STAGE_HOOKS
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .retain(|(mail, _), _| *mail != email);
            let spawned = raced.lock().unwrap_or_else(PoisonError::into_inner).take();
            let raced_ok = match spawned {
                Some(task) => task.await.unwrap(),
                None => true,
            };
            let left = infra_table::users::find_row_primary(&email).await.unwrap();
            let kept = |pair: Binding| async move {
                let found = crate::sso_binding::get_pair(&pair.identity).await.unwrap();
                found.is_some()
            };
            let ok = match row {
                "fails before the row goes" => {
                    deleted.is_err() && left.is_some() && kept(pair(&email, &old, "old")).await
                }
                "a sign-in during the delete" => deleted.is_ok() && raced_ok,
                "a sign-up during the delete" => {
                    deleted.is_ok() && raced_ok && kept(new_pair).await
                }
                "re-created before the sweep" => {
                    infra_table::users::add_new(record(&email), Some(new))
                        .await
                        .unwrap();
                    bind(new_pair.clone()).await.unwrap();
                    let after = crate::sso_outbox::RESEND_AFTER.as_micros() + 1_000_000;
                    let due = config::utils::time::now_micros() + i64::try_from(after).unwrap();
                    crate::sso_outbox::sweep(due).await;
                    let key = crate::sso_binding::email_key(&email);
                    let stored = infra::db::get_db().await.get(&key).await.unwrap();
                    let record: serde_json::Value = serde_json::from_slice(&stored).unwrap();
                    let names = |field: &str, want: &str| {
                        record[field]
                            .as_array()
                            .is_some_and(|listed| listed.iter().any(|v| v == want))
                    };
                    // The old account's tombstone, by its row and key, though a new row exists.
                    deleted.is_err()
                        && kept(new_pair).await
                        && !kept(pair(&email, &old, "old")).await
                        && names("deleted_accounts", &old)
                        && old_key.is_some_and(|k| names("deleted_keys", &k))
                }
                // The entry committed with the in-transaction cut-off, and the sweep sends that.
                "replicating, crashes after the commit" => {
                    use infra::mcp_oauth::policy::{
                        CONSENT_DURING_DELETE_MICROS, user_cut_off_key,
                    };

                    use crate::sso_outbox::{Replica, queued_for};
                    let key = user_cut_off_key(&email).unwrap();
                    let stored = infra::db::get_db().await.get(&key).await.unwrap();
                    let value: serde_json::Value = serde_json::from_slice(&stored).unwrap();
                    let queued = queued_for(&key).await;
                    let sent: Arc<Mutex<Vec<Replica>>> = Arc::default();
                    let after = crate::sso_outbox::RESEND_AFTER.as_micros() + 1_000_000;
                    let due = config::utils::time::now_micros() + i64::try_from(after).unwrap();
                    crate::sso_outbox::sweep_with(due, |replica| {
                        let sent = Arc::clone(&sent);
                        async move {
                            sent.lock()
                                .unwrap_or_else(PoisonError::into_inner)
                                .push(replica);
                            Ok(())
                        }
                    })
                    .await;
                    let resent = sent
                        .lock()
                        .unwrap_or_else(PoisonError::into_inner)
                        .contains(&Replica::Put(key.clone(), stored));
                    deleted.is_err()
                        && left.is_none()
                        && queued == 1
                        && value["at"].as_i64() >= Some(started + CONSENT_DURING_DELETE_MICROS)
                        && resent
                        && queued_for(&key).await == 0
                }
                _ => deleted.is_ok() && left.is_none(),
            };
            let _ = infra_table::users::remove_with_memberships(&email).await;
            if !ok {
                failed.push(row);
            }
        }
        assert!(failed.is_empty(), "rows failed: {failed:?}");
    }
}
