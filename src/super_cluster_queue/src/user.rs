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

use bytes::Bytes;
use config::{meta::user::DBUser, utils::json};
use infra::{
    db::put_into_db_coordinator,
    errors::{Error, Result},
    table::{
        org_users,
        users::{self, UserRecord, UserUpdate},
    },
};
use o2_enterprise::enterprise::super_cluster::queue::{Message, MessageType};

pub(crate) async fn process(msg: Message) -> Result<()> {
    match msg.message_type {
        MessageType::UserAdd => {
            add(msg).await?;
        }
        MessageType::UserUpdate => {
            update(msg).await?;
        }
        MessageType::UserDelete => {
            delete(msg).await?;
        }
        _ => {
            log::error!(
                "[SUPER_CLUSTER:DB] Invalid message: type: {:?}, key: {}",
                msg.message_type,
                msg.key
            );
            return Err(Error::Message("Invalid message type".to_string()));
        }
    }
    Ok(())
}

async fn add(msg: Message) -> Result<()> {
    let db_user: DBUser = json::from_slice(&msg.value.unwrap())?;
    let user = UserRecord::from(&db_user);
    if let Err(e) = users::add(user.clone()).await {
        log::error!(
            "[SUPER_CLUSTER:sync] Failed to add user: {}, error: {}",
            user.email,
            e
        );
        return Err(e);
    }
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::support_session::user_added(&user.email).await;
    let _ = put_into_db_coordinator(&msg.key, Bytes::new(), true, None).await;
    // The origin's sign-up pairs can land before this row, cached with no row id until reloaded.
    if let Err(e) = db::sso_binding::account_created(&user.email).await {
        log::error!(
            "[SUPER_CLUSTER:sync] Failed to refresh the SSO bindings of {}: {e}",
            user.email
        );
    }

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
        let key = format!("/org_users/single/{}/{}", org.name, user.email);
        let _ = put_into_db_coordinator(&key, Bytes::new(), true, None).await;
    }
    Ok(())
}

async fn update(msg: Message) -> Result<()> {
    let user: UserUpdate = json::from_slice(&msg.value.unwrap())?;
    // The originating cluster already decided this was a password change; replaying it as one here
    // keeps the rotation clock and the reset flag consistent, instead of leaving this cluster
    // holding the new password with the old deadline.
    let written = if user.password_changed {
        // Sessions are region-local, so each region ends its own with the password write.
        let token = db::session::native_session_token(&user.email);
        users::update_ending_sessions(&user, &token).await
    } else {
        users::update(
            &user.email,
            &user.first_name,
            &user.last_name,
            &user.password,
            user.password_ext.clone(),
            false,
        )
        .await
        .map(|_| Vec::new())
    };
    let ended = written.inspect_err(|e| {
        log::error!(
            "[SUPER_CLUSTER:sync] Failed to update user: {}, error: {}",
            user.email,
            e
        );
    })?;
    let evicted = evict_ended_sessions(&user.email, &ended).await;
    let _ = put_into_db_coordinator(&msg.key, Bytes::new(), true, None).await;
    evicted
}

async fn delete(msg: Message) -> Result<()> {
    let keys = msg.key.split('/').collect::<Vec<_>>();
    if keys.len() != 3 {
        log::error!(
            "[SUPER_CLUSTER:sync] Invalid key: {}, expected 3 parts, got {}",
            msg.key,
            keys.len()
        );
        return Err(Error::Message("Invalid key".to_string()));
    }
    let email = keys[2];
    if let Err(e) = org_users::remove_by_user(email).await {
        log::error!("[SUPER_CLUSTER:sync] Failed to delete user: {email}, error: {e}");
        return Err(e);
    }
    crate::org_user::forget_grants(None, email).await;
    let token = db::session::native_session_token(email);
    let ended = users::remove_ending_sessions(email, false, &token)
        .await
        .inspect_err(|e| {
            log::error!("[SUPER_CLUSTER:sync] Failed to delete user: {email}, error: {e}");
        })?;
    let evicted = evict_ended_sessions(email, &ended).await;
    // A tombstone written here could land after a re-created account's first write.
    if let Err(e) = db::sso_binding::refresh(email).await {
        log::error!("[SUPER_CLUSTER:sync] Failed to refresh the SSO bindings of {email}: {e}");
        return Err(Error::Message(e.to_string()));
    }
    evicted
}

/// The rows are gone with the user write; a failed eviction is returned so the queue retries it.
async fn evict_ended_sessions(email: &str, ended: &[String]) -> Result<()> {
    db::user::evict_ended_sessions(email, ended)
        .await
        .map_err(|e| {
            log::error!("[SUPER_CLUSTER:sync] Failed to evict the sessions of {email}: {e}");
            Error::Message(e.to_string())
        })
}

#[cfg(test)]
mod tests {
    use db::sso_binding::{
        BindMethod, Binding, BindingState, EmailGuard, Identity, SubjectKind, WriteOutcome,
    };

    use super::*;

    // SC-session: another region's sign-up pair lands before its replicated users row, so the row
    // must reload the bindings, or every request here reads no account and is refused.
    #[tokio::test]
    async fn a_replicated_user_row_names_the_account_its_bindings_count_for() {
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let email = format!("sc-{}@x.io", config::utils::time::now_micros());
        let pair = Binding {
            identity: Identity {
                issuer: "dex:x#corp".into(),
                connector_id: "corp".into(),
                subject: email.clone(),
            },
            email: email.clone(),
            state: BindingState::Bound,
            subject_kind: SubjectKind::Upstream,
            bind_method: BindMethod::SignUp,
            remap_from: None,
            account_id: Some("r1-row".into()),
            sign_up_token: None,
            account_key: Some(db::sso_binding::derive_account_key(&email, &[])),
            row_region: Some("r1".into()),
            rows: Default::default(),
            first: true,
            moved_to: None,
            retired_at: None,
            created_at: 1,
            updated_at: 1,
        };
        let written = db::sso_binding::commit(&pair, None, EmailGuard::Latest).await;
        assert_eq!(written.unwrap(), WriteOutcome::Written);
        let before = db::sso_binding::cached(&email).unwrap();
        assert_eq!(before.account_id, None, "no row here yet");

        let user = DBUser {
            email: email.clone(),
            first_name: String::new(),
            last_name: String::new(),
            password: String::new(),
            salt: String::new(),
            organizations: vec![],
            is_external: true,
            password_ext: None,
        };
        let value = Bytes::from(json::to_vec(&user).unwrap());
        let key = format!("/user/{email}");
        process(Message::new(
            key,
            Some(value),
            None,
            true,
            MessageType::UserAdd,
        ))
        .await
        .unwrap();
        let row = users::get_id_by_email(&email).await.unwrap().unwrap();
        let after = db::sso_binding::cached(&email).unwrap();
        assert_eq!(after.account_id.as_deref(), Some(row.as_str()), "the row");
        let bound = after
            .bindings
            .iter()
            .any(|b| b.state == BindingState::Bound && after.counts(b, &row));
        assert!(
            bound,
            "the other region's pair counts for this region's row"
        );
    }
}
