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

//! The MCP authorization server's checks and state changes; `api/http` adds sessions, throttles
//! and the wire format.

pub mod admin;
pub mod audit;
pub mod authorize;
pub mod check;
pub mod consent;
pub mod email;
#[cfg(feature = "enterprise")]
pub mod keys;
pub mod metadata_doc;
pub mod names;
pub mod redirect;
pub mod register;
pub mod token;

use std::{
    future::Future,
    sync::{
        LazyLock,
        atomic::{AtomicI64, Ordering},
    },
    time::Duration,
};

use common::infra::config::USERS;
use config::{
    META_ORG_ID, RwHashMap,
    meta::user::UserRole,
    metrics::mcp_oauth::MCP_OAUTH_STORE_UNAVAILABLE_TOTAL,
    utils::delegation::{SCOPE_MCP, SCOPE_MCP_READ},
};
use infra::{
    mcp_oauth::{
        GRANT_PREFIX, Reads,
        cache::CACHE_REVALIDATE_MICROS,
        grant::{self, AppClass, Grant},
        policy::{self, OrgPolicy, Switch},
        refresh::{self, RefreshRecord},
    },
    table::users::UserRecord,
};
use url::Url;

#[cfg(feature = "enterprise")]
pub use self::check::check;
pub use self::check::{McpCaller, ServiceAccountCaller, check_in};
use crate::authz::unavailable::AuthzUnavailable;

pub const ACCESS_READ: u8 = grant::ACCESS_READ;
pub const ACCESS_ROLE: u8 = grant::ACCESS_ROLE;
// A grant write that loses this many compare-and-set races in a row gives up with a 503.
const WRITE_ATTEMPTS: usize = 3;
const MINUTE_MICROS: i64 = 60_000_000;
// Five tries over 2+6+18+54 s: a store outage longer than that also fails every issue closed.
const REVOKE_ATTEMPTS: u32 = 5;
const REVOKE_FIRST_BACKOFF: Duration = Duration::from_secs(2);
// The answer waits this long for the first revoke try, so the client's next call sees it.
const REVOKE_FIRST_WAIT: Duration = Duration::from_secs(2);

/// The email and `created_at` of the users row each stable id named. Ids are never reused, so the
/// `USERS` record is this row while its `created_at` still matches.
static USER_IDS: LazyLock<RwHashMap<String, (String, i64)>> = LazyLock::new(Default::default);
/// Per `org/email`: the cached role seen, the role the primary then held, and when it was read.
static ROLES_READ: LazyLock<RwHashMap<String, (UserRole, UserRole, i64)>> =
    LazyLock::new(Default::default);
static ROLES_PRUNED_AT: AtomicI64 = AtomicI64::new(0);

/// Detached revokes, so a test can await what the request never does.
#[cfg(test)]
pub(crate) static DETACHED: parking_lot::Mutex<Vec<tokio::task::JoinHandle<bool>>> =
    parking_lot::Mutex::new(Vec::new());

/// Why an account, org or grant may not use MCP OAuth; each maps to one wire code.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Refusal {
    NotMember,
    McpDisabled,
    AppNotAllowed(AppReason),
    AccountNotAllowed,
    /// The member's role lacks the permission POST `{org}/mcp` checks.
    NoMcpAccess,
    GrantGone,
    /// A membership cut-off still lies ahead, so a grant consented now would be born dead.
    AccessChanged {
        cut_off: i64,
    },
}

impl Refusal {
    pub fn code(self) -> &'static str {
        match self {
            Self::NotMember => "not_member",
            Self::McpDisabled => "mcp_disabled",
            Self::AppNotAllowed(_) => "app_not_allowed",
            Self::AccountNotAllowed => "account_not_allowed",
            Self::NoMcpAccess => "no_mcp_access",
            Self::GrantGone => "grant_gone",
            Self::AccessChanged { .. } => "access_changed",
        }
    }

    /// Whole minutes until consent can succeed, at least 1, for a refusal that ends by itself.
    pub fn retry_minutes(self, now: i64) -> Option<i64> {
        match self {
            Self::AccessChanged { cut_off } => {
                let left = cut_off.saturating_sub(now).max(0);
                let minutes = left / MINUTE_MICROS + i64::from(left % MINUTE_MICROS != 0);
                Some(minutes.max(1))
            }
            _ => None,
        }
    }

    pub fn reason(self) -> Option<&'static str> {
        match self {
            Self::AppNotAllowed(AppReason::Local) => Some("local"),
            Self::AppNotAllowed(AppReason::Web) => Some("web"),
            Self::AppNotAllowed(AppReason::Blocked) => Some("blocked"),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppReason {
    Local,
    Web,
    Blocked,
}

/// The account facts and org policy a consent or an issue was admitted with.
#[derive(Clone, Debug)]
pub struct Admitted {
    pub email: String,
    pub name: String,
    /// The member's role in the org: on the primary for consent and issue; per request, cached
    /// and confirmed on the primary at most 60 s before.
    pub role: UserRole,
    pub is_external: bool,
    pub policy: OrgPolicy,
}

/// A live grant the caller may issue against, read at `revision`, which is 0 for a cached read.
#[derive(Clone, Debug)]
pub enum Usable {
    Live {
        grant: Box<Grant>,
        /// The lower of the grant's access and an admin's limit on the person.
        access: u8,
        revision: u64,
        email: String,
        role: UserRole,
        is_external: bool,
    },
    Refused(Refusal),
}

/// With the flag on, a usable signing key and the licence granting MCP, O2 itself is the
/// authorization server.
#[cfg(feature = "enterprise")]
pub fn o2_oauth_on() -> bool {
    o2_enterprise::enterprise::common::config::get_config()
        .mcp_oauth
        .enabled
        && keys::key_usable()
        && o2_enterprise::enterprise::license::check_features(&[
            config::meta::feature::Feature::Mcp,
        ])
}

#[cfg(not(feature = "enterprise"))]
pub fn o2_oauth_on() -> bool {
    false
}

/// `O2_MCP_ALLOW_BASIC_AUTH` and whether SSO is on, which decide a person's Basic on `/mcp`.
#[cfg(feature = "enterprise")]
pub fn basic_auth_settings() -> (bool, bool) {
    let allow = o2_enterprise::enterprise::common::config::get_config()
        .mcp_oauth
        .allow_basic_auth;
    (allow, o2_dex::config::get_config().dex_enabled)
}

#[cfg(not(feature = "enterprise"))]
pub fn basic_auth_settings() -> (bool, bool) {
    (true, false)
}

/// Logged once at startup, as SSO wins over `O2_MCP_ALLOW_BASIC_AUTH`.
#[cfg(feature = "enterprise")]
pub fn warn_ignored_basic_auth() {
    if basic_auth_settings() == (true, true) && o2_oauth_on() {
        log::warn!(
            "[MCP_OAUTH] O2_MCP_ALLOW_BASIC_AUTH is ignored while SSO is enabled: people connect MCP clients with OAuth"
        );
    }
}

/// Membership, account, permission, switch and blocked-domain checks shared by consent and every
/// issue.
pub async fn admit(
    org: &str,
    user_id: &str,
    class: AppClass,
    client_domain: &str,
) -> anyhow::Result<Result<Admitted, Refusal>> {
    admit_with(
        org,
        user_id,
        class,
        client_domain,
        Reads::Primary,
        config::utils::time::now_micros(),
        may_call_mcp,
    )
    .await
}

/// `admit`, reading through `reads` at `now` (µs), with `permitted` answering the RBAC check for
/// the member's email and role.
async fn admit_with<P, Fut>(
    org: &str,
    user_id: &str,
    class: AppClass,
    client_domain: &str,
    reads: Reads,
    now: i64,
    permitted: P,
) -> anyhow::Result<Result<Admitted, Refusal>>
where
    P: FnOnce(String, String, UserRole) -> Fut,
    Fut: Future<Output = Result<bool, AuthzUnavailable>>,
{
    let (user, role) = match member(org, user_id, reads, now).await? {
        Ok(member) => member,
        Err(refusal) => return Ok(Err(refusal)),
    };
    // An outage is an `Err` callers answer with 503, never `NoMcpAccess`.
    if !permitted(org.to_string(), user.email.clone(), role.clone()).await? {
        return Ok(Err(Refusal::NoMcpAccess));
    }
    let mut policy = policy::user_policy_by(org, user_id, &user.email, reads).await?;
    policy.signed_in_after = policy
        .signed_in_after
        .max(user.password_updated_at.unwrap_or_default());
    if !policy.switch(Switch::Mcp) {
        return Ok(Err(Refusal::McpDisabled));
    }
    let (switch, reason) = match class {
        AppClass::Local => (Switch::LocalApps, AppReason::Local),
        AppClass::Web => (Switch::WebApps, AppReason::Web),
    };
    if !policy.switch(switch) {
        return Ok(Err(Refusal::AppNotAllowed(reason)));
    }
    if is_blocked(client_domain, &policy::blocked_domains_by(reads).await?) {
        return Ok(Err(Refusal::AppNotAllowed(AppReason::Blocked)));
    }
    let name = format!("{} {}", user.first_name, user.last_name)
        .trim()
        .to_string();
    Ok(Ok(Admitted {
        email: user.email,
        name,
        role,
        is_external: user.user_type.is_external(),
        policy,
    }))
}

/// The account and its role in `org`; root, service accounts and the meta org are refused.
async fn member(
    org: &str,
    user_id: &str,
    reads: Reads,
    now: i64,
) -> anyhow::Result<Result<(UserRecord, UserRole), Refusal>> {
    if org == META_ORG_ID {
        return Ok(Err(Refusal::AccountNotAllowed));
    }
    let Some(user) = account(user_id, reads).await? else {
        return Ok(Err(Refusal::NotMember));
    };
    if user.is_root || ::db::user::is_root_user(&user.email) {
        return Ok(Err(Refusal::AccountNotAllowed));
    }
    let Some(role) = membership(org, &user.email, reads, now).await? else {
        return Ok(Err(Refusal::NotMember));
    };
    if role == UserRole::ServiceAccount {
        return Ok(Err(Refusal::AccountNotAllowed));
    }
    Ok(Ok((user, role)))
}

/// The users row with stable id `user_id`; cached, the `USERS` record every auth path reads.
async fn account(user_id: &str, reads: Reads) -> anyhow::Result<Option<UserRecord>> {
    let cached = USER_IDS.get(user_id).map(|entry| entry.value().clone());
    if reads == Reads::Cached
        && let Some((email, created_at)) = cached
        && let Some(user) = USERS
            .get(&email)
            .filter(|user| user.created_at == created_at)
    {
        return Ok(Some(user.value().clone()));
    }
    let user = infra::table::users::find_by_id(user_id).await?;
    if let Some(user) = &user {
        let entry = (user.email.to_lowercase(), user.created_at);
        USER_IDS.insert(user_id.to_string(), entry);
    }
    Ok(user)
}

/// The member's role. Cached, it is the `ORG_USERS` role, read again on the primary when that
/// changes or 60 s after the last read, as an event that never arrived leaves it stale.
async fn membership(
    org: &str,
    email: &str,
    reads: Reads,
    now: i64,
) -> anyhow::Result<Option<UserRole>> {
    let cached = (reads == Reads::Cached)
        .then(|| ::db::org_users::get_cached_user_org(org, email))
        .flatten();
    let Some(seen) = cached.map(|user| user.role) else {
        let member = infra::table::org_users::get_optional_primary(org, email).await?;
        return Ok(member.map(|member| member.role));
    };
    let key = format!("{org}/{}", email.to_lowercase());
    if let Some(read) = ROLES_READ.get(&key)
        && read.0 == seen
        && now - read.2 <= CACHE_REVALIDATE_MICROS
    {
        return Ok(Some(read.1.clone()));
    }
    let member = infra::table::org_users::get_optional_primary(org, email).await?;
    let role = member.map(|member| member.role);
    prune_roles(now);
    match &role {
        Some(role) => {
            ROLES_READ.insert(key, (seen, role.clone(), now));
        }
        None => {
            ROLES_READ.remove(&key);
        }
    }
    Ok(role)
}

/// Once per window, drops the roles read longer ago than it, which the next call reads again.
fn prune_roles(now: i64) {
    let pruned_at = ROLES_PRUNED_AT.load(Ordering::Relaxed);
    if now - pruned_at <= CACHE_REVALIDATE_MICROS
        || ROLES_PRUNED_AT
            .compare_exchange(pruned_at, now, Ordering::Relaxed, Ordering::Relaxed)
            .is_err()
    {
        return;
    }
    ROLES_READ.retain(|_, read| now - read.2 <= CACHE_REVALIDATE_MICROS);
}

/// The permission POST `{org}/mcp` checks, through the RBAC call its route makes, so consent
/// follows that row wherever it moves.
#[cfg(feature = "enterprise")]
async fn may_call_mcp(
    org: String,
    email: String,
    role: UserRole,
) -> Result<bool, AuthzUnavailable> {
    holds_on_mcp(&org, &email, role, false, None).await
}

#[cfg(not(feature = "enterprise"))]
async fn may_call_mcp(
    _org: String,
    _email: String,
    _role: UserRole,
) -> Result<bool, AuthzUnavailable> {
    Ok(true)
}

/// `permission` on the object the `{org}/mcp` row names, or the row's own POST mapping for
/// `None`, through the route's RBAC call.
#[cfg(feature = "enterprise")]
async fn holds_on_mcp(
    org: &str,
    email: &str,
    role: UserRole,
    is_external: bool,
    permission: Option<&str>,
) -> Result<bool, AuthzUnavailable> {
    match mcp_question(org, permission) {
        Some(auth) if auth.bypass_check => Ok(true),
        Some(auth) => crate::authz::try_check_permissions(email, auth, role, is_external).await,
        None => Ok(false),
    }
}

/// The RBAC question `holds_on_mcp` asks; `None` when the `{org}/mcp` row is missing.
#[cfg(feature = "enterprise")]
pub fn mcp_question(org: &str, permission: Option<&str>) -> Option<crate::auth::AuthExtractor> {
    use o2_openfga::meta::route_permissions::resolve_permission_without_folder;

    let route = resolve_permission_without_folder(&[org, "mcp"], "POST", org, "", None)?;
    Some(crate::auth::AuthExtractor {
        auth: String::new(),
        method: permission.map_or(route.method, str::to_string),
        o2_type: route.o2_type,
        org_id: route.org_id,
        bypass_check: route.bypass_check,
        parent_id: route.parent_id,
        use_all_org: route.use_all_org,
        use_self_context: route.use_self_context,
        use_self_parent: route.use_self_parent,
        feature: route.feature,
    })
}

/// Whether `route` asks OpenFGA exactly what the grant check already asked, and was allowed, for
/// the same member and role on this request.
#[cfg(feature = "enterprise")]
pub fn grant_check_asked(org: &str, route: &crate::auth::AuthExtractor) -> bool {
    mcp_question(org, None).is_some_and(|question| {
        let question = crate::auth::AuthExtractor {
            auth: route.auth.clone(),
            ..question
        };
        !question.bypass_check && question == *route
    })
}

/// Whether `user_id` holds `PUT` on the org's MCP permission, which write tools need; `None`
/// when the user cannot be loaded. An OpenFGA outage is `Err`, not hidden tools.
#[cfg(feature = "enterprise")]
pub async fn try_may_write_tools(
    org: &str,
    user_id: &str,
) -> Result<Option<bool>, AuthzUnavailable> {
    let Some(user) = crate::users::get_user(Some(org), user_id).await else {
        log::warn!("[MCP] {user_id} not found in {org}; MCP write tools stay hidden");
        return Ok(None);
    };
    Ok(Some(
        holds_on_mcp(org, &user.email, user.role, user.is_external, Some("PUT")).await?,
    ))
}

#[cfg(not(feature = "enterprise"))]
pub async fn try_may_write_tools(
    _org: &str,
    _user_id: &str,
) -> Result<Option<bool>, AuthzUnavailable> {
    Ok(Some(true))
}

/// `try_may_write_tools` for an admitted member, from the role `admit` read on the primary.
/// An outage is `Err`, so a grant is never narrowed to read-only by it.
#[cfg(feature = "enterprise")]
pub async fn may_write(org: &str, admitted: &Admitted) -> Result<bool, AuthzUnavailable> {
    let role = admitted.role.clone();
    holds_on_mcp(
        org,
        &admitted.email,
        role,
        admitted.is_external,
        Some("PUT"),
    )
    .await
}

#[cfg(not(feature = "enterprise"))]
pub async fn may_write(_org: &str, _admitted: &Admitted) -> Result<bool, AuthzUnavailable> {
    Ok(true)
}

/// The issue-time check `/oauth/token` runs before every issue, and B3's grant check wraps.
/// A store error is `Err`, which callers answer with 503.
pub async fn usable(
    org: &str,
    user_id: &str,
    grant_key: &str,
    client_domain: &str,
    now: i64,
) -> anyhow::Result<Usable> {
    usable_by(org, user_id, grant_key, client_domain, now, Reads::Primary).await
}

pub(crate) async fn usable_by(
    org: &str,
    user_id: &str,
    grant_key: &str,
    client_domain: &str,
    now: i64,
    reads: Reads,
) -> anyhow::Result<Usable> {
    let read = match reads {
        Reads::Primary => grant::get(grant_key).await?,
        Reads::Cached => grant::get_cached(grant_key).await?.map(|grant| (grant, 0)),
    };
    let Some((grant, revision)) = read else {
        return Ok(Usable::Refused(Refusal::GrantGone));
    };
    let expected = grant::grant_key(org, user_id, &grant::grant_id(&grant.client_id))?;
    let domain_differs = !client_domain.is_empty() && client_domain != grant.client_domain;
    if expected != grant_key || domain_differs {
        return Ok(Usable::Refused(Refusal::GrantGone));
    }
    let admitted = admit_with(
        org,
        user_id,
        grant.app_class,
        &grant.client_domain,
        reads,
        now,
        may_call_mcp,
    )
    .await?;
    let admitted = match admitted {
        Ok(admitted) => admitted,
        Err(refusal) => return Ok(Usable::Refused(refusal)),
    };
    if !grant::is_live(&grant, &admitted.policy, &admitted.email, now) {
        return Ok(Usable::Refused(Refusal::GrantGone));
    }
    let access = if admitted.policy.is_read_only(&admitted.email) {
        grant.access.min(ACCESS_READ)
    } else {
        grant.access
    };
    Ok(Usable::Live {
        grant: Box::new(grant),
        access,
        revision,
        email: admitted.email,
        role: admitted.role,
        is_external: admitted.is_external,
    })
}

/// `{web_url}{base_uri}` with a lowercase scheme and host, no default port and no trailing slash.
pub fn issuer(web_url: &str, base_uri: &str) -> Option<String> {
    let url = Url::parse(web_url).ok()?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return None;
    }
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    Some(format!("{origin}{path}{}", base_uri.trim_end_matches('/')))
}

/// Whether the org's MCP switch is on, from the cache the grant check reads; off is read again
/// on the primary, so a stale cache never refuses.
pub async fn mcp_switch_on(org: &str) -> anyhow::Result<bool> {
    for reads in [Reads::Cached, Reads::Primary] {
        if policy::switches_by(org, reads).await?.switch(Switch::Mcp) {
            return Ok(true);
        }
    }
    Ok(false)
}

pub fn known_scope(scope: &str) -> bool {
    scope == SCOPE_MCP || scope == SCOPE_MCP_READ
}

/// The access a token scope reaches; anything but `mcp` reads only.
pub fn scope_access(scope: &str) -> u8 {
    if scope == SCOPE_MCP {
        ACCESS_ROLE
    } else {
        ACCESS_READ
    }
}

/// The access as the consent screen, the lists and the audit name it.
pub fn access_name(access: u8) -> &'static str {
    if access == ACCESS_ROLE {
        "role"
    } else {
        "read"
    }
}

pub fn access_scope(access: u8) -> &'static str {
    if access == ACCESS_ROLE {
        SCOPE_MCP
    } else {
        SCOPE_MCP_READ
    }
}

/// The access a requested scope list asks for: read only when it names `mcp_read` but not `mcp`.
pub fn requested_access(scope: Option<&str>) -> u8 {
    let mut scopes = scope.unwrap_or_default().split_whitespace();
    let read_only = scopes.clone().any(|s| s == SCOPE_MCP_READ) && !scopes.any(|s| s == SCOPE_MCP);
    if read_only { ACCESS_READ } else { ACCESS_ROLE }
}

/// The org's canonical MCP URL, the access token's `aud` and the only `resource` accepted.
pub fn resource(issuer: &str, org: &str) -> String {
    format!("{issuer}/api/{org}/mcp")
}

/// The org a client-sent `resource` names, when it is this server's MCP URL in any spelling.
pub fn resource_org(issuer: &str, raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    if url.query().is_some() || url.fragment().is_some() || !url.username().is_empty() {
        return None;
    }
    let canonical = format!(
        "{}{}",
        url.origin().ascii_serialization(),
        url.path().trim_end_matches('/')
    );
    let org = canonical
        .strip_prefix(&format!("{issuer}/api/"))?
        .strip_suffix("/mcp")?;
    let valid = !org.is_empty()
        && org
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    valid.then(|| org.to_string())
}

/// The registrable domain of an already-punycoded host, the unit the blocked list holds.
pub fn registrable_domain(host: &str) -> Option<String> {
    psl::domain_str(&host.to_ascii_lowercase()).map(str::to_string)
}

pub fn is_blocked(client_domain: &str, blocked: &[String]) -> bool {
    !client_domain.is_empty() && blocked.iter().any(|domain| domain == client_domain)
}

/// The org, user and grant id a grant key names.
pub fn grant_parts(key: &str) -> Option<(&str, &str, &str)> {
    let mut parts = key.strip_prefix(GRANT_PREFIX)?.split('/');
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (Some(org), Some(user_id), Some(grant_id), None) => Some((org, user_id, grant_id)),
        _ => None,
    }
}

/// Revokes only the `grant_at` generation, so an old credential cannot end a re-consented grant;
/// the revision-checked write leaves a replacement made after the read untouched.
pub async fn revoke_grant(
    call: audit::Call<'_>,
    key: &str,
    grant_at: i64,
    now: i64,
    reason: &str,
) -> anyhow::Result<()> {
    end_generation(key, grant_at, now).await?;
    if let Some((org, user_id, grant_id)) = grant_parts(key) {
        let detail = format!("grant={grant_id} reason={reason}");
        audit::record(call, "mcp_grant_revoked", org, user_id, &detail).await;
    }
    Ok(())
}

/// `revoke_grant` without its audit record, for the admin API whose middleware records the call.
pub(crate) async fn end_generation(key: &str, grant_at: i64, now: i64) -> anyhow::Result<()> {
    rewrite_grant(key, grant_at, |grant| {
        (grant.revoked_at == 0).then(|| Grant {
            revoked_at: now,
            ..grant.clone()
        })
    })
    .await
}

/// "Make read-only": sets the `grant_at` generation to read only; never widens a grant.
pub(crate) async fn narrow_generation(key: &str, grant_at: i64) -> anyhow::Result<()> {
    rewrite_grant(key, grant_at, |grant| {
        (grant.access != ACCESS_READ).then(|| Grant {
            access: ACCESS_READ,
            ..grant.clone()
        })
    })
    .await
}

/// The revoke a detected replay or reuse owes, on its own task so a disconnect cannot cancel
/// it; the caller waits only for its first try, and a store error is retried after that.
pub async fn revoke_detached(
    key: &str,
    grant_at: i64,
    reused: Option<RefreshRecord>,
    now: i64,
    reason: &'static str,
) {
    let key = key.to_string();
    let (first, tried) = tokio::sync::oneshot::channel();
    let _task = retry_detached(REVOKE_ATTEMPTS, REVOKE_FIRST_BACKOFF, first, move || {
        let (key, reused) = (key.clone(), reused.clone());
        async move {
            // A reuse ends only the device holding the token it was rotated into.
            if let Some(used) = &reused
                && refresh::end_successor(used, now).await?
            {
                return Ok(());
            }
            let call = audit::Call {
                path: "/oauth/token",
                code: 400,
                ip: None,
                user_agent: None,
            };
            revoke_grant(call, &key, grant_at, now, reason).await
        }
    });
    #[cfg(test)]
    DETACHED.lock().push(_task);
    let _ = tokio::time::timeout(REVOKE_FIRST_WAIT, tried).await;
}

/// Marks the `grant_at` generation as used from another machine and stamps every refusal, even
/// on a marked grant, so a consent screen prepared before it no longer matches.
pub async fn set_remote_machine(key: &str, grant_at: i64, now: i64) -> anyhow::Result<()> {
    rewrite_grant(key, grant_at, |grant| {
        Some(Grant {
            remote_machine: true,
            remote_machine_at: now.max(grant.remote_machine_at + 1),
            ..grant.clone()
        })
    })
    .await
}

async fn rewrite_grant<F>(key: &str, grant_at: i64, change: F) -> anyhow::Result<()>
where
    F: Fn(&Grant) -> Option<Grant>,
{
    for _ in 0..WRITE_ATTEMPTS {
        let Some((current, revision)) = grant::get(key).await? else {
            return Ok(());
        };
        if current.created_at != grant_at {
            return Ok(());
        }
        let Some(next) = change(&current) else {
            return Ok(());
        };
        if grant::update(key, &next, revision).await? {
            return Ok(());
        }
    }
    anyhow::bail!("[MCP_OAUTH] grant {key} kept changing during a write")
}

/// Runs `op` on a spawned task up to `attempts` times with tripling backoff, signalling `first`
/// after the first try; true once it succeeds.
pub(crate) fn retry_detached<F, Fut>(
    attempts: u32,
    first_backoff: Duration,
    first: tokio::sync::oneshot::Sender<()>,
    op: F,
) -> tokio::task::JoinHandle<bool>
where
    F: Fn() -> Fut + Send + 'static,
    Fut: Future<Output = anyhow::Result<()>> + Send + 'static,
{
    tokio::spawn(async move {
        let mut backoff = first_backoff;
        let mut first = Some(first);
        for attempt in 1..=attempts {
            let outcome = op().await;
            if let Some(first) = first.take() {
                let _ = first.send(());
            }
            match outcome {
                Ok(()) => return true,
                Err(e) if attempt == attempts => {
                    log::error!("[MCP_OAUTH] revoke gave up after {attempts} attempts: {e}");
                    MCP_OAUTH_STORE_UNAVAILABLE_TOTAL.inc();
                }
                Err(e) => {
                    log::warn!("[MCP_OAUTH] revoke attempt {attempt} failed, retrying: {e}");
                    tokio::time::sleep(backoff).await;
                    backoff *= 3;
                }
            }
        }
        false
    })
}

/// Fixtures shared with the `/oauth/*` handler tests in `api/http`.
#[cfg(any(test, feature = "test-utils"))]
pub mod test_support {
    use config::{
        ider::uuid,
        meta::user::UserRole,
        utils::{delegation::Keys, json, time::now_micros},
    };
    use infra::{
        mcp_oauth::grant::AppClass,
        table::{org_users, users},
    };

    use super::consent::{Context, Mode, RequestClaims, session_hash};

    pub const ISSUER: &str = "https://o2.example.com";

    pub fn keys() -> Keys {
        Keys {
            current: vec![9u8; 32],
            previous: None,
        }
    }

    pub fn ctx(keys: &Keys) -> Context<'_> {
        Context {
            keys,
            issuer: ISSUER,
            region: "r1",
            now: now_micros(),
            user_agent: Some("test-agent"),
        }
    }

    /// A `full` loopback request for `user_id` in `org` and session `sess`, as `/oauth/requests`
    /// would sign it before any grant exists.
    pub fn claims(org: &str, user_id: &str, mode: Mode) -> RequestClaims {
        RequestClaims {
            v: 1,
            client_id: "https://app.example.com/c.json".to_string(),
            client_name: "App".to_string(),
            client_domain: "example.com".to_string(),
            redirect_uri: "http://localhost:8123/cb".to_string(),
            redirect_hash: "h1".to_string(),
            app_class: AppClass::Local,
            code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM".to_string(),
            state: "st".to_string(),
            org: org.to_string(),
            resource: super::resource(ISSUER, org),
            access: super::ACCESS_ROLE,
            mode,
            user_id: user_id.to_string(),
            session_hash: session_hash("sess"),
            signed_in_at: now_micros(),
            browser_hash: session_hash("browser"),
            region: "r1".to_string(),
            exp: now_micros() / 1_000_000 + 60,
            grant_seen: None,
        }
    }

    /// A user in `org` with `role`, written to the tables `admit` reads; returns its id and email.
    pub async fn member(org: &str, role: UserRole) -> (String, String) {
        let (id, email) = user(false).await;
        let _ = crate::organization::check_and_create_org_without_ofga(org).await;
        org_users::add(org, &email, role, "", None).await.unwrap();
        (id, email)
    }

    /// The access-token claims `/oauth/token` signs for `grant`, in region `r1`.
    pub fn token(
        org: &str,
        user_id: &str,
        grant_id: &str,
        grant: &infra::mcp_oauth::grant::Grant,
    ) -> config::utils::delegation::McpClaims {
        use config::utils::delegation::{MCP_FAM, McpClaims, SCOPE_MCP};
        McpClaims {
            v: 1,
            fam: MCP_FAM.to_string(),
            sub: user_id.to_string(),
            org: org.to_string(),
            aud: super::resource(ISSUER, org),
            region: "r1".to_string(),
            grant: grant_id.to_string(),
            grant_at: grant.created_at,
            client: grant.client_id.clone(),
            scope: SCOPE_MCP.to_string(),
            iat: 0,
            exp: 0,
            jti: "j".to_string(),
        }
    }

    /// A users row in no org; returns its id and email.
    pub async fn user(is_root: bool) -> (String, String) {
        infra::db::create_table().await.unwrap();
        infra::table::create_user_tables().await.unwrap();
        let id = uuid();
        let email = format!("mcp-{}@example.com", id.to_lowercase());
        let record: users::UserRecord = json::from_value(json::json!({
            "email": email,
            "first_name": "Ada",
            "last_name": "Lovelace",
            "password": "",
            "salt": "",
            "is_root": is_root,
            "user_type": "Internal",
            "created_at": 1,
            "updated_at": 1,
        }))
        .unwrap();
        users::add_new(record, Some(id.clone())).await.unwrap();
        (id, email)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The RBAC answer stands in for OpenFGA, which unit tests run without.
    #[tokio::test]
    async fn consent_needs_the_mcp_permission() {
        let rbac = |_org: String, _email: String, role: UserRole| async move {
            Ok(role != UserRole::Viewer)
        };
        for (role, want) in [
            (UserRole::Viewer, Err(Refusal::NoMcpAccess)),
            (UserRole::Editor, Ok(())),
        ] {
            let (user_id, _) = test_support::member("mcp_admit", role.clone()).await;
            let got = admit_with(
                "mcp_admit",
                &user_id,
                AppClass::Local,
                "",
                Reads::Primary,
                0,
                rbac,
            )
            .await
            .unwrap()
            .map(|_| ());
            assert_eq!(got, want, "{role:?}");
        }
    }

    #[test]
    fn only_mcp_read_alone_asks_for_read_only() {
        for (scope, want) in [
            (None, ACCESS_ROLE),
            (Some(""), ACCESS_ROLE),
            (Some("mcp"), ACCESS_ROLE),
            (Some("mcp_read"), ACCESS_READ),
            (Some(" mcp_read "), ACCESS_READ),
            (Some("mcp mcp_read"), ACCESS_ROLE),
        ] {
            assert_eq!(requested_access(scope), want, "{scope:?}");
        }
    }
}
