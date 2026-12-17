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

use std::{collections::HashMap, fmt::Debug, num::NonZeroUsize, sync::LazyLock};

use axum::{
    Json,
    extract::FromRequestParts,
    http::{HeaderMap, StatusCode, request::Parts},
    response::{IntoResponse, Response},
};
use base64::Engine;
#[cfg(feature = "enterprise")]
use common::meta::user::AuthTokensExt;
use common::meta::user::{AuthTokens, UserOrgRole};
use config::{
    meta::{feature::Feature, user::UserRole},
    utils::{hash::try_get_passcode_hash, json},
};
use lru::LruCache;
use parking_lot::Mutex;
use sha2::{Digest, Sha256};
#[cfg(feature = "enterprise")]
use {crate::users::get_user, db::user::is_root_user, o2_openfga::meta::mapping::OFGA_MODELS};

pub const V2_API_PREFIX: &str = "v2";
/// Modules routed as `/v2/{org_id}/{module}`; any other path names its org in the first segment.
pub const V2_ORG_MODULES: [&str; 13] = [
    "ai",
    "alerts",
    "alert_leases",
    "folders",
    "reports",
    "synthetics",
    "incidents",
    "downtimes",
    "workflows",
    "alert_calibration",
    "fleets",
    "autoobserve",
    "autoresolve",
];
pub const SESSION_AUTH_MARKER: &str = "Session::";
/// The assistant forwards a native session as `Bearer o2sess_<id>`: o2-ai rewrites other schemes.
pub const NATIVE_SESSION_BEARER_PREFIX: &str = "o2sess_";
const PASSWORD_HASH_CACHE_CAPACITY: NonZeroUsize = NonZeroUsize::new(10_000).unwrap();

// Every login attempt inserts, so it must stay bounded, and it must never key by the plaintext.
static PASSWORD_HASH: LazyLock<Mutex<LruCache<String, String>>> =
    LazyLock::new(|| Mutex::new(LruCache::new(PASSWORD_HASH_CACHE_CAPACITY)));

#[cfg(feature = "enterprise")]
pub async fn get_user_email_from_auth_str(auth_str: &str) -> Option<String> {
    if let Some((_, email)) = native_session(auth_str) {
        Some(email.to_string())
    } else if auth_str.starts_with("Basic") {
        let decoded = config::utils::base64::decode(auth_str.strip_prefix("Basic")?.trim()).ok()?;
        get_user_details(decoded).map(|value| value.0)
    } else if auth_str.starts_with("Bearer") {
        common::utils::jwt::get_user_name_from_token(auth_str).await
    } else if auth_str.starts_with("{\"auth_ext\":") {
        let auth_tokens: AuthTokensExt =
            config::utils::json::from_str(auth_str).unwrap_or_default();
        if auth_tokens.has_expired() {
            return None;
        }
        let decoded =
            config::utils::base64::decode(auth_tokens.auth_ext.strip_prefix("auth_ext")?.trim())
                .ok()?;
        get_user_details(decoded).map(|value| value.0)
    } else {
        None
    }
}

/// The user a credential the server verified names: a native session or a valid Dex token. A
/// Basic or `auth_ext` credential is not checked here, so it names nobody.
#[cfg(any(feature = "enterprise", test))]
pub async fn verified_user_email_from_auth_str(auth_str: &str) -> Option<String> {
    if let Some((_, email)) = native_session(auth_str) {
        return Some(email.to_string());
    }
    #[cfg(feature = "enterprise")]
    if auth_str.starts_with("Bearer") {
        return common::utils::jwt::get_user_name_from_token(auth_str).await;
    }
    None
}

pub fn get_user_details(decoded: impl AsRef<[u8]>) -> Option<(String, String)> {
    let credentials = std::str::from_utf8(decoded.as_ref()).ok()?;
    credentials
        .split_once(':')
        .map(|(user, password)| (user.to_string(), password.to_string()))
}

/// The org the router serves for a path below the `/api` mount, which a v2 route carries second.
pub fn org_from_path<'a>(path_columns: &[&'a str]) -> &'a str {
    match *path_columns {
        [V2_API_PREFIX, org, module, ..] if V2_ORG_MODULES.contains(&module) => org,
        [org, ..] => org,
        [] => "",
    }
}

/// The license routes name no org, so a user lookup cannot take one from their path.
pub fn is_license_path_without_org(path_columns: &[&str]) -> bool {
    matches!(path_columns, ["license"] | ["license", "refresh"])
}

/// The path as the router matched it, below the mount prefixes axum has already stripped.
pub fn routed_path(uri_path: &str) -> &str {
    uri_path.strip_prefix('/').unwrap_or(uri_path)
}

/// `{org}/mcp` itself, the one route an MCP token reaches without a loopback marker.
pub fn is_mcp_endpoint(path: &str) -> bool {
    let mut columns = path.trim_end_matches('/').split('/');
    matches!(
        (columns.next(), columns.next(), columns.next()),
        (Some(org), Some("mcp"), None) if !org.is_empty()
    )
}

/// Whether the `Authorization` header is the credential the auth layer checked as `checked`;
/// MCP sends it again on each tool's loopback call. No header sends nothing again.
pub fn header_is_checked(headers: &HeaderMap, checked: &str) -> bool {
    let Some(sent) = headers.get("Authorization").and_then(|v| v.to_str().ok()) else {
        return true;
    };
    if sent == checked {
        return true;
    }
    // A session reference is checked as its resolved form; the loopback resolves it again.
    let session = sent.strip_prefix("session ").or_else(|| {
        sent.strip_prefix("Bearer ")?
            .strip_prefix(NATIVE_SESSION_BEARER_PREFIX)
    });
    let resolved = checked
        .strip_prefix(SESSION_AUTH_MARKER)
        .and_then(|rest| rest.split_once("::"));
    matches!((session, resolved), (Some(sent), Some((id, _))) if sent == id)
}

/// Resolves the effective permission method for write requests (PUT/DELETE/PATCH).
///
/// Certain endpoints use HTTP methods that don't map 1:1 to their required
/// permission level. This function handles those overrides:
/// - `delete_fields` endpoints: PATCH/PUT → DELETE (needs delete permission)
/// - General PATCH normalization: PATCH → PUT (treat as update)
#[cfg(any(feature = "enterprise", test))]
#[allow(dead_code)]
pub fn resolve_write_method(method: &str, path_columns: &[&str]) -> String {
    let url_len = path_columns.len();
    let mut resolved = method.to_string();

    if url_len > 0 && path_columns[url_len - 1] == "delete_fields" {
        resolved = "DELETE".to_string();
    }

    if resolved == "PATCH" {
        resolved = "PUT".to_string();
    }

    resolved
}

// Email validation and OpenFGA name sanitization live in the shared `config` crate so the OSS
// auth layer, the enterprise domain-management blocklist, and the enterprise OpenFGA route checks
// all use identical logic. Re-exported here to preserve the existing
// `crate::auth::{EMAIL_REGEX, is_valid_email, into_ofga_supported_format, is_ofga_unsupported,
// RE_OFGA_UNSUPPORTED_NAME}` API.
pub use config::utils::str::{
    EMAIL_REGEX, RE_OFGA_UNSUPPORTED_NAME, into_ofga_supported_format, is_ofga_unsupported,
    is_valid_email,
};

pub fn is_ofga_object_visible(
    org_id: &str,
    object_type: &str,
    object_id: &str,
    permitted_objects: Option<&[String]>,
) -> bool {
    permitted_objects.is_none_or(|permitted_objects| {
        permitted_objects.contains(&format!("{object_type}:{object_id}"))
            || permitted_objects.contains(&format!("{object_type}:_all_{org_id}"))
    })
}

pub fn get_hash(pass: &str, salt: &str) -> String {
    try_get_hash(pass, salt).expect("salt length outside what argon2 accepts")
}

/// `None` when the salt cannot be hashed with, as for external users stored with an empty salt.
pub fn try_get_hash(pass: &str, salt: &str) -> Option<String> {
    let key = password_hash_cache_key(pass, salt);
    if let Some(hash) = PASSWORD_HASH.lock().get(&key) {
        return Some(hash.clone());
    }
    let password_hash = try_get_passcode_hash(pass, salt)?;
    PASSWORD_HASH.lock().put(key, password_hash.clone());
    Some(password_hash)
}

#[cfg(feature = "enterprise")]
pub async fn save_org_tuples(org_id: &str) {
    use o2_openfga::config::get_config as get_openfga_config;

    if get_openfga_config().enabled {
        o2_openfga::authorizer::authz::save_org_tuples(org_id).await
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn save_org_tuples(_org_id: &str) {}

#[cfg(feature = "enterprise")]
pub async fn delete_org_tuples(org_id: &str) -> Result<(), anyhow::Error> {
    use o2_openfga::config::get_config as get_openfga_config;

    if get_openfga_config().enabled {
        o2_openfga::authorizer::authz::delete_org_tuples(org_id)
            .await
            .map_err(|e| anyhow::anyhow!("failed to delete org tuples for {org_id}: {e}"))?;
    }
    Ok(())
}

#[cfg(not(feature = "enterprise"))]
pub async fn delete_org_tuples(_org_id: &str) -> Result<(), anyhow::Error> {
    Ok(())
}

#[cfg(feature = "enterprise")]
pub fn get_role(role: &UserOrgRole) -> UserRole {
    use std::str::FromStr;

    let role = o2_openfga::authorizer::roles::get_role(format!("{}", role.base_role));
    UserRole::from_str(&role).unwrap()
}

#[cfg(not(feature = "enterprise"))]
pub fn get_role(_role: &UserOrgRole) -> UserRole {
    UserRole::Admin
}

fn deserialize_trimmed<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let s: String = serde::Deserialize::deserialize(deserializer)?;
    Ok(s.trim().to_string())
}

#[derive(Debug, serde::Deserialize)]
pub struct UserEmail {
    #[serde(deserialize_with = "deserialize_trimmed")]
    pub user_id: String,
}

/// A per-object GET check, taken as a trait so tests can stand in for OpenFGA.
#[cfg(feature = "enterprise")]
pub trait ReadCheck {
    /// An OpenFGA outage is `Err`, kept apart from a deny.
    fn try_can_read(
        &self,
        resource: &str,
        object_id: &str,
    ) -> impl Future<Output = Result<bool, crate::authz::unavailable::AuthzUnavailable>> + Send;
}

/// One user's reads in one org, checked as the `GET /{org}/{resource}/{id}` routes check them.
#[cfg(feature = "enterprise")]
pub struct UserReads<'a> {
    pub org_id: &'a str,
    pub user_id: &'a str,
}

#[cfg(feature = "enterprise")]
impl ReadCheck for UserReads<'_> {
    async fn try_can_read(
        &self,
        resource: &str,
        object_id: &str,
    ) -> Result<bool, crate::authz::unavailable::AuthzUnavailable> {
        try_check_permissions(
            object_id,
            self.org_id,
            self.user_id,
            resource,
            "GET",
            None,
            false,
            false,
            true,
        )
        .await
    }
}

#[derive(Debug, PartialEq, Eq, Clone)]
pub struct AuthExtractor {
    pub auth: String,
    pub method: String,
    pub o2_type: String,
    pub org_id: String,
    pub bypass_check: bool,
    pub parent_id: String,
    pub use_all_org: bool,
    pub use_self_context: bool,
    pub use_self_parent: bool,
    /// License features the route requires; checked even when `bypass_check` is set.
    pub feature: Option<&'static [Feature]>,
}

impl AuthExtractor {
    /// Create an AuthExtractor that bypasses the FGA check.
    /// Used for routes where auth is handler-managed or not needed.
    pub fn bypass(auth: String, parent_id: String) -> Self {
        Self {
            auth,
            method: String::new(),
            o2_type: String::new(),
            org_id: String::new(),
            bypass_check: true,
            parent_id,
            use_all_org: false,
            use_self_context: false,
            use_self_parent: false,
            feature: None,
        }
    }
}

/// Rejection type for AuthExtractor
pub struct AuthExtractorRejection {
    message: String,
    status_code: StatusCode,
}

impl AuthExtractorRejection {
    fn unauthorized(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
            status_code: StatusCode::UNAUTHORIZED,
        }
    }
}

impl IntoResponse for AuthExtractorRejection {
    fn into_response(self) -> Response {
        (
            self.status_code,
            Json(serde_json::json!({
                "code": self.status_code.as_u16(),
                "message": self.message
            })),
        )
            .into_response()
    }
}

impl<S> FromRequestParts<S> for AuthExtractor
where
    S: Send + Sync,
{
    type Rejection = AuthExtractorRejection;

    #[cfg(feature = "enterprise")]
    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        use common::utils::http::{get_folder, get_stream_type_from_request};
        use config::meta::stream::StreamType;
        use hashbrown::HashMap;
        use o2_openfga::meta::route_permissions::{self as rp, StreamType as RpStreamType};

        let start = std::time::Instant::now();

        // Parse query string
        let query_string = parts.uri.query().unwrap_or("");
        let query: HashMap<String, String> = url::form_urlencoded::parse(query_string.as_bytes())
            .into_owned()
            .collect();

        let stream_type = get_stream_type_from_request(&query);
        let folder = get_folder(&query);

        let method = parts.method.to_string();
        let local_path = parts.uri.path().to_string();
        let path = routed_path(&local_path);

        let mut path_columns = path.split('/').collect::<Vec<&str>>();
        // Drop a trailing empty segment produced by a trailing slash (e.g.
        // "default/" -> ["default", ""]). Without this, the segment count is off
        // by one and exact-length route matching in `resolve_permission` fails —
        // e.g. the ES-compat org-root route `["{org}"]` never matches the
        // slash-mandatory `/{org_id}/` handler. Mirrors `validate_credentials`.
        if path_columns.len() > 1
            && let Some(v) = path_columns.last()
            && v.is_empty()
        {
            path_columns.pop();
        }
        let org_id = org_from_path(&path_columns).to_string();

        // Synthetics probe job + agent APIs — `/{org_id}/synthetics/{jobs,agent}/*`.
        // Authenticated via the o2syn_ probe token (not a user), so OpenFGA is
        // bypassed; the handler asserts the token's org == the path org.
        if method.eq("POST")
            && path_columns.get(1) == Some(&"synthetics")
            && matches!(path_columns.get(2), Some(&"jobs") | Some(&"agent"))
        {
            if let Some(auth_header) = parts.headers.get("Authorization")
                && let Ok(auth_str) = auth_header.to_str()
            {
                let feature =
                    rp::resolve_permission(&path_columns, &method, &org_id, &folder, None)
                        .and_then(|r| r.feature);
                return Ok(AuthExtractor {
                    auth: reject_forged_session_marker(auth_str.to_owned()),
                    method,
                    o2_type: String::new(),
                    org_id: org_id.clone(),
                    bypass_check: true,
                    parent_id: folder,
                    use_all_org: false,
                    use_self_context: false,
                    use_self_parent: false,
                    feature,
                });
            }
            return Err(AuthExtractorRejection::unauthorized("Unauthorized Access"));
        }

        if common::meta::ingestion_routes::is_opamp(path) {
            return opamp_extractor(&parts.headers, &method, &org_id, &folder);
        }
        if is_mcp_endpoint(path) && crate::mcp_oauth::o2_oauth_on() {
            let resolved =
                rp::resolve_permission_without_folder(&path_columns, &method, &org_id, "", None);
            return mcp_extractor(&parts.headers, resolved).await;
        }

        // Only a matched ingestion route takes the stream-level bypass, never a look-alike path.
        let route = parts
            .extensions
            .get::<axum::extract::MatchedPath>()
            .map(|route| route.as_str());
        if common::meta::ingestion_routes::is_ingestion_write(&parts.method, path, route) {
            if let Some(auth_header) = parts.headers.get("Authorization")
                && let Ok(auth_str) = auth_header.to_str()
            {
                // the stream-level bypass skips RBAC, not the license gate
                let feature =
                    rp::resolve_permission(&path_columns, &method, &org_id, &folder, None)
                        .and_then(|r| r.feature);
                return Ok(AuthExtractor {
                    auth: reject_forged_session_marker(auth_str.to_owned()),
                    method,
                    o2_type: format!("stream:{org_id}"),
                    org_id,
                    bypass_check: true,
                    parent_id: folder,
                    use_all_org: false,
                    use_self_context: false,
                    use_self_parent: false,
                    feature,
                });
            }
            return Err(AuthExtractorRejection::unauthorized("Unauthorized Access"));
        }

        // Resolve permission via the declarative route table.
        // Falls back to the legacy if-else for routes not yet in the table.
        let resolve = if query.contains_key("folder") {
            rp::resolve_permission
        } else {
            rp::resolve_permission_without_folder
        };
        let resolved = match resolve(
            &path_columns,
            &method,
            &org_id,
            &folder,
            stream_type.map(|st| match st {
                StreamType::Logs => RpStreamType::Logs,
                StreamType::Metrics => RpStreamType::Metrics,
                StreamType::Traces => RpStreamType::Traces,
                StreamType::Profiles => RpStreamType::Profiles,
                StreamType::EnrichmentTables => RpStreamType::EnrichmentTables,
                _ => RpStreamType::Logs,
            }),
        ) {
            Some(r) => r,
            None => {
                // Route not yet in ROUTE_PERMISSIONS table.
                // Root users bypass in check_permissions; non-root users are denied
                // via try_is_allowed with empty method/o2_type/org_id.
                log::warn!(
                    "route missing from ROUTE_PERMISSIONS: {method} {path} — non-root users will be denied"
                );
                let auth_str = extract_auth_str_from_headers(&parts.headers).await;
                if auth_str.is_empty() {
                    return Err(AuthExtractorRejection::unauthorized("Unauthorized Access"));
                }
                return Ok(AuthExtractor {
                    auth: auth_str,
                    method: String::new(),
                    o2_type: String::new(),
                    org_id: String::new(),
                    bypass_check: false,
                    parent_id: String::new(),
                    use_all_org: false,
                    use_self_context: false,
                    use_self_parent: false,
                    feature: None,
                });
            }
        };

        let auth_str = extract_auth_str_from_headers(&parts.headers).await;
        if auth_str.is_empty() {
            return Err(AuthExtractorRejection::unauthorized("Unauthorized Access"));
        }

        if resolved.bypass_check {
            return Ok(AuthExtractor {
                auth: auth_str,
                method: resolved.method,
                o2_type: String::new(),
                org_id: String::new(),
                bypass_check: true,
                parent_id: resolved.parent_id,
                use_all_org: false,
                use_self_context: false,
                use_self_parent: false,
                feature: resolved.feature,
            });
        }

        log::debug!(
            "AuthExtractor::from_request took {} ms",
            start.elapsed().as_millis()
        );

        Ok(AuthExtractor {
            auth: auth_str,
            method: resolved.method,
            o2_type: resolved.o2_type,
            org_id: resolved.org_id,
            bypass_check: false,
            parent_id: resolved.parent_id,
            use_all_org: resolved.use_all_org,
            use_self_context: resolved.use_self_context,
            use_self_parent: resolved.use_self_parent,
            feature: resolved.feature,
        })
    }

    #[cfg(not(feature = "enterprise"))]
    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let auth_str = extract_auth_str_from_headers(&parts.headers).await;

        // if let Some(auth_header) = parts.headers.get("Authorization") {
        if !auth_str.is_empty() {
            return Ok(AuthExtractor {
                auth: auth_str.to_owned(),
                method: "".to_string(),
                o2_type: "".to_string(),
                org_id: "".to_string(),
                bypass_check: true, // bypass check permissions
                parent_id: "".to_string(),
                use_all_org: false,
                use_self_context: false,
                use_self_parent: false,
                feature: None,
            });
        }

        Err(AuthExtractorRejection::unauthorized("Unauthorized Access"))
    }
}

/// Why a request cannot reach the assistant as its own user.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AiCallerRefusal {
    /// An assumed service-account session, which the assistant's callbacks cannot carry back.
    ServiceAccount,
    /// The router named no verified user.
    NoUser,
}

impl AiCallerRefusal {
    pub fn message(self) -> &'static str {
        match self {
            AiCallerRefusal::ServiceAccount => {
                "Autobot isn't available while you're acting as a service account."
            }
            AiCallerRefusal::NoUser => "Sign in again to use Autobot.",
        }
    }
}

// The separator keeps `("ab", "c")` and `("a", "bc")` from sharing an entry.
fn password_hash_cache_key(pass: &str, salt: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(salt.as_bytes());
    hasher.update([0u8]);
    hasher.update(pass.as_bytes());
    format!("{:x}", hasher.finalize())
}

// Only server-side session resolution may emit the marker; from a client it is a forged trust
// claim.
fn reject_forged_session_marker(auth: String) -> String {
    if auth.starts_with(SESSION_AUTH_MARKER) {
        log::warn!("rejected client-supplied session trust marker in credentials");
        String::new()
    } else {
        auth
    }
}

/// §4.2: a fleet token in the header only; a cookie would let any page the user visits drive OpAMP.
#[cfg(feature = "enterprise")]
fn opamp_extractor(
    headers: &HeaderMap,
    method: &str,
    org_id: &str,
    folder: &str,
) -> Result<AuthExtractor, AuthExtractorRejection> {
    let Some(auth) = headers
        .get("Authorization")
        .and_then(|v| v.to_str().ok())
        .map(|v| reject_forged_session_marker(v.to_owned()))
        .filter(|v| {
            config::utils::base64::basic_password(v)
                .is_some_and(|p| p.starts_with(config::meta::fleet::FLEET_TOKEN_PREFIX))
        })
    else {
        return Err(AuthExtractorRejection::unauthorized("Unauthorized Access"));
    };
    // The token's fixed scope is its authorization; the validator confines it to its org's writes.
    Ok(AuthExtractor {
        auth,
        method: method.to_string(),
        o2_type: String::new(),
        org_id: org_id.to_string(),
        bypass_check: true,
        parent_id: folder.to_string(),
        use_all_org: false,
        use_self_context: false,
        use_self_parent: false,
        feature: None,
    })
}

/// §8: on `/{org}/mcp` with MCP OAuth on, only an `Authorization` header counts: Basic, any
/// bearer, or the assistant's forwarded native session. Cookies and session forms never do.
#[cfg(feature = "enterprise")]
async fn mcp_extractor(
    headers: &HeaderMap,
    resolved: Option<o2_openfga::meta::route_permissions::ResolvedRoute>,
) -> Result<AuthExtractor, AuthExtractorRejection> {
    let header = headers.get("Authorization").and_then(|v| v.to_str().ok());
    // A browser never attaches this header on its own, so it is no cross-site credential.
    let auth = match header {
        Some(v) if v.starts_with("Bearer ") => match forwarded_native_session(v).await {
            Some(resolved) => Some(resolved).filter(|resolved| !resolved.is_empty()),
            None => Some(v.to_owned()),
        },
        Some(v) if v.starts_with("Basic ") => Some(v.to_owned()),
        _ => None,
    };
    let (Some(auth), Some(resolved)) = (auth, resolved) else {
        return Err(AuthExtractorRejection::unauthorized("Unauthorized Access"));
    };
    Ok(AuthExtractor {
        auth,
        method: resolved.method,
        o2_type: resolved.o2_type,
        org_id: resolved.org_id,
        bypass_check: resolved.bypass_check,
        parent_id: resolved.parent_id,
        use_all_org: resolved.use_all_org,
        use_self_context: resolved.use_self_context,
        use_self_parent: resolved.use_self_parent,
        feature: resolved.feature,
    })
}

/// What a forwarded `Bearer o2sess_<id>` resolves to: its native session, or empty for a Dex,
/// assumed or ended one; `None` for any other credential.
async fn forwarded_native_session(auth_str: &str) -> Option<String> {
    let session_key = auth_str
        .strip_prefix("Bearer ")?
        .strip_prefix(NATIVE_SESSION_BEARER_PREFIX)?;
    let resolved = resolve_session(session_key).await;
    Some(if native_session(&resolved).is_some() {
        resolved
    } else {
        String::new()
    })
}

fn auth_tokens_access_token(cookie: &str) -> String {
    let val = config::utils::base64::decode_raw(cookie).unwrap_or_default();
    let auth_tokens: AuthTokens =
        json::from_str(std::str::from_utf8(&val).unwrap_or_default()).unwrap_or_default();
    auth_tokens.access_token
}

fn extract_cookies_from_headers(headers: &HeaderMap) -> HashMap<&str, &str> {
    // Check cookies
    let cookies = headers
        .get(http::header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");

    // Parse cookies
    let cookie_map: HashMap<&str, &str> = cookies
        .split(';')
        .filter_map(|c| {
            let mut parts = c.trim().splitn(2, '=');
            Some((parts.next()?, parts.next()?))
        })
        .collect();

    cookie_map
}

pub async fn extract_auth_str_from_headers(headers: &HeaderMap) -> String {
    let cookies = extract_cookies_from_headers(headers);
    if let Some(cookie) = cookies.get("auth_tokens") {
        let access_token = auth_tokens_access_token(cookie);
        if access_token.is_empty() {
            // If cookie was set but access token is still empty
            // we check auth_ext cookie to get the token.
            cookies
                .get("auth_ext")
                .map(|cookie| {
                    let val = config::utils::base64::decode_raw(cookie).unwrap_or_default();
                    reject_forged_session_marker(
                        std::str::from_utf8(&val).unwrap_or_default().to_string(),
                    )
                })
                .unwrap_or_default()
        } else if access_token.starts_with("Basic") || access_token.starts_with("Bearer") {
            access_token
        } else if let Some(session_key) = access_token.strip_prefix("session ") {
            resolve_session(session_key).await
        } else {
            format!("Bearer {access_token}")
        }
    } else if let Some(cookie) = cookies.get("auth_ext") {
        let val = config::utils::base64::decode_raw(cookie).unwrap_or_default();
        reject_forged_session_marker(std::str::from_utf8(&val).unwrap_or_default().to_string())
    } else if let Some(auth_header) = headers.get("Authorization") {
        let Ok(auth_str) = auth_header.to_str() else {
            return String::new();
        };
        if let Some(session_key) = auth_str.strip_prefix("session ") {
            resolve_session(session_key).await
        } else if let Some(resolved) = forwarded_native_session(auth_str).await {
            resolved
        } else {
            reject_forged_session_marker(auth_str.to_owned())
        }
    } else {
        String::new()
    }
}

/// What a request's credentials resolve to, rewritten so the assistant service can carry it back.
pub async fn forwardable_auth_from_headers(headers: &HeaderMap) -> String {
    let auth = extract_auth_str_from_headers(headers).await;
    match native_session(&auth) {
        Some((session_id, _)) => format!("Bearer {NATIVE_SESSION_BEARER_PREFIX}{session_id}"),
        None => auth,
    }
}

/// The verified `user_id` header value and the forwardable credential the assistant acts with.
pub fn ai_user_credential(
    user_id: Option<&str>,
    forwarded: String,
) -> Result<(String, String), AiCallerRefusal> {
    // Forwarding rewrites native sessions, so only an assumed service account keeps the marker.
    if forwarded.starts_with(SESSION_AUTH_MARKER) {
        return Err(AiCallerRefusal::ServiceAccount);
    }
    match user_id.filter(|user| !user.is_empty()) {
        Some(user) => Ok((user.to_string(), forwarded)),
        None => Err(AiCallerRefusal::NoUser),
    }
}

/// The user an assistant call acts for, signed by its exact `user_id` header, never users.id.
#[cfg(feature = "enterprise")]
pub async fn ai_caller(
    org: &str,
    headers: &HeaderMap,
) -> Result<o2_enterprise::enterprise::ai::client::AiCaller, AiCallerRefusal> {
    let forwarded = forwardable_auth_from_headers(headers).await;
    let user_id = headers.get("user_id").and_then(|v| v.to_str().ok());
    let (user, auth) = ai_user_credential(user_id, forwarded)?;
    Ok(o2_enterprise::enterprise::ai::client::AiCaller::user(
        org, user, auth,
    ))
}

/// The `Basic` credential a pre-session browser cookie still carries, if any.
pub fn legacy_basic_cookie(headers: &HeaderMap) -> Option<String> {
    let cookies = extract_cookies_from_headers(headers);
    let access_token = auth_tokens_access_token(cookies.get("auth_tokens")?);
    access_token.starts_with("Basic ").then_some(access_token)
}

/// The id a browser's `auth_tokens` cookie names, whatever kind of session it is.
pub fn cookie_session_id(headers: &HeaderMap) -> Option<String> {
    let cookies = extract_cookies_from_headers(headers);
    auth_tokens_access_token(cookies.get("auth_tokens")?)
        .strip_prefix("session ")
        .map(str::to_string)
}

/// Turns a session id into the credential the validator checks; empty when no live row holds it.
pub async fn resolve_session(session_id: &str) -> String {
    match crate::db::session::get(session_id).await {
        Ok(token)
            if token.starts_with("Basic ")
                || token.starts_with("Bearer ")
                || token.starts_with(crate::session::NATIVE_SESSION_PREFIX) =>
        {
            // The marker keeps a session's token apart from the same token sent by a client.
            format!("{SESSION_AUTH_MARKER}{session_id}::{token}")
        }
        Ok(token) => format!("Bearer {token}"),
        Err(e) => {
            log::debug!("Failed to resolve session '{session_id}': {e}");
            String::new()
        }
    }
}

/// The session id and email of a server-resolved native session credential.
pub fn native_session(auth: &str) -> Option<(&str, &str)> {
    let (session_id, token) = auth.strip_prefix(SESSION_AUTH_MARKER)?.split_once("::")?;
    let email = token.strip_prefix(crate::session::NATIVE_SESSION_PREFIX)?;
    Some((session_id, email))
}

/// Constructs the login URL with the provided parameters.
///
/// # Arguments
///
/// * `base_url` - The base URL of the authentication service.
/// * `time` - The request time.
/// * `exp_in` - The expiration time.
/// * `auth` - The authentication token.
///
/// # Returns
///
/// The constructed login URL.
pub fn generate_presigned_url(
    username: &str,
    password: &str,
    salt: &str,
    base_url: &str,
    exp_in: i64,
    time: i64,
) -> String {
    // let time = chrono::Utc::now().timestamp();
    let stage1 = get_hash(password, salt);
    let stage2 = get_hash(&format!("{}{}", stage1, time), salt);
    let stage3 = get_hash(&format!("{}{}", stage2, exp_in), salt);

    let user_pass = format!("{username}:{stage3}");
    let auth = base64::engine::general_purpose::STANDARD.encode(user_pass);

    format!("{base_url}/auth/login?request_time={time}&exp_in={exp_in}&auth={auth}")
}

#[cfg(not(feature = "enterprise"))]
#[allow(clippy::too_many_arguments)]
pub async fn check_permissions(
    _object_id: &str,
    _org_id: &str,
    _user_id: &str,
    _object_type: &str,
    _method: &str,
    _parent_id: Option<&str>,
    _use_all_org: bool,
    _use_self_context: bool,
    _use_self_parent: bool,
) -> bool {
    false
}

/// False if Auth fails, an OpenFGA outage included; [`try_check_permissions`] keeps it apart.
#[cfg(feature = "enterprise")]
#[allow(clippy::too_many_arguments)]
pub async fn check_permissions(
    object_id: &str,
    org_id: &str,
    user_id: &str,
    object_type: &str,
    method: &str,
    parent_id: Option<&str>,
    use_all_org: bool,
    use_self_context: bool,
    use_self_parent: bool,
) -> bool {
    try_check_permissions(
        object_id,
        org_id,
        user_id,
        object_type,
        method,
        parent_id,
        use_all_org,
        use_self_context,
        use_self_parent,
    )
    .await
    .unwrap_or_else(|err| {
        crate::authz::list::record_error_denial(err.reason);
        false
    })
}

#[cfg(not(feature = "enterprise"))]
#[allow(clippy::too_many_arguments)]
pub async fn try_check_permissions(
    _object_id: &str,
    _org_id: &str,
    _user_id: &str,
    _object_type: &str,
    _method: &str,
    _parent_id: Option<&str>,
    _use_all_org: bool,
    _use_self_context: bool,
    _use_self_parent: bool,
) -> Result<bool, crate::authz::unavailable::AuthzUnavailable> {
    Ok(false)
}

/// [`check_permissions`] that answers an OpenFGA outage as `Err`; a user outside the org is
/// `Ok(false)`.
#[cfg(feature = "enterprise")]
#[allow(clippy::too_many_arguments)]
pub async fn try_check_permissions(
    object_id: &str,
    org_id: &str,
    user_id: &str,
    object_type: &str,
    method: &str,
    parent_id: Option<&str>,
    use_all_org: bool,
    use_self_context: bool,
    use_self_parent: bool,
) -> Result<bool, crate::authz::unavailable::AuthzUnavailable> {
    if is_root_user(user_id) {
        return Ok(true);
    }
    let Some(user) = get_user(Some(org_id), user_id).await else {
        return Ok(false);
    };
    // The stored email, not the header's user id, so casing or an alias cannot change the answer.
    crate::authz::try_check_permissions(
        &user.email,
        AuthExtractor {
            auth: "".to_string(),
            method: method.to_string(),
            o2_type: format!(
                "{}:{}",
                OFGA_MODELS
                    .get(object_type)
                    .map_or(object_type, |model| model.key),
                object_id
            ),
            org_id: org_id.to_string(),
            bypass_check: false,
            parent_id: parent_id.unwrap_or("").to_string(),
            use_all_org,
            use_self_context,
            use_self_parent,
            feature: None,
        },
        user.role,
        user.is_external,
    )
    .await
}

/// The first object `reads` refuses, asking once per distinct trimmed id; an outage is `Err`.
#[cfg(feature = "enterprise")]
pub async fn try_first_unreadable<'a, R: ReadCheck + Sync>(
    objects: &[(&'static str, &'a str)],
    reads: &R,
) -> Result<Option<(&'static str, &'a str)>, crate::authz::unavailable::AuthzUnavailable> {
    let mut asked = std::collections::HashSet::new();
    for &(resource, id) in objects {
        let id = id.trim();
        if asked.insert((resource, id)) && !reads.try_can_read(resource, id).await? {
            return Ok(Some((resource, id)));
        }
    }
    Ok(None)
}

// OSS has no folder boundary to cross, so this allows where the `check_permissions`
// stub above denies: there is no folder ACL to consult, not a failed lookup.
#[cfg(not(feature = "enterprise"))]
pub async fn try_check_folder_write_permissions(
    _org_id: &str,
    _user_id: &str,
    _folder_type: &str,
    _folder_id: &str,
) -> Result<bool, crate::authz::unavailable::AuthzUnavailable> {
    Ok(true)
}

/// A source-folder check proves the caller may take the object out, never that
/// they may put it into a destination folder they cannot otherwise reach.
///
/// Checks POST, the verb the create routes require on a folder: putting an
/// object into a folder is authorized the same way whether it arrives by
/// create, move or clone.
#[cfg(feature = "enterprise")]
pub async fn try_check_folder_write_permissions(
    org_id: &str,
    user_id: &str,
    folder_type: &str,
    folder_id: &str,
) -> Result<bool, crate::authz::unavailable::AuthzUnavailable> {
    try_check_permissions(
        folder_id,
        org_id,
        user_id,
        folder_type,
        "POST",
        None,
        false,
        false,
        true,
    )
    .await
}

#[cfg(feature = "enterprise")]
pub async fn extract_auth_expiry_and_user_id(
    parts: &Parts,
) -> (Option<chrono::DateTime<chrono::Utc>>, Option<String>) {
    let exchange_connector = &o2_dex::config::get_config().token_exchange_connector_id;
    let purpose = common::utils::jwt::TokenPurpose::Request { exchange_connector };
    let decode =
        async |token: &str| match common::utils::jwt::verify_dex_token(token, purpose, true)
            .await
            .map(|(_, token_data)| token_data)
        {
            Ok(Some(token_data)) => token_data
                .claims
                .get("exp")
                .and_then(|exp| exp.as_i64())
                .and_then(|exp_ts| chrono::DateTime::from_timestamp(exp_ts, 0)),
            Ok(None) => None,
            Err(e) => {
                log::error!("Error verifying token: {e}");
                None
            }
        };

    let auth_str = extract_auth_str_from_headers(&parts.headers).await;
    if auth_str.is_empty() {
        return (None, None);
    } else if let Some((_, email)) = native_session(&auth_str) {
        return (None, Some(email.to_string()));
    } else if auth_str.starts_with("Basic") {
        let user_id = get_user_email_from_auth_str(&auth_str).await;
        return (None, user_id);
    } else if auth_str.starts_with("Bearer") {
        let user_id = get_user_email_from_auth_str(&auth_str).await;
        let stripped_bearer_token = auth_str.strip_prefix("Bearer ").unwrap();
        let exp = decode(stripped_bearer_token).await;
        return (exp, user_id);
    } else if auth_str.starts_with("session ") {
        let session_key = auth_str.strip_prefix("session ").unwrap();
        let stripped_bearer_token = match crate::db::session::get(session_key).await {
            Ok(bearer_token) => bearer_token,
            Err(e) => {
                log::error!("Error getting session: {e}");
                return (None, None);
            }
        };
        let exp = decode(&stripped_bearer_token).await;
        let bearer_full_token = format!("Bearer {stripped_bearer_token}");
        let user_id = get_user_email_from_auth_str(&bearer_full_token).await;
        return (exp, user_id);
    }
    (None, None)
}

pub fn build_basic_auth_header(email: &str, token: &str) -> String {
    let credentials = format!("{email}:{token}");
    let encoded = base64::engine::general_purpose::STANDARD.encode(credentials.as_bytes());
    format!("Basic {encoded}")
}

#[cfg(test)]
mod tests {
    use config::{DEFAULT_ORG, utils::hash::get_passcode_hash};
    use db::user::is_root_user;
    use infra::{db as infra_db, table as infra_table};

    use super::*;
    use crate::{common::meta::user::UserRequest, organization, users};

    #[test]
    fn test_valid_emails() {
        assert!(is_valid_email("user@example.com"));
        assert!(is_valid_email("john.doe+123@mail.co.in"));
        assert!(is_valid_email("a_b-c.d+e@domain.org"));
        // Regression for #12961: local part ending in a single-char dotted segment.
        assert!(is_valid_email("first.x@example.com"));
        assert!(is_valid_email("s.a@example.com"));
        assert!(is_valid_email("first.x.y@example.com"));
        assert!(is_valid_email("first.xy@example.com"));
        // TLDs longer than 6 letters, incl. the RFC 2606 reserved `.invalid`
        // used across the API test suite.
        assert!(is_valid_email("sa_88dddbd4@test.invalid"));
        assert!(is_valid_email("user@example.software"));
        assert!(!is_valid_email("no-at-symbol.com"));
        assert!(!is_valid_email("@missing-user.com"));
        assert!(!is_valid_email("user@.com"));
        assert!(!is_valid_email("user@com"));
        assert!(!is_valid_email("user@domain..com"));
    }

    #[test]
    fn test_generate_presigned_url() {
        let password = "password";
        let salt = "saltsalt";
        let username = "user";
        let base_url = "https://example.com";
        let exp_in = 3600;
        let time = 1634567890;

        let expected_url = format!(
            "{}/auth/login?request_time={}&exp_in={}&auth={}",
            base_url,
            time,
            exp_in,
            "dXNlcjokYXJnb24yZCR2PTE2JG09MjA0OCx0PTQscD0yJGMyRnNkSE5oYkhRJGNwTElHZzdEaFl1Vi9nSWxMaCtRZksrS29Vd2ZFaGVpdHkwc3Z0c243Y1E="
        );

        let generated_url =
            generate_presigned_url(username, password, salt, base_url, exp_in, time);

        assert_eq!(generated_url, expected_url);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn ingestion_write_carries_its_route_feature() {
        use axum::{Router, body::Body, routing::post};
        use config::meta::feature::Feature;
        use tower::ServiceExt;

        // `MatchedPath` only exists on a routed request, so the extractor runs behind a router.
        let app = Router::new()
            .route(
                "/{org_id}/v1/logs",
                post(|auth: AuthExtractor| async move {
                    (auth.bypass_check && auth.feature == Some(&[Feature::Logs][..])).to_string()
                }),
            )
            .route(
                "/{org_id}/kv/{key}",
                post(|auth: AuthExtractor| async move { auth.bypass_check.to_string() }),
            );
        for (uri, expected) in [("/myorg/v1/logs", "true"), ("/myorg/kv/_json", "false")] {
            let request = axum::http::Request::post(uri)
                .header("Authorization", "Basic cm9vdEBleGFtcGxlLmNvbTpwYXNz")
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), axum::http::StatusCode::OK, "{uri}");
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(body, expected, "{uri}");
        }
    }

    #[tokio::test]
    async fn test_is_root_user() {
        assert!(!is_root_user("dummy"));
    }

    #[tokio::test]
    #[ignore]
    async fn test_is_root_user2() {
        infra_db::create_table().await.unwrap();
        infra_table::create_user_tables().await.unwrap();
        organization::check_and_create_org_without_ofga(DEFAULT_ORG)
            .await
            .unwrap();
        let _ = users::create_root_user_if_not_exists(
            DEFAULT_ORG,
            UserRequest {
                email: "root@example.com".to_string(),
                password: "Complexpass#123".to_string(),
                role: UserOrgRole {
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
        db::user::cache().await.unwrap();
        db::organization::cache().await.unwrap();
        db::org_users::cache().await.unwrap();
        assert!(is_root_user("root@example.com"));
        assert!(!is_root_user("root2@example.com"));
    }

    #[tokio::test]
    async fn test_get_hash() {
        let hash =
            "$argon2d$v=16$m=2048,t=4,p=2$VGVzdFNhbHQ$CZzrFPtqjY4mIPYwoDztCJ3OGD5M0P37GH4QddwrbZk";
        assert_eq!(get_hash("Pass#123", "TestSalt"), hash);
    }

    #[tokio::test]
    async fn test_get_hash_for_pass() {
        let pass1 = get_hash("Pass#123", "openobserve");
        let time = chrono::Utc::now().timestamp();
        let pass2 = get_hash(&format!("{}{}", pass1, time), "openobserve");
        let exp_in = 600;
        let pass3 = get_hash(&format!("{}{}", pass2, exp_in), "openobserve");
        println!("time: {time}");
        println!("pass3: {pass3}");

        let user_pass = format!("{}:{}", "b@b.com", pass3);
        let auth = base64::engine::general_purpose::STANDARD.encode(user_pass);
        println!(
            "http://localhost:5080/auth/login?request_time={time}&exp_in={exp_in}&auth={auth}"
        );
    }

    #[test]
    fn password_hash_cache_never_holds_the_plaintext() {
        let (pass, salt) = ("plaintext-marker-pass", "plaintext-marker-salt");
        let hash = get_hash(pass, salt);
        let key = password_hash_cache_key(pass, salt);
        assert!(!key.contains(pass) && !key.contains(salt));
        assert_eq!(PASSWORD_HASH.lock().peek(&key), Some(&hash));
        assert!(
            PASSWORD_HASH
                .lock()
                .iter()
                .all(|(k, _)| !k.contains(pass) && !k.contains(salt))
        );
    }

    #[test]
    fn password_hash_cache_stays_bounded() {
        let cap = PASSWORD_HASH_CACHE_CAPACITY.get();
        let hash = get_passcode_hash("bounded", "bounded-salt");
        for i in 0..cap + 50 {
            PASSWORD_HASH.lock().put(
                password_hash_cache_key(&format!("guess-{i}"), "bounded-salt"),
                hash.clone(),
            );
        }
        get_hash("one-more-guess", "bounded-salt");
        assert!(PASSWORD_HASH.lock().len() <= cap);
    }

    #[test]
    fn unusable_salts_hash_to_none_instead_of_panicking() {
        assert_eq!(try_get_hash("anything", ""), None);
        assert_eq!(try_get_hash("anything", "ab"), None);
        assert_eq!(try_get_hash("anything", &"s".repeat(49)), None);
        assert_eq!(
            try_get_hash("Pass#123", "TestSalt").as_deref(),
            Some(
                "$argon2d$v=16$m=2048,t=4,p=2$VGVzdFNhbHQ$CZzrFPtqjY4mIPYwoDztCJ3OGD5M0P37GH4QddwrbZk"
            )
        );
    }

    #[test]
    fn test_get_hash_caching() {
        let pass = "testpass";
        let salt = "testsalt";

        // First call should create hash and cache it
        let hash1 = get_hash(pass, salt);

        // Second call should return cached value
        let hash2 = get_hash(pass, salt);

        assert_eq!(hash1, hash2);
        assert!(!hash1.is_empty());
    }

    #[test]
    fn test_email_regex_edge_cases() {
        // Valid emails
        assert!(is_valid_email("test@example.com"));
        assert!(is_valid_email("user.name@example.com"));
        assert!(is_valid_email("user+tag@example.com"));
        assert!(is_valid_email("user_name@example.co.uk"));
        assert!(is_valid_email("123@example.com"));

        // Invalid emails
        assert!(!is_valid_email(""));
        assert!(!is_valid_email("no-at-sign"));
        assert!(!is_valid_email("@no-user.com"));
        assert!(!is_valid_email("user@"));
        assert!(!is_valid_email("user..double@example.com"));
        assert!(!is_valid_email("user@no-domain"));
        assert!(!is_valid_email("user@domain.c")); // TLD too short
        assert!(!is_valid_email("user with space@example.com"));
        assert!(!is_valid_email("user@domain with space.com"));
        assert!(!is_valid_email(".user@example.com"));
        assert!(!is_valid_email("user@.example.com"));
        assert!(!is_valid_email("user.@example.com")); // trailing dot in local part
        assert!(!is_valid_email("user@example.com trailing")); // trailing garbage
    }

    #[test]
    fn test_generate_presigned_url_variations() {
        let username = "testuser";
        let password = "testpass";
        let salt = "testsalt";
        let base_url = "https://auth.example.com";
        let exp_in = 7200;
        let time = 1600000000;

        let url = generate_presigned_url(username, password, salt, base_url, exp_in, time);

        assert!(url.starts_with(base_url));
        assert!(url.contains("/auth/login"));
        assert!(url.contains(&format!("request_time={time}")));
        assert!(url.contains(&format!("exp_in={exp_in}")));
        assert!(url.contains("auth="));

        // Test with different parameters
        let url2 = generate_presigned_url(username, password, salt, base_url, exp_in, time + 1);
        assert_ne!(url, url2); // Different time should generate different URL

        let url3 = generate_presigned_url("different", password, salt, base_url, exp_in, time);
        assert_ne!(url, url3); // Different username should generate different URL
    }

    #[tokio::test]
    async fn test_save_org_tuples_non_enterprise() {
        // In non-enterprise mode, this should not panic and return immediately
        save_org_tuples("test_org").await;
        // If we reach here, the function completed successfully
    }

    #[tokio::test]
    async fn test_delete_org_tuples_non_enterprise() {
        // In non-enterprise mode, this should not panic and return immediately
        assert!(delete_org_tuples("test_org").await.is_ok());
        // If we reach here, the function completed successfully
    }

    // Gated to match what it asserts. Without this the test runs under
    // `--features enterprise` too, where `get_role` returns the mapped role
    // rather than collapsing to Admin — so it failed the entire enterprise
    // test build on a claim it never made about enterprise.
    #[cfg(not(feature = "enterprise"))]
    #[test]
    fn test_get_role_non_enterprise() {
        let user_role = UserOrgRole {
            base_role: UserRole::User,
            custom_role: None,
        };

        // In non-enterprise mode, should always return Admin
        assert_eq!(get_role(&user_role), UserRole::Admin);
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_check_permissions_non_enterprise() {
        // In non-enterprise mode, should always return false
        let result = check_permissions(
            "test_object",
            "test_org",
            "test_user",
            "dashboard",
            "GET",
            None,
            false,
            false,
            false,
        )
        .await;

        assert!(!result);
    }

    // OSS has no folder boundary to cross, so the destination check must never
    // block a move there — only enterprise+OpenFGA gates folders.
    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn test_check_folder_write_permissions_non_enterprise_allows() {
        let result = try_check_folder_write_permissions(
            "test_org",
            "test_user",
            "alert_folders",
            "dst_folder",
        )
        .await;

        assert_eq!(result, Ok(true));
    }

    #[test]
    fn test_regex_compilation() {
        // Smoke-test the re-exported regexes compile and behave. Exhaustive
        // coverage lives in `config::utils::str` where they are defined.
        assert!(RE_OFGA_UNSUPPORTED_NAME.is_match("test:name"));
        assert!(!RE_OFGA_UNSUPPORTED_NAME.is_match("valid_name"));
        assert!(EMAIL_REGEX.is_match("test@example.com"));
        assert!(!EMAIL_REGEX.is_match("invalid-email"));
    }

    #[test]
    fn test_resolve_write_method_alert_crud_put() {
        let path: Vec<&str> = "v2/default/alerts/abc123".split('/').collect();
        assert_eq!(resolve_write_method("PUT", &path), "PUT");
    }

    #[test]
    fn test_resolve_write_method_patch_normalizes_to_put() {
        let path: Vec<&str> = "v2/default/alerts/abc123".split('/').collect();
        assert_eq!(resolve_write_method("PATCH", &path), "PUT");
    }

    #[test]
    fn test_resolve_write_method_delete_fields_uses_delete() {
        let path: Vec<&str> = "default/streams/mystream/delete_fields"
            .split('/')
            .collect();
        assert_eq!(resolve_write_method("PUT", &path), "DELETE");
        assert_eq!(resolve_write_method("PATCH", &path), "DELETE");
    }

    #[test]
    fn test_build_basic_auth_header_format() {
        use base64::Engine as _;
        let header = build_basic_auth_header("user@example.com", "mytoken");
        assert!(header.starts_with("Basic "));
        let encoded = header.strip_prefix("Basic ").unwrap();
        let decoded = String::from_utf8(
            base64::engine::general_purpose::STANDARD
                .decode(encoded)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(decoded, "user@example.com:mytoken");
    }

    #[test]
    fn test_reject_forged_session_marker() {
        assert_eq!(
            reject_forged_session_marker("Session::forged::Basic dXNlcjpwYXNz".to_string()),
            "",
            "a client-supplied session marker must not survive extraction"
        );
        assert_eq!(
            reject_forged_session_marker("Session::".to_string()),
            "",
            "a bare marker must not survive extraction either"
        );
        for untouched in ["Basic dXNlcjpwYXNz", "Bearer jwt", "session abc", ""] {
            assert_eq!(
                reject_forged_session_marker(untouched.to_string()),
                untouched,
                "ordinary credentials must pass through unchanged"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn auth_ext_with_an_overflowing_request_time_is_expired() {
        let auth_ext = format!(
            "auth_ext {}",
            config::utils::base64::encode("u@example.com:x")
        );
        let auth = format!(
            r#"{{"auth_ext":"{auth_ext}","refresh_token":"","request_time":{},"expires_in":300}}"#,
            i64::MIN
        );
        assert_eq!(get_user_email_from_auth_str(&auth).await, None);
    }

    // Each URI is what the extractor sees once axum has stripped the `/api` mount.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_extractor_reads_the_org_the_route_serves() {
        let mut misread = vec![];
        for (method, uri, served) in [
            ("POST", "/kv/kv/_search", "kv"),
            ("POST", "/api/kv/_search", "api"),
            ("POST", "/v2/kv/_search", "v2"),
            ("GET", "/v2/acme/alerts?folder=default", "acme"),
        ] {
            let (mut parts, ()) = http::Request::builder()
                .method(method)
                .uri(uri)
                .header(http::header::AUTHORIZATION, "Basic eDp5")
                .body(())
                .unwrap()
                .into_parts();
            let auth = AuthExtractor::from_request_parts(&mut parts, &())
                .await
                .unwrap_or_else(|e| panic!("{method} {uri}: {}", e.message));
            if auth.org_id != served {
                misread.push(format!(
                    "{method} /api{uri}: resolved org {:?}",
                    auth.org_id
                ));
            }
        }
        assert!(misread.is_empty(), "{misread:#?}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn session_cookie_without_a_space_does_not_panic() {
        for access_token in ["sessionX", "session"] {
            let tokens = format!(r#"{{"access_token":"{access_token}","refresh_token":""}}"#);
            let cookie = format!("auth_tokens={}", config::utils::base64::encode(&tokens));
            let mut headers = HeaderMap::new();
            headers.insert(http::header::COOKIE, cookie.parse().unwrap());
            assert_eq!(
                extract_auth_str_from_headers(&headers).await,
                format!("Bearer {access_token}")
            );
        }
    }

    #[cfg(feature = "enterprise")]
    fn basic(credentials: &str) -> String {
        format!("Basic {}", config::utils::base64::encode(credentials))
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn mcp_extractor_takes_the_authorization_header_only() {
        use o2_openfga::meta::route_permissions::resolve_permission_without_folder;

        let row =
            || resolve_permission_without_folder(&["default", "mcp"], "POST", "default", "", None);
        let tokens =
            r#"{"access_token":"Bearer eyJhbGciOiJSUzI1NiJ9.e30.c2ln","refresh_token":""}"#;
        let cookie = format!("auth_tokens={}", config::utils::base64::encode(tokens));
        let service_account = basic("sa@example.com:token");
        let live = config::utils::time::now_micros() + 3_600_000_000;
        for (id, token) in [
            ("mcp-native", "Native mcp@example.com"),
            ("mcp-dex", "eyJdex.jwt.sig"),
        ] {
            crate::db::session::cache_session(id, token, live, config::utils::time::now_micros());
        }
        let assistant = "Session::mcp-native::Native mcp@example.com";
        for (name, value, accepted) in [
            (
                "authorization",
                "Bearer o2dt.e30.bWFj",
                Some("Bearer o2dt.e30.bWFj"),
            ),
            (
                "authorization",
                service_account.as_str(),
                Some(service_account.as_str()),
            ),
            (
                "authorization",
                "Bearer eyJhbGciOiJSUzI1NiJ9.e30.c2ln",
                Some("Bearer eyJhbGciOiJSUzI1NiJ9.e30.c2ln"),
            ),
            ("authorization", "Bearer o2sess_mcp-native", Some(assistant)),
            ("authorization", "Bearer o2sess_mcp-dex", None),
            ("authorization", "Bearer o2sess_abc", None),
            ("authorization", "session mcp-native", None),
            ("authorization", "Session::s1::Basic eDp5", None),
            ("cookie", cookie.as_str(), None),
        ] {
            let mut headers = HeaderMap::new();
            headers.insert(name, value.parse().unwrap());
            match mcp_extractor(&headers, row()).await {
                Ok(auth) => {
                    assert_eq!(Some(auth.auth.as_str()), accepted, "{name}: {value}");
                    assert_eq!(auth.method, "LIST", "{value}");
                    assert!(!auth.bypass_check, "{value}");
                    assert!(header_is_checked(&headers, &auth.auth), "{value}");
                }
                Err(_) => assert!(accepted.is_none(), "{name}: {value} must pass"),
            }
        }
        // The header MCP resends on its tool calls must be the credential the auth layer checked.
        for (sent, checked, same) in [
            (None, "Bearer o2dt.A", true),
            (Some("Bearer o2dt.V"), "Bearer o2dt.A", false),
            (Some("Bearer o2sess_mcp-native"), assistant, true),
            (Some("Bearer o2sess_other"), assistant, false),
            (Some("session mcp-native"), assistant, true),
            (Some("Basic eDp5"), assistant, false),
        ] {
            let mut headers = HeaderMap::new();
            if let Some(sent) = sent {
                headers.insert("authorization", sent.parse().unwrap());
            }
            assert_eq!(
                header_is_checked(&headers, checked),
                same,
                "{sent:?} {checked}"
            );
        }
        assert!(is_mcp_endpoint("default/mcp") && !is_mcp_endpoint("default/mcp/x"));
        assert!(!is_mcp_endpoint("/mcp") && !is_mcp_endpoint("default/streams"));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn opamp_extractor_takes_fleet_tokens_only() {
        let headers = |name: http::header::HeaderName, value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(name, value.parse().unwrap());
            headers
        };

        // The validator trims the password, so a padded token is still a fleet token.
        for credentials in [
            "agent:o2ft_x",
            "admin@example.com: o2ft_x",
            "agent:o2ft_x\n",
        ] {
            let fleet_token = headers(http::header::AUTHORIZATION, &basic(credentials));
            for method in ["GET", "POST"] {
                let ext = opamp_extractor(&fleet_token, method, "default", "")
                    .unwrap_or_else(|_| panic!("{method} rejected"));
                assert!(ext.bypass_check, "{method} {credentials:?}");
            }
        }

        for login in [
            basic("user@example.com:pw"),
            "Bearer o2ft_x".to_string(),
            basic("o2ft_x:pw"),
        ] {
            let login = headers(http::header::AUTHORIZATION, &login);
            for method in ["GET", "POST"] {
                let Err(rejection) = opamp_extractor(&login, method, "default", "") else {
                    panic!("only a fleet token may connect, {method}");
                };
                assert_eq!(rejection.status_code, StatusCode::UNAUTHORIZED);
            }
        }

        let cookie = headers(
            http::header::COOKIE,
            "auth_tokens=eyJhY2Nlc3NfdG9rZW4iOiJ4In0=",
        );
        let Err(rejection) = opamp_extractor(&cookie, "GET", "default", "") else {
            panic!("a cookie must never authenticate OpAMP");
        };
        assert_eq!(rejection.status_code, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn forwardable_auth_table() {
        let live = config::utils::time::now_micros() + 3_600_000_000;
        for (id, token) in [
            ("fwd-native", "Native fwd@example.com"),
            ("fwd-dex", "eyJdex.jwt.sig"),
            ("fwd-assumed", "Basic c2E6dG9rZW4="),
        ] {
            crate::db::session::cache_session(id, token, live, config::utils::time::now_micros());
        }
        let cookie = |id: &str| {
            let tokens = format!(r#"{{"access_token":"session {id}","refresh_token":""}}"#);
            let value = format!("auth_tokens={}", config::utils::base64::encode(&tokens));
            (http::header::COOKIE, value)
        };
        let header = |value: &str| (http::header::AUTHORIZATION, value.to_string());
        let native = "Session::fwd-native::Native fwd@example.com";
        let verified = Some("fwd@example.com");
        // (request, what the validator sees, what the assistant service is handed, the verified
        // user an audit names)
        let cases = [
            (
                cookie("fwd-native"),
                native,
                "Bearer o2sess_fwd-native",
                verified,
            ),
            (
                header("Bearer o2sess_fwd-native"),
                native,
                "Bearer o2sess_fwd-native",
                verified,
            ),
            (
                header("session fwd-native"),
                native,
                "Bearer o2sess_fwd-native",
                verified,
            ),
            (
                cookie("fwd-dex"),
                "Bearer eyJdex.jwt.sig",
                "Bearer eyJdex.jwt.sig",
                None,
            ),
            (header("Bearer o2sess_fwd-dex"), "", "", None),
            (
                cookie("fwd-assumed"),
                "Session::fwd-assumed::Basic c2E6dG9rZW4=",
                "Session::fwd-assumed::Basic c2E6dG9rZW4=",
                None,
            ),
            (header("Bearer o2sess_fwd-gone"), "", "", None),
            (
                header("Basic dXNlcjpwdw=="),
                "Basic dXNlcjpwdw==",
                "Basic dXNlcjpwdw==",
                None,
            ),
            (header(native), "", "", None),
        ];
        for ((name, value), extracted, forwarded, user) in cases {
            let mut headers = HeaderMap::new();
            headers.insert(name, value.parse().unwrap());
            assert_eq!(
                extract_auth_str_from_headers(&headers).await,
                extracted,
                "{value}"
            );
            assert_eq!(
                forwardable_auth_from_headers(&headers).await,
                forwarded,
                "{value}"
            );
            let auth = extract_auth_str_from_headers(&headers).await;
            assert_eq!(
                verified_user_email_from_auth_str(&auth).await.as_deref(),
                user,
                "{value}"
            );
        }
    }

    #[test]
    fn ai_user_credential_refuses_assumed_accounts_and_unnamed_users() {
        use AiCallerRefusal::{NoUser, ServiceAccount};
        let ok = |user: &str, auth: &str| Ok((user.to_string(), auth.to_string()));
        let cases = [
            (
                Some("Ü@x.io"),
                "Bearer o2sess_s1",
                ok("Ü@x.io", "Bearer o2sess_s1"),
            ),
            (
                Some("a@x.io"),
                "Basic dXNlcjpwdw==",
                ok("a@x.io", "Basic dXNlcjpwdw=="),
            ),
            (
                Some("sa@x.io"),
                "Session::s2::Basic c2E6dG9rZW4=",
                Err(ServiceAccount),
            ),
            (None, "Basic dXNlcjpwdw==", Err(NoUser)),
            (Some(""), "Bearer eyJdex", Err(NoUser)),
        ];
        for (user_id, forwarded, expected) in cases {
            assert_eq!(
                ai_user_credential(user_id, forwarded.to_string()),
                expected,
                "{forwarded}"
            );
        }
    }
}
