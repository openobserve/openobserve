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

//! The mobile app's routes outside `auth_middleware`: pair by code (3) and sign out (6).

#[cfg(feature = "enterprise")]
use std::sync::LazyLock;
#[cfg(any(feature = "enterprise", test))]
use std::time::Duration;

use axum::{Extension, extract::Request, response::Response};
#[cfg(feature = "enterprise")]
use axum::{Json, response::IntoResponse};
#[cfg(any(feature = "enterprise", test))]
use axum::{
    body::{Body, Bytes},
    extract::OriginalUri,
    http::{HeaderMap, StatusCode, header},
};
#[cfg(not(feature = "enterprise"))]
use common::meta::http::HttpResponse as MetaHttpResponse;
#[cfg(any(feature = "enterprise", test))]
use config::meta::oncall::pairing::{
    ACCESS_PREFIX, ClaimDecision, MAX_PAIR_BODY_BYTES, MobileSession,
    PAIR_CALLS_PER_CODE_PER_MINUTE, PAIR_CALLS_PER_IP_PER_MINUTE, PairingRow, REFRESH_PREFIX,
    TOKEN_BYTES, claim_decision, hash_secret, new_secret, state,
};
use config::{
    axum::middlewares::RealIp,
    meta::oncall::pairing::{PairRequest, PairingError},
};
use serde::Serialize;

#[cfg(any(feature = "enterprise", test))]
use crate::request::public_rate_limit::{ShardedCounters, ip_key};

#[cfg(any(feature = "enterprise", test))]
const MINUTE: Duration = Duration::from_secs(60);

/// The limiter key for every caller whose address the ingress did not resolve.
#[cfg(any(feature = "enterprise", test))]
const SHARED_IP: &str = "shared";

#[cfg(feature = "enterprise")]
static LIMITS: LazyLock<PairLimits> = LazyLock::new(PairLimits::default);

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

/// One org the signed-in person belongs to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct OrgRef {
    pub identifier: String,
    pub name: String,
}

/// Per-node limits on endpoint 3 (A2a-R9, Q3).
#[cfg(any(feature = "enterprise", test))]
#[derive(Default)]
struct PairLimits {
    ip: ShardedCounters,
    code: ShardedCounters,
}

#[cfg(any(feature = "enterprise", test))]
impl PairLimits {
    /// Counts one call from `ip`; true past its budget.
    fn ip_over(&self, ip: Option<RealIp>) -> bool {
        let key = ip.map_or_else(|| SHARED_IP.to_owned(), |ip| ip_key(ip.0));
        self.ip
            .over_budget(&key, MINUTE, PAIR_CALLS_PER_IP_PER_MINUTE)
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

/// The tokens a pick-up issued; only their hashes are stored.
#[cfg(any(feature = "enterprise", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Issued {
    access_token: String,
    refresh_token: String,
    user_email: String,
}

#[utoipa::path(
    post,
    path = "/mobile/v1/pair",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "PairMobileApp",
    summary = "Claim a pairing code from the app, then pick up the session once the web approves",
    security(),
    description = "No session: the `X-O2-Proof-Timestamp` and `X-O2-Proof` headers must hold a proof made with `device_public_key`.",
    request_body(content = PairRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "`PairPending` before approval, `PairTokens` after", content_type = "application/json", body = PairTokens),
        (status = 400, description = "`invalid_request`", content_type = "application/json", body = PairingError),
        (status = 401, description = "`proof_invalid`, or `proof_clock_skew` with `server_time`", content_type = "application/json", body = PairingError),
        (status = 410, description = "`code_unusable`", content_type = "application/json", body = PairingError),
        (status = 429, description = "Too many calls from this address or for this code", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn pair(ip: Option<Extension<RealIp>>, req: Request) -> Response {
    #[cfg(feature = "enterprise")]
    {
        pair_call(ip.map(|Extension(ip)| ip), req).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (ip, req);
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[utoipa::path(
    delete,
    path = "/mobile/v1/session",
    context_path = "/api",
    tag = "OnCall",
    operation_id = "SignOutMobileApp",
    summary = "Sign this app install out and delete its device registrations",
    security(("Authorization" = [])),
    description = "Needs `Authorization: Bearer o2m.…` and a proof made with the session's device key.",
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
        sign_out_call(req).await
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = req;
        MetaHttpResponse::forbidden("Not Supported")
    }
}

#[cfg(feature = "enterprise")]
async fn pair_call(ip: Option<RealIp>, req: Request) -> Response {
    use o2_enterprise::enterprise::oncall::{mobile, service::is_org_member};

    if LIMITS.ip_over(ip) {
        return super::public_rate_limit::too_many_requests(MINUTE);
    }
    let path_and_query = path_and_query(&req);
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
    match pair_with_code(&pair, now, draw, member).await {
        Ok(PairAnswer::Pending(match_number)) => Json(PairPending {
            status: "pending_approval".to_string(),
            match_number,
        })
        .into_response(),
        Ok(PairAnswer::Tokens(issued)) => match orgs_of(&issued.user_email).await {
            Ok(orgs) => Json(PairTokens {
                access_token: issued.access_token,
                refresh_token: issued.refresh_token,
                expires_in: config::meta::oncall::pairing::ACCESS_TTL_SECS,
                user_email: issued.user_email,
                orgs,
            })
            .into_response(),
            Err(e) => internal_error("pair", &e),
        },
        Ok(PairAnswer::Unusable) => coded(StatusCode::GONE, "code_unusable"),
        Err(e) => internal_error("pair", &e),
    }
}

#[cfg(feature = "enterprise")]
async fn sign_out_call(req: Request) -> Response {
    use o2_enterprise::enterprise::oncall::{mobile, replicate::push_device_deleted};

    let path_and_query = path_and_query(&req);
    let (parts, body) = req.into_parts();
    let now = config::utils::time::now_micros();
    let now_secs = now / 1_000_000;
    let Some(token) = mobile_bearer(&parts.headers) else {
        return coded(StatusCode::UNAUTHORIZED, "invalid_token");
    };
    let session = match live_session(token, now).await {
        Ok(Some(session)) => session,
        Ok(None) => return coded(StatusCode::UNAUTHORIZED, "invalid_token"),
        Err(e) => return internal_error("sign_out", &e),
    };
    let Some(body) = read_body(body).await else {
        return coded(StatusCode::BAD_REQUEST, "invalid_request");
    };
    let check = mobile::verify(
        &parts.headers,
        parts.method.as_str(),
        &path_and_query,
        &body,
        &session.device_public_key,
        Some(token),
        now_secs,
    );
    if let Some(problem) = proof_problem(check) {
        return (StatusCode::UNAUTHORIZED, Json(problem.body(now_secs))).into_response();
    }
    let publish = async |org: &str, email: &str, install: &str| {
        push_device_deleted(org, email, install).await;
    };
    match end_session(&session, now, publish).await {
        Ok(_) => StatusCode::NO_CONTENT.into_response(),
        Err(e) => internal_error("sign_out", &e),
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

/// Runs endpoint 3 once the proof holds. [strong: every write is one conditional update or txn]
#[cfg(any(feature = "enterprise", test))]
async fn pair_with_code(
    req: &PairRequest,
    now: i64,
    draw: impl Fn() -> i16,
    member: impl AsyncFn(&str, &str) -> bool,
) -> Result<PairAnswer, infra::errors::Error> {
    use infra::table::mobile_pairing_codes as codes;

    let code_hash = hash_secret(&req.pairing_code);
    // A lost write means the code moved to a state that decides differently, so this ends.
    loop {
        let Some(row) = codes::get_by_hash(&code_hash).await? else {
            return Ok(PairAnswer::Unusable);
        };
        let claim_key = row.claim.as_ref().map(|c| c.device_public_key.as_str());
        match claim_decision(state(&row, now), claim_key, &req.device_public_key) {
            ClaimDecision::Store => {
                let number = draw();
                if codes::claim(&row.id, &req.claim(), number, now).await? {
                    return Ok(PairAnswer::Pending(number));
                }
            }
            ClaimDecision::Repeat => {
                let number = row.match_number.ok_or_else(|| {
                    infra::errors::Error::Message(format!("code {} has no match number", row.id))
                })?;
                return Ok(PairAnswer::Pending(number));
            }
            ClaimDecision::Burn => {
                if codes::burn(&row.id, now).await? {
                    return Ok(PairAnswer::Unusable);
                }
            }
            ClaimDecision::Unusable => return Ok(PairAnswer::Unusable),
            ClaimDecision::PickUp => return pick_up(&row, now, &member).await,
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
        claim,
        &access_token,
        &refresh_token,
        now,
    );
    let spent =
        infra::table::mobile_pairing_codes::spend_into_session(&row.id, &session, now).await?;
    Ok(match spent {
        Some(_) => PairAnswer::Tokens(Issued {
            access_token,
            refresh_token,
            user_email: session.user_email,
        }),
        None => PairAnswer::Unusable,
    })
}

/// The live session `token` opens at `now`, or `None` for an unknown, revoked or expired one.
#[cfg(any(feature = "enterprise", test))]
async fn live_session(
    token: &str,
    now: i64,
) -> Result<Option<MobileSession>, infra::errors::Error> {
    Ok(
        infra::table::mobile_sessions::get_by_access_hash(&hash_secret(token))
            .await?
            .filter(|s| s.access_live(now)),
    )
}

/// Deletes the install's rows in every org, publishes each, then revokes. [weak: a retry finishes]
#[cfg(any(feature = "enterprise", test))]
async fn end_session(
    session: &MobileSession,
    now: i64,
    publish: impl AsyncFn(&str, &str, &str),
) -> Result<Vec<String>, infra::errors::Error> {
    let orgs =
        infra::table::oncall_push_devices::delete_install(&session.user_email, &session.install_id)
            .await?;
    for org in &orgs {
        publish(org, &session.user_email, &session.install_id).await;
    }
    infra::table::mobile_sessions::revoke(&session.id, now).await?;
    Ok(orgs)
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
fn path_and_query(req: &Request) -> String {
    let uri = req
        .extensions()
        .get::<OriginalUri>()
        .map_or(req.uri(), |original| &original.0);
    uri.path_and_query()
        .map_or_else(|| uri.path().to_string(), |pq| pq.as_str().to_string())
}

/// The body, or `None` past the 4 KiB cap (A2a-R9).
#[cfg(any(feature = "enterprise", test))]
async fn read_body(body: Body) -> Option<Bytes> {
    axum::body::to_bytes(body, MAX_PAIR_BODY_BYTES).await.ok()
}

#[cfg(feature = "enterprise")]
fn coded(status: StatusCode, error: &'static str) -> Response {
    (status, Json(PairingError::new(error))).into_response()
}

/// The `sea-orm` text carries SQL fragments, and these routes are open to anyone.
#[cfg(feature = "enterprise")]
fn internal_error(context: &str, e: &impl std::fmt::Display) -> Response {
    tracing::error!("[mobile] {context}: {e}");
    coded(StatusCode::INTERNAL_SERVER_ERROR, "internal_error")
}

#[cfg(test)]
pub(crate) mod tests {
    use std::cell::RefCell;

    use config::meta::oncall::{
        PushDevice,
        pairing::{Claim, parse_pair_request},
    };

    use super::*;
    use crate::request::oncall::devices::tests::meta_store;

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
        let limits = PairLimits::default();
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
            .uri("/api/mobile/v1/session?x=1")
            .body(Body::empty())
            .unwrap();
        assert_eq!(path_and_query(&req), "/api/mobile/v1/session?x=1");
        req.extensions_mut().insert(OriginalUri(
            "/o2/api/mobile/v1/session?x=1".parse().unwrap(),
        ));
        assert_eq!(path_and_query(&req), "/o2/api/mobile/v1/session?x=1");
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
        assert_eq!(removed, PairAnswer::Unusable, "no longer a member");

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

        let orgs = end_session(&session, now(), async |o: &str, e: &str, i: &str| {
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
        assert_eq!(orgs.len(), 2, "{orgs:?}");
        assert!(!live(&issued).await, "the token is dead");
        let left = infra::table::oncall_push_devices::list_for(&org, &owner)
            .await
            .unwrap();
        assert_eq!(left.len(), 1, "the other install stays");
        assert_eq!(left[0].install_id, "i_2");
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
            "/api/mobile/v1/session",
            b"",
            "k",
            None,
            0,
        );
        assert_eq!(proof_problem(missing), Some(ProofError::Invalid));
    }

    /// Endpoint 6 without a live `o2m.` token is 401 `invalid_token` before the body or proof.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn test_sign_out_without_a_live_mobile_token_is_401() {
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
                .uri("/api/mobile/v1/session");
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

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_pair_and_sign_out_are_not_supported_without_enterprise() {
        for resp in [
            pair(None, Request::new(Body::empty())).await,
            sign_out(Request::new(Body::empty())).await,
        ] {
            assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        }
    }
}
