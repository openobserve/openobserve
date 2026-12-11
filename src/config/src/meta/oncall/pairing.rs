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

//! Pairing a phone by QR: a code's states, the claim and approval decisions, and mobile sessions.

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use rand::RngExt;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use utoipa::ToSchema;

/// A pairing code is valid for 5 minutes (MD-1).
pub const CODE_TTL_MICROS: i64 = 5 * 60 * 1_000_000;
/// Open codes one person may hold across every org (MD-20).
pub const MAX_OPEN_CODES: u64 = 3;
/// An ended code is kept this long, then purged by the person's next create (Q8).
pub const ENDED_CODE_KEPT_MICROS: i64 = 24 * 60 * 60 * 1_000_000;
pub const ACCESS_TTL_SECS: i64 = 60 * 60;
pub const REFRESH_TTL_MICROS: i64 = 90 * 24 * 60 * 60 * 1_000_000;
pub const ACCESS_PREFIX: &str = "o2m.";
pub const REFRESH_PREFIX: &str = "o2mr.";
/// Random bytes in an access or a refresh token: 256 bits (MD-20).
pub const TOKEN_BYTES: usize = 32;
/// Random bytes in a pairing code: 128 bits (MD-1).
pub const CODE_BYTES: usize = 16;
pub const MATCH_NUMBER_MIN: i16 = 10;
pub const MATCH_NUMBER_MAX: i16 = 99;
/// Endpoint 3 body cap (A2a-R9).
pub const MAX_PAIR_BODY_BYTES: usize = 4 * 1024;
pub const PAIR_CALLS_PER_IP_PER_MINUTE: u32 = 30;
pub const PAIR_CALLS_PER_CODE_PER_MINUTE: u32 = 10;
/// Endpoints 4 and 5, per node (A2b-R7, Q9).
pub const LOGIN_CALLS_PER_IP_PER_MINUTE: u32 = 30;
pub const TOKEN_CALLS_PER_IP_PER_MINUTE: u32 = 30;
/// The body an allow-listed `o2m.` call may carry; the proof covers all of it (Q2).
pub const MAX_MOBILE_CALL_BODY_BYTES: usize = 64 * 1024;
/// An ended session is kept this long, then purged by the person's next issue or refresh.
pub const ENDED_SESSION_KEPT_MICROS: i64 = 30 * 24 * 60 * 60 * 1_000_000;
/// A session ending within this is due its sign-out reminder email (MD-12).
pub const REMINDER_BEFORE_MICROS: i64 = 14 * 24 * 60 * 60 * 1_000_000;
pub const MAX_EMAIL_CHARS: usize = 254;
pub const MAX_PASSWORD_BYTES: usize = 1024;
pub(crate) const MAX_DEVICE_NAME_CHARS: usize = 64;
pub(crate) const MAX_VERSION_CHARS: usize = 32;
const MAX_INSTALL_ID_CHARS: usize = 64;
/// A refresh token is the prefix and 43 base64url characters; anything far longer is not one.
const MAX_REFRESH_TOKEN_CHARS: usize = 128;
/// The QR's format tag and version; no scheme, so only the app's own scanner acts on it (P1).
const PAIR_TAG: &str = "O2PAIR1";

/// The phone that presented a code, stored as JSON in `mobile_pairing_codes.claim`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Claim {
    pub install_id: String,
    pub device_name: String,
    pub os_version: String,
    /// 1 iOS, 2 Android, as `PushDevice.platform`.
    pub platform: i16,
    pub app_version: String,
    pub device_public_key: String,
}

/// The phone a session is issued to, from a pairing claim or a password login.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionDevice {
    pub install_id: String,
    pub device_name: String,
    pub platform: i16,
    pub device_public_key: String,
}

impl From<&Claim> for SessionDevice {
    fn from(claim: &Claim) -> Self {
        Self {
            install_id: claim.install_id.clone(),
            device_name: claim.device_name.clone(),
            platform: claim.platform,
            device_public_key: claim.device_public_key.clone(),
        }
    }
}

impl From<&LoginRequest> for SessionDevice {
    fn from(login: &LoginRequest) -> Self {
        Self {
            install_id: login.install_id.clone(),
            device_name: login.device_name.clone(),
            platform: login.platform,
            device_public_key: login.device_public_key.clone(),
        }
    }
}

/// One row of `mobile_pairing_codes`; every time is micros.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingRow {
    pub id: String,
    pub org_id: String,
    pub code_hash: String,
    pub user_email: String,
    pub created_at: i64,
    pub expires_at: i64,
    pub claim: Option<Claim>,
    pub match_number: Option<i16>,
    pub approved_at: Option<i64>,
    pub burned_at: Option<i64>,
    pub spent_at: Option<i64>,
    pub spent_by_session: Option<String>,
}

/// Where a code is in its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairingState {
    Waiting,
    PendingApproval,
    Approved,
    /// Picked up and still inside its 5 minutes, so a lost reply can be picked up again (Q2).
    Spent,
    Burned,
    Expired,
}

/// What an endpoint 3 call does with a code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClaimDecision {
    /// First claim: store the phone and a match number.
    Store,
    /// The claiming key again before approval: answer the stored number.
    Repeat,
    /// Another key on a claimed code: burn it for both phones.
    Burn,
    /// One 410 for every code that cannot be used, so the answer leaks nothing.
    Unusable,
    /// The claiming key after approval: spend the code and issue tokens.
    PickUp,
}

/// What an endpoint 15 call does with a code.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApproveDecision {
    Approve,
    /// The typed number is not the phone's: burn the code.
    WrongNumber,
    /// Not the creator's code or not this org's, answered as an unknown code.
    NotFound,
    NotClaimed,
    Burned,
    AlreadyApproved,
    Expired,
}

/// What endpoint 5 does with a presented refresh token (MD-17).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RefreshDecision {
    /// The current token: a new pair, and the presented one becomes the previous.
    Rotate,
    /// The previous token before the new pair's first use: a new pair, the previous kept.
    RetryPrevious,
    /// Unknown, older than the previous, expired or revoked: 401 `invalid_grant`.
    Refused,
}

/// What endpoint 2 tells the web.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum WebStatus {
    Waiting,
    PendingApproval,
    Approved,
    Expired,
    Burned,
}

/// Endpoint 2's answer: never the match number (MD-15).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct WebStatusView {
    pub status: WebStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub os_version: Option<String>,
}

/// Endpoint 3's request (A2a-R9 bounds every field).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct PairRequest {
    pub pairing_code: String,
    pub device_public_key: String,
    pub install_id: String,
    pub platform: i16,
    pub device_name: String,
    pub os_version: String,
    pub app_version: String,
}

impl PairRequest {
    /// The claim this request would store. [pure] [no-fail]
    pub fn claim(&self) -> Claim {
        Claim {
            install_id: self.install_id.clone(),
            device_name: self.device_name.clone(),
            os_version: self.os_version.clone(),
            platform: self.platform,
            app_version: self.app_version.clone(),
            device_public_key: self.device_public_key.clone(),
        }
    }
}

/// Endpoint 4's request; `Debug` never prints the password (A2b-R6).
#[derive(Clone, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
    pub device_public_key: String,
    pub install_id: String,
    pub platform: i16,
    pub device_name: String,
    pub app_version: String,
}

impl std::fmt::Debug for LoginRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LoginRequest")
            .field("email", &self.email)
            .field("install_id", &self.install_id)
            .field("platform", &self.platform)
            .field("device_name", &self.device_name)
            .finish_non_exhaustive()
    }
}

/// Endpoint 5's request; `Debug` never prints the token.
#[derive(Clone, PartialEq, Eq, Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct TokenRequest {
    pub refresh_token: String,
}

impl std::fmt::Debug for TokenRequest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TokenRequest").finish_non_exhaustive()
    }
}

/// The body of every coded error on the pairing and mobile routes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, ToSchema)]
pub struct PairingError {
    pub error: &'static str,
    /// Unix seconds, only on `proof_clock_skew`, so the app can correct its clock (MD-16).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_time: Option<i64>,
}

impl PairingError {
    pub fn new(error: &'static str) -> Self {
        Self {
            error,
            server_time: None,
        }
    }
}

/// Why a device-key proof was refused; both answer 401.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProofError {
    Invalid,
    ClockSkew,
}

impl ProofError {
    /// The 401 body; `now_secs` rides only on a skew answer. [pure] [no-fail]
    pub fn body(self, now_secs: i64) -> PairingError {
        match self {
            Self::Invalid => PairingError::new("proof_invalid"),
            Self::ClockSkew => PairingError {
                error: "proof_clock_skew",
                server_time: Some(now_secs),
            },
        }
    }
}

/// One row of `mobile_sessions`; region-local (MS-2), so it never replicates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MobileSession {
    pub id: String,
    pub user_email: String,
    pub install_id: String,
    pub device_name: String,
    pub platform: i16,
    pub device_public_key: String,
    pub access_hash: String,
    pub access_expires_at: i64,
    pub refresh_hash: String,
    /// Filled by refresh rotation (A2b); `None` until then.
    pub prev_refresh_hash: Option<String>,
    pub refresh_expires_at: i64,
    pub created_at: i64,
    pub last_used_at: Option<i64>,
    pub revoked_at: Option<i64>,
}

impl MobileSession {
    /// A fresh session for `owner` on `device`, holding only the tokens' hashes. [pure]
    pub fn issue(
        id: &str,
        owner: &str,
        device: &SessionDevice,
        access_token: &str,
        refresh_token: &str,
        now: i64,
    ) -> Self {
        Self {
            id: id.to_string(),
            user_email: owner.to_lowercase(),
            install_id: device.install_id.clone(),
            device_name: device.device_name.clone(),
            platform: device.platform,
            device_public_key: device.device_public_key.clone(),
            access_hash: hash_secret(access_token),
            access_expires_at: now + ACCESS_TTL_SECS * 1_000_000,
            refresh_hash: hash_secret(refresh_token),
            prev_refresh_hash: None,
            refresh_expires_at: now + REFRESH_TTL_MICROS,
            created_at: now,
            last_used_at: None,
            revoked_at: None,
        }
    }

    /// Whether its access token still works at `now` (micros). [pure] [no-fail]
    pub fn access_live(&self, now: i64) -> bool {
        self.revoked_at.is_none() && self.access_expires_at > now
    }

    /// The session after a refresh `decision` with the new tokens; `None` when refused. [pure]
    pub fn rotated(
        &self,
        decision: RefreshDecision,
        access_token: &str,
        refresh_token: &str,
        now: i64,
    ) -> Option<Self> {
        let prev_refresh_hash = match decision {
            RefreshDecision::Rotate => Some(self.refresh_hash.clone()),
            RefreshDecision::RetryPrevious => self.prev_refresh_hash.clone(),
            RefreshDecision::Refused => return None,
        };
        Some(Self {
            access_hash: hash_secret(access_token),
            access_expires_at: now + ACCESS_TTL_SECS * 1_000_000,
            refresh_hash: hash_secret(refresh_token),
            prev_refresh_hash,
            refresh_expires_at: now + REFRESH_TTL_MICROS,
            last_used_at: Some(now),
            ..self.clone()
        })
    }
}

/// Endpoint 5's decision for the hash of a presented refresh token (A2b-R3). [pure]
pub fn refresh_decision(
    session: &MobileSession,
    presented_hash: &str,
    now: i64,
) -> RefreshDecision {
    if session.revoked_at.is_some() || now >= session.refresh_expires_at {
        return RefreshDecision::Refused;
    }
    if presented_hash == session.refresh_hash {
        RefreshDecision::Rotate
    } else if session.prev_refresh_hash.as_deref() == Some(presented_hash) {
        RefreshDecision::RetryPrevious
    } else {
        RefreshDecision::Refused
    }
}

/// Live, ending within 14 days, and this expiry not yet reminded (MD-12). [pure][no-fail]
pub fn reminder_due(session: &MobileSession, reminded_for: Option<i64>, now: i64) -> bool {
    session.revoked_at.is_none()
        && session.refresh_expires_at > now
        && session.refresh_expires_at - now <= REMINDER_BEFORE_MICROS
        && reminded_for != Some(session.refresh_expires_at)
}

/// The code's state at `now` (micros); a burn outranks everything, then a live spend. [pure]
pub fn state(row: &PairingRow, now: i64) -> PairingState {
    if row.burned_at.is_some() {
        return PairingState::Burned;
    }
    if now >= row.expires_at {
        return PairingState::Expired;
    }
    if row.spent_at.is_some() {
        return PairingState::Spent;
    }
    if row.approved_at.is_some() {
        return PairingState::Approved;
    }
    match row.claim {
        Some(_) => PairingState::PendingApproval,
        None => PairingState::Waiting,
    }
}

/// Endpoint 3's decision for `presented` key; `claim_key` is the stored claim's key. [pure]
pub fn claim_decision(
    state: PairingState,
    claim_key: Option<&str>,
    presented: &str,
) -> ClaimDecision {
    let same_key = claim_key == Some(presented);
    match state {
        PairingState::Waiting => ClaimDecision::Store,
        PairingState::PendingApproval if same_key => ClaimDecision::Repeat,
        PairingState::PendingApproval => ClaimDecision::Burn,
        PairingState::Approved | PairingState::Spent if same_key => ClaimDecision::PickUp,
        PairingState::Approved
        | PairingState::Spent
        | PairingState::Burned
        | PairingState::Expired => ClaimDecision::Unusable,
    }
}

/// Endpoint 15's decision; only the creator, in the code's org, may approve (MD-15). [pure]
pub fn approve_decision(
    state: PairingState,
    row_owner: &str,
    caller: &str,
    row_org: &str,
    path_org: &str,
    stored: Option<i16>,
    typed: i64,
) -> ApproveDecision {
    if !row_owner.eq_ignore_ascii_case(caller) || row_org != path_org {
        return ApproveDecision::NotFound;
    }
    match state {
        PairingState::Waiting => ApproveDecision::NotClaimed,
        PairingState::PendingApproval if stored.map(i64::from) == Some(typed) => {
            ApproveDecision::Approve
        }
        PairingState::PendingApproval => ApproveDecision::WrongNumber,
        PairingState::Approved | PairingState::Spent => ApproveDecision::AlreadyApproved,
        PairingState::Burned => ApproveDecision::Burned,
        PairingState::Expired => ApproveDecision::Expired,
    }
}

/// Endpoint 2's view; a code picked up reads `approved` even after its 5 minutes. [pure]
pub fn web_status(row: &PairingRow, now: i64) -> WebStatusView {
    let status = match state(row, now) {
        PairingState::Waiting => WebStatus::Waiting,
        PairingState::PendingApproval => WebStatus::PendingApproval,
        PairingState::Approved | PairingState::Spent => WebStatus::Approved,
        PairingState::Burned => WebStatus::Burned,
        PairingState::Expired if row.spent_at.is_some() => WebStatus::Approved,
        PairingState::Expired => WebStatus::Expired,
    };
    WebStatusView {
        status,
        device_name: row.claim.as_ref().map(|c| c.device_name.clone()),
        os_version: row.claim.as_ref().map(|c| c.os_version.clone()),
    }
}

/// QR text `O2PAIR1 <server> <code>`; base64url hides the host from URL detectors. [pure] [no-fail]
pub fn qr_payload(server: &str, code: &str) -> String {
    let host = server
        .strip_prefix("https://")
        .or_else(|| server.strip_prefix("http://"))
        .unwrap_or(server)
        .trim_end_matches('/');
    format!("{PAIR_TAG} {} {code}", URL_SAFE_NO_PAD.encode(host))
}

/// `prefix` then the bytes as unpadded base64url. [pure] [no-fail]
pub fn format_token(prefix: &str, bytes: &[u8]) -> String {
    format!("{prefix}{}", URL_SAFE_NO_PAD.encode(bytes))
}

/// The hex SHA-256 every code and token is stored as. [pure] [no-fail]
pub fn hash_secret(secret: &str) -> String {
    hex::encode(Sha256::digest(secret.as_bytes()))
}

/// A uniform match number, never shown with a leading zero (Q4). [no-fail]
pub fn draw_match_number() -> i16 {
    rand::rng().random_range(MATCH_NUMBER_MIN..=MATCH_NUMBER_MAX)
}

/// A fresh secret: `prefix` then `bytes` random bytes from `rand::rng()` (Q7). [no-fail]
pub fn new_secret(prefix: &str, bytes: usize) -> String {
    format_token(prefix, &crate::utils::rand::random_bytes(bytes))
}

/// Endpoint 3's body, or `None` for any unknown field, bad size or bad character (A2a-R9). [pure]
pub fn parse_pair_request(body: &[u8]) -> Option<PairRequest> {
    let req: PairRequest = serde_json::from_slice(body).ok()?;
    let valid = install_id_ok(&req.install_id)
        && matches!(req.platform, 1 | 2)
        && sized(&req.device_name, MAX_DEVICE_NAME_CHARS)
        && sized(&req.os_version, MAX_VERSION_CHARS)
        && sized(&req.app_version, MAX_VERSION_CHARS)
        && !req.pairing_code.is_empty()
        && !req.device_public_key.is_empty();
    valid.then_some(req)
}

/// Endpoint 4's body under A2a's device bounds plus the email and password caps (A2b-R7). [pure]
pub fn parse_login_request(body: &[u8]) -> Option<LoginRequest> {
    let req: LoginRequest = serde_json::from_slice(body).ok()?;
    let valid = sized(&req.email, MAX_EMAIL_CHARS)
        && !req.password.is_empty()
        && req.password.len() <= MAX_PASSWORD_BYTES
        && install_id_ok(&req.install_id)
        && matches!(req.platform, 1 | 2)
        && sized(&req.device_name, MAX_DEVICE_NAME_CHARS)
        && sized(&req.app_version, MAX_VERSION_CHARS)
        && !req.device_public_key.is_empty();
    valid.then_some(req)
}

/// Endpoint 5's body: one `o2mr.` token and nothing else (A2b-R7). [pure]
pub fn parse_token_request(body: &[u8]) -> Option<TokenRequest> {
    let req: TokenRequest = serde_json::from_slice(body).ok()?;
    let valid = req.refresh_token.starts_with(REFRESH_PREFIX)
        && req.refresh_token.len() <= MAX_REFRESH_TOKEN_CHARS;
    valid.then_some(req)
}

/// Not blank and at most `max` characters. [pure] [no-fail]
pub(crate) fn sized(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && s.chars().count() <= max
}

/// 1-64 of `[A-Za-z0-9_-]`, so an install id is safe in a path and a queue key. [pure] [no-fail]
fn install_id_ok(install_id: &str) -> bool {
    !install_id.is_empty()
        && install_id.len() <= MAX_INSTALL_ID_CHARS
        && install_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

#[cfg(test)]
mod tests {
    use std::collections::HashSet;

    use super::*;

    const NOW: i64 = 1_000_000_000;

    fn claim(key: &str) -> Claim {
        Claim {
            install_id: "i_1".into(),
            device_name: "Pixel 8".into(),
            os_version: "Android 15".into(),
            platform: 2,
            app_version: "1.0.0".into(),
            device_public_key: key.into(),
        }
    }

    fn row() -> PairingRow {
        PairingRow {
            id: "c_1".into(),
            org_id: "acme".into(),
            code_hash: "h".into(),
            user_email: "ana@o2.ai".into(),
            created_at: NOW - 1,
            expires_at: NOW + CODE_TTL_MICROS,
            claim: None,
            match_number: None,
            approved_at: None,
            burned_at: None,
            spent_at: None,
            spent_by_session: None,
        }
    }

    fn claimed() -> PairingRow {
        PairingRow {
            claim: Some(claim("k1")),
            match_number: Some(42),
            ..row()
        }
    }

    fn approved() -> PairingRow {
        PairingRow {
            approved_at: Some(NOW),
            ..claimed()
        }
    }

    fn spent() -> PairingRow {
        PairingRow {
            spent_at: Some(NOW),
            spent_by_session: Some("s_1".into()),
            ..approved()
        }
    }

    fn burned() -> PairingRow {
        PairingRow {
            burned_at: Some(NOW),
            ..claimed()
        }
    }

    fn expired() -> PairingRow {
        PairingRow {
            expires_at: NOW,
            ..claimed()
        }
    }

    fn pair_body(install_id: &str, extra: &str) -> String {
        format!(
            r#"{{"pairing_code":"c","device_public_key":"k","install_id":"{install_id}",
            "platform":1,"device_name":"iPhone 15","os_version":"iOS 18.1",
            "app_version":"1.0.0"{extra}}}"#
        )
    }

    #[test]
    fn test_state_follows_the_codes_columns() {
        for (row, want) in [
            (row(), PairingState::Waiting),
            (claimed(), PairingState::PendingApproval),
            (approved(), PairingState::Approved),
            (spent(), PairingState::Spent),
            (burned(), PairingState::Burned),
            (expired(), PairingState::Expired),
            (
                PairingRow {
                    expires_at: NOW,
                    ..spent()
                },
                PairingState::Expired,
            ),
            (
                PairingRow {
                    expires_at: NOW,
                    ..burned()
                },
                PairingState::Burned,
            ),
        ] {
            assert_eq!(state(&row, NOW), want, "{row:?}");
        }
    }

    /// A2a-R4, A2a-R6: one claim key per code; another key burns before approval, else 410.
    #[test]
    fn test_claim_decision_table() {
        use ClaimDecision::*;
        use PairingState as S;
        for (state, claim_key, want_same, want_other) in [
            (S::Waiting, None, Store, Store),
            (S::PendingApproval, Some("k1"), Repeat, Burn),
            (S::Approved, Some("k1"), PickUp, Unusable),
            (S::Spent, Some("k1"), PickUp, Unusable),
            (S::Burned, Some("k1"), Unusable, Unusable),
            (S::Expired, Some("k1"), Unusable, Unusable),
            (S::Expired, None, Unusable, Unusable),
        ] {
            assert_eq!(
                claim_decision(state, claim_key, "k1"),
                want_same,
                "{state:?}"
            );
            assert_eq!(
                claim_decision(state, claim_key, "k2"),
                want_other,
                "{state:?}"
            );
        }
    }

    /// A2a-R5: only the creator in the code's org, once, on a claimed code, with the number.
    #[test]
    fn test_approve_decision_table() {
        use ApproveDecision::*;
        use PairingState as S;
        let owner = "ana@o2.ai";
        for (state, caller, path_org, typed, want) in [
            (S::PendingApproval, "ANA@o2.ai", "acme", 42, Approve),
            (S::PendingApproval, owner, "acme", 24, WrongNumber),
            (S::PendingApproval, "bo@o2.ai", "acme", 42, NotFound),
            (S::PendingApproval, owner, "beta", 42, NotFound),
            (S::Waiting, owner, "acme", 42, NotClaimed),
            (S::Approved, owner, "acme", 42, AlreadyApproved),
            (S::Spent, owner, "acme", 42, AlreadyApproved),
            (S::Burned, owner, "acme", 42, Burned),
            (S::Expired, owner, "acme", 42, Expired),
            (S::Expired, "bo@o2.ai", "acme", 42, NotFound),
        ] {
            assert_eq!(
                approve_decision(state, owner, caller, "acme", path_org, Some(42), typed),
                want,
                "{state:?} {caller} {path_org} {typed}"
            );
        }
    }

    /// A2a-R3: the web sees the phone once claimed and never the number, in any state.
    #[test]
    fn test_web_status_never_carries_the_match_number() {
        let late_spent = PairingRow {
            expires_at: NOW,
            ..spent()
        };
        for (row, want, device) in [
            (row(), WebStatus::Waiting, None),
            (claimed(), WebStatus::PendingApproval, Some("Pixel 8")),
            (approved(), WebStatus::Approved, Some("Pixel 8")),
            (spent(), WebStatus::Approved, Some("Pixel 8")),
            (late_spent, WebStatus::Approved, Some("Pixel 8")),
            (burned(), WebStatus::Burned, Some("Pixel 8")),
            (expired(), WebStatus::Expired, Some("Pixel 8")),
        ] {
            let view = web_status(&row, NOW);
            assert_eq!(view.status, want, "{row:?}");
            assert_eq!(view.device_name.as_deref(), device);
            let json = serde_json::to_string(&view).unwrap();
            assert!(
                !json.contains("match_number") && !json.contains("42"),
                "{json}"
            );
        }
        let json = serde_json::to_value(web_status(&claimed(), NOW)).unwrap();
        assert_eq!(
            json,
            serde_json::json!({
                "status": "pending_approval",
                "device_name": "Pixel 8",
                "os_version": "Android 15",
            })
        );
    }

    #[test]
    fn test_qr_payload_drops_the_scheme_and_keeps_the_base_path() {
        for (server, want) in [
            (
                "https://observe.acme.io",
                "O2PAIR1 b2JzZXJ2ZS5hY21lLmlv abc",
            ),
            (
                "https://observe.acme.io/o2/",
                "O2PAIR1 b2JzZXJ2ZS5hY21lLmlvL28y abc",
            ),
            ("http://localhost:5080", "O2PAIR1 bG9jYWxob3N0OjUwODA abc"),
        ] {
            let payload = qr_payload(server, "abc");
            assert_eq!(payload, want);
            // P1-R1: nothing a link detector could read as a URL or a domain.
            assert!(!payload.contains([':', '/', '.', '#']), "{payload}");
        }
    }

    /// A2a-R8: 32 random bytes behind an exact prefix, and the two prefixes never collide.
    #[test]
    fn test_tokens_have_their_prefix_and_256_bits() {
        let mut seen = HashSet::new();
        for i in 0..1000u32 {
            let mut bytes = [0u8; TOKEN_BYTES];
            bytes[..4].copy_from_slice(&i.to_be_bytes());
            let token = format_token(ACCESS_PREFIX, &bytes);
            let raw = URL_SAFE_NO_PAD
                .decode(token.strip_prefix(ACCESS_PREFIX).unwrap())
                .unwrap();
            assert_eq!(raw.len(), TOKEN_BYTES);
            assert!(seen.insert(token));
        }
        let refresh = format_token(REFRESH_PREFIX, &[0u8; TOKEN_BYTES]);
        assert!(refresh.starts_with("o2mr.") && !refresh.starts_with(ACCESS_PREFIX));
        assert_eq!(
            format_token(ACCESS_PREFIX, &[0u8; TOKEN_BYTES]).len(),
            "o2m.".len() + 43
        );
    }

    /// Q4: every draw is two digits; Q7: secrets carry their prefix and the asked-for bytes.
    #[test]
    fn test_draws_stay_in_range_and_secrets_are_fresh() {
        let draws: HashSet<i16> = (0..2000).map(|_| draw_match_number()).collect();
        assert!(draws.iter().all(|n| (10..=99).contains(n)), "{draws:?}");
        assert!(draws.len() > 80, "uniform over 90 values: {}", draws.len());
        let code = new_secret("", CODE_BYTES);
        assert_eq!(URL_SAFE_NO_PAD.decode(&code).unwrap().len(), 16);
        let tokens: HashSet<String> = (0..1000)
            .map(|_| new_secret(ACCESS_PREFIX, TOKEN_BYTES))
            .collect();
        assert_eq!(tokens.len(), 1000);
    }

    #[test]
    fn test_hash_secret_is_hex_sha256() {
        assert_eq!(
            hash_secret(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

    /// A2a-R6, A2a-R8: the session holds only hashes, an hour of access and 90 days of refresh.
    #[test]
    fn test_an_issued_session_holds_hashes_and_its_lifetimes() {
        let device = SessionDevice::from(&claim("k1"));
        let s = MobileSession::issue("s_1", "Ana@o2.ai", &device, "o2m.a", "o2mr.r", NOW);
        assert_eq!(s.user_email, "ana@o2.ai");
        assert_eq!(s.access_hash, hash_secret("o2m.a"));
        assert_eq!(s.refresh_hash, hash_secret("o2mr.r"));
        assert_ne!(s.access_hash, s.refresh_hash);
        assert_eq!(s.access_expires_at, NOW + 3_600_000_000);
        assert_eq!(s.refresh_expires_at, NOW + REFRESH_TTL_MICROS);
        assert_eq!(s.device_public_key, "k1");
        assert_eq!(s.prev_refresh_hash, None);
        assert!(s.access_live(NOW));
        assert!(!s.access_live(s.access_expires_at));
        let revoked = MobileSession {
            revoked_at: Some(NOW),
            ..s
        };
        assert!(!revoked.access_live(NOW));
    }

    /// A2a-R9: unknown fields, bad sizes, a bad install id and an unknown platform are refused.
    #[test]
    fn test_parse_pair_request_bounds_every_field() {
        let long = |n: usize| "x".repeat(n);
        assert!(parse_pair_request(pair_body("i_1-A", "").as_bytes()).is_some());
        for (body, why) in [
            (pair_body("i_1", r#","extra":1"#), "unknown field"),
            (pair_body("i/1", ""), "install id character"),
            (pair_body(&long(65), ""), "install id length"),
            (pair_body("", ""), "empty install id"),
            (
                pair_body("i_1", "").replace("\"platform\":1", "\"platform\":3"),
                "platform",
            ),
            (
                pair_body("i_1", "").replace("iPhone 15", &long(65)),
                "device name",
            ),
            (
                pair_body("i_1", "").replace("iOS 18.1", &long(33)),
                "os version",
            ),
            (
                pair_body("i_1", "").replace("1.0.0", &long(33)),
                "app version",
            ),
            ("not json".to_string(), "json"),
        ] {
            assert!(parse_pair_request(body.as_bytes()).is_none(), "{why}");
        }
        assert!(parse_pair_request(pair_body(&long(64), "").as_bytes()).is_some());
    }

    fn login_body(extra: &str) -> String {
        format!(
            r#"{{"email":"ana@o2.ai","password":"pw","device_public_key":"k","install_id":"i_1",
            "platform":2,"device_name":"Pixel 8","app_version":"1.0.0"{extra}}}"#
        )
    }

    fn live_session() -> MobileSession {
        MobileSession {
            prev_refresh_hash: Some("p".into()),
            ..MobileSession::issue(
                "s_1",
                "ana@o2.ai",
                &SessionDevice::from(&claim("k1")),
                "o2m.a",
                "o2mr.r",
                NOW,
            )
        }
    }

    /// A2b-R3: the current token rotates, the held previous retries, anything else is refused.
    #[test]
    fn test_refresh_decision_table() {
        use RefreshDecision::*;
        let live = live_session();
        let current = hash_secret("o2mr.r");
        let ended = live.refresh_expires_at;
        let revoked = MobileSession {
            revoked_at: Some(NOW),
            ..live.clone()
        };
        let no_prev = MobileSession {
            prev_refresh_hash: None,
            ..live.clone()
        };
        for (session, presented, now, want, why) in [
            (&live, current.as_str(), NOW, Rotate, "current"),
            (&live, "p", NOW, RetryPrevious, "previous while held"),
            (&live, "other", NOW, Refused, "unknown"),
            (&no_prev, "p", NOW, Refused, "previous after first use"),
            (
                &no_prev,
                "",
                NOW,
                Refused,
                "empty never matches a cleared previous",
            ),
            (
                &live,
                current.as_str(),
                ended,
                Refused,
                "current past expiry",
            ),
            (&live, "p", ended, Refused, "previous past expiry"),
            (
                &revoked,
                current.as_str(),
                NOW,
                Refused,
                "current on a revoked session",
            ),
            (&revoked, "p", NOW, Refused, "previous on a revoked session"),
        ] {
            assert_eq!(refresh_decision(session, presented, now), want, "{why}");
        }
    }

    /// A2b-R3, A2b-R4: a rotation keeps the replaced token as previous and slides the expiry.
    #[test]
    fn test_a_rotation_stores_prev_and_slides_the_refresh_expiry() {
        let s = live_session();
        let later = NOW + 1_000;
        let r = s
            .rotated(RefreshDecision::Rotate, "o2m.b", "o2mr.b", later)
            .unwrap();
        assert_eq!(
            r.prev_refresh_hash.as_deref(),
            Some(s.refresh_hash.as_str())
        );
        assert_eq!(r.refresh_hash, hash_secret("o2mr.b"));
        assert_eq!(r.access_hash, hash_secret("o2m.b"));
        assert_eq!(r.access_expires_at, later + ACCESS_TTL_SECS * 1_000_000);
        assert_eq!(r.refresh_expires_at, later + REFRESH_TTL_MICROS);
        assert_eq!(r.last_used_at, Some(later));
        assert_eq!(
            (r.id.as_str(), r.device_public_key.as_str(), r.created_at),
            (s.id.as_str(), s.device_public_key.as_str(), s.created_at)
        );

        let again = r
            .rotated(RefreshDecision::RetryPrevious, "o2m.c", "o2mr.c", later + 1)
            .unwrap();
        assert_eq!(again.prev_refresh_hash, r.prev_refresh_hash);
        assert_eq!(again.refresh_hash, hash_secret("o2mr.c"));
        assert!(
            s.rotated(RefreshDecision::Refused, "o2m.d", "o2mr.d", later)
                .is_none()
        );
    }

    /// A2b-R7: endpoint 4 bounds every field; `os_version` is not asked (A2b-R6).
    #[test]
    fn test_parse_login_request_bounds_every_field() {
        let long = |n: usize| "x".repeat(n);
        assert!(parse_login_request(login_body("").as_bytes()).is_some());
        let max_email = format!("{}@o2.ai", long(254 - "@o2.ai".len()));
        let max_password = format!("\"{}\"", long(MAX_PASSWORD_BYTES));
        assert!(
            parse_login_request(login_body("").replace("ana@o2.ai", &max_email).as_bytes())
                .is_some()
        );
        assert!(
            parse_login_request(login_body("").replace("\"pw\"", &max_password).as_bytes())
                .is_some()
        );
        for (body, why) in [
            (
                login_body(r#","os_version":"15""#),
                "os_version is not asked",
            ),
            (login_body(r#","extra":1"#), "unknown field"),
            (
                login_body("").replace("ana@o2.ai", &format!("x{max_email}")),
                "email length",
            ),
            (
                login_body("").replace("\"pw\"", &format!("\"{}\"", long(MAX_PASSWORD_BYTES + 1))),
                "password length",
            ),
            (login_body("").replace("\"pw\"", "\"\""), "empty password"),
            (login_body("").replace("ana@o2.ai", " "), "blank email"),
            (login_body("").replace("i_1", "i/1"), "install id"),
            (
                login_body("").replace("\"platform\":2", "\"platform\":3"),
                "platform",
            ),
            (login_body("").replace("Pixel 8", &long(65)), "device name"),
            (login_body("").replace("1.0.0", &long(33)), "app version"),
            (
                login_body("").replace("\"device_public_key\":\"k\"", "\"device_public_key\":\"\""),
                "empty key",
            ),
            ("not json".to_string(), "json"),
        ] {
            assert!(parse_login_request(body.as_bytes()).is_none(), "{why}");
        }
    }

    /// A2b-R6: the password never reaches a log line through `Debug`.
    #[test]
    fn test_login_and_token_requests_never_print_their_secrets() {
        let login = parse_login_request(
            login_body("")
                .replace("\"pw\"", "\"hunter2-secret\"")
                .as_bytes(),
        )
        .unwrap();
        assert!(!format!("{login:?}").contains("hunter2-secret"));
        let token = parse_token_request(br#"{"refresh_token":"o2mr.secret"}"#).unwrap();
        assert!(!format!("{token:?}").contains("o2mr.secret"));
    }

    /// A2b-R7: endpoint 5 takes one refresh token and nothing else.
    #[test]
    fn test_parse_token_request_takes_only_a_refresh_token() {
        let ok = parse_token_request(br#"{"refresh_token":"o2mr.abc"}"#).unwrap();
        assert_eq!(ok.refresh_token, "o2mr.abc");
        let long = format!(r#"{{"refresh_token":"o2mr.{}"}}"#, "a".repeat(200));
        for (body, why) in [
            (r#"{"refresh_token":"o2mr.abc","extra":1}"#, "unknown field"),
            (r#"{"refresh_token":""}"#, "empty"),
            (r#"{"refresh_token":"o2m.abc"}"#, "an access token"),
            (r#"{}"#, "missing"),
            (long.as_str(), "length"),
        ] {
            assert!(parse_token_request(body.as_bytes()).is_none(), "{why}");
        }
    }

    /// A2b-R6: a login names its device the way a pairing claim does.
    #[test]
    fn test_a_session_device_comes_from_a_claim_or_a_login() {
        let from_claim = SessionDevice::from(&claim("k1"));
        let login = parse_login_request(
            login_body("")
                .replace(
                    "\"device_public_key\":\"k\"",
                    "\"device_public_key\":\"k1\"",
                )
                .as_bytes(),
        )
        .unwrap();
        assert_eq!(SessionDevice::from(&login), from_claim);
    }

    /// A8-R4: a live session ending within 14 days is reminded once per expiry.
    #[test]
    fn test_reminder_due_table() {
        let day = 24 * 60 * 60 * 1_000_000;
        let ends = |in_days: i64| MobileSession {
            refresh_expires_at: NOW + in_days * day,
            ..live_session()
        };
        let revoked = MobileSession {
            revoked_at: Some(NOW - 1),
            ..ends(3)
        };
        let expired = MobileSession {
            refresh_expires_at: NOW,
            ..live_session()
        };
        let in_3 = ends(3).refresh_expires_at;
        for (session, reminded_for, want, why) in [
            (ends(3), None, true, "ends in 3 days, never reminded"),
            (ends(14), None, true, "ends in exactly 14 days"),
            (ends(15), None, false, "ends in 15 days"),
            (ends(3), Some(in_3), false, "this expiry already reminded"),
            (
                ends(3),
                Some(in_3 - day),
                true,
                "an earlier expiry reminded",
            ),
            (revoked, None, false, "revoked"),
            (expired, None, false, "expired at now"),
        ] {
            assert_eq!(reminder_due(&session, reminded_for, NOW), want, "{why}");
        }
    }

    #[test]
    fn test_a_proof_error_body_names_the_failure_and_skew_carries_server_time() {
        assert_eq!(
            serde_json::to_value(ProofError::Invalid.body(7)).unwrap(),
            serde_json::json!({"error": "proof_invalid"})
        );
        assert_eq!(
            serde_json::to_value(ProofError::ClockSkew.body(7)).unwrap(),
            serde_json::json!({"error": "proof_clock_skew", "server_time": 7})
        );
    }
}
