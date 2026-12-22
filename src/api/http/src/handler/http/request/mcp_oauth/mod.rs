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

//! `/oauth/*`, the MCP authorization server's HTTP side: sessions, throttles, the DB cap and the
//! wire format. The checks and state changes are in `openobserve_core::mcp_oauth`.

pub mod admin;

use std::{net::IpAddr, sync::LazyLock, time::Duration};

use axum::{
    Form, Json,
    body::Bytes,
    extract::{
        Extension, Query, RawQuery, Request,
        rejection::{FormRejection, QueryRejection},
    },
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use config::{
    axum::middlewares::RealIp,
    get_config,
    metrics::mcp_oauth::{MCP_OAUTH_STORE_UNAVAILABLE_TOTAL, MCP_OAUTH_THROTTLED_TOTAL},
    utils::{delegation::Keys, json, time::now_micros},
};
use infra::mcp_oauth::policy;
use openobserve_api_common::auth::{
    sso_binding::AuthorityRead, sso_identity::check_sso_request, validator::validate_native_session,
};
use openobserve_api_management::request::{
    audit_user_agent,
    public_rate_limit::{Counters, UNKNOWN_IP, oauth_too_many_requests},
};
use openobserve_core::{
    authz::unavailable::{self as authz, SITE_PERMISSION_CHECK, list_unavailable},
    mcp_oauth::{
        self, Refusal,
        authorize::{self, AuthorizeQuery, Client, Outcome},
        consent::{self, Allowed, Asker, Context, Prepared, Unbound},
        email, metadata_doc, register,
        token::{self, CodeRequest, RefreshRequest, TokenError},
    },
    session::NATIVE_SESSION_PREFIX,
};
use serde::Deserialize;
use tokio::sync::{Semaphore, SemaphorePermit};
use url::Url;

pub const MAX_BODY_BYTES: usize = 64 * 1024;
const MINUTE: Duration = Duration::from_secs(60);
const CONSENT_COOKIE: &str = "__Host-o2_consent";
const CSRF_HEADER: &str = "x-o2-csrf";
const DB_CALL_CAP: usize = 32;
// A few fetches at once per node; each holds a socket for up to 5 s and 16 KB of body.
const DOC_FETCH_CAP: usize = 8;
const DOC_MISSES_PER_USER: u32 = 3;
const DOC_MISSES_PER_DOMAIN: u32 = 10;
const MICROS: i64 = 1_000_000;

/// One cap across `/oauth/*` on top of the DB pool (§4); a request over it gets 503.
static DB_PERMITS: Semaphore = Semaphore::const_new(DB_CALL_CAP);
static DOC_FETCH_PERMITS: Semaphore = Semaphore::const_new(DOC_FETCH_CAP);
static LIMITS: LazyLock<Limits> = LazyLock::new(Limits::default);

/// Per-node throttles (§4); none needs to be exact, the meta-store claims keep codes single-use.
#[derive(Default)]
struct Limits {
    register: Counters,
    authorize: Counters,
    requests: Counters,
    consent: Counters,
    token: Counters,
    revoke: Counters,
    doc_user: Counters,
    doc_domain: Counters,
}

#[derive(Clone, Copy, Debug)]
enum Endpoint {
    Register,
    Authorize,
    Requests,
    Consent,
    Token,
    Revoke,
}

impl Endpoint {
    fn name(self) -> &'static str {
        match self {
            Self::Register => "register",
            Self::Authorize => "authorize",
            Self::Requests => "requests",
            Self::Consent => "consent",
            Self::Token => "token",
            Self::Revoke => "revoke",
        }
    }

    fn per_minute(self) -> u32 {
        match self {
            Self::Register => 10,
            Self::Authorize | Self::Token => 60,
            Self::Requests | Self::Consent | Self::Revoke => 30,
        }
    }

    fn counters(self) -> &'static Counters {
        let limits = &*LIMITS;
        match self {
            Self::Register => &limits.register,
            Self::Authorize => &limits.authorize,
            Self::Requests => &limits.requests,
            Self::Consent => &limits.consent,
            Self::Token => &limits.token,
            Self::Revoke => &limits.revoke,
        }
    }
}

/// The signed-in person `require_interactive_session` resolved, with the session proving it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Session {
    session_id: String,
    user_id: String,
    email: String,
    signed_in_at: i64,
}

/// The identity a stored IdP token proves.
struct DexIdentity {
    email: String,
    sub: Option<String>,
    iat: Option<i64>,
}

#[derive(Debug, Default, Deserialize)]
pub struct ConsentForm {
    req: Option<String>,
    decision: Option<String>,
    remote_machine: Option<String>,
    /// `read` or `role`; consent stores no more than the screen offered and the role allows.
    access: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct TokenForm {
    grant_type: Option<String>,
    code: Option<String>,
    redirect_uri: Option<String>,
    client_id: Option<String>,
    code_verifier: Option<String>,
    resource: Option<String>,
    refresh_token: Option<String>,
    scope: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
pub struct RevokeForm {
    token: Option<String>,
    client_id: Option<String>,
}

/// `POST /oauth/register`: loopback clients only; nothing is stored.
pub async fn register(real_ip: Option<Extension<RealIp>>, body: Bytes) -> Response {
    if let Some(refused) = throttled(Endpoint::Register, client_ip(&real_ip)) {
        return refused;
    }
    let Some(request) = register::parse_request(&body) else {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_client_metadata");
    };
    let keys = match keys().await {
        Ok(keys) => keys,
        Err(refused) => return refused,
    };
    match register::register(keys, &request, now_micros() / MICROS) {
        Ok(registered) => (StatusCode::CREATED, Json(registered)).into_response(),
        Err(e) => oauth_error(StatusCode::BAD_REQUEST, e.code()),
    }
}

/// `GET /oauth/authorize`: a valid request goes on to the consent page with the same query.
pub async fn authorize(
    real_ip: Option<Extension<RealIp>>,
    query: Result<Query<AuthorizeQuery>, QueryRejection>,
    RawQuery(raw): RawQuery,
) -> Response {
    if let Some(refused) = throttled(Endpoint::Authorize, client_ip(&real_ip)) {
        return refused;
    }
    let Ok(Query(query)) = query else {
        return error_page("request", None);
    };
    let Some(_permit) = permit() else {
        return busy();
    };
    let (keys, issuer) = match keys_and_issuer().await {
        Ok(found) => found,
        Err(refused) => return refused,
    };
    let document_client = query
        .client_id
        .as_deref()
        .is_some_and(|id| id.starts_with("https://"));
    let blocked = if document_client {
        match policy::blocked_domains().await {
            Ok(blocked) => blocked.to_vec(),
            Err(e) => return unavailable(e),
        }
    } else {
        Vec::new()
    };
    match authorize::authorize(keys, &issuer, &query, &blocked) {
        Outcome::Consent => found(&format!(
            "{}/web/oauth/consent?{}",
            base_uri(),
            raw.unwrap_or_default()
        )),
        Outcome::ErrorPage(code) => error_page(code, None),
        Outcome::RedirectError(location) => found(&location),
    }
}

/// `POST /oauth/requests`: checks the session, fetches the client's document when needed, and
/// returns the screen, the signed `req` and the consent cookie.
pub async fn requests(
    real_ip: Option<Extension<RealIp>>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if let Some(refused) = throttled(Endpoint::Requests, client_ip(&real_ip)) {
        return refused;
    }
    let Some(db) = permit() else {
        return busy();
    };
    let session = match require_interactive_session(&headers, true).await {
        Ok(session) => session,
        Err(refused) => return refused,
    };
    let Ok(query) = json::from_slice::<AuthorizeQuery>(&body) else {
        return oauth_error(StatusCode::BAD_REQUEST, "request");
    };
    let (keys, issuer) = match keys_and_issuer().await {
        Ok(found) => found,
        Err(refused) => return refused,
    };
    let Some(client) = query
        .client_id
        .as_deref()
        .and_then(|id| Client::identify(keys, id))
    else {
        return oauth_error(StatusCode::BAD_REQUEST, "client");
    };
    let blocked = match policy::blocked_domains().await {
        Ok(blocked) => blocked.to_vec(),
        Err(e) => return unavailable(e),
    };
    if mcp_oauth::is_blocked(client.domain(), &blocked) {
        return refusal(Refusal::AppNotAllowed(mcp_oauth::AppReason::Blocked));
    }
    // The DB cap covers DB calls only, so slow client documents cannot starve the other endpoints.
    drop(db);
    let document = match &client {
        Client::Registered { .. } => None,
        Client::Document { url, domain } => match document_for(url, domain, &session.user_id).await
        {
            Ok(document) => Some(document),
            Err(refused) => return refused,
        },
    };
    let Some(_permit) = permit() else {
        return busy();
    };
    let validated = match authorize::validate(keys, &issuer, &query, document.as_ref(), &blocked) {
        Ok(validated) => validated,
        Err(code) => return oauth_error(StatusCode::BAD_REQUEST, code),
    };
    let region = mcp_oauth::keys::region();
    let ctx = Context {
        keys,
        issuer: &issuer,
        region: &region,
        now: now_micros(),
        user_agent: None,
    };
    // One per browser and kept, so a second tab or a finished consent never ends another request.
    let known = cookie(&headers, CONSENT_COOKIE).filter(|browser| !browser.is_empty());
    let browser = known.map_or_else(consent::new_browser_cookie, str::to_string);
    let asker = asker(&session, &browser);
    match consent::prepare(ctx, asker, &validated, query.org.as_deref()).await {
        Ok(Prepared::Ready(view)) => {
            let mut response = Json(view).into_response();
            if known.is_none() {
                set_cookie(&mut response, &format!("{CONSENT_COOKIE}={browser}"));
            }
            response
        }
        Ok(Prepared::SignedOut) => oauth_error(StatusCode::UNAUTHORIZED, "session"),
        Ok(Prepared::Refused(refused)) => refusal(refused),
        Err(e) => failed(e),
    }
}

/// `POST /oauth/consent`: reads only `req`, `decision`, `access` and `remote_machine` from the
/// form.
pub async fn consent(
    real_ip: Option<Extension<RealIp>>,
    headers: HeaderMap,
    form: Result<Form<ConsentForm>, FormRejection>,
) -> Response {
    let ip = client_ip(&real_ip);
    if let Some(refused) = throttled(Endpoint::Consent, ip) {
        return refused;
    }
    if let Some(refused) = too_large(&form) {
        return refused;
    }
    if !https_ok(&get_config().common.web_url) {
        return error_page("https_required", None);
    }
    let Some(_permit) = permit() else {
        return busy();
    };
    let web_url = get_config().common.web_url.clone();
    let session = match interactive_session(&headers, &web_url, false, verify_dex).await {
        Ok(Some(session)) => session,
        Ok(None) => return session_changed("no_session"),
        Err(e) => return unavailable(e),
    };
    let (keys, issuer) = match keys_and_issuer().await {
        Ok(found) => found,
        Err(refused) => return refused,
    };
    let Ok(Form(form)) = form else {
        return error_page("expired", None);
    };
    let req = form.req.unwrap_or_default();
    let region = mcp_oauth::keys::region();
    let Some(claims) = consent::open_request(keys, &req, now_micros() / MICROS)
        .filter(|claims| claims.region == region)
    else {
        return error_page("expired", None);
    };
    let asker = asker(
        &session,
        cookie(&headers, CONSENT_COOKIE).unwrap_or_default(),
    );
    match consent::bound_to(&claims, asker) {
        Ok(()) => {}
        Err(Unbound::OtherBrowser) => return error_page("expired", None),
        Err(unbound) => return session_changed(&format!("{unbound:?}")),
    }
    let user_agent = audit_user_agent(&headers);
    let ctx = Context {
        keys,
        issuer: &issuer,
        region: &region,
        now: now_micros(),
        user_agent: user_agent.as_deref(),
    };
    match form.decision.as_deref() {
        Some("allow") => {
            let remote = form
                .remote_machine
                .as_deref()
                .is_some_and(|v| matches!(v, "true" | "on" | "1"));
            let access = match form.access.as_deref() {
                Some("role") => mcp_oauth::ACCESS_ROLE,
                _ => mcp_oauth::ACCESS_READ,
            };
            match consent::allow(ctx, &claims, access, remote, ip).await {
                Ok(Allowed::Redirect { location, notice }) => {
                    tokio::spawn(email::send(*notice, issuer.clone()));
                    found(&location)
                }
                Ok(Allowed::Expired) => error_page("expired", None),
                Ok(Allowed::NotAllowed(refused)) => {
                    consent::record_refusal(ctx, &claims, refused, ip).await;
                    not_allowed_page(refused)
                }
                Err(e) => failed(e),
            }
        }
        Some("cancel") => match consent::cancel(ctx, &claims, ip).await {
            Some(location) => found(&location),
            None => error_page("expired", None),
        },
        _ => error_page("expired", None),
    }
}

/// `POST /oauth/token`: `authorization_code` or `refresh_token`, form-encoded.
pub async fn token(
    real_ip: Option<Extension<RealIp>>,
    headers: HeaderMap,
    form: Result<Form<TokenForm>, FormRejection>,
) -> Response {
    let ip = client_ip(&real_ip);
    if let Some(refused) = throttled(Endpoint::Token, ip) {
        return refused;
    }
    if let Some(refused) = too_large(&form) {
        return refused;
    }
    let Ok(Form(form)) = form else {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Some(_permit) = permit() else {
        return busy();
    };
    let (keys, issuer) = match keys_and_issuer().await {
        Ok(found) => found,
        Err(refused) => return refused,
    };
    let region = mcp_oauth::keys::region();
    let user_agent = audit_user_agent(&headers);
    let ctx = Context {
        keys,
        issuer: &issuer,
        region: &region,
        now: now_micros(),
        user_agent: user_agent.as_deref(),
    };
    let outcome = match form.grant_type.as_deref() {
        Some("authorization_code") => {
            let (Some(code), Some(redirect_uri), Some(client_id), Some(code_verifier)) = (
                form.code,
                form.redirect_uri,
                form.client_id,
                form.code_verifier,
            ) else {
                return oauth_error(StatusCode::BAD_REQUEST, "invalid_request");
            };
            let request = CodeRequest {
                code,
                redirect_uri,
                client_id,
                code_verifier,
                resource: form.resource,
            };
            token::redeem(ctx, ip, &request).await.map(|issued| {
                issued.map(|issued| {
                    if let Some(notice) = issued.notice {
                        tokio::spawn(email::send(*notice, issuer.clone()));
                    }
                    issued.pair
                })
            })
        }
        Some("refresh_token") => {
            let (Some(refresh_token), Some(client_id)) = (form.refresh_token, form.client_id)
            else {
                return oauth_error(StatusCode::BAD_REQUEST, "invalid_request");
            };
            let request = RefreshRequest {
                refresh_token,
                client_id,
                scope: form.scope,
            };
            token::refresh(ctx, ip, &request).await
        }
        Some(_) => Ok(Err(TokenError::UnsupportedGrantType)),
        None => Ok(Err(TokenError::InvalidRequest)),
    };
    match outcome {
        Ok(Ok(pair)) => Json(pair).into_response(),
        Ok(Err(e)) => oauth_error(StatusCode::BAD_REQUEST, e.code()),
        Err(e) => failed(e),
    }
}

/// `POST /oauth/revoke` (RFC 7009): 200 unless another client names the token or it is an access
/// token, 503 when the store failed.
pub async fn revoke(
    real_ip: Option<Extension<RealIp>>,
    headers: HeaderMap,
    form: Result<Form<RevokeForm>, FormRejection>,
) -> Response {
    let ip = client_ip(&real_ip);
    if let Some(refused) = throttled(Endpoint::Revoke, ip) {
        return refused;
    }
    if let Some(refused) = too_large(&form) {
        return refused;
    }
    let Ok(Form(form)) = form else {
        return oauth_error(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Some(_permit) = permit() else {
        return busy();
    };
    let (keys, issuer) = match keys_and_issuer().await {
        Ok(found) => found,
        Err(refused) => return refused,
    };
    let region = mcp_oauth::keys::region();
    let user_agent = audit_user_agent(&headers);
    let ctx = Context {
        keys,
        issuer: &issuer,
        region: &region,
        now: now_micros(),
        user_agent: user_agent.as_deref(),
    };
    let token = form.token.unwrap_or_default();
    let client_id = form.client_id.unwrap_or_default();
    match token::revoke(ctx, ip, &token, &client_id).await {
        Ok(Ok(())) => StatusCode::OK.into_response(),
        Ok(Err(e)) => oauth_error(StatusCode::BAD_REQUEST, e.code()),
        Err(e) => failed(e),
    }
}

/// The routes are built before the key loads, so a sealed key without its master key turns them off
/// here; they answer like an unrouted path.
pub async fn require_usable_key(request: Request, next: Next) -> Response {
    if !mcp_oauth::keys::key_usable() {
        return StatusCode::UNAUTHORIZED.into_response();
    }
    next.run(request).await
}

/// Every `/oauth/*` response refuses framing and caching.
pub async fn security_headers(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("frame-ancestors 'none'"),
    );
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    response
}

/// §7's `require_interactive_session`: the `auth_tokens` cookie only, its row read uncached,
/// a person rather than an assumed service account, and a same-origin call.
async fn require_interactive_session(headers: &HeaderMap, json: bool) -> Result<Session, Response> {
    match interactive_session(headers, &get_config().common.web_url, json, verify_dex).await {
        Ok(Some(session)) => Ok(session),
        Ok(None) => Err(oauth_error(StatusCode::UNAUTHORIZED, "session")),
        Err(e) => Err(unavailable(e)),
    }
}

fn asker<'a>(session: &'a Session, browser: &'a str) -> Asker<'a> {
    Asker {
        user_id: &session.user_id,
        session_id: &session.session_id,
        signed_in_at: session.signed_in_at,
        browser,
    }
}

/// `Ok(None)` is a refusal; `verify_dex` turns a stored IdP token into its identity.
async fn interactive_session<F, Fut>(
    headers: &HeaderMap,
    web_url: &str,
    json: bool,
    verify_dex: F,
) -> anyhow::Result<Option<Session>>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Option<DexIdentity>>,
{
    let csrf_ok = !json
        || headers
            .get(CSRF_HEADER)
            .is_some_and(|v| v.as_bytes() == b"1");
    if !csrf_ok || !same_origin(web_url, headers) {
        return Ok(None);
    }
    let Some(session_id) = openobserve_core::auth::cookie_session_id(headers) else {
        return Ok(None);
    };
    // Routers run no session watch, so the cached `db::session::get` could outlive a sign-out.
    let Some(row) = ::db::session::get_record(&session_id).await? else {
        return Ok(None);
    };
    let stored = row.access_token;
    let email = if let Some(email) = stored.strip_prefix(NATIVE_SESSION_PREFIX) {
        // Judged as on the org list, the route every signed-in person may call.
        let checked = validate_native_session(email, "organizations").await;
        if !checked.is_ok_and(|res| res.is_valid) {
            return Ok(None);
        }
        email.to_string()
    } else if stored.starts_with("Basic ") {
        // Assume-service-account sessions store the account's Basic credential.
        return Ok(None);
    } else {
        let token = stored.strip_prefix("Bearer ").unwrap_or(&stored).trim();
        let Some(DexIdentity { email, sub, iat }) = verify_dex(token.to_string()).await else {
            return Ok(None);
        };
        // Consent, the one form post, reads the primary: a session made after a revoke's last
        // cut-off is stopped only by the retired binding, which this node may not have heard of.
        let read = if json {
            AuthorityRead::Cached
        } else {
            AuthorityRead::Primary
        };
        if check_sso_request(&email, sub.as_deref(), iat, token, None, "/oauth", read)
            .await
            .is_err()
        {
            return Ok(None);
        }
        email
    };
    let Some(user_id) = infra::table::users::get_id_by_email(&email).await? else {
        return Ok(None);
    };
    Ok(Some(Session {
        session_id,
        user_id,
        email,
        signed_in_at: row.created_at,
    }))
}

async fn verify_dex(token: String) -> Option<DexIdentity> {
    let exchange_connector = &o2_dex::config::get_config().token_exchange_connector_id;
    let purpose = common::utils::jwt::TokenPurpose::Request { exchange_connector };
    let (verified, data) = common::utils::jwt::verify_dex_token(&token, purpose, true)
        .await
        .ok()
        .filter(|(verified, _)| verified.is_valid)?;
    let claim = |name| data.as_ref().and_then(|data| data.claims.get(name));
    Some(DexIdentity {
        email: verified.user_email,
        sub: claim("sub").and_then(|sub| sub.as_str().map(str::to_string)),
        iat: claim("iat").and_then(json::Value::as_i64),
    })
}

/// `Origin`, or `Referer` when it is absent, must be `web_url`'s origin; CORS extras don't count.
fn same_origin(web_url: &str, headers: &HeaderMap) -> bool {
    let Some(expected) = origin_of(web_url) else {
        return false;
    };
    headers
        .get(header::ORIGIN)
        .or_else(|| headers.get(header::REFERER))
        .and_then(|v| v.to_str().ok())
        .and_then(origin_of)
        .is_some_and(|sent| sent == expected)
}

fn origin_of(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok()?;
    matches!(url.scheme(), "http" | "https").then(|| url.origin().ascii_serialization())
}

/// A `__Host-` cookie needs a secure context: https, or plain http on a loopback host.
fn https_ok(web_url: &str) -> bool {
    Url::parse(web_url).is_ok_and(|url| {
        url.scheme() == "https"
            || (url.scheme() == "http"
                && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
    })
}

/// A cache miss is throttled per user and per registrable domain, then fetched.
async fn document_for(
    url: &Url,
    domain: &str,
    user_id: &str,
) -> Result<metadata_doc::ClientDocument, Response> {
    if let Some(document) = metadata_doc::cached(url.as_str()) {
        return Ok(document);
    }
    let limits = &*LIMITS;
    if limits
        .doc_user
        .over_budget(user_id, MINUTE, DOC_MISSES_PER_USER)
        || limits
            .doc_domain
            .over_budget(domain, MINUTE, DOC_MISSES_PER_DOMAIN)
    {
        MCP_OAUTH_THROTTLED_TOTAL
            .with_label_values(&["metadata_document"])
            .inc();
        return Err(oauth_too_many_requests(MINUTE));
    }
    let Ok(_fetching) = DOC_FETCH_PERMITS.try_acquire() else {
        return Err(busy());
    };
    metadata_doc::fetch(url, domain).await.map_err(|e| {
        log::info!("[MCP_OAUTH] {domain}: {e}");
        oauth_error(StatusCode::UNPROCESSABLE_ENTITY, "metadata_document")
    })
}

async fn keys() -> Result<&'static Keys, Response> {
    mcp_oauth::keys::keys().await.map_err(unavailable)
}

async fn keys_and_issuer() -> Result<(&'static Keys, String), Response> {
    let keys = keys().await?;
    let issuer =
        mcp_oauth::keys::o2_issuer().ok_or_else(|| unavailable("ZO_WEB_URL is not a valid URL"))?;
    Ok((keys, issuer))
}

fn base_uri() -> String {
    get_config()
        .common
        .base_uri
        .trim_end_matches('/')
        .to_string()
}

fn client_ip(real_ip: &Option<Extension<RealIp>>) -> Option<IpAddr> {
    real_ip.as_ref().map(|Extension(RealIp(ip))| *ip)
}

/// IPv4 by address, IPv6 by /64, or /48 for registration (§4); unresolved ones share a bucket.
fn throttle_key(ip: Option<IpAddr>, endpoint: Endpoint) -> String {
    let Some(ip) = ip.map(|ip| ip.to_canonical()) else {
        return UNKNOWN_IP.to_string();
    };
    match ip {
        IpAddr::V4(v4) => v4.to_string(),
        IpAddr::V6(v6) => {
            let s = v6.segments();
            let (net, prefix) = match endpoint {
                Endpoint::Register => ([s[0], s[1], s[2], 0], 48),
                _ => ([s[0], s[1], s[2], s[3]], 64),
            };
            let net = std::net::Ipv6Addr::new(net[0], net[1], net[2], net[3], 0, 0, 0, 0);
            format!("{net}/{prefix}")
        }
    }
}

fn throttled(endpoint: Endpoint, ip: Option<IpAddr>) -> Option<Response> {
    let key = throttle_key(ip, endpoint);
    if !endpoint
        .counters()
        .over_budget(&key, MINUTE, endpoint.per_minute())
    {
        return None;
    }
    MCP_OAUTH_THROTTLED_TOTAL
        .with_label_values(&[endpoint.name()])
        .inc();
    Some(oauth_too_many_requests(MINUTE))
}

fn permit() -> Option<SemaphorePermit<'static>> {
    DB_PERMITS.try_acquire().ok()
}

fn busy() -> Response {
    with_retry_after(oauth_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "temporarily_unavailable",
    ))
}

/// A store, key or fetch failure: 503, never a pass, and no detail to the caller.
fn unavailable(e: impl std::fmt::Display) -> Response {
    MCP_OAUTH_STORE_UNAVAILABLE_TOTAL.inc();
    log::error!("[MCP_OAUTH] store unavailable: {e}");
    busy()
}

/// An OpenFGA outage is the standard authz 503 plus OAuth's `error`, so OAuth clients can parse
/// it; any other error is a store outage.
fn failed(e: anyhow::Error) -> Response {
    let Some(outage) = list_unavailable(&e) else {
        return unavailable(e);
    };
    let oauth = json::json!({ "error": "temporarily_unavailable" });
    let extra = oauth.as_object().cloned().unwrap_or_default();
    authz::authz_unavailable_response_with(authz::unavailable(SITE_PERMISSION_CHECK, outage), extra)
}

fn with_retry_after(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    response
}

fn too_large<T>(form: &Result<Form<T>, FormRejection>) -> Option<Response> {
    let status = form.as_ref().err()?.status();
    (status == StatusCode::PAYLOAD_TOO_LARGE).then(|| oauth_error(status, "invalid_request"))
}

fn oauth_error(status: StatusCode, code: &str) -> Response {
    (status, Json(json::json!({ "error": code }))).into_response()
}

fn refusal(refused: Refusal) -> Response {
    let mut body = json::json!({ "error": refused.code() });
    if let Some(reason) = refused.reason() {
        body["reason"] = json::json!(reason);
    }
    if let Some(minutes) = refused.retry_minutes(now_micros()) {
        body["minutes"] = json::json!(minutes);
    }
    (StatusCode::FORBIDDEN, Json(body)).into_response()
}

fn found(location: &str) -> Response {
    match HeaderValue::from_str(location) {
        Ok(value) => (StatusCode::FOUND, [(header::LOCATION, value)]).into_response(),
        Err(_) => error_page("request", None),
    }
}

/// O2's own error page (B4); every code is one of §7's, never a detail.
fn error_page(code: &str, reason: Option<&str>) -> Response {
    let reason = reason.map(|r| format!("&reason={r}")).unwrap_or_default();
    error_redirect(&format!("code={code}{reason}"))
}

/// One page for every way the consent's sign-in changed; the cause goes to the log only.
fn session_changed(cause: &str) -> Response {
    log::info!("[MCP_OAUTH] consent refused: sign-in changed cause={cause}");
    error_page("session", None)
}

fn not_allowed_page(refused: Refusal) -> Response {
    let reason = refused.reason().unwrap_or(refused.code());
    let minutes = refused
        .retry_minutes(now_micros())
        .map(|m| format!("&minutes={m}"))
        .unwrap_or_default();
    error_redirect(&format!("code=not_allowed&reason={reason}{minutes}"))
}

fn error_redirect(query: &str) -> Response {
    let location = format!("{}/web/oauth/error?{query}", base_uri());
    (
        StatusCode::FOUND,
        [(
            header::LOCATION,
            HeaderValue::from_str(&location).unwrap_or(HeaderValue::from_static("/")),
        )],
    )
        .into_response()
}

/// Always Secure, HttpOnly, SameSite=Lax and `Path=/`, whatever the cookie settings say.
fn set_cookie(response: &mut Response, cookie: &str) {
    let value = format!("{cookie}; Path=/; Secure; HttpOnly; SameSite=Lax");
    if let Ok(value) = HeaderValue::from_str(&value) {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
}

fn cookie<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    headers
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .find_map(|(key, value)| (key == name).then_some(value))
}

#[cfg(test)]
mod tests {
    use ::db::sso_binding::{self, BindMethod, Binding, BindingState, EmailGuard, Identity};
    use axum::extract::FromRequest;
    use config::{
        meta::user::UserRole,
        utils::{
            base64,
            delegation::{self, REQUEST_FAMILY},
        },
    };
    use infra::mcp_oauth::grant;
    use o2_enterprise::enterprise::domain_management::{
        db::set_domain_management_config, meta::DomainManagementConfig,
    };
    use openobserve_api_common::auth::{sso_binding::identity_for, sso_identity::binding_subject};
    use openobserve_core::mcp_oauth::{
        consent::{GrantSeen, Mode, RequestClaims, browser_hash, session_hash},
        test_support::{claims, keys, member},
    };

    use super::*;

    const WEB: &str = "https://o2.example.com";
    const DEX_TOKEN: &str = "eyJ.dex.token";

    async fn session_row(token: &str) -> String {
        infra::table::sessions::create_table().await.unwrap();
        let session_id = config::ider::uuid();
        let now = now_micros();
        ::db::session::set_with_expiry(&session_id, token, now, now + 3_600_000_000)
            .await
            .unwrap();
        session_id
    }

    /// A Dex `sub` for `email` through the `local` connector.
    fn dex_sub(email: &str) -> String {
        let len = char::from(u8::try_from(email.len()).unwrap());
        let proto = format!("\n{len}{email}\u{12}\u{5}local");
        let engine = ::base64::engine::general_purpose::URL_SAFE_NO_PAD;
        ::base64::Engine::encode(&engine, proto)
    }

    /// Binds `email` to its `dex_sub`, as its first SSO sign-in does.
    async fn bound(email: &str) -> Identity {
        let subject = binding_subject(&dex_sub(email)).unwrap();
        let (identity, subject_kind) = identity_for(&subject, None, email);
        let binding = Binding {
            identity: identity.clone(),
            email: email.to_string(),
            state: BindingState::Bound,
            subject_kind,
            bind_method: BindMethod::Sighting,
            remap_from: None,
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: false,
            moved_to: None,
            retired_at: None,
            account_id: infra::table::users::get_id_by_email(email).await.unwrap(),
            created_at: 1,
            updated_at: 1,
        };
        sso_binding::commit(&binding, None, EmailGuard::Latest)
            .await
            .unwrap();
        sso_binding::cache().await.unwrap();
        identity
    }

    fn auth_cookie(session_id: &str) -> String {
        let tokens =
            json::json!({"access_token": format!("session {session_id}"), "refresh_token": ""});
        format!("auth_tokens={}", base64::encode(&tokens.to_string()))
    }

    fn headers(pairs: &[(&str, String)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in pairs {
            headers.append(
                header::HeaderName::from_bytes(name.as_bytes()).unwrap(),
                HeaderValue::from_str(value).unwrap(),
            );
        }
        headers
    }

    fn signed_in(session_id: &str, origin: &str) -> Vec<(&'static str, String)> {
        vec![
            ("cookie", auth_cookie(session_id)),
            ("origin", origin.to_string()),
            (CSRF_HEADER, "1".to_string()),
        ]
    }

    /// The session id accepted, with a stand-in Dex check that knows one token.
    async fn accepted(
        pairs: &[(&str, String)],
        web_url: &str,
        json: bool,
        email: &str,
    ) -> Option<String> {
        let identity = DexIdentity {
            email: email.to_string(),
            sub: Some(dex_sub(email)),
            iat: Some(now_micros() / MICROS),
        };
        let verify = move |token: String| async move { (token == DEX_TOKEN).then_some(identity) };
        interactive_session(&headers(pairs), web_url, json, verify)
            .await
            .unwrap()
            .map(|session| session.session_id)
    }

    #[tokio::test]
    async fn interactive_session_outcomes() {
        let (_, email) = member("mcp_session", UserRole::User).await;
        let native = session_row(&format!("{NATIVE_SESSION_PREFIX}{email}")).await;
        let identity = bound(&email).await;
        let dex = session_row(DEX_TOKEN).await;
        let assumed = session_row(&format!("Basic {}", base64::encode("sa@example.com:tok"))).await;
        let (_, account) = member("mcp_session", UserRole::ServiceAccount).await;
        let account = session_row(&format!("{NATIVE_SESSION_PREFIX}{account}")).await;
        let mut referer = signed_in(&native, WEB);
        referer[1] = ("referer", format!("{WEB}/web/oauth/consent?x=1"));
        let header_only = vec![
            ("authorization", format!("session {native}")),
            ("origin", WEB.to_string()),
            (CSRF_HEADER, "1".to_string()),
        ];
        let no_csrf = signed_in(&native, WEB)[..2].to_vec();
        let cases = [
            ("native", signed_in(&native, WEB), WEB, true, Some(&native)),
            ("dex", signed_in(&dex, WEB), WEB, true, Some(&dex)),
            ("referer", referer, WEB, true, Some(&native)),
            (
                "form without csrf",
                no_csrf.clone(),
                WEB,
                false,
                Some(&native),
            ),
            ("header credential", header_only, WEB, true, None),
            (
                "assumed service account",
                signed_in(&assumed, WEB),
                WEB,
                true,
                None,
            ),
            (
                "native service account",
                signed_in(&account, WEB),
                WEB,
                true,
                None,
            ),
            (
                "cross origin",
                signed_in(&native, "https://evil.example"),
                WEB,
                true,
                None,
            ),
            ("empty web_url", signed_in(&native, WEB), "", true, None),
            ("json without csrf", no_csrf, WEB, true, None),
        ];
        for (name, pairs, web_url, json, want) in cases {
            assert_eq!(
                accepted(&pairs, web_url, json, &email).await.as_ref(),
                want,
                "{name}"
            );
        }
        let mut blocked = DomainManagementConfig {
            enabled: true,
            blocked_emails: vec![email.clone()],
            ..Default::default()
        };
        for (want, name) in [(None, "dex email blocked"), (Some(&dex), "unblocked")] {
            set_domain_management_config(&blocked).await.unwrap();
            let session = accepted(&signed_in(&dex, WEB), WEB, true, &email).await;
            assert_eq!(session.as_ref(), want, "{name}");
            blocked = DomainManagementConfig::default();
        }
        // Retired, but this node's binding cache has not heard of it.
        let (mut retired, revision) = sso_binding::get_pair(&identity).await.unwrap().unwrap();
        retired.state = BindingState::Retired;
        sso_binding::commit_unsettled(&retired, Some(revision), EmailGuard::Latest, false)
            .await
            .unwrap();
        assert_eq!(
            accepted(&signed_in(&dex, WEB), WEB, false, &email).await,
            None,
            "consent reads the primary"
        );
        sso_binding::retire_pairs(&email, &[identity])
            .await
            .unwrap();
        sso_binding::cache().await.unwrap();
        assert_eq!(
            accepted(&signed_in(&dex, WEB), WEB, true, &email).await,
            None,
            "dex sign-in revoked"
        );
    }

    #[tokio::test]
    async fn requests_reads_the_session_row() {
        let (_, email) = member("mcp_session", UserRole::User).await;
        let session_id = session_row(&format!("{NATIVE_SESSION_PREFIX}{email}")).await;
        let pairs = signed_in(&session_id, WEB);
        assert!(accepted(&pairs, WEB, true, &email).await.is_some());
        ::db::session::get(&session_id).await.unwrap();
        infra::table::sessions::delete(&session_id).await.unwrap();
        assert!(
            ::db::session::get(&session_id).await.is_ok(),
            "the node cache still holds it"
        );
        assert_eq!(
            accepted(&pairs, WEB, true, &email).await,
            None,
            "the row is gone"
        );
    }

    async fn post_consent(pairs: &[(&str, String)], body: String) -> String {
        let request = axum::http::Request::builder()
            .method("POST")
            .header(header::CONTENT_TYPE, "application/x-www-form-urlencoded")
            .body(axum::body::Body::from(body))
            .unwrap();
        let form = Form::<ConsentForm>::from_request(request, &()).await;
        let response = consent(None, headers(pairs), form).await;
        assert_eq!(response.status(), StatusCode::FOUND);
        response.headers()[header::LOCATION]
            .to_str()
            .unwrap()
            .to_string()
    }

    #[tokio::test]
    async fn consent_trusts_only_req() {
        let keys = mcp_oauth::keys::seed(keys()).await;
        let web = get_config().common.web_url.clone();
        let (user_id, email) = member("mcp_consent_form", UserRole::User).await;
        let mine = session_row(&format!("{NATIVE_SESSION_PREFIX}{email}")).await;
        let theirs = session_row(&format!("{NATIVE_SESSION_PREFIX}{email}")).await;
        let grant_id = grant::grant_id("https://app.example.com/c.json");
        let key = grant::grant_key("mcp_consent_form", &user_id, &grant_id).unwrap();
        let signed = |session_id: &str, grant_seen: Option<GrantSeen>| {
            let claims = RequestClaims {
                session_hash: session_hash(session_id),
                browser_hash: browser_hash("mine"),
                region: mcp_oauth::keys::region(),
                grant_seen,
                ..claims("mcp_consent_form", &user_id, Mode::Full)
            };
            delegation::seal(&REQUEST_FAMILY, keys, &claims)
        };
        let form = |req: &str, access: &str| {
            format!(
                "req={}&decision=allow{access}&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&client_id=evil&org=other&mode=continue",
                urlencoding::encode(req)
            )
        };
        let with_cookie = |session_id: &str, browser: &str| {
            let mut pairs = signed_in(session_id, &web);
            pairs[0].1 = format!("{}; {CONSENT_COOKIE}={browser}", pairs[0].1);
            pairs
        };
        for access in ["&access=read", "", "&access=READ"] {
            let seen = grant::get(&key)
                .await
                .unwrap()
                .map(|(g, _)| GrantSeen::of(&g));
            let req = signed(&mine, seen);
            let location = post_consent(&with_cookie(&mine, "mine"), form(&req, access)).await;
            assert!(
                location.starts_with("http://localhost:8123/cb?code="),
                "{location}"
            );
            let stored = grant::get(&key).await.unwrap().unwrap().0;
            assert_eq!(stored.access, mcp_oauth::ACCESS_READ, "{access:?}");
        }
        for (name, pairs, req, code) in [
            (
                "no cookie",
                signed_in(&mine, &web),
                signed(&mine, None),
                "expired",
            ),
            (
                "another browser",
                with_cookie(&mine, "other"),
                signed(&mine, None),
                "expired",
            ),
            (
                "another session",
                with_cookie(&mine, "mine"),
                signed(&theirs, None),
                "session",
            ),
        ] {
            let location = post_consent(&pairs, form(&req, "&access=read")).await;
            let page = format!("/web/oauth/error?code={code}");
            assert!(location.ends_with(&page), "{name}: {location}");
        }
    }

    #[tokio::test]
    async fn two_connect_tabs_share_one_consent_cookie() {
        mcp_oauth::keys::seed(keys()).await;
        let web = get_config().common.web_url.clone();
        let (_, email) = member("mcp_tabs", UserRole::User).await;
        let session_id = session_row(&format!("{NATIVE_SESSION_PREFIX}{email}")).await;
        let registered = register::register(
            mcp_oauth::keys::keys().await.unwrap(),
            &json::from_str(
                r#"{"client_name":"App","redirect_uris":["http://localhost:8123/cb"]}"#,
            )
            .unwrap(),
            1,
        );
        let issuer = mcp_oauth::keys::o2_issuer().unwrap();
        let body = json::json!({
            "response_type": "code",
            "client_id": registered.unwrap().client_id,
            "redirect_uri": "http://localhost:8123/cb",
            "code_challenge": "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
            "code_challenge_method": "S256",
            "state": "st",
            "resource": mcp_oauth::resource(&issuer, "mcp_tabs"),
        });
        let mut pairs = signed_in(&session_id, &web);
        let mut requested = Vec::new();
        for tab in 1..=2 {
            let body = Bytes::from(body.to_string());
            let response = requests(None, headers(&pairs), body).await;
            assert_eq!(response.status(), StatusCode::OK);
            let cookie = response.headers().get(header::SET_COOKIE).cloned();
            assert_eq!(cookie.is_some(), tab == 1, "set only when absent");
            if let Some(cookie) = cookie {
                let cookie = cookie.to_str().unwrap().split(';').next().unwrap();
                pairs[0].1 = format!("{}; {cookie}", pairs[0].1);
            }
            let body = axum::body::to_bytes(response.into_body(), usize::MAX).await;
            let view: json::Value = json::from_slice(&body.unwrap()).unwrap();
            requested.push(view["req"].as_str().unwrap().to_string());
        }
        let form = format!("req={}&decision=allow&access=role", requested[0]);
        let location = post_consent(&pairs, form).await;
        assert!(
            location.starts_with("http://localhost:8123/cb?code="),
            "the first tab still connects: {location}"
        );
    }

    async fn oauth_body(response: Response) -> json::Value {
        let body = axum::body::to_bytes(response.into_body(), usize::MAX).await;
        json::from_slice(&body.unwrap()).unwrap()
    }

    #[tokio::test]
    async fn an_openfga_outage_is_an_oauth_temporarily_unavailable() {
        use openobserve_core::authz::unavailable::{
            AUTHZ_HEADER, AuthzUnavailable, UnavailableReason,
        };

        let outage = AuthzUnavailable::from(UnavailableReason::Timeout);
        let response = failed(anyhow::Error::new(outage));
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()[header::RETRY_AFTER], "3");
        assert_eq!(response.headers()[AUTHZ_HEADER], "unavailable");
        let body = oauth_body(response).await;
        assert_eq!(body["error"], "temporarily_unavailable");
        assert_eq!(body["error_code"], "authz_unavailable");
        assert_eq!(body["code"], 503);

        let store = failed(anyhow::anyhow!("db down"));
        assert_eq!(store.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(store.headers()[header::RETRY_AFTER], "1");
        assert!(store.headers().get(AUTHZ_HEADER).is_none());
        let body = oauth_body(store).await;
        assert_eq!(body, json::json!({ "error": "temporarily_unavailable" }));
    }
}
