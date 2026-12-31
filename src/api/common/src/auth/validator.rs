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

use axum::{
    body::Body,
    extract::Request,
    http::{HeaderMap, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use config::{
    DEFAULT_ORG, get_config,
    meta::user::{DBUser, User, UserRole, UserType},
    utils::{base64, str::constant_time_eq},
};
use db::{self, user::is_root_user};
use infra::table::{
    entity::synthetics_jobs::{Column, Entity, Model},
    synthetics_jobs::{LEASE_TOKEN_PREFIX, LeaseIssuer},
    synthetics_probe_tokens::token_sha256,
};
#[cfg(feature = "enterprise")]
use o2_dex::config::get_config as get_dex_config;
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::{
    password_policy::lockout::{self, LoginAttemptOutcome},
    support_session::{SUPPORT_SESSION_PREFIX, live_root_session},
};
#[cfg(feature = "enterprise")]
pub use openobserve_core::auth::get_user_email_from_auth_str;
pub use openobserve_core::authz::{check_permissions, list_objects_for_user};
use openobserve_core::{
    auth::{
        AuthExtractor, SESSION_AUTH_MARKER, get_hash, get_user_details,
        is_license_path_without_org, org_from_path, routed_path, try_get_hash,
    },
    authz::{
        try_check_permissions,
        unavailable::{self, AuthzUnavailable},
    },
    session::NATIVE_SESSION_PREFIX,
    users,
};
use sea_orm::{ColumnTrait, EntityTrait, QueryFilter};

use crate::common::{
    infra::config::ORG_INGESTION_TOKENS,
    meta::{
        ingestion_routes,
        user::{TokenValidationResponse, TokenValidationResponseBuilder, get_default_user_role},
    },
    utils::redirect_response::RedirectResponseBuilder,
};

pub const PKCE_STATE_ORG: &str = "o2_pkce_state";
pub const ACCESS_TOKEN: &str = "access_token";
const MCP_OAUTH_REQUIRED: &str = "Connect this app with OAuth: sign in through your browser instead of using a password or token.";
pub const REFRESH_TOKEN: &str = "refresh_token";
pub const ID_TOKEN_HEADER: &str = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9";
/// Extracted request data that can be safely passed across await points
/// This is Send + Sync because all fields are Send + Sync
#[derive(Clone)]
pub struct RequestData {
    pub uri: Uri,
    pub method: Method,
    pub headers: HeaderMap,
    /// The route template axum matched (`MatchedPath`); ingestion is classified by it.
    pub route: Option<String>,
}

pub struct AuthenticatedLease {
    pub org: String,
    pub job_id: String,
    pub attempt: i32,
    pub lease_sha256: String,
}

impl std::fmt::Debug for AuthenticatedLease {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AuthenticatedLease")
            .field("org", &self.org)
            .field("job_id", &self.job_id)
            .field("attempt", &self.attempt)
            .finish_non_exhaustive()
    }
}

/// Error type for auth validation
#[derive(Debug)]
pub enum AuthError {
    Unauthorized(String),
    Forbidden(String),
    /// A valid credential whose role was refused; `Forbidden` also means a failed credential.
    RoleRefused {
        user_email: String,
        message: String,
        /// The app session an `o2m.` token resolved to; taken from the token, before its proof.
        mobile: Option<super::mobile::MobileCaller>,
    },
    NotFound(String),
    /// Refused by the failed-login lockout rather than by the credential itself. Only the seconds
    /// left are disclosed: the thresholds behind them stay admin-only, since a brute-forcer who
    /// learns them knows exactly how to pace attempts underneath.
    Locked {
        retry_after_secs: i64,
    },
    /// The credential could not be checked because a store it needs is down; the client may retry.
    Unavailable(String),
    /// A valid MCP OAuth token for an org whose admin turned MCP off.
    McpDisabled,
    /// OpenFGA could not answer the route's permission Check; audited as an outage, not a refusal.
    AuthzUnavailable {
        user_email: Option<String>,
        error: AuthzUnavailable,
    },
}

impl AuthError {
    /// Logs and counts the outage, as every 503 site does, before it reaches the client.
    pub fn authz_unavailable(user_email: Option<String>, err: AuthzUnavailable) -> Self {
        Self::AuthzUnavailable {
            user_email,
            error: unavailable::unavailable(unavailable::SITE_ROUTE_AUTH, err),
        }
    }
}

impl std::fmt::Display for AuthError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            AuthError::Unauthorized(msg) => write!(f, "Unauthorized: {}", msg),
            AuthError::Forbidden(msg) | AuthError::RoleRefused { message: msg, .. } => {
                write!(f, "Forbidden: {}", msg)
            }
            AuthError::NotFound(msg) => write!(f, "NotFound: {}", msg),
            AuthError::Locked { retry_after_secs } => {
                write!(f, "Locked: {}", lockout_message(*retry_after_secs))
            }
            AuthError::Unavailable(msg) => write!(f, "Unavailable: {}", msg),
            AuthError::McpDisabled => write!(f, "Forbidden: mcp_disabled"),
            AuthError::AuthzUnavailable { error, .. } => write!(f, "Unavailable: {error}"),
        }
    }
}

impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        match self {
            AuthError::Unauthorized(msg) => {
                #[cfg(feature = "enterprise")]
                let auth_server_uri = {
                    let dex_config = get_dex_config();
                    if dex_config.dex_enabled {
                        dex_config.dex_url.clone()
                    } else {
                        String::new()
                    }
                };
                #[cfg(not(feature = "enterprise"))]
                let auth_server_uri = String::new();

                let www_authenticate = if !auth_server_uri.is_empty() {
                    format!(r#"Bearer as_uri="{auth_server_uri}""#)
                } else {
                    r#"Bearer realm="openobserve""#.to_string()
                };

                Response::builder()
                    .status(StatusCode::UNAUTHORIZED)
                    .header("WWW-Authenticate", www_authenticate)
                    .body(Body::from(msg))
                    .unwrap()
            }
            AuthError::Forbidden(msg) | AuthError::RoleRefused { message: msg, .. } => {
                (StatusCode::FORBIDDEN, msg).into_response()
            }
            AuthError::NotFound(msg) => (StatusCode::NOT_FOUND, msg).into_response(),
            // 429 rather than 423: `Retry-After` is canonical on it, and clients and proxies
            // already know to back off rather than retry immediately.
            AuthError::Locked { retry_after_secs } => Response::builder()
                .status(StatusCode::TOO_MANY_REQUESTS)
                .header(header::RETRY_AFTER, retry_after_secs)
                .body(Body::from(lockout_message(retry_after_secs)))
                .unwrap(),
            AuthError::Unavailable(msg) => (StatusCode::SERVICE_UNAVAILABLE, msg).into_response(),
            AuthError::McpDisabled => (
                StatusCode::FORBIDDEN,
                axum::Json(serde_json::json!({
                    "error": "mcp_disabled",
                    "error_description": "MCP access is turned off for this organization.",
                })),
            )
                .into_response(),
            AuthError::AuthzUnavailable { error, .. } => {
                unavailable::authz_unavailable_response(error)
            }
        }
    }
}

/// The plain-English rejection for a locked account.
///
/// Carries the seconds rather than a rendered duration: the console composes its own localized
/// sentence from `lockout_retry_after_secs`, and this is what everything else sees.
pub fn lockout_message(retry_after_secs: i64) -> String {
    format!("Too many failed login attempts, please try again in {retry_after_secs} seconds")
}

/// Result of auth validation - contains user info and modified request
pub struct AuthValidationResult {
    pub user_email: String,
    pub user_role: Option<UserRole>,
    pub is_internal_user: bool,
    /// Name of the org ingestion token the request authenticated with.
    pub token_name: Option<String>,
    pub delegation: Option<super::delegation::DelegatedCaller>,
    /// Set only for an MCP OAuth access token that passed the grant check.
    pub mcp: Option<openobserve_core::mcp_oauth::McpCaller>,
    /// Set only for an admitted `o2m.` token; `auth_middleware` checks its proof (A2b-R2).
    pub mobile: Option<super::mobile::MobileAuth>,
}

/// What a password comparison decided, once the lockout policy has had its say.
///
/// `Locked` is distinct from `Mismatch` because the two owe the caller different answers: one is
/// "that is not your password", the other is "stop asking for now".
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PasswordCheck {
    Matched,
    Mismatch,
    #[cfg(feature = "enterprise")]
    Locked {
        retry_after_secs: i64,
    },
}

impl PasswordCheck {
    fn from_comparison(matched: bool) -> Self {
        if matched {
            PasswordCheck::Matched
        } else {
            PasswordCheck::Mismatch
        }
    }
}

/// Helper function to build a successful token validation response
fn build_token_validation_response(user: &User) -> TokenValidationResponse {
    TokenValidationResponse {
        is_valid: true,
        user_email: user.email.clone(),
        is_internal_user: !user.is_external,
        user_role: Some(user.role.clone()),
        user_name: user.first_name.clone(),
        family_name: user.last_name.clone(),
        given_name: user.first_name.clone(),
    }
}

pub async fn validator(
    req_data: &RequestData,
    user_id: &str,
    password: &str,
    auth_info: &AuthExtractor,
    path_prefix: &str,
    from_session: bool,
) -> Result<AuthValidationResult, AuthError> {
    let uri_path = req_data.uri.path();
    let path = routed_path(uri_path.strip_prefix(path_prefix).unwrap_or(uri_path));
    // from_session, NOT auth_info.bypass_check: a route that bypasses the
    // permission check must still enforce the allow_static_token policy.
    match validate_credentials(
        user_id,
        password.trim(),
        path,
        req_data.route.as_deref(),
        &req_data.method,
        from_session,
    )
    .await
    {
        Ok(res) => authorize_validated(req_data, user_id, password, auth_info, path, res).await,
        Err(err) => {
            log::debug!("Token Validation Error: {err:#?}");
            Err(err)
        }
    }
}

/// A native session is a password sign-in the server remembers, so it runs the password checks
/// without the password; unlike Basic auth, it refuses root while native login is off.
pub async fn validate_native_session(
    user_id: &str,
    path: &str,
) -> Result<TokenValidationResponse, AuthError> {
    let path = path.strip_prefix('/').unwrap_or(path);
    let path_columns = request_path_columns(path);
    let Some(user) = lookup_session_user(user_id, path, &path_columns).await else {
        return Ok(TokenValidationResponse::default());
    };
    #[cfg(feature = "enterprise")]
    if blocked_external(&user).await {
        return Ok(TokenValidationResponse::default());
    }
    if user.role.is_service_account() || user.is_external || native_login_refused(user_id, &user) {
        return Ok(TokenValidationResponse::default());
    }
    user_route_response(user, user_id, path)
}

async fn native_session_validator(
    req_data: &RequestData,
    user_id: &str,
    auth_info: &AuthExtractor,
    path_prefix: &str,
) -> Result<AuthValidationResult, AuthError> {
    let uri_path = req_data.uri.path();
    let path = routed_path(uri_path.strip_prefix(path_prefix).unwrap_or(uri_path));
    let res = validate_native_session(user_id, path).await?;
    authorize_validated(req_data, user_id, "", auth_info, path, res).await
}

/// A root session acts as root, so the switches that refuse root's own password do not apply.
#[cfg(feature = "enterprise")]
async fn support_session_validator(
    req_data: &RequestData,
    auth_info: &AuthExtractor,
    path_prefix: &str,
) -> Result<AuthValidationResult, AuthError> {
    let root = get_config().auth.root_user_email.clone();
    let uri_path = req_data.uri.path();
    let path = routed_path(uri_path.strip_prefix(path_prefix).unwrap_or(uri_path));
    let path_columns = request_path_columns(path);
    let res = match lookup_session_user(&root, path, &path_columns).await {
        Some(user) => user_route_response(user, &root, path)?,
        None => TokenValidationResponse::default(),
    };
    authorize_validated(req_data, &root, "", auth_info, path, res).await
}

/// The org and permission checks every credential faces once it has proven who the caller is.
async fn authorize_validated(
    req_data: &RequestData,
    user_id: &str,
    password: &str,
    auth_info: &AuthExtractor,
    path: &str,
    res: TokenValidationResponse,
) -> Result<AuthValidationResult, AuthError> {
    if res.is_valid {
        // Check and create organization if needed
        check_and_create_org(user_id, &req_data.method, path, req_data.route.as_deref()).await?;

        #[cfg(feature = "enterprise")]
        let path = path.to_owned();

        #[cfg(feature = "enterprise")]
        if let Some(role) = &res.user_role
            && role.eq(&UserRole::Viewer)
            && req_data.method.eq(&Method::PUT)
            && path.ends_with(&format!("users/{}", res.user_email))
        {
            // Viewer should be able to update its own details
            return Ok(AuthValidationResult {
                user_email: res.user_email,
                user_role: res.user_role,
                is_internal_user: res.is_internal_user,
                token_name: None,
                mcp: None,
                delegation: None,
                mobile: None,
            });
        }

        let answer = if auth_info.bypass_check {
            Ok(true)
        } else {
            try_check_permissions(
                &res.user_email,
                auth_info.clone(),
                res.user_role.clone().unwrap_or(get_default_user_role()),
                !res.is_internal_user,
            )
            .await
        };
        match answer {
            Ok(true) => {
                let token_name = password
                    .trim()
                    .starts_with(infra::table::org_ingestion_tokens::ORG_INGESTION_TOKEN_PREFIX)
                    .then_some(res.user_name);
                Ok(AuthValidationResult {
                    user_email: res.user_email,
                    user_role: res.user_role,
                    is_internal_user: res.is_internal_user,
                    token_name,
                    mcp: None,
                    delegation: None,
                    mobile: None,
                })
            }
            Ok(false) => Err(AuthError::RoleRefused {
                user_email: res.user_email,
                message: "Unauthorized Access".to_string(),
                mobile: None,
            }),
            Err(err) => Err(AuthError::authz_unavailable(Some(res.user_email), err)),
        }
    } else {
        Err(AuthError::Unauthorized("Unauthorized Access".to_string()))
    }
}

/// `validate_token` validates the endpoints which are token only.
/// This includes endpoints like `rum` etc.
///
/// ### Args:
/// - token: The token to validate
pub async fn validate_token(token: &str, org_id: &str) -> Result<(), AuthError> {
    match users::get_user_by_token(org_id, token).await {
        Some(_user) => Ok(()),
        None => Err(AuthError::Forbidden(
            "User associated with this token not found".to_string(),
        )),
    }
}

/// Keep lease token parsing in one place so the super-cluster form can use the same entry point.
pub fn parse_lease_token(token: &str) -> Option<&str> {
    let (job_id, secret) = token.strip_prefix(LEASE_TOKEN_PREFIX)?.split_once('.')?;
    (!job_id.is_empty()
        && job_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        && secret.len() == 43
        && secret.bytes().all(|b| b.is_ascii_alphanumeric()))
    .then_some(job_id)
}

pub async fn authenticate_lease(path_org: &str, token: &str) -> Option<AuthenticatedLease> {
    let job_id = parse_lease_token(token)?;
    let conn = infra::db::get_orm_client_rw().await;
    let row = Entity::find()
        .filter(Column::Id.eq(job_id))
        .filter(Column::OrgId.eq(path_org))
        .one(conn)
        .await
        .inspect_err(|e| log::error!("[synthetics] lease auth job_id={job_id}: {e}"))
        .ok()??;
    lease_from_row(&row, token, path_org, chrono::Utc::now().timestamp_micros())
}

/// System-wide domain-management blocklist check.
///
/// Denies **external SSO identities** (users AND SSO/token service accounts) that are on the
/// blocklist — covering UI/API session tokens, external static tokens, and passcode ingestion. The
/// `is_external` short-circuit means native/internal principals (incl. root, which is internal)
/// skip the cache lookup entirely. Kept as one helper so the validator call sites stay identical.
#[cfg(feature = "enterprise")]
pub(crate) async fn blocked_external(user: &config::meta::user::User) -> bool {
    use o2_enterprise::enterprise::domain_management::{self, meta::AccessDecision};
    user.is_external
        && matches!(
            domain_management::evaluate_cached(&user.email).await,
            AccessDecision::Deny
        )
}

/// A non-member may be looked up here: license routes name no org, password_complexity ignores it.
fn is_org_agnostic_path(path: &str) -> bool {
    if is_license_path_without_org(&path.split('/').collect::<Vec<_>>()) {
        return true;
    }
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    matches!(segments.as_slice(), [_org, "password_complexity"])
}

/// GHSA-29xv-5rx7-5q7v: matching only the last segment let `/{org}/kv/organizations` skip the org.
fn is_top_level_org_route(path_columns: &[&str]) -> bool {
    matches!(path_columns, ["organizations"])
}

fn lease_from_row(
    row: &Model,
    token: &str,
    path_org: &str,
    now_us: i64,
) -> Option<AuthenticatedLease> {
    if row.org_id != path_org
        || row.id != parse_lease_token(token)?
        || row.status != 1
        || row.lease_expires_at? <= now_us
        || row.lease_issuer.as_deref() != Some(LeaseIssuer::Dispatcher.as_str())
    {
        return None;
    }
    let lease_sha256 = token_sha256(token);
    let stored_hash = row.lease_token_sha256.as_deref()?;
    constant_time_eq(lease_sha256.as_bytes(), stored_hash.as_bytes()).then(|| AuthenticatedLease {
        org: row.org_id.clone(),
        job_id: row.id.clone(),
        attempt: row.dispatch_attempts,
        lease_sha256,
    })
}

fn is_lease_route(method: &Method, path_columns: &[&str]) -> bool {
    method == Method::POST
        && matches!(
            path_columns,
            [
                _,
                "synthetics",
                "jobs",
                "resolve" | "ack" | "artifact-urls" | "upload"
            ]
        )
}

/// Compare a password under the lockout policy, recording the attempt.
///
/// `compare` is whatever "this credential matches" means at the call site, and it runs only once
/// the lockout check has passed: an attacker is then rejected without the Argon2 work they were
/// trying to buy, and a locked account rejects in the same time whatever the candidate.
///
/// Root is exempt unless `apply_to_root` says otherwise: it is the one account with no recovery
/// path from inside the product, and anyone who knows its address can deny it access without ever
/// guessing the password. External users are out of scope because their credentials are verified
/// elsewhere, whatever the policy says.
///
/// A lockout is reported as itself rather than as a mismatch, so the caller can tell the user how
/// long to wait. Only the remaining seconds are disclosed — never the thresholds behind them.
async fn enforce_lockout_and_compare_password<F>(
    user_email: &str,
    is_internal: bool,
    compare: F,
) -> PasswordCheck
where
    F: FnOnce() -> bool,
{
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (user_email, is_internal);
        PasswordCheck::from_comparison(compare())
    }
    #[cfg(feature = "enterprise")]
    {
        let policy = db::password_policy::get_effective_policy().await;
        let lockout = policy.lockout;
        let root_exempt = is_root_user(user_email) && !policy.apply_to_root;
        if !lockout.is_enabled() || !is_internal || root_exempt {
            return PasswordCheck::from_comparison(compare());
        }

        match lockout::check_lockout(user_email, &lockout).await {
            LoginAttemptOutcome::Locked { retry_after_secs } => {
                log::warn!(
                    "Rejected a login for locked-out account {user_email}, {retry_after_secs}s remaining"
                );
                PasswordCheck::Locked { retry_after_secs }
            }
            outcome => {
                if !compare() {
                    // The failure that trips the lock reports it immediately, rather than leaving
                    // the user to discover it on an attempt they have no reason to expect to fail.
                    return match lockout::record_failed_attempt(user_email, &lockout).await {
                        LoginAttemptOutcome::Locked { retry_after_secs } => {
                            PasswordCheck::Locked { retry_after_secs }
                        }
                        _ => PasswordCheck::Mismatch,
                    };
                }
                // Only a user with failures needs the write; the steady state stays read-only.
                if outcome == LoginAttemptOutcome::AllowedWithFailures
                    && let Err(e) = lockout::record_successful_login(user_email).await
                {
                    log::error!("{e}");
                }
                PasswordCheck::Matched
            }
        }
    }
}

#[cfg(feature = "enterprise")]
async fn fleet_token_response(
    user_id: &str,
    token: &str,
    path_org: Option<&str>,
    method: &Method,
    path: &str,
    route: Option<&str>,
) -> TokenValidationResponse {
    let fleet_enabled = openobserve_core::fleet::enabled();
    fleet_token_response_with(fleet_enabled, user_id, token, path_org, method, path, route).await
}

#[cfg(not(feature = "enterprise"))]
async fn fleet_token_response(
    _user_id: &str,
    _token: &str,
    _path_org: Option<&str>,
    _method: &Method,
    _path: &str,
    _route: Option<&str>,
) -> TokenValidationResponse {
    TokenValidationResponse::default()
}

#[cfg(feature = "enterprise")]
async fn fleet_token_response_with(
    fleet_enabled: bool,
    user_id: &str,
    token: &str,
    path_org: Option<&str>,
    method: &Method,
    path: &str,
    route: Option<&str>,
) -> TokenValidationResponse {
    use o2_enterprise::enterprise::fleet::enrollment::ENROLLMENT;

    let ingestion_write = ingestion_routes::is_ingestion_write(method, path, route);
    match ENROLLMENT
        .accept(fleet_enabled, ingestion_write, token, path_org)
        .await
    {
        Some(t) => TokenValidationResponse {
            is_valid: true,
            user_email: user_id.to_string(),
            is_internal_user: true,
            user_role: None,
            user_name: t.name.clone(),
            family_name: "".to_string(),
            given_name: t.name,
        },
        None => TokenValidationResponse::default(),
    }
}

pub async fn validate_credentials(
    user_id: &str,
    user_password: &str,
    path: &str,
    route: Option<&str>,
    method: &Method,
    from_session: bool,
) -> Result<TokenValidationResponse, AuthError> {
    // A blank credential must never reach a comparison with a token that may be stored blank.
    if user_password.is_empty() {
        return Ok(TokenValidationResponse::default());
    }
    // Strip leading slash if present
    let path = path.strip_prefix('/').unwrap_or(path);
    let path_columns = request_path_columns(path);

    if user_password.starts_with(LEASE_TOKEN_PREFIX) {
        if is_lease_route(method, &path_columns)
            && authenticate_lease(path_columns[0], user_password)
                .await
                .is_some()
        {
            return Ok(TokenValidationResponse {
                is_valid: true,
                user_email: "synthetics-lease".to_owned(),
                is_internal_user: true,
                user_role: None,
                user_name: "synthetics-lease".to_owned(),
                family_name: String::new(),
                given_name: "synthetics-lease".to_owned(),
            });
        }
        return Ok(TokenValidationResponse {
            is_valid: false,
            ..Default::default()
        });
    }

    // Synthetics probe job + agent APIs — `/{org_id}/synthetics/{jobs,agent}/*`.
    // Look up exclusively in synthetics_probe_tokens (o2syn_ prefix). Separate
    // table from o2oi_ ingest tokens. The handler asserts token org == path org.
    let is_synthetics_job_path = path_columns.get(1) == Some(&"synthetics")
        && matches!(path_columns.get(2), Some(&"jobs") | Some(&"agent"));
    if is_synthetics_job_path
        && user_password
            .starts_with(infra::table::synthetics_probe_tokens::SYNTHETICS_PROBE_TOKEN_PREFIX)
    {
        match infra::table::synthetics_probe_tokens::find_global(user_password).await {
            Ok(Some(_)) => {
                return Ok(TokenValidationResponse {
                    is_valid: true,
                    user_email: user_id.to_string(),
                    is_internal_user: true,
                    user_role: None,
                    user_name: "synthetics-probe".to_string(),
                    family_name: "".to_string(),
                    given_name: "synthetics-probe".to_string(),
                });
            }
            Ok(None) => {
                return Ok(TokenValidationResponse {
                    is_valid: false,
                    ..Default::default()
                });
            }
            Err(e) => {
                log::error!("[synthetics] error validating probe token: {e}");
                return Ok(TokenValidationResponse {
                    is_valid: false,
                    ..Default::default()
                });
            }
        }
    }

    // Never falls through, so an `o2ft_` value is never tried as a user's password.
    if user_password.starts_with(config::meta::fleet::FLEET_TOKEN_PREFIX) {
        return Ok(fleet_token_response(
            user_id,
            user_password,
            path_columns.first().copied(),
            method,
            path,
            route,
        )
        .await);
    }

    // Decide whether an org ingestion token (`o2oi_`) may be used on this
    // request. GHSA-wffq-g8qf-ccmv: the previous check accepted the token
    // whenever an ingestion word appeared *anywhere* in the path for *any*
    // method, so `GET /{org}/{stream}/traces/latest` (a data-read route that
    // merely contains the `traces` segment) leaked protected data. The
    // authoritative ingestion-route table classifies the request by method and
    // matched route template, so only real writes and the read-only ES handshake
    // stubs are accepted — data-read routes are not in the table.
    // OpAMP accepts fleet tokens only, which returned above.
    if ingestion_routes::is_opamp(path) {
        return Ok(TokenValidationResponse::default());
    }
    let is_ingestion_path = ingestion_routes::is_ingestion_allowed(method, path, route);

    // Check org-level ingestion tokens before user lookup.
    // Org tokens are prefixed with "o2oi_" for fast identification —
    // if the password starts with this prefix, check the dedicated
    // org_ingestion_tokens cache/table instead of the user tables.
    if user_password.starts_with(infra::table::org_ingestion_tokens::ORG_INGESTION_TOKEN_PREFIX) {
        use infra::table::org_ingestion_tokens::is_writer_token_name;
        let org_id = (!path_columns.is_empty()).then(|| org_from_path(&path_columns));

        if let Some(org_id) = org_id {
            let cache_key = format!("{}/{}", org_id, user_password);

            // Cache hit — token is valid and enabled (disabled/deleted tokens
            // are purged from cache at the time of disable/delete).
            if let Some(r) = ORG_INGESTION_TOKENS.get(&cache_key) {
                let token_name = r.value().clone();

                // A feature writer's token is good only for its own stream, over the ingest RPC.
                if !is_ingestion_path || is_writer_token_name(&token_name) {
                    return Ok(TokenValidationResponse {
                        is_valid: false,
                        user_email: user_id.to_string(),
                        is_internal_user: false,
                        user_role: None,
                        user_name: token_name.clone(),
                        family_name: "".to_string(),
                        given_name: token_name.clone(),
                    });
                }

                return Ok(TokenValidationResponse {
                    is_valid: true,
                    user_email: user_id.to_string(),
                    is_internal_user: true,
                    user_role: None,
                    user_name: token_name.clone(),
                    family_name: "".to_string(),
                    given_name: token_name,
                });
            }

            // Cache miss — do DB lookup. find_enabled_token filters by enabled=true.
            match db::org_ingestion_tokens::find_enabled_token(org_id, user_password).await {
                Ok(Some(token_record)) => {
                    // A writer token is refused here, and a late insert could revive a revoked one.
                    if !is_writer_token_name(&token_record.name) {
                        ORG_INGESTION_TOKENS.insert(cache_key, token_record.name.clone());
                    }

                    if !is_ingestion_path || is_writer_token_name(&token_record.name) {
                        return Ok(TokenValidationResponse {
                            is_valid: false,
                            user_email: user_id.to_string(),
                            is_internal_user: false,
                            user_role: None,
                            user_name: token_record.name.clone(),
                            family_name: "".to_string(),
                            given_name: token_record.name,
                        });
                    }

                    return Ok(TokenValidationResponse {
                        is_valid: true,
                        user_email: user_id.to_string(),
                        is_internal_user: true,
                        user_role: None,
                        user_name: token_record.name.clone(),
                        family_name: "".to_string(),
                        given_name: token_record.name,
                    });
                }
                Ok(None) => {
                    // Token not found or disabled — fall through to user lookup
                }
                Err(e) => {
                    log::error!("Error checking org ingestion token: {e}");
                    // Fall through to user lookup on error
                }
            }
        }
    }

    let Some(user) = lookup_request_user(user_id, path, &path_columns).await else {
        return Ok(TokenValidationResponse {
            is_valid: false,
            user_email: "".to_string(),
            is_internal_user: false,
            user_role: None,
            user_name: "".to_string(),
            family_name: "".to_string(),
            given_name: "".to_string(),
        });
    };

    // System-wide blocklist — deny external SSO identities before any token/password branch, so it
    // also covers external service-account static tokens and ingestion. Native/internal untouched.
    #[cfg(feature = "enterprise")]
    if blocked_external(&user).await {
        log::warn!(
            "Blocked external identity attempted API/ingest access: {}",
            user.email
        );
        return Ok(TokenValidationResponse::default());
    }

    // Check token authentication first (before native login restrictions)
    // This allows service accounts (including SRE agents) and all users to use API tokens
    // regardless of native login settings
    if user.role.is_service_account() && user.token.eq(&user_password) {
        // Check if service accounts are enabled
        let config = get_config();
        if !config.auth.service_account_enabled {
            return Ok(TokenValidationResponse {
                is_valid: false,
                user_email: "".to_string(),
                is_internal_user: false,
                user_role: None,
                user_name: "".to_string(),
                family_name: "".to_string(),
                given_name: "".to_string(),
            });
        }

        // Check if static token usage is allowed for this service account
        // allow_static_token=false means the token cannot be used directly,
        // user must use assume_service_account API to get a temporary session
        // However, tokens from assume_service_account sessions (from_session=true) bypass this
        // check
        if !from_session
            && let Ok(org_user) = db::org_users::get(&user.org, &user.email).await
            && !org_user.allow_static_token
        {
            log::warn!(
                "Service account '{}' in org '{}' attempted direct token auth but allow_static_token=false. Use assume_service_account API instead.",
                user.email,
                user.org
            );
            return Ok(TokenValidationResponse {
                is_valid: false,
                user_email: "".to_string(),
                is_internal_user: false,
                user_role: None,
                user_name: "".to_string(),
                family_name: "".to_string(),
                given_name: "".to_string(),
            });
        }

        return Ok(build_token_validation_response(&user));
    }

    // A regular (non-service-account) user's static token is an ingestion-only
    // credential: it authenticates only on ingestion requests (writes + the ES
    // handshake stubs). Using the route table here — instead of "any path
    // containing an ingestion word" — closes the same read-bypass class as
    // GHSA-wffq-g8qf-ccmv for user tokens (e.g. `GET .../traces/latest` no
    // longer accepts a user's ingestion token). Service-account tokens, which
    // are valid across the API, are handled earlier and are unaffected.
    if is_ingestion_path && user.token.eq(&user_password) {
        return Ok(build_token_validation_response(&user));
    }

    // Enforce native login restrictions only for password-based authentication
    // (Token authentication has already been checked above)
    if native_login_refused(user_id, &user) && !is_root_user(user_id) {
        return Ok(TokenValidationResponse {
            is_valid: false,
            user_email: "".to_string(),
            is_internal_user: false,
            user_role: None,
            user_name: "".to_string(),
            family_name: "".to_string(),
            given_name: "".to_string(),
        });
    }
    let password_check: PasswordCheck =
        enforce_lockout_and_compare_password(&user.email, !user.is_external, || {
            password_matches(user_password, &user.password, &user.salt)
        })
        .await;
    // A lockout is the one refusal that carries an answer, so it is the one that does not collapse
    // into the shared invalid-credentials response.
    #[cfg(feature = "enterprise")]
    if let PasswordCheck::Locked { retry_after_secs } = password_check {
        return Err(AuthError::Locked { retry_after_secs });
    }
    if password_check != PasswordCheck::Matched {
        return Ok(TokenValidationResponse {
            is_valid: false,
            user_email: "".to_string(),
            is_internal_user: false,
            user_role: None,
            user_name: "".to_string(),
            family_name: "".to_string(),
            given_name: "".to_string(),
        });
    }
    user_route_response(user, user_id, path)
}

fn request_path_columns(path: &str) -> Vec<&str> {
    let mut path_columns = path.split('/').collect::<Vec<&str>>();
    if let Some(v) = path_columns.last()
        && v.is_empty()
    {
        path_columns.pop();
    }
    path_columns
}

/// The account a path-scoped credential acts as: its membership in the path's org.
async fn lookup_request_user(user_id: &str, path: &str, path_columns: &[&str]) -> Option<User> {
    let mut user = if is_top_level_org_route(path_columns) {
        prefer_meta(list_memberships(user_id).await)
    } else {
        match path.find('/') {
            Some(_) => {
                let org_id = org_from_path(path_columns);

                if is_root_user(user_id) {
                    users::get_user(Some(DEFAULT_ORG), user_id).await
                } else {
                    users::get_user(Some(org_id), user_id).await
                }
            }
            None => users::get_user(None, user_id).await,
        }
    };

    if user.is_none() {
        // The license API has no org in its path: a user in any org may call it, else native users
        // loop on logout from any page that reads the license.
        if is_org_agnostic_path(path)
            && let Ok(v) = db::user::get_user_record(user_id).await
        {
            // we set the record manually with minimal permission,
            // so the password check later can be done correctly
            user = Some(User {
                email: v.email,
                first_name: v.first_name,
                last_name: v.last_name,
                password: v.password,
                salt: v.salt,
                token: "".into(),
                rum_token: None,
                role: UserRole::User,
                org: "".into(),
                is_external: v.user_type == UserType::External,
                password_ext: v.password_ext,
            });
        } else {
            return None;
        }
    }
    user
}

/// The account a login session acts as. A session holds no token that could prove a service
/// account row, so where the path names no org it acts as root or as a normal membership.
async fn lookup_session_user(user_id: &str, path: &str, path_columns: &[&str]) -> Option<User> {
    if !is_top_level_org_route(path_columns) {
        return lookup_request_user(user_id, path, path_columns).await;
    }
    if is_root_user(user_id) {
        return users::get_user(Some(DEFAULT_ORG), user_id).await;
    }
    let mut memberships = list_memberships(user_id).await;
    memberships.retain(|user| !user.role.is_service_account());
    prefer_meta(memberships)
}

/// The account once per org it belongs to, newest membership first.
async fn list_memberships(user_id: &str) -> Vec<User> {
    match db::user::get_db_user(user_id).await {
        Ok(user) => user.get_all_users(),
        Err(e) => {
            log::debug!("Error listing the memberships of a user: {e}");
            Vec::new()
        }
    }
}

/// Creating an org is authorized in `_meta`, so a membership there speaks for the account.
fn prefer_meta(memberships: Vec<User>) -> Option<User> {
    memberships
        .iter()
        .find(|user| user.org == config::META_ORG_ID)
        .or_else(|| memberships.first())
        .cloned()
}

fn native_login_refused(user_id: &str, user: &User) -> bool {
    #[cfg(feature = "enterprise")]
    {
        let dex = get_dex_config();
        (!dex.native_login_enabled && !user.is_external)
            || (dex.root_only_login && !is_root_user(user_id))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (user_id, user);
        false
    }
}

/// Whether the login switches end `email`'s app sessions; SSO people keep theirs. [strong: reads]
pub async fn app_session_refused(email: &str) -> Result<bool, infra::errors::Error> {
    #[cfg(feature = "enterprise")]
    {
        let dex = get_dex_config();
        if dex.native_login_enabled && !dex.root_only_login {
            return Ok(false);
        }
        let user = infra::table::users::find_by_email(email).await?;
        Ok(user.is_some_and(|user| {
            !user.user_type.is_external()
                && (!dex.native_login_enabled || !is_root_user(&user.email.to_lowercase()))
        }))
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = email;
        Ok(false)
    }
}

fn user_route_response(
    user: User,
    user_id: &str,
    path: &str,
) -> Result<TokenValidationResponse, AuthError> {
    if !path.contains("/user")
        || (path.contains("/user")
            && (user.role.eq(&UserRole::Admin)
                || user.role.eq(&UserRole::Root)
                || user.email.eq(user_id)))
    {
        Ok(TokenValidationResponse {
            is_valid: true,
            user_email: user.email,
            is_internal_user: !user.is_external,
            user_role: Some(user.role),
            user_name: user.first_name.to_owned(),
            family_name: user.last_name,
            given_name: user.first_name,
        })
    } else {
        Err(AuthError::RoleRefused {
            user_email: user.email,
            message: "Not allowed".to_string(),
            mobile: None,
        })
    }
}

/// Creates the org if all the below conditions satisfied
/// - The org does not exist in the meta table
/// - The user is a root user
/// - This is a ingestion POST endpoint
async fn check_and_create_org(
    user_id: &str,
    method: &Method,
    path: &str,
    route: Option<&str>,
) -> Result<(), AuthError> {
    let cfg = get_config();
    let mut path_columns = path.split('/').collect::<Vec<&str>>();
    if let Some(v) = path_columns.first()
        && v.is_empty()
    {
        path_columns.remove(0);
    }
    if path_columns.len() < 2 || path_columns.first().eq(&Some(&"license")) {
        return Ok(());
    }
    // node and profile are special prefixes, they do not need to create org
    if path_columns[0].eq("node") || path_columns[0].eq("profile") {
        return Ok(());
    }
    // Synthetics probe job + agent APIs — `/{org_id}/synthetics/{jobs,agent}/*`.
    // Skip org auto-create / user-membership: the caller is an o2syn_ probe
    // token, not a user in the org. The handler validates token org == path org.
    if path_columns.get(1).eq(&Some(&"synthetics"))
        && matches!(path_columns.get(2), Some(&"jobs") | Some(&"agent"))
    {
        return Ok(());
    }
    let org_id = org_from_path(&path_columns);

    if openobserve_core::organization::get_org(org_id)
        .await
        .is_none()
    {
        if !cfg.common.create_org_through_ingestion {
            Err(AuthError::NotFound("Organization not found".to_string()))
        } else if is_root_user(user_id)
            && ingestion_routes::is_ingestion_write(method, path, route)
            && openobserve_core::organization::check_and_create_org(org_id)
                .await
                .inspect_err(|error| {
                    log::warn!("Failed to auto-create organization '{org_id}': {error}");
                })
                .is_ok()
        {
            Ok(())
        } else {
            Err(AuthError::NotFound("Organization not found".to_string()))
        }
    } else {
        Ok(())
    }
}

// External users are stored without a salt: they have no password to match, and argon2 rejects it.
fn password_matches(candidate: &str, stored_hash: &str, salt: &str) -> bool {
    try_get_hash(candidate, salt).is_some_and(|hash| hash == stored_hash)
}

/// Presigned/`auth_ext` credential from `password_ext`, matching `generate_presigned_url`.
fn password_ext_credential(
    password_ext: &str,
    request_time: &str,
    expires_in: i64,
    salt: &str,
) -> String {
    let stage2 = get_hash(&format!("{password_ext}{request_time}"), salt);
    get_hash(&format!("{stage2}{expires_in}"), salt)
}

async fn validate_user_from_db(
    db_user: Result<DBUser, anyhow::Error>,
    user_password: &str,
    req_time: Option<&String>,
    exp_in: i64,
    password_ext_salt: &str,
) -> Result<TokenValidationResponse, AuthError> {
    if user_password.is_empty() {
        return Err(AuthError::Forbidden("Not allowed".to_string()));
    }
    // let db_user = db::user::get_db_user(user_id).await;
    match db_user {
        Ok(mut user) => {
            // Only this branch is a raw password guess; the password_ext branches below are not.
            let password_check = if req_time.is_none() {
                enforce_lockout_and_compare_password(&user.email, !user.is_external, || {
                    password_matches(user_password, &user.password, &user.salt)
                })
                .await
            } else {
                PasswordCheck::Mismatch
            };
            #[cfg(feature = "enterprise")]
            if let PasswordCheck::Locked { retry_after_secs } = password_check {
                return Err(AuthError::Locked { retry_after_secs });
            }
            if password_check == PasswordCheck::Matched {
                if user.password_ext.is_none() {
                    let password_ext = get_hash(user_password, password_ext_salt);
                    user.password_ext = Some(password_ext);
                    // Backfilling the derived hash is not a password change: bumping the rotation
                    // clock here would restart it on every login and expiry would never arrive.
                    let _ = db::user::update(
                        &user.email,
                        &user.first_name,
                        &user.last_name,
                        &user.password,
                        user.password_ext.clone(),
                        false,
                    )
                    .await;
                }
                let resp = TokenValidationResponseBuilder::from_db_user(&user).build();
                Ok(resp)
            } else if let (Some(password_ext), Some(req_time)) = (
                user.password_ext.as_deref().filter(|ext| !ext.is_empty()),
                req_time,
            ) {
                log::debug!("Validating user for query params");
                let hashed_pass =
                    password_ext_credential(password_ext, req_time, exp_in, password_ext_salt);
                if hashed_pass.eq(&user_password) {
                    let resp = TokenValidationResponseBuilder::from_db_user(&user).build();
                    Ok(resp)
                } else {
                    Err(AuthError::Forbidden("Not allowed".to_string()))
                }
            } else {
                Err(AuthError::Forbidden("Not allowed".to_string()))
            }
        }
        Err(_) => Err(AuthError::Forbidden("Not allowed".to_string())),
    }
}

/// The stable `users.id` of the account whose stored row the sign-in credential matches, read on
/// the writer without the lockout bookkeeping; a recreated account has a new id.
pub async fn credential_holder(
    user_id: &str,
    credential: &str,
    link: Option<(&str, i64)>,
) -> Option<String> {
    let (id, record) = db::user::get_latest_user_record(user_id).await.ok()?;
    let matches = match link {
        None => password_matches(credential, &record.password, &record.salt),
        Some((request_time, expires_in)) => record
            .password_ext
            .as_deref()
            .filter(|ext| !ext.is_empty())
            .is_some_and(|ext| {
                password_ext_credential(ext, request_time, expires_in, &config::get_ext_auth_salt())
                    == credential
            }),
    };
    matches.then_some(id)
}

pub async fn validate_user(
    user_id: &str,
    user_password: &str,
) -> Result<TokenValidationResponse, AuthError> {
    let db_user = db::user::get_user_record(user_id)
        .await
        .map(|user| DBUser::from(&user));
    validate_user_from_db(
        db_user,
        user_password,
        None,
        0,
        &config::get_ext_auth_salt(),
    )
    .await
}

/// Validates AWS Firehose requests
pub async fn validator_aws(req_data: &RequestData) -> Result<AuthValidationResult, AuthError> {
    let path = routed_path(req_data.uri.path());

    match req_data.headers.get("X-Amz-Firehose-Access-Key") {
        Some(val) => match val.to_str() {
            Ok(val) => {
                let amz_creds = match base64::decode(val) {
                    Ok(val) => val,
                    Err(_) => {
                        return Err(AuthError::Unauthorized("Unauthorized Access".to_string()));
                    }
                };
                let Some((user_id, password)) = get_user_details(&amz_creds) else {
                    return Err(AuthError::Unauthorized("Unauthorized Access".to_string()));
                };

                match validate_credentials(
                    &user_id,
                    &password,
                    path,
                    req_data.route.as_deref(),
                    &req_data.method,
                    false,
                )
                .await
                {
                    Ok(res) => {
                        if res.is_valid {
                            Ok(AuthValidationResult {
                                user_email: res.user_email,
                                user_role: res.user_role,
                                is_internal_user: res.is_internal_user,
                                token_name: None,
                                mcp: None,
                                delegation: None,
                                mobile: None,
                            })
                        } else {
                            Err(AuthError::Unauthorized("Unauthorized Access".to_string()))
                        }
                    }
                    Err(err) => Err(err),
                }
            }
            Err(_) => Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
        },
        None => Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
    }
}

/// Validates GCP requests
pub async fn validator_gcp(req_data: &RequestData) -> Result<AuthValidationResult, AuthError> {
    let path = routed_path(req_data.uri.path());

    // Parse query string
    let query_string = req_data.uri.query().unwrap_or("");
    let query: std::collections::HashMap<String, String> =
        url::form_urlencoded::parse(query_string.as_bytes())
            .into_owned()
            .collect();

    match query.get("API-Key") {
        Some(val) => {
            let gcp_creds = match base64::decode(val) {
                Ok(val) => val,
                Err(_) => return Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
            };
            let Some((user_id, password)) = get_user_details(&gcp_creds) else {
                return Err(AuthError::Unauthorized("Unauthorized Access".to_string()));
            };

            match validate_credentials(
                &user_id,
                &password,
                path,
                req_data.route.as_deref(),
                &req_data.method,
                false,
            )
            .await
            {
                Ok(res) => {
                    if res.is_valid {
                        Ok(AuthValidationResult {
                            user_email: res.user_email,
                            user_role: res.user_role,
                            is_internal_user: res.is_internal_user,
                            token_name: None,
                            mcp: None,
                            delegation: None,
                            mobile: None,
                        })
                    } else {
                        Err(AuthError::Unauthorized("Unauthorized Access".to_string()))
                    }
                }
                Err(err) => Err(err),
            }
        }
        None => Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
    }
}

/// Extracts the RUM intake token, preferring the query param (browser RUM) over the
/// request header (mobile RUM). The header path exists because the mobile SDK's native
/// request factory appends its own query string to the intake URL and therefore cannot
/// also carry `?oo-api-key=...` without producing a malformed double-`?` URL.
/// Both the `o2-api-key` header/param and the legacy `oo-api-key` alias are accepted,
/// query first. Returns `None` when neither source carries a token.
fn extract_rum_token(
    query: &std::collections::HashMap<String, String>,
    headers: &HeaderMap,
) -> Option<String> {
    if let Some(token) = query.get("oo-api-key").or_else(|| query.get("o2-api-key")) {
        return Some(token.clone());
    }
    headers
        .get("oo-api-key")
        .or_else(|| headers.get("o2-api-key"))
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_owned())
}

/// Validates RUM requests
pub async fn validator_rum(req_data: &RequestData) -> Result<AuthValidationResult, AuthError> {
    // By the time this middleware runs, axum's nested router has already stripped
    // both the base_uri prefix (outer nest) and the "/rum" prefix (inner nest),
    // so the path is always "/v1/{org_id}/{endpoint}" regardless of base_uri.
    let path = req_data
        .uri
        .path()
        .strip_prefix("/v1/")
        .unwrap_or(req_data.uri.path());

    // After this previous path clean we should get only the
    // remaining `org_id/rum` or `org_id/replay` or `org_id/logs`
    let org_id_end_point: Vec<&str> = path.split('/').collect();
    if org_id_end_point.len() != 2 {
        return Err(AuthError::Unauthorized(
            "Unauthorized Access. Please pass a valid org_id.".to_string(),
        ));
    }

    // Parse query string
    let query_string = req_data.uri.query().unwrap_or("");
    let query: std::collections::HashMap<String, String> =
        url::form_urlencoded::parse(query_string.as_bytes())
            .into_owned()
            .collect();

    let token = extract_rum_token(&query, &req_data.headers);
    match token.as_deref() {
        Some(token) => match validate_token(token, org_id_end_point[0]).await {
            Ok(_res) => {
                // Get user from token to set user_id header
                if let Some(user) = users::get_user_by_token(org_id_end_point[0], token).await {
                    // System-wide blocklist — a blocked external SSO identity's RUM token must not
                    // ingest. The rum_token is a separate credential (embedded in browser JS), so
                    // it bypasses validate_credentials; check it here too.
                    // Native/internal untouched.
                    #[cfg(feature = "enterprise")]
                    if blocked_external(&user).await {
                        log::warn!(
                            "Blocked external identity attempted RUM ingest access: {}",
                            user.email
                        );
                        return Err(AuthError::Unauthorized("Unauthorized Access".to_string()));
                    }
                    Ok(AuthValidationResult {
                        user_email: user.email,
                        user_role: Some(user.role),
                        is_internal_user: !user.is_external,
                        token_name: None,
                        mcp: None,
                        delegation: None,
                        mobile: None,
                    })
                } else {
                    Ok(AuthValidationResult {
                        user_email: String::new(),
                        user_role: None,
                        is_internal_user: false,
                        token_name: None,
                        mcp: None,
                        delegation: None,
                        mobile: None,
                    })
                }
            }
            Err(err) => {
                log::error!(
                    "validate_token: Token not found for org_id: {}",
                    org_id_end_point[0]
                );
                Err(err)
            }
        },
        None => {
            log::error!(
                "validate_token: Missing api key for rum endpoint org_id: {}",
                org_id_end_point[0]
            );
            Err(AuthError::Unauthorized("Unauthorized Access".to_string()))
        }
    }
}

// The marker alone proves nothing: only a live session still holding this exact token does.
async fn session_grants_token(session_id: &str, token: &str) -> bool {
    // The session cache can outlive an ended root session, so its row is read from the table.
    #[cfg(feature = "enterprise")]
    if token.starts_with(SUPPORT_SESSION_PREFIX) {
        return live_root_session(session_id, token).await.is_some();
    }
    matches!(db::session::get(session_id).await, Ok(stored) if stored == token)
}

async fn oo_validator_internal(
    req_data: &RequestData,
    auth_info: &AuthExtractor,
    path_prefix: &str,
) -> Result<AuthValidationResult, AuthError> {
    // Format: "Session::<session_id>::<actual_token>"
    let (is_from_session, auth_str) = match auth_info.auth.strip_prefix(SESSION_AUTH_MARKER) {
        Some(rest) => match rest.split_once("::") {
            Some((session_id, token)) if session_grants_token(session_id, token).await => {
                (true, token.to_string())
            }
            _ => return Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
        },
        None => (false, auth_info.auth.clone()),
    };

    #[cfg(feature = "enterprise")]
    if auth_str.starts_with(SUPPORT_SESSION_PREFIX) {
        if !is_from_session {
            return Err(AuthError::Unauthorized("Unauthorized Access".to_string()));
        }
        return support_session_validator(req_data, auth_info, path_prefix).await;
    }
    if let Some(email) = auth_str.strip_prefix(NATIVE_SESSION_PREFIX) {
        // Only a session row may say "this browser signed in as": from a client it is a forgery.
        if !is_from_session {
            return Err(AuthError::Unauthorized("Unauthorized Access".to_string()));
        }
        native_session_validator(req_data, email, auth_info, path_prefix).await
    } else if let Some(info) = auth_str.strip_prefix("Basic ").map(str::trim) {
        let decoded = match base64::decode(info) {
            Ok(val) => val,
            Err(_) => return Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
        };

        let (username, password) = match get_user_details(&decoded) {
            Some(value) => value,
            None => return Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
        };
        let result = validator(
            req_data,
            &username,
            &password,
            auth_info,
            path_prefix,
            is_from_session,
        )
        .await?;
        let uri_path = req_data.uri.path();
        let path = routed_path(uri_path.strip_prefix(path_prefix).unwrap_or(uri_path));
        let oauth_on = openobserve_core::mcp_oauth::o2_oauth_on();
        let (allow_basic, sso_on) = openobserve_core::mcp_oauth::basic_auth_settings();
        if refuses_password(path, oauth_on, allow_basic, sso_on, &result) {
            log::debug!("[MCP_OAUTH] a person's password or token is refused on /mcp");
            return Err(AuthError::Unauthorized(MCP_OAUTH_REQUIRED.to_string()));
        }
        unless_switched_off(mcp_switched_off(path, oauth_on, &result).await, result)
    } else if let Some(token) = auth_str
        .strip_prefix("Bearer ")
        .map(str::trim)
        .filter(|token| token.starts_with(config::utils::delegation::TOKEN_PREFIX))
    {
        // The family decides the check; the MCP one never meets the legacy Slack-off answer.
        if super::delegation::is_mcp_family(token) {
            return super::delegation::validate_mcp(req_data, auth_info, token, path_prefix).await;
        }
        let result = super::delegation::validate_delegated(
            token,
            req_data.uri.path(),
            path_prefix,
            &req_data.method,
        )
        .await?;
        super::delegation::authorize(result, auth_info).await
    } else if let Some(token) = auth_str
        .strip_prefix("Bearer ")
        .map(str::trim)
        .filter(|token| token.starts_with(config::meta::oncall::pairing::ACCESS_PREFIX))
    {
        let result = super::mobile::validate_mobile(
            token,
            req_data.uri.path(),
            path_prefix,
            &req_data.method,
        )
        .await?;
        super::delegation::authorize(result, auth_info).await
    } else if auth_str.starts_with("Bearer") {
        log::debug!("Bearer token found");
        // token_validator unwraps a "Bearer" prefix, so it must not see the session marker.
        let mut unwrapped_auth_info = auth_info.clone();
        unwrapped_auth_info.auth = auth_str;
        let result = super::token::token_validator(req_data, &unwrapped_auth_info).await?;
        let uri_path = req_data.uri.path();
        let path = routed_path(uri_path.strip_prefix(path_prefix).unwrap_or(uri_path));
        let oauth_on = openobserve_core::mcp_oauth::o2_oauth_on();
        unless_switched_off(bearer_switched_off(path, oauth_on, &result).await, result)
    } else {
        // Missing or unrecognized auth - return WWW-Authenticate header
        Err(AuthError::Unauthorized("Unauthorized Access".to_string()))
    }
}

/// With MCP OAuth on, a person's password or token on `/{org}/mcp` needs
/// `O2_MCP_ALLOW_BASIC_AUTH` and SSO off; service accounts and the SRE agent always pass.
fn refuses_password(
    path: &str,
    oauth_on: bool,
    allow_basic: bool,
    sso_on: bool,
    result: &AuthValidationResult,
) -> bool {
    oauth_on
        && openobserve_core::auth::is_mcp_endpoint(path)
        && !(allow_basic && !sso_on)
        && !result
            .user_role
            .as_ref()
            .is_some_and(UserRole::is_service_account)
}

/// The org's MCP switch stops every Basic caller as it stops OAuth connections; the SRE agent
/// follows the AI settings instead.
async fn mcp_switched_off(
    path: &str,
    oauth_on: bool,
    result: &AuthValidationResult,
) -> anyhow::Result<bool> {
    if !oauth_on
        || !openobserve_core::auth::is_mcp_endpoint(path)
        || result.user_role == Some(UserRole::SreAgent)
    {
        return Ok(false);
    }
    let columns: Vec<&str> = path.split('/').collect();
    let org = openobserve_core::auth::org_from_path(&columns);
    Ok(!openobserve_core::mcp_oauth::mcp_switch_on(org).await?)
}

/// A Dex bearer meets the switch only as a service account, which can exchange its token for
/// one; a person's SSO token is exempt.
async fn bearer_switched_off(
    path: &str,
    oauth_on: bool,
    result: &AuthValidationResult,
) -> anyhow::Result<bool> {
    let service_account = result
        .user_role
        .as_ref()
        .is_some_and(UserRole::is_service_account);
    if !service_account {
        return Ok(false);
    }
    mcp_switched_off(path, oauth_on, result).await
}

/// `result`, unless the org's MCP switch stopped it; a switch that cannot be read is a 503.
fn unless_switched_off(
    off: anyhow::Result<bool>,
    result: AuthValidationResult,
) -> Result<AuthValidationResult, AuthError> {
    match off {
        Ok(false) => Ok(result),
        Ok(true) => Err(AuthError::McpDisabled),
        Err(e) => {
            log::error!("[MCP_OAUTH] the org's MCP switch could not be read: {e}");
            Err(AuthError::Unavailable("Service Unavailable".to_string()))
        }
    }
}

/// Validates the authentication information in the incoming request and returns the result if
/// valid, or an error if invalid.
///
/// This function is responsible for validating the authentication information in the incoming
/// request. It supports both Basic and Bearer authentication (in enterprise).
/// Works exclusively on `/api` prefix
///
/// For Basic authentication, it decodes the base64-encoded credentials, splits them into username
/// and password, and calls the `validator` function to validate the credentials.
///
/// For Bearer authentication, it calls the `token_validator` function to validate the token.
///
/// If the authentication is invalid, it returns an `AuthError::Unauthorized` error.
pub async fn oo_validator(
    req_data: &RequestData,
    auth_info: &AuthExtractor,
) -> Result<AuthValidationResult, AuthError> {
    // The `/api` nest has already stripped its prefix; only the unnested proxy routes keep theirs.
    let path_prefix = "";
    oo_validator_internal(req_data, auth_info, path_prefix).await
}

/// Validates the authentication information in the request and returns the result if valid, or an
/// error if invalid.
///
/// This function is a proxy for the `oo_validator_internal` function, setting the `path_prefix` to
/// "/proxy/".
pub async fn validator_proxy_url(
    req_data: &RequestData,
    auth_info: &AuthExtractor,
) -> Result<AuthValidationResult, AuthError> {
    let path_prefix = "/proxy/";
    oo_validator_internal(req_data, auth_info, path_prefix).await
}

/// Helper function to check if the path corresponds to a short URL
fn _is_short_url_path(path_columns: &[&str]) -> bool {
    path_columns
        .get(1)
        .is_some_and(|&segment| segment.to_lowercase() == "short")
}

/// Handles authentication failure by logging the error and returning a redirect response.
fn _handle_auth_failure_for_redirect(req: &Request, error: &AuthError) -> AuthError {
    let full_url = _extract_full_url(req);
    let redirect_http = RedirectResponseBuilder::default()
        .with_query_param("short_url", &full_url)
        .build();
    log::warn!(
        "Authentication failed for path: {}, err: {error:?}, {redirect_http}",
        req.uri().path(),
    );
    AuthError::Unauthorized(redirect_http.to_string())
}

/// Extracts the full URL from the request.
fn _extract_full_url(req: &Request) -> String {
    let scheme = req
        .headers()
        .get("X-Forwarded-Proto")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("http");
    let host = req
        .headers()
        .get("Host")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("localhost");
    let path = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str())
        .unwrap_or("");

    format!("{scheme}://{host}{path}")
}

#[cfg(test)]
mod tests {
    use chrono::Utc;
    use infra::{
        db as infra_db,
        db::{get_orm_client_ro, get_orm_client_rw},
        table as infra_table,
    };
    #[cfg(feature = "enterprise")]
    use o2_enterprise::enterprise::password_policy::meta::{LockoutPolicy, PasswordPolicy};
    #[cfg(feature = "enterprise")]
    use o2_enterprise::enterprise::support_session::REQUEST_PREFIXES;
    #[cfg(feature = "enterprise")]
    use openobserve_core::auth::resolve_session;
    use openobserve_core::{auth::V2_ORG_MODULES, organization, users};

    use super::*;
    use crate::common::{
        infra::config::{ORG_USERS, USERS},
        meta::user::UserRequest,
    };

    // The fixed test keypair from `common::utils::jwt` tests; its public half is `TEST_DEX_JWKS`.
    #[cfg(feature = "enterprise")]
    const TEST_DEX_KEY_PEM: &str = "-----BEGIN PRIVATE KEY-----
MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQDGTBNl8SrAdlAU
fsXuDA7mAVAOd9et3zx5zxaPCxGbHCUyMfBxPTUiBgJVfZw82PEGZW/nIBg0Jh9y
oVxfPZI8IjBTWyhv+pjewe2a8sIquEeeK1ke6INUhTP98P2xeabw+LeTtuBOVVxy
84+wIrSOMpytyiW+PPRpfUZ6odTBnV1lPVesI/z3eodmVBrGApEK1mRo+zCRboh7
N6ZgWJLNcp94ChHN0EkKktyBLaFQFd/6n3ZZGO9BrlaUNTIMa2cw4W6TZgQ44Pg2
XEudkr9nIPIQSkiW1BapnB2bWufFO7Qa5XQv1i1jA7FjOMiFLM04hJtVNKsEqdTD
zNTAvgIVAgMBAAECggEAevmE8iyM6cy1vvAbyZP6zVM1FbPmsrKFq7js8YrYwUvE
GYv05BUkVVRKsD/025tiZigULM6vk++sgwdk5L+nZ9mABMG8oy1TDppPw08XcSzV
ZVbWrx9dCtaMtsh0XFLoX/quxlGca5fufG9lxcLQHHtwxSpfG8prfNwvEDA6ZFMe
Rsovk/4UCLWDSA6TDzjl/rgMiiqHPUe2bZn4Dmz6dB75JGqDUlRrHzYf0EpbirXN
sHqVmCTN5coQ9YEbVxO5YvvCA2VIzaOV/vtjsxVo6AW0Su6Q1zG95e6B+dHT8gq3
23zdDDyhvuLZZDuJxMjTzYrdKa6Cbj5cxRMARY1HhQKBgQDugLVcmrmD+a+CyROb
QLJkFpLks6u9mIR88i1GofCdswcic77DFm9dJ08Qf38+liWL8hCr1WJdJgPLXxNp
h3gseKn6RL1p2dwFAkSRMO88vxVc4PYMFds7PfJC/tuN2Sc1/03o05mwBkeEX9On
dhhFqJWcCRmPI9nf4L5OL98LfwKBgQDU2EVZqvTTDvqXr7oh7DJ7YD/GUNuEop2K
1L4fnrq+HVCKZ8wzTh8yjKfO6fpZf4wWZGETBWbg87nexpap8BDzQxwBIJzmEE7H
qbgoyb1kWbXN7r4Zz9KMK/lrmaH9Uzr/W1ZJNdDhyuJBna7s3Y5BZFEdXTPoB0ez
tgdHqCXMawKBgQCF9n9oC3RGX9moYV8E5jsNIuzRTuYZMXDBaZnqwY0QVv2b6V1t
4M0eirTLNIH5Woaua4HXspx0a6TX94hEzxW+DOyUqUWnDfqaSaLP1qeZ/E54g9dQ
BHrGdM39uX8C1sVCfCt7qlb52x0Simys9BVAEygto6Lalq2LJYZfDl5+6wKBgFao
k1vVwgZos9isgHEtVMRsxKp+41GWT+Rlh98h5lBfaRpg9n/xD7yqDeyt0PM9fhDj
36455dAzC3tLia45Av24Vh+TYq4894ZNcKCSutyvtdjZmmax+bx+bvfDPnQAviWX
z4LROXGlBAfJJp5j+nZfXLNC7k5LIINn2oDvUixvAoGBAMhtnO1d8ufI9swV2i3T
f65K5EUUYygLm1AXgFCenb6L9golR0XCtibdEI8lCBK7mGjrLAbV0z9gNVoc7uZ7
plzPFc/u57aR2ej7TOIVdtH4o5dfd55UJFwocNvfSBAAoGHaUlQ19/JZpu1g+LVk
CN5lTowpVXP2OIiiNTGa75Fj
-----END PRIVATE KEY-----";
    #[cfg(feature = "enterprise")]
    const TEST_DEX_JWKS: &str = r#"{"keys":[{"kty":"RSA","kid":"test-key","alg":"RS256","use":"sig","n":"xkwTZfEqwHZQFH7F7gwO5gFQDnfXrd88ec8WjwsRmxwlMjHwcT01IgYCVX2cPNjxBmVv5yAYNCYfcqFcXz2SPCIwU1sob_qY3sHtmvLCKrhHnitZHuiDVIUz_fD9sXmm8Pi3k7bgTlVccvOPsCK0jjKcrcolvjz0aX1GeqHUwZ1dZT1XrCP893qHZlQaxgKRCtZkaPswkW6IezemYFiSzXKfeAoRzdBJCpLcgS2hUBXf-p92WRjvQa5WlDUyDGtnMOFuk2YEOOD4NlxLnZK_ZyDyEEpIltQWqZwdm1rnxTu0GuV0L9YtYwOxYzjIhSzNOISbVTSrBKnUw8zUwL4CFQ","e":"AQAB"}]}"#;

    const LEASE_SECRET: &str = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefg";

    #[test]
    fn lease_token_parser_requires_job_and_base62_secret() {
        let token = format!("{LEASE_TOKEN_PREFIX}job_1-A.{LEASE_SECRET}");
        assert_eq!(parse_lease_token(&token), Some("job_1-A"));
        for invalid in [
            format!("job.{LEASE_SECRET}"),
            format!("{LEASE_TOKEN_PREFIX}job{LEASE_SECRET}"),
            format!("{LEASE_TOKEN_PREFIX}.{LEASE_SECRET}"),
            format!("{LEASE_TOKEN_PREFIX}job/1.{LEASE_SECRET}"),
            format!("{LEASE_TOKEN_PREFIX}job.{}", &LEASE_SECRET[1..]),
            format!("{LEASE_TOKEN_PREFIX}job.{LEASE_SECRET}a"),
            format!("{LEASE_TOKEN_PREFIX}job.-{}", &LEASE_SECRET[1..]),
            format!("{LEASE_TOKEN_PREFIX}job..{}", &LEASE_SECRET[1..]),
        ] {
            assert!(parse_lease_token(&invalid).is_none());
        }
    }

    #[test]
    fn dispatcher_lease_authenticates_only_for_current_row() {
        let token = format!("{LEASE_TOKEN_PREFIX}job.{LEASE_SECRET}");
        let row = Model {
            id: "job".into(),
            org_id: "org".into(),
            synthetics_id: String::new(),
            synthetics_name: String::new(),
            location: String::new(),
            env: None,
            pool: String::new(),
            scheduled_ts: 0,
            valid_until: 0,
            status: 1,
            claimed_by: None,
            claimed_at: None,
            lease_expires_at: Some(100),
            dispatch_attempts: 3,
            run_id: String::new(),
            browser_devices: None,
            steps_configured: 1,
            metadata: String::new(),
            result: None,
            started_at: None,
            completed_at: None,
            lease_token_sha256: Some(token_sha256(&token)),
            lease_issuer: Some(LeaseIssuer::Dispatcher.as_str().into()),
        };
        let lease = lease_from_row(&row, &token, "org", 99).unwrap();
        assert_eq!(lease.org, row.org_id);
        assert_eq!(lease.job_id, row.id);
        assert_eq!(lease.attempt, row.dispatch_attempts);
        assert_eq!(Some(&lease.lease_sha256), row.lease_token_sha256.as_ref());
        assert!(!format!("{lease:?}").contains(&lease.lease_sha256));
        assert!(lease_from_row(&row, &token, "other", 99).is_none());
        assert!(lease_from_row(&row, &token, "org", 100).is_none());
        for invalid in [
            Model {
                lease_issuer: Some(LeaseIssuer::Agent.as_str().into()),
                ..row.clone()
            },
            Model {
                status: 0,
                ..row.clone()
            },
            Model {
                status: 3,
                ..row.clone()
            },
            Model {
                lease_token_sha256: Some(token_sha256("other token")),
                ..row.clone()
            },
            Model {
                id: "other".into(),
                ..row
            },
        ] {
            assert!(lease_from_row(&invalid, &token, "org", 99).is_none());
        }
    }

    #[tokio::test]
    async fn lease_credentials_use_fixed_identity_for_any_username() {
        use config::meta::{
            folder::{Folder, FolderType},
            synthetics::Synthetic,
        };
        use infra::table::{
            entity::{synthetics_jobs::ActiveModel, synthetics_runs},
            folders, synthetics_checks,
        };
        use sea_orm::{ActiveModelTrait, ActiveValue::Set};

        std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
        infra::db_init().await.expect("meta store");
        infra::table::migrate().await.expect("migrations");
        let conn = get_orm_client_rw().await;
        let job_id = config::ider::ksuid();
        let org = format!("lease-auth-{job_id}");
        let token = format!("{LEASE_TOKEN_PREFIX}{job_id}.{LEASE_SECRET}");
        let now = Utc::now().timestamp_micros();
        let (folder_id, ..) = folders::get_or_create_with(
            conn,
            &org,
            Folder {
                folder_id: "default".into(),
                name: "default".into(),
                ..Default::default()
            },
            FolderType::Synthetics,
        )
        .await
        .unwrap();
        synthetics_checks::insert_row(
            conn,
            &org,
            &job_id,
            &Synthetic {
                folder_id: folder_id.to_string(),
                ..Default::default()
            },
        )
        .await
        .unwrap();
        synthetics_runs::ActiveModel {
            id: Set(job_id.clone()),
            synthetics_id: Set(job_id.clone()),
            org_id: Set(org.clone()),
            scheduled_ts: Set(now),
            created_at: Set(now),
            ..Default::default()
        }
        .insert(conn)
        .await
        .unwrap();
        ActiveModel {
            id: Set(job_id.clone()),
            synthetics_id: Set(job_id.clone()),
            org_id: Set(org.clone()),
            location: Set("location".into()),
            pool: Set("pool".into()),
            scheduled_ts: Set(now),
            valid_until: Set(now + 60_000_000),
            status: Set(1),
            lease_expires_at: Set(Some(now + 60_000_000)),
            run_id: Set(job_id.clone()),
            lease_token_sha256: Set(Some(token_sha256(&token))),
            lease_issuer: Set(Some(LeaseIssuer::Dispatcher.as_str().into())),
            ..Default::default()
        }
        .insert(conn)
        .await
        .unwrap();

        for user_id in ["caller@example.com", "other@example.com"] {
            for route in ["resolve", "ack", "artifact-urls", "upload"] {
                let checked = validate_credentials(
                    user_id,
                    &token,
                    &format!("{org}/synthetics/jobs/{route}"),
                    None,
                    &Method::POST,
                    false,
                )
                .await
                .unwrap();
                assert!(checked.is_valid);
                assert_eq!(checked.user_email, "synthetics-lease");
                assert_eq!(checked.user_name, "synthetics-lease");
                assert_eq!(checked.given_name, "synthetics-lease");
            }
        }
        synthetics_checks::delete(conn, &org, &job_id)
            .await
            .unwrap();
        infra::table::entity::folders::Entity::delete_by_id(folder_id.to_string())
            .exec(conn)
            .await
            .unwrap();
    }

    #[test]
    fn lease_routes_accept_only_job_attempt_posts() {
        for route in ["resolve", "ack", "artifact-urls", "upload"] {
            assert!(is_lease_route(
                &Method::POST,
                &["org", "synthetics", "jobs", route]
            ));
        }
        assert!(!is_lease_route(
            &Method::GET,
            &["org", "synthetics", "jobs", "resolve"]
        ));
        for path in [
            &["org", "synthetics", "jobs", "lease"][..],
            &["org", "synthetics", "agent", "register"],
            &["org", "synthetics", "checks"],
            &["org", "synthetics", "jobs", "resolve", "more"],
        ] {
            assert!(!is_lease_route(&Method::POST, path));
        }
    }

    #[tokio::test]
    async fn splunk_scheme_is_rejected_on_the_api_tree() {
        // §12.1: a Splunk collector GUID must never authenticate an /api route.
        // This holds structurally — `Splunk` matches no branch in
        // oo_validator_internal and falls through to Unauthorized.
        let req_data = RequestData {
            route: Some("/api/{org_id}/_bulk".to_string()),
            uri: "/orgb/_bulk".parse::<Uri>().unwrap(),
            method: Method::POST,
            headers: HeaderMap::new(),
        };
        let auth_info = AuthExtractor {
            auth: "Splunk 7b3d9f2c-4a11-4e55-9c8b-2f6a01c34d90".to_string(),
            method: "POST".to_string(),
            o2_type: "stream".to_string(),
            org_id: "orgb".to_string(),
            bypass_check: true,
            parent_id: String::new(),
            use_all_org: false,
            use_self_context: false,
            use_self_parent: false,
            feature: None,
        };

        let result = oo_validator(&req_data, &auth_info).await;
        assert!(matches!(result, Err(AuthError::Unauthorized(_))));
    }

    #[tokio::test]
    async fn auth_ext_token_without_its_prefix_is_rejected() {
        let now = Utc::now().timestamp();
        let req_data = RequestData {
            route: Some("/api/{org_id}/streams".to_string()),
            uri: "/default/streams".parse::<Uri>().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        };
        for auth in [
            format!(
                r#"{{"auth_ext":"x","refresh_token":"","request_time":{now},"expires_in":300}}"#
            ),
            format!(
                r#"{{"refresh_token":"","expires_in":300,"request_time":{now},"auth_ext":"x"}}"#
            ),
        ] {
            let auth_info = AuthExtractor::bypass(auth.clone(), String::new());
            assert!(
                matches!(
                    oo_validator(&req_data, &auth_info).await,
                    Err(AuthError::Unauthorized(_))
                ),
                "{auth} must be refused"
            );
        }
    }

    #[tokio::test]
    async fn cloud_ingest_credentials_without_a_colon_are_rejected() {
        let encoded = base64::encode("nocolon");
        let mut headers = HeaderMap::new();
        headers.insert("X-Amz-Firehose-Access-Key", encoded.parse().unwrap());
        let aws = RequestData {
            route: Some("/aws/{org_id}/{stream_name}/_kinesis_firehose".to_string()),
            uri: "/default/mystream/_kinesis_firehose"
                .parse::<Uri>()
                .unwrap(),
            method: Method::POST,
            headers,
        };
        assert!(matches!(
            validator_aws(&aws).await,
            Err(AuthError::Unauthorized(_))
        ));

        let query: String = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("API-Key", &encoded)
            .finish();
        let gcp = RequestData {
            route: Some("/gcp/{org_id}/{stream_name}/_sub".to_string()),
            uri: format!("/default/mystream/_sub?{query}")
                .parse::<Uri>()
                .unwrap(),
            method: Method::POST,
            headers: HeaderMap::new(),
        };
        assert!(matches!(
            validator_gcp(&gcp).await,
            Err(AuthError::Unauthorized(_))
        ));
    }

    #[tokio::test]
    async fn splunk_guid_as_a_basic_password_is_rejected() {
        // A GUID is not an `o2oi_` token and is not a user password, so Basic
        // with it must fail too.
        let req_data = RequestData {
            route: Some("/api/{org_id}/_bulk".to_string()),
            uri: "/orgb/_bulk".parse::<Uri>().unwrap(),
            method: Method::POST,
            headers: HeaderMap::new(),
        };
        let credential = config::utils::base64::encode(
            "someone@example.com:7b3d9f2c-4a11-4e55-9c8b-2f6a01c34d90",
        );
        let auth_info = AuthExtractor {
            auth: format!("Basic {credential}"),
            method: "POST".to_string(),
            o2_type: "stream".to_string(),
            org_id: "orgb".to_string(),
            bypass_check: true,
            parent_id: String::new(),
            use_all_org: false,
            use_self_context: false,
            use_self_parent: false,
            feature: None,
        };

        let result = oo_validator(&req_data, &auth_info).await;
        assert!(result.is_err());
    }

    #[test]
    fn extract_rum_token_prefers_query_over_header() {
        let mut query = std::collections::HashMap::new();
        query.insert("oo-api-key".to_string(), "query-token".to_string());
        let mut headers = HeaderMap::new();
        headers.insert("oo-api-key", "header-token".parse().unwrap());

        assert_eq!(
            extract_rum_token(&query, &headers).as_deref(),
            Some("query-token")
        );
    }

    #[test]
    fn extract_rum_token_reads_oo_query_param() {
        let mut query = std::collections::HashMap::new();
        query.insert("oo-api-key".to_string(), "tok".to_string());

        assert_eq!(
            extract_rum_token(&query, &HeaderMap::new()).as_deref(),
            Some("tok")
        );
    }

    #[test]
    fn extract_rum_token_reads_o2_query_alias() {
        let mut query = std::collections::HashMap::new();
        query.insert("o2-api-key".to_string(), "tok".to_string());

        assert_eq!(
            extract_rum_token(&query, &HeaderMap::new()).as_deref(),
            Some("tok")
        );
    }

    #[test]
    fn extract_rum_token_falls_back_to_oo_header() {
        let mut headers = HeaderMap::new();
        headers.insert("oo-api-key", "header-token".parse().unwrap());

        assert_eq!(
            extract_rum_token(&std::collections::HashMap::new(), &headers).as_deref(),
            Some("header-token")
        );
    }

    #[test]
    fn extract_rum_token_falls_back_to_o2_header_alias() {
        let mut headers = HeaderMap::new();
        headers.insert("o2-api-key", "header-token".parse().unwrap());

        assert_eq!(
            extract_rum_token(&std::collections::HashMap::new(), &headers).as_deref(),
            Some("header-token")
        );
    }

    #[test]
    fn extract_rum_token_rejects_unrecognized_vendor_api_key_headers() {
        // Only `oo-api-key` and the `o2-api-key` alias authenticate. Accepting any other
        // vendor's API-key header would widen the auth surface to third-party clients, so
        // upstream header names must never be honoured here.
        let mut headers = HeaderMap::new();
        headers.insert("x-vendor-api-key", "third-party-token".parse().unwrap());
        headers.insert("api-key", "third-party-token".parse().unwrap());

        assert_eq!(
            extract_rum_token(&std::collections::HashMap::new(), &headers),
            None
        );
    }

    #[test]
    fn extract_rum_token_returns_none_when_absent() {
        assert_eq!(
            extract_rum_token(&std::collections::HashMap::new(), &HeaderMap::new()),
            None
        );
    }

    #[tokio::test]
    async fn test_validation_response_builder_from_db_user() {
        let user = DBUser {
            email: "test@email.com".into(),
            first_name: "first_name".into(),
            last_name: "last_name".into(),
            password: "some_pass".into(),
            salt: "some_salt".into(),
            organizations: vec![],
            is_external: false,
            password_ext: Some("some_pass_ext".into()),
        };

        let resp_from_builder = TokenValidationResponseBuilder::from_db_user(&user).build();

        let resp = TokenValidationResponse {
            is_valid: true,
            user_email: user.email,
            is_internal_user: !user.is_external,
            user_role: None,
            user_name: user.first_name.to_owned(),
            family_name: user.last_name,
            given_name: user.first_name,
        };

        assert_eq!(resp_from_builder.is_valid, resp.is_valid);
        assert!(resp_from_builder.user_email.eq(&resp.user_email));
        assert_eq!(resp_from_builder.is_internal_user, resp.is_internal_user);
        assert_eq!(resp_from_builder.user_role, resp.user_role);
        assert!(resp_from_builder.user_name.eq(&resp.user_name));
        assert!(resp_from_builder.family_name.eq(&resp.family_name));
        assert!(resp_from_builder.given_name.eq(&resp.given_name));
    }

    #[tokio::test]
    async fn presigned_login_refuses_a_blank_password_ext() {
        let salt = "openobserve";
        let req_time = "1700000000".to_string();
        let user = |password_ext: &str| DBUser {
            email: "sso@example.com".into(),
            first_name: "Sso".into(),
            last_name: "User".into(),
            password: "".into(),
            salt: "".into(),
            organizations: vec![],
            is_external: true,
            password_ext: Some(password_ext.into()),
        };

        let real_ext = get_hash("Complexpass#123", salt);
        let genuine = password_ext_credential(&real_ext, &req_time, 300, salt);
        assert!(
            validate_user_from_db(Ok(user(&real_ext)), &genuine, Some(&req_time), 300, salt)
                .await
                .unwrap()
                .is_valid
        );

        // An empty password_ext needs no secret to hash, so it must not back a login.
        let unbacked = password_ext_credential("", &req_time, 300, salt);
        assert!(
            validate_user_from_db(Ok(user("")), &unbacked, Some(&req_time), 300, salt)
                .await
                .is_err(),
            "an empty password_ext must not back a presigned login"
        );
    }

    #[tokio::test]
    async fn test_validation_response_default() {
        let actual = TokenValidationResponse {
            is_valid: false,
            user_email: "".to_string(),
            is_internal_user: false,
            user_role: None,
            user_name: "".to_string(),
            family_name: "".to_string(),
            given_name: "".to_string(),
        };
        let expected1 = TokenValidationResponseBuilder::new().build();
        let expected2 = TokenValidationResponse::default();

        assert!(actual == expected1);
        assert!(actual == expected2);
        assert!(expected1 == expected2);
    }

    /// Regression test for GHSA-wffq-g8qf-ccmv: an enabled org ingestion token
    /// (`o2oi_` prefix) must be rejected on data-bearing *read* endpoints whose
    /// path merely *contains* an ingestion word (e.g. the `traces`/`logs`/
    /// `metrics` segments), while every legitimate ingestion path the token
    /// could reach before the fix — POST writes and the static Elasticsearch
    /// handshake/setup stubs — keeps working.
    #[tokio::test]
    async fn test_org_ingestion_token_rejected_on_read_paths() {
        let org_id = "default";
        let token = "o2oi_regression_ghsa_wffq_g8qf_ccmv";

        // Seed the org ingestion token cache to hit the enabled-token branch
        // without a DB lookup (disabled/deleted tokens are never cached).
        ORG_INGESTION_TOKENS.insert(format!("{org_id}/{token}"), "regression-token".to_string());

        // --- The bypass: data-bearing GET reads must be rejected. ---
        for (path, route) in [
            (
                "default/mystream/traces/latest", // the exact route from the report
                "/api/{org_id}/{stream_name}/traces/latest",
            ),
            (
                "default/mystream/traces/latest_stream",
                "/api/{org_id}/{stream_name}/traces/latest_stream",
            ),
            (
                "default/mystream/traces/session",
                "/api/{org_id}/{stream_name}/traces/session",
            ),
            (
                "default/mystream/traces/user",
                "/api/{org_id}/{stream_name}/traces/user",
            ),
            (
                "default/logs/_values",
                "/api/{org_id}/{stream_name}/_values",
            ),
            ("default/metrics/latest", "/api/{org_id}/metrics/latest"),
        ] {
            assert!(
                !validate_credentials(
                    "collector@example.com",
                    token,
                    path,
                    Some(route),
                    &Method::GET,
                    false,
                )
                .await
                .unwrap()
                .is_valid,
                "org ingestion token must not read GET /{path}"
            );
        }

        // --- Writes: every real POST ingestion route is accepted, incl. the ES
        // template/data-stream/ingest-pipeline POST-create stubs (whose `{name}`
        // is the last segment, so the old last-segment rule would have missed
        // them — the route table matches them by shape). ---
        for (path, route) in [
            ("default/traces", "/api/{org_id}/traces"),
            ("default/_bulk", "/api/{org_id}/_bulk"),
            (
                "default/mystream/_json",
                "/api/{org_id}/{stream_name}/_json",
            ),
            ("default/_hec", "/api/{org_id}/_hec"),
            ("default/loki/api/v1/push", "/api/{org_id}/loki/api/v1/push"),
            ("default/v1/logs", "/api/{org_id}/v1/logs"),
            (
                "default/prometheus/api/v1/write",
                "/api/{org_id}/prometheus/api/v1/write",
            ),
            (
                "default/mystream/_kinesis_firehose",
                "/aws/{org_id}/{stream_name}/_kinesis_firehose",
            ),
            ("default/mystream/_sub", "/gcp/{org_id}/{stream_name}/_sub"),
            (
                "default/_index_template/filebeat-7",
                "/api/{org_id}/_index_template/{name}",
            ),
            (
                "default/_data_stream/filebeat-7",
                "/api/{org_id}/_data_stream/{name}",
            ),
            (
                "default/_ingest/pipeline/filebeat-7",
                "/api/{org_id}/_ingest/pipeline/{name}",
            ),
        ] {
            assert!(
                validate_credentials(
                    "collector@example.com",
                    token,
                    path,
                    Some(route),
                    &Method::POST,
                    false,
                )
                .await
                .unwrap()
                .is_valid,
                "org ingestion token must be accepted on POST /{path}"
            );
        }

        // A bare `POST /{org}` is NOT a real ingestion route (only `GET /{org}/`
        // exists — the ES ping), so it must be rejected.
        assert!(
            !validate_credentials(
                "collector@example.com",
                token,
                "default",
                Some("/api/{org_id}"),
                &Method::POST,
                false,
            )
            .await
            .unwrap()
            .is_valid,
            "org ingestion token must not be accepted on bare POST /{{org}}"
        );

        // --- Reads: only the static Elasticsearch handshake/setup stubs (and
        // the bare ES root ping) are reachable so ES ingestion clients connect
        // and load templates. These return no user data. ---
        for (path, route, method) in [
            ("default/", "/api/{org_id}/", Method::GET),
            ("default/", "/api/{org_id}/", Method::HEAD),
            ("default/_license", "/api/{org_id}/_license", Method::GET),
            ("default/_xpack", "/api/{org_id}/_xpack", Method::GET),
            (
                "default/_ilm/policy/filebeat-7",
                "/api/{org_id}/_ilm/policy/{name}",
                Method::GET,
            ),
            (
                "default/_index_template/filebeat-7",
                "/api/{org_id}/_index_template/{name}",
                Method::GET,
            ),
            (
                "default/_data_stream/filebeat-7",
                "/api/{org_id}/_data_stream/{name}",
                Method::HEAD,
            ),
            (
                "default/_ingest/pipeline/filebeat-7",
                "/api/{org_id}/_ingest/pipeline/{name}",
                Method::GET,
            ),
        ] {
            assert!(
                validate_credentials(
                    "collector@example.com",
                    token,
                    path,
                    Some(route),
                    &method,
                    false,
                )
                .await
                .unwrap()
                .is_valid,
                "org ingestion token must be accepted on {method} /{path}"
            );
        }

        // The ES ping requires the trailing slash. Bare `GET /{org}` (no slash)
        // is a single-segment path that must NOT be treated as ingestion — else
        // the token would authenticate on top-level routes like `/organizations`.
        assert!(
            !validate_credentials(
                "collector@example.com",
                token,
                "default",
                Some("/api/{org_id}"),
                &Method::GET,
                false,
            )
            .await
            .unwrap()
            .is_valid,
            "org ingestion token must not be accepted on bare GET /{{org}} (no trailing slash)"
        );

        // --- Negatives: a POST to a non-ingestion path, and non-ingestion
        // methods, stay out. ---
        assert!(
            !validate_credentials(
                "collector@example.com",
                token,
                "default/dashboards",
                Some("/api/{org_id}/dashboards"),
                &Method::POST,
                false,
            )
            .await
            .unwrap()
            .is_valid,
            "org ingestion token must not POST to non-ingestion paths"
        );

        // PUT/DELETE are never ingestion, even on a path containing an
        // ingestion word — the token must not act as a general-purpose key.
        for method in [Method::PUT, Method::DELETE] {
            assert!(
                !validate_credentials(
                    "collector@example.com",
                    token,
                    "default/traces",
                    Some("/api/{org_id}/traces"),
                    &method,
                    false,
                )
                .await
                .unwrap()
                .is_valid,
                "org ingestion token must not be accepted on {method} /default/traces"
            );
        }

        // OpAMP is an ingestion-write row, yet only `o2ft_` tokens may manage collectors.
        for method in [Method::GET, Method::POST] {
            assert!(
                !validate_credentials(
                    "collector@example.com",
                    token,
                    "default/v1/opamp",
                    Some("/api/{org_id}/v1/opamp"),
                    &method,
                    false,
                )
                .await
                .unwrap()
                .is_valid,
                "org ingestion token must not be accepted on {method} /default/v1/opamp"
            );
        }

        // A management write whose last segment is an ingestion literal is not ingestion.
        for (path, route) in [
            ("default/kv/_json", "/api/{org_id}/kv/{key}"),
            (
                "default/streams/_sub",
                "/api/{org_id}/streams/{stream_name}",
            ),
            (
                "default/enrichment_tables/_sub",
                "/api/{org_id}/enrichment_tables/{table_name}",
            ),
        ] {
            assert!(
                !validate_credentials(
                    "collector@example.com",
                    token,
                    path,
                    Some(route),
                    &Method::POST,
                    false,
                )
                .await
                .unwrap()
                .is_valid,
                "org ingestion token must not be accepted on POST {route} as /{path}"
            );
        }

        ORG_INGESTION_TOKENS.remove(&format!("{org_id}/{token}"));
    }

    #[tokio::test]
    async fn the_http_fallback_never_caches_a_writer_token() {
        static ONCE: tokio::sync::OnceCell<()> = tokio::sync::OnceCell::const_new();
        ONCE.get_or_init(|| async {
            std::fs::create_dir_all(&config::get_config().common.data_db_dir).expect("db dir");
            infra::db_init().await.expect("meta store");
            infra::table::migrate().await.expect("migrations");
        })
        .await;
        let org = format!("demo-org-fallback-{}", config::utils::time::now_micros());
        let writer = openobserve_core::ingestion_tokens::create_token(
            &org,
            "_o2_alert_calibration",
            "",
            "system",
            false,
        )
        .await
        .unwrap();
        ORG_INGESTION_TOKENS.remove(&format!("{org}/{}", writer.token));
        let path = format!("{org}/default/_json");
        let checked = validate_credentials(
            "alert_calibration@system.local",
            &writer.token,
            &path,
            Some("/api/{org_id}/{stream_name}/_json"),
            &Method::POST,
            false,
        )
        .await
        .unwrap();
        assert!(!checked.is_valid);
        assert!(
            !ORG_INGESTION_TOKENS.contains_key(&format!("{org}/{}", writer.token)),
            "the fallback cached a writer token"
        );
    }

    #[tokio::test]
    async fn writer_tokens_are_refused_on_http() {
        let token = "o2oi_writer_on_http";
        ORG_INGESTION_TOKENS.insert(
            format!("demo-org/{token}"),
            "_o2_alert_calibration".to_string(),
        );
        for (path, route) in [
            (
                "demo-org/default/_json",
                "/api/{org_id}/{stream_name}/_json",
            ),
            (
                "demo-org/_o2_alert_calibration_digests/_json",
                "/api/{org_id}/{stream_name}/_json",
            ),
            ("demo-org/v1/logs", "/api/{org_id}/v1/logs"),
            ("demo-org/_bulk", "/api/{org_id}/_bulk"),
        ] {
            let checked = validate_credentials(
                "alert_calibration@system.local",
                token,
                path,
                Some(route),
                &Method::POST,
                false,
            )
            .await
            .unwrap();
            assert!(!checked.is_valid, "a writer token was accepted on {path}");
        }
        ORG_INGESTION_TOKENS.remove(&format!("demo-org/{token}"));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn fleet_token_is_valid_only_on_its_org_writes_while_fleet_is_on() {
        use o2_enterprise::enterprise::fleet::enrollment::{CachedToken, ENROLLMENT, hash_token};

        let cached = |id: &str, revoked: bool| CachedToken {
            id: id.to_string(),
            org_id: "default".to_string(),
            name: format!("fleet-{id}"),
            fleet_id: "default".to_string(),
            created_at: 1,
            expires_at: None,
            revoked,
            loaded_at: std::time::Instant::now(),
        };
        let live = "o2ft_validator_live_0123456789abcdef0";
        let revoked = "o2ft_validator_revoked_0123456789abc";
        let hash = hash_token;
        ENROLLMENT.cache_token(hash(live), cached("live", false));
        ENROLLMENT.cache_token(hash(revoked), cached("revoked", true));
        let check = |enabled: bool,
                     token: &'static str,
                     method: Method,
                     path: &'static str,
                     route: &'static str| async move {
            let org = path.split('/').next();
            fleet_token_response_with(enabled, "agent", token, org, &method, path, Some(route))
                .await
                .is_valid
        };

        for (method, path, route) in [
            (Method::GET, "default/v1/opamp", "/api/{org_id}/v1/opamp"),
            (Method::POST, "default/v1/opamp", "/api/{org_id}/v1/opamp"),
            (Method::POST, "default/v1/logs", "/api/{org_id}/v1/logs"),
            (
                Method::POST,
                "default/v1/metrics",
                "/api/{org_id}/v1/metrics",
            ),
        ] {
            assert!(
                check(true, live, method.clone(), path, route).await,
                "{method} /{path}"
            );
        }
        let valid = fleet_token_response_with(
            true,
            "agent",
            live,
            Some("default"),
            &Method::POST,
            "default/v1/opamp",
            Some("/api/{org_id}/v1/opamp"),
        )
        .await;
        assert_eq!(
            (
                valid.user_email.as_str(),
                valid.is_internal_user,
                valid.user_role
            ),
            ("agent", true, None)
        );
        assert_eq!(valid.given_name, "fleet-live");

        let opamp = "/api/{org_id}/v1/opamp";
        for (method, path, route) in [
            (Method::POST, "other/v1/opamp", opamp),
            (
                Method::GET,
                "default/mystream/traces/latest",
                "/api/{org_id}/{stream_name}/traces/latest",
            ),
            (Method::GET, "default/", "/api/{org_id}/"),
            (Method::POST, "default/kv/_json", "/api/{org_id}/kv/{key}"),
        ] {
            assert!(
                !check(true, live, method.clone(), path, route).await,
                "{method} /{path}"
            );
        }
        assert!(!check(true, revoked, Method::POST, "default/v1/opamp", opamp).await);
        assert!(!check(false, live, Method::POST, "default/v1/opamp", opamp).await);
    }

    #[tokio::test]
    async fn test_bypass_route_still_enforces_allow_static_token_policy() {
        let org_id = "default";
        let sa_email = "sa-nostatic@example.com";
        let token = "sa_static_token_nostatic_test";

        let _ = get_orm_client_rw().await;
        let _ = infra_db::create_table().await;
        let _ = infra_table::create_user_tables().await;
        let _ = organization::check_and_create_org_without_ofga(org_id).await;

        // The production recipe for a session-only service account: user record
        // plus org membership with allow_static_token=false.
        users::create_service_account_if_not_exists(sa_email)
            .await
            .unwrap();
        db::org_users::add_with_flags(
            org_id,
            sa_email,
            config::meta::user::UserRole::ServiceAccount,
            token,
            None,
            false,
        )
        .await
        .unwrap();

        // On a permission-bypass route (bypass_check=true), the raw static
        // token must still be rejected: bypass_check must not double as
        // from_session and skip the allow_static_token policy.
        let req_data = RequestData {
            route: None,
            uri: "/default/config".parse().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        };
        let auth_info = AuthExtractor::bypass(String::new(), String::new());
        assert!(
            validator(&req_data, sa_email, token, &auth_info, "", false)
                .await
                .is_err(),
            "static token with allow_static_token=false must be rejected on bypass routes"
        );

        // The same credentials through an assume_service_account session
        // (from_session=true) are accepted.
        assert!(
            validate_credentials(sa_email, token, "default/config", None, &Method::GET, true)
                .await
                .unwrap()
                .is_valid,
            "assume_service_account sessions must still authenticate"
        );
    }

    #[tokio::test]
    async fn test_forged_session_marker_cannot_bypass_allow_static_token() {
        let org_id = "default";
        let sa_email = "sa-forged-marker@example.com";
        let token = "sa_static_token_forged_marker_test";

        let _ = get_orm_client_rw().await;
        let _ = infra_db::create_table().await;
        let _ = infra_table::create_user_tables().await;
        let _ = organization::check_and_create_org_without_ofga(org_id).await;

        users::create_service_account_if_not_exists(sa_email)
            .await
            .unwrap();
        db::org_users::add_with_flags(
            org_id,
            sa_email,
            config::meta::user::UserRole::ServiceAccount,
            token,
            None,
            false,
        )
        .await
        .unwrap();

        let credentials = base64::encode(&format!("{sa_email}:{token}"));
        let req_data = RequestData {
            route: None,
            uri: "/default/users".parse().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        };
        let plain = AuthExtractor {
            auth: format!("Basic {credentials}"),
            method: "GET".to_string(),
            o2_type: String::new(),
            org_id: String::new(),
            bypass_check: false,
            parent_id: String::new(),
            use_all_org: false,
            use_self_context: false,
            use_self_parent: false,
            feature: None,
        };
        assert!(
            oo_validator(&req_data, &plain).await.is_err(),
            "a disabled static token must be rejected"
        );

        // GHSA-3885-f5c9-86xr: the marker names no live session, so it must buy nothing.
        let forged = AuthExtractor {
            auth: format!("{SESSION_AUTH_MARKER}forged::Basic {credentials}"),
            ..plain.clone()
        };
        assert!(
            oo_validator(&req_data, &forged).await.is_err(),
            "a forged session marker must not bypass the allow_static_token policy"
        );

        // The same marker backed by a real assume_service_account session still authenticates.
        let session_id = "session-forged-marker-test";
        db::session::cache_session(
            session_id,
            &format!("Basic {credentials}"),
            Utc::now().timestamp_micros() + 3_600_000_000,
            Utc::now().timestamp_micros(),
        );
        let genuine = AuthExtractor {
            auth: format!("{SESSION_AUTH_MARKER}{session_id}::Basic {credentials}"),
            ..plain.clone()
        };
        assert!(
            oo_validator(&req_data, &genuine).await.is_ok(),
            "a marker backed by a live session must still authenticate"
        );
    }

    #[tokio::test]
    async fn test_validate() {
        let org_id = "default";
        let user_id = "user1@example.com";
        let init_user = "root@example.com";
        let pwd = "Complexpass#123";

        // Initialize ORM client and clear database tables for test isolation
        let _ = get_orm_client_ro().await;
        let _ = infra::table::org_users::clear().await;
        let _ = infra::table::users::clear().await;
        let _ = infra::table::organizations::clear().await;
        // The row cache outlives the clear, so an org an earlier test made would not be recreated.
        infra::table::organizations::invalidate_cache(Some(org_id)).await;
        let _ = infra_db::create_table().await;
        let _ = infra_table::create_user_tables().await;
        let _ = organization::check_and_create_org_without_ofga(org_id).await;

        // Clear global caches to ensure test isolation
        USERS.clear();
        ORG_USERS.clear();
        let _ = users::create_root_user_if_not_exists(
            org_id,
            UserRequest {
                email: init_user.to_string(),
                password: pwd.to_string(),
                role: common::meta::user::UserOrgRole {
                    base_role: config::meta::user::UserRole::Root,
                    custom_role: None,
                },
                first_name: "root".to_owned(),
                last_name: "".to_owned(),
                is_external: false,
                token: None,
            },
        )
        .await;
        let _ = users::post_user(
            org_id,
            UserRequest {
                email: user_id.to_string(),
                password: pwd.to_string(),
                role: common::meta::user::UserOrgRole {
                    base_role: config::meta::user::UserRole::Admin,
                    custom_role: None,
                },
                first_name: "root".to_owned(),
                last_name: "".to_owned(),
                is_external: true,
                token: None,
            },
            init_user,
        )
        .await;

        assert!(
            validate_credentials(init_user, pwd, "default/_bulk", None, &Method::POST, false)
                .await
                .unwrap()
                .is_valid
        );
        assert!(
            !validate_credentials("", pwd, "default/_bulk", None, &Method::POST, false)
                .await
                .unwrap()
                .is_valid
        );
        assert!(
            !validate_credentials("", pwd, "/", None, &Method::GET, false)
                .await
                .unwrap()
                .is_valid
        );
        assert!(
            !validate_credentials(user_id, pwd, "/", None, &Method::GET, false)
                .await
                .unwrap()
                .is_valid
        );
        assert!(
            !validate_credentials(user_id, "x", "default/user", None, &Method::GET, false)
                .await
                .unwrap()
                .is_valid
        );
        assert!(validate_user(init_user, pwd).await.unwrap().is_valid);
        for method in [Method::GET, Method::POST] {
            assert!(
                !validate_credentials(init_user, pwd, "default/v1/opamp", None, &method, false)
                    .await
                    .unwrap()
                    .is_valid,
                "a login must not manage collectors on {method}"
            );
        }
        let stored_ext = get_hash(pwd, &config::get_ext_auth_salt());
        for (path, route, method) in [
            ("default/_bulk", "/api/{org_id}/_bulk", Method::POST),
            ("default/streams", "/api/{org_id}/streams", Method::GET),
        ] {
            assert!(
                !validate_credentials(init_user, &stored_ext, path, Some(route), &method, false)
                    .await
                    .unwrap()
                    .is_valid,
                "the stored password_ext must not work as a password on {method} /{path}"
            );
        }

        exercise_empty_password_rejected(org_id).await;
        exercise_saltless_sso_user_refused(org_id).await;
        exercise_path_org_is_the_routed_org().await;
        exercise_object_named_organizations_stays_in_its_org(org_id).await;
        exercise_user_path_refusal_is_a_role_refusal(org_id).await;

        let static_token = users::get_user(Some(org_id), init_user)
            .await
            .unwrap()
            .token;
        assert!(
            validate_credentials(
                init_user,
                &static_token,
                "default/v1/logs",
                Some("/api/{org_id}/v1/logs"),
                &Method::POST,
                false
            )
            .await
            .unwrap()
            .is_valid
        );
        assert!(
            !validate_credentials(
                init_user,
                &static_token,
                "default/v1/opamp",
                Some("/api/{org_id}/v1/opamp"),
                &Method::POST,
                false
            )
            .await
            .unwrap()
            .is_valid,
            "a user's ingestion-only static token must not manage collectors"
        );
        fleet_prefixed_password_never_reaches_the_user_lookup(org_id, init_user).await;
        exercise_root_creates_an_org_only_on_an_ingestion_route(init_user, pwd).await;

        #[cfg(feature = "enterprise")]
        exercise_lockout(org_id, init_user, pwd).await;
    }

    async fn exercise_root_creates_an_org_only_on_an_ingestion_route(root_user: &str, pwd: &str) {
        // `is_root_user` reads the org-user cache, which nothing populates under test.
        ORG_USERS.insert(
            format!("{DEFAULT_ORG}/{root_user}"),
            infra::table::org_users::OrgUserRecord {
                role: config::meta::user::UserRole::Root,
                token: "root_token".to_string(),
                rum_token: None,
                org_id: DEFAULT_ORG.to_string(),
                email: root_user.to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
        let credentials = base64::encode(&format!("{root_user}:{pwd}"));
        let auth = AuthExtractor::bypass(format!("Basic {credentials}"), String::new());
        for (org, uri, route, created) in [
            (
                "autoviakv",
                "/autoviakv/kv/_json",
                "/api/{org_id}/kv/{key}",
                false,
            ),
            (
                "autoviabulk",
                "/autoviabulk/_bulk",
                "/api/{org_id}/_bulk",
                true,
            ),
        ] {
            let result = oo_validator(&post_request(uri, route, HeaderMap::new()), &auth).await;
            assert_eq!(result.is_ok(), created, "root POST {uri}");
            assert_eq!(
                organization::get_org(org).await.is_some(),
                created,
                "org {org}"
            );
        }
    }

    // NULL `password_ext`, exactly as the SRE-agent service-account migration writes it.
    async fn seed_user_without_password_ext(
        org_id: &str,
        email: &str,
        role: UserRole,
        pwd: &str,
        token: &str,
    ) {
        let salt = "no-ext-salt";
        infra::table::users::add(infra::table::users::UserRecord {
            email: email.to_string(),
            first_name: "No".to_string(),
            last_name: "Ext".to_string(),
            password: get_hash(pwd, salt),
            salt: salt.to_string(),
            is_root: false,
            password_ext: None,
            user_type: UserType::Internal,
            created_at: 0,
            updated_at: 0,
            must_reset_password: false,
            password_reset_reason: None,
            flagged_at: None,
            password_updated_at: None,
        })
        .await
        .unwrap();
        db::org_users::add_with_flags(org_id, email, role, token, None, true)
            .await
            .unwrap();
    }

    // The user lookup ignores case and the email comparison does not, which reaches this refusal.
    async fn exercise_user_path_refusal_is_a_role_refusal(org_id: &str) {
        let pwd = "Complexpass#123";
        let login = "Path-Viewer@example.com";
        let stored = login.to_lowercase();
        seed_user_without_password_ext(org_id, &stored, UserRole::Viewer, pwd, "path-viewer").await;
        let path = "default/stream/traces/user";
        let refused = validate_credentials(login, pwd, path, None, &Method::GET, false).await;
        assert!(
            matches!(&refused, Err(AuthError::RoleRefused { message, .. }) if message == "Not allowed"),
            "a verified non-admin on a /user path: {:?}",
            refused.map(|res| res.is_valid)
        );
        let bad = validate_credentials(login, "wrong", path, None, &Method::GET, false).await;
        assert!(
            !bad.unwrap().is_valid,
            "a bad password stays a failed login"
        );
    }

    async fn exercise_object_named_organizations_stays_in_its_org(victim_org: &str) {
        let pwd = "Complexpass#123";
        let attacker = "other-org-member@example.com";
        let _ = organization::check_and_create_org_without_ofga("attacker_org").await;
        seed_user_without_password_ext("attacker_org", attacker, UserRole::Admin, pwd, "atk-tok")
            .await;
        assert!(
            validate_credentials(
                attacker,
                pwd,
                "attacker_org/kv/organizations",
                None,
                &Method::GET,
                false
            )
            .await
            .unwrap()
            .is_valid,
            "a member must still reach its own org"
        );
        for (path, method) in [
            ("kv/organizations", Method::GET),
            ("kv/organizations", Method::POST),
            ("alerts/templates/organizations", Method::GET),
            ("functions/organizations", Method::PUT),
            ("enrichment_tables/organizations", Method::POST),
            ("streams/organizations", Method::DELETE),
            ("organizations", Method::DELETE),
        ] {
            let path = format!("{victim_org}/{path}");
            assert!(
                !validate_credentials(attacker, pwd, &path, None, &method, false)
                    .await
                    .unwrap()
                    .is_valid,
                "GHSA-29xv-5rx7-5q7v: a non-member was accepted on {method} /{path}"
            );
        }
    }

    // Each URI is what the auth layer sees once axum has stripped its mount.
    async fn exercise_path_org_is_the_routed_org() {
        let pwd = "Complexpass#123";
        let member = "kv-member@example.com";
        for org in ["kv", "api", "aws", "gcp"] {
            let _ = organization::check_and_create_org_without_ofga(org).await;
        }
        // `v2` is reserved for new orgs, so it is seeded as an org that predates the reservation.
        let _ = infra::table::organizations::add(
            "v2",
            "v2",
            config::meta::organization::OrganizationType::Custom,
        )
        .await;
        assert!(
            organization::get_org("v2").await.is_some(),
            "org v2 is not seeded"
        );
        seed_user_without_password_ext("kv", member, UserRole::Admin, pwd, "kv-member-tok").await;
        let credentials = base64::encode(&format!("{member}:{pwd}"));
        let basic = AuthExtractor::bypass(format!("Basic {credentials}"), String::new());

        let mut failures = routed_org_failures(&basic, "Basic").await;
        let mut firehose = HeaderMap::new();
        firehose.insert("X-Amz-Firehose-Access-Key", credentials.parse().unwrap());
        if validator_aws(&post_request(
            "/aws/kv/_kinesis_firehose",
            "/aws/{org_id}/{stream_name}/_kinesis_firehose",
            firehose,
        ))
        .await
        .is_ok()
        {
            failures.push("POST /aws/aws/kv/_kinesis_firehose: accepted for org aws".to_string());
        }
        let query: String = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("API-Key", &credentials)
            .finish();
        if validator_gcp(&post_request(
            &format!("/gcp/kv/_sub?{query}"),
            "/gcp/{org_id}/{stream_name}/_sub",
            HeaderMap::new(),
        ))
        .await
        .is_ok()
        {
            failures.push("POST /gcp/gcp/kv/_sub: accepted for org gcp".to_string());
        }
        #[cfg(feature = "enterprise")]
        {
            let sso_member = sso_member_of_kv().await;
            failures.extend(routed_org_failures(&dex_bearer_for(sso_member).await, "Bearer").await);
        }
        assert!(failures.is_empty(), "{failures:#?}");
    }

    fn post_request(uri: &str, route: &str, headers: HeaderMap) -> RequestData {
        RequestData {
            route: Some(route.to_string()),
            uri: uri.parse().unwrap(),
            method: Method::POST,
            headers,
        }
    }

    // A member of `kv` is served in `kv` and refused by the orgs named like route segments.
    async fn routed_org_failures(auth: &AuthExtractor, scheme: &str) -> Vec<String> {
        const KV_ROUTE: &str = "/api/{org_id}/kv/{key}";
        let mut failures = vec![];
        if oo_validator(
            &post_request("/kv/kv/note", KV_ROUTE, HeaderMap::new()),
            auth,
        )
        .await
        .is_err()
        {
            failures.push(format!(
                "{scheme} POST /api/kv/kv/note: a member of kv was refused in kv"
            ));
        }
        for (served, uri) in [("api", "/api/kv/note"), ("v2", "/v2/kv/note")] {
            if oo_validator(&post_request(uri, KV_ROUTE, HeaderMap::new()), auth)
                .await
                .is_ok()
            {
                failures.push(format!(
                    "{scheme} POST /api{uri}: a member of kv was accepted for org {served}"
                ));
            }
        }
        failures
    }

    // A native member is refused on every Dex path, so the Bearer case needs an SSO-created one.
    #[cfg(feature = "enterprise")]
    async fn sso_member_of_kv() -> &'static str {
        let email = "kv-sso-member@example.com";
        infra::table::users::add(infra::table::users::UserRecord {
            email: email.to_string(),
            first_name: "Sso".to_string(),
            last_name: "Member".to_string(),
            password: String::new(),
            salt: String::new(),
            is_root: false,
            password_ext: Some(String::new()),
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
        db::org_users::add_with_flags("kv", email, UserRole::Admin, "kv-sso-tok", None, true)
            .await
            .unwrap();
        email
    }

    // Serves the fixed test key below as the Dex JWKS, so a bearer token minted here verifies, and
    // binds its Dex subject first: a request passes only on a live binding.
    #[cfg(feature = "enterprise")]
    async fn dex_bearer_for(email: &str) -> AuthExtractor {
        use jsonwebtoken::{EncodingKey, Header, encode};
        use o2_dex::{
            config::{JWKS, get_config as get_dex_config},
            meta::auth::CachedJwks,
        };

        let dex = get_dex_config();
        JWKS.write().await.insert(
            format!("{}{}", dex.dex_url, dex.dex_keys_ep_suffix),
            CachedJwks {
                content: TEST_DEX_JWKS.to_string(),
                fetched_at: Utc::now(),
                max_age: std::time::Duration::from_secs(3600),
                ..Default::default()
            },
        );
        let mut proto = vec![0x0a, email.len() as u8];
        proto.extend(email.bytes());
        proto.extend([0x12, 5]);
        proto.extend(b"local");
        let sub =
            ::base64::Engine::encode(&::base64::engine::general_purpose::URL_SAFE_NO_PAD, proto);
        let subject = crate::auth::sso_identity::binding_subject(&sub).unwrap();
        let (identity, subject_kind) =
            crate::auth::sso_binding::identity_for(&subject, None, email);
        let now = Utc::now().timestamp();
        let binding = db::sso_binding::Binding {
            identity,
            email: email.to_string(),
            state: db::sso_binding::BindingState::Bound,
            subject_kind,
            bind_method: db::sso_binding::BindMethod::Sighting,
            remap_from: None,
            sign_up_token: None,
            account_key: None,
            row_region: None,
            rows: Default::default(),
            first: false,
            moved_to: None,
            retired_at: None,
            account_id: infra::table::users::get_id_by_email(email).await.unwrap(),
            created_at: now,
            updated_at: now,
        };
        db::sso_binding::commit(&binding, None, db::sso_binding::EmailGuard::Latest)
            .await
            .unwrap();
        db::sso_binding::cache().await.unwrap();
        let mut header = Header::new(jsonwebtoken::Algorithm::RS256);
        header.kid = Some("test-key".to_string());
        let claims = serde_json::json!({
            "aud": dex.client_id,
            "email": email,
            "sub": sub,
            "iat": now,
            "exp": now + 3600,
        });
        let key = EncodingKey::from_rsa_pem(TEST_DEX_KEY_PEM.as_bytes()).unwrap();
        let token = encode(&header, &claims, &key).unwrap();
        AuthExtractor::bypass(format!("Bearer {token}"), String::new())
    }

    // Stored the way the SSO/Dex callback creates external users: no password, no salt.
    async fn exercise_saltless_sso_user_refused(org_id: &str) {
        let sso_user = "saltless-sso@example.com";
        infra::table::users::add(infra::table::users::UserRecord {
            email: sso_user.to_string(),
            first_name: "Sso".to_string(),
            last_name: "User".to_string(),
            password: String::new(),
            salt: String::new(),
            is_root: false,
            password_ext: Some(String::new()),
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
        db::org_users::add_with_flags(org_id, sso_user, UserRole::Admin, "sso-tok", None, true)
            .await
            .unwrap();

        for guess in ["anything", " "] {
            assert!(
                !validate_credentials(
                    sso_user,
                    guess,
                    "default/streams",
                    None,
                    &Method::GET,
                    false
                )
                .await
                .is_ok_and(|r| r.is_valid)
            );
            assert!(
                !validate_user(sso_user, guess)
                    .await
                    .is_ok_and(|r| r.is_valid)
            );
        }
        let credentials = base64::encode(&format!("{sso_user}:anything"));
        let req_data = RequestData {
            route: Some("/api/{org_id}/streams".to_string()),
            uri: "/default/streams".parse().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        };
        let auth_info = AuthExtractor::bypass(format!("Basic {credentials}"), String::new());
        assert!(oo_validator(&req_data, &auth_info).await.is_err());
    }

    // Folded into `test_validate`: a standalone test clearing the same user tables would race it.
    async fn exercise_empty_password_rejected(org_id: &str) {
        let pwd = "Complexpass#123";
        let sre_agent = "o2-sre-agent.org-default@openobserve.internal";
        let plain_user = "no-ext-user@example.com";
        let blank_token_sa = "blank-token-sa@example.com";
        seed_user_without_password_ext(org_id, sre_agent, UserRole::SreAgent, pwd, "sre-tok").await;
        seed_user_without_password_ext(org_id, plain_user, UserRole::Admin, pwd, "user-tok").await;
        seed_user_without_password_ext(org_id, blank_token_sa, UserRole::ServiceAccount, pwd, "")
            .await;

        assert!(
            validate_credentials(
                plain_user,
                pwd,
                "default/streams",
                None,
                &Method::GET,
                false
            )
            .await
            .unwrap()
            .is_valid,
            "the seeded user must still sign in with its real password"
        );
        let mut accepted = vec![];
        for email in [sre_agent, plain_user, blank_token_sa] {
            for (path, method) in [
                ("default/streams", Method::GET),
                ("default/_search", Method::POST),
                ("default/users", Method::GET),
            ] {
                let res = validate_credentials(email, "", path, None, &method, false).await;
                if res.is_ok_and(|r| r.is_valid) {
                    accepted.push(format!("validate_credentials {email} {method} /{path}"));
                }
            }
        }
        for email in [sre_agent, plain_user] {
            let credentials = base64::encode(&format!("{email}:"));
            let req_data = RequestData {
                route: None,
                uri: "/default/streams".parse().unwrap(),
                method: Method::GET,
                headers: HeaderMap::new(),
            };
            let auth_info = AuthExtractor::bypass(format!("Basic {credentials}"), String::new());
            if oo_validator(&req_data, &auth_info).await.is_ok() {
                accepted.push(format!("oo_validator Basic {email}:"));
            }
        }
        assert!(
            accepted.is_empty(),
            "empty password accepted: {accepted:#?}"
        );
    }

    /// A real user whose password happens to start `o2ft_` still cannot log in with it.
    async fn fleet_prefixed_password_never_reaches_the_user_lookup(org_id: &str, root_user: &str) {
        let user = "fleetpwd@example.com";
        let pwd = "o2ft_Complexpass#123";
        // `is_root_user` reads the org-user cache, which nothing populates under test.
        ORG_USERS.insert(
            format!("{DEFAULT_ORG}/{root_user}"),
            infra::table::org_users::OrgUserRecord {
                role: config::meta::user::UserRole::Root,
                token: "root_token".to_string(),
                rum_token: None,
                org_id: DEFAULT_ORG.to_string(),
                email: root_user.to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
        let _ = users::post_user(
            org_id,
            UserRequest {
                email: user.to_string(),
                password: pwd.to_string(),
                role: common::meta::user::UserOrgRole {
                    base_role: config::meta::user::UserRole::Admin,
                    custom_role: None,
                },
                first_name: "fleet".to_owned(),
                last_name: "".to_owned(),
                is_external: false,
                token: None,
            },
            root_user,
        )
        .await;
        assert!(
            users::get_user(Some(org_id), user).await.is_some(),
            "fixture must create the user"
        );
        for (path, method) in [
            ("default/v1/opamp", Method::POST),
            ("default/v1/logs", Method::POST),
            ("default/user", Method::GET),
        ] {
            assert!(
                !validate_credentials(user, pwd, path, None, &method, false)
                    .await
                    .unwrap()
                    .is_valid,
                "an o2ft_ password reached the user lookup on {method} /{path}"
            );
        }
    }

    /// Root survives any number of wrong passwords, and a locked-out user is refused even once they
    /// present the right one.
    ///
    /// Folded into `test_validate` rather than standing alone: it needs that fixture's root user
    /// and caches, and a second test clearing the same tables would race with it.
    #[cfg(feature = "enterprise")]
    async fn exercise_lockout(org_id: &str, root_user: &str, root_pwd: &str) {
        let locked_user = "lockme@example.com";
        let pwd = "Complexpass#123";
        let _ = infra_table::system_settings::create_table().await;
        // The fixture truncates the user tables but not this one, which outlives the process.
        let _ = infra::table::user_auth_state::delete(locked_user).await;
        let _ = infra::table::user_auth_state::delete(root_user).await;

        // `is_root_user` reads the org-user cache, which nothing populates under test.
        ORG_USERS.insert(
            format!("{DEFAULT_ORG}/{root_user}"),
            infra::table::org_users::OrgUserRecord {
                role: config::meta::user::UserRole::Root,
                token: "root_token".to_string(),
                rum_token: None,
                org_id: DEFAULT_ORG.to_string(),
                email: root_user.to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
        assert!(is_root_user(root_user), "fixture must have a root user");
        let _ = users::post_user(
            org_id,
            UserRequest {
                email: locked_user.to_string(),
                password: pwd.to_string(),
                role: common::meta::user::UserOrgRole {
                    base_role: config::meta::user::UserRole::Admin,
                    custom_role: None,
                },
                first_name: "locked".to_owned(),
                last_name: "".to_owned(),
                is_external: false,
                token: None,
            },
            root_user,
        )
        .await;

        db::password_policy::set_policy(&PasswordPolicy {
            lockout: LockoutPolicy {
                threshold: 2,
                ..Default::default()
            },
            ..Default::default()
        })
        .await
        .unwrap();

        for _ in 0..3 {
            assert_eq!(
                refuse(root_user, "Wrongpass#123").await,
                None,
                "root's failures never carry a retry-after, because they never lock"
            );
        }
        assert!(
            infra::table::user_auth_state::get(root_user)
                .await
                .unwrap()
                .is_none(),
            "root must never acquire lockout state"
        );
        assert!(
            validate_credentials(
                root_user,
                root_pwd,
                "default/_bulk",
                None,
                &Method::POST,
                false
            )
            .await
            .unwrap()
            .is_valid,
            "root is never locked out"
        );

        // Without this the final assertion would also hold for a user who was never created.
        assert!(
            validate_credentials(
                locked_user,
                pwd,
                "default/_bulk",
                None,
                &Method::POST,
                false
            )
            .await
            .unwrap()
            .is_valid,
            "the fixture's user must authenticate before being locked out"
        );
        assert_eq!(
            refuse(locked_user, "Wrongpass#123").await,
            None,
            "a wrong password below the threshold is a plain mismatch"
        );
        let tripped = refuse(locked_user, "Wrongpass#123")
            .await
            .expect("the failure that trips the lock reports it, rather than the next attempt");
        assert!((1..=60).contains(&tripped), "{tripped}s is out of range");

        let refused = refuse(locked_user, pwd)
            .await
            .expect("a locked account is refused even with the right password");
        assert!((1..=60).contains(&refused), "{refused}s is out of range");

        exercise_root_lockout(root_user, root_pwd).await;

        db::password_policy::set_policy(&PasswordPolicy::default())
            .await
            .unwrap();
    }

    /// The same instance with `apply_to_root` on: root loses the exemption it holds above.
    ///
    /// Nothing clears the lockout early — a password change does not touch it — so a locked root
    /// waits out `locked_until` unless an admin clears the row.
    #[cfg(feature = "enterprise")]
    async fn exercise_root_lockout(root_user: &str, root_pwd: &str) {
        db::password_policy::set_policy(&PasswordPolicy {
            lockout: LockoutPolicy {
                threshold: 2,
                ..Default::default()
            },
            apply_to_root: true,
            ..Default::default()
        })
        .await
        .unwrap();

        assert_eq!(refuse(root_user, "Wrongpass#123").await, None);
        let tripped = refuse(root_user, "Wrongpass#123")
            .await
            .expect("root locks like anyone else once the policy applies to it");
        assert!((1..=60).contains(&tripped), "{tripped}s is out of range");
        assert!(
            refuse(root_user, root_pwd).await.is_some(),
            "a locked root is refused even with the right password"
        );
        assert!(
            infra::table::user_auth_state::get(root_user)
                .await
                .unwrap()
                .is_some_and(|state| state.lockout_level == 1),
            "root now carries the lockout state it is exempt from by default"
        );

        let _ = infra::table::user_auth_state::delete(root_user).await;
    }

    /// The seconds a refused login is told to wait, or `None` when it was refused as a plain
    /// mismatch. Panics if the credentials are accepted.
    #[cfg(feature = "enterprise")]
    async fn refuse(user: &str, password: &str) -> Option<i64> {
        match validate_credentials(user, password, "default/_bulk", None, &Method::POST, false)
            .await
        {
            Ok(response) => {
                assert!(!response.is_valid, "{user} was expected to be refused");
                None
            }
            Err(AuthError::Locked { retry_after_secs }) => Some(retry_after_secs),
            Err(e) => panic!("{user} was refused with an unexpected error: {e}"),
        }
    }

    #[test]
    fn a_lockout_answers_429_with_a_retry_after_header() {
        let response = AuthError::Locked {
            retry_after_secs: 42,
        }
        .into_response();

        assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            response.headers().get(header::RETRY_AFTER).unwrap(),
            "42",
            "clients and proxies back off on the header, not on the sentence"
        );
    }

    #[test]
    fn an_unavailable_store_answers_503() {
        let response = AuthError::Unavailable("Service Unavailable".to_string()).into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    }

    #[test]
    fn a_route_check_outage_answers_the_authz_503_not_a_refusal() {
        use openobserve_core::authz::unavailable::UnavailableReason;

        let error = AuthError::authz_unavailable(None, UnavailableReason::Timeout.into());
        assert_eq!(
            error.to_string(),
            "Unavailable: permission service unavailable: Timeout"
        );
        let response = error.into_response();
        assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(response.headers()[header::RETRY_AFTER], "3");
        assert_eq!(response.headers()["x-o2-authz"], "unavailable");
    }

    #[test]
    fn test_get_user_details() {
        // Test valid credentials
        let valid_creds = "username:password".as_bytes().to_vec();
        let result = get_user_details(String::from_utf8(valid_creds).unwrap());
        assert!(result.is_some());
        let (username, password) = result.unwrap();
        assert_eq!(username, "username");
        assert_eq!(password, "password");

        // Test invalid credentials (no colon)
        let invalid_creds = "usernamepassword".as_bytes().to_vec();
        let result = get_user_details(String::from_utf8(invalid_creds).unwrap());
        assert!(result.is_none());

        // Test invalid credentials (only username with colon)
        let invalid_creds2 = "username:".as_bytes().to_vec();
        let result = get_user_details(String::from_utf8(invalid_creds2).unwrap());
        assert!(result.is_some()); // This actually works because it splits into ["username", ""]
        let (username, password) = result.unwrap();
        assert_eq!(username, "username");
        assert_eq!(password, "");

        // Test invalid credentials format (only colon)
        let invalid_creds3 = ":".as_bytes().to_vec();
        let result = get_user_details(String::from_utf8(invalid_creds3).unwrap());
        assert!(result.is_some()); // This also works because it splits into ["", ""]
        let (username, password) = result.unwrap();
        assert_eq!(username, "");
        assert_eq!(password, "");
    }

    #[test]
    fn test_is_short_url_path() {
        // Test short URL path
        let short_url_path = ["api", "short", "abc123"];
        assert!(_is_short_url_path(&short_url_path));

        // Test non-short URL path
        let normal_path = ["api", "v1", "logs"];
        assert!(!_is_short_url_path(&normal_path));

        // Test path with insufficient segments
        let short_path = ["api"];
        assert!(!_is_short_url_path(&short_path));

        // Test case insensitive
        let mixed_case_path = ["api", "SHORT", "abc123"];
        assert!(_is_short_url_path(&mixed_case_path));
    }

    #[test]
    fn test_path_normalization() {
        // Test path normalization logic (the code you highlighted)
        let mut path_columns = vec!["api", "v1", "logs", ""];
        if let Some(v) = path_columns.last()
            && v.is_empty()
        {
            path_columns.pop();
        }
        assert_eq!(path_columns, vec!["api", "v1", "logs"]);

        // Test path without trailing empty segment
        let mut path_columns2 = vec!["api", "v1", "logs"];
        if let Some(v) = path_columns2.last()
            && v.is_empty()
        {
            path_columns2.pop();
        }
        assert_eq!(path_columns2, vec!["api", "v1", "logs"]);

        // Test empty path
        let mut path_columns3 = vec![""];
        if let Some(v) = path_columns3.last()
            && v.is_empty()
        {
            path_columns3.pop();
        }
        assert!(path_columns3.is_empty());
    }

    #[tokio::test]
    async fn test_validate_token() {
        // Test with invalid token
        let result = validate_token("invalid_token", "default").await;
        assert!(result.is_err());

        // Test with empty token
        let result = validate_token("", "default").await;
        assert!(result.is_err());
    }

    #[test]
    fn only_the_top_level_org_route_skips_the_path_org() {
        assert!(is_top_level_org_route(&["organizations"]));
        for path in [
            &["acme", "kv", "organizations"][..],
            &["acme", "alerts", "templates", "organizations"],
            &["acme", "streams", "organizations"],
            &["acme", "organizations"],
            &["_meta", "organizations"],
        ] {
            assert!(!is_top_level_org_route(path), "{path:?}");
        }
    }

    #[test]
    fn a_v2_route_names_its_org_second_and_any_other_path_first() {
        assert_eq!(
            org_from_path(&["v2", "acme", "alert_calibration", "config"]),
            "acme"
        );
        assert_eq!(org_from_path(&["v2", "acme", "downtimes"]), "acme");
        assert_eq!(org_from_path(&["acme", "logs", "_json"]), "acme");
        assert_eq!(org_from_path(&["v2", "acme", "unlisted"]), "v2");
    }

    // A v2 module missing from the list resolves its org as "v2", and every request then 404s.
    #[test]
    fn every_v2_route_module_resolves_its_org_from_the_path() {
        let router = include_str!("../../../http/src/handler/http/router/mod.rs");
        let modules: std::collections::BTreeSet<&str> = router
            .split("\"/v2/{org_id}/")
            .skip(1)
            .filter_map(|rest| rest.split(['/', '"']).next())
            .collect();
        assert!(!modules.is_empty());
        for module in modules {
            assert!(
                V2_ORG_MODULES.contains(&module),
                "{module} is routed as /v2/{{org_id}}/{module} but missing from V2_ORG_MODULES"
            );
        }
    }

    #[test]
    fn org_agnostic_reads_cover_license_and_password_complexity() {
        assert!(is_org_agnostic_path("license"));
        assert!(is_org_agnostic_path("license/refresh"));
        assert!(is_org_agnostic_path("acme/password_complexity"));
        assert!(is_org_agnostic_path("_meta/password_complexity"));
        // An org literally named "api" still resolves as an org.
        assert!(is_org_agnostic_path("api/password_complexity"));
    }

    #[test]
    fn org_agnostic_reads_do_not_widen_anything_else() {
        // Authoring the policy keeps its org-membership requirement.
        assert!(!is_org_agnostic_path("acme/settings/password_policy"));
        assert!(!is_org_agnostic_path("_meta/settings/password_policy"));
        // Neither do neighbouring or deeper paths.
        assert!(!is_org_agnostic_path("acme/password_complexity/detail"));
        // The path arrives nest-stripped, so a leading `api` is an org name, not the mount.
        assert!(!is_org_agnostic_path("api/kv/password_complexity"));
        assert!(!is_org_agnostic_path("acme/streams"));
        assert!(!is_org_agnostic_path("password_complexity"));
        assert!(!is_org_agnostic_path("license/keys"));
        assert!(!is_org_agnostic_path("license/refresh/now"));
        assert!(!is_org_agnostic_path("license/refresh/"));
        assert!(!is_org_agnostic_path("acme/license/refresh"));
    }

    /// A member of `org` with a live grant, and the MCP token `/oauth/token` would sign for it.
    #[cfg(feature = "enterprise")]
    async fn mcp_token(org: &str, keys: &config::utils::delegation::Keys, access: u8) -> String {
        use config::utils::{
            delegation::{MCP_FAM, McpClaims, sign_mcp},
            time::now_micros,
        };
        use infra::mcp_oauth::grant::{AppClass, Grant};
        use openobserve_core::mcp_oauth::{
            access_scope,
            keys::{o2_issuer, region},
            resource,
        };

        let _ = get_orm_client_rw().await;
        let _ = infra_db::create_table().await;
        let _ = infra_table::create_user_tables().await;
        let _ = organization::check_and_create_org_without_ofga(org).await;
        let id = config::ider::uuid();
        let email = format!("mcp-{}@example.com", id.to_lowercase());
        let record: infra_table::users::UserRecord = config::utils::json::from_value(
            serde_json::json!({"email": email, "first_name": "Ada", "last_name": "", "password": "",
                "salt": "", "is_root": false, "user_type": "Internal", "created_at": 1, "updated_at": 1}),
        )
        .unwrap();
        infra_table::users::add_new(record, Some(id.clone()))
            .await
            .unwrap();
        infra_table::org_users::add(org, &email, UserRole::Editor, "", None)
            .await
            .unwrap();
        let now = now_micros();
        let client = "https://app.example.com/c.json".to_string();
        let stored = Grant {
            seq: 0,
            client_id: client.clone(),
            app_class: AppClass::Local,
            client_name: "App".to_string(),
            client_domain: "app.example.com".to_string(),
            redirect_host: "localhost".to_string(),
            redirect_hash: "h".to_string(),
            access,
            region: region(),
            remote_machine: false,
            remote_machine_at: 0,
            created_at: now,
            consented_at: now,
            last_used_at: now,
            revoked_at: 0,
            signed_in_at: now,
        };
        let grant_id = infra::mcp_oauth::grant::grant_id(&client);
        let key = infra::mcp_oauth::grant::grant_key(org, &id, &grant_id).unwrap();
        assert!(
            infra::mcp_oauth::grant::create(&key, &stored)
                .await
                .unwrap()
        );
        let claims = McpClaims {
            v: 1,
            fam: MCP_FAM.to_string(),
            sub: id,
            org: org.to_string(),
            aud: resource(&o2_issuer().unwrap(), org),
            region: region(),
            grant: grant_id,
            grant_at: now,
            client,
            scope: access_scope(access).to_string(),
            iat: now / 1_000_000,
            exp: now / 1_000_000 + 3600,
            jti: "j".to_string(),
        };
        sign_mcp(keys, &claims)
    }

    #[cfg(feature = "enterprise")]
    fn mcp_request(uri: &str, method: Method, marker: Option<&str>, token: &str) -> RequestData {
        let mut headers = HeaderMap::new();
        if let Some(marker) = marker {
            headers.insert("x-o2-mcp", marker.parse().unwrap());
        }
        let bearer = format!("Bearer {token}");
        headers.insert("authorization", bearer.parse().unwrap());
        RequestData {
            route: None,
            uri: uri.parse::<Uri>().unwrap(),
            method,
            headers,
        }
    }

    /// The extractor's header-only rule is pinned in `core::auth`; this is the validator's half.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn mcp_endpoint_credentials() {
        use infra::mcp_oauth::policy::Switch;

        use super::super::delegation::{is_mcp_family, validate_mcp, validate_mcp_with};

        let keys = config::utils::delegation::Keys {
            current: vec![7u8; 32],
            previous: None,
        };
        let token = mcp_token(
            "mcp_endpoint",
            &keys,
            openobserve_core::mcp_oauth::ACCESS_ROLE,
        )
        .await;
        let as_role = |role| AuthValidationResult {
            user_email: String::new(),
            user_role: Some(role),
            is_internal_user: true,
            token_name: None,
            delegation: None,
            mcp: None,
            mobile: None,
        };
        let (mcp, rest, person) = ("mcp_endpoint/mcp", "mcp_endpoint/streams", UserRole::Admin);
        for (path, on, (allow, sso), role, refused) in [
            (mcp, true, (false, false), person.clone(), true),
            (mcp, true, (true, false), person.clone(), false),
            (mcp, true, (true, true), person.clone(), true),
            (mcp, true, (false, true), UserRole::ServiceAccount, false),
            (mcp, true, (false, true), UserRole::SreAgent, false),
            (mcp, false, (false, true), person.clone(), false),
            (rest, true, (false, true), person.clone(), false),
        ] {
            let caller = as_role(role.clone());
            assert_eq!(
                refuses_password(path, on, allow, sso, &caller),
                refused,
                "{path} {on} allow={allow} sso={sso} {role:?}"
            );
        }
        let org = "mcp_endpoint";
        let now = config::utils::time::now_micros();
        infra::mcp_oauth::policy::put_switch(org, Switch::Mcp, false, now)
            .await
            .unwrap();
        // A Dex bearer meets the switch as a service account; a person's SSO token never does.
        for (path, on, role, bearer, stopped) in [
            (mcp, true, UserRole::ServiceAccount, false, true),
            (mcp, true, UserRole::Admin, false, true),
            (mcp, true, UserRole::SreAgent, false, false),
            (mcp, false, UserRole::ServiceAccount, false, false),
            (rest, true, UserRole::ServiceAccount, false, false),
            (mcp, true, UserRole::ServiceAccount, true, true),
            (mcp, true, UserRole::Admin, true, false),
            (mcp, true, UserRole::SreAgent, true, false),
            (rest, true, UserRole::ServiceAccount, true, false),
        ] {
            let caller = as_role(role.clone());
            let off = if bearer {
                bearer_switched_off(path, on, &caller).await
            } else {
                mcp_switched_off(path, on, &caller).await
            };
            let case = format!("{path} {on} {role:?} bearer={bearer}");
            assert_eq!(off.unwrap(), stopped, "switch off: {case}");
        }
        infra::mcp_oauth::policy::put_switch(org, Switch::Mcp, true, now + 1)
            .await
            .unwrap();
        for role in [UserRole::ServiceAccount, UserRole::Admin] {
            let caller = as_role(role.clone());
            let on = mcp_switched_off(mcp, true, &caller).await;
            assert!(!on.unwrap(), "switch back on: {role:?}");
        }
        assert!(is_mcp_family(&token));
        for legacy in ["o2dt.e30.bWFj", "o2dt.x", "o2dt."] {
            assert!(
                !is_mcp_family(legacy),
                "{legacy} must reach validate_delegated"
            );
        }
        let auth = AuthExtractor::bypass(format!("Bearer {token}"), String::new());
        let endpoint = mcp_request("/mcp_endpoint/mcp", Method::POST, None, &token);
        let allow = |_, _, _, _| async { Ok::<_, AuthzUnavailable>(true) };
        let caller = validate_mcp_with(&keys, &endpoint, &auth, &token, "", allow)
            .await
            .unwrap();
        assert_eq!(caller.mcp.map(|c| c.org).as_deref(), Some("mcp_endpoint"));
        // POST `/mcp` asks the question the grant check already passed; another one is asked.
        let asked = std::sync::atomic::AtomicUsize::new(0);
        let count = |_, _, _, _| {
            asked.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            async { Ok::<_, AuthzUnavailable>(true) }
        };
        let post = AuthExtractor {
            auth: format!("Bearer {token}"),
            ..openobserve_core::mcp_oauth::mcp_question(org, None).unwrap()
        };
        let put = AuthExtractor {
            method: "PUT".to_string(),
            ..post.clone()
        };
        for (route, asks) in [(post, 0), (put, 1)] {
            asked.store(0, std::sync::atomic::Ordering::SeqCst);
            let result = validate_mcp_with(&keys, &endpoint, &route, &token, "", count).await;
            assert!(result.is_ok(), "{}", route.method);
            assert_eq!(
                asked.load(std::sync::atomic::Ordering::SeqCst),
                asks,
                "{}",
                route.method
            );
        }
        // Off, as tests run: the same token is a 401 on every route.
        for uri in ["/mcp_endpoint/mcp", "/mcp_endpoint/streams"] {
            let request = mcp_request(uri, Method::GET, None, &token);
            let refused = validate_mcp(&request, &auth, &token, "").await;
            assert!(matches!(refused, Err(AuthError::Unauthorized(_))), "{uri}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn mcp_token_on_rest_routes() {
        use config::utils::mcp_marker::{ToolMethod, register_tools, sign};
        use infra::mcp_oauth::policy::Switch;

        use super::super::delegation::validate_mcp_with;

        config::cache_stored_grpc_token("instance");
        let tool = |method: &str, read_only| ToolMethod {
            method: method.to_string(),
            read_only,
        };
        register_tools(std::collections::HashMap::from([
            ("StreamList".to_string(), tool("GET", true)),
            ("CreateStream".to_string(), tool("POST", false)),
        ]));
        let keys = config::utils::delegation::Keys {
            current: vec![7u8; 32],
            previous: None,
        };
        let org = "mcp_rest";
        let token = mcp_token(org, &keys, openobserve_core::mcp_oauth::ACCESS_ROLE).await;
        // Not a bypass route, so every accepted call goes through the stand-in route RBAC.
        let auth = AuthExtractor {
            bypass_check: false,
            ..AuthExtractor::bypass(format!("Bearer {token}"), String::new())
        };
        let asked = std::sync::Mutex::new(Vec::new());
        let rbac = |allow: bool| {
            let asked = &asked;
            move |_email: String, _auth, role: UserRole, _external| {
                asked.lock().unwrap().push(role);
                async move { Ok::<_, AuthzUnavailable>(allow) }
            }
        };
        let now = Utc::now().timestamp();
        let path = "mcp_rest/streams";
        let bearer = format!("Bearer {token}");
        let marker = |tool: &str, method: &str, path: &str, at: i64| {
            sign(org, tool, method, path, &bearer, at)
        };
        for (case, method, marker, prefix, accepted) in [
            (
                "read tool",
                Method::GET,
                Some(marker("StreamList", "GET", path, now)),
                "",
                true,
            ),
            ("no marker", Method::GET, None, "", false),
            (
                "stale",
                Method::GET,
                Some(marker("StreamList", "GET", path, now - 31)),
                "",
                false,
            ),
            (
                "other org",
                Method::GET,
                Some(sign("other", "StreamList", "GET", path, &bearer, now)),
                "",
                false,
            ),
            (
                "other token",
                Method::GET,
                Some(sign(org, "StreamList", "GET", path, "Bearer o2dt.x", now)),
                "",
                false,
            ),
            (
                "other path",
                Method::GET,
                Some(marker("StreamList", "GET", "mcp_rest/kv", now)),
                "",
                false,
            ),
            (
                "not a tool",
                Method::GET,
                Some(marker("StreamSchema", "GET", path, now)),
                "",
                false,
            ),
            (
                "write tool",
                Method::POST,
                Some(marker("CreateStream", "POST", path, now)),
                "",
                true,
            ),
            (
                "method",
                Method::POST,
                Some(marker("StreamList", "POST", path, now)),
                "",
                false,
            ),
            (
                "proxy",
                Method::GET,
                Some(marker("StreamList", "GET", path, now)),
                "/proxy/",
                false,
            ),
        ] {
            let request = mcp_request(&format!("/{path}"), method, marker.as_deref(), &token);
            let got = validate_mcp_with(&keys, &request, &auth, &token, prefix, rbac(true)).await;
            match got {
                Ok(result) => assert!(accepted && result.mcp.is_some(), "{case} must be refused"),
                Err(AuthError::Unauthorized(body)) => {
                    assert!(!accepted, "{case} must pass");
                    assert_eq!(body, "Unauthorized Access", "{case}");
                }
                Err(other) => panic!("{case}: {other}"),
            }
        }
        // The member is an editor: the route's RBAC sees that role and can still refuse.
        let read = marker("StreamList", "GET", path, Utc::now().timestamp());
        let request = mcp_request(&format!("/{path}"), Method::GET, Some(&read), &token);
        let denied = validate_mcp_with(&keys, &request, &auth, &token, "", rbac(false)).await;
        assert!(
            matches!(denied, Err(AuthError::RoleRefused { .. })),
            "route RBAC denied"
        );
        // The loopback runs the whole grant check, so a revoke after its `/mcp` call refuses it.
        let gone = config::utils::time::now_micros();
        infra::mcp_oauth::grant::delete_org_grants(org, gone)
            .await
            .unwrap();
        let revoked = validate_mcp_with(&keys, &request, &auth, &token, "", rbac(true)).await;
        assert!(
            matches!(revoked, Err(AuthError::Unauthorized(_))),
            "revoked loopback"
        );
        let endpoint = mcp_request(&format!("/{org}/mcp"), Method::POST, None, &token);
        let checked = validate_mcp_with(&keys, &endpoint, &auth, &token, "", rbac(true)).await;
        assert!(matches!(checked, Err(AuthError::Unauthorized(_))), "/mcp");
        assert_eq!(*asked.lock().unwrap(), vec![UserRole::Editor; 3]);
        // So do "Make read-only" and the switch turned off after the `/mcp` call.
        let live = mcp_token(org, &keys, openobserve_core::mcp_oauth::ACCESS_ROLE).await;
        let at = Utc::now().timestamp();
        let claims = config::utils::delegation::verify_mcp(&keys, &live, at).unwrap();
        let key = infra::mcp_oauth::grant::grant_key(org, &claims.sub, &claims.grant).unwrap();
        let (mut narrowed, revision) = infra::mcp_oauth::grant::get(&key).await.unwrap().unwrap();
        narrowed.access = openobserve_core::mcp_oauth::ACCESS_READ;
        assert!(
            infra::mcp_oauth::grant::update(&key, &narrowed, revision)
                .await
                .unwrap()
        );
        let read_only = mcp_token(org, &keys, openobserve_core::mcp_oauth::ACCESS_READ).await;
        let loopback = |token: &str, tool: &str, method: Method| {
            let marker = sign(
                org,
                tool,
                method.as_str(),
                path,
                &format!("Bearer {token}"),
                at,
            );
            mcp_request(&format!("/{path}"), method, Some(&marker), token)
        };
        for (case, token) in [
            ("grant made read-only", &live),
            ("read-only token", &read_only),
        ] {
            for (tool, method, accepted) in [
                ("StreamList", Method::GET, true),
                ("CreateStream", Method::POST, false),
            ] {
                let request = loopback(token, tool, method);
                let got = validate_mcp_with(&keys, &request, &auth, token, "", rbac(true)).await;
                assert_eq!(got.is_ok(), accepted, "{case}, {tool}");
            }
        }
        let off_at = config::utils::time::now_micros();
        infra::mcp_oauth::policy::put_switch(org, Switch::Mcp, false, off_at)
            .await
            .unwrap();
        let request = loopback(&live, "StreamList", Method::GET);
        let off = validate_mcp_with(&keys, &request, &auth, &live, "", rbac(true)).await;
        assert!(matches!(off, Err(AuthError::McpDisabled)), "switch off");
    }

    #[tokio::test]
    async fn an_o2dt_bearer_token_goes_to_the_delegated_validator() {
        let req_data = RequestData {
            route: None,
            uri: "/api/default/streams".parse::<Uri>().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        };
        let auth_info = AuthExtractor::bypass("Bearer o2dt.e30.bWFj".to_string(), String::new());
        match oo_validator(&req_data, &auth_info).await {
            Err(AuthError::Unauthorized(msg)) => assert_eq!(msg, "Unauthorized Access"),
            Err(other) => panic!("expected 401, got {other}"),
            Ok(_) => panic!("a forged delegated token was accepted"),
        }
    }

    /// A2b-R2: without `enterprise` an `o2m.` bearer stays 401, even on an allow-listed route.
    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn an_o2m_bearer_token_is_refused_without_enterprise() {
        let req_data = RequestData {
            route: None,
            uri: "/api/default/oncall/my/devices".parse::<Uri>().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        };
        let token = "Bearer o2m.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let auth_info = AuthExtractor::bypass(token.to_string(), String::new());
        match oo_validator(&req_data, &auth_info).await {
            Err(AuthError::Unauthorized(_)) => {}
            Err(other) => panic!("expected 401, got {other}"),
            Ok(_) => panic!("a mobile token opened an org route"),
        }
    }

    /// The source pins what may reveal a locked license; files outside this list are not read.
    #[test]
    fn test_role_refused_sites_are_pinned_with_no_auth_error_after_their_role_check() {
        const GUARDS: [&str; 2] = ["check_permissions(", "path.contains(\"/user\")"];
        for (file, source, sites) in [
            ("validator.rs", include_str!("validator.rs"), 2),
            ("token.rs", include_str!("token.rs"), 1),
            ("delegation.rs", include_str!("delegation.rs"), 1),
        ] {
            let (production, _) = source
                .split_once("\n#[cfg(test)]\nmod tests {")
                .unwrap_or_else(|| panic!("{file}: test module marker moved; update this scan"));
            let refusals: Vec<usize> = production
                .match_indices("Err(AuthError::RoleRefused {")
                .map(|(at, _)| at)
                .collect();
            assert_eq!(
                refusals.len(),
                sites,
                "{file}: RoleRefused site count changed; it reveals the license, review each site"
            );
            for at in refusals {
                let before = &production[..at];
                let guard = GUARDS.iter().filter_map(|g| before.rfind(g)).max();
                let guard = guard.unwrap_or_else(|| panic!("{file}: no role check before {at}"));
                assert!(
                    !before[guard..].contains("AuthError::"),
                    "{file}: another auth error sits between the role check and RoleRefused: {}",
                    &before[guard..]
                );
            }
        }
    }

    #[tokio::test]
    async fn native_session_validator_table() {
        let org_id = "default";
        let member = "native-member@example.com";
        let sa_email = "native-sa@example.com";
        let _ = get_orm_client_rw().await;
        let _ = infra_db::create_table().await;
        let _ = infra_table::create_user_tables().await;
        let _ = organization::check_and_create_org_without_ofga(org_id).await;
        let salt = "native-salt";
        db::user::add(&DBUser {
            email: member.to_string(),
            password: get_hash("Complexpass#123", salt),
            salt: salt.to_string(),
            first_name: "native".to_string(),
            last_name: String::new(),
            is_external: false,
            organizations: vec![config::meta::user::UserOrg {
                role: UserRole::Editor,
                name: org_id.to_string(),
                org_name: org_id.to_string(),
                token: "native-member-token".to_string(),
                rum_token: None,
            }],
            password_ext: None,
        })
        .await
        .unwrap();
        users::create_service_account_if_not_exists(sa_email)
            .await
            .unwrap();
        db::org_users::add(org_id, sa_email, UserRole::ServiceAccount, "sa-token", None)
            .await
            .unwrap();
        let _ = db::user::cache().await;
        let _ = db::org_users::cache().await;

        let live = Utc::now().timestamp_micros() + 3_600_000_000;
        for (id, email) in [
            ("ns-member", member),
            ("ns-sa", sa_email),
            ("ns-ghost", "native-ghost@example.com"),
        ] {
            db::session::cache_session(
                id,
                &format!("Native {email}"),
                live,
                Utc::now().timestamp_micros(),
            );
        }
        let req_data = RequestData {
            route: None,
            uri: "/default/streams".parse().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        };
        let marked = |id: &str, email: &str| format!("{SESSION_AUTH_MARKER}{id}::Native {email}");
        let cases = [
            (
                "live session of a member",
                marked("ns-member", member),
                true,
            ),
            ("no live row", marked("ns-gone", member), false),
            (
                "row names another user",
                marked("ns-member", sa_email),
                false,
            ),
            (
                "client-sent native claim",
                format!("Native {member}"),
                false,
            ),
            (
                "not a member of the org",
                marked("ns-ghost", "native-ghost@example.com"),
                false,
            ),
            ("service account", marked("ns-sa", sa_email), false),
        ];
        let auth_info = |auth: String| AuthExtractor {
            auth,
            method: "GET".to_string(),
            o2_type: String::new(),
            org_id: org_id.to_string(),
            bypass_check: true,
            parent_id: String::new(),
            use_all_org: false,
            use_self_context: false,
            use_self_parent: false,
            feature: None,
        };
        for (name, auth, allowed) in cases {
            let result = oo_validator(&req_data, &auth_info(auth)).await;
            assert_eq!(result.is_ok(), allowed, "{name}");
            if let Ok(result) = result {
                assert_eq!(result.user_email, member, "{name}");
            }
        }

        // nextest gives each test its own process, so the switch is off for this test alone.
        #[cfg(feature = "enterprise")]
        {
            unsafe { std::env::set_var("O2_DEX_NATIVE_LOGIN_ENABLED", "false") };
            o2_dex::config::refresh_config().unwrap();
            let basic = format!(
                "Basic {}",
                base64::encode(&format!("{member}:Complexpass#123"))
            );
            let session = marked("ns-member", member);
            let member_password = oo_validator(&req_data, &auth_info(basic.clone())).await;
            assert!(
                member_password.is_err(),
                "native login off: member password"
            );
            ORG_USERS.insert(
                format!("{DEFAULT_ORG}/{member}"),
                infra::table::org_users::OrgUserRecord {
                    role: UserRole::Root,
                    token: "native-member-token".to_string(),
                    rum_token: None,
                    org_id: DEFAULT_ORG.to_string(),
                    email: member.to_string(),
                    created_at: 0,
                    allow_static_token: true,
                },
            );
            for (name, auth, allowed) in [
                ("root password", basic, true),
                ("root session", session, false),
            ] {
                let result = oo_validator(&req_data, &auth_info(auth)).await;
                assert_eq!(result.is_ok(), allowed, "native login off: {name}");
            }
            unsafe { std::env::set_var("O2_DEX_NATIVE_LOGIN_ENABLED", "true") };
            o2_dex::config::refresh_config().unwrap();
        }
    }

    #[tokio::test]
    async fn org_list_session_is_the_person_not_their_service_account_row() {
        use UserRole::{Admin, Editor, Root, ServiceAccount, Viewer};
        let other = "orglist-other";
        let _ = get_orm_client_rw().await;
        let _ = infra_db::create_table().await;
        let _ = infra_table::create_user_tables().await;
        for org in [DEFAULT_ORG, other, config::META_ORG_ID] {
            let _ = organization::check_and_create_org_without_ofga(org).await;
        }
        let meta = config::META_ORG_ID;
        // Memberships are oldest first, so the last one is the newest row.
        let accounts = [
            (
                "orglist-root@example.com",
                vec![(DEFAULT_ORG, Root), (meta, Admin), (other, ServiceAccount)],
                Some(Root),
            ),
            (
                "orglist-member@example.com",
                vec![(DEFAULT_ORG, Editor), (other, ServiceAccount)],
                Some(Editor),
            ),
            (
                "orglist-meta@example.com",
                vec![(meta, Viewer), (DEFAULT_ORG, Editor)],
                Some(Viewer),
            ),
            (
                "orglist-meta-sa@example.com",
                vec![(DEFAULT_ORG, Editor), (meta, ServiceAccount)],
                Some(Editor),
            ),
            (
                "orglist-sa@example.com",
                vec![(DEFAULT_ORG, ServiceAccount), (other, ServiceAccount)],
                None,
            ),
        ];
        for (email, memberships, _) in &accounts {
            for (org, role) in memberships {
                let token = format!("{org}-{email}");
                seed_user_without_password_ext(org, email, role.clone(), "Pass#123", &token).await;
            }
        }
        let _ = db::user::cache().await;
        let _ = db::org_users::cache().await;

        let req_data = RequestData {
            route: None,
            uri: "/organizations".parse().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        };
        let now = Utc::now().timestamp_micros();
        for (email, _, role) in accounts {
            let text = format!("Native {email}");
            db::session::cache_session(email, &text, now + 3_600_000_000, now);
            let auth = format!("{SESSION_AUTH_MARKER}{email}::{text}");
            let auth = AuthExtractor::bypass(auth, String::new());
            let result = oo_validator(&req_data, &auth).await;
            assert_eq!(result.ok().and_then(|r| r.user_role), role, "{email}");
        }

        // Basic auth proves the row itself, so a service account token still lists orgs.
        for email in ["orglist-member@example.com", "orglist-sa@example.com"] {
            let token = format!("{other}-{email}");
            let basic = base64::encode(&format!("{email}:{token}"));
            let auth = AuthExtractor::bypass(format!("Basic {basic}"), String::new());
            let result = oo_validator(&req_data, &auth).await;
            let role = result.ok().and_then(|r| r.user_role);
            assert_eq!(role, Some(ServiceAccount), "{email} token");
        }
    }

    /// A live root session for `root`, who is the configured root user, and its id.
    #[cfg(feature = "enterprise")]
    async fn root_session(root: &str, id: &str) -> String {
        // SAFETY: nextest runs each test alone in its process; config is read after this.
        unsafe {
            std::env::set_var("ZO_ROOT_USER_EMAIL", root);
            std::env::set_var("O2_DEX_NATIVE_LOGIN_ENABLED", "false");
            std::env::set_var("O2_SSO_ADMIN_DOMAIN", "staff.test");
        }
        config::refresh_config().unwrap();
        o2_dex::config::refresh_config().unwrap();
        let _ = get_orm_client_rw().await;
        let _ = infra_db::create_table().await;
        let _ = infra_table::create_user_tables().await;
        for org in [DEFAULT_ORG, "sst-second", config::META_ORG_ID] {
            let _ = organization::check_and_create_org_without_ofga(org).await;
        }
        let _ = db::user::add(&DBUser {
            email: root.to_string(),
            password: get_hash("Complexpass#123", "root-salt"),
            salt: "root-salt".to_string(),
            first_name: "root".to_string(),
            last_name: String::new(),
            is_external: false,
            organizations: vec![config::meta::user::UserOrg {
                role: UserRole::Root,
                name: DEFAULT_ORG.to_string(),
                org_name: DEFAULT_ORG.to_string(),
                token: "root-token".to_string(),
                rum_token: None,
            }],
            password_ext: None,
        })
        .await;
        let _ = db::user::cache().await;
        let _ = db::org_users::cache().await;
        let text = format!(
            "{SUPPORT_SESSION_PREFIX}{}",
            serde_json::json!({"email": "eng@staff.test", "request_id": "sr-v", "org": "default", "reason": "r"})
        );
        let live = Utc::now().timestamp_micros() + 3_600_000_000;
        infra_table::sessions::set_with_expiry(id, &text, 0, live)
            .await
            .unwrap();
        db::session::cache_session(id, &text, live, Utc::now().timestamp_micros());
        text
    }

    #[cfg(feature = "enterprise")]
    fn request_to(org: &str) -> RequestData {
        RequestData {
            route: None,
            uri: format!("/{org}/streams").parse().unwrap(),
            method: Method::GET,
            headers: HeaderMap::new(),
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn support_session_acts_as_root_with_native_login_off() {
        let root = "root-sst@example.com";
        root_session(root, "sst-acts").await;
        let auth = AuthExtractor::bypass(resolve_session("sst-acts").await, String::new());
        for org in [DEFAULT_ORG, "sst-second", config::META_ORG_ID] {
            let result = oo_validator(&request_to(org), &auth).await;
            assert_eq!(
                result.map(|r| r.user_email).ok().as_deref(),
                Some(root),
                "{org}"
            );
        }

        db::org_users::add("sst-second", root, UserRole::ServiceAccount, "sa", None)
            .await
            .unwrap();
        let mut org_list = request_to(DEFAULT_ORG);
        org_list.uri = "/organizations".parse().unwrap();
        let result = oo_validator(&org_list, &auth).await;
        assert_eq!(result.ok().and_then(|r| r.user_role), Some(UserRole::Root));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn ended_support_session_is_refused_on_the_next_request() {
        root_session("root-sst@example.com", "sst-ended").await;
        let resolved = resolve_session("sst-ended").await;
        let auth = AuthExtractor::bypass(resolved.clone(), String::new());
        assert!(oo_validator(&request_to(DEFAULT_ORG), &auth).await.is_ok());

        infra_table::sessions::delete("sst-ended").await.unwrap();
        assert!(
            db::session::get("sst-ended").await.is_ok(),
            "the session cache still holds the row"
        );
        assert_eq!(resolve_session("sst-ended").await, "");
        assert!(matches!(
            oo_validator(&request_to(DEFAULT_ORG), &auth).await,
            Err(AuthError::Unauthorized(_))
        ));
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn client_sent_support_value_is_refused() {
        let text = root_session("root-sst@example.com", "sst-client").await;
        for auth in [
            text.clone(),
            format!("{SESSION_AUTH_MARKER}sst-other::{text}"),
            format!("Bearer {text}"),
        ] {
            let auth = AuthExtractor::bypass(auth, String::new());
            assert!(
                oo_validator(&request_to(DEFAULT_ORG), &auth).await.is_err(),
                "{}",
                auth.auth
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn request_row_is_never_a_session() {
        root_session("root-sst@example.com", "sst-unused").await;
        let live = Utc::now().timestamp_micros() + 3_600_000_000;
        for (n, prefix) in REQUEST_PREFIXES.into_iter().enumerate() {
            let id = format!("sr-{n:0>24}");
            let text =
                format!(r#"{prefix}{{"email":"eng@staff.test","org":"default","reason":"r"}}"#);
            infra_table::sessions::set_with_expiry(&id, &text, 0, live)
                .await
                .unwrap();
            db::session::cache_session(&id, &text, live, Utc::now().timestamp_micros());
            for auth in [
                resolve_session(&id).await,
                format!("{SESSION_AUTH_MARKER}{id}::{text}"),
            ] {
                let auth = AuthExtractor::bypass(auth, String::new());
                assert!(
                    oo_validator(&request_to(DEFAULT_ORG), &auth).await.is_err(),
                    "{prefix}: {}",
                    auth.auth
                );
            }
        }
    }
}
