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

//! `/api/{org}/mcp_oauth/*`: Connected apps and the MCP OAuth admin APIs. Each takes a console
//! session only, and its route row bypasses OpenFGA, so every permission is checked here.

use axum::{
    Json,
    extract::{Path, Query},
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use common::meta::http::HttpResponse as MetaHttpResponse;
use config::utils::time::now_micros;
use o2_enterprise::enterprise::common::auditor::AuditTarget;
use openobserve_core::mcp_oauth::admin::{self, GrantPage, Revoked, SwitchChanges, Switches};
use serde::{Deserialize, Serialize};

use super::{Session, require_interactive_session, unavailable};
#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
pub struct ListQuery {
    /// The `next_cursor` of the previous page.
    cursor: Option<String>,
    /// Case-insensitive, over the person's email and name and the app's name and domain.
    q: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub struct BlockedDomains {
    pub domains: Vec<String>,
}

/// The new access: `read`, or `role` from an admin to lift a read-only limit.
#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct AccessChange {
    pub access: String,
}

/// McpOauthListMyGrants
#[utoipa::path(
    get,
    path = "/{org_id}/mcp_oauth/grants/me",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthListMyGrants",
    summary = "List my connected apps",
    description = "The caller's own live MCP connections in this organization, 50 a page.",
    params(("org_id" = String, Path, description = "Organization name"), ListQuery),
    responses(
        (status = 200, description = "One page of connections", body = GrantPage),
        (status = 400, description = "The cursor is not one this API returned"),
        (status = 401, description = "No console session"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_my_grants(
    Path(org_id): Path<String>,
    Query(query): Query<ListQuery>,
    headers: HeaderMap,
) -> Response {
    let session = match require_interactive_session(&headers, true).await {
        Ok(session) => session,
        Err(refused) => return refused,
    };
    let Some(after) = after(&query) else {
        return MetaHttpResponse::bad_request("invalid cursor");
    };
    let listed = admin::list_mine(&org_id, &session.user_id, after.as_deref(), now_micros()).await;
    listed.map_or_else(unavailable, |page| Json(page).into_response())
}

/// McpOauthRevokeMyGrant
#[utoipa::path(
    delete,
    path = "/{org_id}/mcp_oauth/grants/me/{grant_id}",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthRevokeMyGrant",
    summary = "Disconnect one of my apps",
    description = "Ends one of the caller's own MCP connections in this region.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("grant_id" = String, Path, description = "Connection id"),
    ),
    responses(
        (status = 200, description = "Revoked", content_type = "application/json", body = MetaHttpResponse),
        (status = 401, description = "No console session"),
        (status = 404, description = "No such connection"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn revoke_my_grant(
    Path((org_id, grant_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    let session = match require_interactive_session(&headers, true).await {
        Ok(session) => session,
        Err(refused) => return refused,
    };
    let revoked = admin::revoke_one(&org_id, &session.user_id, &grant_id, "user", now_micros());
    answer(revoked.await, "revoked")
}

/// McpOauthNarrowMyGrant
#[utoipa::path(
    patch,
    path = "/{org_id}/mcp_oauth/grants/me/{grant_id}",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthNarrowMyGrant",
    summary = "Make one of my apps read-only",
    description = "Limits one of the caller's own MCP connections to read-only tools from its next call. A connection is never widened here.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("grant_id" = String, Path, description = "Connection id"),
    ),
    request_body(content = AccessChange, description = "`{\"access\": \"read\"}`", content_type = "application/json"),
    responses(
        (status = 200, description = "Read-only", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "The access is not `read`"),
        (status = 401, description = "No console session"),
        (status = 404, description = "No such connection"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn narrow_my_grant(
    Path((org_id, grant_id)): Path<(String, String)>,
    headers: HeaderMap,
    Json(change): Json<AccessChange>,
) -> Response {
    let session = match require_interactive_session(&headers, true).await {
        Ok(session) => session,
        Err(refused) => return refused,
    };
    if change.access != "read" {
        return MetaHttpResponse::bad_request("access can only be set to read");
    }
    let narrowed = admin::narrow_one(&org_id, &session.user_id, &grant_id, "user");
    answer(narrowed.await, "read only")
}

/// McpOauthListGrants
#[utoipa::path(
    get,
    path = "/{org_id}/mcp_oauth/grants",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthListGrants",
    summary = "List the organization's connected apps",
    description = "Every live MCP connection in this organization and region, 50 a page. Org admins only.",
    params(("org_id" = String, Path, description = "Organization name"), ListQuery),
    responses(
        (status = 200, description = "One page of connections", body = GrantPage),
        (status = 400, description = "The cursor is not one this API returned"),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of this organization"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "list"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn list_grants(
    Path(org_id): Path<String>,
    Query(query): Query<ListQuery>,
    headers: HeaderMap,
) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    let Some(after) = after(&query) else {
        return MetaHttpResponse::bad_request("invalid cursor");
    };
    let q = query.q.as_deref();
    let listed = admin::list_org(&org_id, q, after.as_deref(), now_micros()).await;
    listed.map_or_else(unavailable, |page| Json(page).into_response())
}

/// McpOauthRevokeAllGrants
#[utoipa::path(
    delete,
    path = "/{org_id}/mcp_oauth/grants",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthRevokeAllGrants",
    summary = "Revoke all connections",
    description = "Ends every MCP connection in this organization, in every region. Org admins only.",
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "Revoked", content_type = "application/json", body = MetaHttpResponse),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of this organization"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn revoke_all_grants(Path(org_id): Path<String>, headers: HeaderMap) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    match admin::revoke_org(&org_id, now_micros()).await {
        Ok(target) => audited(MetaHttpResponse::ok("revoked"), target),
        Err(e) => unavailable(e),
    }
}

/// McpOauthRevokeGrant
#[utoipa::path(
    delete,
    path = "/{org_id}/mcp_oauth/grants/{user_id}/{grant_id}",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthRevokeGrant",
    summary = "Revoke one connection",
    description = "Ends one person's MCP connection in this region. Org admins only.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_id" = String, Path, description = "The person's user id"),
        ("grant_id" = String, Path, description = "Connection id"),
    ),
    responses(
        (status = 200, description = "Revoked", content_type = "application/json", body = MetaHttpResponse),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of this organization"),
        (status = 404, description = "No such connection"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn revoke_grant(
    Path((org_id, user_id, grant_id)): Path<(String, String, String)>,
    headers: HeaderMap,
) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    answer(
        admin::revoke_one(&org_id, &user_id, &grant_id, "admin", now_micros()).await,
        "revoked",
    )
}

/// McpOauthNarrowGrant
#[utoipa::path(
    patch,
    path = "/{org_id}/mcp_oauth/grants/{user_id}/{grant_id}",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthNarrowGrant",
    summary = "Make all of one person's apps read-only, or allow them full access again",
    description = "`read` limits every app the connection's owner has connected to this organization, or connects later, to read-only tools, from the next call. `role` lifts that limit, and each app gets back the access its owner approved. Org admins only.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_id" = String, Path, description = "The person's user id"),
        ("grant_id" = String, Path, description = "Connection id"),
    ),
    request_body(content = AccessChange, description = "`{\"access\": \"read\"}` or `{\"access\": \"role\"}`", content_type = "application/json"),
    responses(
        (status = 200, description = "Limited, or the limit lifted", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "The access is neither `read` nor `role`"),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of this organization"),
        (status = 404, description = "No such connection"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn narrow_grant(
    Path((org_id, user_id, grant_id)): Path<(String, String, String)>,
    headers: HeaderMap,
    Json(change): Json<AccessChange>,
) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    let (on, message) = match change.access.as_str() {
        "read" => (true, "read only"),
        "role" => (false, "full access allowed"),
        _ => return MetaHttpResponse::bad_request("access can only be set to read or role"),
    };
    let limited = admin::limit_person(&org_id, &user_id, &grant_id, on, now_micros());
    answer(limited.await, message)
}

/// McpOauthRevokeUserGrants
#[utoipa::path(
    delete,
    path = "/{org_id}/mcp_oauth/users/{user_id}/grants",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthRevokeUserGrants",
    summary = "Revoke all of one person's connections",
    description = "Ends every MCP connection of one person in this organization, in every region. Org admins only.",
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("user_id" = String, Path, description = "The person's user id"),
    ),
    responses(
        (status = 200, description = "Revoked", content_type = "application/json", body = MetaHttpResponse),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of this organization"),
        (status = 404, description = "No such person"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "delete"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn revoke_user_grants(
    Path((org_id, user_id)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    answer(
        admin::revoke_user(&org_id, &user_id, now_micros()).await,
        "revoked",
    )
}

/// McpOauthGetPolicy
#[utoipa::path(
    get,
    path = "/{org_id}/mcp_oauth/policy",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthGetPolicy",
    summary = "Get the organization's MCP switches",
    params(("org_id" = String, Path, description = "Organization name")),
    responses(
        (status = 200, description = "The switches", body = Switches),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of this organization"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_policy(Path(org_id): Path<String>, headers: HeaderMap) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    admin::switches(&org_id)
        .await
        .map_or_else(unavailable, |switches| Json(switches).into_response())
}

/// McpOauthPutPolicy
#[utoipa::path(
    put,
    path = "/{org_id}/mcp_oauth/policy",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthPutPolicy",
    summary = "Set the organization's MCP switches",
    description = "A switch turned off keeps the connections it stops, and turning it on restores them.",
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = SwitchChanges, description = "The switches to set; an absent one stays as it is", content_type = "application/json"),
    responses(
        (status = 200, description = "The switches now", body = Switches),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of this organization"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn put_policy(
    Path(org_id): Path<String>,
    headers: HeaderMap,
    Json(changes): Json<SwitchChanges>,
) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    match admin::put_switches(&org_id, changes, now_micros()).await {
        Ok((after, target)) => audited(Json(after).into_response(), target),
        Err(e) => unavailable(e),
    }
}

/// McpOauthGetBlockedDomains
#[utoipa::path(
    get,
    path = "/{org_id}/mcp_oauth/blocked_domains",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthGetBlockedDomains",
    summary = "Get the instance's blocked app domains",
    params(("org_id" = String, Path, description = "Must be `_meta`")),
    responses(
        (status = 200, description = "The blocked registrable domains", body = BlockedDomains),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of `_meta`, or another organization"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn get_blocked_domains(Path(org_id): Path<String>, headers: HeaderMap) -> Response {
    if let Err(refused) = blocked_list_admin(&org_id, &headers).await {
        return refused;
    }
    admin::blocked_domains()
        .await
        .map_or_else(unavailable, |domains| {
            Json(BlockedDomains { domains }).into_response()
        })
}

/// McpOauthPutBlockedDomains
#[utoipa::path(
    put,
    path = "/{org_id}/mcp_oauth/blocked_domains",
    context_path = "/api",
    security(("Authorization" = [])),
    tag = "MCP",
    operation_id = "McpOauthPutBlockedDomains",
    summary = "Set the instance's blocked app domains",
    description = "Every entry must be a registrable domain, such as `example.com`.",
    params(("org_id" = String, Path, description = "Must be `_meta`")),
    request_body(content = BlockedDomains, description = "The whole list", content_type = "application/json"),
    responses(
        (status = 200, description = "The list now", body = BlockedDomains),
        (status = 400, description = "An entry is not a registrable domain"),
        (status = 401, description = "No console session"),
        (status = 403, description = "Not an admin of `_meta`, or another organization"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "mcp", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn put_blocked_domains(
    Path(org_id): Path<String>,
    headers: HeaderMap,
    Json(body): Json<BlockedDomains>,
) -> Response {
    if let Err(refused) = blocked_list_admin(&org_id, &headers).await {
        return refused;
    }
    match admin::put_blocked_domains(&body.domains, now_micros()).await {
        Ok(Some(target)) => audited(Json(body).into_response(), target),
        Ok(None) => MetaHttpResponse::bad_request("every entry must be a registrable domain"),
        Err(e) => unavailable(e),
    }
}

/// `None` for a cursor this API did not hand out; `Some(None)` for the first page.
fn after(query: &ListQuery) -> Option<Option<String>> {
    match query.cursor.as_deref() {
        None | Some("") => Some(None),
        Some(cursor) => admin::cursor_key(cursor).map(Some),
    }
}

async fn org_admin(org_id: &str, headers: &HeaderMap) -> Result<Session, Response> {
    let session = require_interactive_session(headers, true).await?;
    if admin::is_admin(org_id, &session.email).await {
        Ok(session)
    } else {
        Err(MetaHttpResponse::forbidden("Unauthorized Access"))
    }
}

async fn blocked_list_admin(org_id: &str, headers: &HeaderMap) -> Result<Session, Response> {
    let session = require_interactive_session(headers, true).await?;
    if admin::may_edit_blocked_list(org_id, &session.email).await {
        Ok(session)
    } else {
        Err(MetaHttpResponse::forbidden("Unauthorized Access"))
    }
}

fn answer(revoked: anyhow::Result<Revoked>, done: &str) -> Response {
    match revoked {
        Ok(Revoked::Done(target)) => audited(MetaHttpResponse::ok(done), target),
        Ok(Revoked::NotFound) => MetaHttpResponse::not_found("connection not found"),
        Ok(Revoked::Refused) => MetaHttpResponse::forbidden("Unauthorized Access"),
        Err(e) => unavailable(e),
    }
}

/// The audit middleware records the call under this target.
fn audited(mut response: Response, target: String) -> Response {
    response.extensions_mut().insert(AuditTarget {
        fleet_id: None,
        target,
    });
    response
}
