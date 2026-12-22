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
use openobserve_core::mcp_oauth::admin::{self, Revoked, SwitchChanges};
use serde::{Deserialize, Serialize};

use super::{Session, require_interactive_session, unavailable};
#[derive(Debug, Default, Deserialize)]
pub struct ListQuery {
    /// The `next_cursor` of the previous page.
    cursor: Option<String>,
    /// Case-insensitive, over the person's email and name and the app's name and domain.
    q: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct BlockedDomains {
    pub domains: Vec<String>,
}

/// The new access: `read`, or `role` from an admin to lift a read-only limit.
#[derive(Debug, Deserialize)]
pub struct AccessChange {
    pub access: String,
}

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

pub async fn revoke_all_grants(Path(org_id): Path<String>, headers: HeaderMap) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    match admin::revoke_org(&org_id, now_micros()).await {
        Ok(target) => audited(MetaHttpResponse::ok("revoked"), target),
        Err(e) => unavailable(e),
    }
}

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

pub async fn get_policy(Path(org_id): Path<String>, headers: HeaderMap) -> Response {
    if let Err(refused) = org_admin(&org_id, &headers).await {
        return refused;
    }
    admin::switches(&org_id)
        .await
        .map_or_else(unavailable, |switches| Json(switches).into_response())
}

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
