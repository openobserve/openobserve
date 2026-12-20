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

#[cfg(feature = "enterprise")]
use config::meta::user::User;
#[cfg(any(feature = "enterprise", test))]
use config::meta::{
    sso::{ConnectorPolicies, ConnectorPolicy},
    user::{DBUser, UserOrg, UserRole},
};
#[cfg(feature = "enterprise")]
use infra::table::sso_write_guard::{self, CaseVariants, GuardBroken};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::domain_management::{self, meta::AccessDecision};
#[cfg(feature = "enterprise")]
use openobserve_core::ofga::deferred;

/// The one `sso_error` code every refused SSO login carries, so the URL never names the reason.
pub const SSO_LOGIN_FAILED: &str = "sign_in_failed";
/// The one refusal the login page names: the email's domain may not sign up or sign in here.
pub const SSO_EMAIL_DOMAIN_NOT_ACCEPTED: &str = "email_domain_not_accepted";

/// The O2 user an SSO email already names, as the SSO checks see it.
#[cfg(any(feature = "enterprise", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SsoAccount {
    pub is_external: bool,
    pub is_service_account: bool,
}

#[cfg(any(feature = "enterprise", test))]
impl SsoAccount {
    /// A request's user as resolved for its org: a service account when that membership is one.
    #[cfg(feature = "enterprise")]
    pub fn from_user(user: &User) -> Self {
        Self {
            is_external: user.is_external,
            is_service_account: user.role == UserRole::ServiceAccount,
        }
    }

    pub fn from_db_user(user: &DBUser) -> Self {
        Self::from_roles(
            user.is_external,
            user.organizations.iter().map(|org| &org.role),
        )
    }

    /// A native row is a service account only when every membership it holds is one.
    pub fn from_roles<'a>(is_external: bool, roles: impl Iterator<Item = &'a UserRole>) -> Self {
        let mut roles = roles.peekable();
        let any = roles.peek().is_some();
        Self {
            is_external,
            is_service_account: any && roles.all(|role| *role == UserRole::ServiceAccount),
        }
    }
}

/// A Dex identity: its email, the connector decoded from `sub`, and the user that email names.
#[cfg(any(feature = "enterprise", test))]
#[derive(Clone, Copy, Debug)]
pub struct SsoIdentity<'a> {
    pub email: &'a str,
    pub connector: Option<&'a str>,
    pub account: Option<SsoAccount>,
    pub is_cached_root: bool,
    pub case_variant: Option<CaseVariant>,
}

/// Another users row whose email differs from the checked one only in case, and is native or root.
#[cfg(any(feature = "enterprise", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CaseVariant {
    Native,
    Root,
}

/// Why an SSO identity may not act as the user its email names; shown only as `named_page` allows.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SsoRefusal {
    Root,
    NativeUser,
    /// A password account's email, through an identity no emailed link or admin bound to it.
    PasswordAccount,
    LookupFailed,
    /// The checked row became native or was removed while the sign-in was provisioning it.
    AccountChanged,
    /// A write failed after the identity passed its checks, so the server failed, not the person.
    ProvisioningFailed,
    /// Any other provisioning error; some name a blocked or unchecked email.
    Unclassified,
    NativeCollision,
    RootCollision,
    /// The sign-in's meta-DB writes committed, but writing their OpenFGA tuples failed.
    PermissionSyncFailed,
    UnknownConnector,
    ForeignDomain,
    /// The connector policy and the org that verified the email's domain name different connectors.
    DomainDisputed,
    UserCreationNotAllowed,
    ExchangeNotServiceAccount,
    NoSubject,
    BindingMismatch,
    PairBoundToOtherUser,
    BindingRetired,
    BindingStoreFailed,
    /// The identity needs the emailed link; the email went out and the page stays generic.
    LinkPending,
    /// The token was minted before its user's row was created, so for a deleted account.
    TokenBeforeAccount,
    /// The account the token names has no users row.
    AccountNotFound,
    NoIssuedAt,
    /// Cloud sign-up refused the email's domain; no account exists for it.
    EmailDomainNotAccepted,
    /// The system-wide domain settings block the email or don't allow it.
    EmailBlocked,
}

impl SsoRefusal {
    pub fn audit_reason(self) -> &'static str {
        match self {
            Self::Root => "sso_identity_is_root",
            Self::NativeUser => "sso_identity_is_native_user",
            Self::PasswordAccount => "sso_identity_is_unbound_password_account",
            Self::LookupFailed => "sso_identity_lookup_failed",
            Self::AccountChanged => "sso_identity_account_changed",
            Self::ProvisioningFailed | Self::Unclassified => "sso_provisioning_failed",
            Self::NativeCollision => "sso_identity_native_case_collision",
            Self::RootCollision => "sso_identity_root_case_collision",
            Self::PermissionSyncFailed => "sso_permission_sync_failed",
            Self::UnknownConnector => "sso_connector_not_in_policy",
            Self::ForeignDomain => "sso_email_domain_not_allowed_for_connector",
            Self::DomainDisputed => "sso_email_domain_connector_disputed",
            Self::UserCreationNotAllowed => "sso_connector_may_not_create_users",
            Self::ExchangeNotServiceAccount => "sso_exchange_identity_not_service_account",
            Self::NoSubject => "sso_subject_missing",
            Self::BindingMismatch => "sso_binding_mismatch",
            Self::PairBoundToOtherUser => "sso_binding_pair_bound_to_other_user",
            Self::BindingRetired => "sso_binding_retired",
            Self::BindingStoreFailed => "sso_binding_store_failed",
            Self::LinkPending => "sso_link_pending",
            Self::TokenBeforeAccount => "sso_token_issued_before_account",
            Self::AccountNotFound => "sso_account_not_found",
            Self::NoIssuedAt => "sso_token_issued_at_missing",
            Self::EmailDomainNotAccepted => "sso_sign_up_email_domain_not_accepted",
            Self::EmailBlocked => "sso_email_blocked",
        }
    }

    /// The refusal's own `sso_error` page; `None` is the code page, which never says if the account
    /// exists.
    pub fn named_page(self) -> Option<&'static str> {
        match self {
            Self::EmailDomainNotAccepted => Some(SSO_EMAIL_DOMAIN_NOT_ACCEPTED),
            Self::ProvisioningFailed => Some(SSO_LOGIN_FAILED),
            _ => None,
        }
    }
}

impl std::fmt::Display for SsoRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Root => "SSO identity names the root user",
            Self::NativeUser => "SSO identity names a native user",
            Self::PasswordAccount => {
                "SSO identity names a password account it was never linked or allowed to"
            }
            Self::LookupFailed => "user lookup failed",
            Self::AccountChanged => "the account became native or was removed during sign-in",
            Self::ProvisioningFailed => "a meta-DB write provisioning the SSO user failed",
            Self::Unclassified => "provisioning the SSO user failed",
            Self::NativeCollision => "a native user's email differs from it only in case",
            Self::RootCollision => "the root user's email differs from it only in case",
            Self::PermissionSyncFailed => {
                "writing OpenFGA tuples failed after the sign-in's meta-DB writes"
            }
            Self::UnknownConnector => "the connector is not in the connector policy",
            Self::ForeignDomain => "the connector does not speak for the email's domain",
            Self::DomainDisputed => {
                "the connector policy and the org that verified the domain disagree"
            }
            Self::UserCreationNotAllowed => "the connector may not create users",
            Self::ExchangeNotServiceAccount => "token exchange names no existing service account",
            Self::NoSubject => "the token's sub names no Dex connector",
            Self::BindingMismatch => "the identity is not bound to this email",
            Self::PairBoundToOtherUser => "the identity is bound to another email",
            Self::BindingRetired => "the identity's binding was retired",
            Self::BindingStoreFailed => "reading or writing the binding failed",
            Self::LinkPending => "the identity needs the emailed link",
            Self::TokenBeforeAccount => "the token was issued before the account was created",
            Self::AccountNotFound => "the account was not found",
            Self::NoIssuedAt => "the token has no issued-at time",
            Self::EmailDomainNotAccepted => "sign-ups from the email's domain are not accepted",
            Self::EmailBlocked => "the email is blocked",
        })
    }
}

impl std::error::Error for SsoRefusal {}

/// How a user's base-role org tuples differ from its committed memberships: `grants` as
/// `(org, role)` to write, `stale` and `unbacked` as `(org, relation)` to delete.
#[cfg(feature = "enterprise")]
#[derive(Debug, Default, PartialEq, Eq)]
struct MembershipDiff {
    grants: Vec<(String, String)>,
    user_tuple: bool,
    stale: Vec<(String, String)>,
    unbacked: Vec<(String, String)>,
}

/// Root is never an SSO identity, a native service account only through the token-exchange
/// connector; a password row goes on to the binding check, which needs a link or an admin.
#[cfg(any(feature = "enterprise", test))]
pub fn sso_identity_allowed(
    identity: &SsoIdentity<'_>,
    root_email: &str,
    exchange_connector: &str,
) -> Result<(), SsoRefusal> {
    if identity.is_cached_root
        || (!root_email.is_empty() && identity.email.eq_ignore_ascii_case(root_email))
    {
        return Err(SsoRefusal::Root);
    }
    match identity.case_variant {
        Some(CaseVariant::Root) => return Err(SsoRefusal::RootCollision),
        Some(CaseVariant::Native) => return Err(SsoRefusal::NativeCollision),
        None => {}
    }
    let Some(account) = identity.account else {
        return Ok(());
    };
    let via_exchange =
        !exchange_connector.is_empty() && identity.connector == Some(exchange_connector);
    match (
        account.is_external,
        account.is_service_account,
        via_exchange,
    ) {
        (true, ..) | (false, true, true) | (false, false, false) => Ok(()),
        _ => Err(SsoRefusal::NativeUser),
    }
}

/// The connector a Dex `sub` names; `None` when it is not a Dex sub.
#[cfg(feature = "enterprise")]
pub fn dex_sub_connector(sub: &str) -> Option<String> {
    common::utils::jwt::dex_subject(sub).map(|subject| subject.connector)
}

/// The Dex identity a binding names; `None` without an upstream user id, which Dex omits when
/// empty.
#[cfg(any(feature = "enterprise", test))]
pub fn binding_subject(sub: &str) -> Option<common::utils::jwt::DexSubject> {
    common::utils::jwt::dex_subject(sub).filter(|subject| !subject.user_id.is_empty())
}

/// With a policy, only a listed connector may assert an email, and only in a domain it speaks
/// for; a connector listing no domains speaks for every domain no other connector lists.
#[cfg(any(feature = "enterprise", test))]
pub fn connector_may_assert(
    email: &str,
    connector: Option<&str>,
    policies: &ConnectorPolicies,
    creates_user: bool,
) -> Result<(), SsoRefusal> {
    if policies.is_empty() {
        return Ok(());
    }
    let entry = policies
        .get(connector.ok_or(SsoRefusal::NoSubject)?)
        .ok_or(SsoRefusal::UnknownConnector)?;
    let domain = email_domain(email).ok_or(SsoRefusal::ForeignDomain)?;
    let speaks = if entry.domains.is_empty() {
        !policies
            .iter()
            .any(|other| other.id != entry.id && other.speaks_for(&domain))
    } else {
        entry.speaks_for(&domain)
    };
    if !speaks {
        return Err(SsoRefusal::ForeignDomain);
    }
    if creates_user && !entry.create_users {
        return Err(SsoRefusal::UserCreationNotAllowed);
    }
    Ok(())
}

/// Token exchange acts only as an existing service account, and only through its own connector.
#[cfg(any(feature = "enterprise", test))]
pub fn exchange_identity_allowed(
    connector: Option<&str>,
    exchange_connector: &str,
    account: Option<SsoAccount>,
) -> Result<(), SsoRefusal> {
    if exchange_connector.is_empty() || connector != Some(exchange_connector) {
        return Err(SsoRefusal::UnknownConnector);
    }
    match account {
        Some(account) if account.is_service_account => Ok(()),
        _ => Err(SsoRefusal::ExchangeNotServiceAccount),
    }
}

/// Claims place users only in orgs the connector's entry allows, at most at its `max_role`;
/// with no entry in every claimed org at the claimed role, as on main.
#[cfg(any(feature = "enterprise", test))]
pub fn cap_claimed_orgs(
    orgs: Vec<UserOrg>,
    entry: Option<&ConnectorPolicy>,
    default_org: &str,
    existing: &[UserOrg],
) -> Vec<UserOrg> {
    orgs.into_iter()
        .filter_map(|mut org| {
            if !claim_may_place(entry, &org.name, default_org) {
                log::warn!(
                    "[SSO] connector {} may not place users in org {}; skipped",
                    connector_label(entry),
                    org.name
                );
                return None;
            }
            let stored = existing.iter().find(|held| held.name == org.name);
            org.role =
                config::meta::sso::settled_role(entry, stored.map(|held| &held.role), org.role);
            Some(org)
        })
        .collect()
}

/// A custom role's permissions cannot be compared with `max_role`, so a capped connector grants
/// none, an uncapped one those in orgs it may place users in, and one with no entry every one.
#[cfg(any(feature = "enterprise", test))]
pub fn cap_custom_roles(
    roles: Vec<String>,
    entry: Option<&ConnectorPolicy>,
    default_org: &str,
) -> Vec<String> {
    if entry.is_none() {
        return roles;
    }
    let capped = !config::meta::sso::claims_sync_custom_roles(entry);
    roles
        .into_iter()
        .filter(|role| {
            let allowed = !capped
                && match role.split_once('/') {
                    Some((org, _)) => claim_may_place(entry, org, default_org),
                    None => false,
                };
            if !allowed {
                log::warn!(
                    "[SSO] connector {} may not grant custom role {role}; skipped",
                    connector_label(entry)
                );
            }
            allowed
        })
        .collect()
}

/// Domain auto-join takes a connector whose policy entry keeps `auto_join`, or one with no entry;
/// once an org binds a connector for the domain, only that connector joins.
#[cfg(any(feature = "enterprise", test))]
pub fn domain_join_allowed(
    bound_connector: Option<&str>,
    connector: Option<&str>,
    auto_join: bool,
) -> bool {
    auto_join && bound_connector.is_none_or(|bound| connector == Some(bound))
}

/// The one place a refusal is logged; callers put `audit_reason` in the audit `error_msg`.
#[cfg(any(feature = "enterprise", test))]
pub fn log_refusal(email: &str, connector: Option<&str>, path: &str, refusal: SsoRefusal) {
    log::warn!(
        "[SSO] refused {email} via connector {} at {path}: {refusal} ({})",
        connector.unwrap_or("unknown"),
        refusal.audit_reason()
    );
}

/// A Cloud sign-up the email classifier stopped: only its definite domain decision is named; a
/// check that could not decide stays a generic refusal, so the user can retry.
#[cfg(feature = "enterprise")]
pub fn email_check_refusal(
    error: anyhow::Error,
    domain_refused: bool,
    email: &str,
) -> anyhow::Error {
    if domain_refused {
        log::info!("[SSO] blocking the sign-up of {email}: {error}");
        return SsoRefusal::EmailDomainNotAccepted.into();
    }
    log::error!("[SSO] the email domain check for {email} failed, refusing the sign-up: {error}");
    error
}

/// The user an SSO login would provision, read once from the DB and checked; provisioning acts
/// on this record only, and its guarded writes reuse the case variants read with it.
#[cfg(feature = "enterprise")]
pub async fn checked_sso_user(
    email: &str,
    sub: Option<&str>,
    path: &str,
) -> Result<(Option<DBUser>, CaseVariants), SsoRefusal> {
    let connector = sub.and_then(dex_sub_connector);
    let variants = refuse_failed_lookup(
        CaseVariants::read(email).await.map_err(anyhow::Error::from),
        email,
        connector.as_deref(),
        path,
    )?;
    let user = check_variants(email, connector.as_deref(), &variants, true, path).await?;
    Ok((user, variants))
}

/// Runs SSO provisioning so its users/org_users writes for `email` apply only while that row is
/// external, and its OpenFGA writes only after those commit and the row still passes.
#[cfg(feature = "enterprise")]
pub async fn provision_while_external<T, F: std::future::Future<Output = anyhow::Result<T>>>(
    email: &str,
    sub: Option<&str>,
    path: &str,
    variants: &CaseVariants,
    provisioning: F,
) -> Result<F::Output, SsoRefusal> {
    let connector = sub.and_then(dex_sub_connector);
    let refuse = |refusal: SsoRefusal| {
        log_refusal(email, connector.as_deref(), path, refusal);
        refusal
    };
    let (output, held) = deferred::hold(sso_write_guard::while_external_as(
        email,
        variants,
        provisioning,
    ))
    .await;
    // A refused sign-in drops its held writes; its removals revoked their tuples before committing.
    let (output, id) = output.map_err(|broken| {
        refuse(match broken {
            GuardBroken::AccountChanged => SsoRefusal::AccountChanged,
            GuardBroken::WriteFailed => SsoRefusal::ProvisioningFailed,
        })
    })?;
    let held = if output.is_ok() {
        held
    } else {
        held.without_grants()
    };
    match still_holds(email, connector.as_deref(), path, variants).await {
        Ok(()) => {}
        Err(refusal) if output.is_ok() => return Err(refusal),
        Err(_) => return Ok(output),
    }
    // The token-exchange service account is native, so it is never locked as an external row.
    let applied = if variants
        .row_for(email)
        .is_some_and(|row| !row.user_type.is_external())
    {
        held.apply()
            .await
            .map_err(|_| SsoRefusal::PermissionSyncFailed)
    } else {
        // No id means the sign-in neither found nor created the row, so no account is its own.
        apply_held(email, variants, id.as_deref().unwrap_or_default(), held).await
    };
    // A sign-in its provisioning refused still mirrors the writes that committed before.
    match applied {
        Err(refusal) if output.is_ok() => Err(refuse(refusal)),
        _ => Ok(output),
    }
}

/// Refuses a request whose Dex identity is blocked, root, a native service account or fails its
/// binding, which `read` may take from the primary; the rest comes from the node's caches.
#[cfg(feature = "enterprise")]
pub async fn check_sso_request(
    email: &str,
    sub: Option<&str>,
    iat: Option<i64>,
    token: &str,
    user: Option<&User>,
    path: &str,
    read: super::sso_binding::AuthorityRead,
) -> Result<(), SsoRefusal> {
    let account = match user {
        Some(user) => Some(SsoAccount::from_user(user)),
        // The invite and org-list routes run without a resolved user; the cached row decides.
        None => common::infra::config::USERS
            .get(&email.to_lowercase())
            .map(|row| SsoAccount::from_roles(row.user_type.is_external(), std::iter::empty())),
    };
    let subject = sub.and_then(binding_subject);
    let connector = subject.as_ref().map(|s| s.connector.as_str());
    if matches!(
        domain_management::evaluate_cached(email).await,
        AccessDecision::Deny
    ) {
        log_refusal(email, connector, path, SsoRefusal::EmailBlocked);
        return Err(SsoRefusal::EmailBlocked);
    }
    check_sso_identity(email, connector, account, None, false, path)?;
    super::sso_binding::check_request(email, subject.as_ref(), iat, token, read)
        .await
        .inspect_err(|refusal| log_refusal(email, connector, path, *refusal))
}

/// Refuses a refreshed Dex identity whose email names root or a native user, or differs only in
/// case from one, judged on the DB rows.
#[cfg(feature = "enterprise")]
pub async fn check_sso_account(
    email: &str,
    sub: Option<&str>,
    path: &str,
) -> Result<(), SsoRefusal> {
    let connector = sub.and_then(dex_sub_connector);
    let variants = refuse_failed_lookup(
        CaseVariants::read(email).await.map_err(anyhow::Error::from),
        email,
        connector.as_deref(),
        path,
    )?;
    check_variants(email, connector.as_deref(), &variants, false, path)
        .await
        .map(|_| ())
}

/// Token exchange only acts as an existing service account: it checks and never provisions.
#[cfg(feature = "enterprise")]
pub async fn check_exchange_identity(
    email: &str,
    sub: Option<&str>,
    iat: Option<i64>,
    path: &str,
) -> Result<(), SsoRefusal> {
    let connector = sub.and_then(dex_sub_connector);
    let connector = connector.as_deref();
    let variants = refuse_failed_lookup(
        CaseVariants::read(email).await.map_err(anyhow::Error::from),
        email,
        connector,
        path,
    )?;
    let account = check_variants(email, connector, &variants, false, path)
        .await?
        .as_ref()
        .map(SsoAccount::from_db_user);
    let exchange = &o2_dex::config::get_config().token_exchange_connector_id;
    exchange_identity_allowed(connector, exchange, account)
        .inspect_err(|refusal| log_refusal(email, connector, path, *refusal))?;
    super::sso_binding::check_account_token_age(email, connector, iat, path).await
}

/// Whether the row a sign-in checked still passes once provisioning ends, re-read by the exact
/// spellings its one case-insensitive read found.
#[cfg(feature = "enterprise")]
async fn still_holds(
    email: &str,
    connector: Option<&str>,
    path: &str,
    variants: &CaseVariants,
) -> Result<(), SsoRefusal> {
    let changed = || {
        log::warn!(
            "[SSO] refused {email} via connector {} at {path}: {}",
            connector.unwrap_or("unknown"),
            SsoRefusal::AccountChanged
        );
        SsoRefusal::AccountChanged
    };
    let now = variants.reread(email).await.map_err(|e| {
        log::error!("[SSO] re-reading {email} at {path} failed: {e}");
        changed()
    })?;
    // The token-exchange service account is native; its row must still pass the identity rules.
    if variants
        .row_for(email)
        .is_some_and(|row| !row.user_type.is_external())
    {
        // A password row is never provisioned: its sign-in returns before any write.
        return match check_variants(email, connector, &now, false, path).await? {
            Some(user) if SsoAccount::from_db_user(&user).is_service_account => Ok(()),
            Some(_) => {
                log_refusal(email, connector, path, SsoRefusal::NativeUser);
                Err(SsoRefusal::NativeUser)
            }
            None => Err(changed()),
        };
    }
    // A sign-in that made no guarded write is otherwise never held to the row.
    if now.holds(email) {
        Ok(())
    } else {
        Err(changed())
    }
}

/// Runs the held writes and the membership reconcile under the lock of the row `email`, only while
/// it is still the account `id`: no guarded write lands in between, so the latest rows win.
#[cfg(feature = "enterprise")]
async fn apply_held(
    email: &str,
    variants: &CaseVariants,
    id: &str,
    held: deferred::Held,
) -> Result<(), SsoRefusal> {
    if held.is_empty() {
        return Ok(());
    }
    let applied = sso_write_guard::while_account_locked(email, variants, id, |memberships| {
        let reconcile = held.reconcile();
        async move {
            if let Some((subject, user_tuple)) = reconcile {
                reconcile_membership_tuples(&subject, &memberships, user_tuple).await?;
            }
            held.apply().await
        }
    })
    .await;
    match applied {
        Ok(Some(Ok(()))) => Ok(()),
        Ok(Some(Err(e))) => {
            log::error!("[SSO] OpenFGA sync of {email} failed: {e}");
            Err(SsoRefusal::PermissionSyncFailed)
        }
        Ok(None) => Err(SsoRefusal::AccountChanged),
        Err(e) => {
            log::error!("[SSO] locking {email} for its OpenFGA sync failed: {e}");
            Err(SsoRefusal::PermissionSyncFailed)
        }
    }
}

/// Makes `subject`'s base-role org tuples the ones its committed `memberships` back, read from
/// OpenFGA first, so a lost revocation or an older sign-in's grant heals here.
#[cfg(feature = "enterprise")]
async fn reconcile_membership_tuples(
    subject: &str,
    memberships: &[(String, UserRole)],
    user_tuple: bool,
) -> anyhow::Result<()> {
    use o2_openfga::authorizer::authz::{
        delete_user_from_org_retryable, get_add_user_to_org_tuples, get_new_user_creation_tuple,
        get_user_org_relations, get_user_role_deletion_tuple, update_tuples,
    };

    let stored = get_user_org_relations(subject).await?;
    let diff = membership_tuple_diff(subject, memberships, &stored, user_tuple);
    let mut writes = vec![];
    for (org, role) in &diff.grants {
        get_add_user_to_org_tuples(org, subject, role, &mut writes);
    }
    if diff.user_tuple {
        get_new_user_creation_tuple(subject, &mut writes);
    }
    let deletes: Vec<_> = diff
        .stale
        .iter()
        .map(|(org, relation)| get_user_role_deletion_tuple(relation, subject, org))
        .collect();
    if !writes.is_empty() || !deletes.is_empty() {
        update_tuples(writes, deletes).await?;
    }
    // A failed cleanup keeps the org's role tuple, so the next sign-in's read finds it again.
    let mut first_failure = None;
    for (org, relation) in &diff.unbacked {
        if let Err(e) = delete_user_from_org_retryable(org, subject, relation).await {
            first_failure.get_or_insert(e);
        }
    }
    first_failure.map_or(Ok(()), Err)
}

/// Checks the row `variants` names for `email`, with its memberships, against the identity rules.
#[cfg(feature = "enterprise")]
async fn check_variants(
    email: &str,
    connector: Option<&str>,
    variants: &CaseVariants,
    creates_user: bool,
    path: &str,
) -> Result<Option<DBUser>, SsoRefusal> {
    let user = match variants.row_for(email) {
        Some(row) => Some(refuse_failed_lookup(
            db::user::db_user_of(row.clone()).await,
            email,
            connector,
            path,
        )?),
        None => None,
    };
    let case_variant = user.as_ref().and_then(|user| {
        variants.native_besides(&user.email).map(|is_root| {
            if is_root {
                CaseVariant::Root
            } else {
                CaseVariant::Native
            }
        })
    });
    let account = user.as_ref().map(SsoAccount::from_db_user);
    let creates_user = creates_user && user.is_none();
    check_sso_identity(email, connector, account, case_variant, creates_user, path)?;
    Ok(user)
}

/// A failed lookup refuses: the identity could name any user, root included.
#[cfg(any(feature = "enterprise", test))]
fn refuse_failed_lookup<T>(
    lookup: anyhow::Result<T>,
    email: &str,
    connector: Option<&str>,
    path: &str,
) -> Result<T, SsoRefusal> {
    lookup.map_err(|e| {
        log::error!("[SSO] user lookup for {email} failed: {e}");
        log_refusal(email, connector, path, SsoRefusal::LookupFailed);
        SsoRefusal::LookupFailed
    })
}

/// Root and native rows first, then the exchange connector's own rule or the connector policy.
#[cfg(feature = "enterprise")]
fn check_sso_identity(
    email: &str,
    connector: Option<&str>,
    account: Option<SsoAccount>,
    case_variant: Option<CaseVariant>,
    creates_user: bool,
    path: &str,
) -> Result<(), SsoRefusal> {
    let identity = SsoIdentity {
        email,
        connector,
        account,
        is_cached_root: db::user::is_root_user(email),
        case_variant,
    };
    let exchange = &o2_dex::config::get_config().token_exchange_connector_id;
    sso_identity_allowed(
        &identity,
        &config::get_config().auth.root_user_email,
        exchange,
    )
    .and_then(|()| {
        if !exchange.is_empty() && connector == Some(exchange.as_str()) {
            exchange_identity_allowed(connector, exchange, account)
        } else {
            connector_may_assert(
                email,
                connector,
                &o2_dex::config::connector_policy(),
                creates_user,
            )
        }
    })
    .inspect_err(|refusal| log_refusal(email, connector, path, *refusal))
}

/// Without a policy entry a claim may name any org, `_meta` included, as on main.
#[cfg(any(feature = "enterprise", test))]
fn claim_may_place(entry: Option<&ConnectorPolicy>, org: &str, default_org: &str) -> bool {
    entry.is_none_or(|entry| entry.allows_org(org, default_org))
}

#[cfg(any(feature = "enterprise", test))]
fn connector_label(entry: Option<&ConnectorPolicy>) -> &str {
    entry.map_or("with no policy entry", |entry| entry.id.as_str())
}

#[cfg(any(feature = "enterprise", test))]
fn email_domain(email: &str) -> Option<String> {
    let (_, domain) = email.rsplit_once('@')?;
    let domain = domain.trim().trim_end_matches('.');
    (!domain.is_empty()).then(|| domain.to_ascii_lowercase())
}

/// How `stored`, the `(org, relation)` pairs `subject` holds, differs from what its committed
/// `memberships` back.
#[cfg(feature = "enterprise")]
fn membership_tuple_diff(
    subject: &str,
    memberships: &[(String, UserRole)],
    stored: &[(String, String)],
    user_tuple: bool,
) -> MembershipDiff {
    const BASE_RELATIONS: [&str; 5] = ["admin", "editor", "viewer", "allowed_user", "sre_agent"];
    let is_stored = |org: &str, relation: &str| {
        stored
            .iter()
            .any(|(stored_org, stored_relation)| stored_org == org && stored_relation == relation)
    };
    let backed: Vec<(&str, String, String)> = memberships
        .iter()
        .map(|(org, role)| {
            let role = role.to_string();
            let relation =
                o2_openfga::authorizer::authz::get_user_org_tuple(org, subject, Some(&role))
                    .relation;
            (org.as_str(), role, relation)
        })
        .collect();
    let mut diff = MembershipDiff {
        grants: backed
            .iter()
            .filter(|(org, _, relation)| !is_stored(org, relation))
            .map(|(org, role, _)| (org.to_string(), role.clone()))
            .collect(),
        // The tuple that lets a user list its orgs names an org spelled as the user itself.
        user_tuple: user_tuple && !is_stored(subject, "allowed_user"),
        ..Default::default()
    };
    for (org, relation) in stored {
        if org == subject || !BASE_RELATIONS.contains(&relation.as_str()) {
            continue;
        }
        match backed.iter().find(|(held, ..)| held == org) {
            Some((.., kept)) if kept == relation => {}
            Some(_) => diff.stale.push((org.clone(), relation.clone())),
            None => diff.unbacked.push((org.clone(), relation.clone())),
        }
    }
    diff
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sso_identity_allowed_refuses_root_and_native_rows() {
        const ROOT: &str = "root@x.io";
        const EXCHANGE: &str = "o2-exchange";
        let native = Some(SsoAccount {
            is_external: false,
            is_service_account: false,
        });
        let native_sa = Some(SsoAccount {
            is_external: false,
            is_service_account: true,
        });
        let external = Some(SsoAccount {
            is_external: true,
            is_service_account: false,
        });
        let (refused, root) = (Err(SsoRefusal::NativeUser), Err(SsoRefusal::Root));
        let cases = [
            (
                "password row, on to the binding check",
                "a@x.io",
                Some("ldap"),
                native,
                false,
                None,
                EXCHANGE,
                Ok(()),
            ),
            (
                "native via exchange",
                "a@x.io",
                Some(EXCHANGE),
                native,
                false,
                None,
                EXCHANGE,
                refused,
            ),
            (
                "root",
                ROOT,
                Some("ldap"),
                native,
                false,
                None,
                EXCHANGE,
                root,
            ),
            (
                "root via exchange",
                ROOT,
                Some(EXCHANGE),
                native_sa,
                false,
                None,
                EXCHANGE,
                root,
            ),
            (
                "root, other case",
                "Root@X.IO",
                Some("ldap"),
                None,
                false,
                None,
                EXCHANGE,
                root,
            ),
            (
                "cached root row",
                "old@x.io",
                Some("ldap"),
                external,
                true,
                None,
                EXCHANGE,
                root,
            ),
            (
                "sa via exchange",
                "sa@x.io",
                Some(EXCHANGE),
                native_sa,
                false,
                None,
                EXCHANGE,
                Ok(()),
            ),
            (
                "sa via other conn",
                "sa@x.io",
                Some("ldap"),
                native_sa,
                false,
                None,
                EXCHANGE,
                refused,
            ),
            (
                "sa, exchange unset",
                "sa@x.io",
                Some(""),
                native_sa,
                false,
                None,
                "",
                refused,
            ),
            (
                "sa, no connector",
                "sa@x.io",
                None,
                native_sa,
                false,
                None,
                EXCHANGE,
                refused,
            ),
            (
                "external user",
                "e@x.io",
                Some("ldap"),
                external,
                false,
                None,
                EXCHANGE,
                Ok(()),
            ),
            (
                "external, native other case",
                "Foo@x.io",
                Some("ldap"),
                external,
                false,
                Some(CaseVariant::Native),
                EXCHANGE,
                Err(SsoRefusal::NativeCollision),
            ),
            (
                "external, root other case",
                "Foo@x.io",
                Some("ldap"),
                external,
                false,
                Some(CaseVariant::Root),
                EXCHANGE,
                Err(SsoRefusal::RootCollision),
            ),
            (
                "sa via exchange, native other case",
                "sa@x.io",
                Some(EXCHANGE),
                native_sa,
                false,
                Some(CaseVariant::Native),
                EXCHANGE,
                Err(SsoRefusal::NativeCollision),
            ),
            (
                "no existing user",
                "new@x.io",
                Some("ldap"),
                None,
                false,
                None,
                EXCHANGE,
                Ok(()),
            ),
        ];
        for (name, email, connector, account, is_cached_root, case_variant, exchange, want) in cases
        {
            let identity = SsoIdentity {
                email,
                connector,
                account,
                is_cached_root,
                case_variant,
            };
            assert_eq!(
                sso_identity_allowed(&identity, ROOT, exchange),
                want,
                "{name}"
            );
        }
    }

    #[test]
    fn a_failed_user_lookup_refuses() {
        for (name, lookup, want) in [
            (
                "lookup error",
                Err(anyhow::anyhow!("db down")),
                Err(SsoRefusal::LookupFailed),
            ),
            ("no user", Ok(None::<SsoAccount>), Ok(None)),
        ] {
            assert_eq!(
                refuse_failed_lookup(lookup, "a@x.io", Some("ldap"), "/config/redirect"),
                want,
                "{name}"
            );
        }
    }

    #[test]
    fn a_binding_needs_the_upstream_user_id() {
        for (sub, want) in [("CgVhZG1pbhIFbG9jYWw", Some("admin")), ("EgVsb2NhbA", None)] {
            let user_id = binding_subject(sub).map(|subject| subject.user_id);
            assert_eq!(user_id.as_deref(), want, "{sub:?}");
        }
    }

    fn policies(raw: &str) -> ConnectorPolicies {
        ConnectorPolicies::parse(raw, "https://dex.x.io/dex", "o2-exchange").unwrap()
    }

    #[test]
    fn a_connector_asserts_only_emails_in_its_domains() {
        let listed = policies(
            r#"[{"id":"okta","domains":["corp.io"]},{"id":"google"},{"id":"closed","domains":["closed.io"],"create_users":false}]"#,
        );
        let none = ConnectorPolicies::default();
        let (foreign, unknown) = (
            Err(SsoRefusal::ForeignDomain),
            Err(SsoRefusal::UnknownConnector),
        );
        for (name, email, connector, policies, creates, want) in [
            (
                "own domain",
                "a@corp.io",
                Some("okta"),
                &listed,
                false,
                Ok(()),
            ),
            (
                "own domain, case",
                "a@CORP.IO",
                Some("okta"),
                &listed,
                false,
                Ok(()),
            ),
            (
                "foreign domain",
                "a@other.io",
                Some("okta"),
                &listed,
                false,
                foreign,
            ),
            (
                "subdomain is foreign",
                "a@x.corp.io",
                Some("okta"),
                &listed,
                false,
                foreign,
            ),
            (
                "idn lookalike",
                "a@corp.\u{456}o",
                Some("okta"),
                &listed,
                false,
                foreign,
            ),
            (
                "claimed by another",
                "a@corp.io",
                Some("google"),
                &listed,
                false,
                foreign,
            ),
            (
                "empty domains, unclaimed",
                "a@gmail.com",
                Some("google"),
                &listed,
                false,
                Ok(()),
            ),
            (
                "unknown connector",
                "a@corp.io",
                Some("ldap"),
                &listed,
                false,
                unknown,
            ),
            (
                "no subject",
                "a@corp.io",
                None,
                &listed,
                false,
                Err(SsoRefusal::NoSubject),
            ),
            ("no policy", "a@any.io", Some("ldap"), &none, true, Ok(())),
            (
                "may not create",
                "a@closed.io",
                Some("closed"),
                &listed,
                true,
                Err(SsoRefusal::UserCreationNotAllowed),
            ),
            (
                "existing user",
                "a@closed.io",
                Some("closed"),
                &listed,
                false,
                Ok(()),
            ),
        ] {
            assert_eq!(
                connector_may_assert(email, connector, policies, creates),
                want,
                "{name}"
            );
        }
    }

    #[test]
    fn exchange_acts_only_as_an_existing_service_account() {
        let sa = Some(SsoAccount {
            is_external: false,
            is_service_account: true,
        });
        let human = Some(SsoAccount {
            is_external: true,
            is_service_account: false,
        });
        let not_sa = Err(SsoRefusal::ExchangeNotServiceAccount);
        for (name, connector, exchange, account, want) in [
            (
                "wrong connector",
                Some("ldap"),
                "o2-exchange",
                sa,
                Err(SsoRefusal::UnknownConnector),
            ),
            (
                "exchange unset",
                Some(""),
                "",
                sa,
                Err(SsoRefusal::UnknownConnector),
            ),
            ("no user", Some("o2-exchange"), "o2-exchange", None, not_sa),
            ("human", Some("o2-exchange"), "o2-exchange", human, not_sa),
            (
                "service account",
                Some("o2-exchange"),
                "o2-exchange",
                sa,
                Ok(()),
            ),
        ] {
            assert_eq!(
                exchange_identity_allowed(connector, exchange, account),
                want,
                "{name}"
            );
        }
    }

    #[test]
    fn claims_place_users_only_where_the_connector_may() {
        let listed = policies(
            r#"[{"id":"ldap","orgs":["acme"],"max_role":"editor"},{"id":"meta","may_grant_meta":true},{"id":"admins","max_role":"admin"}]"#,
        );
        let org = |name: &str, role| UserOrg {
            name: name.to_string(),
            org_name: name.to_string(),
            token: String::new(),
            rum_token: None,
            role,
        };
        let claimed = || {
            vec![
                org("acme", UserRole::Admin),
                org("other", UserRole::Viewer),
                org("_meta", UserRole::Admin),
                org("default", UserRole::ServiceAccount),
            ]
        };
        let shape = |orgs: Vec<UserOrg>| -> Vec<(String, UserRole)> {
            orgs.into_iter().map(|o| (o.name, o.role)).collect()
        };
        let pairs = |want: &[(&str, UserRole)]| -> Vec<(String, UserRole)> {
            want.iter()
                .map(|(n, r)| (n.to_string(), r.clone()))
                .collect()
        };
        for (name, entry, want) in [
            (
                "allowed org, role above the cap, default org kept, _meta dropped",
                listed.get("ldap"),
                pairs(&[("acme", UserRole::Editor), ("default", UserRole::Editor)]),
            ),
            (
                "_meta with may_grant_meta, any org",
                listed.get("meta"),
                pairs(&[
                    ("acme", UserRole::Admin),
                    ("other", UserRole::Viewer),
                    ("_meta", UserRole::Admin),
                    ("default", UserRole::ServiceAccount),
                ]),
            ),
            (
                "max_role admin keeps a claimed admin",
                listed.get("admins"),
                pairs(&[
                    ("acme", UserRole::Admin),
                    ("other", UserRole::Viewer),
                    ("default", UserRole::Admin),
                ]),
            ),
            (
                "no policy: every claimed org, _meta included, at the claimed role",
                None,
                pairs(&[
                    ("acme", UserRole::Admin),
                    ("other", UserRole::Viewer),
                    ("_meta", UserRole::Admin),
                    ("default", UserRole::ServiceAccount),
                ]),
            ),
        ] {
            assert_eq!(
                shape(cap_claimed_orgs(claimed(), entry, "default", &[])),
                want,
                "{name}"
            );
        }
        let held = [org("acme", UserRole::User), org("other", UserRole::Admin)];
        assert_eq!(
            shape(cap_claimed_orgs(claimed(), None, "default", &held)),
            pairs(&[
                ("acme", UserRole::Admin),
                ("other", UserRole::Viewer),
                ("_meta", UserRole::Admin),
                ("default", UserRole::ServiceAccount),
            ]),
            "no policy: claims raise a held user and lower a held admin"
        );

        let custom = policies(
            r#"[{"id":"ldap","orgs":["acme"],"max_role":"editor"},{"id":"admins","orgs":["acme"],"max_role":"admin"}]"#,
        );
        let roles = || {
            ["acme/auditor", "other/auditor", "_meta/auditor"]
                .map(String::from)
                .to_vec()
        };
        for (name, entry, want) in [
            ("capped below admin grants none", custom.get("ldap"), vec![]),
            (
                "admin cap, allowed org only",
                custom.get("admins"),
                vec!["acme/auditor"],
            ),
            (
                "no policy grants every claimed role",
                None,
                vec!["acme/auditor", "other/auditor", "_meta/auditor"],
            ),
        ] {
            assert_eq!(cap_custom_roles(roles(), entry, "default"), want, "{name}");
        }
    }

    #[test]
    fn domain_join_goes_through_any_auto_join_connector_until_one_is_bound() {
        for (bound, connector, auto_join, want) in [
            (Some("okta"), Some("okta"), true, true),
            (Some("okta"), Some("google"), true, false),
            (Some("okta"), None, true, false),
            (Some("okta"), Some("okta"), false, false),
            (None, Some("google"), true, true),
            (None, Some("google"), false, false),
        ] {
            assert_eq!(
                domain_join_allowed(bound, connector, auto_join),
                want,
                "{bound:?} {connector:?} {auto_join}"
            );
        }
    }

    // Only the account the sign-in checked or created gets its OpenFGA writes, noticed or not: a
    // removal revokes before it commits, so no replacement loses tuples.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn provisioning_goes_on_only_while_the_row_stays_external() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };

        use config::meta::user::DBUser;

        #[derive(Clone, Copy)]
        enum Step {
            Create,
            Remove,
            Native,
            External,
            Fail,
            // As jwt.rs's domain block: removed from `org`, the row re-created if it went.
            Blocked,
            OtherOrg,
        }

        let _ = infra::db::get_orm_client_rw().await;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let org = "sso-provisioning-org";
        let _ = openobserve_core::organization::check_and_create_org_without_ofga(org).await;
        let other_org = "sso-provisioning-other";
        let _ = openobserve_core::organization::check_and_create_org_without_ofga(other_org).await;
        let admin = "sso-provisioning-admin@x.io";
        let _ = db::user::add(&DBUser {
            email: admin.to_string(),
            password: String::new(),
            salt: String::new(),
            first_name: String::new(),
            last_name: String::new(),
            is_external: false,
            organizations: vec![],
            password_ext: None,
        })
        .await;
        let _ = db::org_users::add(org, admin, UserRole::Admin, "tok", None).await;
        let account_changed = Err(SsoRefusal::AccountChanged);
        // `starts` is the row before the sign-in (external, native or none), `want` whether it
        // provisioned; `mixed` stores the row upper-case and the sign-in spells it lower-case.
        for (name, starts, steps, sync_fails, want, ran, mixed) in [
            (
                "stays external",
                Some(true),
                &[Step::Remove][..],
                false,
                Ok(true),
                (true, true),
                false,
            ),
            (
                "provisioning fails after queuing a grant",
                Some(true),
                &[Step::Fail],
                false,
                Ok(false),
                (false, false),
                false,
            ),
            (
                "a guarded write refused",
                Some(true),
                &[Step::Native, Step::Remove],
                false,
                account_changed,
                (false, false),
                false,
            ),
            (
                "turns native",
                Some(true),
                &[Step::Native],
                false,
                account_changed,
                (false, false),
                false,
            ),
            (
                "removed, then turns native",
                Some(true),
                &[Step::Remove, Step::Native],
                false,
                account_changed,
                (false, true),
                false,
            ),
            (
                "replaced by a new external row",
                Some(true),
                &[Step::External],
                false,
                account_changed,
                (false, false),
                false,
            ),
            (
                "native human",
                Some(false),
                &[],
                false,
                Err(SsoRefusal::NativeUser),
                (false, false),
                false,
            ),
            (
                "OpenFGA write fails",
                Some(true),
                &[Step::Remove],
                true,
                Err(SsoRefusal::PermissionSyncFailed),
                (true, true),
                false,
            ),
            (
                "created by the sign-in",
                None,
                &[Step::Create],
                false,
                Ok(true),
                (true, false),
                false,
            ),
            (
                "created, then replaced by a new external row",
                None,
                &[Step::Create, Step::External],
                false,
                account_changed,
                (false, false),
                false,
            ),
            (
                "stored mixed-case, signed in lower-case",
                Some(true),
                &[Step::Remove],
                false,
                Ok(true),
                (true, true),
                true,
            ),
            (
                "blocked from her only org, she goes on into an org of her own",
                Some(true),
                &[Step::Blocked, Step::OtherOrg],
                false,
                Ok(true),
                (true, false),
                false,
            ),
            (
                "blocked from one of her two orgs, she goes on in the other",
                Some(true),
                &[Step::OtherOrg, Step::Blocked],
                false,
                Ok(true),
                (true, false),
                false,
            ),
            (
                "blocked, then turns native",
                Some(true),
                &[Step::Blocked, Step::Native],
                false,
                account_changed,
                (false, false),
                false,
            ),
            (
                "blocked, then replaced by a new external row",
                Some(true),
                &[Step::Blocked, Step::External],
                false,
                account_changed,
                (false, false),
                false,
            ),
        ] {
            let email = format!("ends-{}@x.io", config::utils::time::now_micros());
            let row_email = if mixed {
                email.replacen("ends", "Ends", 1).replace("@x.io", "@X.io")
            } else {
                email.clone()
            };
            let user = |is_external| DBUser {
                email: row_email.clone(),
                password: String::new(),
                salt: String::new(),
                first_name: String::new(),
                last_name: String::new(),
                is_external,
                organizations: vec![],
                password_ext: None,
            };
            if let Some(is_external) = starts {
                db::user::add(&user(is_external)).await.unwrap();
                db::org_users::add(org, &row_email, UserRole::User, "tok", None)
                    .await
                    .unwrap();
            }
            let (granted, revoked) = (
                Arc::new(AtomicBool::new(false)),
                Arc::new(AtomicBool::new(false)),
            );
            let provisioning = async {
                let granted = granted.clone();
                deferred::run_or_defer(move || async move {
                    granted.store(true, Ordering::SeqCst);
                    if sync_fails {
                        anyhow::bail!("OpenFGA unavailable");
                    }
                    Ok(())
                })
                .await?;
                for step in steps {
                    match step {
                        Step::Create => db::user::add(&user(true)).await?,
                        Step::Fail => anyhow::bail!("membership write failed"),
                        Step::Blocked => {
                            openobserve_core::users::remove_user_from_org_with(
                                org,
                                &email,
                                admin,
                                openobserve_core::users::RemovalTarget::User,
                                openobserve_core::users::LastMembership::KeepsUser,
                            )
                            .await?;
                            if db::user::get_user_by_email(&email).await.is_none() {
                                db::user::add(&user(true)).await?;
                            }
                        }
                        Step::OtherOrg => {
                            db::org_users::add(other_org, &email, UserRole::Admin, "tok", None)
                                .await?
                        }
                        Step::Remove => {
                            let revoked = revoked.clone();
                            let revoke: sso_write_guard::Revocation = Box::new(move || {
                                Box::pin(async move {
                                    revoked.store(true, Ordering::SeqCst);
                                    Ok(())
                                })
                            });
                            let removal = db::org_users::remove(org, &email);
                            let _ = sso_write_guard::revoke_before_commit(revoke, removal).await;
                        }
                        // Another request: a spawned task runs outside this sign-in's guard.
                        Step::Native | Step::External => {
                            let replacement = user(matches!(step, Step::External));
                            tokio::spawn(async move {
                                db::user::delete(&replacement.email).await.unwrap();
                                db::user::add(&replacement).await.unwrap();
                            })
                            .await
                            .unwrap();
                        }
                    }
                }
                Ok::<_, anyhow::Error>(())
            };
            let variants = CaseVariants::read(&email).await.unwrap();
            // As jwt.rs: the guard holds the stored spelling, the writes use the sign-in's.
            let checked = if starts.is_some() { &row_email } else { &email };
            let outcome = provision_while_external(
                checked,
                None,
                "/config/redirect",
                &variants,
                provisioning,
            )
            .await;
            assert_eq!(outcome.map(|done| done.is_ok()), want, "{name}");
            assert_eq!(
                (
                    granted.load(Ordering::SeqCst),
                    revoked.load(Ordering::SeqCst)
                ),
                ran,
                "{name}: (grant ran, revocation ran)"
            );
            let _ = db::user::delete(&row_email).await;
        }
    }

    // The committed rows decide: a demotion drops the old relation, an org without a membership
    // loses its tuples, and the user's own org-listing tuple is left alone.
    #[cfg(feature = "enterprise")]
    #[test]
    fn membership_tuple_diff_follows_the_committed_rows() {
        let pairs = |pairs: &[(&str, &str)]| -> Vec<(String, String)> {
            pairs
                .iter()
                .map(|(a, b)| (a.to_string(), b.to_string()))
                .collect()
        };
        let me = "u@x.io";
        for (name, memberships, stored, user_tuple, want) in [
            (
                "in sync",
                vec![("a", UserRole::Admin)],
                pairs(&[("a", "admin"), (me, "allowed_user")]),
                true,
                MembershipDiff::default(),
            ),
            (
                "demoted",
                vec![("a", UserRole::Viewer)],
                pairs(&[("a", "admin")]),
                false,
                MembershipDiff {
                    grants: pairs(&[("a", "viewer")]),
                    stale: pairs(&[("a", "admin")]),
                    ..Default::default()
                },
            ),
            (
                "removed org left behind",
                vec![("a", UserRole::User)],
                pairs(&[("a", "allowed_user"), ("b", "editor"), ("a", "owner")]),
                false,
                MembershipDiff {
                    unbacked: pairs(&[("b", "editor")]),
                    ..Default::default()
                },
            ),
            (
                "new user",
                vec![("a", UserRole::ServiceAccount)],
                vec![],
                true,
                MembershipDiff {
                    grants: pairs(&[("a", "service_account")]),
                    user_tuple: true,
                    ..Default::default()
                },
            ),
        ] {
            let memberships: Vec<_> = memberships
                .into_iter()
                .map(|(org, role)| (org.to_string(), role))
                .collect();
            assert_eq!(
                membership_tuple_diff(me, &memberships, &stored, user_tuple),
                want,
                "{name}"
            );
        }
    }
}
