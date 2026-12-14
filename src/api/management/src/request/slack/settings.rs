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

//! Section 7.2 rows 11-13 and 20-23: linking, channels, channel defaults, help contact.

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
use super::{ChannelsQuery, CursorQuery};
#[cfg(feature = "enterprise")]
use super::{caller, parse, parse_query, respond};

pub async fn get_linking(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::settings::get_linking(&caller, &installation_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn put_linking(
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
        respond(ent::settings::put_linking(&caller, &installation_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email, body);
        not_supported()
    }
}

pub async fn link_matches(
    Path((org_id, installation_id)): Path<(String, String)>,
    query: Result<Query<CursorQuery>, QueryRejection>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let query = match parse_query(&org_id, query) {
            Ok(query) => query,
            Err(response) => return response,
        };
        let caller = caller(&org_id, &user_email.user_id);
        let cursor = query.cursor.as_deref().filter(|c| !c.is_empty());
        respond(ent::settings::link_matches(&caller, &installation_id, cursor).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, query, user_email);
        not_supported()
    }
}

pub async fn link_all(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::settings::link_all(&caller, &installation_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn channels(
    Path((org_id, installation_id)): Path<(String, String)>,
    query: Result<Query<ChannelsQuery>, QueryRejection>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let query = match parse_query(&org_id, query) {
            Ok(query) => query,
            Err(response) => return response,
        };
        let caller = caller(&org_id, &user_email.user_id);
        let q = query.q.as_deref().filter(|q| !q.is_empty());
        let cursor = query.cursor.as_deref().filter(|c| !c.is_empty());
        respond(ent::settings::channels(&caller, &installation_id, q, cursor).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, query, user_email);
        not_supported()
    }
}

pub async fn channel_defaults(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::settings::channel_defaults(&caller, &installation_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn get_channel_default(
    Path((org_id, installation_id, channel_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::settings::get_channel_default(&caller, &installation_id, &channel_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, channel_id, user_email);
        not_supported()
    }
}

pub async fn put_channel_default(
    Path((org_id, installation_id, channel_id)): Path<(String, String, String)>,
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
        respond(
            ent::settings::put_channel_default(&caller, &installation_id, &channel_id, &req).await,
        )
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, channel_id, user_email, body);
        not_supported()
    }
}

pub async fn delete_channel_default(
    Path((org_id, installation_id, channel_id)): Path<(String, String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use axum::response::IntoResponse;

        let caller = caller(&org_id, &user_email.user_id);
        match ent::settings::delete_channel_default(&caller, &installation_id, &channel_id).await {
            Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
            Err(e) => super::slack_error(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, channel_id, user_email);
        not_supported()
    }
}

pub async fn get_help_contact(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::settings::get_help_contact(&caller, &installation_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn put_help_contact(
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
        respond(ent::settings::put_help_contact(&caller, &installation_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email, body);
        not_supported()
    }
}

pub async fn oncall_unlinked(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::settings::oncall_unlinked(&caller, &installation_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
        not_supported()
    }
}

pub async fn remind_oncall_unlinked(
    Path((org_id, installation_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let caller = caller(&org_id, &user_email.user_id);
        respond(ent::settings::remind_oncall_unlinked(&caller, &installation_id).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, installation_id, user_email);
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

        let one = || Path(("default".to_string(), "I1".to_string()));
        let channel = || Path(("default".to_string(), "I1".to_string(), "C1".to_string()));
        let user = || {
            Headers(UserEmail {
                user_id: "root@example.com".to_string(),
            })
        };
        let body = || Ok(Json(serde_json::json!({})));
        let responses = vec![
            get_linking(one(), user()).await,
            put_linking(one(), user(), body()).await,
            link_matches(one(), Ok(Query(CursorQuery::default())), user()).await,
            link_all(one(), user()).await,
            channels(one(), Ok(Query(ChannelsQuery::default())), user()).await,
            channel_defaults(one(), user()).await,
            get_channel_default(channel(), user()).await,
            put_channel_default(channel(), user(), body()).await,
            delete_channel_default(channel(), user()).await,
            get_help_contact(one(), user()).await,
            put_help_contact(one(), user(), body()).await,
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
