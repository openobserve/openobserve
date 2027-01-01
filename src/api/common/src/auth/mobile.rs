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

//! The app's `o2m.` bearer on org routes: live session, allow-list (MD-5) and membership.

use axum::http::Method;
#[cfg(any(feature = "enterprise", test))]
use config::meta::{oncall::pairing::MobileSession, user::User};

use self::Seg::{Except, Lit, Param};
#[cfg(any(feature = "enterprise", test))]
use super::validator::{AuthError, AuthValidationResult};

/// `{response_id}` beside the router's `/responses/escalation` list route.
const RESPONSE_ID: Seg = Except(&["escalation"]);
/// `{install_id}` beside the web-only `/my/devices/pairing` routes (MD-15).
const INSTALL_ID: Seg = Except(&["pairing"]);

/// Every route an `o2m.` token may call, below `/api`; pairing routes 1, 2 and 15 never (Q1).
#[rustfmt::skip]
const MOBILE_SCOPE: &[MobileRoute] = &[
    route("GET", &[Lit("organizations")]),
    route("GET", &[Param, Lit("config")]),
    route("GET", &[Param, Lit("oncall"), Lit("teams"), Param, Lit("overview")]),
    route("GET", &[Param, Lit("oncall"), Lit("responses")]),
    route("GET", &[Param, Lit("oncall"), Lit("responses"), RESPONSE_ID]),
    route("GET", &[Param, Lit("oncall"), Lit("responses"), RESPONSE_ID, Lit("history")]),
    route("GET", &[Param, Lit("oncall"), Lit("responses"), RESPONSE_ID, Lit("escalation")]),
    route("GET", &[Param, Lit("oncall"), Lit("responses"), RESPONSE_ID, Lit("report")]),
    route("GET", &[Param, Lit("oncall"), Lit("incidents"), Param, Lit("responses")]),
    route("POST", &[Param, Lit("oncall"), Lit("responses"), RESPONSE_ID, Lit("acknowledge")]),
    route("POST", &[Param, Lit("oncall"), Lit("responses"), RESPONSE_ID, Lit("escalate")]),
    route("POST", &[Param, Lit("oncall"), Lit("responses"), RESPONSE_ID, Lit("handoff")]),
    route("GET", &[Param, Lit("oncall"), Lit("my"), Lit("teams")]),
    route("GET", &[Param, Lit("oncall"), Lit("my"), Lit("deliveries")]),
    route("POST", &[Param, Lit("oncall"), Lit("my"), Lit("deliveries"), Lit("read")]),
    route("GET", &[Param, Lit("oncall"), Lit("my"), Lit("devices")]),
    route("PUT", &[Param, Lit("oncall"), Lit("my"), Lit("devices"), INSTALL_ID]),
    route("DELETE", &[Param, Lit("oncall"), Lit("my"), Lit("devices"), INSTALL_ID]),
    route("POST", &[Param, Lit("oncall"), Lit("my"), Lit("devices"), INSTALL_ID, Lit("test")]),
];

/// Set only by the validator; a request extension, so a client can never supply it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MobileCaller {
    pub session_id: String,
    pub install_id: String,
}

/// What `auth_middleware` needs to check a call's proof; never printed, it holds the token.
pub struct MobileAuth {
    pub caller: MobileCaller,
    pub device_public_key: String,
    pub access_token: String,
    /// The session still holds a previous refresh token, which this call's first use ends.
    pub prev_pending: bool,
}

/// Why a person may not act in an org from the app's own routes (A4-R11).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MemberRefusal {
    NotMember,
    Blocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Seg {
    Lit(&'static str),
    Param,
    /// A parameter that never takes one of these router literals.
    Except(&'static [&'static str]),
}

struct MobileRoute {
    method: &'static str,
    segments: &'static [Seg],
}

/// Validates an `o2m.` bearer up to, not including, the user's permissions. [strong: reads only]
#[cfg(feature = "enterprise")]
pub async fn validate_mobile(
    token: &str,
    path: &str,
    path_prefix: &str,
    method: &Method,
) -> Result<AuthValidationResult, AuthError> {
    let now = config::utils::time::now_micros();
    let lookup = async |hash: &str| {
        infra::table::mobile_sessions::get_by_access_hash(hash)
            .await
            .map_err(|e| {
                log::error!("[mobile] session lookup: {e}");
                AuthError::Unavailable("Service Unavailable".to_string())
            })
    };
    let blocked = async |user: &User| super::validator::blocked_external(user).await;
    let admitted = admit(
        token,
        path,
        path_prefix,
        method,
        now,
        lookup,
        user_of,
        blocked,
    )
    .await?;
    match super::validator::app_session_refused(&admitted.user_email).await {
        Ok(false) => Ok(admitted),
        Ok(true) => Err(coded_unauthorized("invalid_token")),
        Err(e) => {
            log::error!("[mobile] login switches: {e}");
            Err(AuthError::Unavailable("Service Unavailable".to_string()))
        }
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn validate_mobile(
    _token: &str,
    _path: &str,
    _path_prefix: &str,
    _method: &Method,
) -> Result<super::validator::AuthValidationResult, super::validator::AuthError> {
    Err(super::validator::AuthError::Unauthorized(
        "Unauthorized Access".to_string(),
    ))
}

/// The membership and blocked checks `admit` runs, for a route that names no org. [strong: reads]
#[cfg(feature = "enterprise")]
pub async fn member_refusal(org: &str, email: &str) -> Option<MemberRefusal> {
    let Some(user) = user_of(Some(org), email).await else {
        return Some(MemberRefusal::NotMember);
    };
    super::validator::blocked_external(&user)
        .await
        .then_some(MemberRefusal::Blocked)
}

/// Whether an `o2m.` token may call `method` on `path` (relative to `/api`). [pure][no-fail]
pub fn mobile_scope(method: &Method, path: &str) -> bool {
    let path = path.strip_prefix('/').unwrap_or(path);
    let columns: Vec<&str> = path.split('/').collect();
    MOBILE_SCOPE
        .iter()
        .any(|r| r.method == method.as_str() && segments_match(r.segments, &columns))
}

const fn route(method: &'static str, segments: &'static [Seg]) -> MobileRoute {
    MobileRoute { method, segments }
}

/// The session, the allow-list, then the person in the route's org (A2b-R1).
#[cfg(any(feature = "enterprise", test))]
#[allow(clippy::too_many_arguments)]
async fn admit(
    token: &str,
    path: &str,
    path_prefix: &str,
    method: &Method,
    now: i64,
    lookup: impl AsyncFn(&str) -> Result<Option<MobileSession>, AuthError>,
    user_of: impl AsyncFn(Option<&str>, &str) -> Option<User>,
    blocked: impl AsyncFn(&User) -> bool,
) -> Result<AuthValidationResult, AuthError> {
    let hash = config::meta::oncall::pairing::hash_secret(token);
    let Some(session) = lookup(&hash).await?.filter(|s| s.access_live(now)) else {
        return Err(coded_unauthorized("invalid_token"));
    };
    if !path_prefix.is_empty() || !mobile_scope(method, path) {
        return Err(coded_forbidden("route_not_allowed"));
    }
    let Some(user) = user_of(route_org(path), &session.user_email).await else {
        log::debug!("mobile token refused: not a member");
        return Err(AuthError::Forbidden("Unauthorized Access".to_string()));
    };
    if blocked(&user).await {
        log::debug!("mobile token refused: blocked identity");
        return Err(AuthError::Forbidden("Unauthorized Access".to_string()));
    }
    Ok(AuthValidationResult {
        user_email: session.user_email.clone(),
        user_role: Some(user.role),
        is_internal_user: !user.is_external,
        token_name: None,
        delegation: None,
        mcp: None,
        mobile: Some(MobileAuth {
            caller: MobileCaller {
                session_id: session.id,
                install_id: session.install_id,
            },
            device_public_key: session.device_public_key,
            access_token: token.to_string(),
            prev_pending: session.prev_refresh_hash.is_some(),
        }),
    })
}

/// The person in `org`, or for an org-less route as the Basic path finds them (`_meta` first).
#[cfg(feature = "enterprise")]
async fn user_of(org: Option<&str>, email: &str) -> Option<User> {
    match org {
        Some(org) => openobserve_core::users::get_user(Some(org), email).await,
        None => {
            let users = db::user::get_db_user(email).await.ok()?.get_all_users();
            users
                .iter()
                .find(|u| u.org == config::META_ORG_ID)
                .or_else(|| users.first())
                .cloned()
        }
    }
}

/// The org of an allowed route; `None` for the one org-less route, `/organizations`. [pure]
#[cfg(any(feature = "enterprise", test))]
fn route_org(path: &str) -> Option<&str> {
    let path = path.strip_prefix('/').unwrap_or(path);
    match path.split_once('/') {
        Some((org, _)) => Some(org),
        None => None,
    }
}

#[cfg(any(feature = "enterprise", test))]
fn coded_unauthorized(error: &'static str) -> AuthError {
    AuthError::Unauthorized(coded_body(error))
}

#[cfg(any(feature = "enterprise", test))]
fn coded_forbidden(error: &'static str) -> AuthError {
    AuthError::Forbidden(coded_body(error))
}

/// The app reads the same `{"error": …}` body here as on its own routes.
#[cfg(any(feature = "enterprise", test))]
fn coded_body(error: &'static str) -> String {
    serde_json::to_string(&config::meta::oncall::pairing::PairingError::new(error))
        .unwrap_or_default()
}

fn segments_match(patterns: &[Seg], columns: &[&str]) -> bool {
    patterns.len() == columns.len()
        && patterns.iter().zip(columns).all(|(pat, col)| match pat {
            Lit(lit) => col == lit,
            Param => !col.is_empty(),
            Except(literals) => !col.is_empty() && !literals.contains(col),
        })
}

#[cfg(test)]
mod tests {
    use config::meta::{
        oncall::pairing::{SessionDevice, hash_secret},
        user::UserRole,
    };

    use super::*;

    const NOW: i64 = 1_000_000_000;

    fn session(revoked_at: Option<i64>) -> MobileSession {
        let device = SessionDevice {
            install_id: "i_1".into(),
            device_name: "Pixel 8".into(),
            platform: 2,
            device_public_key: "k1".into(),
        };
        MobileSession {
            revoked_at,
            prev_refresh_hash: Some("p".into()),
            ..MobileSession::issue("s_1", "ana@o2.ai", &device, "o2m.a", "o2mr.r", NOW)
        }
    }

    fn user(org: &str, is_external: bool) -> User {
        User {
            email: "ana@o2.ai".into(),
            first_name: String::new(),
            last_name: String::new(),
            password: String::new(),
            salt: String::new(),
            token: String::new(),
            rum_token: None,
            role: UserRole::User,
            org: org.into(),
            is_external,
            password_ext: None,
        }
    }

    async fn call(
        token: &str,
        method: Method,
        path: &str,
        prefix: &str,
        now: i64,
        stored: Option<MobileSession>,
        member_of: &[&str],
    ) -> Result<AuthValidationResult, AuthError> {
        let lookup = async |hash: &str| Ok(stored.clone().filter(|s| s.access_hash == hash));
        let user_of = async |org: Option<&str>, _email: &str| {
            let org = org.unwrap_or("_meta");
            member_of
                .contains(&org)
                .then(|| user(org, org == "blocked"))
        };
        let blocked = async |u: &User| u.is_external;
        admit(token, path, prefix, &method, now, lookup, user_of, blocked).await
    }

    fn refusal(result: Result<AuthValidationResult, AuthError>) -> String {
        match result {
            Ok(_) => "admitted".to_string(),
            Err(AuthError::Unauthorized(body)) => format!("401 {body}"),
            Err(AuthError::Forbidden(body)) => format!("403 {body}"),
            Err(other) => format!("other {other}"),
        }
    }

    /// A2b-R1: a live token on an allowed route of its org is admitted with its caller.
    #[tokio::test]
    async fn test_a_live_token_on_an_allowed_route_is_admitted_with_its_caller() {
        let live = Some(session(None));
        for (method, path) in [
            (Method::GET, "/acme/oncall/my/devices"),
            (Method::PUT, "acme/oncall/my/devices/i_1"),
            (Method::DELETE, "/acme/oncall/my/devices/i_1"),
            (Method::GET, "/organizations"),
            (Method::GET, "/acme/oncall/responses/r_1/report"),
        ] {
            let result = call(
                "o2m.a",
                method.clone(),
                path,
                "",
                NOW,
                live.clone(),
                &["acme", "_meta"],
            )
            .await
            .unwrap_or_else(|e| panic!("{method} {path}: {e}"));
            assert_eq!(result.user_email, "ana@o2.ai");
            assert_eq!(result.user_role, Some(UserRole::User));
            assert!(result.delegation.is_none());
            let mobile = result.mobile.unwrap();
            assert_eq!(
                mobile.caller,
                MobileCaller {
                    session_id: "s_1".into(),
                    install_id: "i_1".into()
                }
            );
            assert_eq!(mobile.device_public_key, "k1");
            assert_eq!(mobile.access_token, "o2m.a");
            assert!(mobile.prev_pending);
        }
    }

    /// [strong] tag: a failed session read admits nothing and answers the store's error.
    #[tokio::test]
    async fn test_a_failed_session_read_admits_nothing() {
        let down = async |_: &str| Err(AuthError::Unavailable("Service Unavailable".into()));
        let user_of = async |_: Option<&str>, _: &str| Some(user("acme", false));
        let blocked = async |_: &User| false;
        let path = "/acme/oncall/my/devices";
        let got = admit("o2m.a", path, "", &Method::GET, NOW, down, user_of, blocked).await;
        assert!(matches!(got, Err(AuthError::Unavailable(_))));
    }

    /// A2b-R1: a dead token is 401; an unlisted route, the proxy, another org or a block is 403.
    #[tokio::test]
    async fn test_every_refusal_of_a_mobile_token() {
        let invalid = format!("401 {}", r#"{"error":"invalid_token"}"#);
        let not_allowed = format!("403 {}", r#"{"error":"route_not_allowed"}"#);
        let denied = "403 Unauthorized Access".to_string();
        let live = Some(session(None));
        let expired_at = session(None).access_expires_at;
        for (token, method, path, prefix, now, stored, want, why) in [
            (
                "o2m.x",
                Method::GET,
                "/acme/oncall/my/devices",
                "",
                NOW,
                live.clone(),
                &invalid,
                "unknown",
            ),
            (
                "o2m.a",
                Method::GET,
                "/acme/oncall/my/devices",
                "",
                NOW,
                Some(session(Some(NOW))),
                &invalid,
                "revoked",
            ),
            (
                "o2m.a",
                Method::GET,
                "/acme/oncall/my/devices",
                "",
                expired_at,
                live.clone(),
                &invalid,
                "expired",
            ),
            (
                "o2m.a",
                Method::GET,
                "/acme/streams",
                "",
                NOW,
                live.clone(),
                &not_allowed,
                "outside the list",
            ),
            (
                "o2m.a",
                Method::POST,
                "/acme/oncall/my/devices/pairing/c_1/approve",
                "",
                NOW,
                live.clone(),
                &not_allowed,
                "pairing approve",
            ),
            (
                "o2m.a",
                Method::POST,
                "/acme/oncall/my/devices/pairing",
                "",
                NOW,
                live.clone(),
                &not_allowed,
                "pairing create",
            ),
            (
                "o2m.a",
                Method::GET,
                "/acme/oncall/my/devices",
                "/proxy/",
                NOW,
                live.clone(),
                &not_allowed,
                "proxy",
            ),
            (
                "o2m.a",
                Method::GET,
                "/beta/oncall/my/devices",
                "",
                NOW,
                live.clone(),
                &denied,
                "not a member",
            ),
            (
                "o2m.a",
                Method::POST,
                "/acme/oncall/responses/r_1/report",
                "",
                NOW,
                live.clone(),
                &not_allowed,
                "report is read only",
            ),
            (
                "o2m.a",
                Method::GET,
                "/beta/oncall/responses/r_1/report",
                "",
                NOW,
                live.clone(),
                &denied,
                "another org's report",
            ),
            (
                "o2m.a",
                Method::GET,
                "/blocked/oncall/my/devices",
                "",
                NOW,
                live.clone(),
                &denied,
                "blocked",
            ),
        ] {
            let got = refusal(
                call(
                    token,
                    method,
                    path,
                    prefix,
                    now,
                    stored,
                    &["acme", "blocked"],
                )
                .await,
            );
            assert_eq!(&got, want, "{why}");
        }
        assert_eq!(hash_secret("o2m.a"), session(None).access_hash);
    }

    /// A2b-R1: a parameter never takes the router literal beside it, so no shadowed route opens.
    #[test]
    fn test_the_scope_skips_router_literals_beside_its_parameters() {
        for (method, path, want) in [
            (Method::GET, "acme/oncall/responses/r_1", true),
            (Method::GET, "acme/oncall/responses/escalation", false),
            (Method::GET, "acme/oncall/responses/r_1/report", true),
            (Method::DELETE, "acme/oncall/responses/r_1/report", false),
            (Method::PUT, "acme/oncall/my/devices/i_1", true),
            (Method::PUT, "acme/oncall/my/devices/pairing", false),
            (Method::POST, "acme/oncall/my/devices/i_1/test", true),
            (Method::POST, "acme/oncall/my/devices/pairing/test", false),
            (Method::DELETE, "acme/oncall/my/devices/pairing", false),
            (Method::GET, "acme/oncall/my/devices/", false),
            (Method::GET, "organizations/", false),
        ] {
            assert_eq!(mobile_scope(&method, path), want, "{method} {path}");
        }
    }
}
