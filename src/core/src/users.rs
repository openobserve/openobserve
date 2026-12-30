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

use std::io::Error;
#[cfg(feature = "enterprise")]
use std::time::{Duration, Instant};

use axum::{
    Json, http,
    response::{IntoResponse, Response},
};
#[cfg(feature = "enterprise")]
use common::infra::config::USER_ROLES_CACHE;
#[cfg(feature = "cloud")]
use common::meta::user::{InviteStatus, UserInvite, UserInviteList};
#[cfg(feature = "enterprise")]
use config::meta::ratelimit::CachedUserRoles;
use config::{
    DEFAULT_ORG, META_ORG_ID, ider,
    meta::user::{DBUser, User, UserOrg, UserRole},
    utils::rand::generate_random_string,
};
use db::{self, user::is_root_user};
use hashbrown::HashMap;
use infra::table::org_users::OrgUserRecord;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::{password_policy, support_session::meta_change_refused};
#[cfg(feature = "enterprise")]
use o2_openfga::{
    authorizer::authz::delete_service_account_from_org, config::get_config as get_openfga_config,
};

use super::db::org_users::get_cached_user_org;
#[cfg(feature = "enterprise")]
use crate::ofga::deferred::{grant_membership, run_or_defer};
use crate::{
    auth::{get_hash, get_role, is_valid_email},
    common::{
        infra::config::{ORG_USERS, ROOT_USER, USERS_RUM_TOKEN},
        meta::{
            http::HttpResponse as MetaHttpResponse,
            organization::OrgRoleMapping,
            service_account::ServiceAccountCreateResponse,
            user::{
                EXISTING_SSO_ACCOUNT_ADDED, ExistingSsoAccountAdded, UpdateUser, UserList,
                UserOrgRole, UserRequest, UserResponse, UserRoleRequest, UserUpdateMode,
                builtin_role,
            },
        },
    },
    organization,
};

#[cfg(feature = "cloud")]
const MEMBER_ROLE_REFUSED: &str = "A member's role can be Admin, Editor, Viewer or User. Service accounts are managed under Service Accounts";
#[cfg(feature = "cloud")]
const NEW_SERVICE_ACCOUNT_DOMAIN: &str = "@sa.internal";
#[cfg(feature = "cloud")]
const SYSTEM_IDENTITY_DOMAIN: &str = "openobserve.internal";
const MCP_CUT_OFF_REFUSED: &str =
    "The user was not removed because their MCP access could not be revoked. Try again";
pub const ROOT_ROLE_REFUSED: &str = "Root user role cannot be updated";
pub const SRE_AGENT_ROLE_REFUSED: &str = "SRE Agent role cannot be assigned via API";

/// The account kind a removal endpoint acts on; any other membership answers as not found.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RemovalTarget {
    User,
    ServiceAccount,
    Any,
}

impl RemovalTarget {
    fn matches(self, role: &UserRole) -> bool {
        match self {
            Self::User => !role.is_service_account(),
            Self::ServiceAccount => role.is_service_account(),
            Self::Any => true,
        }
    }
}

/// What removing a user's last membership does to their users row.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LastMembership {
    DeletesUser,
    /// The row stays, so an SSO sign-in that removes its own user goes on as the same account.
    KeepsUser,
}

/// An account that already exists, as the cloud service-account check sees it.
#[cfg(feature = "cloud")]
struct ExistingAccount {
    is_sso: bool,
    memberships: Vec<(String, UserRole)>,
}

/// Whether a role request changes the stored roles; an unreadable custom-role assignment counts.
#[cfg(feature = "enterprise")]
async fn role_request_changes(
    org_id: &str,
    email: &str,
    stored: &UserRole,
    requested: &UserOrgRole,
) -> bool {
    if requested.base_role.ne(stored) {
        return true;
    }
    let Some(custom) = requested.custom_role.as_deref() else {
        return false;
    };
    o2_openfga::authorizer::roles::get_roles_for_org_user(org_id, email)
        .await
        .ok()
        .is_none_or(|existing| custom_roles_differ(custom, &existing))
}

/// True when `requested` is not the same set of custom roles as `current`.
#[cfg(feature = "enterprise")]
fn custom_roles_differ(requested: &[String], current: &[String]) -> bool {
    let requested: std::collections::HashSet<&String> = requested.iter().collect();
    requested != current.iter().collect()
}

/// The OpenFGA org relations (old, new) for a base-role change, or None when OpenFGA sees no
/// change. [pure]
#[cfg(feature = "enterprise")]
fn openfga_role_swap(old: &UserRole, new: &UserRole) -> Option<(String, String)> {
    let relation = |role: &UserRole| {
        if role.eq(&UserRole::User) || role.is_service_account() {
            "allowed_user".to_string()
        } else {
            role.to_string()
        }
    };
    let (old, new) = (relation(old), relation(new));
    (old != new).then_some((old, new))
}

/// Adding a user whose email already signs in with SSO says so, however the admin added it.
fn existing_sso_account_added() -> Response {
    MetaHttpResponse::json(ExistingSsoAccountAdded {
        code: 200,
        message: EXISTING_SSO_ACCOUNT_ADDED.to_string(),
        existing_sso_account: true,
    })
}

/// The refusal for a parsed base role the API never assigns.
fn base_role_refusal(base_role: &UserRole, is_email_root: bool) -> Option<&'static str> {
    match base_role {
        UserRole::Root if !is_email_root => Some(ROOT_ROLE_REFUSED),
        UserRole::SreAgent => Some(SRE_AGENT_ROLE_REFUSED),
        _ => None,
    }
}

/// Whether the caller may edit the target record; passwords and lockouts still require admin.
fn can_update_user(
    update_mode: &UserUpdateMode,
    target_role: &UserRole,
    is_admin_caller: bool,
    rbac_on: bool,
) -> bool {
    match update_mode {
        UserUpdateMode::CliUpdate => true,
        UserUpdateMode::SelfUpdate => !target_role.is_service_account(),
        UserUpdateMode::OtherUpdate => is_admin_caller || rbac_on,
    }
}

fn redact_token(token: &str) -> String {
    if token.is_empty() {
        return String::new();
    }
    if token.len() < 4 {
        // For tokens shorter than 4 chars, mask completely
        "*".repeat(12)
    } else {
        // For tokens 4+ chars, show first 4 chars + asterisks
        format!("{}{}", &token[..4], "*".repeat(8))
    }
}

pub async fn post_user(
    org_id: &str,
    mut usr_req: UserRequest,
    initiator_id: &str,
) -> Result<Response, Error> {
    if !is_valid_email(&usr_req.email) {
        return Ok(MetaHttpResponse::bad_request("Invalid email"));
    }
    usr_req.email = usr_req.email.to_lowercase();
    if let Some(_custom_roles) = &usr_req.role.custom_role {
        #[cfg(not(feature = "enterprise"))]
        return Ok(MetaHttpResponse::bad_request("Custom roles not allowed"));
        #[cfg(feature = "enterprise")]
        if !get_openfga_config().enabled {
            return Ok(MetaHttpResponse::bad_request("Custom roles not allowed"));
        } else {
            match o2_openfga::authorizer::roles::get_all_roles(org_id, None).await {
                Ok(res) => {
                    for custom_role in _custom_roles {
                        if !res.contains(custom_role) {
                            return Ok(MetaHttpResponse::bad_request("Custom role not found"));
                        }
                    }
                }
                Err(e) => {
                    log::error!("Error fetching custom roles during post user: {e}");
                    return Ok(MetaHttpResponse::bad_request("Custom role not found"));
                }
            }
        }
    }

    #[cfg(feature = "enterprise")]
    if !matches!(
        usr_req.role.base_role,
        UserRole::Admin | UserRole::ServiceAccount
    ) && !get_openfga_config().enabled
    {
        return Ok(MetaHttpResponse::bad_request(
            "Non-admin roles require open-fga enabled",
        ));
    }

    let is_allowed = if is_root_user(initiator_id) {
        true
    } else {
        let initiator_user = db::user::get(Some(org_id), initiator_id).await;
        let Ok(initiator_user) = initiator_user else {
            return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
        };
        let Some(initiator_user) = initiator_user else {
            return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
        };
        initiator_user.role.eq(&UserRole::Admin)
    };

    // OpenFGA lets a custom role create members, but `_meta` membership is staff access.
    #[cfg(feature = "enterprise")]
    if meta_change_refused(org_id, initiator_id, Some(&usr_req.role.base_role)).await {
        return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
    }
    #[cfg(feature = "enterprise")]
    let is_allowed = if get_openfga_config().enabled {
        // Permission already checked through RBAC
        true
    } else {
        is_allowed
    };

    // At most one Root user may ever exist. Creating a Root account is only permitted
    // during initial bootstrap (when no Root user exists yet). Without this guard, an
    // Admin who passes the `is_allowed` check above could elevate themselves by creating
    // a second Root account whose credentials they control.
    if usr_req.role.base_role.eq(&UserRole::Root) && db::user::root_user_exists().await {
        return Ok(MetaHttpResponse::forbidden(
            "A Root user already exists; only one Root user is permitted",
        ));
    }

    if is_allowed {
        let existing_user = if is_root_user(&usr_req.email) {
            db::user::get(None, &usr_req.email).await
        } else {
            db::user::get(Some(org_id), &usr_req.email).await
        };
        if existing_user.is_err() {
            if !usr_req.is_external
                && usr_req.role.base_role.ne(&UserRole::ServiceAccount)
                && usr_req.password.is_empty()
            {
                return Ok(MetaHttpResponse::bad_request(
                    "Password required to create new user",
                ));
            }
            // An external row created without a password stores none, so no password matches it.
            let (password, salt, password_ext) =
                if usr_req.is_external && usr_req.password.is_empty() {
                    Default::default()
                } else {
                    let salt = ider::ksuid();
                    let password = get_hash(&usr_req.password, &salt);
                    let ext = get_hash(&usr_req.password, &config::get_ext_auth_salt());
                    (password, salt, ext)
                };
            let token = generate_random_string(16);
            let token_for_response = token.clone();
            let rum_token = format!("rum{}", generate_random_string(16));
            let org_id = org_id.replace(' ', "_");
            let user = usr_req.to_new_dbuser(
                password,
                salt,
                org_id.clone(),
                token,
                rum_token,
                usr_req.is_external,
                password_ext,
            );

            // The insert keeps a row that already exists, so an SSO account gains the membership.
            let existing_sso = db::user::get_user_by_email(&usr_req.email)
                .await
                .is_some_and(|user| user.is_external);
            if db::user::add(&user).await.is_err() {
                return Ok(MetaHttpResponse::internal_error("Failed to save user"));
            }
            // Update OFGA
            #[cfg(feature = "enterprise")]
            {
                use o2_openfga::authorizer::authz::{
                    get_add_user_to_org_tuples, get_service_account_creation_tuple,
                    get_user_crole_tuple, update_tuples,
                };
                if get_openfga_config().enabled {
                    let mut tuples = vec![];
                    let org_id = org_id.replace(' ', "_");
                    get_add_user_to_org_tuples(
                        &org_id,
                        &usr_req.email,
                        &usr_req.role.base_role.to_string(),
                        &mut tuples,
                    );
                    if usr_req.role.base_role.eq(&UserRole::ServiceAccount) {
                        get_service_account_creation_tuple(&org_id, &usr_req.email, &mut tuples);
                    }
                    if let Some(custom_roles) = usr_req.role.custom_role {
                        custom_roles.iter().for_each(|crole| {
                            tuples.push(get_user_crole_tuple(&org_id, crole, &usr_req.email));
                        });
                    }
                    match update_tuples(tuples, vec![]).await {
                        Ok(_) => {
                            log::info!("User saved successfully in openfga");
                        }
                        Err(e) => {
                            log::error!("Error creating user in openfga: {e}");
                        }
                    }
                }
            }
            if usr_req.role.base_role == UserRole::ServiceAccount {
                Ok(MetaHttpResponse::json(ServiceAccountCreateResponse {
                    code: 200,
                    message: "User saved successfully".to_string(),
                    token: token_for_response,
                    user: usr_req.email.clone(),
                }))
            } else if existing_sso {
                Ok(existing_sso_account_added())
            } else {
                Ok(MetaHttpResponse::ok("User saved successfully"))
            }
        } else {
            Ok(MetaHttpResponse::bad_request("User already exists"))
        }
    } else {
        Ok(MetaHttpResponse::forbidden("Not Allowed"))
    }
}

/// `id` fixes the new row's id; SSO sign-ups only.
pub async fn create_new_user(mut db_user: DBUser, id: Option<String>) -> Result<(), anyhow::Error> {
    if db_user.password.is_empty() {
        let salt = ider::ksuid();
        let generated_pass = generate_random_string(8);
        let password = get_hash(&generated_pass, &salt);
        db_user.password = password;
        db_user.salt = salt;
    }
    for org in &mut db_user.organizations {
        if org.token.is_empty() {
            let token = generate_random_string(16);
            org.token = token;
        };
        if org.rum_token.is_none() {
            let rum_token = format!("rum{}", generate_random_string(16));
            org.rum_token = Some(rum_token);
        };
    }
    // SSO provisioning is the only caller: a row that appeared after its check must not gain
    // memberships.
    db::user::add_new(&db_user, id).await?;
    Ok(())
}

/// Refuses Root or SreAgent, named or applied as the default role for an unknown name. Root's own
/// record skips the Root check: the OSS build re-sends its Root role on every update.
pub fn api_role_refusal(role: &UserRoleRequest, is_email_root: bool) -> Option<&'static str> {
    [
        builtin_role(&role.role),
        Some(UserOrgRole::from(role).base_role),
    ]
    .into_iter()
    .flatten()
    .find_map(|base_role| base_role_refusal(&base_role, is_email_root))
}

pub async fn update_user(
    org_id: &str,
    email: &str,
    update_mode: UserUpdateMode,
    initiator_id: &str,
    mut user: UpdateUser,
) -> Result<Response, Error> {
    let mut allow_password_update = false;
    #[cfg(feature = "cloud")]
    let is_cloud = true;
    #[cfg(not(feature = "cloud"))]
    let is_cloud = false;
    if !is_valid_email(email) {
        return Ok(MetaHttpResponse::bad_request("Invalid email"));
    }
    let is_email_root = is_root_user(email);

    #[cfg(not(feature = "enterprise"))]
    if is_email_root {
        user.role = Some(common::meta::user::UserRoleRequest {
            role: UserRole::Root.to_string(),
            custom: None,
        });
    }
    user.role = user.role.clone();

    // Only root user can update root user
    if is_email_root && !update_mode.is_self_update() && !update_mode.is_cli_update() {
        return Ok(MetaHttpResponse::bad_request("Root user cannot be updated"));
    }

    if let Some(msg) = user
        .role
        .as_ref()
        .and_then(|role| api_role_refusal(role, is_email_root))
    {
        return Ok(MetaHttpResponse::bad_request(msg));
    }

    let existing_user = if is_email_root {
        db::user::get(None, email).await
    } else {
        db::user::get(Some(org_id), email).await
    };

    let mut old_role = None;
    let mut new_role = None;
    let password_ext_salt = &config::get_ext_auth_salt();

    let Ok(existing_user) = existing_user else {
        return Ok(MetaHttpResponse::not_found("User not found"));
    };

    let mut new_user;
    let mut is_updated = false;
    let mut password_changed = false;
    let mut is_org_updated = false;
    let mut message = "";
    #[cfg(feature = "enterprise")]
    let mut custom_roles = vec![];
    #[cfg(feature = "enterprise")]
    let mut custom_roles_need_change = false;

    let Some(local_user) = existing_user else {
        return Ok(MetaHttpResponse::not_found("User not found"));
    };

    #[cfg(not(feature = "cloud"))]
    if local_user.is_external {
        return Ok(MetaHttpResponse::bad_request(
            "Updates not allowed with external users, please update with source system",
        ));
    }
    if !update_mode.is_self_update() {
        if is_root_user(initiator_id) {
            allow_password_update = true
        } else {
            let initiating_user = match db::user::get(Some(org_id), initiator_id).await {
                Ok(Some(u)) => u,
                Ok(None) => {
                    return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
                }
                Err(e) => {
                    log::error!("Error fetching initiating user {initiator_id}: {e}");
                    return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
                }
            };
            if (local_user.role.eq(&UserRole::Root) && initiating_user.role.eq(&UserRole::Root))
                || (!local_user.role.eq(&UserRole::Root)
                    && (initiating_user.role.eq(&UserRole::Admin)
                        || initiating_user.role.eq(&UserRole::Root)))
            {
                allow_password_update = true
            }
        }
    }

    if local_user.role.eq(&UserRole::Root)
        && !update_mode.is_self_update()
        && !update_mode.is_cli_update()
    {
        return Ok(MetaHttpResponse::bad_request(
            "Only root user can update its details",
        ));
    }

    if !can_update_user(
        &update_mode,
        &local_user.role,
        allow_password_update,
        crate::authz::rbac_on(),
    ) {
        return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
    }

    // Clearing a lockout hands the account back its remaining guesses, so it answers to the same
    // gate as replacing the password outright: root, or an administrator of this org. Never the
    // locked-out user themselves, which `allow_password_update` already excludes by staying false
    // on a self-update.
    #[cfg(feature = "enterprise")]
    let remove_lockout = user.remove_lockout;
    // The request field stays on the OSS wire so a mixed fleet agrees on the shape; without the
    // lockout there is simply nothing to clear.
    #[cfg(not(feature = "enterprise"))]
    let remove_lockout = false;
    if remove_lockout && !allow_password_update {
        return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
    }

    new_user = local_user.clone();
    if update_mode.is_self_update()
        && let Some(old_pass) = &user.old_password
        && let Some(new_pass) = &user.new_password
    {
        if local_user
            .password
            .eq(&get_hash(old_pass, &local_user.salt))
        {
            // Validated here, not only at the HTTP layer: this is the single funnel
            // every password change passes through, and clearing the reset flag below
            // must never happen for a password the current policy would reject.
            if let Err(msg) = db::password_policy::validate_password(new_pass).await {
                return Ok(MetaHttpResponse::bad_request(msg));
            }
            let new_hash = get_hash(new_pass, &local_user.salt);
            #[cfg(feature = "enterprise")]
            if let Err(msg) = password_policy::history::check_reuse_and_record(
                email,
                &new_hash,
                &local_user.password,
                &db::password_policy::get_effective_policy().await,
            )
            .await
            {
                return Ok(MetaHttpResponse::bad_request(msg));
            }
            new_user.password = new_hash;
            new_user.password_ext = Some(get_hash(new_pass, password_ext_salt));
            log::info!("Password self updated for user: {email}");
            is_updated = true;
            password_changed = true;
        } else {
            message = "Existing/old password mismatch, please provide valid existing password";
            return Ok(MetaHttpResponse::bad_request(message));
        }
    } else if update_mode.is_self_update()
        && user.new_password.is_some()
        && user.old_password.is_none()
    {
        message = "Please provide existing password";
    } else if !update_mode.is_self_update()
        && allow_password_update
        && !local_user.is_external
        && let Some(new_pass) = user.new_password
    {
        if let Err(msg) = db::password_policy::validate_password(&new_pass).await {
            return Ok(MetaHttpResponse::bad_request(msg));
        }
        let new_hash = get_hash(&new_pass, &local_user.salt);
        #[cfg(feature = "enterprise")]
        if let Err(msg) = password_policy::history::check_reuse_and_record(
            email,
            &new_hash,
            &local_user.password,
            &db::password_policy::get_effective_policy().await,
        )
        .await
        {
            return Ok(MetaHttpResponse::bad_request(msg));
        }
        new_user.password = new_hash;
        new_user.password_ext = Some(get_hash(&new_pass, password_ext_salt));
        log::info!("Password by root updated for user: {email}");

        is_updated = true;
        password_changed = true;
    } else if user.new_password.is_some() {
        message = "You are not authorised to change the password";
    }
    if let Some(first_name) = user.first_name
        && !local_user.is_external
    {
        new_user.first_name = first_name;
        is_updated = true;
    }
    if let Some(last_name) = user.last_name
        && !local_user.is_external
    {
        new_user.last_name = last_name;
        is_updated = true;
    }
    if let Some(role) = user.role
        && (!local_user.is_external || is_cloud)
        && (!update_mode.is_self_update()
            || (local_user.role.eq(&UserRole::Admin)
                            // Editor can update other's roles, but viewer can update only self
                            || local_user.role.eq(&UserRole::Editor)
                            || local_user.role.eq(&UserRole::Viewer)
                            || local_user.role.eq(&UserRole::Root)))
    // if the User Role is Root, we do not change the Role
    // Admins Role can still be mutable.
    {
        let new_org_role = UserOrgRole::from(&role);
        // The edit form resends the stored role with every name change.
        #[cfg(feature = "enterprise")]
        if meta_change_refused(org_id, initiator_id, None).await
            && role_request_changes(org_id, email, &local_user.role, &new_org_role).await
        {
            return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
        }
        #[cfg(feature = "cloud")]
        if !is_allowed_role_change(&local_user.role, &new_org_role.base_role) {
            return Ok(MetaHttpResponse::bad_request(MEMBER_ROLE_REFUSED));
        }
        old_role = Some(new_user.role);
        new_user.role = new_org_role.base_role;
        new_role = Some(new_user.role.clone());
        if local_user.role.eq(&UserRole::Root) && new_user.role.ne(&UserRole::Root) {
            message = "Root user role cannot be changed";
        } else if update_mode.is_self_update() && local_user.role < new_user.role {
            message = "Self role cannot be upgraded";
        } else {
            is_org_updated |= local_user.role.ne(&new_user.role);
            #[cfg(feature = "enterprise")]
            if let Some(cr) = new_org_role.custom_role {
                // Only an admin grants custom roles; a self-update may resend its own unchanged.
                if update_mode.is_self_update()
                    && !matches!(local_user.role, UserRole::Admin | UserRole::Root)
                    // An unreadable assignment counts as a change, so the self-update is refused.
                    && o2_openfga::authorizer::roles::get_roles_for_org_user(org_id, email)
                        .await
                        .inspect_err(|e| {
                            log::error!("Error reading custom roles for {email} in {org_id}: {e}")
                        })
                        .ok()
                        .is_none_or(|existing| custom_roles_differ(&cr, &existing))
                {
                    message = "Self custom roles cannot be changed";
                } else {
                    custom_roles_need_change = true;
                    custom_roles.extend(cr);
                    is_org_updated = true;
                }
            }
        }
    }
    // Token replacement is a privileged operation — only allow if the
    // initiator is updating their own token OR has password-update rights
    // (i.e. Root or Admin updating a non-root user).
    if let Some(token) = user.token
        && (update_mode.is_self_update() || allow_password_update)
    {
        new_user.token = token;
        is_org_updated = true;
    }

    if !message.is_empty() {
        return Ok(MetaHttpResponse::bad_request(message));
    }

    if !is_updated && !is_org_updated && !remove_lockout {
        return Ok(MetaHttpResponse::bad_request("No changes to update"));
    }

    // Read before any write below, so a failed read leaves the user and membership untouched.
    #[cfg(feature = "enterprise")]
    let existing_roles = if custom_roles_need_change && get_openfga_config().enabled {
        match o2_openfga::authorizer::roles::get_roles_for_org_user(org_id, email).await {
            Ok(roles) => roles,
            Err(e) => {
                log::error!("Error reading custom roles for user {email} in {org_id} org : {e}");
                return Ok(MetaHttpResponse::internal_error(
                    "Failed to update custom roles for user",
                ));
            }
        }
    } else {
        vec![]
    };

    // Ahead of the record writes below: an unlock that the caller asked for must not be skipped
    // because a later write failed, and it is safe to repeat if they retry the whole update.
    if remove_lockout {
        if let Err(e) = infra::table::user_auth_state::reset(email).await {
            log::error!("Error clearing the lockout for {email}: {e}");
            return Ok(MetaHttpResponse::internal_error(
                "Failed to clear the lockout",
            ));
        }
        log::info!("Lockout cleared for {email} by {initiator_id}");
    }

    // `password_changed` also clears whatever the user was flagged for and restarts
    // their rotation clock, in the same statement as the new hash: the password has
    // just been validated against the current policy, so there is nothing left to hold
    // them to.
    if is_updated
        && db::user::update(
            email,
            &new_user.first_name,
            &new_user.last_name,
            &new_user.password,
            new_user.password_ext,
            password_changed,
        )
        .await
        .is_err()
    {
        return Ok(MetaHttpResponse::internal_error("Failed to update user"));
    }

    // Update the organization membership
    if is_org_updated {
        // OpenFGA first: a failed write must leave the stored role, which the UI shows, unchanged.
        #[cfg(feature = "enterprise")]
        let role_swap = match (&old_role, &new_role) {
            (Some(old), Some(new)) if get_openfga_config().enabled => openfga_role_swap(old, new),
            _ => None,
        };
        #[cfg(feature = "enterprise")]
        if let Some((old, new)) = &role_swap {
            log::debug!("updating openfga role for {email} from {old} to {new}");
            if let Err(e) =
                o2_openfga::authorizer::authz::update_user_role(old, new, email, org_id).await
            {
                log::error!("Error updating openfga role for {email} in {org_id} org : {e}");
                return Ok(MetaHttpResponse::internal_error(
                    "Failed to update user role",
                ));
            }
        }

        let membership_written = if db::org_users::get(org_id, email).await.is_ok() {
            db::org_users::update(
                org_id,
                email,
                new_user.role,
                &new_user.token,
                new_user.rum_token,
            )
            .await
            .map_err(|e| {
                log::error!("Error updating org user relation: {e}");
                "Failed to update organization membership for user"
            })
        } else {
            db::org_users::add(
                org_id,
                email,
                new_user.role,
                &new_user.token,
                new_user.rum_token,
            )
            .await
            .map_err(|e| {
                log::error!("Error adding org user relation: {e}");
                "Failed to add organization membership for user"
            })
        };
        if let Err(msg) = membership_written {
            #[cfg(feature = "enterprise")]
            if let Some((old, new)) = &role_swap
                && let Err(e) =
                    o2_openfga::authorizer::authz::update_user_role(new, old, email, org_id).await
            {
                log::error!(
                    "Error undoing openfga role change for {email} in {org_id} org from {old} to {new}: {e}"
                );
            }
            return Ok(MetaHttpResponse::internal_error(msg));
        }

        #[cfg(feature = "enterprise")]
        {
            use o2_openfga::authorizer::{
                authz::{get_user_crole_tuple, update_tuples},
                roles::{get_role_key, get_user_crole_removal_tuples},
            };

            if get_openfga_config().enabled
                && old_role.is_some()
                && new_role.is_some()
                && custom_roles_need_change
            {
                let mut write_tuples = vec![];
                let mut delete_tuples = vec![];
                custom_roles.iter().for_each(|crole| {
                    if !existing_roles.contains(crole) {
                        write_tuples.push(get_user_crole_tuple(org_id, crole, email));
                    }
                });
                existing_roles.iter().for_each(|crole| {
                    if !custom_roles.contains(crole) {
                        get_user_crole_removal_tuples(
                            email,
                            &get_role_key(org_id, crole),
                            &mut delete_tuples,
                        );
                    }
                });
                if let Err(e) = update_tuples(write_tuples, delete_tuples).await {
                    log::error!(
                        "Error updating custom roles for user {email} in {org_id} org : {e}"
                    );
                    return Ok(MetaHttpResponse::internal_error(
                        "Failed to update custom roles for user",
                    ));
                }
            }
        }
    }

    #[cfg(not(feature = "enterprise"))]
    log::debug!("Role changed from {old_role:?} to {new_role:?}");
    Ok(MetaHttpResponse::ok("User updated successfully"))
}

pub async fn add_admin_to_org(org_id: &str, user_email: &str) -> Result<(), anyhow::Error> {
    if is_root_user(user_email) {
        // user is already a root user
        Ok(())
    } else {
        if db::user::get_user_record(user_email).await.is_err() {
            return Err(anyhow::anyhow!("User not found"));
        }
        let token = generate_random_string(16);
        let rum_token = format!("rum{}", generate_random_string(16));

        // Assign Admin role by default
        let role = UserRole::Admin;

        // Add user to the organization
        crate::db::org_users::add(org_id, user_email, role.clone(), &token, Some(rum_token))
            .await?;

        // Update OFGA
        #[cfg(feature = "enterprise")]
        {
            use o2_openfga::authorizer::authz::{get_add_user_to_org_tuples, update_tuples};
            if get_openfga_config().enabled {
                let mut tuples = vec![];
                get_add_user_to_org_tuples(org_id, user_email, &role.to_string(), &mut tuples);
                match grant_membership(move || update_tuples(tuples, vec![])).await {
                    Ok(_) => {
                        log::info!("User added to org successfully in openfga");
                    }
                    Err(e) => {
                        log::error!("Error adding user to the org in openfga: {e}");
                    }
                }
            }
        }
        Ok(())
    }
}

pub async fn add_user_to_org(
    org_id: &str,
    email: &str,
    role: UserOrgRole,
    initiator_id: &str,
) -> Result<Response, Error> {
    if !is_valid_email(email) {
        return Ok(MetaHttpResponse::bad_request("Invalid email"));
    }
    if let Some(msg) = base_role_refusal(&role.base_role, false) {
        return Ok(MetaHttpResponse::bad_request(msg));
    }
    let email = email.trim();
    let existing_user = db::user::get_user_record(email).await;
    let root_user = ROOT_USER.clone();
    if let Ok(existing_user) = existing_user {
        // If the user is root, we don't need to add to the org, as root user
        // already has access to all organizations.
        if existing_user.is_root {
            return Ok(MetaHttpResponse::conflict(
                "User is root user, no need to add to organization.",
            ));
        }

        let initiating_user = if is_root_user(initiator_id) {
            let local_org = org_id.replace(' ', "_");
            // If the org does not exist, create it
            if let Err(error) = organization::check_and_create_org(&local_org).await {
                log::warn!("Failed to auto-create organization '{local_org}': {error}");
            }
            root_user.get("root").unwrap().clone()
        } else {
            match db::user::get(Some(org_id), initiator_id).await {
                Ok(Some(user)) => user,
                Ok(None) => {
                    return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
                }
                Err(e) => {
                    log::error!("Error fetching initiating user: {e}");
                    return Ok(MetaHttpResponse::not_found("User not found"));
                }
            }
        };
        // Checked after the root branch above may have created a missing org.
        match db::org_status::read_active(org_id).await {
            Ok(true) => {}
            Ok(false) => {
                return Err(Error::new(
                    std::io::ErrorKind::PermissionDenied,
                    "organization is not active",
                ));
            }
            Err(e) => {
                return Err(Error::other(format!(
                    "cannot read the status of organization {org_id}: {e}"
                )));
            }
        }
        let base_role = get_role(&role);
        // OpenFGA lets an Editor manage members, but `_meta` membership is staff access.
        #[cfg(feature = "enterprise")]
        if meta_change_refused(org_id, initiator_id, Some(&base_role)).await {
            return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
        }
        let is_allowed =
            initiating_user.role.eq(&UserRole::Root) || initiating_user.role.eq(&UserRole::Admin);
        #[cfg(feature = "enterprise")]
        let is_allowed = if get_openfga_config().enabled {
            // Permission already checked through RBAC
            true
        } else {
            is_allowed
        };

        if is_allowed {
            let token = generate_random_string(16);
            let rum_token = format!("rum{}", generate_random_string(16));
            let is_member = db::org_users::get(org_id, email).await.is_ok();
            if is_member {
                return Ok(MetaHttpResponse::conflict(
                    "User is already part of the organization",
                ));
            }

            if db::org_users::add(org_id, email, base_role.clone(), &token, Some(rum_token))
                .await
                .is_err()
            {
                return Ok(MetaHttpResponse::internal_error(
                    "Failed to add user to org",
                ));
            }

            // Update OFGA
            #[cfg(feature = "enterprise")]
            {
                use o2_openfga::authorizer::authz::{
                    get_add_user_to_org_tuples, get_user_crole_tuple, update_tuples,
                };
                if get_openfga_config().enabled {
                    let mut tuples = vec![];
                    get_add_user_to_org_tuples(org_id, email, &base_role.to_string(), &mut tuples);
                    let membership_only = role.custom_role.is_none();
                    if let Some(custom_roles) = role.custom_role {
                        custom_roles.iter().for_each(|crole| {
                            tuples.push(get_user_crole_tuple(org_id, crole, email));
                        });
                    }
                    let write = move || update_tuples(tuples, vec![]);
                    let written = if membership_only {
                        grant_membership(write).await
                    } else {
                        run_or_defer(write).await
                    };
                    match written {
                        Ok(_) => {
                            log::info!("User added to org successfully in openfga");
                        }
                        Err(e) => {
                            log::error!("Error adding user to the org in openfga: {e}");
                        }
                    }
                }
            }
            if existing_user.user_type.is_external() {
                Ok(existing_sso_account_added())
            } else {
                Ok(MetaHttpResponse::ok(
                    "User added to organization successfully",
                ))
            }
        } else {
            Ok(MetaHttpResponse::forbidden("Not Allowed"))
        }
    } else {
        Ok((
            http::StatusCode::UNPROCESSABLE_ENTITY,
            Json(MetaHttpResponse::error(
                http::StatusCode::UNPROCESSABLE_ENTITY,
                "User not found",
            )),
        )
            .into_response())
    }
}

/// Sets an SSO user's role in `membership`, read from its row, to the one its IdP sent; only
/// inside an SSO sign-in's guarded provisioning, so it applies only while the row is external.
pub async fn set_sso_org_role(
    email: &str,
    membership: &UserOrg,
    role: UserRole,
) -> Result<(), anyhow::Error> {
    if role == UserRole::Root {
        anyhow::bail!("SSO never grants root");
    }
    if !infra::table::sso_write_guard::is_held(email) {
        anyhow::bail!("{email} is not being provisioned by an SSO sign-in");
    }
    db::org_users::update(
        &membership.name,
        email,
        role,
        &membership.token,
        membership.rum_token.clone(),
    )
    .await
}

pub async fn get_user(org_id: Option<&str>, name: &str) -> Option<User> {
    let org_id = match org_id {
        Some(local_org) => local_org,
        None => DEFAULT_ORG,
    };
    let user = get_cached_user_org(org_id, name);
    match user {
        Some(loc_user) => Some(loc_user),
        None => db::user::get(Some(org_id), name).await.ok().flatten(),
    }
}

/// True for the instance root and for an admin of `org_id`.
pub async fn is_org_admin(org_id: &str, user_id: &str) -> bool {
    is_root_user(user_id)
        || get_user(Some(org_id), user_id)
            .await
            .is_some_and(|u| matches!(u.role, UserRole::Root | UserRole::Admin))
}

/// One member of `org_id`, shaped exactly as `list_users` reports them.
///
/// `None` means the account holds no membership in this organization. An account that exists
/// elsewhere is not this organization's to describe, so it is absent rather than forbidden.
pub async fn get_user_details(org_id: &str, email: &str) -> Option<UserResponse> {
    let org_user = db::org_users::get(org_id, email).await.ok()?;
    let user = get_user(Some(org_id), email).await?;
    let token = user
        .role
        .is_service_account()
        .then(|| redact_token(&org_user.token));
    let is_system = organization::is_system_service_account(&user.email);
    Some(UserResponse {
        email: user.email,
        role: user.role.to_string(),
        first_name: user.first_name,
        last_name: user.last_name,
        is_external: user.is_external,
        orgs: None,
        created_at: org_user.created_at,
        token,
        is_system,
        description: is_system.then(|| "Used by the AI SRE Agent.".to_string()),
    })
}

pub async fn get_user_by_token(org_id: &str, token: &str) -> Option<User> {
    let rum_tokens = USERS_RUM_TOKEN.clone();

    // Fast-path only for root users whose tokens are cached under DEFAULT_ORG.
    // A non-root member of the literal "default" org also lands under this key,
    // so we must verify they are actually a root user before bypassing the
    // org-scoped lookup — otherwise any default-org token authenticates against
    // every other org (cross-tenant write IDOR).
    let default_key = format!("{DEFAULT_ORG}/{token}");
    if let Some(user) = rum_tokens.get(&default_key)
        && is_root_user(&user.email)
    {
        return get_user(None, &user.email).await;
    }

    let key = format!("{org_id}/{token}");
    if let Some(user) = rum_tokens.get(&key) {
        return get_user(Some(org_id), &user.email).await;
    }

    // need to drop the reference to rum_tokens to avoid deadlock of dashmap
    drop(rum_tokens);

    if let Some(user_from_db) = db::user::get_by_token(Some(org_id), token)
        .await
        .ok()
        .flatten()
    {
        log::info!("get_user_by_token: User found updating cache");
        let org_user_record = OrgUserRecord {
            email: user_from_db.email.clone(),
            role: user_from_db.role.clone(),
            org_id: user_from_db.org.clone(),
            token: user_from_db.token.clone(),
            rum_token: user_from_db.rum_token.clone(),
            created_at: 0,
            allow_static_token: true,
        };
        if is_root_user(&user_from_db.email) {
            USERS_RUM_TOKEN
                .clone()
                .insert(format!("{DEFAULT_ORG}/{token}"), org_user_record);
        } else {
            USERS_RUM_TOKEN.clone().insert(key, org_user_record);
        }
        Some(user_from_db)
    } else {
        log::info!("get_user_by_token: User not found even in db {org_id} {token}");
        None
    }
}

pub async fn list_users(
    _user_id: &str,
    org_id: &str,
    role: Option<UserRole>,
    permitted: Option<Vec<String>>,
    list_all: bool,
) -> Result<Response, Error> {
    let mut user_list: Vec<UserResponse> = vec![];
    let is_list_all = list_all & org_id.eq(META_ORG_ID);
    let mut user_orgs: HashMap<String, Vec<OrgRoleMapping>> = HashMap::new();
    log::debug!("Listing users for org: {org_id}");

    #[cfg(feature = "enterprise")]
    if get_openfga_config().enabled && role.is_none() && permitted.is_none() {
        // This user does not have list users permission
        // Hence only return this specific user
        if let Some(user) = get_user(Some(org_id), _user_id).await {
            let is_system = crate::organization::is_system_service_account(&user.email);
            user_list.push(UserResponse {
                email: user.email.clone(),
                role: user.role.to_string(),
                first_name: user.first_name.clone(),
                last_name: user.last_name.clone(),
                is_external: user.is_external,
                orgs: None,
                created_at: 0, // Not used
                token: None,
                is_system,
                description: is_system.then(|| "Used by the AI SRE Agent.".to_string()),
            });
        }
        return Ok(MetaHttpResponse::json(UserList { data: user_list }));
    }

    for org_user in ORG_USERS.iter() {
        // If list all user, maintain a list of orgs for each user
        if is_list_all {
            let (org, id) = org_user.key().split_once('/').unwrap();
            if let Some(org_record) = organization::get_org(org).await {
                user_orgs
                    .entry(id.to_string())
                    .or_default()
                    .push(OrgRoleMapping {
                        org_id: org.to_string(),
                        role: org_user.value().role.clone(),
                        org_name: org_record.name,
                    });
            }
        } else if org_user.key().starts_with(&format!("{org_id}/"))
            && let Some(user) = get_user(Some(org_id), org_user.value().email.as_str()).await
        {
            let should_include = if let Some(ref required_role) = role {
                // Filter by role if specified — treat all service-account variants as matching
                user.role.eq(required_role)
                    || (user.role.is_service_account() && required_role.is_service_account())
            } else {
                !user.role.is_service_account()
            };
            if should_include {
                let token = if user.role.is_service_account() {
                    Some(redact_token(&org_user.value().token))
                } else {
                    None
                };
                let is_system = crate::organization::is_system_service_account(&user.email);
                user_list.push(UserResponse {
                    email: user.email.clone(),
                    role: user.role.to_string(),
                    first_name: user.first_name.clone(),
                    last_name: user.last_name.clone(),
                    is_external: user.is_external,
                    orgs: None,
                    created_at: org_user.value().created_at,
                    token,
                    is_system,
                    description: is_system.then(|| "Used by the AI SRE Agent.".to_string()),
                });
            }
        }
    }

    if is_list_all {
        let users = db::user::list_users(None).await.unwrap();
        for user in users {
            if is_root_user(&user.email) {
                continue;
            }
            let (role, created_at) = match ORG_USERS.get(&format!("{org_id}/{}", user.email)) {
                Some(org_user) => {
                    let value = org_user.value();
                    (value.role.to_string(), value.created_at)
                }
                None => ("".to_string(), 0),
            };
            let is_system = crate::organization::is_system_service_account(&user.email);
            user_list.push(UserResponse {
                email: user.email.clone(),
                role,
                first_name: user.first_name.clone(),
                last_name: user.last_name.clone(),
                is_external: user.user_type.is_external(),
                orgs: user_orgs.get(user.email.as_str()).cloned(),
                created_at,
                token: None,
                is_system,
                description: is_system.then(|| "Used by the AI SRE Agent.".to_string()),
            });
        }
    }

    user_list.retain(|user| {
        let role: UserRole = user.role.parse().unwrap_or(UserRole::Admin);
        if role.is_service_account()
            && let Some(ref permitted) = permitted
        {
            permitted.contains(&format!("service_accounts:{}", user.email))
                || permitted.contains(&format!("service_accounts:_all_{org_id}"))
        } else {
            true
        }
    });

    #[cfg(not(feature = "cloud"))]
    {
        if !org_id.eq(DEFAULT_ORG) && role.is_none() {
            let root = ROOT_USER.get("root").unwrap();
            let root_user = root.value();
            user_list.push(UserResponse {
                email: root_user.email.clone(),
                role: root_user.role.to_string(),
                first_name: root_user.first_name.clone(),
                last_name: root_user.last_name.clone(),
                is_external: root_user.is_external,
                orgs: None,
                created_at: 0,
                token: None,
                is_system: false,
                description: None,
            });
        }
    }

    user_list.sort_by_key(|k| std::cmp::Reverse(k.created_at));
    Ok(MetaHttpResponse::json(UserList { data: user_list }))
}

pub async fn remove_user_from_org(
    org_id: &str,
    email_id: &str,
    initiator_id: &str,
    target: RemovalTarget,
) -> Result<Response, Error> {
    remove_user_from_org_with(
        org_id,
        email_id,
        initiator_id,
        target,
        LastMembership::DeletesUser,
    )
    .await
}

/// As [`remove_user_from_org`]; `last` says whether a last membership takes the users row with it.
pub async fn remove_user_from_org_with(
    org_id: &str,
    email_id: &str,
    initiator_id: &str,
    target: RemovalTarget,
    last: LastMembership,
) -> Result<Response, Error> {
    let initiating_user = if is_root_user(initiator_id) {
        ROOT_USER.get("root").unwrap().to_owned()
    } else {
        match db::user::get(Some(org_id), initiator_id).await {
            Ok(Some(user)) => user,
            Ok(None) => {
                return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
            }
            Err(e) => {
                log::error!("Error fetching initiating user {initiator_id}: {e}");
                return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
            }
        }
    };

    #[cfg(feature = "enterprise")]
    if meta_change_refused(org_id, initiator_id, None).await {
        return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
    }
    let is_allowed =
        initiating_user.role.eq(&UserRole::Root) || initiating_user.role.eq(&UserRole::Admin);
    #[cfg(feature = "enterprise")]
    let is_allowed = if get_openfga_config().enabled {
        // Permission already checked through RBAC
        true
    } else {
        is_allowed
    };
    if !is_allowed {
        return Ok(MetaHttpResponse::unauthorized("Not Allowed"));
    }

    let not_found = || MetaHttpResponse::not_found("User for the organization not found");
    let Ok(user) = db::user::get_db_user(email_id).await else {
        return Ok(not_found());
    };
    let Some(membership) = user
        .organizations
        .iter()
        .find(|o| o.name == org_id && target.matches(&o.role))
        .cloned()
    else {
        #[cfg(feature = "cloud")]
        if let Some(resp) = delete_cloud_invites(org_id, email_id).await {
            return Ok(resp);
        }
        return Ok(not_found());
    };

    if is_root_user(user.email.as_str()) || initiating_user.email.eq_ignore_ascii_case(email_id) {
        return Ok(MetaHttpResponse::forbidden("Not Allowed"));
    }
    // Resolved now: the users row may be gone by the time shares are revoked.
    let user_id = match user_id_on_primary(email_id).await {
        Ok(id) => id,
        Err(e) => {
            log::error!("error resolving the id of {email_id}: {e}");
            return Ok(MetaHttpResponse::internal_error(
                "could not resolve the user to remove",
            ));
        }
    };

    if user
        .organizations
        .iter()
        .any(|o| o.role == UserRole::SreAgent)
        || crate::organization::is_system_service_account(&user.email)
    {
        return Ok(MetaHttpResponse::forbidden(
            "System service accounts cannot be deleted",
        ));
    }

    #[cfg(feature = "cloud")]
    if let Some(resp) = delete_cloud_invites(org_id, email_id).await {
        return Ok(resp);
    }

    let removal = if last == LastMembership::DeletesUser
        && user.organizations.len() == 1
        && is_sole_membership(&membership, email_id).await
    {
        remove_user_with_last_membership(&user, &membership, user_id.as_deref()).await
    } else {
        remove_one_membership(&user, &membership).await
    };
    if let Some(resp) = removal {
        return Ok(resp);
    }
    // After the membership is gone: on-call rosters derive from it, so earlier is racy.
    #[cfg(feature = "enterprise")]
    {
        use o2_enterprise::enterprise::oncall::service as oncall_service;
        match oncall_service::offboard_member(org_id, email_id, config::utils::time::now_micros())
            .await
        {
            Ok(report) => {
                for warning in report.warnings() {
                    log::warn!("[ONCALL] {email_id} left {org_id}: {warning}");
                }
                if !report.deleted_teams.is_empty() {
                    log::warn!(
                        "[ONCALL] {email_id} left {org_id} as the last member of {}; those teams were deleted",
                        report.deleted_teams.join(", ")
                    );
                }
                crate::alerts::ack::release_leaver_pages(
                    org_id,
                    &report.released_pages,
                    email_id,
                    "left the org",
                )
                .await;
            }
            Err(e) => log::error!(
                "[ONCALL] {email_id} was removed from {org_id} but their on-call membership could not be cleaned up, so they may still be paged: {e}"
            ),
        }
    }
    // After the membership is gone: their links ran with their stream access.
    crate::public_dashboards::pause_departed_publisher_links(org_id, email_id).await;
    if let Err(e) = infra::table::query_history::delete_by_user(org_id, email_id).await {
        log::error!("error deleting query history of {email_id} in {org_id}: {e}");
    }
    revoke_ai_chat_shares(org_id, email_id, user_id.as_deref()).await;
    revoke_mcp_grants(org_id, email_id, user_id.as_deref()).await;
    Ok(MetaHttpResponse::ok("User removed from organization"))
}

pub async fn delete_user(email_id: &str) -> Result<Response, Error> {
    // first and org-independent, so no membership read or failed step below can leave a grant
    if let Some(refusal) = cut_off_mcp_everywhere(email_id).await {
        return Ok(refusal);
    }
    let user_id = match user_id_on_primary(email_id).await {
        Ok(id) => id,
        Err(e) => {
            log::error!("error resolving the id of {email_id}: {e}");
            return Ok(MetaHttpResponse::internal_error(
                "could not resolve the user to delete",
            ));
        }
    };
    if let Some(user_id) = &user_id {
        let now = config::utils::time::now_micros();
        if let Err(e) = infra::table::ai_chat_shares::revoke_for_creator(None, user_id, now).await {
            log::error!("error revoking AI chat shares of {email_id}: {e}");
        }
    }
    let orgs = memberships_on_primary(email_id).await;
    for org_id in &orgs {
        revoke_mcp_grants(org_id, email_id, user_id.as_deref()).await;
    }
    let deleted = db::user::delete(email_id).await;
    if deleted.is_ok() {
        delete_ai_chats(&orgs, email_id, user_id.as_deref()).await;
        end_mobile_sessions(email_id).await;
    }
    match deleted.and_then(|d| d.notified) {
        Ok(_) => {
            if let Err(e) = infra::table::query_history::delete_by_email(email_id).await {
                log::error!("error deleting query history of {email_id}: {e}");
            }
            Ok(MetaHttpResponse::ok("User deleted"))
        }
        Err(e) => Ok(MetaHttpResponse::not_found(e)),
    }
}

pub async fn root_user_exists() -> bool {
    let local_users = ROOT_USER.clone();
    if !local_users.is_empty() {
        local_users.is_empty()
    } else {
        db::user::root_user_exists().await
    }
}

/// Decides whether an invite should be surfaced to the invitee.
///
/// Split out of `list_user_invites` so the visibility rules can be unit tested
/// without a database; `is_org_blocked` is injected for the same reason.
#[cfg(feature = "cloud")]
fn is_invite_visible(
    org_id: &str,
    status: &InviteStatus,
    expires_at: i64,
    only_pending: bool,
    now: i64,
    is_org_blocked: impl Fn(&str) -> bool,
) -> bool {
    // Invites for orgs that are pending_deletion or deleting are always hidden,
    // independent of `only_pending`. The /invites route bypasses
    // blocked_orgs_middleware (it is a SYSTEM_PREFIX), so this is the only gate on
    // that path — without it a user is offered an invite to a soft-deleted org, and
    // accepting it selects an org that no longer exists and logs them out. Matches
    // how the org list (switcher) and JWT org resolution already gate on is_blocked.
    if is_org_blocked(org_id) {
        return false;
    }

    if only_pending {
        return *status == InviteStatus::Pending && expires_at > now;
    }

    true
}

#[cfg(feature = "cloud")]
pub async fn list_user_invites(user_id: &str, only_pending: bool) -> Result<Response, Error> {
    let result = db::user::list_user_invites(user_id).await;
    match result {
        Ok(res) => {
            let mut result: Vec<UserInvite> = Vec::with_capacity(res.len());
            let now = chrono::Utc::now().timestamp_micros();

            for invite in res {
                let status = InviteStatus::from(&invite.status);
                if !is_invite_visible(
                    &invite.org_id,
                    &status,
                    invite.expires_at,
                    only_pending,
                    now,
                    db::org_status::is_blocked,
                ) {
                    continue;
                }

                result.push(UserInvite {
                    org_name: db::organization::get_org(&invite.org_id)
                        .await
                        .map(|org| org.name)
                        .unwrap_or_else(|_| "default".to_string()),
                    role: invite.role,
                    org_id: invite.org_id,
                    token: invite.token,
                    inviter_id: invite.inviter_id,
                    status,
                    expires_at: invite.expires_at,
                });
            }

            Ok(MetaHttpResponse::json(UserInviteList { data: result }))
        }
        Err(e) => Ok(MetaHttpResponse::not_found(e.to_string())),
    }
}

pub async fn create_root_user(org_id: &str, user_req: UserRequest) -> Result<(), anyhow::Error> {
    let salt = ider::ksuid();
    let password = get_hash(&user_req.password, &salt);
    let password_ext = get_hash(&user_req.password, &config::get_ext_auth_salt());
    let token = user_req
        .token
        .clone()
        .unwrap_or_else(|| generate_random_string(16));
    let rum_token = format!(
        "rum{}",
        user_req
            .token
            .clone()
            .unwrap_or_else(|| generate_random_string(16))
    );
    let user = user_req.to_new_dbuser(
        password,
        salt,
        org_id.replace(' ', "_"),
        token,
        rum_token,
        user_req.is_external,
        password_ext,
    );
    match db::user::add(&user).await {
        Ok(_) => Ok(()),
        Err(e) => {
            if db::user::root_user_exists().await {
                Ok(())
            } else {
                log::error!("Error creating root user: {e}");
                Err(e)
            }
        }
    }
}

pub async fn create_root_user_if_not_exists(
    org_id: &str,
    usr_req: UserRequest,
) -> Result<(), anyhow::Error> {
    if db::user::root_user_exists().await {
        return Ok(());
    }
    create_root_user(org_id, usr_req).await
}

#[cfg(feature = "enterprise")]
pub async fn get_user_roles(user_email: &str, org_id: Option<&str>) -> Vec<String> {
    if let Some(roles) = check_cache(user_email).await {
        return get_user_roles_by_org_id(roles, org_id);
    }

    let roles = match o2_openfga::authorizer::roles::get_roles_for_user(user_email).await {
        Ok(roles) => roles,
        Err(e) => {
            log::error!("Error reading roles for user {user_email}: {e}");
            return vec![];
        }
    };
    update_cache(user_email, roles.clone()).await;

    get_user_roles_by_org_id(roles, org_id)
}

#[cfg(feature = "enterprise")]
fn get_user_roles_by_org_id(roles: Vec<String>, org_id: Option<&str>) -> Vec<String> {
    match org_id {
        Some(org_id) => roles
            .iter()
            .filter_map(|role| {
                let parts: Vec<&str> = role.split('/').collect();
                if parts.first() == Some(&org_id) {
                    parts.get(1).map(|s| s.to_string())
                } else {
                    None
                }
            })
            .collect(),
        None => roles,
    }
}

#[cfg(feature = "enterprise")]
async fn check_cache(user_email: &str) -> Option<Vec<String>> {
    let cache = USER_ROLES_CACHE.read().await;
    if let Some(cached) = cache.get(user_email)
        && cached.expires_at > Instant::now()
    {
        return Some(cached.roles.clone());
    }
    None
}

#[cfg(feature = "enterprise")]
async fn update_cache(user_email: &str, roles: Vec<String>) {
    let mut cache = USER_ROLES_CACHE.write().await;
    cache.insert(
        user_email.to_string(),
        CachedUserRoles {
            roles,
            expires_at: Instant::now() + Duration::from_secs(60),
        },
    );
}

/// A member who left an org no longer vouches for the chats they shared there.
async fn revoke_ai_chat_shares(org_id: &str, email_id: &str, user_id: Option<&str>) {
    let Some(user_id) = user_id else {
        return;
    };
    let now = config::utils::time::now_micros();
    match infra::table::ai_chat_shares::revoke_for_creator(Some(org_id), user_id, now).await {
        Ok(0) => {}
        Ok(n) => log::info!("revoked {n} AI chat shares of {email_id}, who left {org_id}"),
        // Reads re-check membership, so a missed revoke never serves a leaver's share.
        Err(e) => log::error!("error revoking AI chat shares of {email_id} in {org_id}: {e}"),
    }
}

/// From the primary: a replica that has not seen the user yet would skip every revoke.
async fn user_id_on_primary(email_id: &str) -> Result<Option<String>, infra::errors::Error> {
    Ok(infra::table::users::find_row_primary(email_id)
        .await?
        .map(|row| row.id))
}

/// From the primary, so a membership a replica has not seen yet is still revoked; on a failure
/// the cached memberships are the best list left, as no cut-off spans every org.
async fn memberships_on_primary(email_id: &str) -> Vec<String> {
    let err = match infra::table::org_users::list_org_ids_by_user_on_writer(email_id).await {
        Ok(org_ids) => return org_ids,
        Err(e) => e,
    };
    log::error!(
        "error reading the memberships of {email_id} on the primary, so its grants are revoked in the cached ones only: {err}"
    );
    match db::user::get_db_user(email_id).await {
        Ok(user) => user.organizations.into_iter().map(|o| o.name).collect(),
        Err(e) => {
            log::error!(
                "error reading the cached memberships of {email_id}, so none of its grants are revoked: {e}"
            );
            Vec::new()
        }
    }
}

/// Written even while MCP OAuth is off, or a grant from another region or a later flag-on
/// revives it; the per-request membership check backs up a failure.
async fn revoke_mcp_grants(org_id: &str, email_id: &str, user_id: Option<&str>) {
    let now = config::utils::time::now_micros();
    if let Err(e) = db::mcp_policy::revoke_user(org_id, email_id, user_id, now).await {
        log::error!("error revoking the MCP grants of {email_id} in {org_id}: {e}");
    }
}

/// The cut-off of every org, written before any users-row delete; `Some` refuses the delete, which
/// the caller retries, as the row and the cut-off share one meta store.
async fn cut_off_mcp_everywhere(email_id: &str) -> Option<Response> {
    let now = config::utils::time::now_micros();
    let e = db::mcp_policy::revoke_user_everywhere(email_id, now)
        .await
        .err()?;
    log::error!(
        "error cutting off the MCP grants of {email_id} in every org, so the user is kept: {e}"
    );
    Some(MetaHttpResponse::internal_error(MCP_CUT_OFF_REFUSED))
}

/// The org's cut-off before a membership delete, dated past any consent racing it, so a re-add
/// revives no grant the later delete misses; `Some` refuses the removal, which the caller retries.
async fn cut_off_mcp_in(org_id: &str, email_id: &str) -> Option<Response> {
    let ahead = config::utils::time::now_micros()
        .saturating_add(infra::mcp_oauth::policy::CONSENT_DURING_DELETE_MICROS);
    let e = db::mcp_policy::bump_not_before(org_id, email_id, ahead)
        .await
        .err()?;
    log::error!(
        "error cutting off the MCP grants of {email_id} in {org_id}, so the membership is kept: {e}"
    );
    Some(MetaHttpResponse::internal_error(MCP_CUT_OFF_REFUSED))
}

/// Re-reads the stored memberships, so a membership added since the first read is not deleted.
async fn is_sole_membership(membership: &UserOrg, email_id: &str) -> bool {
    match infra::table::org_users::list_org_ids_by_user_on_writer(email_id).await {
        Ok(org_ids) => matches!(org_ids.as_slice(), [only] if *only == membership.name),
        Err(e) => {
            log::error!("error re-reading the memberships of {email_id}: {e}");
            false
        }
    }
}

/// Deletes the user row together with its only membership; `Some` is the refusal or error.
async fn remove_user_with_last_membership(
    user: &DBUser,
    membership: &UserOrg,
    user_id: Option<&str>,
) -> Option<Response> {
    if membership.role.eq(&UserRole::ServiceAccount) && user.is_external {
        return Some(MetaHttpResponse::forbidden("Not Allowed"));
    }
    // before the row delete: a region whose replicated delete fails keeps its row and user id
    if let Some(refusal) = cut_off_mcp_everywhere(&user.email).await {
        return Some(refusal);
    }
    let deleted = remove_with_tuples(user, membership, db::user::delete(&user.email)).await;
    // The user row went with the last org; their chats must not outlive it.
    if deleted.is_ok() {
        delete_ai_chats(std::slice::from_ref(&membership.name), &user.email, user_id).await;
    }
    if let Err(e) = deleted.and_then(|d| d.notified) {
        log::error!("error deleting user from db : {e}");
        return Some(MetaHttpResponse::internal_error(e.to_string()));
    }
    None
}

/// Removes one membership and keeps the user row; `Some` is the refusal or error.
async fn remove_one_membership(user: &DBUser, membership: &UserOrg) -> Option<Response> {
    #[cfg(feature = "enterprise")]
    if user
        .organizations
        .iter()
        .any(|org| org.role.eq(&UserRole::ServiceAccount) && user.is_external)
    {
        return Some(MetaHttpResponse::forbidden("Not Allowed"));
    }
    if let Some(refusal) = cut_off_mcp_in(&membership.name, &user.email).await {
        return Some(refusal);
    }
    // bounded as a user delete is, so a stalled removal fails for retry instead of hanging
    let removal = db::org_users::remove_bounding(&membership.name, &user.email, true);
    if let Err(e) = remove_with_tuples(user, membership, removal).await {
        log::error!(
            "error deleting user {} from {} : {e}",
            user.email,
            membership.name
        );
        return Some(MetaHttpResponse::internal_error(e.to_string()));
    }
    None
}

/// Runs `removal` of `membership` and drops its OpenFGA tuples; inside an SSO sign-in they go in
/// the removal's transaction, so they never outlive that account into a replacement.
async fn remove_with_tuples<T>(
    user: &DBUser,
    membership: &UserOrg,
    removal: impl std::future::Future<Output = Result<T, anyhow::Error>>,
) -> Result<T, anyhow::Error> {
    #[cfg(feature = "enterprise")]
    if get_openfga_config().enabled {
        use infra::table::sso_write_guard;

        if sso_write_guard::is_held(&user.email) {
            let revoke = membership_revocation(user, membership, true);
            return sso_write_guard::revoke_before_commit(
                Box::new(move || Box::pin(revoke)),
                removal,
            )
            .await;
        }
        let removed = removal.await;
        // A removal can fail after its delete committed, in a notification; only a read that
        // finds the row gone revokes, so an unsure outcome keeps the access the DB may still grant.
        let gone = match &removed {
            Ok(_) => true,
            Err(_) => {
                match infra::table::org_users::get_optional_primary(&membership.name, &user.email)
                    .await
                {
                    Ok(row) => row.is_none(),
                    Err(e) => {
                        log::error!(
                            "error re-reading {} in {} after a failed removal, keeping its tuples: {e}",
                            user.email,
                            membership.name
                        );
                        false
                    }
                }
            }
        };
        if gone && let Err(e) = membership_revocation(user, membership, false).await {
            log::error!("{e}");
        }
        return removed;
    }
    #[cfg(not(feature = "enterprise"))]
    let _ = (user, membership);
    removal.await
}

/// Deletes a removed membership's OpenFGA tuples; `retryable` deletes nothing on a failed read,
/// for a removal that rolls back when it fails.
#[cfg(feature = "enterprise")]
fn membership_revocation(
    user: &DBUser,
    membership: &UserOrg,
    retryable: bool,
) -> impl std::future::Future<Output = Result<(), anyhow::Error>> + Send + 'static {
    let (org_id, email, role) = (
        membership.name.clone(),
        user.email.clone(),
        membership.role.clone(),
    );
    async move {
        let fga_role = fga_member_role(&role);
        log::debug!("delete user from org {org_id}, role: {fga_role}");
        let deleted = if retryable {
            o2_openfga::authorizer::authz::delete_user_from_org_retryable(
                &org_id, &email, &fga_role,
            )
            .await
        } else {
            o2_openfga::authorizer::authz::delete_user_from_org(&org_id, &email, &fga_role).await
        };
        let deleted = deleted.map_err(|e| {
            anyhow::anyhow!("error deleting openfga tuples of {email} in {org_id} : {e}")
        });
        if role.eq(&UserRole::ServiceAccount) {
            delete_service_account_from_org(&org_id, &email).await;
        }
        deleted
    }
}

#[cfg(feature = "enterprise")]
fn fga_member_role(role: &UserRole) -> String {
    if role.eq(&UserRole::ServiceAccount) || role.eq(&UserRole::User) {
        "allowed_user".to_string()
    } else {
        role.to_string()
    }
}

// Resending the current role is not a change: the edit dialog sends it back for any member.
#[cfg(feature = "cloud")]
fn is_allowed_role_change(current: &UserRole, requested: &UserRole) -> bool {
    requested == current || requested.is_member_role()
}

/// An existing account is reused only if it is purely a service account the caller controls;
/// a new one must be in the reserved domain, so no person's email can be registered.
#[cfg(feature = "cloud")]
fn service_account_refusal(
    email: &str,
    existing: Option<&ExistingAccount>,
    caller_controls: impl Fn(&str) -> bool,
) -> Option<String> {
    let Some(account) = existing else {
        return (!email.ends_with(NEW_SERVICE_ACCOUNT_DOMAIN)).then(|| {
            format!(
                "On OpenObserve Cloud, a new service account's email must end in {NEW_SERVICE_ACCOUNT_DOMAIN}"
            )
        });
    };
    let only_service_account = !account.memberships.is_empty()
        && account
            .memberships
            .iter()
            .all(|(_, role)| *role == UserRole::ServiceAccount);
    let caller_owns = account
        .memberships
        .iter()
        .any(|(org, _)| caller_controls(org));
    let reusable = only_service_account
        && !account.is_sso
        && !email.ends_with(SYSTEM_IDENTITY_DOMAIN)
        && caller_owns;
    (!reusable).then(|| format!("{email} belongs to another account. Use a new name."))
}

#[cfg(feature = "cloud")]
async fn delete_cloud_invites(org_id: &str, email_id: &str) -> Option<Response> {
    use o2_enterprise::enterprise::cloud::org_invites;

    let Err(e) = org_invites::delete_invites_for_user(org_id, email_id).await else {
        return None;
    };
    log::error!("error deleting invites when deleting user {email_id} from org {org_id} : {e}");
    Some(MetaHttpResponse::internal_error(
        "error deleting user invites",
    ))
}

/// Ends the person's app sessions in every region. [weak: idle expiry ends what a failure left]
async fn end_mobile_sessions(email_id: &str) {
    let now = config::utils::time::now_micros();
    if let Err(e) = infra::table::mobile_sessions::revoke_all_for_user(email_id, now).await {
        log::error!("error ending the app sessions of {email_id}: {e}");
    }
    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::oncall::replicate::mobile_session_revoked(email_id, None).await;
}

/// Deletes the user's chats in `orgs` by their stable id, once the user row is gone.
#[cfg(feature = "enterprise")]
async fn delete_ai_chats(orgs: &[String], email_id: &str, user_id: Option<&str>) {
    let Some(user_id) = user_id else {
        return;
    };
    for org_id in orgs {
        match crate::ai_chat::delete_all_for_user(org_id, user_id).await {
            Ok(ids) if ids.is_empty() => {}
            Ok(ids) => log::info!("deleted {} AI chats of {email_id} in {org_id}", ids.len()),
            Err(e) => log::error!("error deleting AI chats of {email_id} in {org_id}: {e}"),
        }
    }
}

#[cfg(not(feature = "enterprise"))]
async fn delete_ai_chats(_orgs: &[String], _email_id: &str, _user_id: Option<&str>) {}

/// Creates a service account user record if it doesn't already exist
/// This is used when creating organizations with a specified service account
pub async fn create_service_account_if_not_exists(email: &str) -> Result<(), anyhow::Error> {
    // Check if user already exists
    if db::user::get_user_record(email).await.is_ok() {
        log::debug!("Service account '{}' already exists", email);
        return Ok(());
    }

    log::info!("Creating new service account user record for '{}'", email);

    // Create the user record in the users table
    let random_password = generate_random_string(32);
    let salt = ider::ksuid();
    let password_hash = get_hash(&random_password, &salt);
    let password_ext = get_hash(&random_password, &config::get_ext_auth_salt());
    let now = chrono::Utc::now().timestamp_micros();
    let user_record = infra::table::users::UserRecord {
        email: email.to_string(),
        first_name: email.split('@').next().unwrap_or("Service").to_string(),
        last_name: "Account".to_string(),
        password: password_hash.clone(),
        salt,
        is_root: false,
        password_ext: Some(password_ext),
        user_type: config::meta::user::UserType::Internal,
        created_at: now,
        updated_at: now,
        // Service accounts are excluded from the policy sweep and have no interactive password,
        // so they are never flagged; the timestamp is set anyway to keep the column non-NULL.
        must_reset_password: false,
        password_reset_reason: None,
        flagged_at: None,
        password_updated_at: Some(now),
    };

    // Through the db layer, not the table: its cluster event caches the user for
    // `get_cached_user_org`.
    db::user::add_record(user_record).await?;
    log::info!("Service account user record created for '{}'", email);

    Ok(())
}

/// Why `caller` may not add `email` as a service account on cloud, or None when it may.
/// `email` must already be trimmed and lowercased.
#[cfg(feature = "cloud")]
pub async fn cloud_service_account_refusal(
    email: &str,
    caller: &str,
) -> Result<Option<String>, anyhow::Error> {
    if infra::table::users::get_id_by_email(email).await?.is_none() {
        return Ok(service_account_refusal(email, None, |_| false));
    }
    let account = ExistingAccount {
        is_sso: db::user::get_user_record(email)
            .await?
            .user_type
            .is_external(),
        memberships: db::org_users::list_orgs_by_user(email)
            .await?
            .into_iter()
            .map(|m| (m.org_id, m.role))
            .collect(),
    };
    let caller_is_root = is_root_user(caller);
    let caller_admin_of: hashbrown::HashSet<String> = db::org_users::list_orgs_by_user(caller)
        .await?
        .into_iter()
        .filter(|m| matches!(m.role, UserRole::Admin | UserRole::Root))
        .map(|m| m.org_id)
        .collect();
    Ok(service_account_refusal(email, Some(&account), |org| {
        caller_is_root || caller_admin_of.contains(org)
    }))
}

#[cfg(test)]
mod tests {
    use common::infra::config::USERS;
    use config::meta::user::{UserRole, UserType};
    use infra::{
        db::{self as infra_db, get_orm_client_rw},
        mcp_oauth::policy,
        table as infra_table,
    };
    #[cfg(feature = "enterprise")]
    use o2_enterprise::enterprise::password_policy::meta::PasswordPolicy;
    use tokio::sync::Mutex;

    use super::*;

    // Mutex to ensure test setup is serialized to prevent race conditions
    static TEST_SETUP_LOCK: tokio::sync::OnceCell<Mutex<()>> = tokio::sync::OnceCell::const_new();

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_self_update_may_resend_its_custom_roles_but_not_change_them() {
        let current = ["a".to_string(), "b".to_string()];
        assert!(!custom_roles_differ(&["b".into(), "a".into()], &current));
        assert!(custom_roles_differ(
            &["a".into(), "b".into(), "c".into()],
            &current
        ));
        assert!(custom_roles_differ(&["a".into()], &current));
        assert!(custom_roles_differ(&["c".into()], &[]));
        assert!(!custom_roles_differ(&[], &[]));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn openfga_role_swap_writes_only_when_the_openfga_relation_changes() {
        let swap = |old: &str, new: &str| Some((old.to_string(), new.to_string()));
        let cases = [
            (UserRole::Viewer, UserRole::Editor, swap("viewer", "editor")),
            (
                UserRole::Admin,
                UserRole::User,
                swap("admin", "allowed_user"),
            ),
            (
                UserRole::ServiceAccount,
                UserRole::Viewer,
                swap("allowed_user", "viewer"),
            ),
            (UserRole::User, UserRole::ServiceAccount, None),
            (UserRole::SreAgent, UserRole::User, None),
            (UserRole::Editor, UserRole::Editor, None),
        ];
        for (old, new, expected) in cases {
            assert_eq!(
                openfga_role_swap(&old, &new),
                expected,
                "{old:?} -> {new:?}"
            );
        }
    }

    #[test]
    fn test_redact_token_exactly_four_chars() {
        // 4 visible chars + 8 stars = 12 total
        assert_eq!(redact_token("abcd"), "abcd********");
    }

    #[test]
    fn test_redact_token_shorter_than_four() {
        // tokens shorter than 4 chars are fully masked for security
        assert_eq!(redact_token("ab"), "************");
        assert_eq!(redact_token("x"), "************");
        assert_eq!(redact_token(""), "");
    }

    /// Returned guard must be held for the whole test: `set_up` truncates the
    /// shared user tables, so a concurrent test's setup would clear rows out
    /// from under a test body that only serialized the setup itself.
    async fn set_up() -> tokio::sync::MutexGuard<'static, ()> {
        let lock = TEST_SETUP_LOCK
            .get_or_init(|| async { Mutex::new(()) })
            .await;
        let guard = lock.lock().await;

        let _ = get_orm_client_rw().await;
        // clear the table here as previous tests could have written to it
        let _ = infra::table::org_users::clear().await;
        let _ = infra::table::users::clear().await;
        let _ = infra::table::organizations::clear().await;
        // A test that looked "dummy" up cached its row, which the clear above does not drop.
        infra::table::organizations::invalidate_cache(None).await;
        let _ = infra_db::create_table().await;
        infra_table::migrate().await.unwrap();
        let _ = infra_table::create_user_tables().await;
        // Create organization - this should succeed now that we hold the lock
        organization::check_and_create_org_without_ofga("dummy")
            .await
            .expect("Failed to create dummy organization");

        // Clear global caches to ensure test isolation
        USERS.clear();
        ORG_USERS.clear();

        USERS.insert(
            "admin@zo.dev".to_string(),
            infra::table::users::UserRecord {
                email: "admin@zo.dev".to_string(),
                password: "pass#123".to_string(),
                salt: String::new(),
                first_name: "admin".to_owned(),
                last_name: "".to_owned(),
                password_ext: Some("pass#123".to_string()),
                user_type: UserType::Internal,
                is_root: false,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        ORG_USERS.insert(
            "dummy/admin@zo.dev".to_string(),
            OrgUserRecord {
                role: UserRole::Admin,
                token: "token".to_string(),
                rum_token: Some("rum_token".to_string()),
                org_id: "dummy".to_string(),
                email: "admin@zo.dev".to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
        ROOT_USER.insert(
            "root".to_string(),
            User {
                email: "root@zo.dev".to_string(),
                first_name: "Root".to_string(),
                last_name: "User".to_string(),
                password: "root_password_hash".to_string(),
                salt: "root_salt".to_string(),
                token: "root_token".to_string(),
                rum_token: Some("root_rum_token".to_string()),
                role: UserRole::Root,
                org: "default".to_string(),
                is_external: false,
                password_ext: Some("root_password_ext_hash".to_string()),
            },
        );

        guard
    }

    #[tokio::test]
    async fn test_list_users() {
        let _guard = set_up().await;
        assert!(list_users("", "dummy", None, None, false).await.is_ok())
    }

    #[tokio::test]
    async fn test_root_user_exists() {
        let _guard = set_up().await;
        assert!(!root_user_exists().await);
    }

    #[tokio::test]
    async fn test_get_user() {
        let _guard = set_up().await;
        assert!(get_user(Some("dummy"), "admin@zo.dev").await.is_some())
    }

    #[tokio::test]
    async fn test_post_user() {
        let _guard = set_up().await;
        for email in ["sso@zo.dev", "sso2@zo.dev"] {
            infra::table::users::add(infra::table::users::UserRecord {
                email: email.to_string(),
                password: String::new(),
                salt: String::new(),
                first_name: "sso".to_owned(),
                last_name: "".to_owned(),
                password_ext: None,
                user_type: UserType::External,
                is_root: false,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            })
            .await
            .unwrap();
        }
        let role = || common::meta::user::UserOrgRole {
            base_role: UserRole::Admin,
            custom_role: None,
        };

        // (email, added as an existing user, message, existing SSO account, signs in with SSO)
        for (email, existing, message, existing_sso, sso) in [
            ("user@zo.dev", false, "User saved successfully", None, false),
            (
                "SSO@zo.dev",
                false,
                EXISTING_SSO_ACCOUNT_ADDED,
                Some(true),
                false,
            ),
            (
                "sso2@zo.dev",
                true,
                EXISTING_SSO_ACCOUNT_ADDED,
                Some(true),
                false,
            ),
            (
                "new-sso@zo.dev",
                false,
                "User saved successfully",
                None,
                true,
            ),
        ] {
            let resp = if existing {
                add_user_to_org("dummy", email, role(), "admin@zo.dev").await
            } else {
                let request = UserRequest {
                    email: email.to_string(),
                    password: if sso { "" } else { "Pass#1234567890" }.to_string(),
                    role: role(),
                    first_name: "user".to_owned(),
                    last_name: "".to_owned(),
                    is_external: sso,
                    token: None,
                };
                post_user("dummy", request, "admin@zo.dev").await
            }
            .unwrap();
            assert_eq!(resp.status(), 200, "{email}");
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["message"], message, "{email}");
            assert_eq!(
                body["existing_sso_account"].as_bool(),
                existing_sso,
                "{email}"
            );
            let row = infra::table::users::get(email).await.unwrap();
            assert_eq!(row.user_type.is_external(), sso || existing_sso.is_some());
            assert_eq!(row.password.is_empty(), sso || existing_sso.is_some());
        }
    }

    #[tokio::test]
    async fn test_user() {
        let _guard = set_up().await;

        let resp = update_user(
            "dummy",
            "user2@example.com",
            UserUpdateMode::SelfUpdate,
            "user2@example.com",
            UpdateUser {
                token: Some("new_token".to_string()),
                first_name: Some("first_name".to_string()),
                last_name: Some("last_name".to_string()),
                old_password: Some("pass".to_string()),
                new_password: Some("new_pass".to_string()),
                role: Some(common::meta::user::UserRoleRequest {
                    role: UserRole::Admin.to_string(),
                    custom: None,
                }),
                change_password: false,
                remove_lockout: false,
            },
        )
        .await;

        assert!(resp.is_ok());

        let resp = update_user(
            "dummy",
            "user2@example.com",
            UserUpdateMode::OtherUpdate,
            "admin@zo.dev",
            UpdateUser {
                token: Some("new_token".to_string()),
                first_name: Some("first_name".to_string()),
                last_name: Some("last_name".to_string()),
                old_password: None,
                new_password: None,
                role: Some(common::meta::user::UserRoleRequest {
                    role: UserRole::Admin.to_string(),
                    custom: None,
                }),
                change_password: false,
                remove_lockout: false,
            },
        )
        .await;

        assert!(resp.is_ok());

        let resp = add_user_to_org(
            "dummy",
            "user2@example.com",
            UserOrgRole {
                base_role: UserRole::Admin,
                custom_role: None,
            },
            "admin@zo.dev",
        )
        .await;

        assert!(resp.is_ok());

        let resp = remove_user_from_org(
            "dummy",
            "user2@example.com",
            "admin@zo.dev",
            RemovalTarget::User,
        )
        .await;

        assert!(resp.is_ok());
    }

    #[tokio::test]
    async fn test_create_new_user() {
        let _guard = set_up().await;

        let db_user = DBUser {
            email: "newuser@example.com".to_string(),
            password: "".to_string(),
            salt: "".to_string(),
            first_name: "New".to_string(),
            last_name: "User".to_string(),
            password_ext: None,
            is_external: false,
            organizations: vec![UserOrg {
                name: "dummy".to_string(),
                org_name: "Dummy Org".to_string(),
                token: "".to_string(),
                rum_token: None,
                role: UserRole::User,
            }],
        };

        let result = create_new_user(db_user, None).await;
        if let Err(e) = &result {
            println!("Error creating user: {e:?}");
        }
        assert!(result.is_ok());

        // Test creating another user with pre-existing password and token
        let db_user2 = DBUser {
            email: "existinguser@example.com".to_string(),
            password: "existing_password".to_string(),
            salt: "existing_salt".to_string(),
            first_name: "Existing".to_string(),
            last_name: "User".to_string(),
            password_ext: None,
            is_external: false,
            organizations: vec![UserOrg {
                name: "dummy".to_string(),
                org_name: "Dummy Org".to_string(),
                token: "existing_token".to_string(),
                rum_token: Some("existing_rum".to_string()),
                role: UserRole::User,
            }],
        };

        let result = create_new_user(db_user2, None).await;
        assert!(result.is_ok());
    }

    #[tokio::test]
    async fn test_delete_user() {
        let _guard = set_up().await;

        let resp = delete_user("nonexistent@example.com").await;
        assert!(resp.is_ok());

        let resp = delete_user("admin@zo.dev").await;
        assert!(resp.is_ok());
    }

    async fn create_query_history_table() {
        infra_table::query_history::create_table_for_tests(get_orm_client_rw().await)
            .await
            .unwrap();
    }

    async fn create_user_with_history(email: &str) {
        create_query_history_table().await;
        let user = DBUser {
            email: email.to_string(),
            password: "".to_string(),
            salt: "".to_string(),
            first_name: "History".to_string(),
            last_name: "User".to_string(),
            password_ext: None,
            is_external: false,
            organizations: vec![UserOrg {
                name: "dummy".to_string(),
                org_name: "Dummy Org".to_string(),
                token: "".to_string(),
                rum_token: None,
                role: UserRole::User,
            }],
        };
        create_new_user(user, None).await.unwrap();
        for org in ["dummy", "other"] {
            infra_table::query_history::record(infra_table::query_history::NewRun {
                org_id: org,
                user_email: email,
                source: "logs",
                query: "up",
                query_key: None,
                streams: &[],
                status: "ok",
                context: serde_json::json!({}),
                now_us: 1,
            })
            .await
            .unwrap();
        }
    }

    async fn history_count(org: &str, email: &str) -> usize {
        infra_table::query_history::list(org, email, &Default::default(), 10, 0)
            .await
            .unwrap()
            .len()
    }

    /// One MCP grant of `email` in each org, and the user's id.
    async fn seed_mcp_grants(email: &str, orgs: &[&str]) -> (String, Vec<String>) {
        use infra::mcp_oauth::grant::{self, AppClass, Grant};
        let user_id = infra_table::users::get_id_by_email(email)
            .await
            .unwrap()
            .unwrap();
        let now = config::utils::time::now_micros();
        let grant = Grant {
            seq: 1,
            client_id: "client".to_string(),
            app_class: AppClass::Local,
            client_name: "App".to_string(),
            client_domain: String::new(),
            redirect_host: "127.0.0.1".to_string(),
            redirect_hash: String::new(),
            access: grant::ACCESS_READ,
            region: "default".to_string(),
            remote_machine: false,
            remote_machine_at: 0,
            created_at: now,
            consented_at: now,
            last_used_at: now,
            revoked_at: 0,
            signed_in_at: now,
        };
        let mut keys = Vec::new();
        for org in orgs {
            let key = grant::grant_key(org, &user_id, "g").unwrap();
            assert!(grant::create(&key, &grant).await.unwrap(), "{key}");
            keys.push(key);
        }
        (user_id, keys)
    }

    /// Whether the grant is gone, and whether the cut-off that keeps a copy of it dead is set.
    async fn mcp_revoked(org: &str, user_id: &str, email: &str, key: &str) -> (bool, bool) {
        let gone = infra::mcp_oauth::grant::get(key).await.unwrap().is_none();
        let policy = policy::user_policy(org, user_id, email).await.unwrap();
        (
            gone,
            policy.not_before.contains_key(&policy::email_hash(email)),
        )
    }

    #[tokio::test]
    async fn test_remove_user_from_org_deletes_their_query_history_and_mcp_grants_in_that_org() {
        let _guard = set_up().await;
        let email = "history-leaver@example.com";
        create_user_with_history(email).await;
        let (user_id, grants) = seed_mcp_grants(email, &["dummy", "other"]).await;
        let far = config::utils::time::now_micros() + 86_400_000_000;
        let seeded = policy::bump_user_cut_off(email, far).await.unwrap();

        let resp = remove_user_from_org("dummy", email, "admin@zo.dev", RemovalTarget::User)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
        assert_eq!(history_count("dummy", email).await, 0);
        assert_eq!(history_count("other", email).await, 1);
        assert_eq!(
            mcp_revoked("dummy", &user_id, email, &grants[0]).await,
            (true, true)
        );
        // the only membership took the users row, so the cut-off of every org covers "other"
        assert_eq!(
            mcp_revoked("other", &user_id, email, &grants[1]).await,
            (false, true)
        );
        // one write before the delete, and one in the transaction that removed the row
        let policy = policy::user_policy("other", &user_id, email).await.unwrap();
        assert_eq!(policy.cut_off(email), seeded + 2);
    }

    #[tokio::test]
    async fn removing_one_membership_cuts_off_mcp_before_the_delete_and_after_a_re_add() {
        let _guard = set_up().await;
        // The cut-offs outlive the run, so each run needs its own email.
        let email = format!("mcp-one-org-leaver-{}@example.com", config::ider::uuid());
        let email = email.as_str();
        create_user_with_history(email).await;
        organization::check_and_create_org_without_ofga("other")
            .await
            .unwrap();
        infra_table::org_users::add("other", email, UserRole::User, "", None)
            .await
            .unwrap();
        let (user_id, grants) = seed_mcp_grants(email, &["dummy"]).await;

        let removing_at = config::utils::time::now_micros();
        let resp = remove_user_from_org("dummy", email, "admin@zo.dev", RemovalTarget::User)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
        assert_eq!(
            mcp_revoked("dummy", &user_id, email, &grants[0]).await,
            (true, true)
        );
        // a racing consent: membership read before the delete, grant written after the cut-off
        let (_, raced) = seed_mcp_grants(email, &["dummy"]).await;
        let removed = policy::user_policy("dummy", &user_id, email).await.unwrap();
        assert!(removed.cut_off(email) >= removing_at + policy::CONSENT_DURING_DELETE_MICROS);
        // a delete paused past every removal cut-off: the grant is newer than all of them
        let paused = infra::mcp_oauth::grant::grant_key("dummy", &user_id, "paused").unwrap();
        let (mut late, _) = infra::mcp_oauth::grant::get(&raced[0])
            .await
            .unwrap()
            .unwrap();
        late.consented_at = removed.cut_off(email) + 1;
        late.created_at = late.consented_at;
        assert!(
            infra::mcp_oauth::grant::create(&paused, &late)
                .await
                .unwrap()
        );
        infra_table::org_users::add("dummy", email, UserRole::User, "", None)
            .await
            .unwrap();
        let policy = policy::user_policy("dummy", &user_id, email).await.unwrap();
        let now = config::utils::time::now_micros();
        for key in [&raced[0], &paused] {
            let (grant, _) = infra::mcp_oauth::grant::get(key).await.unwrap().unwrap();
            assert!(
                !infra::mcp_oauth::grant::is_live(&grant, &policy, email, now),
                "{key}"
            );
        }
    }

    async fn write_user_memory(org: &str, user_id: &str) {
        use infra::table::ai_memory::{Change, MemoryKey};
        let submission = db::ai_memory::Submission {
            key: MemoryKey::user(org, user_id),
            toolset_id: None,
            base_rev: 0,
            change: Change::Content("notes".to_string()),
            settings: Default::default(),
            author: config::meta::ai::memory::Author::User(user_id.to_string()),
            is_memory_admin: false,
            reason: None,
            evidence: None,
        };
        db::ai_memory::submit(submission).await.unwrap();
    }

    async fn user_memory_exists(org: &str, user_id: &str) -> bool {
        let key = infra::table::ai_memory::MemoryKey::user(org, user_id);
        db::ai_memory::get(&key).await.unwrap().is_some()
    }

    /// Makes deleting this user's memory in `org` fail, as a broken meta store would.
    async fn block_memory_delete(org: &str, user_id: &str, block: bool) {
        use sea_orm::ConnectionTrait;
        let conn = get_orm_client_rw().await;
        let id: String = user_id
            .chars()
            .filter(char::is_ascii_alphanumeric)
            .collect();
        let name = format!("block_{}", id.to_ascii_lowercase());
        let sql = match (conn.get_database_backend(), block) {
            (sea_orm::DatabaseBackend::Postgres, true) => format!(
                "CREATE FUNCTION {name}() RETURNS trigger AS $$ BEGIN IF OLD.org = '{org}' AND \
                 OLD.scope_key = '{user_id}' THEN RAISE EXCEPTION 'blocked'; END IF; RETURN OLD; \
                 END $$ LANGUAGE plpgsql; CREATE TRIGGER {name} BEFORE DELETE ON ai_memory FOR \
                 EACH ROW EXECUTE FUNCTION {name}();"
            ),
            (sea_orm::DatabaseBackend::Postgres, false) => {
                format!("DROP TRIGGER {name} ON ai_memory; DROP FUNCTION {name}();")
            }
            (_, true) => format!(
                "CREATE TRIGGER {name} BEFORE DELETE ON ai_memory WHEN OLD.org = '{org}' AND \
                 OLD.scope_key = '{user_id}' BEGIN SELECT RAISE(ABORT, 'blocked'); END;"
            ),
            (_, false) => format!("DROP TRIGGER {name};"),
        };
        conn.execute_unprepared(&sql).await.unwrap();
    }

    async fn meta_store_with_memory() -> bool {
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return false;
        }
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        infra::table::cipher::boot(None).await.expect("cipher");
        true
    }

    /// Meta store and users-test lock without clearing tables; boots the cipher key if unset.
    async fn own_rows_only() -> Option<tokio::sync::MutexGuard<'static, ()>> {
        if std::env::var("ZO_META_STORE").is_err() {
            eprintln!("skipped: needs the meta store CI configures through ZO_META_STORE");
            return None;
        }
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        if infra::table::cipher::master_key().is_err() {
            infra::table::cipher::boot(None).await.expect("cipher");
        }
        let guard = TEST_SETUP_LOCK
            .get_or_init(|| async { Mutex::new(()) })
            .await
            .lock()
            .await;
        organization::check_and_create_org_without_ofga("dummy")
            .await
            .expect("dummy organization");
        Some(guard)
    }

    #[tokio::test]
    async fn a_failed_memory_delete_rolls_back_the_removal_and_a_retry_finishes_it() {
        if !meta_store_with_memory().await {
            return;
        }
        let _guard = set_up().await;
        let email = format!("memory-leaver-{}@example.com", config::ider::ksuid());
        create_user_with_history(&email).await;
        let user_id = infra_table::users::get_id_by_email(&email)
            .await
            .unwrap()
            .unwrap();
        write_user_memory("dummy", &user_id).await;
        let chat = config::ider::ksuid();
        infra_table::ai_chat_sessions::get_or_create("dummy", &chat, &user_id, &email, "chat", 1)
            .await
            .unwrap();
        let active_chats =
            || infra_table::ai_chat_sessions::active_ids_for_user("dummy", &user_id, &[]);

        block_memory_delete("dummy", &user_id, true).await;
        let resp = remove_user_from_org("dummy", &email, "admin@zo.dev", RemovalTarget::User)
            .await
            .unwrap();
        block_memory_delete("dummy", &user_id, false).await;
        assert_eq!(resp.status(), http::StatusCode::INTERNAL_SERVER_ERROR);
        assert!(infra_table::org_users::get("dummy", &email).await.is_ok());
        assert!(user_memory_exists("dummy", &user_id).await);
        assert_eq!(active_chats().await.unwrap(), std::slice::from_ref(&chat));

        let resp = remove_user_from_org("dummy", &email, "admin@zo.dev", RemovalTarget::User)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
        assert!(!user_memory_exists("dummy", &user_id).await);
        #[cfg(feature = "enterprise")]
        assert!(active_chats().await.unwrap().is_empty());
        // A private write that lost the race to the removal finds no membership to write under.
        write_user_memory("dummy", &user_id).await;
        assert!(!user_memory_exists("dummy", &user_id).await);
    }

    #[tokio::test]
    async fn deleting_a_user_deletes_their_memory_with_the_user_row() {
        if !meta_store_with_memory().await {
            return;
        }
        let _guard = set_up().await;
        let email = format!("memory-deleted-{}@example.com", config::ider::ksuid());
        create_user_with_history(&email).await;
        let user_id = infra_table::users::get_id_by_email(&email)
            .await
            .unwrap()
            .unwrap();
        write_user_memory("dummy", &user_id).await;
        let resp = delete_user(&email).await.unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
        assert!(!user_memory_exists("dummy", &user_id).await);
    }

    /// A2b-R12: deleting a person ends every app session of theirs, on every install.
    #[tokio::test]
    async fn deleting_a_user_ends_their_app_sessions() {
        use config::meta::oncall::pairing::{MobileSession, SessionDevice, hash_secret};

        let Some(_guard) = own_rows_only().await else {
            return;
        };
        let email = format!("app-sessions-{}@example.com", config::ider::uuid());
        create_user_with_history(&email).await;
        let now = config::utils::time::now_micros();
        for install in ["i_1", "i_2"] {
            let device = SessionDevice {
                install_id: install.into(),
                device_name: "Pixel 8".into(),
                platform: 2,
                device_public_key: "k".into(),
            };
            let token = format!("o2m.{email}.{install}");
            let session = MobileSession::issue(
                &config::ider::ksuid(),
                &email,
                &device,
                &token,
                &format!("o2mr.{email}.{install}"),
                now,
            );
            infra_table::mobile_sessions::issue_for_login(&session, now)
                .await
                .unwrap();
        }

        let resp = delete_user(&email).await.unwrap();

        assert_eq!(resp.status(), http::StatusCode::OK);
        for install in ["i_1", "i_2"] {
            let hash = hash_secret(&format!("o2m.{email}.{install}"));
            let session = infra_table::mobile_sessions::get_by_access_hash(&hash)
                .await
                .unwrap()
                .unwrap();
            assert!(session.revoked_at.is_some(), "{install}");
        }
    }

    /// A2b-R12 [weak] tag: a failed revoke never fails the delete; idle expiry ends that session.
    #[tokio::test]
    async fn a_failed_app_session_revoke_still_deletes_the_user() {
        use config::meta::oncall::pairing::{MobileSession, SessionDevice, hash_secret};
        use infra::db::fail_writes_for_test as fail;

        let Some(_guard) = own_rows_only().await else {
            return;
        };
        let email = format!("app-session-fail-{}@example.com", config::ider::uuid()).to_lowercase();
        create_user_with_history(&email).await;
        let now = config::utils::time::now_micros();
        let device = SessionDevice {
            install_id: "i_1".into(),
            device_name: "Pixel 8".into(),
            platform: 2,
            device_public_key: "k".into(),
        };
        let token = format!("o2m.{email}");
        let refresh = format!("o2mr.{email}");
        let id = config::ider::ksuid();
        let session = MobileSession::issue(&id, &email, &device, &token, &refresh, now);
        infra_table::mobile_sessions::issue_for_login(&session, now)
            .await
            .unwrap();

        fail("UPDATE", "mobile_sessions", "user_email", &email, true).await;
        let resp = delete_user(&email).await.unwrap();
        fail("UPDATE", "mobile_sessions", "user_email", &email, false).await;

        assert_eq!(resp.status(), http::StatusCode::OK);
        let stored = infra_table::mobile_sessions::get_by_access_hash(&hash_secret(&token)).await;
        assert!(stored.unwrap().unwrap().revoked_at.is_none());
    }

    #[tokio::test]
    async fn gate14_removing_a_publisher_pauses_their_public_links_after_the_membership_delete() {
        use infra::table::{entity::public_dashboards::Model as Link, public_dashboards as links};

        let _guard = set_up().await;
        links::create_tables_for_tests(get_orm_client_rw().await)
            .await
            .unwrap();
        // The test database outlives the run, so nothing here may collide with an earlier run.
        let id = config::ider::ksuid();
        let email = format!("publisher-{id}@example.com");
        let email = email.as_str();
        create_user_with_history(email).await;
        let link = Link {
            id: id.clone(),
            org_id: "dummy".to_string(),
            folder_id: "default".to_string(),
            dashboard_id: id.clone(),
            slug: config::utils::rand::generate_random_string(22),
            name: "Exec view".to_string(),
            visibility: 1,
            time_ranges: None,
            default_range_key: None,
            frozen_variables: None,
            refresh_secs: 300,
            dashboard_version: 8,
            published_by: email.to_string(),
            enabled: true,
            expires_at: None,
            created_by: email.to_string(),
            updated_by: None,
            created_at: 1,
            updated_at: 1,
            rev: 1,
            deleted_at: None,
            last_accessed_at: None,
            access_count: 0,
        };
        let created = links::insert_capped(get_orm_client_rw().await, &link, u32::MAX, 1, false)
            .await
            .unwrap();
        assert_eq!(created, links::CreateOutcome::Created);

        let resp = remove_user_from_org("dummy", email, "admin@zo.dev", RemovalTarget::User)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
        assert!(infra_table::org_users::get("dummy", email).await.is_err());
        let row = links::get(get_orm_client_rw().await, &id)
            .await
            .unwrap()
            .unwrap();
        assert!(!row.enabled, "the departed publisher's link is paused");
        assert!(row.rev > link.rev, "the pause bumped the revision");
    }

    #[tokio::test]
    async fn test_delete_user_deletes_their_query_history_and_mcp_grants() {
        let _guard = set_up().await;
        let email = "history-deleted@example.com";
        create_user_with_history(email).await;
        organization::check_and_create_org_without_ofga("other")
            .await
            .unwrap();
        infra_table::org_users::add("other", email, UserRole::User, "", None)
            .await
            .unwrap();
        let orgs = ["dummy", "other"];
        let (user_id, grants) = seed_mcp_grants(email, &orgs).await;

        let deleting_at = config::utils::time::now_micros();
        let resp = delete_user(email).await.unwrap();
        assert_eq!(resp.status(), http::StatusCode::OK);
        assert_eq!(history_count("dummy", email).await, 0);
        assert_eq!(history_count("other", email).await, 0);
        for (org, key) in orgs.iter().zip(&grants) {
            assert_eq!(
                mcp_revoked(org, &user_id, email, key).await,
                (true, true),
                "{org}"
            );
        }
        let policy = policy::user_policy("dummy", &user_id, email).await.unwrap();
        assert!(policy.cut_off(email) >= deleting_at + policy::CONSENT_DURING_DELETE_MICROS);
    }

    async fn drop_query_history_table() {
        use sea_orm::ConnectionTrait;
        get_orm_client_rw()
            .await
            .execute_unprepared("DROP TABLE query_history")
            .await
            .unwrap();
    }

    // History cleanup is non-fatal like the on-call offboarding beside it: the removal still lands.
    #[tokio::test]
    async fn test_user_removal_succeeds_when_query_history_cleanup_fails() {
        let _guard = set_up().await;
        let email = "history-cleanup-fails@example.com";
        create_user_with_history(email).await;
        drop_query_history_table().await;
        assert!(
            infra_table::query_history::delete_by_email(email)
                .await
                .is_err()
        );

        let removed =
            remove_user_from_org("dummy", email, "admin@zo.dev", RemovalTarget::User).await;
        let deleted = delete_user(email).await;
        create_query_history_table().await;

        assert_eq!(removed.unwrap().status(), http::StatusCode::OK);
        assert!(infra_table::org_users::get("dummy", email).await.is_err());
        assert_eq!(deleted.unwrap().status(), http::StatusCode::OK);
        assert!(infra_table::users::get(email).await.is_err());
    }

    async fn create_member(email: &str, memberships: &[(&str, UserRole)]) {
        for (org, _) in memberships.iter().filter(|(org, _)| *org != "dummy") {
            organization::check_and_create_org_without_ofga(org)
                .await
                .unwrap();
        }
        let user = DBUser {
            email: email.to_string(),
            password: "".to_string(),
            salt: "".to_string(),
            first_name: "Member".to_string(),
            last_name: "User".to_string(),
            password_ext: None,
            is_external: false,
            organizations: memberships
                .iter()
                .map(|(org, role)| UserOrg {
                    name: org.to_string(),
                    org_name: org.to_string(),
                    token: "".to_string(),
                    rum_token: None,
                    role: role.clone(),
                })
                .collect(),
        };
        create_new_user(user, None).await.unwrap();
    }

    async fn membership_orgs(email: &str) -> Vec<String> {
        let mut orgs: Vec<String> = db::user::get_db_user(email)
            .await
            .unwrap()
            .organizations
            .into_iter()
            .map(|o| o.name)
            .collect();
        orgs.sort();
        orgs
    }

    #[tokio::test]
    async fn test_removal_from_an_org_the_user_is_not_in_keeps_the_user() {
        let _guard = set_up().await;
        let email = "member-of-other@example.com";
        create_member(email, &[("other", UserRole::Admin)]).await;

        let resp = remove_user_from_org("dummy", email, "admin@zo.dev", RemovalTarget::User)
            .await
            .unwrap();
        assert_eq!(resp.status(), http::StatusCode::NOT_FOUND);
        assert!(infra_table::users::get(email).await.is_ok());
        assert_eq!(membership_orgs(email).await, vec!["other".to_string()]);
    }

    #[tokio::test]
    async fn test_removal_from_an_org_the_user_is_not_in_answers_not_found_for_any_org_count() {
        let _guard = set_up().await;
        let email = "member-of-two@example.com";
        create_member(
            email,
            &[("other1", UserRole::Admin), ("other2", UserRole::User)],
        )
        .await;
        // At debug level, the membership-only path must not need a path-org role to log.
        let level = log::max_level();
        log::set_max_level(log::LevelFilter::Debug);
        let resp = remove_user_from_org("dummy", email, "admin@zo.dev", RemovalTarget::User).await;
        log::set_max_level(level);

        assert_eq!(resp.unwrap().status(), http::StatusCode::NOT_FOUND);
        assert_eq!(
            membership_orgs(email).await,
            vec!["other1".to_string(), "other2".to_string()]
        );
    }

    #[tokio::test]
    async fn test_each_removal_endpoint_acts_only_on_its_own_account_kind() {
        let _guard = set_up().await;
        let user = "kind-user@example.com";
        let service_account = "kind-sa@example.com";
        create_member(user, &[("dummy", UserRole::User)]).await;
        create_member(service_account, &[("dummy", UserRole::ServiceAccount)]).await;

        for (email, target) in [
            (user, RemovalTarget::ServiceAccount),
            (service_account, RemovalTarget::User),
        ] {
            let resp = remove_user_from_org("dummy", email, "admin@zo.dev", target)
                .await
                .unwrap();
            assert_eq!(resp.status(), http::StatusCode::NOT_FOUND, "{email}");
            assert_eq!(membership_orgs(email).await, vec!["dummy".to_string()]);
        }
        for (email, target) in [
            (user, RemovalTarget::User),
            (service_account, RemovalTarget::ServiceAccount),
        ] {
            let resp = remove_user_from_org("dummy", email, "admin@zo.dev", target)
                .await
                .unwrap();
            assert_eq!(resp.status(), http::StatusCode::OK, "{email}");
        }
    }

    #[tokio::test]
    async fn test_an_admin_with_a_mixed_case_email_cannot_remove_themselves() {
        let _guard = set_up().await;
        // A legacy row keeps its capitals while the users route lowercases the path email.
        let stored = "Self-Remover@Example.com";
        create_member(stored, &[("dummy", UserRole::Admin)]).await;
        let resp =
            remove_user_from_org("dummy", &stored.to_lowercase(), stored, RemovalTarget::User)
                .await
                .unwrap();
        assert_eq!(resp.status(), http::StatusCode::FORBIDDEN);
        assert_eq!(membership_orgs(stored).await, vec!["dummy".to_string()]);
    }

    #[tokio::test]
    async fn test_a_membership_added_after_the_first_read_keeps_the_user_row() {
        let _guard = set_up().await;
        let email = "late-member@example.com";
        create_member(email, &[("dummy", UserRole::User)]).await;
        let membership = db::user::get_db_user(email)
            .await
            .unwrap()
            .organizations
            .remove(0);
        assert!(is_sole_membership(&membership, email).await);

        organization::check_and_create_org_without_ofga("late-other")
            .await
            .unwrap();
        infra_table::org_users::add("late-other", email, UserRole::User, "", None)
            .await
            .unwrap();
        assert!(!is_sole_membership(&membership, email).await);
    }

    #[tokio::test]
    async fn test_root_user_exists_edge_cases() {
        let _guard = set_up().await;

        let exists = root_user_exists().await;
        assert!(!exists);

        common::infra::config::ROOT_USER.insert(
            "root".to_string(),
            User {
                email: "root@example.com".to_string(),
                first_name: "Root".to_string(),
                last_name: "User".to_string(),
                password: "root_pass".to_string(),
                salt: "root_salt".to_string(),
                password_ext: Some("root_pass_ext".to_string()),
                role: UserRole::Root,
                token: "root_token".to_string(),
                rum_token: Some("root_rum".to_string()),
                org: "default".to_string(),
                is_external: false,
            },
        );

        let exists = root_user_exists().await;
        assert!(!exists);
    }

    #[tokio::test]
    async fn test_create_root_user_if_not_exists() {
        let _guard = set_up().await;

        let user_req = UserRequest {
            email: "root@example.com".to_string(),
            password: "root_password".to_string(),
            role: UserOrgRole {
                base_role: UserRole::Root,
                custom_role: None,
            },
            first_name: "Root".to_string(),
            last_name: "User".to_string(),
            is_external: false,
            token: Some("root_token".to_string()),
        };

        let result = create_root_user_if_not_exists("default", user_req).await;
        assert!(result.is_ok());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_get_user_roles_by_org_id() {
        let roles = vec![
            "org1/role1".to_string(),
            "org1/role2".to_string(),
            "org2/role3".to_string(),
            "global_role".to_string(),
        ];

        let org1_roles = get_user_roles_by_org_id(roles.clone(), Some("org1"));
        assert_eq!(org1_roles, vec!["role1".to_string(), "role2".to_string()]);

        let org2_roles = get_user_roles_by_org_id(roles.clone(), Some("org2"));
        assert_eq!(org2_roles, vec!["role3".to_string()]);

        let all_roles = get_user_roles_by_org_id(roles.clone(), None);
        assert_eq!(all_roles, roles);

        let empty_roles = get_user_roles_by_org_id(vec![], Some("org1"));
        assert_eq!(empty_roles, Vec::<String>::new());
    }

    #[tokio::test]
    async fn test_post_user_validation() {
        let _guard = set_up().await;

        let invalid_email_req = UserRequest {
            email: "invalid-email".to_string(),
            password: "password123".to_string(),
            role: UserOrgRole {
                base_role: UserRole::User,
                custom_role: None,
            },
            first_name: "Test".to_string(),
            last_name: "User".to_string(),
            is_external: false,
            token: None,
        };

        let resp = post_user("dummy", invalid_email_req, "admin@zo.dev").await;
        assert!(resp.is_ok());
        let response = resp.unwrap();
        assert_eq!(response.status(), 400);

        let empty_password_req = UserRequest {
            email: "test@example.com".to_string(),
            password: "".to_string(),
            role: UserOrgRole {
                base_role: UserRole::User,
                custom_role: None,
            },
            first_name: "Test".to_string(),
            last_name: "User".to_string(),
            is_external: false,
            token: None,
        };

        let resp = post_user("dummy", empty_password_req, "admin@zo.dev").await;
        assert!(resp.is_ok());
        let response = resp.unwrap();
        assert_eq!(response.status(), 400);

        let existing_user_req = UserRequest {
            email: "admin@zo.dev".to_string(),
            password: "password123".to_string(),
            role: UserOrgRole {
                base_role: UserRole::User,
                custom_role: None,
            },
            first_name: "Test".to_string(),
            last_name: "User".to_string(),
            is_external: false,
            token: None,
        };

        let resp = post_user("dummy", existing_user_req, "admin@zo.dev").await;
        assert!(resp.is_ok());
        let response = resp.unwrap();
        assert_eq!(response.status(), 400);
    }

    #[tokio::test]
    async fn test_update_user_validation() {
        let _guard = set_up().await;

        let resp = update_user(
            "dummy",
            "invalid-email",
            UserUpdateMode::OtherUpdate,
            "admin@zo.dev",
            UpdateUser {
                token: None,
                first_name: None,
                last_name: None,
                old_password: None,
                new_password: None,
                role: None,
                change_password: false,
                remove_lockout: false,
            },
        )
        .await;
        assert!(resp.is_ok());
        let response = resp.unwrap();
        assert_eq!(response.status(), 400);

        let resp = update_user(
            "dummy",
            "nonexistent@example.com",
            UserUpdateMode::OtherUpdate,
            "admin@zo.dev",
            UpdateUser {
                token: None,
                first_name: Some("New Name".to_string()),
                last_name: None,
                old_password: None,
                new_password: None,
                role: None,
                change_password: false,
                remove_lockout: false,
            },
        )
        .await;
        assert!(resp.is_ok());
        let response = resp.unwrap();
        assert_eq!(response.status(), 404);
    }

    /// A password change must land the new hash and the columns describing it together: the flag
    /// that blocks the user and the rotation clock that expires them.
    #[tokio::test]
    async fn test_password_change_clears_the_flag_and_restarts_the_rotation_clock() {
        let _guard = set_up().await;

        let email = "rotating@zo.dev";
        let resp = post_user(
            "dummy",
            UserRequest {
                email: email.to_string(),
                password: "Pass#1234567890".to_string(),
                role: common::meta::user::UserOrgRole {
                    base_role: UserRole::Admin,
                    custom_role: None,
                },
                first_name: "rot".to_owned(),
                last_name: "".to_owned(),
                is_external: false,
                token: None,
            },
            "admin@zo.dev",
        )
        .await;
        assert!(resp.is_ok());

        infra_table::users::flag_all_for_password_reset("policy_tightened")
            .await
            .unwrap();
        let before = infra_table::users::get(email).await.unwrap();
        assert!(before.must_reset_password);

        let resp = update_user(
            "dummy",
            email,
            UserUpdateMode::SelfUpdate,
            email,
            UpdateUser {
                token: None,
                first_name: None,
                last_name: None,
                old_password: Some("Pass#1234567890".to_string()),
                new_password: Some("Newpass#12345678".to_string()),
                role: None,
                change_password: true,
                remove_lockout: false,
            },
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), 200);

        let after = infra_table::users::get(email).await.unwrap();
        assert!(!after.must_reset_password);
        assert!(after.password_reset_reason.is_none());
        assert!(after.flagged_at.is_none());
        assert!(after.password_updated_at > before.password_updated_at);
    }

    /// The sweep skips root whatever the policy says. `apply_to_root` governs rotation and lockout,
    /// which are recomputed per request; flagging root would instead store a block that only root
    /// can clear, on the account that has to be able to repair a bad policy.
    #[tokio::test]
    async fn test_the_sweep_never_flags_root() {
        let _guard = set_up().await;

        let root_email = "sweep-root@zo.dev";
        let ordinary = "sweep-user@zo.dev";
        for (email, is_root) in [(root_email, true), (ordinary, false)] {
            infra_table::users::add(infra_table::users::UserRecord {
                email: email.to_string(),
                first_name: "sweep".to_string(),
                last_name: "".to_string(),
                password: "hash".to_string(),
                salt: "salt".to_string(),
                is_root,
                password_ext: None,
                user_type: UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: Some(1),
            })
            .await
            .unwrap();
        }

        infra_table::users::flag_all_for_password_reset("policy_tightened")
            .await
            .unwrap();

        assert!(
            !infra_table::users::get(root_email)
                .await
                .unwrap()
                .must_reset_password,
            "root is out of the sweep's scope"
        );
        assert!(
            infra_table::users::get(ordinary)
                .await
                .unwrap()
                .must_reset_password,
            "everyone else is in it"
        );
    }

    /// The reuse check belongs to `update_user`, not to the HTTP layer: the handlers validate
    /// strength only, so a change routed through the CLI or any other caller would otherwise skip
    /// it entirely.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_password_change_is_rejected_when_it_repeats_a_recent_password() {
        let _guard = set_up().await;

        let email = "reusing@zo.dev";
        // `set_up` truncates the user tables but not the history a previous run left behind.
        infra_table::user_password_history::delete_all_for_user(email)
            .await
            .unwrap();
        let _ = infra_table::system_settings::create_table().await;
        db::password_policy::set_policy(&PasswordPolicy {
            history_count: 2,
            ..Default::default()
        })
        .await
        .unwrap();

        let resp = post_user(
            "dummy",
            UserRequest {
                email: email.to_string(),
                password: "Pass#1234567890".to_string(),
                role: common::meta::user::UserOrgRole {
                    base_role: UserRole::Admin,
                    custom_role: None,
                },
                first_name: "reuse".to_owned(),
                last_name: "".to_owned(),
                is_external: false,
                token: None,
            },
            "admin@zo.dev",
        )
        .await;
        assert!(resp.is_ok());

        assert_eq!(
            self_change_password(email, "Pass#1234567890", "Newpass#12345678")
                .await
                .status(),
            200
        );
        assert_eq!(
            self_change_password(email, "Newpass#12345678", "Pass#1234567890")
                .await
                .status(),
            400
        );
        assert_eq!(
            self_change_password(email, "Newpass#12345678", "Third#1234567890")
                .await
                .status(),
            200
        );

        db::password_policy::set_policy(&PasswordPolicy::default())
            .await
            .unwrap();
    }

    #[cfg(feature = "enterprise")]
    async fn self_change_password(email: &str, old: &str, new: &str) -> Response {
        update_user(
            "dummy",
            email,
            UserUpdateMode::SelfUpdate,
            email,
            UpdateUser {
                token: None,
                first_name: None,
                last_name: None,
                old_password: Some(old.to_string()),
                new_password: Some(new.to_string()),
                role: None,
                change_password: true,
                remove_lockout: false,
            },
        )
        .await
        .unwrap()
    }

    /// Clearing a lockout is the one administrative act that leaves no trace on the user record,
    /// so it has to be gated on its own: nothing else in the request tells the caller apart.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_only_an_administrator_can_clear_a_lockout() {
        let _guard = set_up().await;

        let email = "locked@zo.dev";
        // post_user refuses non-admin roles while OpenFGA is off, which it always is in unit tests.
        create_member(email, &[("dummy", UserRole::Viewer)]).await;

        infra_table::user_auth_state::insert_first_failure(email, 1)
            .await
            .unwrap();

        // The locked-out user is exactly who must not be able to lift their own lock.
        assert_eq!(
            clear_lockout(email, UserUpdateMode::SelfUpdate, email)
                .await
                .status(),
            403
        );
        assert_eq!(
            clear_lockout(email, UserUpdateMode::OtherUpdate, email)
                .await
                .status(),
            403,
            "a viewer administers nobody, itself included"
        );
        assert_eq!(
            infra_table::user_auth_state::get(email)
                .await
                .unwrap()
                .unwrap()
                .failed_attempts,
            1,
            "a refused request must not have touched the counters"
        );

        assert_eq!(
            clear_lockout(email, UserUpdateMode::OtherUpdate, "admin@zo.dev")
                .await
                .status(),
            200
        );
        assert_eq!(
            infra_table::user_auth_state::get(email)
                .await
                .unwrap()
                .unwrap()
                .failed_attempts,
            0
        );
    }

    #[cfg(feature = "enterprise")]
    async fn clear_lockout(email: &str, mode: UserUpdateMode, initiator: &str) -> Response {
        update_user(
            "dummy",
            email,
            mode,
            initiator,
            UpdateUser {
                token: None,
                first_name: None,
                last_name: None,
                old_password: None,
                new_password: None,
                role: None,
                change_password: false,
                remove_lockout: true,
            },
        )
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn test_add_user_to_org_validation() {
        let _guard = set_up().await;

        let resp = add_user_to_org(
            "dummy",
            "invalid-email",
            UserOrgRole {
                base_role: UserRole::User,
                custom_role: None,
            },
            "admin@zo.dev",
        )
        .await;
        assert!(resp.is_ok());
        let response = resp.unwrap();
        assert_eq!(response.status(), 400);

        let resp = add_user_to_org(
            "dummy",
            "nonexistent@example.com",
            UserOrgRole {
                base_role: UserRole::User,
                custom_role: None,
            },
            "admin@zo.dev",
        )
        .await;
        assert!(resp.is_ok());
        let response = resp.unwrap();
        assert_eq!(response.status(), 422);
    }

    #[tokio::test]
    async fn test_add_user_to_org_refuses_blocked_org() {
        use common::{infra::config::ORG_STATUS_CACHE, meta::organization::OrgStatus};

        let _guard = set_up().await;
        let org = "blockedaddorg";
        organization::check_and_create_org_without_ofga(org)
            .await
            .unwrap();
        create_new_user(
            DBUser {
                email: "joiner@example.com".to_string(),
                password: String::new(),
                salt: String::new(),
                first_name: "Joiner".to_string(),
                last_name: String::new(),
                password_ext: None,
                is_external: false,
                organizations: vec![UserOrg {
                    name: "dummy".to_string(),
                    org_name: "dummy".to_string(),
                    token: String::new(),
                    rum_token: None,
                    role: UserRole::User,
                }],
            },
            None,
        )
        .await
        .unwrap();
        let mut admin = ORG_USERS.get("dummy/admin@zo.dev").unwrap().clone();
        admin.org_id = org.to_string();
        ORG_USERS.insert(format!("{org}/admin@zo.dev"), admin);
        let role = || UserOrgRole {
            base_role: UserRole::User,
            custom_role: None,
        };

        ORG_STATUS_CACHE.insert(org.to_string(), OrgStatus::Deleting);
        let blocked = add_user_to_org(org, "joiner@example.com", role(), "admin@zo.dev").await;
        ORG_STATUS_CACHE.remove(org);
        assert_eq!(
            blocked.map(|r| r.status()).unwrap_err().kind(),
            std::io::ErrorKind::PermissionDenied,
            "a deleting org must refuse new members as a client error"
        );
        let active = add_user_to_org(org, "joiner@example.com", role(), "admin@zo.dev")
            .await
            .unwrap();
        assert_eq!(active.status(), 200);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_get_user_roles_by_org_id_with_org() {
        let roles = vec![
            "org1/admin".to_string(),
            "org1/editor".to_string(),
            "org2/viewer".to_string(),
        ];

        let filtered = get_user_roles_by_org_id(roles, Some("org1"));

        assert_eq!(filtered.len(), 2);
        assert!(filtered.iter().any(|r| r == "admin"));
        assert!(filtered.iter().any(|r| r == "editor"));
        assert!(!filtered.iter().any(|r| r == "viewer"));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_get_user_roles_by_org_id_without_org() {
        let roles = vec!["org1/admin".to_string(), "org2/viewer".to_string()];

        let filtered = get_user_roles_by_org_id(roles.clone(), None);

        // None org_id returns all roles
        assert_eq!(filtered.len(), 2);
        assert_eq!(filtered, roles);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_get_user_roles_by_org_id_no_matching_org() {
        let roles = vec!["org1/admin".to_string(), "org2/editor".to_string()];

        let filtered = get_user_roles_by_org_id(roles, Some("org3"));

        // No roles match org3
        assert_eq!(filtered.len(), 0);
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn test_get_user_roles_by_org_id_empty_roles() {
        let roles = vec![];

        let filtered = get_user_roles_by_org_id(roles, Some("org1"));

        assert_eq!(filtered.len(), 0);
    }

    // Visibility rules behind GET /api/invites (the pending-invitations screen, and
    // the invitations shown at cloud login when the user has no orgs).
    #[cfg(feature = "cloud")]
    mod invite_visibility {
        use super::*;

        const NOW: i64 = 1_000_000;
        const NOT_EXPIRED: i64 = 2_000_000;
        const EXPIRED: i64 = 500_000;

        /// Nothing is blocked — the "all orgs healthy" baseline.
        fn none_blocked(_org_id: &str) -> bool {
            false
        }

        /// Everything is blocked — stands in for pending_deletion / deleting.
        fn all_blocked(_org_id: &str) -> bool {
            true
        }

        #[test]
        fn shows_pending_invite_for_an_active_org() {
            let visible = is_invite_visible(
                "active-org",
                &InviteStatus::Pending,
                NOT_EXPIRED,
                true,
                NOW,
                none_blocked,
            );

            assert!(visible);
        }

        #[test]
        fn hides_pending_invite_when_org_is_deleted() {
            // The regression: a valid, unexpired, pending invite must still be
            // withheld once its org is soft-deleted, or accepting it logs the user out.
            let visible = is_invite_visible(
                "deleted-org",
                &InviteStatus::Pending,
                NOT_EXPIRED,
                true,
                NOW,
                all_blocked,
            );

            assert!(!visible);
        }

        #[test]
        fn hides_invite_for_deleted_org_even_when_not_filtering_by_pending() {
            // only_pending = false is the "list everything" path; the org gate
            // must not be conditional on it.
            let visible = is_invite_visible(
                "deleted-org",
                &InviteStatus::Pending,
                NOT_EXPIRED,
                false,
                NOW,
                all_blocked,
            );

            assert!(!visible);
        }

        #[test]
        fn hides_invite_for_deleted_org_regardless_of_invite_status() {
            for status in [
                InviteStatus::Pending,
                InviteStatus::Accepted,
                InviteStatus::Rejected,
                InviteStatus::Expired,
            ] {
                let visible =
                    is_invite_visible("deleted-org", &status, NOT_EXPIRED, false, NOW, all_blocked);

                assert!(!visible, "expected {status:?} invite to be hidden");
            }
        }

        #[test]
        fn blocks_only_the_deleted_org_and_leaves_others_visible() {
            // Guards against passing the wrong org_id into the block check.
            let is_org_blocked = |org_id: &str| org_id == "deleted-org";

            let deleted = is_invite_visible(
                "deleted-org",
                &InviteStatus::Pending,
                NOT_EXPIRED,
                true,
                NOW,
                is_org_blocked,
            );
            let active = is_invite_visible(
                "active-org",
                &InviteStatus::Pending,
                NOT_EXPIRED,
                true,
                NOW,
                is_org_blocked,
            );

            assert!(!deleted);
            assert!(active);
        }

        #[test]
        fn hides_non_pending_invites_when_only_pending_is_set() {
            for status in [
                InviteStatus::Accepted,
                InviteStatus::Rejected,
                InviteStatus::Expired,
            ] {
                let visible =
                    is_invite_visible("active-org", &status, NOT_EXPIRED, true, NOW, none_blocked);

                assert!(!visible, "expected {status:?} invite to be hidden");
            }
        }

        #[test]
        fn shows_non_pending_invites_when_only_pending_is_not_set() {
            let visible = is_invite_visible(
                "active-org",
                &InviteStatus::Accepted,
                NOT_EXPIRED,
                false,
                NOW,
                none_blocked,
            );

            assert!(visible);
        }

        #[test]
        fn hides_expired_pending_invite_when_only_pending_is_set() {
            let visible = is_invite_visible(
                "active-org",
                &InviteStatus::Pending,
                EXPIRED,
                true,
                NOW,
                none_blocked,
            );

            assert!(!visible);
        }

        #[test]
        fn treats_an_invite_expiring_exactly_now_as_expired() {
            // Boundary: the check is `expires_at > now`, not `>=`.
            let visible = is_invite_visible(
                "active-org",
                &InviteStatus::Pending,
                NOW,
                true,
                NOW,
                none_blocked,
            );

            assert!(!visible);
        }

        #[test]
        fn keeps_only_active_org_invites_when_filtering_a_mixed_list() {
            // End-to-end shape of the bug report: the user holds invites to both a
            // live org and a deleted one, and only the live one may reach the screen.
            let is_org_blocked = |org_id: &str| org_id == "deleted-org";
            let invites = [
                ("active-org", InviteStatus::Pending, NOT_EXPIRED),
                ("deleted-org", InviteStatus::Pending, NOT_EXPIRED),
                ("active-org", InviteStatus::Accepted, NOT_EXPIRED),
                ("expired-invite-org", InviteStatus::Pending, EXPIRED),
            ];

            let visible: Vec<&str> = invites
                .iter()
                .filter(|(org_id, status, expires_at)| {
                    is_invite_visible(org_id, status, *expires_at, true, NOW, is_org_blocked)
                })
                .map(|(org_id, ..)| *org_id)
                .collect();

            assert_eq!(visible, vec!["active-org"]);
        }
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn cloud_role_change_allows_member_roles_and_the_current_role_only() {
        use UserRole::*;

        use super::is_allowed_role_change;
        for (current, requested, allowed) in [
            (Viewer, Editor, true),
            (Editor, Admin, true),
            (Admin, User, true),
            (ServiceAccount, Viewer, true),
            (ServiceAccount, ServiceAccount, true),
            (Viewer, ServiceAccount, false),
            (Admin, Root, false),
            (Viewer, SreAgent, false),
        ] {
            assert_eq!(
                is_allowed_role_change(&current, &requested),
                allowed,
                "{current:?} -> {requested:?}"
            );
        }
    }

    #[cfg(feature = "cloud")]
    #[test]
    fn cloud_service_account_reuse_and_creation_rules() {
        use super::{ExistingAccount, service_account_refusal};
        let account = |is_sso: bool, memberships: &[(&str, UserRole)]| ExistingAccount {
            is_sso,
            memberships: memberships
                .iter()
                .map(|(org, role)| (org.to_string(), role.clone()))
                .collect(),
        };
        let sa = UserRole::ServiceAccount;
        let owned = account(false, &[("mine", sa.clone())]);
        let elsewhere = account(false, &[("theirs", sa.clone())]);
        let person = account(false, &[("mine", UserRole::Viewer), ("other", sa.clone())]);
        let converted_sso = account(true, &[("mine", sa.clone())]);
        let sre_agent = account(false, &[("mine", UserRole::SreAgent)]);
        let orphan = account(false, &[]);
        let controls = |org: &str| org == "mine";
        let cases: [(&str, Option<&ExistingAccount>, bool); 10] = [
            ("ci.acme@sa.internal", None, true),
            ("bot@company.com", None, false),
            ("x@openobserve.internal", None, false),
            ("ci.acme@sa.internal", Some(&owned), true),
            ("ci.other@sa.internal", Some(&elsewhere), false),
            ("jane@company.com", Some(&person), false),
            ("jane@company.com", Some(&converted_sso), false),
            (
                "o2-sre-agent.org-mine@openobserve.internal",
                Some(&sre_agent),
                false,
            ),
            (
                "o2-sre-agent.org-mine@openobserve.internal",
                Some(&owned),
                false,
            ),
            ("old@sa.internal", Some(&orphan), false),
        ];
        for (email, existing, allowed) in cases {
            let refusal = service_account_refusal(email, existing, controls);
            assert_eq!(refusal.is_none(), allowed, "{email}: {refusal:?}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn non_admin_cannot_change_meta_membership() {
        use config::META_ORG_ID;

        // SAFETY: nextest runs this test alone in its process; the settings are read after this.
        unsafe { std::env::set_var("O2_SSO_ADMIN_DOMAIN", "staff.test") };
        o2_dex::config::refresh_config().unwrap();
        let _guard = set_up().await;
        let (editor, admin, member, outsider) = (
            "ed@staff.test",
            "ad@staff.test",
            "member@staff.test",
            "out@staff.test",
        );
        create_member(editor, &[(META_ORG_ID, UserRole::Editor)]).await;
        create_member(admin, &[(META_ORG_ID, UserRole::Admin)]).await;
        create_member(member, &[(META_ORG_ID, UserRole::Viewer)]).await;
        create_member(outsider, &[("dummy", UserRole::Viewer)]).await;
        let edit = |initiator: &'static str, role: &str, first_name: Option<String>| {
            update_user(
                META_ORG_ID,
                member,
                UserUpdateMode::OtherUpdate,
                initiator,
                UpdateUser {
                    token: None,
                    first_name,
                    last_name: None,
                    old_password: None,
                    new_password: None,
                    role: Some(common::meta::user::UserRoleRequest {
                        role: role.to_string(),
                        custom: None,
                    }),
                    change_password: false,
                    remove_lockout: false,
                },
            )
        };
        let promote = |initiator: &'static str| edit(initiator, "editor", None);
        let editor_role = UserOrgRole {
            base_role: UserRole::Editor,
            custom_role: None,
        };
        for openfga in ["false", "true"] {
            // SAFETY: as above.
            unsafe { std::env::set_var("O2_OPENFGA_ENABLED", openfga) };
            o2_openfga::config::refresh_config().unwrap();
            let promoted = promote(editor).await.unwrap();
            let renamed = edit(editor, "viewer", Some(format!("Member {openfga}")))
                .await
                .unwrap();
            let added = add_user_to_org(META_ORG_ID, outsider, editor_role.clone(), editor)
                .await
                .unwrap();
            let removed = remove_user_from_org(META_ORG_ID, member, editor, RemovalTarget::Any)
                .await
                .unwrap();
            let new_admin = UserRequest {
                email: format!("new-{openfga}@staff.test"),
                password: "Pass#1234567890".to_string(),
                role: UserOrgRole {
                    base_role: UserRole::Admin,
                    custom_role: None,
                },
                first_name: "New".to_string(),
                last_name: String::new(),
                is_external: false,
                token: None,
            };
            let created = post_user(META_ORG_ID, new_admin, editor).await.unwrap();
            let rename_status = if openfga == "true" { 200 } else { 403 };
            for (change, response, status) in [
                ("role", promoted, 403),
                ("unchanged role, name edit", renamed, rename_status),
                ("add", added, 403),
                ("remove", removed, 403),
                ("create", created, 403),
            ] {
                assert_eq!(response.status(), status, "{change} with OpenFGA {openfga}");
            }
        }
        // SAFETY: as above.
        unsafe { std::env::set_var("O2_OPENFGA_ENABLED", "false") };
        o2_openfga::config::refresh_config().unwrap();
        assert_eq!(promote(admin).await.unwrap().status(), 200);
    }

    #[test]
    fn can_update_user_table() {
        use UserRole::*;
        use UserUpdateMode::*;

        let cases = [
            (CliUpdate, Root, false, false, true),
            (CliUpdate, ServiceAccount, false, false, true),
            (SelfUpdate, Root, false, false, true),
            (SelfUpdate, Admin, false, false, true),
            (SelfUpdate, Editor, false, false, true),
            (SelfUpdate, Viewer, false, false, true),
            (SelfUpdate, User, false, false, true),
            (SelfUpdate, ServiceAccount, false, false, false),
            (SelfUpdate, ServiceAccount, false, true, false),
            (SelfUpdate, SreAgent, false, false, false),
            (OtherUpdate, Admin, false, false, false),
            (OtherUpdate, ServiceAccount, false, false, false),
            (OtherUpdate, Viewer, false, false, false),
            (OtherUpdate, Admin, true, false, true),
            (OtherUpdate, ServiceAccount, true, false, true),
            (OtherUpdate, Viewer, false, true, true),
            (OtherUpdate, ServiceAccount, false, true, true),
        ];
        for (mode, target_role, is_admin, rbac_on, want) in cases {
            assert_eq!(
                can_update_user(&mode, &target_role, is_admin, rbac_on),
                want,
                "{mode:?} target={target_role:?} admin={is_admin} rbac={rbac_on}"
            );
        }
    }

    #[tokio::test]
    async fn non_admin_and_service_account_cannot_update_other_members_or_self_service_account() {
        let _guard = set_up().await;
        let org = "dummy";
        let admin = "org-admin@ghsa-pm8g.test";
        let sa_attacker = "sa-attacker@ghsa-pm8g.test";
        let sa_victim = "sa-victim@ghsa-pm8g.test";
        let viewer = "viewer@ghsa-pm8g.test";
        create_member(admin, &[(org, UserRole::Admin)]).await;
        create_member(sa_attacker, &[(org, UserRole::ServiceAccount)]).await;
        create_member(sa_victim, &[(org, UserRole::ServiceAccount)]).await;
        create_member(viewer, &[(org, UserRole::Viewer)]).await;

        let rename_admin = update_user(
            org,
            admin,
            UserUpdateMode::OtherUpdate,
            sa_attacker,
            UpdateUser {
                first_name: Some("Attacker".to_string()),
                last_name: Some("Renamed".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(rename_admin.status(), 403, "SA must not rename org admin");
        let admin_after = db::user::get(Some(org), admin).await.unwrap().unwrap();
        assert_eq!(admin_after.first_name, "Member");
        assert_eq!(admin_after.last_name, "User");

        let re_role_sa = update_user(
            org,
            sa_victim,
            UserUpdateMode::OtherUpdate,
            sa_attacker,
            UpdateUser {
                role: Some(common::meta::user::UserRoleRequest {
                    role: UserRole::Admin.to_string(),
                    custom: None,
                }),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            re_role_sa.status(),
            403,
            "SA must not change another SA's role"
        );
        let victim_after = db::user::get(Some(org), sa_victim).await.unwrap().unwrap();
        assert_eq!(victim_after.role, UserRole::ServiceAccount);

        let rename_sa = update_user(
            org,
            sa_victim,
            UserUpdateMode::OtherUpdate,
            sa_attacker,
            UpdateUser {
                first_name: Some("Hijacked".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(rename_sa.status(), 403, "SA must not rename another SA");
        let victim_after = db::user::get(Some(org), sa_victim).await.unwrap().unwrap();
        assert_eq!(victim_after.first_name, "Member");

        let sa_before = db::user::get(Some(org), sa_attacker)
            .await
            .unwrap()
            .unwrap();
        let sa_self_update = update_user(
            org,
            sa_attacker,
            UserUpdateMode::SelfUpdate,
            sa_attacker,
            UpdateUser {
                first_name: Some("SelfRenamed".to_string()),
                token: Some("chosen-token".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            sa_self_update.status(),
            403,
            "SA must not self-update its name or token"
        );
        let sa_after = db::user::get(Some(org), sa_attacker)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(sa_after.first_name, "Member");
        assert_eq!(sa_after.token, sa_before.token);

        let viewer_updates_other = update_user(
            org,
            admin,
            UserUpdateMode::OtherUpdate,
            viewer,
            UpdateUser {
                first_name: Some("ViewerEdit".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            viewer_updates_other.status(),
            403,
            "viewer must not update another member when RBAC is off"
        );

        let viewer_self_rename = update_user(
            org,
            viewer,
            UserUpdateMode::SelfUpdate,
            viewer,
            UpdateUser {
                first_name: Some("ViewerSelf".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(
            viewer_self_rename.status(),
            200,
            "viewer may still self-update its own name"
        );
        let viewer_after = db::user::get(Some(org), viewer).await.unwrap().unwrap();
        assert_eq!(viewer_after.first_name, "ViewerSelf");

        let admin_updates_sa = update_user(
            org,
            sa_victim,
            UserUpdateMode::OtherUpdate,
            admin,
            UpdateUser {
                first_name: Some("RenamedByAdmin".to_string()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        assert_eq!(admin_updates_sa.status(), 200, "org admin may update SA");
        let victim_after = db::user::get(Some(org), sa_victim).await.unwrap().unwrap();
        assert_eq!(victim_after.first_name, "RenamedByAdmin");
    }
}
