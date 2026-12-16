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

pub mod schema;

use std::collections::BTreeMap;

use axum::{
    extract::{Path, Query},
    response::Response,
};
#[cfg(feature = "enterprise")]
use axum::{http::StatusCode, response::IntoResponse};
use openobserve_api_common::extractors::Headers;
#[cfg(feature = "enterprise")]
use openobserve_core::service_identity::{
    access::RumReads,
    aliases::{self, AliasCreate, AliasUndo, AliasUpdate},
    api::{self, Context},
};
use openobserve_core::{auth::UserEmail, service_identity::aliases::AliasBulk};

use crate::{common::meta::http::HttpResponse, request::service_identity::schema::AliasBulkResult};

pub async fn envs(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match Context::load(&org, &user.user_id, "GET", RumReads::Summaries).await {
            Ok(ctx) => ctx,
            Err(response) => return response,
        };
        match api::envs(&ctx, &params).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, params);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn unresolved(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match Context::load(&org, &user.user_id, "GET", RumReads::Summaries).await {
            Ok(ctx) => ctx,
            Err(response) => return response,
        };
        match api::unresolved(&ctx, &params).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, params);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn overrides(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match Context::load(&org, &user.user_id, "GET", RumReads::Summaries).await {
            Ok(ctx) => ctx,
            Err(response) => return response,
        };
        match api::overrides(&ctx, &params).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, params);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn put_override(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] axum::Json(request): axum::Json<
        config::meta::service_identity::OverrideWrite,
    >,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match Context::load(&org, &user.user_id, "PUT", RumReads::Summaries).await {
            Ok(ctx) => ctx,
            Err(response) => return response,
        };
        match api::put_override(&ctx, request, &user.user_id).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn delete_override(
    Path((org, key)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let ctx = match Context::load(&org, &user.user_id, "PUT", RumReads::Summaries).await {
            Ok(ctx) => ctx,
            Err(response) => return response,
        };
        match api::delete_override(&ctx, &key, &user.user_id).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, key);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn list_aliases(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    Query(params): Query<BTreeMap<String, String>>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        match aliases::list(&org, &user.user_id, &params).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, params);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn create_alias(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] axum::Json(request): axum::Json<AliasCreate>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        match aliases::create(&org, &user.user_id, request).await {
            Ok(value) => (StatusCode::CREATED, axum::Json(value)).into_response(),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn update_alias(
    Path((org, key)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] axum::Json(request): axum::Json<AliasUpdate>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        match aliases::update(&org, &user.user_id, &key, request).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, key);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn delete_alias(
    Path((org, key)): Path<(String, String)>,
    Headers(user): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        match aliases::delete(&org, &user.user_id, &key).await {
            Ok(()) => StatusCode::NO_CONTENT.into_response(),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user, key);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

#[utoipa::path(
    post,
    path = "/{org_id}/service_identity/aliases/_bulk",
    context_path = "/api",
    tag = "Service Versions",
    operation_id = "BulkServiceAliases",
    summary = "Accept or reject service name aliases in bulk",
    description = "Accepts or rejects the aliases given by key or by filter; the result's batch_id undoes the change.",
    security(("Authorization" = [])),
    params(
        ("org_id" = String, Path, description = "Organization name"),
    ),
    request_body(content = AliasBulk, content_type = "application/json"),
    responses(
        (status = 200, description = "Bulk accept or reject result", content_type = "application/json", body = AliasBulkResult),
        (status = 400, description = "Invalid bulk request"),
        (status = 403, description = "Forbidden"),
    ),
    extensions(
        ("x-o2-ratelimit" = json!({"module": "Traces", "operation": "update"})),
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn bulk_aliases(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] axum::Json(request): axum::Json<AliasBulk>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        match aliases::bulk(&org, &user.user_id, request).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

pub async fn undo_aliases(
    Path(org): Path<String>,
    Headers(user): Headers<UserEmail>,
    #[cfg(feature = "enterprise")] axum::Json(request): axum::Json<AliasUndo>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        match aliases::undo(&org, &user.user_id, request).await {
            Ok(value) => HttpResponse::json(value),
            Err(response) => response,
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org, user);
        HttpResponse::forbidden("Service versions require the enterprise build")
    }
}

#[cfg(all(test, not(feature = "enterprise")))]
mod tests {
    use super::*;

    fn user() -> Headers<UserEmail> {
        Headers(UserEmail {
            user_id: "reader@example.com".into(),
        })
    }

    #[tokio::test]
    async fn oss_identity_routes_require_enterprise() {
        let responses = [
            envs(Path("org".into()), user(), Query(BTreeMap::new())).await,
            unresolved(Path("org".into()), user(), Query(BTreeMap::new())).await,
            overrides(Path("org".into()), user(), Query(BTreeMap::new())).await,
            put_override(Path("org".into()), user()).await,
            delete_override(Path(("org".into(), "key".into())), user()).await,
            list_aliases(Path("org".into()), user(), Query(BTreeMap::new())).await,
            create_alias(Path("org".into()), user()).await,
            update_alias(Path(("org".into(), "key".into())), user()).await,
            delete_alias(Path(("org".into(), "key".into())), user()).await,
            bulk_aliases(Path("org".into()), user()).await,
            undo_aliases(Path("org".into()), user()).await,
        ];
        for response in responses {
            assert_eq!(response.status(), axum::http::StatusCode::FORBIDDEN);
            let body = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            assert!(
                String::from_utf8(body.to_vec())
                    .unwrap()
                    .contains("Service versions require the enterprise build")
            );
        }
    }
}
