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

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
#[cfg(feature = "enterprise")]
use {
    crate::{
        common::utils::jwt::{TokenPurpose, verify_dex_token},
        request::public_rate_limit::{Counters, client_ip, too_many_requests},
    },
    audit::audit,
    axum::{Extension, http::HeaderMap},
    config::{axum::middlewares::RealIp, utils::time::now_micros},
    o2_enterprise::enterprise::common::auditor::{AuditMessage, Protocol, ResponseMeta},
    openobserve_api_common::auth::sso_identity::check_exchange_identity,
    std::{sync::LazyLock, time::Duration},
};

#[cfg(feature = "enterprise")]
const EXCHANGE_WINDOW: Duration = Duration::from_secs(60);
#[cfg(feature = "enterprise")]
const EXCHANGE_MAX_PER_IP: u32 = 30;

#[cfg(feature = "enterprise")]
static EXCHANGE_LIMIT: LazyLock<Counters> = LazyLock::new(Counters::default);

// Only documents o2_dex's TokenExchangeRequest, which has no ToSchema in that crate.
#[derive(utoipa::ToSchema)]
#[allow(dead_code)]
struct TokenExchangeBody {
    token: String,
    token_type: TokenExchangeType,
}

#[derive(utoipa::ToSchema)]
#[allow(dead_code)]
enum TokenExchangeType {
    AccessToken,
    IdToken,
}

// Only documents o2_dex's TokenExchangeResponse, which has no ToSchema in that crate.
#[derive(utoipa::ToSchema)]
#[allow(dead_code)]
struct TokenExchangeResponseBody {
    access_token: String,
    token_type: String,
    expires_in: u64,
    issued_token_type: String,
}

#[cfg(feature = "enterprise")]
#[utoipa::path(
    post,
    path = "/config/token",
    tag = "Auth",
    operation_id = "ExchangeToken",
    summary = "Exchange an identity token for an access token",
    security(),
    request_body(content = inline(TokenExchangeBody), content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = TokenExchangeResponseBody),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn exchange_token(
    headers: HeaderMap,
    real_ip: Option<Extension<RealIp>>,
    Json(body): Json<o2_dex::meta::auth::TokenExchangeRequest>,
) -> Response {
    let login_ip = real_ip.as_ref().map(|Extension(ip)| ip.0.to_string());
    let ip = client_ip(real_ip.map(|Extension(ip)| ip));
    if EXCHANGE_LIMIT.over_budget(&ip, EXCHANGE_WINDOW, EXCHANGE_MAX_PER_IP) {
        return too_many_requests(EXCHANGE_WINDOW);
    }
    let result = o2_dex::service::token_exchange::exchange_token(&body).await;

    let mut audit_message = AuditMessage {
        login_ip,
        user_agent: crate::request::audit_user_agent(&headers),
        user_email: "".to_string(),
        org_id: "".to_string(),
        _timestamp: now_micros(),
        protocol: Protocol::Http,
        response_meta: ResponseMeta {
            http_method: "POST".to_string(),
            http_path: "/token".to_string(),
            http_body: "".to_string(),
            http_query_params: "".to_string(),
            http_response_code: 200,
            error_msg: None,
            trace_id: None,
        },
        delegated: None,
        fleet_id: None,
        target: None,
        v2: Default::default(),
    };
    match result {
        Ok(response) => {
            let token_ver =
                verify_dex_token(&response.access_token, TokenPurpose::Exchange, true).await;
            match token_ver {
                Ok(res) => {
                    audit_message.user_email = res.0.user_email.clone();
                    let claim = |name| res.1.as_ref().and_then(|token| token.claims.get(name));
                    let sub = claim("sub").and_then(serde_json::Value::as_str);
                    let iat = claim("iat").and_then(serde_json::Value::as_i64);
                    if let Err(refusal) =
                        check_exchange_identity(&res.0.user_email, sub, iat, "/config/token").await
                    {
                        audit_message.response_meta.http_response_code = 401;
                        audit_message.response_meta.error_msg =
                            Some(refusal.audit_reason().to_string());
                        audit_message._timestamp = now_micros();
                        audit(audit_message).await;
                        return (StatusCode::UNAUTHORIZED, Json("Unauthorized")).into_response();
                    }
                }
                Err(e) => {
                    log::warn!("[SSO] refused the exchanged token at /config/token: {e}");
                    audit_message.response_meta.http_response_code = 401;
                    audit_message._timestamp = now_micros();
                    audit(audit_message).await;
                    return (StatusCode::UNAUTHORIZED, Json("Unauthorized")).into_response();
                }
            }
            audit_message._timestamp = now_micros();
            audit(audit_message).await;
            (StatusCode::OK, Json(response)).into_response()
        }
        Err(e) => {
            log::error!("Error: {e}");
            audit_message.response_meta.http_response_code = 401;
            audit_message._timestamp = now_micros();
            audit(audit_message).await;
            (StatusCode::UNAUTHORIZED, Json("Unauthorized")).into_response()
        }
    }
}

#[cfg(not(feature = "enterprise"))]
#[utoipa::path(
    post,
    path = "/config/token",
    tag = "Auth",
    operation_id = "ExchangeToken",
    summary = "Exchange an identity token for an access token",
    security(),
    request_body(content = inline(TokenExchangeBody), content_type = "application/json"),
    responses(
        (status = 200, description = "Success", content_type = "application/json", body = TokenExchangeResponseBody),
    ),
    extensions(
        ("x-o2-mcp" = json!({"enabled": false}))
    )
)]
pub async fn exchange_token(Json(_body): Json<String>) -> Response {
    (StatusCode::FORBIDDEN, Json("Not allowed")).into_response()
}
