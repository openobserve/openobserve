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

//! Slack app install and settings handlers: enterprise only, 403 "Not Supported" in the OSS build.

pub mod inbound;
#[cfg(feature = "enterprise")]
pub mod insights;
pub mod installations;
pub mod links;
pub mod settings;

use axum::{
    Json,
    body::{Body, Bytes},
    extract::{FromRequest, Request, rejection::JsonRejection},
    http::StatusCode,
    response::Response,
};
#[cfg(feature = "enterprise")]
use axum::{
    extract::{Query, rejection::QueryRejection},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use utoipa::IntoParams;

use crate::common::meta::http::HttpResponse as MetaHttpResponse;

/// Paging query of rows 12 and 20.
#[derive(Debug, Default, Deserialize, Serialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct CursorQuery {
    /// Slack's `next_cursor` from the previous page.
    pub cursor: Option<String>,
}

/// Row 20 query.
#[derive(Debug, Default, Deserialize, Serialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ChannelsQuery {
    /// Name filter.
    pub q: Option<String>,
    /// Slack's `next_cursor` from the previous page.
    pub cursor: Option<String>,
}

/// Row 5 query.
#[derive(Debug, Default, Deserialize, Serialize, IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ManifestQuery {
    /// `socket` or `http`.
    pub mode: Option<String>,
    /// App name shown in Slack.
    pub name: Option<String>,
    /// Adds the channel-history scopes and events.
    pub channel_history: Option<bool>,
    /// The app's slash command, such as `/o2-dev`; empty is `/o2` for the default name, else
    /// one made from the name.
    pub command: Option<String>,
}

/// A JSON body, or `{}` when the request has no body at all, as `curl -X POST` sends it.
#[derive(Debug)]
pub struct JsonOrEmpty(pub serde_json::Value);

impl<S: Send + Sync> FromRequest<S> for JsonOrEmpty {
    type Rejection = JsonRejection;

    async fn from_request(req: Request, state: &S) -> Result<Self, Self::Rejection> {
        let headers = req.headers().clone();
        let bytes = Bytes::from_request(req, state).await?;
        if bytes.is_empty() {
            return Ok(Self(serde_json::json!({})));
        }
        let mut req = Request::new(Body::from(bytes));
        *req.headers_mut() = headers;
        let Json(value) = Json::<serde_json::Value>::from_request(req, state).await?;
        Ok(Self(value))
    }
}

/// O2's `{"code","message"}` body with the given status; anything outside 400-599 becomes 500.
pub fn error_response(status: u16, message: &str) -> Response {
    let code = StatusCode::from_u16(status)
        .ok()
        .filter(|c| c.is_client_error() || c.is_server_error())
        .unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    MetaHttpResponse::error_with_header(code, message)
}

#[cfg(not(feature = "enterprise"))]
fn not_supported() -> Response {
    MetaHttpResponse::forbidden("Not Supported")
}

/// The caller of a Slack route; the section 7 `authorize_slack_admin` rule runs inside each ENT fn.
#[cfg(feature = "enterprise")]
fn caller(org_id: &str, user_id: &str) -> o2_enterprise::enterprise::slack::authz::Caller {
    o2_enterprise::enterprise::slack::authz::Caller::new(
        org_id,
        user_id,
        db::user::is_root_user(user_id),
    )
}

#[cfg(feature = "enterprise")]
fn slack_error(e: o2_enterprise::enterprise::slack::error::SlackApiError) -> Response {
    if let Some(err) = e.authz_outage {
        return openobserve_core::authz::unavailable::authz_unavailable_response(err.into());
    }
    error_with_detail(e.status, &e.message, e.error_detail, e.hint)
}

/// The link pages tell two 403s apart by `error_detail`, and show `hint` (the help contact).
#[cfg(any(feature = "enterprise", test))]
fn error_with_detail(
    status: u16,
    message: &str,
    error_detail: Option<String>,
    hint: Option<String>,
) -> Response {
    let mut response = error_response(status, message);
    if error_detail.is_some() || hint.is_some() {
        let mut body = MetaHttpResponse::error(response.status().as_u16(), message);
        body.error_detail = error_detail;
        body.hint = hint;
        *response.body_mut() =
            axum::body::Body::from(serde_json::to_vec(&body).unwrap_or_default());
    }
    response
}

/// A body the extractor refused or that does not fit still answers 404 while Slack is off.
#[cfg(feature = "enterprise")]
fn parse<T: serde::de::DeserializeOwned>(
    org_id: &str,
    body: Result<Json<serde_json::Value>, JsonRejection>,
) -> Result<T, Response> {
    let Json(value) = body.map_err(|e| invalid(org_id, e.body_text()))?;
    parse_value(org_id, value)
}

#[cfg(feature = "enterprise")]
fn parse_value<T: serde::de::DeserializeOwned>(
    org_id: &str,
    value: serde_json::Value,
) -> Result<T, Response> {
    serde_json::from_value(value).map_err(|e| invalid(org_id, e))
}

/// A query the extractor refused gets the same 404-while-off rule and O2 body as a bad body.
#[cfg(feature = "enterprise")]
fn parse_query<T>(org_id: &str, query: Result<Query<T>, QueryRejection>) -> Result<T, Response> {
    query
        .map(|Query(q)| q)
        .map_err(|e| invalid(org_id, e.body_text()))
}

#[cfg(feature = "enterprise")]
fn invalid(org_id: &str, detail: impl std::fmt::Display) -> Response {
    match o2_enterprise::enterprise::slack::authz::require_enabled(org_id) {
        Err(disabled) => slack_error(disabled),
        Ok(()) => error_response(400, &format!("Invalid request: {detail}")),
    }
}

#[cfg(feature = "enterprise")]
fn respond<T: Serialize>(
    result: Result<T, o2_enterprise::enterprise::slack::error::SlackApiError>,
) -> Response {
    respond_with(StatusCode::OK, result)
}

#[cfg(feature = "enterprise")]
fn respond_with<T: Serialize>(
    status: StatusCode,
    result: Result<T, o2_enterprise::enterprise::slack::error::SlackApiError>,
) -> Response {
    match result {
        Ok(body) => (status, Json(body)).into_response(),
        Err(e) => slack_error(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn body(response: Response) -> serde_json::Value {
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn json_or_empty(
        content_type: Option<&str>,
        raw: &'static str,
    ) -> Result<serde_json::Value, JsonRejection> {
        let mut req = axum::http::Request::builder().method("POST");
        if let Some(content_type) = content_type {
            req = req.header(axum::http::header::CONTENT_TYPE, content_type);
        }
        JsonOrEmpty::from_request(req.body(Body::from(raw)).unwrap(), &())
            .await
            .map(|JsonOrEmpty(value)| value)
    }

    #[tokio::test]
    async fn a_request_without_a_body_reads_as_an_empty_object() {
        assert_eq!(
            json_or_empty(None, "").await.unwrap(),
            serde_json::json!({})
        );
        assert_eq!(
            json_or_empty(Some("application/json"), "").await.unwrap(),
            serde_json::json!({})
        );
        assert_eq!(
            json_or_empty(Some("application/json"), r#"{"channel_id":"C0CHAN"}"#)
                .await
                .unwrap(),
            serde_json::json!({"channel_id": "C0CHAN"})
        );
    }

    #[tokio::test]
    async fn a_body_that_is_not_json_is_still_refused() {
        for (content_type, raw) in [
            (None, "{}"),
            (None, "channel_id=C0CHAN"),
            (Some("text/plain"), "{}"),
            (Some("application/json"), "{not json"),
        ] {
            assert!(
                json_or_empty(content_type, raw).await.is_err(),
                "{content_type:?} {raw}"
            );
        }
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn an_authz_outage_answers_503_with_the_retry_headers_and_a_refusal_stays_403() {
        use o2_enterprise::enterprise::slack::error::SlackApiError;
        use o2_openfga::authorizer::decision::Unavailable;

        let outage = slack_error(SlackApiError::authz_unavailable(Unavailable::Timeout));
        assert_eq!(outage.status(), StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(outage.headers()[axum::http::header::RETRY_AFTER], "3");
        assert_eq!(outage.headers()["x-o2-authz"], "unavailable");
        let refused = slack_error(SlackApiError::new(403, "Unauthorized Access"));
        assert_eq!(refused.status(), StatusCode::FORBIDDEN);
        assert!(refused.headers().get("x-o2-authz").is_none());
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn the_test_route_reads_no_body_as_no_channel_and_refuses_text() {
        use o2_enterprise::enterprise::slack::health::TestRequest;
        let empty = json_or_empty(None, "").await.map(Json);
        let req: TestRequest = parse("default", empty).unwrap();
        assert_eq!(req, TestRequest::default());
        let text = json_or_empty(None, "channel_id=C0CHAN").await.map(Json);
        assert!(parse::<TestRequest>("default", text).is_err());
    }

    #[tokio::test]
    async fn every_section_7_status_keeps_its_code_and_message() {
        for status in [400u16, 403, 404, 409, 410, 422, 500, 502, 503] {
            let response = error_response(status, "These credentials belong to another Slack app");
            assert_eq!(response.status().as_u16(), status);
            assert_eq!(
                body(response).await,
                serde_json::json!({"code": status, "message": "These credentials belong to another Slack app"})
            );
        }
    }

    #[tokio::test]
    async fn a_status_that_is_not_an_error_becomes_500() {
        for status in [0u16, 99, 200, 204, 302, 1000] {
            let response = error_response(status, "x");
            assert_eq!(response.status(), StatusCode::INTERNAL_SERVER_ERROR);
            assert_eq!(body(response).await["code"], 500);
        }
    }

    #[tokio::test]
    async fn a_refusal_with_a_detail_carries_error_detail_and_hint() {
        let response = error_with_detail(
            403,
            "You don't have access to OpenObserve in Acme yet",
            Some("no_access".into()),
            Some("#o2-help".into()),
        );
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            body(response).await,
            serde_json::json!({"code": 403, "message": "You don't have access to OpenObserve in Acme yet", "error_detail": "no_access", "hint": "#o2-help"})
        );
        let plain = error_with_detail(410, "This link expired", None, None);
        assert_eq!(
            body(plain).await,
            serde_json::json!({"code": 410, "message": "This link expired"})
        );
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_bad_body_answers_404_while_slack_is_off() {
        let response = parse_value::<o2_enterprise::enterprise::slack::install::ConnectRequest>(
            "default",
            serde_json::json!({"ticket": 1}),
        )
        .unwrap_err();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(body(response).await["message"], "Slack is not enabled");
    }

    #[cfg(feature = "enterprise")]
    #[tokio::test]
    async fn a_body_or_query_the_extractor_refuses_answers_404_while_slack_is_off() {
        use axum::extract::{FromRequest, FromRequestParts};
        for (content_type, raw) in [("application/json", "{not json"), ("text/plain", "{}")] {
            let req = axum::http::Request::builder()
                .method("POST")
                .header(axum::http::header::CONTENT_TYPE, content_type)
                .body(axum::body::Body::from(raw))
                .unwrap();
            let rejected = Json::<serde_json::Value>::from_request(req, &()).await;
            assert!(rejected.is_err(), "{content_type} {raw}");
            let response = parse::<o2_enterprise::enterprise::slack::install::ConnectRequest>(
                "default", rejected,
            )
            .unwrap_err();
            assert_eq!(
                response.status(),
                StatusCode::NOT_FOUND,
                "{content_type} {raw}"
            );
            assert_eq!(
                body(response).await,
                serde_json::json!({"code": 404, "message": "Slack is not enabled"})
            );
        }
        let (mut parts, _) = axum::http::Request::builder()
            .uri("/default/slack/manifest?channel_history=maybe")
            .body(())
            .unwrap()
            .into_parts();
        let rejected = Query::<ManifestQuery>::from_request_parts(&mut parts, &()).await;
        assert!(rejected.is_err());
        let response = parse_query("default", rejected).unwrap_err();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
        assert_eq!(body(response).await["message"], "Slack is not enabled");
    }

    #[cfg(feature = "enterprise")]
    #[test]
    fn the_caller_is_lower_cased_and_not_root_for_a_member() {
        let c = caller("default", "Dana@Acme.com");
        assert_eq!(c.org_id, "default");
        assert_eq!(c.user_email, "dana@acme.com");
        assert!(!c.is_root);
    }
}
