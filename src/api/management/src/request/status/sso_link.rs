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

//! The emailed code that proves a new SSO identity's email, for an existing account or a first
//! sign-up, and the one page every refused SSO sign-in lands on. A code never mints a session.

use std::time::Duration;

use axum::{
    Extension, Json,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use axum_extra::extract::cookie::{Cookie, CookieJar, SameSite};
use config::{Config, axum::middlewares::RealIp, get_config, utils::time::now_micros};
use db::{
    sso_binding::{
        BindMethod, Binding, BindingState, CachedBindings, EmailGuard, Identity, SubjectKind,
        WriteOutcome,
    },
    sso_link::{LinkPurpose, LinkRequest},
};
use o2_enterprise::enterprise::common::auditor::AuditMessage;
use openobserve_api_common::auth::{
    sso_binding::{
        AuthorityRead, CodeVerdict, LinkRequired, code_spent, domain_authority_of,
        invite_redeemer_allowed, judge_code, link_redeemable, settle_new_pair,
        settle_refused_sign_in, signed_in_identity,
    },
    sso_identity::SsoRefusal,
};
use openobserve_core::sso_mail::{AddedHow, CodeFor, CodeMail};
use serde::{Deserialize, Serialize};

use crate::request::{LoginFailure, audit_login_failure};

// The send limits keep this short window whatever the code lifetime, so a long lifetime never
// stretches them into a day-long lockout.
const LINK_SEND_WINDOW: Duration = Duration::from_secs(15 * 60);
const LINKS_PER_EMAIL: usize = 3;
const LINK_ATTEMPTS: usize = 3;
const RESERVE_ATTEMPTS: usize = 3;
const RESEND_AFTER_SECS: u64 = 60;
// The cookie outlives one code, so a resent code still verifies after the first one expired.
const COOKIE_LIFETIME_SECS: i64 = 60 * 60;
const LINK_COOKIE: &str = "o2_sso_link";
const LINK_COOKIE_SECURE: &str = "__Host-o2_sso_link";
const RESEND_ROUTE: (&str, &str, StatusCode) = ("POST", "/config/sso_code/resend", StatusCode::OK);
#[cfg(any(feature = "cloud", test))]
const INVITE_ROUTE: (&str, &str, StatusCode) = (
    "PUT",
    "/api/{org_id}/member_subscription/{invite_token}",
    StatusCode::ACCEPTED,
);
/// The `sso_error` of the page that asks for the code.
pub const CHECK_EMAIL: &str = "check_email";
/// The `sso_error` of the page shown while email cannot carry a code.
pub const ASK_ADMIN: &str = "ask_admin";
/// The `purpose` of a code page that finishes a first sign-up, so it words the code that way.
pub const SIGN_UP: &str = "sign_up";

/// What asking for a code did; only `Sent` emailed one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Started {
    Sent,
    /// Email could not carry the code, so an admin may allow the sign-in.
    Unsent,
    /// Held with no code: the sign-in gets none, and its page behaves as if it did.
    Held,
    /// A send limit holds until this many seconds pass.
    Limited(u64),
    Failed,
    /// The browser holds no sign-in to send a code for, so the user signs in again.
    Gone,
}

/// When a request stored at some moment expires, how long its cookie lives, since when earlier
/// sends count toward the limits, and since when a used or expired request is kept.
#[derive(Debug, PartialEq, Eq)]
struct LinkTimes {
    expires_at: i64,
    cookie_max_age_secs: i64,
    sends_since: i64,
    keep_since: i64,
}

/// One browser's ask for a code for `email`.
struct Ask<'a> {
    email: &'a str,
    account_id: &'a str,
    purpose: LinkPurpose,
    cookie: &'a str,
    user_agent: &'a str,
    /// The sign-in the admin list records once the send is known to have gone out or not.
    note: Option<LinkRequired>,
}

#[derive(Deserialize)]
pub struct CodeBody {
    code: String,
}

/// The same fields whatever happened, so no answer tells a held sign-in from one that got a code.
#[derive(Debug, PartialEq, Serialize)]
pub struct CodeAnswer {
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    retry_in: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    location: Option<String>,
}

/// A sign-in that needs the code: the code goes out silently and the page is the one every
/// refused sign-in gets, so it never says whether the account exists.
pub async fn link_pending_response(
    audit_message: AuditMessage,
    required: &LinkRequired,
    cookies: &CookieJar,
) -> Response {
    let (identity, subject_kind) = (required.identity.clone(), required.subject_kind);
    let purpose = if required.sign_up {
        LinkPurpose::SignUp {
            identity,
            subject_kind,
        }
    } else {
        LinkPurpose::Link {
            identity,
            subject_kind,
        }
    };
    let connector = required.identity.connector_id.clone();
    refused_page(
        audit_message,
        LoginFailure::SsoIdentityRefused(SsoRefusal::LinkPending),
        cookies,
        &connector,
        Some((&required.account_id, purpose, required.clone())),
    )
    .await
}

/// Any other refused SSO sign-in: the same page and cookie, with no code behind them, unless the
/// refusal has a page of its own.
pub async fn refusal_response(
    audit_message: AuditMessage,
    refusal: SsoRefusal,
    cookies: &CookieJar,
    connector: &str,
) -> Response {
    let failure = LoginFailure::SsoIdentityRefused(refusal);
    refused_sign_in(audit_message, failure, cookies, connector).await
}

/// A domain management denial, audited as the policy denial.
pub async fn policy_denied_response(
    audit_message: AuditMessage,
    cookies: &CookieJar,
    connector: &str,
) -> Response {
    let failure = LoginFailure::LoginPolicyDenied;
    refused_sign_in(audit_message, failure, cookies, connector).await
}

/// An SSO user's invite that no binding proves: the code goes to the invited email and the 202
/// with `proof: code` tells the web to ask for it; when none can be sent the invite is refused.
#[cfg(feature = "cloud")]
pub async fn invite_link_response(
    email: &str,
    invite_token: &str,
    ip: Option<&str>,
    headers: &HeaderMap,
) -> Response {
    use crate::common::meta::http::HttpResponse as MetaHttpResponse;

    let email = db::sso_binding::normalize_email(email);
    let refused = || MetaHttpResponse::forbidden("Sign-in failed. Contact your administrator.");
    // The row id first; `start_code` re-reads it before the request is stored.
    let account_id = match infra::table::users::get_id_by_email(&email).await {
        Ok(Some(id)) => id,
        Ok(None) => {
            log::warn!("[SSO] {email}'s invite needs a code but the account has no row");
            return refused();
        }
        Err(e) => {
            log::error!("[SSO] reading the account of {email} failed: {e}");
            return refused();
        }
    };
    let Some((signed_in, identity, subject_kind)) = signed_in_identity(headers).await else {
        log::warn!("[SSO] {email}'s invite needs a code but the sign-in names no Dex identity");
        return refused();
    };
    if signed_in != email {
        log::warn!("[SSO] {email}'s invite was asked for by another sign-in");
        return refused();
    }
    let invite = match o2_enterprise::enterprise::cloud::org_invites::get_by_token_user(
        invite_token,
        &email,
    )
    .await
    {
        Ok(invite) => invite,
        Err(e) => {
            log::info!("[SSO] {email}'s invite token does not resolve for the email: {e}");
            return openobserve_core::organization::invite_refused_response();
        }
    };
    let conf = get_config();
    let org_name = match db::organization::get_org(&invite.org_id).await {
        Ok(org) => org.name,
        Err(e) => {
            log::warn!(
                "[SSO] reading the name of org {} failed: {e}",
                invite.org_id
            );
            String::new()
        }
    };
    let jar = CookieJar::from_headers(headers);
    let cookie = link_cookie_value(held_link_cookie(&jar, conf.auth.cookie_secure_only));
    let ask = Ask {
        email: &email,
        account_id: &account_id,
        purpose: LinkPurpose::Invite {
            org_id: invite.org_id,
            invite_token: invite_token.to_string(),
            identity,
            subject_kind,
        },
        cookie: &cookie,
        user_agent: user_agent(headers),
        note: None,
    };
    let started = start_code(ask).await;
    if let Some(row) = limited_audit(&started, &email, ip, headers, INVITE_ROUTE) {
        audit::audit(row).await;
    }
    if !matches!(started, Started::Sent | Started::Limited(_)) {
        return refused();
    }
    let body = serde_json::json!({
        "code": StatusCode::ACCEPTED.as_u16(),
        "message": "Enter the code we emailed you to join the organization.",
        "proof": "code",
        "email": masked_email(&email),
        "org": org_name,
    });
    let mut response = (StatusCode::ACCEPTED, Json(body)).into_response();
    let lifetime = link_times(conf.common.sso_link_lifetime_minutes, 0).cookie_max_age_secs;
    set_cookie(&mut response, &link_cookie(&cookie, lifetime, &conf));
    response
}

/// `POST /config/sso_code/verify`: one try of the browser's newest code; a match binds the
/// identity and, for an invite, joins the org.
pub async fn verify_code(
    cookies: CookieJar,
    headers: HeaderMap,
    Json(body): Json<CodeBody>,
) -> Response {
    let secure = get_config().auth.cookie_secure_only;
    let answer = match held_link_cookie(&cookies, secure) {
        Some(cookie) => verified(cookie, &body.code, &headers).await,
        None => {
            log::warn!("[SSO] refused a code: the browser holds no code cookie");
            restart_answer()
        }
    };
    Json(answer).into_response()
}

/// `POST /config/sso_code/resend`: a new code with its own tries for the browser's newest
/// sign-in, under the same send limits as the first.
pub async fn resend_code(
    cookies: CookieJar,
    headers: HeaderMap,
    real_ip: Option<Extension<RealIp>>,
) -> Response {
    let ip = real_ip.map(|Extension(ip)| ip.0.to_string());
    let conf = get_config();
    let held = held_link_cookie(&cookies, conf.auth.cookie_secure_only);
    let started = match held {
        Some(cookie) => resend_held(cookie, ip.as_deref(), &headers).await,
        None => Started::Gone,
    };
    let stored = matches!(started, Started::Sent | Started::Unsent | Started::Held);
    let answer = match started {
        Started::Limited(secs) => CodeAnswer {
            status: "limited",
            retry_in: Some(secs),
            location: None,
        },
        Started::Gone => restart_answer(),
        _ => CodeAnswer {
            status: "sent",
            retry_in: Some(RESEND_AFTER_SECS),
            location: None,
        },
    };
    let mut response = Json(answer).into_response();
    if let (true, Some(cookie)) = (stored, held) {
        let lifetime = link_times(conf.common.sso_link_lifetime_minutes, 0).cookie_max_age_secs;
        set_cookie(&mut response, &link_cookie(cookie, lifetime, &conf));
    }
    response
}

/// The `__Host-` name only when cookies are secure, since browsers drop it otherwise.
pub fn link_cookie(value: &str, max_age_secs: i64, conf: &Config) -> Cookie<'static> {
    let name = if conf.auth.cookie_secure_only {
        LINK_COOKIE_SECURE
    } else {
        LINK_COOKIE
    };
    let mut cookie = Cookie::new(name, value.to_string());
    cookie.set_max_age(time::Duration::seconds(max_age_secs));
    cookie.set_http_only(true);
    cookie.set_secure(conf.auth.cookie_secure_only);
    cookie.set_path("/");
    // Lax, so the callback redirect from the IdP still carries it; a cross-site POST never does.
    cookie.set_same_site(SameSite::Lax);
    cookie
}

/// Asks for a code when `issue` names the account, else holds the sign-in, then answers with the
/// page: the code page, or the ask-your-administrator page while email cannot carry codes.
async fn refused_page(
    audit_message: AuditMessage,
    failure: LoginFailure,
    cookies: &CookieJar,
    connector: &str,
    issue: Option<(&str, LinkPurpose, LinkRequired)>,
) -> Response {
    let conf = get_config();
    let email = db::sso_binding::normalize_email(&audit_message.user_email);
    let cookie = link_cookie_value(held_link_cookie(cookies, conf.auth.cookie_secure_only));
    let email_off = config::meta::sso::email_links_blocked().is_some();
    let (account_id, purpose, note) = match issue {
        Some((account_id, purpose, note)) => (account_id, purpose, Some(note)),
        None => ("", LinkPurpose::Refused, None),
    };
    // No account holds a sign-up's email, so there is nothing for an admin to allow.
    let sign_up = matches!(purpose, LinkPurpose::SignUp { .. });
    let note = note.filter(|_| !sign_up);
    // Held with email off too, so a resend answers alike whether or not a code was owed.
    let ask = Ask {
        email: &email,
        account_id,
        purpose,
        cookie: &cookie,
        user_agent: audit_message.user_agent.as_deref().unwrap_or_default(),
        note,
    };
    let started = start_code(ask).await;
    let failure = audited_failure(&started, failure);
    let page = if email_off { ASK_ADMIN } else { CHECK_EMAIL };
    let lifetime = link_times(conf.common.sso_link_lifetime_minutes, 0).cookie_max_age_secs;
    let mut response = super::sign_in_failed_redirect(&conf, true);
    if let Some(location) = code_page_url(&conf, started, page, &email, connector, sign_up) {
        if let Ok(location) = location.parse() {
            response.headers_mut().insert(header::LOCATION, location);
        }
        set_cookie(&mut response, &link_cookie(&cookie, lifetime, &conf));
    }
    let status = response.status();
    audit_login_failure(audit_message, failure, status).await;
    response
}

/// The page naming the refusal when it has one, else the page every refused sign-in gets.
async fn refused_sign_in(
    audit_message: AuditMessage,
    failure: LoginFailure,
    cookies: &CookieJar,
    connector: &str,
) -> Response {
    if let Some(page) = failure.named_page() {
        return named_refusal_page(audit_message, failure, page).await;
    }
    refused_page(audit_message, failure, cookies, connector, None).await
}

/// The login page `page` names; it holds no code, since no code lifts such a refusal.
async fn named_refusal_page(
    audit_message: AuditMessage,
    failure: LoginFailure,
    page: &str,
) -> Response {
    let conf = get_config();
    let mut response = super::sign_in_failed_redirect(&conf, true);
    let location = format!("{}?sso_error={page}", super::login_page_url(&conf));
    if let Ok(location) = location.parse() {
        response.headers_mut().insert(header::LOCATION, location);
    }
    let status = response.status();
    audit_login_failure(audit_message, failure, status).await;
    response
}

async fn org_name(org_id: &str) -> String {
    match db::organization::get_org(org_id).await {
        Ok(org) if !org.name.is_empty() => org.name,
        Ok(_) => "the organization".to_string(),
        Err(e) => {
            log::warn!("[SSO] reading the name of org {org_id} for its code email failed: {e}");
            "the organization".to_string()
        }
    }
}

/// The login page in the state `page` names; the email is masked, so the address never travels
/// in a URL.
fn page_url(conf: &Config, page: &str, email: &str, connector: &str, sign_up: bool) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    query
        .append_pair("sso_error", page)
        .append_pair("hint", &masked_email(email))
        .append_pair("connector", connector);
    if sign_up {
        query.append_pair("purpose", SIGN_UP);
    }
    format!("{}?{}", super::login_page_url(conf), query.finish())
}

/// The code page a refused sign-in lands on; none when its ask was not stored, so the sign-in
/// gets the generic failed page.
fn code_page_url(
    conf: &Config,
    started: Started,
    page: &str,
    email: &str,
    connector: &str,
    sign_up: bool,
) -> Option<String> {
    (started != Started::Failed).then(|| page_url(conf, page, email, connector, sign_up))
}

/// "a•••e@acme.io": the first and last letters only, with a fixed run of dots.
fn masked_email(email: &str) -> String {
    let (local, domain) = email.rsplit_once('@').unwrap_or((email, ""));
    let mut letters = local.chars();
    let first = letters.next().map(String::from).unwrap_or_default();
    let last = letters.next_back().map(String::from).unwrap_or_default();
    format!("{first}•••{last}@{domain}")
}

/// A sign-in whose code a send limit held back is audited as limited, so admins see the limit.
fn audited_failure(started: &Started, failure: LoginFailure) -> LoginFailure {
    match started {
        Started::Limited(_) => LoginFailure::RateLimited,
        _ => failure,
    }
}

/// The `rate_limited` audit row of a code request a send limit held back, for the routes that
/// write no sign-in audit of their own; the answer itself says nothing more.
fn limited_audit(
    started: &Started,
    email: &str,
    ip: Option<&str>,
    headers: &HeaderMap,
    (method, path, status): (&str, &str, StatusCode),
) -> Option<AuditMessage> {
    use o2_enterprise::enterprise::common::auditor::{Protocol, ResponseMeta};

    if !matches!(started, Started::Limited(_)) {
        return None;
    }
    let message = AuditMessage {
        login_ip: ip.map(str::to_string),
        user_agent: crate::request::audit_user_agent(headers),
        user_email: email.to_string(),
        org_id: String::new(),
        _timestamp: now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: method.into(),
            http_path: path.into(),
            http_body: String::new(),
            http_query_params: String::new(),
            http_response_code: status.as_u16(),
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        mobile: None,
        fleet_id: None,
        target: None,
        v2: Default::default(),
    };
    Some(LoginFailure::RateLimited.prepare(message, status, now_micros()))
}

/// Lists the sign-in that needed the code, marked sent only when it went out, so an admin sees a
/// waiting code or can allow one that never left.
async fn note_link(required: &LinkRequired, sent: bool) {
    use db::sso_refused::RefusedReason;

    let recorded = openobserve_core::sign_in_methods::record_refused_sign_in(
        &required.email,
        &required.identity,
        required.subject_kind,
        RefusedReason::OtherMethod,
        sent,
    );
    if let Err(e) = recorded.await {
        log::warn!("[SSO] listing the sign-in that needed the emailed code failed: {e}");
    }
}

/// Only the `__Host-` name when cookies are secure, since a sibling subdomain can plant the plain
/// one and fix the browser a code is typed in.
fn held_link_cookie(cookies: &CookieJar, secure: bool) -> Option<&str> {
    let held = cookies.get(LINK_COOKIE_SECURE);
    let held = if secure {
        held
    } else {
        held.or_else(|| cookies.get(LINK_COOKIE))
    };
    held.map(|cookie| cookie.value())
}

/// A browser that already holds a code cookie keeps its value, so its earlier sign-ins stay on
/// the same key.
fn link_cookie_value(held: Option<&str>) -> String {
    match held {
        Some(value) if value.len() == 43 && value.bytes().all(|b| b.is_ascii_alphanumeric()) => {
            value.to_string()
        }
        _ => config::utils::rand::generate_random_string(43),
    }
}

fn user_agent(headers: &HeaderMap) -> &str {
    headers
        .get(header::USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
}

fn link_times(lifetime_minutes: u32, now: i64) -> LinkTimes {
    let lifetime = i64::from(config::meta::sso::link_lifetime_minutes(lifetime_minutes)) * 60;
    let window = i64::try_from(LINK_SEND_WINDOW.as_micros()).unwrap_or(i64::MAX);
    let cookie_max_age_secs = lifetime.max(COOKIE_LIFETIME_SECS);
    LinkTimes {
        expires_at: now.saturating_add(lifetime * 1_000_000),
        cookie_max_age_secs,
        sends_since: now - window,
        keep_since: now.saturating_sub(cookie_max_age_secs * 1_000_000),
    }
}

/// "15 minutes", "2 hours", "2 days": the largest unit that states the lifetime exactly.
fn lifetime_text(lifetime_minutes: u32) -> String {
    let minutes = config::meta::sso::link_lifetime_minutes(lifetime_minutes);
    let (value, unit) = if minutes >= 2 * 1440 && minutes % 1440 == 0 {
        (minutes / 1440, "day")
    } else if minutes % 60 == 0 {
        (minutes / 60, "hour")
    } else {
        (minutes, "minute")
    };
    let plural = if value == 1 { "" } else { "s" };
    format!("{value} {unit}{plural}")
}

/// Seconds until the oldest send that keeps `sends` at the limit leaves the window.
fn retry_in(sends: &[i64], now: i64) -> u64 {
    let window = i64::try_from(LINK_SEND_WINDOW.as_micros()).unwrap_or(i64::MAX);
    retry_after(sends, LINKS_PER_EMAIL, window, now)
}

/// Seconds until the oldest of `times` that keeps them at `limit` leaves a `window` in micros.
fn retry_after(times: &[i64], limit: usize, window: i64, now: i64) -> u64 {
    let Some(oldest) = times.len().checked_sub(limit).map(|at| times[at]) else {
        return 0;
    };
    let micros = oldest.saturating_add(window).saturating_sub(now).max(0);
    u64::try_from(micros.saturating_add(999_999) / 1_000_000).unwrap_or_default()
}

/// Six random digits, drawn without modulo bias.
fn new_code() -> String {
    loop {
        let bytes = config::utils::rand::random_bytes(4);
        let value = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        if value < 4_294_000_000 {
            return format!("{:06}", value % 1_000_000);
        }
    }
}

fn set_cookie(response: &mut Response, cookie: &Cookie<'static>) {
    if let Ok(value) = cookie.to_string().parse() {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
}

/// No sign-in is left behind the page, so it asks the user to sign in again.
fn restart_answer() -> CodeAnswer {
    CodeAnswer {
        status: "restart",
        retry_in: None,
        location: None,
    }
}

fn code_answer(verdict: CodeVerdict, location: Option<String>) -> CodeAnswer {
    let status = match verdict {
        CodeVerdict::Matched => "ok",
        CodeVerdict::Wrong => "wrong",
        CodeVerdict::TooManyTries => "too_many_tries",
        CodeVerdict::Expired => "expired",
    };
    CodeAnswer {
        status,
        retry_in: None,
        location,
    }
}

/// Stores the browser's request for `ask` and emails its code; a root or locked account, or a
/// refusal, is held with no code. Earlier sends of this browser and email carry over.
async fn start_code(mut ask: Ask<'_>) -> Started {
    let conf = get_config();
    let email = ask.email;
    let now = now_micros();
    let times = link_times(conf.common.sso_link_lifetime_minutes, now);
    db::sso_link::sweep(now, times.keep_since, times.sends_since).await;
    // Counted and stored under the email's lock, so parallel browsers never share one send.
    let keys = [db::sso_lock::LockKey::Email(email)];
    let reserve = reserve_send(&mut ask, &times, now);
    let reserved = db::sso_lock::serialized(&keys, reserve).await;
    let (request, code) = match reserved {
        Ok(Ok(reserved)) => reserved,
        Ok(Err(started)) => return started,
        Err(e) => {
            log::error!("[SSO] reserving a code send for {email} failed: {e}");
            return Started::Failed;
        }
    };
    send_code(&conf, request, code, ask.user_agent, ask.note.take())
}

/// Counts the email's sends in the window and stores this browser's request with a new code; a
/// limit stores it with none, so the page and its resend act on this ask. The caller holds the
/// lock.
async fn reserve_send(
    ask: &mut Ask<'_>,
    times: &LinkTimes,
    now: i64,
) -> anyhow::Result<Result<(LinkRequest, String), Started>> {
    let email = ask.email;
    let limited = email_limit(email, times.sends_since, now).await?;
    let cookie_hash = sha256::digest(ask.cookie);
    let earlier = db::sso_link::get(&cookie_hash, email).await?;
    let account_key = code_account(ask).await?;
    let revision = earlier.as_ref().map(|(_, revision)| *revision);
    let mut request = next_request(ask, earlier.as_ref().map(|(row, _)| row), times, now);
    request.account_key = account_key;
    if let Some(limited) = limited {
        // A code this browser holds for the same ask stays typeable; it only becomes the newest.
        let request = match earlier {
            Some((row, _)) if row.purpose == request.purpose && code_live(&row, now) => {
                LinkRequest {
                    created_at: now,
                    ..row
                }
            }
            _ => request,
        };
        return Ok(Err(store_limited(&request, revision, limited).await));
    }
    let code = new_code();
    if request.purpose != LinkPurpose::Refused {
        request.code_hash = Some(db::sso_link::code_hash(ask.cookie, &code));
    }
    request.sends.push(now);
    // Counted before the store, so a store that fails afterwards can only over-count.
    db::sso_link::note_send(email, now, times.sends_since).await?;
    if !matches!(db::sso_link::put(&request, revision).await, Ok(true)) {
        log::warn!("[SSO] storing the code request of {email} failed or raced");
        return Ok(Err(Started::Failed));
    }
    Ok(Ok((request, code)))
}

/// Stores a limited ask with no new code; one not stored leaves its page nothing to act on, so it
/// fails as a code store does.
async fn store_limited(request: &LinkRequest, revision: Option<u64>, limited: Started) -> Started {
    if matches!(db::sso_link::put(request, revision).await, Ok(true)) {
        return limited;
    }
    log::warn!(
        "[SSO] storing the limited code request of {} failed or raced",
        request.email
    );
    Started::Failed
}

/// The email's own send limit in the window, then its daily cap of wrong codes.
async fn email_limit(email: &str, sends_since: i64, now: i64) -> anyhow::Result<Option<Started>> {
    let sends = db::sso_link::sends_since(email, sends_since).await?;
    if sends.len() >= LINKS_PER_EMAIL {
        log::warn!("[SSO] code requests for {email} are over the limit");
        return Ok(Some(Started::Limited(retry_in(&sends, now))));
    }
    let day = now - db::sso_link::WRONG_CODE_WINDOW_MICROS;
    let wrong = db::sso_link::wrong_codes_since(email, day).await?;
    let cap = get_config().common.sso_code_wrong_per_day;
    if wrong.len() >= cap {
        log::warn!("[SSO] {email} is over the daily cap of wrong codes");
        let window = db::sso_link::WRONG_CODE_WINDOW_MICROS;
        return Ok(Some(Started::Limited(retry_after(
            &wrong, cap, window, now,
        ))));
    }
    Ok(None)
}

/// The browser's next request for `ask`, with no code yet, carrying its sends in the window.
fn next_request(
    ask: &Ask<'_>,
    earlier: Option<&LinkRequest>,
    times: &LinkTimes,
    now: i64,
) -> LinkRequest {
    let mut sends = earlier.map(|row| row.sends.clone()).unwrap_or_default();
    sends.retain(|at| *at >= times.sends_since);
    LinkRequest {
        email: ask.email.to_string(),
        purpose: ask.purpose.clone(),
        cookie_hash: sha256::digest(ask.cookie),
        account_id: ask.account_id.to_string(),
        account_key: None,
        created_at: now,
        expires_at: times.expires_at,
        used_at: None,
        code_hash: None,
        tries: 0,
        sends,
    }
}

/// Whether `row` holds a code that may still be typed.
fn code_live(row: &LinkRequest, now: i64) -> bool {
    row.code_hash.is_some() && code_spent(row, now).is_none()
}

/// The account a code may prove, re-read just before the store: an ask for a root or locked
/// account, or for a re-created row, becomes a held one with no code.
async fn code_account(ask: &mut Ask<'_>) -> anyhow::Result<Option<String>> {
    // A refusal reads the same rows, so it takes as long as an ask that gets a code.
    let current = db::sso_binding::load(ask.email).await?;
    let row = infra::table::users::get_id_by_email(ask.email).await?;
    let sign_up = matches!(ask.purpose, LinkPurpose::SignUp { .. });
    // A sign-up's code is for an email no row holds yet.
    let same_row = if sign_up {
        row.is_none()
    } else {
        row.as_deref() == Some(ask.account_id)
    };
    let user = infra::table::users::find_by_email(ask.email).await?;
    let root = user.is_some_and(|user| user.is_root)
        || openobserve_core::sign_in_methods::is_root(ask.email);
    if ask.purpose == LinkPurpose::Refused {
        return Ok(None);
    }
    if !same_row || root || current.all_retired(ask.account_id) {
        log::warn!(
            "[SSO] {} gets no code: the account is root, locked or changed since the sign-in",
            ask.email
        );
        ask.purpose = LinkPurpose::Refused;
        return Ok(None);
    }
    Ok(current.account_key.filter(|_| !sign_up))
}

/// Hands the code to a spawned send and answers at once, so a sign-in that gets a code answers
/// as fast as one held with none; the admin list learns whether it went out from the task.
fn send_code(
    conf: &Config,
    request: LinkRequest,
    code: String,
    user_agent: &str,
    note: Option<LinkRequired>,
) -> Started {
    let (org_id, sign_up) = match &request.purpose {
        LinkPurpose::Link { .. } => (None, false),
        LinkPurpose::SignUp { .. } => (None, true),
        LinkPurpose::Invite { org_id, .. } => (Some(org_id.clone()), false),
        LinkPurpose::Refused => return Started::Held,
    };
    let email = request.email;
    let deliver = match config::meta::sso::email_links_blocked() {
        Some(blocker) => {
            log::warn!(
                "[SSO] {email} needs the emailed code but email is not available ({})",
                blocker.reason()
            );
            false
        }
        None if !config::meta::sso::claim_email_link_send() => {
            log::warn!("[SSO] {email} needs the emailed code but another attempt retries SMTP");
            false
        }
        None => true,
    };
    let lifetime = lifetime_text(conf.common.sso_link_lifetime_minutes);
    let (at, user_agent) = (request.created_at, user_agent.to_string());
    let site = openobserve_core::sso_mail::site_of(&conf.common.web_url);
    tokio::spawn(async move {
        let sent = deliver && {
            let org = match &org_id {
                Some(org_id) => Some(org_name(org_id).await),
                None => None,
            };
            let purpose = match org.as_deref() {
                Some(org) => CodeFor::Join(org),
                None if sign_up => CodeFor::SignUp,
                None => CodeFor::NewMethod,
            };
            let mail = CodeMail {
                to: &email,
                code: &code,
                lifetime: &lifetime,
                at,
                user_agent: &user_agent,
                site: &site,
                purpose,
            };
            let sent = openobserve_core::sso_mail::send_code(&mail).await;
            config::meta::sso::note_email_link_delivery(sent.is_ok());
            if let Err(e) = &sent {
                log::error!("[SSO] sending the code to {email} failed: {e}");
            }
            sent.is_ok()
        };
        if let Some(required) = note {
            note_link(&required, sent).await;
        }
    });
    if deliver {
        Started::Sent
    } else {
        Started::Unsent
    }
}

async fn resend_held(cookie: &str, ip: Option<&str>, headers: &HeaderMap) -> Started {
    let latest = db::sso_link::latest_for_browser(&sha256::digest(cookie)).await;
    let request = match latest {
        Ok(Some((request, _))) => request,
        Ok(None) => return Started::Gone,
        Err(e) => {
            log::error!("[SSO] reading a code request failed: {e}");
            return Started::Failed;
        }
    };
    let ask = Ask {
        email: &request.email,
        account_id: &request.account_id,
        purpose: request.purpose.clone(),
        cookie,
        user_agent: user_agent(headers),
        note: None,
    };
    let started = start_code(ask).await;
    if let Some(row) = limited_audit(&started, &request.email, ip, headers, RESEND_ROUTE) {
        audit::audit(row).await;
    }
    started
}

/// Counts the try before judging it, so parallel guesses never share one; a race answers wrong.
async fn check_code(
    cookie: &str,
    code: &str,
    now: i64,
) -> anyhow::Result<(CodeVerdict, Option<(LinkRequest, u64)>)> {
    let cookie_hash = sha256::digest(cookie);
    let code: String = code.chars().filter(char::is_ascii_digit).collect();
    for _ in 0..RESERVE_ATTEMPTS {
        let Some((request, revision)) = db::sso_link::latest_for_browser(&cookie_hash).await?
        else {
            return Ok((CodeVerdict::Wrong, None));
        };
        if let Some(spent) = code_spent(&request, now) {
            return Ok((spent, None));
        }
        let reserved = LinkRequest {
            tries: request.tries + 1,
            ..request
        };
        if !db::sso_link::put(&reserved, Some(revision)).await? {
            continue;
        }
        let verdict = judge_code(&reserved, cookie, &code);
        if verdict == CodeVerdict::Wrong {
            note_wrong_code(&reserved.email, now).await;
        }
        if verdict != CodeVerdict::Matched {
            return Ok((verdict, None));
        }
        let held = db::sso_link::get(&cookie_hash, &reserved.email).await?;
        return Ok(match held {
            Some((row, revision)) if row == reserved => (verdict, Some((row, revision))),
            _ => (CodeVerdict::Wrong, None),
        });
    }
    Ok((CodeVerdict::Wrong, None))
}

/// Counts a wrong code toward the email's daily cap, under the lock its sends are counted under.
async fn note_wrong_code(email: &str, now: i64) {
    let keys = [db::sso_lock::LockKey::Email(email)];
    let noted = db::sso_lock::serialized(&keys, db::sso_link::note_wrong_code(email, now)).await;
    if let Err(e) = noted {
        log::error!("[SSO] counting a wrong code for {email} failed: {e}");
    }
}

async fn verified(cookie: &str, code: &str, headers: &HeaderMap) -> CodeAnswer {
    let conf = get_config();
    let now = now_micros();
    let (verdict, request) = match check_code(cookie, code, now).await {
        Ok(checked) => checked,
        Err(e) => {
            log::error!("[SSO] checking a code failed: {e}");
            return code_answer(CodeVerdict::Wrong, None);
        }
    };
    let Some((request, revision)) = request else {
        log::warn!("[SSO] refused a code: {verdict:?}");
        return code_answer(verdict, None);
    };
    match redeem_code(&request, revision, now, headers, &conf).await {
        Ok(location) => code_answer(CodeVerdict::Matched, Some(location)),
        Err(e) => {
            log::warn!(
                "[SSO] the code for {} matched but was refused: {e}",
                request.email
            );
            code_answer(CodeVerdict::Wrong, None)
        }
    }
}

/// Checks that an invite code is typed in its own sign-in, then redeems it.
async fn redeem_code(
    request: &LinkRequest,
    revision: u64,
    now: i64,
    headers: &HeaderMap,
    conf: &Config,
) -> anyhow::Result<String> {
    if matches!(request.purpose, LinkPurpose::Invite { .. }) {
        let signed_in = signed_in_identity(headers).await;
        let redeemer = signed_in
            .as_ref()
            .map(|(email, id, _)| (email.as_str(), id));
        if !invite_redeemer_allowed(request, redeemer) {
            anyhow::bail!("the invite code needs its own sign-in");
        }
    }
    redeem_claimed(request, revision, now, conf, headers).await
}

/// Claims a matched code, which uses it up as an invite or a Slack connect ticket is, then applies
/// its purpose; a failed step asks for a new code.
async fn redeem_claimed(
    request: &LinkRequest,
    revision: u64,
    now: i64,
    conf: &Config,
    headers: &HeaderMap,
) -> anyhow::Result<String> {
    if !db::sso_link::claim(request, revision, now).await? {
        anyhow::bail!("the code was redeemed concurrently");
    }
    apply_link(request, now, conf, headers).await
}

/// Applies a claimed code and answers where the browser goes next.
async fn apply_link(
    request: &LinkRequest,
    now: i64,
    conf: &Config,
    headers: &HeaderMap,
) -> anyhow::Result<String> {
    let agent = user_agent(headers);
    match &request.purpose {
        LinkPurpose::Link {
            identity,
            subject_kind,
        } => {
            bind_linked(request, identity, *subject_kind, now, agent).await?;
            log::info!(
                "[SSO] {} linked connector {} by the emailed code",
                request.email,
                identity.connector_id
            );
            Ok(super::login_page_url(conf))
        }
        LinkPurpose::SignUp {
            identity,
            subject_kind,
        } => {
            bind_linked(request, identity, *subject_kind, now, agent).await?;
            log::info!(
                "[SSO] {} confirmed a sign-up through connector {} by the emailed code",
                request.email,
                identity.connector_id
            );
            Ok(super::login_page_url(conf))
        }
        LinkPurpose::Invite {
            org_id,
            invite_token,
            identity,
            subject_kind,
        } => {
            bind_linked(request, identity, *subject_kind, now, agent).await?;
            accept_invite(&request.email, invite_token, headers).await?;
            log::info!(
                "[SSO] {} accepted the invite to {org_id} by the emailed code",
                request.email
            );
            Ok(joined_org_home(conf, org_id))
        }
        LinkPurpose::Refused => anyhow::bail!("a held sign-in has no code"),
    }
}

/// Home in the org an invite joined; the web has no top-level organizations page.
fn joined_org_home(conf: &Config, org_id: &str) -> String {
    format!(
        "{}{}/web/?org_identifier={org_id}",
        conf.common.web_url.trim_end_matches('/'),
        conf.common.base_uri.trim_end_matches('/')
    )
}

/// A code binds only while the email's SSO row is still the one it was issued for, the identity
/// was never retired and `link_redeemable` holds; a user delete drops the code with the bindings.
async fn bind_linked(
    request: &LinkRequest,
    identity: &Identity,
    subject_kind: SubjectKind,
    now: i64,
    agent: &str,
) -> anyhow::Result<()> {
    // The domain's lock too, so no connector is bound to it between the authority re-read and the
    // commit.
    let domain = db::sso_lock::email_domain(&request.email);
    let mut keys = vec![db::sso_lock::LockKey::Email(&request.email)];
    keys.extend(domain.as_deref().map(db::sso_lock::LockKey::Domain));
    let committed = commit_link(request, identity, subject_kind, now);
    let outcome = db::sso_lock::serialized(&keys, committed).await;
    let added = outcome.as_ref().is_ok_and(|added| *added);
    settle_refused_sign_in(outcome.map(drop), &request.email, identity, subject_kind).await?;
    // Told now, since a retry after a later step failed finds the identity bound and adds nothing.
    // A sign-up has no other method to warn about.
    let sign_up = matches!(request.purpose, LinkPurpose::SignUp { .. });
    if added && !sign_up {
        let connector = &identity.connector_id;
        let agent = Some(agent);
        openobserve_core::sso_mail::notify_method_added(
            &request.email,
            connector,
            AddedHow::Code,
            agent,
        );
    }
    Ok(())
}

async fn commit_link(
    request: &LinkRequest,
    identity: &Identity,
    subject_kind: SubjectKind,
    now: i64,
) -> anyhow::Result<bool> {
    let email = request.email.as_str();
    let sign_up = matches!(request.purpose, LinkPurpose::SignUp { .. });
    for _ in 0..LINK_ATTEMPTS {
        // Each attempt re-reads: an admin or the domain's org may have acted since it was sent.
        let (current, seen) = db::sso_binding::load_snapshot(email).await?;
        let account = linked_account(request, &current).await?;
        let domain = domain_authority_of(email, &identity.connector_id, AuthorityRead::Primary);
        let domain = domain.await?;
        link_redeemable(&current, &account, identity, &domain)?;
        let pair = db::sso_binding::get_pair(identity).await?;
        // A pair of this email made for another row belongs to a deleted account.
        let held = pair
            .as_ref()
            .map(|(held, _)| held)
            .filter(|held| held.email != email || current.counts(held, &account));
        if let Some(held) = held {
            if held.state == BindingState::Retired {
                anyhow::bail!("the identity's binding was retired");
            }
            if held.email != email {
                anyhow::bail!("the identity is bound to another email");
            }
        }
        // A new pair, or one a sign-in left unsettled, is bound only after the re-read below.
        let fresh = openobserve_core::sso_mail::code_adds_method(held.map(|held| held.state));
        let binding = Binding {
            identity: identity.clone(),
            email: email.to_string(),
            state: if fresh {
                BindingState::Provisional
            } else {
                BindingState::Bound
            },
            subject_kind,
            bind_method: BindMethod::Link,
            remap_from: None,
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: false,
            moved_to: None,
            retired_at: None,
            // A sign-up's pair names no account: no row exists until the sign-in after the code.
            account_id: (!sign_up).then(|| account.clone()),
            created_at: now,
            updated_at: now,
        };
        let revision = pair.map(|(_, rev)| rev);
        // Re-read just before the commit: a code claimed before a delete and re-create names the
        // deleted row, never the new one.
        still_for(request, &account, &current, identity, now).await?;
        // A retire-all written just before the listing refuses on the re-read after it.
        let retired = |current: &CachedBindings| current.all_retired(&account);
        // The code proves this identity, so the others that raced it as first sightings go.
        let others: Vec<Identity> = current
            .conflict(&account, now)
            .iter()
            .filter(|b| b.identity != *identity)
            .map(|b| b.identity.clone())
            .collect();
        let guard = EmailGuard::Seen(seen);
        let written = db::sso_binding::commit_confirming_remap_unless(
            &binding, revision, guard, retired, &others,
        )
        .await?;
        if written != WriteOutcome::Written {
            continue;
        }
        let connector = &identity.connector_id;
        let reread = || domain_authority_of(email, connector, AuthorityRead::Primary);
        // A sign-up's pair stays provisional: it proves the code only to the sign-in that creates
        // the account, and the sweeper deletes it when that sign-in never comes.
        if fresh
            && !sign_up
            && let Some(refusal) = settle_new_pair(&binding, &domain, reread).await?
        {
            anyhow::bail!("{refusal}: the domain was bound to another connector during the code");
        }
        return Ok(fresh);
    }
    anyhow::bail!("the binding kept changing while linking")
}

/// The users row here of the account a code was issued for: a keyed code redeems in any region
/// while its key is the live one, a legacy one only for the row it names.
async fn linked_account(request: &LinkRequest, current: &CachedBindings) -> anyhow::Result<String> {
    if matches!(request.purpose, LinkPurpose::SignUp { .. }) {
        return Ok(request.account_id.clone());
    }
    let Some(key) = &request.account_key else {
        return Ok(request.account_id.clone());
    };
    if current.account_key.as_ref() != Some(key) {
        anyhow::bail!("the account was deleted since the code was sent");
    }
    ensure_sso_user(&request.email).await
}

/// Whether the code still proves what it was issued for: a link, the row it names; a sign-up, an
/// email no row holds and no other identity holds, as a sign-up's decision requires.
async fn still_for(
    request: &LinkRequest,
    account: &str,
    current: &CachedBindings,
    identity: &Identity,
    now: i64,
) -> anyhow::Result<()> {
    if !matches!(request.purpose, LinkPurpose::SignUp { .. }) {
        if ensure_sso_user(&request.email).await? != account {
            anyhow::bail!("the account was re-created since the code was sent");
        }
        return Ok(());
    }
    if infra::table::users::get_id_by_email(&request.email)
        .await?
        .is_some()
    {
        anyhow::bail!("an account holds the email since the sign-up code was sent");
    }
    let other = current.bindings.iter().any(|b| {
        let held = b.state.is_live() || db::sso_binding::settling(b, now);
        held && b.identity != *identity
    });
    if other {
        anyhow::bail!("another method holds the email since the sign-up code was sent");
    }
    Ok(())
}

/// The account a code proves, an SSO row or a password row that keeps its password; never root.
async fn ensure_sso_user(email: &str) -> anyhow::Result<String> {
    match infra::table::users::find_by_email(email).await? {
        Some(user) if user.is_root || db::user::is_root_user(email) => {
            anyhow::bail!("the account is root")
        }
        Some(_) => infra::table::users::get_id_by_email(email)
            .await?
            .ok_or_else(|| anyhow::anyhow!("the account no longer exists")),
        None => anyhow::bail!("the account no longer exists"),
    }
}

#[cfg(feature = "cloud")]
async fn accept_invite(email: &str, invite_token: &str, headers: &HeaderMap) -> anyhow::Result<()> {
    use o2_enterprise::enterprise::support_session::{is_staff, session_facts};

    // No validated caller here, so the exemption rests on this browser's own staff proof.
    let exempt = session_facts(headers).await.is_some_and(|facts| {
        is_staff(&facts) && facts.email.to_lowercase() == email.to_lowercase()
    });
    openobserve_core::organization::accept_invitation(email, invite_token, exempt).await
}

#[cfg(not(feature = "cloud"))]
async fn accept_invite(
    _email: &str,
    _invite_token: &str,
    _headers: &HeaderMap,
) -> anyhow::Result<()> {
    anyhow::bail!("invites exist only on Cloud")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn google(subject: &str) -> Identity {
        Identity {
            issuer: "dex:x#google".into(),
            connector_id: "google".into(),
            subject: subject.into(),
        }
    }

    async fn add_user(email: &str, role: config::meta::user::UserRole) -> String {
        use config::meta::user::{DBUser, UserOrg};

        let _ =
            openobserve_core::organization::check_and_create_org_without_ofga(config::DEFAULT_ORG)
                .await;
        let user = DBUser {
            email: email.into(),
            password: String::new(),
            salt: String::new(),
            first_name: String::new(),
            last_name: String::new(),
            is_external: true,
            organizations: vec![UserOrg {
                name: config::DEFAULT_ORG.into(),
                org_name: config::DEFAULT_ORG.into(),
                token: String::new(),
                rum_token: None,
                role,
            }],
            password_ext: None,
        };
        db::user::add(&user).await.unwrap();
        infra::table::users::get_id_by_email(email)
            .await
            .unwrap()
            .unwrap()
    }

    /// Emails `identity` a sign-up code for `email` at `at` and redeems it then.
    async fn redeem_sign_up(email: &str, identity: &Identity, at: i64) -> anyhow::Result<String> {
        let cookie = config::utils::rand::generate_random_string(43);
        let row = LinkRequest {
            email: email.to_string(),
            purpose: LinkPurpose::SignUp {
                identity: identity.clone(),
                subject_kind: SubjectKind::Upstream,
            },
            cookie_hash: sha256::digest(&cookie),
            account_id: format!("signup{at}"),
            account_key: None,
            created_at: at,
            expires_at: at + 60_000_000,
            used_at: None,
            code_hash: Some(db::sso_link::code_hash(&cookie, "482913")),
            tries: 0,
            sends: vec![at],
        };
        assert!(db::sso_link::put(&row, None).await?);
        let (verdict, matched) = check_code(&cookie, "482913", at).await?;
        assert_eq!(verdict, CodeVerdict::Matched);
        let (request, revision) = matched.unwrap();
        redeem_claimed(&request, revision, at, &get_config(), &HeaderMap::new()).await
    }

    fn ask<'a>(
        email: &'a str,
        account_id: &'a str,
        purpose: LinkPurpose,
        cookie: &'a str,
    ) -> Ask<'a> {
        Ask {
            email,
            account_id,
            purpose,
            cookie,
            user_agent: "",
            note: None,
        }
    }

    fn sign_in_audit(email: &str, at: i64) -> AuditMessage {
        AuditMessage {
            login_ip: None,
            user_agent: None,
            user_email: email.into(),
            org_id: String::new(),
            _timestamp: at,
            protocol: o2_enterprise::enterprise::common::auditor::Protocol::Http,
            response_meta: o2_enterprise::enterprise::common::auditor::ResponseMeta {
                http_method: "GET".into(),
                http_path: "/config/redirect".into(),
                http_body: String::new(),
                http_query_params: String::new(),
                http_response_code: 302,
                error_msg: None,
                trace_id: None,
            },
            delegated: None,
            mobile: None,
            fleet_id: None,
            target: None,
            v2: Default::default(),
        }
    }

    #[test]
    fn a_code_lives_as_configured_and_the_page_masks_the_email() {
        const MIN: i64 = 60_000_000;
        let now = 1_000 * MIN;
        let window = 15 * MIN;
        for (minutes, expires_at, max_age, text) in [
            (15, now + 15 * MIN, 3_600, "15 minutes"),
            (1440, now + 1440 * MIN, 86_400, "24 hours"),
            (2880, now + 2880 * MIN, 172_800, "2 days"),
            (0, now + MIN, 3_600, "1 minute"),
        ] {
            let times = LinkTimes {
                expires_at,
                cookie_max_age_secs: max_age,
                sends_since: now - window,
                keep_since: now - max_age * 1_000_000,
            };
            assert_eq!(link_times(minutes, now), times, "{minutes} min");
            assert_eq!(lifetime_text(minutes), text, "{minutes} min");
        }
        for (sends, want) in [
            (vec![now - 10 * MIN, now - 5 * MIN, now], 300),
            (vec![now - 14 * MIN, now - MIN, now - MIN, now], 840),
            (vec![now - MIN], 0),
        ] {
            assert_eq!(retry_in(&sends, now), want, "{sends:?}");
        }
        for (email, want) in [
            ("alice@acme.io", "a•••e@acme.io"),
            ("al@acme.io", "a•••l@acme.io"),
            ("a@acme.io", "a•••@acme.io"),
        ] {
            assert_eq!(masked_email(email), want);
        }
        let mut conf = Config::default();
        conf.common.web_url = "https://o2.example".into();
        assert_eq!(
            page_url(&conf, CHECK_EMAIL, "alice@acme.io", "github", false),
            "https://o2.example/web/login?sso_error=check_email&hint=a%E2%80%A2%E2%80%A2%E2%80%A2e%40acme.io&connector=github"
        );
        assert_eq!(
            page_url(&conf, CHECK_EMAIL, "alice@acme.io", "github", true),
            "https://o2.example/web/login?sso_error=check_email&hint=a%E2%80%A2%E2%80%A2%E2%80%A2e%40acme.io&connector=github&purpose=sign_up"
        );
        for (started, shown) in [
            (Started::Held, true),
            (Started::Limited(1), true),
            (Started::Failed, false),
        ] {
            let url = code_page_url(
                &conf,
                started,
                CHECK_EMAIL,
                "alice@acme.io",
                "github",
                false,
            );
            assert_eq!(url.is_some(), shown, "the code page after {started:?}");
        }
        let jar = |names: &[&'static str]| {
            names.iter().fold(CookieJar::new(), |jar, name| {
                jar.add(Cookie::new(*name, name.to_string()))
            })
        };
        for (names, secure, want) in [
            (&[LINK_COOKIE][..], true, None),
            (&[LINK_COOKIE][..], false, Some(LINK_COOKIE)),
            (
                &[LINK_COOKIE, LINK_COOKIE_SECURE][..],
                true,
                Some(LINK_COOKIE_SECURE),
            ),
        ] {
            let jar = jar(names);
            assert_eq!(held_link_cookie(&jar, secure), want, "{names:?} {secure}");
        }
        let codes: std::collections::HashSet<String> = (0..50).map(|_| new_code()).collect();
        assert!(
            codes
                .iter()
                .all(|c| c.len() == 6 && c.bytes().all(|b| b.is_ascii_digit()))
        );
        assert!(codes.len() > 40, "{codes:?}");
    }

    // A code lives once, five tries, in its browser; a new one gets its own tries; the store
    // holds only its hash.
    #[tokio::test]
    async fn a_code_is_issued_tried_and_redeemed_only_in_its_browser() {
        let _ = infra::db::create_table().await;
        let run = now_micros();
        let email = format!("code{run}@x.io");
        let (cookie, other) = (format!("{run:0>43}"), format!("{:0>43}", run + 1));
        let ask = |cookie: &str, purpose: LinkPurpose| {
            let row = LinkRequest {
                email: email.clone(),
                purpose,
                cookie_hash: sha256::digest(cookie),
                account_id: "acct".into(),
                account_key: None,
                created_at: run,
                expires_at: run + 60_000_000,
                used_at: None,
                code_hash: Some(db::sso_link::code_hash(cookie, "482913")),
                tries: 0,
                sends: vec![run],
            };
            async move {
                let held = db::sso_link::get(&row.cookie_hash, &row.email)
                    .await
                    .unwrap();
                let revision = held.map(|(_, revision)| revision);
                assert!(db::sso_link::put(&row, revision).await.unwrap());
            }
        };
        let link = LinkPurpose::Link {
            identity: google("g1"),
            subject_kind: SubjectKind::Upstream,
        };
        ask(&cookie, link.clone()).await;
        let stored = db::sso_link::get(&sha256::digest(&cookie), &email)
            .await
            .unwrap();
        let stored = serde_json::to_string(&stored.unwrap().0).unwrap();
        assert!(
            !stored.contains("482913"),
            "only the hash is stored: {stored}"
        );
        let verdict = |cookie: String, code: &'static str, at: i64| async move {
            check_code(&cookie, code, at).await.unwrap().0
        };
        use CodeVerdict::*;
        assert_eq!(
            verdict(other.clone(), "482913", run).await,
            Wrong,
            "another browser"
        );
        assert_eq!(
            verdict(cookie.clone(), "482913", run + 61_000_000).await,
            Expired
        );
        for want in [Wrong, Wrong, Wrong, Wrong, TooManyTries, TooManyTries] {
            assert_eq!(verdict(cookie.clone(), "000000", run).await, want);
        }
        let wrong = db::sso_link::wrong_codes_since(&email, run - 1)
            .await
            .unwrap();
        assert_eq!(
            wrong.len(),
            4,
            "every wrong code counts toward the daily cap"
        );
        assert_eq!(
            verdict(cookie.clone(), "482913", run).await,
            TooManyTries,
            "the right code after five wrong ones"
        );
        ask(&cookie, link).await;
        let (matched, row) = check_code(&cookie, "482 913", run).await.unwrap();
        assert_eq!(matched, Matched, "a new code takes new tries");
        let (row, revision) = row.unwrap();
        assert!(db::sso_link::claim(&row, revision, run).await.unwrap());
        assert_eq!(
            verdict(cookie.clone(), "482913", run).await,
            Wrong,
            "used once"
        );
    }

    // Root, a locked account, a domain denial and any other refusal are held with no code, and
    // answer like a wrong code until their tries run out; browsers share one per-email limit.
    #[tokio::test]
    async fn root_locked_and_refused_sign_ins_get_no_code() {
        use config::meta::user::UserRole;

        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let run = now_micros();
        let (root, locked) = (format!("root{run}@x.io"), format!("locked{run}@x.io"));
        let root_id = add_user(&root, UserRole::Root).await;
        let locked_id = add_user(&locked, UserRole::User).await;
        db::sso_binding::set_retired_all(&locked, Some(&locked_id), true)
            .await
            .unwrap();
        let link = LinkPurpose::Link {
            identity: google("g1"),
            subject_kind: SubjectKind::Upstream,
        };
        for (name, email, account_id, purpose) in [
            ("root", root.as_str(), root_id.as_str(), link.clone()),
            ("locked", locked.as_str(), locked_id.as_str(), link),
            (
                "refused",
                &format!("nobody{run}@x.io"),
                "",
                LinkPurpose::Refused,
            ),
        ] {
            let cookie = config::utils::rand::generate_random_string(43);
            let ask = Ask {
                email,
                account_id,
                purpose,
                cookie: &cookie,
                user_agent: "",
                note: None,
            };
            assert_eq!(start_code(ask).await, Started::Held, "{name}");
            let held = db::sso_link::latest_for_browser(&sha256::digest(&cookie)).await;
            let held = held.unwrap().unwrap().0;
            assert_eq!(held.code_hash, None, "{name}");
            let tried = check_code(&cookie, "000000", now_micros()).await.unwrap().0;
            assert_eq!(tried, CodeVerdict::Wrong, "{name}");
        }
        assert_eq!(
            serde_json::to_value(code_answer(CodeVerdict::Wrong, None)).unwrap(),
            serde_json::json!({"status": "wrong"}),
            "the same answer with no code, as for a wrong one"
        );
        let email = format!("burst{run}@x.io");
        let cookies: Vec<String> = (0..6)
            .map(|_| config::utils::rand::generate_random_string(43))
            .collect();
        let asks = cookies.iter().map(|cookie| {
            start_code(Ask {
                email: &email,
                account_id: "",
                purpose: LinkPurpose::Refused,
                cookie,
                user_agent: "",
                note: None,
            })
        });
        let started = futures::future::join_all(asks).await;
        let stored = started.iter().filter(|s| **s == Started::Held).count();
        let limited = started
            .iter()
            .filter(|s| matches!(s, Started::Limited(_)))
            .count();
        assert_eq!((stored, limited), (LINKS_PER_EMAIL, 3), "{started:?}");
        let capped = format!("capped{run}@x.io");
        for at in 0..20 {
            db::sso_link::note_wrong_code(&capped, run - 1_000 + at)
                .await
                .unwrap();
        }
        let cookie = config::utils::rand::generate_random_string(43);
        let ask = Ask {
            email: &capped,
            account_id: "",
            purpose: LinkPurpose::Refused,
            cookie: &cookie,
            user_agent: "",
            note: None,
        };
        let started = start_code(ask).await;
        assert!(
            matches!(started, Started::Limited(s) if s > 86_000),
            "{started:?}"
        );
        let gone = resend_held(&format!("gone{run}"), None, &HeaderMap::new()).await;
        assert_eq!(
            gone,
            Started::Gone,
            "nothing to resend asks for a new sign-in"
        );
        // With email off a refusal still holds the browser's row, so its resend answers as one
        // owed a code does and never says which of the two it was.
        assert!(config::meta::sso::email_links_blocked().is_some());
        let audit = sign_in_audit(&format!("native{run}@x.io"), run);
        let jar = CookieJar::new();
        let native = refusal_response(audit.clone(), SsoRefusal::NativeUser, &jar, "google").await;
        let denied = policy_denied_response(audit, &jar, "google").await;
        let held = |page: &Response| {
            let set = page.headers().get_all(header::SET_COOKIE);
            set.iter()
                .filter_map(|value| value.to_str().ok()?.split(';').next()?.split_once('='))
                .find(|(name, _)| [LINK_COOKIE, LINK_COOKIE_SECURE].contains(name))
                .map(|(_, cookie)| cookie.to_string())
        };
        let location = denied
            .headers()
            .get(header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap();
        let page = openobserve_api_common::auth::sso_identity::SSO_EMAIL_DOMAIN_NOT_ACCEPTED;
        let named = format!("sso_error={page}");
        assert!(
            location.ends_with(&named),
            "a domain denial is named: {location}"
        );
        assert_eq!(held(&denied), None, "a domain denial holds no code");
        let cookie = held(&native).unwrap();
        let resent = resend_held(&cookie, None, &HeaderMap::new()).await;
        assert_ne!(resent, Started::Gone);
    }

    // The per-email limit holds a code request, and a limited one is audited as rate_limited.
    #[tokio::test]
    async fn a_limited_code_request_is_audited_as_rate_limited() {
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let run = now_micros();
        let email = format!("one-email-{run}@x.io");
        let mut started = Vec::new();
        for _ in 0..=LINKS_PER_EMAIL {
            let cookie = config::utils::rand::generate_random_string(43);
            let ask = Ask {
                email: &email,
                account_id: "",
                purpose: LinkPurpose::Refused,
                cookie: &cookie,
                user_agent: "",
                note: None,
            };
            started.push(start_code(ask).await);
        }
        assert!(
            matches!(started[LINKS_PER_EMAIL], Started::Limited(_)),
            "the per-email limit: {started:?}"
        );
        let pending = LoginFailure::SsoIdentityRefused(SsoRefusal::LinkPending);
        let sign_in = |started| {
            let row = audited_failure(&started, pending);
            Some(row.prepare(sign_in_audit(&email, run), StatusCode::FOUND, run))
        };
        let headers = HeaderMap::new();
        let code_request = |started, route| limited_audit(&started, &email, None, &headers, route);
        let limited = Started::Limited(1);
        #[rustfmt::skip]
        let rows = [
            ("limited sign-in", sign_in(limited), Some("rate_limited")),
            ("held sign-in", sign_in(Started::Held), Some("sso_link_pending")),
            ("limited resend", code_request(limited, RESEND_ROUTE), Some("rate_limited")),
            ("limited invite", code_request(limited, INVITE_ROUTE), Some("rate_limited")),
            ("sent invite", code_request(Started::Sent, INVITE_ROUTE), None),
        ];
        for (name, row, want) in rows {
            let reason = row.and_then(|row| row.response_meta.error_msg);
            assert_eq!(reason.as_deref(), want, "{name}");
        }
    }

    // A limited ask is stored with no code, so its page and resend act on it and never on the
    // browser's older ask; a code the browser holds for the same ask stays typeable.
    #[tokio::test]
    async fn a_limited_ask_is_the_one_its_page_resends() {
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let run = now_micros();
        let email = format!("limited{run}@x.io");
        let account = add_user(&email, config::meta::user::UserRole::User).await;
        let link = LinkPurpose::Link {
            identity: google(&format!("l{run}")),
            subject_kind: SubjectKind::Upstream,
        };
        let cookie = || config::utils::rand::generate_random_string(43);
        let (kept, older, new) = (cookie(), cookie(), cookie());
        let other = format!("other{run}@x.io");
        let refused = LinkPurpose::Refused;
        assert_eq!(
            start_code(ask(&other, "", refused, &older)).await,
            Started::Held
        );
        let newest = |cookie: &str| {
            let hash = sha256::digest(cookie);
            async move { db::sso_link::latest_for_browser(&hash).await.unwrap() }
        };
        assert_eq!(
            start_code(ask(&email, &account, link.clone(), &kept)).await,
            Started::Unsent
        );
        let code = newest(&kept).await.unwrap().0.code_hash;
        for _ in 1..LINKS_PER_EMAIL {
            let browser = cookie();
            start_code(ask(&email, &account, link.clone(), &browser)).await;
        }
        for (name, browser, want_code) in [
            ("a code it holds", &kept, code.clone()),
            ("an older ask for another email", &older, None),
            ("a new browser", &new, None),
        ] {
            let started = start_code(ask(&email, &account, link.clone(), browser)).await;
            assert!(
                matches!(started, Started::Limited(_)),
                "{name}: {started:?}"
            );
            let (row, _) = newest(browser).await.expect(name);
            assert_eq!(
                (row.email.as_str(), row.code_hash),
                (email.as_str(), want_code),
                "{name}"
            );
            let resent = resend_held(browser, None, &HeaderMap::new()).await;
            assert!(matches!(resent, Started::Limited(_)), "{name}: {resent:?}");
        }
        let (row, revision) = newest(&kept).await.unwrap();
        let raced = store_limited(&row, Some(revision + 1), Started::Limited(1)).await;
        assert_eq!(raced, Started::Failed, "a limited ask whose store raced");
    }

    // A redeem uses its code up first, as an invite or a Slack connect ticket is; a method the
    // code bound stays bound when the invite accept after it fails.
    #[tokio::test]
    async fn a_redeem_uses_its_code_up_even_when_a_step_fails() {
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let run = now_micros();
        let conf = get_config();
        for (name, finished) in [("invite", false), ("link", true)] {
            let email = format!("{name}@redeem{run}.io");
            let account_id = add_user(&email, config::meta::user::UserRole::User).await;
            let identity = google(&format!("{name}{run}"));
            let subject_kind = SubjectKind::Upstream;
            let purpose = if finished {
                LinkPurpose::Link {
                    identity: identity.clone(),
                    subject_kind,
                }
            } else {
                LinkPurpose::Invite {
                    org_id: format!("org{run}"),
                    invite_token: format!("token{run}"),
                    identity: identity.clone(),
                    subject_kind,
                }
            };
            let cookie = config::utils::rand::generate_random_string(43);
            let row = LinkRequest {
                email: email.clone(),
                purpose,
                cookie_hash: sha256::digest(&cookie),
                account_id,
                account_key: None,
                created_at: run,
                expires_at: run + 60_000_000,
                used_at: None,
                code_hash: Some(db::sso_link::code_hash(&cookie, "482913")),
                tries: 0,
                sends: vec![run],
            };
            assert!(db::sso_link::put(&row, None).await.unwrap());
            let (verdict, matched) = check_code(&cookie, "482913", run).await.unwrap();
            assert_eq!(verdict, CodeVerdict::Matched, "{name}");
            let (request, revision) = matched.unwrap();
            let redeemed = redeem_claimed(&request, revision, run, &conf, &HeaderMap::new()).await;
            assert_eq!(redeemed.is_ok(), finished, "{name}: {redeemed:?}");
            let bound = db::sso_binding::load(&email).await.unwrap();
            let state = bound.find(&identity).map(|binding| binding.state);
            assert_eq!(state, Some(BindingState::Bound), "{name}");
            let again = check_code(&cookie, "482913", run).await.unwrap().0;
            assert_eq!(again, CodeVerdict::Wrong, "{name}: the same code again");
        }
    }

    // A sign-up's code leaves a provisional pair and no row, and the sign-in it goes on to creates
    // the account; a code whose sign-in never came holds the email only until its pair expires.
    #[cfg(not(feature = "cloud"))]
    #[tokio::test]
    async fn a_redeemed_sign_up_code_lets_its_next_sign_in_create_the_account() {
        use common::meta::user::TokenValidationResponse;
        use openobserve_api_common::auth::{
            jwt::process_token,
            sso_binding::{DomainAuthority, LoginAction, LoginFacts, decide_login, identity_for},
            sso_identity::binding_subject,
        };
        use serde_json::Value;

        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        db::sso_binding::cache().await.unwrap();
        // The sign-in joins the default org, which a fresh meta store does not hold yet.
        let _ =
            openobserve_core::organization::check_and_create_org_without_ofga(config::DEFAULT_ORG)
                .await;
        let run = now_micros();
        let email = format!("new@signup{run}.io");
        let user_id = format!("new{run}");
        let mut sub = vec![0x0a, user_id.len() as u8];
        sub.extend(user_id.bytes());
        sub.extend([0x12, 5]);
        sub.extend(b"local");
        let sub = base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, sub);
        let (identity, subject_kind) = identity_for(&binding_subject(&sub).unwrap(), None, &email);
        let account = || infra::table::users::get_id_by_email(&email);
        let max_age = i64::try_from(db::sso_binding::PROVISIONAL_MAX_AGE.as_micros()).unwrap();
        let left_at = run - max_age - 1;
        let left = google(&format!("left{run}"));
        redeem_sign_up(&email, &left, left_at).await.unwrap();
        let held = redeem_sign_up(&email, &identity, left_at + 1).await;
        let held = held.unwrap_err().to_string();
        assert!(held.contains("another method holds the email"), "{held}");
        redeem_sign_up(&email, &identity, run).await.unwrap();
        assert_eq!(
            account().await.unwrap(),
            None,
            "no row until the next sign-in"
        );
        let current = db::sso_binding::load(&email).await.unwrap();
        let (pair, revision) = db::sso_binding::get_pair(&identity).await.unwrap().unwrap();
        assert_eq!(
            (pair.state, pair.bind_method),
            (BindingState::Provisional, BindMethod::Link)
        );
        let facts = LoginFacts {
            email: &email,
            identity: &identity,
            subject_kind,
            entry: None,
            current: &current,
            pair: Some((&pair, revision)),
            account_id: None,
            sign_up_id: Some("next"),
            sign_up_token: Some("h"),
            smtp_enabled: true,
            smtp_configured: true,
            domain: &DomainAuthority::Policy,
            password_row: false,
            invite_proven: false,
        };
        let LoginAction::Write { binding, .. } = decide_login(&facts, now_micros()) else {
            panic!("the sign-in after the code writes its sign-up binding");
        };
        assert_eq!(binding.bind_method, BindMethod::SignUp);

        let validation = TokenValidationResponse {
            user_name: String::new(),
            family_name: String::new(),
            given_name: String::new(),
            is_internal_user: false,
            user_email: email.clone(),
            is_valid: true,
            user_role: None,
        };
        let claims = std::collections::HashMap::from([
            ("email".to_string(), Value::String(email.clone())),
            ("sub".to_string(), Value::String(sub)),
            ("iat".to_string(), Value::from(run / 1_000_000)),
        ]);
        let token = jsonwebtoken::TokenData {
            header: jsonwebtoken::Header::default(),
            claims,
        };
        let signed_in = process_token((validation, Some(token)), "t", "/config/redirect", None);
        let signed_in = signed_in.await;
        assert!(matches!(signed_in, Ok(None)), "{signed_in:?}");
        let row = account().await.unwrap();
        assert!(row.is_some(), "the sign-in created the account");
        let (made, _) = db::sso_binding::get_pair(&identity).await.unwrap().unwrap();
        assert_eq!(
            (made.state, made.bind_method, made.account_id),
            (BindingState::Bound, BindMethod::SignUp, row)
        );
    }

    // Only a code that went out reads as emailed to the admin; an unsent one offers Allow.
    #[tokio::test]
    async fn a_sent_code_is_listed_with_its_send_time() {
        let _ = infra::db::create_table().await;
        let domain = format!("sent{}.io", now_micros());
        for sent in [true, false] {
            let required = LinkRequired {
                email: format!("{sent}@{domain}"),
                identity: google(&format!("g-{sent}")),
                subject_kind: SubjectKind::Upstream,
                account_id: "acct".into(),
                sign_up: false,
            };
            note_link(&required, sent).await;
        }
        let listed = db::sso_refused::list(&domain, now_micros()).await.unwrap();
        let mut marked: Vec<(String, bool)> = listed
            .records
            .into_iter()
            .map(|r| (r.email, r.link_sent_at.is_some()))
            .collect();
        marked.sort();
        let want = [
            (format!("false@{domain}"), false),
            (format!("true@{domain}"), true),
        ];
        assert_eq!(marked, want);
    }

    #[test]
    fn an_accepted_invite_lands_on_home_in_the_joined_org() {
        let mut conf = Config::default();
        conf.common.web_url = "https://observe.example/".to_string();
        conf.common.base_uri = "/o2/".to_string();
        assert_eq!(
            joined_org_home(&conf, "acme_1"),
            "https://observe.example/o2/web/?org_identifier=acme_1"
        );
    }
}
