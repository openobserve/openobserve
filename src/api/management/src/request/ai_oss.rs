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

//! A prompt for a coding agent, summarised from one of the caller's chats.
//! The assistant routes an OSS build still answers, with the typed `not_enabled` refusal.

use axum::{
    Json,
    extract::Path,
    http::StatusCode,
    response::{IntoResponse, Response},
};

const NOT_ENABLED: &str = "AI chat is only available in enterprise version";

pub async fn handoff_summary(Path((_org_id, _session_id)): Path<(String, String)>) -> Response {
    not_enabled()
}

// The chat error envelope's `not_enabled` body, at the 403 every OSS enterprise-only stub answers.
fn not_enabled() -> Response {
    let body = serde_json::json!({
        "code": "not_enabled",
        "message": NOT_ENABLED,
        "error": NOT_ENABLED,
        "retryable": false,
        "recoverable": false,
        "action": "ask_admin",
    });
    (StatusCode::FORBIDDEN, Json(body)).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn the_handoff_route_answers_not_enabled() {
        let resp = handoff_summary(Path(("acme".into(), "s1".into()))).await;
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        let body = axum::body::to_bytes(resp.into_body(), 4096).await.unwrap();
        let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(body["code"], "not_enabled");
        assert_eq!(body["action"], "ask_admin");
    }
}
