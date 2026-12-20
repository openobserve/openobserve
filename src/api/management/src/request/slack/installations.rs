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

//! Section 7.2 rows 1-10, 14-17, 19 and 24.

use axum::{
    Json,
    extract::{
        Path, Query,
        rejection::{JsonRejection, QueryRejection},
    },
    response::Response,
};
#[cfg(feature = "enterprise")]
use o2_enterprise::enterprise::slack as ent;
use openobserve_api_common::extractors::Headers;
use openobserve_core::auth::UserEmail;

#[cfg(not(feature = "enterprise"))]
use super::not_supported;
use super::{JsonOrEmpty, ManifestQuery};
#[cfg(feature = "enterprise")]
use super::{caller, parse, parse_query, parse_value, respond, respond_with};

pub async fn install_start(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        respond(ent::install::install_start(&caller(&org_id, &user_email.user_id), &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email, body);
        not_supported()
    }
}

pub async fn install_exchange(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        respond(ent::install::install_exchange(&caller(&org_id, &user_email.user_id), &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email, body);
        not_supported()
    }
}

pub async fn prerequisites(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(ent::prereq::prerequisites(&caller(&org_id, &user_email.user_id)).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        not_supported()
    }
}

pub async fn connectivity(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        respond(ent::prereq::connectivity(&caller(&org_id, &user_email.user_id), &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email, body);
        not_supported()
    }
}

pub async fn manifest(
    Path(org_id): Path<String>,
    query: Result<Query<ManifestQuery>, QueryRejection>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let query = match parse_query(&org_id, query) {
            Ok(query) => query,
            Err(response) => return response,
        };
        let q: ent::manifest::ManifestQuery =
            match parse_value(&org_id, serde_json::to_value(&query).unwrap_or_default()) {
                Ok(q) => q,
                Err(response) => return response,
            };
        respond(ent::manifest::manifest_for(&caller(&org_id, &user_email.user_id), &q).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, query, user_email);
        not_supported()
    }
}

pub async fn create_installation(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        respond_with(
            axum::http::StatusCode::CREATED,
            ent::install::create_installation(&caller(&org_id, &user_email.user_id), &req).await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email, body);
        not_supported()
    }
}

pub async fn install_url(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(
            ent::install::install_url(&caller(&org_id, &user_email.user_id), &installation_id)
                .await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn update_credentials(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::install::update_credentials(&caller, &installation_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email, body);
        not_supported()
    }
}

pub async fn list_installations(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(ent::settings::list_installations(&caller(&org_id, &user_email.user_id)).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        not_supported()
    }
}

pub async fn test_installation(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<JsonOrEmpty, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body.map(|JsonOrEmpty(value)| Json(value))) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::health::test_installation(&caller, &installation_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email, body);
        not_supported()
    }
}

pub async fn connection_start(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::install::connection_start(&caller, &installation_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email, body);
        not_supported()
    }
}

pub async fn connection_confirm(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        respond(ent::install::connection_confirm(&caller(&org_id, &user_email.user_id), &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email, body);
        not_supported()
    }
}

pub async fn connect(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::install::connect(&caller, &installation_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email, body);
        not_supported()
    }
}

pub async fn disconnect(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(
            ent::install::disconnect(&caller(&org_id, &user_email.user_id), &installation_id).await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn uninstall(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(
            ent::install::uninstall(&caller(&org_id, &user_email.user_id), &installation_id).await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn get_org_access(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(
            ent::access::get_org_access(&caller(&org_id, &user_email.user_id), &installation_id)
                .await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn put_org_access(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req: ent::access::OrgAccessRequest = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::access::put_org_access(&caller, &installation_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email, body);
        not_supported()
    }
}

#[cfg(test)]
mod tests {
    #[cfg(not(feature = "enterprise"))]
    #[tokio::test]
    async fn every_route_is_forbidden_in_the_oss_build() {
        use axum::http::StatusCode;

        use super::*;

        let org = || Path("default".to_string());
        let one = || Path(("default".to_string(), "I1".to_string()));
        let user = || {
            Headers(UserEmail {
                user_id: "root@example.com".to_string(),
            })
        };
        let body = || Ok(Json(serde_json::json!({})));
        let responses = vec![
            install_start(org(), user(), body()).await,
            install_exchange(org(), user(), body()).await,
            prerequisites(org(), user()).await,
            connectivity(org(), user(), body()).await,
            manifest(org(), Ok(Query(ManifestQuery::default())), user()).await,
            create_installation(org(), user(), body()).await,
            install_url(one(), user()).await,
            update_credentials(one(), user(), body()).await,
            list_installations(org(), user()).await,
            test_installation(one(), user(), Ok(JsonOrEmpty(serde_json::json!({})))).await,
            connection_start(one(), user(), body()).await,
            connection_confirm(org(), user(), body()).await,
            connect(one(), user(), body()).await,
            disconnect(one(), user()).await,
            uninstall(one(), user()).await,
            get_org_access(one(), user()).await,
            put_org_access(one(), user(), body()).await,
        ];
        for response in responses {
            assert_eq!(response.status(), StatusCode::FORBIDDEN);
            let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
                .await
                .unwrap();
            let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(json["message"], "Not Supported");
        }
    }
}
