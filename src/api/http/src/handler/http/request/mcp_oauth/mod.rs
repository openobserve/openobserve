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
use openobserve_api_management::request::public_rate_limit::{
    Counters, UNKNOWN_IP, oauth_too_many_requests,
};
use openobserve_core::{
    mcp_oauth::{
        self, Refusal,
        authorize::{self, AuthorizeQuery, Client, Outcome},
        consent::{self, Allowed, Asker, Context, Prepared},
        email, metadata_doc,
        register::{self, RegisterRequest},
        token::{self, CodeRequest, RefreshRequest, TokenError},
    },
    session::NATIVE_SESSION_PREFIX,
};
use serde::Deserialize;
use tokio::sync::{Semaphore, SemaphorePermit};
use url::Url;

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
    let Ok(request) = json::from_slice::<RegisterRequest>(&body) else {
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
    };
    let asker = Asker {
        user_id: &session.user_id,
        session_id: &session.session_id,
    };
    match consent::prepare(ctx, asker, &validated, query.org.as_deref()).await {
        Ok(Prepared::Ready { view, cookie }) => {
            let mut response = Json(view).into_response();
            if let Some(cookie) = cookie {
                set_cookie(
                    &mut response,
                    &format!("{CONSENT_COOKIE}={cookie}; Max-Age=600"),
                );
            }
            response
        }
        Ok(Prepared::Refused(refused)) => refusal(refused),
        Err(e) => unavailable(e),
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
    if !https_ok(&get_config().common.web_url) {
        return error_page("https_required", None);
    }
    let Some(_permit) = permit() else {
        return busy();
    };
    let web_url = get_config().common.web_url.clone();
    let session = match interactive_session(&headers, &web_url, false, verify_dex).await {
        Ok(Some(session)) => session,
        Ok(None) => return error_page("session", None),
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
    let asker = Asker {
        user_id: &session.user_id,
        session_id: &session.session_id,
    };
    if !consent::bound_to_session(keys, &req, &claims, cookie(&headers, CONSENT_COOKIE), asker) {
        return error_page("session", None);
    }
    let mut response = match form.decision.as_deref() {
        Some("allow") => {
            let remote = form
                .remote_machine
                .as_deref()
                .is_some_and(|v| matches!(v, "true" | "on" | "1"));
            let ctx = Context {
                keys,
                issuer: &issuer,
                region: &region,
                now: now_micros(),
            };
            let access = match form.access.as_deref() {
                Some("read") => mcp_oauth::ACCESS_READ,
                _ => mcp_oauth::ACCESS_ROLE,
            };
            match consent::allow(ctx, &claims, access, remote, ip).await {
                Ok(Allowed::Redirect { location, notice }) => {
                    tokio::spawn(email::send(*notice, issuer.clone()));
                    found(&location)
                }
                Ok(Allowed::Expired) => error_page("expired", None),
                Ok(Allowed::NotAllowed(refused)) => not_allowed_page(refused),
                Err(e) => return unavailable(e),
            }
        }
        Some("cancel") => match consent::cancel_location(&claims, &issuer) {
            Some(location) => found(&location),
            None => error_page("expired", None),
        },
        _ => error_page("expired", None),
    };
    set_cookie(&mut response, &format!("{CONSENT_COOKIE}=; Max-Age=0"));
    response
}

/// `POST /oauth/token`: `authorization_code` or `refresh_token`, form-encoded.
pub async fn token(
    real_ip: Option<Extension<RealIp>>,
    form: Result<Form<TokenForm>, FormRejection>,
) -> Response {
    let ip = client_ip(&real_ip);
    if let Some(refused) = throttled(Endpoint::Token, ip) {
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
    let ctx = Context {
        keys,
        issuer: &issuer,
        region: &region,
        now: now_micros(),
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
        Err(e) => unavailable(e),
    }
}

/// `POST /oauth/revoke` (RFC 7009): 200 unless another client names the token, 503 when the store
/// failed.
pub async fn revoke(
    real_ip: Option<Extension<RealIp>>,
    form: Result<Form<RevokeForm>, FormRejection>,
) -> Response {
    if let Some(refused) = throttled(Endpoint::Revoke, client_ip(&real_ip)) {
        return refused;
    }
    let Some(_permit) = permit() else {
        return busy();
    };
    let form = form.map(|Form(form)| form).unwrap_or_default();
    let token = form.token.unwrap_or_default();
    let client_id = form.client_id.unwrap_or_default();
    match token::revoke(&token, &client_id, now_micros()).await {
        Ok(Ok(())) => StatusCode::OK.into_response(),
        Ok(Err(e)) => oauth_error(StatusCode::BAD_REQUEST, e.code()),
        Err(e) => unavailable(e),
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

/// `Ok(None)` is a refusal; `verify_dex` turns a stored IdP token into its email.
async fn interactive_session<F, Fut>(
    headers: &HeaderMap,
    web_url: &str,
    json: bool,
    verify_dex: F,
) -> anyhow::Result<Option<Session>>
where
    F: FnOnce(String) -> Fut,
    Fut: std::future::Future<Output = Option<String>>,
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
        email.to_string()
    } else if stored.starts_with("Basic ") {
        // Assume-service-account sessions store the account's Basic credential.
        return Ok(None);
    } else {
        let token = stored.strip_prefix("Bearer ").unwrap_or(&stored).trim();
        match verify_dex(token.to_string()).await {
            Some(email) => email,
            None => return Ok(None),
        }
    };
    let Some(user_id) = infra::table::users::get_id_by_email(&email).await? else {
        return Ok(None);
    };
    Ok(Some(Session {
        session_id,
        user_id,
        email,
    }))
}

async fn verify_dex(token: String) -> Option<String> {
    let exchange_connector = &o2_dex::config::get_config().token_exchange_connector_id;
    let purpose = common::utils::jwt::TokenPurpose::Request { exchange_connector };
    common::utils::jwt::verify_dex_token(&token, purpose, true)
        .await
        .ok()
        .filter(|(verified, _)| verified.is_valid)
        .map(|(verified, _)| verified.user_email)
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

fn with_retry_after(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    response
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
    use axum::extract::FromRequest;
    use config::{
        meta::user::UserRole,
        utils::{
            base64,
            delegation::{self, REQUEST_FAMILY, consent_cookie_mac},
        },
    };
    use infra::mcp_oauth::grant;
    use openobserve_core::mcp_oauth::{
        consent::{Mode, RequestClaims, session_hash},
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
        let email = email.to_string();
        let verify = move |token: String| async move { (token == DEX_TOKEN).then_some(email) };
        interactive_session(&headers(pairs), web_url, json, verify)
            .await
            .unwrap()
            .map(|session| session.session_id)
    }

    #[tokio::test]
    async fn interactive_session_outcomes() {
        let (_, email) = member("mcp_session", UserRole::User).await;
        let native = session_row(&format!("{NATIVE_SESSION_PREFIX}{email}")).await;
        let dex = session_row(DEX_TOKEN).await;
        let assumed = session_row(&format!("Basic {}", base64::encode("sa@example.com:tok"))).await;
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
        let signed = |session_id: &str| {
            let claims = RequestClaims {
                session_hash: session_hash(session_id),
                region: mcp_oauth::keys::region(),
                ..claims("mcp_consent_form", &user_id, Mode::Full)
            };
            let req = delegation::seal(&REQUEST_FAMILY, keys, &claims);
            let mac = consent_cookie_mac(&keys.current, &req, &claims.client_id, session_id);
            (req, format!("{CONSENT_COOKIE}={mac}"))
        };
        let form = |req: &str| {
            format!(
                "req={}&decision=allow&access=read&redirect_uri=https%3A%2F%2Fevil.example%2Fcb&client_id=evil&org=other&mode=continue",
                urlencoding::encode(req)
            )
        };
        let with_cookie = |session_id: &str, consent_cookie: &str| {
            let mut pairs = signed_in(session_id, &web);
            pairs[0].1 = format!("{}; {consent_cookie}", pairs[0].1);
            pairs
        };
        let (req, cookie) = signed(&mine);
        let location = post_consent(&with_cookie(&mine, &cookie), form(&req)).await;
        assert!(
            location.starts_with("http://localhost:8123/cb?code="),
            "{location}"
        );
        let grant_id = grant::grant_id("https://app.example.com/c.json");
        let key = grant::grant_key("mcp_consent_form", &user_id, &grant_id).unwrap();
        let stored = grant::get(&key).await.unwrap().unwrap().0;
        assert_eq!(stored.access, mcp_oauth::ACCESS_READ, "the form's choice");
        let location = post_consent(&signed_in(&mine, &web), form(&req)).await;
        assert!(
            location.ends_with("/web/oauth/error?code=session"),
            "no cookie: {location}"
        );
        let (other_req, other_cookie) = signed(&theirs);
        let location = post_consent(&with_cookie(&mine, &other_cookie), form(&other_req)).await;
        assert!(
            location.ends_with("/web/oauth/error?code=session"),
            "another session: {location}"
        );
    }
}
