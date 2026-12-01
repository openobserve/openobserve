// Copyright 2026 OpenObserve Inc.
//
// This program is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// This program is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with this program.  If not, see <http://www.gnu.org/licenses/>.

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Method, Request, StatusCode},
    routing::post,
};
use serde_json::{Value, json};
use tower::ServiceExt;

use super as handler;

#[tokio::test]
async fn s38_status_update_routes_return_409_while_disabled() {
    let check = async {
        for (action, body) in [
            ("draft", json!({"audience": "team"})),
            ("send", json!({"audience": "team", "text": "Update"})),
        ] {
            let request = request("acme", "human@example.com", "incident", action, body);
            let (status, body) = call(request).await;
            assert_eq!(status, StatusCode::CONFLICT, "{body}");
            assert_eq!(body, json!({"code": "v2_disabled"}));
        }
    };

    #[cfg(feature = "enterprise")]
    o2_enterprise::enterprise::common::config::with_incidents_v2(false, check).await;
    #[cfg(not(feature = "enterprise"))]
    check.await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s38_status_update_send_refuses_ai_and_delegation() {
    use axum::http::HeaderValue;
    use config::utils::delegation::{SCOPE_ASSISTANT, SCOPE_AUTORESOLVE};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;

    let make = || {
        request(
            "acme",
            "caller@example.com",
            "incident",
            "send",
            json!({"audience": "leadership", "text": "Update"}),
        )
    };
    let mut ai = make();
    ai.headers_mut()
        .insert("x-o2-mcp", HeaderValue::from_static("loopback"));
    with_incidents_v2(true, async {
        for request in [
            ai,
            delegated(make(), "acme", SCOPE_ASSISTANT),
            delegated(make(), "acme", SCOPE_AUTORESOLVE),
        ] {
            let (status, body) = call(request).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{body}");
            assert_eq!(
                body["message"],
                "Only a person can draft or send incident status updates"
            );
        }
    })
    .await;
}

#[cfg(feature = "enterprise")]
#[tokio::test]
async fn s38_status_update_draft_is_read_only() {
    use config::{
        meta::user::UserRole,
        utils::{
            delegation::{SCOPE_SLACK_ACTION, SCOPE_TEAMS_ACTION},
            time::now_micros,
        },
    };
    use infra::table::{alert_incidents, incident_events, org_users::OrgUserRecord};
    use o2_enterprise::enterprise::common::config::with_incidents_v2;

    use crate::request::security::tests::{grant, meta_store};

    if config::get_config().common.meta_store != "postgres" {
        return;
    }
    meta_store().await;
    let org = format!("s38-status-{}", config::ider::uuid());
    let actor = format!("{org}@example.com");
    common::infra::config::ORG_USERS.insert(
        format!("{}/{actor}", config::DEFAULT_ORG),
        OrgUserRecord::new(config::DEFAULT_ORG, &actor, UserRole::Root, "token", None),
    );
    grant(&actor, &["GET", "POST", "PUT"]);
    let incident = alert_incidents::create(
        &org,
        "P2",
        json!({"service": "checkout"}),
        "Primary",
        now_micros(),
        Some("Checkout is down".to_owned()),
    )
    .await
    .unwrap();
    let before = incident_events::get_rw(&org, &incident.id).await.unwrap();

    with_incidents_v2(true, async {
        let (status, body) = call(request(
            &org,
            &actor,
            &incident.id,
            "draft",
            json!({"audience": "leadership"}),
        ))
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let text = body["text"].as_str().unwrap();
        assert!(text.starts_with("Leadership update · Checkout is down"));
        assert!(text.contains("Impact now: Not measured"));
        assert!(text.ends_with(" UTC"));

        let send = |scope| {
            delegated(
                request(
                    &org,
                    &actor,
                    &incident.id,
                    "send",
                    json!({"audience": "team", "text": "Update"}),
                ),
                &org,
                scope,
            )
        };
        for scope in [SCOPE_SLACK_ACTION, SCOPE_TEAMS_ACTION] {
            let (status, body) = call(send(scope)).await;
            assert_eq!(status, StatusCode::UNPROCESSABLE_ENTITY, "{scope} {body}");
        }

        alert_incidents::mark_security_case(&org, &incident.id)
            .await
            .unwrap();
        for scope in [SCOPE_SLACK_ACTION, SCOPE_TEAMS_ACTION] {
            let (status, body) = call(send(scope)).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "{scope} {body}");
            assert_eq!(
                body["message"],
                crate::request::security::case_refusal("PUT")
            );
        }
    })
    .await;

    let after = incident_events::get_rw(&org, &incident.id).await.unwrap();
    assert_eq!(
        serde_json::to_value(before).unwrap(),
        serde_json::to_value(after).unwrap()
    );
}

#[cfg(feature = "enterprise")]
fn delegated(mut request: Request<Body>, org: &str, scope: &str) -> Request<Body> {
    request
        .extensions_mut()
        .insert(openobserve_api_common::auth::delegation::DelegatedCaller {
            link_id: "link".into(),
            installation_id: "install".into(),
            org: org.into(),
            jti: "token".into(),
            scope: scope.into(),
        });
    request
}

fn request(org: &str, actor: &str, incident: &str, action: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(Method::POST)
        .uri(format!(
            "/api/v2/{org}/alerts/incidents/{incident}/status_update/{action}"
        ))
        .header("user_id", actor)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn call(request: Request<Body>) -> (StatusCode, Value) {
    let router = Router::new()
        .route(
            "/api/v2/{org}/alerts/incidents/{id}/status_update/draft",
            post(handler::draft),
        )
        .route(
            "/api/v2/{org}/alerts/incidents/{id}/status_update/send",
            post(handler::send),
        );
    let response = router.oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), usize::MAX).await.unwrap();
    (status, serde_json::from_slice(&bytes).unwrap())
}
