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

//! Section 7.3 linking: link requests from Slack, the caller's own links, and the admin list.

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
use serde::{Deserialize, Serialize};

#[cfg(not(feature = "enterprise"))]
use super::not_supported;
#[cfg(feature = "enterprise")]
use super::{caller, parse, parse_query, respond};

/// Query of the admin link list.
#[derive(Debug, Default, Deserialize, Serialize)]
pub struct LinksQuery {
    /// Only this installation; all installations connected to the organization when absent.
    pub installation_id: Option<String>,
    /// `next_cursor` from the previous page.
    pub cursor: Option<String>,
}

pub async fn start(
    Path((org_id, request_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        respond(ent::links::start(&caller(&org_id, &user_email.user_id), &request_id, &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, request_id, user_email, body);
        not_supported()
    }
}

pub async fn confirm(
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
        respond(ent::links::confirm(&caller(&org_id, &user_email.user_id), &req).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email, body);
        not_supported()
    }
}

pub async fn resend(
    Path((org_id, request_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use axum::response::IntoResponse;

        let req = match parse(&org_id, body) {
            Ok(req) => req,
            Err(response) => return response,
        };
        let caller = caller(&org_id, &user_email.user_id);
        match ent::links::resend(&caller, &request_id, &req).await {
            Ok(()) => axum::http::StatusCode::ACCEPTED.into_response(),
            Err(e) => super::slack_error(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, request_id, user_email, body);
        not_supported()
    }
}

pub async fn links_me(
    Path(org_id): Path<String>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        respond(ent::links::links_me(&caller(&org_id, &user_email.user_id)).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, user_email);
        not_supported()
    }
}

pub async fn delete_link(
    Path((org_id, link_id)): Path<(String, String)>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        use axum::response::IntoResponse;

        let caller = caller(&org_id, &user_email.user_id);
        match ent::links::delete_link(&caller, &link_id).await {
            Ok(()) => axum::http::StatusCode::NO_CONTENT.into_response(),
            Err(e) => super::slack_error(e),
        }
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, link_id, user_email);
        not_supported()
    }
}

pub async fn list_links(
    Path(org_id): Path<String>,
    query: Result<Query<LinksQuery>, QueryRejection>,
    Headers(user_email): Headers<UserEmail>,
) -> Response {
    #[cfg(feature = "enterprise")]
    {
        let query = match parse_query(&org_id, query) {
            Ok(query) => query,
            Err(response) => return response,
        };
        let q = ent::links::LinksQuery {
            installation_id: query.installation_id.filter(|i| !i.is_empty()),
            cursor: query.cursor.filter(|c| !c.is_empty()),
        };
        respond(ent::links::list_links(&caller(&org_id, &user_email.user_id), &q).await)
    }
    #[cfg(not(feature = "enterprise"))]
    {
        let _ = (org_id, query, user_email);
        not_supported()
    }
}
