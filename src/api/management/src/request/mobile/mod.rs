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

//! The app's routes outside `auth_middleware` (3, 4, 5, 6) and the proof step of its `o2m.` calls.

#[cfg(feature = "enterprise")]
use std::sync::LazyLock;
#[cfg(any(feature = "enterprise", test))]
use std::time::Duration;

#[cfg(any(feature = "enterprise", test))]
use axum::http::request::Parts;
use axum::{Extension, extract::Request, response::Response};
#[cfg(any(feature = "enterprise", test))]
use axum::{
    Json,
    body::{Body, Bytes},
    extract::OriginalUri,
    http::{Extensions, HeaderMap, StatusCode, Uri, header},
    response::IntoResponse,
};
#[cfg(not(feature = "enterprise"))]
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(any(feature = "enterprise", test))]
use common::meta::user::TokenValidationResponse;
#[cfg(feature = "enterprise")]
use config::meta::audit::{ActorKind, ChangeAction, Channel, ObjectType};
#[cfg(feature = "enterprise")]
use config::meta::oncall::pairing::MAX_MOBILE_CALL_BODY_BYTES;
#[cfg(any(feature = "enterprise", test))]
use config::meta::oncall::pairing::{
    ACCESS_PREFIX, ACCESS_TTL_SECS, ClaimDecision, LOGIN_CALLS_PER_IP_PER_MINUTE,
    MAX_PAIR_BODY_BYTES, MobileSession, PAIR_CALLS_PER_CODE_PER_MINUTE,
    PAIR_CALLS_PER_IP_PER_MINUTE, PairingRow, ProofError, REFRESH_PREFIX, SessionDevice,
    TOKEN_BYTES, TOKEN_CALLS_PER_IP_PER_MINUTE, claim_decision, hash_secret, new_secret,
    refresh_decision, state,
};
#[cfg(any(feature = "enterprise", test))]
use config::meta::oncall::{
    PhoneRefusal, PushDevice, Receipt, ReceiptCaller, ReceiptDecision, ReceiptFacts, ReceiptTarget,
    ResponseEvent, TestClaims, pushed_registrations, receipt_decision,
};
use config::{
    axum::middlewares::RealIp,
    meta::oncall::{
        PhoneAckAnswer, PhoneAckRequest, ReceiptRequest,
        pairing::{LoginRequest, PairRequest, PairingError, TokenRequest},
    },
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::common::auditor::{
    AuditFieldsV2, AuditMessage, MobileAudit, Protocol, ResponseMeta,
};
#[cfg(feature = "enterprise")]
use openobserve_api_common::auth::mobile::MobileAuth;
#[cfg(any(feature = "enterprise", test))]
use openobserve_api_common::auth::validator::{AuthError, app_session_refused};
use serde::Serialize;

#[cfg(any(feature = "enterprise", test))]
use crate::request::public_rate_limit::{ShardedCounters, ip_key};

#[cfg(any(feature = "enterprise", test))]
const MINUTE: Duration = Duration::from_secs(60);

/// The limiter key for every caller whose address the ingress did not resolve.
#[cfg(any(feature = "enterprise", test))]
const SHARED_IP: &str = "shared";

#[cfg(feature = "enterprise")]
static LIMITS: LazyLock<MobileLimits> = LazyLock::new(MobileLimits::default);

/// Endpoint 3 before the web approves: the number only this phone shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct PairPending {
    /// Always `pending_approval`.
    pub status: String,
    pub match_number: i16,
}

/// Endpoint 3 after approval: the session's tokens, once (A2a-R6).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct PairTokens {
    pub access_token: String,
    pub refresh_token: String,
    /// Seconds the access token lives.
    pub expires_in: i64,
    pub user_email: String,
    pub orgs: Vec<OrgRef>,
}

/// Endpoint 3's 200 for OpenAPI: `PairPending` before the web approves, `PairTokens` after.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(untagged)]
pub enum PairAnswerBody {
    Pending(PairPending),
    Tokens(PairTokens),
}

/// Endpoint 5's answer: a new pair, once (A2b-R3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct RefreshedTokens {
    pub access_token: String,
    pub refresh_token: String,
    /// Seconds the access token lives.
    pub expires_in: i64,
}

/// One org the signed-in person belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct OrgRef {
    pub identifier: String,
    pub name: String,
}

/// Per-node limits on endpoints 3, 4 and 5 (A2a-R9, A2b-R7, Q9).
#[cfg(any(feature = "enterprise", test))]
#[derive(Default)]
struct MobileLimits {
    ip: ShardedCounters,
    code: ShardedCounters,
    login: ShardedCounters,
    token: ShardedCounters,
}

#[cfg(any(feature = "enterprise", test))]
impl MobileLimits {
    /// Counts one endpoint 3 call from `ip`; true past its budget.
    fn ip_over(&self, ip: Option<RealIp>) -> bool {
        ip_budget_over(&self.ip, ip, PAIR_CALLS_PER_IP_PER_MINUTE)
    }

    /// Counts one endpoint 4 call from `ip`; true past its budget.
    fn login_over(&self, ip: Option<RealIp>) -> bool {
        ip_budget_over(&self.login, ip, LOGIN_CALLS_PER_IP_PER_MINUTE)
    }

    /// Counts one endpoint 5 call from `ip`; true past its budget.
    fn token_over(&self, ip: Option<RealIp>) -> bool {
        ip_budget_over(&self.token, ip, TOKEN_CALLS_PER_IP_PER_MINUTE)
    }

    /// Counts one call naming `code_hash`; true past its budget.
    fn code_over(&self, code_hash: &str) -> bool {
        self.code
            .over_budget(code_hash, MINUTE, PAIR_CALLS_PER_CODE_PER_MINUTE)
    }
}

/// What an endpoint 3 call ends in once its proof holds.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum PairAnswer {
    Pending(i16),
    Tokens(Issued),
    /// One 410 for every code that cannot be used.
    Unusable,
}

/// The tokens a pick-up or a login issued; only their hashes are stored.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Issued {
    access_token: String,
    refresh_token: String,
    user_email: String,
    session_id: String,
}

/// Endpoint 4's gates, read before the password (A2b-R6).
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, Copy)]
struct LoginGates {
    native_login: bool,
    /// `root_only_login` is on and the email is not root's.
    root_only_refused: bool,
}

/// What an endpoint 4 call ends in once its proof holds.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum LoginAnswer {
    Tokens(Issued),
    Refused(LoginRefusal),
}

#[cfg(feature = "enterprise")]
impl LoginAnswer {
    /// Endpoint 4's record of this answer: a sign-in or a refusal (A5-R4). [pure][no-fail]
    fn audit(&self, req: &LoginRequest) -> AppRouteAudit {
        match self {
            Self::Tokens(issued) => AppRouteAudit::login(
                MobileAuditEvent::SignedIn,
                req,
                Some(issued.session_id.clone()),
            ),
            Self::Refused(refusal) => {
                AppRouteAudit::login(MobileAuditEvent::Refused(refusal.audit_reason()), req, None)
            }
        }
    }
}

/// Why endpoint 4 issues nothing.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum LoginRefusal {
    NativeLoginDisabled,
    /// Wrong password, unknown or SSO-only person, or root-only login (as the web answers).
    InvalidCredentials,
    /// The web's lockout, with the seconds left.
    Locked(i64),
    PasswordResetRequired,
}

#[cfg(any(feature = "enterprise", test))]
impl LoginRefusal {
    /// The contract's answer; a lockout is a 429 with `Retry-After`, as the web's. [pure]
    fn response(self) -> Response {
        match self {
            Self::NativeLoginDisabled => coded(StatusCode::FORBIDDEN, "native_login_disabled"),
            Self::InvalidCredentials => coded(StatusCode::UNAUTHORIZED, "invalid_credentials"),
            Self::Locked(secs) => super::public_rate_limit::too_many_requests(Duration::from_secs(
                secs.max(1).unsigned_abs(),
            )),
            Self::PasswordResetRequired => coded(StatusCode::FORBIDDEN, "password_reset_required"),
        }
    }

    /// The refusal as the audit record names it. [pure][no-fail]
    #[cfg(feature = "enterprise")]
    fn audit_reason(self) -> &'static str {
        match self {
            Self::NativeLoginDisabled => "native_login_disabled",
            Self::InvalidCredentials => "invalid_credentials",
            Self::Locked(_) => "locked",
            Self::PasswordResetRequired => "password_reset_required",
        }
    }
}

/// What an endpoint 5 call ends in.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum RefreshAnswer {
    /// The new pair, and the session it rotated.
    Tokens(RefreshedTokens, Box<MobileSession>),
    /// Unknown, superseded, expired or revoked: 401 `invalid_grant`.
    InvalidGrant,
    Proof(ProofError),
}

/// What an app route did, as its audit record names it (A5-R4).
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MobileAuditEvent {
    Claimed,
    Burned,
    PickedUp,
    SignedIn,
    /// The reason endpoint 4 refused.
    Refused(&'static str),
    Refreshed,
    SignedOut,
    /// What endpoint 12 ended in, as [`acknowledge_event`] names it.
    Acknowledge(&'static str),
}

#[cfg(any(feature = "enterprise", test))]
impl MobileAuditEvent {
    /// The event's name in the record's body. [pure][no-fail]
    fn name(self) -> &'static str {
        match self {
            Self::Claimed => "claimed",
            Self::Burned => "burned",
            Self::PickedUp => "picked_up",
            Self::SignedIn => "signed_in",
            Self::Refused(_) => "refused",
            Self::Refreshed => "refreshed",
            Self::SignedOut => "signed_out",
            Self::Acknowledge(outcome) => outcome,
        }
    }

    /// Why endpoint 4 refused, the record's `error_msg`. [pure][no-fail]
    #[cfg(feature = "enterprise")]
    fn refusal(self) -> Option<&'static str> {
        match self {
            Self::Refused(reason) => Some(reason),
            Self::Claimed
            | Self::Burned
            | Self::PickedUp
            | Self::SignedIn
            | Self::Refreshed
            | Self::SignedOut
            | Self::Acknowledge(_) => None,
        }
    }

    /// The method and `audited_path` of the route that records it. [pure][no-fail]
    #[cfg(feature = "enterprise")]
    fn route(self) -> (&'static str, &'static str) {
        match self {
            Self::Claimed | Self::Burned | Self::PickedUp => ("POST", "v1/mobile/pair"),
            Self::SignedIn | Self::Refused(_) => ("POST", "v1/mobile/login"),
            Self::Refreshed => ("POST", "v1/mobile/token"),
            Self::SignedOut => ("DELETE", "v1/mobile/session"),
            Self::Acknowledge(_) => ("POST", "v1/mobile/acknowledge"),
        }
    }
}

/// An app route's record before the request's address and agent; named fields only (A5-R4).
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct AppRouteAudit {
    event: MobileAuditEvent,
    user_email: String,
    org_id: String,
    /// The pairing code (endpoint 3) or the page (endpoint 12) acted on.
    target: Option<String>,
    install_id: String,
    /// Name, platform and app version, which only endpoints 3 and 4 carry.
    device: Option<(String, i16, String)>,
    /// The device registration, which only endpoint 12 names.
    registration_id: Option<String>,
    /// The session acted on; `None` before one exists.
    session_id: Option<String>,
    /// Whether the call acknowledged a page, which only endpoint 12 can.
    acknowledged: bool,
}

#[cfg(any(feature = "enterprise", test))]
impl AppRouteAudit {
    /// Endpoint 3's record of `event` on `row`; only a pick-up has a session. [pure][no-fail]
    fn pair(
        event: MobileAuditEvent,
        row: &PairingRow,
        req: &PairRequest,
        session_id: Option<String>,
    ) -> Self {
        Self {
            event,
            user_email: row.user_email.clone(),
            org_id: row.org_id.clone(),
            target: Some(row.id.clone()),
            install_id: req.install_id.clone(),
            device: Some((
                req.device_name.clone(),
                req.platform,
                req.app_version.clone(),
            )),
            registration_id: None,
            session_id,
            acknowledged: false,
        }
    }

    /// Endpoint 4's record under the typed email (Q10). [pure][no-fail]
    fn login(event: MobileAuditEvent, req: &LoginRequest, session_id: Option<String>) -> Self {
        Self {
            event,
            user_email: req.email.clone(),
            org_id: String::new(),
            target: None,
            install_id: req.install_id.clone(),
            device: Some((
                req.device_name.clone(),
                req.platform,
                req.app_version.clone(),
            )),
            registration_id: None,
            session_id,
            acknowledged: false,
        }
    }

    /// Endpoint 5 or 6's record of `session`. [pure][no-fail]
    fn session(event: MobileAuditEvent, session: &MobileSession) -> Self {
        Self {
            event,
            user_email: session.user_email.clone(),
            org_id: String::new(),
            target: None,
            install_id: session.install_id.clone(),
            device: None,
            registration_id: None,
            session_id: Some(session.id.clone()),
            acknowledged: false,
        }
    }

    /// Endpoint 12's record of `outcome`, naming only a page this phone was sent. [pure][no-fail]
    fn acknowledge(
        outcome: &'static str,
        session: &MobileSession,
        ask: &PhoneAckRequest,
        org_id: String,
        acknowledged: bool,
    ) -> Self {
        let sent = !org_id.is_empty();
        Self {
            org_id,
            target: sent.then(|| ask.response_id.clone()),
            registration_id: sent.then(|| ask.registration_id.clone()),
            acknowledged,
            ..Self::session(MobileAuditEvent::Acknowledge(outcome), session)
        }
    }

    /// The body, named fields only: never a code, password, token or proof. [pure][no-fail]
    fn body(&self) -> String {
        let mut body = serde_json::json!({
            "event": self.event.name(),
            "install_id": self.install_id,
        });
        if let Some((device_name, platform, app_version)) = &self.device {
            body["device_name"] = device_name.as_str().into();
            body["platform"] = (*platform).into();
            body["app_version"] = app_version.as_str().into();
        }
        if let Some(registration_id) = &self.registration_id {
            body["registration_id"] = registration_id.as_str().into();
        }
        body.to_string()
    }
}

/// How an admitted endpoint 12 call ended: the phone's answer, and what the audit record names.
#[cfg(any(feature = "enterprise", test))]
struct PhoneAckDone {
    /// Empty when this phone was not sent the page.
    org_id: String,
    /// `None` leaves no record.
    event: Option<&'static str>,
    /// Whether this call is what acknowledged the page.
    changed: bool,
    response: Response,
}

/// The caller's address and agent, as `audit_middleware` records them.
#[cfg(feature = "enterprise")]
struct AppCall {
    login_ip: Option<String>,
    user_agent: Option<String>,
}

#[cfg(feature = "enterprise")]
impl AppCall {
    fn new(ip: Option<RealIp>, headers: &HeaderMap) -> Self {
        Self {
            login_ip: ip.map(|ip| ip.0.to_string()),
            user_agent: super::audit_user_agent(headers),
        }
    }
}

#[utoipa::path(
    post,
    path = "/v1/mobile/pair",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "PairMobileApp",
    summary = "Claim a pairing code from the app, then pick up the session once the web approves",
    security(),
    description = "No session: the `X-O2-Proof-Timestamp` and `X-O2-Proof` headers must hold a proof made with `device_public_key`.",
    request_body(content = PairRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "`PairPending` before approval, `PairTokens` after", content_type = "application/json", body = PairAnswerBody),
        (status = 400, description = "`invalid_request`", content_type = "application/json", body = PairingError),
        (status = 401, description = "`proof_invalid`, or `proof_clock_skew` with `server_time`", content_type = "application/json", body = PairingError),
        (status = 410, description = "`code_unusable`", content_type = "application/json", body = PairingError),
        (status = 429, description = "Too many calls from this address or for this code", content_type = "application/json", body = Object),
        (status = 403, description = "`push_off`: push is off, so the app cannot sign in; nothing is read", content_type = "application/json", body = PairingError),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn pair(ip: Option<Extension<RealIp>>, req: Request) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !o2_enterprise::enterprise::oncall::push::push_on() {
            return coded(StatusCode::FORBIDDEN, "push_off");
        }
        pair_call(ip.map(|Extension(ip)| ip), req, &audit_app_route).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (ip, req);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/v1/mobile/session",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SignOutMobileApp",
    summary = "Sign this app install out and delete its device registrations",
    security(("Authorization" = [])),
    description = "Needs `Authorization: Bearer o2m.…` and a proof made with the session's device key. The session may already have expired or been revoked.",
    responses(
        (status = 204, description = "Signed out"),
        (status = 401, description = "`invalid_token`, `proof_invalid`, or `proof_clock_skew` with `server_time`", content_type = "application/json", body = PairingError),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn sign_out(req: Request) -> Response {
    #[cfg(feature = "enterprise")]
    {
        sign_out_call(req, &audit_app_route).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = req;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/v1/mobile/login",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SignInMobileApp",
    summary = "Sign the app in with an email and password",
    security(),
    description = "No session: the `X-O2-Proof-Timestamp` and `X-O2-Proof` headers must hold a proof made with `device_public_key`. SSO-only accounts pair by QR instead.",
    request_body(content = LoginRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "The session's tokens", content_type = "application/json", body = PairTokens),
        (status = 400, description = "`invalid_request`", content_type = "application/json", body = PairingError),
        (status = 401, description = "`invalid_credentials`, `proof_invalid`, or `proof_clock_skew` with `server_time`", content_type = "application/json", body = PairingError),
        (status = 403, description = "`native_login_disabled`, `password_reset_required`, or `push_off` (push is off, so the app cannot sign in; nothing is read)", content_type = "application/json", body = PairingError),
        (status = 429, description = "Too many calls from this address, or the account is locked out", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn login(ip: Option<Extension<RealIp>>, req: Request) -> Response {
    #[cfg(feature = "enterprise")]
    {
        if !o2_enterprise::enterprise::oncall::push::push_on() {
            return coded(StatusCode::FORBIDDEN, "push_off");
        }
        login_call(ip.map(|Extension(ip)| ip), req, &audit_app_route).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (ip, req);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/v1/mobile/token",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "RefreshMobileAppTokens",
    summary = "Trade the refresh token for a new pair",
    security(),
    description = "No access token: the proof must be made with the session's device key. The previous refresh token works once more until the new pair is first used.",
    request_body(content = TokenRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "A new pair", content_type = "application/json", body = RefreshedTokens),
        (status = 400, description = "`invalid_request`", content_type = "application/json", body = PairingError),
        (status = 401, description = "`invalid_grant`, `proof_invalid`, or `proof_clock_skew` with `server_time`", content_type = "application/json", body = PairingError),
        (status = 429, description = "Too many calls from this address", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn refresh_token(ip: Option<Extension<RealIp>>, req: Request) -> Response {
    #[cfg(feature = "enterprise")]
    {
        refresh_call(ip.map(|Extension(ip)| ip), req, &audit_app_route).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (ip, req);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/v1/mobile/receipts",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "RecordMobilePushReceipt",
    summary = "Report that a page or test push reached, rang or was confirmed on this phone",
    security(("Authorization" = [])),
    description = "Needs `Authorization: Bearer o2m.…` and a proof made with the session's device key. `at` is Unix milliseconds in server time.",
    request_body(content = ReceiptRequest, content_type = "application/json"),
    responses(
        (status = 204, description = "Recorded, or nothing to record"),
        (status = 400, description = "`invalid_request`", content_type = "application/json", body = PairingError),
        (status = 401, description = "`invalid_token`, `proof_invalid`, or `proof_clock_skew` with `server_time`", content_type = "application/json", body = PairingError),
        (status = 403, description = "`not_pushed`, or `test_expired` for this phone's own test over ten minutes old", content_type = "application/json", body = config::meta::oncall::PhoneRefusal),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn receipts(req: Request) -> Response {
    #[cfg(feature = "enterprise")]
    {
        receipts_call(req).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = req;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    post,
    path = "/v1/mobile/acknowledge",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "AcknowledgeFromMobileApp",
    summary = "Acknowledge a page this phone was sent; never takes it from its holder",
    security(("Authorization" = [])),
    description = "Needs `Authorization: Bearer o2m.…` and a proof made with the session's device key. Every 403 carries a `message` to show.",
    request_body(content = PhoneAckRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "`acknowledged`, `already_acknowledged` with the holder, `resolved`, or `still_paging` when other groups of the alert keep the page paging", content_type = "application/json", body = PhoneAckAnswer),
        (status = 400, description = "`invalid_request`", content_type = "application/json", body = PairingError),
        (status = 401, description = "`invalid_token`, `proof_invalid`, or `proof_clock_skew` with `server_time`", content_type = "application/json", body = PairingError),
        (status = 403, description = "`not_pushed`, `not_member`, `blocked`, `no_permission`, or the page route's refusal", content_type = "application/json", body = config::meta::alerts::ack::ActRefusal),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn acknowledge(req: Request) -> Response {
    #[cfg(feature = "enterprise")]
    {
        acknowledge_call(req, &audit_app_route).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = req;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

/// Checks the call's proof, then ends a pending previous refresh token. [strong]
#[cfg(feature = "enterprise")]
pub async fn admit_mobile_call(
    parts: &Parts,
    body: Body,
    auth: &MobileAuth,
    now_secs: i64,
) -> Result<Body, Response> {
    let Ok(body) = axum::body::to_bytes(body, MAX_MOBILE_CALL_BODY_BYTES).await else {
        return Err(StatusCode::PAYLOAD_TOO_LARGE.into_response());
    };
    if let Some(problem) = call_proof_problem(parts, &body, auth, now_secs) {
        return Err((StatusCode::UNAUTHORIZED, Json(problem.body(now_secs))).into_response());
    }
    if auth.prev_pending
        && let Err(e) = infra::table::mobile_sessions::clear_prev(
            &auth.caller.session_id,
            &hash_secret(&auth.access_token),
        )
        .await
    {
        return Err(internal_error("mobile_call", &e));
    }
    Ok(Body::from(body))
}

#[cfg(feature = "enterprise")]
async fn pair_call(
    ip: Option<RealIp>,
    req: Request,
    write: &impl AsyncFn(AuditMessage),
) -> Response {
    use o2_enterprise::enterprise::oncall::{mobile, service::is_org_member};

    if LIMITS.ip_over(ip) {
        return super::public_rate_limit::too_many_requests(MINUTE);
    }
    let path_and_query = path_and_query(req.extensions(), req.uri());
    let call = AppCall::new(ip, req.headers());
    let (parts, body) = req.into_parts();
    let Some(body) = read_body(body).await else {
        return coded(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Some(pair) = config::meta::oncall::pairing::parse_pair_request(&body) else {
        return coded(StatusCode::BAD_REQUEST, "invalid_request");
    };
    if LIMITS.code_over(&hash_secret(&pair.pairing_code)) {
        return super::public_rate_limit::too_many_requests(MINUTE);
    }
    let now = config::utils::time::now_micros();
    let now_secs = now / 1_000_000;
    let check = mobile::verify(
        &parts.headers,
        parts.method.as_str(),
        &path_and_query,
        &body,
        &pair.device_public_key,
        None,
        now_secs,
    );
    if let Some(problem) = proof_problem(check) {
        return (StatusCode::UNAUTHORIZED, Json(problem.body(now_secs))).into_response();
    }
    let member = async |org: &str, email: &str| is_org_member(org, email).await;
    let draw = config::meta::oncall::pairing::draw_match_number;
    let (answer, named) = match pair_with_code(&pair, now, draw, member).await {
        Ok(outcome) => outcome,
        Err(e) => return internal_error("pair", &e),
    };
    let res = match answer {
        PairAnswer::Pending(match_number) => Json(PairPending {
            status: "pending_approval".to_string(),
            match_number,
        })
        .into_response(),
        PairAnswer::Tokens(issued) => tokens_response(issued, "pair").await,
        PairAnswer::Unusable => coded(StatusCode::GONE, "code_unusable"),
    };
    record(named, &call, res.status(), write).await;
    res
}

#[cfg(feature = "enterprise")]
async fn login_call(
    ip: Option<RealIp>,
    req: Request,
    write: &impl AsyncFn(AuditMessage),
) -> Response {
    use o2_enterprise::enterprise::oncall::mobile;

    if LIMITS.login_over(ip) {
        return super::public_rate_limit::too_many_requests(MINUTE);
    }
    let path_and_query = path_and_query(req.extensions(), req.uri());
    let call = AppCall::new(ip, req.headers());
    let (parts, body) = req.into_parts();
    let Some(body) = read_body(body).await else {
        return coded(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Some(login) = config::meta::oncall::pairing::parse_login_request(&body) else {
        return coded(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let now = config::utils::time::now_micros();
    let now_secs = now / 1_000_000;
    let check = mobile::verify(
        &parts.headers,
        parts.method.as_str(),
        &path_and_query,
        &body,
        &login.device_public_key,
        None,
        now_secs,
    );
    if let Some(problem) = proof_problem(check) {
        let refused = problem.body(now_secs);
        let named = AppRouteAudit::login(MobileAuditEvent::Refused(refused.error), &login, None);
        let res = (StatusCode::UNAUTHORIZED, Json(refused)).into_response();
        record(Some(named), &call, res.status(), write).await;
        return res;
    }
    let dex = o2_dex::config::get_config();
    let gates = LoginGates {
        native_login: dex.native_login_enabled,
        root_only_refused: dex.root_only_login && !db::user::is_root_user(&login.email),
    };
    let validate = async |email: &str, password: &str| {
        openobserve_api_common::auth::validator::validate_user(email, password).await
    };
    let answer = match login_with(&login, gates, now, validate, password_reset_required).await {
        Ok(answer) => answer,
        Err(e) => return internal_error("login", &e),
    };
    let named = answer.audit(&login);
    let res = match answer {
        LoginAnswer::Tokens(issued) => tokens_response(issued, "login").await,
        LoginAnswer::Refused(refusal) => refusal.response(),
    };
    record(Some(named), &call, res.status(), write).await;
    res
}

#[cfg(feature = "enterprise")]
async fn refresh_call(
    ip: Option<RealIp>,
    req: Request,
    write: &impl AsyncFn(AuditMessage),
) -> Response {
    use o2_enterprise::enterprise::oncall::mobile;

    if LIMITS.token_over(ip) {
        return super::public_rate_limit::too_many_requests(MINUTE);
    }
    let path_and_query = path_and_query(req.extensions(), req.uri());
    let call = AppCall::new(ip, req.headers());
    let (parts, body) = req.into_parts();
    let Some(body) = read_body(body).await else {
        return coded(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let Some(token) = config::meta::oncall::pairing::parse_token_request(&body) else {
        return coded(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let now = config::utils::time::now_micros();
    let now_secs = now / 1_000_000;
    let proof = |session: &MobileSession| {
        proof_problem(mobile::verify(
            &parts.headers,
            parts.method.as_str(),
            &path_and_query,
            &body,
            &session.device_public_key,
            None,
            now_secs,
        ))
    };
    match refresh_with(&token.refresh_token, now, proof).await {
        Ok(RefreshAnswer::Tokens(pair, session)) => {
            let res = Json(pair).into_response();
            let named = AppRouteAudit::session(MobileAuditEvent::Refreshed, &session);
            record(Some(named), &call, res.status(), write).await;
            res
        }
        Ok(RefreshAnswer::InvalidGrant) => coded(StatusCode::UNAUTHORIZED, "invalid_grant"),
        Ok(RefreshAnswer::Proof(problem)) => {
            (StatusCode::UNAUTHORIZED, Json(problem.body(now_secs))).into_response()
        }
        Err(e) => internal_error("refresh", &e),
    }
}

#[cfg(feature = "enterprise")]
async fn sign_out_call(req: Request, write: &impl AsyncFn(AuditMessage)) -> Response {
    use o2_enterprise::enterprise::oncall::replicate::push_device_deleted;

    let call = AppCall::new(req.extensions().get::<RealIp>().copied(), req.headers());
    let (parts, body) = req.into_parts();
    let now = config::utils::time::now_micros();
    let session = match admit_sign_out(&parts, body, now, phone_proof_problem).await {
        Ok(session) => session,
        Err(refused) => return refused,
    };
    let publish = async |org: &str, email: &str, install: &str| {
        push_device_deleted(org, email, install).await;
    };
    match end_session(&session, now, publish).await {
        Ok(()) => {
            let res = StatusCode::NO_CONTENT.into_response();
            let named = AppRouteAudit::session(MobileAuditEvent::SignedOut, &session);
            record(Some(named), &call, res.status(), write).await;
            res
        }
        Err(e) => internal_error("sign_out", &e),
    }
}

/// Endpoint 11: admit, decide, then one write. [weak: see `record_receipt`]
#[cfg(feature = "enterprise")]
async fn receipts_call(req: Request) -> Response {
    use o2_enterprise::enterprise::oncall::replicate;

    let now = config::utils::time::now_micros();
    let (parts, body) = req.into_parts();
    let admitted = admit_phone_call(
        &parts,
        body,
        now,
        phone_proof_problem,
        config::meta::oncall::parse_receipt_request,
    )
    .await;
    let (session, receipt) = match admitted {
        Ok(admitted) => admitted,
        Err(resp) => return resp,
    };
    let test = match &receipt.target {
        ReceiptTarget::Test(test_id) => test_claims(test_id).await,
        ReceiptTarget::Page(_) => None,
    };
    let write = |org: String, response_id: String, entry: ResponseEvent| async move {
        replicate::add_event(&org, &response_id, &entry).await
    };
    let publish = |device: PushDevice| async move { replicate::push_device(&device).await };
    // Spawned: a slow SMTP server must not hold the phone's receipt call.
    let tell = |device: PushDevice, replaced: Vec<PushDevice>| async move {
        crate::request::oncall::devices::spawn_tell_replaced(device, replaced);
    };
    match record_receipt(&session, &receipt, now, test, write, publish, tell).await {
        Ok(decision) => receipt_response(&decision),
        Err(e) => internal_error("receipts", &e),
    }
}

/// What a genuine `DeviceTest` id names, expired or not; the id itself is never logged.
#[cfg(feature = "enterprise")]
async fn test_claims(test_id: &str) -> Option<TestClaims> {
    use o2_enterprise::enterprise::oncall::token::{TokenPurpose, read};

    let claims = read(test_id, TokenPurpose::DeviceTest).await.ok()?;
    Some(TestClaims {
        org_id: claims.org_id,
        user_email: claims.user_email,
        registration_id: claims.response_id,
        expires_at: claims.expires_at,
    })
}

/// Endpoint 12: admit, then [`phone_acknowledge`] over the store and the page route's calls.
#[cfg(feature = "enterprise")]
async fn acknowledge_call(req: Request, write: &impl AsyncFn(AuditMessage)) -> Response {
    use config::meta::alerts::ack::AckSource;
    use openobserve_core::alerts::ack::{Act, Problem, Verb};

    use crate::request::oncall::{acknowledge_page, page_problem_for};

    let now = config::utils::time::now_micros();
    let call = AppCall::new(req.extensions().get::<RealIp>().copied(), req.headers());
    let (parts, body) = req.into_parts();
    let admitted = admit_phone_call(
        &parts,
        body,
        now,
        phone_proof_problem,
        config::meta::oncall::parse_phone_ack_request,
    )
    .await;
    let (session, ask) = match admitted {
        Ok(admitted) => admitted,
        Err(resp) => return resp,
    };
    let (rid, actor) = (ask.response_id.as_str(), session.user_email.as_str());
    let standing = move |org: String| async move { standing_refusal(&org, actor).await };
    let rule = move |org: String| async move { page_problem_for(&org, rid, actor, Act::Ack).await };
    let read = move |org: String| async move { page_of(&org, rid).await };
    let acknowledge =
        move |org: String, problem: Option<Problem>, verb: Verb, source: AckSource| async move {
            acknowledge_page(&org, rid, problem.as_ref(), actor, verb, source)
                .await
                .map(|ack| ack["changed"].as_bool().unwrap_or(true))
        };
    let done = phone_acknowledge(&session, &ask, standing, rule, read, acknowledge).await;
    record_acknowledge(&session, &ask, done, &call, write).await
}

/// Writes the call's audit record, if it leaves one, and hands back the phone's answer. [no-fail]
#[cfg(feature = "enterprise")]
async fn record_acknowledge(
    session: &MobileSession,
    ask: &PhoneAckRequest,
    done: PhoneAckDone,
    call: &AppCall,
    write: &impl AsyncFn(AuditMessage),
) -> Response {
    let named = done
        .event
        .map(|event| AppRouteAudit::acknowledge(event, session, ask, done.org_id, done.changed));
    record(named, call, done.response.status(), write).await;
    done.response
}

/// Still a member, not blocked, and allowed to act on pages, as the web route checks; `Err` is
/// the 503 of an OpenFGA outage.
#[cfg(feature = "enterprise")]
async fn standing_refusal(
    org_id: &str,
    user_email: &str,
) -> Result<Option<PhoneRefusal>, Response> {
    use openobserve_api_common::auth::mobile::{MemberRefusal, member_refusal};
    use openobserve_core::authz::unavailable::{SITE_PERMISSION_CHECK, unavailable_response};

    match member_refusal(org_id, user_email).await {
        Some(MemberRefusal::NotMember) => return Ok(Some(PhoneRefusal::NOT_MEMBER)),
        Some(MemberRefusal::Blocked) => return Ok(Some(PhoneRefusal::BLOCKED)),
        None => {}
    }
    let permitted = crate::request::oncall::permitted(
        org_id,
        user_email,
        crate::request::oncall::RESPONSES,
        "POST",
    )
    .await;
    match permitted {
        Ok(true) => Ok(None),
        Ok(false) => Ok(Some(PhoneRefusal::NO_PERMISSION)),
        Err(err) => Err(unavailable_response(SITE_PERMISSION_CHECK, err)),
    }
}

/// The page record, or the answer for a missing one.
#[cfg(feature = "enterprise")]
async fn page_of(
    org_id: &str,
    response_id: &str,
) -> Result<config::meta::oncall::Response, Response> {
    match infra::table::oncall_responses::get(org_id, response_id).await {
        Ok(Some(page)) => Ok(page),
        Ok(None) => Err(common::meta::http::HttpResponse::not_found(
            "Response not found",
        )),
        Err(e) => Err(internal_error("acknowledge", &e)),
    }
}

/// The verdict on a phone call's proof under the session's key, with the token as `ath`. [pure]
#[cfg(feature = "enterprise")]
fn phone_proof_problem(
    parts: &Parts,
    session: &MobileSession,
    token: &str,
    body: &[u8],
    now_secs: i64,
) -> Option<ProofError> {
    let path_and_query = path_and_query(&parts.extensions, &parts.uri);
    proof_problem(o2_enterprise::enterprise::oncall::mobile::verify(
        &parts.headers,
        parts.method.as_str(),
        &path_and_query,
        body,
        &session.device_public_key,
        Some(token),
        now_secs,
    ))
}

/// The call's proof verdict under the session's key with the token as `ath` (A2b-R2). [pure]
#[cfg(feature = "enterprise")]
fn call_proof_problem(
    parts: &Parts,
    body: &[u8],
    auth: &MobileAuth,
    now_secs: i64,
) -> Option<ProofError> {
    let path_and_query = path_and_query(&parts.extensions, &parts.uri);
    proof_problem(o2_enterprise::enterprise::oncall::mobile::verify(
        &parts.headers,
        parts.method.as_str(),
        &path_and_query,
        body,
        &auth.device_public_key,
        Some(&auth.access_token),
        now_secs,
    ))
}

/// Whether the person owes the instance a new password before signing in anywhere (Q11).
#[cfg(feature = "enterprise")]
async fn password_reset_required(user_email: &str) -> bool {
    use o2_enterprise::enterprise::password_policy::enforcement::{PolicyDecision, decide};

    let policy = db::password_policy::get_effective_policy().await;
    let Some(user) = common::infra::config::USERS.get(&user_email.to_lowercase()) else {
        return false;
    };
    let uri = Uri::from_static("/v1/mobile/login");
    let method = axum::http::Method::POST;
    matches!(
        decide(&user, false, &uri, &method, &policy, chrono::Utc::now()),
        PolicyDecision::Block { .. }
    )
}

/// The tokens and the person's orgs, as endpoints 3 and 4 answer them.
#[cfg(feature = "enterprise")]
async fn tokens_response(issued: Issued, context: &str) -> Response {
    match orgs_of(&issued.user_email).await {
        Ok(orgs) => Json(PairTokens {
            access_token: issued.access_token,
            refresh_token: issued.refresh_token,
            expires_in: ACCESS_TTL_SECS,
            user_email: issued.user_email,
            orgs,
        })
        .into_response(),
        Err(e) => internal_error(context, &e),
    }
}

/// B1's verdict as the 401 the app reads; a missing header is `Malformed`, so `proof_invalid`.
#[cfg(feature = "enterprise")]
fn proof_problem(
    check: o2_enterprise::enterprise::oncall::mobile::ProofCheck,
) -> Option<config::meta::oncall::pairing::ProofError> {
    use config::meta::oncall::pairing::ProofError;
    use o2_enterprise::enterprise::oncall::mobile::ProofCheck;

    match check {
        ProofCheck::Valid => None,
        ProofCheck::ClockSkew => Some(ProofError::ClockSkew),
        ProofCheck::BadSignature | ProofCheck::Malformed => Some(ProofError::Invalid),
    }
}

/// The orgs a paired person belongs to, for the app's org picker.
#[cfg(feature = "enterprise")]
async fn orgs_of(user_email: &str) -> Result<Vec<OrgRef>, anyhow::Error> {
    Ok(
        openobserve_core::organization::list_orgs_by_user(user_email)
            .await?
            .into_iter()
            .map(|org| OrgRef {
                identifier: org.identifier,
                name: org.name,
            })
            .collect(),
    )
}

/// Runs endpoint 3 and names its state change (A5-R4). [strong: one conditional write or txn]
#[cfg(any(feature = "enterprise", test))]
async fn pair_with_code(
    req: &PairRequest,
    now: i64,
    draw: impl Fn() -> i16,
    member: impl AsyncFn(&str, &str) -> bool,
) -> Result<(PairAnswer, Option<AppRouteAudit>), infra::errors::Error> {
    use infra::table::mobile_pairing_codes as codes;

    let code_hash = hash_secret(&req.pairing_code);
    // A lost write means the code moved to a state that decides differently, so this ends.
    loop {
        let Some(row) = codes::get_by_hash(&code_hash).await? else {
            return Ok((PairAnswer::Unusable, None));
        };
        let changed = |event| Some(AppRouteAudit::pair(event, &row, req, None));
        let claim_key = row.claim.as_ref().map(|c| c.device_public_key.as_str());
        match claim_decision(state(&row, now), claim_key, &req.device_public_key) {
            ClaimDecision::Store => {
                let number = draw();
                if codes::claim(&row.id, &req.claim(), number, now).await? {
                    let named = changed(MobileAuditEvent::Claimed);
                    return Ok((PairAnswer::Pending(number), named));
                }
            }
            ClaimDecision::Repeat => {
                let number = row.match_number.ok_or_else(|| {
                    infra::errors::Error::Message(format!("code {} has no match number", row.id))
                })?;
                return Ok((PairAnswer::Pending(number), None));
            }
            ClaimDecision::Burn => {
                if codes::burn(&row.id, now).await? {
                    return Ok((PairAnswer::Unusable, changed(MobileAuditEvent::Burned)));
                }
            }
            ClaimDecision::Unusable => return Ok((PairAnswer::Unusable, None)),
            ClaimDecision::PickUp => {
                let answer = pick_up(&row, now, &member).await?;
                let named = match &answer {
                    PairAnswer::Tokens(issued) => Some(AppRouteAudit::pair(
                        MobileAuditEvent::PickedUp,
                        &row,
                        req,
                        Some(issued.session_id.clone()),
                    )),
                    PairAnswer::Pending(_) | PairAnswer::Unusable => None,
                };
                return Ok((answer, named));
            }
        }
    }
}

/// Spends the approved code into the owner's session for the claimed install. [strong]
#[cfg(any(feature = "enterprise", test))]
async fn pick_up(
    row: &PairingRow,
    now: i64,
    member: &impl AsyncFn(&str, &str) -> bool,
) -> Result<PairAnswer, infra::errors::Error> {
    let Some(claim) = row.claim.as_ref() else {
        return Ok(PairAnswer::Unusable);
    };
    if !member(&row.org_id, &row.user_email).await {
        return Ok(PairAnswer::Unusable);
    }
    let access_token = new_secret(ACCESS_PREFIX, TOKEN_BYTES);
    let refresh_token = new_secret(REFRESH_PREFIX, TOKEN_BYTES);
    let session = MobileSession::issue(
        &config::ider::ksuid(),
        &row.user_email,
        &SessionDevice::from(claim),
        &access_token,
        &refresh_token,
        now,
    );
    let spent =
        infra::table::mobile_pairing_codes::spend_into_session(&row.id, &session, now).await?;
    Ok(match spent {
        Some(session_id) => PairAnswer::Tokens(Issued {
            access_token,
            refresh_token,
            user_email: session.user_email,
            session_id,
        }),
        None => PairAnswer::Unusable,
    })
}

/// Endpoint 4 after its proof: gates, the web's password check, then the session. [strong: one txn]
#[cfg(any(feature = "enterprise", test))]
async fn login_with(
    req: &LoginRequest,
    gates: LoginGates,
    now: i64,
    validate: impl AsyncFn(&str, &str) -> Result<TokenValidationResponse, AuthError>,
    reset_required: impl AsyncFn(&str) -> bool,
) -> Result<LoginAnswer, infra::errors::Error> {
    if !gates.native_login {
        return Ok(LoginAnswer::Refused(LoginRefusal::NativeLoginDisabled));
    }
    if gates.root_only_refused {
        return Ok(LoginAnswer::Refused(LoginRefusal::InvalidCredentials));
    }
    let user_email = match validate(&req.email, &req.password).await {
        // An SSO-only person has no password here; they pair by QR (MD-3).
        Ok(v) if v.is_valid && v.is_internal_user => v.user_email,
        Err(AuthError::Locked { retry_after_secs }) => {
            return Ok(LoginAnswer::Refused(LoginRefusal::Locked(retry_after_secs)));
        }
        Ok(_) | Err(_) => return Ok(LoginAnswer::Refused(LoginRefusal::InvalidCredentials)),
    };
    if reset_required(&user_email).await {
        return Ok(LoginAnswer::Refused(LoginRefusal::PasswordResetRequired));
    }
    let access_token = new_secret(ACCESS_PREFIX, TOKEN_BYTES);
    let refresh_token = new_secret(REFRESH_PREFIX, TOKEN_BYTES);
    let session = MobileSession::issue(
        &config::ider::ksuid(),
        &user_email,
        &SessionDevice::from(req),
        &access_token,
        &refresh_token,
        now,
    );
    let session_id = infra::table::mobile_sessions::issue_for_login(&session, now).await?;
    Ok(LoginAnswer::Tokens(Issued {
        access_token,
        refresh_token,
        user_email: session.user_email,
        session_id,
    }))
}

/// Endpoint 5: find the session, check its proof, rotate. [strong: a lost race re-reads]
#[cfg(any(feature = "enterprise", test))]
async fn refresh_with(
    refresh_token: &str,
    now: i64,
    proof: impl Fn(&MobileSession) -> Option<ProofError>,
) -> Result<RefreshAnswer, infra::errors::Error> {
    use infra::table::mobile_sessions;

    let presented = hash_secret(refresh_token);
    // A lost race means another refresh moved the hashes, so the re-read decides again.
    loop {
        let Some(session) = mobile_sessions::get_by_refresh_hash(&presented).await? else {
            return Ok(RefreshAnswer::InvalidGrant);
        };
        if let Some(problem) = proof(&session) {
            return Ok(RefreshAnswer::Proof(problem));
        }
        if app_session_refused(&session.user_email).await? {
            return Ok(RefreshAnswer::InvalidGrant);
        }
        let access_token = new_secret(ACCESS_PREFIX, TOKEN_BYTES);
        let refresh_token = new_secret(REFRESH_PREFIX, TOKEN_BYTES);
        let decision = refresh_decision(&session, &presented, now);
        let Some(next) = session.rotated(decision, &access_token, &refresh_token, now) else {
            return Ok(RefreshAnswer::InvalidGrant);
        };
        if mobile_sessions::rotate(&session, &next, now).await? {
            let pair = RefreshedTokens {
                access_token,
                refresh_token,
                expires_in: ACCESS_TTL_SECS,
            };
            return Ok(RefreshAnswer::Tokens(pair, Box::new(next)));
        }
    }
}

/// The live session `token` opens at `now`, or `None` for an unknown, revoked or expired one.
#[cfg(any(feature = "enterprise", test))]
async fn live_session(
    token: &str,
    now: i64,
) -> Result<Option<MobileSession>, infra::errors::Error> {
    Ok(known_session(token).await?.filter(|s| s.access_live(now)))
}

/// The session whose current access token is `token`, live or ended. [strong: reads only]
#[cfg(any(feature = "enterprise", test))]
async fn known_session(token: &str) -> Result<Option<MobileSession>, infra::errors::Error> {
    infra::table::mobile_sessions::get_by_access_hash(&hash_secret(token)).await
}

/// The session a sign-out names, once its body reads and its proof holds. [strong: reads only]
#[cfg(any(feature = "enterprise", test))]
async fn admit_sign_out(
    parts: &Parts,
    body: Body,
    now: i64,
    proof: impl Fn(&Parts, &MobileSession, &str, &[u8], i64) -> Option<ProofError>,
) -> Result<MobileSession, Response> {
    let now_secs = now / 1_000_000;
    let Some(token) = mobile_bearer(&parts.headers) else {
        return Err(coded(StatusCode::UNAUTHORIZED, "invalid_token"));
    };
    // An ended session signs out too, or its registrations would keep getting pages.
    let session = match known_session(token).await {
        Ok(Some(session)) => session,
        Ok(None) => return Err(coded(StatusCode::UNAUTHORIZED, "invalid_token")),
        Err(e) => return Err(internal_error("sign_out", &e)),
    };
    let Some(body) = read_body(body).await else {
        return Err(coded(StatusCode::BAD_REQUEST, "invalid_request"));
    };
    if let Some(problem) = proof(parts, &session, token, &body, now_secs) {
        return Err((StatusCode::UNAUTHORIZED, Json(problem.body(now_secs))).into_response());
    }
    Ok(session)
}

/// Revokes, then deletes and publishes the install's row in every org. [weak: a retry finishes]
#[cfg(any(feature = "enterprise", test))]
async fn end_session(
    session: &MobileSession,
    now: i64,
    publish: impl AsyncFn(&str, &str, &str),
) -> Result<(), infra::errors::Error> {
    use infra::table::mobile_sessions;

    // Revoked first: a newer sign-in on this phone owns the session and its rows by now.
    if !mobile_sessions::revoke(&session.id, &session.device_public_key, now).await? {
        return Ok(());
    }
    let deleted =
        infra::table::oncall_push_devices::delete_install(&session.user_email, &session.install_id)
            .await?;
    for device in &deleted {
        publish(&device.org_id, &session.user_email, &session.install_id).await;
    }
    Ok(())
}

/// Endpoint 6's order for a phone call, then ends a pending previous refresh token. [strong]
#[cfg(any(feature = "enterprise", test))]
async fn admit_phone_call<T>(
    parts: &Parts,
    body: Body,
    now: i64,
    proof: impl Fn(&Parts, &MobileSession, &str, &[u8], i64) -> Option<ProofError>,
    parse: impl Fn(&[u8]) -> Option<T>,
) -> Result<(MobileSession, T), Response> {
    let now_secs = now / 1_000_000;
    let Some(token) = mobile_bearer(&parts.headers) else {
        return Err(coded(StatusCode::UNAUTHORIZED, "invalid_token"));
    };
    let session = match live_session(token, now).await {
        Ok(Some(session)) => session,
        Ok(None) => return Err(coded(StatusCode::UNAUTHORIZED, "invalid_token")),
        Err(e) => return Err(internal_error("phone_call", &e)),
    };
    match app_session_refused(&session.user_email).await {
        Ok(false) => {}
        Ok(true) => return Err(coded(StatusCode::UNAUTHORIZED, "invalid_token")),
        Err(e) => return Err(internal_error("phone_call", &e)),
    }
    let Some(body) = read_body(body).await else {
        return Err(coded(StatusCode::BAD_REQUEST, "invalid_request"));
    };
    let Some(parsed) = parse(&body) else {
        return Err(coded(StatusCode::BAD_REQUEST, "invalid_request"));
    };
    if let Some(problem) = proof(parts, &session, token, &body, now_secs) {
        return Err((StatusCode::UNAUTHORIZED, Json(problem.body(now_secs))).into_response());
    }
    if session.prev_refresh_hash.is_some()
        && let Err(e) =
            infra::table::mobile_sessions::clear_prev(&session.id, &hash_secret(token)).await
    {
        return Err(internal_error("phone_call", &e));
    }
    Ok((session, parsed))
}

/// Decides, writes once, then publishes and tells of replaced rows. [weak: losses only logged]
#[cfg(any(feature = "enterprise", test))]
async fn record_receipt<W, P, T>(
    session: &MobileSession,
    receipt: &Receipt,
    now: i64,
    test: Option<TestClaims>,
    write: impl Fn(String, String, ResponseEvent) -> W,
    publish: impl Fn(PushDevice) -> P,
    tell: impl Fn(PushDevice, Vec<PushDevice>) -> T,
) -> Result<ReceiptDecision, infra::errors::Error>
where
    W: Future<Output = Result<(), infra::errors::Error>>,
    P: Future<Output = ()>,
    T: Future<Output = ()>,
{
    use infra::table::{oncall_push_devices, oncall_responses};

    let device = oncall_push_devices::get_by_id(&receipt.registration_id).await?;
    let events = match &receipt.target {
        ReceiptTarget::Page(id) => oncall_responses::list_events_and_deliveries(id).await?,
        ReceiptTarget::Test(_) => Vec::new(),
    };
    let caller = ReceiptCaller {
        user_email: &session.user_email,
        install_id: &session.install_id,
    };
    let facts = ReceiptFacts {
        device: device.as_ref(),
        deliveries: &events,
        receipts: &events,
        test: test.as_ref(),
    };
    let decision = receipt_decision(receipt, caller, facts, now);
    match (&decision, &receipt.target, device) {
        (ReceiptDecision::Write(entry), ReceiptTarget::Page(id), Some(device)) => {
            write(device.org_id, id.clone(), entry.as_ref().clone()).await?;
        }
        (ReceiptDecision::Verify, _, Some(device)) => {
            if let Some(done) = oncall_push_devices::verify_and_replace(&device.id, now).await? {
                publish(done.device.clone()).await;
                for old in &done.replaced {
                    publish(old.clone()).await;
                }
                if !done.replaced.is_empty() {
                    tell(done.device, done.replaced).await;
                }
            }
        }
        _ => {}
    }
    Ok(decision)
}

/// The session's registration when a push of `response_id` to it was accepted, in any run (A4-R5).
#[cfg(any(feature = "enterprise", test))]
async fn pushed_device(
    session: &MobileSession,
    registration_id: &str,
    response_id: &str,
) -> Result<Option<PushDevice>, infra::errors::Error> {
    let device = infra::table::oncall_push_devices::get_by_id(registration_id)
        .await?
        .filter(|d| {
            d.install_id == session.install_id
                && d.user_email.eq_ignore_ascii_case(&session.user_email)
        });
    let Some(device) = device else {
        return Ok(None);
    };
    let deliveries = infra::table::oncall_responses::list_deliveries(response_id).await?;
    Ok(pushed_registrations(&deliveries, None)
        .contains(&device.id)
        .then_some(device))
}

/// Endpoint 12 after admission, in A4-R11's order; it acknowledges only an unheld page (A4-R12).
#[cfg(any(feature = "enterprise", test))]
async fn phone_acknowledge<S, G, R, A>(
    session: &MobileSession,
    ask: &PhoneAckRequest,
    standing: impl Fn(String) -> S,
    rule: impl Fn(String) -> G,
    read: impl Fn(String) -> R,
    acknowledge: impl Fn(
        String,
        Option<openobserve_core::alerts::ack::Problem>,
        openobserve_core::alerts::ack::Verb,
        config::meta::alerts::ack::AckSource,
    ) -> A,
) -> PhoneAckDone
where
    S: Future<Output = Result<Option<PhoneRefusal>, Response>>,
    G: Future<Output = Result<Option<openobserve_core::alerts::ack::Problem>, Response>>,
    R: Future<Output = Result<config::meta::oncall::Response, Response>>,
    A: Future<Output = Result<bool, Response>>,
{
    use config::meta::{alerts::ack::AckSource, oncall::ack_answer};
    use openobserve_core::alerts::ack::Verb;

    let device = match pushed_device(session, &ask.registration_id, &ask.response_id).await {
        Ok(Some(device)) => Ok(device),
        Ok(None) => Err(refused(PhoneRefusal::NOT_PUSHED)),
        Err(e) => Err(internal_error("acknowledge", &e)),
    };
    let org_id = device
        .as_ref()
        .map_or_else(|_| String::new(), |d| d.org_id.clone());
    let mut tried = false;
    let mut changed = false;
    let answer: Result<PhoneAckAnswer, Response> = async {
        let org = device?.org_id;
        if let Some(refusal) = standing(org.clone()).await? {
            return Err(refused(refusal));
        }
        let problem = rule(org.clone()).await?;
        let before = read(org.clone()).await?;
        if let Some(answer) = ack_answer(&before, &session.user_email).answer() {
            return Ok(answer);
        }
        // Set first: it saves group by group, so a failed one may still have changed the page.
        tried = true;
        changed = acknowledge(org.clone(), problem, Verb::Acknowledge, AckSource::Mobile).await?;
        let after = read(org).await?;
        Ok(ack_answer(&after, &session.user_email).answer_after_ack())
    }
    .await;
    PhoneAckDone {
        org_id,
        event: acknowledge_event(&answer, tried),
        changed: changed && answer.is_ok(),
        response: answer.map_or_else(|resp| resp, |answer| Json(answer).into_response()),
    }
}

/// Endpoint 12's audited outcome; one that was `tried` always has one. [pure][no-fail]
#[cfg(any(feature = "enterprise", test))]
fn acknowledge_event(
    answer: &Result<PhoneAckAnswer, Response>,
    tried: bool,
) -> Option<&'static str> {
    use openobserve_core::authz::unavailable::AUTHZ_HEADER;

    match answer {
        Ok(answer) => Some(answer.result),
        Err(resp)
            if resp.status() == StatusCode::FORBIDDEN
                || resp.headers().contains_key(AUTHZ_HEADER) =>
        {
            Some("acknowledge_refused")
        }
        Err(_) => tried.then_some("acknowledge_unconfirmed"),
    }
}

/// Endpoint 11's answer for each decision. [pure]
#[cfg(any(feature = "enterprise", test))]
fn receipt_response(decision: &ReceiptDecision) -> Response {
    match decision {
        ReceiptDecision::Write(_) | ReceiptDecision::Verify | ReceiptDecision::Nothing => {
            StatusCode::NO_CONTENT.into_response()
        }
        ReceiptDecision::NotPushed => refused(PhoneRefusal::NOT_PUSHED),
        ReceiptDecision::TestExpired => refused(PhoneRefusal::TEST_EXPIRED),
        ReceiptDecision::Invalid => coded(StatusCode::BAD_REQUEST, "invalid_request"),
    }
}

/// A 403 the app can show: the code and a sentence. [pure]
#[cfg(any(feature = "enterprise", test))]
fn refused(refusal: PhoneRefusal) -> Response {
    (StatusCode::FORBIDDEN, Json(refusal)).into_response()
}

/// The `o2m.` token in `Authorization: Bearer …`; any other credential is `None`. [pure]
#[cfg(any(feature = "enterprise", test))]
fn mobile_bearer(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::AUTHORIZATION)?
        .to_str()
        .ok()?
        .strip_prefix("Bearer ")
        .filter(|token| token.starts_with(ACCESS_PREFIX))
}

/// The path and query exactly as the phone sent them, base URI included (B1-P9).
#[cfg(any(feature = "enterprise", test))]
fn path_and_query(extensions: &Extensions, uri: &Uri) -> String {
    let uri = extensions
        .get::<OriginalUri>()
        .map_or(uri, |original| &original.0);
    uri.path_and_query()
        .map_or_else(|| uri.path().to_string(), |pq| pq.as_str().to_string())
}

/// The body, or `None` past the 4 KiB cap (A2a-R9).
#[cfg(any(feature = "enterprise", test))]
async fn read_body(body: Body) -> Option<Bytes> {
    axum::body::to_bytes(body, MAX_PAIR_BODY_BYTES).await.ok()
}

/// Counts one call from `ip` against `counters`; true past `budget` a minute.
#[cfg(any(feature = "enterprise", test))]
fn ip_budget_over(counters: &ShardedCounters, ip: Option<RealIp>, budget: u32) -> bool {
    let key = ip.map_or_else(|| SHARED_IP.to_owned(), |ip| ip_key(ip.0));
    counters.over_budget(&key, MINUTE, budget)
}

#[cfg(any(feature = "enterprise", test))]
fn coded(status: StatusCode, error: &'static str) -> Response {
    (status, Json(PairingError::new(error))).into_response()
}

/// The `sea-orm` text carries SQL fragments, and these routes are open to anyone.
#[cfg(any(feature = "enterprise", test))]
fn internal_error(context: &str, e: &impl std::fmt::Display) -> Response {
    tracing::error!("[mobile] {context}: {e}");
    coded(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
}

/// The audit record of an app route call that answered `status` (A5-R4). [pure][no-fail]
#[cfg(feature = "enterprise")]
fn app_route_audit(
    named: &AppRouteAudit,
    call: &AppCall,
    status: StatusCode,
    now: i64,
) -> AuditMessage {
    let (http_method, http_path) = named.event.route();
    let error_msg = named.event.refusal().map(str::to_string);
    AuditMessage {
        login_ip: call.login_ip.clone(),
        user_agent: call.user_agent.clone(),
        user_email: named.user_email.clone(),
        org_id: named.org_id.clone(),
        _timestamp: now,
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: http_method.to_string(),
            http_path: http_path.to_string(),
            http_body: named.body(),
            http_query_params: String::new(),
            http_response_code: status.as_u16(),
            error_msg,
            trace_id: None,
        },
        delegated: None,
        mobile: named.session_id.as_ref().map(|session_id| MobileAudit {
            session_id: session_id.clone(),
            install_id: named.install_id.clone(),
        }),
        fleet_id: None,
        target: named.target.clone(),
        v2: change_fields(named),
    }
}

/// The audit columns the page route fills, for the app's own acknowledge only. [pure][no-fail]
#[cfg(feature = "enterprise")]
fn change_fields(named: &AppRouteAudit) -> AuditFieldsV2 {
    match named.event {
        MobileAuditEvent::Acknowledge(_) => AuditFieldsV2 {
            actor_kind: Some(ActorKind::User),
            actor: Some(named.user_email.clone()),
            channel: Some(Channel::Api),
            object_type: Some(ObjectType::OncallResponse.to_string()),
            object_id: named.target.clone(),
            action: named.acknowledged.then_some(ChangeAction::Ack),
            ..Default::default()
        },
        MobileAuditEvent::Claimed
        | MobileAuditEvent::Burned
        | MobileAuditEvent::PickedUp
        | MobileAuditEvent::SignedIn
        | MobileAuditEvent::Refused(_)
        | MobileAuditEvent::Refreshed
        | MobileAuditEvent::SignedOut => AuditFieldsV2::default(),
    }
}

/// Writes the record of `named` for the call's answer `status`; `None` writes nothing. [no-fail]
#[cfg(feature = "enterprise")]
async fn record(
    named: Option<AppRouteAudit>,
    call: &AppCall,
    status: StatusCode,
    write: &impl AsyncFn(AuditMessage),
) {
    if let Some(named) = named {
        let now = config::utils::time::now_micros();
        write(app_route_audit(&named, call, status, now)).await;
    }
}

/// Hands `message` to `write` only while the audit trail is on (A5-R6). [no-fail]
#[cfg(feature = "enterprise")]
async fn write_app_route_audit(
    enabled: bool,
    message: AuditMessage,
    write: impl AsyncFn(AuditMessage),
) {
    if enabled {
        write(message).await;
    }
}

/// The app routes' writer: the audit trail, behind its switch. [no-fail]
#[cfg(feature = "enterprise")]
async fn audit_app_route(message: AuditMessage) {
    let enabled = o2_enterprise::enterprise::common::config::get_config()
        .common
        .audit_enabled;
    write_app_route_audit(enabled, message, async |m| audit::audit(m).await).await;
}

#[cfg(test)]
pub(crate) mod tests {
    use std::cell::RefCell;

    use common::meta::user::TokenValidationResponse;
    use config::meta::oncall::{
        ReceiptEvent,
        pairing::{
            Claim, LoginRequest, ProofError, REFRESH_TTL_MICROS, parse_login_request,
            parse_pair_request,
        },
    };
    #[cfg(feature = "enterprise")]
    use openobserve_api_common::auth::mobile::MobileCaller;
    use openobserve_api_common::auth::validator::AuthError;

    use super::*;
    use crate::request::oncall::devices::tests::meta_store;

    const OPEN: LoginGates = LoginGates {
        native_login: true,
        root_only_refused: false,
    };

    fn now() -> i64 {
        config::utils::time::now_micros()
    }

    pub(crate) fn claim_for(install: &str, key: &str) -> Claim {
        Claim {
            install_id: install.into(),
            device_name: "Pixel 8".into(),
            os_version: "Android 15".into(),
            platform: 2,
            app_version: "1.0.0".into(),
            device_public_key: key.into(),
        }
    }

    fn request(code: &str, install: &str, key: &str) -> PairRequest {
        PairRequest {
            pairing_code: code.into(),
            device_public_key: key.into(),
            install_id: install.into(),
            platform: 2,
            device_name: "Pixel 8".into(),
            os_version: "Android 15".into(),
            app_version: "1.0.0".into(),
        }
    }

    async fn pair_as(code: &str, install: &str, key: &str, number: i16) -> PairAnswer {
        pair_named(code, install, key, number).await.0
    }

    /// Endpoint 3's answer and the record it names, for a member of the code's org.
    async fn pair_named(
        code: &str,
        install: &str,
        key: &str,
        number: i16,
    ) -> (PairAnswer, Option<AppRouteAudit>) {
        pair_with_code(
            &request(code, install, key),
            now(),
            || number,
            async |_, _| true,
        )
        .await
        .unwrap()
    }

    /// The tokens of a session `owner` paired on `install` with `key` in a fresh code of `org`.
    pub(crate) async fn paired(org: &str, owner: &str, install: &str, key: &str) -> Issued {
        let code = crate::request::oncall::pairing::tests::fresh_code(org, owner).await;
        let row = infra::table::mobile_pairing_codes::get_by_hash(&hash_secret(&code.pairing_code))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(
            pair_as(&code.pairing_code, install, key, 42).await,
            PairAnswer::Pending(42)
        );
        assert!(
            infra::table::mobile_pairing_codes::approve(&row.id, now())
                .await
                .unwrap()
        );
        match pair_as(&code.pairing_code, install, key, 42).await {
            PairAnswer::Tokens(issued) => issued,
            other => panic!("no tokens: {other:?}"),
        }
    }

    pub(crate) async fn session_for(issued: &Issued) -> MobileSession {
        session_of(&issued.access_token).await
    }

    pub(crate) async fn live(issued: &Issued) -> bool {
        live_session(&issued.access_token, now())
            .await
            .unwrap()
            .is_some()
    }

    async fn code_row(code: &str) -> PairingRow {
        infra::table::mobile_pairing_codes::get_by_hash(&hash_secret(code))
            .await
            .unwrap()
            .unwrap()
    }

    fn device(org: &str, owner: &str, install: &str) -> PushDevice {
        PushDevice {
            id: format!("{org}_{install}"),
            org_id: org.into(),
            user_email: owner.into(),
            install_id: install.into(),
            session_id: None,
            platform: 2,
            device_type: "phone".into(),
            push_token: "tok".into(),
            payload_key: "plain:k".into(),
            device_public_key: "k1".into(),
            device_name: "Pixel 8".into(),
            os_version: None,
            app_version: None,
            sound: "default".into(),
            ring_through: 1,
            critical_alerts: true,
            health: None,
            enabled: true,
            verified_at: None,
            disabled_reason: None,
            last_seen_at: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    /// A2a-R9: past 30 calls a minute from one address, and past 10 for one code, are refused.
    #[test]
    fn test_pair_limits_per_ip_and_per_code() {
        let limits = MobileLimits::default();
        let ip = Some(RealIp("10.0.0.1".parse().unwrap()));
        let other = Some(RealIp("10.0.0.2".parse().unwrap()));
        assert!((0..30).all(|_| !limits.ip_over(ip)));
        assert!(limits.ip_over(ip), "31st call from one address");
        assert!(!limits.ip_over(other));
        assert!((0..10).all(|_| !limits.code_over("h1")));
        assert!(limits.code_over("h1"), "11th call for one code");
        assert!(!limits.code_over("h2"));
        assert!((0..30).all(|_| !limits.ip_over(None)));
        assert!(limits.ip_over(None), "unresolved callers share one budget");
    }

    /// A2a-R9: a body past 4 KiB is refused before it is parsed.
    #[tokio::test]
    async fn test_a_body_past_4_kib_is_refused() {
        let at_cap = Body::from(vec![b' '; MAX_PAIR_BODY_BYTES]);
        assert!(read_body(at_cap).await.is_some());
        let over = Body::from(vec![b' '; MAX_PAIR_BODY_BYTES + 1]);
        assert!(read_body(over).await.is_none());
        assert!(parse_pair_request(b"{}").is_none());
    }

    /// A2a-R12: only an `o2m.` bearer is a mobile token.
    #[test]
    fn test_mobile_bearer_takes_only_an_o2m_token() {
        for (value, want) in [
            ("Bearer o2m.abc", Some("o2m.abc")),
            ("Bearer o2mr.abc", None),
            ("Bearer o2dt.abc", None),
            ("Basic o2m.abc", None),
            ("o2m.abc", None),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(header::AUTHORIZATION, value.parse().unwrap());
            assert_eq!(mobile_bearer(&headers), want, "{value}");
        }
        assert_eq!(mobile_bearer(&HeaderMap::new()), None);
    }

    /// B1-P9: the proof covers the path and query as received, base URI included.
    #[test]
    fn test_path_and_query_is_the_original_uri() {
        let mut req = Request::builder()
            .uri("/api/v1/mobile/session?x=1")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            path_and_query(req.extensions(), req.uri()),
            "/api/v1/mobile/session?x=1"
        );
        req.extensions_mut().insert(OriginalUri(
            "/o2/api/v1/mobile/session?x=1".parse().unwrap(),
        ));
        assert_eq!(
            path_and_query(req.extensions(), req.uri()),
            "/o2/api/v1/mobile/session?x=1"
        );
    }

    /// CC4: an org segment the phone percent-encoded reaches the proof still encoded.
    #[test]
    fn test_path_and_query_keeps_the_percent_encoding() {
        let raw = "/api/v2/ac%20me/oncall/responses?q=a%2Fb";
        let mut req = Request::builder().uri(raw).body(Body::empty()).unwrap();
        req.extensions_mut()
            .insert(OriginalUri(raw.parse().unwrap()));
        assert_eq!(path_and_query(req.extensions(), req.uri()), raw);
    }

    /// A2a-R4: same key twice gets the same number; another key burns it for both.
    #[tokio::test]
    async fn test_a_second_key_burns_the_code_for_both_phones() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_burn_{}", now());
        let code = crate::request::oncall::pairing::tests::fresh_code(&org, "ana@o2.ai")
            .await
            .pairing_code;

        assert_eq!(
            pair_as(&code, "i_1", "k1", 42).await,
            PairAnswer::Pending(42)
        );
        assert_eq!(
            pair_as(&code, "i_1", "k1", 77).await,
            PairAnswer::Pending(42)
        );
        assert_eq!(pair_as(&code, "i_2", "k2", 11).await, PairAnswer::Unusable);
        assert_eq!(pair_as(&code, "i_1", "k1", 42).await, PairAnswer::Unusable);
        assert!(code_row(&code).await.burned_at.is_some());
        assert_eq!(
            pair_as("unknown", "i_1", "k1", 42).await,
            PairAnswer::Unusable
        );
    }

    /// A2a-R4: two phones racing on one code never both hold a claim; the loser burns it.
    #[tokio::test]
    async fn test_racing_phones_leave_one_claim_and_a_burn() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_race_{}", now());
        let code = crate::request::oncall::pairing::tests::fresh_code(&org, "ana@o2.ai")
            .await
            .pairing_code;

        let (a, b) = tokio::join!(
            pair_as(&code, "i_1", "k1", 11),
            pair_as(&code, "i_2", "k2", 22)
        );

        let pending = [&a, &b]
            .iter()
            .filter(|x| matches!(x, PairAnswer::Pending(_)))
            .count();
        assert_eq!(pending, 1, "{a:?} {b:?}");
        let row = code_row(&code).await;
        assert!(row.claim.is_some() && row.burned_at.is_some(), "{row:?}");
    }

    /// A2a-R6: no token before approval; after it, only the claim key, and only a member, gets one.
    #[tokio::test]
    async fn test_tokens_go_only_to_the_claim_key_after_approval() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_pickup_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        let code = crate::request::oncall::pairing::tests::fresh_code(&org, &owner)
            .await
            .pairing_code;
        assert_eq!(
            pair_as(&code, "i_1", "k1", 42).await,
            PairAnswer::Pending(42)
        );
        assert_eq!(
            pair_as(&code, "i_1", "k1", 42).await,
            PairAnswer::Pending(42),
            "not yet"
        );
        let row = code_row(&code).await;
        infra::table::mobile_pairing_codes::approve(&row.id, now())
            .await
            .unwrap();

        assert_eq!(
            pair_as(&code, "i_1", "k2", 42).await,
            PairAnswer::Unusable,
            "other key"
        );
        let removed = pair_with_code(
            &request(&code, "i_1", "k1"),
            now(),
            || 42,
            async |_, _| false,
        )
        .await
        .unwrap();
        assert_eq!(removed, (PairAnswer::Unusable, None), "no longer a member");

        let PairAnswer::Tokens(issued) = pair_as(&code, "i_1", "k1", 42).await else {
            panic!("the claim key picks up its tokens");
        };
        assert_eq!(issued.user_email, owner);
        let session = live_session(&issued.access_token, now())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.access_hash, hash_secret(&issued.access_token));
        assert_eq!(session.refresh_hash, hash_secret(&issued.refresh_token));
        assert_eq!(
            (
                session.install_id.as_str(),
                session.device_public_key.as_str()
            ),
            ("i_1", "k1")
        );
        let spent = code_row(&code).await;
        assert_eq!(spent.spent_by_session, Some(session.id.clone()));

        // Q2: a lost reply is picked up again inside the 5 minutes; the first tokens die.
        let PairAnswer::Tokens(again) = pair_as(&code, "i_1", "k1", 42).await else {
            panic!("a repeat pick-up re-issues");
        };
        assert!(!live(&issued).await);
        let renewed = live_session(&again.access_token, now())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(renewed.id, session.id, "the same session row");
    }

    /// A2a-R5: after a wrong number burns the code, the phone's pick-up gets 410.
    #[tokio::test]
    async fn test_a_wrong_number_leaves_the_phone_nothing_to_pick_up() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_wrong_{}", now());
        let created = crate::request::oncall::pairing::tests::fresh_code(&org, "ana@o2.ai").await;
        let code = &created.pairing_code;
        assert_eq!(
            pair_as(code, "i_1", "k1", 42).await,
            PairAnswer::Pending(42)
        );
        let row = code_row(code).await;
        infra::table::mobile_pairing_codes::burn(&row.id, now())
            .await
            .unwrap();
        assert_eq!(pair_as(code, "i_1", "k1", 42).await, PairAnswer::Unusable);
    }

    /// A2a-R13: pairing the install again replaces its session; device rows stay.
    #[tokio::test]
    async fn test_a_re_pair_replaces_the_session_and_keeps_device_rows() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_repair_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        infra::table::oncall_push_devices::put_replica(&device(&org, &owner, "i_1"))
            .await
            .unwrap();
        let first = paired(&org, &owner, "i_1", "k1").await;
        let second = paired(&org, &owner, "i_1", "k2").await;

        assert!(!live(&first).await, "the old access token stops working");
        let session = live_session(&second.access_token, now())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(session.device_public_key, "k2");
        let devices = infra::table::oncall_push_devices::list_for(&org, &owner)
            .await
            .unwrap();
        assert_eq!(
            devices.len(),
            1,
            "endpoint 8 rewrites device rows, not a re-pair"
        );
    }

    /// A2a-R10: sign-out deletes the install in every org, publishes each, and ends the session.
    #[tokio::test]
    async fn test_sign_out_deletes_every_orgs_row_publishes_each_and_revokes() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_signout_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        let other_org = format!("{org}_b");
        for (o, install) in [(&org, "i_1"), (&other_org, "i_1"), (&org, "i_2")] {
            infra::table::oncall_push_devices::put_replica(&device(o, &owner, install))
                .await
                .unwrap();
        }
        let issued = paired(&org, &owner, "i_1", "k1").await;
        let session = live_session(&issued.access_token, now())
            .await
            .unwrap()
            .unwrap();
        let published = RefCell::new(Vec::new());

        end_session(&session, now(), async |o: &str, e: &str, i: &str| {
            published.borrow_mut().push(format!("{o}|{e}|{i}"));
        })
        .await
        .unwrap();

        let mut published = published.into_inner();
        published.sort();
        let mut want = vec![
            format!("{org}|{owner}|i_1"),
            format!("{other_org}|{owner}|i_1"),
        ];
        want.sort();
        assert_eq!(published, want, "one publish per org row deleted");
        assert!(!live(&issued).await, "the token is dead");
        let left = infra::table::oncall_push_devices::list_for(&org, &owner)
            .await
            .unwrap();
        assert_eq!(left.len(), 1, "the other install stays");
        assert_eq!(left[0].install_id, "i_2");
    }

    /// A late sign-out leaves a newer sign-in alone, but ends a refreshed session.
    #[tokio::test]
    async fn test_a_late_sign_out_spares_a_newer_sign_in_but_not_a_refresh() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_signout_late_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        for (install, new_key, survives) in [("i_1", "k_new", true), ("i_2", "k_old", false)] {
            let old = session_for(&paired(&org, &owner, install, "k_old").await).await;
            let new = paired(&org, &owner, install, new_key).await;
            infra::table::oncall_push_devices::put_replica(&device(&org, &owner, install))
                .await
                .unwrap();

            end_session(&old, now(), async |_, _, _| {}).await.unwrap();

            assert_eq!(live(&new).await, survives, "{install}");
            let rows = infra::table::oncall_push_devices::list_for(&org, &owner)
                .await
                .unwrap();
            let kept = rows.iter().any(|d| d.install_id == install);
            assert_eq!(kept, survives, "{install}");
        }
    }

    /// S3: a known token of an expired or revoked session still signs out, if its proof is good.
    #[tokio::test]
    async fn test_sign_out_is_admitted_on_an_ended_session() {
        if !meta_store().await {
            return;
        }
        let at = now();
        let org = format!("t_signout_ended_{at}");
        let owner = format!("ana_{org}@o2.ai");
        let expired = paired(&org, &owner, "i_1", "k1").await;
        let revoked = paired(&org, &owner, "i_2", "k2").await;
        let past_expiry = session_for(&expired).await.access_expires_at;
        let to_revoke = session_for(&revoked).await;
        infra::table::mobile_sessions::revoke(&to_revoke.id, &to_revoke.device_public_key, at)
            .await
            .unwrap();
        let (expired, revoked) = (expired.access_token, revoked.access_token);
        let invalid_token = r#"{"error":"invalid_token"}"#;
        let proof_invalid = r#"{"error":"proof_invalid"}"#;

        for (why, token, when, problem, want) in [
            ("expired", expired.as_str(), past_expiry, None, Ok("i_1")),
            ("revoked", &revoked, at, None, Ok("i_2")),
            ("unknown", "o2m.unknown", at, None, Err(invalid_token)),
            (
                "revoked, bad proof",
                &revoked,
                at,
                Some(ProofError::Invalid),
                Err(proof_invalid),
            ),
        ] {
            let parts = phone_parts(Some(token));
            let proof = |_: &Parts, _: &MobileSession, _: &str, _: &[u8], _: i64| problem;
            let got = match admit_sign_out(&parts, Body::empty(), when, proof).await {
                Ok(session) => Ok(session.install_id),
                Err(refused) => Err(answer_of(refused).await),
            };
            let want = want
                .map(String::from)
                .map_err(|body| (StatusCode::UNAUTHORIZED, body.to_string()));
            assert_eq!(got, want, "{why}");
        }
    }

    fn login_request(email: &str, install: &str, key: &str) -> LoginRequest {
        let body = format!(
            r#"{{"email":"{email}","password":"pw","device_public_key":"{key}",
            "install_id":"{install}","platform":2,"device_name":"Pixel 8","app_version":"1.0.0"}}"#
        );
        parse_login_request(body.as_bytes()).unwrap()
    }

    fn valid(email: &str, internal: bool) -> Result<TokenValidationResponse, AuthError> {
        Ok(TokenValidationResponse {
            is_valid: true,
            user_email: email.to_string(),
            is_internal_user: internal,
            ..Default::default()
        })
    }

    async fn refresh(token: &str) -> RefreshAnswer {
        refresh_with(token, now(), |_| None).await.unwrap()
    }

    fn pair_of(answer: RefreshAnswer) -> RefreshedTokens {
        match answer {
            RefreshAnswer::Tokens(t, _) => t,
            other => panic!("no pair: {other:?}"),
        }
    }

    async fn session_of(access_token: &str) -> MobileSession {
        infra::table::mobile_sessions::get_by_access_hash(&hash_secret(access_token))
            .await
            .unwrap()
            .unwrap()
    }

    /// A2b-R7: endpoints 4 and 5 each allow 30 calls a minute per address, on their own budgets.
    #[test]
    fn test_login_and_token_limits_per_ip() {
        let limits = MobileLimits::default();
        let ip = Some(RealIp("10.0.0.1".parse().unwrap()));
        assert!((0..30).all(|_| !limits.login_over(ip)));
        assert!(limits.login_over(ip), "31st login from one address");
        assert!((0..30).all(|_| !limits.token_over(ip)), "its own budget");
        assert!(limits.token_over(ip), "31st refresh from one address");
        assert!(!limits.ip_over(ip), "pairing keeps its budget");
    }

    /// A2b-R6: the gates, then the web's password check; nothing is issued on any refusal.
    #[tokio::test]
    async fn test_login_refusals_in_order() {
        type Check = fn() -> Result<TokenValidationResponse, AuthError>;

        let req = login_request("ana@o2.ai", "i_1", "k1");
        let closed = LoginGates {
            native_login: false,
            ..OPEN
        };
        let root_only = LoginGates {
            root_only_refused: true,
            ..OPEN
        };
        let locked: Check = || {
            Err(AuthError::Locked {
                retry_after_secs: 42,
            })
        };
        let wrong: Check = || Err(AuthError::Forbidden("Not allowed".into()));
        let not_valid: Check = || {
            Ok(TokenValidationResponse {
                is_valid: false,
                ..Default::default()
            })
        };
        let cases: [(LoginGates, Check, bool, LoginRefusal, &str); 7] = [
            (
                closed,
                || valid("ana@o2.ai", true),
                false,
                LoginRefusal::NativeLoginDisabled,
                "login off",
            ),
            (
                root_only,
                || valid("ana@o2.ai", true),
                false,
                LoginRefusal::InvalidCredentials,
                "root only",
            ),
            (
                OPEN,
                wrong,
                false,
                LoginRefusal::InvalidCredentials,
                "wrong password",
            ),
            (
                OPEN,
                not_valid,
                false,
                LoginRefusal::InvalidCredentials,
                "not valid",
            ),
            (OPEN, locked, false, LoginRefusal::Locked(42), "lockout"),
            (
                OPEN,
                || valid("ana@o2.ai", false),
                false,
                LoginRefusal::InvalidCredentials,
                "SSO-only",
            ),
            (
                OPEN,
                || valid("ana@o2.ai", true),
                true,
                LoginRefusal::PasswordResetRequired,
                "expired password",
            ),
        ];
        for (gates, check, reset, want, why) in cases {
            let answer = login_with(&req, gates, now(), async |_, _| check(), async |_| reset)
                .await
                .unwrap();
            assert_eq!(answer, LoginAnswer::Refused(want), "{why}");
        }
    }

    /// A2b-R6: each refusal answers its contract code; a lockout carries `Retry-After`.
    #[tokio::test]
    async fn test_login_refusals_answer_their_codes() {
        for (refusal, status, body) in [
            (
                LoginRefusal::NativeLoginDisabled,
                StatusCode::FORBIDDEN,
                r#"{"error":"native_login_disabled"}"#,
            ),
            (
                LoginRefusal::PasswordResetRequired,
                StatusCode::FORBIDDEN,
                r#"{"error":"password_reset_required"}"#,
            ),
            (
                LoginRefusal::InvalidCredentials,
                StatusCode::UNAUTHORIZED,
                r#"{"error":"invalid_credentials"}"#,
            ),
        ] {
            let resp = refusal.response();
            assert_eq!(resp.status(), status, "{refusal:?}");
            let got = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(&got[..], body.as_bytes(), "{refusal:?}");
        }
        let locked = LoginRefusal::Locked(42).response();
        assert_eq!(locked.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(locked.headers()[header::RETRY_AFTER], "42");
    }

    /// [strong] tag: a failed session write issues nothing.
    #[tokio::test]
    async fn test_a_failed_login_write_issues_nothing() {
        use infra::db::fail_writes_for_test as fail;

        if !meta_store().await {
            return;
        }
        let owner = format!("ana_login_fail_{}@o2.ai", now());
        let ok = async |_: &str, _: &str| valid(&owner, true);
        fail("INSERT", "mobile_sessions", "user_email", &owner, true).await;
        let req = login_request(&owner, "i_1", "k1");
        let got = login_with(&req, OPEN, now(), ok, async |_| false).await;
        fail("INSERT", "mobile_sessions", "user_email", &owner, false).await;

        assert!(got.is_err());
        let stored = infra::table::mobile_sessions::revoke_all_for_user(&owner, now()).await;
        assert_eq!(stored.unwrap(), 0, "no session was stored");
    }

    /// [strong] tag: a failed rotation keeps the session, so the same token refreshes later.
    #[tokio::test]
    async fn test_a_failed_refresh_write_keeps_the_session() {
        use infra::db::fail_writes_for_test as fail;

        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_refresh_fail_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        let issued = paired(&org, &owner, "i_1", "k1").await;
        let before = session_of(&issued.access_token).await;
        fail("UPDATE", "mobile_sessions", "id", &before.id, true).await;
        let got = refresh_with(&issued.refresh_token, now(), |_| None).await;
        fail("UPDATE", "mobile_sessions", "id", &before.id, false).await;

        assert!(got.is_err());
        assert_eq!(session_of(&issued.access_token).await, before);
        pair_of(refresh(&issued.refresh_token).await);
    }

    /// A2b-R6: a login issues hashed tokens; a second one on the install replaces that session.
    #[tokio::test]
    async fn test_a_login_issues_a_session_and_a_second_replaces_it() {
        if !meta_store().await {
            return;
        }
        let owner = format!("ana_login_{}@o2.ai", now());
        let ok = async |_: &str, _: &str| valid(&owner, true);
        let LoginAnswer::Tokens(first) = login_with(
            &login_request(&owner, "i_1", "k1"),
            OPEN,
            now(),
            ok,
            async |_| false,
        )
        .await
        .unwrap() else {
            panic!("the right password signs in");
        };
        let session = session_of(&first.access_token).await;
        assert_eq!(session.refresh_hash, hash_secret(&first.refresh_token));
        assert_eq!(
            (
                session.user_email.as_str(),
                session.install_id.as_str(),
                session.device_public_key.as_str()
            ),
            (owner.as_str(), "i_1", "k1")
        );

        let LoginAnswer::Tokens(second) = login_with(
            &login_request(&owner, "i_1", "k2"),
            OPEN,
            now(),
            ok,
            async |_| false,
        )
        .await
        .unwrap() else {
            panic!("a second login signs in");
        };
        assert!(
            !live(&first).await,
            "the first session's token stops working"
        );
        let replaced = session_of(&second.access_token).await;
        assert_eq!(
            (replaced.id.as_str(), replaced.device_public_key.as_str()),
            (session.id.as_str(), "k2")
        );
    }

    /// A2b-R3, A2b-R4: the previous token works until the new pair's first use.
    #[tokio::test]
    async fn test_refresh_rotation_and_the_previous_token() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_refresh_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        let issued = paired(&org, &owner, "i_1", "k1").await;
        let before = now();

        let first = pair_of(refresh(&issued.refresh_token).await);
        let rotated = session_of(&first.access_token).await;
        assert_eq!(
            rotated.prev_refresh_hash,
            Some(hash_secret(&issued.refresh_token))
        );
        assert!(
            rotated.refresh_expires_at >= before + REFRESH_TTL_MICROS,
            "slides"
        );
        assert!(rotated.last_used_at.is_some_and(|t| t >= before));
        assert!(!live(&issued).await, "the old access token is replaced");

        // The reply was lost: the phone retries with the token it still holds.
        let retried = pair_of(refresh(&issued.refresh_token).await);
        let again = session_of(&retried.access_token).await;
        assert_eq!(again.prev_refresh_hash, rotated.prev_refresh_hash);
        assert_eq!(
            refresh(&first.refresh_token).await,
            RefreshAnswer::InvalidGrant,
            "superseded"
        );

        // The first accepted call with the new access token ends the previous token.
        assert!(
            infra::table::mobile_sessions::clear_prev(&again.id, &again.access_hash)
                .await
                .unwrap()
        );
        assert_eq!(
            refresh(&issued.refresh_token).await,
            RefreshAnswer::InvalidGrant
        );
        assert!(
            session_of(&retried.access_token).await.revoked_at.is_none(),
            "reuse never revokes"
        );
        pair_of(refresh(&retried.refresh_token).await);
    }

    /// A2b-R3: two racing refreshes both get a pair; the loser retries as the previous token.
    #[tokio::test]
    async fn test_two_racing_refreshes_both_get_a_pair() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_race_refresh_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        let issued = paired(&org, &owner, "i_1", "k1").await;

        let (a, b) = tokio::join!(
            refresh(&issued.refresh_token),
            refresh(&issued.refresh_token)
        );
        let (a, b) = (pair_of(a), pair_of(b));

        assert_ne!(a.refresh_token, b.refresh_token);
        let session =
            infra::table::mobile_sessions::get_by_refresh_hash(&hash_secret(&issued.refresh_token))
                .await
                .unwrap()
                .unwrap();
        assert_eq!(
            session.prev_refresh_hash,
            Some(hash_secret(&issued.refresh_token))
        );
        let winner = [&a, &b]
            .into_iter()
            .filter(|t| session.refresh_hash == hash_secret(&t.refresh_token))
            .count();
        assert_eq!(winner, 1, "the last write holds the current token");
    }

    /// A2b-R3, A2b-R5: every refused refresh leaves the person's device rows as they were.
    #[tokio::test]
    async fn test_a_refused_refresh_changes_no_device_row() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_refused_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        let row = device(&org, &owner, "i_1");
        infra::table::oncall_push_devices::put_replica(&row)
            .await
            .unwrap();
        let rows = || async {
            infra::table::oncall_push_devices::list_for(&org, &owner)
                .await
                .unwrap()
        };
        let stored = rows().await;

        let issued = paired(&org, &owner, "i_1", "k1").await;
        let bad_proof = refresh_with(&issued.refresh_token, now(), |_| Some(ProofError::Invalid))
            .await
            .unwrap();
        assert_eq!(bad_proof, RefreshAnswer::Proof(ProofError::Invalid));
        assert!(live(&issued).await, "a bad proof rotates nothing");
        assert_eq!(refresh("o2mr.unknown").await, RefreshAnswer::InvalidGrant);

        let session = session_of(&issued.access_token).await;
        infra::table::mobile_sessions::revoke(&session.id, &session.device_public_key, now())
            .await
            .unwrap();
        assert_eq!(
            refresh(&issued.refresh_token).await,
            RefreshAnswer::InvalidGrant,
            "revoked"
        );

        let idle = paired(&org, &owner, "i_2", "k2").await;
        let past = session_of(&idle.access_token).await.refresh_expires_at;
        let expired = refresh_with(&idle.refresh_token, past, |_| None)
            .await
            .unwrap();
        assert_eq!(expired, RefreshAnswer::InvalidGrant, "idle expiry");

        assert_eq!(rows().await, stored);
    }

    /// Stores `email` as a member of `org`; `is_external` is an SSO person.
    #[cfg(feature = "enterprise")]
    async fn stored_member(org: &str, email: &str, is_external: bool) {
        let user = config::meta::user::DBUser {
            email: email.into(),
            first_name: String::new(),
            last_name: String::new(),
            password: "hash".into(),
            salt: "salt".into(),
            organizations: Vec::new(),
            is_external,
            password_ext: None,
        };
        infra::table::users::add((&user).into()).await.unwrap();
        let role = config::meta::user::UserRole::Admin;
        infra::table::org_users::add(org, email, role, "token", None)
            .await
            .unwrap();
    }

    /// Whether a phone's route call, receipt or acknowledge, and refresh are served, in that order.
    #[cfg(feature = "enterprise")]
    async fn served(org: &str, tokens: &mut (String, String)) -> [bool; 3] {
        let (access, refresh_token) = (tokens.0.as_str(), tokens.1.as_str());
        let invalid = |status: StatusCode, body: String| {
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            assert_eq!(body, r#"{"error":"invalid_token"}"#);
            false
        };
        let path = format!("{org}/oncall/my/devices");
        let method = axum::http::Method::GET;
        let route =
            match openobserve_api_common::auth::mobile::validate_mobile(access, &path, "", &method)
                .await
            {
                Ok(_) => true,
                Err(AuthError::Unauthorized(body)) => invalid(StatusCode::UNAUTHORIZED, body),
                Err(e) => panic!("another refusal: {e}"),
            };
        let body = br#"{"registration_id":"r_1","response_id":"p_1","event":"delivered","at":1}"#;
        let phone = match admit_phone_call(
            &phone_parts(Some(access)),
            Body::from(&body[..]),
            now(),
            |_, _, _, _, _| None,
            config::meta::oncall::parse_receipt_request,
        )
        .await
        {
            Ok(_) => true,
            Err(refused) => {
                let (status, body) = answer_of(refused).await;
                invalid(status, body)
            }
        };
        let refreshed = match refresh(refresh_token).await {
            RefreshAnswer::Tokens(pair, _) => {
                *tokens = (pair.access_token, pair.refresh_token);
                true
            }
            RefreshAnswer::InvalidGrant => false,
            RefreshAnswer::Proof(e) => panic!("another refusal: {e:?}"),
        };
        [route, phone, refreshed]
    }

    /// A phone is served exactly while the switches still let its person use the web.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_native_login_switches_end_a_phones_access_too() {
        if !meta_store().await {
            return;
        }
        let org = format!("t_switches_{}", now());
        let native = format!("native_{org}@o2.ai");
        let sso = format!("sso_{org}@o2.ai");
        let root = format!("Root_{org}@o2.ai");
        let custom = config::meta::organization::OrganizationType::Custom;
        infra::table::organizations::add(&org, &org, custom)
            .await
            .unwrap();
        for (email, is_external) in [(&native, false), (&sso, true), (&root, false)] {
            stored_member(&org, email, is_external).await;
        }
        common::infra::config::ORG_USERS.insert(
            format!("{}/{}", config::DEFAULT_ORG, root.to_lowercase()),
            infra::table::org_users::OrgUserRecord {
                role: config::meta::user::UserRole::Root,
                token: "root-token".into(),
                rum_token: None,
                org_id: config::DEFAULT_ORG.into(),
                email: root.clone(),
                created_at: 0,
                allow_static_token: true,
            },
        );
        let mut phones = Vec::new();
        for email in [&native, &sso, &root] {
            let issued = paired(&org, email, "i_1", "k1").await;
            phones.push((email, (issued.access_token, issued.refresh_token)));
        }
        // (native login on, root only, who is served: native, SSO, root)
        for (native_on, root_only, want) in [
            (true, false, [true, true, true]),
            (false, false, [false, true, false]),
            (true, true, [false, true, true]),
            (false, true, [false, true, false]),
            (true, false, [true, true, true]),
        ] {
            // SAFETY: nextest runs each test alone in its process.
            unsafe {
                std::env::set_var("O2_DEX_NATIVE_LOGIN_ENABLED", native_on.to_string());
                std::env::set_var("O2_DEX_ROOT_ONLY_LOGIN", root_only.to_string());
            }
            o2_dex::config::refresh_config().unwrap();
            for ((email, tokens), want) in phones.iter_mut().zip(want) {
                let case = format!("{email}: native login {native_on}, root only {root_only}");
                assert_eq!(served(&org, tokens).await, [want; 3], "{case}");
                let session = live_session(&tokens.0, now()).await.unwrap();
                assert!(session.is_some(), "sign-out still finds it, {case}");
            }
        }
    }

    /// A2a-R7: each B1 verdict maps to its 401, and a missing header reads as `proof_invalid`.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_proof_problem_maps_every_verdict() {
        use config::meta::oncall::pairing::ProofError;
        use o2_enterprise::enterprise::oncall::mobile::{ProofCheck, verify};

        for (check, want) in [
            (ProofCheck::Valid, None),
            (ProofCheck::ClockSkew, Some(ProofError::ClockSkew)),
            (ProofCheck::BadSignature, Some(ProofError::Invalid)),
            (ProofCheck::Malformed, Some(ProofError::Invalid)),
        ] {
            assert_eq!(proof_problem(check), want, "{check:?}");
        }
        let missing = verify(
            &HeaderMap::new(),
            "DELETE",
            "/api/v1/mobile/session",
            b"",
            "k",
            None,
            0,
        );
        assert_eq!(proof_problem(missing), Some(ProofError::Invalid));
    }

    /// B1's `valid_with_ath` vector: a proof the phone made over this exact call.
    const VECTOR_KEY: &str =
        "BL-X0O4YZqrG-Agm663ELz2B4ba48pj10-vnVCt8tIOn3o8U3d6aoudlsuYOzmDPobCVaDqPb2Kvi6zuf036GOo";
    #[cfg(feature = "enterprise")]
    const VECTOR_OTHER_KEY: &str =
        "BBNQM4lDbDjIyxo4FWnXLcsBuzuZ0QXYH_vbDioV9xoNsV_C1s4crj805b8ha6shoEgqZ08xNyO026B2_I4ByZI";
    #[cfg(feature = "enterprise")]
    const VECTOR_PATH: &str = "/api/v2/acme/oncall/pages/resp_01JDZ8Q4N6/ack?source=push";
    #[cfg(feature = "enterprise")]
    const VECTOR_TOKEN: &str = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJkZXZfMSJ9.c2ln";
    #[cfg(feature = "enterprise")]
    const VECTOR_BODY: &[u8] = br#"{"note":"on it"}"#;
    #[cfg(feature = "enterprise")]
    const VECTOR_PROOF: &str = "MEYCIQD7izY_X5PSDARb4LG_TYiA8-2xLZPEuRclMj-yEG-dLAIhAKFl4_Rd1mx84CJLdXzemZFbUFSkvhIaQYOA4VUhRmfG";
    #[cfg(feature = "enterprise")]
    const VECTOR_NOW: i64 = 1_764_633_700;

    /// The vector's call as `auth_middleware` sees it: the URI below `/api`, the original beside.
    #[cfg(feature = "enterprise")]
    fn vector_parts(original: &str, proof: bool) -> axum::http::request::Parts {
        let mut req = Request::builder()
            .method("POST")
            .uri("/v2/acme/oncall/pages/resp_01JDZ8Q4N6/ack?source=push");
        if proof {
            req = req
                .header("X-O2-Proof-Timestamp", VECTOR_NOW.to_string())
                .header("X-O2-Proof", VECTOR_PROOF);
        }
        let mut req = req.body(()).unwrap();
        req.extensions_mut()
            .insert(OriginalUri(original.parse().unwrap()));
        req.into_parts().0
    }

    #[cfg(feature = "enterprise")]
    fn vector_auth(key: &str, session_id: &str, prev_pending: bool) -> MobileAuth {
        MobileAuth {
            caller: MobileCaller {
                session_id: session_id.into(),
                install_id: "i_1".into(),
            },
            device_public_key: key.into(),
            access_token: VECTOR_TOKEN.into(),
            prev_pending,
        }
    }

    /// A2b-R2: the proof covers method, original path and query, body and token, under the key.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_an_allowed_call_needs_a_proof_over_exactly_what_was_sent() {
        let auth = vector_auth(VECTOR_KEY, "s_1", false);
        let other_key = vector_auth(VECTOR_OTHER_KEY, "s_1", false);
        let other_token = MobileAuth {
            access_token: "o2m.other".into(),
            ..vector_auth(VECTOR_KEY, "s_1", false)
        };
        let parts = vector_parts(VECTOR_PATH, true);
        let other_query = vector_parts(&VECTOR_PATH.replace("push", "web"), true);
        let no_proof = vector_parts(VECTOR_PATH, false);
        for (parts, body, auth, now, want, why) in [
            (
                &parts,
                VECTOR_BODY,
                &auth,
                VECTOR_NOW,
                None,
                "the call as signed",
            ),
            (
                &no_proof,
                VECTOR_BODY,
                &auth,
                VECTOR_NOW,
                Some(ProofError::Invalid),
                "no proof",
            ),
            (
                &parts,
                VECTOR_BODY,
                &other_key,
                VECTOR_NOW,
                Some(ProofError::Invalid),
                "another key",
            ),
            (
                &parts,
                &br#"{"note":"off"}"#[..],
                &auth,
                VECTOR_NOW,
                Some(ProofError::Invalid),
                "another body",
            ),
            (
                &other_query,
                VECTOR_BODY,
                &auth,
                VECTOR_NOW,
                Some(ProofError::Invalid),
                "another query",
            ),
            (
                &parts,
                VECTOR_BODY,
                &other_token,
                VECTOR_NOW,
                Some(ProofError::Invalid),
                "another token",
            ),
            (
                &parts,
                VECTOR_BODY,
                &auth,
                VECTOR_NOW + 61,
                Some(ProofError::ClockSkew),
                "stale",
            ),
        ] {
            assert_eq!(call_proof_problem(parts, body, auth, now), want, "{why}");
        }
    }

    /// CC4: a proof over the decoded path is refused when the phone sent it percent-encoded.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_a_proof_over_the_decoded_path_is_refused() {
        let auth = vector_auth(VECTOR_KEY, "s_1", false);
        let encoded = vector_parts(&VECTOR_PATH.replace("/acme/", "/%61cme/"), true);
        assert_eq!(
            call_proof_problem(&encoded, VECTOR_BODY, &auth, VECTOR_NOW),
            Some(ProofError::Invalid)
        );
        let as_signed = vector_parts(VECTOR_PATH, true);
        assert_eq!(
            call_proof_problem(&as_signed, VECTOR_BODY, &auth, VECTOR_NOW),
            None
        );
    }

    /// A2b-R2: a refused proof answers A2a's 401 bodies, and a body past 64 KiB is 413.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_refused_call_answers_401_or_413_before_the_handler() {
        let auth = vector_auth(VECTOR_KEY, "s_unknown", true);
        for (parts, now, body) in [
            (
                vector_parts(VECTOR_PATH, false),
                VECTOR_NOW,
                r#"{"error":"proof_invalid"}"#.to_string(),
            ),
            (
                vector_parts(VECTOR_PATH, true),
                VECTOR_NOW + 61,
                format!(
                    r#"{{"error":"proof_clock_skew","server_time":{}}}"#,
                    VECTOR_NOW + 61
                ),
            ),
        ] {
            let refused = admit_mobile_call(&parts, Body::from(VECTOR_BODY), &auth, now)
                .await
                .unwrap_err();
            assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
            let got = axum::body::to_bytes(refused.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&got), body);
        }
        let oversize = Body::from(vec![b' '; MAX_MOBILE_CALL_BODY_BYTES + 1]);
        let refused = admit_mobile_call(
            &vector_parts(VECTOR_PATH, true),
            oversize,
            &auth,
            VECTOR_NOW,
        )
        .await
        .unwrap_err();
        assert_eq!(refused.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    /// A live session of `owner` on `install` whose access token is `access`, previous pending.
    async fn pending_session(owner: &str, install: &str, access: &str) -> MobileSession {
        let device = SessionDevice {
            install_id: install.into(),
            device_name: "Pixel 8".into(),
            platform: 2,
            device_public_key: VECTOR_KEY.into(),
        };
        let at = now();
        let issued = MobileSession::issue(
            &config::ider::ksuid(),
            owner,
            &device,
            access,
            &format!("o2mr.next.{owner}.{install}"),
            at,
        );
        let session = MobileSession {
            prev_refresh_hash: Some(hash_secret(&format!("o2mr.prev.{owner}.{install}"))),
            ..issued
        };
        let id = infra::table::mobile_sessions::issue_for_login(&session, at)
            .await
            .unwrap();
        MobileSession { id, ..session }
    }

    /// A2b-R4, [strong]: only the current access token ends the previous; a failed clear is 500.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_admitted_call_clears_the_previous_token_and_keeps_its_body() {
        use infra::db::fail_writes_for_test as fail;

        if !meta_store().await {
            return;
        }
        let owner = format!("ana_admit_{}@o2.ai", now());
        let admit = async |session: &MobileSession| {
            let auth = vector_auth(VECTOR_KEY, &session.id, true);
            let parts = vector_parts(VECTOR_PATH, true);
            admit_mobile_call(&parts, Body::from(VECTOR_BODY), &auth, VECTOR_NOW).await
        };
        let prev_of = async |session: &MobileSession| {
            let stored = infra::table::mobile_sessions::get(&session.id).await;
            stored.unwrap().unwrap().prev_refresh_hash
        };

        let rotated = pending_session(&owner, "i_1", "o2m.rotated").await;
        assert!(admit(&rotated).await.is_ok());
        assert!(
            prev_of(&rotated).await.is_some(),
            "a replaced access token ends nothing"
        );

        let current = pending_session(&owner, "i_2", VECTOR_TOKEN).await;
        fail("UPDATE", "mobile_sessions", "id", &current.id, true).await;
        let failed = admit(&current).await;
        fail("UPDATE", "mobile_sessions", "id", &current.id, false).await;
        let status = failed.unwrap_err().status();
        assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR);
        assert!(
            prev_of(&current).await.is_some(),
            "a failed clear changes nothing"
        );

        let body = admit(&current).await.unwrap();
        let body = axum::body::to_bytes(body, usize::MAX).await.unwrap();
        assert_eq!(&body[..], VECTOR_BODY);
        assert_eq!(prev_of(&current).await, None);
    }

    /// Endpoint 6 without a known `o2m.` token is 401 `invalid_token` before the body or proof.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_sign_out_without_a_known_mobile_token_is_401() {
        let mut cases = vec![None, Some("Bearer o2dt.e30.bWFj"), Some("Basic YTpi")];
        if meta_store().await {
            cases.push(Some("Bearer o2m.unknown"));
        }
        let oversize = vec![b'x'; MAX_PAIR_BODY_BYTES + 1];
        for (auth, body) in cases
            .into_iter()
            .flat_map(|a| [(a, Vec::new()), (a, oversize.clone())])
        {
            let mut req = Request::builder()
                .method("DELETE")
                .uri("/api/v1/mobile/session");
            if let Some(auth) = auth {
                req = req.header(header::AUTHORIZATION, auth);
            }
            let resp = sign_out(req.body(Body::from(body)).unwrap()).await;
            assert_eq!(resp.status(), StatusCode::UNAUTHORIZED, "{auth:?}");
            let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(&body[..], br#"{"error":"invalid_token"}"#, "{auth:?}");
        }
    }

    /// A code row of `owner` in `org` whose code is `pc-secret`.
    fn audit_row(org: &str, owner: &str) -> PairingRow {
        PairingRow {
            id: "c_1".into(),
            org_id: org.into(),
            code_hash: hash_secret("pc-secret"),
            user_email: owner.into(),
            created_at: 1,
            expires_at: 2,
            claim: None,
            match_number: None,
            approved_at: None,
            burned_at: None,
            spent_at: None,
            spent_by_session: None,
        }
    }

    /// A login request whose password is `pw-secret`.
    fn audit_login(email: &str) -> LoginRequest {
        let body = format!(
            r#"{{"email":"{email}","password":"pw-secret","device_public_key":"k1",
            "install_id":"i_1","platform":2,"device_name":"Pixel 8","app_version":"1.0.0"}}"#
        );
        parse_login_request(body.as_bytes()).unwrap()
    }

    /// A session `s_1` of `owner` on `i_1` issued with secret-looking tokens.
    fn audit_session(owner: &str) -> MobileSession {
        let device = SessionDevice::from(&audit_login(owner));
        MobileSession::issue(
            "s_1",
            owner,
            &device,
            "o2m.access-secret",
            "o2mr.refresh-secret",
            1,
        )
    }

    /// One record of each app route event, as endpoints 3-6 build them.
    fn every_event() -> [AppRouteAudit; 9] {
        use MobileAuditEvent::*;
        let pair = request("pc-secret", "i_1", "k1");
        let row = audit_row("acme", "ana@o2.ai");
        let login = audit_login("ana@o2.ai");
        let session = audit_session("ana@o2.ai");
        let ask = PhoneAckRequest {
            registration_id: "r_1".into(),
            response_id: "p_1".into(),
        };
        [
            AppRouteAudit::pair(Claimed, &row, &pair, None),
            AppRouteAudit::pair(Burned, &row, &pair, None),
            AppRouteAudit::pair(PickedUp, &row, &pair, Some("s_9".into())),
            AppRouteAudit::login(SignedIn, &login, Some("s_1".into())),
            AppRouteAudit::login(Refused("invalid_credentials"), &login, None),
            AppRouteAudit::session(Refreshed, &session),
            AppRouteAudit::session(SignedOut, &session),
            AppRouteAudit::acknowledge("still_paging", &session, &ask, "acme".into(), true),
            AppRouteAudit::acknowledge("acknowledge_refused", &session, &ask, String::new(), false),
        ]
    }

    /// A5-R4: each app route's body holds its event, the install and, on 3 and 4, the device.
    #[test]
    fn test_each_app_route_body_names_only_its_fields() {
        let device = |event: &str| {
            serde_json::json!({"event": event, "install_id": "i_1", "device_name": "Pixel 8",
                "platform": 2, "app_version": "1.0.0"})
        };
        let bare = |event: &str| serde_json::json!({"event": event, "install_id": "i_1"});
        let page = |event: &str| serde_json::json!({"event": event, "install_id": "i_1", "registration_id": "r_1"});
        let want = [
            device("claimed"),
            device("burned"),
            device("picked_up"),
            device("signed_in"),
            device("refused"),
            bare("refreshed"),
            bare("signed_out"),
            page("still_paging"),
            serde_json::json!({"event": "acknowledge_refused", "install_id": "i_1"}),
        ];
        for (named, want) in every_event().iter().zip(want) {
            let got: serde_json::Value = serde_json::from_str(&named.body()).unwrap();
            assert_eq!(got, want, "{:?}", named.event);
        }
    }

    /// A5-R4: endpoint 3 names a claim, a burn and a pick-up; a repeat or dead code, nothing.
    #[tokio::test]
    async fn test_pair_names_only_a_claim_a_burn_and_a_pick_up() {
        use crate::request::oncall::pairing::tests::fresh_code;

        if !meta_store().await {
            return;
        }
        let org = format!("t_mobile_audit_pair_{}", now());
        let owner = format!("ana_{org}@o2.ai");
        let named = |named: Option<AppRouteAudit>| {
            named.map(|n| (n.event, n.target, n.user_email, n.org_id, n.install_id))
        };
        let code = fresh_code(&org, &owner).await;
        let pc = code.pairing_code.as_str();
        let of = |event, install: &str| {
            Some((
                event,
                Some(code.code_id.clone()),
                owner.clone(),
                org.clone(),
                install.to_string(),
            ))
        };

        let (_, claimed) = pair_named(pc, "i_1", "k1", 42).await;
        assert_eq!(named(claimed), of(MobileAuditEvent::Claimed, "i_1"));
        let repeat = pair_named(pc, "i_1", "k1", 42).await;
        assert_eq!(repeat, (PairAnswer::Pending(42), None), "a repeat");
        infra::table::mobile_pairing_codes::approve(&code.code_id, now())
            .await
            .unwrap();
        let (answer, picked_up) = pair_named(pc, "i_1", "k1", 42).await;
        let PairAnswer::Tokens(issued) = answer else {
            panic!("the claim key picks up");
        };
        let session = session_for(&issued).await;
        assert_eq!(issued.session_id, session.id);
        let picked_up = picked_up.unwrap();
        assert_eq!(picked_up.session_id.as_ref(), Some(&session.id));
        assert_eq!(
            named(Some(picked_up)),
            of(MobileAuditEvent::PickedUp, "i_1")
        );
        let (_, again) = pair_named(pc, "i_1", "k1", 42).await;
        let again = again.map(|n| (n.event, n.session_id));
        let want = (MobileAuditEvent::PickedUp, Some(session.id));
        assert_eq!(
            again,
            Some(want),
            "a repeat pick-up re-issues, so it is recorded"
        );

        let code = fresh_code(&org, &owner).await;
        let pc = code.pairing_code.as_str();
        pair_named(pc, "i_1", "k1", 42).await;
        let (_, burned) = pair_named(pc, "i_2", "k2", 11).await;
        assert_eq!(
            burned.map(|n| (n.event, n.target, n.install_id)),
            Some((MobileAuditEvent::Burned, Some(code.code_id), "i_2".into()))
        );
        let dead = pair_named(pc, "i_1", "k1", 42).await;
        assert_eq!(dead, (PairAnswer::Unusable, None), "a burned code");
    }

    /// A5-R4: one record per event, with its route, account, target and session.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_app_route_audit_fills_each_event_s_record() {
        let call = AppCall {
            login_ip: Some("198.51.100.7".into()),
            user_agent: Some("O2App/1.0".into()),
        };
        let pair = ("POST", "v1/mobile/pair", "acme", Some("c_1"));
        let login = ("POST", "v1/mobile/login", "", None);
        let want = [
            (pair, StatusCode::OK, None, None),
            (pair, StatusCode::GONE, None, None),
            (pair, StatusCode::OK, Some("s_9"), None),
            (login, StatusCode::OK, Some("s_1"), None),
            (
                login,
                StatusCode::UNAUTHORIZED,
                None,
                Some("invalid_credentials"),
            ),
            (
                ("POST", "v1/mobile/token", "", None),
                StatusCode::OK,
                Some("s_1"),
                None,
            ),
            (
                ("DELETE", "v1/mobile/session", "", None),
                StatusCode::NO_CONTENT,
                Some("s_1"),
                None,
            ),
            (
                ("POST", "v1/mobile/acknowledge", "acme", Some("p_1")),
                StatusCode::OK,
                Some("s_1"),
                None,
            ),
            (
                ("POST", "v1/mobile/acknowledge", "", None),
                StatusCode::FORBIDDEN,
                Some("s_1"),
                None,
            ),
        ];
        for (named, ((method, path, org, target), status, session, error)) in
            every_event().iter().zip(want)
        {
            let row = app_route_audit(named, &call, status, 7);
            let why = format!("{:?}", named.event);
            assert_eq!(row.user_email, "ana@o2.ai", "{why}");
            assert_eq!(row.org_id, org, "{why}");
            assert_eq!(row._timestamp, 7, "{why}");
            assert_eq!(row.protocol, Protocol::Http, "{why}");
            assert_eq!(row.login_ip.as_deref(), Some("198.51.100.7"), "{why}");
            assert_eq!(row.user_agent.as_deref(), Some("O2App/1.0"), "{why}");
            assert_eq!(row.response_meta.http_method, method, "{why}");
            assert_eq!(row.response_meta.http_path, path, "{why}");
            assert_eq!(row.response_meta.http_body, named.body(), "{why}");
            assert_eq!(
                row.response_meta.http_response_code,
                status.as_u16(),
                "{why}"
            );
            assert_eq!(row.response_meta.error_msg.as_deref(), error, "{why}");
            assert_eq!(row.target.as_deref(), target, "{why}");
            let mobile = row.mobile.map(|m| (m.session_id, m.install_id));
            let want = session.map(|s| (s.to_string(), "i_1".to_string()));
            assert_eq!(mobile, want, "{why}");
            assert_eq!(row.delegated, None, "{why}");
        }
    }

    /// O6: an acknowledge from the notification fills the columns an in-app one fills.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_only_an_acknowledge_fills_the_change_columns() {
        let call = AppCall::new(None, &HeaderMap::new());
        let session = audit_session("ana@o2.ai");
        let ask = PhoneAckRequest {
            registration_id: "r_1".into(),
            response_id: "p_1".into(),
        };
        let v2 = |named: &AppRouteAudit| app_route_audit(named, &call, StatusCode::OK, 7).v2;
        for (org, acknowledged, object_id, action) in [
            ("acme", true, Some("p_1"), Some(ChangeAction::Ack)),
            ("acme", false, Some("p_1"), None),
            ("", false, None, None),
        ] {
            let named = AppRouteAudit::acknowledge("any", &session, &ask, org.into(), acknowledged);
            let want = AuditFieldsV2 {
                actor_kind: Some(ActorKind::User),
                actor: Some("ana@o2.ai".into()),
                channel: Some(Channel::Api),
                object_type: Some(ObjectType::OncallResponse.to_string()),
                object_id: object_id.map(String::from),
                action,
                ..Default::default()
            };
            assert_eq!(v2(&named), want, "{org} {acknowledged}");
        }
        let refreshed = AppRouteAudit::session(MobileAuditEvent::Refreshed, &session);
        assert_eq!(v2(&refreshed), AuditFieldsV2::default());
    }

    /// A5-R4: no record holds the code, the password, either token or the proof.
    #[cfg(feature = "enterprise")]
    #[test]
    fn test_an_app_route_record_never_holds_a_secret() {
        let mut headers = HeaderMap::new();
        for (name, value) in [
            ("authorization", "Bearer o2m.access-secret"),
            ("x-o2-proof", "proof-secret"),
            ("x-o2-proof-timestamp", "1764633700"),
            ("user-agent", "O2App/1.0"),
        ] {
            headers.insert(name, value.parse().unwrap());
        }
        let call = AppCall::new(None, &headers);
        for named in every_event() {
            let row = app_route_audit(&named, &call, StatusCode::OK, 7);
            let stored = serde_json::to_string(&row).unwrap();
            for secret in [
                "pc-secret",
                "pw-secret",
                "access-secret",
                "refresh-secret",
                "proof-secret",
            ] {
                assert!(!stored.contains(secret), "{secret} in {stored}");
            }
        }
    }

    /// A5-R5, A13-R1: a 401 on 5, 6 or 12 writes nothing; a refused login, by proof or password,
    /// writes one.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_a_401_on_token_or_sign_out_writes_nothing_and_a_refused_login_one() {
        let rows = RefCell::new(Vec::new());
        let write = async |m: AuditMessage| rows.borrow_mut().push(m);
        let post = |uri: &str, body: String| {
            Request::builder()
                .method("POST")
                .uri(uri)
                .body(Body::from(body))
                .unwrap()
        };

        let sign_out = Request::builder()
            .method("DELETE")
            .uri("/api/v1/mobile/session")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            sign_out_call(sign_out, &write).await.status(),
            StatusCode::UNAUTHORIZED
        );
        if meta_store().await {
            let token = post(
                "/api/v1/mobile/token",
                r#"{"refresh_token":"o2mr.unknown"}"#.into(),
            );
            let res = refresh_call(None, token, &write).await;
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        }
        let ack = post("/api/v1/mobile/acknowledge", "{}".into());
        assert_eq!(
            acknowledge_call(ack, &write).await.status(),
            StatusCode::UNAUTHORIZED
        );
        assert!(rows.borrow().is_empty(), "no verified caller, no record");

        let body = r#"{"email":"ana@o2.ai","password":"pw-secret","device_public_key":"k1",
            "install_id":"i_1","platform":2,"device_name":"Pixel 8","app_version":"1.0.0"}"#;
        let res = login_call(None, post("/api/v1/mobile/login", body.into()), &write).await;
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);

        let req = audit_login("ana@o2.ai");
        let wrong = async |_: &str, _: &str| {
            Err::<TokenValidationResponse, _>(AuthError::Forbidden("Not allowed".into()))
        };
        let answer = login_with(&req, OPEN, now(), wrong, async |_| false)
            .await
            .unwrap();
        let call = AppCall::new(None, &HeaderMap::new());
        let res = match &answer {
            LoginAnswer::Refused(refusal) => refusal.response(),
            LoginAnswer::Tokens(_) => panic!("a wrong password signs nobody in"),
        };
        super::record(Some(answer.audit(&req)), &call, res.status(), &write).await;

        let rows = rows.borrow();
        let got: Vec<_> = rows
            .iter()
            .map(|row| {
                (
                    row.user_email.as_str(),
                    row.response_meta.error_msg.as_deref(),
                    row.response_meta.http_response_code,
                    row.mobile.is_some(),
                )
            })
            .collect();
        assert_eq!(
            got,
            [
                ("ana@o2.ai", Some("proof_invalid"), 401, false),
                ("ana@o2.ai", Some("invalid_credentials"), 401, false),
            ]
        );
    }

    /// A5-R6: the writer hands nothing on while the audit trail is off.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_the_app_route_writer_writes_only_while_the_audit_trail_is_on() {
        let rows = RefCell::new(Vec::new());
        let call = AppCall::new(None, &HeaderMap::new());
        let named = &every_event()[0];
        for enabled in [false, true] {
            let row = app_route_audit(named, &call, StatusCode::OK, 7);
            write_app_route_audit(enabled, row, async |m| rows.borrow_mut().push(m)).await;
        }
        assert_eq!(rows.borrow().len(), 1);
    }

    /// A5-R4, R7: endpoints 4, 5 and 6 each record once, naming the session they acted on.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_sign_in_refresh_and_sign_out_each_record_their_session_once() {
        if !meta_store().await {
            return;
        }
        let rows = RefCell::new(Vec::new());
        let write = async |m: AuditMessage| rows.borrow_mut().push(m);
        let call = AppCall::new(None, &HeaderMap::new());
        let owner = format!("ana_audit_{}@o2.ai", now());
        let req = audit_login(&owner);
        let signed_in = async |_: &str, _: &str| valid(&owner, true);

        let answer = login_with(&req, OPEN, now(), signed_in, async |_| false)
            .await
            .unwrap();
        super::record(Some(answer.audit(&req)), &call, StatusCode::OK, &write).await;
        let LoginAnswer::Tokens(issued) = answer else {
            panic!("the right password signs in");
        };
        let session = session_for(&issued).await;
        let RefreshAnswer::Tokens(_, rotated) = refresh(&issued.refresh_token).await else {
            panic!("a live refresh token rotates");
        };
        let named = AppRouteAudit::session(MobileAuditEvent::Refreshed, &rotated);
        super::record(Some(named), &call, StatusCode::OK, &write).await;
        end_session(&rotated, now(), async |_, _, _| {})
            .await
            .unwrap();
        let named = AppRouteAudit::session(MobileAuditEvent::SignedOut, &rotated);
        super::record(Some(named), &call, StatusCode::OK, &write).await;

        let rows = rows.borrow();
        let got: Vec<_> = rows
            .iter()
            .map(|row| {
                let mobile = row.mobile.as_ref().unwrap();
                (
                    row.response_meta.http_path.as_str(),
                    mobile.session_id.as_str(),
                    mobile.install_id.as_str(),
                )
            })
            .collect();
        let id = session.id.as_str();
        assert_eq!(
            got,
            [
                ("v1/mobile/login", id, "i_1"),
                ("v1/mobile/token", id, "i_1"),
                ("v1/mobile/session", id, "i_1"),
            ]
        );
    }

    /// A13-R1, R4: an acknowledge that names an event writes one record; the answer is unchanged.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_an_acknowledge_records_once_and_keeps_its_answer() {
        let rows = RefCell::new(Vec::new());
        let write = async |m: AuditMessage| rows.borrow_mut().push(m);
        let call = AppCall::new(None, &HeaderMap::new());
        let session = audit_session("ana@o2.ai");
        let ask = PhoneAckRequest {
            registration_id: "r_1".into(),
            response_id: "p_1".into(),
        };
        for event in [None, Some("acknowledged")] {
            let done = PhoneAckDone {
                org_id: "acme".into(),
                event,
                changed: true,
                response: StatusCode::ACCEPTED.into_response(),
            };
            let resp = record_acknowledge(&session, &ask, done, &call, &write).await;
            assert_eq!(resp.status(), StatusCode::ACCEPTED);
        }
        let rows = rows.borrow();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].org_id, "acme");
        assert_eq!(rows[0].response_meta.http_response_code, 202);
        assert_eq!(rows[0].v2.action, Some(ChangeAction::Ack));
    }

    /// Merge gate: while push is off, pair and login answer 403 `push_off` before reading the body.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_pair_and_login_answer_push_off_before_reading_the_body() {
        assert!(!o2_enterprise::enterprise::oncall::push::push_on());
        let unread = || {
            Request::builder()
                .method("POST")
                .body(Body::from("not json"))
                .unwrap()
        };
        for res in [pair(None, unread()).await, login(None, unread()).await] {
            assert_eq!(res.status(), StatusCode::FORBIDDEN);
            let body = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body, serde_json::json!({"error": "push_off"}));
        }
    }

    /// A phone call to endpoint 11 or 12 bearing `token`, with `body`.
    fn phone_parts(token: Option<&str>) -> Parts {
        let mut req = Request::builder()
            .method("POST")
            .uri("/api/v1/mobile/receipts");
        if let Some(token) = token {
            req = req.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        req.body(()).unwrap().into_parts().0
    }

    async fn answer_of(resp: Response) -> (StatusCode, String) {
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    /// Accepted push rows of `response_id` in `run` for `devices`, one rung each.
    async fn pushed_to(
        response_id: &str,
        run: i32,
        owner: &str,
        devices: &[(&str, &str)],
        at: i64,
    ) {
        use config::meta::oncall::{Channel, PushedDevice, ResponseEventKind};

        let mut row =
            ResponseEvent::new(ResponseEventKind::Delivery, at, "o2-engine", "Push").at_rung(at);
        row.ladder_run = Some(run);
        row.recipient = Some(owner.into());
        row.channel = Some(Channel::Push);
        row.delivered = Some(true);
        row.devices = devices
            .iter()
            .map(|(id, status)| PushedDevice {
                registration_id: (*id).into(),
                device_name: "Pixel 8".into(),
                status: (*status).into(),
                sent_at: None,
            })
            .collect();
        infra::table::oncall_responses::add_event(response_id, &row)
            .await
            .unwrap();
    }

    /// The registration row of `session` in `org`, stored.
    async fn registered(org: &str, session: &MobileSession, platform: i16) -> PushDevice {
        let d = PushDevice {
            platform,
            ..device(org, &session.user_email, &session.install_id)
        };
        infra::table::oncall_push_devices::put_replica(&d)
            .await
            .unwrap();
        d
    }

    fn receipt(
        registration: &str,
        target: ReceiptTarget,
        event: ReceiptEvent,
        at_ms: i64,
    ) -> Receipt {
        Receipt {
            registration_id: registration.into(),
            target,
            event,
            at_ms,
        }
    }

    /// `record_receipt` with `claims`, writing to the store and publishing into `published`.
    async fn record(
        session: &MobileSession,
        receipt: &Receipt,
        now: i64,
        claims: Option<TestClaims>,
        published: &RefCell<Vec<String>>,
    ) -> Result<ReceiptDecision, infra::errors::Error> {
        let write = |_: String, id: String, e: ResponseEvent| async move {
            infra::table::oncall_responses::add_event(&id, &e).await
        };
        let publish = |d: PushDevice| {
            published.borrow_mut().push(d.id);
            async {}
        };
        let tell = |_: PushDevice, _: Vec<PushDevice>| async {};
        record_receipt(session, receipt, now, claims, write, publish, tell).await
    }

    async fn receipt_lines(response_id: &str) -> Vec<String> {
        infra::table::oncall_responses::list_events(response_id)
            .await
            .unwrap()
            .into_iter()
            .filter(|e| e.kind == config::meta::oncall::ResponseEventKind::DeviceReceipt)
            .map(|e| e.body)
            .collect()
    }

    /// A4-R4: no token or dead session 401, loose body 400, refused proof 401, before any read.
    #[tokio::test]
    async fn test_a_phone_call_is_admitted_in_endpoint_6s_order() {
        use config::meta::oncall::parse_receipt_request;

        let no_proof = |_: &Parts, _: &MobileSession, _: &str, _: &[u8], _: i64| None;
        let bad_proof =
            |_: &Parts, _: &MobileSession, _: &str, _: &[u8], _: i64| Some(ProofError::Invalid);
        let good = br#"{"registration_id":"r_1","response_id":"p_1","event":"delivered","at":1}"#;
        for token in [None, Some("o2dt.e30.bWFj")] {
            let refused = admit_phone_call(
                &phone_parts(token),
                Body::from(&good[..]),
                now(),
                no_proof,
                parse_receipt_request,
            )
            .await
            .unwrap_err();
            let want = (
                StatusCode::UNAUTHORIZED,
                r#"{"error":"invalid_token"}"#.to_string(),
            );
            assert_eq!(answer_of(refused).await, want, "{token:?}");
        }
        if !meta_store().await {
            return;
        }
        let owner = format!("ana_admit_phone_{}@o2.ai", now());
        let issued = paired(&format!("t_admit_{}", now()), &owner, "i_1", "k1").await;
        let parts = phone_parts(Some(&issued.access_token));
        let unknown =
            br#"{"registration_id":"r_1","response_id":"p_1","event":"delivered","at":1,"x":1}"#;
        let both = br#"{"registration_id":"r_1","response_id":"p_1","test_id":"t","event":"delivered","at":1}"#;
        for body in [&unknown[..], &both[..]] {
            let refused = admit_phone_call(
                &parts,
                Body::from(body),
                now(),
                bad_proof,
                parse_receipt_request,
            )
            .await
            .unwrap_err();
            let want = (
                StatusCode::BAD_REQUEST,
                r#"{"error":"invalid_request"}"#.to_string(),
            );
            assert_eq!(
                answer_of(refused).await,
                want,
                "body is checked before the proof"
            );
        }
        let refused = admit_phone_call(
            &parts,
            Body::from(&good[..]),
            now(),
            bad_proof,
            parse_receipt_request,
        )
        .await
        .unwrap_err();
        let (status, body) = answer_of(refused).await;
        assert_eq!(
            (status, body.as_str()),
            (StatusCode::UNAUTHORIZED, r#"{"error":"proof_invalid"}"#)
        );
        let (session, parsed) = admit_phone_call(
            &parts,
            Body::from(&good[..]),
            now(),
            no_proof,
            parse_receipt_request,
        )
        .await
        .unwrap();
        assert_eq!(
            (session.install_id.as_str(), parsed.registration_id.as_str()),
            ("i_1", "r_1")
        );
        end_session(&session, now(), async |_, _, _| {})
            .await
            .unwrap();
        let refused = admit_phone_call(
            &parts,
            Body::from(&good[..]),
            now(),
            no_proof,
            parse_receipt_request,
        )
        .await
        .unwrap_err();
        assert_eq!(
            answer_of(refused).await.0,
            StatusCode::UNAUTHORIZED,
            "a revoked session"
        );
    }

    /// A4-R5: another session's device or an unpushed page is `not_pushed`; run 1 counts later.
    #[tokio::test]
    async fn test_only_a_page_pushed_to_this_sessions_registration_counts() {
        if !meta_store().await {
            return;
        }
        let at = now();
        let org = format!("t_pushed_{at}");
        let owner = format!("ana_pushed_{at}@o2.ai");
        let mine = session_for(&paired(&org, &owner, "i_1", "k1").await).await;
        let theirs = session_for(&paired(&org, &owner, "i_2", "k2").await).await;
        let d = registered(&org, &mine, 2).await;
        let other = registered(&org, &theirs, 2).await;
        let page = format!("p_{at}");
        pushed_to(
            &page,
            1,
            &owner,
            &[(&d.id, "accepted"), (&other.id, "not_sent")],
            at,
        )
        .await;
        pushed_to(&page, 2, &owner, &[], at + 1).await;

        let found = pushed_device(&mine, &d.id, &page).await.unwrap();
        assert_eq!(
            found.map(|f| f.id),
            Some(d.id.clone()),
            "pushed in run 1, asked in run 2"
        );
        assert_eq!(
            pushed_device(&theirs, &d.id, &page).await.unwrap(),
            None,
            "another session's registration"
        );
        assert_eq!(
            pushed_device(&theirs, &other.id, &page).await.unwrap(),
            None,
            "a push that was not accepted"
        );
        assert_eq!(
            pushed_device(&mine, &d.id, "p_never").await.unwrap(),
            None,
            "a page never pushed"
        );

        let published = RefCell::new(Vec::new());
        let r = receipt(
            &d.id,
            ReceiptTarget::Page(page.clone()),
            ReceiptEvent::Delivered,
            at / 1_000,
        );
        assert_eq!(
            record(&theirs, &r, now(), None, &published).await.unwrap(),
            ReceiptDecision::NotPushed
        );
        let never = receipt(
            &d.id,
            ReceiptTarget::Page("p_never".into()),
            ReceiptEvent::Delivered,
            at / 1_000,
        );
        assert_eq!(
            record(&mine, &never, now(), None, &published)
                .await
                .unwrap(),
            ReceiptDecision::NotPushed
        );
        let (status, body) = answer_of(receipt_response(&ReceiptDecision::NotPushed)).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(
            body,
            r#"{"code":"not_pushed","message":"This phone was not sent that page"}"#
        );
        assert!(receipt_lines(&page).await.is_empty());
    }

    /// A4-R6, R7: one line per run and event; iOS rang is delivered; late `at` has no seconds.
    #[tokio::test]
    async fn test_page_receipts_write_one_line_per_run_and_event() {
        if !meta_store().await {
            return;
        }
        let at = now();
        let org = format!("t_receipt_{at}");
        let owner = format!("ana_receipt_{at}@o2.ai");
        let android = session_for(&paired(&org, &owner, "i_1", "k1").await).await;
        let iphone = session_for(&paired(&org, &owner, "i_2", "k2").await).await;
        let a = registered(&org, &android, 2).await;
        let i = registered(&org, &iphone, 1).await;
        let page = format!("p_{at}");
        pushed_to(
            &page,
            1,
            &owner,
            &[(&a.id, "accepted"), (&i.id, "accepted")],
            at,
        )
        .await;
        let published = RefCell::new(Vec::new());
        let sent_ms = at / 1_000;
        for (session, r, want) in [
            (
                &android,
                receipt(
                    &a.id,
                    ReceiptTarget::Page(page.clone()),
                    ReceiptEvent::Delivered,
                    sent_ms + 2_000,
                ),
                true,
            ),
            (
                &android,
                receipt(
                    &a.id,
                    ReceiptTarget::Page(page.clone()),
                    ReceiptEvent::Rang,
                    sent_ms + 20 * 60_000,
                ),
                true,
            ),
            (
                &android,
                receipt(
                    &a.id,
                    ReceiptTarget::Page(page.clone()),
                    ReceiptEvent::Delivered,
                    sent_ms + 3_000,
                ),
                false,
            ),
            (
                &iphone,
                receipt(
                    &i.id,
                    ReceiptTarget::Page(page.clone()),
                    ReceiptEvent::Rang,
                    sent_ms + 4_000,
                ),
                true,
            ),
            (
                &iphone,
                receipt(
                    &i.id,
                    ReceiptTarget::Page(page.clone()),
                    ReceiptEvent::Delivered,
                    sent_ms + 5_000,
                ),
                false,
            ),
        ] {
            let decision = record(session, &r, now(), None, &published).await.unwrap();
            assert_eq!(matches!(decision, ReceiptDecision::Write(_)), want, "{r:?}");
            assert_eq!(receipt_response(&decision).status(), StatusCode::NO_CONTENT);
        }
        let mut lines = receipt_lines(&page).await;
        lines.sort();
        assert_eq!(
            lines,
            vec![
                "Delivered to Pixel 8, 2 s after sending".to_string(),
                "Delivered to Pixel 8, 4 s after sending".to_string(),
                "Rang on Pixel 8".to_string(),
            ]
        );
        let confirmed = receipt(
            &a.id,
            ReceiptTarget::Page(page.clone()),
            ReceiptEvent::Confirmed,
            sent_ms,
        );
        let decision = record(&android, &confirmed, now(), None, &published)
            .await
            .unwrap();
        assert_eq!(
            receipt_response(&decision).status(),
            StatusCode::BAD_REQUEST
        );
        assert!(published.borrow().is_empty());
    }

    /// A4-R9, O5: only this registration's unexpired `confirmed` test id verifies, once, published.
    #[tokio::test]
    async fn test_a_confirmed_test_verifies_the_registration_once() {
        if !meta_store().await {
            return;
        }
        let at = now();
        let org = format!("t_verify_{at}");
        let owner = format!("ana_verify_{at}@o2.ai");
        let mine = session_for(&paired(&org, &owner, "i_1", "k1").await).await;
        let theirs = session_for(&paired(&org, &owner, "i_2", "k2").await).await;
        let d = registered(&org, &mine, 2).await;
        let other = registered(&org, &theirs, 2).await;
        let claims = |registration: &str| TestClaims {
            org_id: org.clone(),
            user_email: owner.clone(),
            registration_id: registration.into(),
            expires_at: at + 10 * 60 * 1_000_000,
        };
        let test = |event| receipt(&d.id, ReceiptTarget::Test("t".into()), event, at / 1_000);
        let published = RefCell::new(Vec::new());
        let verified = async || {
            infra::table::oncall_push_devices::get_by_id(&d.id)
                .await
                .unwrap()
                .unwrap()
                .verified_at
        };
        for (r, claims, now, want) in [
            (
                test(ReceiptEvent::Delivered),
                Some(claims(&d.id)),
                at,
                ReceiptDecision::Nothing,
            ),
            (
                test(ReceiptEvent::Confirmed),
                Some(claims(&other.id)),
                at,
                ReceiptDecision::NotPushed,
            ),
            (
                test(ReceiptEvent::Confirmed),
                None,
                at,
                ReceiptDecision::NotPushed,
            ),
            (
                test(ReceiptEvent::Confirmed),
                Some(claims(&d.id)),
                at + 11 * 60 * 1_000_000,
                ReceiptDecision::TestExpired,
            ),
        ] {
            assert_eq!(
                record(&mine, &r, now, claims, &published).await.unwrap(),
                want,
                "{r:?}"
            );
        }
        assert_eq!(verified().await, None);
        assert!(published.borrow().is_empty());
        let (status, body) = answer_of(receipt_response(&ReceiptDecision::TestExpired)).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(
            body,
            r#"{"code":"test_expired","message":"This test is too old. Send another one."}"#
        );

        let confirmed = test(ReceiptEvent::Confirmed);
        let decision = record(&mine, &confirmed, at + 1, Some(claims(&d.id)), &published)
            .await
            .unwrap();
        assert_eq!(decision, ReceiptDecision::Verify);
        assert_eq!(verified().await, Some(at + 1));
        assert_eq!(*published.borrow(), vec![d.id.clone()]);
        record(&mine, &confirmed, at + 2, Some(claims(&d.id)), &published)
            .await
            .unwrap();
        assert_eq!(
            verified().await,
            Some(at + 1),
            "a second confirm keeps the first time"
        );
        assert_eq!(published.borrow().len(), 1);
    }

    /// A7-R3, R6: "It rang" on a new phone replaces the live old one, publishes both, tells once.
    #[tokio::test]
    async fn test_it_rang_on_a_new_phone_replaces_the_old_one() {
        if !meta_store().await {
            return;
        }
        let at = now();
        let org = format!("t_replace_{at}");
        let owner = format!("ana_replace_{at}@o2.ai");
        let old_session = session_for(&paired(&org, &owner, "i_old", "k1").await).await;
        let new_session = session_for(&paired(&org, &owner, "i_new", "k2").await).await;
        let old = PushDevice {
            verified_at: Some(at),
            ..registered(&org, &old_session, 2).await
        };
        infra::table::oncall_push_devices::put_replica(&old)
            .await
            .unwrap();
        let new = registered(&org, &new_session, 2).await;
        let claims = TestClaims {
            org_id: org.clone(),
            user_email: owner.clone(),
            registration_id: new.id.clone(),
            expires_at: at + 10 * 60 * 1_000_000,
        };
        let confirmed = receipt(
            &new.id,
            ReceiptTarget::Test("t".into()),
            ReceiptEvent::Confirmed,
            at / 1_000,
        );
        let published = RefCell::new(Vec::new());
        let told = RefCell::new(Vec::new());
        let write = |_: String, _: String, _: ResponseEvent| async { Ok(()) };
        let publish = |d: PushDevice| {
            published.borrow_mut().push(d.id);
            async {}
        };
        let tell = |verified: PushDevice, replaced: Vec<PushDevice>| {
            told.borrow_mut().push((
                verified.id,
                replaced.into_iter().map(|d| d.id).collect::<Vec<_>>(),
            ));
            async {}
        };

        let decision = record_receipt(
            &new_session,
            &confirmed,
            at + 1,
            Some(claims.clone()),
            write,
            publish,
            tell,
        )
        .await
        .unwrap();

        assert_eq!(decision, ReceiptDecision::Verify);
        assert_eq!(*published.borrow(), vec![new.id.clone(), old.id.clone()]);
        assert_eq!(*told.borrow(), vec![(new.id.clone(), vec![old.id.clone()])]);
        let stored = infra::table::oncall_push_devices::get_by_id(&old.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.disabled_reason.as_deref(), Some("replaced"));
        record_receipt(
            &new_session,
            &confirmed,
            at + 2,
            Some(claims),
            write,
            publish,
            tell,
        )
        .await
        .unwrap();
        assert_eq!(told.borrow().len(), 1, "a repeat replaces nothing");
    }

    /// [weak]: a failed event write is an error, so the handler answers 500 and nothing is stored.
    #[tokio::test]
    async fn test_a_failed_receipt_write_answers_an_error() {
        if !meta_store().await {
            return;
        }
        let at = now();
        let org = format!("t_receipt_fail_{at}");
        let owner = format!("ana_receipt_fail_{at}@o2.ai");
        let session = session_for(&paired(&org, &owner, "i_1", "k1").await).await;
        let d = registered(&org, &session, 2).await;
        let page = format!("p_{at}");
        pushed_to(&page, 1, &owner, &[(&d.id, "accepted")], at).await;
        let r = receipt(
            &d.id,
            ReceiptTarget::Page(page.clone()),
            ReceiptEvent::Delivered,
            at / 1_000,
        );
        let failed = record_receipt(
            &session,
            &r,
            now(),
            None,
            |_: String, _: String, _: ResponseEvent| async {
                Err(infra::errors::Error::Message("down".into()))
            },
            |_: PushDevice| async {},
            |_: PushDevice, _: Vec<PushDevice>| async {},
        )
        .await;
        assert!(failed.is_err());
        assert!(receipt_lines(&page).await.is_empty());
        let stored = infra::table::oncall_push_devices::get_by_id(&d.id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(stored.verified_at, None);
    }

    /// Contract clarification: every 403 endpoint 12 answers carries a non-empty `message`.
    #[tokio::test]
    async fn test_every_phone_acknowledge_refusal_has_a_message() {
        use openobserve_core::alerts::ack::{Act, AuthorizeFacts, refusal};

        let page_route = crate::request::alerts::ack::error_response(
            openobserve_core::alerts::ack::AckError::Refused(refusal(
                Act::Ack,
                &AuthorizeFacts::default(),
                &[],
            )),
        );
        let mut answers = vec![page_route];
        for r in [
            PhoneRefusal::NOT_PUSHED,
            PhoneRefusal::NOT_MEMBER,
            PhoneRefusal::BLOCKED,
            PhoneRefusal::NO_PERMISSION,
        ] {
            answers.push(refused(r));
        }
        for resp in answers {
            let (status, body) = answer_of(resp).await;
            assert_eq!(status, StatusCode::FORBIDDEN);
            let body: serde_json::Value = serde_json::from_str(&body).unwrap();
            let message = body["message"].as_str().unwrap_or_default();
            assert!(!message.is_empty(), "{body}");
            assert!(
                !body["code"].as_str().unwrap_or_default().is_empty(),
                "{body}"
            );
        }
    }

    /// A4-R4, [strong]: an admitted call ends the previous refresh token; a failed clear is 500.
    #[tokio::test]
    async fn test_an_admitted_phone_call_clears_the_previous_token() {
        use config::meta::oncall::parse_receipt_request;
        use infra::db::fail_writes_for_test as fail;

        if !meta_store().await {
            return;
        }
        let owner = format!("ana_phone_prev_{}@o2.ai", now());
        let access = format!("o2m.phone_prev_{}", now());
        let session = pending_session(&owner, "i_1", &access).await;
        let no_proof = |_: &Parts, _: &MobileSession, _: &str, _: &[u8], _: i64| None;
        let good = br#"{"registration_id":"r_1","response_id":"p_1","event":"delivered","at":1}"#;
        let admit = async || {
            let parts = phone_parts(Some(&access));
            admit_phone_call(
                &parts,
                Body::from(&good[..]),
                now(),
                no_proof,
                parse_receipt_request,
            )
            .await
        };
        let prev_of = async || {
            let stored = infra::table::mobile_sessions::get(&session.id).await;
            stored.unwrap().unwrap().prev_refresh_hash
        };

        fail("UPDATE", "mobile_sessions", "id", &session.id, true).await;
        let failed = admit().await;
        fail("UPDATE", "mobile_sessions", "id", &session.id, false).await;
        assert_eq!(
            failed.unwrap_err().status(),
            StatusCode::INTERNAL_SERVER_ERROR
        );
        assert!(prev_of().await.is_some(), "a failed clear changes nothing");

        assert!(admit().await.is_ok());
        assert_eq!(prev_of().await, None);
    }

    /// A page of `holder`, closed or still open.
    fn page_held(holder: Option<&str>, closed: bool) -> config::meta::oncall::Response {
        use config::meta::oncall::{
            response::{ResponderRole, ResponseState},
            subject::{SubjectRef, SubjectType},
        };

        config::meta::oncall::Response {
            id: "p_1".into(),
            org_id: "acme".into(),
            subject: SubjectRef::new(SubjectType::Alert, "al_1", 1),
            team_id: None,
            title: None,
            cause: None,
            cause_note: None,
            snoozed_until: None,
            ladder_anchor: None,
            ladder_run: None,
            priority: 1,
            responder_role: ResponderRole::Owner,
            origin_response_id: None,
            requested_by: None,
            state: ResponseState::Triggered,
            opened_at: 1,
            acked_by: holder.map(str::to_string),
            acked_at: None,
            closed_at: closed.then_some(2),
            incident_id: None,
            exhausted_at: None,
            updated_at: 1,
        }
    }

    /// A4-R11, A4-R12: each refusal stops before any later step; only an unheld page is acked.
    #[tokio::test]
    async fn test_a_phone_acknowledge_checks_in_order_and_never_takes_a_page() {
        use config::meta::alerts::ack::AckSource;
        use openobserve_core::{
            alerts::ack::{AckError, Act, AuthorizeFacts, Problem, Verb, refusal},
            authz::unavailable::{SITE_PERMISSION_CHECK, UnavailableReason, unavailable_response},
        };

        struct Case<'a> {
            name: &'a str,
            pushed: bool,
            standing: Option<PhoneRefusal>,
            authz_down: bool,
            route_refuses: bool,
            reads: Vec<Option<&'a str>>,
            closed: bool,
            ack_fails: bool,
            changes: bool,
            event: Option<&'a str>,
            want: (StatusCode, &'a str, Option<&'a str>),
            steps: &'a [&'a str],
        }

        if !meta_store().await {
            return;
        }
        let route_refusal = || {
            let refused = refusal(Act::Ack, &AuthorizeFacts::default(), &[]);
            crate::request::alerts::ack::error_response(AckError::Refused(refused))
        };
        let (_, route_body) = answer_of(route_refusal()).await;
        let route_body: serde_json::Value = serde_json::from_str(&route_body).unwrap();
        let route_code = route_body["code"].as_str().unwrap().to_string();
        let at = now();
        let org = format!("t_phone_ack_{at}");
        let me = format!("ana_phone_ack_{at}@o2.ai");
        let session = session_for(&paired(&org, &me, "i_1", "k1").await).await;
        let d = registered(&org, &session, 2).await;
        let page = format!("p_{at}");
        pushed_to(&page, 1, &me, &[(&d.id, "accepted")], at).await;

        let standing_only: &[&str] = &["standing"];
        let checks: &[&str] = &["standing", "rule"];
        let read_once: &[&str] = &["standing", "rule", "read"];
        let acked: &[&str] = &["standing", "rule", "read", "ack", "read"];
        let plain = || Case {
            name: "",
            pushed: true,
            standing: None,
            authz_down: false,
            route_refuses: false,
            reads: vec![],
            closed: false,
            ack_fails: false,
            changes: false,
            event: Some("acknowledge_refused"),
            want: (StatusCode::OK, "", None),
            steps: &[],
        };
        let refused_as = |name, refusal: PhoneRefusal| Case {
            name,
            standing: Some(refusal),
            want: (StatusCode::FORBIDDEN, refusal.code, None),
            steps: standing_only,
            ..plain()
        };
        let cases = [
            Case {
                name: "not pushed",
                pushed: false,
                want: (StatusCode::FORBIDDEN, PhoneRefusal::NOT_PUSHED.code, None),
                ..plain()
            },
            refused_as("removed member", PhoneRefusal::NOT_MEMBER),
            refused_as("blocked", PhoneRefusal::BLOCKED),
            refused_as("no permission", PhoneRefusal::NO_PERMISSION),
            Case {
                name: "OpenFGA unavailable",
                authz_down: true,
                want: (StatusCode::SERVICE_UNAVAILABLE, "authz_unavailable", None),
                steps: standing_only,
                ..plain()
            },
            Case {
                name: "page route refuses",
                route_refuses: true,
                want: (StatusCode::FORBIDDEN, &route_code, None),
                steps: checks,
                ..plain()
            },
            Case {
                name: "held by another",
                event: Some("already_acknowledged"),
                reads: vec![Some("bo@o2.ai")],
                want: (StatusCode::OK, "already_acknowledged", Some("bo@o2.ai")),
                steps: read_once,
                ..plain()
            },
            Case {
                name: "held by the caller",
                event: Some("acknowledged"),
                reads: vec![Some(&me)],
                want: (StatusCode::OK, "acknowledged", Some(&me)),
                steps: read_once,
                ..plain()
            },
            Case {
                name: "closed",
                event: Some("resolved"),
                reads: vec![None],
                closed: true,
                want: (StatusCode::OK, "resolved", None),
                steps: read_once,
                ..plain()
            },
            Case {
                name: "unheld",
                changes: true,
                event: Some("acknowledged"),
                reads: vec![None, Some(&me)],
                want: (StatusCode::OK, "acknowledged", Some(&me)),
                steps: acked,
                ..plain()
            },
            Case {
                name: "still paging for other groups",
                changes: true,
                event: Some("still_paging"),
                reads: vec![None, None],
                want: (StatusCode::OK, "still_paging", None),
                steps: acked,
                ..plain()
            },
            Case {
                name: "race lost",
                event: Some("already_acknowledged"),
                reads: vec![None, Some("bo@o2.ai")],
                want: (StatusCode::OK, "already_acknowledged", Some("bo@o2.ai")),
                steps: acked,
                ..plain()
            },
            Case {
                name: "page gone before the acknowledge",
                event: None,
                want: (StatusCode::INTERNAL_SERVER_ERROR, "internal_error", None),
                steps: read_once,
                ..plain()
            },
            Case {
                name: "acknowledge fails, perhaps partway",
                reads: vec![None],
                ack_fails: true,
                event: Some("acknowledge_unconfirmed"),
                want: (StatusCode::INTERNAL_SERVER_ERROR, "internal_error", None),
                steps: &["standing", "rule", "read", "ack"],
                ..plain()
            },
            Case {
                name: "page unreadable after the acknowledge",
                reads: vec![None],
                event: Some("acknowledge_unconfirmed"),
                want: (StatusCode::INTERNAL_SERVER_ERROR, "internal_error", None),
                steps: acked,
                ..plain()
            },
        ];
        for c in cases {
            let steps = RefCell::new(Vec::new());
            let reads = RefCell::new(c.reads.clone());
            let step = |name: &'static str, got: &str| {
                assert_eq!(got, org, "{}: the org comes from the registration", c.name);
                steps.borrow_mut().push(name);
            };
            let standing = |o: String| {
                step("standing", &o);
                std::future::ready(if c.authz_down {
                    let outage = UnavailableReason::Timeout.into();
                    Err(unavailable_response(SITE_PERMISSION_CHECK, outage))
                } else {
                    Ok(c.standing)
                })
            };
            let rule = |o: String| {
                step("rule", &o);
                let answer = if c.route_refuses {
                    Err(route_refusal())
                } else {
                    Ok(None::<Problem>)
                };
                std::future::ready(answer)
            };
            let read = |o: String| {
                step("read", &o);
                let mut left = reads.borrow_mut();
                let page = if left.is_empty() {
                    Err(internal_error("read", &"down"))
                } else {
                    Ok(page_held(left.remove(0), c.closed))
                };
                std::future::ready(page)
            };
            let acknowledge = |o: String, _: Option<Problem>, verb: Verb, source: AckSource| {
                step("ack", &o);
                assert_eq!((verb, source), (Verb::Acknowledge, AckSource::Mobile));
                std::future::ready(if c.ack_fails {
                    Err(internal_error("ack", &"down"))
                } else {
                    Ok(c.event != Some("already_acknowledged"))
                })
            };
            let response_id = if c.pushed {
                page.clone()
            } else {
                format!("{page}_other")
            };
            let ask = PhoneAckRequest {
                registration_id: d.id.clone(),
                response_id,
            };
            let done = phone_acknowledge(&session, &ask, standing, rule, read, acknowledge).await;
            let want_org = if c.pushed { org.as_str() } else { "" };
            assert_eq!(
                (done.event, done.org_id.as_str(), done.changed),
                (c.event, want_org, c.changes),
                "{}",
                c.name
            );
            let (status, body) = answer_of(done.response).await;
            let body: serde_json::Value = serde_json::from_str(&body).unwrap();
            let named = body["result"]
                .as_str()
                .or(body["code"].as_str())
                .or(body["error_code"].as_str())
                .or(body["error"].as_str());
            let (want_status, want_named, want_holder) = c.want;
            assert_eq!(
                (status, named),
                (want_status, Some(want_named)),
                "{}",
                c.name
            );
            assert_eq!(body["holder"].as_str(), want_holder, "{}", c.name);
            assert_eq!(steps.borrow().as_slice(), c.steps, "{}", c.name);
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_pair_and_sign_out_are_not_supported_without_enterprise() {
        for resp in [
            pair(None, Request::new(Body::empty())).await,
            sign_out(Request::new(Body::empty())).await,
            login(None, Request::new(Body::empty())).await,
            refresh_token(None, Request::new(Body::empty())).await,
            receipts(Request::new(Body::empty())).await,
            acknowledge(Request::new(Body::empty())).await,
        ] {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }
    }
}
