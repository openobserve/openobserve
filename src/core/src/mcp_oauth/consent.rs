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

//! The consent backend: `/oauth/requests` decides the screen and signs the request, and
//! `/oauth/consent` re-checks it, writes the grant and the code, and sends the browser back.

use std::net::IpAddr;

use base64::{Engine, prelude::BASE64_URL_SAFE_NO_PAD};
use config::utils::{
    delegation::{self, Keys, REQUEST_FAMILY, REQUEST_LIFETIME_SECS},
    rand::random_bytes,
    str::constant_time_eq,
};
use infra::mcp_oauth::{
    code::{self, CodeRecord},
    grant::{self, AppClass, Grant},
    net_prefix,
    policy::OrgPolicy,
    sha256_hex,
};
use serde::{Deserialize, Serialize};

use super::{
    ACCESS_READ, ACCESS_ROLE, Admitted, Refusal, WRITE_ATTEMPTS, access_name, admit,
    audit::{self, Call},
    authorize::{Validated, error_location},
    email::{Notice, NoticeKind},
    redirect::Redirect,
};

pub const CODE_LIFETIME_MICROS: i64 = 60_000_000;
const REQUEST_VERSION: u8 = 1;
const CODE_BYTES: usize = 32;
const MICROS: i64 = 1_000_000;

/// The two screens (design decision 10); neither is silent.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Full,
    Continue,
}

/// The signed request `o2rq.`: consent reads every value from here, never from the form.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestClaims {
    pub v: u8,
    pub client_id: String,
    pub client_name: String,
    pub client_domain: String,
    pub redirect_uri: String,
    pub redirect_hash: String,
    pub app_class: AppClass,
    pub code_challenge: String,
    pub state: String,
    pub org: String,
    pub resource: String,
    pub access: u8,
    pub mode: Mode,
    pub user_id: String,
    pub session_hash: String,
    pub signed_in_at: i64,
    /// `browser_hash` of the consent cookie.
    pub browser_hash: String,
    pub region: String,
    pub exp: i64,
    pub grant_seen: Option<GrantSeen>,
}

/// The grant state the screen was decided on; consent refuses once it differs, so it never
/// overwrites a remote-machine mark, a revoke or a "Make read-only" the person was not shown.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct GrantSeen {
    pub created_at: i64,
    pub remote_machine: bool,
    pub remote_machine_at: i64,
    pub revoked_at: i64,
    pub access: u8,
}

impl GrantSeen {
    pub fn of(grant: &Grant) -> Self {
        Self {
            created_at: grant.created_at,
            remote_machine: grant.remote_machine,
            remote_machine_at: grant.remote_machine_at,
            revoked_at: grant.revoked_at,
            access: grant.access,
        }
    }
}

/// The issuer, region and clock every step shares; `now` is microseconds.
#[derive(Clone, Copy)]
pub struct Context<'a> {
    pub keys: &'a Keys,
    pub issuer: &'a str,
    pub region: &'a str,
    pub now: i64,
    pub user_agent: Option<&'a str>,
}

/// The signed-in person `require_interactive_session` resolved.
#[derive(Clone, Copy, Debug)]
pub struct Asker<'a> {
    pub user_id: &'a str,
    pub session_id: &'a str,
    pub signed_in_at: i64,
    /// The consent cookie, one random value per browser; empty when the browser sent none.
    pub browser: &'a str,
}

/// Why a signed request does not belong to the browser and session that post it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unbound {
    OtherUser,
    OtherSession,
    OtherBrowser,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ClientView {
    pub name: String,
    pub label: &'static str,
    pub domain: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct RedirectView {
    pub host: String,
    pub class: AppClass,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct AccountView {
    pub email: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct OrgView {
    pub id: String,
    pub name: String,
}

/// The `/oauth/requests` body: a picker when no org is known yet, else one screen and its `req`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct View {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<Mode>,
    pub client: ClientView,
    pub redirect: RedirectView,
    pub account: AccountView,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub org: Option<OrgView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub orgs: Option<Vec<OrgView>>,
    /// `read` or `role`: pre-selected on a `full` screen, kept by a `continue`.
    pub access: &'static str,
    /// The role cannot write through MCP, so the screen offers no choice.
    pub role_read_only: bool,
    /// An admin limited this person to read only, so the screen offers no choice either.
    pub admin_read_only: bool,
    pub lasts: &'static str,
    pub offer_remote_machine: bool,
    pub remote_machine_seen: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub req: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Prepared {
    Ready(Box<View>),
    /// The sign-in is older than the password, so a grant it approves would be born dead.
    SignedOut,
    Refused(Refusal),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Allowed {
    Redirect {
        location: String,
        notice: Box<Notice>,
    },
    /// The grant changed after the screen was shown, or a `continue` no longer holds.
    Expired,
    NotAllowed(Refusal),
}

/// `continue` needs a live grant for this client with the same redirect set and class that was
/// never used from another machine; anything else is `full`.
pub fn mode(
    existing: Option<&Grant>,
    policy: &OrgPolicy,
    email: &str,
    validated: (&str, &str, AppClass),
    now: i64,
) -> Mode {
    let (client_id, redirect_hash, class) = validated;
    let reconnect = existing.is_some_and(|grant| {
        grant::is_live(grant, policy, email, now)
            && grant.client_id == client_id
            && grant.redirect_hash == redirect_hash
            && grant.app_class == class
            && !grant.remote_machine
    });
    if reconnect {
        Mode::Continue
    } else {
        Mode::Full
    }
}

/// A `continue` to an https redirect keeps the hosted-redirect warning.
pub fn warning(mode: Mode, class: AppClass) -> Option<&'static str> {
    (mode == Mode::Continue && class == AppClass::Web).then_some("hosted_redirect")
}

pub fn session_hash(session_id: &str) -> String {
    sha256_hex(session_id)
}

pub fn browser_hash(cookie: &str) -> String {
    sha256_hex(cookie)
}

/// A new consent cookie, for a browser that has none.
pub fn new_browser_cookie() -> String {
    BASE64_URL_SAFE_NO_PAD.encode(random_bytes(CODE_BYTES))
}

/// The screen for `validated`, in `org` when known; root and service accounts are refused first.
pub async fn prepare(
    ctx: Context<'_>,
    asker: Asker<'_>,
    validated: &Validated,
    chosen_org: Option<&str>,
) -> anyhow::Result<Prepared> {
    let Some(user) = infra::table::users::find_by_id(asker.user_id).await? else {
        return Ok(Prepared::Refused(Refusal::NotMember));
    };
    if user.is_root || ::db::user::is_root_user(&user.email) {
        return Ok(Prepared::Refused(Refusal::AccountNotAllowed));
    }
    let class = validated.app_class();
    let mut view = View {
        mode: None,
        client: ClientView {
            name: validated.client_name.clone(),
            label: validated.client.label(),
            domain: validated.client.domain().to_string(),
        },
        redirect: RedirectView {
            host: validated.redirect.host().to_string(),
            class,
        },
        account: AccountView {
            email: user.email.clone(),
            name: format!("{} {}", user.first_name, user.last_name)
                .trim()
                .to_string(),
        },
        org: None,
        orgs: None,
        access: access_name(ACCESS_ROLE),
        role_read_only: false,
        admin_read_only: false,
        lasts: "90d_idle",
        offer_remote_machine: false,
        remote_machine_seen: false,
        warning: None,
        req: None,
    };
    let org = validated
        .params
        .resource_org
        .clone()
        .or_else(|| chosen_org.map(str::to_string));
    let Some(org) = org else {
        view.orgs = Some(member_orgs(&user.email).await?);
        return Ok(Prepared::Ready(Box::new(view)));
    };
    let admitted = match admit(&org, asker.user_id, class, validated.client.domain()).await? {
        Ok(admitted) => admitted,
        Err(refusal) => return Ok(Prepared::Refused(refusal)),
    };
    if let Some(refusal) = cut_off_ahead(&admitted, ctx.now) {
        return Ok(Prepared::Refused(refusal));
    }
    if asker.signed_in_at <= admitted.policy.signed_in_after {
        return Ok(Prepared::SignedOut);
    }
    let client_id = validated.client.id();
    let grant_id = grant::grant_id(client_id);
    let key = grant::grant_key(&org, asker.user_id, &grant_id)?;
    let existing = grant::get(&key).await?.map(|(grant, _)| grant);
    let limited = admitted.policy.is_read_only(&admitted.email);
    let mode = if validated.params.full {
        Mode::Full
    } else {
        mode(
            existing.as_ref(),
            &admitted.policy,
            &admitted.email,
            (client_id, &validated.redirect_hash, class),
            ctx.now,
        )
    };
    let can_write = super::may_write(&org, &admitted).await?;
    let cap = if can_write { ACCESS_ROLE } else { ACCESS_READ };
    let access = match (mode, existing.as_ref()) {
        // Kept under an admin's limit too, so lifting it gives back what the person approved.
        (Mode::Continue, Some(grant)) => grant.access.min(cap),
        _ if limited => ACCESS_READ,
        _ => cap,
    };
    // A new connection starts at read only and a live grant's access stays selected, so only the
    // person's own choice widens it; `access` stays the offer, so a writer can still pick the role.
    let kept = existing
        .as_ref()
        .filter(|grant| grant::is_live(grant, &admitted.policy, &admitted.email, ctx.now))
        .map_or(ACCESS_READ, |grant| grant.access.min(access));
    let preselected = if validated.params.read_only {
        ACCESS_READ
    } else {
        kept
    };
    let claims = RequestClaims {
        v: REQUEST_VERSION,
        client_id: client_id.to_string(),
        client_name: validated.client_name.clone(),
        client_domain: validated.client.domain().to_string(),
        redirect_uri: validated.redirect.as_str().to_string(),
        redirect_hash: validated.redirect_hash.clone(),
        app_class: class,
        code_challenge: validated.params.code_challenge.clone(),
        state: validated.params.state.clone(),
        org: org.clone(),
        resource: super::resource(ctx.issuer, &org),
        access,
        mode,
        user_id: asker.user_id.to_string(),
        session_hash: session_hash(asker.session_id),
        signed_in_at: asker.signed_in_at,
        browser_hash: browser_hash(asker.browser),
        region: ctx.region.to_string(),
        exp: ctx.now / MICROS + REQUEST_LIFETIME_SECS,
        grant_seen: existing.as_ref().map(GrantSeen::of),
    };
    let req = delegation::seal(&REQUEST_FAMILY, ctx.keys, &claims);
    let org_name = crate::organization::get_org(&org)
        .await
        .map_or_else(|| org.clone(), |found| found.name);
    view.mode = Some(mode);
    view.access = access_name(match mode {
        Mode::Full => preselected,
        Mode::Continue if limited => ACCESS_READ,
        Mode::Continue => access,
    });
    view.role_read_only = !can_write;
    view.admin_read_only = can_write && limited;
    view.org = Some(OrgView {
        id: org,
        name: org_name,
    });
    view.offer_remote_machine = mode == Mode::Full && class == AppClass::Local;
    view.remote_machine_seen =
        class == AppClass::Local && existing.as_ref().is_some_and(|grant| grant.remote_machine);
    view.warning = warning(mode, class);
    view.req = Some(req);
    Ok(Prepared::Ready(Box::new(view)))
}

/// A request this region signed, not past its `exp`; `now` is Unix seconds.
pub fn open_request(keys: &Keys, req: &str, now: i64) -> Option<RequestClaims> {
    let claims: RequestClaims = delegation::open(&REQUEST_FAMILY, keys, req).ok()?;
    let fresh = claims.exp > now && claims.exp <= now + REQUEST_LIFETIME_SECS;
    (claims.v == REQUEST_VERSION && fresh).then_some(claims)
}

/// The request was signed for this person's session, in this browser.
pub fn bound_to(claims: &RequestClaims, asker: Asker<'_>) -> Result<(), Unbound> {
    let same = |signed: &str, sent: String| constant_time_eq(signed.as_bytes(), sent.as_bytes());
    if claims.user_id != asker.user_id {
        return Err(Unbound::OtherUser);
    }
    if !same(&claims.session_hash, session_hash(asker.session_id)) {
        return Err(Unbound::OtherSession);
    }
    if asker.browser.is_empty() || !same(&claims.browser_hash, browser_hash(asker.browser)) {
        return Err(Unbound::OtherBrowser);
    }
    Ok(())
}

/// Re-runs every check, writes the grant and a 60 s code, and returns the redirect with
/// `code`, `state` and `iss`. `access` and `remote_machine` count only on a `full` screen.
pub async fn allow(
    ctx: Context<'_>,
    claims: &RequestClaims,
    access: u8,
    remote_machine: bool,
    browser_ip: Option<IpAddr>,
) -> anyhow::Result<Allowed> {
    let user_id = claims.user_id.as_str();
    let admitted = match admit(
        &claims.org,
        user_id,
        claims.app_class,
        &claims.client_domain,
    )
    .await?
    {
        Ok(admitted) => admitted,
        Err(refusal) => return Ok(Allowed::NotAllowed(refusal)),
    };
    if let Some(refusal) = cut_off_ahead(&admitted, ctx.now) {
        return Ok(Allowed::NotAllowed(refusal));
    }
    if claims.signed_in_at <= admitted.policy.signed_in_after {
        return Ok(Allowed::Expired);
    }
    let can_write = super::may_write(&claims.org, &admitted).await?;
    let grant_id = grant::grant_id(&claims.client_id);
    let key = grant::grant_key(&claims.org, user_id, &grant_id)?;
    let remote = remote_machine && claims.mode == Mode::Full && claims.app_class == AppClass::Local;
    let mut written = None;
    for _ in 0..WRITE_ATTEMPTS {
        let current = grant::get(&key).await?;
        let existing = current.as_ref().map(|(grant, _)| grant);
        if existing.map(GrantSeen::of) != claims.grant_seen {
            return Ok(Allowed::Expired);
        }
        let validated = (
            claims.client_id.as_str(),
            claims.redirect_hash.as_str(),
            claims.app_class,
        );
        let now_mode = mode(
            existing,
            &admitted.policy,
            &admitted.email,
            validated,
            ctx.now,
        );
        if claims.mode == Mode::Continue && now_mode != Mode::Continue {
            return Ok(Allowed::Expired);
        }
        let granted = granted_access(claims, existing, access, can_write);
        let next = consented(existing, claims, granted, &admitted, remote, ctx);
        let stored = match &current {
            None => grant::create(&key, &next).await?,
            Some((_, revision)) => grant::update(&key, &next, *revision).await?,
        };
        if stored {
            written = Some(next);
            break;
        }
    }
    let Some(grant) = written else {
        anyhow::bail!("[MCP_OAUTH] grant {key} kept changing during consent");
    };
    let code = write_code(&key, &grant, claims, remote, browser_ip, ctx.now).await?;
    let detail = format!(
        "grant={grant_id} mode={:?} class={:?} access={}",
        claims.mode,
        claims.app_class,
        access_name(grant.access)
    );
    let call = consent_call(ctx, browser_ip);
    audit::record(call, "mcp_grant_created", &claims.org, user_id, &detail).await;
    let mut url = url::Url::parse(&claims.redirect_uri)?;
    {
        let mut pairs = url.query_pairs_mut();
        pairs.append_pair("code", &code);
        if !claims.state.is_empty() {
            pairs.append_pair("state", &claims.state);
        }
        pairs.append_pair("iss", ctx.issuer);
    }
    let notice = Notice {
        kind: NoticeKind::NewGrant {
            read_only: grant.access == ACCESS_READ || admitted.policy.is_read_only(&admitted.email),
        },
        to: admitted.email,
        app: claims.client_name.clone(),
        org: claims.org.clone(),
        grant_id,
        region: claims.region.clone(),
    };
    Ok(Allowed::Redirect {
        location: url.to_string(),
        notice: Box::new(notice),
    })
}

/// Cancel: back to the client with `access_denied`, once the request and cookie checked out.
pub async fn cancel(
    ctx: Context<'_>,
    claims: &RequestClaims,
    browser_ip: Option<IpAddr>,
) -> Option<String> {
    let redirect = Redirect::parse(&claims.redirect_uri)?;
    let detail = format!("grant={}", grant::grant_id(&claims.client_id));
    let call = consent_call(ctx, browser_ip);
    let (org, user_id) = (&claims.org, &claims.user_id);
    audit::record(call, "mcp_consent_cancelled", org, user_id, &detail).await;
    let state = &claims.state;
    Some(error_location(
        &redirect,
        "access_denied",
        state,
        ctx.issuer,
    ))
}

pub async fn record_refusal(
    ctx: Context<'_>,
    claims: &RequestClaims,
    refusal: Refusal,
    browser_ip: Option<IpAddr>,
) {
    let grant_id = grant::grant_id(&claims.client_id);
    let detail = format!("grant={grant_id} reason={}", refusal.code());
    let call = consent_call(ctx, browser_ip);
    let (org, user_id) = (&claims.org, &claims.user_id);
    audit::record(call, "mcp_consent_refused", org, user_id, &detail).await;
}

/// Every consent answer is a redirect, to the app or to O2's own error page.
fn consent_call(ctx: Context<'_>, ip: Option<IpAddr>) -> Call<'_> {
    Call {
        path: "/oauth/consent",
        code: 302,
        ip,
        user_agent: ctx.user_agent,
    }
}

/// A grant consented at `now` is dead when the cut-off is not before it (`grant::dead_since`).
fn cut_off_ahead(admitted: &Admitted, now: i64) -> Option<Refusal> {
    let cut_off = admitted.policy.cut_off(&admitted.email);
    (cut_off >= now).then_some(Refusal::AccessChanged { cut_off })
}

/// The orgs the picker lists: memberships the person can consent in, sorted by name.
async fn member_orgs(email: &str) -> anyhow::Result<Vec<OrgView>> {
    let mut orgs: Vec<OrgView> = ::db::org_users::list_orgs_by_user(email)
        .await?
        .into_iter()
        .filter(|org| {
            org.org_id != config::META_ORG_ID
                && org.role != config::meta::user::UserRole::ServiceAccount
        })
        .map(|org| OrgView {
            id: org.org_id,
            name: org.org_name,
        })
        .collect();
    orgs.sort_by_key(|org| org.name.to_lowercase());
    Ok(orgs)
}

/// The screen's choice, or a reconnect's current access, capped by the screen's offer and the
/// role now; the form can never widen a grant.
fn granted_access(
    claims: &RequestClaims,
    existing: Option<&Grant>,
    chosen: u8,
    can_write: bool,
) -> u8 {
    let wanted = match (claims.mode, existing) {
        (Mode::Continue, Some(grant)) => grant.access,
        (Mode::Continue, None) => ACCESS_READ,
        (Mode::Full, _) => chosen,
    };
    let cap = if can_write {
        claims.access
    } else {
        ACCESS_READ
    };
    wanted.clamp(ACCESS_READ, cap.max(ACCESS_READ))
}

/// A live grant keeps its `created_at`; a dead one is replaced with a new one, so codes and
/// refresh tokens minted before the revoke never match it again.
fn consented(
    existing: Option<&Grant>,
    claims: &RequestClaims,
    access: u8,
    admitted: &Admitted,
    remote: bool,
    ctx: Context<'_>,
) -> Grant {
    let live =
        existing.filter(|grant| grant::is_live(grant, &admitted.policy, &admitted.email, ctx.now));
    let created_at = match (live, existing) {
        (Some(grant), _) => grant.created_at,
        (None, Some(old)) => ctx.now.max(old.created_at + 1),
        (None, None) => ctx.now,
    };
    Grant {
        seq: existing.map_or(1, |grant| grant.seq),
        client_id: claims.client_id.clone(),
        app_class: claims.app_class,
        client_name: claims.client_name.clone(),
        client_domain: claims.client_domain.clone(),
        redirect_host: Redirect::parse(&claims.redirect_uri)
            .map(|r| r.host().to_string())
            .unwrap_or_default(),
        redirect_hash: claims.redirect_hash.clone(),
        access,
        region: ctx.region.to_string(),
        remote_machine: remote,
        remote_machine_at: live.map_or(0, |grant| grant.remote_machine_at),
        created_at,
        consented_at: ctx.now,
        last_used_at: live.map_or(0, |grant| grant.last_used_at),
        revoked_at: 0,
        signed_in_at: claims.signed_in_at,
    }
}

async fn write_code(
    grant_key: &str,
    grant: &Grant,
    claims: &RequestClaims,
    remote: bool,
    browser_ip: Option<IpAddr>,
    now: i64,
) -> anyhow::Result<String> {
    let record = CodeRecord {
        seq: 1,
        grant_key: grant_key.to_string(),
        grant_at: grant.created_at,
        client_id: claims.client_id.clone(),
        redirect_uri: claims.redirect_uri.clone(),
        pkce_challenge: claims.code_challenge.clone(),
        resource: claims.resource.clone(),
        // An unresolved browser address binds to no network, so a bound code then never redeems.
        consent_net: browser_ip.map(net_prefix).unwrap_or_default(),
        // Hosted apps redeem from their own servers, so only a loopback app's code is tied to
        // the browser's network.
        net_bound: !remote && claims.app_class == AppClass::Local,
        expires_at: now + CODE_LIFETIME_MICROS,
        used_at: 0,
        burnt_at: 0,
    };
    for _ in 0..WRITE_ATTEMPTS {
        let code = BASE64_URL_SAFE_NO_PAD.encode(random_bytes(CODE_BYTES));
        if code::put_new(&code, &record).await? {
            return Ok(code);
        }
    }
    anyhow::bail!("[MCP_OAUTH] could not write a fresh code")
}

#[cfg(test)]
mod tests {
    use config::{meta::user::UserRole, utils::time::now_micros};
    use infra::{mcp_oauth::policy, table::org_users};

    use super::*;
    use crate::mcp_oauth::{
        authorize::{Client, Params},
        narrow_generation, set_remote_machine,
        test_support::{claims, ctx, keys, member},
    };

    fn grant(now: i64) -> Grant {
        Grant {
            seq: 1,
            client_id: "https://app.example.com/c.json".to_string(),
            app_class: AppClass::Local,
            client_name: "App".to_string(),
            client_domain: "example.com".to_string(),
            redirect_host: "localhost".to_string(),
            redirect_hash: "h1".to_string(),
            access: ACCESS_READ,
            region: "r1".to_string(),
            remote_machine: false,
            remote_machine_at: 0,
            created_at: now - 1,
            consented_at: now - 1,
            last_used_at: 0,
            revoked_at: 0,
            signed_in_at: now,
        }
    }

    /// The authorize request `claims` mirrors, as `/oauth/requests` validates it.
    fn validated(org: &str, full: bool) -> Validated {
        Validated {
            client: Client::Registered {
                client_id: "https://app.example.com/c.json".to_string(),
                name: "App".to_string(),
                redirects: vec![],
            },
            client_name: "App".to_string(),
            redirect: Redirect::parse("http://localhost:8123/cb").unwrap(),
            redirect_hash: "h1".to_string(),
            params: Params {
                code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM".to_string(),
                state: "st".to_string(),
                resource_org: Some(org.to_string()),
                read_only: false,
                full,
            },
        }
    }

    fn asker(user_id: &str) -> Asker<'_> {
        Asker {
            user_id,
            session_id: "sess",
            signed_in_at: now_micros(),
            browser: "browser",
        }
    }

    async fn seen(key: &str) -> Option<GrantSeen> {
        grant::get(key)
            .await
            .unwrap()
            .map(|(grant, _)| GrantSeen::of(&grant))
    }

    #[tokio::test]
    async fn consent_mode() {
        let now = 1_800_000_000_000_000;
        let policy = OrgPolicy::default();
        let cut_off = OrgPolicy {
            not_before_all: now - 1,
            ..OrgPolicy::default()
        };
        let same = ("https://app.example.com/c.json", "h1", AppClass::Local);
        let live = grant(now);
        let old = Grant {
            consented_at: now - grant::ABSOLUTE_CAP_MICROS - 1,
            ..live.clone()
        };
        let cases = [
            ("no grant", None, &policy, same, Mode::Full),
            ("live", Some(live.clone()), &policy, same, Mode::Continue),
            (
                "revoked",
                Some(Grant {
                    revoked_at: now - 1,
                    ..live.clone()
                }),
                &policy,
                same,
                Mode::Full,
            ),
            ("expired", Some(old), &policy, same, Mode::Full),
            ("cut off", Some(live.clone()), &cut_off, same, Mode::Full),
            (
                "other redirects",
                Some(live.clone()),
                &policy,
                (same.0, "h2", same.2),
                Mode::Full,
            ),
            (
                "other class",
                Some(live.clone()),
                &policy,
                (same.0, same.1, AppClass::Web),
                Mode::Full,
            ),
            (
                "remote machine",
                Some(Grant {
                    remote_machine: true,
                    ..live.clone()
                }),
                &policy,
                same,
                Mode::Full,
            ),
        ];
        for (name, existing, policy, validated, want) in cases {
            assert_eq!(
                mode(existing.as_ref(), policy, "a@b.example", validated, now),
                want,
                "{name}"
            );
        }
        assert_eq!(
            warning(Mode::Continue, AppClass::Web),
            Some("hosted_redirect")
        );
        assert_eq!(warning(Mode::Continue, AppClass::Local), None);
        assert_eq!(warning(Mode::Full, AppClass::Web), None);

        let (user_id, email) = member("mcp_consent_mode", UserRole::User).await;
        let keys = keys();
        let key = grant::grant_key(
            "mcp_consent_mode",
            &user_id,
            &grant::grant_id("https://app.example.com/c.json"),
        )
        .unwrap();
        let asker = asker(&user_id);
        // open_request caps the expiry at now plus the lifetime, so read now after each prepare.
        let now_secs = || now_micros() / 1_000_000;
        let prepared = prepare(
            ctx(&keys),
            asker,
            &validated("mcp_consent_mode", false),
            None,
        )
        .await
        .unwrap();
        let Prepared::Ready(view) = prepared else {
            panic!("new refused: {prepared:?}");
        };
        let request = open_request(&keys, view.req.as_deref().unwrap(), now_secs()).unwrap();
        assert_eq!(
            (view.access, view.role_read_only, request.access),
            (access_name(ACCESS_READ), false, ACCESS_ROLE),
            "a new connection pre-selects read only and still offers the role"
        );
        // The first consent picks read only; the reconnect keeps it, whatever the form says.
        for (step, mode) in [("first", Mode::Full), ("reconnect", Mode::Continue)] {
            let claims = RequestClaims {
                grant_seen: seen(&key).await,
                ..claims("mcp_consent_mode", &user_id, mode)
            };
            let chosen = if mode == Mode::Full {
                ACCESS_READ
            } else {
                ACCESS_ROLE
            };
            let allowed = allow(
                ctx(&keys),
                &claims,
                chosen,
                false,
                Some("203.0.113.9".parse().unwrap()),
            )
            .await
            .unwrap();
            let Allowed::Redirect { location, notice } = allowed else {
                panic!("{step}: {allowed:?}");
            };
            assert!(
                location.starts_with("http://localhost:8123/cb?code="),
                "{step}"
            );
            assert_eq!(
                notice.kind,
                NoticeKind::NewGrant { read_only: true },
                "{step}"
            );
            assert_eq!(notice.to, email, "{step}");
            let stored = grant::get(&key).await.unwrap().unwrap().0;
            assert_eq!(stored.access, ACCESS_READ, "{step}");
        }
        // Change on the continue screen asks for the full screen, which keeps the grant's read
        // only selected; only the person's own choice there widens it.
        let changing = validated("mcp_consent_mode", true);
        let prepared = prepare(ctx(&keys), asker, &changing, None).await.unwrap();
        let Prepared::Ready(view) = prepared else {
            panic!("change refused: {prepared:?}");
        };
        assert_eq!(view.mode, Some(Mode::Full), "change");
        assert_eq!(view.access, access_name(ACCESS_READ), "change");
        let request = open_request(&keys, view.req.as_deref().unwrap(), now_secs()).unwrap();
        let widened = allow(ctx(&keys), &request, ACCESS_ROLE, false, None).await;
        assert!(
            matches!(widened.unwrap(), Allowed::Redirect { .. }),
            "change"
        );
        let stored = grant::get(&key).await.unwrap().unwrap().0;
        assert_eq!(stored.access, ACCESS_ROLE, "change");
        for limited in [true, false] {
            policy::put_read_only("mcp_consent_mode", &email, limited, now_micros())
                .await
                .unwrap();
            let prepared = prepare(ctx(&keys), asker, &changing, None).await.unwrap();
            let Prepared::Ready(view) = prepared else {
                panic!("refused: {prepared:?}");
            };
            let request = open_request(&keys, view.req.as_deref().unwrap(), now_secs()).unwrap();
            let offered = if limited { ACCESS_READ } else { ACCESS_ROLE };
            assert_eq!(
                (
                    request.access,
                    view.access,
                    view.admin_read_only,
                    view.role_read_only
                ),
                (offered, access_name(offered), limited, false),
                "an admin limited the person: {limited}"
            );
        }
        let changed = RequestClaims {
            redirect_hash: "h2".to_string(),
            grant_seen: seen(&key).await,
            ..claims("mcp_consent_mode", &user_id, Mode::Continue)
        };
        assert_eq!(
            allow(ctx(&keys), &changed, ACCESS_ROLE, false, None)
                .await
                .unwrap(),
            Allowed::Expired,
            "a continue whose redirect set changed"
        );

        let created_at = grant::get(&key).await.unwrap().unwrap().0.created_at;
        let stale = RequestClaims {
            grant_seen: seen(&key).await,
            ..claims("mcp_consent_mode", &user_id, Mode::Full)
        };
        narrow_generation(&key, created_at).await.unwrap();
        assert_eq!(
            allow(ctx(&keys), &stale, ACCESS_ROLE, false, None)
                .await
                .unwrap(),
            Allowed::Expired,
            "a screen from before the grant was made read-only"
        );
        for step in ["a first refusal", "a second refusal on a marked grant"] {
            let screen = RequestClaims {
                grant_seen: seen(&key).await,
                ..claims("mcp_consent_mode", &user_id, Mode::Full)
            };
            set_remote_machine(&key, created_at, now_micros())
                .await
                .unwrap();
            assert_eq!(
                allow(ctx(&keys), &screen, ACCESS_ROLE, false, None)
                    .await
                    .unwrap(),
                Allowed::Expired,
                "{step} after the screen was prepared"
            );
            assert!(
                grant::get(&key).await.unwrap().unwrap().0.remote_machine,
                "{step}: the refused consent keeps the mark"
            );
        }
    }

    #[test]
    fn consent_stores_no_more_than_offered() {
        let now = 1_800_000_000_000_000;
        let (read, role) = (
            Some(grant(now)),
            Some(Grant {
                access: ACCESS_ROLE,
                ..grant(now)
            }),
        );
        let screen = |mode, offered| RequestClaims {
            access: offered,
            ..claims("o", "u", mode)
        };
        let (full, cont) = (Mode::Full, Mode::Continue);
        for (case, mode, offered, existing, chosen, can_write, want) in [
            (
                "read chosen",
                full,
                ACCESS_ROLE,
                None,
                ACCESS_READ,
                true,
                ACCESS_READ,
            ),
            (
                "role chosen",
                full,
                ACCESS_ROLE,
                None,
                ACCESS_ROLE,
                true,
                ACCESS_ROLE,
            ),
            (
                "role lost since the screen",
                full,
                ACCESS_ROLE,
                None,
                ACCESS_ROLE,
                false,
                ACCESS_READ,
            ),
            (
                "role forged on a read-only role",
                full,
                ACCESS_READ,
                None,
                ACCESS_ROLE,
                true,
                ACCESS_READ,
            ),
            (
                "unknown value",
                full,
                ACCESS_ROLE,
                None,
                9,
                true,
                ACCESS_ROLE,
            ),
            (
                "reconnect keeps role",
                cont,
                ACCESS_ROLE,
                role.clone(),
                ACCESS_READ,
                true,
                ACCESS_ROLE,
            ),
            (
                "made read-only since the screen",
                cont,
                ACCESS_ROLE,
                read,
                ACCESS_ROLE,
                true,
                ACCESS_READ,
            ),
            (
                "reconnect after the role lost writes",
                cont,
                ACCESS_ROLE,
                role,
                ACCESS_ROLE,
                false,
                ACCESS_READ,
            ),
        ] {
            let got = granted_access(&screen(mode, offered), existing.as_ref(), chosen, can_write);
            assert_eq!(got, want, "{case}");
        }
    }

    #[tokio::test]
    async fn consent_needs_a_sign_in_since_the_last_password_change() {
        let (user_id, _) = member("mcp_consent_old", UserRole::User).await;
        let keys = keys();
        let old = Asker {
            signed_in_at: 1,
            ..asker(&user_id)
        };
        let shown = prepare(ctx(&keys), old, &validated("mcp_consent_old", false), None).await;
        assert_eq!(shown.unwrap(), Prepared::SignedOut);
        let request = RequestClaims {
            signed_in_at: 1,
            ..claims("mcp_consent_old", &user_id, Mode::Full)
        };
        let allowed = allow(ctx(&keys), &request, ACCESS_ROLE, false, None).await;
        assert_eq!(allowed.unwrap(), Allowed::Expired);
    }

    #[tokio::test]
    async fn a_cancel_is_audited() {
        let keys = keys();
        let request = claims("mcp_cancel", &config::ider::uuid(), Mode::Full);
        cancel(ctx(&keys), &request, None).await.unwrap();
        let event = format!(
            "mcp_consent_cancelled org=mcp_cancel user={}",
            request.user_id
        );
        let records = audit::RECORDED.lock();
        assert!(records.iter().any(|record| record.starts_with(&event)));
    }

    /// A consent between a removal and its cut-off would record a dead grant and email
    /// "connected"; both screens refuse instead and say how long to wait.
    #[tokio::test]
    async fn consent_waits_out_a_cut_off_ahead() {
        const ORG: &str = "mcp_consent_cut_off";
        let window = policy::CONSENT_DURING_DELETE_MICROS;
        let (user_id, email) = member(ORG, UserRole::User).await;
        org_users::remove(ORG, &email).await.unwrap();
        policy::bump_not_before(ORG, &email, now_micros() + window)
            .await
            .unwrap();
        org_users::add(ORG, &email, UserRole::User, "", None)
            .await
            .unwrap();
        let cut_off = policy::user_policy(ORG, &user_id, &email)
            .await
            .unwrap()
            .cut_off(&email);
        let refused = Refusal::AccessChanged { cut_off };
        let keys = keys();
        let validated = validated(ORG, false);
        let asker = asker(&user_id);
        assert_eq!(
            prepare(ctx(&keys), asker, &validated, None).await.unwrap(),
            Prepared::Refused(refused)
        );
        let key = grant::grant_key(
            ORG,
            &user_id,
            &grant::grant_id("https://app.example.com/c.json"),
        )
        .unwrap();
        for mode in [Mode::Full, Mode::Continue] {
            let request = claims(ORG, &user_id, mode);
            let allowed = allow(ctx(&keys), &request, ACCESS_ROLE, false, None).await;
            assert_eq!(allowed.unwrap(), Allowed::NotAllowed(refused), "{mode:?}");
        }
        assert!(grant::get(&key).await.unwrap().is_none(), "no grant stored");
        let codes = infra::db::get_db()
            .await
            .list_values(infra::mcp_oauth::CODE_PREFIX)
            .await
            .unwrap();
        assert!(
            codes
                .iter()
                .all(|code| !String::from_utf8_lossy(code).contains(&user_id)),
            "no code written"
        );

        let minute = 60_000_000;
        for (left, want) in [
            (1, 1),
            (minute, 1),
            (minute + 1, 2),
            (window, 10),
            (-minute, 1),
        ] {
            let refused = Refusal::AccessChanged {
                cut_off: cut_off + left,
            };
            assert_eq!(refused.retry_minutes(cut_off), Some(want), "{left} us left");
        }
        assert_eq!(Refusal::NotMember.retry_minutes(cut_off), None);
    }
}
