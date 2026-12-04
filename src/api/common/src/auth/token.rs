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

#[cfg(feature = "enterprise")]
use common::utils::jwt;
#[cfg(feature = "enterprise")]
use db;
#[cfg(feature = "enterprise")]
use o2_dex::config::get_config as get_dex_config;
use openobserve_core::auth::AuthExtractor;
#[cfg(feature = "enterprise")]
use openobserve_core::users;

#[cfg(feature = "enterprise")]
use super::sso_identity;
use super::validator::{AuthError, AuthValidationResult, RequestData};

/// Whether a request whose user is NOT found in the target org may still be
/// authenticated *without* an OpenFGA permission check.
///
/// The `None` arm of the user lookup in [`token_validator`] skips
/// `check_permissions` entirely, so every input that returns `true` here is an
/// authorization bypass by construction. Only the path-scoped, self-checking
/// pre-provisioning cases qualify:
///
/// - `is_list_invite_call` / `is_member_subscription`: a user accepting an invitation is
///   legitimately not yet a member of any org, and both handlers re-verify identity by email.
/// - org `LIST`: results are filtered by the caller's email downstream.
///
/// MCP requests are deliberately NOT exempt. The only legitimate MCP callers
/// are a service-account credential (Basic auth — never reaches this function)
/// or an SSO user actually provisioned in the target org (which takes the
/// `Some(user)` arm and IS permission-checked). A Dex identity with no
/// membership in the org is either unprovisioned or a member of a *different*
/// org; neither should read this org's data, so both are denied like any other
/// endpoint rather than waved through with `user_role: None`.
#[cfg(any(feature = "enterprise", test))]
fn may_skip_permission_check(
    is_list_invite_call: bool,
    is_reject_invite_call: bool,
    is_member_subscription: bool,
    is_org_list_call: bool,
) -> bool {
    is_list_invite_call || is_reject_invite_call || is_member_subscription || is_org_list_call
}

/// Only the top-level org list filters by the caller's email; an org-scoped list does not.
#[cfg(any(feature = "enterprise", test))]
fn is_top_level_org_list(path_columns: &[&str], method: &str) -> bool {
    matches!(path_columns, ["organizations"]) && method == "LIST"
}

/// GHSA-29xv-5rx7-5q7v: only these org-less routes may resolve the caller from any membership.
#[cfg(any(feature = "enterprise", test))]
fn is_top_level_cross_org_route(path_columns: &[&str]) -> bool {
    matches!(path_columns, ["organizations"] | ["clusters"])
}

/// A license path names no org, and like the other license writes it needs a `_meta` member.
#[cfg(any(feature = "enterprise", test))]
fn user_lookup_org<'a>(path_columns: &[&'a str]) -> &'a str {
    if openobserve_core::auth::is_license_path_without_org(path_columns) {
        config::META_ORG_ID
    } else {
        openobserve_core::auth::org_from_path(path_columns)
    }
}

/// Foreign-`aud` MCP tokens pass only on /{org}/mcp or a loopback call MCP signed for this
/// org, method, path and credential; `now` is Unix seconds.
#[cfg(any(feature = "enterprise", test))]
fn relaxes_audience_check(
    path_columns: &[&str],
    method: &str,
    mcp_marker: Option<&str>,
    credential: &str,
    now: i64,
) -> bool {
    let path = path_columns.join("/");
    let org = openobserve_core::auth::org_from_path(path_columns);
    mcp_endpoint_columns(path_columns)
        || mcp_marker.is_some_and(|marker| {
            config::utils::mcp_marker::verify(marker, org, method, &path, credential, now).is_some()
        })
}

/// The `/{org}/mcp` shape the audience relaxation accepts, so the PUT bar covers the same paths.
#[cfg(any(feature = "enterprise", test))]
fn mcp_endpoint_columns(path_columns: &[&str]) -> bool {
    path_columns.len() == 2 && path_columns[1] == "mcp"
}

/// A token Dex issued to another client needs `PUT` on GET and POST /{org}/mcp, which both run
/// JSON-RPC, so `LIST` opens read tools only to O2's own sessions; loopback keeps its own row.
#[cfg(any(feature = "enterprise", test))]
fn dex_permission<'a>(
    path_columns: &[&str],
    method: &str,
    row_permission: &'a str,
    foreign: bool,
) -> &'a str {
    let runs_rpc = ["GET", "POST"]
        .iter()
        .any(|m| m.eq_ignore_ascii_case(method));
    if foreign && runs_rpc && mcp_endpoint_columns(path_columns) {
        "PUT"
    } else {
        row_permission
    }
}

/// Resolves a verified Dex identity to the O2 user it acts as, then checks its permissions.
#[cfg(feature = "enterprise")]
async fn authorize_dex_identity(
    req_data: &RequestData,
    auth_info: &AuthExtractor,
    user_id: &str,
    sub: Option<&str>,
    iat: Option<i64>,
    token: &str,
) -> Result<AuthValidationResult, AuthError> {
    use openobserve_core::{auth::routed_path, authz::check_permissions};

    let path = routed_path(req_data.uri.path());
    let path_columns = path.split('/').collect::<Vec<&str>>();
    // A Dex session token is an external SSO identity, so a blocked email is denied on every
    // request, ahead of user resolution so the special-allow arms (invites, org list, MCP) too.
    if matches!(
        o2_enterprise::enterprise::domain_management::evaluate_cached(user_id).await,
        o2_enterprise::enterprise::domain_management::meta::AccessDecision::Deny
    ) {
        log::warn!("Blocked external identity denied at session token validation: {user_id}");
        return Err(AuthError::Unauthorized("Unauthorized Access".to_string()));
    }

    // member_subscription runs before the user joins the org, so the user is checked in the users
    // table rather than by org membership.
    let is_member_subscription = path_columns
        .get(1)
        .is_some_and(|p| p.eq(&"member_subscription"));
    // /invites lists only the caller's own invites, so like member_subscription it skips the org
    // checks.
    let is_list_invite_call = path_columns.len() == 1
        && path_columns.first().is_some_and(|p| p.eq(&"invites"))
        && auth_info.method.eq("GET");

    let is_reject_invite_call = path_columns.len() == 2
        && path_columns.first().is_some_and(|p| p.eq(&"invites"))
        && auth_info.method.eq("DELETE");

    let user = if is_top_level_cross_org_route(&path_columns)
        || is_member_subscription
        || is_list_invite_call
        || is_reject_invite_call
    {
        let db_user = db::user::get_db_user(user_id).await;
        match db_user {
            Ok(user) => {
                let all_users = user.get_all_users();
                if all_users.is_empty() {
                    None
                } else {
                    // For organizations/clusters endpoints, prioritize _meta org
                    all_users
                        .iter()
                        .find(|u| u.org == config::META_ORG_ID)
                        .cloned()
                        .or_else(|| all_users.first().cloned())
                }
            }
            Err(e) => {
                log::error!("Error getting user in token validator: {e}");
                None
            }
        }
    } else {
        match path.find('/') {
            Some(_) => users::get_user(Some(user_lookup_org(&path_columns)), user_id).await,
            None => {
                if path_columns.len() == 1 && path_columns[0] == "license" {
                    // for get license, as long as user is part of o2, it is fine
                    if &req_data.method.to_string() == "GET" {
                        if let Ok(v) = db::user::get_user_record(user_id).await {
                            Some(config::meta::user::User {
                                email: v.email,
                                first_name: v.first_name,
                                last_name: v.last_name,
                                password: v.password,
                                salt: v.salt,
                                token: "".into(),
                                rum_token: None,
                                role: config::meta::user::UserRole::User,
                                org: "".into(),
                                is_external: v.user_type == config::meta::user::UserType::External,
                                password_ext: v.password_ext,
                            })
                        } else {
                            None
                        }
                    } else {
                        // for anything else, which will mostly be PUT/POST calls,
                        // the user must be in _meta org
                        users::get_user(Some("_meta"), user_id).await
                    }
                } else {
                    users::get_user(None, user_id).await
                }
            }
        }
    };
    let may_skip = may_skip_permission_check(
        is_list_invite_call,
        is_reject_invite_call,
        is_member_subscription,
        is_top_level_org_list(&path_columns, &auth_info.method),
    );
    if sso_identity::check_sso_request(user_id, sub, iat, token, user.as_ref(), path)
        .await
        .is_err()
    {
        return Err(AuthError::Unauthorized("Unauthorized Access".to_string()));
    }
    match user {
        // A first-time Cloud user has no db row yet; listing or accepting invites and listing orgs
        // check by the SSO email (and token), so they pass without one.
        None if may_skip => {
            // Allow these special cases without requiring user in DB
            Ok(AuthValidationResult {
                user_email: user_id.to_string(),
                user_role: None,
                is_internal_user: false,
                token_name: None,
                mcp: None,
                delegation: None,
            })
        }
        Some(user) => {
            // Check permissions for the user
            let user_email = user.email.clone();
            let user_role = user.role;
            let is_external = user.is_external;
            if auth_info.bypass_check
                || check_permissions(
                    &user_email,
                    auth_info.clone(),
                    user_role.clone(),
                    is_external,
                )
                .await
            {
                Ok(AuthValidationResult {
                    user_email,
                    user_role: Some(user_role),
                    is_internal_user: !is_external,
                    token_name: None,
                    mcp: None,
                    delegation: None,
                })
            } else {
                Err(AuthError::RoleRefused {
                    user_email,
                    message: "Forbidden".to_string(),
                })
            }
        }
        _ => Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
    }
}

#[cfg(feature = "enterprise")]
pub async fn token_validator(
    req_data: &RequestData,
    auth_info: &AuthExtractor,
) -> Result<AuthValidationResult, AuthError> {
    let oauth_on = openobserve_core::mcp_oauth::o2_oauth_on();
    token_validator_with(req_data, auth_info, oauth_on).await
}

#[cfg(feature = "enterprise")]
async fn token_validator_with(
    req_data: &RequestData,
    auth_info: &AuthExtractor,
    oauth_on: bool,
) -> Result<AuthValidationResult, AuthError> {
    let token = auth_info
        .auth
        .strip_prefix("Bearer")
        .unwrap_or_default()
        .trim();
    let exchange_connector = &get_dex_config().token_exchange_connector_id;
    let path = openobserve_core::auth::routed_path(req_data.uri.path());
    let path_columns = path.split('/').collect::<Vec<&str>>();
    let mcp_marker = req_data
        .headers
        .get(config::utils::mcp_marker::HEADER)
        .and_then(|v| v.to_str().ok());
    let credential = req_data
        .headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let now = config::utils::time::now_micros() / 1_000_000;
    let method = req_data.method.as_str();
    // With MCP OAuth on, MCP clients hold O2's own tokens, so a Dex token must be issued to O2:
    // an MCP server accepts only tokens meant for itself.
    let purpose = if !oauth_on
        && relaxes_audience_check(&path_columns, method, mcp_marker, credential, now)
    {
        jwt::TokenPurpose::McpRequest { exchange_connector }
    } else {
        jwt::TokenPurpose::Request { exchange_connector }
    };
    match jwt::verify_dex_token(token, purpose, true).await {
        Ok((res, data)) if res.is_valid => {
            let claim = |name| data.as_ref().and_then(|data| data.claims.get(name));
            let sub = claim("sub").and_then(serde_json::Value::as_str);
            let iat = claim("iat").and_then(serde_json::Value::as_i64);
            let foreign = matches!(purpose, jwt::TokenPurpose::McpRequest { .. })
                && mcp_endpoint_columns(&path_columns)
                && !jwt::issued_to_o2(token, exchange_connector).await;
            let permission = dex_permission(&path_columns, method, &auth_info.method, foreign);
            let auth_info = AuthExtractor {
                method: permission.to_string(),
                ..auth_info.clone()
            };
            authorize_dex_identity(req_data, &auth_info, &res.user_email, sub, iat, token).await
        }
        Ok(_) => Err(AuthError::Unauthorized("Unauthorized Access".to_string())),
        Err(err) => {
            log::warn!(
                "[AUTH] refused a Dex Bearer at {}: {err}",
                openobserve_core::auth::routed_path(req_data.uri.path())
            );
            Err(AuthError::Unauthorized("Unauthorized Access".to_string()))
        }
    }
}

#[cfg(not(feature = "enterprise"))]
pub async fn token_validator(
    _req_data: &RequestData,
    _token: &AuthExtractor,
) -> Result<AuthValidationResult, AuthError> {
    Err(AuthError::Unauthorized("Not Supported".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The path-scoped pre-provisioning exemptions are intentional: a user
    /// accepting an invitation is legitimately not yet a member of any org, and
    /// those handlers re-verify identity by email.
    #[test]
    fn path_scoped_exemptions_are_intentional() {
        assert!(
            may_skip_permission_check(true, false, false, false),
            "invites"
        );
        assert!(
            may_skip_permission_check(false, true, false, false),
            "invite reject"
        );
        assert!(
            may_skip_permission_check(false, false, true, false),
            "member_subscription"
        );
        assert!(
            may_skip_permission_check(false, false, false, true),
            "org LIST"
        );
    }

    /// A user absent from the target org, on an ordinary route, is not exempt.
    #[test]
    fn ordinary_request_for_nonmember_is_not_exempt() {
        assert!(!may_skip_permission_check(false, false, false, false));
    }

    /// SECURITY REGRESSION GUARD: an MCP-flagged request must NOT skip the
    /// OpenFGA permission check when the caller is absent from the target org.
    ///
    /// Previously `allow_nonexistent_user = is_mcp_request` was OR-ed into this
    /// decision, so any valid Dex identity — unprovisioned, or a member of a
    /// *different* org — was admitted against any org with no permission check,
    /// reachable on arbitrary routes via the `x-o2-mcp: true` header. The
    /// legitimate MCP callers (service-account Basic auth, or an SSO user
    /// provisioned in the org) never hit this arm, so removing the MCP
    /// exemption denies only cross-org / unprovisioned access.
    ///
    /// `may_skip_permission_check` no longer takes an MCP parameter at all;
    /// this test exists so that reintroducing one is a conscious, reviewed act.
    #[test]
    fn mcp_flag_is_not_a_parameter_of_the_permission_skip_decision() {
        // Whatever an MCP request looks like, the ONLY way to be exempt is to
        // match one of the three path-scoped pre-provisioning cases. There is
        // no MCP input that flips the result.
        assert!(
            !may_skip_permission_check(false, false, false, false),
            "SECURITY: a request that matches none of the invite / \
             member_subscription / org-LIST cases must be permission-checked, \
             regardless of whether it is an MCP request. The MCP exemption \
             (allow_nonexistent_user) was a cross-org authorization bypass and \
             must not return."
        );
    }

    #[test]
    fn only_the_top_level_org_list_is_exempt() {
        assert!(is_top_level_org_list(&["organizations"], "LIST"));
        assert!(!is_top_level_org_list(&["_meta", "organizations"], "LIST"));
        assert!(!is_top_level_org_list(&["acme", "organizations"], "LIST"));
        assert!(!is_top_level_org_list(&["organizations"], "POST"));
        assert!(!is_top_level_org_list(&["organizations"], "GET"));
    }

    #[test]
    fn an_org_scoped_object_named_organizations_does_not_skip_the_org() {
        assert!(is_top_level_cross_org_route(&["organizations"]));
        assert!(is_top_level_cross_org_route(&["clusters"]));
        for path in [
            &["acme", "kv", "organizations"][..],
            &["acme", "functions", "organizations"],
            &["acme", "streams", "clusters"],
            &["_meta", "organizations"],
            &["acme", "organizations"],
        ] {
            assert!(!is_top_level_cross_org_route(path), "{path:?}");
        }
    }

    #[test]
    fn only_mcp_and_its_loopback_calls_relax_the_audience_check() {
        use config::utils::mcp_marker::sign;

        config::cache_stored_grpc_token("instance");
        let now = 1_000;
        let cred = "Bearer dex.a";
        let signed = sign("default", "SearchSQL", "POST", "default/_search", cred, now);
        let other_org = sign("acme", "SearchSQL", "POST", "acme/_search", cred, now);
        let other_cred = sign("default", "SearchSQL", "POST", "default/_search", "x", now);
        let grpc_token = config::meta::cluster::get_internal_grpc_token();
        for (path, method, marker, at, want) in [
            (&["default", "mcp"][..], "POST", None, now, true),
            (&["default", "mcp", "_json"], "POST", None, now, false),
            (&["default", "mcp", "x"], "POST", None, now, false),
            (&["default", "_search"], "POST", None, now, false),
            (
                &["default", "_search"],
                "POST",
                Some(signed.as_str()),
                now,
                true,
            ),
            (&["default", "_search"], "GET", Some(&signed), now, false),
            (
                &["default", "_search"],
                "POST",
                Some(&signed),
                now + 31,
                false,
            ),
            (
                &["default", "_search"],
                "POST",
                Some(&other_org),
                now,
                false,
            ),
            (
                &["default", "_search"],
                "POST",
                Some(grpc_token.as_str()),
                now,
                false,
            ),
            (&["default", "_search"], "POST", Some("true"), now, false),
            (&["default", "_search"], "POST", Some(""), now, false),
            (
                &["default", "_search"],
                "POST",
                Some(&other_cred),
                now,
                false,
            ),
        ] {
            assert_eq!(
                relaxes_audience_check(path, method, marker, cred, at),
                want,
                "{path:?} {method} {marker:?}"
            );
        }
    }

    #[test]
    fn a_foreign_client_token_keeps_put_on_the_mcp_endpoint() {
        for (path, method, row, foreign, want) in [
            (&["default", "mcp"][..], "POST", "LIST", true, "PUT"),
            (&["default", "mcp"], "POST", "LIST", false, "LIST"),
            (&["default", "mcp"], "GET", "LIST", true, "PUT"),
            (&["default", "mcp"], "GET", "LIST", false, "LIST"),
            (&["default", "mcp"], "DELETE", "DELETE", true, "DELETE"),
            (&["default", "_search"], "POST", "GET", true, "GET"),
        ] {
            assert_eq!(
                dex_permission(path, method, row, foreign),
                want,
                "{path:?} {method} foreign {foreign}"
            );
        }
    }

    #[test]
    fn license_refresh_looks_the_user_up_in_meta() {
        assert_eq!(user_lookup_org(&["license", "refresh"]), "_meta");
        assert_eq!(user_lookup_org(&["acme", "license", "refresh"]), "acme");
        assert_eq!(user_lookup_org(&["license", "refresh", ""]), "license");
        assert_eq!(user_lookup_org(&["acme", "streams"]), "acme");
        assert_eq!(user_lookup_org(&["v2", "acme", "downtimes"]), "acme");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn token_validator_refuses_a_dex_bearer_naming_a_native_user() {
        use axum::http::{HeaderMap, Method};
        use common::{
            infra::config::{ORG_USERS, USERS},
            utils::jwt_test_keys,
        };
        use config::meta::user::{UserRole, UserType};
        use infra::table::{org_users::OrgUserRecord, users::UserRecord};
        use o2_dex::meta::auth::CachedJwks;

        config::cache_stored_grpc_token("instance");
        let dex = o2_dex::config::get_config();
        o2_dex::config::JWKS.write().await.insert(
            format!("{}{}", dex.dex_url, dex.dex_keys_ep_suffix),
            CachedJwks {
                content: jwt_test_keys::jwks(),
                fetched_at: chrono::Utc::now(),
                max_age: std::time::Duration::from_secs(86_400),
                ..Default::default()
            },
        );
        let org = "sso-collision";
        let run = config::utils::time::now_micros();
        // A user id no other run binds, so a retry on the same store binds afresh.
        let mut proto = vec![0x0a, 22];
        proto.extend(format!("nu-{run:019}").bytes());
        proto.extend([0x12, 5]);
        proto.extend(b"local");
        let sub = base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, proto);
        for (email, user_type, is_root, allowed) in [
            (
                format!("native-{run}@x.example"),
                UserType::Internal,
                false,
                false,
            ),
            (
                format!("root-{run}@x.example"),
                UserType::Internal,
                true,
                false,
            ),
            (
                format!("sso-{run}@x.example"),
                UserType::External,
                false,
                true,
            ),
        ] {
            let record = UserRecord {
                email: email.clone(),
                first_name: String::new(),
                last_name: String::new(),
                password: String::new(),
                salt: String::new(),
                is_root,
                password_ext: None,
                user_type,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            };
            if user_type == UserType::External {
                infra::table::users::add(record.clone()).await.unwrap();
                let subject = crate::auth::sso_identity::binding_subject(&sub);
                let (identity, kind) =
                    crate::auth::sso_binding::identity_for(subject.as_ref().unwrap(), None, &email);
                let binding = db::sso_binding::Binding {
                    identity,
                    email: email.clone(),
                    state: db::sso_binding::BindingState::Bound,
                    subject_kind: kind,
                    bind_method: db::sso_binding::BindMethod::Sighting,
                    remap_from: None,
                    sign_up_token: None,
                    account_key: None,
                    row_region: None,
                    rows: Default::default(),
                    first: false,
                    moved_to: None,
                    retired_at: None,
                    account_id: infra::table::users::get_id_by_email(&email).await.unwrap(),
                    created_at: run,
                    updated_at: run,
                };
                db::sso_binding::commit(&binding, None, db::sso_binding::EmailGuard::Latest)
                    .await
                    .unwrap();
                db::sso_binding::cache().await.unwrap();
            }
            USERS.insert(email.clone(), record);
            ORG_USERS.insert(
                format!("{org}/{email}"),
                OrgUserRecord {
                    email: email.clone(),
                    org_id: org.to_string(),
                    role: UserRole::Editor,
                    token: String::new(),
                    rum_token: None,
                    created_at: 0,
                    allow_static_token: true,
                },
            );
            let now = chrono::Utc::now().timestamp();
            let token = |aud: &str| {
                jwt_test_keys::mint(&serde_json::json!({
                    "email": email,
                    "aud": aud,
                    "sub": sub,
                    "iat": now,
                    "exp": now + 3600,
                }))
            };
            // An org route resolves the user; an invite decline runs without one. Another client's
            // token passes only on /mcp and MCP's loopback calls, and only while MCP OAuth is off.
            let (o2, other) = (dex.client_id.as_str(), "mcp-client");
            let (mcp, streams) = (format!("/{org}/mcp"), format!("/{org}/streams"));
            for (uri, method, aud, loopback, oauth_on) in [
                (streams.clone(), "GET", o2, false, false),
                ("/invites/inv-1".to_string(), "DELETE", o2, false, false),
                (streams.clone(), "GET", other, false, false),
                (mcp.clone(), "POST", other, false, false),
                (streams.clone(), "GET", other, true, false),
                (mcp.clone(), "POST", other, false, true),
                (mcp.clone(), "POST", o2, false, true),
            ] {
                let relaxed = !oauth_on && (uri.ends_with("/mcp") || loopback);
                let allowed = allowed && (aud == dex.client_id || relaxed);
                let mut headers = HeaderMap::new();
                let bearer = format!("Bearer {}", token(aud));
                if loopback {
                    let path = uri.trim_start_matches('/');
                    let now = chrono::Utc::now().timestamp();
                    let marker = config::utils::mcp_marker::sign(
                        org,
                        "StreamList",
                        method,
                        path,
                        &bearer,
                        now,
                    );
                    headers.insert("x-o2-mcp", marker.parse().unwrap());
                    headers.insert("authorization", bearer.parse().unwrap());
                }
                let req_data = RequestData {
                    uri: uri.parse().unwrap(),
                    method: method.parse::<Method>().unwrap(),
                    headers,
                    route: None,
                };
                let mut auth_info =
                    AuthExtractor::bypass(format!("Bearer {}", token(aud)), String::new());
                auth_info.method = method.to_string();
                match token_validator_with(&req_data, &auth_info, oauth_on).await {
                    Ok(_) => assert!(allowed, "{email} {uri} {aud} must be refused"),
                    // One body for every refusal, so it never tells which check refused.
                    Err(AuthError::Unauthorized(body)) => {
                        assert!(!allowed, "{email} {uri} must pass");
                        assert_eq!(body, "Unauthorized Access", "{email} {uri}");
                    }
                    Err(_) => panic!("{email} {uri}: unexpected error kind"),
                }
            }
        }
    }

    // A deleted SSO user's token keeps failing after the email is re-created as a native or
    // an external account, while the new account signs in afresh.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_deleted_users_old_token_stays_refused_after_the_email_is_recreated() {
        use axum::http::{HeaderMap, Method};
        use common::{
            infra::config::{ORG_USERS, USERS},
            utils::jwt_test_keys,
        };
        use config::meta::user::{DBUser, UserRole};
        use infra::table::{org_users::OrgUserRecord, users::UserRecord};
        use o2_dex::meta::auth::CachedJwks;

        use crate::auth::{
            sso_binding,
            sso_identity::{SsoRefusal, binding_subject},
        };

        let _ = infra::db::get_orm_client_rw().await;
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        // An untrusted binding cache refuses every sign-in that writes a binding.
        db::sso_binding::cache().await.unwrap();
        let dex = o2_dex::config::get_config();
        o2_dex::config::JWKS.write().await.insert(
            format!("{}{}", dex.dex_url, dex.dex_keys_ep_suffix),
            CachedJwks {
                content: jwt_test_keys::jwks(),
                fetched_at: chrono::Utc::now(),
                max_age: std::time::Duration::from_secs(86_400),
                ..Default::default()
            },
        );
        let org = "sso-recreated";
        let email = format!("recreated-{}@x.example", config::utils::time::now_micros());
        let user = |is_external| DBUser {
            email: email.clone(),
            password: String::new(),
            salt: String::new(),
            first_name: String::new(),
            last_name: String::new(),
            is_external,
            organizations: vec![],
            password_ext: None,
        };
        // The users cache holds each row as the DB has it, as the users watch would.
        let cache_row = |record: UserRecord| {
            USERS.insert(email.clone(), record);
            ORG_USERS.insert(
                format!("{org}/{email}"),
                OrgUserRecord {
                    email: email.clone(),
                    org_id: org.to_string(),
                    role: UserRole::Editor,
                    token: String::new(),
                    rum_token: None,
                    created_at: 0,
                    allow_static_token: true,
                },
            );
        };
        db::user::add(&user(true)).await.unwrap();
        cache_row(db::user::get_user_record(&email).await.unwrap());
        // Dex's sub encoding, with a user id no other test binds.
        let mut proto = vec![0x0a, 22];
        proto.extend(format!("re-{:019}", config::utils::time::now_micros()).bytes());
        proto.extend([0x12, 5]);
        proto.extend(b"local");
        let sub = base64::Engine::encode(&base64::engine::general_purpose::URL_SAFE_NO_PAD, proto);
        let sub = sub.as_str();
        let subject = binding_subject(sub);
        let sign_in = |iat| {
            sso_binding::bind_or_check(
                &email,
                subject.as_ref(),
                Some(iat),
                None,
                None,
                "/config/redirect",
            )
        };
        let now = chrono::Utc::now().timestamp();
        sign_in(now).await.unwrap();
        db::sso_binding::cache().await.unwrap();
        let mint_at = |sub: &str, iat: i64| {
            jwt_test_keys::mint(&serde_json::json!({
                "email": email,
                "aud": dex.client_id,
                "sub": sub,
                "iat": iat,
                "exp": iat + 3600,
            }))
        };
        let mint = |sub: &str| mint_at(sub, now);
        let token = mint(sub);
        let validate = |token: String| async move {
            let req_data = RequestData {
                uri: format!("/{org}/streams").parse().unwrap(),
                method: Method::GET,
                headers: HeaderMap::new(),
                route: None,
            };
            let mut auth_info = AuthExtractor::bypass(format!("Bearer {token}"), String::new());
            auth_info.method = "GET".to_string();
            token_validator(&req_data, &auth_info).await
        };
        assert!(
            validate(token.clone()).await.is_ok(),
            "the bound token passes"
        );
        assert!(
            matches!(
                validate(mint("not-a-dex-sub")).await,
                Err(AuthError::Unauthorized(_))
            ),
            "an undecodable sub is refused with no policy"
        );

        // The re-created rows below are made in a later second than every token so far.
        while chrono::Utc::now().timestamp() <= now {
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        db::user::delete(&email).await.unwrap();
        db::user::add(&user(false)).await.unwrap();
        cache_row(db::user::get_user_record(&email).await.unwrap());
        assert!(matches!(
            validate(token.clone()).await,
            Err(AuthError::Unauthorized(_))
        ));

        db::user::delete(&email).await.unwrap();
        assert!(
            db::sso_binding::load(&email)
                .await
                .unwrap()
                .bindings
                .is_empty()
        );
        db::user::add(&user(true)).await.unwrap();
        cache_row(db::user::get_user_record(&email).await.unwrap());
        let err = sign_in(now).await.unwrap_err();
        assert_eq!(
            err.downcast_ref::<SsoRefusal>(),
            Some(&SsoRefusal::TokenBeforeAccount),
            "an old token is refused at sign-in"
        );
        assert!(matches!(
            validate(token).await,
            Err(AuthError::Unauthorized(_))
        ));
        let fresh = chrono::Utc::now().timestamp();
        sign_in(fresh).await.unwrap();
        assert!(
            validate(mint_at(sub, fresh)).await.is_ok(),
            "the new account's own token passes"
        );
    }
}
