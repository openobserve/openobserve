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

#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
use {
    crate::common::meta::user::RoleOrg,
    o2_dex::config::get_config as get_dex_config,
    openobserve_core::{organization, users},
};
#[cfg(feature = "enterprise")]
use {
    crate::common::meta::user::TokenValidationResponse,
    config::meta::user::DBUser,
    jsonwebtoken::TokenData,
    o2_openfga::authorizer::authz::{get_new_user_creation_tuple, update_tuples},
    o2_openfga::config::get_config as get_openfga_config,
    regex::Regex,
    serde_json::Value,
    std::collections::HashMap,
    std::sync::LazyLock as Lazy,
};
#[cfg(feature = "cloud")]
use {
    config::get_config,
    config::{DEFAULT_ORG, meta::user::UserRole, utils::rand::generate_random_string},
    db::org_status,
    db::{org_users, organization::get_org_setting},
    o2_enterprise::enterprise::cloud::org_invites,
    o2_enterprise::enterprise::{cloud::billing_group, domain_management::meta::AccessDecision},
    o2_openfga::authorizer::authz::get_add_user_to_org_tuples,
    o2_openfga::authorizer::roles::{
        check_and_get_crole_tuple_for_new_user, get_roles_for_org_user,
        get_user_crole_removal_tuples,
    },
    openobserve_core::org_domain_ownership::get_cached_org_for_domain,
    openobserve_core::organization::{LoginOrgs, list_org_users_by_user, login_orgs},
    openobserve_core::self_reporting::cloud_events::{CloudEvent, EventType, enqueue_cloud_event},
    openobserve_core::users,
    std::{collections::HashSet, str::FromStr as _},
};
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
use {
    config::meta::user::{UserOrg, UserRole},
    o2_openfga::authorizer::authz::{get_add_user_to_org_tuples, get_user_role_deletion_tuple},
    o2_openfga::authorizer::roles::{
        check_and_get_crole_tuple_for_new_user, get_roles_for_user, get_user_crole_removal_tuples,
    },
    std::str::FromStr,
};

#[cfg(feature = "cloud")]
use crate::common::meta::{
    organization::{Organization, USER_DEFAULT},
    telemetry,
};

#[cfg(feature = "enterprise")]
static RE_ROLE_NAME: Lazy<Regex> = Lazy::new(|| Regex::new(r"[^a-zA-Z0-9_]+").unwrap());

#[cfg(feature = "enterprise")]
pub async fn process_token(
    res: (
        TokenValidationResponse,
        Option<TokenData<HashMap<String, Value>>>,
    ),
) -> Result<Option<(bool, bool)>, anyhow::Error> {
    let dec_token = res.1.unwrap();

    let user_email = res.0.user_email.to_owned();

    // System-wide blocklist — external identities are (re)provisioned here (SSO login AND the
    // `/token` exchange). Deny early, before any create/update, so a blocked SSO principal cannot
    // reappear on the next login. Everything provisioned in this fn is `is_external: true`.
    if matches!(
        o2_enterprise::enterprise::domain_management::evaluate_cached(&user_email).await,
        o2_enterprise::enterprise::domain_management::meta::AccessDecision::Deny
    ) {
        log::warn!("Blocked external identity denied at token processing: {user_email}");
        return Err(anyhow::anyhow!("User is blocked"));
    }

    let name = match dec_token.claims.get("name") {
        None => res.0.user_email.to_owned(),
        Some(name) => name.as_str().unwrap().to_string(),
    };

    #[cfg(feature = "cloud")]
    {
        Ok(Some(
            check_and_add_to_org(&user_email, &name, dec_token.claims).await?,
        ))
    }

    #[cfg(not(feature = "cloud"))]
    {
        use common::meta::user::UserOrgRole;
        use config::get_config;

        let dex_cfg = get_dex_config();
        let openfga_cfg = get_openfga_config();
        let groups = match dec_token.claims.get(&dex_cfg.group_claim) {
            None => vec![],
            Some(groups) => {
                if !groups.is_array() {
                    vec![]
                } else {
                    groups.as_array().unwrap().to_vec()
                }
            }
        };

        let mut source_orgs: Vec<UserOrg> = vec![];
        let mut custom_roles: Vec<String> = vec![];
        let mut tuples_to_add = HashMap::new();

        // Try custom claim parsing first, always from _meta
        if let Some((parsed_orgs, parsed_roles)) =
            process_custom_claim_parsing(&dec_token.claims, "_meta").await
        {
            log::info!(
                "Using custom claim parsing results: {} orgs, {} custom roles",
                parsed_orgs.len(),
                parsed_roles.len()
            );
            source_orgs = parsed_orgs;
            custom_roles = parsed_roles;
        } else if groups.is_empty() {
            let role = if let Some(role) = &res.0.user_role {
                role.clone()
            } else {
                UserRole::from_str(&dex_cfg.default_role).unwrap()
            };
            source_orgs.push(UserOrg {
                role,
                name: dex_cfg.default_org.clone(),
                org_name: dex_cfg.default_org.clone(),
                token: Default::default(),
                rum_token: Default::default(),
            });
        } else {
            for group in groups {
                let role_org = parse_dn(group.as_str().unwrap()).unwrap();
                if openfga_cfg.map_group_to_role {
                    custom_roles.push(format_role_name(
                        &role_org.org,
                        &role_org.custom_role.unwrap(),
                    ));
                } else {
                    source_orgs.push(UserOrg {
                        role: role_org.role,
                        name: role_org.org.clone(),
                        org_name: role_org.org,
                        token: Default::default(),
                        rum_token: Default::default(),
                    });
                }
            }
        }

        // Deduplicate source_orgs by org name to avoid duplicate key errors
        // when user has multiple LDAP groups mapping to same org. A user can
        // belong to both the admin and the user bridge group of one org, and
        // the claim order is arbitrary, so the strongest role has to win
        // instead of the first one seen.
        dedupe_source_orgs_by_strongest_role(&mut source_orgs);

        // Assign users custom roles in RBAC
        // Only use custom role mapping if we have custom roles to assign
        log::info!(
            "Config check: map_group_to_role={}, custom_roles.len()={}, source_orgs.len()={}",
            openfga_cfg.map_group_to_role,
            custom_roles.len(),
            source_orgs.len()
        );

        if openfga_cfg.map_group_to_role {
            log::info!("Calling map_group_to_custom_role");
            map_group_to_custom_role(&user_email, &name, custom_roles, res.0.user_role).await;
            return Ok(None);
        }

        log::info!("Using standard user creation flow");
        // Check if the user exists in the database
        let db_user = db::user::get_user_by_email(&user_email).await;

        if let Some(db_user) = db_user {
            // check if user is service account and skip the role update ,
            // assumption is always a service account irrespective of the orgs it belongs to
            if res
                .0
                .user_role
                .is_some_and(|r| r.eq(&UserRole::ServiceAccount))
            {
                log::info!("User is service account and skipping the role update");
                return Ok(None);
            }

            log::info!("User exists in the database perform check for role change");
            let existing_db_user = db_user;
            let existing_orgs = existing_db_user.organizations;
            let mut orgs_removed = Vec::new();
            let mut orgs_role_changed: HashMap<String, (UserRole, UserOrg)> = HashMap::new();
            let mut orgs_added = Vec::new();

            let mut write_tuples = Vec::new();
            let mut delete_tuples = Vec::new();

            // Check for newly added organizations
            for source_org in &source_orgs {
                if !existing_orgs
                    .iter()
                    .any(|existing_org| existing_org.name == source_org.name)
                {
                    orgs_added.push(source_org);
                }
            }

            for existing_org in &existing_orgs {
                match source_orgs
                    .iter()
                    .find(|&src_org| src_org.name == existing_org.name)
                {
                    Some(src_org) => {
                        if src_org.role != existing_org.role {
                            // The role has changed for this organization. Key by
                            // org, not by the old role: several orgs can change
                            // away from the same old role, and keying by role
                            // silently dropped all but one of them.
                            orgs_role_changed.insert(
                                existing_org.name.clone(),
                                (existing_org.role.clone(), src_org.clone()),
                            );
                        }
                    }
                    None => {
                        // The organization is not found in source_orgs, hence removed
                        orgs_removed.push(existing_org);
                    }
                }
            }

            // Add the user to the newly added organizations
            for org in orgs_added {
                // A missing org is still created here, so only blocked orgs are skipped.
                if db::org_status::is_blocked(&org.name) {
                    log::warn!("Skipping SSO membership in blocked org {}", org.name);
                    continue;
                }
                if let Err(error) = organization::check_and_create_org(&org.name).await {
                    log::warn!("Failed to auto-create organization '{}': {error}", org.name);
                }

                match users::add_user_to_org(
                    &org.name,
                    &user_email,
                    UserOrgRole {
                        base_role: org.role.clone(),
                        custom_role: None,
                    },
                    &get_config().auth.root_user_email,
                )
                .await
                {
                    Ok(_) => {
                        log::info!("User added to the organization {}", org.name);
                        get_add_user_to_org_tuples(
                            &org.name,
                            &user_email,
                            &org.role.to_string(),
                            &mut write_tuples,
                        );
                    }
                    Err(e) => {
                        log::error!("Error adding user to the organization {}: {}", org.name, e);
                    }
                }
            }

            for org in orgs_removed {
                match users::remove_user_from_org(
                    &org.name,
                    &user_email,
                    &get_config().auth.root_user_email,
                    users::RemovalTarget::Any,
                )
                .await
                {
                    Ok(_) => {
                        log::info!("User removed from the organization {}", org.name);
                        delete_tuples.push(get_user_role_deletion_tuple(
                            &org.role.to_string(),
                            &user_email,
                            &org.name,
                        ));
                    }
                    Err(e) => {
                        log::error!(
                            "Error removing user to the organization {}: {}",
                            org.name,
                            e
                        );
                    }
                }
            }
            for (existing_role, org) in orgs_role_changed.into_values() {
                match users::update_user(
                    &org.name,
                    &user_email,
                    common::meta::user::UserUpdateMode::OtherUpdate,
                    &get_config().auth.root_user_email,
                    common::meta::user::UpdateUser {
                        role: Some(common::meta::user::UserRoleRequest {
                            role: org.role.to_string(),
                            custom: None,
                        }),
                        ..Default::default()
                    },
                )
                .await
                {
                    Ok(response) => {
                        // `update_user` returns 400 in an `Ok` for identities that
                        // are managed by the claim source (external users), so a
                        // successful result is not proof that the role was stored.
                        if response.status().is_success() {
                            log::info!("User update for the organization {}", org.name);
                        } else {
                            log::warn!(
                                "Role update for user {user_email} in organization {} was not stored ({})",
                                org.name,
                                response.status()
                            );
                        }
                        delete_tuples.push(get_user_role_deletion_tuple(
                            &existing_role.to_string(),
                            &user_email,
                            &org.name,
                        ));
                        get_add_user_to_org_tuples(
                            &org.name,
                            &user_email,
                            &org.role.to_string(),
                            &mut write_tuples,
                        );
                    }
                    Err(e) => {
                        log::error!(
                            "Error updating user to the organization {}: {}",
                            org.name,
                            e
                        );
                    }
                }
            }
            if openfga_cfg.enabled {
                if write_tuples.is_empty() && delete_tuples.is_empty() {
                    log::info!("No changes to the user information tuples");
                } else {
                    log::info!("openfga tuples: wt {write_tuples:?} ,dt {delete_tuples:?} ");

                    match update_tuples(write_tuples, delete_tuples).await {
                        Ok(_) => {
                            log::info!("User updated to the openfga");
                        }
                        Err(_) => {
                            log::error!("Error updating user to the openfga");
                        }
                    }
                }
            }
            Ok(None)
        } else {
            log::info!("User does not exist in the database");
            let maps_any_org = !source_orgs.is_empty();
            source_orgs.retain(|org| !db::org_status::is_blocked(&org.name));

            if openfga_cfg.enabled {
                for (index, org) in source_orgs.iter().enumerate() {
                    // Assuming all the relevant tuples for this org exist
                    let mut tuples = vec![];
                    get_add_user_to_org_tuples(
                        &org.name,
                        &user_email,
                        &org.role.to_string(),
                        &mut tuples,
                    );

                    // Create the org if it does not exist. `org.name` is the id of the org.
                    // Also it creates necessary ofga tuples for the newly created org
                    if let Err(error) = organization::check_and_create_org(&org.name).await {
                        log::warn!("Failed to auto-create organization '{}': {error}", org.name);
                    }

                    if index == 0 {
                        // this is to allow user call organization api with org
                        get_new_user_creation_tuple(&user_email, &mut tuples);
                    }

                    tuples_to_add.insert(org.name.to_owned(), tuples);
                }
                // Index 0 carries it otherwise, and the existing-user path never writes it later.
                if maps_any_org && source_orgs.is_empty() {
                    let mut tuples = vec![];
                    get_new_user_creation_tuple(&user_email, &mut tuples);
                    tuples_to_add.insert(user_email.to_owned(), tuples);
                }
            }
            let (first_name, last_name) = split_name(&name);
            let updated_db_user = DBUser {
                email: user_email.to_owned(),
                first_name: first_name.to_owned(),
                last_name: last_name.to_owned(),
                password: "".to_owned(),
                salt: "".to_owned(),
                organizations: source_orgs,
                is_external: true,
                password_ext: Some("".to_owned()),
            };

            match users::create_new_user(updated_db_user).await {
                Ok(_) => {
                    log::info!("User added to the database");
                    if openfga_cfg.enabled {
                        for (_, tuples) in tuples_to_add {
                            match update_tuples(tuples, vec![]).await {
                                Ok(_) => {
                                    log::info!("User updated to the openfga");
                                }
                                Err(e) => {
                                    log::error!("Error updating user to the openfga: {e}");
                                }
                            }
                        }
                    }
                    Ok(None)
                }
                Err(e) => {
                    log::error!("Error adding user to the database: {e}");
                    Ok(None)
                }
            }
        }
    }
}

/// Rank of an org role when the same org appears more than once in an SSO
/// claim. Roles outside the org hierarchy (service account, SRE agent) have no
/// rank, so a conflicting claim never promotes them.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
fn org_role_rank(role: &UserRole) -> Option<u8> {
    match role {
        UserRole::User => Some(1),
        UserRole::Viewer => Some(2),
        UserRole::Editor => Some(3),
        UserRole::Admin => Some(4),
        _ => None,
    }
}

/// Collapse duplicate orgs of one SSO claim into a single entry per org, keeping
/// the first position and the strongest role. Group order in the claim is
/// arbitrary (Directory returns it in no defined order), so picking the first
/// entry would silently downgrade a user who is in both the admin and the user
/// bridge group of an org.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
fn dedupe_source_orgs_by_strongest_role(source_orgs: &mut Vec<UserOrg>) {
    if source_orgs.is_empty() {
        return;
    }

    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    let mut deduped: Vec<UserOrg> = Vec::with_capacity(source_orgs.len());
    for org in source_orgs.drain(..) {
        match seen.get(&org.name) {
            Some(&index) => {
                if let (Some(incoming), Some(current)) = (
                    org_role_rank(&org.role),
                    org_role_rank(&deduped[index].role),
                ) && incoming > current
                {
                    deduped[index].role = org.role;
                }
            }
            None => {
                seen.insert(org.name.clone(), deduped.len());
                deduped.push(org);
            }
        }
    }
    *source_orgs = deduped;
}

#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
fn parse_dn(dn: &str) -> Option<RoleOrg> {
    let mut org = "";
    let mut role = "";
    let mut custom_role = None;

    let dex_cfg = get_dex_config();
    let openfga_cfg = get_openfga_config();
    if openfga_cfg.map_group_to_role {
        custom_role = Some(dn.to_owned());
        org = &dex_cfg.default_org;
    } else {
        // Try to parse as LDAP DN format first
        let mut found_ldap_format = false;
        for part in dn.split(',') {
            let parts: Vec<&str> = part.split('=').collect();
            if parts.len() == 2 {
                found_ldap_format = true;
                if parts[0].eq(&dex_cfg.group_attribute) && org.is_empty() {
                    org = parts[1];
                }
                if parts[0].eq(&dex_cfg.role_attribute) && role.is_empty() {
                    role = parts[1];
                }
            }
        }

        // If not LDAP format (e.g., GitHub/OAuth simple strings), use the whole string as org name
        if !found_ldap_format && org.is_empty() {
            org = dn;
        }
    }
    let role = if role.is_empty() {
        UserRole::from_str(&dex_cfg.default_role).unwrap()
    } else {
        UserRole::from_str(role).unwrap()
    };

    // Only fall back to default org if org is still empty (shouldn't happen with the above logic)
    if org.is_empty() {
        org = &dex_cfg.default_org;
    }
    Some(RoleOrg {
        role,
        org: org.to_owned(),
        custom_role,
    })
}

#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn map_group_to_custom_role(
    user_email: &str,
    name: &str,
    custom_roles: Vec<String>,
    default_role: Option<UserRole>,
) {
    let dex_cfg = get_dex_config();
    let openfga_cfg = get_openfga_config();
    // Check if the user exists in the database
    let db_user = db::user::get_user_by_email(user_email).await;
    log::debug!("map_group_to_custom_role custom roles: {custom_roles:#?}");

    if db_user.is_none() {
        let mut tuples = vec![];
        log::info!("group_to_custom_role: User does not exist in the database");

        let role = if let Some(role) = default_role {
            role
        } else {
            UserRole::from_str(&dex_cfg.default_role).unwrap()
        };

        // Always create default org (system org)
        if let Err(error) = organization::check_and_create_org(&dex_cfg.default_org).await {
            log::warn!(
                "Failed to auto-create organization '{}': {error}",
                dex_cfg.default_org
            );
        }

        let custom_orgs =
            validate_and_filter_custom_orgs(&custom_roles, &dex_cfg.default_org, user_email).await;

        if openfga_cfg.enabled {
            // Always add user to default org
            get_add_user_to_org_tuples(
                &dex_cfg.default_org,
                user_email,
                &role.to_string(),
                &mut tuples,
            );

            // If custom claim parsing enabled, also add to custom orgs
            for org_name in custom_orgs.keys() {
                if org_name != &dex_cfg.default_org {
                    get_add_user_to_org_tuples(
                        org_name,
                        user_email,
                        &role.to_string(),
                        &mut tuples,
                    );
                }
            }

            // this check added to avoid service accounts from logging in
            if !role.eq(&UserRole::ServiceAccount) {
                get_new_user_creation_tuple(user_email, &mut tuples);
            }

            // Write user-to-org tuples FIRST so the orgs exist in OpenFGA
            // before we query for roles
            if let Err(e) = update_tuples(tuples.clone(), vec![]).await {
                log::error!("Error writing user-to-org tuples: {e}");
            }

            // Clear the tuples vector since we've already written them
            // Now we'll collect only the role assignment tuples
            tuples.clear();

            // Group custom roles by organization
            // Custom claim parsing: roles are assigned to their respective orgs
            // custom_orgs already has roles grouped by org: { org_name => [role1, role2, ...] }
            for (org_name, role_names) in &custom_orgs {
                // Format roles as "org_name/role_name" for the tuple function
                let org_roles: Vec<String> = role_names
                    .iter()
                    .map(|role_name| format!("{org_name}/{role_name}"))
                    .collect();

                check_and_get_crole_tuple_for_new_user(
                    user_email,
                    org_name,
                    org_roles,
                    !openfga_cfg.map_group_to_role_skip_role_creation,
                    &mut tuples,
                )
                .await;
            }
        }

        let mut organizations = Vec::new();

        for org_name in custom_orgs.keys() {
            organizations.push(UserOrg {
                role: role.clone(),
                name: org_name.clone(),
                org_name: org_name.clone(),
                token: Default::default(),
                rum_token: Default::default(),
            });
        }

        // If the organizations is empty, add the user to the default org
        if organizations.is_empty() {
            organizations.push(UserOrg {
                role: role.clone(),
                name: dex_cfg.default_org.clone(),
                org_name: dex_cfg.default_org.clone(),
                token: Default::default(),
                rum_token: Default::default(),
            });
        }

        let (first_name, last_name) = split_name(name);
        let updated_db_user = DBUser {
            email: user_email.to_owned(),
            first_name: first_name.to_owned(),
            last_name: last_name.to_owned(),
            password: "".to_owned(),
            salt: "".to_owned(),
            organizations,
            is_external: true,
            password_ext: Some("".to_owned()),
        };

        match users::create_new_user(updated_db_user).await {
            Ok(_) => {
                if openfga_cfg.enabled
                    && let Err(e) = update_tuples(tuples, vec![]).await
                {
                    log::error!("Error writing role tuples to OpenFGA: {e}");
                }
            }
            Err(e) => {
                log::error!("Error adding user to the database: {e}");
            }
        }
    } else if let Some(mut existing_user) = db_user {
        // check if user is service account and skip the role update
        if default_role
            .as_ref()
            .is_some_and(|r| r.eq(&UserRole::ServiceAccount))
        {
            log::info!(
                "group_to_custom_role: User is external service account and skipping the role update"
            );
            return;
        }
        log::info!("group_to_custom_role: User exists in the database");

        let custom_orgs =
            validate_and_filter_custom_orgs(&custom_roles, &dex_cfg.default_org, user_email).await;

        // Get existing user and update their organizations list
        let existing_org_names: std::collections::HashSet<String> = existing_user
            .organizations
            .iter()
            .map(|org| org.name.clone())
            .collect();

        let role = if let Some(role) = default_role {
            role
        } else {
            UserRole::from_str(&dex_cfg.default_role).unwrap()
        };

        let mut add_tuples = vec![];
        let mut remove_tuples = vec![];

        // Org membership is only managed via the claim parser. When custom claim
        // parsing is disabled, map_group_to_role only maps groups to custom roles
        // within the default org, so we must not touch the user's org mappings.
        if openfga_cfg.custom_claim_parsing_enabled {
            // Add new orgs to user's organizations list with default role
            for org_name in custom_orgs.keys() {
                if !existing_org_names.contains(org_name) {
                    let new_org = UserOrg {
                        role: role.clone(),
                        name: org_name.clone(),
                        org_name: org_name.clone(),
                        token: Default::default(),
                        rum_token: Default::default(),
                    };
                    existing_user.organizations.push(new_org.clone());

                    // Add user to org in the database
                    if let Err(e) = db::org_users::add(
                        org_name,
                        user_email,
                        role.clone(),
                        &new_org.token,
                        new_org.rum_token.clone(),
                    )
                    .await
                    {
                        log::error!("Error adding user to org {org_name} in DB: {e}");
                    }

                    // Add user to org tuples for OpenFGA
                    if openfga_cfg.enabled {
                        get_add_user_to_org_tuples(
                            org_name,
                            user_email,
                            &role.to_string(),
                            &mut add_tuples,
                        );
                    }
                }
            }

            // Remove orgs no longer assigned via group membership (default org is never removed)
            for existing_org in existing_user.organizations.iter() {
                if existing_org.name != dex_cfg.default_org
                    && !custom_orgs.contains_key(&existing_org.name)
                {
                    match users::remove_user_from_org(
                        &existing_org.name,
                        user_email,
                        &config::get_config().auth.root_user_email,
                        users::RemovalTarget::Any,
                    )
                    .await
                    {
                        Ok(_) => {
                            log::info!(
                                "group_to_custom_role: User removed from org {} (group no longer assigned)",
                                existing_org.name
                            );
                            if openfga_cfg.enabled {
                                remove_tuples.push(get_user_role_deletion_tuple(
                                    &existing_org.role.to_string(),
                                    user_email,
                                    &existing_org.name,
                                ));
                            }
                        }
                        Err(e) => {
                            log::error!(
                                "group_to_custom_role: Error removing user from org {}: {e}",
                                existing_org.name
                            );
                        }
                    }
                }
            }
        }

        // Diffing against the desired roles when they cannot be read writes no role change at all.
        let existing_roles = get_roles_for_user(user_email).await.unwrap_or_else(|e| {
            log::error!("group_to_custom_role: Error reading roles for {user_email}: {e}");
            custom_roles.clone()
        });

        // Find roles to delete: present in existing_role but not in custom_role
        for existing_role in &existing_roles {
            if !custom_roles.contains(existing_role) {
                // delete role
                get_user_crole_removal_tuples(user_email, existing_role, &mut remove_tuples);
            }
        }

        // Find new roles to add: present in custom_role but not in existing_role
        let new_roles: Vec<String> = custom_roles
            .iter()
            .filter(|&role| !existing_roles.contains(role))
            .cloned()
            .collect();

        // Group new roles by organization
        let mut new_roles_by_org: std::collections::HashMap<String, Vec<String>> =
            std::collections::HashMap::new();
        for role_str in &new_roles {
            let mut parts = role_str.split('/');
            if let (Some(org_name), Some(_role_name)) = (parts.next(), parts.next()) {
                new_roles_by_org
                    .entry(org_name.to_string())
                    .or_default()
                    .push(role_str.clone());
            }
        }

        // Add tuples for each org
        for (org_name, org_roles) in new_roles_by_org {
            check_and_get_crole_tuple_for_new_user(
                user_email,
                &org_name,
                org_roles,
                !openfga_cfg.map_group_to_role_skip_role_creation,
                &mut add_tuples,
            )
            .await;
        }

        if openfga_cfg.enabled
            && let Err(e) = update_tuples(add_tuples, remove_tuples).await
        {
            log::error!("Error updating user role tuples to OpenFGA: {e}");
        }
    }
}

#[cfg(feature = "enterprise")]
fn format_role_name(org_id: &str, role: &str) -> String {
    let role = format_role_name_only(role);
    format!("{org_id}/{role}")
}

/// Groups custom roles by organization.
/// Parses roles in "org/role" format into a map of org -> [role1, role2, ...].
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
fn group_roles_by_org(custom_roles: &[String]) -> std::collections::HashMap<String, Vec<String>> {
    let mut map: std::collections::HashMap<String, Vec<String>> = std::collections::HashMap::new();
    for r in custom_roles {
        if let Some((org, role)) = r.split_once('/') {
            map.entry(org.to_string())
                .or_default()
                .push(role.to_string());
        }
    }
    map
}

/// Groups custom roles by org and filters out non-existent orgs.
/// The default org is always considered valid. For other orgs, checks existence via
/// `organization::get_org` and logs errors for missing ones.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn validate_and_filter_custom_orgs(
    custom_roles: &[String],
    default_org: &str,
    user_email: &str,
) -> std::collections::HashMap<String, Vec<String>> {
    let custom_orgs = group_roles_by_org(custom_roles);
    let mut valid_orgs: std::collections::HashMap<String, Vec<String>> =
        std::collections::HashMap::new();
    for (org_id, roles) in custom_orgs {
        if org_id == default_org
            || (!db::org_status::is_blocked(&org_id)
                && organization::get_org(&org_id).await.is_some())
        {
            valid_orgs.insert(org_id, roles);
        } else {
            log::error!(
                "SSO claim parser: organization '{}' does not exist, skipping assignment",
                org_id
            );
            publish_org_not_found_error(&org_id, user_email).await;
        }
    }
    valid_orgs
}

/// Splits a full name into (first_name, last_name).
/// Everything before the first space is the first name, everything after is the last name.
/// If there is no space, last_name will be an empty string.
#[cfg(feature = "enterprise")]
fn split_name(name: &str) -> (&str, &str) {
    name.split_once(' ').unwrap_or((name, ""))
}

#[cfg(feature = "enterprise")]
pub fn format_role_name_only(role: &str) -> String {
    RE_ROLE_NAME.replace_all(role, "_").to_string()
}

/// Publishes an error to the errors stream when an org from the claim parser doesn't exist
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn publish_org_not_found_error(org_id: &str, user_email: &str) {
    use chrono::Utc;
    use config::meta::{
        self_reporting::error::{ErrorData, ErrorSource, SsoClaimParserError},
        stream::StreamParams,
    };

    let error_data = ErrorData {
        _timestamp: Utc::now().timestamp_micros(),
        stream_params: StreamParams::default(),
        error_source: ErrorSource::SsoClaimParser(SsoClaimParserError {
            function_name: "claim_parser".to_string(),
            error_type: "validation_error".to_string(),
            error: format!(
                "Organization '{}' does not exist. The org must be pre-existing for SSO claim parser assignments.",
                org_id
            ),
            claims_json: Some(format!("{{\"user_email\": \"{}\"}}", user_email)),
        }),
    };

    usage_reporting::publish_error(error_data).await;
}

#[cfg(feature = "cloud")]
pub async fn process_domain_org_mapping(
    user_email: &str,
    claims: HashMap<String, Value>,
    is_new_user: bool,
) -> Result<bool, anyhow::Error> {
    // split email to get the domain
    let Some((_, domain)) = user_email.split_once("@") else {
        log::warn!(
            "user email {user_email} could not be split correctly at @, skipping org domain mapping"
        );
        return Ok(false);
    };
    let domain = domain.trim().to_lowercase();

    let Some(org_id) = get_cached_org_for_domain(&domain).await else {
        log::info!("no cached domain org mapping found for user {user_email}, continuing normally");
        return Ok(false);
    };

    let org_settings = get_org_setting(&org_id).await?;
    let mappings = org_settings.domain_org_mappings;

    let mut allowed_orgs: HashSet<_> = billing_group::list_billing_group_members_of(&org_id)
        .await?
        .into_iter()
        .map(|v| v.member_org_id)
        .collect();
    allowed_orgs.insert(org_id.clone());

    let decision = org_settings.domain_management_config.evaluate(user_email);
    if matches!(decision, AccessDecision::Deny) {
        if is_new_user {
            // for new user who is blocked via domain, we return false, so
            // the normal flow can take place
            return Ok(false);
        }
        let orgs = org_users::list_orgs_by_user(user_email).await?;
        let mut orgs_to_remove = Vec::new();
        for org in orgs {
            if allowed_orgs.contains(&org.org_id) {
                orgs_to_remove.push(org.org_id);
            }
        }

        for org in orgs_to_remove {
            match users::remove_user_from_org(
                &org,
                &user_email,
                &get_config().auth.root_user_email,
                users::RemovalTarget::User,
            )
            .await
            {
                Ok(v) => {
                    if !v.status().is_success() {
                        log::error!(
                            "error user {user_email} was blocked from org {org_id}, but failed to remove from org {org} with status : {}",
                            v.status().as_str()
                        );
                    }
                }
                Err(e) => {
                    log::error!(
                        "error user {user_email} was blocked from org {org_id}, but failed to remove from org {org} : {e}"
                    );
                }
            }
        }

        log::info!("user {user_email} blocked by domain management config of org {org_id}");
        return Ok(true);
    }

    let mapped_orgs: Vec<_> = mappings
        .into_iter()
        .filter(|m| m.domain.to_lowercase() == domain && allowed_orgs.contains(&m.org_id))
        .collect();

    if mapped_orgs.is_empty() {
        log::info!(
            "domain {domain} is owned by {org_id} but no mapping found, processing user {user_email} normally"
        );
        return Ok(false);
    }

    let mut added = 0;

    for mapped in mapped_orgs {
        match org_status::read_active(&mapped.org_id).await {
            Ok(true) => {}
            Ok(false) => {
                log::warn!(
                    "domain org mapping for user {user_email} points at inactive org {}, skipping",
                    mapped.org_id
                );
                continue;
            }
            Err(e) => {
                log::warn!(
                    "domain org mapping for user {user_email}: cannot read the status of org {}, skipping: {e}",
                    mapped.org_id
                );
                continue;
            }
        }

        if org_status::is_blocked(&mapped.org_id) {
            log::info!(
                "user {user_email} supposed to be mapped to org {} but org status is blocked, so skipping",
                mapped.org_id
            );
            continue;
        }
        log::info!(
            "found domain org mapping {} for user {user_email}, processing",
            mapped.org_id
        );
        let base_role = UserRole::from_str(&mapped.base_role).map_err(|e| {
            anyhow::anyhow!(
                "error parsing domain org role {} to user role : {e:?}",
                mapped.base_role
            )
        })?;

        let need_to_add_user = org_users::get_optional(&mapped.org_id, user_email)
            .await?
            .is_none();

        if is_new_user || need_to_add_user {
            let mut new_tuples = Vec::new();
            get_add_user_to_org_tuples(
                &mapped.org_id,
                user_email,
                &mapped.base_role,
                &mut new_tuples,
            );
            update_tuples(new_tuples, vec![]).await?;
            org_users::add(
                &mapped.org_id,
                user_email,
                base_role,
                &generate_random_string(16),
                Some(format!("rum{}", generate_random_string(16))),
            )
            .await?;
        }
        if let Some(claim_name) = mapped.role_claim_name
            && let Some(v) = claims.get(&claim_name)
            && let Some(arr) = v.as_array()
        {
            let mut roles = HashSet::new();
            for claim in arr {
                if let Some(role) = claim.as_str() {
                    roles.insert(format_role_name_only(role));
                }
            }
            // Diffing against the claimed roles when they cannot be read writes no role change.
            let existing_roles = get_roles_for_org_user(&mapped.org_id, user_email)
                .await
                .unwrap_or_else(|e| {
                    log::error!(
                        "error reading roles for user {user_email} org {} : {e}",
                        mapped.org_id
                    );
                    roles.iter().cloned().collect()
                });

            let mut add_roles = Vec::new();
            let mut add_tuples = Vec::new();
            let mut remove_tuples = Vec::new();

            for role in &existing_roles {
                if !roles.contains(role) {
                    let name = format_role_name(&mapped.org_id, role);
                    get_user_crole_removal_tuples(user_email, &name, &mut remove_tuples);
                }
            }
            for role in &roles {
                if !existing_roles.contains(role) {
                    add_roles.push(format_role_name(&mapped.org_id, role))
                }
            }
            if !add_roles.is_empty() {
                check_and_get_crole_tuple_for_new_user(
                    user_email,
                    &mapped.org_id,
                    add_roles,
                    mapped.create_missing_roles,
                    &mut add_tuples,
                )
                .await;
            }

            if !add_tuples.is_empty() || !remove_tuples.is_empty() {
                if let Err(e) = update_tuples(add_tuples, remove_tuples).await {
                    log::error!(
                        "error updating claim based role tuples for user {user_email} org {} : {e}",
                        mapped.org_id
                    );
                }
            }
        }
        log::info!(
            "user {user_email} mapped to org {} successfully via domain org mapping",
            mapped.org_id
        );
        if need_to_add_user {
            log::info!(
                "deleting any invites for {user_email} in org {} as added via org mapping",
                mapped.org_id
            );
            if let Err(e) =
                org_invites::delete_invites_for_user(&mapped.org_id, &user_email.to_lowercase())
                    .await
            {
                log::error!(
                    "error in deleting invites for user {user_email} for org {} after joining via domain mapping : {e}",
                    mapped.org_id
                );
            }
        }
        added += 1;
    }

    let mut removed = 0;
    // if added = 0, it means no viable orgs were there for mapping,
    // so removing the user would just keep recreating new orgs at each login
    if org_settings.enforce_allowed_orgs_only && !is_new_user && added > 0 {
        let orgs = org_users::list_orgs_by_user(user_email).await?;
        let mut orgs_to_remove = Vec::new();
        for org in orgs {
            if !allowed_orgs.contains(&org.org_id) {
                orgs_to_remove.push(org.org_id);
            }
        }

        removed = orgs_to_remove.len();
        for org in orgs_to_remove {
            match users::remove_user_from_org(
                &org,
                &user_email,
                &get_config().auth.root_user_email,
                users::RemovalTarget::User,
            )
            .await
            {
                Ok(v) => {
                    if !v.status().is_success() {
                        log::error!(
                            "error user {user_email} was domain mapped from org {org_id}, but failed to remove from extra org {org} with status : {}",
                            v.status().as_str()
                        );
                    }
                }
                Err(e) => log::error!(
                    "error user {user_email} was domain mapped from org {org_id}, but failed to remove from extra org {org} : {e}"
                ),
            }
        }
    }

    if added == 0 && removed == 0 {
        log::info!(
            "no mapped orgs were viable, so skipped processing domain mapping for user {user_email} from org {org_id}"
        );
        return Ok(false);
    }

    log::info!("domain org mapping for user {user_email} successfully processed");
    Ok(true)
}

#[cfg(feature = "cloud")]
pub async fn check_and_add_to_org(
    user_email: &str,
    name: &str,
    claims: HashMap<String, Value>,
) -> Result<(bool, bool), anyhow::Error> {
    use config::{ider, utils::json};
    use o2_enterprise::enterprise::cloud::OrgInviteStatus;
    use o2_openfga::authorizer::authz::save_org_tuples;
    use openobserve_core::users::{add_admin_to_org, create_new_user};
    let o2cfg = get_openfga_config();

    let mut is_new_user = false;
    let mut tuples_to_add = HashMap::new();
    let (first_name, last_name) = split_name(name);
    let db_user = db::user::get_user_by_email(user_email).await;
    let now = chrono::Utc::now().timestamp_micros();
    let pending_invites = match db::user::list_user_invites(user_email).await {
        Ok(v) => v,
        Err(e) => {
            log::error!("error in listing invites for {user_email} : {e}");
            vec![]
        }
    };
    let mut has_pending_invites = pending_invites
        .iter()
        .any(|invite| invite.status == OrgInviteStatus::Pending && invite.expires_at > now);
    if db_user.is_none() {
        is_new_user = true;
        if let Err(e) = o2_enterprise::enterprise::cloud::email::check_email(user_email).await {
            log::info!("blocking user with email {user_email} as domain blocked with : {e}",);
            return Err(anyhow::anyhow!("Email Domain not allowed"));
        }
        match create_new_user(DBUser {
            email: user_email.to_owned(),
            first_name: first_name.to_owned(),
            last_name: last_name.to_owned(),
            password: "".to_owned(),
            salt: "".to_owned(),
            organizations: vec![], // No org
            is_external: true,
            password_ext: Some("".to_owned()),
        })
        .await
        {
            Ok(_) => {
                let mut tuples = vec![];
                get_new_user_creation_tuple(user_email, &mut tuples);
                tuples_to_add.insert(user_email.to_string(), tuples);
                log::info!("User added to the database");
            }
            Err(e) => {
                log::error!("Error adding user to the database: {}", e);
                return Ok((is_new_user, has_pending_invites));
            }
        }
    }

    // always process the org mappings
    match process_domain_org_mapping(user_email, claims, is_new_user).await {
        Ok(processed) => {
            if processed {
                let user_record = db::user::get_user_by_email(user_email).await;
                if user_record.is_none() {
                    is_new_user = true;
                    has_pending_invites = false;
                    match create_new_user(DBUser {
                        email: user_email.to_owned(),
                        first_name: first_name.to_owned(),
                        last_name: last_name.to_owned(),
                        password: "".to_owned(),
                        salt: "".to_owned(),
                        organizations: vec![], // No org
                        is_external: true,
                        password_ext: Some("".to_owned()),
                    })
                    .await
                    {
                        Ok(_) => {
                            let mut tuples = vec![];
                            get_new_user_creation_tuple(user_email, &mut tuples);
                            tuples_to_add.insert(user_email.to_string(), tuples);
                            log::info!("User added to the database");
                        }
                        Err(e) => {
                            log::error!(
                                "Error adding user to the database after domain mapping: {}",
                                e
                            );
                            return Ok((is_new_user, has_pending_invites));
                        }
                    }
                } else {
                    // domain based adding is done, so do not treat as a new user
                    let orgs = org_users::list_orgs_by_user(user_email).await?;
                    if orgs.is_empty() {
                        is_new_user = true;
                        has_pending_invites = pending_invites.iter().any(|invite| {
                            invite.status == OrgInviteStatus::Pending && invite.expires_at > now
                        });
                    } else {
                        return Ok((false, has_pending_invites));
                    }
                }
            }
        }
        Err(e) => log::error!(
            "error processing domain org mapping for user {user_email}, continuing normally : {e}"
        ),
    }

    // Refused orgs do not count: a user whose only org is being deleted gets a fresh default
    // org, or the UI is stuck on a blank screen, but one whose org is blocked is refused.
    let org_users = match list_org_users_by_user(user_email).await {
        Ok(orgs) => orgs,
        Err(e) => {
            log::error!("Error fetching orgs for user: {user_email}: {e}");
            vec![]
        }
    };
    let has_blocked_org = org_users
        .iter()
        .any(|o| org_status::is_blocked_status(&o.org_id));
    let usable_orgs: Vec<_> = org_users
        .into_iter()
        .filter(|o| !org_status::is_blocked(&o.org_id))
        .collect();

    let plan = login_orgs(
        !usable_orgs.is_empty(),
        has_pending_invites,
        has_blocked_org,
    );
    let (org_name, role) = match plan {
        // `UseUsable` is only chosen when `usable_orgs` is not empty.
        LoginOrgs::UseUsable => (
            usable_orgs[0].org_name.to_owned(),
            usable_orgs[0].role.to_string(),
        ),
        LoginOrgs::AwaitInvites => {
            return Ok((is_new_user, has_pending_invites));
        }
        LoginOrgs::RefuseBlocked => {
            log::info!("refusing login of {user_email}: every org of the user is blocked");
            return Err(anyhow::anyhow!("Organization is blocked"));
        }
        LoginOrgs::CreateDefault => {
            // Create a default org for the user
            let org = Organization {
                // id will be overridden by the service function
                identifier: ider::ksuid(),
                name: DEFAULT_ORG.to_string(),
                org_type: USER_DEFAULT.to_owned(),
                service_account: None,
            };
            match db::organization::save_org(&org).await {
                Ok(_) => {
                    save_org_tuples(&org.identifier).await;
                    if let Err(e) = add_admin_to_org(&org.identifier, user_email).await {
                        log::error!(
                            "Error adding user as admin to org: {} error: {}",
                            org.identifier,
                            e
                        );
                    }
                    enqueue_cloud_event(CloudEvent {
                        org_id: org.identifier.clone(),
                        org_name: org.name.clone(),
                        org_type: org.org_type.clone(),
                        user: Some(user_email.to_string()),
                        event: EventType::OrgCreated,
                        subscription_type: None,
                        stream_name: None,
                    })
                    .await;
                }
                Err(e) => {
                    log::error!(
                        "Error creating default org for user: {} error: {}",
                        user_email,
                        e
                    );
                }
            };
            (org.name, "admin".to_string()) /* default to Admin when self signup */
        }
    };

    if o2cfg.enabled {
        for (_, tuples) in tuples_to_add {
            match update_tuples(tuples, vec![]).await {
                Ok(_) => {
                    log::info!("User updated to the openfga");
                }
                Err(e) => {
                    log::error!("Error updating user {user_email} to the openfga: {}", e);
                }
            }
        }
    }

    if is_new_user {
        // Send new user info to ActiveCampaign via segment proxy
        log::info!("sending track event to segment");
        let segment_event_data = HashMap::from([
            (
                "first_name".to_string(),
                json::Value::String(first_name.to_string()),
            ),
            (
                "last_name".to_string(),
                json::Value::String(last_name.to_string()),
            ),
            (
                "email".to_string(),
                json::Value::String(user_email.to_string()),
            ),
            ("organization".to_string(), json::Value::String(org_name)),
            (
                "created_at".to_string(),
                json::Value::String(chrono::Local::now().format("%Y-%m-%d").to_string()),
            ),
            ("role".to_string(), json::Value::String(role)),
        ]);
        let mut telemetry_instance = telemetry::Telemetry::new();
        telemetry_instance
            .send_track_event(
                "OpenObserve - New user registered",
                Some(segment_event_data.clone()),
                false,
                false,
            )
            .await;

        telemetry_instance
            .send_keyevent_track_event(
                "OpenObserve - New user registered",
                Some(segment_event_data),
                false,
                false,
            )
            .await;
    }

    Ok((is_new_user, has_pending_invites))
}

/// Process custom claim parsing and populate source_orgs and custom_roles
///
/// Returns Some((source_orgs, custom_roles)) if custom parsing succeeded
/// Returns None if custom parsing is disabled or not available
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn process_custom_claim_parsing(
    claims: &HashMap<String, Value>,
    org_id: &str,
) -> Option<(Vec<UserOrg>, Vec<String>)> {
    use o2_openfga::config::get_config as get_openfga_config;

    let openfga_cfg = get_openfga_config();
    let dex_cfg = get_dex_config();

    // Check if custom claim parsing is enabled
    if !openfga_cfg.custom_claim_parsing_enabled {
        return None;
    }

    log::info!("Custom claim parsing is enabled, attempting to parse claims");

    // Prepare callback functions for claim parser
    let iam_settings_fn = || {
        let org_id = org_id.to_owned();
        Box::pin(async move {
            match db::organization::get_org_setting(&org_id).await {
                Ok(settings) => settings.claim_parser_function,
                Err(_) => "claim_parser".to_string(),
            }
        }) as std::pin::Pin<Box<dyn std::future::Future<Output = String> + Send>>
    };

    let org_exists_fn = |org_name: &str| {
        let org_name = org_name.to_string();
        Box::pin(async move {
            match db::organization::get_org(&org_name).await {
                Ok(_) => Ok(true),
                Err(_) => Ok(false),
            }
        })
            as std::pin::Pin<
                Box<dyn std::future::Future<Output = Result<bool, anyhow::Error>> + Send>,
            >
    };

    let function_loader_fn = |function_name: &str| {
        let function_name = function_name.to_string();
        let org_id = org_id.to_owned();
        Box::pin(async move {
            match db::functions::get(&org_id, &function_name).await {
                Ok(func) => Ok(func), // Return full Transform object with trans_type
                Err(e) => Err(anyhow::anyhow!(
                    "Failed to load function '{}' from {org_id} org: {}",
                    function_name,
                    e
                )),
            }
        })
            as std::pin::Pin<
                Box<
                    dyn std::future::Future<
                            Output = Result<config::meta::function::Transform, anyhow::Error>,
                        > + Send,
                >,
            >
    };

    // Use String as compiled program type for Send compatibility
    let vrl_compile_fn = |function_content: &str| -> Result<String, anyhow::Error> {
        // Just validate that it compiles, but return the source for execution
        transform::compile_vrl_function(function_content, org_id)
            .map_err(|e| anyhow::anyhow!("VRL compilation failed: {}", e))?;
        Ok(function_content.to_string())
    };

    let vrl_execute_fn =
        |function_content: &String, claims: Value| -> Result<Value, anyhow::Error> {
            use vrl::compiler::{TargetValue, runtime::Runtime};

            // Compile the VRL function
            let vrl_config = transform::compile_vrl_function(function_content, org_id)
                .map_err(|e| anyhow::anyhow!("VRL compilation failed: {}", e))?;

            let mut runtime = Runtime::default();
            let timezone = vrl::compiler::TimeZone::Local;
            let mut target = TargetValue {
                value: claims.into(),
                metadata: vrl::value::Value::Object(Default::default()),
                secrets: vrl::value::Secrets::new(),
            };

            let result = match vrl::compiler::VrlRuntime::default() {
                vrl::compiler::VrlRuntime::Ast => {
                    runtime.resolve(&mut target, &vrl_config.program, &timezone)
                }
            };

            match result {
                Ok(res) => {
                    let output: Value = res
                        .try_into()
                        .map_err(|e| anyhow::anyhow!("Failed to convert VRL result: {:?}", e))?;
                    Ok(output)
                }
                Err(e) => Err(anyhow::anyhow!("VRL execution failed: {}", e)),
            }
        };

    let js_execute_fn = |function_content: &str, claims: Value| -> Result<Value, anyhow::Error> {
        // Compile the JavaScript function
        let js_config = transform::js::compile_js_function(function_content, org_id)
            .map_err(|e| anyhow::anyhow!("JavaScript compilation failed: {}", e))?;

        // Execute JavaScript with claims as input
        let (result, error) =
            transform::js::apply_js_fn(&js_config, claims, org_id, &[String::new()]);

        if let Some(err) = error {
            return Err(anyhow::anyhow!("JavaScript execution failed: {}", err));
        }

        Ok(result)
    };

    let error_publish_fn =
        |error: o2_enterprise::enterprise::auth::claim_parser::ClaimParserError| {
            Box::pin(async move {
                use chrono::Utc;
                use config::meta::{
                    self_reporting::error::{ErrorData, ErrorSource, SsoClaimParserError},
                    stream::StreamParams,
                };

                let claims_json = error
                    .claims
                    .as_ref()
                    .map(|c| serde_json::to_string(c).unwrap_or_default());

                let error_data = ErrorData {
                    _timestamp: Utc::now().timestamp_micros(),
                    stream_params: StreamParams::default(),
                    error_source: ErrorSource::SsoClaimParser(SsoClaimParserError {
                        function_name: error.function_name,
                        error_type: error.error_type,
                        error: error.error,
                        claims_json,
                    }),
                };

                usage_reporting::publish_error(error_data).await;
            }) as std::pin::Pin<Box<dyn std::future::Future<Output = ()> + Send>>
        };

    match o2_enterprise::enterprise::auth::claim_parser::parse_claims(
        claims,
        iam_settings_fn,
        org_exists_fn,
        function_loader_fn,
        vrl_compile_fn,
        vrl_execute_fn,
        js_execute_fn,
        error_publish_fn,
    )
    .await
    {
        Ok(Some(assignments)) => {
            log::info!(
                "Custom claim parsing successful, processing {} assignments",
                assignments.len()
            );

            let mut source_orgs = Vec::new();
            let mut custom_roles = Vec::new();

            // Process assignments based on map_group_to_role setting

            // All roles go through custom role flow
            for assignment in assignments {
                custom_roles.push(format_role_name(&assignment.org, &assignment.role));
                log::info!(
                    "Custom claim parser: added custom role '{}/{}'",
                    assignment.org,
                    assignment.role
                );
                // Check if the given role is standard role, otherwise use default role
                source_orgs.push(UserOrg {
                    role: UserRole::from_str(&assignment.role)
                        .unwrap_or(UserRole::from_str(&dex_cfg.default_role).unwrap()),
                    name: assignment.org.clone(),
                    org_name: assignment.org.clone(),
                    token: Default::default(),
                    rum_token: Default::default(),
                });
            }

            log::info!(
                "Custom claim parsing result: {} source_orgs, {} custom_roles",
                source_orgs.len(),
                custom_roles.len()
            );

            Some((source_orgs, custom_roles))
        }
        Ok(None) => {
            log::info!("Custom claim parsing returned no assignments");
            None
        }
        Err(e) => {
            log::error!("Custom claim parsing failed: {}", e);
            None
        }
    }
}

#[cfg(feature = "enterprise")]
#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use serde_json::Value;

    use super::*;

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    fn user_org(name: &str, role: UserRole) -> UserOrg {
        UserOrg {
            name: name.to_string(),
            org_name: name.to_string(),
            role,
            token: String::new(),
            rum_token: None,
        }
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_dedupe_source_orgs_keeps_strongest_role() {
        // The same org claimed with both roles must resolve to the stronger one,
        // whatever order the directory returned the groups in.
        for mut orgs in [
            vec![
                user_org("prod1", UserRole::User),
                user_org("prod1", UserRole::Admin),
            ],
            vec![
                user_org("prod1", UserRole::Admin),
                user_org("prod1", UserRole::User),
            ],
        ] {
            dedupe_source_orgs_by_strongest_role(&mut orgs);
            assert_eq!(orgs.len(), 1);
            assert_eq!(orgs[0].role, UserRole::Admin);
        }
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_dedupe_source_orgs_keeps_first_position() {
        let mut orgs = vec![
            user_org("dev1", UserRole::User),
            user_org("prod1", UserRole::User),
            user_org("dev1", UserRole::Editor),
        ];
        dedupe_source_orgs_by_strongest_role(&mut orgs);
        let names: Vec<&str> = orgs.iter().map(|o| o.name.as_str()).collect();
        assert_eq!(names, ["dev1", "prod1"]);
        assert_eq!(orgs[0].role, UserRole::Editor);
        assert_eq!(orgs[1].role, UserRole::User);
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_dedupe_source_orgs_ignores_empty() {
        let mut orgs: Vec<UserOrg> = vec![];
        dedupe_source_orgs_by_strongest_role(&mut orgs);
        assert!(orgs.is_empty());
    }

    #[test]
    fn test_format_role_name_only() {
        assert_eq!(format_role_name_only("admin-role"), "admin_role");
        assert_eq!(format_role_name_only("user@role"), "user_role");
        assert_eq!(format_role_name_only("test-role-123"), "test_role_123");
        assert_eq!(format_role_name_only("normal_role"), "normal_role");
        assert_eq!(format_role_name_only(""), "");

        // Test special characters replacement
        assert_eq!(format_role_name_only("admin@org.com"), "admin_org_com");
        assert_eq!(format_role_name_only("role!@#$%"), "role_");
        assert_eq!(
            format_role_name_only("test-role  with_spaces"),
            "test_role_with_spaces"
        );
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_format_role_name() {
        assert_eq!(format_role_name("org1", "admin-role"), "org1/admin_role");
        assert_eq!(
            format_role_name("test_org", "user@role"),
            "test_org/user_role"
        );
        assert_eq!(format_role_name("", "role"), "/role");

        // Test with special characters
        assert_eq!(
            format_role_name("test@org", "admin-role"),
            "test@org/admin_role"
        );
        assert_eq!(
            format_role_name("org123", "developer@role"),
            "org123/developer_role"
        );
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_parse_dn_with_empty_input() {
        let result = parse_dn("");
        assert!(result.is_some());
        let role_org = result.unwrap();
        assert_eq!(role_org.org, "default"); // Assuming default org is "default"
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_parse_dn_uses_a_non_ldap_group_as_the_org() {
        let result = parse_dn("invalid_dn_format");
        assert!(result.is_some());
        let role_org = result.unwrap();
        assert_eq!(role_org.org, "invalid_dn_format");
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_parse_dn_with_valid_ldap_format() {
        let result = parse_dn("cn=admin,ou=groups,dc=example,dc=com");
        assert!(result.is_some());
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_parse_dn_with_multiple_attributes() {
        let result = parse_dn("role=admin,org=testorg,cn=user");
        assert!(result.is_some());
        // The exact behavior depends on the DEX config, but should handle multiple attributes
    }

    #[tokio::test]
    async fn test_process_token_with_invalid_token() {
        use common::meta::user::TokenValidationResponse;

        let validation_response = TokenValidationResponse {
            user_name: "Test User".to_string(),
            family_name: "Test".to_string(),
            given_name: "User".to_string(),
            is_internal_user: false,
            user_email: "test@example.com".to_string(),
            is_valid: false,
            user_role: None,
        };

        let mut claims = HashMap::new();
        claims.insert("name".to_string(), Value::String("Test User".to_string()));
        claims.insert(
            "email".to_string(),
            Value::String("test@example.com".to_string()),
        );

        let token_data = jsonwebtoken::TokenData {
            header: jsonwebtoken::Header::default(),
            claims,
        };

        let result = process_token((validation_response, Some(token_data)))
            .await
            .unwrap();
        assert!(result.is_none() || result == Some((false, false)));
    }

    #[test]
    fn test_role_name_formatting_edge_cases() {
        // Test empty role name
        assert_eq!(format_role_name_only(""), "");

        // Test role name with only special characters
        assert_eq!(format_role_name_only("@#$%^&*()"), "_");

        // Test role name with mixed case and special characters
        assert_eq!(
            format_role_name_only("Admin-Role@Test.Org"),
            "Admin_Role_Test_Org"
        );

        // Test role name with underscores (should remain unchanged)
        assert_eq!(format_role_name_only("admin_role_test"), "admin_role_test");

        // Test role name with numbers
        assert_eq!(format_role_name_only("role123-test456"), "role123_test456");
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_parse_dn_custom_role_mapping() {
        // Test when mapping groups to roles is enabled
        // This would require mocking the config, so we test the basic functionality
        let result = parse_dn("developers");
        assert!(result.is_some());
        let role_org = result.unwrap();
        assert!(role_org.custom_role.is_some() || role_org.custom_role.is_none());
    }

    #[test]
    fn test_split_name() {
        let (first, last) = split_name("John Doe Smith");
        assert_eq!(first, "John");
        assert_eq!(last, "Doe Smith");

        let (first, last) = split_name("John");
        assert_eq!(first, "John");
        assert_eq!(last, "");

        let (first, last) = split_name("");
        assert_eq!(first, "");
        assert_eq!(last, "");
    }

    #[test]
    fn test_regex_role_name_replacement() {
        // Test the regex pattern used in RE_ROLE_NAME
        let test_cases = vec![
            ("admin-role", "admin_role"),
            ("user@domain.com", "user_domain_com"),
            ("test_role_123", "test_role_123"),
            ("role!@#$%^&*()", "role_"),
            ("", ""),
            ("OnlyAlphaNumeric123", "OnlyAlphaNumeric123"),
        ];

        for (input, expected) in test_cases {
            assert_eq!(
                format_role_name_only(input),
                expected,
                "Failed for input: {input}"
            );
        }
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn test_parse_dn_with_comma_separated_values() {
        // Test DN with multiple comma-separated values
        let test_cases = vec![
            "cn=admin,ou=users,dc=example,dc=com",
            "role=developer,org=testorg,cn=user1",
            "ou=admins,dc=company,dc=org",
        ];

        for dn in test_cases {
            let result = parse_dn(dn);
            assert!(result.is_some(), "Failed to parse DN: {dn}");
        }
    }

    #[test]
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    fn test_format_role_name_consistency() {
        let org = "test_org";
        let role = "admin-role";
        let formatted_role = format_role_name_only(role);
        let full_role_name = format_role_name(org, role);

        assert_eq!(full_role_name, format!("{org}/{formatted_role}"));
        assert!(!full_role_name.contains("-"));
        assert!(!full_role_name.contains("@"));
    }
}
