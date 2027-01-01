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

pub mod audit_marks;
#[cfg(all(test, feature = "enterprise"))]
mod authz_calls_tests;
pub mod decompression;
pub mod middlewares;
#[cfg(all(test, feature = "enterprise"))]
mod one_ack_oncall_off_tests;
#[cfg(all(test, feature = "enterprise"))]
mod one_ack_tests;
pub mod openapi;
#[cfg(test)]
mod openapi_coverage;
#[cfg(test)]
mod search_gate_tests;

use std::time::Duration;

use axum::{
    Router,
    extract::{
        DefaultBodyLimit, FromRequestParts, MatchedPath, Path, RawPathParams, Request, State,
    },
    http::{Method, StatusCode, Uri, header, request::Parts},
    middleware::{self, Next},
    response::{IntoResponse, Redirect, Response},
    routing::{any, delete, get, patch, post, put},
};
use common::meta::http::ERROR_HEADER;
use config::{get_config, meta::feature::Feature};
use openobserve_api_common::{RequestOrg, X_O2_ASSISTANT_SESSION_ID, X_O2_ASSISTANT_TURN_ID};
use openobserve_api_ingest::request::{clusters, datadog, logs, metrics, profiles, rum};
#[cfg(feature = "cloud")]
use openobserve_api_management::request::org_domains;
#[cfg(feature = "cpu-profiling")]
use openobserve_api_management::request::profiling;
use openobserve_api_management::request::{
    ai_factory, alerts, announcements, authz, dashboards, db_monitoring, downtimes, folders,
    gen_ai_health, ingest_rejections, kv, metrics_usage, mobile, model_pricing, organization,
    public_dashboards, query_history, resources, rum_analytics, sample_data, security,
    service_accounts, service_identity, service_streams, service_versions, short_url,
    sign_in_methods, slack, slos, sourcemaps, sso_bindings, starter_packs, status, status_pages,
    stream, synthetics, users,
};
#[cfg(feature = "cloud")]
use openobserve_api_management::request::{cloud, organization::billing_group};
use openobserve_api_pipelines::request::{enrichment_table, functions, pipeline, pipelines};
use openobserve_api_search::{
    profiles as profiles_query, promql, rum as rum_query, search, traces,
};
use openobserve_core::auth::{AuthExtractor, org_from_path, routed_path};
#[cfg(any(feature = "enterprise", test))]
use openobserve_core::authz::unavailable::AUTHZ_HEADER;
use tower_http::{
    cors::{AllowCredentials, AllowOrigin, CorsLayer},
    decompression::RequestDecompressionLayer,
};
use utoipa::OpenApi;
use utoipa_swagger_ui::SwaggerUi;
#[cfg(feature = "enterprise")]
use {
    audit::audit,
    axum::body::{Body, to_bytes},
    common::meta::http::HttpResponse as MetaHttpResponse,
    config::{
        meta::audit::{ActorKind, AuditChange, AuditCtx, ChangeAction, Channel, audit_ctx},
        utils::time::now_micros,
    },
    o2_enterprise::enterprise::{
        common::{
            auditor::{
                AuditFieldsV2, AuditMessage, AuditTarget, DelegatedAudit, MobileAudit, Protocol,
                ResponseMeta,
            },
            config::get_config as get_o2_config,
        },
        fleet::opamp,
        license::{Denial, org_denial},
        secret_store::handlers as secret_store,
        support_session::{handlers as support_session, request_scope, stamp_layer_row},
    },
    o2_openfga::meta::route_permissions::{ResolvedRoute, resolve_permission},
    openobserve_api_common::auth::{delegation::DelegatedCaller, mobile::MobileCaller},
    openobserve_api_management::request::{
        ai, alert_calibration, annotation_queues, annotations, anomaly_detection, autoobserve,
        autoresolve, datasets, discovery, domain_management, eval_jobs, experiments, fleet, gen_ai,
        keys, license, oncall, playground, prompts, providers, quality, remote_tasks,
        score_configs, scorers,
    },
    openobserve_api_pipelines::request::re_pattern,
    openobserve_api_search::search::patterns,
};
#[cfg(any(feature = "enterprise", test))]
use {
    config::utils::audit_redact::{redact_form_fields, redact_query, redact_secret_fields},
    openobserve_api_management::request::OutboundAudit,
};

use super::request::mcp;
#[cfg(feature = "enterprise")]
use super::request::{mcp_oauth, ratelimit};
#[cfg(feature = "enterprise")]
use crate::handler::http::router::middlewares::search_license_middleware;
use crate::{
    common::meta::{middleware_data::RumExtraData, proxy::PathParamProxyURL},
    handler::http::{
        auth::validator::{
            AuthError, RequestData, oo_validator, validator_aws, validator_gcp,
            validator_proxy_url, validator_rum,
        },
        router::middlewares::{
            blocked_org_param, blocked_orgs_middleware, ingest_rejections_middleware,
            memory_breaker_middleware, password_policy_middleware, root_only_middleware,
        },
    },
};

/// How long a refused agent waits before reconnecting while fleet management is off.
#[cfg(feature = "enterprise")]
const FLEET_RETRY_AFTER_SECS: &str = "60";
#[cfg(feature = "enterprise")]
const LICENSE_DENIAL_AUDIT_MSG: &str = "The license does not entitle this feature";
#[cfg(feature = "enterprise")]
const AUTHZ_UNAVAILABLE_AUDIT_MSG: &str = "authz_unavailable";
/// Above this a skipped route's body streams to its handler unread; the row keeps only its size.
#[cfg(feature = "enterprise")]
const SESSION_AUDIT_BODY_CAP: u64 = 64 * 1024;
/// A refused role on an AutoResolve route learns which permission it lacks and who grants it.
const AUTORESOLVE_REFUSAL: &str = "AutoResolve needs the AutoResolve permission; ask an org admin.";
/// Stream routes a `/{org_id}/secrets/{secret_id}/..` route would otherwise shadow for a stream
/// named `secrets`.
const SECRETS_STREAM_SUFFIXES: [&str; 5] =
    ["_multi", "_json", "_around", "_values", "traces/values/dag"];
const SECRETS_SEARCH_SUFFIXES: [&str; 1] = ["traces/values/details"];
/// Must equal the path `proxy_routes` mounts, which stays a literal for the OpenAPI coverage
/// parser.
#[cfg(feature = "enterprise")]
const PROXY_ROUTE: &str = "/proxy/{org_id}/{*target_url}";

/// A rerouted request's original extensions, restored under the inner router's params and route.
#[derive(Clone)]
struct ReroutedExtensions(axum::http::Extensions);

/// Create CORS layer for axum
pub fn cors_layer() -> CorsLayer {
    CorsLayer::new()
        .allow_methods([
            Method::HEAD,
            Method::GET,
            Method::POST,
            Method::PUT,
            Method::OPTIONS,
            Method::DELETE,
            Method::PATCH,
        ])
        .allow_headers([
            header::AUTHORIZATION,
            header::ACCEPT,
            header::CONTENT_TYPE,
            header::HeaderName::from_static("idempotency-key"),
            header::HeaderName::from_static("stream-name"),
            header::HeaderName::from_static("organization"),
            header::HeaderName::from_static("traceparent"),
            header::HeaderName::from_static("tracestate"),
            header::HeaderName::from_static("x-openobserve-span-id"),
            header::HeaderName::from_static("x-openobserve-trace-id"),
            header::HeaderName::from_static("x-openobserve-sampled"),
            // The full set @openobserve/browser-rum's "openobserve" propagator
            // injects — one missing name fails the preflight and kills every
            // instrumented cross-origin API call as an opaque CORS error.
            header::HeaderName::from_static("x-openobserve-origin"),
            header::HeaderName::from_static("x-openobserve-parent-id"),
            header::HeaderName::from_static("x-openobserve-sampling-priority"),
            X_O2_ASSISTANT_SESSION_ID,
            X_O2_ASSISTANT_TURN_ID,
            // The assistant's turn tail resumes from it after a stop or a reload.
            header::HeaderName::from_static("last-event-id"),
            // The public dashboard viewer polls conditionally.
            header::IF_NONE_MATCH,
            // The alert editor saves only while the alert is still at the version it opened.
            header::IF_MATCH,
            header::HeaderName::from_static(status::INVITE_PROOF_HEADER),
            // MCP OAuth consent and Connected apps calls carry it, and the server refuses them
            // without.
            header::HeaderName::from_static("x-o2-csrf"),
            // Browser MCP clients send these. Mcp-Param-* is a prefix tower-http can't list, and
            // no O2 tool declares a header-mirrored param, so no client sends one.
            header::HeaderName::from_static("mcp-session-id"),
            header::HeaderName::from_static("mcp-protocol-version"),
            header::HeaderName::from_static("mcp-method"),
            header::HeaderName::from_static("mcp-name"),
        ])
        // Unreadable cross-origin unless exposed; a browser MCP client finds the OAuth metadata
        // only through the 401's www-authenticate.
        .expose_headers([
            header::ETAG,
            header::RETRY_AFTER,
            header::DATE,
            header::WWW_AUTHENTICATE,
            header::HeaderName::from_static("mcp-session-id"),
        ])
        // Restrict CORS to the configured web_url origin, plus any extra origins in
        // ZO_CORS_ALLOWED_ORIGINS (comma-separated).  mirror_request() + allow_credentials(true)
        // allows any origin to make credentialed requests — effectively disabling same-origin
        // protection.  Only reflect the Origin header back if it matches an allowed origin.
        // We extract only the scheme+host+port from each URL (ignoring any path) because the Origin
        // header per RFC 6454 never carries a path component.  This prevents prefix-match bypasses
        // like https://app.example.com.evil.com when the allowed URL is https://app.example.com.
        .allow_origin(AllowOrigin::predicate(cors_allows))
        .allow_credentials(AllowCredentials::predicate(cors_allows))
        .max_age(Duration::from_secs(3600))
}

fn cors_allows(origin: &header::HeaderValue, _parts: &Parts) -> bool {
    let cfg = config::get_config();
    is_origin_allowed_by_config(
        origin.as_bytes(),
        &cfg.common.web_url,
        &cfg.common.cors_allowed_origins,
    )
}

/// Blank entries are skipped: `is_origin_allowed` treats an empty URL as "allow all".
pub(crate) fn is_origin_allowed_by_config(
    request_origin: &[u8],
    web_url: &str,
    extra_origins: &str,
) -> bool {
    is_origin_allowed(request_origin, web_url.trim_end_matches('/'))
        || extra_origins
            .split(',')
            .map(|url| url.trim().trim_end_matches('/'))
            .filter(|url| !url.is_empty())
            .any(|url| is_origin_allowed(request_origin, url))
}

/// Returns `true` if `request_origin` should be permitted for CORS.
///
/// Rules:
/// - If `web_url` is empty (dev / unconfigured), allow all origins and log a warning.
/// - Extract the `scheme://host[:port]` portion of `web_url`, ignoring any path component, because
///   the `Origin` header per RFC 6454 never carries a path.
/// - Perform a byte-exact comparison — no prefix-match that could be bypassed by `https://app.example.com.evil.com`
///   when `web_url=https://app.example.com`.
/// - If `web_url` is malformed (no `://`), deny the request.
pub(crate) fn is_origin_allowed(request_origin: &[u8], web_url: &str) -> bool {
    if web_url.is_empty() {
        // In dev/test when web_url is empty, fall back to permissive behaviour.
        // Log a warning so misconfigured production deployments are visible.
        log::warn!(
            "ZO_WEB_URL is not configured — CORS is unrestricted. \
             Set ZO_WEB_URL to your frontend origin in production."
        );
        return true;
    }
    // Extract the origin (scheme://host[:port]) from web_url so that a
    // web_url with a path (e.g. https://app.example.com/o2) still matches
    // the bare Origin header (https://app.example.com).
    let allowed_origin = match web_url.find("://") {
        Some(scheme_end) => {
            let after_scheme = &web_url[scheme_end + 3..];
            let host_end = after_scheme.find('/').unwrap_or(after_scheme.len());
            &web_url[..scheme_end + 3 + host_end]
        }
        // Malformed web_url — deny rather than fall back to prefix match.
        None => return false,
    };
    request_origin == allowed_origin.as_bytes()
}

/// If `resp` is a 401 for an MCP endpoint, attach the RFC 9728 `WWW-Authenticate`
/// header so MCP clients start the OAuth flow. No-op for every other route/status.
/// `bearer_sent` marks a refused bearer, which RFC 6750 answers with `error="invalid_token"`.
fn maybe_add_mcp_www_authenticate(uri: &Uri, resp: Response, bearer_sent: bool) -> Response {
    if resp.status() != StatusCode::UNAUTHORIZED {
        return resp;
    }
    // MCP endpoint == `/{org}/mcp`. `auth_middleware` runs inside the
    // `.nest("/api", …)` router, so the `/api` prefix is already stripped by the
    // time we see the URI. Match the SECOND segment specifically (mirroring
    // `token.rs`'s `path_columns.get(1)`) so routes that merely END in a
    // user-named `mcp` segment (e.g. a stream called "mcp") do not false-positive.
    let path = uri.path();
    let mut segments = path.trim_start_matches('/').split('/');
    let Some(org_id) = segments.next() else {
        return resp;
    };
    if segments.next() != Some("mcp") {
        return resp;
    }

    // The org id is reflected into a quoted `WWW-Authenticate` parameter below.
    // A `"` or `\` there would close the quoted-string and let a caller append
    // an arbitrary extra challenge (e.g. `Basic realm="…"`, which browsers turn
    // into a credential prompt on our own origin). Org identifiers are opaque
    // alphanumeric tokens, so refuse to emit a challenge for anything else
    // rather than trying to escape it.
    if org_id.is_empty()
        || !org_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return resp;
    }

    // On the OSS build MCP OAuth discovery is a 404 anyway, so there is nothing
    // to advertise — `attach_mcp_www_authenticate` is a no-op there.
    attach_mcp_www_authenticate(org_id, resp, bearer_sent)
}

/// Enterprise: attach the RFC 9728 `WWW-Authenticate` header pointing at this
/// org's protected-resource metadata, unless Dex is disabled.
#[cfg(feature = "enterprise")]
fn attach_mcp_www_authenticate(org_id: &str, mut resp: Response, bearer_sent: bool) -> Response {
    let dex = o2_dex::config::get_config();
    if !dex.dex_enabled && !openobserve_core::mcp_oauth::o2_oauth_on() {
        return resp; // no auth server to advertise
    }
    let cfg = config::get_config();
    // Rebuild the externally-visible resource path from the validated `org_id`
    // rather than reflecting the request URI, so nothing caller-controlled can
    // reach the quoted header parameter. The RFC 9728 discovery doc lives at
    // `<web_url>{base_uri}/.well-known/oauth-protected-resource` with that
    // resource path appended (RFC 9728 §3.1).
    let external_resource_path = format!("/api/{org_id}/mcp");
    let resource_meta = format!(
        "{}{}/.well-known/oauth-protected-resource{}",
        cfg.common.web_url.trim_end_matches('/'),
        cfg.common.base_uri,
        external_resource_path
    );
    let value = if bearer_sent {
        format!(r#"Bearer error="invalid_token", resource_metadata="{resource_meta}""#)
    } else {
        format!(r#"Bearer resource_metadata="{resource_meta}""#)
    };
    if let Ok(hv) = header::HeaderValue::from_str(&value) {
        resp.headers_mut().insert(header::WWW_AUTHENTICATE, hv);
    }
    resp
}

/// OSS: no MCP OAuth discovery, so the 401 is returned unchanged.
#[cfg(not(feature = "enterprise"))]
fn attach_mcp_www_authenticate(_org_id: &str, resp: Response, _bearer_sent: bool) -> Response {
    resp
}

/// The MCP transport requires 403 for any Origin present and not allowed, cookie or not, also
/// after DNS rebinding. Routers and the nodes they proxy to both run it.
async fn mcp_origin_guard(request: Request, next: Next) -> Response {
    let cfg = get_config();
    let refusal = mcp_origin_refusal(
        request.uri().path(),
        request.headers(),
        &cfg.common.web_url,
        &cfg.common.cors_allowed_origins,
    );
    match refusal {
        Some(response) => response,
        None => next.run(request).await,
    }
}

fn mcp_origin_refusal(
    path: &str,
    headers: &header::HeaderMap,
    web_url: &str,
    extra_origins: &str,
) -> Option<Response> {
    let origin = headers.get(header::ORIGIN)?;
    (config::router::is_mcp_endpoint(path)
        && !is_origin_allowed_by_config(origin.as_bytes(), web_url, extra_origins))
    .then(mcp::refused_web_origin)
}

/// Rejects missing organizations and disagreements between routing and auth.
async fn validate_routed_org(parts: &mut Parts) -> Result<Option<String>, AuthError> {
    let Some(routed_org) = routed_org(parts).await else {
        return Ok(None);
    };
    // The nest strip drops an empty `{org_id}` segment from the URI, so auth checks the next one.
    if routed_org.is_empty() {
        return Err(AuthError::NotFound("Organization not found".to_string()));
    }
    let path_columns: Vec<&str> = routed_path(parts.uri.path()).split('/').collect();
    // The router hands over the decoded param, so compare it with the decoded segment.
    if !urlencoding::decode(org_from_path(&path_columns)).is_ok_and(|org| org == *routed_org) {
        return Err(AuthError::Forbidden("Unauthorized Access".to_string()));
    }
    Ok(Some(routed_org))
}

/// The decoded `{org_id}` of the matched route, if it has one.
async fn routed_org(parts: &mut Parts) -> Option<String> {
    let params = RawPathParams::from_request_parts(parts, &()).await.ok()?;
    params
        .iter()
        .find(|(name, _)| *name == "org_id")
        .map(|(_, org)| org.to_string())
}

/// 403 naming the features the license or the org's contract does not entitle.
#[cfg(feature = "enterprise")]
fn entitlement_denial(org_id: &str, required: &[Feature]) -> Option<Response> {
    org_denial(org_id, required).map(denial_response)
}

#[cfg(feature = "enterprise")]
fn denial_response(denial: Denial) -> Response {
    use infra::errors::ErrorCodes;

    let keys = |missing: Vec<Feature>| {
        let keys: Vec<&str> = missing.into_iter().map(Into::into).collect();
        keys.join(", ")
    };
    let err = match denial {
        Denial::License(missing) => ErrorCodes::LicenseFeatureNotEntitled(keys(missing)),
        Denial::Contract(missing) => ErrorCodes::ContractFeatureNotEntitled(keys(missing)),
        Denial::UsageLimit(block) => search_service::gate::usage_limit_code(&block),
    };
    (
        StatusCode::from_u16(err.http_status()).unwrap_or(StatusCode::FORBIDDEN),
        axum::Json(MetaHttpResponse::error_code(err)),
    )
        .into_response()
}

#[cfg(not(feature = "enterprise"))]
fn entitlement_denial(_org_id: &str, _required: &[Feature]) -> Option<Response> {
    None
}

/// The entitlement denial, else the secret store's `store_disabled`, which it owes even a refused
/// role.
fn route_denial(
    org_id: &str,
    feature: Option<&'static [Feature]>,
    route: Option<&str>,
) -> Option<Response> {
    let denial = feature.and_then(|required| entitlement_denial(org_id, required));
    #[cfg(feature = "enterprise")]
    let denial = denial.or_else(|| {
        route
            .filter(|route| is_secret_store_route(route))
            .and_then(|_| secret_store::refusal_when_off())
    });
    #[cfg(not(feature = "enterprise"))]
    let _ = route;
    denial
}

/// One of the store's five management templates; a stream named `secrets` keeps its aliases.
#[cfg(any(feature = "enterprise", test))]
fn is_secret_store_route(route: &str) -> bool {
    const TEMPLATES: [&str; 5] = [
        "/{org_id}/secrets",
        "/{org_id}/secrets/backends",
        "/{org_id}/secrets/backends/{backend_id}",
        "/{org_id}/secrets/backends/{backend_id}/test",
        "/{org_id}/secrets/{secret_id}",
    ];
    TEMPLATES.iter().any(|template| route.ends_with(template))
}

/// Checks an admitted `o2m.` call's proof, then hands its handler the `MobileCaller` (A2b-R2).
#[cfg(feature = "enterprise")]
async fn admit_mobile(
    parts: &mut Parts,
    body: axum::body::Body,
    mobile: openobserve_api_common::auth::mobile::MobileAuth,
) -> Result<axum::body::Body, Response> {
    let now_secs = config::utils::time::now_micros() / 1_000_000;
    let body = mobile::admit_mobile_call(parts, body, &mobile, now_secs).await?;
    parts.extensions.insert(mobile.caller);
    Ok(body)
}

/// The validator admits no `o2m.` token without `enterprise`, so this never runs.
#[cfg(not(feature = "enterprise"))]
async fn admit_mobile(
    _parts: &mut Parts,
    _body: axum::body::Body,
    _mobile: openobserve_api_common::auth::mobile::MobileAuth,
) -> Result<axum::body::Body, Response> {
    Err(StatusCode::UNAUTHORIZED.into_response())
}

/// Only a refused role learns what is locked; a failed credential must not read the license state.
fn refusal_response(error: AuthError, denial: Option<Response>, o2_type: &str) -> Response {
    match (error, denial) {
        (AuthError::RoleRefused { .. }, Some(denied)) => denied,
        (AuthError::RoleRefused { .. }, None) if o2_type.starts_with("autoresolve:") => {
            (StatusCode::FORBIDDEN, AUTORESOLVE_REFUSAL).into_response()
        }
        (error, _) => error.into_response(),
    }
}

/// Ingestion auth classifies route templates, so concrete stream aliases must keep their
/// parameterized stream identity.
pub(crate) fn matched_route(request: &Request) -> Option<String> {
    let route = request.extensions().get::<MatchedPath>()?.as_str();
    if let Some((prefix, suffix)) = route.rsplit_once("/{org_id}/secrets/")
        && matches!(suffix, "_json" | "_multi")
    {
        return Some(format!("{prefix}/{{org_id}}/{{stream_name}}/{suffix}"));
    }
    Some(route.to_owned())
}

/// Authentication middleware for API routes.
///
/// Pair it with `password_policy_middleware` layered inside it on every router that uses it: this
/// one answers who the caller is, that one whether their password still entitles them to be here.
pub async fn auth_middleware(request: Request, next: Next) -> Response {
    // Extract request data FIRST, before any async calls
    // This ensures the future is Send because RequestData is Send + Sync
    let req_data = RequestData {
        uri: request.uri().clone(),
        method: request.method().clone(),
        headers: request.headers().clone(),
        route: matched_route(&request),
    };

    // Extract auth info from request (synchronous now, no await)
    let (mut parts, body) = request.into_parts();
    let uri = req_data.uri.clone();
    // The auth layers check one org, so the handler must serve that same org.
    let routed_org = match validate_routed_org(&mut parts).await {
        Ok(routed_org) => routed_org,
        Err(error) => return error.into_response(),
    };
    let bearer_sent = req_data
        .headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("Bearer "));
    let auth_info = match AuthExtractor::from_request_parts(&mut parts, &()).await {
        Ok(info) => info,
        Err(e) => return maybe_add_mcp_www_authenticate(&uri, e.into_response(), bearer_sent),
    };

    // Validate authentication using extracted data
    let result = match oo_validator(&req_data, &auth_info).await {
        Ok(result) => result,
        Err(e) => {
            #[cfg(feature = "enterprise")]
            if let Some((user_email, status, message, mobile)) = auth_error_audit(&e) {
                audit_refusal(&parts, user_email, status, message, mobile).await;
            }
            let org_id = routed_org.as_deref().unwrap_or_default();
            let denial = route_denial(org_id, auth_info.feature, req_data.route.as_deref());
            return maybe_add_mcp_www_authenticate(
                &uri,
                refusal_response(e, denial, &auth_info.o2_type),
                bearer_sent,
            );
        }
    };
    // MCP's tool calls send this request's `Authorization` again, so it must be what was checked.
    if openobserve_core::auth::is_mcp_endpoint(routed_path(uri.path()))
        && !openobserve_core::auth::header_is_checked(&req_data.headers, &auth_info.auth)
    {
        return AuthError::Unauthorized("Unauthorized Access".to_string()).into_response();
    }

    // Outside oo_validator so OpenFGA-off and bypass routes, with no auth_info.org_id, are gated.
    let org_id = routed_org.as_deref().unwrap_or_default();
    let denied = route_denial(org_id, auth_info.feature, req_data.route.as_deref());
    #[cfg(feature = "cloud")]
    let (denied, body) = match denied {
        Some(denied) => match usage_search_body(req_data.route.as_deref(), &parts, body).await {
            Some(body) => (None, body),
            None => (Some(denied), Body::empty()),
        },
        None => (None, body),
    };
    if let Some(denied) = denied {
        #[cfg(feature = "enterprise")]
        audit_refusal(
            &parts,
            &result.user_email,
            StatusCode::FORBIDDEN,
            LICENSE_DENIAL_AUDIT_MSG,
            result.mobile.as_ref().map(|mobile| &mobile.caller),
        )
        .await;
        return denied;
    }

    // Insert user_id into request headers for downstream handlers
    parts.headers.insert(
        header::HeaderName::from_static("user_id"),
        header::HeaderValue::from_str(&result.user_email)
            .unwrap_or_else(|_| header::HeaderValue::from_static("")),
    );

    // Handle Prometheus POST hack - add content-type if missing
    if parts.method.eq(&Method::POST) && !parts.headers.contains_key(header::CONTENT_TYPE) {
        parts.headers.insert(
            header::CONTENT_TYPE,
            header::HeaderValue::from_static("application/x-www-form-urlencoded"),
        );
    }

    if openobserve_core::auth::native_session(&auth_info.auth).is_some() {
        parts
            .extensions
            .insert(openobserve_core::auth::NativeSessionCaller);
    }
    if let Some(caller) = result.delegation {
        parts.extensions.insert(caller);
    }
    if result
        .user_role
        .as_ref()
        .is_some_and(config::meta::user::UserRole::is_service_account)
    {
        let email = result.user_email.clone();
        parts
            .extensions
            .insert(openobserve_core::mcp_oauth::ServiceAccountCaller { email });
    }
    if let Some(caller) = result.mcp {
        parts.extensions.insert(caller);
    }
    let body = match result.mobile {
        Some(mobile) => match admit_mobile(&mut parts, body, mobile).await {
            Ok(body) => body,
            Err(refused) => return refused,
        },
        None => body,
    };

    let mut response = next.run(Request::from_parts(parts, body)).await;
    if let Some(token_name) = result.token_name {
        response.extensions_mut().insert(
            openobserve_core::ingestion::rejections::RejectionTokenName(token_name),
        );
    }
    // Upgrade window: a cookie still carrying the password is swapped for a session in place.
    if auth_info.auth.starts_with("Basic ")
        && let Some(cookie) = users::session::swap_legacy_cookie(&req_data.headers).await
        && let Ok(value) = header::HeaderValue::from_str(&cookie.to_string())
    {
        response.headers_mut().append(header::SET_COOKIE, value);
    }
    response
}

/// Feature gate for routes that authenticate outside `auth_middleware`; layer it inside the auth.
pub async fn require_features(
    required: &'static [Feature],
    request: Request,
    next: Next,
) -> Response {
    let (mut parts, body) = request.into_parts();
    let org_id = gated_org(&mut parts).await;
    // Public pages have no org, so only the license applies to them.
    match entitlement_denial(org_id.as_deref().unwrap_or_default(), required) {
        Some(denied) => denied,
        None => next.run(Request::from_parts(parts, body)).await,
    }
}

// Splunk's org comes from its token; every other gated route names it in the path.
async fn gated_org(parts: &mut Parts) -> Option<String> {
    match parts.extensions.get::<RequestOrg>() {
        Some(org) => Some(org.0.clone()),
        None => routed_org(parts).await,
    }
}

/// The body back when this is a `_search_stream` whose SQL reads only the org's own usage records,
/// which cloud never refuses so the usage page always loads; `None` keeps the refusal.
#[cfg(feature = "cloud")]
async fn usage_search_body(route: Option<&str>, parts: &Parts, body: Body) -> Option<Body> {
    if !route.is_some_and(|route| route.ends_with("/{org_id}/_search_stream")) {
        return None;
    }
    let bytes = to_bytes(body, config::get_config().limit.req_payload_limit)
        .await
        .ok()?;
    let mut req: config::meta::search::Request = config::utils::json::from_slice(&bytes).ok()?;
    req.decode().ok()?;
    let query: hashbrown::HashMap<String, String> =
        url::form_urlencoded::parse(parts.uri.query().unwrap_or_default().as_bytes())
            .into_owned()
            .collect();
    let stream_type = common::utils::http::get_stream_type_from_request(&query).unwrap_or_default();
    openobserve_api_search::search::reads_only_own_usage(&req.query.sql, stream_type)
        .then(|| Body::from(bytes))
}

/// Authentication middleware for AWS routes
pub async fn aws_auth_middleware(mut request: Request, next: Next) -> Response {
    // Extract request data BEFORE any async validator calls
    let req_data = RequestData {
        uri: request.uri().clone(),
        method: request.method().clone(),
        headers: request.headers().clone(),
        route: matched_route(&request),
    };

    match validator_aws(&req_data).await {
        Ok(result) => {
            request.headers_mut().insert(
                header::HeaderName::from_static("user_id"),
                header::HeaderValue::from_str(&result.user_email)
                    .unwrap_or_else(|_| header::HeaderValue::from_static("")),
            );
            next.run(request).await
        }
        Err(e) => e.into_response(),
    }
}

/// Authentication middleware for GCP routes
pub async fn gcp_auth_middleware(mut request: Request, next: Next) -> Response {
    // Extract request data BEFORE any async validator calls
    let req_data = RequestData {
        uri: request.uri().clone(),
        method: request.method().clone(),
        headers: request.headers().clone(),
        route: matched_route(&request),
    };

    match validator_gcp(&req_data).await {
        Ok(result) => {
            request.headers_mut().insert(
                header::HeaderName::from_static("user_id"),
                header::HeaderValue::from_str(&result.user_email)
                    .unwrap_or_else(|_| header::HeaderValue::from_static("")),
            );
            next.run(request).await
        }
        Err(e) => e.into_response(),
    }
}

/// Authentication middleware for RUM routes
pub async fn rum_auth_middleware(mut request: Request, next: Next) -> Response {
    // Extract request data BEFORE any async validator calls
    let req_data = RequestData {
        uri: request.uri().clone(),
        method: request.method().clone(),
        headers: request.headers().clone(),
        route: matched_route(&request),
    };

    match validator_rum(&req_data).await {
        Ok(result) => {
            request.headers_mut().insert(
                header::HeaderName::from_static("user_id"),
                header::HeaderValue::from_str(&result.user_email)
                    .unwrap_or_else(|_| header::HeaderValue::from_static("")),
            );
            next.run(request).await
        }
        Err(e) => e.into_response(),
    }
}

/// Authentication middleware for proxy routes
pub async fn proxy_auth_middleware(request: Request, next: Next) -> Response {
    // Extract request data FIRST, before any async calls
    let req_data = RequestData {
        uri: request.uri().clone(),
        method: request.method().clone(),
        headers: request.headers().clone(),
        route: matched_route(&request),
    };

    let (mut parts, body) = request.into_parts();
    let auth_info = match AuthExtractor::from_request_parts(&mut parts, &()).await {
        Ok(info) => info,
        Err(e) => return e.into_response(),
    };

    match validator_proxy_url(&req_data, &auth_info).await {
        Ok(result) => {
            parts.headers.insert(
                header::HeaderName::from_static("user_id"),
                header::HeaderValue::from_str(&result.user_email)
                    .unwrap_or_else(|_| header::HeaderValue::from_static("")),
            );
            next.run(Request::from_parts(parts, body)).await
        }
        Err(e) => e.into_response(),
    }
}

/// Whether this request's body carries a plaintext secret.
///
/// `audit_middleware` records request bodies verbatim. Remote Task secret
/// writes and the Prompt webhook secret write must never reach that trail.
#[cfg(any(feature = "enterprise", test))]
fn is_secret_write(method: &Method, path: &str) -> bool {
    if matches!(method, &Method::GET | &Method::HEAD | &Method::OPTIONS) {
        return false;
    }
    let segments = path.split('/').collect::<Vec<_>>();
    if method == Method::PUT && segments.ends_with(&["prompts", "settings", "secret"]) {
        return true;
    }
    // The license key is a bare `key` field, a name too common to redact on every route.
    if method == Method::POST && path.trim_matches('/') == "license" {
        return true;
    }
    if paths_after_org(&segments).any(is_credential_family_write) {
        return true;
    }
    if method == Method::POST && paths_after_org(&segments).any(is_one_time_code_write) {
        return true;
    }
    if let Some(slack) = slack_path(&segments) {
        return is_slack_secret_write(method, slack);
    }
    let Some(tasks) = segments.iter().position(|segment| *segment == "tasks") else {
        return false;
    };
    let task_path = &segments[tasks + 1..];
    (method == Method::POST && (task_path.is_empty() || task_path == ["test"]))
        || task_path
            .iter()
            .any(|segment| matches!(*segment, "auth" | "headers" | "signing"))
}

/// Every store route, whatever its verb, so a value or credential never reaches the audit trail.
#[cfg(any(feature = "enterprise", test))]
fn drops_audit_body(method: &Method, path: &str, route: Option<&str>) -> bool {
    route.is_some_and(is_secret_store_route) || is_secret_write(method, path)
}

/// Agent-token, toolset, check, variable, cipher-key and runner-ack bodies hold credentials in
/// fields `is_secret_field` misses; AutoResolve's internal posts carry what MCPs answered.
#[cfg(any(feature = "enterprise", test))]
fn is_credential_family_write(rest: &[&str]) -> bool {
    match rest {
        ["autoresolve", "runs", _, "plan" | "outcome" | "consume"]
        | ["autoresolve", "runs", _, "steps", _, "result"]
        | ["ai", "toolsets", ..]
        | ["synthetics", "agent-tokens", ..]
        | ["synthetics", "variables", ..]
        | ["synthetics", "environments", _, "variables", ..]
        | ["synthetics", _, "variables", ..]
        | ["synthetics", "jobs", "ack"]
        | ["synthetics"]
        | ["cipher_keys"] => true,
        // The bulk delete body only names the keys, which the audit trail keeps.
        ["cipher_keys", name] => *name != "bulk",
        ["synthetics", id] | ["synthetics", id, "run"] => !matches!(
            *id,
            "locations"
                | "variables"
                | "environments"
                | "jobs"
                | "agent"
                | "agent-setup"
                | "agent-tokens"
        ),
        _ => false,
    }
}

// An org can itself be named `api`, so either slot may require redaction; a v2 path names its
// org exactly as `org_from_path` does.
#[cfg(any(feature = "enterprise", test))]
fn paths_after_org<'a>(segments: &'a [&'a str]) -> impl Iterator<Item = &'a [&'a str]> {
    let (own, prefixed) = match segments {
        ["v2", _, module, ..] if openobserve_core::auth::V2_ORG_MODULES.contains(module) => {
            (None, segments.get(2..))
        }
        ["api", _, rest @ ..] => (segments.get(1..), Some(rest)),
        _ => (segments.get(1..), None),
    };
    own.into_iter().chain(prefixed)
}

/// A Slack OAuth exchange or an on-call contact confirmation: the body is a one-time code, in a
/// `code` field too common to redact on every route.
#[cfg(any(feature = "enterprise", test))]
fn is_one_time_code_write(rest: &[&str]) -> bool {
    matches!(
        rest,
        ["alerts", "destinations", "slack", "oauth", "exchange"]
            | ["oncall", "contacts", _, "verify", "confirm"]
    )
}

/// The segments after `{org}/slack/`: the audit layer runs below `/api` and the base URI.
#[cfg(any(feature = "enterprise", test))]
fn slack_path<'a>(segments: &'a [&'a str]) -> Option<&'a [&'a str]> {
    let segments = match segments {
        ["api", rest @ ..] if rest.get(1) == Some(&"slack") => rest,
        _ => segments,
    };
    (segments.get(1) == Some(&"slack")).then(|| &segments[2..])
}

/// Slack bodies that carry an OAuth code, a connect ticket or app credentials.
#[cfg(any(feature = "enterprise", test))]
fn is_slack_secret_write(method: &Method, slack: &[&str]) -> bool {
    matches!(
        (method, slack),
        (
            &Method::POST,
            ["install", "exchange"]
                | ["installations"]
                | ["connection", "confirm"]
                | ["link-requests", "confirm"]
                | ["installations", _, "connection"]
        ) | (&Method::PUT, ["installations", _, "credentials"])
    )
}

/// The path as `audit_middleware` sees it, already below `/api` and the base URI.
#[cfg(any(feature = "enterprise", test))]
fn audited_path(uri: &Uri) -> String {
    let path = uri.path();
    path.strip_prefix('/').unwrap_or(path).to_string()
}

#[cfg(any(feature = "enterprise", test))]
fn audit_org_and_next<'a>(path_columns: &[&'a str]) -> (&'a str, &'a str) {
    let org = org_from_path(path_columns);
    // Pointer equality finds the org's own slot even when an earlier segment has the same text.
    let next = path_columns
        .iter()
        .position(|column| std::ptr::eq(*column, org))
        .and_then(|at| path_columns.get(at + 1))
        .copied()
        .unwrap_or("");
    (org, next)
}

/// The proxy route names its org after `proxy`, a prefix `org_from_path` would take as the org.
#[cfg(feature = "enterprise")]
fn audited_org<'a>(path_columns: &[&'a str], route: Option<&str>) -> &'a str {
    match path_columns {
        ["proxy", org, ..] if route.is_some_and(|route| route.ends_with(PROXY_ROUTE)) => org,
        _ => audit_org_and_next(path_columns).0,
    }
}

#[cfg(any(feature = "enterprise", test))]
fn resource_search_audit_query(uri: &Uri) -> String {
    if uri
        .path()
        .trim_end_matches('/')
        .ends_with("/resources/_search")
    {
        return uri.query().map_or_else(String::new, |_| "…".to_owned());
    }
    uri.query().map(redact_query).unwrap_or_default()
}

/// A delegated `/ai/chat` is audited like a Slack `chat_stream` turn: no question text.
#[cfg(feature = "enterprise")]
fn delegated_chat_audit_body(
    method: &Method,
    path: &str,
    delegated: bool,
    slack_event: Option<&str>,
    body: &[u8],
) -> Option<String> {
    let is_chat = method == Method::POST && path.split('/').skip(1).eq(["ai", "chat"]);
    (delegated && is_chat).then(|| {
        openobserve_api_management::request::ai::chat::slack_audit_body(
            serde_json::from_slice(body).unwrap_or_default(),
            slack_event,
        )
    })
}

/// The request body as the audit trail may store it.
#[cfg(any(feature = "enterprise", test))]
fn audit_body(
    method: &Method,
    path: &str,
    route: Option<&str>,
    content_type: Option<&str>,
    body: Vec<u8>,
) -> String {
    use base64::Engine as _;
    if drops_audit_body(method, path, route) {
        return "[REDACTED: secret write]".to_string();
    }
    #[cfg(feature = "enterprise")]
    if let Some(body) =
        o2_enterprise::enterprise::fleet::audit::redact_config_write(method, path, &body)
    {
        return body;
    }
    if path.ends_with("/settings/logo") {
        return base64::engine::general_purpose::STANDARD.encode(&body);
    }
    if is_ai_content_write(method, path) {
        return ai_content_audit_body(&body);
    }
    if body.is_empty() {
        return String::new();
    }
    if content_type.is_some_and(|ct| ct.starts_with("application/x-www-form-urlencoded")) {
        return redact_form_fields(&body);
    }
    // Field names are the only signal a route-independent filter has, so unparsable bodies go.
    match serde_json::from_slice::<serde_json::Value>(&body) {
        Ok(mut value) => {
            redact_secret_fields(&mut value);
            value.to_string()
        }
        Err(_) => format!("[REDACTED: non-JSON body, {} bytes]", body.len()),
    }
}

/// AI writes whose body is chat content: prompts, answers, titles, comments or approval replies.
#[cfg(any(feature = "enterprise", test))]
fn is_ai_content_write(method: &Method, path: &str) -> bool {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    let segments = match segments.as_slice() {
        ["api", rest @ ..] if rest.get(1) == Some(&"ai") => rest,
        all => all,
    };
    if *method == Method::POST
        && matches!(segments, [.., "incidents", _, "rca", "runs", _, "steer"])
    {
        return true;
    }
    if segments.get(1) != Some(&"ai") {
        return false;
    }
    matches!(
        (method, &segments[2..]),
        (
            &Method::POST,
            ["chats", "import"]
                | ["chats", "seeded"]
                | ["chats", _, "steer"]
                | ["feedback"]
                | ["confirm", _]
        ) | (&Method::PATCH, ["chats", _])
    )
}

/// What the audit trail keeps of an AI content write: its ids, flags, numbers and sizes.
#[cfg(any(feature = "enterprise", test))]
fn ai_content_audit_body(body: &[u8]) -> String {
    const MAX_BYTES: usize = 4096;
    let Ok(serde_json::Value::Object(fields)) = serde_json::from_slice(body) else {
        return format!("[REDACTED: non-JSON body, {} bytes]", body.len());
    };
    let mut kept: serde_json::Map<String, serde_json::Value> = fields
        .iter()
        .map(|(name, value)| (name.clone(), content_free(name, value)))
        .collect();
    kept.insert("bytes".to_string(), body.len().into());
    let text = serde_json::Value::Object(kept).to_string();
    if text.len() <= MAX_BYTES {
        return text;
    }
    serde_json::json!({"bytes": body.len(), "truncated": true}).to_string()
}

/// A field without its text: an id stays, a string becomes its length, a list its count and ids.
#[cfg(any(feature = "enterprise", test))]
fn content_free(name: &str, value: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(text) if is_audit_id(name, text) => value.clone(),
        Value::String(text) => format!("[REDACTED: {} chars]", text.chars().count()).into(),
        Value::Array(items) => {
            let ids: Vec<Value> = items
                .iter()
                .filter_map(Value::as_object)
                .flat_map(|item| {
                    item.iter()
                        .filter(|(key, v)| v.as_str().is_some_and(|text| is_audit_id(key, text)))
                        .map(|(_, v)| v.clone())
                })
                .take(50)
                .collect();
            serde_json::json!({"count": items.len(), "ids": ids})
        }
        Value::Object(_) => "[REDACTED: object]".into(),
    }
}

/// An id field holding an id-shaped value, which no sentence or secret-length text can pass for.
#[cfg(any(feature = "enterprise", test))]
fn is_audit_id(name: &str, value: &str) -> bool {
    (name == "id" || name.ends_with("_id"))
        && (1..=64).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':'))
}

/// A failed call is audited only when it is a 403, an authz outage, or an outbound test, whose
/// target must be on record. A 401 has no verified caller to attribute it to.
#[cfg(any(feature = "enterprise", test))]
fn audits_response(
    status: StatusCode,
    headers: &header::HeaderMap,
    outbound: Option<&OutboundAudit>,
) -> bool {
    status.is_success()
        || status.is_redirection()
        || status == StatusCode::FORBIDDEN
        || authz_unavailable(status, headers)
        || outbound.is_some()
}

/// Only the authz outage 503 is audited; other 503s are load shedding with nothing to attribute.
#[cfg(any(feature = "enterprise", test))]
fn authz_unavailable(status: StatusCode, headers: &header::HeaderMap) -> bool {
    status == StatusCode::SERVICE_UNAVAILABLE
        && headers
            .get(AUTHZ_HEADER)
            .is_some_and(|value| value == "unavailable")
}

/// A fleet change is published at once, so the Audit tab shows it before the periodic publish.
#[cfg(feature = "enterprise")]
fn fleet_mutation(method: &Method, path: &str) -> bool {
    if matches!(*method, Method::GET | Method::HEAD | Method::OPTIONS) {
        return false;
    }
    let segments: Vec<&str> = path.split('/').collect();
    let org_at = usize::from(segments.first() == Some(&"api"));
    let module = segments.get(org_at + 1).copied();
    module == Some("fleet") || (segments.get(org_at) == Some(&"v2") && module == Some("fleets"))
}

/// Routes whose handler writes its own audit entry, so their bodies never reach the generic one.
#[cfg(feature = "enterprise")]
fn audits_itself(path: &str) -> bool {
    path.ends_with("ai/chat_stream")
        || path.ends_with("ai/toolsets/_discover")
        || path.ends_with("ai/memory/agent_edits")
        || path.ends_with("ai/toolsets/evaluate")
        || sso_binding_write(path)
        || toolset_sign_in_or_shared_app_write(path)
}

/// A `_meta/sso_bindings` write: its handler audits every outcome, naming the target.
#[cfg(feature = "enterprise")]
fn sso_binding_write(path: &str) -> bool {
    path.rsplit('/').nth(1) == Some("sso_bindings")
}

/// A toolset's OAuth sign-in step or a shared-app write: its handler audits every outcome.
#[cfg(feature = "enterprise")]
fn toolset_sign_in_or_shared_app_write(path: &str) -> bool {
    let tail: Vec<&str> = path.rsplit('/').take(5).collect();
    match tail.as_slice() {
        [step, "oauth", _, "toolsets", "ai"] => {
            matches!(*step, "start" | "exchange" | "disconnect")
        }
        [preset, "shared_apps", "toolsets", "ai", _] => *preset != "available",
        ["shared_apps_settings", "toolsets", "ai", ..] => true,
        _ => false,
    }
}

#[cfg(feature = "enterprise")]
fn skips_audit(method: &Method, path: &str, route: Option<&str>) -> bool {
    let path_columns = path.split('/').collect::<Vec<&str>>();
    let (_, after_org) = audit_org_and_next(&path_columns);
    after_org.ends_with("_stream")
        || audits_itself(path)
        || (*method == Method::PUT
            && openobserve_api_management::request::ai::memory::audits_own_put(path))
        // The handler writes its own record: the body is the prompt, its images and context.
        || path.ends_with("ai/chat")
        || common::meta::ingestion_routes::is_ingestion_write(method, path, route)
        || route.is_some_and(is_synthetics_runner_route)
}

/// A synthetics runner polls these with its probe or lease token, so they would flood the trail.
#[cfg(feature = "enterprise")]
fn is_synthetics_runner_route(route: &str) -> bool {
    const TEMPLATES: [&str; 7] = [
        "/{org_id}/synthetics/jobs/lease",
        "/{org_id}/synthetics/jobs/resolve",
        "/{org_id}/synthetics/jobs/ack",
        "/{org_id}/synthetics/jobs/artifact-urls",
        "/{org_id}/synthetics/jobs/upload",
        "/{org_id}/synthetics/agent/register",
        "/{org_id}/synthetics/agent/heartbeat",
    ];
    TEMPLATES.iter().any(|template| route.ends_with(template))
}

#[cfg(feature = "enterprise")]
fn audit_org_id(audit_org: &str) -> String {
    if audit_org == "organizations" {
        String::new()
    } else {
        audit_org.to_string()
    }
}

/// The caller, status and message an auth-layer error is audited with: a refused role or an outage.
#[cfg(feature = "enterprise")]
fn auth_error_audit(error: &AuthError) -> Option<(&str, StatusCode, &str, Option<&MobileCaller>)> {
    match error {
        AuthError::RoleRefused {
            user_email,
            message,
            mobile,
        } => Some((
            user_email.as_str(),
            StatusCode::FORBIDDEN,
            message.as_str(),
            mobile.as_ref(),
        )),
        AuthError::AuthzUnavailable { user_email, .. } => Some((
            user_email.as_deref().unwrap_or_default(),
            StatusCode::SERVICE_UNAVAILABLE,
            AUTHZ_UNAVAILABLE_AUDIT_MSG,
            None,
        )),
        _ => None,
    }
}

/// Records a 403 or authz outage the auth layer answers; `audit_middleware` sits inside it.
#[cfg(feature = "enterprise")]
async fn audit_refusal(
    parts: &Parts,
    user_email: &str,
    status: StatusCode,
    error_msg: &str,
    mobile: Option<&MobileCaller>,
) {
    if !get_o2_config().common.audit_enabled {
        return;
    }
    if let Some(message) = refusal_audit(parts, user_email, status, error_msg, mobile, now_micros())
    {
        audit(message).await;
    }
}

/// The audit row of an auth-layer refusal, or `None` on a route the audit trail skips.
#[cfg(feature = "enterprise")]
fn refusal_audit(
    parts: &Parts,
    user_email: &str,
    status: StatusCode,
    error_msg: &str,
    mobile: Option<&MobileCaller>,
    now: i64,
) -> Option<AuditMessage> {
    let path = audited_path(&parts.uri);
    let route = parts
        .extensions
        .get::<MatchedPath>()
        .map(MatchedPath::as_str);
    // These handlers never run on an auth-layer 403, so this row is the only one.
    if skips_audit(&parts.method, &path, route)
        && !sso_binding_write(&path)
        && !toolset_sign_in_or_shared_app_write(&path)
    {
        return None;
    }
    let path_columns = path.split('/').collect::<Vec<&str>>();
    let (audit_org, _) = audit_org_and_next(&path_columns);
    Some(AuditMessage {
        login_ip: parts
            .extensions
            .get::<config::axum::middlewares::RealIp>()
            .map(|ip| ip.0.to_string()),
        user_agent: openobserve_api_management::request::audit_user_agent(&parts.headers),
        user_email: user_email.to_string(),
        org_id: audit_org_id(audit_org),
        _timestamp: now,
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: parts.method.to_string(),
            http_path: config::axum::middlewares::mask_share_tokens(&path),
            http_body: String::new(),
            http_query_params: resource_search_audit_query(&parts.uri),
            http_response_code: status.as_u16(),
            error_msg: Some(error_msg.to_string()),
            trace_id: None,
        },
        delegated: None,
        mobile: mobile_audit(mobile),
        fleet_id: None,
        target: None,
        v2: Default::default(),
    })
}

/// The app install and session an `o2m.` call came from (A5-R2). [pure][no-fail]
#[cfg(feature = "enterprise")]
fn mobile_audit(caller: Option<&MobileCaller>) -> Option<MobileAudit> {
    caller.map(|caller| MobileAudit {
        session_id: caller.session_id.clone(),
        install_id: caller.install_id.clone(),
    })
}

#[cfg(feature = "enterprise")]
pub async fn audit_middleware(request: Request, next: Next) -> Response {
    audit_layer(request, next, false).await
}

/// The audit layer of routes that are on record only in a root session.
#[cfg(feature = "enterprise")]
pub async fn root_session_audit_middleware(request: Request, next: Next) -> Response {
    audit_layer(request, next, true).await
}

#[cfg(feature = "enterprise")]
async fn audit_layer(request: Request, next: Next, session_only: bool) -> Response {
    let http_method = request.method().clone();
    let method = http_method.to_string();
    let path = audited_path(request.uri());
    let path_columns = path.split('/').collect::<Vec<&str>>();

    let route = matched_route(&request);
    let audit_org = audited_org(&path_columns, route.as_deref());
    let ctx = request_audit_ctx(&request);
    let audit_enabled = get_o2_config().common.audit_enabled;
    let (ctx, support_reason) = if audit_enabled {
        request_scope(request.headers(), ctx).await
    } else {
        (ctx, None)
    };
    let skipped = session_only || skips_audit(&http_method, &path, route.as_deref());
    // Every request in a root session is on record, including the routes audit normally skips.
    if audit_enabled && (support_reason.is_some() || !skipped) {
        let query_params = resource_search_audit_query(request.uri());
        let org_id = audit_org_id(audit_org);

        let user_email = request
            .headers()
            .get("user_id")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();

        let content_type = request
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let slack_event = request
            .headers()
            .get(openobserve_api_management::request::ai::chat::SLACK_EVENT_HEADER)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);

        let delegated =
            request
                .extensions()
                .get::<DelegatedCaller>()
                .map(|caller| DelegatedAudit {
                    link_id: caller.link_id.clone(),
                    jti: caller.jti.clone(),
                });
        let mobile = mobile_audit(request.extensions().get::<MobileCaller>());
        let login_ip = request
            .extensions()
            .get::<config::axum::middlewares::RealIp>()
            .map(|ip| ip.0.to_string());
        let user_agent = openobserve_api_management::request::audit_user_agent(request.headers());

        // Extract body
        let (parts, body) = request.into_parts();
        let declared_len = parts
            .headers
            .get(header::CONTENT_LENGTH)
            .and_then(|v| v.to_str().ok()?.parse::<u64>().ok());
        let unread_large = skipped && declared_len.is_none_or(|len| len > SESSION_AUDIT_BODY_CAP);
        let (request, request_body) =
            if unread_large || route.as_deref().is_some_and(is_secret_store_route) {
                // These stream to the handler unread: the store's audit body is dropped anyway, and
                // a large skipped body would be held twice while its handler buffers it.
                (axum::http::Request::from_parts(parts, body), Vec::new())
            } else {
                let bytes = match to_bytes(body, usize::MAX).await {
                    Ok(b) => b,
                    Err(_) => {
                        return (StatusCode::INTERNAL_SERVER_ERROR, "Failed to read body")
                            .into_response();
                    }
                };
                let request_body = bytes.to_vec();
                (
                    axum::http::Request::from_parts(parts, Body::from(bytes)),
                    request_body,
                )
            };

        let tracked = o2_enterprise::enterprise::security::audit::tracked(next.run(request));
        let (mut response, touched_security) = audit_ctx::scope(ctx.clone(), tracked).await;

        let error_msg = response
            .headers()
            .get(ERROR_HEADER)
            .and_then(|h| h.to_str().ok())
            .map(|s| s.to_string())
            .or_else(|| {
                authz_unavailable(response.status(), response.headers())
                    .then(|| AUTHZ_UNAVAILABLE_AUDIT_MSG.to_string())
            });

        // ERROR_HEADER is an internal detail channel for the auditor and must never reach a client.
        response.headers_mut().remove(ERROR_HEADER);
        let named = response.extensions_mut().remove::<AuditTarget>();
        let outbound = response.extensions_mut().remove::<OutboundAudit>();
        let trace_id = response
            .extensions_mut()
            .remove::<common::meta::http::AuditTraceId>()
            .map_or_else(|| ctx.trace_id.clone(), |t| t.0);
        let change = response.extensions_mut().remove::<AuditChange>();

        if audits_response(response.status(), response.headers(), outbound.as_ref()) {
            let slack_chat = delegated_chat_audit_body(
                &http_method,
                &path,
                delegated.is_some(),
                slack_event.as_deref(),
                &request_body,
            );
            let protocol = if slack_chat.is_some() {
                Protocol::Slack
            } else {
                Protocol::Http
            };
            let body = slack_chat.unwrap_or_else(|| {
                // Its handler's own row chooses what content to keep; this one keeps ids and sizes.
                if unread_large {
                    return serde_json::json!({"bytes": declared_len, "truncated": true})
                        .to_string();
                }
                if skipped {
                    return ai_content_audit_body(&request_body);
                }
                audit_body(
                    &http_method,
                    &path,
                    route.as_deref(),
                    content_type.as_deref(),
                    request_body,
                )
            });

            let permission = audited_permission(&http_method, &path, &query_params);
            let action = audit_marks::change_action(
                &http_method,
                permission.as_ref().and_then(|permission| permission.audit),
                response.status(),
                change.as_ref(),
            );
            let keeps_state = !drops_audit_body(&http_method, &path, route.as_deref());
            let routed = route_object(permission.as_ref(), &query_params, &path, route.as_deref());
            let object = change_object(routed, change, keeps_state);
            let v2 = request_audit_fields(&ctx, action, object);
            let mut row = AuditMessage {
                login_ip,
                user_agent,
                user_email,
                org_id,
                _timestamp: now_micros(),
                protocol,
                response_meta: ResponseMeta {
                    http_method: method,
                    http_path: config::axum::middlewares::mask_share_tokens(&path),
                    http_body: body,
                    http_query_params: query_params,
                    http_response_code: response.status().as_u16(),
                    error_msg,
                    trace_id: Some(trace_id),
                },
                delegated,
                mobile,
                fleet_id: named.as_ref().and_then(|n| n.fleet_id.clone()),
                target: named
                    .map(|n| n.target)
                    .or(outbound.map(|o| o.0))
                    .or_else(|| {
                        touched_security.then(|| {
                            o2_enterprise::enterprise::security::audit::SECURITY_TARGET.to_string()
                        })
                    }),
                v2,
            };
            stamp_layer_row(&mut row, &ctx, support_reason.as_deref());
            audit(row).await;
            if fleet_mutation(&http_method, &path) {
                tokio::spawn(audit::flush());
            }
        }
        response
    } else {
        let mut response = audit_ctx::scope(ctx, next.run(request)).await;
        response.headers_mut().remove(ERROR_HEADER);
        response
    }
}

/// The caller every change this request makes is recorded as; a delegated token is an agent.
#[cfg(feature = "enterprise")]
fn request_audit_ctx(request: &Request) -> AuditCtx {
    let user = request
        .headers()
        .get("user_id")
        .and_then(|v| v.to_str().ok())
        .unwrap_or_default();
    let trace_id = config::ider::generate_trace_id();
    let Some(caller) = request.extensions().get::<DelegatedCaller>() else {
        let path = audited_path(request.uri());
        let columns: Vec<&str> = path.split('/').collect();
        let (org, method) = (org_from_path(&columns), request.method().as_str());
        let now = now_micros() / 1_000_000;
        if let Some(session) =
            audit_marks::assistant_session(request.headers(), org, method, &path, now)
        {
            return AuditCtx {
                on_behalf_of: Some(user.to_string()),
                agent_session_id: Some(session),
                ..AuditCtx::new(ActorKind::AiAgent, "assistant", Channel::Api, trace_id)
            };
        }
        let channel = audit_marks::session_channel(request.headers());
        return AuditCtx::user(user, channel, trace_id);
    };
    let (agent, channel) = if caller.is_slack_action() {
        ("slack", Channel::Slack)
    } else if caller.is_autoresolve_run() {
        ("autoresolve", Channel::Api)
    } else {
        (caller.scope.as_str(), Channel::Api)
    };
    AuditCtx {
        on_behalf_of: Some(user.to_string()),
        ..AuditCtx::new(ActorKind::AiAgent, agent, channel, trace_id)
    }
}

/// The v2 columns of a request row: its actor, and what it changed when it changed something.
#[cfg(feature = "enterprise")]
fn request_audit_fields(
    ctx: &AuditCtx,
    action: Option<ChangeAction>,
    object: AuditFieldsV2,
) -> AuditFieldsV2 {
    AuditFieldsV2 {
        actor_kind: Some(ctx.actor_kind),
        actor: Some(ctx.actor.clone()),
        channel: Some(ctx.channel),
        on_behalf_of: ctx.on_behalf_of.clone(),
        agent_session_id: ctx.agent_session_id.clone(),
        action,
        ..object
    }
}

/// The object from the handler's `AuditChange`, else as the route's authorization resolves it;
/// `before`/`after` are kept redacted unless the route or object holds credentials.
#[cfg(feature = "enterprise")]
fn change_object(
    routed: Option<(String, Option<String>)>,
    change: Option<AuditChange>,
    keeps_state: bool,
) -> AuditFieldsV2 {
    let change = change.unwrap_or_default();
    let credential = change.object_type.is_some_and(|t| t.is_credential_family());
    let state = |value: Option<serde_json::Value>| {
        value
            .filter(|_| keeps_state && !credential)
            .map(o2_enterprise::enterprise::common::auditor::redacted_state)
    };
    AuditFieldsV2 {
        object_type: change
            .object_type
            .map(|t| t.to_string())
            .or_else(|| routed.as_ref().map(|(t, _)| t.clone())),
        object_id: change.object_id.or_else(|| routed.and_then(|(_, id)| id)),
        reason: change.reason,
        before: state(change.before),
        after: state(change.after),
        ..Default::default()
    }
}

/// The route's permission entry, resolved as the authorization check resolves it.
#[cfg(feature = "enterprise")]
fn audited_permission(method: &Method, path: &str, query: &str) -> Option<ResolvedRoute> {
    let path_columns: Vec<&str> = path.trim_end_matches('/').split('/').collect();
    let org_id = org_from_path(&path_columns);
    let folder = url::form_urlencoded::parse(query.as_bytes())
        .find(|(name, _)| name == "folder")
        .map_or_else(
            || config::meta::folder::DEFAULT_FOLDER.to_owned(),
            |(_, folder)| folder.into_owned(),
        );
    resolve_permission(&path_columns, method.as_str(), org_id, &folder, None)
}

/// The object a route names, from its path and as its permission entry resolves it.
#[cfg(feature = "enterprise")]
fn route_object(
    permission: Option<&ResolvedRoute>,
    query: &str,
    path: &str,
    route: Option<&str>,
) -> Option<(String, Option<String>)> {
    let checked = permission.filter(|permission| !permission.bypass_check);
    let authz = checked.map(|permission| (permission.o2_type.as_str(), permission.use_all_org));
    // An org-wide route names the org, not a stream, so it takes no stream type.
    let stream_type = checked
        .filter(|permission| !permission.use_all_org)
        .map(|_| audit_marks::query_stream_type(query));
    audit_marks::request_object(path, route, authz, stream_type.as_deref())
}

#[cfg(not(feature = "enterprise"))]
pub async fn audit_middleware(request: Request, next: Next) -> Response {
    let mut response = next.run(request).await;
    response.headers_mut().remove(ERROR_HEADER);
    response
}

#[cfg(not(feature = "enterprise"))]
pub async fn root_session_audit_middleware(request: Request, next: Next) -> Response {
    audit_middleware(request, next).await
}

/// The assistant's own routes, `/{org}/mcp`, and the secret-checked `agent_edits` and
/// `toolsets/evaluate` run their own checks.
fn assistant_approval_exempt(path: &str) -> bool {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    matches!(
        segments.as_slice(),
        [_org, "mcp"]
            | [_org, "ai", "chat" | "chat_stream" | "feedback"]
            | [_org, "ai", "confirm", _]
            | [_org, "ai", "chats", _, "cancel" | "steer"]
            | ["v2", _org, "ai", "memory", "agent_edits"]
            | ["v2", _org, "ai", "toolsets", "evaluate"]
    )
}

/// The assistant's REST changes (its approved deletes) run only with o2-ai's signed approval.
pub async fn assistant_approval_middleware(request: Request, next: Next) -> Response {
    let method = request.method().clone();
    let changes = matches!(
        method,
        Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    );
    let path = request.uri().path();
    let exempt = assistant_approval_exempt(path);
    if !changes || exempt || !request.headers().contains_key(X_O2_ASSISTANT_SESSION_ID) {
        return next.run(request).await;
    }
    let origin = match openobserve_mcp::ledger::Origin::checked(request.headers()) {
        Ok(origin) => origin,
        Err(problem) => return common::meta::http::HttpResponse::bad_request(problem),
    };
    let target = format!(
        "/api{}",
        request
            .uri()
            .path_and_query()
            .map_or(path, |target| target.as_str())
    );
    let mut segments = path.split('/').filter(|segment| !segment.is_empty());
    let org_id = match segments.next() {
        Some("v2") => segments.next(),
        first => first,
    }
    .unwrap_or_default()
    .to_string();
    let (parts, body) = request.into_parts();
    let limit = get_config().limit.req_payload_limit;
    let Ok(body) = axum::body::to_bytes(body, limit).await else {
        return common::meta::http::HttpResponse::bad_request("Request body is too large");
    };
    let checked = openobserve_mcp::approval::check_rest(
        &org_id,
        method.as_str(),
        &target,
        &body,
        origin.as_ref(),
    )
    .await;
    let request = Request::from_parts(parts, axum::body::Body::from(body));
    match checked {
        Ok(()) => next.run(request).await,
        Err(refused) => {
            log::warn!("[ai] refused assistant {method} {target}: {refused}");
            common::meta::http::HttpResponse::forbidden(refused.to_string())
        }
    }
}

/// Counts the OpenFGA calls of one request under its matched route template.
#[cfg(feature = "enterprise")]
pub async fn authz_calls_middleware(request: Request, next: Next) -> Response {
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map_or("unmatched", MatchedPath::as_str)
        .to_string();
    openobserve_core::authz::accounting::count_request(&route, next.run(request)).await
}

/// Handler for /metrics endpoint
pub async fn get_metrics() -> impl IntoResponse {
    let body = if config::get_config().common.prometheus_enabled {
        config::metrics::gather()
    } else {
        "".to_string()
    };
    (
        [(
            header::CONTENT_TYPE,
            "text/plain; version=0.0.4; charset=utf-8",
        )],
        body,
    )
}

/// Proxy handler
pub async fn proxy(Path(params): Path<PathParamProxyURL>) -> impl IntoResponse {
    // SSRF protection: validate the target URL (incl. DNS resolution) before issuing
    // the proxied request. The reqwest client is built via `build_safe_client` so
    // redirect chains and connect-time DNS are re-validated too.
    if let Err(e) =
        common::utils::ssrf_guard::SsrfGuard::validate_url_with_config_async(&params.target_url)
            .await
    {
        return (StatusCode::BAD_REQUEST, format!("URL blocked: {e}")).into_response();
    }
    // Session replay loads the recorded page's fonts and images through here. Without a
    // User-Agent, CDN firewalls such as the AWS managed `NoUserAgent_HEADER` rule answer 403.
    let builder = reqwest::Client::builder().user_agent("OpenObserve");
    let client = match common::utils::ssrf_guard::build_safe_client(builder) {
        Ok(c) => c,
        Err(e) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                format!("Failed to build HTTP client: {e}"),
            )
                .into_response();
        }
    };
    match client.get(&params.target_url).send().await {
        Ok(resp) => {
            let status = StatusCode::from_u16(resp.status().as_u16())
                .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            match resp.bytes().await {
                Ok(body) => (status, body.to_vec()).into_response(),
                Err(e) => (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    format!("Failed to read response: {e}"),
                )
                    .into_response(),
            }
        }
        Err(e) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            format!("Request failed: {e}"),
        )
            .into_response(),
    }
}

/// Create proxy routes
/// Public dashboard links admin CRUD; handlers 404 when the feature is off.
fn public_dashboard_admin_routes(router: Router) -> Router {
    router
        .route(
            "/{org_id}/public_dashboards",
            get(public_dashboards::admin::list_org),
        )
        .route(
            "/{org_id}/dashboards/{dashboard_id}/public_links",
            get(public_dashboards::admin::list).post(public_dashboards::admin::create),
        )
        .route(
            "/{org_id}/dashboards/{dashboard_id}/public_links/{link_id}",
            get(public_dashboards::admin::get)
                .put(public_dashboards::admin::update)
                .delete(public_dashboards::admin::delete),
        )
        .route(
            "/{org_id}/dashboards/{dashboard_id}/public_links/{link_id}/pause",
            post(public_dashboards::admin::pause),
        )
        .route(
            "/{org_id}/dashboards/{dashboard_id}/public_links/{link_id}/resume",
            post(public_dashboards::admin::resume),
        )
        .route(
            "/{org_id}/dashboards/{dashboard_id}/public_links/{link_id}/take_over",
            post(public_dashboards::admin::take_over),
        )
        .route(
            "/{org_id}/dashboards/{dashboard_id}/public_links/{link_id}/refresh",
            post(public_dashboards::admin::refresh),
        )
        .route(
            "/{org_id}/dashboards/{dashboard_id}/public_links/{link_id}/status",
            get(public_dashboards::status::link),
        )
        .route(
            "/{org_id}/public_dashboards/status",
            get(public_dashboards::status::batch),
        )
        .route(
            "/{org_id}/settings/public_dashboards",
            get(public_dashboards::settings::get).put(public_dashboards::settings::put),
        )
}

pub fn proxy_routes(enable_auth: bool) -> Router {
    let mut router = Router::new().route("/proxy/{org_id}/{*target_url}", get(proxy));

    if enable_auth {
        router = router
            .layer(middleware::from_fn(root_session_audit_middleware))
            .layer(middleware::from_fn(proxy_auth_middleware));
    }

    router
}

/// Create basic routes (health, auth, etc.)
pub fn basic_routes() -> Router {
    let mut router = Router::new()
        .route("/healthz", get(status::healthz).head(status::healthz_head))
        .route("/schedulez", get(status::schedulez))
        .route("/metrics", get(get_metrics));

    #[cfg(feature = "cloud")]
    {
        router = router.nest(
            "/webhook",
            Router::new()
                .route("/stripe", post(cloud::billings::handle_stripe_event))
                .route("/azure", post(cloud::billings::handle_azure_event)),
        );

        // AWS Marketplace registration endpoint - receives POST from AWS Marketplace
        // Must be publicly accessible (no auth) as users haven't logged in yet
        // Using /marketplace path to avoid conflict with authenticated /api scope
        router = router.route(
            "/marketplace/aws/register",
            post(cloud::aws_marketplace::aws_marketplace_register),
        );
    }

    // OAuth 2.0 metadata endpoint
    router = router.route(
        "/.well-known/oauth-authorization-server",
        get(mcp::oauth_authorization_server_metadata),
    );

    // OAuth 2.0 Protected Resource Metadata (RFC 9728) — public, points MCP
    // clients at the auth server. Path-suffixed form per RFC 9728 §3.1, plus a
    // bare root probe. Registered here (before auth_middleware nesting) so both
    // stay unauthenticated.
    router = router
        .route(
            "/.well-known/oauth-protected-resource/{*resource_path}",
            get(mcp::oauth_protected_resource_metadata),
        )
        .route(
            "/.well-known/oauth-protected-resource",
            get(mcp::oauth_protected_resource_metadata_root),
        );

    // The MCP authorization server, on the operator's flag: while off, `/oauth/*` is unrouted and
    // answers 401 like any unknown path.
    #[cfg(feature = "enterprise")]
    if get_o2_config().mcp_oauth.enabled {
        router = router.merge(
            mcp_oauth_server_routes()
                .route_layer(middleware::from_fn(|req, next| {
                    require_features(&[Feature::Mcp], req, next)
                }))
                .route_layer(middleware::from_fn(mcp_oauth::require_usable_key))
                .layer(middleware::from_fn(mcp_oauth::security_headers)),
        );
    }

    // Auth routes (no authentication required)
    let auth_routes =
        Router::new().route("/login", post(users::authentication).get(users::get_auth));
    router = router.nest("/auth", auth_routes);

    let node_routes = node_routes()
        // Listed first, so it wraps closer to the route and runs after authentication.
        .layer(middleware::from_fn(password_policy_middleware))
        .layer(middleware::from_fn(root_session_audit_middleware))
        .layer(middleware::from_fn(auth_middleware));

    router = router.nest("/node", node_routes);

    // Debug/profiling routes with auth
    #[cfg(feature = "cpu-profiling")]
    {
        let debug_routes = Router::new().route("/profile/cpu", get(profiling::cpu_profile));
        #[cfg(feature = "profiling")]
        let debug_routes = debug_routes
            .route("/profile/memory", get(profiling::memory_profile))
            .route("/profile/stats", get(profiling::jemalloc_stats));
        let debug_routes = debug_routes
            .layer(middleware::from_fn(password_policy_middleware))
            .layer(middleware::from_fn(root_session_audit_middleware))
            .layer(middleware::from_fn(auth_middleware));

        router = router.nest("/debug", debug_routes);
    }

    // Swagger UI
    if get_config().common.swagger_enabled {
        router = router.merge(
            SwaggerUi::new("/swagger").url("/api-doc/openapi.json", openapi::ApiDoc::openapi()),
        );
        router = router.route("/docs", get(|| async { Redirect::permanent("/swagger/") }));
    }

    // Stateless alert-chart render endpoint — the URL carries an HMAC-signed
    // chart payload, verified inside the handler itself (never via
    // auth_middleware), so it must stay in basic_routes like the incident
    // webhooks below. Renders run in-process on this node; no search/storage.
    router = router.route(
        "/api/v2/{org_id}/alerts/charts/render",
        get(alerts::chart_render::render_chart),
    );

    // Static `/api/v2`: a param beside the router's `/api/{*path}` panics axum at startup.
    // Registered on the operator's flag, not the license's, so a new license needs no restart.
    #[cfg(feature = "enterprise")]
    if get_o2_config().oncall.enabled {
        // Unauthenticated HMAC link; GET only renders, so a gateway prefetch cannot ack a page.
        router = router.route(
            "/api/v2/{org_id}/oncall/ack",
            get(oncall::ack_page).post(oncall::acknowledge),
        );
        // Unauthenticated like the email link: the signed token in the path is the credential.
        router = router.route(
            "/api/v2/{org_id}/oncall/ack/voice/{token}",
            post(oncall::voice_ack),
        );
        router = router.merge(mobile_routes());
    }

    // External alert source webhooks — token-authenticated inside the handler itself
    // (never via auth_middleware), so these must stay in basic_routes rather than
    // service_routes. See GHSA-wffq-g8qf-ccmv: do not widen the shared token
    // classifier in validator.rs to cover this token type.
    router = router
        .route(
            "/api/v2/{org_id}/incidents/events",
            post(alerts::external_events::ingest_events).route_layer(middleware::from_fn(
                |req, next| require_features(&[Feature::Incidents], req, next),
            )),
        )
        .route(
            "/api/v2/{org_id}/incidents/events/{token}",
            post(alerts::external_events::ingest_events_url_token).route_layer(
                middleware::from_fn(|req, next| require_features(&[Feature::Incidents], req, next)),
            ),
        )
        .route_layer(DefaultBodyLimit::max(
            alerts::external_events::MAX_BODY_BYTES,
        ));

    // Slack signs these requests; ENT verifies the signature, so they stay out of auth_middleware.
    router = router
        .route(
            "/api/slack/events",
            post(slack::inbound::events)
                .layer(DefaultBodyLimit::max(slack::inbound::MAX_BODY_BYTES)),
        )
        .route(
            "/api/slack/commands",
            post(slack::inbound::commands)
                .layer(DefaultBodyLimit::max(slack::inbound::MAX_BODY_BYTES)),
        )
        .route(
            "/api/slack/interactions",
            post(slack::inbound::interactions)
                .layer(DefaultBodyLimit::max(slack::inbound::MAX_BODY_BYTES)),
        );

    // Public status pages — unauthenticated by design, like chart_render
    // above: existence and visibility are checked inside the handler, and the
    // handlers are pure meta-store point-reads (no search, storage, or
    // cross-node calls on this plane).
    if get_config().synthetics.enabled {
        let public = Router::new()
            .route(
                "/api/status_pages_public/{slug}",
                get(status_pages::public::snapshot),
            )
            // Password unlock — unauthenticated by design (in-handler crypto +
            // rate-limit), same plane as the read routes.
            .route(
                "/api/status_pages_public/{slug}/auth",
                post(status_pages::public::auth),
            )
            .route(
                "/api/status_pages_public/{slug}/badge.svg",
                get(status_pages::public::badge),
            )
            .route(
                "/api/status_pages_public/{slug}/feed.xml",
                get(status_pages::public::feed),
            )
            .route("/status/{slug}", get(status_pages::public::page))
            .route_layer(middleware::from_fn(|req, next| {
                require_features(&[Feature::Synthetics], req, next)
            }));
        router = router.merge(public);
    }

    // Not on routers: they have no result files, so these paths fall to the slug-keyed proxy.
    if !config::cluster::LOCAL_NODE.is_router() {
        let public = Router::new()
            .route(
                "/api/public_dashboards/{slug}",
                get(public_dashboards::public::config),
            )
            .route(
                "/api/public_dashboards/{slug}/data",
                get(public_dashboards::public::data),
            )
            .route_layer(middleware::from_fn(|req, next| {
                require_features(&[Feature::Dashboards], req, next)
            }));
        router = router.merge(public);
    }

    // Unauthenticated like status pages: the share token is checked in the handler.
    #[cfg(feature = "enterprise")]
    if get_config().ai_chat_sharing.enabled && get_config().public_ai_chat.enabled {
        router = router.route(
            "/api/public/ai_chats/{token}",
            get(openobserve_api_management::request::ai::shares::get_public).route_layer(
                middleware::from_fn(|req, next| {
                    require_features(&[Feature::AiAssistant], req, next)
                }),
            ),
        );
    }

    router
}

/// The app's routes outside `auth_middleware`; any other `/api/v1/mobile` path is a 404 (A2b-R14).
#[cfg_attr(not(feature = "enterprise"), allow(dead_code))]
fn mobile_routes() -> Router {
    let not_found = || async { StatusCode::NOT_FOUND };
    Router::new()
        .route("/api/v1/mobile/pair", post(mobile::pair))
        .route("/api/v1/mobile/login", post(mobile::login))
        .route("/api/v1/mobile/token", post(mobile::refresh_token))
        .route("/api/v1/mobile/session", delete(mobile::sign_out))
        .route("/api/v1/mobile/receipts", post(mobile::receipts))
        .route("/api/v1/mobile/acknowledge", post(mobile::acknowledge))
        .route_layer(middleware::from_fn(|req, next| {
            require_features(&[Feature::Oncall], req, next)
        }))
        .route("/api/v1/mobile", any(not_found))
        .route("/api/v1/mobile/", any(not_found))
        .route("/api/v1/mobile/{*rest}", any(not_found))
}

/// Create config routes. `/` is served WITHOUT auth (the login page bootstraps
/// from it), so it must expose only [`status::zo_config_bootstrap`]'s minimal
/// payload — the full config lives at the authenticated `/api/{org_id}/config`.
#[cfg(not(feature = "enterprise"))]
pub fn config_routes() -> Router {
    Router::new()
        .route("/reload", get(status::config_reload))
        .route_layer(middleware::from_fn(password_policy_middleware))
        .route_layer(middleware::from_fn(auth_middleware))
        .route("/", get(status::zo_config_bootstrap))
        .route("/logout", get(status::logout))
}

#[cfg(feature = "enterprise")]
pub fn config_routes() -> Router {
    Router::new()
        .route("/reload", get(status::config_reload))
        .route_layer(middleware::from_fn(password_policy_middleware))
        // Without its scope the reload's own row would name root alone in a root session.
        .route_layer(middleware::from_fn(root_session_audit_middleware))
        .route_layer(middleware::from_fn(auth_middleware))
        .route("/", get(status::zo_config_bootstrap))
        .route("/logout", get(status::logout))
        .route("/redirect", get(status::redirect))
        .route("/dex_login", get(status::dex_login))
        .route("/dex_refresh", get(status::refresh_token_with_dex))
        .route("/token", post(users::service_accounts::exchange_token))
        .route("/sso_code/verify", post(status::sso_link::verify_code))
        .route("/sso_code/resend", post(status::sso_link::resend_code))
}

/// Create main API service routes
/// The AI assistant's chat, chat history and chat sharing routes.
#[cfg(feature = "enterprise")]
fn ai_chat_routes(router: Router) -> Router {
    router
        .route(
            "/{org_id}/ai/capabilities",
            get(ai::capabilities::get_capabilities),
        )
        .route(
            "/{org_id}/ai/capabilities/test",
            post(ai::capabilities::test_capabilities),
        )
        .route("/{org_id}/ai/events", get(ai::events::events))
        .route("/{org_id}/ai/chat", post(ai::chat::chat))
        .route("/{org_id}/ai/chat_stream", post(ai::chat::chat_stream))
        .route("/{org_id}/ai/feedback", post(ai::chat::feedback))
        .route(
            "/{org_id}/ai/confirm/{session_id}",
            post(ai::chat::confirm_action),
        )
        .route(
            "/{org_id}/ai/chats",
            get(ai::chats::list).delete(ai::chats::delete_all),
        )
        .route("/{org_id}/ai/chats/import", post(ai::chats::import))
        .route("/{org_id}/ai/chats/seeded", post(ai::seeded::create_seeded))
        .route(
            "/{org_id}/ai/chats/{session_id}",
            get(ai::chats::get)
                .patch(ai::chats::rename)
                .delete(ai::chats::delete),
        )
        .route(
            "/{org_id}/ai/chats/{session_id}/cancel",
            post(ai::chat::cancel),
        )
        .route(
            "/{org_id}/ai/chats/{session_id}/steer",
            post(ai::chat::steer),
        )
        .route(
            "/{org_id}/ai/chats/{session_id}/branch",
            post(ai::branch::branch),
        )
        .route(
            "/{org_id}/ai/chats/{session_id}/handoff_summary",
            post(ai::handoff::handoff_summary),
        )
        .route(
            "/{org_id}/ai/chats/{session_id}/turns/{turn_id}/stream",
            get(ai::chats::stream_turn),
        )
        .route(
            "/{org_id}/ai/chats/{session_id}/shares",
            get(ai::shares::list_for_chat).post(ai::shares::create),
        )
        .route("/{org_id}/ai/shares", get(ai::shares::list_mine))
        .route(
            "/{org_id}/ai/shares/{share_id}",
            patch(ai::shares::update).delete(ai::shares::revoke),
        )
        .route("/{org_id}/ai/shared/{token}", get(ai::shares::get_shared))
        .route("/{org_id}/ai/shared/{token}/fork", post(ai::shares::fork))
        .route(
            "/{org_id}/ai/settings",
            get(ai::settings::get_settings).put(ai::settings::put_settings),
        )
        .route("/{org_id}/ai/grants", get(ai::grants::list_grants))
        .route("/{org_id}/ai/grants/{id}", delete(ai::grants::delete_grant))
        .route("/{org_id}/ai/activity", get(ai::activity::list_activity))
        .route(
            "/{org_id}/ai/activity/{id}/undo",
            post(ai::activity::undo_action),
        )
        .route(
            "/{org_id}/ai/access_requests",
            post(ai::access_requests::create_access_request),
        )
}

#[cfg(feature = "enterprise")]
#[rustfmt::skip]
fn alert_calibration_routes(router: Router) -> Router {
    router
        .route("/v2/{org_id}/alert_calibration/config", get(alert_calibration::config::get_alert_calibration_config).put(alert_calibration::config::update_alert_calibration_config))
        .route("/v2/{org_id}/alert_calibration/status", get(alert_calibration::digests::get_status))
        .route("/v2/{org_id}/alert_calibration/digests", get(alert_calibration::digests::list_runs))
        .route("/v2/{org_id}/alert_calibration/digests/alerts", get(alert_calibration::digests::list_runs_for_alert))
        .route("/v2/{org_id}/alert_calibration/digests/records", get(alert_calibration::digests::get_run_records))
        .route("/v2/{org_id}/alert_calibration/digests/rules", get(alert_calibration::digests::count_findings_by_rule))
        .route("/v2/{org_id}/alert_calibration/digests/run", post(alert_calibration::digests::run_alert_calibration))
        .route("/v2/{org_id}/alert_calibration/dismissals", get(alert_calibration::dismissals::list_dismissals))
        .route("/v2/{org_id}/alert_calibration/findings/{finding_id}/dismiss", post(alert_calibration::dismissals::dismiss_finding))
        .route("/v2/{org_id}/alert_calibration/dismissals/{id}/reopen", post(alert_calibration::dismissals::reopen_dismissal))
}

#[cfg(feature = "enterprise")]
#[rustfmt::skip]
fn autoobserve_routes(router: Router) -> Router {
    router
        .route("/v2/{org_id}/autoobserve/entity_types", get(autoobserve::entity_types))
        .route("/v2/{org_id}/autoobserve/coverage", get(autoobserve::coverage))
        .route("/v2/{org_id}/autoobserve/coverage/history", get(autoobserve::coverage_history))
        .route("/v2/{org_id}/autoobserve/folders/writable", get(autoobserve::writable_folders))
        .route("/v2/{org_id}/autoobserve/streams/volume", get(autoobserve::stream_volume))
        .route("/v2/{org_id}/autoobserve/suggestions", get(autoobserve::suggestions))
        .route("/v2/{org_id}/autoobserve/decisions", get(autoobserve::decisions::list_decisions).post(autoobserve::decisions::decide))
        .route("/v2/{org_id}/autoobserve/decisions/preview", get(autoobserve::decisions::preview_decision))
        .route("/v2/{org_id}/autoobserve/decisions/{decision_id}/undo", post(autoobserve::decisions::undo_decision))
        .route("/v2/{org_id}/autoobserve/incidents", get(autoobserve::incidents::list_incidents))
        .route("/v2/{org_id}/autoobserve/marks", get(autoobserve::list_marks))
        .route("/v2/{org_id}/autoobserve/marks/{mark}/{entity_type}/{entity_id}", put(autoobserve::put_mark).delete(autoobserve::delete_mark))
        .route("/v2/{org_id}/autoobserve/review", get(autoobserve::review::get_review))
        .route("/v2/{org_id}/autoobserve/review/{decision_kind}/{cohort_id}", put(autoobserve::review::put_verdict))
        .route("/v2/{org_id}/autoobserve/settings/paging", get(autoobserve::paging::get_paging_settings).put(autoobserve::paging::put_paging_settings))
        // The mode is an org setting, so its routes sit under the org settings path.
        .route("/{org_id}/settings/autoobserve", get(organization::autoobserve_mode::get_mode).put(organization::autoobserve_mode::put_mode))
        .route("/{org_id}/settings/autoobserve/pause", post(organization::autoobserve_mode::pause))
        .route("/{org_id}/settings/autoobserve/resume", post(organization::autoobserve_mode::resume))
}

#[cfg(feature = "enterprise")]
#[rustfmt::skip]
fn autoresolve_routes(router: Router) -> Router {
    router
        .route("/v2/{org_id}/autoresolve/summary", get(autoresolve::runs::get_summary))
        .route("/v2/{org_id}/autoresolve/runs", get(autoresolve::runs::list_runs).post(autoresolve::runs::start_run))
        .route("/v2/{org_id}/autoresolve/incidents/{incident_id}", get(autoresolve::runs::get_incident))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}", get(autoresolve::runs::get_run))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/live_stream", get(autoresolve::runs::get_run_live_stream))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/approve", post(autoresolve::runs::approve_run))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/decline", post(autoresolve::runs::decline_run))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/unblock", post(autoresolve::runs::unblock_run))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/replan", post(autoresolve::runs::replan_run))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/verdict", post(autoresolve::runs::post_verdict))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/add_connection", post(autoresolve::runs::add_connection))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/plan", post(autoresolve::internal::post_plan))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/outcome", post(autoresolve::internal::post_outcome))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/consume", post(autoresolve::internal::consume_step))
        .route("/v2/{org_id}/autoresolve/runs/{run_id}/steps/{step_id}/result", post(autoresolve::internal::post_step_result))
        .route("/v2/{org_id}/autoresolve/saved", get(autoresolve::saved::list_saved).post(autoresolve::saved::create_saved))
        .route("/v2/{org_id}/autoresolve/saved/{autoresolve_id}", get(autoresolve::saved::get_saved).put(autoresolve::saved::update_saved).delete(autoresolve::saved::delete_saved))
        .route("/v2/{org_id}/autoresolve/saved/{autoresolve_id}/standing/stop", post(autoresolve::saved::stop_standing))
        .route("/v2/{org_id}/autoresolve/saved/{autoresolve_id}/triggers", post(autoresolve::saved::add_saved_trigger))
        .route("/v2/{org_id}/autoresolve/saved/{autoresolve_id}/triggers/{trigger_id}", put(autoresolve::saved::set_saved_trigger_enabled).delete(autoresolve::saved::remove_saved_trigger))
        .route("/v2/{org_id}/autoresolve/saved/{autoresolve_id}/run", post(autoresolve::saved::run_saved))
        .route("/v2/{org_id}/autoresolve/saved/{autoresolve_id}/corrections", get(autoresolve::saved::list_corrections))
        .route("/v2/{org_id}/autoresolve/saved/{autoresolve_id}/corrections/{correction_id}", delete(autoresolve::saved::remove_correction))
}

#[rustfmt::skip]
fn sso_routes(router: Router) -> Router {
    router
        // SSO identity bindings, instance admins only
        .route("/{org_id}/sso_bindings", get(sso_bindings::list))
        .route("/{org_id}/sso_bindings/seed", post(sso_bindings::seed))
        .route("/{org_id}/sso_bindings/allow", post(sso_bindings::allow))
        .route("/{org_id}/sso_bindings/remap", post(sso_bindings::remap))
        .route("/{org_id}/sso_bindings/republish", post(sso_bindings::republish))
        .route("/{org_id}/sso_bindings/{id}", put(sso_bindings::update))

        // SSO sign-in methods at an org's verified domains, org admins only
        .route("/{org_id}/settings/sign_in_methods", get(sign_in_methods::list))
        .route("/{org_id}/settings/sign_in_methods/retire", post(sign_in_methods::retire))
        .route("/{org_id}/settings/sign_in_methods/restore", post(sign_in_methods::restore))
        .route("/{org_id}/settings/sign_in_methods/allow_again", post(sign_in_methods::allow_again))
        .route("/{org_id}/settings/sign_in_methods/refused", get(sign_in_methods::refused))
        .route("/{org_id}/settings/sign_in_methods/refused/{key}/allow", post(sign_in_methods::allow))
}

fn with_secrets_stream_aliases(mut router: Router, suffixes: &[&str]) -> Router {
    let target = router
        .clone()
        .route_layer(middleware::from_fn(restore_rerouted_extensions));
    let service = tower::service_fn(move |mut request: Request| {
        // Rerouting must replace the outer org capture, or tuple Path extractors see it twice.
        let extensions = std::mem::take(request.extensions_mut());
        request
            .extensions_mut()
            .insert(ReroutedExtensions(extensions));
        tower::ServiceExt::oneshot(target.clone(), request)
    });
    for suffix in suffixes {
        // These specialize existing stream operations; they do not add secret-store operations.
        router = router.route_service(&format!("/{{org_id}}/secrets/{suffix}"), service.clone());
    }
    router
}

async fn restore_rerouted_extensions(mut request: Request, next: Next) -> Response {
    if let Some(ReroutedExtensions(mut extensions)) =
        request.extensions_mut().remove::<ReroutedExtensions>()
    {
        if extensions.get::<axum::extract::OriginalUri>().is_some() {
            request
                .extensions_mut()
                .remove::<axum::extract::OriginalUri>();
        }
        extensions.extend(std::mem::take(request.extensions_mut()));
        *request.extensions_mut() = extensions;
    }
    next.run(request).await
}

#[rustfmt::skip]
fn stream_suffix_routes() -> Router {
    Router::new()
        .route("/{org_id}/{stream_name}/_multi", post(logs::ingest::multi))
        .route("/{org_id}/{stream_name}/_json", post(logs::ingest::json))
        .route("/{org_id}/{stream_name}/_around", get(search::around_v1).post(search::around_v2))
        .route("/{org_id}/{stream_name}/_values", get(search::values))
        .route("/{org_id}/{stream_name}/traces/{trace_id}/dag", get(traces::dag::get_trace_dag))
}

fn secrets_stream_suffix_routes() -> Router {
    let router = Router::new().merge(stream_suffix_routes());
    with_secrets_stream_aliases(router, &SECRETS_STREAM_SUFFIXES)
}

/// The first route tables of `service_route_table`, in the order it mounted them.
fn leading_route_tables() -> Router {
    let mut router = Router::new()
        .merge(downtime_routes())
        .merge(slack_routes())
        .merge(search_routes())
        .merge(secrets_stream_suffix_routes());
    #[cfg(feature = "enterprise")]
    {
        router = router.merge(mcp_oauth_routes());
    }
    router = public_dashboard_admin_routes(router);
    router
}

#[rustfmt::skip]
fn service_route_table() -> Router {
    // Feature tables live in their own functions to keep this function under the line limit.
    let mut router = Router::new().merge(leading_route_tables());
    router = router.merge(service_streams_routes());
    router = router.merge(ai_factory_settings_routes());
    router = router.merge(telemetry_advisor_routes());
    // Full UI configuration — authenticated counterpart of the unauthenticated
    // `/config` bootstrap in config_routes()
    router = router.route("/{org_id}/config", get(status::zo_config));
    router = router.route("/{org_id}/resources/_search", get(resources::search));
    // Users
    // Reading one member returns their lockout counters, which only an enterprise build has.

    #[cfg(not(feature = "enterprise"))]
    {
        router = router.route(
            "/{org_id}/users/{email_id}",
            post(users::add_user_to_org)
                .put(users::update)
                .delete(users::delete),
        );
    }
    // The assistant is enterprise-only; OSS answers its typed refusal instead of a 404.
    #[cfg(not(feature = "enterprise"))]
    {
        router = router.route(
            "/{org_id}/ai/chats/{session_id}/handoff_summary",
            post(openobserve_api_management::request::ai_oss::handoff_summary),
        );
    }
    #[cfg(feature = "enterprise")]
    {
        router = router.route(
            "/{org_id}/users/{email_id}",
            post(users::add_user_to_org)
                .put(users::update)
                .delete(users::delete)
                .get(users::get),
        );
    }

    router = sso_routes(router).route("/{org_id}/users", get(users::list).post(users::save))
        .route("/{org_id}/users/bulk", delete(users::delete_bulk))
        .route("/{org_id}/users/roles", get(users::list_roles))
        .route("/invites", get(users::list_invitations))
        .route("/invites/{token}", delete(users::decline_invitation))

        // Organizations
        .route("/organizations", get(organization::org::organizations).post(organization::org::create_org))
        .route("/{org_id}/organizations/assume_service_account", post(organization::assume_service_account::assume_service_account))
        .route("/{org_id}/org_cleanup_tasks/{target_org_id}", get(organization::org::list_org_cleanup_tasks))
        .route("/{org_id}/org_cleanup_tasks/{target_org_id}/retry", post(organization::org::retry_org_cleanup))
        .route(
            "/{org_id}/organizations/{target_org_id}/resurrect",
            post(organization::org::resurrect_org_deletion),
        )
        .route(
            "/{org_id}/organizations/{target_org_id}/block",
            post(organization::org::block_org),
        )
        .route(
            "/{org_id}/organizations/{target_org_id}/unblock",
            post(organization::org::unblock_org),
        )
        .route("/{org_id}/settings", get(organization::settings::get).post(organization::settings::create))
        .route("/{org_id}/settings/logo", post(organization::settings::upload_logo).delete(organization::settings::delete_logo))
        .route("/{org_id}/settings/logo/text", post(organization::settings::set_logo_text).delete(organization::settings::delete_logo_text))

        // System settings v2
        .route("/{org_id}/settings/v2", get(organization::system_settings::list_settings).post(organization::system_settings::set_org_setting))
        .route("/{org_id}/settings/v2/{key}", get(organization::system_settings::get_setting).delete(organization::system_settings::delete_org_setting))
        .route("/{org_id}/settings/v2/user/{user_id}", post(organization::system_settings::set_user_setting))
        .route("/{org_id}/settings/v2/user/{user_id}/{key}", delete(organization::system_settings::delete_user_setting))

        // Announcement banners: read by every org, authored on the meta org
        .route("/{org_id}/announcements", get(announcements::get_announcements))
        .route("/{org_id}/announcements/config", get(announcements::get_announcements_config).put(announcements::set_announcements_config))

        .route("/{org_id}/security/access", get(security::get_security_access))

        // Org info
        .route("/{org_id}/summary", get(organization::org::org_summary))
        .route("/{org_id}/overview", get(organization::org::org_overview))
        .route("/{org_id}/ingest/recent_rejections", get(ingest_rejections::recent_rejections))
        .route("/{org_id}/passcode", get(organization::org::get_user_passcode).put(organization::org::update_user_passcode))
        .route("/{org_id}/rumtoken", get(organization::org::get_user_rumtoken).post(organization::org::create_user_rumtoken).put(organization::org::update_user_rumtoken))
        .route("/{org_id}/ingestion-tokens", get(organization::ingestion_tokens::list_ingestion_tokens).post(organization::ingestion_tokens::create_ingestion_token))
        .route("/{org_id}/ingestion-tokens/{name}", patch(organization::ingestion_tokens::enable_disable_ingestion_token))
        .route("/{org_id}/node/list", get(organization::org::node_list))
        .route("/{org_id}/cluster/info", get(organization::org::cluster_info))
        .route("/{org_id}/rename", put(organization::org::rename_org))

        // ES compatibility
        .merge(es_compat_routes())

        // Streams
        .route("/{org_id}/streams", get(stream::list))
        .route("/{org_id}/streams/{stream_name}", post(stream::create).delete(stream::delete))
        .route("/{org_id}/streams/{stream_name}/schema", get(stream::schema))
        .route("/{org_id}/streams/{stream_name}/settings", put(stream::update_settings))
        .route("/{org_id}/streams/{stream_name}/update_fields", put(stream::update_fields))
        .route("/{org_id}/streams/{stream_name}/delete_fields", put(stream::delete_fields))
        .route("/{org_id}/streams/{stream_name}/cache/results", delete(stream::delete_stream_cache))
        .route("/{org_id}/streams/{stream_name}/data_by_time_range", delete(stream::delete_stream_data_by_time_range))
        .route("/{org_id}/streams/{stream_name}/data_by_time_range/status/{id}", get(stream::get_delete_stream_data_status))
        .route("/{org_id}/metrics/{metric_name}/usage", get(metrics_usage::get_metric_usage))
        .route("/{org_id}/metrics/usage", get(metrics_usage::get_org_metric_usage))

        // Logs ingestion
        .route("/{org_id}/_bulk", post(logs::ingest::bulk))
        .route("/{org_id}/_hec", post(logs::ingest::hec))
        .route("/{org_id}/loki/api/v1/push", post(logs::loki::loki_push))
        .route("/{org_id}/v1/logs", post(logs::ingest::otlp_logs_write))
        .route("/{org_id}/v1/metrics", post(metrics::ingest::otlp_metrics_write))
        .route("/{org_id}/v1/profiles", post(profiles::ingest::otlp_profiles_write))
        // OTLP Profiles is still development; otlp_http exporter defaults to this path.
        .route("/{org_id}/v1development/profiles", post(profiles::ingest::otlp_profiles_write))
        .route("/{org_id}/v1/traces", post(traces::traces_write))
        .route("/{org_id}/traces", post(traces::traces_write))
        .route("/{org_id}/otel/v1/traces", post(traces::traces_write))

        // Traces
        .route("/{org_id}/traces/time_range", get(traces::time_index::get_org_trace_time_range))
        .route("/{org_id}/{stream_name}/traces/latest", get(traces::get_latest_traces))
        .route("/{org_id}/{stream_name}/traces/latest_stream", get(traces::get_latest_traces_stream))
        .route("/{org_id}/{stream_name}/traces/session", get(traces::session::get_latest_sessions))
        .route("/{org_id}/{stream_name}/traces/session/details", get(traces::session::get_session_details))
        .route("/{org_id}/{stream_name}/traces/user", get(traces::user::get_latest_users))
        .route("/{org_id}/{stream_name}/traces/time_range", get(traces::time_index::get_trace_time_range))

        // Profiles query (ingest remains under /v1/profiles)
        .route("/{org_id}/{stream_name}/profiles/meta", get(profiles_query::get_profiles_meta))
        .route("/{org_id}/{stream_name}/profiles/tag_values", get(profiles_query::get_profiles_tag_values))
        .route("/{org_id}/{stream_name}/profiles/series", get(profiles_query::profiles_series_get).post(profiles_query::profiles_series))
        .route("/{org_id}/{stream_name}/profiles/merge", get(profiles_query::merge_profiles_get).post(profiles_query::merge_profiles))
        .route("/{org_id}/{stream_name}/profiles/diff", post(profiles_query::diff_profiles))

        // LLM Model Pricing
        .route("/{org_id}/llm/models", get(model_pricing::list).post(model_pricing::create))
        // NOTE: named routes MUST be registered before {model_id} or they match as a model ID
        .route("/{org_id}/llm/models/built-in", get(model_pricing::get_built_in))
        .route("/{org_id}/llm/models/refresh-built-in", post(model_pricing::refresh_built_in))
        .route("/{org_id}/llm/models/unpriced", get(model_pricing::list_unpriced))
        // AI data health checks (LLM Insights strip, instrument skill)
        .route("/{org_id}/gen_ai/data_health", get(gen_ai_health::get_data_health))
        // Harness text hidden server side for Session Detail and the settings test
        .route("/{org_id}/settings/gen_ai/harness_strip", post(openobserve_api_management::request::gen_ai::strip_harness_text))
        .route("/{org_id}/llm/models/test", post(model_pricing::test_model_match))
        .route("/{org_id}/llm/models/{model_id}", get(model_pricing::get).put(model_pricing::update).delete(model_pricing::delete))

        // Metrics
        .route("/{org_id}/ingest/metrics/_json", post(metrics::ingest::json))

        // PromQL
        .route("/{org_id}/prometheus/api/v1/write", post(promql::remote_write))
        .route("/{org_id}/prometheus/api/v1/query", get(promql::query_get).post(promql::query_post))
        .route("/{org_id}/prometheus/api/v1/query_range", get(promql::query_range_get).post(promql::query_range_post))
        .route("/{org_id}/prometheus/api/v1/query_exemplars", get(promql::query_exemplars_get).post(promql::query_exemplars_post))
        .route("/{org_id}/prometheus/api/v1/metadata", get(promql::metadata))
        .route("/{org_id}/prometheus/api/v1/series", get(promql::series_get).post(promql::series_post))
        .route("/{org_id}/prometheus/api/v1/labels", get(promql::labels_get).post(promql::labels_post))
        .route("/{org_id}/prometheus/api/v1/format_query", get(promql::format_query_get).post(promql::format_query_post))
        .route("/{org_id}/prometheus/api/v1/parse_tree", post(promql::parse_tree))

        // Search
        .route("/{org_id}/_search", post(search::search))
        .route("/{org_id}/query_functions", get(search::query_functions::list))
        .route("/{org_id}/_search_history", post(search::search_history))
        .route("/{org_id}/result_schema", post(search::result_schema))

        // Streaming search
        .route("/{org_id}/_search_stream", post(search::search_stream::search_stream))
        .route("/{org_id}/_values_stream", post(search::search_stream::values_stream))

        // Saved views
        .route("/{org_id}/savedviews", get(search::saved_view::get_views).post(search::saved_view::create_view))
        .route("/{org_id}/savedviews/{view_id}", get(search::saved_view::get_view).put(search::saved_view::update_view).delete(search::saved_view::delete_view))

        .route("/{org_id}/query_history", get(query_history::list).post(query_history::record).delete(query_history::clear).layer(DefaultBodyLimit::max(query_history::MAX_BODY_BYTES)))
        .route("/{org_id}/query_history/{id}", patch(query_history::star).delete(query_history::delete).layer(DefaultBodyLimit::max(query_history::MAX_BODY_BYTES)))

        // Functions
        .route("/{org_id}/functions", get(functions::list_functions).post(functions::save_function))
        .route("/{org_id}/functions/test", post(functions::test_function))
        .route("/{org_id}/functions/bulk", delete(functions::delete_function_bulk))
        .route("/{org_id}/functions/{name}", get(functions::list_pipeline_dependencies).put(functions::update_function).delete(functions::delete_function))

        // Dashboards
        .route("/{org_id}/dashboards", get(dashboards::list_dashboards).post(dashboards::create_dashboard))
        .route("/{org_id}/dashboards/{dashboard_id}", get(dashboards::get_dashboard).put(dashboards::update_dashboard).delete(dashboards::delete_dashboard))
        .route("/{org_id}/dashboards/bulk", delete(dashboards::delete_dashboard_bulk))
        .route("/{org_id}/folders/dashboards/{dashboard_id}", put(dashboards::move_dashboard))
        .route("/{org_id}/dashboards/move", patch(dashboards::move_dashboards))
        .route("/{org_id}/dashboards/{dashboard_id}/panels", post(dashboards::add_panel))
        .route("/{org_id}/dashboards/{dashboard_id}/panels/{panel_id}", put(dashboards::update_panel).delete(dashboards::delete_panel))

        .merge(report_routes())

        // Timed annotations
        .route("/{org_id}/dashboards/{dashboard_id}/annotations", get(dashboards::timed_annotations::get_annotations).post(dashboards::timed_annotations::create_annotations).delete(dashboards::timed_annotations::delete_annotations))
        .route("/{org_id}/dashboards/{dashboard_id}/annotations/{timed_annotation_id}", put(dashboards::timed_annotations::update_annotations))
        .route("/{org_id}/dashboards/{dashboard_id}/annotations/panels/{timed_annotation_id}", delete(dashboards::timed_annotations::delete_annotation_panels))

        // SLOs. Deliberately NOT enterprise-gated: nothing about SLO
        // measurement is an enterprise capability. Literal segments are
        // registered before the {slo_id} catch-all, per the router's ordering
        // rule.
        .route(
            "/{org_id}/slos",
            get(slos::list_slos).post(slos::create_slo),
        )
        // Before the {slo_id} catch-all, or "move" is parsed as an SLO id.
        .route("/{org_id}/slos/move", post(slos::move_slos))
        .route("/{org_id}/slos/{slo_id}/enable", put(slos::enable_slo))
        .route("/{org_id}/slos/{slo_id}/groups", get(slos::get_slo_groups))
        .route(
            "/{org_id}/slos/{slo_id}",
            get(slos::get_slo)
                .put(slos::update_slo)
                .delete(slos::delete_slo),
        )

        // Folders (v2)
        .route("/v2/{org_id}/folders/{folder_type}", get(folders::list_folders).post(folders::create_folder))
        .route("/v2/{org_id}/folders/{folder_type}/{folder_id}", get(folders::get_folder).put(folders::update_folder).delete(folders::delete_folder))
        .route("/v2/{org_id}/folders/{folder_type}/name/{folder_name}", get(folders::get_folder_by_name))

        // Sample data
        .route("/{org_id}/sample_data", get(sample_data::get).put(sample_data::put).delete(sample_data::delete))

        // Alerts (v2)
        .route("/v2/{org_id}/alerts", get(alerts::list_alerts).post(alerts::create_alert))
        .route("/v2/{org_id}/alerts/composites/validate", post(alerts::validate_composite_alert))
        .route("/v2/{org_id}/alerts/{alert_id}/composite-references", get(alerts::get_composite_references))
        .route("/v2/{org_id}/alerts/{alert_id}/composite-timeline", get(alerts::get_composite_timeline))
        .route("/v2/{org_id}/alerts/{alert_id}", get(alerts::get_alert).put(alerts::update_alert).delete(alerts::delete_alert))
        .route("/v2/{org_id}/alerts/{alert_id}/groups", get(alerts::list_alert_groups))
        // The uptime this alert would produce as an SLI source. Sits with the
        // other per-alert sub-resources because it reads this alert's history.
        .route("/v2/{org_id}/alerts/{alert_id}/slo-preview", get(slos::preview_alert_sli))
        .route("/v2/{org_id}/alerts/{alert_id}/groups/transitions", get(alerts::list_alert_group_transitions))
        .route("/v2/{org_id}/alerts/{alert_id}/export", post(alerts::export_alert))
        .route("/v2/{org_id}/alerts/bulk", delete(alerts::delete_alert_bulk))
        .route("/v2/{org_id}/alerts/{alert_id}/enable", patch(alerts::enable_alert))
        .route("/v2/{org_id}/alert_leases", get(alerts::leases::list_org_alert_leases))
        .route("/v2/{org_id}/alerts/{alert_id}/leases", get(alerts::leases::list_alert_leases))
        .route("/v2/{org_id}/alerts/{alert_id}/leases/{lease_id}/end", post(alerts::leases::end_alert_lease))
        .route("/v2/{org_id}/alerts/{alert_id}/leases/{lease_id}/extend", post(alerts::leases::extend_alert_lease))
        .route("/v2/{org_id}/alerts/{alert_id}/leases/{lease_id}/keep", post(alerts::leases::keep_alert_lease))
        .route("/v2/{org_id}/alerts/{alert_id}/creates_incident", patch(alerts::leases::set_alert_creates_incident))
        .route("/v2/{org_id}/alerts/{alert_id}/ack", post(alerts::ack::ack_alert))
        .route("/v2/{org_id}/alerts/{alert_id}/unack", post(alerts::ack::unack_alert))
        .route("/v2/{org_id}/alerts/{alert_id}/acks", get(alerts::ack::list_alert_acks))
        .route("/v2/{org_id}/alerts/{alert_id}/mute", post(alerts::mute::mute_alert))
        .route(
            "/v2/{org_id}/alerts/{alert_id}/mute/{downtime_id}/extend",
            post(alerts::mute::extend_alert_mute),
        )
        .route(
            "/v2/{org_id}/alerts/{alert_id}/mute/{downtime_id}/cancel",
            post(alerts::mute::cancel_alert_mute),
        )
        .route("/v2/{org_id}/alerts/bulk/enable", post(alerts::enable_alert_bulk))
        .route("/v2/{org_id}/alerts/{alert_id}/clone", post(alerts::clone_alert))
        .route("/v2/{org_id}/alerts/generate_sql", post(alerts::generate_sql))
        .route("/v2/{org_id}/alerts/move", patch(alerts::move_alerts))
        .route("/v2/{org_id}/alerts/tags", get(alerts::list_alert_tags))
        .route("/v2/{org_id}/alerts/history", get(alerts::history::get_alert_history))
        .route("/v2/{org_id}/alerts/auto_investigate/decisions", get(alerts::auto_investigate::list_auto_investigate_decisions))
        .route("/v2/{org_id}/alerts/rca_runs", get(alerts::rca_runs_org::list_org_rca_runs))

        // Alerts - incidents must be before alerts to avoid route conflicts
        .route("/v2/{org_id}/alerts/incidents", get(alerts::incidents::list_incidents).post(alerts::incidents::create_incident))
        .route("/v2/{org_id}/alerts/incidents/stats", get(alerts::incidents::get_incident_stats))
        .route("/v2/{org_id}/alerts/incidents/external-alerts/{external_alert_id}/payload", get(alerts::incidents::get_external_alert_payload))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}", get(alerts::incidents::get_incident))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca", post(alerts::incidents::trigger_incident_rca).delete(alerts::incidents::cancel_incident_rca))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs", get(alerts::incidents::list_incident_rca_runs))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca/live_stream", get(alerts::incidents::get_incident_rca_live_stream))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}", get(alerts::incidents::get_incident_rca_run))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/thread", get(alerts::incidents::get_incident_rca_thread))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/steer", post(alerts::incidents::steer_incident_rca_run))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/steering", get(alerts::incidents::get_incident_rca_steering))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/resume", post(alerts::incidents::resume_incident_rca_run))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/summary", get(alerts::incidents::get_incident_rca_summary))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/update", patch(alerts::incidents::update_incident))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/acknowledge", post(alerts::ack::ack_incident))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/unacknowledge", post(alerts::ack::unack_incident))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/events", get(alerts::incidents::get_incident_events))
        .route("/v2/{org_id}/alerts/incidents/{incident_id}/events/comment", post(alerts::incidents::post_incident_comment))
        .route("/v2/{org_id}/incidents/integrations", get(alerts::incident_integrations::list_integrations).post(alerts::incident_integrations::create_integration))
        .route("/v2/{org_id}/incidents/integrations/{integration_id}", delete(alerts::incident_integrations::delete_integration).patch(alerts::incident_integrations::update_integration))
        .route("/v2/{org_id}/incidents/integrations/{integration_id}/enable", patch(alerts::incident_integrations::set_integration_enabled))
        .route("/v2/{org_id}/incidents/integrations/{integration_id}/rotate", post(alerts::incident_integrations::rotate_integration_token))
        .route("/v2/{org_id}/incidents/integrations/{integration_id}/senders", get(alerts::incident_integrations::list_integration_senders))

        // Which alerts can be an SLI source, and why the rest cannot.
        .route("/{org_id}/alerts/slo-eligible", get(slos::list_slo_eligible_alerts))

        // Alert templates
        .route("/{org_id}/alerts/templates", get(alerts::templates::list_templates).post(alerts::templates::save_template))
        .route("/{org_id}/alerts/templates/system/prebuilt", get(alerts::templates::get_system_templates))
        .route("/{org_id}/alerts/templates/preview", post(alerts::templates::preview_template))
        .route("/{org_id}/alerts/templates/{template_name}", get(alerts::templates::get_template).put(alerts::templates::update_template).delete(alerts::templates::delete_template))
        .route("/{org_id}/alerts/templates/bulk", delete(alerts::templates::delete_template_bulk))
        .route("/{org_id}/alerts/library/suggestions", get(alerts::library::get_suggestions))

        // Alert destinations
        .route("/{org_id}/alerts/destinations", get(alerts::destinations::list_destinations).post(alerts::destinations::save_destination))
        .route("/{org_id}/alerts/destinations/prebuilt", get(alerts::destinations::list_prebuilt_destinations))
        .route("/{org_id}/alerts/destinations/{destination_name}", get(alerts::destinations::get_destination).put(alerts::destinations::update_destination).delete(alerts::destinations::delete_destination))
        .route("/{org_id}/alerts/destinations/test", post(alerts::destinations::test_destination))
        .route("/{org_id}/alerts/destinations/jira/setup", post(alerts::destinations::jira_setup))
        .route("/{org_id}/alerts/destinations/{destination_name}/test", post(alerts::destinations::test_named_destination))
        .route("/{org_id}/alerts/destinations/{destination_name}/jira/setup", post(alerts::destinations::named_jira_setup))
        .route("/{org_id}/alerts/destinations/{destination_name}/test_send", post(alerts::destinations::test_send))
        .route("/{org_id}/alerts/destinations/bulk", delete(alerts::destinations::delete_destination_bulk))

        // Semantic field groups, under their historical path
        .route("/{org_id}/alerts/deduplication/semantic-groups", get(alerts::deduplication::get_semantic_groups).put(alerts::deduplication::save_semantic_groups))
        .route("/{org_id}/alerts/deduplication/semantic-groups/preview-diff", post(alerts::deduplication::preview_semantic_groups_diff))

        .route("/{org_id}/starter_packs/catalog", get(starter_packs::get_catalog));

    #[cfg(feature = "enterprise")]
    {
        router = router.merge(security_case_routes());
    }

    #[cfg(feature = "enterprise")]
    {
        router = router
            // Org-visible trail of Security config changes; Security is enterprise-only
            .route("/{org_id}/security/audit", get(security::audit::list_security_audit))
            // Threat-intel sweep, drawer timeline and list checks: reads, POST only for the body
            .route("/{org_id}/security/intel/sweep", post(security::intel::sweep))
            .route("/{org_id}/security/intel/sightings", post(security::intel::sightings))
            .route("/{org_id}/security/intel/validate", post(security::intel::validate))
            // List names and counts are Security data, so viewers need no enrichment-table grant
            .route("/{org_id}/security/intel/lists", get(security::intel_inventory::list_intel_lists))
            // Indicator writes run on an ingester, under a per-list lock, from the stored rows
            // Reading a page is Security read, so viewers see indicators without the table grant
            .route("/{org_id}/security/intel/lists/{table}/indicators", post(security::intel_lists::add_indicators).get(security::intel_inventory::list_intel_indicators))
            .route("/{org_id}/security/intel/lists/{table}/indicators/remove", post(security::intel_lists::remove_indicators))
            // Investigation reads (Security GET); every search runs with the caller's own permissions
            .route("/{org_id}/security/entities", post(security::investigate::list_entities))
            .route("/{org_id}/security/entities/graph", post(security::investigate::get_entity_graph))
            .route("/{org_id}/security/entities/detail", post(security::investigate::get_entity_detail))
            .route("/{org_id}/security/ueba", post(security::investigate::score_users))
            .route("/{org_id}/security/events/search", post(security::investigate::search_events))
            // Built-in OCSF packs: read-only, no org data
            .route("/{org_id}/security/ocsf/packs", get(security::list_ocsf_packs))
            // Security sources: the classifier, the source list and OCSF pack attach/detach
            .route("/{org_id}/security/sources", get(security::sources::list_sources))
            .route("/{org_id}/security/sources/types", get(security::sources::list_source_types))
            .route("/{org_id}/security/sources/match", post(security::sources::match_source))
            .route("/{org_id}/security/sources/classify", post(security::sources::classify_sources))
            .route("/{org_id}/security/sources/{stream_name}/attach", post(security::sources::attach_pack))
            .route("/{org_id}/security/sources/{stream_name}/detach", post(security::sources::detach_pack))
            .route("/{org_id}/security/sources/{stream_name}/include", post(security::sources::set_inclusion))
            .route("/{org_id}/security/sources/{stream_name}/source_type", post(security::sources::set_source_type))
            .route("/{org_id}/security/sources/{stream_name}/schema", get(security::sources::get_source_schema))
            .route("/{org_id}/security/sources/{stream_name}/columns", post(security::sources::add_columns))
            // Sigma catalog, compiler and ATT&CK coverage: reads, compile is POST only for the body
            .route("/{org_id}/security/sigma/catalog", get(security::sigma::get_catalog))
            .route("/{org_id}/security/sigma/compile", post(security::sigma::compile))
            .route("/{org_id}/security/mitre/coverage", get(security::sigma::get_mitre_coverage))
            .route("/{org_id}/security/detections/{alert_id}/evidence", get(security::sigma::get_detection_evidence))
            // Detection authoring: edit in place from Sigma, and a scheduler-faithful history preview
            .route("/{org_id}/security/detections/preview", post(security::detections::preview_detection))
            .route("/{org_id}/security/detections/{alert_id}", put(security::detections::update_detection))
            // Instance-wide native-user auth policy: authored on the meta org, enforced everywhere
            .route("/{org_id}/settings/password_policy", get(organization::password_policy::get_policy).put(organization::password_policy::set_policy))
            // Complexity requirements only: readable by any authenticated user, including one the
            // policy middleware has blocked, who needs to know what password will satisfy it
            .route("/{org_id}/password_complexity", get(organization::password_policy::get_password_complexity))

            // Anomaly Detection
            .route("/{org_id}/anomaly_detection", get(anomaly_detection::list_configs).post(anomaly_detection::create_config))
            .route("/{org_id}/anomaly_detection/{config_id}", get(anomaly_detection::get_config).put(anomaly_detection::update_config).delete(anomaly_detection::delete_config))
            .route("/{org_id}/anomaly_detection/{config_id}/train", delete(anomaly_detection::cancel_training))
            .route("/{org_id}/anomaly_detection/{config_id}/history", get(anomaly_detection::get_detection_history))
            .route("/{org_id}/anomaly_detection/{config_id}/explore", get(anomaly_detection::get_explore))
            .route("/{org_id}/anomaly_detection/history", get(alerts::history::get_all_anomaly_history))

            .route("/v2/{org_id}/alerts/history/summary", get(alerts::history_summary::get_alert_history_summary));
        router = alert_calibration_routes(router);
        router = autoobserve_routes(router);
    }

    router = router
        // KV store
        .route("/{org_id}/kv/{key}", get(kv::get).post(kv::set).delete(kv::delete))
        .route("/{org_id}/kv", get(kv::list))

        // Enrichment tables
        .route("/{org_id}/enrichment_tables/{table_name}", post(enrichment_table::save_enrichment_table))
        .route("/{org_id}/enrichment_tables/{table_name}/url", post(enrichment_table::save_enrichment_table_from_url))
        .route("/{org_id}/enrichment_tables/status", get(enrichment_table::get_all_enrichment_table_statuses))

        // Authz/FGA
        .route("/{org_id}/roles", get(authz::fga::get_roles).post(authz::fga::create_role))
        .route("/{org_id}/roles/bulk", delete(authz::fga::delete_role_bulk))
        .route("/{org_id}/roles/{role_id}", put(authz::fga::update_role).delete(authz::fga::delete_role))
        .route("/{org_id}/roles/{role_id}/permissions", get(authz::fga::get_all_role_permissions))
        .route("/{org_id}/roles/{role_id}/permissions/{resource}", get(authz::fga::get_role_permissions))
        .route("/{org_id}/groups", get(authz::fga::get_groups).post(authz::fga::create_group))
        .route("/{org_id}/groups/{group_name}", get(authz::fga::get_group_details).put(authz::fga::update_group).delete(authz::fga::delete_group))
        .route("/{org_id}/groups/bulk", delete(authz::fga::delete_group_bulk))
        .route("/{org_id}/resources", get(authz::fga::get_resources))
        .route("/{org_id}/roles/{role_id}/users", get(authz::fga::get_users_with_role))
        .route("/{org_id}/users/roles/all", get(authz::fga::get_roles_for_all_users))
        .route("/{org_id}/users/{user_id}/roles", get(authz::fga::get_roles_for_user))
        .route("/{org_id}/users/{user_id}/groups", get(authz::fga::get_groups_for_user))

        // Clusters
        .route("/clusters", get(clusters::list_clusters))

        // Pipelines
        .route("/{org_id}/pipelines", get(pipeline::list_pipelines).post(pipeline::save_pipeline).put(pipeline::update_pipeline))
        .route("/{org_id}/pipelines/{pipeline_id}", get(pipeline::get_pipeline).delete(pipeline::delete_pipeline))
        .route("/{org_id}/pipelines/bulk", delete(pipeline::delete_pipeline_bulk))
        .route("/{org_id}/pipelines/{pipeline_id}/enable", put(pipeline::enable_pipeline))
        .route("/{org_id}/pipelines/bulk/enable", post(pipeline::enable_pipeline_bulk))
        .route("/{org_id}/pipelines/streams", get(pipeline::list_streams_with_pipeline))
        .route("/{org_id}/pipelines/history", get(pipelines::history::get_pipeline_history))

        // Pipeline backfills
        .route("/{org_id}/pipelines/backfill", get(pipelines::backfill::list_backfills))
        .route("/{org_id}/pipelines/{pipeline_id}/backfill", post(pipelines::backfill::create_backfill))
        .route("/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}", get(pipelines::backfill::get_backfill).put(pipelines::backfill::update_backfill).delete(pipelines::backfill::delete_backfill))
        .route("/{org_id}/pipelines/{pipeline_id}/backfill/{job_id}/enable", put(pipelines::backfill::enable_backfill))

        // Short URLs
        .route("/{org_id}/short", post(short_url::shorten))
        .route("/{org_id}/short/{short_id}", get(short_url::retrieve))

        // Service accounts
        .route("/{org_id}/service_accounts", get(service_accounts::list).post(service_accounts::save))
        .route("/{org_id}/service_accounts/bulk", delete(service_accounts::delete_bulk))
        .route("/{org_id}/service_accounts/{email_id}", put(service_accounts::update).delete(service_accounts::delete))

        .merge(mcp_routes())

        // sourcemaps
        .route("/{org_id}/sourcemaps",get(sourcemaps::list).post(sourcemaps::upload_maps).delete(sourcemaps::delete))
        .route("/{org_id}/sourcemaps/values",get(sourcemaps::list_values))
        .route("/{org_id}/sourcemaps/stacktrace",post(sourcemaps::translate_stacktrace))

        // RUM trace lookup
        .route("/{org_id}/rum/lookup", post(rum_query::lookup::lookup))

        // RUM Product Analytics
        .route("/{org_id}/rum/analytics/named_events", get(rum_analytics::list_named_events).post(rum_analytics::create_named_event))
        .route("/{org_id}/rum/analytics/named_events/deleted_names", get(rum_analytics::deleted_event_names))
        .route("/{org_id}/rum/analytics/named_events/{id}", get(rum_analytics::get_named_event).put(rum_analytics::update_named_event).delete(rum_analytics::delete_named_event))
        .route("/{org_id}/rum/analytics/named_events/{id}/funnels", get(rum_analytics::named_event_funnels))
        .route("/{org_id}/rum/analytics/funnels", get(rum_analytics::list_funnels).post(rum_analytics::create_funnel))
        .route("/{org_id}/rum/analytics/funnels/{id}", get(rum_analytics::get_funnel).put(rum_analytics::update_funnel).delete(rum_analytics::delete_funnel))
        .route("/{org_id}/rum/analytics/settings", get(rum_analytics::get_app_settings).put(rum_analytics::put_app_settings));

    #[cfg(feature = "enterprise")]
    {
        router = router
            .route("/{org_id}/prompts", get(prompts::list_prompts).post(prompts::create_prompt))
            .route("/{org_id}/prompts/match", post(prompts::match_prompts))
            .route("/{org_id}/prompts/resolve", get(prompts::resolve_prompt))
            .route("/{org_id}/prompts/settings", get(prompts::get_prompt_settings).put(prompts::update_prompt_settings))
            .route("/{org_id}/prompts/settings/secret", put(prompts::update_prompt_secret))
            .route("/{org_id}/prompts/{entity_id}/archive", post(prompts::archive_prompt))
            .route("/{org_id}/prompts/{entity_id}/versions/{version}", get(prompts::get_prompt_version))
            .route("/{org_id}/prompts/{entity_id}/versions", get(prompts::list_prompt_versions).post(prompts::create_prompt_version))
            .route("/{org_id}/prompts/{entity_id}/activity", get(prompts::list_prompt_activity))
            .route("/{org_id}/prompts/{entity_id}/labels/{label}", put(prompts::move_prompt_label).delete(prompts::delete_prompt_label))
            .route("/{org_id}/prompts/{entity_id}", get(prompts::get_prompt).patch(prompts::update_prompt))
            // Gen-AI agent mapping and registry are enterprise, independent of Online Evaluations.
            .route("/{org_id}/settings/gen_ai/agent_mapping", get(gen_ai::get_agent_mapping).put(gen_ai::save_agent_mapping))
            .route("/{org_id}/settings/gen_ai/agent_registry", delete(gen_ai::clear_agent_registry))
            .route("/{org_id}/gen_ai/agents", get(gen_ai::list_scored_agents));

        if get_o2_config().llm_eval_config.enabled {
            router = router
                // Annotation Queues and Datasets (LLM Observability Phase 2.5a)
                .route(
                    "/{org_id}/annotation_queues",
                    get(annotation_queues::list_annotation_queues)
                        .post(annotation_queues::create_annotation_queue),
                )
                .route(
                    "/{org_id}/annotation_queues/items",
                    get(annotation_queues::list_annotation_queue_items),
                )
                .route(
                    "/{org_id}/annotation_queues/{queue_id}/items",
                    delete(annotation_queues::clear_annotation_queue_items),
                )
                .route(
                    "/{org_id}/annotation_queues/{queue_id}/items/{queue_item_id}/reviews",
                    post(annotation_queues::review_annotation_queue_item),
                )
                .route(
                    "/{org_id}/annotation_queues/{queue_id}/items/archive",
                    post(annotation_queues::archive_annotation_queue_items),
                )
                .route(
                    "/{org_id}/annotation_queues/{queue_id}",
                    get(annotation_queues::get_annotation_queue)
                        .put(annotation_queues::update_annotation_queue)
                        .delete(annotation_queues::delete_annotation_queue),
                )
                .route(
                    "/{org_id}/datasets",
                    get(datasets::list_datasets).post(datasets::create_dataset),
                )
                .route(
                    "/{org_id}/datasets/{dataset_id}/items/import",
                    post(datasets::import_dataset_items),
                )
                .route(
                    "/{org_id}/datasets/{dataset_id}/items",
                    get(datasets::list_dataset_items).put(datasets::upsert_dataset_items),
                )
                .route(
                    "/{org_id}/datasets/{dataset_id}/rows",
                    get(datasets::get_dataset_snapshot_rows),
                )
                .route(
                    "/{org_id}/datasets/{dataset_id}/items/{item_id}",
                    get(datasets::get_dataset_item_versions)
                        .put(datasets::update_dataset_item)
                        .delete(datasets::delete_dataset_item),
                )
                .route(
                    "/{org_id}/datasets/{dataset_id}",
                    get(datasets::get_dataset)
                        .put(datasets::update_dataset)
                        .delete(datasets::delete_dataset),
                )
                .route(
                    "/{org_id}/experiments/preview",
                    post(experiments::preview_experiment),
                )
                .route(
                    "/{org_id}/experiments",
                    get(experiments::list_experiments).post(experiments::create_experiment),
                )
                .route(
                    "/{org_id}/experiments/{experiment_id}",
                    delete(experiments::delete_experiment),
                )
                .route(
                    "/{org_id}/experiments/{experiment_id}/baseline",
                    put(experiments::set_experiment_baseline)
                        .delete(experiments::clear_experiment_baseline),
                )
                .route(
                    "/{org_id}/experiments/{experiment_id}/rows/{row_id}/trials/{trial_index}/retry",
                    post(experiments::retry_experiment_slot),
                )
                .route(
                    "/{org_id}/experiments/{experiment_id}/slots",
                    get(experiments::list_experiment_slots),
                )
                .route(
                    "/{org_id}/experiments/{experiment_id}/records",
                    post(experiments::submit_experiment_records),
                )
                .route(
                    "/{org_id}/experiments/{experiment_id}/finalize",
                    post(experiments::finalize_experiment),
                )
                .route(
                    "/{org_id}/experiments/{experiment_id}/cancel",
                    post(experiments::cancel_experiment),
                )
                    .route(
                        "/{org_id}/experiments/{experiment_id}/retry",
                        post(experiments::retry_experiment),
                    )
                    .route(
                        "/{org_id}/experiments/{experiment_id}/clone",
                        post(experiments::clone_experiment),
                    )

                // On-demand human annotation from Discovery
                .route("/{org_id}/annotations", post(annotations::annotate_target))

                // LLM Providers (Online Eval Phase 2)
                .route("/{org_id}/providers", get(providers::list_providers).post(providers::create_provider))
                .route("/{org_id}/providers/test", post(providers::test_provider_config))
                .route("/{org_id}/providers/{provider_id}", get(providers::get_provider).put(providers::update_provider).delete(providers::delete_provider))

                // Score Configs (Online Eval Phase 2)
                // NOTE: /{entity_id}/versions must precede /{entity_id} for routing correctness
                .route("/{org_id}/tasks", get(remote_tasks::list_remote_tasks).post(remote_tasks::create_remote_task))
                .route("/{org_id}/tasks/test", post(remote_tasks::test_remote_task))
                .route("/{org_id}/tasks/{entity_id}/auth", put(remote_tasks::replace_remote_task_auth_secret).delete(remote_tasks::revoke_remote_task_auth_secret))
                .route("/{org_id}/tasks/{entity_id}/headers/{header_name}/secret", put(remote_tasks::replace_remote_task_header_secret).delete(remote_tasks::revoke_remote_task_header_secret))
                .route("/{org_id}/tasks/{entity_id}/signing/rotate", post(remote_tasks::rotate_remote_task_signing_secret))
                .route("/{org_id}/tasks/{entity_id}/signing/test", post(remote_tasks::test_remote_task_signing_candidate))
                .route("/{org_id}/tasks/{entity_id}/signing/activate", post(remote_tasks::activate_remote_task_signing_candidate))
                .route("/{org_id}/tasks/{entity_id}/signing/end_grace", post(remote_tasks::end_remote_task_signing_grace))
                .route("/{org_id}/tasks/{entity_id}/signing", get(remote_tasks::get_remote_task_signing_status).delete(remote_tasks::revoke_remote_task_signing_secret))
                .route("/{org_id}/tasks/{entity_id}/versions", get(remote_tasks::list_remote_task_versions))
                .route("/{org_id}/tasks/{entity_id}/draft", get(remote_tasks::get_remote_task_draft).delete(remote_tasks::discard_remote_task_draft))
                .route("/{org_id}/tasks/{entity_id}/test_connection", post(remote_tasks::publish_remote_task))
                .route("/{org_id}/tasks/{entity_id}/test_run", post(remote_tasks::test_run_remote_task))
                .route("/{org_id}/tasks/{entity_id}", get(remote_tasks::get_remote_task).put(remote_tasks::save_remote_task_draft).delete(remote_tasks::delete_remote_task))
                .route("/{org_id}/score_configs", get(score_configs::list_score_configs).post(score_configs::create_score_config).put(score_configs::ensure_score_config))
                .route("/{org_id}/score_configs/{entity_id}/versions", get(score_configs::list_score_config_versions))
                .route("/{org_id}/score_configs/quality", get(quality::list_quality_summaries))
                .route("/{org_id}/score_configs/{entity_id}/quality", get(quality::list_quality_scores))
                .route("/{org_id}/score_configs/{entity_id}/quality/timeline", get(quality::get_quality_timeline))
                .route("/{org_id}/score_configs/{entity_id}", get(score_configs::get_score_config).put(score_configs::update_score_config).delete(score_configs::delete_score_config))

                // Scorers (Online Eval Phase 2)
                // NOTE: static and nested routes must precede /{entity_id}
                .route("/{org_id}/scorers", get(scorers::list_scorers).post(scorers::create_scorer))
                .route("/{org_id}/scorers/test", post(scorers::test_scorer))
                .route("/{org_id}/scorers/llm_judge/output_schema", post(scorers::preview_llm_judge_output_schema))
                .route("/{org_id}/scorers/{entity_id}/versions", get(scorers::list_scorer_versions))
                .route("/{org_id}/scorers/{entity_id}", get(scorers::get_scorer).put(scorers::update_scorer).delete(scorers::delete_scorer))

                // Playground (Phase 3.1)
                .route("/{org_id}/playground/run", post(playground::run_playground_cell))
                .route("/{org_id}/playground/score", post(playground::score_playground_cell))
                .route("/{org_id}/playground/snapshots", post(playground::share_playground_snapshot))
                .route("/{org_id}/playground/snapshots/{snapshot_id}", get(playground::get_playground_snapshot))

                // Online Eval Jobs (Online Eval Phase 2)
                // NOTE: /activate, /pause, /resume, /archive must precede /{job_id}
                .route("/{org_id}/eval_jobs", get(eval_jobs::list_eval_jobs).post(eval_jobs::create_eval_job))
                .route("/{org_id}/eval_jobs/{job_id}/activate", post(eval_jobs::activate_eval_job))
                .route("/{org_id}/eval_jobs/{job_id}/pause", post(eval_jobs::pause_eval_job))
                .route("/{org_id}/eval_jobs/{job_id}/resume", post(eval_jobs::resume_eval_job))
                .route("/{org_id}/eval_jobs/{job_id}/archive", post(eval_jobs::archive_eval_job))
                .route("/{org_id}/eval_jobs/{job_id}", get(eval_jobs::get_eval_job).put(eval_jobs::update_eval_job).delete(eval_jobs::delete_eval_job));
        }
    }

    router = router
        .route("/{org_id}/service_versions", get(service_versions::list))
        .route(
            "/{org_id}/service_versions/deploys",
            get(service_versions::deploys),
        )
        .route(
            "/{org_id}/service_versions/verdicts",
            get(service_versions::verdicts),
        )
        .route(
            "/{org_id}/service_versions/_services",
            get(service_versions::services),
        )
        .route(
            "/{org_id}/service_versions/{version_key}",
            delete(service_versions::delete),
        )
        .route(
            "/{org_id}/service_identity/overrides",
            get(service_identity::overrides).put(service_identity::put_override),
        )
        .route(
            "/{org_id}/service_identity/overrides/{rule_key}",
            delete(service_identity::delete_override),
        )
        .route(
            "/{org_id}/service_identity/envs",
            get(service_identity::envs),
        )
        .route(
            "/{org_id}/service_identity/unresolved",
            get(service_identity::unresolved),
        )
        .route(
            "/{org_id}/service_identity/aliases",
            get(service_identity::list_aliases).post(service_identity::create_alias),
        )
        .route(
            "/{org_id}/service_identity/aliases/_bulk",
            post(service_identity::bulk_aliases),
        )
        .route(
            "/{org_id}/service_identity/aliases/_undo",
            post(service_identity::undo_aliases),
        )
        .route(
            "/{org_id}/service_identity/aliases/{alias_key}",
            put(service_identity::update_alias).delete(service_identity::delete_alias),
        );

    #[cfg(feature = "enterprise")]
    {
        router = fleet_routes(router)
            // Search jobs
            .route("/{org_id}/search_jobs", get(search::search_job::list_status))
            .route("/{org_id}/search_jobs/{job_id}", get(search::search_job::get_status).delete(search::search_job::delete_job))
            .route("/{org_id}/search_jobs/{job_id}/cancel", post(search::search_job::cancel_job))

            // Query manager
            .route("/{org_id}/query_manager/status", get(search::query_manager::query_status))
            .route("/{org_id}/query_manager/cancel", put(search::query_manager::cancel_query))

            // search inspector
            .route("/{org_id}/search/profile", get(search::search_inspector::get_search_profile))

            // Keys
            .route("/{org_id}/cipher_keys", get(keys::list).post(keys::save))
            .route("/{org_id}/cipher_keys/bulk", delete(keys::delete_bulk))
            .route("/{org_id}/cipher_keys/{key_name}", get(keys::get).put(keys::update).delete(keys::delete))

            // Secret store
            .route("/{org_id}/secrets", get(secret_store::list_secrets).post(secret_store::create_secret))
            .route("/{org_id}/secrets/backends", get(secret_store::list_backends).post(secret_store::create_backend))
            .route("/{org_id}/secrets/backends/{backend_id}", put(secret_store::update_backend).delete(secret_store::delete_backend))
            .route("/{org_id}/secrets/backends/{backend_id}/test", post(secret_store::test_backend))
            .route("/{org_id}/secrets/{secret_id}", get(secret_store::get_secret).put(secret_store::update_secret).delete(secret_store::delete_secret))

            .route("/{org_id}/organizations", get(organization::org::all_organizations))

            // Staff root sessions
            .route("/_meta/support_sessions", get(support_session::list).post(support_session::create))
            .route("/_meta/support_sessions/{id}", delete(support_session::end))
            .route("/_meta/support_sessions/{id}/approve", post(support_session::approve))
            .route("/_meta/support_sessions/{id}/start", post(support_session::start))

            // Rate limits
            .route("/{org_id}/ratelimit/api_modules", get(ratelimit::api_modules))
            .route("/{org_id}/ratelimit/module_list", get(ratelimit::list_module_ratelimit))
            .route("/{org_id}/ratelimit/role_list", get(ratelimit::list_role_ratelimit))
            .route("/{org_id}/ratelimit/update", put(ratelimit::update_ratelimit))

            .merge(ai_routes())

            // RE patterns
            .route("/{org_id}/re_patterns", get(re_pattern::list).post(re_pattern::save))
            .route("/{org_id}/re_patterns/{pattern_id}", get(re_pattern::get).put(re_pattern::update).delete(re_pattern::delete))
            .route("/{org_id}/re_patterns/built-in", get(re_pattern::get_built_in_patterns))
            .route("/{org_id}/re_patterns/test", post(re_pattern::test))
            .route("/{org_id}/re_patterns/bulk", delete(re_pattern::delete_bulk))

            // Domain management
            .route("/{org_id}/domain_management", get(domain_management::get_domain_management_config).put(domain_management::set_domain_management_config))

            // License
            .route("/license", get(license::get_license_info).post(license::store_license))
            .route("/license/refresh", post(license::refresh_license_limits))
            .route("/license/rotate_key", post(license::rotate_license_key))

            // Service streams
            .route("/{org_id}/service_streams", get(service_streams::list_services))
            .route("/{org_id}/service_streams/config/identity", get(service_streams::get_identity_config).put(service_streams::save_identity_config))
            .route("/{org_id}/storage",get(organization::storage::get).post(organization::storage::save).put(organization::storage::update));
        router = ai_chat_routes(router);
        // The licence can load after the router is built, so each handler checks the full gate.
        if get_o2_config().autoresolve.enabled {
            router = autoresolve_routes(router);
        }
    }

    // Synthetics — all routes gated behind ZO_SYNTHETICS_ENABLED. When off,
    // nothing is registered and every synthetics path 404s.
    if config::get_config().synthetics.enabled {
        router = router
            // Synthetics — CRUD + locations
            .route("/{org_id}/synthetics", get(synthetics::list_synthetics).post(synthetics::create_synthetic).delete(synthetics::delete_synthetics_bulk))
            .route("/{org_id}/synthetics/locations", get(synthetics::list_locations).post(synthetics::create_location))
            .route("/{org_id}/synthetics/agent-tokens", get(synthetics::list_agent_tokens).post(synthetics::create_agent_token))
            .route("/{org_id}/synthetics/agent-tokens/rotate", post(synthetics::rotate_agent_token))
            .route("/{org_id}/synthetics/agent-tokens/{name}", patch(synthetics::set_agent_token_enabled))
            .route("/{org_id}/synthetics/locations/{id}", get(synthetics::get_location).put(synthetics::update_location).delete(synthetics::delete_location))
            .route("/{org_id}/synthetics/variables", get(synthetics::list_synthetics_variables).post(synthetics::create_synthetics_variable))
            .route("/{org_id}/synthetics/variables/{id}", put(synthetics::update_synthetics_variable).delete(synthetics::delete_synthetics_variable))
            .route("/{org_id}/synthetics/variables/{id}/split", post(synthetics::split_synthetics_variable))
            .route("/{org_id}/synthetics/environments", get(synthetics::list_synthetics_environments).post(synthetics::create_synthetics_environment))
            .route("/{org_id}/synthetics/environments/_resync", post(synthetics::resync_synthetics_environments))
            .route("/{org_id}/synthetics/environments/{env}", put(synthetics::update_synthetics_environment).delete(synthetics::delete_synthetics_environment))
            .route("/{org_id}/synthetics/environments/{env}/duplicate", post(synthetics::duplicate_synthetics_environment))
            .route("/{org_id}/synthetics/environments/{env}/variables", get(synthetics::list_synthetics_environment_variables).post(synthetics::create_synthetics_environment_variable))
            .route("/{org_id}/synthetics/environments/{env}/variables/{id}", put(synthetics::update_synthetics_environment_variable).delete(synthetics::delete_synthetics_environment_variable))
            .route("/{org_id}/synthetics/environments/{env}/variables/{id}/promote", post(synthetics::promote_environment_variable))
            .route("/{org_id}/synthetics/{id}", get(synthetics::get_synthetic).put(synthetics::update_synthetic).delete(synthetics::delete_synthetic))
            .route("/{org_id}/synthetics/{id}/resolved-variables", get(synthetics::get_synthetic_resolved_variables))
            .route("/{org_id}/synthetics/{id}/variables/{name}/promote", post(synthetics::promote_synthetic_variable))
            .route("/{org_id}/synthetics/{id}/run", post(synthetics::run_synthetic_now))
            .route("/{org_id}/synthetics/{id}/referenced-by", get(synthetics::get_referenced_by))
            .route("/{org_id}/synthetics/{id}/enable", put(synthetics::set_synthetic_enabled))
            .route("/{org_id}/synthetics/{id}/artifact", get(synthetics::get_artifact))
            .route("/{org_id}/synthetics/{id}/artifacts/presign", post(synthetics::presign_artifacts))
            .route("/{org_id}/synthetics/{id}/runs", get(synthetics::list_runs))
            .route("/{org_id}/synthetics/{id}/runs/{run_id}", get(synthetics::get_run_detail))
            // Synthetics — folder move (v2 prefix to match the shared MoveAcrossFolders utility)
            .route("/v2/{org_id}/synthetics/move", patch(synthetics::move_synthetics))
            // Synthetics — job API (org-scoped path; authenticated via the
            // o2syn_ token, whose org must match {org_id} in the path)
            .route("/{org_id}/synthetics/jobs/resolve", post(synthetics::job_resolve))
            .route("/{org_id}/synthetics/jobs/ack", post(synthetics::job_ack))
            .route(
                "/{org_id}/synthetics/jobs/artifact-urls",
                post(synthetics::job_artifact_urls),
            )
            .route("/{org_id}/synthetics/jobs/upload", post(synthetics::job_upload));

        // Status pages — authenticated admin CRUD (the public read plane lives
        // in basic_routes, not here). Ships with synthetics, no separate
        // toggle. RBAC is enforced by the OpenFGA route-permission middleware
        // (resource "status_page"); the per-mapped-check folder-authz is
        // in-handler (R-1).
        router = router
            .route(
                "/{org_id}/status_pages",
                get(status_pages::admin::list_pages).post(status_pages::admin::create_page),
            )
            .route(
                "/{org_id}/status_pages/{id}",
                get(status_pages::admin::get_page)
                    .put(status_pages::admin::update_page)
                    .delete(status_pages::admin::delete_page),
            )
            .route(
                "/{org_id}/status_pages/{id}/components",
                put(status_pages::admin::set_components),
            )
            .route(
                "/{org_id}/status_pages/{id}/rotate_slug",
                post(status_pages::admin::rotate_slug),
            )
            .route(
                "/{org_id}/status_pages/{id}/preview",
                get(status_pages::admin::preview),
            )
            .route(
                "/{org_id}/status_pages/{id}/notices",
                get(status_pages::admin::list_page_notices)
                    .post(status_pages::admin::create_notice),
            )
            .route(
                "/{org_id}/status_pages/notices/{nid}",
                put(status_pages::admin::update_notice).delete(status_pages::admin::delete_notice),
            )
            .route(
                "/{org_id}/status_pages/notices/{nid}/updates",
                get(status_pages::admin::list_notice_updates)
                    .post(status_pages::admin::add_notice_update),
            )
            .route(
                "/{org_id}/status_pages/notices/{nid}/mark_false_positive",
                post(status_pages::admin::mark_false_positive)
                    .delete(status_pages::admin::undo_false_positive),
            )
            .route(
                "/{org_id}/status_pages/{id}/domains",
                get(status_pages::admin::list_domains).post(status_pages::admin::create_domain),
            )
            .route(
                "/{org_id}/status_pages/domains/{did}",
                delete(status_pages::admin::delete_domain),
            )
            .route(
                "/{org_id}/status_pages/domains/{did}/verify",
                post(status_pages::admin::verify_domain),
            )
            .route(
                "/{org_id}/status_pages/domains/{did}/check",
                post(status_pages::admin::check_domain),
            )
            .route(
                "/{org_id}/status_pages/domains/release_shadowed",
                post(status_pages::admin::release_shadowed),
            )
            .route(
                "/{org_id}/status_pages/domains/installation",
                get(status_pages::admin::installation_status),
            )
            .route(
                "/{org_id}/status_pages/domains/installation/check",
                post(status_pages::admin::installation_check),
            )
            .route(
                "/{org_id}/status_pages/domains/installation/reset_key_check",
                post(status_pages::admin::installation_reset_key_check),
            )
            .route(
                "/{org_id}/status_pages/domains/installation/recheck_epoch",
                post(status_pages::admin::installation_recheck_epoch),
            );

        // The private-VPC-agent path, and the only part of synthetics that
        // is enterprise. Not registered at all in an OSS build, so these
        // 404 rather than 403 — the endpoints do not exist there.
        //
        // `lease` is the whole of the job API that is gated: a Lambda probe
        // calls `resolve` and `ack` and is handed its work by the
        // dispatcher, which leases in-process. Only a long-running agent
        // inside a customer VPC pulls work by leasing.
        #[cfg(feature = "enterprise")]
        {
            router = router
                .route(
                    "/{org_id}/synthetics/jobs/lease",
                    post(synthetics::job_lease),
                )
                .route(
                    "/{org_id}/synthetics/agent-setup",
                    get(synthetics::agent_setup),
                )
                .route(
                    "/{org_id}/synthetics/agent/register",
                    post(synthetics::agent_register),
                )
                .route(
                    "/{org_id}/synthetics/agent/heartbeat",
                    post(synthetics::agent_heartbeat),
                );
        }
    }

    #[cfg(feature = "enterprise")]
    if get_o2_config().oncall.enabled {
        router = oncall_routes(router);
    }

    #[cfg(feature = "cloud")]
    {
        router = router
            // Without ROUTE_PERMISSIONS rows in o2-enterprise, these 403 for non-root users.
            .route(
                "/{org_id}/alerts/destinations/slack/oauth/start",
                post(alerts::slack_oauth::start),
            )
            .route(
                "/{org_id}/alerts/destinations/slack/oauth/exchange",
                post(alerts::slack_oauth::exchange),
            )
            .route(
                "/{org_id}/invites",
                get(organization::org::get_org_invites)
                    .post(organization::org::generate_org_invite),
            )
            .route(
                "/{org_id}/invites/{token}",
                delete(organization::org::delete_org_invite),
            )
            .route(
                "/{org_id}/member_subscription/{invite_token}",
                put(organization::org::accept_org_invite),
            )
            .route(
                "/{org_id}/billings/hosted_subscription_url",
                get(cloud::billings::create_checkout_session),
            )
            .route(
                "/{org_id}/billings/checkout_session_detail",
                get(cloud::billings::process_session_detail),
            )
            .route(
                "/{org_id}/billings/list_subscription",
                get(cloud::billings::list_subscription),
            )
            .route(
                "/{org_id}/billings/invoices",
                get(cloud::billings::list_invoices),
            )
            .route(
                "/{org_id}/billings/unsubscribe",
                get(cloud::billings::unsubscribe),
            )
            .route(
                "/{org_id}/billings/billing_portal",
                get(cloud::billings::create_billing_portal_session),
            )
            .route("/{org_id}/ai/usage", get(cloud::billings::get_ai_usage))
            // Pool-generic limit route. Replaced `/ai/usage_limit`, which was
            // removed with it: one route, one ROUTE_PERMISSIONS entry, and no
            // endpoint left that resolve_permission cannot authorize.
            .route(
                "/{org_id}/quota/{pool}/usage_limit",
                put(organization::org::set_quota_usage_limit),
            )
            .route(
                "/{org_id}/quota/{feature}/paid_overage",
                get(organization::org::get_paid_overage_status)
                    .put(organization::org::set_paid_overage_status),
            )
            .route(
                "/{org_id}/billings/data_usage/{usage_date}",
                get(cloud::org_usage::get_org_usage),
            )
            .route(
                "/{org_id}/billings/new_user_attribution",
                post(cloud::marketing::handle_new_attribution_event),
            )
            .route(
                "/{org_id}/organizations",
                delete(organization::org::initiate_org_deletion),
            )
            .route("/{org_id}/all_users", get(users::all_users))
            .route(
                "/{org_id}/extend_trial_period",
                put(organization::org::extend_trial_period),
            )
            .route(
                "/{org_id}/external_contract",
                post(organization::org::create_external_contract)
                    .put(organization::org::extend_external_contract),
            )
            .route(
                "/{org_id}/external_contract/{target_org_id}",
                delete(organization::org::revoke_external_contract),
            )
            .route(
                "/{org_id}/contracts/{target_org_id}/sync",
                post(organization::org::sync_org_contract),
            )
            .route(
                "/{org_id}/contracts/status",
                get(organization::org::get_contract_sync_status),
            )
            .route(
                "/{org_id}/contracts/{target_org_id}/invoices",
                get(organization::org::list_org_contract_invoices),
            )
            .route(
                "/{org_id}/contracts/{target_org_id}/invoices/{invoice_id}/resend",
                post(organization::org::resend_org_contract_invoice),
            )
            .route(
                "/{org_id}/aws-marketplace/link-subscription",
                post(cloud::aws_marketplace::link_subscription),
            )
            .route(
                "/{org_id}/aws-marketplace/activation-status",
                get(cloud::aws_marketplace::activation_status),
            )
            .route(
                "/{org_id}/azure-marketplace/link-subscription",
                post(cloud::azure_marketplace::link_subscription),
            )
            .route(
                "/{org_id}/enable_org_storage",
                put(organization::org::enable_org_storage),
            )
            .route(
                "/{org_id}/billing_group/invites",
                get(billing_group::list_invites).post(billing_group::invite),
            )
            .route(
                "/{org_id}/billing_group/invites/{token}/accept",
                post(billing_group::accept),
            )
            .route(
                "/{org_id}/billing_group/invites/{token}/reject",
                delete(billing_group::reject),
            )
            .route(
                "/{org_id}/billing_group/membership",
                get(billing_group::check_membership).delete(billing_group::leave_group),
            )
            .route("/{org_id}/billing_group/members", get(billing_group::check_members))
            .route(
                "/{org_id}/settings/domains",
                get(org_domains::get_linked_domain).post(org_domains::link_domain)
            )
            .route("/{org_id}/settings/domains/requests",post(org_domains::raise_request).get(org_domains::list_requests))
            .route("/{org_id}/settings/domain/request/{id}/approve",post(org_domains::approve_request))
            .route("/{org_id}/settings/domain/request/{id}/reject",post(org_domains::reject_request))
            .route("/{org_id}/settings/domains/{domain}",delete(org_domains::delete_linked_domain))
            .route(
                "/{org_id}/settings/domains/verify/{domain}",
                post(org_domains::verify_domain),
            )
            .route(
                "/{org_id}/billing_group/members/{member_org_id}",
                delete(billing_group::remove_member),
            );
    }

    router
}

fn with_service_layers(router: Router) -> Router {
    let cfg = get_config();

    #[cfg(feature = "enterprise")]
    let server = format!(
        "{}-{}",
        get_o2_config().super_cluster.region,
        cfg.common.instance_name_short
    );
    #[cfg(not(feature = "enterprise"))]
    let server = cfg.common.instance_name_short.to_string();

    // Snappy preprocessing sits outside RequestDecompressionLayer, which rejects snappy with 415.
    router
        // Innermost, so auth and the org block answer first; both decoders are lazy, so no body
        // has been read yet when a tripped breaker refuses the write.
        .layer(middleware::from_fn(memory_breaker_middleware))
        .layer(middleware::from_fn(blocked_orgs_middleware))
        .layer(middleware::from_fn(assistant_approval_middleware))
        // Inside auth for the email it resolves, and inside audit so its 403s are on record.
        .layer(middleware::from_fn(password_policy_middleware))
        .layer(middleware::from_fn(audit_middleware))
        .layer(middleware::from_fn(auth_middleware))
        .layer(RequestDecompressionLayer::new())
        .layer(middleware::from_fn(ingest_rejections_middleware))
        .layer(middleware::from_fn(
            decompression::preprocess_encoding_middleware,
        ))
        .layer(middleware::from_fn(move |request: Request, next: Next| {
            let server = server.clone();
            async move {
                let mut response = next.run(request).await;
                response.headers_mut().insert(
                    header::HeaderName::from_static("x-api-node"),
                    header::HeaderValue::from_str(&server)
                        .unwrap_or_else(|_| header::HeaderValue::from_static("")),
                );
                response
            }
        }))
}

/// Mounted on router nodes as well, so MCP's loopback tool calls go through the router's routing.
fn mcp_routes() -> Router {
    Router::new().route(
        "/{org_id}/mcp",
        get(mcp::handle_mcp_get)
            .post(mcp::handle_mcp_post)
            .delete(mcp::handle_mcp_delete),
    )
}

/// The assistant's toolset and memory routes.
#[cfg(feature = "enterprise")]
#[rustfmt::skip]
fn ai_routes() -> Router {
    Router::new()
        .route("/{org_id}/ai/toolsets", get(ai::toolsets::list).post(ai::toolsets::create))
        .route("/{org_id}/ai/toolsets/_discover", post(ai::toolsets::discover))
        .route("/{org_id}/ai/toolsets/_resync", post(ai::toolsets::resync))
        .route("/{org_id}/ai/toolsets/prebuilt", get(ai::toolsets::prebuilt))
        .route("/{org_id}/ai/toolsets/_list", get(ai::toolsets::list_for_agent))
        .route("/{org_id}/ai/toolsets/{id}", get(ai::toolsets::get).put(ai::toolsets::update).patch(ai::toolsets::patch).delete(ai::toolsets::delete))
        .route("/{org_id}/ai/toolsets/{id}/test", post(ai::toolsets::test))
        .route("/{org_id}/ai/toolsets/oauth/redirect_uri", get(ai::toolsets::oauth_redirect_uri))
        .route("/{org_id}/ai/toolsets/shared_apps", get(ai::toolsets::shared_apps))
        .route("/{org_id}/ai/toolsets/shared_apps/available", get(ai::toolsets::available_shared_apps))
        .route("/{org_id}/ai/toolsets/shared_apps/{preset_id}", put(ai::toolsets::save_shared_app).delete(ai::toolsets::delete_shared_app))
        .route("/{org_id}/ai/toolsets/shared_apps_settings", put(ai::toolsets::shared_apps_settings))
        .route("/{org_id}/ai/toolsets/{id}/oauth/start", post(ai::toolsets::oauth_start))
        .route("/{org_id}/ai/toolsets/{id}/oauth/exchange", post(ai::toolsets::oauth_exchange))
        .route("/{org_id}/ai/toolsets/{id}/oauth/disconnect", post(ai::toolsets::oauth_disconnect))
        .route("/{org_id}/ai/toolsets/{id}/memory", get(ai::memory::get_toolset_memory).put(ai::memory::update_toolset_memory))
        .route("/{org_id}/ai/toolsets/{id}/memory/revisions", get(ai::memory::list_toolset_memory_revisions))
        .route("/{org_id}/ai/toolsets/{id}/memory/revisions/{rev_id}", get(ai::memory::get_toolset_memory_revision))
        .route("/{org_id}/ai/toolsets/{id}/memory/revisions/{rev_id}/accept", post(ai::memory::accept_toolset_memory_revision))
        .route("/{org_id}/ai/toolsets/{id}/memory/revisions/{rev_id}/discard", post(ai::memory::discard_toolset_memory_revision))
        .route("/{org_id}/ai/toolsets/{id}/memory/revert", post(ai::memory::revert_toolset_memory))
        .route("/{org_id}/ai/memory/org", get(ai::memory::get_org_memory).put(ai::memory::update_org_memory))
        .route("/{org_id}/ai/memory/org/revisions", get(ai::memory::list_org_memory_revisions))
        .route("/{org_id}/ai/memory/org/revisions/{id}", get(ai::memory::get_org_memory_revision))
        .route("/{org_id}/ai/memory/org/revisions/{id}/accept", post(ai::memory::accept_org_memory_revision))
        .route("/{org_id}/ai/memory/org/revisions/{id}/discard", post(ai::memory::discard_org_memory_revision))
        .route("/{org_id}/ai/memory/org/revert", post(ai::memory::revert_org_memory))
        .route("/{org_id}/ai/memory/_resync", post(ai::memory::resync_memory))
        .route("/{org_id}/ai/memory/pending", get(ai::memory::list_pending_memory_edits))
        .route("/{org_id}/ai/memory/pending/accept", post(ai::memory::accept_pending_memory_edits))
        .route("/{org_id}/ai/memory/pending/discard", post(ai::memory::discard_pending_memory_edits))
        .route("/{org_id}/ai/memory/me", get(ai::memory::get_my_memory).put(ai::memory::update_my_memory).delete(ai::memory::delete_my_memory))
        .route("/{org_id}/ai/memory/me/revisions", get(ai::memory::list_my_memory_revisions))
        .route("/{org_id}/ai/memory/me/revisions/{id}", get(ai::memory::get_my_memory_revision))
        .route("/{org_id}/ai/memory/me/revert", post(ai::memory::revert_my_memory))
        .route("/v2/{org_id}/ai/memory/agent_edits", post(ai::memory::agent_edits))
        .route("/v2/{org_id}/ai/toolsets/evaluate", post(ai::toolset_calls::evaluate))
}

/// Registered in both builds so OSS answers the handlers' 403 enterprise-only stub, not a 404.
#[rustfmt::skip]
fn service_streams_routes() -> Router {
    Router::new()
        .route("/{org_id}/service_streams/_analytics", get(service_streams::get_dimension_analytics))
        .route("/{org_id}/service_streams/_correlate", post(service_streams::correlate_streams))
        .route("/{org_id}/service_streams/_reset", delete(service_streams::reset_services))
}

/// The AI Factory settings document and dashboard definitions; both builds mount them so OSS answers 403, not 404.
#[rustfmt::skip]
fn ai_factory_settings_routes() -> Router {
    Router::new()
        .route(
            "/{org_id}/ai_factory/settings",
            get(ai_factory::settings::get_ai_factory_settings).put(ai_factory::settings::put_ai_factory_settings),
        )
        .route("/{org_id}/ai_factory/dashboards/{name}", get(ai_factory::dashboards::get_ai_factory_dashboard))
}

/// Both builds mount them so an OSS build answers 403, not 404.
#[rustfmt::skip]
fn telemetry_advisor_routes() -> Router {
    use openobserve_api_management::request::telemetry_advisor;
    Router::new()
        .route(
            "/{org_id}/advisor/config",
            get(telemetry_advisor::get_advisor_config).put(telemetry_advisor::update_advisor_config),
        )
        .route("/{org_id}/advisor/run", post(telemetry_advisor::run_advisor))
        .route("/{org_id}/advisor/summary", get(telemetry_advisor::get_advisor_summary))
        .route("/{org_id}/advisor/findings", get(telemetry_advisor::list_advisor_findings))
        .route("/{org_id}/advisor/streams", get(telemetry_advisor::list_advisor_streams))
        .route(
            "/{org_id}/advisor/streams/{stream_type}/{stream_name}/usage",
            get(telemetry_advisor::get_advisor_stream_usage),
        )
        .route(
            "/{org_id}/advisor/streams/{stream_type}/{stream_name}/fields",
            get(telemetry_advisor::list_advisor_stream_fields),
        )
        .route(
            "/{org_id}/advisor/streams/{stream_type}/{stream_name}/value-fields",
            get(telemetry_advisor::list_advisor_value_fields),
        )
        .route(
            "/{org_id}/advisor/streams/{stream_type}/{stream_name}/patterns",
            get(telemetry_advisor::list_advisor_log_patterns),
        )
        .route(
            "/{org_id}/advisor/streams/{stream_type}/{stream_name}/label-merge",
            get(telemetry_advisor::get_advisor_label_merge),
        )
        .route(
            "/{org_id}/advisor/streams/{stream_type}/{stream_name}/analyse",
            post(telemetry_advisor::analyse_advisor_stream),
        )
        .route(
            "/{org_id}/advisor/ignores",
            get(telemetry_advisor::list_advisor_ignores).post(telemetry_advisor::ignore_advisor_finding),
        )
        .route("/{org_id}/advisor/ignores/{ignore_id}", delete(telemetry_advisor::restore_advisor_finding))
        .route(
            "/{org_id}/advisor/rules",
            get(telemetry_advisor::list_advisor_rules).post(telemetry_advisor::track_advisor_rule),
        )
        .route("/{org_id}/advisor/rules/preview", post(telemetry_advisor::preview_advisor_rule))
        .route("/{org_id}/advisor/rules/fleet-targets", get(telemetry_advisor::list_advisor_fleet_targets))
        .route("/{org_id}/advisor/rules/fleet-diff", post(telemetry_advisor::diff_advisor_fleet_edit))
        .route("/{org_id}/advisor/rules/apply", post(telemetry_advisor::apply_advisor_rule))
        .route("/{org_id}/advisor/rules/{rule_id}", delete(telemetry_advisor::stop_tracking_advisor_rule))
        .route("/{org_id}/advisor/rules/{rule_id}/effect", get(telemetry_advisor::get_advisor_rule_effect))
}

/// Security case, triage and detection tuning routes.
#[cfg(feature = "enterprise")]
#[rustfmt::skip]
fn security_case_routes() -> Router {
    Router::new()
        .route("/{org_id}/security/cases", post(security::cases::promote_to_case))
        .route("/{org_id}/security/cases/by_alert", get(security::cases::lookup_cases))
        .route("/{org_id}/security/cases/stats", get(security::cases::case_stats))
        .route("/{org_id}/security/cases/settings", get(security::cases::get_case_settings).put(security::cases::update_case_settings))
        .route("/{org_id}/security/cases/{case_id}/escalate", post(security::cases::escalate_case))
        // Queue work across every page: search is a read, bulk and merge are triage
        .route("/{org_id}/security/cases/search", get(security::triage::search_cases))
        .route("/{org_id}/security/cases/bulk", post(security::triage::bulk_update))
        .route("/{org_id}/security/cases/merge", post(security::triage::merge_cases))
        .route("/{org_id}/security/assignees", get(security::triage::list_assignees))
        // Tuning applied when detections run: reads GET, writes author POST, removals admin DELETE
        .route("/{org_id}/security/detections/{alert_id}/exceptions", get(security::tuning::list_exceptions).post(security::tuning::create_exception))
        .route("/{org_id}/security/detections/{alert_id}/exceptions/{exception_id}", put(security::tuning::update_exception).delete(security::tuning::delete_exception))
        .route("/{org_id}/security/allowlists", get(security::tuning::list_allowlists))
        .route("/{org_id}/security/allowlists/{list_id}", put(security::tuning::put_allowlist).delete(security::tuning::delete_allowlist))
        .route("/{org_id}/security/suppressions", get(security::tuning::list_suppressions).post(security::tuning::create_suppression))
        .route("/{org_id}/security/suppressions/{suppression_id}", delete(security::tuning::delete_suppression))
}

/// Routes that read customer data through search; the licence gate answers 429 while search is blocked.
#[rustfmt::skip]
fn search_routes() -> Router {
    #[cfg(feature = "enterprise")]
    let llm_eval = get_o2_config().llm_eval_config.enabled;
    #[cfg(not(feature = "enterprise"))]
    let llm_eval = false;
    search_routes_with(llm_eval)
}

#[rustfmt::skip]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
fn search_routes_with(llm_eval: bool) -> Router {
    let stream_routes = Router::new()
        .route("/{org_id}/{stream_name}/traces/{trace_id}/details", get(traces::details::get_trace_details));
    let stream_routes = with_secrets_stream_aliases(stream_routes, &SECRETS_SEARCH_SUFFIXES);
    let router = stream_routes
        .route("/{org_id}/_search_multi_stream", post(search::multi_streams::search_multi_stream))
        .route("/{org_id}/prometheus/api/v1/label/{label_name}/values", get(promql::label_values))
        .route("/v2/{org_id}/downtimes/resources", post(downtimes::downtime_resources))
        .route("/v2/{org_id}/downtimes/values", post(downtimes::downtime_values))
        // A manual trigger of an anomaly alert runs detection now, and a retrain trains now.
        .route("/v2/{org_id}/alerts/{alert_id}/trigger", patch(alerts::trigger_alert))
        .route("/v2/{org_id}/alerts/evaluate", post(alerts::evaluate::evaluate_alert))
        .route("/v2/{org_id}/alerts/{alert_id}/retrain", patch(alerts::retrain_alert))

        // Both builds register these so OSS answers 403, not 404; OFGA keys on this path segment.
        .route("/{org_id}/db_monitoring/databases", get(db_monitoring::handler::get_dbm_databases))
        .route("/{org_id}/db_monitoring/queries", get(db_monitoring::handler::get_dbm_queries))
        .route("/{org_id}/db_monitoring/query/history", get(db_monitoring::handler::get_dbm_query_history))
        .route("/{org_id}/db_monitoring/query/endpoints", get(db_monitoring::handler::get_dbm_query_endpoints))
        .route("/{org_id}/db_monitoring/samples", get(db_monitoring::handler::get_dbm_samples))
        .route("/{org_id}/db_monitoring/deadlocks", get(db_monitoring::handler::get_dbm_deadlocks))
        .route("/{org_id}/db_monitoring/blocking", get(db_monitoring::handler::get_dbm_blocking))
        .route("/{org_id}/db_monitoring/activity", get(db_monitoring::handler::get_dbm_activity))
        // plans and server_metrics are superseded by query/insights; kept for compatibility
        .route("/{org_id}/db_monitoring/query/insights", get(db_monitoring::handler::get_dbm_query_insights))
        .route("/{org_id}/db_monitoring/query/plans", get(db_monitoring::handler::get_dbm_query_plans))
        .route("/{org_id}/db_monitoring/query/server_metrics", get(db_monitoring::handler::get_dbm_query_server_metrics))
        .route("/{org_id}/db_monitoring/server_queries", get(db_monitoring::handler::get_dbm_server_queries))
        .route("/{org_id}/db_monitoring/server_samples", get(db_monitoring::handler::get_dbm_server_samples))
        .route("/{org_id}/db_monitoring/table_health", get(db_monitoring::handler::get_dbm_table_health))
        .route("/{org_id}/db_monitoring/instances", get(db_monitoring::handler::get_dbm_instances))
        .route(
            "/{org_id}/db_monitoring/instance_metrics",
            get(db_monitoring::handler::get_dbm_instance_metrics),
        )
        .route("/{org_id}/db_monitoring/badges", get(db_monitoring::handler::get_dbm_badges))
        .route("/{org_id}/ai_factory/overview", get(ai_factory::handler::get_overview))
        .route("/{org_id}/ai_factory/attribution", get(ai_factory::handler::get_attribution))
        .route("/{org_id}/ai_factory/racks", get(ai_factory::handler::get_racks))
        .route("/{org_id}/ai_factory/racks/{rack}", get(ai_factory::handler::get_rack))
        .route("/{org_id}/ai_factory/hosts/{hostname}", get(ai_factory::handler::get_host))
        .route("/{org_id}/ai_factory/gpus/{uuid}", get(ai_factory::handler::get_gpu))
        .route("/{org_id}/ai_factory/workloads", get(ai_factory::handler::get_workloads))
        .route("/{org_id}/ai_factory/workloads/{workload_id}", get(ai_factory::handler::get_workload))
        .route("/{org_id}/ai_factory/tenants", get(ai_factory::handler::get_tenants))
        .route("/{org_id}/ai_factory/tenants/{tenant_id}", get(ai_factory::handler::get_tenant))
        .route("/{org_id}/ai_factory/incidents/{incident_id}/impact", get(ai_factory::handler::get_incident_impact))
        .route("/{org_id}/service_versions/compare", post(service_versions::compare));
    #[cfg(feature = "enterprise")]
    let router = {
        let router = router
            .route("/{org_id}/anomaly_detection/{config_id}/train", post(anomaly_detection::train_model))
            .route("/{org_id}/anomaly_detection/{config_id}/detect", post(anomaly_detection::detect_anomalies))
            .route("/{org_id}/search_jobs", post(search::search_job::submit_job))
            .route("/{org_id}/search_jobs/{job_id}/result", get(search::search_job::get_job_result))
            .route("/{org_id}/search_jobs/{job_id}/retry", post(search::search_job::retry_job))
            .route("/{org_id}/traces/service_graph/topology/current", get(traces::get_current_topology))
            .route("/{org_id}/traces/service_graph/edge/history", get(traces::get_edge_history))
            .route("/{org_id}/traces/agent_signals", get(traces::get_agent_signals))
            .route("/{org_id}/traces/agent_signals/compare", post(traces::compare_agent_versions))
            .route("/{org_id}/streams/{stream_name}/patterns/extract", post(patterns::extract_patterns));
        if llm_eval {
            router
                .route("/{org_id}/annotation_queues/{queue_id}/items", post(annotation_queues::enqueue_annotation_queue_item))
                .route("/{org_id}/annotation_queues/{queue_id}/items/{queue_item_id}", get(annotation_queues::get_annotation_queue_item))
                .route("/{org_id}/annotation_queues/{queue_id}/items/{queue_item_id}/reviews", get(annotation_queues::list_annotation_queue_item_reviews))
                .route("/{org_id}/annotation_queues/{queue_id}/items/{queue_item_id}/push_to_dataset", post(datasets::push_annotation_queue_item_to_dataset))
                .route("/{org_id}/datasets/{dataset_id}/items", post(datasets::push_dataset_item))
                .route("/{org_id}/experiments/compare", get(experiments::compare_experiments))
                .route("/{org_id}/experiments/{experiment_id}", get(experiments::get_experiment))
                .route("/{org_id}/experiments/{experiment_id}/rows", get(experiments::list_experiment_result_rows))
                .route("/{org_id}/experiments/{experiment_id}/rows/{row_id}", get(experiments::get_experiment_row))
                .route("/{org_id}/discovery", get(discovery::list_discovery_items))
                .route("/{org_id}/tasks/{entity_id}/stats", get(remote_tasks::get_remote_task_stats))
                .route("/{org_id}/eval_jobs/{job_id}/manual_eval", post(eval_jobs::manual_eval_job))
        } else {
            router
        }
    };
    // A route layer, not a layer: it must not reach the ungated methods merged onto the same paths.
    #[cfg(feature = "enterprise")]
    let router = router.route_layer(middleware::from_fn(search_license_middleware));
    router
}

pub fn service_routes() -> Router {
    with_service_layers(service_route_table())
}

/// Downtimes routes; the literal segments stay before the {downtime_id} catch-all.
#[rustfmt::skip]
pub fn downtime_routes() -> Router {
    Router::new()
        .route("/v2/{org_id}/downtimes", get(downtimes::list_downtimes).post(downtimes::create_downtime))
        .route("/v2/{org_id}/downtimes/preview", post(downtimes::preview_downtime))
        .route("/v2/{org_id}/downtimes/move", patch(downtimes::move_downtimes))
        .route("/v2/{org_id}/downtimes/{downtime_id}", get(downtimes::get_downtime).put(downtimes::update_downtime).delete(downtimes::delete_downtime))
        .route("/v2/{org_id}/downtimes/{downtime_id}/cancel", post(downtimes::cancel_downtime))
        .route("/v2/{org_id}/downtimes/{downtime_id}/extend", post(downtimes::extend_downtime))
        .route("/v2/{org_id}/downtimes/{downtime_id}/test", post(downtimes::test_downtime))
}

/// Dashboard report routes, v1 by name and v2 by id.
#[rustfmt::skip]
fn report_routes() -> Router {
    Router::new()
        .route("/{org_id}/reports", get(dashboards::reports::list_reports).post(dashboards::reports::create_report))
        .route("/{org_id}/reports/{name}", get(dashboards::reports::get_report).put(dashboards::reports::update_report).delete(dashboards::reports::delete_report))
        .route("/{org_id}/reports/bulk", delete(dashboards::reports::delete_report_bulk))
        .route("/{org_id}/reports/{name}/enable", put(dashboards::reports::enable_report))
        .route("/{org_id}/reports/{name}/trigger", put(dashboards::reports::trigger_report))
        // /bulk, /move and /history must precede /{report_id} to avoid route conflicts
        .route("/v2/{org_id}/reports", get(dashboards::reports::list_reports_v2).post(dashboards::reports::create_report_v2))
        .route("/v2/{org_id}/reports/bulk", delete(dashboards::reports::delete_report_bulk_v2))
        .route("/v2/{org_id}/reports/move", patch(dashboards::reports::move_reports))
        .route("/v2/{org_id}/reports/history", get(dashboards::reports_history::get_report_history))
        .route("/v2/{org_id}/reports/{report_id}", get(dashboards::reports::get_report_v2).put(dashboards::reports::update_report_v2).delete(dashboards::reports::delete_report_v2))
        .route("/v2/{org_id}/reports/{report_id}/enable", patch(dashboards::reports::enable_report_v2))
        .route("/v2/{org_id}/reports/{report_id}/trigger", put(dashboards::reports::trigger_report_v2))
}

/// On-call management routes; the caller mounts them only when on-call is enabled.
#[cfg(feature = "enterprise")]
fn oncall_routes(router: Router) -> Router {
    router
        .route(
            "/{org_id}/oncall/teams",
            get(oncall::list_teams).post(oncall::create_team),
        )
        // A literal, so axum routes it here rather than to `/teams/{team_id}`.
        .route(
            "/{org_id}/oncall/teams/context",
            get(oncall::list_team_context),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}",
            get(oncall::get_team)
                .put(oncall::update_team)
                .delete(oncall::delete_team),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/members",
            get(oncall::list_members)
                .post(oncall::add_member)
                .delete(oncall::remove_member),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/delete-blocker",
            get(oncall::get_team_delete_blocker),
        )
        .route(
            "/{org_id}/oncall/leave-impact",
            get(oncall::get_leave_impact),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/schedule",
            get(oncall::get_schedule).put(oncall::set_schedule),
        )
        .route(
            "/{org_id}/oncall/schedule-presets",
            get(oncall::list_schedule_presets),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/schedule/from-preset",
            post(oncall::apply_schedule_preset),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/on-call",
            get(oncall::who_is_on_call),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/overrides",
            get(oncall::list_overrides).post(oncall::create_override),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/overrides/{override_id}",
            delete(oncall::delete_override),
        )
        // Org-scoped, not hung off a team: somebody on two teams is away from both.
        .route(
            "/{org_id}/oncall/unavailability",
            get(oncall::list_unavailability).post(oncall::create_unavailability),
        )
        .route(
            "/{org_id}/oncall/unavailability/{unavailability_id}",
            delete(oncall::delete_unavailability),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/resolved-schedule",
            get(oncall::get_resolved_schedule),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/resolved-schedule/preview",
            post(oncall::preview_resolved_schedule),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/policy",
            get(oncall::get_policy).put(oncall::set_policy),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/channel",
            get(oncall::get_team_channel).put(oncall::set_team_channel),
        )
        // RO-6: one plain test message in the team's Slack channel; on-call PUT (RB-2).
        .route(
            "/{org_id}/oncall/teams/{team_id}/slack/test",
            post(oncall::test_team_slack_channel),
        )
        // Derived on every read, never stored: a saved list argues with the config beside it.
        .route(
            "/{org_id}/oncall/teams/{team_id}/reachability",
            get(oncall::get_team_reachability),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/config-risks",
            get(oncall::list_team_config_risks),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/overview",
            get(oncall::get_team_overview),
        )
        .route(
            "/{org_id}/oncall/teams/{team_id}/load",
            get(oncall::get_team_load),
        )
        // A dry run: must stay free of side effects, `test-page` is what actually delivers.
        .route(
            "/{org_id}/oncall/teams/{team_id}/escalation-preview",
            get(oncall::get_escalation_preview),
        )
        .route("/{org_id}/oncall/responses", get(oncall::list_responses))
        .route(
            "/{org_id}/oncall/responses/{response_id}",
            get(oncall::get_response),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/resolve",
            post(oncall::resolve_response),
        )
        .route(
            "/{org_id}/oncall/ownership",
            get(oncall::list_ownership_rules).post(oncall::create_ownership_rule),
        )
        // A sibling of the list: the counts cost a grouped read the routing path must not pay.
        .route(
            "/{org_id}/oncall/ownership/stats",
            get(oncall::list_ownership_rule_stats),
        )
        .route(
            "/{org_id}/oncall/ownership/{rule_id}",
            put(oncall::update_ownership_rule).delete(oncall::delete_ownership_rule),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/notes",
            post(oncall::add_note),
        )
        .route(
            "/{org_id}/oncall/incidents/{incident_id}/responses",
            get(oncall::list_responses_for_incident),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/escalation",
            get(oncall::get_escalation_progress),
        )
        // A literal, so axum routes it here rather than to `/responses/{response_id}`.
        .route(
            "/{org_id}/oncall/responses/escalation",
            get(oncall::list_escalation_progress),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/prior-causes",
            get(oncall::get_prior_causes),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/report",
            get(oncall::get_response_report),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/acknowledge",
            post(oncall::acknowledge_response),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/unacknowledge",
            post(oncall::unacknowledge_response),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/snooze",
            post(oncall::snooze_response),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/unsnooze",
            post(oncall::unsnooze_response),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/handoff",
            post(oncall::handoff_response),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/history",
            get(oncall::get_response_history),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/deliveries",
            get(oncall::list_deliveries),
        )
        .route(
            "/{org_id}/oncall/routing/config",
            get(oncall::get_routing_config).put(oncall::set_routing_config),
        )
        .route(
            "/{org_id}/oncall/routing/preview",
            post(oncall::preview_routing),
        )
        .route(
            "/{org_id}/oncall/unrouted",
            get(oncall::list_unrouted_signals),
        )
        .route(
            "/{org_id}/oncall/unrouted/{signal_id}",
            delete(oncall::dismiss_unrouted_signal),
        )
        .route(
            "/{org_id}/oncall/coverage-gaps",
            get(oncall::list_coverage_gaps),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/promote",
            post(oncall::promote_to_incident),
        )
        // A saved phone pages only after the code texted to it is confirmed below.
        .route(
            "/{org_id}/oncall/contacts/{user_email}",
            get(oncall::get_contact)
                .put(oncall::set_contact)
                .delete(oncall::delete_contact),
        )
        .route(
            "/{org_id}/oncall/contacts/{user_email}/verify",
            post(oncall::send_contact_code),
        )
        .route(
            "/{org_id}/oncall/contacts/{user_email}/verify/confirm",
            post(oncall::confirm_contact_code),
        )
        .route(
            "/{org_id}/oncall/my/deliveries",
            get(oncall::list_my_deliveries),
        )
        .route(
            "/{org_id}/oncall/my/deliveries/read",
            post(oncall::mark_deliveries_read),
        )
        .route("/{org_id}/oncall/my/teams", get(oncall::list_my_teams))
        .route(
            "/{org_id}/oncall/my/devices",
            get(oncall::devices::list_my_devices),
        )
        .route(
            "/{org_id}/oncall/my/devices/{install_id}",
            put(oncall::devices::put_my_device).delete(oncall::devices::delete_my_device),
        )
        .route(
            "/{org_id}/oncall/my/devices/{install_id}/test",
            post(oncall::devices::test_my_device),
        )
        .route(
            "/{org_id}/oncall/my/devices/pairing",
            post(oncall::pairing::create_pairing),
        )
        .route(
            "/{org_id}/oncall/my/devices/pairing/{code_id}",
            get(oncall::pairing::get_pairing),
        )
        .route(
            "/{org_id}/oncall/my/devices/pairing/{code_id}/approve",
            post(oncall::pairing::approve_pairing),
        )
        .route(
            "/{org_id}/oncall/members/{user_email}/devices",
            get(oncall::devices::list_member_devices),
        )
        .route(
            "/{org_id}/oncall/members/{user_email}/devices/{install_id}",
            delete(oncall::devices::delete_member_device),
        )
        .route(
            "/{org_id}/oncall/push/relay",
            get(oncall::devices::get_relay_status),
        )
        .route(
            "/{org_id}/oncall/analytics/causes",
            get(oncall::cause_analytics),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/confirm-recovery",
            post(oncall::confirm_recovery),
        )
        .route(
            "/{org_id}/oncall/responses/{response_id}/escalate",
            post(oncall::escalate_response),
        )
        // Goes down the real dispatch path but must leave no response record behind.
        .route(
            "/{org_id}/oncall/teams/{team_id}/test-page",
            post(oncall::send_test_page),
        )
        .route(
            "/{org_id}/telephony",
            get(oncall::get_telephony)
                .put(oncall::put_telephony)
                .delete(oncall::delete_telephony),
        )
        .route(
            "/{org_id}/telephony/status",
            get(oncall::get_telephony_status),
        )
}

// Private and before the next `pub fn`, so the ROUTE_PERMISSIONS router scrape still reads it.
#[cfg(feature = "enterprise")]
fn fleet_routes(router: Router) -> Router {
    router.merge(fleet_router())
}

// Its own router, so the gate layer covers exactly the fleet routes.
#[cfg(feature = "enterprise")]
fn fleet_router() -> Router {
    Router::new()
        .route("/{org_id}/v1/opamp", get(opamp::serve).post(opamp::serve))
        .route("/{org_id}/fleet/collectors", get(fleet::list_collectors))
        .route(
            "/{org_id}/fleet/collectors/{id}",
            get(fleet::get_collector)
                .patch(fleet::rename_collector)
                .delete(fleet::delete_collector),
        )
        .route(
            "/{org_id}/fleet/collectors/{id}/restart",
            post(fleet::restart_collector),
        )
        .route(
            "/{org_id}/fleet/collectors/{id}/redeliver",
            post(fleet::redeliver_collector),
        )
        .route(
            "/{org_id}/fleet/fleets",
            get(fleet::list_fleets).post(fleet::create_fleet),
        )
        .route(
            "/{org_id}/fleet/fleets/{fleet_id}",
            get(fleet::get_fleet)
                .patch(fleet::rename_fleet)
                .delete(fleet::delete_fleet),
        )
        .route(
            "/{org_id}/fleet/fleets/{fleet_id}/settings",
            get(fleet::get_fleet_settings).put(fleet::put_fleet_settings),
        )
        .route(
            "/{org_id}/fleet/fleets/{fleet_id}/desired",
            put(fleet::set_desired),
        )
        .route(
            "/{org_id}/fleet/fleets/{fleet_id}/desired/preview",
            post(fleet::preview_desired),
        )
        .route(
            "/{org_id}/fleet/tokens",
            get(fleet::list_tokens).post(fleet::create_token),
        )
        .route(
            "/{org_id}/fleet/tokens/{id}/revoke",
            post(fleet::revoke_token),
        )
        .route(
            "/{org_id}/fleet/configs",
            get(fleet::list_configs).post(fleet::create_config),
        )
        .route(
            "/{org_id}/fleet/configs/validate",
            post(fleet::validate_config),
        )
        .route(
            "/{org_id}/fleet/configs/{id}",
            get(fleet::get_config).delete(fleet::delete_config),
        )
        .route(
            "/{org_id}/fleet/configs/{id}/draft",
            put(fleet::save_config_draft),
        )
        .route(
            "/{org_id}/fleet/configs/{id}/versions",
            post(fleet::publish_config_version),
        )
        .route(
            "/{org_id}/fleet/configs/{id}/versions/{version}",
            get(fleet::get_config_version),
        )
        .route("/{org_id}/fleet/rollouts", get(fleet::list_rollouts))
        .route("/{org_id}/fleet/rollouts/{id}", get(fleet::get_rollout))
        .route(
            "/{org_id}/fleet/rollouts/{id}/resume",
            post(fleet::resume_rollout),
        )
        .route(
            "/{org_id}/fleet/rollouts/{id}/skip",
            post(fleet::skip_rollout),
        )
        .route(
            "/{org_id}/fleet/rollouts/{id}/rollback",
            post(fleet::rollback_rollout),
        )
        .route("/{org_id}/fleet/summary", get(fleet::summary))
        .route("/{org_id}/fleet/pipelines", get(fleet::get_pipelines))
        .route("/{org_id}/fleet/audit", get(fleet::list_audit))
        .route(
            "/{org_id}/fleet/settings",
            get(fleet::get_settings).put(fleet::update_settings),
        )
        .route_layer(middleware::from_fn(fleet_gate))
}

/// With `O2_FLEET_ENABLED` off, auth refuses fleet tokens first (401); writes get 503.
#[cfg(feature = "enterprise")]
async fn fleet_gate(request: Request, next: Next) -> Response {
    if openobserve_core::fleet::enabled() || request.method() == Method::GET && !is_opamp(&request)
    {
        return next.run(request).await;
    }
    let mut response = (
        StatusCode::SERVICE_UNAVAILABLE,
        "fleet management is disabled",
    )
        .into_response();
    if is_opamp(&request) {
        response.headers_mut().insert(
            header::RETRY_AFTER,
            header::HeaderValue::from_static(FLEET_RETRY_AFTER_SECS),
        );
    }
    response
}

#[cfg(feature = "enterprise")]
fn is_opamp(request: &Request) -> bool {
    request
        .uri()
        .path()
        .trim_end_matches('/')
        .ends_with("/v1/opamp")
}

/// Connected apps and the MCP OAuth admin APIs; the `grants/me` routes come before `{user_id}`,
/// and the paths match the ENT `MCP_OAUTH_ROUTE_ROWS`.
#[cfg(feature = "enterprise")]
#[rustfmt::skip]
pub fn mcp_oauth_routes() -> Router {
    use mcp_oauth::admin as adm;
    Router::new()
        .route("/{org_id}/mcp_oauth/grants/me", get(adm::list_my_grants))
        .route("/{org_id}/mcp_oauth/grants/me/{grant_id}", delete(adm::revoke_my_grant).patch(adm::narrow_my_grant))
        .route("/{org_id}/mcp_oauth/grants", get(adm::list_grants).delete(adm::revoke_all_grants))
        .route("/{org_id}/mcp_oauth/grants/{user_id}/{grant_id}", delete(adm::revoke_grant).patch(adm::narrow_grant))
        .route("/{org_id}/mcp_oauth/users/{user_id}/grants", delete(adm::revoke_user_grants))
        .route("/{org_id}/mcp_oauth/policy", get(adm::get_policy).put(adm::put_policy))
        .route("/{org_id}/mcp_oauth/blocked_domains", get(adm::get_blocked_domains).put(adm::put_blocked_domains))
}

/// The `/oauth/*` endpoints, before the licence and signing-key gates.
#[cfg(feature = "enterprise")]
pub fn mcp_oauth_server_routes() -> Router {
    Router::new()
        .route("/oauth/register", post(mcp_oauth::register))
        .route("/oauth/authorize", get(mcp_oauth::authorize))
        .route("/oauth/requests", post(mcp_oauth::requests))
        .route("/oauth/consent", post(mcp_oauth::consent))
        .route("/oauth/token", post(mcp_oauth::token))
        .route("/oauth/revoke", post(mcp_oauth::revoke))
        .layer(DefaultBodyLimit::max(mcp_oauth::MAX_BODY_BYTES))
}

/// Slack install and settings routes (section 7.2); the paths match the ENT `SLACK_ROUTE_ROWS`.
#[rustfmt::skip]
pub fn slack_routes() -> Router {
    use slack::{installations as inst, links as lnk, settings as set};
    Router::new()
        .route("/{org_id}/slack/link-requests/confirm", post(lnk::confirm))
        .route("/{org_id}/slack/link-requests/{request_id}/start", post(lnk::start))
        .route("/{org_id}/slack/link-requests/{request_id}/resend", post(lnk::resend))
        .route("/{org_id}/slack/links/me", get(lnk::links_me))
        .route("/{org_id}/slack/links/{link_id}", delete(lnk::delete_link))
        .route("/{org_id}/slack/links", get(lnk::list_links))
        .route("/{org_id}/slack/install/start", post(inst::install_start))
        .route("/{org_id}/slack/install/exchange", post(inst::install_exchange))
        .route("/{org_id}/slack/prerequisites", get(inst::prerequisites))
        .route("/{org_id}/slack/connectivity", post(inst::connectivity))
        .route("/{org_id}/slack/manifest", get(inst::manifest))
        .route("/{org_id}/slack/connection/confirm", post(inst::connection_confirm))
        .route("/{org_id}/slack/installations", get(inst::list_installations).post(inst::create_installation))
        .route("/{org_id}/slack/installations/{installation_id}", delete(inst::uninstall))
        .route("/{org_id}/slack/installations/{installation_id}/install-url", post(inst::install_url))
        .route("/{org_id}/slack/installations/{installation_id}/credentials", put(inst::update_credentials))
        .route("/{org_id}/slack/installations/{installation_id}/test", post(inst::test_installation))
        .route("/{org_id}/slack/installations/{installation_id}/connection/start", post(inst::connection_start))
        .route("/{org_id}/slack/installations/{installation_id}/connection", post(inst::connect).delete(inst::disconnect))
        .route("/{org_id}/slack/installations/{installation_id}/linking", get(set::get_linking).put(set::put_linking))
        .route("/{org_id}/slack/installations/{installation_id}/links/matches", get(set::link_matches))
        .route("/{org_id}/slack/installations/{installation_id}/link-all", post(set::link_all))
        .route("/{org_id}/slack/installations/{installation_id}/channels", get(set::channels))
        .route("/{org_id}/slack/installations/{installation_id}/channel-defaults", get(set::channel_defaults))
        .route("/{org_id}/slack/installations/{installation_id}/channel-defaults/{channel_id}", get(set::get_channel_default).put(set::put_channel_default).delete(set::delete_channel_default))
        .route("/{org_id}/slack/installations/{installation_id}/help-contact", get(set::get_help_contact).put(set::put_help_contact))
        .route("/{org_id}/slack/installations/{installation_id}/oncall-unlinked", get(set::oncall_unlinked))
        .route("/{org_id}/slack/installations/{installation_id}/oncall-unlinked/remind", post(set::remind_oncall_unlinked))
        .route("/{org_id}/slack/installations/{installation_id}/org-access", get(inst::get_org_access).put(inst::put_org_access))
        .merge(slack_insights_routes())
}

// Private and before the next `pub fn`, so the ROUTE_PERMISSIONS router scrape still reads it.
#[cfg(feature = "enterprise")]
#[rustfmt::skip]
fn slack_insights_routes() -> Router {
    use slack::insights as ins;
    Router::new()
        .route("/{org_id}/slack/insights-settings", get(ins::get_insights_settings).put(ins::put_insights_settings))
}

// The OSS build has no insights feed, so the route is absent, not a stub.
#[cfg(not(feature = "enterprise"))]
fn slack_insights_routes() -> Router {
    Router::new()
}

/// Create other service routes (AWS, GCP, RUM)
pub fn other_service_routes() -> Router {
    let aws_routes = Router::new()
        .route(
            "/{org_id}/{stream_name}/_kinesis_firehose",
            post(logs::ingest::handle_kinesis_request),
        )
        .route_layer(middleware::from_fn(blocked_org_param))
        .layer(middleware::from_fn(|req, next| {
            require_features(&[Feature::Logs], req, next)
        }))
        .layer(middleware::from_fn(aws_auth_middleware))
        .layer(RequestDecompressionLayer::new());

    let gcp_routes = Router::new()
        .route(
            "/{org_id}/{stream_name}/_sub",
            post(logs::ingest::handle_gcp_request),
        )
        .route_layer(middleware::from_fn(blocked_org_param))
        .layer(middleware::from_fn(|req, next| {
            require_features(&[Feature::Logs], req, next)
        }))
        .layer(middleware::from_fn(gcp_auth_middleware))
        .layer(RequestDecompressionLayer::new());

    let rum_routes = Router::new()
        .route("/v1/{org_id}/logs", post(rum::ingest::log))
        .route("/v1/{org_id}/replay", post(rum::ingest::sessionreplay))
        .route("/v1/{org_id}/rum", post(rum::ingest::data))
        .route_layer(middleware::from_fn(blocked_org_param))
        .layer(middleware::from_fn(|req, next| {
            require_features(&[Feature::Rum], req, next)
        }))
        .layer(middleware::from_fn(RumExtraData::extractor_middleware))
        .layer(middleware::from_fn(rum_auth_middleware))
        .layer(RequestDecompressionLayer::new());

    Router::new()
        .nest("/aws", aws_routes)
        .nest("/gcp", gcp_routes)
        .nest("/rum", rum_routes)
        .nest("/datadog", datadog_routes())
}

/// Splunk-compatible HEC collector routes.
///
/// Registered like every other route, so a `ZO_BASE_URI` deployment serves them
/// at `{base_uri}/services/collector`. Mounting them at the server root instead
/// would not help there: base_uri exists because a load balancer forwards only
/// `{base_uri}/*` to OpenObserve, so a root path never reaches the process.
/// Splunk forwarders send to a bare host and so require a deployment without
/// base_uri, which is the default.
pub fn splunk_collector_routes() -> Router {
    use logs::hec_collector;

    // `route_layer` and not `layer`: auth must run only on a matched route and
    // matched method, so a wrong method is 405 and an unknown path is 404
    // rather than both leaking as 401.
    let event_handler = || {
        post(hec_collector::collector_event)
            .route_layer(middleware::from_fn(|req, next| {
                require_features(&[Feature::Logs], req, next)
            }))
            .route_layer(middleware::from_fn(hec_collector::splunk_auth_middleware))
            .fallback(hec_collector::collector_method_not_allowed)
    };

    Router::new()
        .route("/services/collector", event_handler())
        .route("/services/collector/event", event_handler())
        .route(
            "/services/collector/health",
            get(hec_collector::collector_health)
                .fallback(hec_collector::collector_method_not_allowed),
        )
        // Applied innermost so it caps the DECOMPRESSED body: `.layer` wraps
        // outermost-last, so everything below this runs before it.
        .layer(DefaultBodyLimit::max(hec_collector::hec_max_body_bytes()))
        // Root-level routers inherit nothing from `service_routes`, hence the repeated layer.
        .layer(RequestDecompressionLayer::new())
        // Outermost, so the 10 MiB cap is measured on the wire before any
        // decompression can amplify an unauthenticated body.
        .layer(middleware::from_fn(
            hec_collector::wire_body_limit_middleware,
        ))
        // Outside the wire cap, which reads the whole body, so a tripped node never reads it.
        .layer(middleware::from_fn(
            hec_collector::memory_breaker_middleware,
        ))
        .layer(middleware::from_fn(ingest_rejections_middleware))
}

/// Create the full application router
pub fn create_app_router(ui_routes: fn(&str) -> Router) -> Router {
    let cfg = get_config();

    let mut app = if config::cluster::LOCAL_NODE.is_router() {
        router_node_routes()
    } else {
        local_routes()
    };

    // Ensure redirect takes into account base_uri
    let web_path = format!("{}/web/", cfg.common.base_uri);
    // Add UI routes at app level (outside basic_routes to avoid any middleware conflicts)
    if cfg.common.ui_enabled {
        // `web_path` is also the `<base href>` the UI needs; resolve it here so the
        // web crate does not have to depend on `config`.
        let ui = ui_routes(&web_path);
        let web_path = web_path.clone();
        app = app
            .route(
                "/",
                get(move || core::future::ready(axum::response::Redirect::permanent(&web_path))),
            )
            .nest_service("/web", ui);
    }

    // Set request body size limit (equivalent to actix-web's PayloadConfig)
    app = app
        .layer(middleware::from_fn(mcp_origin_guard))
        .layer(cors_layer())
        .layer(DefaultBodyLimit::max(cfg.limit.req_payload_limit));
    // Outside every `auth_middleware`, so the route Check is counted with the handler's calls.
    #[cfg(feature = "enterprise")]
    {
        app = app.layer(middleware::from_fn(authz_calls_middleware));
    }

    // Apply base_uri if configured
    let mut outer = if cfg.common.base_uri.is_empty() || cfg.common.base_uri == "/" {
        app
    } else {
        // In axum 0.8, nest("/abc", app) maps the inner "/" route to exactly "/abc",
        // but NOT "/abc/" (trailing slash). Add an explicit redirect for the trailing
        // slash case so both /abc and /abc/ work.
        let mut outer = Router::new()
            .nest(&cfg.common.base_uri, app)
            // RFC 8414 puts an issuer's path after the well-known segment, at the host root.
            .route(
                &format!(
                    "/.well-known/oauth-authorization-server{}",
                    cfg.common.base_uri
                ),
                get(mcp::oauth_authorization_server_metadata),
            );
        if cfg.common.ui_enabled {
            let base_uri_slash = format!("{}/", cfg.common.base_uri);
            outer = outer.route(
                &base_uri_slash,
                get(move || core::future::ready(axum::response::Redirect::permanent(&web_path))),
            );
        }
        outer
    };

    // Must be the LAST `.layer()` call in this function: `Router::layer` only
    // wraps routes that exist at call time, so this has to come after the
    // "/" redirect, "/web" mount, and base_uri trailing-slash redirect above
    // or a custom domain's Host falls through to those unchecked.
    if status_pages::public::host_layer_wanted(
        config::get_config().synthetics.enabled,
        status_pages::public::host_boundary_needed(),
    ) {
        outer = outer.layer(middleware::from_fn(
            status_pages::public::host_route_middleware,
        ));
    }
    outer
}

/// Every route of a router node, without the UI: MCP runs here, other API calls are dispatched.
fn router_node_routes() -> Router {
    let local_mcp = Router::new().nest("/api", with_service_layers(mcp_routes()));
    let router_routes = Router::new()
        .merge(serving_mcp_locally(
            crate::router::http::create_router_routes(),
            local_mcp,
        ))
        .nest("/config", config_routes())
        .merge(proxy_routes(true));
    #[cfg(feature = "enterprise")]
    let router_routes = router_routes.layer(
        o2_ratelimit::middleware::RateLimitLayer::new_with_extractor(Some(
            crate::router::ratelimit::resource_extractor::default_extractor,
        ))
        .with_skip(crate::router::ratelimit::skip_list::is_skipped),
    );

    // basic_routes are at root level (not under base_uri)
    Router::new()
        .merge(basic_routes())
        // Only one shape may claim the collector path: a proxy and a local route on it give axum
        // two fallbacks, which panics at startup.
        .merge(crate::router::http::create_splunk_collector_proxy_routes())
        .merge(router_routes)
}

/// `dispatch_routes`, except that `local_mcp` serves `/api/{org}/mcp`, which axum cannot route
/// beside their `/api/{*path}`.
fn serving_mcp_locally(dispatch_routes: Router, local_mcp: Router) -> Router {
    let local_mcp = local_mcp.route_layer(middleware::from_fn(restore_rerouted_extensions));
    dispatch_routes.route_layer(middleware::from_fn_with_state(local_mcp, serve_mcp_locally))
}

async fn serve_mcp_locally(
    State(local_mcp): State<Router>,
    mut request: Request,
    next: Next,
) -> Response {
    let segments: Vec<&str> = request.uri().path().split('/').collect();
    if !matches!(segments.as_slice(), ["", "api", org, "mcp"] if !org.is_empty()) {
        return next.run(request).await;
    }
    // Moved aside so the dispatch route's params and template do not stack under the MCP route's.
    let extensions = std::mem::take(request.extensions_mut());
    request
        .extensions_mut()
        .insert(ReroutedExtensions(extensions));
    tower::ServiceExt::oneshot(local_mcp, request)
        .await
        .unwrap_or_else(|never| match never {})
}

/// Every route a non-router node serves itself, without the UI.
fn local_routes() -> Router {
    Router::new()
        .merge(basic_routes())
        .merge(splunk_collector_routes())
        .nest("/config", config_routes())
        .nest("/api", service_routes())
        .merge(other_service_routes())
        .merge(proxy_routes(true))
}

/// Root-only node management routes, before the authentication layers `basic_routes` adds.
fn node_routes() -> Router {
    Router::new()
        .route("/status", get(status::cache_status))
        .route("/enable", put(status::enable_node))
        .route("/drain_status", get(status::drain_status))
        .route("/flush", put(status::flush_node))
        .route("/reload", get(status::cache_reload))
        .route("/list", get(status::list_node))
        .route("/metrics", get(status::node_metrics))
        .route("/consistent_hash", post(status::consistent_hash))
        .route("/refresh_nodes_list", get(status::refresh_nodes_list))
        .route("/refresh_user_sessions", get(status::refresh_user_sessions))
        .layer(middleware::from_fn(root_only_middleware))
}

/// Elasticsearch-compatibility handshake routes, merged into `service_routes` under its layers.
#[rustfmt::skip]
fn es_compat_routes() -> Router {
    Router::new()
        .route("/{org_id}/", get(organization::es::org_index).head(organization::es::org_index))
        .route("/{org_id}/_license", get(organization::es::org_license))
        .route("/{org_id}/_xpack", get(organization::es::org_xpack))
        .route("/{org_id}/_ilm/policy/{name}", get(organization::es::org_ilm_policy).head(organization::es::org_ilm_policy))
        .route("/{org_id}/_index_template/{name}", get(organization::es::org_index_template).head(organization::es::org_index_template).post(organization::es::org_index_template_create))
        .route("/{org_id}/_data_stream/{name}", get(organization::es::org_data_stream).head(organization::es::org_data_stream).post(organization::es::org_data_stream_create))
        .route("/{org_id}/_ingest/pipeline/{name}", get(organization::es::org_pipeline).head(organization::es::org_pipeline).post(organization::es::org_pipeline_create))
}

/// Datadog Agent intake, authenticated by an org ingestion token sent as `DD-API-KEY`.
fn datadog_routes() -> Router {
    let gated = |required: &'static [Feature]| {
        middleware::from_fn(move |req: Request, next: Next| require_features(required, req, next))
    };

    // Last-added runs outermost: auth, org block, wire cap, decompression, decoded cap.
    let intake = Router::new()
        .route(
            "/{org_id}/api/v2/series",
            post(datadog::series).route_layer(gated(&[Feature::Metrics])),
        )
        .route(
            "/{org_id}/api/beta/sketches",
            post(datadog::sketches).route_layer(gated(&[Feature::Metrics])),
        )
        .route(
            "/{org_id}/api/v1/check_run",
            post(datadog::check_run).route_layer(gated(&[Feature::Metrics])),
        )
        .route(
            "/{org_id}/api/v0.2/traces",
            post(datadog::traces).route_layer(gated(&[Feature::Traces])),
        )
        .route(
            "/{org_id}/api/v2/logs",
            post(datadog::logs).route_layer(gated(&[Feature::Logs])),
        )
        .route(
            "/{org_id}/v1/input",
            post(datadog::logs).route_layer(gated(&[Feature::Logs])),
        )
        .route_layer(DefaultBodyLimit::max(datadog::DATADOG_MAX_BODY_BYTES))
        .route_layer(RequestDecompressionLayer::new())
        .route_layer(middleware::from_fn(datadog::datadog_wire_limit_middleware));

    // Validate and the catch-all never read a body, so they skip the body layers.
    Router::new()
        .route("/{org_id}/api/v1/validate", get(datadog::validate))
        .route("/{org_id}/{*rest}", any(datadog::unsupported))
        .merge(intake)
        .route_layer(middleware::from_fn(blocked_org_param))
        .route_layer(middleware::from_fn(datadog::datadog_auth_middleware))
}

#[cfg(test)]
mod tests {
    use axum::{body::Body, http::Request};
    use config::utils::audit_redact::is_secret_field;
    use serde_json::Value;
    use tower::ServiceExt;
    use utoipa::OpenApi;

    use super::*;

    const DD_ORG: &str = "dd_routes_org";
    const DD_KEY: &str = "o2oi_dd_routes_key";

    #[cfg(feature = "cloud")]
    #[tokio::test]
    async fn only_a_usage_only_search_stream_passes_a_refused_feature() {
        const ROUTE: Option<&str> = Some("/api/{org_id}/_search_stream");
        let pass = |route: Option<&'static str>, uri: &'static str, body: String| async move {
            let (parts, _) = Request::post(uri).body(Body::empty()).unwrap().into_parts();
            usage_search_body(route, &parts, Body::from(body))
                .await
                .is_some()
        };
        let body = |sql: &str, encoding: &str| {
            serde_json::json!({
                "query": {"sql": sql, "start_time": 0, "end_time": 1},
                "encoding": encoding,
            })
            .to_string()
        };
        let uri = "/api/acme/_search_stream?type=logs";
        let usage = r#"SELECT * FROM "usage""#;
        assert!(pass(ROUTE, uri, body(usage, "")).await);
        let encoded = config::utils::base64::encode_url(usage);
        assert!(pass(ROUTE, uri, body(&encoded, "base64")).await);
        let joined = r#"SELECT * FROM "usage" WHERE a IN (SELECT a FROM "default")"#;
        assert!(!pass(ROUTE, uri, body(joined, "")).await);
        assert!(!pass(ROUTE, uri, body(r#"SELECT * FROM "metrics"."usage""#, "")).await);
        let metrics = "/api/acme/_search_stream?type=metrics";
        assert!(!pass(ROUTE, metrics, body(usage, "")).await);
        assert!(!pass(Some("/api/{org_id}/_search"), uri, body(usage, "")).await);
        assert!(!pass(ROUTE, uri, "not json".to_string()).await);
    }

    #[test]
    fn only_secret_store_templates_get_the_store_gate() {
        for route in [
            "/api/{org_id}/secrets",
            "/api/{org_id}/secrets/{secret_id}",
            "/api/{org_id}/secrets/backends",
            "/api/{org_id}/secrets/backends/{backend_id}",
            "/api/{org_id}/secrets/backends/{backend_id}/test",
        ] {
            assert!(is_secret_store_route(route), "{route}");
        }
        for route in [
            "/api/{org_id}/{stream_name}/_json",
            "/api/{org_id}/secrets/_values",
            "/api/{org_id}/secrets/_around",
            "/api/{org_id}/secrets_archive",
            "/api/{org_id}/prompts/settings/secret",
        ] {
            assert!(!is_secret_store_route(route), "{route}");
        }
    }

    #[test]
    fn the_audited_query_masks_secret_fields_and_omits_resource_search_text() {
        for (uri, want) in [
            ("/acme/resources/_search?%71=private-name&offset=40", "…"),
            ("/acme/resources/_search", ""),
            ("/acme/dashboards", ""),
            ("/acme/dashboards?title=overview", "title=overview"),
            (
                "/acme/alerts?state=firing&key=x&code=7&q=a%20b",
                "state=firing&key=x&code=7&q=a%20b",
            ),
            (
                "/acme/alerts?token=t-1&password=p-1&api_key=k-1&state=firing",
                "token=%5BREDACTED%5D&password=%5BREDACTED%5D&api_key=%5BREDACTED%5D&state=firing",
            ),
            (
                "/acme/short?url=https://hooks.example.com/services/T1/secret",
                "url=https%3A%2F%2Fhooks.example.com",
            ),
        ] {
            let parsed: Uri = uri.parse().unwrap();
            assert_eq!(resource_search_audit_query(&parsed), want, "{uri}");
        }
    }

    /// A2b-R14, A4-R15: under `/api/v1/mobile` only the app's six routes reach a handler.
    #[tokio::test]
    async fn test_only_the_app_routes_are_served_under_api_v1_mobile() {
        let catch_all = || async { "handler" };
        let router_node = Router::new()
            .merge(mobile_routes())
            .route("/api/{*path}", any(catch_all));
        let local_node = Router::new()
            .merge(mobile_routes())
            .nest("/api", Router::new().route("/{*path}", any(catch_all)));
        for (shape, app) in [("router", router_node), ("local", local_node)] {
            for (method, path, served) in [
                ("POST", "/api/v1/mobile/pair", true),
                ("DELETE", "/api/v1/mobile/session", true),
                ("GET", "/api/v1/mobile", false),
                ("GET", "/api/v1/mobile/", false),
                ("POST", "/api/v1/mobile/login", true),
                ("POST", "/api/v1/mobile/token", true),
                ("POST", "/api/v1/mobile/token/x", false),
                ("POST", "/api/v1/mobile/receipts", true),
                ("POST", "/api/v1/mobile/acknowledge", true),
                ("POST", "/api/v1/mobile/receipts/x", false),
                ("POST", "/api/v1/mobile/pair/x", false),
                ("DELETE", "/api/v1/mobile/session/x", false),
            ] {
                let req = Request::builder()
                    .method(method)
                    .uri(path)
                    .body(Body::empty())
                    .unwrap();
                let resp = app.clone().oneshot(req).await.unwrap();
                let status = resp.status();
                let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                    .await
                    .unwrap();
                assert_ne!(&body[..], b"handler", "{shape} {method} {path}");
                assert_eq!(
                    status == StatusCode::NOT_FOUND,
                    !served,
                    "{shape} {method} {path}: {status}"
                );
            }
        }
    }

    /// An org named `mobile` still reaches its OTLP and OpAMP routes beside the app's routes.
    #[tokio::test]
    async fn test_an_org_named_mobile_reaches_its_ingest_routes() {
        let org_route = || async { "org route" };
        let router_node = Router::new()
            .merge(mobile_routes())
            .route("/api/{*path}", any(org_route));
        let local_node = Router::new().merge(mobile_routes()).nest(
            "/api",
            Router::new()
                .route("/{org_id}/v1/logs", post(org_route))
                .route("/{org_id}/v1/traces", post(org_route))
                .route("/{org_id}/v1/opamp", post(org_route)),
        );
        for (shape, app) in [("router", router_node), ("local", local_node)] {
            for path in [
                "/api/mobile/v1/logs",
                "/api/mobile/v1/traces",
                "/api/mobile/v1/opamp",
            ] {
                let req = Request::builder()
                    .method("POST")
                    .uri(path)
                    .body(Body::empty())
                    .unwrap();
                let resp = app.clone().oneshot(req).await.unwrap();
                let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                    .await
                    .unwrap();
                assert_eq!(&body[..], b"org route", "{shape} POST {path}");
            }
        }
    }

    /// A router node merges `basic_routes()` beside its catch-all proxy
    /// `/api/{*path}`, and axum **panics at registration** — not at request
    /// time — when a parameter and a wildcard sit at the same position. So
    /// `/api/{org_id}/...` in `basic_routes` crash-loops every router pod on
    /// startup, while every single-node deployment stays perfectly healthy.
    ///
    /// That asymmetry is why this shipped: nothing in the test suite or in
    /// local development builds the router-role tree. This test does.
    ///
    /// A **static** second segment does not conflict, which is why every
    /// token-authenticated route here lives under `/api/v2/`. If you add one,
    /// it must too.
    #[test]
    fn test_basic_routes_cannot_conflict_with_the_router_catch_all() {
        // Registration is where the panic would happen, so building it is the
        // whole assertion.
        let merged = Router::<()>::new()
            .merge(basic_routes())
            .route("/api/{*path}", get(|| async { "proxy" }));
        drop(merged);

        // And the rule that keeps it true, stated where somebody adding a route
        // will read it: nothing in `basic_routes` may take a path parameter
        // directly after `/api/`.
        // Only production code registers routes; the assertions below quote
        // `/api/{org_id}/...` OpenAPI keys as data, and scanning those too
        // reported a passing router as broken.
        let src = include_str!("mod.rs");
        let (production, _) = src
            .split_once("\n#[cfg(test)]\nmod tests {")
            .expect("test module marker moved; this scan would read fixtures as routes");
        let offenders: Vec<&str> = production
            .lines()
            .map(str::trim)
            .filter(|l| l.starts_with("\"/api/{") && !l.starts_with("\"/api/{*"))
            .collect();
        assert!(
            offenders.is_empty(),
            "these routes take a parameter straight after /api/ and will panic \
             every router pod at startup; give them a static segment such as \
             /api/v2/: {offenders:?}"
        );
    }

    /// A static `/api/<segment>/` route wins over `/api/{org_id}/...`, so an org named
    /// `<segment>` would lose its own API (issue 17884: `status_pages_public`). Every such
    /// segment must be a reserved org id, so auto-provisioning cannot create that org.
    #[test]
    fn static_api_prefixes_are_reserved_org_ids() {
        let src = include_str!("mod.rs");
        let (production, _) = src
            .split_once("\n#[cfg(test)]\nmod tests {")
            .expect("test module marker moved; this scan would read fixtures as routes");
        let mut missing: Vec<&str> = production
            .match_indices("\"/api/")
            .map(|(i, m)| &production[i + m.len()..])
            .filter_map(|rest| rest.split(['/', '"']).next())
            .filter(|seg| !seg.is_empty() && !seg.starts_with('{'))
            .filter(|seg| {
                !openobserve_core::organization::RESERVED_ORG_IDS
                    .iter()
                    .any(|r| r.eq_ignore_ascii_case(seg))
            })
            .collect();
        missing.sort_unstable();
        missing.dedup();
        assert!(
            missing.is_empty(),
            "these static /api/ segments shadow the org routes of an org with the same \
             id; add them to RESERVED_ORG_IDS in src/core/src/organization.rs: {missing:?}"
        );
    }

    /// The same rule for routes mounted under `/api` by `.nest`: asks the real `/api`
    /// table which route each org path reaches when the org id is a static first segment
    /// that this file registers anywhere, and fails when a static route wins over the
    /// org route for an id that auto-provisioning still accepts.
    #[tokio::test]
    async fn nested_static_segments_are_reserved_org_ids() {
        let (production, _) = include_str!("mod.rs")
            .split_once("\n#[cfg(test)]\nmod tests {")
            .expect("test module marker moved; this scan would read fixtures as routes");
        let reserved = |seg: &str| {
            openobserve_core::organization::RESERVED_ORG_IDS
                .iter()
                .any(|r| r.eq_ignore_ascii_case(seg))
        };
        // Every static first segment of a registered path, with or without `/api/`.
        let mut segments: Vec<&str> = production
            .match_indices("\"/")
            .map(|(i, m)| &production[i + m.len()..])
            .map(|rest| rest.strip_prefix("api/").unwrap_or(rest))
            .filter_map(|rest| rest.split(['/', '"']).next())
            .filter(|seg| {
                !seg.is_empty()
                    && seg
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
                    && !reserved(seg)
            })
            .collect();
        segments.sort_unstable();
        segments.dedup();
        // Every org route tail, with each path parameter filled in.
        let mut tails: Vec<String> = production
            .match_indices("\"/{org_id}/")
            .filter_map(|(i, m)| production[i + m.len()..].split('"').next())
            .map(|tail| {
                tail.split('/')
                    .map(|part| if part.starts_with('{') { "p" } else { part })
                    .collect::<Vec<_>>()
                    .join("/")
            })
            .collect();
        tails.sort_unstable();
        tails.dedup();

        let app = Router::new()
            .nest("/api", service_route_table())
            .layer(middleware::from_fn(
                |req: Request<Body>, _next: Next| async move {
                    req.extensions()
                        .get::<MatchedPath>()
                        .map(|m| m.as_str().to_owned())
                        .unwrap_or_default()
                        .into_response()
                },
            ));
        let matched = |path: String| {
            let app = app.clone();
            async move {
                let req = Request::builder().uri(path).body(Body::empty()).unwrap();
                let resp = app.oneshot(req).await.unwrap();
                let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
                    .await
                    .unwrap();
                String::from_utf8(body.to_vec()).unwrap()
            }
        };

        let mut org_routes = Vec::new();
        for tail in &tails {
            let route = matched(format!("/api/probe_org_17884/{tail}")).await;
            if route.starts_with("/api/{org_id}/") {
                org_routes.push((tail, route));
            }
        }
        assert!(
            org_routes.len() > 100,
            "the probe found only {} org routes; the scan is broken",
            org_routes.len()
        );
        let mut offenders = Vec::new();
        for seg in &segments {
            for (tail, org_route) in &org_routes {
                let route = matched(format!("/api/{seg}/{tail}")).await;
                if &route != org_route {
                    offenders.push(format!("{seg}: /api/{seg}/{tail} -> {route:?}"));
                    break;
                }
            }
        }
        assert!(
            offenders.is_empty(),
            "an org with one of these ids loses its own routes to a static route; add the \
             id to RESERVED_ORG_IDS in src/core/src/organization.rs:\n{}",
            offenders.join("\n")
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn audit_redacts_every_secret_write_body() {
        for (method, path) in [
            (Method::POST, "api/org/tasks"),
            (Method::POST, "api/org/tasks/test"),
            (Method::PUT, "api/org/tasks/task-1/auth"),
            (Method::PUT, "api/org/tasks/task-1/headers/x-api-key/secret"),
            (Method::POST, "api/org/tasks/task-1/signing/rotate"),
            (Method::PUT, "api/org/prompts/settings/secret"),
        ] {
            assert!(is_secret_write(&method, path));
        }
        assert!(!is_secret_write(&Method::GET, "api/org/tasks/task-1"));
        assert!(!is_secret_write(
            &Method::POST,
            "api/org/tasks/task-1/test_run"
        ));
        assert!(!is_secret_write(
            &Method::GET,
            "api/org/prompts/settings/secret"
        ));
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn every_slack_route_reaches_its_oss_stub() {
        let routes = [
            (Method::POST, "/default/slack/install/start"),
            (Method::POST, "/default/slack/install/exchange"),
            (Method::GET, "/default/slack/prerequisites"),
            (Method::POST, "/default/slack/connectivity"),
            (Method::GET, "/default/slack/manifest"),
            (Method::POST, "/default/slack/connection/confirm"),
            (Method::GET, "/default/slack/installations"),
            (Method::POST, "/default/slack/installations"),
            (Method::DELETE, "/default/slack/installations/I1"),
            (Method::POST, "/default/slack/installations/I1/install-url"),
            (Method::PUT, "/default/slack/installations/I1/credentials"),
            (Method::POST, "/default/slack/installations/I1/test"),
            (
                Method::POST,
                "/default/slack/installations/I1/connection/start",
            ),
            (Method::POST, "/default/slack/installations/I1/connection"),
            (Method::DELETE, "/default/slack/installations/I1/connection"),
            (Method::GET, "/default/slack/installations/I1/linking"),
            (Method::PUT, "/default/slack/installations/I1/linking"),
            (Method::GET, "/default/slack/installations/I1/links/matches"),
            (Method::POST, "/default/slack/installations/I1/link-all"),
            (Method::GET, "/default/slack/installations/I1/channels"),
            (
                Method::GET,
                "/default/slack/installations/I1/channel-defaults",
            ),
            (
                Method::GET,
                "/default/slack/installations/I1/channel-defaults/C1",
            ),
            (
                Method::PUT,
                "/default/slack/installations/I1/channel-defaults/C1",
            ),
            (
                Method::DELETE,
                "/default/slack/installations/I1/channel-defaults/C1",
            ),
            (Method::GET, "/default/slack/installations/I1/help-contact"),
            (Method::PUT, "/default/slack/installations/I1/help-contact"),
            (Method::GET, "/_meta/slack/installations/I1/org-access"),
            (Method::PUT, "/_meta/slack/installations/I1/org-access"),
            (Method::POST, "/default/slack/link-requests/R1/start"),
            (Method::POST, "/default/slack/link-requests/confirm"),
            (Method::POST, "/default/slack/link-requests/R1/resend"),
            (Method::GET, "/default/slack/links/me"),
            (Method::DELETE, "/default/slack/links/L1"),
            (Method::GET, "/default/slack/links"),
        ];
        for (method, path) in routes {
            let req = Request::builder()
                .method(method.clone())
                .uri(path)
                .header("user_id", "root@example.com")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let response = slack_routes().oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{method} {path}");
        }
        let req = Request::builder()
            .method(Method::PATCH)
            .uri("/default/slack/installations")
            .body(Body::empty())
            .unwrap();
        let response = slack_routes().oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn the_insights_settings_route_is_absent_without_enterprise() {
        for method in [Method::GET, Method::PUT] {
            let req = Request::builder()
                .method(method.clone())
                .uri("/default/slack/insights-settings")
                .header("user_id", "root@example.com")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let response = slack_routes().oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{method}");
        }
    }

    /// Requests whose body or query axum's extractors refuse, one per extractor shape.
    fn slack_requests_the_extractors_refuse() -> Vec<Request<Body>> {
        let mut requests = Vec::new();
        for (method, path) in [
            (Method::POST, "/default/slack/install/start"),
            (Method::POST, "/default/slack/installations"),
            (Method::PUT, "/default/slack/installations/I1/credentials"),
            (Method::PUT, "/default/slack/installations/I1/linking"),
            (Method::PUT, "/_meta/slack/installations/I1/org-access"),
            (Method::POST, "/default/slack/link-requests/confirm"),
        ] {
            for (content_type, body) in [("application/json", "{not json"), ("text/plain", "{}")] {
                requests.push(
                    Request::builder()
                        .method(method.clone())
                        .uri(path)
                        .header("user_id", "root@example.com")
                        .header(header::CONTENT_TYPE, content_type)
                        .body(Body::from(body))
                        .unwrap(),
                );
            }
        }
        requests.push(
            Request::builder()
                .uri("/default/slack/manifest?channel_history=maybe")
                .header("user_id", "root@example.com")
                .body(Body::empty())
                .unwrap(),
        );
        requests
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn a_bad_body_or_query_is_still_not_supported_in_the_oss_build() {
        for req in slack_requests_the_extractors_refuse() {
            let what = format!("{} {}", req.method(), req.uri());
            let response = slack_routes().oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{what}");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let json: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(json["message"], "Not Supported", "{what}");
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn enterprise_stubs_refuse_before_reading_the_request_in_the_oss_build() {
        #[rustfmt::skip]
        const ENTERPRISE_STUBS: &[(&str, &str, u16, &str)] = &[
            ("GET", "/api/v2/default/downtimes", 403, "Not Supported"),
            ("POST", "/api/v2/default/downtimes", 403, "Not Supported"),
            ("POST", "/api/v2/default/downtimes/preview", 403, "Not Supported"),
            ("POST", "/api/v2/default/downtimes/resources", 403, "Not Supported"),
            ("POST", "/api/v2/default/downtimes/values", 403, "Not Supported"),
            ("PUT", "/api/v2/default/downtimes/d1", 403, "Not Supported"),
            ("POST", "/api/v2/default/downtimes/d1/cancel", 403, "Not Supported"),
            ("POST", "/api/v2/default/downtimes/d1/extend", 403, "Not Supported"),
            ("POST", "/api/v2/default/downtimes/d1/test", 403, "Not Supported"),
            ("PATCH", "/api/v2/default/downtimes/move", 403, "Not Supported"),
            ("POST", "/api/default/organizations/assume_service_account", 501, "only available in the enterprise version"),
            ("POST", "/api/default/service_streams/_correlate", 403, "Service Discovery is an enterprise-only feature"),
            ("POST", "/api/v2/default/incidents/events", 403, "Not Supported"),
            ("POST", "/api/v2/default/incidents/events/t1", 403, "Not Supported"),
            ("POST", "/api/v2/default/alerts/a1/mute", 403, "Not Supported"),
            ("POST", "/api/v2/default/alerts/a1/mute/d1/extend", 403, "Not Supported"),
            ("POST", "/api/v2/default/alerts/a1/mute/d1/cancel", 403, "Not Supported"),
            ("POST", "/api/default/alerts/deduplication/semantic-groups/preview-diff", 403, "Enterprise feature not available"),
            ("PUT", "/api/default/alerts/deduplication/semantic-groups", 403, "Enterprise feature not available"),
            ("GET", "/api/default/starter_packs/catalog", 403, "Enterprise feature not available"),
            ("POST", "/api/v2/default/alerts/incidents/i1/events/comment", 403, "Not Supported"),
            ("PATCH", "/api/v2/default/alerts/incidents/i1/update", 403, "Not Supported"),
            ("GET", "/api/v2/default/alerts/incidents/i1/rca/runs", 403, "Not Supported"),
            ("GET", "/api/v2/default/alerts/incidents/i1/rca/runs/r1/thread", 403, "Not Supported"),
            ("GET", "/api/v2/default/alerts/incidents/i1/rca/runs/r1/summary", 403, "Not Supported"),
            ("GET", "/api/v2/default/alerts/incidents/i1/rca/live_stream", 403, "Not Supported"),
            ("POST", "/api/v2/default/incidents/integrations", 403, "Not Supported"),
            ("PATCH", "/api/v2/default/incidents/integrations/n1/enable", 403, "Not Supported"),
            ("PATCH", "/api/v2/default/incidents/integrations/n1", 403, "Not Supported"),
            ("POST", "/api/default/roles", 403, "Not Supported"),
            ("DELETE", "/api/default/roles/bulk", 403, "Not Supported"),
            ("PUT", "/api/default/roles/r1", 403, "Not Supported"),
            ("POST", "/api/default/groups", 403, "Not Supported"),
            ("PUT", "/api/default/groups/g1", 403, "Not Supported"),
            ("DELETE", "/api/default/groups/bulk", 403, "Not Supported"),
            ("POST", "/api/default/pipelines/p1/backfill", 403, "Not Supported"),
            ("PUT", "/api/default/pipelines/p1/backfill/j1", 403, "Not Supported"),
            ("POST", "/api/default/status_pages/s1/notices", 403, "require an enterprise license"),
            ("PUT", "/api/default/status_pages/notices/n1", 403, "require an enterprise license"),
            ("POST", "/api/default/status_pages/notices/n1/updates", 403, "require an enterprise license"),
            ("POST", "/api/default/status_pages/notices/n1/mark_false_positive", 403, "require an enterprise license"),
            ("POST", "/api/default/status_pages/s1/domains", 403, "require an enterprise license"),
            ("POST", "/api/default/status_pages/domains/release_shadowed", 403, "require an enterprise license"),
            ("GET", "/api/default/status_pages/domains/installation", 403, "require an enterprise license"),
            ("POST", "/api/default/status_pages/domains/installation/check", 403, "require an enterprise license"),
            ("POST", "/api/default/status_pages/domains/installation/reset_key_check", 403, "require an enterprise license"),
            ("POST", "/api/default/status_pages/domains/installation/recheck_epoch", 403, "require an enterprise license"),
            ("POST", "/api/v2/default/alerts/incidents", 403, "Service incidents require the enterprise build"),
            ("PUT", "/api/default/service_identity/overrides", 403, "Service versions require the enterprise build"),
            ("POST", "/api/default/service_identity/aliases", 403, "Service versions require the enterprise build"),
            ("PUT", "/api/default/service_identity/aliases/k1", 403, "Service versions require the enterprise build"),
            ("POST", "/api/default/service_identity/aliases/_bulk", 403, "Service versions require the enterprise build"),
            ("POST", "/api/default/service_identity/aliases/_undo", 403, "Service versions require the enterprise build"),
        ];
        const BAD_QUERY: &str = "page=zz&page_size=zz&limit=zz&offset=zz&version=zz&start_time=zz&end_time=zz&status=zz&after_seq=zz&run_id=zz";
        const REPEATED_QUERY: &str = "known_version=a&known_version=b&run_id=a&run_id=b&start_time=1&start_time=2&folder=a&folder=b";
        let probes: [(&str, &str, Option<&str>, &'static str); 5] = [
            ("empty object", "", Some("application/json"), "{}"),
            ("bad json", "", Some("application/json"), "{not json"),
            ("no content type", "", None, ""),
            ("bad query", BAD_QUERY, Some("application/json"), "{}"),
            (
                "repeated query",
                REPEATED_QUERY,
                Some("application/json"),
                "{}",
            ),
        ];
        let app = Router::new()
            .nest("/api", service_route_table())
            .merge(basic_routes())
            .nest("/config", config_routes());
        assert!(
            get_config().synthetics.enabled,
            "the status page routes mount only with ZO_SYNTHETICS_ENABLED on"
        );
        let mut wrong = Vec::new();
        for (method, path, status, message) in ENTERPRISE_STUBS {
            for (label, query, content_type, body) in &probes {
                let uri = if query.is_empty() {
                    path.to_string()
                } else {
                    format!("{path}?{query}")
                };
                let mut req = Request::builder()
                    .method(Method::from_bytes(method.as_bytes()).unwrap())
                    .uri(uri)
                    .header("user_id", "root@example.com");
                if let Some(content_type) = content_type {
                    req = req.header(header::CONTENT_TYPE, *content_type);
                }
                let response = app
                    .clone()
                    .oneshot(req.body(Body::from(*body)).unwrap())
                    .await
                    .unwrap();
                let got = response.status().as_u16();
                let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let text = String::from_utf8_lossy(&bytes);
                if got != *status || !text.contains(message) {
                    wrong.push(format!("{method} {path} ({label}): {got} {text}"));
                }
            }
        }
        assert!(
            wrong.is_empty(),
            "stubs read the request before refusing:\n{}",
            wrong.join("\n")
        );
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn model_pricing_writes_reach_their_handlers_in_the_oss_build() {
        let app = Router::new().nest("/api", service_route_table());
        let price = |name: &str| {
            serde_json::json!({
                "name": name, "match_pattern": "(?i)^x$", "enabled": true,
                "tiers": [{"name": "Default", "prices": {"input": 1e-6, "output": 2e-6}}],
            })
            .to_string()
        };
        let cases = [
            (
                "POST",
                "/api/default/llm/models",
                price(""),
                400,
                "Model name is required",
            ),
            (
                "POST",
                "/api/_openobserve/llm/models",
                price("x"),
                403,
                "built-in org",
            ),
        ];
        for (method, path, body, status, message) in cases {
            let req = Request::builder()
                .method(Method::from_bytes(method.as_bytes()).unwrap())
                .uri(path)
                .header("user_id", "root@example.com")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from(body))
                .unwrap();
            let response = app.clone().oneshot(req).await.unwrap();
            let got = response.status().as_u16();
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let text = String::from_utf8_lossy(&bytes);
            assert!(
                got == status && text.contains(message),
                "{method} {path}: {got} {text}"
            );
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn service_streams_routes_answer_403_not_404_in_the_oss_build() {
        let routes = [
            (
                Method::GET,
                "/default/service_streams/_analytics",
                Body::empty(),
            ),
            (
                Method::POST,
                "/default/service_streams/_correlate",
                Body::from(
                    r#"{"source_stream":"s","source_type":"logs","available_dimensions":{}}"#,
                ),
            ),
            (
                Method::DELETE,
                "/default/service_streams/_reset",
                Body::empty(),
            ),
        ];
        for (method, uri, body) in routes {
            let what = format!("{method} {uri}");
            let req = Request::builder()
                .method(method)
                .uri(uri)
                .header("user_id", "root@example.com")
                .header("content-type", "application/json")
                .body(body)
                .unwrap();
            let response = service_streams_routes().oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{what}");
        }
    }

    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn ai_factory_routes_answer_403_not_404_in_the_oss_build() {
        let reads = Router::new()
            .route(
                "/{org_id}/ai_factory/overview",
                get(ai_factory::handler::get_overview),
            )
            .route(
                "/{org_id}/ai_factory/racks/{rack}",
                get(ai_factory::handler::get_rack),
            )
            .route(
                "/{org_id}/ai_factory/incidents/{incident_id}/impact",
                get(ai_factory::handler::get_incident_impact),
            );
        for (app, method, uri) in [
            (
                reads.clone(),
                Method::GET,
                "/default/ai_factory/overview?start=1&end=2",
            ),
            (
                reads.clone(),
                Method::GET,
                "/default/ai_factory/racks/r1?start=1&end=2",
            ),
            (
                reads,
                Method::GET,
                "/default/ai_factory/incidents/i1/impact",
            ),
            (
                ai_factory_settings_routes(),
                Method::GET,
                "/default/ai_factory/settings",
            ),
            (
                ai_factory_settings_routes(),
                Method::PUT,
                "/default/ai_factory/settings",
            ),
            (
                ai_factory_settings_routes(),
                Method::GET,
                "/default/ai_factory/dashboards/facility",
            ),
        ] {
            let what = format!("{method} {uri}");
            let req = Request::builder()
                .method(method)
                .uri(uri)
                .header("user_id", "root@example.com")
                .header("content-type", "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let response = app.oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{what}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_bad_body_or_query_is_404_while_slack_is_off() {
        for req in slack_requests_the_extractors_refuse() {
            let what = format!("{} {}", req.method(), req.uri());
            let response = slack_routes().oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{what}");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let json: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(
                json,
                serde_json::json!({"code": 404, "message": "Slack is not enabled"}),
                "{what}"
            );
        }
    }

    #[test]
    fn a_stream_named_secrets_keeps_normal_audit_handling() {
        for path in [
            "org/secrets/_around",
            "api/org/secrets/_around",
            "org/secrets/_json",
        ] {
            assert!(!is_secret_write(&Method::POST, path), "{path}");
            assert_eq!(audited(Method::POST, path, r#"{"q":"x"}"#), r#"{"q":"x"}"#);
        }
    }

    #[test]
    fn slack_and_one_time_code_writes_are_redacted() {
        for (method, path) in [
            (Method::POST, "org/alerts/destinations/slack/oauth/exchange"),
            (
                Method::POST,
                "api/org/alerts/destinations/slack/oauth/exchange",
            ),
            (Method::POST, "org/oncall/contacts/a@acme.io/verify/confirm"),
            (
                Method::POST,
                "api/org/oncall/contacts/a@acme.io/verify/confirm",
            ),
            (Method::POST, "org/slack/install/exchange"),
            (Method::POST, "org/slack/installations"),
            (Method::PUT, "org/slack/installations/I1/credentials"),
            (Method::POST, "org/slack/connection/confirm"),
            (Method::POST, "org/slack/installations/I1/connection"),
            (Method::POST, "org/slack/link-requests/confirm"),
            (Method::POST, "api/org/slack/installations"),
            (Method::POST, "api/slack/installations"),
        ] {
            assert!(is_secret_write(&method, path), "{method} {path}");
            assert_eq!(
                audited(method, path, r#"{"code":"c-1","state":"s-1"}"#),
                "[REDACTED: secret write]"
            );
        }
        for (method, path) in [
            (Method::POST, "org/alerts/destinations/slack/oauth/start"),
            (Method::POST, "org/oncall/contacts/a@acme.io/verify"),
            (Method::PUT, "org/oncall/contacts/a@acme.io"),
            (Method::GET, "org/slack/installations"),
            (Method::POST, "org/slack/install/start"),
            (Method::POST, "org/slack/installations/I1/connection/start"),
            (Method::DELETE, "org/slack/installations/I1/connection"),
            (Method::POST, "org/slack/installations/I1/link-all"),
            (Method::PUT, "org/slack/installations/I1/linking"),
            (Method::PUT, "_meta/slack/installations/I1/org-access"),
            (Method::GET, "org/slack/installations/I1/credentials"),
            (Method::POST, "org/slack/link-requests/R1/start"),
            (Method::POST, "org/slack/link-requests/R1/resend"),
            (Method::POST, "org/streams/slack/installations"),
            (Method::POST, "slack/installations"),
        ] {
            assert!(!is_secret_write(&method, path), "{method} {path}");
        }
    }

    /// What `audit_middleware` would store, seen from inside the `/api` and base-URI nesting.
    async fn audited_through_the_router(
        base: &str,
        method: Method,
        uri: &str,
        body: &str,
    ) -> String {
        audited_through(slack_routes(), base, method, uri, body).await
    }

    async fn audited_through(
        routes: Router,
        base: &str,
        method: Method,
        uri: &str,
        body: &str,
    ) -> String {
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let record = {
            let seen = seen.clone();
            move |request: Request<Body>, next: Next| {
                let seen = seen.clone();
                async move {
                    let path = audited_path(request.uri());
                    let method = request.method().clone();
                    let route = matched_route(&request);
                    let (parts, body) = request.into_parts();
                    let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap();
                    seen.lock().unwrap().push(audit_body(
                        &method,
                        &path,
                        route.as_deref(),
                        None,
                        bytes.to_vec(),
                    ));
                    next.run(Request::from_parts(parts, Body::from(bytes)))
                        .await
                }
            }
        };
        let api = Router::new().nest("/api", routes.layer(middleware::from_fn(record)));
        let app = if base.is_empty() {
            api
        } else {
            Router::new().nest(base, api)
        };
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header("user_id", "root@example.com")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        app.oneshot(req).await.unwrap();
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 1, "{uri} reached the audit layer once");
        seen[0].clone()
    }

    #[cfg(feature = "enterprise")]
    const AUDIT_ROOT: &str = "root-audit@example.com";
    #[cfg(feature = "enterprise")]
    const ENGINEER: &str = "eng@staff.test";
    #[cfg(feature = "enterprise")]
    const REASON: &str = "Checking a stalled ingest";

    /// Auditing on, [`AUDIT_ROOT`] the root user, and a live root session; answers its cookie.
    #[cfg(feature = "enterprise")]
    async fn root_session_audit() -> String {
        // SAFETY: nextest runs each test alone in its process; config is read after this.
        unsafe {
            std::env::set_var("O2_AUDIT_ENABLED", "true");
            std::env::set_var("ZO_ROOT_USER_EMAIL", AUDIT_ROOT);
            std::env::set_var("O2_SSO_ADMIN_DOMAIN", "staff.test");
        }
        config::refresh_config().unwrap();
        o2_enterprise::enterprise::common::config::refresh_config().unwrap();
        o2_dex::config::refresh_config().unwrap();
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        let _ =
            openobserve_core::organization::check_and_create_org_without_ofga(config::DEFAULT_ORG)
                .await;
        let _ = db::user::add(&config::meta::user::DBUser {
            email: AUDIT_ROOT.to_string(),
            password: openobserve_core::auth::get_hash("Complexpass#123", "root-salt"),
            salt: "root-salt".to_string(),
            first_name: "root".to_string(),
            last_name: String::new(),
            is_external: false,
            organizations: vec![config::meta::user::UserOrg {
                role: config::meta::user::UserRole::Root,
                name: config::DEFAULT_ORG.to_string(),
                org_name: config::DEFAULT_ORG.to_string(),
                token: "root-token".to_string(),
                rum_token: None,
            }],
            password_ext: None,
        })
        .await;
        let _ = db::user::cache().await;
        let _ = db::org_users::cache().await;
        let session = format!(
            "{}{}",
            o2_enterprise::enterprise::support_session::SUPPORT_SESSION_PREFIX,
            serde_json::json!({
                "email": ENGINEER, "request_id": "sr-audit", "org": "default", "reason": REASON,
            })
        );
        infra::table::sessions::set_with_expiry(
            "rs-audit",
            &session,
            0,
            now_micros() + 3_600_000_000,
        )
        .await
        .unwrap();
        let tokens = r#"{"access_token":"session rs-audit","refresh_token":""}"#;
        format!("auth_tokens={}", config::utils::base64::encode(tokens))
    }

    /// The rows the audit buffer holds, which it then forgets.
    #[cfg(feature = "enterprise")]
    async fn drain_audit_rows() -> Vec<Value> {
        let rows = std::sync::Arc::new(std::sync::Mutex::new(vec![]));
        let sink = rows.clone();
        o2_enterprise::enterprise::common::auditor::publish_existing_audits("_meta", |req, _| {
            let sink = sink.clone();
            async move {
                let batch: Vec<Value> = serde_json::from_slice(&req.data.expect("rows").data)?;
                sink.lock().unwrap().extend(batch);
                Ok(Default::default())
            }
        })
        .await;
        std::mem::take(&mut *rows.lock().unwrap())
    }

    #[cfg(feature = "enterprise")]
    fn root_basic_auth() -> String {
        let credentials = format!("{AUDIT_ROOT}:Complexpass#123");
        format!("Basic {}", config::utils::base64::encode(&credentials))
    }

    #[cfg(feature = "enterprise")]
    fn names_the_engineer(row: &Value) -> bool {
        row["user_email"] == ENGINEER
            && row["actor"] == ENGINEER
            && row["on_behalf_of"] == AUDIT_ROOT
            && row["agent_session_id"].as_str().map(str::len) == Some(16)
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn search_in_a_root_session_is_audited_under_the_engineer() {
        let cookie = root_session_audit().await;
        // As in the search handler, the search's own outcome row is written by a spawned task.
        let search = || async {
            let row = AuditMessage {
                user_email: AUDIT_ROOT.to_string(),
                org_id: "default".to_string(),
                _timestamp: now_micros(),
                protocol: Protocol::Http,
                login_ip: None,
                user_agent: None,
                response_meta: ResponseMeta {
                    http_method: "POST".to_string(),
                    http_path: "/api/default/_search_stream".to_string(),
                    http_body: String::new(),
                    http_query_params: String::new(),
                    http_response_code: 200,
                    error_msg: None,
                    trace_id: None,
                },
                delegated: None,
                mobile: None,
                fleet_id: None,
                target: None,
                v2: Default::default(),
            };
            audit_ctx::spawn(audit(row)).await.unwrap();
            "ok"
        };
        let app = Router::new()
            .route("/{org_id}/_search_stream", post(search))
            .route("/{org_id}/ai/chat_stream", post(|| async { "ok" }))
            .layer(middleware::from_fn(audit_middleware));
        let request = |cookie: Option<&str>| {
            let builder = Request::post("/default/_search_stream").header("user_id", AUDIT_ROOT);
            let builder = match cookie {
                Some(cookie) => builder.header(header::COOKIE, cookie),
                None => builder,
            };
            builder.body(Body::from("{}")).unwrap()
        };
        drain_audit_rows().await;

        app.clone().oneshot(request(Some(&cookie))).await.unwrap();
        let rows = drain_audit_rows().await;
        assert_eq!(
            rows.len(),
            2,
            "the layer's row and the search's own: {rows:#?}"
        );
        assert!(rows.iter().all(names_the_engineer), "{rows:#?}");
        let with_reason: Vec<_> = rows.iter().filter(|row| row["reason"] == REASON).collect();
        assert_eq!(with_reason.len(), 1, "{rows:#?}");
        assert_eq!(with_reason[0]["http_path"], "default/_search_stream");

        let chat = Request::post("/default/ai/chat_stream")
            .header("user_id", AUDIT_ROOT)
            .header(header::COOKIE, &cookie)
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                r#"{"messages":[{"role":"user","content":"private customer prompt"}]}"#,
            ))
            .unwrap();
        app.clone().oneshot(chat).await.unwrap();
        let rows = drain_audit_rows().await;
        assert_eq!(rows.len(), 1, "{rows:#?}");
        assert!(names_the_engineer(&rows[0]), "{rows:#?}");
        assert!(
            !rows[0].to_string().contains("private customer"),
            "{rows:#?}"
        );

        // Outside a root session the layer skips a search, which names its own caller.
        app.oneshot(request(None)).await.unwrap();
        let rows = drain_audit_rows().await;
        assert_eq!(rows.len(), 1, "{rows:#?}");
        assert_eq!(rows[0]["user_email"], AUDIT_ROOT);
        assert!(rows[0].get("on_behalf_of").is_none(), "{rows:#?}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn node_route_in_a_root_session_is_audited() {
        let cookie = root_session_audit().await;
        drain_audit_rows().await;
        let request = Request::get("/node/status")
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap();
        let response = basic_routes().oneshot(request).await.unwrap();
        assert_ne!(response.status(), StatusCode::UNAUTHORIZED);
        let rows = drain_audit_rows().await;
        assert_eq!(rows.len(), 1, "{rows:#?}");
        assert!(names_the_engineer(&rows[0]), "{rows:#?}");
        assert_eq!(rows[0]["reason"], REASON);

        let request = Request::get("/node/status")
            .header(header::AUTHORIZATION, root_basic_auth())
            .body(Body::empty())
            .unwrap();
        let response = basic_routes().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let rows = drain_audit_rows().await;
        assert!(rows.is_empty(), "outside a root session: {rows:#?}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn proxy_in_a_root_session_is_audited() {
        // SAFETY: as in `root_session_audit`, which reloads the config after this.
        unsafe { std::env::set_var("ZO_SSRF_ALLOW_LOOPBACK", "true") };
        let cookie = root_session_audit().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = format!("http://{}/font.woff", listener.local_addr().unwrap());
        let asset = Router::new().fallback(|| async { "font" });
        tokio::spawn(async move { axum::serve(listener, asset).await });
        drain_audit_rows().await;
        let request = Request::get(format!("/proxy/default/{target}"))
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap();
        let response = proxy_routes(true).oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let rows = drain_audit_rows().await;
        assert_eq!(rows.len(), 1, "{rows:#?}");
        assert!(names_the_engineer(&rows[0]), "{rows:#?}");
        assert_eq!(rows[0]["org_id"], "default", "{rows:#?}");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn config_reload_row_never_names_root_alone() {
        let cookie = root_session_audit().await;
        drain_audit_rows().await;
        let request = Request::get("/reload")
            .header(header::COOKIE, &cookie)
            .body(Body::empty())
            .unwrap();
        let response = config_routes().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let rows = drain_audit_rows().await;
        assert_eq!(
            rows.len(),
            2,
            "the layer's row and the reload's own: {rows:#?}"
        );
        assert!(rows.iter().all(names_the_engineer), "{rows:#?}");

        let request = Request::get("/reload")
            .header(header::AUTHORIZATION, root_basic_auth())
            .body(Body::empty())
            .unwrap();
        let response = config_routes().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let rows = drain_audit_rows().await;
        assert_eq!(rows.len(), 1, "the reload's own row only: {rows:#?}");
        assert_eq!(rows[0]["user_email"], AUDIT_ROOT);
    }

    #[tokio::test]
    async fn a_slack_secret_write_is_redacted_as_the_audit_layer_sees_it() {
        let secret =
            r#"{"code":"c-1","state":"s-1","client_secret":"cs-1","signing_secret":"ss-1"}"#;
        for (base, method, uri) in [
            ("", Method::POST, "/api/default/slack/install/exchange"),
            ("", Method::POST, "/api/default/slack/installations"),
            (
                "",
                Method::PUT,
                "/api/default/slack/installations/I1/credentials",
            ),
            ("", Method::POST, "/api/default/slack/connection/confirm"),
            (
                "",
                Method::POST,
                "/api/default/slack/installations/I1/connection",
            ),
            ("", Method::POST, "/api/default/slack/link-requests/confirm"),
            (
                "/o2",
                Method::POST,
                "/o2/api/default/slack/install/exchange",
            ),
            (
                "/o2",
                Method::PUT,
                "/o2/api/api/slack/installations/I1/credentials",
            ),
        ] {
            let stored = audited_through_the_router(base, method.clone(), uri, secret).await;
            assert_eq!(stored, "[REDACTED: secret write]", "{method} {uri}");
        }
        let start = audited_through_the_router(
            "",
            Method::POST,
            "/api/default/slack/install/start",
            r#"{"source":"settings"}"#,
        )
        .await;
        assert_eq!(start, r#"{"source":"settings"}"#);
    }

    #[tokio::test]
    async fn no_secret_store_route_audits_its_value_or_credential() {
        const ROUTES: [&str; 5] = [
            "/{org_id}/secrets",
            "/{org_id}/secrets/backends",
            "/{org_id}/secrets/backends/{backend_id}",
            "/{org_id}/secrets/backends/{backend_id}/test",
            "/{org_id}/secrets/{secret_id}",
        ];
        let source = include_str!("mod.rs");
        let any_verb = || {
            get(|| async {})
                .post(|| async {})
                .put(|| async {})
                .patch(|| async {})
                .delete(|| async {})
        };
        let mut store = Router::new();
        for route in ROUTES {
            assert!(
                source.contains(&format!(".route(\"{route}\", ")),
                "{route} is registered"
            );
            store = store.route(route, any_verb());
        }
        let body = r#"{"name":"db","value":"sv-plain-1","credential":{"secret_access_key":"cr-plain-1"},"config":{"token":"cf-plain-1"}}"#;
        for (method, uri) in [
            (Method::POST, "/api/default/secrets"),
            (Method::PUT, "/api/default/secrets/sec1"),
            (Method::PATCH, "/api/default/secrets/sec1"),
            (Method::DELETE, "/api/default/secrets/sec1"),
            (Method::POST, "/api/default/secrets/backends"),
            (Method::PUT, "/api/default/secrets/backends/b1"),
            (Method::POST, "/api/default/secrets/backends/b1/test"),
        ] {
            for base in ["", "/o2"] {
                let uri = format!("{base}{uri}");
                let stored = audited_through(store.clone(), base, method.clone(), &uri, body).await;
                assert_eq!(stored, "[REDACTED: secret write]", "{method} {uri}");
            }
        }
        let stream = Router::new().route("/{org_id}/{stream_name}/_json", post(|| async {}));
        let ingested = r#"[{"value":"row"}]"#;
        let kept = audited_through(
            stream,
            "",
            Method::POST,
            "/api/default/secrets/_json",
            ingested,
        )
        .await;
        assert_eq!(
            kept, ingested,
            "a stream named secrets keeps its audit body"
        );
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_delegated_chat_is_audited_without_the_question() {
        let body = br#"{"messages":[{"role":"user","content":"why is checkout slow?"}],"context":{"currentPage":"slack"}}"#;
        let stored =
            delegated_chat_audit_body(&Method::POST, "org/ai/chat", true, Some("T0:C0:Ev1"), body)
                .expect("a delegated /ai/chat gets the Slack record");
        assert!(!stored.contains("checkout"), "{stored}");
        let json: Value = serde_json::from_str(&stored).unwrap();
        assert_eq!(json["messages"], "[REDACTED: slack]");
        assert_eq!(json["slack_event"], "T0:C0:Ev1");
        assert_eq!(json["context"]["currentPage"], "slack");
        for (method, path, delegated) in [
            (Method::POST, "org/ai/chat", false),
            (Method::POST, "org/ai/chat_stream", true),
            (Method::POST, "org/ai/chats", true),
            (Method::GET, "org/ai/chat", true),
            (Method::POST, "org/streams/ai/chat", true),
        ] {
            assert_eq!(
                delegated_chat_audit_body(&method, path, delegated, None, body),
                None,
                "{method} {path} delegated={delegated}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn toolset_discovery_bodies_never_reach_the_generic_audit() {
        assert!(audits_itself("api/acme/ai/toolsets/_discover"));
        assert!(audits_itself("api/acme/ai/chat_stream"));
        assert!(audits_itself("api/v2/acme/ai/memory/agent_edits"));
        assert!(audits_itself("api/v2/acme/ai/toolsets/evaluate"));
        assert!(!audits_itself("api/acme/ai/toolsets"));
        assert!(!audits_itself("api/acme/ai/toolsets/t1"));
        for write in ["seed", "allow", "remap", "republish", "binding-id"] {
            assert!(
                audits_itself(&format!("_meta/sso_bindings/{write}")),
                "{write}"
            );
        }
        assert!(!audits_itself("_meta/sso_bindings"), "the list is no write");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn toolset_sign_in_and_shared_app_writes_audit_themselves() {
        for path in [
            "acme/ai/toolsets/t1/oauth/start",
            "acme/ai/toolsets/t1/oauth/exchange",
            "acme/ai/toolsets/t1/oauth/disconnect",
            "_meta/ai/toolsets/shared_apps/slack",
            "_meta/ai/toolsets/shared_apps_settings",
            "acme/ai/toolsets/shared_apps/slack",
        ] {
            assert!(audits_itself(path), "{path}");
        }
        for path in [
            "acme/ai/toolsets/oauth/redirect_uri",
            "acme/ai/toolsets/t1/oauth",
            "acme/ai/toolsets/t1/test",
            "acme/ai/toolsets/t1/memory",
            "acme/ai/toolsets/t1",
            "acme/ai/toolsets/start",
            "_meta/ai/toolsets/shared_apps",
            "_meta/ai/toolsets/shared_apps/available",
            "acme/alerts/oauth/start",
            "acme/x/toolsets/t1/oauth/start",
        ] {
            assert!(!audits_itself(path), "{path}");
        }
    }

    fn audited(method: Method, path: &str, body: &str) -> String {
        audit_body(&method, path, None, None, body.as_bytes().to_vec())
    }

    #[test]
    fn ai_chat_content_never_reaches_the_audit_body_but_its_ids_do() {
        const MARK: &str = "zq-marker-7731";
        let cases = [
            (
                Method::POST,
                "default/ai/chats/import",
                serde_json::json!({"chats": [{
                    "client_id": "c-1", "title": MARK, "origin": "none", "created": 1,
                    "turns": [{"turn_id": "t-1", "user": {"text": MARK},
                        "frames": [{"type": "message_delta", "content": MARK}]}],
                }]}),
                vec!["c-1"],
            ),
            (
                Method::POST,
                "api/default/ai/chats/seeded",
                serde_json::json!({"session_id": "s-1", "title": MARK, "agent_type": "o2-ai",
                    "origin": "logs", "turns": [{"user": {"text": MARK}}]}),
                vec!["s-1"],
            ),
            (
                Method::PATCH,
                "default/ai/chats/s-1",
                serde_json::json!({"title": MARK, "pinned": true}),
                vec!["\"pinned\":true"],
            ),
            (
                Method::POST,
                "default/ai/feedback",
                serde_json::json!({"session_id": "s-1", "turn_id": "t-1", "rating": "thumbs_down",
                    "comment": MARK, "message": {"content": MARK}}),
                vec!["s-1", "t-1"],
            ),
            (
                Method::POST,
                "default/ai/confirm/s-1",
                serde_json::json!({"id": "apr_1", "approved": false, "reply": MARK,
                    "items": ["x-1"]}),
                vec!["apr_1", "\"approved\":false"],
            ),
            (
                Method::POST,
                "api/default/ai/chats/s-1/steer",
                serde_json::json!({"text": MARK, "turn_id": "t-1", "steer_id": "st-1"}),
                vec!["t-1", "st-1"],
            ),
            (
                Method::POST,
                "api/v2/default/alerts/incidents/i-1/rca/runs/r-1/steer",
                serde_json::json!({"text": MARK, "kind": "message"}),
                vec![],
            ),
        ];
        for (method, path, body, kept) in cases {
            let stored = audited(method.clone(), path, &body.to_string());
            assert!(!stored.contains(MARK), "{method} {path}: {stored}");
            for id in kept {
                assert!(stored.contains(id), "{method} {path} lost {id}: {stored}");
            }
        }
        let other = audited(Method::GET, "default/ai/chats/s-1", r#"{"title":"kept"}"#);
        assert!(other.contains("kept"), "{other}");
    }

    #[test]
    fn audit_body_drops_header_values_under_any_headers_field() {
        let body = audited(
            Method::POST,
            "api/default/scorers",
            r#"{"params":{"custom_headers":[{"key":"X-Api-Key","value":"hv-1"}]}}"#,
        );
        assert!(!body.contains("hv-1"), "{body}");
    }

    #[test]
    fn audit_body_keeps_identifiers_that_merely_end_in_key() {
        let body = audited(
            Method::POST,
            "api/default/settings/v2",
            r#"{"setting_key":"theme","setting_value":"dark","group_key":"g-1","idempotency_key":"i-1"}"#,
        );
        for kept in ["theme", "dark", "g-1", "i-1"] {
            assert!(body.contains(kept), "{kept} lost: {body}");
        }
    }

    #[test]
    fn audit_body_keeps_form_queries_but_drops_form_secrets() {
        let body = audit_body(
            &Method::POST,
            "api/default/prometheus/api/v1/query_range",
            None,
            Some("application/x-www-form-urlencoded"),
            b"query=up%7Bjob%3D%22api%22%7D&start=1&password=pf-1".to_vec(),
        );
        assert!(
            body.contains("up%7Bjob") || body.contains(r#"up{job="api"}"#),
            "{body}"
        );
        assert!(body.contains("start=1"), "{body}");
        assert!(!body.contains("pf-1"), "{body}");
    }

    #[test]
    fn audit_body_drops_user_passwords_but_keeps_who_was_changed() {
        let created = audited(
            Method::POST,
            "api/default/users",
            r#"{"email":"new@example.com","password":"Created#Pass1","role":"admin"}"#,
        );
        assert!(!created.contains("Created#Pass1"), "{created}");
        assert!(
            created.contains("new@example.com") && created.contains("admin"),
            "{created}"
        );

        let changed = audited(
            Method::PUT,
            "api/default/users/new@example.com",
            r#"{"change_password":true,"old_password":"Old#Pass1","new_password":"New#Pass2"}"#,
        );
        assert!(!changed.contains("Old#Pass1"), "{changed}");
        assert!(!changed.contains("New#Pass2"), "{changed}");
        assert!(changed.contains(r#""change_password":true"#), "{changed}");
    }

    #[test]
    fn audit_body_keeps_only_the_origin_of_a_url_field() {
        let path = "api/default/alerts/destinations/test";
        for (body, kept) in [
            (
                r#"{"url":"http://user:pw@svc.ns:8080/x?token=abc"}"#,
                r#"{"url":"http://svc.ns:8080"}"#,
            ),
            (
                r#"{"url":"https://hooks.slack.com/services/T0/B0/XYZSECRET"}"#,
                r#"{"url":"https://hooks.slack.com"}"#,
            ),
            (
                r#"{"webhook":{"endpoint":"https://hooks.example.com/x?token=ep-1"}}"#,
                r#"{"webhook":{"endpoint":"https://hooks.example.com"}}"#,
            ),
            (r#"{"url":"svc.ns/x?token=abc"}"#, r#"{"url":"[REDACTED]"}"#),
            (
                r#"{"url":"https://abc123.m.pipedream.net/x"}"#,
                r#"{"url":"[REDACTED]"}"#,
            ),
            (
                r#"{"url":{"href":"http://svc.ns/x?token=abc"}}"#,
                r#"{"url":"[REDACTED]"}"#,
            ),
            (
                r#"{"headers":{"Authorization":"Bearer tok-123"},"access_token":"t-1"}"#,
                r#"{"headers":"[REDACTED]","access_token":"[REDACTED]"}"#,
            ),
        ] {
            assert_eq!(audited(Method::POST, path, body), kept, "{body}");
        }
        let form = audit_body(
            &Method::POST,
            path,
            None,
            Some("application/x-www-form-urlencoded"),
            b"url=http%3A%2F%2Fuser%3Apw%40svc.ns%3A8080%2Fx%3Ftoken%3Dabc&name=n".to_vec(),
        );
        assert_eq!(form, "url=http%3A%2F%2Fsvc.ns%3A8080&name=n");
    }

    #[test]
    fn a_failed_call_is_audited_only_when_it_is_a_403_or_an_outbound_test() {
        let outbound = OutboundAudit("http://svc.ns:8080 timeout".to_string());
        let headers = header::HeaderMap::new();
        for (status, outbound, audited) in [
            (StatusCode::OK, None, true),
            (StatusCode::FOUND, None, true),
            (StatusCode::FORBIDDEN, None, true),
            (StatusCode::UNAUTHORIZED, None, false),
            (StatusCode::BAD_REQUEST, None, false),
            (StatusCode::BAD_REQUEST, Some(&outbound), true),
            (StatusCode::INTERNAL_SERVER_ERROR, Some(&outbound), true),
        ] {
            assert_eq!(
                audits_response(status, &headers, outbound),
                audited,
                "{status}"
            );
        }
    }

    #[test]
    fn an_authz_outage_503_is_audited_but_a_plain_503_is_not() {
        let outage = openobserve_core::authz::unavailable::authz_unavailable_response(
            openobserve_core::authz::unavailable::UnavailableReason::Timeout.into(),
        );
        assert_eq!(outage.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert!(authz_unavailable(outage.status(), outage.headers()));
        assert!(audits_response(outage.status(), outage.headers(), None));

        let plain = header::HeaderMap::new();
        assert!(!audits_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &plain,
            None
        ));
        let mut other = header::HeaderMap::new();
        other.insert(AUTHZ_HEADER, header::HeaderValue::from_static("ok"));
        assert!(!audits_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &other,
            None
        ));
        assert!(audits_response(StatusCode::FORBIDDEN, &plain, None));
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_auth_layer_refusal_or_outage_is_audited_with_the_verified_caller() {
        let parts = |method: Method, uri: &str| {
            let (mut parts, ()) = axum::http::Request::builder()
                .method(method)
                .uri(uri)
                .header("user-agent", "AuditTest/1.0")
                .body(())
                .unwrap()
                .into_parts();
            parts.extensions.insert(config::axum::middlewares::RealIp(
                "198.51.100.7".parse().unwrap(),
            ));
            parts
        };
        let refused = parts(Method::DELETE, "/default/alerts/a1");
        let forbidden = StatusCode::FORBIDDEN;
        let row = refusal_audit(
            &refused,
            "viewer@example.com",
            forbidden,
            "Unauthorized Access",
            None,
            7,
        )
        .unwrap();
        assert_eq!(row.user_email, "viewer@example.com");
        assert_eq!(row.org_id, "default");
        assert_eq!(row._timestamp, 7);
        assert_eq!(row.login_ip.as_deref(), Some("198.51.100.7"));
        assert_eq!(row.user_agent.as_deref(), Some("AuditTest/1.0"));
        assert_eq!(row.response_meta.http_method, "DELETE");
        assert_eq!(row.response_meta.http_path, "default/alerts/a1");
        assert_eq!(row.response_meta.http_response_code, 403);
        assert_eq!(row.response_meta.http_body, "");
        assert_eq!(
            row.response_meta.error_msg.as_deref(),
            Some("Unauthorized Access")
        );

        let chat = parts(Method::POST, "/default/ai/chat");
        assert!(
            refusal_audit(&chat, "viewer@example.com", forbidden, "Forbidden", None, 7).is_none()
        );
        let stream = parts(Method::POST, "/default/_search_stream");
        assert!(
            refusal_audit(
                &stream,
                "viewer@example.com",
                forbidden,
                "Forbidden",
                None,
                7
            )
            .is_none()
        );
        let binding = parts(Method::POST, "/_meta/sso_bindings/allow");
        assert!(
            refusal_audit(
                &binding,
                "viewer@example.com",
                forbidden,
                "Forbidden",
                None,
                7
            )
            .is_some(),
            "a binding write refused before its handler is still audited"
        );
        let exchange = parts(Method::POST, "/default/ai/toolsets/t1/oauth/exchange");
        assert!(
            refusal_audit(
                &exchange,
                "viewer@example.com",
                forbidden,
                "Forbidden",
                None,
                7
            )
            .is_some(),
            "a sign-in step refused before its handler is still audited"
        );

        let outage = AuthError::authz_unavailable(
            Some("viewer@example.com".to_string()),
            openobserve_core::authz::unavailable::UnavailableReason::Timeout.into(),
        );
        let (user_email, status, message, mobile) = auth_error_audit(&outage).unwrap();
        let row = refusal_audit(&refused, user_email, status, message, mobile, 7).unwrap();
        assert_eq!(row.user_email, "viewer@example.com");
        assert_eq!(row.response_meta.http_response_code, 503);
        assert_eq!(
            row.response_meta.error_msg.as_deref(),
            Some("authz_unavailable")
        );
        let unauthorized = AuthError::Unauthorized("no".to_string());
        assert!(auth_error_audit(&unauthorized).is_none());
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn a_synthetics_runner_s_own_calls_skip_the_audit_but_check_edits_do_not() {
        for (method, route, path, skipped) in [
            (Method::POST, "/jobs/lease", "/jobs/lease", true),
            (Method::POST, "/jobs/resolve", "/jobs/resolve", true),
            (Method::POST, "/jobs/ack", "/jobs/ack", true),
            (
                Method::POST,
                "/jobs/artifact-urls",
                "/jobs/artifact-urls",
                true,
            ),
            (Method::POST, "/jobs/upload", "/jobs/upload", true),
            (Method::POST, "/agent/register", "/agent/register", true),
            (Method::POST, "/agent/heartbeat", "/agent/heartbeat", true),
            (Method::POST, "", "", false),
            (Method::DELETE, "", "", false),
            (Method::PUT, "/{id}", "/jobs", false),
            (Method::DELETE, "/{id}", "/agent", false),
            (Method::GET, "/{id}/runs", "/jobs/runs", false),
            (Method::POST, "/variables", "/variables", false),
            (Method::GET, "/agent-setup", "/agent-setup", false),
        ] {
            let route = format!("/api/{{org_id}}/synthetics{route}");
            let path = format!("default/synthetics{path}");
            assert_eq!(
                skips_audit(&method, &path, Some(&route)),
                skipped,
                "{method} {route}"
            );
        }
    }

    /// A5-R8: a role refusal of an `o2m.` call names its session and install; others none.
    #[cfg(feature = "enterprise")]
    #[test]
    fn a_refused_mobile_call_s_record_names_its_session_and_install() {
        let (parts, ()) = axum::http::Request::builder()
            .method(Method::POST)
            .uri("/acme/oncall/responses/resp_1/acknowledge")
            .body(())
            .unwrap()
            .into_parts();
        let caller = MobileCaller {
            session_id: "s_1".into(),
            install_id: "i_1".into(),
        };
        let row = refusal_audit(
            &parts,
            "ana@example.com",
            StatusCode::FORBIDDEN,
            "Unauthorized Access",
            Some(&caller),
            7,
        );
        let stored = serde_json::to_value(row.unwrap()).unwrap();
        assert_eq!(
            stored["mobile"],
            serde_json::json!({"session_id": "s_1", "install_id": "i_1"})
        );
        let row = refusal_audit(
            &parts,
            "ana@example.com",
            StatusCode::FORBIDDEN,
            "Unauthorized Access",
            None,
            7,
        );
        let stored = serde_json::to_value(row.unwrap()).unwrap();
        assert!(stored.get("mobile").is_none(), "{stored}");
    }

    /// A5-R2: the middleware's row of an `o2m.` call names its session and install; others none.
    #[cfg(feature = "enterprise")]
    #[test]
    fn a_mobile_call_s_record_names_its_session_and_install() {
        let caller = MobileCaller {
            session_id: "s_1".into(),
            install_id: "i_1".into(),
        };
        let stored = serde_json::to_value(mobile_audit(Some(&caller))).unwrap();
        assert_eq!(
            stored,
            serde_json::json!({"session_id": "s_1", "install_id": "i_1"})
        );
        assert!(mobile_audit(None).is_none());
    }

    /// A5-R5: a proof-failed `o2m.` call is a 401 before `audit_middleware`, with no caller set.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_proof_failed_mobile_call_never_reaches_the_audit_layer() {
        let (mut parts, ()) = axum::http::Request::builder()
            .method(Method::POST)
            .uri("/acme/oncall/responses/resp_1/acknowledge")
            .body(())
            .unwrap()
            .into_parts();
        let auth = openobserve_api_common::auth::mobile::MobileAuth {
            caller: MobileCaller {
                session_id: "s_1".into(),
                install_id: "i_1".into(),
            },
            device_public_key: "k1".into(),
            access_token: "o2m.unproven".into(),
            prev_pending: false,
        };
        let refused = admit_mobile(&mut parts, Body::from("{}"), auth)
            .await
            .unwrap_err();
        assert_eq!(refused.status(), StatusCode::UNAUTHORIZED);
        assert!(parts.extensions.get::<MobileCaller>().is_none());
        assert!(!audits_response(refused.status(), refused.headers(), None));
    }

    #[test]
    fn audit_body_redacts_secret_fields_at_any_depth() {
        let body = audited(
            Method::PUT,
            "api/default/settings",
            r#"{"items":[{"api_key":"k-1"}],"config":{"client_secret":"s-1","access_token":"t-1","passcode":"p-1","name":"kept"},"accept_proof":"a-1","max_tokens":5}"#,
        );
        for secret in ["k-1", "s-1", "t-1", "p-1", "a-1"] {
            assert!(!body.contains(secret), "{secret} leaked: {body}");
        }
        assert!(
            body.contains(r#""max_tokens":5"#) && body.contains("kept"),
            "{body}"
        );
    }

    /// A5-R1: the app's keys, codes and tokens are redacted; its ids and public key stay.
    #[test]
    fn the_app_s_payload_key_and_pairing_code_are_redacted() {
        for (field, redacted) in [
            ("payload_key", true),
            ("payloadKey", true),
            ("pairing_code", true),
            ("pairing-code", true),
            ("access_token", true),
            ("refresh_token", true),
            ("push_token", true),
            ("device_public_key", false),
            ("install_id", false),
            ("registration_id", false),
            ("match_number", false),
            ("code_id", false),
        ] {
            assert_eq!(is_secret_field(field), redacted, "{field}");
        }
        for (method, path, body, field) in [
            (
                Method::PUT,
                "api/acme/oncall/my/devices/i_1",
                r#"{"platform":2,"push_token":"t-1","payload_key":"pk-1","device_name":"Pixel 8"}"#,
                "payload_key",
            ),
            (
                Method::POST,
                "api/v1/mobile/pair",
                r#"{"pairing_code":"pc-1","install_id":"i_1"}"#,
                "pairing_code",
            ),
        ] {
            let stored: Value = serde_json::from_str(&audited(method, path, body)).unwrap();
            assert_eq!(stored[field], "[REDACTED]", "{path}: {stored}");
        }
        let register = serde_json::json!({
            "platform": 2, "device_type": "phone", "push_token": "t-1", "payload_key": "pk-1",
            "device_name": "Pixel 8", "os_version": "Android 15", "app_version": "1.0.0",
            "sound": "default", "ring_through": 1, "critical_alerts": true,
            "health": {"notifications": "granted"},
        });
        let stored: Value = serde_json::from_str(&audited(
            Method::PUT,
            "api/acme/oncall/my/devices/i_1",
            &register.to_string(),
        ))
        .unwrap();
        let mut want = register;
        want["push_token"] = "[REDACTED]".into();
        want["payload_key"] = "[REDACTED]".into();
        assert_eq!(stored, want);
    }

    #[test]
    fn a_toolset_write_s_credentials_never_reach_the_audit() {
        let body = audited(
            Method::PUT,
            "api/acme/ai/toolsets/t1",
            r#"{"description":"kept","data":{"url":"https://m.example/mcp?k=u-1",
                "headers":{"DD-API-KEY":"h-1","X-Tenant":"h-2"},
                "auth":{"type":"oauth_client_credentials","token_url":"https://s.example/t?k=t-1",
                    "client_id":"c-1","client_secret":"s-1","extra_params":{"assertion":"e-1"}},
                "allowed_tools":["search_logs"]}}"#,
        );
        for secret in ["u-1", "h-1", "h-2", "t-1", "c-1", "s-1", "e-1"] {
            assert!(!body.contains(secret), "{secret} leaked: {body}");
        }
        assert_eq!(body, "[REDACTED: secret write]");
    }

    #[test]
    fn audit_body_never_stores_a_body_it_cannot_parse() {
        let body = audited(Method::POST, "api/default/users", "password=Form#Pass1");
        assert!(!body.contains("Form#Pass1"), "{body}");
        assert_eq!(audited(Method::POST, "api/default/users", ""), "");
    }

    #[test]
    fn audit_body_keeps_the_route_level_rules() {
        const DROPPED: &str = "[REDACTED: secret write]";
        let cipher_key = r#"{"name":"k1","key":{"store":{"type":"local","local":"key-1"}}}"#;
        for (method, path, body, want) in [
            (
                Method::PUT,
                "api/org/prompts/settings/secret",
                r#"{"secret":"x"}"#,
                DROPPED,
            ),
            (Method::POST, "license", r#"{"key":"lic-1"}"#, DROPPED),
            (Method::POST, "org/cipher_keys", cipher_key, DROPPED),
            (Method::PUT, "api/org/cipher_keys/k1", cipher_key, DROPPED),
            (
                Method::DELETE,
                "org/cipher_keys/bulk",
                r#"{"ids":["k1"]}"#,
                r#"{"ids":["k1"]}"#,
            ),
            (
                Method::POST,
                "license/refresh",
                r#"{"key":"k"}"#,
                r#"{"key":"k"}"#,
            ),
            (Method::POST, "api/org/settings/logo", "png", "cG5n"),
        ] {
            assert_eq!(audited(method.clone(), path, body), want, "{method} {path}");
        }
    }

    async fn text(response: Response) -> String {
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        String::from_utf8(body.to_vec()).unwrap()
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_license_and_a_contract_denial_carry_their_own_codes() {
        for (denial, code, keys) in [
            (
                Denial::License(vec![Feature::Oncall, Feature::Logs]),
                40001,
                "oncall, logs",
            ),
            (Denial::Contract(vec![Feature::Oncall]), 40002, "oncall"),
        ] {
            let response = denial_response(denial);
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let body: Value = serde_json::from_str(&text(response).await).unwrap();
            assert_eq!(body["code"], code);
            assert_eq!(body["error_detail"], keys);
        }
    }

    #[tokio::test]
    async fn the_feature_gates_check_the_org_the_route_serves() {
        async fn gated(request: axum::extract::Request) -> String {
            let (mut parts, _) = request.into_parts();
            gated_org(&mut parts).await.unwrap_or_default()
        }
        async fn validated(request: axum::extract::Request) -> String {
            let (mut parts, _) = request.into_parts();
            validate_routed_org(&mut parts)
                .await
                .unwrap()
                .unwrap_or_default()
        }
        async fn splunk(mut request: axum::extract::Request, next: Next) -> Response {
            request
                .extensions_mut()
                .insert(RequestOrg("tokenorg".to_string()));
            next.run(request).await
        }
        let app = Router::new()
            .route("/v2/{org_id}/oncall/ack", get(gated))
            .route("/public/{slug}", get(gated))
            .route(
                "/services/collector",
                get(gated).route_layer(middleware::from_fn(splunk)),
            )
            .route("/v2/{org_id}/alerts", get(validated))
            .route("/health", get(validated));
        for (uri, expected) in [
            ("/v2/acme/oncall/ack", "acme"),
            ("/v2/acme%20labs/oncall/ack", "acme labs"),
            // No org means the license check alone.
            ("/public/page", ""),
            ("/services/collector", "tokenorg"),
            ("/v2/acme/alerts", "acme"),
            ("/health", ""),
        ] {
            let request = Request::get(uri).body(Body::empty()).unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(text(response).await, expected, "{uri}");
        }
    }

    #[tokio::test]
    async fn the_routed_org_must_be_the_org_the_auth_layers_check() {
        async fn guard(request: axum::extract::Request, next: Next) -> Response {
            let (mut parts, body) = request.into_parts();
            if let Err(error) = validate_routed_org(&mut parts).await {
                return error.into_response();
            }
            next.run(Request::from_parts(parts, body)).await
        }
        let app = Router::new()
            .route("/v2/{org_id}/alerts", get(|| async { "ok" }))
            .route("/v2/{org_id}/folders/{folder_type}", get(|| async { "ok" }))
            .route("/{org_id}/kv/{key}", get(|| async { "ok" }))
            .layer(middleware::from_fn(guard));
        for (uri, expected) in [
            ("/v2/acme/alerts", StatusCode::OK),
            ("/acme/kv/note", StatusCode::OK),
            ("/acme%20labs/kv/note", StatusCode::OK),
            ("/v2/acme%2Dlabs/alerts", StatusCode::OK),
            ("/v2/kv/note", StatusCode::OK),
            ("/v2/kv/folders", StatusCode::FORBIDDEN),
        ] {
            let request = Request::get(uri).body(Body::empty()).unwrap();
            let status = app.clone().oneshot(request).await.unwrap().status();
            assert_eq!(status, expected, "{uri}");
        }
        let nested = Router::new().nest(
            "/api",
            Router::new()
                .route("/{org_id}/kv/{key}", get(|| async { "ok" }))
                .layer(middleware::from_fn(guard)),
        );
        for (uri, expected) in [
            ("/api//kv/note", StatusCode::NOT_FOUND),
            ("/api/acme/kv/note", StatusCode::OK),
        ] {
            let request = Request::get(uri).body(Body::empty()).unwrap();
            let status = nested.clone().oneshot(request).await.unwrap().status();
            assert_eq!(status, expected, "{uri}");
        }
    }

    #[test]
    fn a_v2_request_is_audited_under_the_org_it_serves() {
        for (path, org, next) in [
            ("v2/acme/alerts/a1", "acme", "alerts"),
            ("v2/v2/folders/alerts", "v2", "folders"),
            ("v2/acme/_search_stream", "v2", "acme"),
            ("acme/_search_stream", "acme", "_search_stream"),
            ("organizations", "organizations", ""),
            ("", "", ""),
        ] {
            let columns: Vec<&str> = path.split('/').collect();
            assert_eq!(audit_org_and_next(&columns), (org, next), "{path}");
        }
    }

    #[tokio::test]
    async fn test_proxy_routes() {
        let app = proxy_routes(false);

        let req = Request::builder()
            .uri("/proxy/org1/https://cloud.openobserve.ai/assets/test.woff")
            .body(Body::empty())
            .unwrap();

        let response = app.oneshot(req).await.unwrap();
        // The route should be reachable and return an error status.
        assert!(
            response.status().is_client_error() || response.status().is_server_error(),
            "expected 4xx/5xx, got {}",
            response.status()
        );
    }

    #[tokio::test]
    async fn collector_health_needs_no_auth_and_returns_code_17() {
        let app = splunk_collector_routes();
        let req = Request::builder()
            .uri("/services/collector/health")
            .body(Body::empty())
            .unwrap();
        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["code"], 17);
        assert_eq!(json["text"], "HEC is healthy");
    }

    #[tokio::test]
    async fn collector_without_authorization_is_401_code_2() {
        let app = splunk_collector_routes();
        let req = Request::builder()
            .method(Method::POST)
            .uri("/services/collector")
            .body(Body::from(r#"{"event":"x"}"#))
            .unwrap();
        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["code"], 2);
    }

    #[tokio::test]
    async fn collector_with_non_splunk_scheme_is_401_code_3() {
        let app = splunk_collector_routes();
        let req = Request::builder()
            .method(Method::POST)
            .uri("/services/collector")
            .header("Authorization", "Bearer something")
            .body(Body::from(r#"{"event":"x"}"#))
            .unwrap();
        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["code"], 3);
    }

    #[tokio::test]
    async fn collector_with_non_guid_token_is_403_code_4() {
        // A non-GUID is rejected on format alone, so this holds with no store.
        let app = splunk_collector_routes();
        let req = Request::builder()
            .method(Method::POST)
            .uri("/services/collector")
            .header("Authorization", "Splunk not-a-guid-at-all")
            .body(Body::from(r#"{"event":"x"}"#))
            .unwrap();
        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["code"], 4);
    }

    #[tokio::test]
    async fn collector_non_guid_token_is_indistinguishable_from_unknown_guid() {
        // §12.6: every non-GUID shape must answer with one identical body, or the
        // endpoint becomes a GUID-format oracle. An unknown *well-formed* GUID is
        // covered in hec_collector's own tests, which need no store.
        let mut bodies = Vec::new();
        for token in ["not-a-guid-at-all", "o2oi_abc", "7b3d9f2c-4a11"] {
            let app = splunk_collector_routes();
            let req = Request::builder()
                .method(Method::POST)
                .uri("/services/collector")
                .header("Authorization", format!("Splunk {token}"))
                .body(Body::from(r#"{"event":"x"}"#))
                .unwrap();
            let response = app.oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::FORBIDDEN, "{token}");
            bodies.push(
                axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap(),
            );
        }
        assert!(bodies.windows(2).all(|w| w[0] == w[1]));
    }

    #[tokio::test]
    async fn collector_rejects_other_methods_with_405() {
        for (method, uri) in [
            (Method::GET, "/services/collector"),
            (Method::PUT, "/services/collector/event"),
            (Method::POST, "/services/collector/health"),
        ] {
            let app = splunk_collector_routes();
            let req = Request::builder()
                .method(method.clone())
                .uri(uri)
                .body(Body::empty())
                .unwrap();
            let response = app.oneshot(req).await.unwrap();
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{method} {uri}"
            );
        }
    }

    #[tokio::test]
    async fn collector_raw_and_ack_are_404() {
        for uri in ["/services/collector/raw", "/services/collector/ack"] {
            let app = splunk_collector_routes();
            let req = Request::builder()
                .method(Method::POST)
                .uri(uri)
                .body(Body::empty())
                .unwrap();
            let response = app.oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{uri}");
        }
    }

    #[tokio::test]
    async fn collector_is_served_under_base_uri_like_every_other_route() {
        // base_uri exists because a load balancer forwards only `{base_uri}/*`
        // to us, so a root-mounted path would never reach the process anyway.
        // Nesting the collector with everything else is what keeps the proxy
        // hop free of a path special case -- the special case is what let an
        // encoded dot segment escape the mount.
        let nested = Router::new().nest("/o2", splunk_collector_routes());

        let req = Request::builder()
            .uri("/o2/services/collector/health")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            nested.clone().oneshot(req).await.unwrap().status(),
            StatusCode::OK
        );

        let req = Request::builder()
            .uri("/services/collector/health")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            nested.oneshot(req).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn an_oversized_wire_body_is_413_with_the_splunk_triple() {
        // §8.6/§10.2: on an ingester the only cap used to be the 100 MiB
        // decompressed one, so a single-node deployment accepted a 100 MiB
        // unauthenticated body — and answered in plain text when it did refuse.
        let app = splunk_collector_routes();
        let body = vec![b'x'; logs::hec_collector::hec_max_wire_bytes() + 1];
        let req = Request::builder()
            .method(Method::POST)
            .uri("/services/collector")
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap();

        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["code"], 6);
        assert_eq!(v["text"], "Request entity too large");
    }

    #[tokio::test]
    async fn a_body_that_decompresses_over_the_limit_is_413_with_the_splunk_triple() {
        // The wire-limit test above cannot reach this: a compression bomb is
        // tiny on the wire and only blows past the decompressed cap inside the
        // `Bytes` extractor, where `DefaultBodyLimit` rejects with a plain-text
        // body unless the handler maps the rejection itself.
        const GUID: &str = "abcdabcd-0000-4000-8000-abcdabcdabcd";
        common::infra::config::SPLUNK_HEC_TOKENS.insert(
            GUID.to_string(),
            infra::table::org_ingestion_tokens::SplunkHecTokenEntry {
                org_id: "g1org".to_string(),
                token_id: "g1tok".to_string(),
                o2oi_token: "o2oi_g1value".to_string(),
                enabled: true,
            },
        );
        db::org_ingestion_tokens::SPLUNK_HEC_TOKENS_LOADED
            .store(true, std::sync::atomic::Ordering::Release);
        // §6 step 2 re-validates the `o2oi_` token the GUID converts to; seeded in
        // memory so the check is answered without a store this test has no DB for.
        common::infra::config::ORG_INGESTION_TOKENS
            .insert("g1org/o2oi_g1value".to_string(), "g1".to_string());

        let raw = vec![b'x'; logs::hec_collector::hec_max_body_bytes() + 1024];
        let compressed = zstd::encode_all(&raw[..], 3).unwrap();
        // Small enough on the wire that wire_body_limit_middleware passes it.
        assert!(compressed.len() < logs::hec_collector::hec_max_wire_bytes());

        let req = Request::builder()
            .method(Method::POST)
            .uri("/services/collector")
            .header("content-encoding", "zstd")
            .header("content-type", "application/json")
            .header("authorization", format!("Splunk {GUID}"))
            .body(Body::from(compressed))
            .unwrap();

        let resp = splunk_collector_routes().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["code"], 6);
        assert_eq!(v["text"], "Request entity too large");

        common::infra::config::SPLUNK_HEC_TOKENS.remove(GUID);
        common::infra::config::ORG_INGESTION_TOKENS.remove("g1org/o2oi_g1value");
    }

    #[tokio::test]
    async fn a_body_under_the_wire_limit_reaches_the_auth_middleware() {
        let app = splunk_collector_routes();
        let req = Request::builder()
            .method(Method::POST)
            .uri("/services/collector")
            .body(Body::from(vec![b'x'; 1024]))
            .unwrap();
        // No Authorization, so the auth middleware answers: the body got through.
        assert_eq!(
            app.oneshot(req).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }

    #[tokio::test]
    #[should_panic(expected = "fallback")]
    async fn merging_both_collector_shapes_on_one_path_panics() {
        // Why the registration is role-split: both shapes carry a fallback, so
        // claiming the path twice aborts every router node at startup.
        let _ = Router::new()
            .merge(crate::router::http::create_splunk_collector_proxy_routes())
            .merge(splunk_collector_routes());
    }

    #[tokio::test]
    async fn router_node_shape_merges_only_the_proxy_collector_routes() {
        // Merging the proxy route and the local route onto one path gives axum
        // two fallbacks for it and panics every router node at startup.
        let app = Router::new()
            .merge(crate::router::http::create_router_routes())
            .merge(crate::router::http::create_splunk_collector_proxy_routes());

        // Dispatch reaches no backend in a unit test, so anything other than a
        // 404 proves the path is claimed by the proxy route.
        let req = Request::builder()
            .method(Method::POST)
            .uri("/services/collector")
            .body(Body::empty())
            .unwrap();
        assert_ne!(
            app.oneshot(req).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }

    #[tokio::test]
    async fn router_node_tree_registers_and_claims_the_datadog_paths() {
        // A param/wildcard clash panics at registration, so building the tree is half the test.
        let router_routes = Router::new()
            .merge(crate::router::http::create_router_routes())
            .nest("/config", config_routes())
            .merge(proxy_routes(true));
        let app = Router::new()
            .merge(basic_routes())
            .merge(crate::router::http::create_splunk_collector_proxy_routes())
            .merge(router_routes);
        let req = Request::builder()
            .method(Method::POST)
            .uri("/datadog/default/api/v2/series")
            .body(Body::empty())
            .unwrap();
        assert_ne!(
            app.oneshot(req).await.unwrap().status(),
            StatusCode::NOT_FOUND
        );
    }

    fn dd_request(method: Method, uri: &str, key: Option<&str>, body: Body) -> Request<Body> {
        common::infra::config::ORG_INGESTION_TOKENS
            .insert(format!("{DD_ORG}/{DD_KEY}"), "routes".to_string());
        let mut req = Request::builder().method(method).uri(uri);
        if let Some(key) = key {
            req = req.header("DD-API-KEY", key);
        }
        req.body(body).unwrap()
    }

    async fn dd_send(req: Request<Body>) -> (StatusCode, String) {
        let resp = local_routes().oneshot(req).await.unwrap();
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    #[tokio::test]
    async fn datadog_unknown_paths_are_202_and_counted_but_403_without_a_key() {
        let dropped = || {
            config::metrics::DATADOG_DROPPED_REQUESTS_TOTAL
                .with_label_values(&[DD_ORG])
                .get()
        };
        let before = dropped();
        for (method, path) in [
            (Method::POST, "api/v0.2/stats"),
            (Method::POST, "intake/"),
            (Method::GET, "api/v1/metadata"),
        ] {
            let uri = format!("/datadog/{DD_ORG}/{path}");
            let req = dd_request(method.clone(), &uri, Some(DD_KEY), Body::from("x"));
            assert_eq!(dd_send(req).await.0, StatusCode::ACCEPTED, "{uri}");
            let req = dd_request(method, &uri, None, Body::from("x"));
            assert_eq!(dd_send(req).await.0, StatusCode::FORBIDDEN, "{uri}");
        }
        // The catch-all never reads its body, so one past the intake cap is no 413.
        let uri = format!("/datadog/{DD_ORG}/api/v0.2/stats");
        let body = Body::from(vec![b' '; datadog::DATADOG_MAX_BODY_BYTES + 1]);
        let req = dd_request(Method::POST, &uri, Some(DD_KEY), body);
        assert_eq!(dd_send(req).await.0, StatusCode::ACCEPTED);
        assert_eq!(dropped() - before, 4);
    }

    #[tokio::test]
    async fn datadog_validate_reads_the_query_key() {
        let uri = format!("/datadog/{DD_ORG}/api/v1/validate?api_key={DD_KEY}");
        let (status, body) = dd_send(dd_request(Method::GET, &uri, None, Body::empty())).await;
        assert_eq!(
            (status, body.as_str()),
            (StatusCode::OK, r#"{"valid":true}"#)
        );
        let uri = format!("/datadog/{DD_ORG}/api/v1/validate?api_key=not-a-token");
        let (status, _) = dd_send(dd_request(Method::GET, &uri, None, Body::empty())).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn datadog_log_routes_answer_the_probe_and_reject_garbage() {
        for path in ["api/v2/logs", "v1/input"] {
            let uri = format!("/datadog/{DD_ORG}/{path}");
            for (body, encoding, expected) in [
                (b"{}".to_vec(), None, StatusCode::OK),
                (Vec::new(), None, StatusCode::OK),
                (
                    zstd::encode_all(&b"{}"[..], 3).unwrap(),
                    Some("zstd"),
                    StatusCode::OK,
                ),
                (b"{not json".to_vec(), None, StatusCode::BAD_REQUEST),
            ] {
                let mut req = dd_request(Method::POST, &uri, Some(DD_KEY), Body::from(body));
                if let Some(encoding) = encoding {
                    req.headers_mut()
                        .insert(header::CONTENT_ENCODING, encoding.parse().unwrap());
                }
                assert_eq!(dd_send(req).await.0, expected, "{uri} {encoding:?}");
            }
        }
    }

    #[tokio::test]
    async fn datadog_undecodable_payloads_are_400() {
        for path in [
            "api/v2/series",
            "api/beta/sketches",
            "api/v1/check_run",
            "api/v0.2/traces",
        ] {
            let uri = format!("/datadog/{DD_ORG}/{path}");
            let req = dd_request(Method::POST, &uri, Some(DD_KEY), Body::from(vec![0xff; 64]));
            assert_eq!(dd_send(req).await.0, StatusCode::BAD_REQUEST, "{uri}");
        }
    }

    #[tokio::test]
    async fn datadog_bodies_over_the_cap_are_413_as_sent_and_after_decompression() {
        let uri = format!("/datadog/{DD_ORG}/api/v2/logs");
        let limit = datadog::DATADOG_MAX_BODY_BYTES;
        let req = dd_request(
            Method::POST,
            &uri,
            Some(DD_KEY),
            Body::from(vec![b' '; limit + 1]),
        );
        assert_eq!(dd_send(req).await.0, StatusCode::PAYLOAD_TOO_LARGE);

        let bomb = zstd::encode_all(&vec![b' '; limit + 1][..], 3).unwrap();
        assert!(bomb.len() < 64 * 1024);
        let mut req = dd_request(Method::POST, &uri, Some(DD_KEY), Body::from(bomb));
        req.headers_mut()
            .insert(header::CONTENT_ENCODING, "zstd".parse().unwrap());
        assert_eq!(dd_send(req).await.0, StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn datadog_a_streamed_compressed_body_over_the_wire_cap_is_413() {
        let uri = format!("/datadog/{DD_ORG}/api/v2/logs");
        // Pseudo-random bytes do not compress, so the compressed body stays past the cap.
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let raw: Vec<u8> = (0..datadog::DATADOG_MAX_BODY_BYTES + 1024 * 1024)
            .map(|_| {
                state ^= state << 13;
                state ^= state >> 7;
                state ^= state << 17;
                state as u8
            })
            .collect();
        let compressed = zstd::encode_all(&raw[..], 1).unwrap();
        assert!(compressed.len() > datadog::DATADOG_MAX_BODY_BYTES);
        // A stream has no size hint, so only the streaming cap can stop it.
        let chunks: Vec<Result<axum::body::Bytes, std::io::Error>> = compressed
            .chunks(64 * 1024)
            .map(|c| Ok(axum::body::Bytes::copy_from_slice(c)))
            .collect();
        let body = Body::from_stream(futures::stream::iter(chunks));
        let mut req = dd_request(Method::POST, &uri, Some(DD_KEY), body);
        req.headers_mut()
            .insert(header::CONTENT_ENCODING, "zstd".parse().unwrap());
        assert_eq!(dd_send(req).await.0, StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn the_datadog_key_header_does_not_authenticate_other_ingest_routes() {
        let uri = format!("/api/{DD_ORG}/_bulk");
        let req = dd_request(Method::POST, &uri, Some(DD_KEY), Body::from("{}"));
        assert_eq!(dd_send(req).await.0, StatusCode::UNAUTHORIZED);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn meta_routes_sit_beside_org_routes() {
        // The literal `_meta` routes sit beside `/{org_id}/..` without taking over org paths.
        let table = Router::new().nest("/api", service_route_table());
        let answer = async |method: Method, uri: &str| {
            let request = Request::builder()
                .method(method)
                .uri(uri)
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let response = table.clone().oneshot(request).await.unwrap();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            String::from_utf8_lossy(&body).to_string()
        };
        // With the staff settings unset, only the enterprise handler answers SA-06.
        let support = answer(Method::POST, "/api/_meta/support_sessions").await;
        assert!(support.contains("SA-06"), "{support}");
        let streams = answer(Method::GET, "/api/default/streams").await;
        assert!(!streams.contains("SA-0"), "{streams}");
    }

    #[tokio::test]
    async fn non_router_node_shape_serves_the_collector_locally() {
        let app = Router::new()
            .nest("/api", Router::new().route("/ping", get(|| async { "" })))
            .merge(splunk_collector_routes());

        let req = Request::builder()
            .uri("/services/collector/health")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // Served locally, so an unauthenticated POST is the collector's own
        // 401/code 2 rather than a proxy attempt.
        let req = Request::builder()
            .method(Method::POST)
            .uri("/services/collector")
            .body(Body::empty())
            .unwrap();
        assert_eq!(
            app.oneshot(req).await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }

    // only the real tree catches a snappy strip reordered inside the decompression layer
    #[tokio::test]
    async fn snappy_is_not_rejected_by_the_decompression_layer() {
        let app = Router::new().nest("/api", service_routes());
        let snappy_post = |uri: &str| {
            Request::builder()
                .method(Method::POST)
                .uri(uri)
                .header(header::CONTENT_ENCODING, "snappy")
                .body(Body::from("snappy bytes"))
                .unwrap()
        };

        for uri in [
            "/api/default/loki/api/v1/push",
            "/api/default/prometheus/api/v1/write",
            "/api/default/v1/logs",
        ] {
            let status = app
                .clone()
                .oneshot(snappy_post(uri))
                .await
                .unwrap()
                .status();
            assert_ne!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE, "{uri}");
        }
    }

    // the Loki handler does not inflate bodies itself, so this layer pair is the only cap
    #[tokio::test]
    async fn loki_body_that_decompresses_over_the_limit_is_413() {
        let limit = 64 * 1024;
        let app = Router::new()
            .route("/{org_id}/loki/api/v1/push", post(logs::loki::loki_push))
            .layer(RequestDecompressionLayer::new())
            .layer(DefaultBodyLimit::max(limit));
        let compressed = zstd::encode_all(&vec![b' '; limit + 1][..], 3).unwrap();
        assert!(compressed.len() < limit);
        let req = Request::builder()
            .method(Method::POST)
            .uri("/default/loki/api/v1/push")
            .header(header::CONTENT_ENCODING, "zstd")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(compressed))
            .unwrap();

        let status = app.oneshot(req).await.unwrap().status();
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }

    // ── unauthenticated /config bootstrap ─────────────────────────────────
    //
    // GET /config is served WITHOUT auth so the login page can render. Its
    // response is therefore a security surface: this exact-key-set assertion is
    // the contract that keeps deployment details (version, license, billing
    // orgs, storage region, …) from leaking to anonymous clients. Adding a key
    // here needs the same scrutiny as removing auth from an endpoint.
    #[tokio::test]
    async fn config_bootstrap_exposes_only_login_page_fields() {
        let app = config_routes();

        let req = Request::builder().uri("/").body(Body::empty()).unwrap();

        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);

        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();

        let mut keys: Vec<&str> = payload
            .as_object()
            .expect("bootstrap config is a JSON object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            vec![
                "build_type",
                "commit_hash",
                "custom_hide_self_logo",
                "custom_logo_dark_img",
                "custom_logo_img",
                "custom_logo_text",
                "editor_suggest_mode",
                "native_login_enabled",
                "sso_enabled",
                "sso_link_lifetime_minutes",
                "telemetry_enabled",
            ],
            "unauthenticated /config must expose exactly the login-page bootstrap fields"
        );

        assert_eq!(
            payload.get("editor_suggest_mode").and_then(Value::as_str),
            Some("automatic"),
            "the editors need the suggest mode before the authenticated config arrives"
        );

        // The o2 CLI and o2-operator gate enterprise commands on this unauthenticated field.
        let expected_build_type = if cfg!(feature = "cloud") {
            "cloud"
        } else if cfg!(feature = "enterprise") {
            "enterprise"
        } else {
            "opensource"
        };
        assert_eq!(
            payload.get("build_type").and_then(Value::as_str),
            Some(expected_build_type),
            "bootstrap build_type must carry the real build kind"
        );

        let fingerprint = config::build_fingerprint();
        assert_eq!(
            payload.get("commit_hash").and_then(Value::as_str),
            Some(fingerprint.as_str()),
            "bootstrap commit_hash must carry a per-build value for stale-build detection"
        );
        assert_ne!(
            fingerprint,
            config::COMMIT_HASH,
            "the unauthenticated bootstrap must not disclose the commit"
        );
    }

    #[tokio::test]
    async fn config_reload_still_requires_auth() {
        let app = config_routes();

        let req = Request::builder()
            .uri("/reload")
            .body(Body::empty())
            .unwrap();

        let response = app.oneshot(req).await.unwrap();
        assert_eq!(
            response.status(),
            StatusCode::UNAUTHORIZED,
            "/config/reload must stay behind auth_middleware"
        );
    }

    // Same testability constraint as query_functions above: service_routes()
    // answers 401 for every path, so registration of /{org_id}/config is pinned
    // via a minimal router carrying only this route.
    #[tokio::test]
    async fn config_full_route_dispatches_get_and_rejects_other_methods() {
        let app = Router::new().route("/{org_id}/config", get(status::zo_config));

        let ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/myorg/config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);

        let body = axum::body::to_bytes(ok.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).unwrap();
        assert!(
            payload
                .get("sql_reserved_keywords")
                .and_then(Value::as_array)
                .is_some_and(|keywords| !keywords.is_empty())
        );
        assert!(
            payload.get("version").is_some(),
            "authenticated config carries the version"
        );
        assert!(
            payload.get("rum").is_some_and(Value::is_object),
            "the RUM SDK settings are served only to signed-in callers"
        );
        assert!(
            payload.get("instance").is_none(),
            "the instance id is a fingerprinting handle no UI consumer reads; it must not be served"
        );

        let wrong_method = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/myorg/config")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(wrong_method.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn the_org_a_login_lands_on_keeps_the_session_signed_in() {
        use config::meta::user::{DBUser, UserOrg, UserRole};
        use openobserve_core::{
            organization::check_and_create_org_without_ofga,
            session::{SessionKind, create_login_session},
        };

        let (person_org, service_org) = ("login-beta", "login-alpha");
        let email = "login-landing@example.com";
        let _ = infra::db::create_table().await;
        let _ = infra::table::create_user_tables().await;
        for org in [person_org, service_org] {
            check_and_create_org_without_ofga(org).await.unwrap();
        }
        db::user::add(&DBUser {
            email: email.to_string(),
            password: openobserve_core::auth::get_hash("Complexpass#123", "login-salt"),
            salt: "login-salt".to_string(),
            first_name: String::new(),
            last_name: String::new(),
            is_external: false,
            organizations: vec![UserOrg {
                role: UserRole::Admin,
                name: person_org.to_string(),
                org_name: person_org.to_string(),
                token: "person-token".to_string(),
                rum_token: None,
            }],
            password_ext: None,
        })
        .await
        .unwrap();
        let service_account = UserRole::ServiceAccount;
        db::org_users::add(service_org, email, service_account, "service-token", None)
            .await
            .unwrap();
        db::user::cache().await.unwrap();
        db::org_users::cache().await.unwrap();

        let now = config::utils::time::now_micros();
        let hour = 3_600_000_000;
        let session = create_login_session(SessionKind::Native, email, None, now, now + hour)
            .await
            .unwrap();
        let tokens = format!(r#"{{"access_token":"session {session}","refresh_token":""}}"#);
        let cookie = format!("auth_tokens={}", config::utils::base64::encode(&tokens));
        let token = config::utils::base64::encode(&format!("{email}:service-token"));
        let token = format!("Basic {token}");

        let app = Router::new().nest(
            "/api",
            Router::new()
                .route("/organizations", get(organization::org::organizations))
                .route("/{org_id}/config", get(status::zo_config))
                .layer(middleware::from_fn(auth_middleware)),
        );
        let call = async |path: &str, name: header::HeaderName, credential: &str| {
            let request = Request::get(format!("/api/{path}"))
                .header(name, credential)
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            let status = response.status();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            (status, body)
        };
        let orgs = async |name: header::HeaderName, credential: &str| {
            let (status, body) = call("organizations", name, credential).await;
            assert_eq!(status, StatusCode::OK);
            let body: Value = serde_json::from_slice(&body).unwrap();
            body["data"].as_array().unwrap().clone()
        };

        // With no org selected yet, the UI opens the one whose id is 1.
        let listed = orgs(header::COOKIE, &cookie).await;
        let landing = listed.iter().find(|org| org["id"] == 1).unwrap();
        let config = format!("{}/config", landing["identifier"].as_str().unwrap());
        let (status, _) = call(&config, header::COOKIE, &cookie).await;
        assert_eq!(status, StatusCode::OK, "{config}");
        assert_eq!(listed.len(), 1, "{listed:?}");

        // The service account's own token still lists every org.
        let listed = orgs(header::AUTHORIZATION, &token).await;
        assert_eq!(listed.len(), 2, "{listed:?}");
    }

    #[tokio::test]
    async fn settings_v2_refuses_an_invalid_auto_investigate_gate() {
        let app = Router::new().route(
            "/api/{org_id}/settings/v2",
            post(organization::system_settings::set_org_setting),
        );
        let req = Request::builder()
            .method(Method::POST)
            .uri("/api/default/settings/v2")
            .header(header::CONTENT_TYPE, "application/json")
            .body(Body::from(
                r#"{"setting_key":"auto_investigate_gate","setting_value":{"flapping_onsets_7d":1},"setting_category":"alerts"}"#,
            ))
            .unwrap();
        let resp = app.oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains(
                "invalid auto_investigate_gate: flapping_onsets_7d must be between 2 and 100"
            ),
            "{text}"
        );
    }

    // NOTE ON WHAT IS TESTABLE HERE.
    //
    // service_routes() wraps the entire router in auth_middleware, which
    // short-circuits BEFORE routing: a completely nonexistent path also answers
    // 401. So an HTTP-level test against service_routes() cannot tell a
    // registered route from an absent one — an assertion like "not 404", or
    // even "== 401", passes whether or not the endpoint exists.
    //
    // Registration is therefore pinned two ways that DO discriminate: the route
    // appears in the OpenAPI surface, and a minimal router carrying only this
    // route dispatches GET to the handler and rejects other methods.

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn password_policy_read_is_refused_outside_the_meta_org() {
        // The full policy carries lockout thresholds and history depth. Gating only the write
        // would leave those readable by any org-level settings holder — and in an OSS build,
        // where check_permissions is a no-op, by any authenticated user at all.
        let app = Router::new().route(
            "/{org_id}/settings/password_policy",
            get(organization::password_policy::get_policy),
        );

        // auth_middleware injects this header before the handler runs; the minimal router here
        // bypasses that, so the test supplies it.
        let refused = app
            .oneshot(
                Request::builder()
                    .uri("/acme/settings/password_policy")
                    .header("user_id", "someone@example.com")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        // Returns before touching the database, which is what makes this assertable here.
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn password_policy_read_is_refused_for_a_non_admin_on_the_meta_org() {
        // Belonging to _meta is not enough. With OpenFGA off — or in an OSS build, where
        // check_permissions is an unconditional true — membership would otherwise be the only
        // gate, so the role check has to hold on its own.
        let app = Router::new().route(
            "/{org_id}/settings/password_policy",
            get(organization::password_policy::get_policy),
        );

        let refused = app
            .oneshot(
                Request::builder()
                    .uri("/_meta/settings/password_policy")
                    // Not present in ORG_USERS, so the role lookup finds nothing to admit.
                    .header("user_id", "not-a-meta-admin@example.invalid")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
    }

    // auth_middleware answers before routing, so the limit is pinned on a router with these routes.
    #[tokio::test]
    async fn query_history_body_over_the_route_limit_is_413_before_the_handler() {
        let app = Router::new()
            .route(
                "/{org_id}/query_history",
                post(query_history::record)
                    .layer(DefaultBodyLimit::max(query_history::MAX_BODY_BYTES)),
            )
            .layer(DefaultBodyLimit::max(get_config().limit.req_payload_limit));
        let body_of = |len: usize| {
            let query = "x".repeat(len);
            serde_json::to_vec(&serde_json::json!({ "query": query, "context": {} })).unwrap()
        };
        let post_body = |body: Vec<u8>| {
            Request::builder()
                .method(Method::POST)
                .uri("/default/query_history")
                .header("content-type", "application/json")
                .header("user_id", "someone@example.com")
                .body(Body::from(body))
                .unwrap()
        };

        let over = body_of(query_history::MAX_BODY_BYTES);
        assert!(over.len() > query_history::MAX_BODY_BYTES);
        let resp = app.clone().oneshot(post_body(over)).await.unwrap();
        assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE);

        // Under the route limit the handler runs and its own 16 KB field check answers.
        let under = body_of(query_history::MAX_BODY_BYTES / 2);
        let resp = app.oneshot(post_body(under)).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    /// axum resolves the route table when the `Router` is built, panicking on two paths it cannot
    /// tell apart. Nothing else here constructs the real table — the tests below use minimal
    /// routers — so without this a conflicting path would first be discovered at startup.
    #[test]
    fn service_routes_table_has_no_conflicts() {
        let _ = service_routes();
    }

    /// The lockout counters ride along with the user record, and reading them tells the account
    /// exactly how to pace attempts underneath the threshold — so a caller who does not administer
    /// the named org gets nothing. Which administrators *are* admitted is unit-tested against
    /// `validate_user_admin` in the handler crate.
    ///
    /// The caller is seeded as a real member of both organizations, holding a role that is not an
    /// administrator's. An unseeded caller would be refused for having no row to read a role from,
    /// which would pass this test against a check that admitted every user it could find.
    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn user_read_refuses_a_caller_who_administers_nothing() {
        use common::infra::config::{ORG_USERS, USERS};
        use config::meta::user::{UserRole, UserType};

        let caller = "viewer@user-read-routes.test";
        let target = "target@example.com";
        USERS.insert(
            caller.to_string(),
            infra::table::users::UserRecord {
                email: caller.to_string(),
                first_name: "V".to_string(),
                last_name: "R".to_string(),
                password: "hash".to_string(),
                salt: "salt".to_string(),
                is_root: false,
                password_ext: None,
                user_type: UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        // The target is seeded as a member too, so the caller's role is the ONLY thing left that
        // can refuse these requests. Without it a check that admitted the caller would still
        // answer — for the target not being a member — and this test could not tell the two apart.
        for (org, email) in [("acme", caller), ("_meta", caller), ("acme", target)] {
            ORG_USERS.insert(
                format!("{org}/{email}"),
                infra::table::org_users::OrgUserRecord {
                    role: UserRole::Viewer,
                    token: "token".to_string(),
                    rum_token: None,
                    org_id: org.to_string(),
                    email: email.to_string(),
                    created_at: 0,
                    allow_static_token: true,
                },
            );
        }

        let app = Router::new().route("/{org_id}/users/{email_id}", get(users::get));

        for (uri, case) in [
            (
                "/acme/users/target@example.com",
                "read on an org the caller does not administer",
            ),
            (
                "/_meta/users/target@example.com",
                "read by a non-admin on the meta org",
            ),
        ] {
            let refused = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(uri)
                        .header("user_id", caller)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();

            // Answered from the caches above, so this never reaches the database.
            assert_eq!(refused.status(), StatusCode::FORBIDDEN, "{case}");
        }

        USERS.remove(caller);
        for (org, email) in [("acme", caller), ("_meta", caller), ("acme", target)] {
            ORG_USERS.remove(&format!("{org}/{email}"));
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn password_complexity_route_is_readable_by_any_org() {
        // The counterpart to the test above: the projection is deliberately not org-gated, since
        // a user blocked for a forced reset holds no settings grant anywhere.
        let app = Router::new().route(
            "/{org_id}/password_complexity",
            get(organization::password_policy::get_password_complexity),
        );

        let response = app
            .oneshot(
                Request::builder()
                    .uri("/acme/password_complexity")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();

        assert_ne!(
            response.status(),
            StatusCode::FORBIDDEN,
            "complexity must stay readable outside _meta"
        );
    }

    #[tokio::test]
    async fn query_functions_route_dispatches_get_and_rejects_other_methods() {
        let app = Router::new().route(
            "/{org_id}/query_functions",
            get(search::query_functions::list),
        );

        let ok = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri("/myorg/query_functions")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);

        let wrong_method = app
            .oneshot(
                Request::builder()
                    .method("POST")
                    .uri("/myorg/query_functions")
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            wrong_method.status(),
            StatusCode::METHOD_NOT_ALLOWED,
            "the catalog is read-only; the frontend issues GET"
        );
    }

    #[tokio::test]
    async fn recent_rejections_route_reads_the_org_key_for_members_and_root_and_is_get_only() {
        use common::{
            infra::config::{ORG_USERS, USERS},
            meta::ingest_rejections::{IngestRejection, RejectionReason},
        };
        use config::meta::user::{UserRole, UserType};

        let org = "rej-route-acme";
        let member = "member@rej-route.test";
        let root = "root@rej-route.test";
        let stranger = "stranger@rej-route.test";
        USERS.insert(
            member.to_string(),
            infra::table::users::UserRecord {
                email: member.to_string(),
                first_name: "M".to_string(),
                last_name: "R".to_string(),
                password: "hash".to_string(),
                salt: "salt".to_string(),
                is_root: false,
                password_ext: None,
                user_type: UserType::Internal,
                created_at: 0,
                updated_at: 0,
                must_reset_password: false,
                password_reset_reason: None,
                flagged_at: None,
                password_updated_at: None,
            },
        );
        for (org_id, email, role) in [
            (org, member, UserRole::Viewer),
            (config::DEFAULT_ORG, root, UserRole::Root),
        ] {
            ORG_USERS.insert(
                format!("{org_id}/{email}"),
                infra::table::org_users::OrgUserRecord {
                    role,
                    token: "token".to_string(),
                    rum_token: None,
                    org_id: org_id.to_string(),
                    email: email.to_string(),
                    created_at: 0,
                    allow_static_token: true,
                },
            );
        }
        let now = config::utils::time::now_micros();
        let entries = [
            (now - 30, 400, RejectionReason::MalformedBody, None),
            (
                now - 10,
                401,
                RejectionReason::InvalidCredentials,
                Some("ci"),
            ),
            (now - 20, 413, RejectionReason::BatchTooLarge, None),
            (
                now - 2 * 3_600_000_000,
                429,
                RejectionReason::RateOrQuota,
                None,
            ),
        ]
        .map(|(first_seen, status, reason, token)| {
            IngestRejection::new(
                first_seen,
                status,
                reason,
                &format!("/api/{org}/default/_json"),
                token,
            )
        });
        infra::db::create_table().await.unwrap();
        infra::coordinator::ingest_rejection::delete(org)
            .await
            .unwrap();
        let value = bytes::Bytes::from(serde_json::to_vec(&entries).unwrap());
        assert!(
            infra::coordinator::ingest_rejection::put_if_revision(org, value, None)
                .await
                .unwrap()
        );

        let app = Router::new().route(
            "/{org_id}/ingest/recent_rejections",
            get(ingest_rejections::recent_rejections),
        );
        let call = |method: &str, user: &str| {
            Request::builder()
                .method(method)
                .uri(format!("/{org}/ingest/recent_rejections"))
                .header("user_id", user)
                .body(Body::empty())
                .unwrap()
        };

        let ok = app.clone().oneshot(call("GET", member)).await.unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        let body = axum::body::to_bytes(ok.into_body(), usize::MAX)
            .await
            .unwrap();
        let json: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(json["tracked"], Value::Bool(true));
        let list = json["list"].as_array().unwrap();
        assert_eq!(list.len(), 3, "the entry older than an hour is absent");
        assert_eq!(
            list[0],
            serde_json::json!({
                "first_seen": now - 10,
                "status": 401,
                "reason": "invalid_credentials",
                "path": format!("/api/{org}/default/_json"),
                "token_name": "ci"
            })
        );
        let reasons = list
            .iter()
            .map(|r| r["reason"].as_str().unwrap())
            .collect::<Vec<_>>();
        assert_eq!(
            reasons,
            ["invalid_credentials", "batch_too_large", "malformed_body"],
            "newest first"
        );

        let as_root = app.clone().oneshot(call("GET", root)).await.unwrap();
        assert_eq!(as_root.status(), StatusCode::OK, "root has no org row");

        let refused = app.clone().oneshot(call("GET", stranger)).await.unwrap();
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);

        let wrong_method = app.oneshot(call("POST", member)).await.unwrap();
        assert_eq!(wrong_method.status(), StatusCode::METHOD_NOT_ALLOWED);

        USERS.remove(member);
        ORG_USERS.remove(&format!("{org}/{member}"));
        ORG_USERS.remove(&format!("{}/{root}", config::DEFAULT_ORG));
        infra::coordinator::ingest_rejection::delete(org)
            .await
            .unwrap();
    }

    #[test]
    fn query_functions_is_published_in_the_openapi_surface() {
        // Discriminating: this fails if the handler is dropped from openapi.rs.
        let spec = super::openapi::ApiDoc::openapi();
        let json = serde_json::to_string(&spec).unwrap();
        assert!(
            json.contains("/{org_id}/query_functions"),
            "query_functions is missing from the OpenAPI surface"
        );
    }

    #[test]
    fn jira_setup_is_published_with_its_403() {
        let spec = serde_json::to_value(super::openapi::ApiDoc::openapi()).unwrap();
        let post = &spec["paths"]["/api/{org_id}/alerts/destinations/jira/setup"]["post"];
        assert_eq!(post["operationId"], "JiraDestinationSetup", "{post}");
        assert!(post["responses"]["403"].is_object(), "{post}");
    }

    #[test]
    fn the_named_destination_tests_are_published_as_updates_with_their_403_and_404() {
        let spec = serde_json::to_value(super::openapi::ApiDoc::openapi()).unwrap();
        for (action, id) in [
            ("test", "TestNamedDestination"),
            ("jira/setup", "NamedJiraDestinationSetup"),
        ] {
            let path = format!("/api/{{org_id}}/alerts/destinations/{{destination_name}}/{action}");
            let post = &spec["paths"][&path]["post"];
            assert_eq!(post["operationId"], id, "{post}");
            assert_eq!(post["x-o2-ratelimit"]["operation"], "update", "{post}");
            assert_eq!(post["x-o2-mcp"]["enabled"], false, "{post}");
            for status in ["403", "404"] {
                assert!(post["responses"][status].is_object(), "{status} {post}");
            }
        }
    }

    #[tokio::test]
    async fn a_destination_named_test_or_jira_never_shadows_the_literal_test_routes() {
        const NAMED_TEST: &str = "/{org_id}/alerts/destinations/{destination_name}/test";
        const NAMED_JIRA: &str = "/{org_id}/alerts/destinations/{destination_name}/jira/setup";

        let app = service_route_table().route_layer(middleware::from_fn(
            |request: Request<Body>, _next: Next| async move { matched_route(&request).unwrap() },
        ));
        for (path, route) in [
            ("test", "/{org_id}/alerts/destinations/test"),
            ("jira/setup", "/{org_id}/alerts/destinations/jira/setup"),
            ("ops/test", NAMED_TEST),
            ("test/test", NAMED_TEST),
            ("jira/test", NAMED_TEST),
            ("ops/jira/setup", NAMED_JIRA),
            ("test/jira/setup", NAMED_JIRA),
            ("jira/jira/setup", NAMED_JIRA),
        ] {
            let request = Request::post(format!("/acme/alerts/destinations/{path}"))
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&body), route, "{path}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn experiment_lifecycle_actions_are_published_in_the_openapi_surface() {
        let spec = super::openapi::ApiDoc::openapi();
        let paths = spec.paths.paths;

        for path in [
            "/api/{org_id}/experiments/{experiment_id}/cancel",
            "/api/{org_id}/experiments/{experiment_id}/retry",
            "/api/{org_id}/experiments/{experiment_id}/clone",
        ] {
            let action = paths
                .get(path)
                .unwrap_or_else(|| panic!("missing OpenAPI path {path}"));
            assert!(action.post.is_some(), "{path} must publish POST metadata");
        }
    }

    #[test]
    #[cfg(feature = "enterprise")]
    fn experiment_row_detail_is_published_in_the_openapi_surface() {
        let spec = super::openapi::ApiDoc::openapi();
        let path = spec
            .paths
            .paths
            .get("/api/{org_id}/experiments/{experiment_id}/rows/{row_id}")
            .expect("missing Experiment row-detail OpenAPI path");

        assert!(path.get.is_some());
    }

    // ── tmp/code.md B4 — the query-function catalog route ─────────────────────
    //
    // catalog_functions() can be perfect while no HTTP route exposes it. This is
    // the only assertion that fails if the endpoint is simply never registered.

    #[tokio::test]
    async fn query_functions_handler_returns_the_documented_payload_shape() {
        // Calls the handler DIRECTLY, bypassing auth, so the body contract the
        // frontend service depends on ({ list: [...] }) is actually asserted.
        use axum::extract::Path;

        let response =
            openobserve_api_search::search::query_functions::list(Path("default".to_string()))
                .await
                .into_response();

        assert_eq!(response.status(), StatusCode::OK);

        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let payload: Value = serde_json::from_slice(&body).expect("body must be JSON");

        let list = payload
            .get("list")
            .and_then(Value::as_array)
            .expect("payload must be { list: [...] } — the frontend reads data.list");
        assert!(!list.is_empty(), "catalog must not be empty");

        let entry = list
            .iter()
            .find(|f| f.get("name").and_then(Value::as_str) == Some("match_all"))
            .expect("match_all must be present");
        for field in ["name", "signature", "doc", "kind", "deprecated"] {
            assert!(
                entry.get(field).is_some(),
                "serialized entry is missing `{field}`"
            );
        }

        // Assert non-empty doc on an entry the SERVER is the sole source for.
        // The frontend catalog carries its own prose for the O2 UDFs and wins
        // on merge, so requiring a server-side doc for match_all would pin data
        // the UI never renders.
        let alias = list
            .iter()
            .find(|f| f.get("name").and_then(Value::as_str) == Some("match_all_raw"))
            .expect("rewriter alias must be present");
        assert!(!alias["doc"].as_str().unwrap_or("").is_empty());
        assert_eq!(alias["deprecated"], Value::Bool(true));
    }

    // ── is_origin_allowed unit tests ──────────────────────────────────────────

    #[tokio::test]
    async fn cross_origin_ui_calls_pass_cors_and_read_their_headers() {
        let app = Router::new()
            .route("/x", get(|| async { "ok" }))
            .layer(cors_layer());
        let preflight = Request::builder()
            .method(Method::OPTIONS)
            .uri("/x")
            .header(header::ORIGIN, "http://localhost:5080")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
            .header(
                header::ACCESS_CONTROL_REQUEST_HEADERS,
                "if-none-match,if-match,x-o2-csrf",
            )
            .body(Body::empty())
            .unwrap();
        let get_req = Request::builder()
            .uri("/x")
            .header(header::ORIGIN, "http://localhost:5080")
            .body(Body::empty())
            .unwrap();
        let preflight = app.clone().oneshot(preflight).await.unwrap();
        let get_resp = app.clone().oneshot(get_req).await.unwrap();
        let allowed = preflight.headers()[header::ACCESS_CONTROL_ALLOW_HEADERS]
            .to_str()
            .unwrap()
            .to_lowercase();
        for name in ["if-none-match", "if-match", "x-o2-csrf"] {
            assert!(allowed.contains(name), "{allowed}");
        }
        let exposed = get_resp.headers()[header::ACCESS_CONTROL_EXPOSE_HEADERS]
            .to_str()
            .unwrap()
            .to_lowercase();
        for name in [
            "etag",
            "retry-after",
            "date",
            "www-authenticate",
            "mcp-session-id",
        ] {
            assert!(exposed.contains(name), "{exposed}");
        }
        let credentials = header::ACCESS_CONTROL_ALLOW_CREDENTIALS;
        assert_eq!(get_resp.headers()[&credentials], "true");
        let foreign = Request::builder()
            .uri("/x")
            .header(header::ORIGIN, "https://elsewhere.example.org")
            .body(Body::empty())
            .unwrap();
        let foreign = app.oneshot(foreign).await.unwrap();
        assert!(!foreign.headers().contains_key(&credentials));
    }

    #[test]
    fn test_cors_exact_match_allowed() {
        assert!(is_origin_allowed(
            b"https://app.example.com",
            "https://app.example.com"
        ));
    }

    #[test]
    fn test_cors_exact_match_with_port() {
        assert!(is_origin_allowed(
            b"https://app.example.com:8080",
            "https://app.example.com:8080"
        ));
    }

    #[test]
    fn test_cors_web_url_with_path_stripped() {
        // web_url has a path component — origin must still match scheme+host only.
        assert!(is_origin_allowed(
            b"https://app.example.com",
            "https://app.example.com/o2"
        ));
    }

    #[test]
    fn test_cors_prefix_bypass_denied() {
        // https://app.example.com.evil.com must NOT match https://app.example.com
        assert!(!is_origin_allowed(
            b"https://app.example.com.evil.com",
            "https://app.example.com"
        ));
    }

    #[test]
    fn test_cors_subdomain_denied() {
        assert!(!is_origin_allowed(
            b"https://sub.app.example.com",
            "https://app.example.com"
        ));
    }

    #[test]
    fn test_cors_different_scheme_denied() {
        assert!(!is_origin_allowed(
            b"http://app.example.com",
            "https://app.example.com"
        ));
    }

    #[test]
    fn test_cors_different_port_denied() {
        assert!(!is_origin_allowed(
            b"https://app.example.com:9000",
            "https://app.example.com:8080"
        ));
    }

    #[test]
    fn test_cors_malformed_web_url_denied() {
        // web_url without "://" is malformed — should deny
        assert!(!is_origin_allowed(
            b"https://app.example.com",
            "app.example.com"
        ));
    }

    #[test]
    fn test_cors_blank_extra_origin_entries_do_not_allow_all() {
        let web_url = "https://app.example.com";
        for extra in ["https://b.example.com,", " , ", "/"] {
            assert!(
                !is_origin_allowed_by_config(b"https://evil.example.org", web_url, extra),
                "{extra:?}"
            );
        }
        let extra = " https://b.example.com/ , ,https://c.example.com,";
        for allowed in [
            "https://app.example.com",
            "https://b.example.com",
            "https://c.example.com",
        ] {
            assert!(
                is_origin_allowed_by_config(allowed.as_bytes(), web_url, extra),
                "{allowed}"
            );
        }
    }

    #[tokio::test]
    async fn mcp_refuses_browser_origins_cors_does_not_allow() {
        let (web_url, extra) = ("https://o2.example.com", "https://app.example.com");
        let (mcp, elsewhere) = ("/api/default/mcp", "https://elsewhere.example.org");
        for (path, origin, cookie, refused) in [
            (mcp, None, true, false),
            (mcp, Some("https://o2.example.com"), true, false),
            (mcp, Some("https://app.example.com"), true, false),
            (mcp, Some(elsewhere), true, true),
            (mcp, Some(elsewhere), false, true),
            (mcp, Some("null"), true, true),
            ("/api/default/streams", Some(elsewhere), true, false),
        ] {
            let mut headers = header::HeaderMap::new();
            if cookie {
                let session = header::HeaderValue::from_static("auth_tokens=x");
                headers.insert(header::COOKIE, session);
            }
            if let Some(origin) = origin {
                headers.insert(header::ORIGIN, header::HeaderValue::from_static(origin));
            }
            let refusal = mcp_origin_refusal(path, &headers, web_url, extra);
            let status = refusal.as_ref().map(|r| r.status());
            assert_eq!(
                status,
                refused.then_some(StatusCode::FORBIDDEN),
                "{path} {origin:?} cookie: {cookie}"
            );
            if let Some(response) = refusal {
                let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let body: Value = serde_json::from_slice(&body).unwrap();
                assert_eq!(body["jsonrpc"], "2.0");
                assert!(body["id"].is_null() && body["error"]["message"].is_string());
            }
        }
    }

    #[test]
    fn test_cors_empty_web_url_allows_all() {
        // Empty web_url is permissive (dev mode)
        assert!(is_origin_allowed(b"https://any.origin.com", ""));
    }

    #[tokio::test]
    async fn test_cors_preflight_allows_assistant_chat_headers() {
        // One header missing from the allow-list fails the preflight and the POST is never sent.
        let app = Router::new()
            .route(
                "/default/ai/chat_stream",
                axum::routing::post(|| async { "ok" }),
            )
            .layer(cors_layer());
        let req = Request::builder()
            .method(Method::OPTIONS)
            .uri("/default/ai/chat_stream")
            .header(header::ORIGIN, "http://localhost:8081")
            .header(header::ACCESS_CONTROL_REQUEST_METHOD, "POST")
            .header(
                header::ACCESS_CONTROL_REQUEST_HEADERS,
                "content-type,traceparent,x-o2-assistant-session-id,x-o2-assistant-turn-id,\
                 last-event-id,mcp-session-id,mcp-protocol-version,mcp-method,mcp-name",
            )
            .body(Body::empty())
            .unwrap();

        let response = app.oneshot(req).await.unwrap();
        let allowed = response
            .headers()
            .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_ascii_lowercase();
        for name in [
            "content-type",
            "traceparent",
            X_O2_ASSISTANT_SESSION_ID.as_str(),
            X_O2_ASSISTANT_TURN_ID.as_str(),
            "last-event-id",
            "mcp-session-id",
            "mcp-protocol-version",
            "mcp-method",
            "mcp-name",
        ] {
            assert!(
                allowed.split(',').any(|h| h.trim() == name),
                "{name} missing from access-control-allow-headers: {allowed}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn toolset_oauth_routes_are_registered_and_the_redirect_uri_is_not_a_toolset_id() {
        for path in ["start", "exchange", "disconnect"] {
            let req = Request::builder()
                .method("POST")
                .uri(format!("/acme/ai/toolsets/t1/oauth/{path}"))
                .body(Body::empty())
                .unwrap();
            let status = ai_routes().oneshot(req).await.unwrap().status();
            assert!(
                status != StatusCode::NOT_FOUND && status != StatusCode::METHOD_NOT_ALLOWED,
                "{path}: {status}"
            );
        }
        let req = Request::builder()
            .uri("/acme/ai/toolsets/oauth/redirect_uri")
            .body(Body::empty())
            .unwrap();
        let response = ai_routes().oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(
            body["redirect_uri"]
                .as_str()
                .is_some_and(|uri| uri.ends_with("/web/ai/toolsets/oauth/callback")),
            "{body}"
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_shared_app_routes_are_registered_ahead_of_the_toolset_id() {
        // A method the route lacks answers 405 only when its own path is registered: `{id}` takes
        // PATCH.
        for path in [
            "/_meta/ai/toolsets/shared_apps",
            "/_meta/ai/toolsets/shared_apps/available",
            "/_meta/ai/toolsets/shared_apps/slack",
            "/_meta/ai/toolsets/shared_apps_settings",
        ] {
            let req = Request::builder()
                .method("PATCH")
                .uri(path)
                .body(Body::empty())
                .unwrap();
            let status = ai_routes().oneshot(req).await.unwrap().status();
            assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED, "{path}");
        }
    }

    #[test]
    fn assistant_approval_exempts_only_chat_confirm_cancel_and_mcp() {
        for path in [
            "/default/ai/chat",
            "/default/ai/chat_stream",
            "/default/ai/confirm/s1",
            "/default/ai/chats/s1/cancel",
            "/default/ai/chats/s1/steer",
            "/mcp/ai/chat",
            "/default/mcp",
            "/default/mcp/",
            "/ai/mcp",
            "/v2/ai/chat",
            "/v2/default/ai/memory/agent_edits",
            "/v2/default/ai/toolsets/evaluate",
            "/default/ai/feedback",
        ] {
            assert!(assistant_approval_exempt(path), "{path} should be exempt");
        }
        for path in [
            "/default/streams/ai/data_by_time_range",
            "/default/streams/ai/delete_fields",
            "/default/streams/ai/settings",
            "/default/streams/mcp",
            "/default/functions/mcp",
            "/ai/streams/logs/settings",
            "/ai/alerts/a1",
            "/mcp/streams/logs",
            "/v2/default/ai/chat",
            "/v2/streams/ai/settings",
            "/v2/default/alerts/a1",
            "/default/mcp/extra",
            "/ai/ai/settings",
            "/default/ai/settings",
            "/default/ai/toolsets/t1",
            "/default/ai/grants/g1",
            "/default/ai/chats/s1/shares",
            "/default/ai/feedback/x",
            "/v2/default/ai/feedback",
            "/default/ai/activity/a1/undo",
            "/default/ai/memory/agent_edits",
            "/v2/default/ai/memory/org",
            "/v2/default/ai/memory/agent_edits/x",
            "/default/ai/toolsets/evaluate",
            "/v2/default/ai/toolsets/evaluate/x",
            "/v2/default/ai/toolsets/t1",
            "/",
        ] {
            assert!(
                !assistant_approval_exempt(path),
                "{path} must need approval"
            );
        }
    }

    #[test]
    fn mcp_www_authenticate_skips_non_401() {
        let uri: Uri = "/default/mcp".parse().unwrap();
        let resp = (StatusCode::OK, "ok").into_response();
        let out = maybe_add_mcp_www_authenticate(&uri, resp, false);
        assert!(!out.headers().contains_key(header::WWW_AUTHENTICATE));
    }

    #[test]
    fn mcp_www_authenticate_skips_non_mcp_routes() {
        // A stream literally named "mcp" must NOT get the MCP challenge.
        for p in [
            "/default/streams/mcp",
            "/default/streams/foo",
            "/default/dashboards/mcp",
        ] {
            let uri: Uri = p.parse().unwrap();
            let resp = (StatusCode::UNAUTHORIZED, "no").into_response();
            let out = maybe_add_mcp_www_authenticate(&uri, resp, false);
            assert!(
                !out.headers().contains_key(header::WWW_AUTHENTICATE),
                "non-mcp path {p} must not carry an MCP WWW-Authenticate challenge"
            );
        }
    }

    #[test]
    fn mcp_www_authenticate_rejects_header_injection_in_org_id() {
        // A `"` in the org segment previously closed the quoted-string parameter
        // and let the caller append a second challenge (e.g. `Basic realm="…"`,
        // which browsers render as a credential prompt on our own origin).
        // Such an org id is not valid, so no challenge must be emitted at all.
        for org in [
            r#"x",Basic,realm="phish"#,
            r#"a"b"#,
            r"back\slash",
            "sp ace",
            "",
        ] {
            let uri: Uri = format!("/{org}/mcp").parse().unwrap_or_else(|_| {
                // Unparseable URIs can never reach the middleware; use a benign
                // stand-in so the loop still asserts the no-header outcome.
                "//mcp".parse().unwrap()
            });
            let resp = (StatusCode::UNAUTHORIZED, "no").into_response();
            let out = maybe_add_mcp_www_authenticate(&uri, resp, false);
            if let Some(v) = out.headers().get(header::WWW_AUTHENTICATE) {
                let v = v.to_str().unwrap();
                assert!(
                    !v.contains(r#"","#) && !v.contains("Basic"),
                    "injected challenge for org {org:?}: {v}"
                );
            }
        }
    }

    #[test]
    fn mcp_www_authenticate_targets_mcp_endpoint() {
        let uri: Uri = "/default/mcp".parse().unwrap();
        let resp = (StatusCode::UNAUTHORIZED, "no").into_response();
        let out = maybe_add_mcp_www_authenticate(&uri, resp, false);
        // Enterprise adds the RFC 9728 challenge (when dex is enabled); OSS never does.
        // Assert only that the path classification did not panic and that any header
        // present is the expected RFC 9728 shape.
        if let Some(v) = out.headers().get(header::WWW_AUTHENTICATE) {
            let v = v.to_str().unwrap();
            assert!(
                v.contains("resource_metadata="),
                "unexpected challenge: {v}"
            );
            assert!(
                v.contains("/.well-known/oauth-protected-resource/api/default/mcp"),
                "unexpected challenge: {v}"
            );
        }
    }

    #[tokio::test]
    async fn a_router_node_serves_mcp_itself_and_dispatches_other_api_calls() {
        let app = router_node_routes();
        for (method, uri, served_locally) in [
            (Method::POST, "/api/default/mcp", true),
            (Method::GET, "/api/default/mcp", true),
            (Method::DELETE, "/api/default/mcp", true),
            (Method::POST, "/api/default/_search", false),
            (Method::GET, "/api/default/streams", false),
        ] {
            let req = Request::builder()
                .method(method.clone())
                .uri(uri)
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(req).await.unwrap();
            // Only `with_service_layers` stamps `x-api-node`; `dispatch` answers 503 with no nodes,
            // or 502 when other tests have cached nodes that do not listen.
            let stamped = response.headers().contains_key("x-api-node");
            assert_eq!(stamped, served_locally, "{method} {uri}");
            let status = response.status();
            if served_locally {
                assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri}");
            } else {
                assert!(
                    matches!(
                        status,
                        StatusCode::BAD_GATEWAY | StatusCode::SERVICE_UNAVAILABLE
                    ),
                    "{method} {uri}: {status}"
                );
            }
        }
    }

    #[tokio::test]
    async fn a_rerouted_mcp_call_sees_only_its_own_params_and_route_and_keeps_the_rest() {
        #[derive(Clone)]
        struct Outer;
        let probe = |Path(org): Path<String>,
                     route: MatchedPath,
                     outer: Option<axum::Extension<Outer>>,
                     original: axum::extract::OriginalUri| async move {
            format!(
                "{org} {} {} {}",
                route.as_str(),
                outer.is_some(),
                original.0.path()
            )
        };
        let dispatch_routes = Router::new().route("/api/{*path}", any(|| async { "dispatch" }));
        let local_mcp =
            Router::new().nest("/api", Router::new().route("/{org_id}/mcp", any(probe)));
        let app = Router::new()
            .nest("/base", serving_mcp_locally(dispatch_routes, local_mcp))
            .layer(axum::Extension(Outer));
        for (uri, want) in [
            (
                "/base/api/acme/mcp",
                "acme /api/{org_id}/mcp true /base/api/acme/mcp",
            ),
            ("/base/api/acme/_search", "dispatch"),
            ("/base/api/acme/mcp/", "dispatch"),
            ("/base/api/acme/streams/mcp", "dispatch"),
            ("/base/api/mcp", "dispatch"),
        ] {
            let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
            let response = app.clone().oneshot(req).await.unwrap();
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&body), want, "{uri}");
        }
    }

    // Pins the half of the a36fcfc537 layer ordering that custom domains must not break.
    #[tokio::test]
    async fn root_still_redirects_to_web_on_an_unclaimed_host() {
        let app = create_app_router(|_| Router::new());

        let req = Request::builder()
            .uri("/")
            .header(header::HOST, "localhost")
            .body(Body::empty())
            .unwrap();

        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::PERMANENT_REDIRECT);
        assert_eq!(
            response
                .headers()
                .get(header::LOCATION)
                .and_then(|v| v.to_str().ok()),
            Some("/web/")
        );
    }

    // The a36fcfc537 ordering is what lets a claimed Host serve `/` instead of 308ing to /web/.
    #[tokio::test]
    async fn the_outermost_layer_intercepts_root_ahead_of_the_web_redirect() {
        let app = create_app_router(|_| Router::new()).layer(middleware::from_fn(
            |req: axum::extract::Request, next: middleware::Next| async move {
                if req.uri().path() == "/" {
                    return (StatusCode::OK, "intercepted").into_response();
                }
                next.run(req).await
            },
        ));

        let req = Request::builder()
            .uri("/")
            .header(header::HOST, "claimed.example.com")
            .body(Body::empty())
            .unwrap();

        let response = app.oneshot(req).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    /// `service_routes()` minus comments, whitespace and wrap commas.
    fn service_routes_registrations() -> String {
        let source = include_str!("mod.rs");
        let start = source.find("fn service_route_table() -> Router {").unwrap();
        let end = start + source[start..].find("\n}\n").unwrap();
        let mut body = String::new();
        let mut rest = &source[start..end];
        while let Some(at) = rest.find("/*") {
            body.push_str(&rest[..at]);
            rest = rest[at..]
                .find("*/")
                .map_or("", |close| &rest[at + close + 2..]);
        }
        body.push_str(rest);
        body.lines()
            .map(|line| line.split("//").next().unwrap_or_default())
            .collect::<String>()
            .split_whitespace()
            .collect::<String>()
            .replace(",)", ")")
    }

    #[test]
    fn service_streams_routes_are_merged_unconditionally_in_service_routes() {
        assert!(
            service_routes_registrations().contains(".merge(service_streams_routes())"),
            "service_routes() must merge service_streams_routes() outside the enterprise block"
        );
    }

    #[test]
    fn metric_usage_route_is_registered_in_service_routes() {
        assert!(
            service_routes_registrations().contains(
                r#".route("/{org_id}/metrics/{metric_name}/usage",get(metrics_usage::get_metric_usage))"#
            ),
            "GET /{{org_id}}/metrics/{{metric_name}}/usage must be registered in service_routes()"
        );
    }

    #[test]
    fn metric_usage_is_published_in_the_openapi_surface() {
        let spec = super::openapi::ApiDoc::openapi();
        let path = spec
            .paths
            .paths
            .get("/api/{org_id}/metrics/{metric_name}/usage")
            .expect("metric usage is missing from the OpenAPI surface");
        assert_eq!(
            path.get.as_ref().and_then(|op| op.operation_id.as_deref()),
            Some("GetMetricUsage")
        );
    }

    #[test]
    fn parse_tree_is_published_in_the_openapi_surface() {
        let spec = super::openapi::ApiDoc::openapi();
        let path = spec
            .paths
            .paths
            .get("/api/{org_id}/prometheus/api/v1/parse_tree")
            .expect("parse_tree is missing from the OpenAPI surface");
        assert_eq!(
            path.post.as_ref().and_then(|op| op.operation_id.as_deref()),
            Some("PrometheusParseTree")
        );
    }

    #[test]
    fn parse_tree_route_is_registered_in_service_routes() {
        assert!(
            service_routes_registrations().contains(
                r#".route("/{org_id}/prometheus/api/v1/parse_tree",post(promql::parse_tree))"#
            ),
            "POST /{{org_id}}/prometheus/api/v1/parse_tree must be registered in service_routes()"
        );
    }

    #[tokio::test]
    async fn metric_usage_route_dispatches_get_and_rejects_other_methods() {
        let app = Router::new().route(
            "/{org_id}/metrics/{metric_name}/usage",
            get(metrics_usage::get_metric_usage),
        );
        let request = |method: &str| {
            Request::builder()
                .method(method)
                .uri("/myorg/metrics/http_requests_total/usage")
                .body(Body::empty())
                .unwrap()
        };

        // No user header: the handler's own extractor answers, before any scan.
        let get = app.clone().oneshot(request("GET")).await.unwrap();
        assert_eq!(get.status(), StatusCode::BAD_REQUEST);

        let post = app.oneshot(request("POST")).await.unwrap();
        assert_eq!(post.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[test]
    fn org_metric_usage_route_is_registered_and_published() {
        assert!(
            service_routes_registrations().contains(
                r#".route("/{org_id}/metrics/usage",get(metrics_usage::get_org_metric_usage))"#
            ),
            "GET /{{org_id}}/metrics/usage must be registered in service_routes()"
        );
        let spec = super::openapi::ApiDoc::openapi();
        let path = spec
            .paths
            .paths
            .get("/api/{org_id}/metrics/usage")
            .expect("org metric usage is missing from the OpenAPI surface");
        assert_eq!(
            path.get.as_ref().and_then(|op| op.operation_id.as_deref()),
            Some("GetOrgMetricUsage")
        );
    }

    #[tokio::test]
    async fn rca_steer_route_refuses_put_and_delete() {
        const STEER_PATH: &str =
            "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/steer";
        assert!(
            service_routes_registrations().contains(&format!(
                r#".route("{STEER_PATH}",post(alerts::incidents::steer_incident_rca_run))"#
            )),
            "the steer path must be registered in service_routes() for POST only"
        );
        let app = Router::new().route(STEER_PATH, post(alerts::incidents::steer_incident_rca_run));
        for method in ["PUT", "DELETE"] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri("/v2/myorg/alerts/incidents/inc1/rca/runs/run1/steer")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{method}"
            );
        }
    }

    #[tokio::test]
    async fn rca_resume_route_takes_only_post() {
        const RESUME_PATH: &str =
            "/v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}/resume";
        let registrations = service_routes_registrations();
        assert!(
            registrations.contains(&format!(
                r#".route("{RESUME_PATH}",post(alerts::incidents::resume_incident_rca_run))"#
            )),
            "the resume path must be registered in service_routes() for POST only"
        );

        let app = Router::new().route(
            RESUME_PATH,
            post(alerts::incidents::resume_incident_rca_run),
        );
        for (method, uri) in [
            (
                "GET",
                "/v2/myorg/alerts/incidents/inc1/rca/runs/run1/resume",
            ),
            (
                "PUT",
                "/v2/myorg/alerts/incidents/inc1/rca/runs/run1/resume",
            ),
            (
                "DELETE",
                "/v2/myorg/alerts/incidents/inc1/rca/runs/run1/resume",
            ),
        ] {
            let response = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(method)
                        .uri(uri)
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED,
                "{method} {uri}"
            );
        }
    }

    fn node_request(user_id: &str) -> Request<Body> {
        Request::builder()
            .uri("/metrics")
            .header("user_id", user_id)
            .body(Body::empty())
            .unwrap()
    }

    #[tokio::test]
    async fn node_routes_refuse_a_non_root_caller() {
        let response = node_routes()
            .oneshot(node_request("member@node-routes.test"))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn node_routes_serve_the_root_user() {
        let root = "root@node-routes.test";
        common::infra::config::ORG_USERS.insert(
            format!("{}/{root}", config::DEFAULT_ORG),
            infra::table::org_users::OrgUserRecord {
                role: config::meta::user::UserRole::Root,
                token: "token".to_string(),
                rum_token: None,
                org_id: config::DEFAULT_ORG.to_string(),
                email: root.to_string(),
                created_at: 0,
                allow_static_token: true,
            },
        );
        let response = node_routes().oneshot(node_request(root)).await.unwrap();
        assert_eq!(response.status(), StatusCode::OK);
    }

    async fn refusal_parts(error: AuthError, denied: bool) -> (StatusCode, String) {
        refusal_parts_on(error, denied, "incidents:default").await
    }

    async fn refusal_parts_on(
        error: AuthError,
        denied: bool,
        o2_type: &str,
    ) -> (StatusCode, String) {
        let denial = denied.then(|| {
            let err = infra::errors::ErrorCodes::LicenseFeatureNotEntitled("incidents".into());
            (
                StatusCode::FORBIDDEN,
                axum::Json(common::meta::http::HttpResponse::error_code(err)),
            )
                .into_response()
        });
        let response = refusal_response(error, denial, o2_type);
        let status = response.status();
        let body = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        (status, String::from_utf8_lossy(&body).into_owned())
    }

    #[tokio::test]
    async fn only_a_refused_role_on_a_locked_route_answers_with_the_license_denial() {
        let role = || AuthError::RoleRefused {
            user_email: "viewer@example.com".to_string(),
            message: "Unauthorized Access".to_string(),
            mobile: None,
        };
        let (status, body) = refusal_parts(role(), true).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert!(body.contains("40001"), "{body}");
        assert!(body.contains("Incidents"), "{body}");

        assert_eq!(
            refusal_parts(role(), false).await,
            (StatusCode::FORBIDDEN, "Unauthorized Access".to_string())
        );
        assert_eq!(
            refusal_parts(AuthError::Unauthorized("no".to_string()), true).await,
            (StatusCode::UNAUTHORIZED, "no".to_string())
        );
        assert_eq!(
            refusal_parts(AuthError::Forbidden("Not allowed".to_string()), true).await,
            (StatusCode::FORBIDDEN, "Not allowed".to_string())
        );
    }

    #[tokio::test]
    async fn a_route_check_outage_is_a_503_even_on_a_locked_route() {
        use openobserve_core::authz::unavailable::UnavailableReason;

        let outage = || AuthError::authz_unavailable(None, UnavailableReason::Transport.into());
        for denied in [true, false] {
            let (status, body) = refusal_parts(outage(), denied).await;
            assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE, "{body}");
            assert!(body.contains("authz_unavailable"), "{body}");
        }
        let (status, _) = refusal_parts_on(outage(), false, "autoresolve:myorg").await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn a_refused_role_on_autoresolve_is_told_which_permission_it_lacks() {
        let role = || AuthError::RoleRefused {
            user_email: "editor@example.com".to_string(),
            message: "Unauthorized Access".to_string(),
            mobile: None,
        };
        let refused = (StatusCode::FORBIDDEN, AUTORESOLVE_REFUSAL.to_string());
        let bare = (StatusCode::FORBIDDEN, "Unauthorized Access".to_string());
        #[rustfmt::skip]
        let cases: [(&str, AuthError, &str, (StatusCode, String)); 5] = [
            ("autoresolve_org", role(), "autoresolve:myorg", refused.clone()),
            ("autoresolve_all_org", role(), "autoresolve:_all_myorg", refused),
            ("other_resource", role(), "incidents:myorg", bare.clone()),
            ("prefix_lookalike", role(), "autoresolve_x:myorg", bare),
            ("failed_credential", AuthError::Unauthorized("no".to_string()), "autoresolve:myorg", (StatusCode::UNAUTHORIZED, "no".to_string())),
        ];
        for (case, error, o2_type, expected) in cases {
            assert_eq!(
                refusal_parts_on(error, false, o2_type).await,
                expected,
                "{case}"
            );
        }
        // An unlicensed AutoResolve still answers with the license denial.
        let (_, body) = refusal_parts_on(role(), true, "autoresolve:myorg").await;
        assert!(body.contains("40001"), "{body}");
    }

    /// Paths of the `.route(` calls in `source` that no `require_features` covers.
    fn routes_without_a_gate(source: &str) -> Vec<String> {
        const GATE: &str = "require_features";
        fn call_args(text: &str) -> &str {
            let mut depth = 1;
            for (at, c) in text.char_indices() {
                depth += match c {
                    '(' => 1,
                    ')' => -1,
                    _ => 0,
                };
                if depth == 0 {
                    return &text[..at];
                }
            }
            text
        }

        let code = source
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");
        let mut ungated = Vec::new();
        for (at, _) in code.match_indices(".route(") {
            let rest = &code[at + ".route(".len()..];
            let args = call_args(rest);
            let after = &rest[args.len()..];
            let section_end = ["router = ", "let public"]
                .iter()
                .filter_map(|stop| after.find(stop))
                .min()
                .unwrap_or(after.len());
            // A router-level layer covers the routes above it; a sibling's own layer does not.
            let mut chain = String::new();
            let mut tail = &after[..section_end];
            while let Some(next) = tail.find(".route(") {
                chain.push_str(&tail[..next]);
                let sibling = &tail[next + ".route(".len()..];
                tail = &sibling[call_args(sibling).len()..];
            }
            chain.push_str(tail);
            let router_gated = chain
                .match_indices(".route_layer(")
                .any(|(at, _)| call_args(&chain[at + ".route_layer(".len()..]).contains(GATE));
            if !args.contains(GATE) && !router_gated {
                ungated.push(args.split('"').nth(1).unwrap_or(args).to_string());
            }
        }
        ungated
    }

    #[test]
    fn the_route_scan_tells_a_gate_from_a_sibling_gate() {
        let source = r#"
            router = router.route("/own", post(a).route_layer(require_features));
            router = router.route("/none", get(a));
            router = router.route("/mention_only", get(a)).named(require_features);
            router = router
                .route("/before_sibling", get(a))
                .route("/sibling", get(a).route_layer(require_features));
            // .route("/commented", get(a));
            let public = Router::new()
                .route("/chained", get(a))
                .route_layer(require_features)
                .route("/after_layer", get(a));
            router = router.merge(public);
        "#;
        assert_eq!(
            routes_without_a_gate(source),
            ["/none", "/mention_only", "/before_sibling", "/after_layer"]
        );
    }

    /// The route table cannot see routes served outside `auth_middleware`, so this reads them.
    #[test]
    fn every_public_route_has_a_license_gate_or_is_listed() {
        let mut public_ungated = vec![
            "/.well-known/oauth-authorization-server",
            "/.well-known/oauth-protected-resource",
            "/.well-known/oauth-protected-resource/{*resource_path}",
            "/api/slack/commands",
            "/api/slack/events",
            "/api/slack/interactions",
            "/api/v2/{org_id}/alerts/charts/render",
            // These two are refused inside their handlers, only after the credential is verified.
            "/api/v2/{org_id}/oncall/ack",
            "/api/v2/{org_id}/oncall/ack/voice/{token}",
            "/azure",
            "/docs",
            "/healthz",
            "/login",
            "/marketplace/aws/register",
            "/metrics",
            "/profile/cpu",
            "/profile/memory",
            "/profile/stats",
            "/schedulez",
            "/stripe",
        ];
        public_ungated.sort_unstable();
        let src = include_str!("mod.rs");
        let (production, _) = src
            .split_once("\n#[cfg(test)]\nmod tests {")
            .expect("test module marker moved; this scan would read fixtures as routes");
        let body = |signature: &str| {
            let start = production
                .find(signature)
                .unwrap_or_else(|| panic!("{signature} moved; point this scan at the new name"));
            &production[start..start + production[start..].find("\n}\n").unwrap()]
        };
        let mut found = routes_without_a_gate(body("pub fn basic_routes() -> Router {"));
        found.sort_unstable();
        assert_eq!(
            found, public_ungated,
            "left is what the source registers without a route gate, right is the allowed list: gate \
             a new public route, list it if it stays open by design or checks in its handler, and \
             remove an entry once it has a gate"
        );
    }

    /// Every (method, template) the `/api` tree serves, parsed from this file's production code.
    fn api_routes() -> std::collections::BTreeMap<String, std::collections::BTreeSet<String>> {
        let src = include_str!("mod.rs");
        let (production, _) = src.split_once("\n#[cfg(test)]\nmod tests {").unwrap();
        let section = |from: &str, to: &str| {
            let start = production.find(from).unwrap();
            let end = start + production[start..].find(to).unwrap();
            &production[start..end]
        };
        let api_tree = [
            section("fn ai_chat_routes(", "pub fn other_service_routes("),
            section("fn es_compat_routes(", "\n}\n"),
        ];
        let methods =
            regex::Regex::new(r"(?:^|[\s(.,])(get|post|put|delete|patch|head)\(").unwrap();
        let mut routes =
            std::collections::BTreeMap::<String, std::collections::BTreeSet<String>>::new();
        for text in api_tree {
            for (at, _) in text.match_indices(".route(") {
                let args = &text[at + ".route(".len()..];
                let mut depth = 1;
                let end = args
                    .char_indices()
                    .find(|(_, c)| {
                        depth += match c {
                            '(' => 1,
                            ')' => -1,
                            _ => 0,
                        };
                        depth == 0
                    })
                    .unwrap()
                    .0;
                let args = &args[..end];
                let template = args.split('"').nth(1).unwrap().to_string();
                let found: Vec<String> = methods
                    .captures_iter(args)
                    .map(|c| c[1].to_uppercase())
                    .collect();
                assert!(!found.is_empty(), "no method parsed for {template}");
                routes.entry(template).or_default().extend(found);
            }
        }
        routes
    }

    fn template_segments(template: &str) -> Vec<&str> {
        template.trim_start_matches('/').split('/').collect()
    }

    fn is_param(segment: &str) -> bool {
        segment.starts_with('{')
    }

    fn neutral_path(template: &str) -> String {
        template_segments(template)
            .iter()
            .map(|s| if is_param(s) { "zz" } else { s })
            .collect::<Vec<_>>()
            .join("/")
    }

    /// The route axum dispatches to: at the first differing segment a literal beats a parameter.
    fn owner<'a>(templates: &[&'a str], path: &[&str]) -> Option<&'a str> {
        let matches = |t: &&str| {
            let segs = template_segments(t);
            segs.len() == path.len() && segs.iter().zip(path).all(|(s, p)| is_param(s) || s == p)
        };
        templates.iter().copied().filter(matches).max_by(|a, b| {
            let rank = |t: &str| -> Vec<bool> {
                template_segments(t).iter().map(|s| !is_param(s)).collect()
            };
            rank(a).cmp(&rank(b))
        })
    }

    /// Every `METHOD template` of the router that `in_scope` admits, sorted.
    fn scope_allows(in_scope: fn(&Method, &str) -> bool) -> Vec<String> {
        let mut allowed = Vec::new();
        for (template, methods) in api_routes() {
            for method in methods {
                let m = Method::from_bytes(method.as_bytes()).unwrap();
                if in_scope(&m, &neutral_path(&template)) {
                    allowed.push(format!("{method} {template}"));
                }
            }
        }
        allowed.sort();
        allowed
    }

    fn sorted(expected: &[&str]) -> Vec<String> {
        let mut expected: Vec<String> = expected.iter().map(|s| s.to_string()).collect();
        expected.sort();
        expected
    }

    /// Paths where `in_scope` admits a request that axum hands to a route it refuses, or back.
    fn dispatch_disagreements(in_scope: fn(&Method, &str) -> bool) -> Vec<String> {
        let mut routes = api_routes();
        // The aliases are built with format!, so the source parser never sees them.
        for suffix in SECRETS_STREAM_SUFFIXES
            .iter()
            .chain(&SECRETS_SEARCH_SUFFIXES)
        {
            routes.insert(
                format!("/{{org_id}}/secrets/{suffix}"),
                ["GET", "POST"].map(String::from).into(),
            );
        }
        let templates: Vec<&str> = routes.keys().map(String::as_str).collect();
        let mut wrong = Vec::new();
        for r in &templates {
            for a in &templates {
                let (rs, as_) = (template_segments(r), template_segments(a));
                if rs.len() != as_.len() {
                    continue;
                }
                let merged: Option<Vec<&str>> = rs
                    .iter()
                    .zip(&as_)
                    .map(|(x, y)| match (is_param(x), is_param(y)) {
                        (false, false) => (x == y).then_some(*x),
                        (false, true) => Some(*x),
                        (true, false) => Some(*y),
                        (true, true) => Some("zz"),
                    })
                    .collect();
                let Some(path) = merged else { continue };
                let Some(owner) = owner(&templates, &path) else {
                    continue;
                };
                for method in &routes[owner] {
                    let m = Method::from_bytes(method.as_bytes()).unwrap();
                    let joined = path.join("/");
                    if in_scope(&m, &joined) != in_scope(&m, &neutral_path(owner)) {
                        wrong.push(format!("{method} {joined} dispatches to {owner}"));
                    }
                }
            }
        }
        wrong.sort();
        wrong.dedup();
        wrong
    }

    #[test]
    fn assistant_scope_is_exactly_these_router_routes() {
        use openobserve_api_common::auth::delegation::in_assistant_scope;

        #[allow(unused_mut)]
        let mut expected = vec![
            "GET /v2/{org_id}/alerts",
            "GET /v2/{org_id}/alerts/history",
            "GET /v2/{org_id}/alerts/incidents",
            "GET /v2/{org_id}/alerts/incidents/stats",
            "GET /v2/{org_id}/alerts/incidents/{incident_id}",
            "GET /v2/{org_id}/alerts/incidents/{incident_id}/events",
            "GET /v2/{org_id}/alerts/incidents/{incident_id}/rca/runs",
            "GET /v2/{org_id}/alerts/incidents/{incident_id}/rca/runs/{run_id}",
            "GET /v2/{org_id}/alerts/rca_runs",
            "GET /v2/{org_id}/alerts/tags",
            "GET /v2/{org_id}/alerts/{alert_id}",
            "GET /v2/{org_id}/alerts/{alert_id}/groups",
            "GET /v2/{org_id}/alerts/{alert_id}/groups/transitions",
            "GET /v2/{org_id}/folders/{folder_type}",
            "GET /v2/{org_id}/folders/{folder_type}/name/{folder_name}",
            "GET /v2/{org_id}/folders/{folder_type}/{folder_id}",
            "GET /{org_id}/dashboards",
            "GET /{org_id}/dashboards/{dashboard_id}",
            "GET /{org_id}/functions",
            "GET /{org_id}/mcp",
            "GET /{org_id}/oncall/incidents/{incident_id}/responses",
            "GET /{org_id}/oncall/responses",
            "GET /{org_id}/oncall/responses/escalation",
            "GET /{org_id}/oncall/responses/{response_id}",
            "GET /{org_id}/oncall/responses/{response_id}/escalation",
            "GET /{org_id}/oncall/responses/{response_id}/history",
            "GET /{org_id}/oncall/teams",
            "GET /{org_id}/oncall/teams/context",
            "GET /{org_id}/oncall/teams/{team_id}",
            "GET /{org_id}/oncall/teams/{team_id}/members",
            "GET /{org_id}/oncall/teams/{team_id}/on-call",
            "GET /{org_id}/oncall/teams/{team_id}/overrides",
            "GET /{org_id}/oncall/teams/{team_id}/overview",
            "GET /{org_id}/oncall/teams/{team_id}/resolved-schedule",
            "GET /{org_id}/oncall/teams/{team_id}/schedule",
            "GET /{org_id}/prometheus/api/v1/query",
            "GET /{org_id}/prometheus/api/v1/query_range",
            "GET /{org_id}/streams",
            "GET /{org_id}/streams/{stream_name}/schema",
            "GET /{org_id}/{stream_name}/_around",
            "GET /{org_id}/{stream_name}/_values",
            "GET /{org_id}/{stream_name}/traces/latest",
            "GET /{org_id}/{stream_name}/traces/latest_stream",
            "GET /{org_id}/{stream_name}/traces/session",
            "GET /{org_id}/{stream_name}/traces/session/details",
            "GET /{org_id}/{stream_name}/traces/time_range",
            "GET /{org_id}/{stream_name}/traces/user",
            "GET /{org_id}/{stream_name}/traces/{trace_id}/dag",
            "GET /{org_id}/{stream_name}/traces/{trace_id}/details",
            "PATCH /v2/{org_id}/alerts/incidents/{incident_id}/update",
            "POST /v2/{org_id}/alerts/incidents/{incident_id}/events/comment",
            "POST /v2/{org_id}/downtimes",
            "POST /v2/{org_id}/downtimes/{downtime_id}/cancel",
            "POST /{org_id}/_search",
            "POST /{org_id}/ai/chat",
            "POST /{org_id}/ai/chat_stream",
            "POST /{org_id}/ai/chats/{session_id}/cancel",
            "POST /{org_id}/ai/confirm/{session_id}",
            "POST /{org_id}/ai/feedback",
            "POST /{org_id}/mcp",
            "POST /{org_id}/oncall/responses/{response_id}/acknowledge",
            "POST /{org_id}/oncall/responses/{response_id}/resolve",
            "POST /{org_id}/oncall/responses/{response_id}/snooze",
            "POST /{org_id}/oncall/responses/{response_id}/unsnooze",
            "POST /{org_id}/prometheus/api/v1/query",
            "POST /{org_id}/prometheus/api/v1/query_range",
            "POST /{org_id}/{stream_name}/_around",
        ];
        #[cfg(feature = "enterprise")]
        expected.extend([
            "GET /v2/{org_id}/autoobserve/incidents",
            "GET /v2/{org_id}/autoobserve/suggestions",
            "POST /v2/{org_id}/ai/toolsets/evaluate",
        ]);
        assert_eq!(scope_allows(in_assistant_scope), sorted(&expected));
        for (method, path) in [
            (Method::GET, "v2/zz/ai/toolsets/evaluate"),
            (Method::POST, "v2/zz/ai/toolsets/t1"),
            (Method::POST, "v2/zz/ai/toolsets/evaluate/x"),
            (Method::POST, "zz/ai/toolsets/evaluate"),
        ] {
            assert!(!in_assistant_scope(&method, path), "{method} {path}");
        }
    }

    #[test]
    fn slack_action_scope_routes_are_exactly() {
        use openobserve_api_common::auth::delegation::in_slack_action_scope;

        #[allow(unused_mut)]
        let mut expected = vec![
            "GET /v2/{org_id}/alerts/{alert_id}",
            "GET /v2/{org_id}/alerts/{alert_id}/acks",
            "GET /v2/{org_id}/alerts/{alert_id}/groups",
            "PATCH /v2/{org_id}/alerts/incidents/{incident_id}/update",
            "POST /v2/{org_id}/alerts/{alert_id}/ack",
            "POST /v2/{org_id}/alerts/{alert_id}/mute",
            "POST /v2/{org_id}/alerts/{alert_id}/mute/{downtime_id}/cancel",
            "POST /v2/{org_id}/alerts/{alert_id}/mute/{downtime_id}/extend",
            "POST /v2/{org_id}/alerts/{alert_id}/unack",
            "POST /{org_id}/oncall/responses/{response_id}/acknowledge",
            "POST /{org_id}/oncall/responses/{response_id}/resolve",
            "POST /{org_id}/oncall/responses/{response_id}/snooze",
            "POST /{org_id}/oncall/responses/{response_id}/unacknowledge",
        ];
        #[cfg(feature = "enterprise")]
        expected.extend([
            "GET /v2/{org_id}/autoobserve/decisions/preview",
            "GET /{org_id}/settings/autoobserve",
            "POST /v2/{org_id}/autoobserve/decisions",
            "POST /v2/{org_id}/autoobserve/decisions/{decision_id}/undo",
            "POST /v2/{org_id}/autoresolve/runs/{run_id}/approve",
            "POST /v2/{org_id}/autoresolve/runs/{run_id}/decline",
            "POST /v2/{org_id}/autoresolve/saved/{autoresolve_id}/run",
            "POST /v2/{org_id}/autoresolve/saved/{autoresolve_id}/standing/stop",
            "POST /{org_id}/settings/autoobserve/pause",
            "POST /{org_id}/settings/autoobserve/resume",
            "PUT /{org_id}/settings/autoobserve",
        ]);
        assert_eq!(scope_allows(in_slack_action_scope), sorted(&expected));
    }

    /// A2b-R1, Q1: the `o2m.` allow-list, never a pairing route.
    #[test]
    fn mobile_scope_is_exactly_these_router_routes() {
        use openobserve_api_common::auth::mobile::mobile_scope;

        let expected = vec![
            "DELETE /{org_id}/oncall/my/devices/{install_id}",
            "GET /organizations",
            "GET /{org_id}/config",
            "GET /{org_id}/oncall/incidents/{incident_id}/responses",
            "GET /{org_id}/oncall/my/deliveries",
            "GET /{org_id}/oncall/my/devices",
            "GET /{org_id}/oncall/my/teams",
            "GET /{org_id}/oncall/responses",
            "GET /{org_id}/oncall/responses/{response_id}",
            "GET /{org_id}/oncall/responses/{response_id}/escalation",
            "GET /{org_id}/oncall/responses/{response_id}/history",
            "GET /{org_id}/oncall/responses/{response_id}/report",
            "GET /{org_id}/oncall/teams/{team_id}/overview",
            "POST /{org_id}/oncall/my/deliveries/read",
            "POST /{org_id}/oncall/my/devices/{install_id}/test",
            "POST /{org_id}/oncall/responses/{response_id}/acknowledge",
            "POST /{org_id}/oncall/responses/{response_id}/escalate",
            "POST /{org_id}/oncall/responses/{response_id}/handoff",
            "PUT /{org_id}/oncall/my/devices/{install_id}",
        ];
        assert_eq!(scope_allows(mobile_scope), sorted(&expected));
    }

    #[test]
    fn autoresolve_scope_is_exactly_these_router_routes() {
        use openobserve_api_common::auth::delegation::in_autoresolve_scope;

        #[allow(unused_mut)]
        let mut expected = vec![
            "GET /v2/{org_id}/alerts",
            "GET /v2/{org_id}/alerts/history",
            "GET /v2/{org_id}/alerts/incidents",
            "GET /v2/{org_id}/alerts/incidents/stats",
            "GET /v2/{org_id}/alerts/incidents/{incident_id}",
            "GET /v2/{org_id}/alerts/incidents/{incident_id}/rca/runs",
            "GET /v2/{org_id}/alerts/{alert_id}",
            "GET /v2/{org_id}/alerts/{alert_id}/acks",
            "GET /v2/{org_id}/alerts/{alert_id}/composite-references",
            "GET /v2/{org_id}/alerts/{alert_id}/composite-timeline",
            "GET /v2/{org_id}/downtimes",
            "GET /v2/{org_id}/downtimes/{downtime_id}",
            "GET /{org_id}/alerts/deduplication/semantic-groups",
            "GET /{org_id}/dashboards",
            "GET /{org_id}/dashboards/{dashboard_id}",
            "GET /{org_id}/dashboards/{dashboard_id}/annotations",
            "GET /{org_id}/db_monitoring/activity",
            "GET /{org_id}/db_monitoring/blocking",
            "GET /{org_id}/db_monitoring/databases",
            "GET /{org_id}/db_monitoring/deadlocks",
            "GET /{org_id}/db_monitoring/instance_metrics",
            "GET /{org_id}/db_monitoring/instances",
            "GET /{org_id}/db_monitoring/queries",
            "GET /{org_id}/db_monitoring/query/endpoints",
            "GET /{org_id}/db_monitoring/query/history",
            "GET /{org_id}/db_monitoring/query/insights",
            "GET /{org_id}/db_monitoring/samples",
            "GET /{org_id}/db_monitoring/server_queries",
            "GET /{org_id}/db_monitoring/server_samples",
            "GET /{org_id}/db_monitoring/table_health",
            "GET /{org_id}/mcp",
            "GET /{org_id}/pipelines",
            "GET /{org_id}/pipelines/history",
            "GET /{org_id}/pipelines/streams",
            "GET /{org_id}/pipelines/{pipeline_id}",
            "GET /{org_id}/prometheus/api/v1/format_query",
            "GET /{org_id}/prometheus/api/v1/label/{label_name}/values",
            "GET /{org_id}/prometheus/api/v1/labels",
            "GET /{org_id}/prometheus/api/v1/metadata",
            "GET /{org_id}/prometheus/api/v1/query",
            "GET /{org_id}/prometheus/api/v1/query_exemplars",
            "GET /{org_id}/prometheus/api/v1/query_range",
            "GET /{org_id}/prometheus/api/v1/series",
            "GET /{org_id}/query_functions",
            "GET /{org_id}/service_streams/_analytics",
            "GET /{org_id}/service_versions",
            "GET /{org_id}/service_versions/_services",
            "GET /{org_id}/service_versions/deploys",
            "GET /{org_id}/service_versions/verdicts",
            "GET /{org_id}/slos",
            "GET /{org_id}/slos/{slo_id}",
            "GET /{org_id}/slos/{slo_id}/groups",
            "GET /{org_id}/streams",
            "GET /{org_id}/streams/{stream_name}/schema",
            "GET /{org_id}/synthetics",
            "GET /{org_id}/synthetics/{id}/runs",
            "GET /{org_id}/synthetics/{id}/runs/{run_id}",
            "GET /{org_id}/{stream_name}/_around",
            "GET /{org_id}/{stream_name}/_values",
            "GET /{org_id}/{stream_name}/profiles/merge",
            "GET /{org_id}/{stream_name}/profiles/meta",
            "GET /{org_id}/{stream_name}/profiles/series",
            "GET /{org_id}/{stream_name}/profiles/tag_values",
            "GET /{org_id}/{stream_name}/traces/latest",
            "GET /{org_id}/{stream_name}/traces/latest_stream",
            "GET /{org_id}/{stream_name}/traces/session",
            "GET /{org_id}/{stream_name}/traces/session/details",
            "GET /{org_id}/{stream_name}/traces/time_range",
            "GET /{org_id}/{stream_name}/traces/user",
            "GET /{org_id}/{stream_name}/traces/{trace_id}/dag",
            "GET /{org_id}/{stream_name}/traces/{trace_id}/details",
            "POST /{org_id}/_search",
            "POST /{org_id}/_search_multi_stream",
            "POST /{org_id}/_search_stream",
            "POST /{org_id}/mcp",
            "POST /{org_id}/prometheus/api/v1/query",
            "POST /{org_id}/prometheus/api/v1/query_range",
        ];
        #[cfg(feature = "enterprise")]
        expected.extend([
            "GET /v2/{org_id}/alerts/history/summary",
            "GET /v2/{org_id}/autoobserve/incidents",
            "GET /v2/{org_id}/autoobserve/marks",
            "GET /{org_id}/anomaly_detection",
            "GET /{org_id}/anomaly_detection/history",
            "GET /{org_id}/anomaly_detection/{config_id}",
            "GET /{org_id}/fleet/audit",
            "GET /{org_id}/fleet/collectors",
            "GET /{org_id}/fleet/collectors/{id}",
            "GET /{org_id}/fleet/fleets",
            "GET /{org_id}/fleet/fleets/{fleet_id}",
            "GET /{org_id}/fleet/pipelines",
            "GET /{org_id}/fleet/rollouts",
            "GET /{org_id}/fleet/rollouts/{id}",
            "GET /{org_id}/fleet/summary",
            "GET /{org_id}/service_streams",
            "GET /{org_id}/service_streams/config/identity",
            "GET /{org_id}/traces/service_graph/topology/current",
            "POST /v2/{org_id}/autoresolve/runs/{run_id}/consume",
            "POST /v2/{org_id}/autoresolve/runs/{run_id}/outcome",
            "POST /v2/{org_id}/autoresolve/runs/{run_id}/plan",
            "POST /v2/{org_id}/autoresolve/runs/{run_id}/steps/{step_id}/result",
        ]);
        assert_eq!(scope_allows(in_autoresolve_scope), sorted(&expected));
    }

    /// A pattern parameter must not admit a path that axum hands to a more specific route.
    #[test]
    fn scopes_agree_with_axum_dispatch() {
        use openobserve_api_common::auth::delegation::{
            in_assistant_scope, in_autoresolve_scope, in_slack_action_scope,
        };

        let assistant: fn(&Method, &str) -> bool = in_assistant_scope;
        let cases = [
            ("assistant", assistant, "RESERVED_STREAM_SLOTS"),
            (
                "mobile",
                openobserve_api_common::auth::mobile::mobile_scope,
                "an Except list in api/common auth/mobile.rs",
            ),
            ("slack_action", in_slack_action_scope, "ALERT_ID_LITERALS"),
            (
                "autoresolve",
                in_autoresolve_scope,
                "RESERVED_STREAM_SLOTS or an *_ID_LITERALS list",
            ),
        ];
        for (scope, in_scope, fix) in cases {
            let wrong = dispatch_disagreements(in_scope);
            assert!(
                wrong.is_empty(),
                "{scope}: add the literal to {fix} in api/common auth/delegation.rs: {wrong:#?}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn autoresolve_routes_are_absent_with_the_flag_off() {
        assert!(
            !get_o2_config().autoresolve.enabled,
            "the routes mount only with O2_AUTORESOLVE_ENABLED on"
        );
        let app = Router::new().nest("/api", service_route_table());
        for (method, path) in [
            (Method::GET, "/api/v2/default/autoresolve/summary"),
            (Method::POST, "/api/v2/default/autoresolve/runs"),
            (Method::POST, "/api/v2/default/autoresolve/runs/r1/consume"),
        ] {
            let req = Request::builder()
                .method(method.clone())
                .uri(path)
                .header("user_id", "root@example.com")
                .header(header::CONTENT_TYPE, "application/json")
                .body(Body::from("{}"))
                .unwrap();
            let response = app.clone().oneshot(req).await.unwrap();
            assert_eq!(response.status(), StatusCode::NOT_FOUND, "{method} {path}");
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            // A handler's 404 carries a JSON message; only an unmatched route has no body.
            assert!(
                bytes.is_empty(),
                "{method} {path} reached a handler: {bytes:?}"
            );
        }
    }

    // Router-role pods merge basic_routes the same way, so this covers both node shapes.
    #[tokio::test]
    async fn slack_inbound_routes_need_no_o2_auth_and_cap_the_body_at_1_mib() {
        let app = Router::new()
            .merge(basic_routes())
            .nest("/api", service_routes());
        for path in [
            "/api/slack/events",
            "/api/slack/commands",
            "/api/slack/interactions",
        ] {
            let req = Request::builder()
                .method(Method::POST)
                .uri(path)
                .body(Body::from("{}"))
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(resp.status(), StatusCode::NOT_FOUND, "{path}");
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(body["message"], "Slack is not enabled", "{path}");

            let big = vec![b' '; slack::inbound::MAX_BODY_BYTES + 1];
            let req = Request::builder()
                .method(Method::POST)
                .uri(path)
                .body(Body::from(big))
                .unwrap();
            let status = app.clone().oneshot(req).await.unwrap().status();
            assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE, "{path}");
        }
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn an_unread_oauth_body_is_never_a_success() {
        let form = "application/x-www-form-urlencoded";
        let post = |path: &str, content_type: &str, len: usize| {
            let req = Request::builder()
                .method(Method::POST)
                .uri(path)
                .header("content-type", content_type)
                .body(Body::from(vec![b'a'; len]))
                .unwrap();
            mcp_oauth_server_routes().oneshot(req)
        };
        for path in [
            "/oauth/register",
            "/oauth/consent",
            "/oauth/token",
            "/oauth/revoke",
        ] {
            let resp = post(path, form, mcp_oauth::MAX_BODY_BYTES + 1)
                .await
                .unwrap();
            assert_eq!(resp.status(), StatusCode::PAYLOAD_TOO_LARGE, "{path}");
        }
        let resp = post("/oauth/revoke", "text/plain", 8).await.unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST, "not a form");
    }

    #[tokio::test]
    async fn an_org_named_slack_still_reaches_its_own_routes() {
        let app = Router::new()
            .merge(basic_routes())
            .nest("/api", service_routes());
        let req = Request::builder()
            .method(Method::GET)
            .uri("/api/slack/streams")
            .body(Body::empty())
            .unwrap();
        let status = app.oneshot(req).await.unwrap().status();
        assert_eq!(status, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn invites_are_not_served_unauthenticated_with_a_forged_identity_header() {
        let app = Router::new()
            .merge(basic_routes())
            .nest("/api", service_routes());
        for (method, uri, expected) in [
            (Method::GET, "/auth/invites", StatusCode::NOT_FOUND),
            (Method::DELETE, "/auth/invites/x", StatusCode::NOT_FOUND),
            (Method::GET, "/api/invites", StatusCode::UNAUTHORIZED),
            (Method::DELETE, "/api/invites/x", StatusCode::UNAUTHORIZED),
        ] {
            let req = Request::builder()
                .method(method.clone())
                .uri(uri)
                .header("user_id", "someone@example.com")
                .body(Body::empty())
                .unwrap();
            let status = app.clone().oneshot(req).await.unwrap().status();
            assert_eq!(status, expected, "{method} {uri}");
        }
    }

    #[tokio::test]
    async fn an_org_ingestion_token_is_judged_by_the_route_each_auth_layer_matched() {
        let org = "route_wiring_org";
        let token = "o2oi_route_wiring";
        common::infra::config::ORGANIZATIONS.write().await.insert(
            org.to_string(),
            common::meta::organization::Organization {
                identifier: org.to_string(),
                name: org.to_string(),
                org_type: "custom".to_string(),
                service_account: None,
            },
        );
        common::infra::config::ORG_INGESTION_TOKENS
            .insert(format!("{org}/{token}"), "wiring-token".to_string());
        let credentials = config::utils::base64::encode(&format!("collector@example.com:{token}"));
        let app = Router::new().nest(
            "/o2",
            Router::new()
                .nest("/api", service_routes())
                .merge(other_service_routes()),
        );
        for (uri, header, accepted) in [
            (format!("/o2/api/{org}/_bulk"), "Authorization", true),
            (format!("/o2/api/{org}/kv/_json"), "Authorization", false),
            (
                format!("/o2/api/{org}/streams/_sub"),
                "Authorization",
                false,
            ),
            (
                format!("/o2/aws/{org}/s/_kinesis_firehose"),
                "X-Amz-Firehose-Access-Key",
                true,
            ),
            (
                format!("/o2/gcp/{org}/s/_sub?API-Key={credentials}"),
                "",
                true,
            ),
        ] {
            let mut req = Request::builder().method(Method::POST).uri(&uri);
            if header == "Authorization" {
                req = req.header(header, format!("Basic {credentials}"));
            } else if !header.is_empty() {
                req = req.header(header, &credentials);
            }
            let status = app
                .clone()
                .oneshot(req.body(Body::empty()).unwrap())
                .await
                .unwrap()
                .status();
            assert_eq!(
                status != StatusCode::UNAUTHORIZED,
                accepted,
                "POST {uri}: {status}"
            );
        }
    }

    #[tokio::test]
    async fn the_public_link_take_over_route_is_mounted_for_post_only() {
        let app = public_dashboard_admin_routes(Router::new());
        let request = |method: &str, path: &str| {
            Request::builder()
                .method(method)
                .uri(format!("/o1/dashboards/d1/public_links/l1/{path}"))
                .body(Body::empty())
                .unwrap()
        };
        let status = |req: Request<Body>| {
            let app = app.clone();
            async move { app.oneshot(req).await.unwrap().status() }
        };
        assert_eq!(
            status(request("GET", "take_over")).await,
            StatusCode::METHOD_NOT_ALLOWED
        );
        // No user header: the handler's own extractor answers, so the route reached take_over.
        assert_eq!(
            status(request("POST", "take_over")).await,
            StatusCode::BAD_REQUEST
        );
        assert_eq!(
            status(request("POST", "take_overs")).await,
            StatusCode::NOT_FOUND
        );
    }

    // OSS documents enterprise-only operations without routing them, so this holds only there.
    #[cfg(feature = "enterprise")]
    /// `METHOD /path` OpenAPI operations a non-router node does not route.
    const UNROUTED_OPENAPI_OPERATIONS: &[&str] = &[];

    #[cfg(feature = "enterprise")]
    fn any_param(template: &str) -> String {
        template
            .split('/')
            .map(|s| if is_param(s) { "{}" } else { s })
            .collect::<Vec<_>>()
            .join("/")
    }

    #[cfg(feature = "enterprise")]
    /// An unrouted documented path meets the auth layer's 401, failing its MCP tool.
    #[tokio::test]
    async fn every_openapi_operation_reaches_the_route_it_documents() {
        // On-call is mounted only when enabled at runtime; the spec documents it regardless.
        let mut routes = if get_o2_config().oncall.enabled {
            local_routes()
        } else {
            local_routes().nest("/api", oncall_routes(Router::new()))
        };
        // AutoResolve is mounted only when its flag is on; the spec documents it regardless.
        if !get_o2_config().autoresolve.enabled {
            routes = routes.nest("/api", autoresolve_routes(Router::new()));
        }
        let app = routes.route_layer(middleware::from_fn(
            |req: Request<Body>, _next: Next| async move {
                let matched = req
                    .extensions()
                    .get::<axum::extract::MatchedPath>()
                    .map(|p| p.as_str().to_string())
                    .unwrap_or_default();
                (StatusCode::IM_A_TEAPOT, matched).into_response()
            },
        ));
        let spec = super::openapi::ApiDoc::openapi();
        let mut unrouted = Vec::new();
        for (template, item) in &spec.paths.paths {
            let operations = [
                (Method::GET, item.get.is_some()),
                (Method::PUT, item.put.is_some()),
                (Method::POST, item.post.is_some()),
                (Method::DELETE, item.delete.is_some()),
                (Method::PATCH, item.patch.is_some()),
                (Method::HEAD, item.head.is_some()),
            ];
            let uri = template
                .split('/')
                .map(|s| if is_param(s) { "zz" } else { s })
                .collect::<Vec<_>>()
                .join("/");
            for (method, _) in operations.into_iter().filter(|(_, documented)| *documented) {
                let req = Request::builder()
                    .method(method.clone())
                    .uri(&uri)
                    .body(Body::empty())
                    .unwrap();
                let resp = app.clone().oneshot(req).await.unwrap();
                let status = resp.status();
                let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                    .await
                    .unwrap();
                let matched = String::from_utf8_lossy(&bytes);
                if status != StatusCode::IM_A_TEAPOT || any_param(&matched) != any_param(template) {
                    unrouted.push(format!("{method} {template}"));
                }
            }
        }
        unrouted.sort();
        let mut allowed = UNROUTED_OPENAPI_OPERATIONS.to_vec();
        allowed.sort_unstable();
        assert_eq!(
            unrouted, allowed,
            "each documented operation must resolve to the route of the same template; fix the \
             utoipa `path`, or list a path no local route serves in UNROUTED_OPENAPI_OPERATIONS"
        );
    }
}
