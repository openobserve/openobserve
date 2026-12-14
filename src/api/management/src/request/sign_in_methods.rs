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

//! Org admins' view of the SSO sign-in methods at the email domains their org verified; `_meta`
//! admins see every domain.

use axum::{
    Json,
    extract::{Path, Query},
    response::Response,
};
use openobserve_api_common::extractors::Headers;
use openobserve_core::{
    auth::UserEmail,
    sign_in_methods::{ListQuery, Listing, RefusedRows, RetireOutcome, RetireRequest},
};
use serde::Deserialize;
#[cfg(feature = "enterprise")]
use {
    config::utils::time::now_micros,
    openobserve_core::sign_in_methods::{self as core, ActionError, Context},
};

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct RestoreRequest {
    pub email: String,
    /// The connector id of the retired method.
    pub method: String,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct AllowAgainRequest {
    pub email: String,
}

/// An empty JSON object: a JSON body keeps a cross-site form from posting the allow.
#[derive(Debug, Default, Deserialize, utoipa::ToSchema)]
pub struct AllowRequest {}

#[derive(Debug, Default, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct RefusedQuery {
    pub domain: Option<String>,
}

/// ListSignInMethods
#[utoipa::path(
    get,
    path = "/{org_id}/settings/sign_in_methods",
    context_path = "/api",
    tag = "Users",
    operation_id = "ListSignInMethods",
    summary = "List SSO sign-in methods at the organization's verified domains",
    description = "The organization's verified domains with their counts, and one page of the users at them with each user's sign-in methods. Organization admins only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), ListQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = Listing),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn list(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Query(query): Query<ListQuery>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match context(&org_id, &user_email.user_id).await {
            Ok(ctx) => ctx,
            Err(refused) => return refused,
        };
        match core::list(&ctx, &query).await {
            Ok(listing) => MetaHttpResponse::json(listing),
            Err(e) => MetaHttpResponse::internal_error(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// RetireSignInMethods
#[utoipa::path(
    post,
    path = "/{org_id}/settings/sign_in_methods/retire",
    context_path = "/api",
    tag = "Users",
    operation_id = "RetireSignInMethods",
    summary = "Revoke SSO sign-in methods",
    description = "Revokes one method of the named users, all of their methods, or one method for everyone at the domain. Users outside the organization's verified domains are counted and left alone. Organization admins only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = RetireRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = RetireOutcome),
        (status = 400, description = "Bad request", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn retire(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Json(body): Json<RetireRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match context(&org_id, &user_email.user_id).await {
            Ok(ctx) => ctx,
            Err(refused) => return refused,
        };
        let planned = core::plan_retire(&body, &ctx.scope, &ctx.caller, &ctx.directory());
        let emails: Vec<String> = match &planned {
            Ok((targets, _)) => targets.iter().map(|t| t.email.clone()).collect(),
            Err(_) => body.emails.clone(),
        };
        let response = match planned {
            Ok((targets, outcome)) => match core::retire(&ctx, targets, outcome).await {
                Ok(outcome) => MetaHttpResponse::json(outcome),
                Err(e) => action_error(ActionError::from(e)),
            },
            Err(e) => action_error(e),
        };
        let target = core::audit_target(body.method.as_deref(), &emails);
        audit_action(
            &user_email.user_id,
            &org_id,
            "retire",
            target,
            response.status().as_u16(),
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// RestoreSignInMethod
#[utoipa::path(
    post,
    path = "/{org_id}/settings/sign_in_methods/restore",
    context_path = "/api",
    tag = "Users",
    operation_id = "RestoreSignInMethod",
    summary = "Restore a revoked SSO sign-in method",
    description = "Lets the user sign in with the revoked method again, in every organization. Organization admins only, for users at the organization's verified domains.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = RestoreRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "No revoked method found", content_type = "application/json", body = Object),
        (status = 409, description = "The account changed", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn restore(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Json(body): Json<RestoreRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match context(&org_id, &user_email.user_id).await {
            Ok(ctx) => ctx,
            Err(refused) => return refused,
        };
        let response = match core::restore(&ctx, &body.email, &body.method).await {
            Ok(()) => MetaHttpResponse::ok("sign-in method restored"),
            Err(e) => action_error(e),
        };
        let target = core::audit_target(Some(&body.method), std::slice::from_ref(&body.email));
        audit_action(
            &user_email.user_id,
            &org_id,
            "restore",
            target,
            response.status().as_u16(),
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// AllowSignInAgain
#[utoipa::path(
    post,
    path = "/{org_id}/settings/sign_in_methods/allow_again",
    context_path = "/api",
    tag = "Users",
    operation_id = "AllowSignInAgain",
    summary = "Allow sign-in again after every method was revoked",
    description = "Lifts an admin's revoke-all of a user who has no revoked method to restore, so their next SSO sign-in adds a method, in every organization. Organization admins only, for users at the organization's verified domains, and only where an organization admin revoked them.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name")),
    request_body(content = AllowAgainRequest, content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "A revoked method can be restored instead", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Nothing to lift", content_type = "application/json", body = Object),
        (status = 409, description = "The account changed", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn allow_again(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Json(body): Json<AllowAgainRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match context(&org_id, &user_email.user_id).await {
            Ok(ctx) => ctx,
            Err(refused) => return refused,
        };
        let response = match core::allow_again(&ctx, &body.email).await {
            Ok(()) => MetaHttpResponse::ok("sign-in allowed again"),
            Err(e) => action_error(e),
        };
        let target = core::audit_target(None, std::slice::from_ref(&body.email));
        audit_action(
            &user_email.user_id,
            &org_id,
            "allow_again",
            target,
            response.status().as_u16(),
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// ListRefusedSignIns
#[utoipa::path(
    get,
    path = "/{org_id}/settings/sign_in_methods/refused",
    context_path = "/api",
    tag = "Users",
    operation_id = "ListRefusedSignIns",
    summary = "List recent failed SSO sign-ins",
    description = "Sign-ins that failed in the last 30 days at the organization's verified domains, with why and what fixes each. Organization admins only.",
    security(("Authorization" = [])),
    params(("org_id" = String, Path, description = "Organization name"), RefusedQuery),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = RefusedRows),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "get"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn refused(
    Headers(user_email): Headers<UserEmail>,
    Path(org_id): Path<String>,
    Query(query): Query<RefusedQuery>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match context(&org_id, &user_email.user_id).await {
            Ok(ctx) => ctx,
            Err(refused) => return refused,
        };
        match core::refused(&ctx, query.domain.as_deref()).await {
            Ok(rows) => MetaHttpResponse::json(rows),
            Err(e) => MetaHttpResponse::internal_error(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// AllowRefusedSignIn
#[utoipa::path(
    post,
    path = "/{org_id}/settings/sign_in_methods/refused/{key}/allow",
    context_path = "/api",
    tag = "Users",
    operation_id = "AllowRefusedSignIn",
    summary = "Allow SSO for one failed sign-in",
    description = "Adds the failed sign-in's method to the user where the domain's method does not fix it, also when an emailed link went out. Never for root. Organization admins only.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
        ("key" = String, Path, description = "Failed sign-in key from the list"),
    ),
    request_body(content = AllowRequest, description = "An empty object", content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = MetaHttpResponse),
        (status = 400, description = "Fixed another way", content_type = "application/json", body = Object),
        (status = 403, description = "Forbidden", content_type = "application/json", body = Object),
        (status = 404, description = "Not found", content_type = "application/json", body = Object),
        (status = 409, description = "The account changed", content_type = "application/json", body = Object),
        (status = 503, description = "Another change to the same account is running; try again", content_type = "application/json", body = Object),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Settings", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
#[cfg_attr(not(feature = "enterprise"), allow(unused_variables))]
pub async fn allow(
    Headers(user_email): Headers<UserEmail>,
    Path((org_id, key)): Path<(String, String)>,
    Json(_body): Json<AllowRequest>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match context(&org_id, &user_email.user_id).await {
            Ok(ctx) => ctx,
            Err(refused) => return refused,
        };
        let (record, fix) = match core::refused_by_key(&ctx, &key).await {
            Ok(Some(found)) => found,
            Ok(None) => return MetaHttpResponse::not_found("failed sign-in not found"),
            Err(e) => return MetaHttpResponse::internal_error(e),
        };
        let response = match core::allow(&ctx, &record, fix).await {
            Ok(()) => MetaHttpResponse::ok("sign-in allowed"),
            Err(e) => action_error(e),
        };
        let target = core::audit_target(
            Some(&record.identity.connector_id),
            std::slice::from_ref(&record.email),
        );
        audit_action(
            &user_email.user_id,
            &org_id,
            "allow",
            target,
            response.status().as_u16(),
        )
        .await;
        response
    }
    #[cfg(not(feature = "enterprise"))]
    MetaHttpResponse::forbidden("Not supported")
}

/// Admins of `org` only; the scope is recomputed for every request.
#[cfg(feature = "enterprise")]
async fn context(org: &str, user: &str) -> Result<Context, Response> {
    let caller = core::caller_role(org, user).await;
    let links = core::linked_domains(org)
        .await
        .map_err(MetaHttpResponse::internal_error)?;
    let Some(scope) = core::scope_for(org, caller, &links) else {
        return Err(MetaHttpResponse::forbidden("Not allowed"));
    };
    Context::load(org, user, scope, links)
        .await
        .map_err(MetaHttpResponse::internal_error)
}

#[cfg(feature = "enterprise")]
fn action_error(e: ActionError) -> Response {
    match e {
        ActionError::BadRequest(msg) => MetaHttpResponse::bad_request(msg),
        ActionError::Forbidden => MetaHttpResponse::forbidden("Not allowed"),
        ActionError::NotFound => MetaHttpResponse::not_found("not found"),
        ActionError::Conflict => {
            MetaHttpResponse::conflict("This user's account changed. Refresh and try again.")
        }
        ActionError::Busy => MetaHttpResponse::service_unavailable(
            "Another change to this user's sign-in methods is running. Try again in a moment.",
        ),
        ActionError::Internal(e) => MetaHttpResponse::internal_error(e),
    }
}

#[cfg(feature = "enterprise")]
async fn audit_action(user_email: &str, org_id: &str, action: &str, target: String, code: u16) {
    use o2_enterprise::enterprise::common::auditor::{AuditMessage, Protocol, ResponseMeta};

    audit::audit(AuditMessage {
        login_ip: None,
        user_agent: None,
        user_email: user_email.to_string(),
        org_id: org_id.to_string(),
        _timestamp: now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "POST".to_string(),
            http_path: format!("/api/{org_id}/settings/sign_in_methods/{action}"),
            http_body: String::new(),
            http_query_params: String::new(),
            http_response_code: code,
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        fleet_id: None,
        target: Some(target),
        v2: Default::default(),
    })
    .await;
}
