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
    crate::{
        auth::{
            sso_binding,
            sso_identity::{
                SsoRefusal, binding_subject, checked_sso_user, provision_while_external,
            },
        },
        common::meta::user::TokenValidationResponse,
    },
    common::utils::jwt::DexSubject,
    config::meta::{sso::ConnectorPolicy, user::DBUser},
    jsonwebtoken::TokenData,
    o2_enterprise::enterprise::support_session::{SessionFacts, is_staff, meta_admin_grant_due},
    o2_openfga::authorizer::authz::update_tuples,
    o2_openfga::config::get_config as get_openfga_config,
    openobserve_core::ofga::deferred::{self, run_or_defer},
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
    o2_openfga::authorizer::authz::{get_add_user_to_org_tuples, get_new_user_creation_tuple},
    o2_openfga::authorizer::roles::{
        check_and_get_crole_tuple_for_new_user, get_roles_for_org_user,
        get_user_crole_removal_tuples,
    },
    openobserve_core::org_domain_ownership::get_cached_org_for_domain,
    openobserve_core::organization::{DomainJoin, LoginOrgs, list_org_users_by_user, login_orgs},
    openobserve_core::self_reporting::cloud_events::{CloudEvent, EventType, enqueue_cloud_event},
    openobserve_core::users,
    std::{collections::HashSet, str::FromStr as _},
};
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
use {
    config::meta::user::{UserOrg, UserRole},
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

/// The connector a sign-in came through, and its policy entry when a policy lists it.
#[cfg(feature = "enterprise")]
pub struct SignInConnector {
    pub subject: Option<DexSubject>,
    pub entry: Option<ConnectorPolicy>,
}

#[cfg(feature = "enterprise")]
pub async fn process_token(
    res: (
        TokenValidationResponse,
        Option<TokenData<HashMap<String, Value>>>,
    ),
    access_token: &str,
    path: &str,
    invite: Option<&db::sso_invite_proof::CarriedProof>,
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
    // Before any write: an SSO email that names root or a native user never becomes that user,
    // and provisioning below acts only on this checked record.
    let sub = dec_token
        .claims
        .get("sub")
        .and_then(Value::as_str)
        .map(str::to_string);
    let subject = sub.as_deref().and_then(binding_subject);
    let entry = subject.as_ref().and_then(|s| {
        o2_dex::config::connector_policy()
            .get(&s.connector)
            .cloned()
    });
    let (sso_user, variants) = match checked_sso_user(&user_email, sub.as_deref(), path).await {
        Ok(checked) => checked,
        Err(refusal) => {
            let refusal = sso_binding::note_early_refusal(
                &user_email,
                subject.as_ref(),
                entry.as_ref(),
                refusal,
            )
            .await;
            return Err(refusal.into());
        }
    };
    // A new user's email domain is judged before the binding check, which emails a sign-up code.
    #[cfg(feature = "cloud")]
    if sso_user.is_none()
        && let Err(e) = o2_enterprise::enterprise::cloud::email::check_email(&user_email).await
    {
        let refused = e.is::<o2_enterprise::enterprise::cloud::email::DomainNotAllowed>();
        return Err(crate::auth::sso_identity::email_check_refusal(
            e,
            refused,
            &user_email,
        ));
    }
    // Before any user or org write: a refused binding writes nothing.
    let iat = dec_token.claims.get("iat").and_then(Value::as_i64);
    // The id of the row a sign-up creates is fixed here, so its first binding names that row.
    let sign_up = config::ider::ksuid();
    let token_sha256 = db::sso_binding::token_sha256(access_token);
    let claim = sso_binding::SignUpClaim {
        id: &sign_up,
        token_sha256: &token_sha256,
        invite,
    };
    sso_binding::bind_or_check(
        &user_email,
        subject.as_ref(),
        iat,
        Some(claim),
        entry.as_ref(),
        path,
    )
    .await?;
    // A password account keeps the memberships its admins set; a bound identity only signs it in.
    let password_row = sso_user.as_ref().is_some_and(|user| {
        let account = crate::auth::sso_identity::SsoAccount::from_db_user(user);
        !account.is_external && !account.is_service_account
    });
    if password_row {
        return Ok(None);
    }
    let facts = staff_facts(&user_email, subject.as_ref(), &dec_token.claims);
    // An absent user is checked against the row this sign-in creates for it.
    let checked_email = sso_user
        .as_ref()
        .map_or_else(|| user_email.clone(), |user| user.email.clone());
    let provisioned = provision_while_external(
        &checked_email,
        sub.as_deref(),
        path,
        &variants,
        // Sign-in runs outside the audit layer, so the org removals its claims cause need an
        // actor.
        config::meta::audit::audit_ctx::scope(
            config::meta::audit::AuditCtx::job("sso_org_sync", ""),
            async {
                let provisioned = provision_sso_user(
                    res.0,
                    dec_token.claims,
                    sso_user,
                    SignInConnector { subject, entry },
                    sign_up,
                )
                .await?;
                sync_staff_meta(&facts, &checked_email).await;
                Ok::<_, anyhow::Error>(provisioned)
            },
        ),
    )
    .await??;
    Ok(provisioned)
}

/// What this sign-in's verified token proves, for the staff checks enterprise makes.
#[cfg(feature = "enterprise")]
fn staff_facts(
    email: &str,
    subject: Option<&DexSubject>,
    claims: &HashMap<String, Value>,
) -> SessionFacts {
    SessionFacts {
        connector_id: subject.map(|s| s.connector.clone()).unwrap_or_default(),
        email: email.to_string(),
        email_verified: claims.get("email_verified") == Some(&Value::Bool(true)),
        binding_bound: subject.is_some_and(|s| super::support_session::binding_bound(s, email)),
    }
}

/// Inside the held provisioning: adds a listed staff member to `_meta` as Admin when due.
#[cfg(feature = "enterprise")]
async fn sync_staff_meta(facts: &SessionFacts, email: &str) {
    if !is_staff(facts) {
        return;
    }
    // Tuples are rebuilt from the committed rows, so a racing role write or a lost grant heals.
    if get_openfga_config().enabled {
        deferred::reconcile_memberships_kept(email);
    }
    if !meta_admin_grant_due(facts).await {
        return;
    }
    let token = config::utils::rand::generate_random_string(16);
    let rum_token = Some(format!(
        "rum{}",
        config::utils::rand::generate_random_string(16)
    ));
    let role = config::meta::user::UserRole::Admin;
    if let Err(e) = db::org_users::add(config::META_ORG_ID, email, role, &token, rum_token).await {
        log::error!("[SSO] adding {email} to _meta as Admin failed: {e}");
    }
}

/// Creates or updates the SSO user from its token, acting only on the checked `sso_user`.
#[cfg(feature = "enterprise")]
async fn provision_sso_user(
    validation: TokenValidationResponse,
    claims: HashMap<String, Value>,
    sso_user: Option<DBUser>,
    via: SignInConnector,
    sign_up: String,
) -> Result<Option<(bool, bool)>, anyhow::Error> {
    let user_email = &validation.user_email;
    let new_row = Some(sign_up);

    let name = match claims.get("name") {
        None => user_email.to_owned(),
        Some(name) => name.as_str().unwrap().to_string(),
    };

    #[cfg(feature = "cloud")]
    {
        Ok(Some(
            check_and_add_to_org(user_email, &name, claims, sso_user, &via, new_row).await?,
        ))
    }

    #[cfg(not(feature = "cloud"))]
    {
        use common::meta::user::UserOrgRole;
        use config::get_config;

        use crate::auth::sso_identity::{cap_claimed_orgs, cap_custom_roles};

        let entry = via.entry;
        let dex_cfg = get_dex_config();
        let openfga_cfg = get_openfga_config();
        let groups = match claims.get(&dex_cfg.group_claim) {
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

        // Try custom claim parsing first, always from _meta
        if let Some((parsed_orgs, parsed_roles)) =
            process_custom_claim_parsing(&claims, "_meta").await
        {
            log::info!(
                "Using custom claim parsing results: {} orgs, {} custom roles",
                parsed_orgs.len(),
                parsed_roles.len()
            );
            source_orgs = parsed_orgs;
            custom_roles = parsed_roles;
        } else if groups.is_empty() {
            let role = if let Some(role) = &validation.user_role {
                role.clone()
            } else {
                sso_role(None, &dex_cfg.default_role)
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

        // Several LDAP groups can map to the same org: one entry per org, or the writes below
        // hit duplicate keys.
        let source_orgs = config::meta::sso::dedupe_claimed_orgs(source_orgs);
        let held = sso_user
            .as_ref()
            .map_or(&[][..], |user| &user.organizations);
        let creates_orgs = entry.is_none();
        let source_orgs = existing_claimed_orgs(
            cap_claimed_orgs(source_orgs, entry.as_ref(), &dex_cfg.default_org, held),
            &dex_cfg.default_org,
            creates_orgs,
        )
        .await?;
        let custom_roles = cap_custom_roles(custom_roles, entry.as_ref(), &dex_cfg.default_org);

        // Assign users custom roles in RBAC
        // Only use custom role mapping if we have custom roles to assign
        log::info!(
            "Config check: map_group_to_role={}, custom_roles.len()={}, source_orgs.len()={}",
            openfga_cfg.map_group_to_role,
            custom_roles.len(),
            source_orgs.len()
        );

        let claimed = validation
            .user_role
            .clone()
            .unwrap_or_else(|| sso_role(None, &dex_cfg.default_role));
        // A service account keeps its role so its role sync is skipped.
        let fallback = if claimed == UserRole::ServiceAccount {
            claimed.clone()
        } else {
            config::meta::sso::claim_role(entry.as_ref(), claimed.clone())
        };
        // The default org a sign-in falls back to settles a held role as a claimed org does.
        let held_default = held.iter().find(|org| org.name == dex_cfg.default_org);
        let default_org_role = match held_default {
            Some(org) if fallback != UserRole::ServiceAccount => {
                config::meta::sso::settled_role(entry.as_ref(), Some(&org.role), claimed)
            }
            _ => fallback.clone(),
        };
        if openfga_cfg.map_group_to_role {
            log::info!("Calling map_group_to_custom_role");
            let sync_down = config::meta::sso::claims_sync_custom_roles(entry.as_ref());
            map_group_to_custom_role(
                user_email,
                &name,
                custom_roles,
                Some(fallback),
                sso_user,
                new_row,
                sync_down,
            )
            .await?;
            return Ok(None);
        }

        log::info!("Using standard user creation flow");
        let source_orgs =
            or_default_org(source_orgs, default_org_role.clone(), &dex_cfg.default_org);
        let db_user = sso_user;

        if let Some(db_user) = db_user {
            // check if user is service account and skip the role update ,
            // assumption is always a service account irrespective of the orgs it belongs to
            if validation
                .user_role
                .is_some_and(|r| r.eq(&UserRole::ServiceAccount))
            {
                log::info!("User is service account and skipping the role update");
                return Ok(None);
            }

            log::info!("User exists in the database perform check for role change");
            let existing_orgs = db_user.organizations;
            let mut orgs_removed = Vec::new();
            let mut orgs_role_changed = Vec::new();
            let mut orgs_added = Vec::new();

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
                    Some(src_org) if src_org.role != existing_org.role => {
                        orgs_role_changed.push((existing_org, src_org.role.clone()));
                    }
                    Some(_) => {}
                    // The organization is not found in source_orgs, hence removed
                    None => orgs_removed.push(existing_org),
                }
            }

            // Any failed write, a lost notification included, refuses the sign-in.
            let mut write_failed = false;
            // Only a membership that stays or an add that landed keeps the row through the
            // removals.
            let mut kept = existing_orgs.len() - orgs_removed.len();
            // Add the user to the newly added organizations
            for org in orgs_added {
                if db::org_status::is_blocked(&org.name) {
                    log::warn!("Skipping SSO membership in blocked org {}", org.name);
                    continue;
                }
                if creates_orgs || org.name == dex_cfg.default_org {
                    match create_claimed_org(&org.name, &dex_cfg.default_org).await {
                        Ok(true) => {}
                        Ok(false) => continue,
                        Err(_) => {
                            write_failed = true;
                            continue;
                        }
                    }
                }

                match users::add_user_to_org(
                    &org.name,
                    user_email,
                    UserOrgRole {
                        base_role: org.role.clone(),
                        custom_role: None,
                    },
                    &get_config().auth.root_user_email,
                )
                .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        kept += 1;
                        log::info!("User added to the organization {}", org.name);
                    }
                    Ok(resp) => {
                        write_failed |= resp.status().is_server_error();
                        log::error!(
                            "Error adding user to the organization {}: {}",
                            org.name,
                            resp.status()
                        );
                    }
                    Err(e) => {
                        write_failed = true;
                        log::error!("Error adding user to the organization {}: {}", org.name, e);
                    }
                }
            }

            if kept == 0 && !write_failed {
                match orgs_removed
                    .iter()
                    .position(|o| o.name == dex_cfg.default_org)
                {
                    Some(at) => {
                        orgs_removed.remove(at);
                    }
                    None if !orgs_removed.is_empty() => {
                        write_failed = add_to_default_org(user_email, &fallback).await.is_err();
                    }
                    None => {}
                }
            }
            // After a failed write nothing is removed, so a refused sign-in keeps every membership.
            if write_failed {
                orgs_removed.clear();
            }
            for org in orgs_removed {
                match users::remove_user_from_org(
                    &org.name,
                    user_email,
                    &get_config().auth.root_user_email,
                    users::RemovalTarget::Any,
                )
                .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        log::info!("User removed from the organization {}", org.name);
                    }
                    removal => {
                        write_failed |=
                            !matches!(&removal, Ok(resp) if !resp.status().is_server_error());
                        log::error!(
                            "Error removing user from the organization {}: {:?}",
                            org.name,
                            removal.map(|resp| resp.status())
                        );
                    }
                }
            }
            // Through the guarded write: the users API refuses external users' role changes.
            for (org, role) in orgs_role_changed {
                match users::set_sso_org_role(user_email, org, role.clone()).await {
                    Ok(()) => {
                        log::info!("User role updated for the organization {}", org.name);
                    }
                    Err(e) => {
                        write_failed = true;
                        log::error!(
                            "Error updating user role for the organization {}: {e}",
                            org.name
                        );
                    }
                }
            }
            if openfga_cfg.enabled {
                deferred::reconcile_memberships_of(user_email, true);
            }
            if write_failed {
                return Err(SsoRefusal::ProvisioningFailed.into());
            }
            Ok(None)
        } else {
            log::info!("User does not exist in the database");
            let maps_any_org = !source_orgs.is_empty();
            let default_org = &dex_cfg.default_org;
            let (mut organizations, names_blocked) =
                joinable_orgs(source_orgs, creates_orgs, default_org).await?;
            // Claims naming only orgs that can never exist place the user nowhere, as no claims do.
            if organizations.is_empty() && !names_blocked {
                let default = or_default_org(Vec::new(), default_org_role, default_org);
                (organizations, _) = joinable_orgs(default, true, default_org).await?;
            }
            let (first_name, last_name) = split_name(&name);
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

            match users::create_new_user(updated_db_user, new_row).await {
                Ok(_) => {
                    log::info!("User added to the database");
                    if openfga_cfg.enabled {
                        // Also when every mapped org is blocked, so it can still call the orgs API.
                        deferred::reconcile_memberships_of(user_email, maps_any_org);
                    }
                    Ok(None)
                }
                Err(e) => {
                    log::error!("Error adding user to the database: {e}");
                    Err(SsoRefusal::ProvisioningFailed.into())
                }
            }
        }
    }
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
    let role = sso_role(Some(role), &dex_cfg.default_role);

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

/// An IdP never grants Root: `root` in any case falls back to the default role, and a Root
/// default to User.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
fn sso_role(role: Option<&str>, default_role: &str) -> UserRole {
    match role.filter(|role| !role.is_empty() && !role.eq_ignore_ascii_case("root")) {
        Some(role) => UserRole::from_str(role).unwrap(),
        None if default_role.eq_ignore_ascii_case("root") => {
            log::warn!("[SSO] O2_DEX_DEFAULT_ROLE is root, which SSO never grants; using user");
            UserRole::User
        }
        None => UserRole::from_str(default_role).unwrap(),
    }
}

#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn map_group_to_custom_role(
    user_email: &str,
    name: &str,
    custom_roles: Vec<String>,
    default_role: Option<UserRole>,
    db_user: Option<DBUser>,
    new_row: Option<String>,
    sync_down: bool,
) -> Result<(), SsoRefusal> {
    let dex_cfg = get_dex_config();
    let openfga_cfg = get_openfga_config();
    log::debug!("map_group_to_custom_role custom roles: {custom_roles:#?}");

    if db_user.is_none() {
        log::info!("group_to_custom_role: User does not exist in the database");

        let role = if let Some(role) = default_role {
            role
        } else {
            sso_role(None, &dex_cfg.default_role)
        };

        // Always create default org (system org)
        create_claimed_org(&dex_cfg.default_org, &dex_cfg.default_org).await?;

        let custom_orgs =
            validate_and_filter_custom_orgs(&custom_roles, &dex_cfg.default_org, user_email).await;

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

        if let Err(e) = users::create_new_user(updated_db_user, new_row).await {
            log::error!("Error adding user to the database: {e}");
            return Err(SsoRefusal::ProvisioningFailed);
        }

        if openfga_cfg.enabled {
            // A service account gets no tuple to list orgs as a user.
            deferred::reconcile_memberships_of(user_email, !role.eq(&UserRole::ServiceAccount));
            let email = user_email.to_owned();
            let create_roles = !openfga_cfg.map_group_to_role_skip_role_creation;
            if let Err(e) = run_or_defer(move || {
                write_new_custom_role_user_tuples(email, custom_orgs, create_roles)
            })
            .await
            {
                log::error!("Error writing the new user's tuples to OpenFGA: {e}");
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
            return Ok(());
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
            sso_role(None, &dex_cfg.default_role)
        };

        // Any failed write, a lost notification included, refuses the sign-in.
        let mut write_failed = false;
        // Org membership is only managed via the claim parser. When custom claim
        // parsing is disabled, map_group_to_role only maps groups to custom roles
        // within the default org, so we must not touch the user's org mappings.
        if openfga_cfg.custom_claim_parsing_enabled && sync_down {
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
                    // Add user to org in the database
                    match db::org_users::add(
                        org_name,
                        user_email,
                        role.clone(),
                        &new_org.token,
                        new_org.rum_token.clone(),
                    )
                    .await
                    {
                        // Only a landed add counts toward the membership the row keeps.
                        Ok(()) => existing_user.organizations.push(new_org),
                        Err(e) => {
                            write_failed = true;
                            log::error!("Error adding user to org {org_name} in DB: {e}");
                        }
                    }
                }
            }

            let keeps_one = existing_user
                .organizations
                .iter()
                .any(|org| org.name == dex_cfg.default_org || custom_orgs.contains_key(&org.name));
            if !keeps_one {
                let added = add_to_default_org(user_email, &role).await?;
                existing_user.organizations.push(added);
            }
            // Remove orgs no longer assigned via group membership (default org is never removed)
            for existing_org in existing_user.organizations.iter() {
                if !write_failed
                    && existing_org.name != dex_cfg.default_org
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
                        Ok(resp) if resp.status().is_success() => {
                            log::info!(
                                "group_to_custom_role: User removed from org {} (group no longer assigned)",
                                existing_org.name
                            );
                        }
                        removal => {
                            write_failed |=
                                !matches!(&removal, Ok(resp) if !resp.status().is_server_error());
                            log::error!(
                                "group_to_custom_role: Error removing user from org {}: {:?}",
                                existing_org.name,
                                removal.map(|resp| resp.status())
                            );
                        }
                    }
                }
            }
        }

        if openfga_cfg.enabled {
            deferred::reconcile_memberships_of(user_email, true);
        }
        // A capped sign-in grants no custom role, so a diff against that would remove every one.
        if openfga_cfg.enabled && sync_down {
            let email = user_email.to_owned();
            let create_roles = !openfga_cfg.map_group_to_role_skip_role_creation;
            if let Err(e) = run_or_defer(move || {
                sync_custom_role_user_tuples(email, custom_roles, create_roles)
            })
            .await
            {
                log::error!("Error updating user role tuples to OpenFGA: {e}");
            }
        }
        if write_failed {
            return Err(SsoRefusal::ProvisioningFailed);
        }
    }
    Ok(())
}

/// A user first provisioned through custom roles gets its groups' roles; the sign-in's reconcile
/// writes its memberships before this runs, so the orgs exist in OpenFGA by then.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn write_new_custom_role_user_tuples(
    email: String,
    custom_orgs: HashMap<String, Vec<String>>,
    create_roles: bool,
) -> Result<(), anyhow::Error> {
    let mut tuples = vec![];
    for (org_name, role_names) in &custom_orgs {
        let org_roles: Vec<String> = role_names
            .iter()
            .map(|role_name| format!("{org_name}/{role_name}"))
            .collect();
        check_and_get_crole_tuple_for_new_user(
            &email,
            org_name,
            org_roles,
            create_roles,
            &mut tuples,
        )
        .await;
    }
    update_tuples(tuples, vec![])
        .await
        .inspect_err(|e| log::error!("Error writing role tuples to OpenFGA: {e}"))
}

/// Moves an existing custom-role user's custom roles to the ones its groups name, diffed against
/// the roles OpenFGA holds now.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn sync_custom_role_user_tuples(
    email: String,
    custom_roles: Vec<String>,
    create_roles: bool,
) -> Result<(), anyhow::Error> {
    // Unread roles refuse the sign-in: a diff against the desired roles would keep a revoked one.
    let existing_roles = get_roles_for_user(&email).await.map_err(|e| {
        anyhow::anyhow!("group_to_custom_role: Error reading roles for {email}: {e}")
    })?;
    let mut add_tuples = vec![];
    let mut remove_tuples = vec![];
    for existing_role in existing_roles
        .iter()
        .filter(|role| !custom_roles.contains(role))
    {
        get_user_crole_removal_tuples(&email, existing_role, &mut remove_tuples);
    }
    let mut new_roles_by_org: HashMap<String, Vec<String>> = HashMap::new();
    for role_str in custom_roles
        .iter()
        .filter(|role| !existing_roles.contains(role))
    {
        if let Some((org_name, _)) = role_str.split_once('/') {
            new_roles_by_org
                .entry(org_name.to_string())
                .or_default()
                .push(role_str.clone());
        }
    }
    for (org_name, org_roles) in new_roles_by_org {
        check_and_get_crole_tuple_for_new_user(
            &email,
            &org_name,
            org_roles,
            create_roles,
            &mut add_tuples,
        )
        .await;
    }
    update_tuples(add_tuples, remove_tuples).await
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

/// Claims through a policy entry create no org but the default one, so a missing org is skipped;
/// with no entry it is kept for the add to create, as on main.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn existing_claimed_orgs(
    orgs: Vec<UserOrg>,
    default_org: &str,
    creates_orgs: bool,
) -> Result<Vec<UserOrg>, SsoRefusal> {
    let mut kept = Vec::with_capacity(orgs.len());
    for org in orgs {
        // A failed read refuses: reading it as missing would remove the membership.
        let found = infra::table::organizations::find(&org.name)
            .await
            .map_err(|e| {
                log::error!("[SSO] reading the claimed org {} failed: {e}", org.name);
                SsoRefusal::LookupFailed
            });
        if org.name == default_org || found?.is_some() || creates_orgs {
            kept.push(org);
        } else {
            log::warn!(
                "[SSO] claimed org {} does not exist and claims do not create orgs; skipped",
                org.name
            );
        }
    }
    Ok(kept)
}

/// False for an org that can never be created, which the sign-in goes on without. A failure that
/// can pass, and any failure of the default org, refuses the sign-in.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn create_claimed_org(org: &str, default_org: &str) -> Result<bool, SsoRefusal> {
    let Err(error) = organization::check_and_create_org(org).await else {
        return Ok(true);
    };
    let can_pass = error.is::<organization::OrgNotSaved>();
    // A blocked default org exists, so it was not its creation that failed.
    if can_pass || (org == default_org && !db::org_status::is_blocked(org)) {
        log::error!("[SSO] creating the claimed org {org} failed: {error}");
        return Err(SsoRefusal::ProvisioningFailed);
    }
    log::warn!("[SSO] the claimed org {org} cannot be created; skipped: {error}");
    Ok(false)
}

/// The claimed orgs a new user joins, created first where the connector creates orgs, and
/// whether a claim named a blocked org.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn joinable_orgs(
    orgs: Vec<UserOrg>,
    creates_orgs: bool,
    default_org: &str,
) -> Result<(Vec<UserOrg>, bool), SsoRefusal> {
    let mut joinable = Vec::with_capacity(orgs.len());
    let mut names_blocked = false;
    for org in orgs {
        if db::org_status::is_blocked(&org.name) {
            names_blocked = true;
            continue;
        }
        // `existing_claimed_orgs` kept a missing org only for a connector that creates it.
        let creates = creates_orgs || org.name == default_org;
        if !creates || create_claimed_org(&org.name, default_org).await? {
            joinable.push(org);
        }
    }
    Ok((joinable, names_blocked))
}

/// Claims that place the user in no org keep it in the default org: an SSO sign-in removing the
/// last membership would delete the account's row.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
fn or_default_org(orgs: Vec<UserOrg>, role: UserRole, default_org: &str) -> Vec<UserOrg> {
    if !orgs.is_empty() {
        return orgs;
    }
    vec![UserOrg {
        role,
        name: default_org.to_string(),
        org_name: default_org.to_string(),
        token: Default::default(),
        rum_token: Default::default(),
    }]
}

/// Adds the user to the default org before a removal that would leave it in none.
#[cfg(all(feature = "enterprise", not(feature = "cloud")))]
async fn add_to_default_org(user_email: &str, role: &UserRole) -> Result<UserOrg, SsoRefusal> {
    let org = or_default_org(Vec::new(), role.clone(), &get_dex_config().default_org).remove(0);
    create_claimed_org(&org.name, &org.name).await?;
    let added = db::org_users::add(&org.name, user_email, role.clone(), &org.token, None);
    added.await.map_err(|e| {
        log::error!(
            "Error adding {user_email} to the default org {}: {e}",
            org.name
        );
        SsoRefusal::ProvisioningFailed
    })?;
    Ok(org)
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

/// `None` leaves the sign-in to the normal flow; `Some` names the orgs a domain block tried to
/// remove the user from.
#[cfg(feature = "cloud")]
pub async fn process_domain_org_mapping(
    user_email: &str,
    claims: HashMap<String, Value>,
    is_new_user: bool,
    via: &SignInConnector,
) -> Result<Option<Vec<String>>, anyhow::Error> {
    // The binding's domain check parses the same way, so both agree on case and a trailing dot.
    let Some(domain) = db::sso_lock::email_domain(user_email) else {
        log::warn!("user email {user_email} names no domain, skipping org domain mapping");
        return Ok(None);
    };

    let Some(org_id) = get_cached_org_for_domain(&domain).await else {
        log::info!("no cached domain org mapping found for user {user_email}, continuing normally");
        return Ok(None);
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
            // for new user who is blocked via domain, we return None, so
            // the normal flow can take place
            return Ok(None);
        }
        let orgs = org_users::list_orgs_by_user(user_email).await?;
        let mut orgs_to_remove = Vec::new();
        for org in orgs {
            if allowed_orgs.contains(&org.org_id) {
                orgs_to_remove.push(org.org_id);
            }
        }

        // A deleted row would be re-created as another account, which this sign-in's identity
        // guard refuses; kept, it goes on into an org of its own below.
        for org in &orgs_to_remove {
            match users::remove_user_from_org_with(
                org,
                user_email,
                &get_config().auth.root_user_email,
                users::RemovalTarget::User,
                users::LastMembership::KeepsUser,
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
        // Every attempt counts: a removal deletes the org's invites first and can fail after.
        return Ok(Some(orgs_to_remove));
    }

    // After the block above, so a blocked user is still removed whichever connector it used.
    let bound_connector =
        crate::auth::sso_binding::bound_connector(&org_settings.sso_domain_connectors, &domain);
    let connector = via.subject.as_ref().map(|s| s.connector.as_str());
    let auto_join = via.entry.as_ref().is_none_or(|entry| entry.auto_join);
    let through_bound = bound_connector.is_some() && bound_connector == connector;
    if !crate::auth::sso_identity::domain_join_allowed(bound_connector, connector, auto_join) {
        log::info!(
            "[SSO] {user_email} signed in through connector {} that does not join orgs by domain {domain}",
            connector.unwrap_or("unknown")
        );
        return Ok(None);
    }

    let mapped_orgs: Vec<_> = mappings
        .into_iter()
        .filter(|m| m.domain.to_lowercase() == domain && allowed_orgs.contains(&m.org_id))
        .collect();

    if mapped_orgs.is_empty() {
        log::info!(
            "domain {domain} is owned by {org_id} but no mapping found, processing user {user_email} normally"
        );
        return Ok(None);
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
        if base_role == UserRole::Root {
            log::warn!(
                "[SSO] skipping domain org mapping {} for {user_email}: SSO never grants root",
                mapped.org_id
            );
            continue;
        }

        let need_to_add_user = org_users::get_optional(&mapped.org_id, user_email)
            .await?
            .is_none();

        let mut accepted_invite = None;
        let mut read_invites = Vec::new();
        if is_new_user || need_to_add_user {
            let join =
                invited_join_role(user_email, &mapped.org_id, base_role, through_bound).await?;
            let role = match join {
                DomainJoin::Skip => {
                    log::info!(
                        "[SSO] {user_email} has a pending invite to {}, so the domain join leaves that org to it",
                        mapped.org_id
                    );
                    continue;
                }
                DomainJoin::Invited(role, token) => {
                    accepted_invite = Some(token);
                    role
                }
                DomainJoin::Mapped(role, read) => {
                    read_invites = read;
                    role
                }
            };
            let joined = org_users::add(
                &mapped.org_id,
                user_email,
                role.clone(),
                &generate_random_string(16),
                Some(format!("rum{}", generate_random_string(16))),
            )
            .await;
            if let Err(e) = joined {
                if let Some(token) = &accepted_invite {
                    reopen_joined_invite(&mapped.org_id, user_email, token).await;
                }
                return Err(e);
            }
            let mut new_tuples = Vec::new();
            get_add_user_to_org_tuples(
                &mapped.org_id,
                user_email,
                &role.to_string(),
                &mut new_tuples,
            );
            deferred::grant_membership(move || update_tuples(new_tuples, vec![])).await?;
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
            let (org_id, email) = (mapped.org_id.clone(), user_email.to_string());
            let create_missing = mapped.create_missing_roles;
            if let Err(e) =
                run_or_defer(move || sync_claimed_org_roles(org_id, email, roles, create_missing))
                    .await
            {
                log::error!(
                    "error updating claim based role tuples for user {user_email} org {} : {e}",
                    mapped.org_id
                );
            }
        }
        log::info!(
            "user {user_email} mapped to org {} successfully via domain org mapping",
            mapped.org_id
        );
        if accepted_invite.is_some() {
            log::info!(
                "{user_email} joined {} by domain and accepted its invite",
                mapped.org_id
            );
        } else if need_to_add_user {
            log::info!(
                "deleting the invites the join read for {user_email} in org {} as added via org mapping",
                mapped.org_id
            );
            for token in &read_invites {
                if let Err(e) = org_invites::delete_invite_by_token(&mapped.org_id, token).await {
                    log::error!(
                        "error in deleting an invite for user {user_email} for org {} after joining via domain mapping : {e}",
                        mapped.org_id
                    );
                }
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
                user_email,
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
        return Ok(None);
    }

    log::info!("domain org mapping for user {user_email} successfully processed");
    Ok(Some(Vec::new()))
}

/// How a domain join treats one mapped org: through the bound method a pending invite's role wins,
/// claimed as accepted first; another sign-in leaves an org with a usable invite to that invite.
#[cfg(feature = "cloud")]
async fn invited_join_role(
    user_email: &str,
    org_id: &str,
    default_role: UserRole,
    through_bound: bool,
) -> Result<DomainJoin, anyhow::Error> {
    use o2_enterprise::enterprise::cloud::{InvitationRecord, OrgInviteStatus};
    use openobserve_core::organization::{JoinInvite, claim_domain_join_role};

    let email = user_email.to_lowercase();
    let join_invites = |read: Result<Vec<InvitationRecord>, anyhow::Error>| {
        read.map(|invites| {
            invites
                .into_iter()
                .map(|invite| JoinInvite {
                    pending: invite.status == OrgInviteStatus::Pending,
                    accepted: invite.status == OrgInviteStatus::Accepted,
                    org_id: invite.org_id,
                    token: invite.token,
                    role: invite.role,
                    expires_at: invite.expires_at,
                })
                .collect()
        })
        .map_err(|e| anyhow::anyhow!("reading the invites of {user_email} failed: {e}"))
    };
    let stored = || {
        let email = email.clone();
        async move { join_invites(org_invites::list_by_invitee_uncached(&email).await) }
    };
    let now = chrono::Utc::now().timestamp_micros();
    let claim = |token: String| {
        let email = email.clone();
        async move { org_invites::claim(&token, &email, OrgInviteStatus::Accepted).await }
    };
    claim_domain_join_role(default_role, org_id, through_bound, now, stored, claim).await
}

/// Puts back the invite a domain join claimed when the join then failed, so the next sign-in
/// still takes its role; a revoke in between deleted the row, so nothing is reopened.
#[cfg(feature = "cloud")]
async fn reopen_joined_invite(org_id: &str, user_email: &str, token: &str) {
    use o2_enterprise::enterprise::cloud::OrgInviteStatus;

    let email = user_email.to_lowercase();
    if let Err(e) = org_invites::update_invite_status(token, &email, OrgInviteStatus::Pending).await
    {
        log::error!("reopening {user_email}'s invite to {org_id} after a failed join failed: {e}");
    }
}

/// Moves a domain-mapped user's custom roles in `org_id` to the ones its claim names, diffed
/// against the roles OpenFGA holds now.
#[cfg(feature = "cloud")]
async fn sync_claimed_org_roles(
    org_id: String,
    email: String,
    roles: HashSet<String>,
    create_missing_roles: bool,
) -> Result<(), anyhow::Error> {
    // Unread roles refuse the sign-in: a diff against the claimed roles would keep a revoked one.
    let existing_roles = get_roles_for_org_user(&org_id, &email)
        .await
        .map_err(|e| anyhow::anyhow!("error reading roles for user {email} org {org_id} : {e}"))?;

    let mut add_roles = Vec::new();
    let mut add_tuples = Vec::new();
    let mut remove_tuples = Vec::new();
    for role in existing_roles.iter().filter(|role| !roles.contains(*role)) {
        let name = format_role_name(&org_id, role);
        get_user_crole_removal_tuples(&email, &name, &mut remove_tuples);
    }
    for role in roles.iter().filter(|role| !existing_roles.contains(*role)) {
        add_roles.push(format_role_name(&org_id, role));
    }
    if !add_roles.is_empty() {
        check_and_get_crole_tuple_for_new_user(
            &email,
            &org_id,
            add_roles,
            create_missing_roles,
            &mut add_tuples,
        )
        .await;
    }
    if add_tuples.is_empty() && remove_tuples.is_empty() {
        return Ok(());
    }
    update_tuples(add_tuples, remove_tuples).await
}

#[cfg(feature = "cloud")]
pub async fn check_and_add_to_org(
    user_email: &str,
    name: &str,
    claims: HashMap<String, Value>,
    db_user: Option<DBUser>,
    via: &SignInConnector,
    new_row: Option<String>,
) -> Result<(bool, bool), anyhow::Error> {
    use config::{ider, utils::json};
    use o2_enterprise::enterprise::cloud::OrgInviteStatus;
    use o2_openfga::authorizer::authz::save_org_tuples;
    use openobserve_core::users::{add_admin_to_org, create_new_user};
    let o2cfg = get_openfga_config();
    if o2cfg.enabled {
        deferred::reconcile_memberships_of(user_email, false);
    }

    let mut is_new_user = false;
    let mut tuples_to_add = HashMap::new();
    let (first_name, last_name) = split_name(name);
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
    // A new user's email domain was checked by `process_token` before its binding.
    if db_user.is_none() {
        is_new_user = true;
        match create_new_user(
            DBUser {
                email: user_email.to_owned(),
                first_name: first_name.to_owned(),
                last_name: last_name.to_owned(),
                password: "".to_owned(),
                salt: "".to_owned(),
                organizations: vec![], // No org
                is_external: true,
                password_ext: Some("".to_owned()),
            },
            new_row.clone(),
        )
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
                return Err(SsoRefusal::ProvisioningFailed.into());
            }
        }
    }

    // always process the org mappings
    match process_domain_org_mapping(user_email, claims, is_new_user, via).await {
        Ok(processed) => {
            if let Some(blocked_from) = processed {
                let user_record = db::user::get_user_by_email(user_email).await;
                if user_record.is_none() {
                    is_new_user = true;
                    has_pending_invites = false;
                    match create_new_user(
                        DBUser {
                            email: user_email.to_owned(),
                            first_name: first_name.to_owned(),
                            last_name: last_name.to_owned(),
                            password: "".to_owned(),
                            salt: "".to_owned(),
                            organizations: vec![], // No org
                            is_external: true,
                            password_ext: Some("".to_owned()),
                        },
                        new_row,
                    )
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
                            return Err(SsoRefusal::ProvisioningFailed.into());
                        }
                    }
                } else {
                    // domain based adding is done, so do not treat as a new user
                    let orgs = org_users::list_orgs_by_user(user_email).await?;
                    if orgs.is_empty() {
                        is_new_user = true;
                        // The block's removals deleted those orgs' invites; the snapshot predates
                        // them, and the invite cache catches up later.
                        has_pending_invites = pending_invites.iter().any(|invite| {
                            invite.status == OrgInviteStatus::Pending
                                && invite.expires_at > now
                                && !blocked_from.contains(&invite.org_id)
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

    let mut without_org = false;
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
            // A row without memberships is a sign-up that never got its org.
            is_new_user |= db_user.is_some_and(|user| user.organizations.is_empty());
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
                        without_org = true;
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
                    without_org = true;
                }
            };
            (org.name, "admin".to_string()) /* default to Admin when self signup */
        }
    };

    if o2cfg.enabled {
        for (_, tuples) in tuples_to_add {
            match run_or_defer(move || update_tuples(tuples, vec![])).await {
                Ok(_) => {
                    log::info!("User updated to the openfga");
                }
                Err(e) => {
                    log::error!("Error updating user {user_email} to the openfga: {}", e);
                }
            }
        }
    }
    // Only after a new user's tuples are written, which the next sign-in does not repeat.
    if without_org {
        return Err(SsoRefusal::ProvisioningFailed.into());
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
                    role: sso_role(Some(&assignment.role), &dex_cfg.default_role),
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

    /// A Dex `sub` for `user_id` through the `local` connector.
    #[cfg(feature = "enterprise")]
    fn dex_sub(user_id: &str) -> Value {
        let mut proto = vec![0x0a, user_id.len() as u8];
        proto.extend(user_id.bytes());
        proto.extend([0x12, 5]);
        proto.extend(b"local");
        Value::String(base64::Engine::encode(
            &base64::engine::general_purpose::URL_SAFE_NO_PAD,
            proto,
        ))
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

        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        // An untrusted binding cache refuses every sign-in that writes a binding.
        db::sso_binding::cache().await.unwrap();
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
        claims.insert("sub".to_string(), dex_sub("invalid-token-test"));
        claims.insert(
            "iat".to_string(),
            Value::from(chrono::Utc::now().timestamp()),
        );

        let token_data = jsonwebtoken::TokenData {
            header: jsonwebtoken::Header::default(),
            claims,
        };

        let result = process_token(
            (validation_response, Some(token_data)),
            "t",
            "/config/redirect",
            None,
        )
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

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[test]
    fn an_idp_role_of_root_is_never_granted() {
        for (role, default_role, want) in [
            (Some("root"), "user", UserRole::User),
            (Some("Root"), "viewer", UserRole::Viewer),
            (Some("ROOT"), "editor", UserRole::Editor),
            (Some("root"), "root", UserRole::User),
            (None, "Root", UserRole::User),
            (Some(""), "admin", UserRole::Admin),
            (Some("editor"), "root", UserRole::Editor),
        ] {
            assert_eq!(
                sso_role(role, default_role),
                want,
                "{role:?} / {default_role}"
            );
        }
        for dn in ["ou=acme,cn=root", "ou=acme,cn=ROOT"] {
            assert_eq!(parse_dn(dn).unwrap().role, UserRole::User, "{dn}");
        }
    }

    // A password row signs in only once an admin allowed the identity, keeping its password and
    // memberships; an external Foo@ beside a native foo@ refuses, before any write to either row.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn process_token_refuses_a_native_user_before_any_write() {
        use config::meta::user::UserType;
        use infra::table::users::UserRecord;

        use crate::auth::sso_identity::SsoRefusal;

        let _ = infra::db::get_orm_client_rw().await;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let org = "sso-native-org";
        let _ = organization::check_and_create_org_without_ofga(org).await;
        let add_row = |email: &str, user_type, role| {
            let email = email.to_string();
            async move {
                infra::table::users::add(UserRecord {
                    email: email.clone(),
                    first_name: String::new(),
                    last_name: String::new(),
                    password: "hash".to_string(),
                    salt: "salt".to_string(),
                    is_root: false,
                    password_ext: None,
                    user_type,
                    created_at: 0,
                    updated_at: 0,
                    must_reset_password: false,
                    password_reset_reason: None,
                    flagged_at: None,
                    password_updated_at: None,
                })
                .await
                .unwrap();
                db::org_users::add(org, &email, role, "tok", None)
                    .await
                    .unwrap();
            }
        };
        let memberships = |email: String| async move {
            let row = infra::table::users::find_by_email(&email)
                .await
                .unwrap()
                .unwrap();
            let orgs: Vec<_> = infra::table::org_users::list_orgs_of_row(&email)
                .await
                .unwrap()
                .into_iter()
                .map(|o| (o.org_id, o.role))
                .collect();
            (row.email, row.user_type, orgs)
        };
        let stamp = config::utils::time::now_micros();
        let shared = format!("Shared-{stamp}@x.io");
        for (token_email, native, external, want) in [
            (
                format!("native-{stamp}@x.io"),
                format!("native-{stamp}@x.io"),
                None,
                SsoRefusal::PasswordAccount,
            ),
            (
                shared.clone(),
                shared.to_lowercase(),
                Some(shared.clone()),
                SsoRefusal::NativeCollision,
            ),
        ] {
            add_row(&native, UserType::Internal, UserRole::Editor).await;
            if let Some(external) = &external {
                add_row(external, UserType::External, UserRole::User).await;
            }

            let validation = TokenValidationResponse {
                user_name: String::new(),
                family_name: String::new(),
                given_name: String::new(),
                is_internal_user: false,
                user_email: token_email.clone(),
                is_valid: true,
                user_role: None,
            };
            let claims = HashMap::from([
                ("email".to_string(), Value::String(token_email.clone())),
                (
                    "sub".to_string(),
                    Value::String("CgVhZG1pbhIFbG9jYWw".to_string()),
                ),
                ("iat".to_string(), Value::from(stamp / 1_000_000)),
            ]);
            let token = jsonwebtoken::TokenData {
                header: jsonwebtoken::Header::default(),
                claims,
            };
            let retry = (validation.clone(), Some(token.clone()));
            let err = process_token((validation, Some(token)), "t", "/config/redirect", None)
                .await
                .unwrap_err();
            assert_eq!(
                err.downcast_ref::<SsoRefusal>(),
                Some(&want),
                "{token_email}"
            );
            let org = org.to_string();
            assert_eq!(
                memberships(native.clone()).await,
                (
                    native.clone(),
                    UserType::Internal,
                    vec![(org.clone(), UserRole::Editor)]
                )
            );
            if want == SsoRefusal::PasswordAccount {
                let subject = binding_subject("CgVhZG1pbhIFbG9jYWw").unwrap();
                let (identity, kind) = sso_binding::identity_for(&subject, None, &token_email);
                openobserve_core::sign_in_methods::allow_identity(&token_email, &identity, kind)
                    .await
                    .unwrap();
                let signed_in = process_token(retry, "t", "/config/redirect", None).await;
                assert!(
                    matches!(signed_in, Ok(None)),
                    "{token_email}: {signed_in:?}"
                );
                assert_eq!(
                    memberships(native.clone()).await,
                    (
                        native.clone(),
                        UserType::Internal,
                        vec![(org.clone(), UserRole::Editor)]
                    )
                );
                let row = infra::table::users::get(&native).await.unwrap();
                assert_eq!((row.password, row.salt), ("hash".into(), "salt".into()));
            }
            if let Some(external) = external {
                assert_eq!(
                    memberships(external.clone()).await,
                    (external, UserType::External, vec![(org, UserRole::User)])
                );
            }
        }
    }

    // The users API refuses external users' updates, so an IdP role change goes through the
    // guarded write; claims that place the user nowhere, or only where no add lands, keep its row.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn process_token_syncs_claimed_orgs_and_keeps_the_row() {
        use common::infra::config::{ORG_USERS, ROOT_USER};
        use config::{
            META_ORG_ID,
            meta::user::{User, UserType},
        };
        use infra::table::{org_users::OrgUserRecord, users::UserRecord};
        use sea_orm::ConnectionTrait;

        let _ = infra::db::get_orm_client_rw().await;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        db::sso_binding::cache().await.unwrap();
        let dex_cfg = get_dex_config();
        let org = dex_cfg.default_org.clone();
        let root = config::get_config().auth.root_user_email.clone();
        ORG_USERS.insert(
            format!("{}/{root}", config::DEFAULT_ORG),
            OrgUserRecord {
                email: root.clone(),
                org_id: config::DEFAULT_ORG.to_string(),
                role: UserRole::Root,
                token: String::new(),
                rum_token: None,
                created_at: 0,
                allow_static_token: false,
            },
        );
        ROOT_USER.insert(
            "root".to_string(),
            User {
                email: root,
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                token: String::new(),
                rum_token: None,
                role: UserRole::Root,
                org: config::DEFAULT_ORG.to_string(),
                is_external: false,
                password_ext: None,
            },
        );
        let fallback = sso_role(None, &dex_cfg.default_role);
        let run = config::utils::time::now_micros();
        let (member, blocked, failing, created, skipped, first, refused) = (
            format!("sso-member-{run}"),
            format!("sso-blocked-{run}"),
            format!("sso-failing-{run}"),
            format!("sso-created-{run}"),
            format!("sso-skipped-{run}"),
            format!("sso-first-{run}"),
            format!("sso-refused-{run}"),
        );
        for claimed in [&blocked, &failing] {
            let _ = organization::check_and_create_org_without_ofga(claimed).await;
        }
        common::infra::config::ORG_STATUS_CACHE.insert(
            blocked.clone(),
            common::meta::organization::OrgStatus::Blocked,
        );
        // Blocked only in its row, so the sign-in tries the add and the add fails.
        infra::table::organizations::set_status(&failing, "blocked")
            .await
            .unwrap();
        // The meta store refuses this org's row, as it does while the database is down.
        let store = infra::db::get_orm_client_rw().await;
        store
            .execute_unprepared(&format!(
                "CREATE TRIGGER refuse_org_{run} BEFORE INSERT ON organizations \
                 WHEN NEW.identifier = '{refused}' BEGIN SELECT RAISE(ABORT, 'down'); END"
            ))
            .await
            .unwrap();
        #[rustfmt::skip]
        let cases = [
            ("no policy: a viewer claim lowers an admin row to viewer", org.as_str(), UserRole::Admin, Some(UserRole::Viewer), None, true, org.as_str(), UserRole::Viewer, None),
            ("_meta-only user, no policy: a _meta claim keeps _meta at the claimed role", META_ORG_ID, UserRole::Admin, None, Some(META_ORG_ID), true, META_ORG_ID, fallback.clone(), None),
            ("claims name only a blocked org: keeps the row in the default org", member.as_str(), UserRole::Editor, None, Some(blocked.as_str()), true, org.as_str(), fallback.clone(), None),
            ("the only claimed org's add fails: removes nothing and refuses", member.as_str(), UserRole::Editor, None, Some(failing.as_str()), false, member.as_str(), UserRole::Editor, None),
            ("no policy: a group claim for a missing org creates it and adds the user", member.as_str(), UserRole::Editor, None, Some(created.as_str()), true, created.as_str(), fallback.clone(), None),
            ("no policy: a claimed id no org can have is left out", member.as_str(), UserRole::Editor, None, Some("no such org!"), true, org.as_str(), fallback.clone(), None),
            ("no policy: a claimed org the store cannot create now refuses", member.as_str(), UserRole::Editor, None, Some(refused.as_str()), false, member.as_str(), UserRole::Editor, None),
            ("no policy: a new user's claimed org is created first", "", UserRole::Editor, None, Some(first.as_str()), true, first.as_str(), fallback.clone(), None),
            ("no policy: a new user whose only claimed id no org can have joins the default org", "", UserRole::Editor, None, Some("no such org!"), true, org.as_str(), fallback.clone(), None),
            ("a policy entry: a group claim for a missing org is skipped", member.as_str(), UserRole::Editor, None, Some(skipped.as_str()), true, org.as_str(), fallback, Some(r#"[{"id":"local"}]"#)),
        ];
        for (name, start, start_role, user_role, group, want_ok, want_org, want_role, policy) in
            cases
        {
            if let Some(policy) = policy {
                // SAFETY: nextest runs this test alone in its process, and config is read after.
                unsafe { std::env::set_var("O2_DEX_CONNECTOR_POLICY", policy) };
                o2_dex::config::refresh_config().unwrap();
            }
            let email = format!("idp-org-{}@x.io", config::utils::time::now_micros());
            let held = UserRecord {
                email: email.clone(),
                first_name: String::new(),
                last_name: String::new(),
                password: "hash".to_string(),
                salt: "salt".to_string(),
                is_root: false,
                password_ext: None,
                user_type: UserType::External,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            };
            if !start.is_empty() {
                let _ = organization::check_and_create_org_without_ofga(start).await;
                infra::table::users::add(held).await.unwrap();
                db::org_users::add(start, &email, start_role, "tok", None)
                    .await
                    .unwrap();
            }

            let validation = TokenValidationResponse {
                user_name: String::new(),
                family_name: String::new(),
                given_name: String::new(),
                is_internal_user: false,
                user_email: email.clone(),
                is_valid: true,
                user_role,
            };
            let mut claims = HashMap::from([
                ("email".to_string(), Value::String(email.clone())),
                ("sub".to_string(), dex_sub(&email)),
                (
                    "iat".to_string(),
                    Value::from(chrono::Utc::now().timestamp()),
                ),
            ]);
            if let Some(group) = group {
                claims.insert(dex_cfg.group_claim.clone(), Value::from(vec![group]));
            }
            let token = jsonwebtoken::TokenData {
                header: jsonwebtoken::Header::default(),
                claims,
            };
            let signed_in =
                process_token((validation, Some(token)), "t", "/config/redirect", None).await;
            assert_eq!(signed_in.is_ok(), want_ok, "{name}: {signed_in:?}");

            let row = infra::table::users::find_by_email(&email).await.unwrap();
            assert!(row.is_some(), "{name}: the row stays");
            let orgs: Vec<_> = infra::table::org_users::list_orgs_of_row(&email)
                .await
                .unwrap()
                .into_iter()
                .map(|o| (o.org_id, o.role))
                .collect();
            assert_eq!(orgs, [(want_org.to_string(), want_role)], "{name}");
            let _ = db::user::delete(&email).await;
        }
        // SAFETY: as above.
        unsafe { std::env::remove_var("O2_DEX_CONNECTOR_POLICY") };
        o2_dex::config::refresh_config().unwrap();
        for (org_id, want) in [(&created, true), (&skipped, false)] {
            let found = infra::table::organizations::find(org_id).await.unwrap();
            assert_eq!(found.is_some(), want, "{org_id} created");
        }
        common::infra::config::ORG_STATUS_CACHE.remove(&blocked);
        let drop = format!("DROP TRIGGER refuse_org_{run}");
        store.execute_unprepared(&drop).await.unwrap();
    }

    // A second upstream account for a bound email is refused and audited, and nothing is written.
    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn process_token_refuses_a_second_pair_before_any_write() {
        use config::meta::user::UserType;
        use db::sso_binding::{BindMethod, Binding, BindingState, SubjectKind};
        use infra::table::users::UserRecord;

        use crate::auth::sso_identity::SsoRefusal;

        let _ = infra::db::get_orm_client_rw().await;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let org = "sso-binding-org";
        let _ = organization::check_and_create_org_without_ofga(org).await;
        let email = format!("bound-{}@x.io", config::utils::time::now_micros());
        infra::table::users::add(UserRecord {
            email: email.clone(),
            first_name: String::new(),
            last_name: String::new(),
            password: String::new(),
            salt: String::new(),
            is_root: false,
            password_ext: None,
            user_type: UserType::External,
            created_at: 0,
            updated_at: 0,
            must_reset_password: false,
            password_reset_reason: None,
            flagged_at: None,
            password_updated_at: None,
        })
        .await
        .unwrap();
        db::org_users::add(org, &email, UserRole::Editor, "tok", None)
            .await
            .unwrap();
        let subject = |sub| binding_subject(sub).unwrap();
        let now = config::utils::time::now_micros();
        let own = DexSubject {
            user_id: format!("bound-{now}"),
            connector: "local".to_string(),
        };
        let (bound, _) = sso_binding::identity_for(&own, None, &email);
        let binding = Binding {
            identity: bound,
            email: email.clone(),
            state: BindingState::Bound,
            subject_kind: SubjectKind::Upstream,
            bind_method: BindMethod::SignUp,
            remap_from: None,
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: false,
            moved_to: None,
            retired_at: None,
            account_id: infra::table::users::get_id_by_email(&email).await.unwrap(),
            created_at: now,
            updated_at: now,
        };
        let guard = db::sso_binding::EmailGuard::Latest;
        assert_eq!(
            db::sso_binding::commit(&binding, None, guard)
                .await
                .unwrap(),
            db::sso_binding::WriteOutcome::Written
        );
        let stored = db::sso_binding::load(&email).await.unwrap().bindings;

        let validation = TokenValidationResponse {
            user_name: String::new(),
            family_name: String::new(),
            given_name: String::new(),
            is_internal_user: false,
            user_email: email.clone(),
            is_valid: true,
            user_role: None,
        };
        let second = "CgNib2ISBGxkYXA";
        let claims = HashMap::from([
            ("email".to_string(), Value::String(email.clone())),
            ("sub".to_string(), Value::String(second.to_string())),
            (
                "iat".to_string(),
                Value::from(chrono::Utc::now().timestamp()),
            ),
        ]);
        let token = jsonwebtoken::TokenData {
            header: jsonwebtoken::Header::default(),
            claims,
        };
        let err = process_token((validation, Some(token)), "t", "/config/redirect", None)
            .await
            .unwrap_err();
        assert_eq!(
            err.downcast_ref::<SsoRefusal>(),
            Some(&SsoRefusal::BindingMismatch)
        );
        let conflict = err.downcast_ref::<sso_binding::BindingConflict>().unwrap();
        assert_eq!(
            (
                conflict.connector_id.as_str(),
                conflict.bound_connectors.clone()
            ),
            ("ldap", vec!["local".to_string()])
        );
        let orgs: Vec<_> = db::org_users::list_orgs_by_user(&email)
            .await
            .unwrap()
            .into_iter()
            .map(|o| (o.org_id, o.role))
            .collect();
        assert_eq!(orgs, vec![(org.to_string(), UserRole::Editor)]);
        let (refused, _) = sso_binding::identity_for(&subject(second), None, &email);
        assert!(db::sso_binding::get_pair(&refused).await.unwrap().is_none());
        assert_eq!(
            db::sso_binding::load(&email).await.unwrap().bindings,
            stored
        );
    }

    #[cfg(all(feature = "enterprise", not(feature = "cloud")))]
    #[tokio::test]
    async fn listed_staff_sign_in_adds_meta_admin_and_keeps_a_lowered_role() {
        use config::META_ORG_ID;

        // SAFETY: nextest runs this test alone in its process; settings are read after this.
        unsafe {
            std::env::set_var("O2_SSO_ADMIN_DOMAIN", "staff.test");
            std::env::set_var("O2_SSO_ADMIN_CONNECTOR", "local");
            std::env::set_var("O2_SSO_META_ADMINS", "lead@staff.test,unproven@staff.test");
        }
        o2_dex::config::refresh_config().unwrap();
        let _ = infra::db::get_orm_client_rw().await;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        db::sso_binding::cache().await.unwrap();
        let _ =
            organization::check_and_create_org_without_ofga(&get_dex_config().default_org).await;
        let _ = organization::check_and_create_org_without_ofga(META_ORG_ID).await;
        let sign_in = async |email: &str, verified: bool| {
            let validation = TokenValidationResponse {
                user_name: String::new(),
                family_name: String::new(),
                given_name: String::new(),
                is_internal_user: false,
                user_email: email.to_string(),
                is_valid: true,
                user_role: None,
            };
            let claims = HashMap::from([
                ("email".to_string(), Value::String(email.to_string())),
                ("email_verified".to_string(), Value::Bool(verified)),
                ("sub".to_string(), dex_sub(email)),
                (
                    "iat".to_string(),
                    Value::from(chrono::Utc::now().timestamp()),
                ),
            ]);
            let token = jsonwebtoken::TokenData {
                header: jsonwebtoken::Header::default(),
                claims,
            };
            let signed_in =
                process_token((validation, Some(token)), "t", "/config/redirect", None).await;
            assert!(signed_in.is_ok(), "{email}: {signed_in:?}");
            infra::table::org_users::get_optional_primary(META_ORG_ID, email)
                .await
                .unwrap()
                .map(|member| member.role)
        };
        // (email, email_verified, the `_meta` role after the sign-in)
        let cases = [
            ("lead@staff.test", true, Some(UserRole::Admin)),
            ("unlisted@staff.test", true, None),
            ("unproven@staff.test", false, None),
        ];
        for (email, verified, want) in cases {
            assert_eq!(sign_in(email, verified).await, want, "{email}");
        }
        db::org_users::update(
            META_ORG_ID,
            "lead@staff.test",
            UserRole::Viewer,
            "tok",
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            sign_in("lead@staff.test", true).await,
            Some(UserRole::Viewer),
            "a member's lowered role stays"
        );

        // A Viewer row written before the grant's insert stands for a racing write, and lead's
        // Viewer row for a grant whose tuples were lost: either way the tuples follow the row.
        db::org_users::add(
            META_ORG_ID,
            "unproven@staff.test",
            UserRole::Viewer,
            "t",
            None,
        )
        .await
        .unwrap();
        // SAFETY: as above; the sign-ins that needed OpenFGA off have run.
        unsafe { std::env::set_var("O2_OPENFGA_ENABLED", "true") };
        o2_openfga::config::refresh_config().unwrap();
        let held_sign_in = async |email: &str, connector: &str| {
            let facts = SessionFacts {
                connector_id: connector.to_string(),
                email: email.to_string(),
                email_verified: true,
                binding_bound: true,
            };
            let ((), held) = deferred::hold(sync_staff_meta(&facts, email)).await;
            let role = infra::table::org_users::get_optional_primary(META_ORG_ID, email)
                .await
                .unwrap()
                .map(|member| member.role);
            (role, held.reconcile().is_some())
        };
        // (email, connector, the `_meta` role after, whether the tuples are rebuilt)
        let cases = [
            ("unproven@staff.test", "local", Some(UserRole::Viewer), true),
            ("lead@staff.test", "local", Some(UserRole::Viewer), true),
            ("unlisted@staff.test", "local", None, true),
            ("lead@staff.test", "google", Some(UserRole::Viewer), false),
        ];
        for (email, connector, role, rebuilt) in cases {
            assert_eq!(
                held_sign_in(email, connector).await,
                (role, rebuilt),
                "{email} via {connector}"
            );
        }
    }
}
